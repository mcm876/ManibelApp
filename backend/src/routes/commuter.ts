import { randomBytes } from 'node:crypto';
import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { Prisma } from '@prisma/client';
import { z } from 'zod';

import { prisma } from '../lib/prisma';
import { rejectIfLocked, recordFailedLogin, clearFailedLogins } from '../lib/lockout';
import { toE164 } from '../utils/phone';
import { signAuthToken } from '../utils/jwt';
import { issueOtp, verifyOtp } from '../utils/otp';
import { dateOnly, formatDateOnly, calculateAge, MIN_ADULT_AGE } from '../utils/date';
import { requireAuth } from '../middleware/auth';
import {
  uploadPhoto,
  uploadIdPhotos,
  uploadSelfie,
  uploadComplaintAttachment,
  uploadCommuterResubmit,
  deleteUploadedPhoto,
  uploadBufferToCloudinary,
} from '../middleware/upload';
import { normalizePlateNumber } from '../utils/plate';
import { toTitleCase } from '../utils/text';
import { normalizeEmail, INVALID_EMAIL_MESSAGE } from '../utils/emailAddress';
import { notifyDriver, notifyCommuter, notifyAdmin } from '../utils/notify';
import { authLimiter } from '../middleware/rateLimit';
import { compareFaces, fetchImageBuffer } from '../lib/faceMatch';
import { idRejectionMessage, reviewReasons as computeReviewReasons } from '../lib/idChecks';
import { distanceMeters, estimateEtaMinutes } from '../utils/geo';
import { getRoute } from '../lib/routingService';
import { getSettings } from '../lib/settings';
import { writeAudit } from '../lib/audit';
import { SHORT_TRIPPING_COMPLAINT_TYPE, openIncidentFromComplaint, resolveDriverForPlate } from '../lib/shortTrip';
import { getOccupancy } from '../lib/occupancy';
import { boardingMessage, expireIfDue, expireStaleRequests, submitBoardingReading, toBoardingRequestView } from '../lib/boarding';
import { submitPresenceReading } from '../lib/presence';
import { estimateTrafficCondition } from '../lib/trafficEstimate';

const router = Router();

// Unauthenticated + brute-forceable — see middleware/rateLimit.ts.
router.use(
  [
    '/send-signup-otp',
    '/verify-signup-otp',
    '/signup',
    '/resubmit',
    '/login',
    '/forgot-password',
    '/verify-otp',
    '/reset-password',
  ],
  authLimiter,
);

const PENDING_SIGNUP_TTL_MINUTES = 30;

/**
 * Next sequential CM-00001, CM-00002, ... id — mirrors generateDriverId
 * (see /utils/driverId.ts). Starts from the current commuter count (fast
 * path, no collision in the common case) and walks forward if that's
 * already taken — covers gaps left by deleted commuters without needing
 * to parse/max every existing id.
 */
async function generateCommuterId(): Promise<string> {
  let next = (await prisma.commuter.count()) + 1;
  for (;;) {
    const candidate = `CM-${next.toString().padStart(5, '0')}`;
    const exists = await prisma.commuter.findUnique({ where: { commuterId: candidate } });
    if (!exists) return candidate;
    next++;
  }
}

/**
 * A "YYYY-MM-DD" date the app read off the ID photo, or null when it's
 * absent or not a real calendar date (a malformed value is treated like an
 * unreadable one — it sends the account to manual review, never approves it).
 */
function parseIdDate(value: unknown): Date | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const parsed = dateOnly.safeParse(trimmed);
  // Round-trip catches rollovers like 2020-13-45 that Date.UTC accepts.
  if (!parsed.success || formatDateOnly(parsed.data) !== trimmed) return null;
  return parsed.data;
}

/** The active ID type with this label, or null if it isn't one we accept. */
async function findActiveIdType(label: string) {
  const idType = await prisma.governmentIdType.findUnique({ where: { label } });
  return idType?.active ? idType : null;
}

function toPublicCommuter(commuter: {
  id: string;
  commuterId: string;
  fullName: string;
  mobileNumber: string;
  email: string | null;
  dateOfBirth: Date | null;
  photoUrl: string | null;
  phoneVerifiedAt: Date | null;
}) {
  return {
    id: commuter.id,
    commuterId: commuter.commuterId,
    fullName: commuter.fullName,
    mobileNumber: commuter.mobileNumber,
    email: commuter.email,
    dateOfBirth: commuter.dateOfBirth ? formatDateOnly(commuter.dateOfBirth) : null,
    photoUrl: commuter.photoUrl,
    phoneVerified: commuter.phoneVerifiedAt != null,
  };
}

// ---------------------------------------------------------------------------
// SIGN UP
// ---------------------------------------------------------------------------
// No Commuter row exists until the entire sign-up flow — phone
// verification AND the ID/face verification steps after it — actually
// finishes. The sequence:
//   1. send-signup-otp   — request a code against a number (no account yet)
//   2. verify-signup-otp — check the code, stash the (now-hashed) signup
//                          details as a PendingCommuterSignup, hand back a
//                          ticket. Still no account yet — the app carries
//                          this ticket through the ID/face verification
//                          screens.
//   3. signup            — redeem the ticket to actually create the
//                          account, once the app reaches the end of that
//                          flow. This is the only place a Commuter row
//                          gets created.
// Abandoning the flow at any point before step 3 leaves nothing behind —
// the phone number stays available and no password ever gets stored.

const sendSignupOtpSchema = z.object({
  mobileNumber: z.string().trim().min(1),
  email: z.string().optional(),
});

router.post('/send-signup-otp', async (req, res, next) => {
  try {
    const body = sendSignupOtpSchema.parse(req.body);
    const mobileNumber = toE164(body.mobileNumber);

    // Email is required for a new account — checked here too (not just at
    // verify-signup-otp) so a bad or taken address fails before an SMS is sent.
    const email = normalizeEmail(body.email);
    if (!email) {
      res.status(400).json({ error: INVALID_EMAIL_MESSAGE });
      return;
    }
    if (await prisma.commuter.findUnique({ where: { email } })) {
      res.status(409).json({ error: 'This email is already registered to another account.' });
      return;
    }

    const existing = await prisma.commuter.findUnique({ where: { mobileNumber } });
    if (existing) {
      res.status(409).json({ error: 'This mobile number is already registered. Please log in instead.' });
      return;
    }

    await issueOtp(mobileNumber, 'SIGNUP_VERIFICATION');
    res.json({ message: 'A verification code has been sent.' });
  } catch (err) {
    next(err);
  }
});

async function generateSignupTicket(): Promise<string> {
  for (;;) {
    const candidate = randomBytes(24).toString('base64url');
    const exists = await prisma.pendingCommuterSignup.findUnique({ where: { ticket: candidate } });
    if (!exists) return candidate;
  }
}

const verifySignupOtpSchema = z.object({
  fullName: z.string().trim().min(1).transform(toTitleCase),
  mobileNumber: z.string().trim().min(1),
  email: z.string(),
  password: z.string().min(8),
  // .refine() here, not just CommuterSignUpScreen's own client-side
  // check, so a direct API call can't create an under-18 account by
  // skipping whatever the app validates before sending.
  dateOfBirth: dateOnly.refine((value) => calculateAge(value) >= MIN_ADULT_AGE, {
    message: `You must be at least ${MIN_ADULT_AGE} years old to create a commuter account.`,
  }),
  code: z.string().length(6),
});

router.post('/verify-signup-otp', async (req, res, next) => {
  try {
    const body = verifySignupOtpSchema.parse(req.body);
    const mobileNumber = toE164(body.mobileNumber);

    const email = normalizeEmail(body.email);
    if (!email) {
      res.status(400).json({ error: INVALID_EMAIL_MESSAGE });
      return;
    }

    const existing = await prisma.commuter.findUnique({ where: { mobileNumber } });
    if (existing) {
      res.status(409).json({ error: 'This number is already registered.' });
      return;
    }
    if (await prisma.commuter.findUnique({ where: { email } })) {
      res.status(409).json({ error: 'This email is already registered to another account.' });
      return;
    }

    const ok = await verifyOtp(mobileNumber, 'SIGNUP_VERIFICATION', body.code);
    if (!ok) {
      res.status(400).json({ error: 'Invalid or expired code.' });
      return;
    }

    const passwordHash = await bcrypt.hash(body.password, 10);
    const pending = await prisma.pendingCommuterSignup.create({
      data: {
        ticket: await generateSignupTicket(),
        fullName: body.fullName,
        mobileNumber,
        email,
        passwordHash,
        dateOfBirth: body.dateOfBirth,
        expiresAt: new Date(Date.now() + PENDING_SIGNUP_TTL_MINUTES * 60_000),
      },
    });

    res.json({ ticket: pending.ticket });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// ID + FACE VERIFICATION (unauthenticated — no account exists yet at this
// point in the flow, so the unguessable ticket itself is what gates these,
// same as /signup below). Both just persist the uploaded photos onto the
// pending signup row; neither runs any actual verification against them —
// see the TODO on the face-verification screen for the still-mocked
// face-match step.
// ---------------------------------------------------------------------------

// The ID types the app offers — public, since the sign-up flow that needs
// it has no account (and so no token) yet.
router.get('/id-types', async (_req, res, next) => {
  try {
    const idTypes = await prisma.governmentIdType.findMany({
      where: { active: true },
      orderBy: [{ sortOrder: 'asc' }, { label: 'asc' }],
      select: { label: true, hasExpiry: true },
    });
    res.json({ idTypes });
  } catch (err) {
    next(err);
  }
});

router.post('/signup/:ticket/id-photos', (req, res, next) => {
  uploadIdPhotos(req, res, async (err) => {
    if (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Upload failed.' });
      return;
    }

    try {
      const pending = await prisma.pendingCommuterSignup.findUnique({
        where: { ticket: req.params.ticket },
      });
      if (!pending || pending.expiresAt < new Date()) {
        res.status(400).json({
          error: 'Your verification has expired. Please start sign-up again from the beginning.',
        });
        return;
      }

      const files = req.files as { front?: Express.Multer.File[]; back?: Express.Multer.File[] } | undefined;
      const front = files?.front?.[0];
      const back = files?.back?.[0];
      if (!front || !back) {
        res.status(400).json({ error: 'Both the front and back of your ID are required.' });
        return;
      }

      const idType = typeof req.body.idType === 'string' ? req.body.idType.trim() : '';
      if (!idType) {
        res.status(400).json({ error: 'ID type is required.' });
        return;
      }
      const idTypeRow = await findActiveIdType(idType);
      if (!idTypeRow) {
        res.status(400).json({ error: 'That ID type is not accepted.' });
        return;
      }

      // Read off the ID by the app; an expired or under-18 ID is turned
      // away here, before anything is uploaded or stored.
      const idBirthDate = parseIdDate(req.body.birthDate);
      const idExpiryDate = parseIdDate(req.body.expiryDate);
      const rejection = idRejectionMessage({ idBirthDate, idExpiryDate, hasExpiry: idTypeRow.hasExpiry });
      if (rejection) {
        res.status(400).json({ error: rejection });
        return;
      }

      const [idFrontUrl, idBackUrl] = await Promise.all([
        uploadBufferToCloudinary(front.buffer, 'id-photos', { sensitive: true }),
        uploadBufferToCloudinary(back.buffer, 'id-photos', { sensitive: true }),
      ]);

      await prisma.pendingCommuterSignup.update({
        where: { id: pending.id },
        data: { idType, idFrontUrl, idBackUrl, idBirthDate, idExpiryDate },
      });

      // Only after the DB update succeeds, and only the previous pair —
      // never leave the record pointing at files that got deleted out
      // from under it. Covers a retry re-uploading over an earlier pick.
      deleteUploadedPhoto(pending.idFrontUrl);
      deleteUploadedPhoto(pending.idBackUrl);

      res.json({ message: 'ID photos uploaded.' });
    } catch (err2) {
      next(err2);
    }
  });
});

router.post('/signup/:ticket/selfie', (req, res, next) => {
  uploadSelfie(req, res, async (err) => {
    if (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Upload failed.' });
      return;
    }
    if (!req.file) {
      res.status(400).json({ error: 'No selfie was uploaded.' });
      return;
    }

    try {
      const pending = await prisma.pendingCommuterSignup.findUnique({
        where: { ticket: req.params.ticket },
      });
      if (!pending || pending.expiresAt < new Date()) {
        res.status(400).json({
          error: 'Your verification has expired. Please start sign-up again from the beginning.',
        });
        return;
      }

      const selfieUrl = await uploadBufferToCloudinary(req.file.buffer, 'selfies', { sensitive: true });

      await prisma.pendingCommuterSignup.update({
        where: { id: pending.id },
        data: { selfieUrl },
      });

      deleteUploadedPhoto(pending.selfieUrl);

      res.json({ message: 'Selfie uploaded.' });
    } catch (err2) {
      next(err2);
    }
  });
});

const signupSchema = z.object({ ticket: z.string().min(1) });

router.post('/signup', async (req, res, next) => {
  try {
    const body = signupSchema.parse(req.body);

    const pending = await prisma.pendingCommuterSignup.findUnique({
      where: { ticket: body.ticket },
    });
    if (!pending || pending.expiresAt < new Date()) {
      res.status(400).json({
        error: 'Your verification has expired. Please start sign-up again from the beginning.',
      });
      return;
    }

    // Re-checked here in case someone else registered this number while
    // this ticket's owner was still working through ID/face verification.
    const existing = await prisma.commuter.findUnique({
      where: { mobileNumber: pending.mobileNumber },
    });
    if (existing) {
      res.status(409).json({ error: 'This number is already registered.' });
      return;
    }
    if (pending.email && (await prisma.commuter.findUnique({ where: { email: pending.email } }))) {
      res.status(409).json({ error: 'This email is already registered to another account.' });
      return;
    }

    // Compares the selfie against the ID's own photo — local, no vendor
    // API. Never throws: compareFaces already degrades to null on any
    // failure (no face found, model error, etc.), and the fetches below
    // are wrapped the same way, so a face-match hiccup only ever means
    // "fall back to manual review," never a blocked signup.
    let faceMatchScore: number | null = null;
    if (pending.selfieUrl && pending.idFrontUrl) {
      try {
        const [selfieBuffer, idBuffer] = await Promise.all([
          fetchImageBuffer(pending.selfieUrl),
          fetchImageBuffer(pending.idFrontUrl),
        ]);
        faceMatchScore = await compareFaces(selfieBuffer, idBuffer);
      } catch {
        faceMatchScore = null;
      }
    }
    // Auto-approval needs the face to match AND the ID's own dates to check
    // out (birth date read and matching the sign-up form, expiry read when
    // this ID type has one) — anything less is listed in reviewReasons for
    // the admin and shown to the commuter.
    const idTypeRow = pending.idType
      ? await prisma.governmentIdType.findUnique({ where: { label: pending.idType } })
      : null;
    const reasons = pending.idFrontUrl
      ? computeReviewReasons({
          signupBirthDate: pending.dateOfBirth,
          idBirthDate: pending.idBirthDate,
          idExpiryDate: pending.idExpiryDate,
          hasExpiry: idTypeRow?.hasExpiry ?? true,
          faceMatchScore,
        })
      : [];
    const autoCleared = !!pending.idFrontUrl && reasons.length === 0;

    const commuter = await prisma.commuter.create({
      data: {
        commuterId: await generateCommuterId(),
        fullName: pending.fullName,
        mobileNumber: pending.mobileNumber,
        email: pending.email,
        passwordHash: pending.passwordHash,
        dateOfBirth: pending.dateOfBirth,
        phoneVerifiedAt: new Date(),
        idType: pending.idType,
        idFrontUrl: pending.idFrontUrl,
        idBackUrl: pending.idBackUrl,
        selfieUrl: pending.selfieUrl,
        faceMatchScore,
        idBirthDate: pending.idBirthDate,
        idExpiryDate: pending.idExpiryDate,
        reviewReasons: reasons,
        // Submitting docs is what puts an account in the admin review
        // queue — no docs yet (null) is a different state from "waiting
        // on a human," which is why this isn't just "always PENDING". A
        // high enough faceMatchScore skips that queue entirely and
        // activates the account immediately, same end state as an
        // admin's own APPROVED call.
        verificationStatus: !pending.idFrontUrl ? null : autoCleared ? 'APPROVED' : 'PENDING',
        isActive: autoCleared,
      },
    });

    if (autoCleared) {
      await writeAudit({
        actorType: 'system',
        action: 'COMMUTER_ID_AUTO_APPROVED',
        targetType: 'commuter',
        targetId: commuter.id,
        details: { faceMatchScore },
      });
    }

    await prisma.pendingCommuterSignup.delete({ where: { id: pending.id } });

    if (commuter.verificationStatus === 'PENDING') {
      await notifyAdmin({
        title: 'New ID verification submitted',
        message: `${commuter.fullName} (${commuter.commuterId}) is waiting for review.`,
        type: 'ID_VERIFICATION_SUBMITTED',
        referenceId: commuter.id,
      });
    }

    // No token here even when the face match just auto-cleared this
    // account (verificationStatus APPROVED) — the app always routes a
    // fresh sign-up to the verification-status screen next (same place a
    // blocked /login attempt lands), which reads verificationStatus
    // itself to show "You're Verified!" and a normal login prompt from
    // there. Keeping that one path for every outcome, auto-cleared or
    // not, is simpler than a second "already logged in" branch for a
    // one-time skip of the login screen.
    res.status(201).json({
      commuter: toPublicCommuter(commuter),
      verificationStatus: commuter.verificationStatus,
      reviewReasons: commuter.reviewReasons,
    });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// RESUBMIT (after REJECTED) — a rejected commuter has no way to log in (see
// POST /login, which withholds the token until APPROVED), so this can't be
// an authenticated /me-style endpoint the way a driver's resubmit is.
// Instead it re-verifies mobileNumber+password per request, exactly like
// /login and /forgot-password already do — the commuter proves who they
// are on every call rather than carrying a session. One combined
// submission (ID front/back + selfie together), unlike original sign-up's
// two separate steps, mirroring driver's own resubmit-on-REJECTED shape
// more than commuter's own first-time flow.
// ---------------------------------------------------------------------------

const resubmitCredentialsSchema = z.object({
  mobileNumber: z.string().trim().min(1),
  password: z.string().min(1),
  idType: z.string().trim().min(1),
});

router.post('/resubmit', (req, res, next) => {
  uploadCommuterResubmit(req, res, async (err) => {
    if (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Upload failed.' });
      return;
    }

    try {
      const body = resubmitCredentialsSchema.parse(req.body);
      const mobileNumber = toE164(body.mobileNumber);

      const files = req.files as
        | { front?: Express.Multer.File[]; back?: Express.Multer.File[]; selfie?: Express.Multer.File[] }
        | undefined;
      const front = files?.front?.[0];
      const back = files?.back?.[0];
      const selfie = files?.selfie?.[0];
      if (!front || !back || !selfie) {
        res.status(400).json({ error: 'Please provide the front and back of your ID, and a selfie.' });
        return;
      }

      const existing = await prisma.commuter.findUnique({ where: { mobileNumber } });
      if (!existing) {
        res.status(404).json({ error: 'This number is not registered.' });
        return;
      }

      const validPassword = await bcrypt.compare(body.password, existing.passwordHash);
      if (!validPassword) {
        res.status(401).json({ error: 'Incorrect password.' });
        return;
      }

      if (existing.verificationStatus !== 'REJECTED') {
        res.status(400).json({ error: 'Only a rejected account can resubmit.' });
        return;
      }

      // Same ID rules as the first submission (see id-photos above).
      const idTypeRow = await findActiveIdType(body.idType);
      if (!idTypeRow) {
        res.status(400).json({ error: 'That ID type is not accepted.' });
        return;
      }
      const idBirthDate = parseIdDate(req.body.birthDate);
      const idExpiryDate = parseIdDate(req.body.expiryDate);
      const rejection = idRejectionMessage({ idBirthDate, idExpiryDate, hasExpiry: idTypeRow.hasExpiry });
      if (rejection) {
        res.status(400).json({ error: rejection });
        return;
      }

      const [idFrontUrl, idBackUrl, selfieUrl] = await Promise.all([
        uploadBufferToCloudinary(front.buffer, 'id-photos', { sensitive: true }),
        uploadBufferToCloudinary(back.buffer, 'id-photos', { sensitive: true }),
        uploadBufferToCloudinary(selfie.buffer, 'selfies', { sensitive: true }),
      ]);

      // Never blocks the resubmission — any failure (no face found, model
      // error, fetch failure) just degrades to a null score, falling back
      // to the same PENDING/manual-review path as before.
      let faceMatchScore: number | null = null;
      try {
        const [selfieBuffer, idBuffer] = await Promise.all([
          fetchImageBuffer(selfieUrl),
          fetchImageBuffer(idFrontUrl),
        ]);
        faceMatchScore = await compareFaces(selfieBuffer, idBuffer);
      } catch {
        faceMatchScore = null;
      }
      const reasons = computeReviewReasons({
        signupBirthDate: existing.dateOfBirth,
        idBirthDate,
        idExpiryDate,
        hasExpiry: idTypeRow.hasExpiry,
        faceMatchScore,
      });
      const autoCleared = reasons.length === 0;

      const commuter = await prisma.commuter.update({
        where: { id: existing.id },
        data: {
          idType: body.idType,
          idFrontUrl,
          idBackUrl,
          selfieUrl,
          faceMatchScore,
          idBirthDate,
          idExpiryDate,
          reviewReasons: reasons,
          verificationStatus: autoCleared ? 'APPROVED' : 'PENDING',
          isActive: autoCleared,
        },
      });

      deleteUploadedPhoto(existing.idFrontUrl);
      deleteUploadedPhoto(existing.idBackUrl);
      deleteUploadedPhoto(existing.selfieUrl);

      if (autoCleared) {
        await writeAudit({
          actorType: 'system',
          action: 'COMMUTER_ID_AUTO_APPROVED',
          targetType: 'commuter',
          targetId: commuter.id,
          details: { faceMatchScore },
        });
      }

      if (!autoCleared) {
        await notifyAdmin({
          title: 'Commuter resubmitted ID verification',
          message: `${commuter.fullName} (${commuter.commuterId}) resubmitted after a rejection and is waiting for review.`,
          type: 'ID_VERIFICATION_SUBMITTED',
          referenceId: commuter.id,
        });
      }

      res.json({
        commuter: toPublicCommuter(commuter),
        verificationStatus: commuter.verificationStatus,
        reviewReasons: commuter.reviewReasons,
      });
    } catch (err2) {
      next(err2);
    }
  });
});

// ---------------------------------------------------------------------------
// LOGIN
// ---------------------------------------------------------------------------

const loginSchema = z.object({
  mobileNumber: z.string().trim().min(1),
  password: z.string().min(1),
});

router.post('/login', async (req, res, next) => {
  try {
    const body = loginSchema.parse(req.body);
    const mobileNumber = toE164(body.mobileNumber);

    const commuter = await prisma.commuter.findUnique({ where: { mobileNumber } });
    if (!commuter) {
      res.status(404).json({ error: 'This number is not registered. Please sign up first.' });
      return;
    }

    if (rejectIfLocked(res, commuter)) return;

    const valid = await bcrypt.compare(body.password, commuter.passwordHash);
    if (!valid) {
      await recordFailedLogin('commuter', commuter.id);
      res.status(401).json({ error: 'Incorrect password.' });
      return;
    }
    await clearFailedLogins('commuter', commuter.id, commuter);

    // Correct credentials, but no session is issued until an admin has
    // approved the ID/selfie submitted at sign-up — the app shows the
    // verification-status screen instead of logging them in. No token
    // means no way into anything else the API protects, so this is a
    // real gate, not just a client-side redirect. Checked before isActive
    // below: isActive only means something once an account is APPROVED
    // (see its doc comment in schema.prisma), so a still-pending account
    // must get "awaiting verification," never a misleading "deactivated."
    if (commuter.verificationStatus !== 'APPROVED') {
      res.status(403).json({
        error: 'Your account is awaiting identity verification.',
        verificationStatus: commuter.verificationStatus,
      });
      return;
    }

    if (!commuter.isActive) {
      res.status(403).json({ error: 'This account has been deactivated.' });
      return;
    }

    const token = signAuthToken({ sub: commuter.id, role: 'commuter' });
    res.json({ token, commuter: toPublicCommuter(commuter) });
  } catch (err) {
    next(err);
  }
});

const verificationStatusQuerySchema = z.object({
  mobileNumber: z.string().trim().min(1),
});

// Public on purpose — lets the app poll for a status change (approved /
// rejected) without needing the account's password on hand, which is
// what a full login re-check would require. Returns only the review
// state, nothing else about the account.
router.get('/verification-status', async (req, res, next) => {
  try {
    const query = verificationStatusQuerySchema.parse(req.query);
    const mobileNumber = toE164(query.mobileNumber);

    const commuter = await prisma.commuter.findUnique({ where: { mobileNumber } });
    if (!commuter) {
      res.status(404).json({ error: 'This number is not registered.' });
      return;
    }

    res.json({
      verificationStatus: commuter.verificationStatus,
      isActive: commuter.isActive,
      // Why the account is waiting on a human (empty once approved) — the
      // app turns these codes into a plain explanation for the commuter.
      reviewReasons: commuter.reviewReasons,
    });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// FORGOT PASSWORD — request + verify OTP, then reset
// ---------------------------------------------------------------------------

const mobileOnlySchema = z.object({ mobileNumber: z.string().trim().min(1) });

router.post('/forgot-password', async (req, res, next) => {
  try {
    const body = mobileOnlySchema.parse(req.body);
    const mobileNumber = toE164(body.mobileNumber);

    const commuter = await prisma.commuter.findUnique({ where: { mobileNumber } });
    if (!commuter) {
      res.status(404).json({ error: 'This number is not registered.' });
      return;
    }

    await issueOtp(mobileNumber, 'PASSWORD_RESET');
    res.json({ message: 'A verification code has been sent.' });
  } catch (err) {
    next(err);
  }
});

const verifyOtpSchema = z.object({
  mobileNumber: z.string().trim().min(1),
  code: z.string().length(6),
});

router.post('/verify-otp', async (req, res, next) => {
  try {
    const body = verifyOtpSchema.parse(req.body);
    const mobileNumber = toE164(body.mobileNumber);

    // Doesn't consume the code — this is just early feedback ("yes, that's
    // right") before the app moves on to reset-password, which is the
    // call that actually spends it.
    const ok = await verifyOtp(mobileNumber, 'PASSWORD_RESET', body.code, { consume: false });
    if (!ok) {
      res.status(400).json({ error: 'Invalid or expired code.' });
      return;
    }

    res.json({ verified: true });
  } catch (err) {
    next(err);
  }
});

const resetPasswordSchema = z.object({
  mobileNumber: z.string().trim().min(1),
  code: z.string().length(6),
  newPassword: z.string().min(8),
});

router.post('/reset-password', async (req, res, next) => {
  try {
    const body = resetPasswordSchema.parse(req.body);
    const mobileNumber = toE164(body.mobileNumber);

    // Re-checking the code here (rather than trusting a prior /verify-otp
    // call) keeps this endpoint safe to call on its own. Expiry isn't
    // re-checked though — that's only meant to bound the OTP screen
    // itself, not how long someone takes on the password fields after.
    const ok = await verifyOtp(mobileNumber, 'PASSWORD_RESET', body.code, { checkExpiry: false });
    if (!ok) {
      res.status(400).json({ error: 'Invalid or expired code.' });
      return;
    }

    const commuter = await prisma.commuter.findUnique({ where: { mobileNumber } });
    if (!commuter) {
      res.status(404).json({ error: 'This number is not registered.' });
      return;
    }

    const passwordHash = await bcrypt.hash(body.newPassword, 10);
    await prisma.commuter.update({ where: { id: commuter.id }, data: { passwordHash } });

    res.json({ message: 'Password reset successfully.' });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// PROFILE (authenticated)
// ---------------------------------------------------------------------------

router.get('/me', requireAuth('commuter'), async (req, res, next) => {
  try {
    const commuter = await prisma.commuter.findUnique({ where: { id: req.auth!.sub } });
    if (!commuter) {
      res.status(404).json({ error: 'Account not found.' });
      return;
    }
    res.json({ commuter: toPublicCommuter(commuter) });
  } catch (err) {
    next(err);
  }
});

// dateOfBirth deliberately isn't editable here — only an admin can set it
// now, via PATCH /admin/commuters/:id/date-of-birth (see that endpoint's
// doc comment for why).
const updateProfileSchema = z.object({
  fullName: z
    .string()
    .trim()
    .min(1)
    .optional()
    .transform((value) => (value === undefined ? undefined : toTitleCase(value))),
  photoUrl: z.string().trim().min(1).nullable().optional(),
});

router.patch('/me', requireAuth('commuter'), async (req, res, next) => {
  try {
    const body = updateProfileSchema.parse(req.body);

    const commuter = await prisma.commuter.update({
      where: { id: req.auth!.sub },
      data: {
        fullName: body.fullName,
        photoUrl: body.photoUrl,
      },
    });

    res.json({ commuter: toPublicCommuter(commuter) });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// CHANGE MOBILE NUMBER (authenticated) — OTP-gated so a number can't be
// swapped onto an account without proving the caller actually controls it.
// send-otp texts the code to the NEW number (not the account's current
// one — there's nothing to prove about a number already on file); verify
// checks it and, only then, actually moves the account onto it.
// ---------------------------------------------------------------------------

const sendPhoneChangeOtpSchema = z.object({ mobileNumber: z.string().trim().min(1) });

router.post('/me/phone/send-otp', requireAuth('commuter'), async (req, res, next) => {
  try {
    const body = sendPhoneChangeOtpSchema.parse(req.body);
    const mobileNumber = toE164(body.mobileNumber);

    const existing = await prisma.commuter.findUnique({ where: { mobileNumber } });
    if (existing && existing.id !== req.auth!.sub) {
      res.status(409).json({ error: 'This mobile number is already registered to another account.' });
      return;
    }

    await issueOtp(mobileNumber, 'PHONE_CHANGE');
    res.json({ message: 'A verification code has been sent.' });
  } catch (err) {
    next(err);
  }
});

const verifyPhoneChangeOtpSchema = z.object({
  mobileNumber: z.string().trim().min(1),
  code: z.string().length(6),
});

router.post('/me/phone/verify', requireAuth('commuter'), async (req, res, next) => {
  try {
    const body = verifyPhoneChangeOtpSchema.parse(req.body);
    const mobileNumber = toE164(body.mobileNumber);

    const ok = await verifyOtp(mobileNumber, 'PHONE_CHANGE', body.code);
    if (!ok) {
      res.status(400).json({ error: 'Invalid or expired code.' });
      return;
    }

    // Re-checked here (not just at send-otp time) in case someone else
    // claimed this number during the window the code was outstanding.
    const existing = await prisma.commuter.findUnique({ where: { mobileNumber } });
    if (existing && existing.id !== req.auth!.sub) {
      res.status(409).json({ error: 'This mobile number is already registered to another account.' });
      return;
    }

    const commuter = await prisma.commuter.update({
      where: { id: req.auth!.sub },
      data: { mobileNumber },
    });

    res.json({ commuter: toPublicCommuter(commuter) });
  } catch (err) {
    next(err);
  }
});

// multipart/form-data, field name "photo" — a plain URL/JSON field
// can't carry binary image data, hence the separate endpoint (and
// separate content type) from PATCH /me above.
router.post('/me/photo', requireAuth('commuter'), (req, res, next) => {
  uploadPhoto(req, res, async (err) => {
    if (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Upload failed.' });
      return;
    }
    if (!req.file) {
      res.status(400).json({ error: 'No photo was uploaded.' });
      return;
    }

    try {
      const existing = await prisma.commuter.findUnique({ where: { id: req.auth!.sub } });
      if (!existing) {
        res.status(404).json({ error: 'Account not found.' });
        return;
      }

      const photoUrl = await uploadBufferToCloudinary(req.file.buffer, 'profile-photos');
      const commuter = await prisma.commuter.update({
        where: { id: existing.id },
        data: { photoUrl },
      });

      // Only after the DB update succeeds — never leave the record
      // pointing at a file that got deleted out from under it.
      deleteUploadedPhoto(existing.photoUrl);

      res.json({ commuter: toPublicCommuter(commuter) });
    } catch (err2) {
      next(err2);
    }
  });
});

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(8),
});

router.patch('/me/password', requireAuth('commuter'), async (req, res, next) => {
  try {
    const body = changePasswordSchema.parse(req.body);

    const commuter = await prisma.commuter.findUnique({ where: { id: req.auth!.sub } });
    if (!commuter) {
      res.status(404).json({ error: 'Account not found.' });
      return;
    }

    const valid = await bcrypt.compare(body.currentPassword, commuter.passwordHash);
    if (!valid) {
      res.status(400).json({ error: 'Current password is incorrect.' });
      return;
    }

    const passwordHash = await bcrypt.hash(body.newPassword, 10);
    await prisma.commuter.update({ where: { id: commuter.id }, data: { passwordHash } });

    res.json({ message: 'Password updated.' });
  } catch (err) {
    next(err);
  }
});

const changeEmailSchema = z.object({
  currentPassword: z.string().min(1),
  newEmail: z.string(),
});

// Same password re-check as PATCH /me/password. The address is validated
// and must not belong to another account; it's saved lowercase.
router.patch('/me/email', requireAuth('commuter'), async (req, res, next) => {
  try {
    const body = changeEmailSchema.parse(req.body);

    const commuter = await prisma.commuter.findUnique({ where: { id: req.auth!.sub } });
    if (!commuter) {
      res.status(404).json({ error: 'Account not found.' });
      return;
    }

    const valid = await bcrypt.compare(body.currentPassword, commuter.passwordHash);
    if (!valid) {
      res.status(400).json({ error: 'Current password is incorrect.' });
      return;
    }

    const email = normalizeEmail(body.newEmail);
    if (!email) {
      res.status(400).json({ error: INVALID_EMAIL_MESSAGE });
      return;
    }
    if (email === commuter.email) {
      res.status(400).json({ error: 'That is already your email address.' });
      return;
    }
    const taken = await prisma.commuter.findUnique({ where: { email } });
    if (taken && taken.id !== commuter.id) {
      res.status(409).json({ error: 'This email is already registered to another account.' });
      return;
    }

    const updated = await prisma.commuter.update({ where: { id: commuter.id }, data: { email } });
    res.json({ commuter: toPublicCommuter(updated), message: 'Email updated.' });
  } catch (err) {
    next(err);
  }
});

// The emergency hotlines the app shows — public like /id-types, so the
// list is whatever the admin last saved, never baked into the app.
router.get('/hotlines', async (_req, res, next) => {
  try {
    const hotlines = await prisma.emergencyHotline.findMany({
      where: { active: true },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      select: { id: true, name: true, number: true, description: true, category: true },
    });
    res.json({ hotlines });
  } catch (err) {
    next(err);
  }
});

const deleteAccountSchema = z.object({
  password: z.string().min(1),
});

// Permanently erases the account — a real delete, not the isActive
// soft-disable admins use. Requires the current password as confirmation
// since this can't be undone. Cascades through every table that
// references this commuter first (see below) — Trip itself is the one
// exception, since a Trip belongs to the driver and may carry other
// commuters' boardings too.
router.delete('/me', requireAuth('commuter'), async (req, res, next) => {
  try {
    const body = deleteAccountSchema.parse(req.body);

    const commuter = await prisma.commuter.findUnique({ where: { id: req.auth!.sub } });
    if (!commuter) {
      res.status(404).json({ error: 'Account not found.' });
      return;
    }

    const valid = await bcrypt.compare(body.password, commuter.passwordHash);
    if (!valid) {
      res.status(400).json({ error: 'Incorrect password.' });
      return;
    }

    // Complaint/Rating/TripBoarding/CommuterNotification/DemandSignal have
    // no real Prisma @relation to Commuter (plain string id columns, no
    // DB-enforced cascade) — a bare `commuter.delete` left every one of
    // these behind, still visible on the admin website (trip history,
    // ratings, complaints) even though the account itself was gone from
    // the app. Walk every table that references this commuter's id first.
    const complaints = await prisma.complaint.findMany({
      where: { complainantId: commuter.id },
      select: { id: true, attachmentUrl: true },
    });
    const complaintIds = complaints.map((c) => c.id);

    await prisma.$transaction([
      prisma.complaint.deleteMany({ where: { complainantId: commuter.id } }),
      prisma.rating.deleteMany({ where: { commuterId: commuter.id } }),
      prisma.tripBoarding.deleteMany({ where: { commuterId: commuter.id } }),
      prisma.demandSignal.deleteMany({ where: { commuterId: commuter.id } }),
      prisma.commuterNotification.deleteMany({ where: { recipientId: commuter.id } }),
      // referenceId covers both an ID-verification notification (points at
      // the commuter's own id) and a complaint-filed notification (points
      // at the complaint's id) — see notifyAdmin call sites in this file.
      prisma.adminNotification.deleteMany({ where: { referenceId: { in: [commuter.id, ...complaintIds] } } }),
      prisma.commuter.delete({ where: { id: commuter.id } }),
    ]);

    // Uploaded files aren't part of the DB transaction — best-effort
    // cleanup after it commits, same as every other delete in this app.
    deleteUploadedPhoto(commuter.photoUrl);
    deleteUploadedPhoto(commuter.idFrontUrl);
    deleteUploadedPhoto(commuter.idBackUrl);
    deleteUploadedPhoto(commuter.selfieUrl);
    for (const complaint of complaints) deleteUploadedPhoto(complaint.attachmentUrl);

    res.json({ message: 'Account deleted.' });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// NEARBY JEEPNEYS — "find a jeepney near me" before a commuter has a
// driver's QR code in front of them. Sourced entirely from real data
// drivers already produce: an ACTIVE trip's currentLat/currentLng, kept
// fresh by the driver app's own location pings (see PATCH
// /api/driver/trips/:id/location). Nothing is simulated — a trip whose
// driver stopped pinging (app closed, forgot to end trip) ages out via
// the staleness cutoff below rather than showing a stale position forever.
// ---------------------------------------------------------------------------

const nearbyJeepneysQuerySchema = z.object({
  lat: z.coerce.number().min(-90).max(90),
  lng: z.coerce.number().min(-180).max(180),
  route: z.string().trim().min(1).optional(),
});

// A driver who hasn't pinged in this long is treated as effectively
// offline for "nearby" purposes, even if they never formally ended the
// trip — same reasoning as Jeepney Monitoring's admin map (see
// JeepneyLiveMapPage's own "today" filter), just a much tighter window
// since this is meant to be genuinely live, not "sometime today".
const NEARBY_STALENESS_MS = 5 * 60 * 1000;

// How far out a commuter can see a jeepney on the map/list — deliberately
// much wider than the boarding distance setting (boarding needs the commuter
// actually at the jeepney; just watching it approach doesn't).
const NEARBY_RADIUS_METERS = 2000;

router.get('/nearby-jeepneys', requireAuth('commuter'), async (req, res, next) => {
  try {
    const query = nearbyJeepneysQuerySchema.parse(req.query);
    const since = new Date(Date.now() - NEARBY_STALENESS_MS);

    const trips = await prisma.trip.findMany({
      where: {
        status: 'ACTIVE',
        currentLat: { not: null },
        currentLng: { not: null },
        locationUpdatedAt: { gte: since },
        ...(query.route ? { route: query.route } : {}),
      },
    });
    if (trips.length === 0) {
      res.json({ jeepneys: [] });
      return;
    }

    const driverIds = [...new Set(trips.map((t) => t.driverId))];
    const [drivers, ratingAgg] = await Promise.all([
      prisma.driver.findMany({ where: { id: { in: driverIds } } }),
      prisma.rating.groupBy({ by: ['driverId'], where: { driverId: { in: driverIds } }, _avg: { stars: true }, _count: { stars: true } }),
    ]);
    const driversById = new Map(drivers.map((d) => [d.id, d]));
    const ratingByDriver = new Map(ratingAgg.map((r) => [r.driverId, { avg: r._avg.stars, count: r._count.stars }]));

    // One estimate for the whole list — it's time-of-day-based, not
    // per-jeepney, so there's no reason to recompute it per row (see
    // lib/trafficEstimate.ts's own doc comment on why this is an
    // estimate, not measured data).
    const trafficCondition = estimateTrafficCondition();

    const jeepneys = trips
      .map((trip) => {
        const driver = driversById.get(trip.driverId);
        if (!driver || !driver.isActive) return null;
        const distance = distanceMeters(query.lat, query.lng, trip.currentLat!, trip.currentLng!);
        if (distance > NEARBY_RADIUS_METERS) return null;
        const ratingInfo = ratingByDriver.get(trip.driverId);
        return {
          tripId: trip.id,
          driverName: driver.fullName,
          plateNumber: driver.plateNumber,
          photoUrl: driver.photoUrl,
          route: trip.route,
          lat: trip.currentLat,
          lng: trip.currentLng,
          distanceMeters: Math.round(distance),
          etaMinutes: estimateEtaMinutes(distance),
          trafficCondition,
          averageRating: ratingInfo?.avg ?? null,
          ratingCount: ratingInfo?.count ?? 0,
        };
      })
      .filter((j): j is NonNullable<typeof j> => j !== null)
      .sort((a, b) => a.distanceMeters - b.distanceMeters);

    res.json({ jeepneys });
  } catch (err) {
    next(err);
  }
});

const jeepneyRouteQuerySchema = z.object({
  tripId: z.string().trim().min(1),
  lat: z.coerce.number().min(-90).max(90),
  lng: z.coerce.number().min(-180).max(180),
});

// The "follow this jeepney" view's own poll target — deliberately
// separate from the list above rather than folded into it. The list is
// polled every few seconds for potentially many jeepneys at once, so it
// deliberately keeps the cheap straight-line estimate; this endpoint is
// only ever polled for the *one* jeepney a commuter has actually
// selected, so it's the one place worth paying for a real routed
// distance/duration (see lib/routingService.ts) — falling back to the
// same straight-line estimate as the list if that's ever unavailable.
router.get('/jeepney-route', requireAuth('commuter'), async (req, res, next) => {
  try {
    const query = jeepneyRouteQuerySchema.parse(req.query);
    const since = new Date(Date.now() - NEARBY_STALENESS_MS);

    const trip = await prisma.trip.findFirst({
      where: {
        id: query.tripId,
        status: 'ACTIVE',
        currentLat: { not: null },
        currentLng: { not: null },
        locationUpdatedAt: { gte: since },
      },
    });
    if (!trip) {
      res.status(404).json({ error: 'This jeepney is no longer available.' });
      return;
    }

    const driver = await prisma.driver.findUnique({ where: { id: trip.driverId } });
    if (!driver || !driver.isActive) {
      res.status(404).json({ error: 'This jeepney is no longer available.' });
      return;
    }

    const from = { lat: query.lat, lng: query.lng };
    const to = { lat: trip.currentLat!, lng: trip.currentLng! };
    const routed = await getRoute(from, to);

    const distance = routed ? routed.distanceMeters : distanceMeters(from.lat, from.lng, to.lat, to.lng);
    const etaMinutes = routed ? Math.max(1, Math.round(routed.durationSeconds / 60)) : estimateEtaMinutes(distance);

    res.json({
      tripId: trip.id,
      driverName: driver.fullName,
      plateNumber: driver.plateNumber,
      route: trip.route,
      lat: trip.currentLat,
      lng: trip.currentLng,
      distanceMeters: Math.round(distance),
      etaMinutes,
      trafficCondition: estimateTrafficCondition(),
    });
  } catch (err) {
    next(err);
  }
});

// Whether this commuter is already mid-trip — an open TripBoarding
// (alightedAt still null) on a Trip that's still ACTIVE. Lets the app
// resume the live boarding-status view on launch instead of only ever
// reaching it by walking through the booking flow in that same session
// (e.g. after a force-close, or a trip boarded on another device).
router.get('/active-trip', requireAuth('commuter'), async (req, res, next) => {
  try {
    const boarding = await prisma.tripBoarding.findFirst({
      where: { commuterId: req.auth!.sub, alightedAt: null },
      orderBy: { boardedAt: 'desc' },
    });
    if (!boarding) {
      res.json({ activeTrip: null });
      return;
    }

    const trip = await prisma.trip.findUnique({ where: { id: boarding.tripId } });
    if (!trip || trip.status !== 'ACTIVE') {
      res.json({ activeTrip: null });
      return;
    }

    const driver = await prisma.driver.findUnique({ where: { id: trip.driverId } });
    if (!driver) {
      res.json({ activeTrip: null });
      return;
    }

    const ratingInfo = await prisma.rating.aggregate({
      where: { driverId: driver.id },
      _avg: { stars: true },
      _count: { stars: true },
    });

    res.json({
      activeTrip: {
        tripId: trip.id,
        // The specific ride (see TripBoarding's doc comment) — what the app
        // needs to cancel it or file it in Trip History.
        boardingId: boarding.id,
        route: trip.route,
        driverName: driver.fullName,
        plateNumber: driver.plateNumber,
        photoUrl: driver.photoUrl,
        averageRating: ratingInfo._avg.stars,
        ratingCount: ratingInfo._count.stars,
        riders: boarding.riders ?? 1,
        boardedAt: boarding.boardedAt,
        // The jeepney's live position — same currentLat/currentLng the
        // driver's own location pings keep fresh (see PATCH
        // /api/driver/trips/:id/location) — lets the boarding-status
        // screen show the jeepney actually moving, not just a static pin.
        lat: trip.currentLat,
        lng: trip.currentLng,
      },
    });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// BOARDING — a commuter scanning a driver's QR code while logged in. This
// is the real "I'm on this jeepney" signal (see TripBoarding's doc comment
// in schema.prisma); GET /api/driver/verify-qr/:token stays public/anonymous
// for just previewing who a QR belongs to before deciding to ride.
// ---------------------------------------------------------------------------

// Boarding is GPS-verified (see lib/boarding.ts): POST /board only opens a
// PENDING request; the app then keeps sending fresh readings to
// POST /board/requests/:id/readings until the server answers CONFIRMED or
// FAILED. The proximity distance and the other limits are admin-configurable
// settings (lib/settings.ts), not constants here.

const gpsFields = {
  accuracy: z.coerce.number().min(0).optional(),
  fixAgeSeconds: z.coerce.number().min(0).optional(),
};

const boardSchema = z
  .object({
    qrToken: z.string().trim().min(1).optional(),
    /// Set instead of qrToken when boarding is triggered by proximity match
    /// rather than a scan — the app already has this from GET
    /// /nearby-jeepneys, so there's no code to decode.
    tripId: z.string().trim().min(1).optional(),
    lat: z.coerce.number().min(-90).max(90),
    lng: z.coerce.number().min(-180).max(180),
    riders: z.number().int().min(1).max(20).default(1),
    /// Idempotency key: a retried request with the same key is the same request.
    clientRequestId: z.string().trim().min(1).max(100).optional(),
    ...gpsFields,
  })
  .refine((data) => !!data.qrToken || !!data.tripId, {
    message: 'Either a QR token or a trip id is required.',
    path: ['qrToken'],
  });

const readingSchema = z.object({
  lat: z.coerce.number().min(-90).max(90),
  lng: z.coerce.number().min(-180).max(180),
  ...gpsFields,
});

router.post('/board', requireAuth('commuter'), async (req, res, next) => {
  try {
    const body = boardSchema.parse(req.body);
    const commuterId = req.auth!.sub;

    // Older app builds expect an instant "boarded" answer, which would put them
    // on a screen claiming they're on board while nothing is counted. Make them
    // update instead of silently misbehaving.
    if (!body.clientRequestId) {
      res.status(426).json({
        error: 'Please update ManibelApp to board a jeepney.',
        code: 'APP_UPDATE_REQUIRED',
      });
      return;
    }

    let trip;
    if (body.qrToken) {
      const driver = await prisma.driver.findUnique({ where: { qrToken: body.qrToken } });
      if (!driver) {
        res.status(404).json({ error: 'This QR code is not recognized.' });
        return;
      }
      trip = await prisma.trip.findFirst({ where: { driverId: driver.id, status: 'ACTIVE' } });
    } else {
      trip = await prisma.trip.findFirst({ where: { id: body.tripId, status: 'ACTIVE' } });
    }
    if (!trip) {
      res.status(409).json({ error: "This driver doesn't have an active trip right now." });
      return;
    }

    const reading = { lat: body.lat, lng: body.lng, accuracy: body.accuracy, fixAgeSeconds: body.fixAgeSeconds };
    const settings = await getSettings();
    const respond = (view: ReturnType<typeof toBoardingRequestView>) =>
      res.json({ ...view, boarded: view.status === 'CONFIRMED' });

    // A retry of the same press — same request, never a second one.
    const sameKey = await prisma.boardingRequest.findUnique({
      where: { commuterId_clientRequestId: { commuterId, clientRequestId: body.clientRequestId } },
    });
    if (sameKey) {
      const view =
        sameKey.status === 'PENDING'
          ? await submitBoardingReading(sameKey.id, commuterId, reading)
          : toBoardingRequestView(sameKey, settings);
      // A finished request being re-sent is a duplicate, never a second count.
      res.json({ ...view!, boarded: view!.status === 'CONFIRMED', duplicate: sameKey.status !== 'PENDING' });
      return;
    }

    // Already riding this jeepney — report it, don't count again.
    const open = await prisma.tripBoarding.findFirst({
      where: { tripId: trip.id, commuterId, alightedAt: null },
    });
    if (open) {
      res.json({
        requestId: null,
        status: 'CONFIRMED',
        outcome: 'DUPLICATE',
        duplicate: true,
        boarded: true,
        message: "You're already on board this jeepney.",
        tripId: trip.id,
        boardingId: open.id,
      });
      return;
    }

    // Only one pending request per commuter: pressing Board again on the same
    // jeepney continues it; a request for a different jeepney replaces it.
    // First close out anything overdue, so a stale request is never resumed.
    await expireStaleRequests();
    const pending = await prisma.boardingRequest.findFirst({ where: { commuterId, status: 'PENDING' } });
    if (pending && pending.tripId === trip.id) {
      respond((await submitBoardingReading(pending.id, commuterId, reading))!);
      return;
    }
    if (pending) {
      await prisma.boardingRequest.updateMany({
        where: { id: pending.id, status: 'PENDING' },
        data: { status: 'CANCELLED', resolvedAt: new Date() },
      });
    }

    // Fail fast when it's already full — the authoritative check still happens
    // again under lock at confirmation.
    if (trip.vehicleId) {
      const occ = await getOccupancy(prisma, trip.id, settings);
      if (!occ || occ.seatingCapacity === null) {
        res.status(409).json({ error: boardingMessage('CAPACITY_UNKNOWN'), code: 'CAPACITY_UNKNOWN' });
        return;
      }
      if (occ.totalPassengers + body.riders > occ.seatingCapacity) {
        res.status(409).json({
          error:
            occ.remainingSeats === 0
              ? boardingMessage('JEEPNEY_FULL')
              : `Only ${occ.remainingSeats} seat${occ.remainingSeats === 1 ? '' : 's'} left, but you're boarding with ${body.riders}.`,
          code: 'JEEPNEY_FULL',
          outcome: 'FULL',
        });
        return;
      }
    }

    let created;
    try {
      created = await prisma.boardingRequest.create({
        data: {
          commuterId,
          tripId: trip.id,
          vehicleId: trip.vehicleId,
          riders: body.riders,
          clientRequestId: body.clientRequestId,
          expiresAt: new Date(Date.now() + (settings.boardingRequestTtlSeconds as number) * 1000),
        },
      });
    } catch (err) {
      // Two presses raced; the unique indexes let exactly one in. Continue that one.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const winner = await prisma.boardingRequest.findFirst({ where: { commuterId, status: 'PENDING' } });
        if (winner) {
          respond((await submitBoardingReading(winner.id, commuterId, reading))!);
          return;
        }
      }
      throw err;
    }

    respond((await submitBoardingReading(created.id, commuterId, reading))!);
  } catch (err) {
    next(err);
  }
});

// Fresh GPS reading for a pending request — the app sends these every couple
// of seconds while "Verifying…" is showing.
router.post('/board/requests/:id/readings', requireAuth('commuter'), async (req, res, next) => {
  try {
    const id: string = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const body = readingSchema.parse(req.body);
    const view = await submitBoardingReading(id, req.auth!.sub, body);
    if (!view) {
      res.status(404).json({ error: 'Boarding request not found.' });
      return;
    }
    res.json({ ...view, boarded: view.status === 'CONFIRMED' });
  } catch (err) {
    next(err);
  }
});

router.get('/board/requests/:id', requireAuth('commuter'), async (req, res, next) => {
  try {
    const id: string = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    await expireIfDue(id);
    const request = await prisma.boardingRequest.findUnique({ where: { id } });
    if (!request || request.commuterId !== req.auth!.sub) {
      res.status(404).json({ error: 'Boarding request not found.' });
      return;
    }
    const view = toBoardingRequestView(request, await getSettings());
    res.json({ ...view, boarded: view.status === 'CONFIRMED' });
  } catch (err) {
    next(err);
  }
});

// Presence check after boarding — the app sends a fresh reading every few
// seconds while the "on board" screen is open. Positive evidence that the
// commuter is nowhere near the jeepney releases them from the count (see
// lib/presence.ts); silence never does.
router.post('/board/presence', requireAuth('commuter'), async (req, res, next) => {
  try {
    const body = readingSchema.parse(req.body);
    res.json(await submitPresenceReading(req.auth!.sub, body));
  } catch (err) {
    next(err);
  }
});

// Backing out before verification finished. Only a PENDING request can be
// cancelled here — once CONFIRMED the commuter is a passenger and uses the
// existing ride cancel / Para Po instead.
router.post('/board/requests/:id/cancel', requireAuth('commuter'), async (req, res, next) => {
  try {
    const id: string = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const request = await prisma.boardingRequest.findUnique({ where: { id } });
    if (!request || request.commuterId !== req.auth!.sub) {
      res.status(404).json({ error: 'Boarding request not found.' });
      return;
    }
    if (request.status === 'CONFIRMED') {
      res.status(409).json({ error: "You're already on board. Use Cancel Ride if you didn't ride.", code: 'ALREADY_CONFIRMED' });
      return;
    }
    await prisma.boardingRequest.updateMany({
      where: { id, status: 'PENDING' },
      data: { status: 'CANCELLED', resolvedAt: new Date() },
    });
    const fresh = await prisma.boardingRequest.findUnique({ where: { id } });
    res.json(toBoardingRequestView(fresh!, await getSettings()));
  } catch (err) {
    next(err);
  }
});

// Tapping "Para Po" in the booking flow — the app's existing "I'm about to
// get off" signal. Marks this commuter's current boarding(s) as alighted
// so they drop off the admin's "Currently On Board" list right away,
// instead of only when the whole trip ends. No trip id is required from
// the client — a commuter can only realistically be on one active trip's
// boarding list at a time, so this just clears whichever one(s) match.
router.post('/alight', requireAuth('commuter'), async (req, res, next) => {
  try {
    const activeTripIds = (await prisma.trip.findMany({ where: { status: 'ACTIVE' }, select: { id: true } })).map(
      (t) => t.id,
    );
    const openBoardings = await prisma.tripBoarding.findMany({
      where: { commuterId: req.auth!.sub, tripId: { in: activeTripIds }, alightedAt: null },
      select: { tripId: true },
    });
    const updated = await prisma.tripBoarding.updateMany({
      where: { commuterId: req.auth!.sub, tripId: { in: activeTripIds }, alightedAt: null },
      data: { alightedAt: new Date(), status: 'COMPLETED' },
    });

    // Only when this call actually closed out a boarding — a stray/repeat
    // "Para Po" tap with nothing open shouldn't notify.
    if (updated.count > 0) {
      await notifyCommuter({
        recipientId: req.auth!.sub,
        title: 'Trip Completed',
        message: 'Your trip has ended. Thanks for riding with ManibelApp!',
        type: 'TRIP_COMPLETED',
        referenceId: openBoardings[0]?.tripId,
      });
    }

    res.json({ alighted: true });
  } catch (err) {
    next(err);
  }
});

// A commuter backing out after boarding — they scanned/confirmed a jeepney
// but didn't actually ride it. Distinct from /alight above: that's "I rode it
// and I'm getting off" (COMPLETED, prompts a rating), this is "I never really
// took this ride" (CANCELLED, nothing to rate or report).
//
// The boarding row is kept — only its status flips — so it stays in the
// commuter's Trip History as Cancelled. It's also closed out (alightedAt set)
// the same way a completed ride is, which is what makes every existing "who is
// currently on board" query (admin Passenger Monitoring, the driver's
// end-of-trip cascade, /active-trip) stop counting them without needing to
// know about cancellations at all. Never touches the driver's Trip itself:
// one passenger cancelling must not end the jeepney's shift.
const cancelBoardingSchema = z.object({
  // Which ride to cancel. Optional — a commuter can only be on one jeepney at
  // a time, so omitting it cancels whichever boarding is currently open.
  boardingId: z.string().trim().min(1).optional(),
});

router.post('/board/cancel', requireAuth('commuter'), async (req, res, next) => {
  try {
    const body = cancelBoardingSchema.parse(req.body ?? {});

    const boarding = await prisma.tripBoarding.findFirst({
      where: {
        commuterId: req.auth!.sub,
        ...(body.boardingId ? { id: body.boardingId } : {}),
      },
      orderBy: { boardedAt: 'desc' },
    });
    if (!boarding) {
      res.status(404).json({ error: "We couldn't find that ride." });
      return;
    }

    // Already closed out (rode it, driver ended the trip, or already
    // cancelled) — a repeat cancel tap is a harmless no-op, but a finished
    // ride can't be turned into a cancelled one after the fact.
    if (boarding.status === 'CANCELLED') {
      res.json({ cancelled: true, boardingId: boarding.id, status: boarding.status });
      return;
    }
    if (boarding.alightedAt !== null || boarding.status !== 'BOARDED') {
      res.status(409).json({ error: 'This ride has already ended, so it can no longer be cancelled.' });
      return;
    }

    // updateMany with the still-open guard, not update — if the driver ends
    // the trip (closing this boarding as COMPLETED) between the read above
    // and this write, that must win rather than being silently overwritten.
    const now = new Date();
    const result = await prisma.tripBoarding.updateMany({
      where: { id: boarding.id, alightedAt: null, status: 'BOARDED' },
      data: { status: 'CANCELLED', cancelledAt: now, alightedAt: now },
    });
    if (result.count === 0) {
      res.status(409).json({ error: 'This ride has already ended, so it can no longer be cancelled.' });
      return;
    }

    res.json({ cancelled: true, boardingId: boarding.id, status: 'CANCELLED' });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// DEMAND SIGNALS — a commuter tapping "Request a ride here" from the live
// map. Anonymous by design (see DemandSignal's doc comment in
// schema.prisma): commuterId is stored so a repeat/duplicate ping could
// theoretically be de-duped later, but no GET endpoint (admin or driver)
// ever returns it — both only ever return grid-cell clusters.
// ---------------------------------------------------------------------------

const demandSignalSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  route: z.string().trim().min(1).optional(),
  // How many people this commuter is requesting a ride for — a cluster's
  // displayed passenger count sums this instead of counting rows, so a
  // group of 4 booked from one account reads as 4 waiting, not 1.
  partySize: z.number().int().min(1).default(1),
});

router.post('/demand-signals', requireAuth('commuter'), async (req, res, next) => {
  try {
    const body = demandSignalSchema.parse(req.body);

    // At most one *outstanding* (unfulfilled) signal per commuter — the
    // booking flow re-sends this every 2 minutes while still looking
    // (see jeepney_booking_flow_screen.dart) to keep a genuinely-waiting
    // commuter visible past the staleness window; refreshing the existing
    // row in place (rather than creating another) keeps a cluster's count
    // meaning "party sizes of N distinct people," not "N pings from
    // however-many people."
    // Self-healing: if more than one unfulfilled row somehow already
    // exists for this commuter (e.g. a duplicate created before this
    // dedup logic existed), every send here collapses back down to one —
    // the newest is refreshed, any older ones are cleaned up.
    const existing = await prisma.demandSignal.findMany({
      where: { commuterId: req.auth!.sub, fulfilledAt: null },
      orderBy: { createdAt: 'desc' },
    });

    if (existing.length > 0) {
      const [keep, ...duplicates] = existing;
      await prisma.$transaction([
        prisma.demandSignal.update({
          where: { id: keep.id },
          data: {
            lat: body.lat,
            lng: body.lng,
            route: body.route ?? keep.route,
            partySize: body.partySize,
            createdAt: new Date(),
          },
        }),
        ...(duplicates.length > 0
          ? [prisma.demandSignal.deleteMany({ where: { id: { in: duplicates.map((d) => d.id) } } })]
          : []),
      ]);
    } else {
      await prisma.demandSignal.create({
        data: {
          commuterId: req.auth!.sub,
          lat: body.lat,
          lng: body.lng,
          route: body.route,
          partySize: body.partySize,
        },
      });
    }

    res.status(201).json({ message: 'Signal sent.' });
  } catch (err) {
    next(err);
  }
});

// Called when a commuter stops looking without boarding — backed out of
// the booking flow, or left it another way (see _stopDemandSignalKeepAlive
// in jeepney_booking_flow_screen.dart). Without this, their last-sent
// signal would just sit there showing as "still waiting" on admin/driver
// maps for up to DEMAND_SIGNAL_WINDOW_MS after they've actually given up.
// A no-op if they already boarded (see fulfilledAt's doc comment in
// schema.prisma) — nothing outstanding left to cancel in that case.
router.post('/demand-signals/cancel', requireAuth('commuter'), async (req, res, next) => {
  try {
    await prisma.demandSignal.updateMany({
      where: { commuterId: req.auth!.sub, fulfilledAt: null },
      data: { fulfilledAt: new Date() },
    });
    res.json({ message: 'Signal cancelled.' });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// TRIP HISTORY — the commuter's own real boardings (see TripBoarding's doc
// comment in schema.prisma), joined with the trip/driver they rode with.
// Backs CommuterHistoryScreen, which used to be SharedPreferences-only.
// There's no fare/payment feature in this app — riders is a headcount
// only, same reasoning as DriverDailyLog's own earnings staying
// self-reported cash with no payment system behind it.
// ---------------------------------------------------------------------------

const tripHistoryQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(366).default(90),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(100),
});

router.get('/trips', requireAuth('commuter'), async (req, res, next) => {
  try {
    const query = tripHistoryQuerySchema.parse(req.query);
    const since = new Date();
    since.setDate(since.getDate() - query.days);
    const where = { commuterId: req.auth!.sub, boardedAt: { gte: since } };

    const [boardings, totalTrips] = await Promise.all([
      prisma.tripBoarding.findMany({
        where,
        orderBy: { boardedAt: 'desc' },
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
      }),
      prisma.tripBoarding.count({ where }),
    ]);
    const totalPages = Math.max(1, Math.ceil(totalTrips / query.pageSize));
    if (boardings.length === 0) {
      res.json({ trips: [], currentPage: query.page, pageSize: query.pageSize, totalTrips, totalPages, hasNextPage: false });
      return;
    }

    const tripIds = boardings.map((b) => b.tripId);
    const trips = await prisma.trip.findMany({ where: { id: { in: tripIds } } });
    const tripsById = new Map(trips.map((t) => [t.id, t]));

    const driverIds = [...new Set(trips.map((t) => t.driverId))];
    const drivers = await prisma.driver.findMany({ where: { id: { in: driverIds } } });
    const driversById = new Map(drivers.map((d) => [d.id, d]));

    const [ratingAgg, myRatings, myComplaints] = await Promise.all([
      prisma.rating.groupBy({ by: ['driverId'], where: { driverId: { in: driverIds } }, _avg: { stars: true }, _count: { stars: true } }),
      prisma.rating.findMany({ where: { tripId: { in: tripIds }, commuterId: req.auth!.sub }, select: { tripId: true, stars: true } }),
      prisma.complaint.findMany({ where: { tripId: { in: tripIds }, complainantId: req.auth!.sub }, select: { tripId: true } }),
    ]);
    const ratingByDriver = new Map(ratingAgg.map((r) => [r.driverId, { avg: r._avg.stars, count: r._count.stars }]));
    // The commuter's own star rating for a trip, keyed by tripId — distinct
    // from ratingByDriver's aggregate above. Lets Trip History redraw the
    // exact stars given rather than just a boolean "already rated" (see
    // [alreadyRated] below, still needed for the disabled/no-op check).
    const myRatingByTripId = new Map(myRatings.map((r) => [r.tripId, r.stars]));
    const ratedTripIds = new Set(myRatings.map((r) => r.tripId));
    const reportedTripIds = new Set(myComplaints.map((c) => c.tripId).filter((id): id is string => id !== null));

    const result = boardings
      .map((b) => {
        const trip = tripsById.get(b.tripId);
        if (!trip) return null;
        const driver = driversById.get(trip.driverId);
        const ratingInfo = ratingByDriver.get(trip.driverId);
        return {
          // The real per-ride identity — see boardingId's doc comment on
          // POST /board above. tripId alone can't tell two rides on the
          // same driver's Trip apart.
          boardingId: b.id,
          tripId: trip.id,
          driverId: trip.driverId,
          driverName: driver?.fullName ?? 'Unknown driver',
          plateNumber: driver?.plateNumber ?? '—',
          photoUrl: driver?.photoUrl ?? null,
          route: trip.route,
          boardedAt: b.boardedAt,
          alightedAt: b.alightedAt,
          // BOARDED | COMPLETED | CANCELLED — what Trip History labels each
          // ride with. A cancelled ride is kept, not hidden (see POST
          // /board/cancel).
          status: b.status,
          cancelledAt: b.cancelledAt,
          // Whether Cancel still makes sense for this ride: only while the
          // commuter is genuinely still on board a trip that's still running.
          canCancel: b.status === 'BOARDED' && b.alightedAt === null && trip.status === 'ACTIVE',
          // Null on boardings from before this column existed (see
          // TripBoarding's doc comment) — the client falls back to
          // whatever it has cached locally in that case.
          riders: b.riders,
          driverAverageRating: ratingInfo?.avg ?? null,
          driverRatingCount: ratingInfo?.count ?? 0,
          alreadyRated: ratedTripIds.has(trip.id),
          alreadyReported: reportedTripIds.has(trip.id),
          myRating: myRatingByTripId.get(trip.id) ?? null,
        };
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

    res.json({
      trips: result,
      currentPage: query.page,
      pageSize: query.pageSize,
      totalTrips,
      totalPages,
      hasNextPage: query.page < totalPages,
    });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// SCAN DRIVER QR — the commuter side menu's "Scan Driver QR": identify a
// driver from the QR on their jeepney (the same backend-issued qrToken the
// booking flow scans, see GET /api/driver/verify-qr) so the commuter can rate
// or report them. Authenticated, unlike verify-qr, because it also answers
// "which of MY rides can I rate this driver for" — and a token is only ever
// looked up, never trusted: an unknown/forged one is a plain 404 and reveals
// nothing about any driver.
// ---------------------------------------------------------------------------

router.get('/driver-by-qr/:token', requireAuth('commuter'), async (req, res, next) => {
  try {
    const token: string = Array.isArray(req.params.token) ? req.params.token[0] : req.params.token;
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(token)) {
      res.status(404).json({ error: 'This QR code is not recognized.' });
      return;
    }

    const driver = await prisma.driver.findUnique({ where: { qrToken: token } });
    if (!driver || !driver.isActive) {
      res.status(404).json({ error: 'This QR code is not recognized.' });
      return;
    }

    const ratingInfo = await prisma.rating.aggregate({
      where: { driverId: driver.id },
      _avg: { stars: true },
      _count: { stars: true },
    });

    // The route they're running right now, else the one on their latest trip.
    const latestTrip = await prisma.trip.findFirst({
      where: { driverId: driver.id },
      orderBy: [{ status: 'asc' }, { startedAt: 'desc' }],
      select: { route: true },
    });

    // Rides this commuter really took with this driver (a cancelled boarding
    // means they never rode) — the same proof POST /trips/:tripId/rating
    // demands. The newest not-yet-rated one is what a scan-to-rate attaches
    // to; if every one is already rated, alreadyRated says so.
    const boardings = await prisma.tripBoarding.findMany({
      where: { commuterId: req.auth!.sub, status: { not: 'CANCELLED' } },
      orderBy: { boardedAt: 'desc' },
      take: 100,
      select: { tripId: true },
    });
    const tripIds = [...new Set(boardings.map((b) => b.tripId))];
    const theirTrips = tripIds.length
      ? await prisma.trip.findMany({
          where: { id: { in: tripIds }, driverId: driver.id },
          orderBy: { startedAt: 'desc' },
          select: { id: true },
        })
      : [];
    const rated = theirTrips.length
      ? await prisma.rating.findMany({
          where: { commuterId: req.auth!.sub, tripId: { in: theirTrips.map((t) => t.id) } },
          select: { tripId: true },
        })
      : [];
    const ratedIds = new Set(rated.map((r) => r.tripId));
    const ratableTrip = theirTrips.find((t) => !ratedIds.has(t.id));

    // Deliberately the same narrow shape verify-qr exposes — never the mobile
    // number, date of birth, license or internal ids.
    res.json({
      driver: {
        driverId: driver.driverId,
        fullName: driver.fullName,
        plateNumber: driver.plateNumber,
        photoUrl: driver.photoUrl,
        averageRating: ratingInfo._avg.stars,
        ratingCount: ratingInfo._count.stars,
        route: latestTrip?.route ?? null,
      },
      // null when they've never ridden with this driver — the app then
      // explains rating needs a ride, while reporting stays available.
      ratableTripId: ratableTrip?.id ?? null,
      alreadyRated: !ratableTrip && theirTrips.length > 0,
    });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// RATINGS — a commuter rating the driver of one specific trip they actually
// boarded (see Rating's doc comment in schema.prisma). One per trip.
// ---------------------------------------------------------------------------

const ratingSchema = z.object({
  stars: z.number().int().min(1).max(5),
  comment: z.string().trim().max(500).optional(),
});

router.post('/trips/:tripId/rating', requireAuth('commuter'), async (req, res, next) => {
  try {
    const tripId: string = Array.isArray(req.params.tripId) ? req.params.tripId[0] : req.params.tripId;
    const body = ratingSchema.parse(req.body);

    // Rides this trip more than once now creates more than one row (see
    // TripBoarding's doc comment) — any one of them is proof enough that
    // this commuter actually rode with this driver on this trip.
    const boarding = await prisma.tripBoarding.findFirst({
      // A cancelled boarding means they never actually rode — not proof
      // enough to rate the driver.
      where: { tripId, commuterId: req.auth!.sub, status: { not: 'CANCELLED' } },
    });
    if (!boarding) {
      res.status(404).json({ error: "You didn't board this trip." });
      return;
    }

    const existing = await prisma.rating.findUnique({
      where: { tripId_commuterId: { tripId, commuterId: req.auth!.sub } },
    });
    if (existing) {
      res.status(409).json({ error: "You've already rated this trip." });
      return;
    }

    const trip = await prisma.trip.findUnique({ where: { id: tripId } });
    if (!trip) {
      res.status(404).json({ error: 'Trip not found.' });
      return;
    }

    const rating = await prisma.rating.create({
      data: {
        tripId,
        driverId: trip.driverId,
        commuterId: req.auth!.sub,
        stars: body.stars,
        comment: body.comment ?? null,
      },
    });

    // Also pushed locally the instant this succeeds, for zero-latency
    // feedback (see RATING_SUBMITTED in jeepney_booking_flow_screen.dart /
    // commuter_history_screen.dart) — matching type+referenceId here lets
    // the notifications feed de-dup the two into one entry once this
    // server copy syncs in, rather than showing both forever.
    await notifyCommuter({
      recipientId: req.auth!.sub,
      title: 'Thank You For Rating!',
      message: 'Thank you! Your rating helps improve our service.',
      type: 'RATING_SUBMITTED',
      referenceId: tripId,
    });

    res.status(201).json({ rating: { id: rating.id, stars: rating.stars, comment: rating.comment, createdAt: rating.createdAt } });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// COMPLAINTS — filed against a driver by plate number, since there's no
// per-trip passenger manifest to pick a driver from (see Trip's doc
// comment in schema.prisma). multipart/form-data so an optional photo can
// ride along with it, same reasoning as the photo-upload endpoints above.
// [tripId] is optional — set when filed from Trip History (where the
// commuter picked one particular ride), left out from the general "File a
// Complaint" flow (where they only know the driver's plate).
// ---------------------------------------------------------------------------

const COMPLAINT_TYPES = ['Reckless Driving', 'Overcharging', 'Rude Behavior', 'Route Deviation', 'Short-Tripping', 'Other'] as const;

const complaintSchema = z.object({
  plateNumber: z.string().trim().min(1),
  tripId: z.string().trim().min(1).optional(),
  complaintType: z.enum(COMPLAINT_TYPES),
  description: z.string().trim().min(1).max(2000),
});

router.post('/complaints', requireAuth('commuter'), (req, res, next) => {
  uploadComplaintAttachment(req, res, async (err) => {
    if (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Upload failed.' });
      return;
    }

    try {
      const body = complaintSchema.parse(req.body);
      const plateNumber = normalizePlateNumber(body.plateNumber);

      // A driver can have several jeepneys, so resolve who was actually
      // driving this plate (named trip, active trip, latest trip, assignment).
      const resolved = await resolveDriverForPlate(plateNumber, body.tripId);
      if (!resolved) {
        res.status(404).json({ error: `No driver found with plate number ${plateNumber}.` });
        return;
      }
      const driver = resolved.driver;

      const attachmentUrl = req.file
        ? await uploadBufferToCloudinary(req.file.buffer, 'complaint-attachments')
        : null;
      const complaint = await prisma.complaint.create({
        data: {
          complainantId: req.auth!.sub,
          driverId: driver.id,
          tripId: body.tripId ?? null,
          complaintType: body.complaintType,
          description: body.description,
          attachmentUrl,
        },
      });

      // Short-tripping is tracked as its own reviewable incident (driver must
      // explain; counts toward a restriction only once a reviewer confirms it).
      if (body.complaintType === SHORT_TRIPPING_COMPLAINT_TYPE) {
        await openIncidentFromComplaint(complaint);
      }

      await notifyDriver({
        recipientId: driver.id,
        title: 'A complaint was filed against you',
        message: `${body.complaintType} — plate ${plateNumber}.`,
      });

      await notifyAdmin({
        title: 'New complaint filed',
        message: `${body.complaintType} against ${plateNumber} — needs review.`,
        type: 'COMPLAINT_FILED',
        referenceId: complaint.id,
      });

      // Also pushed locally for the filer the instant this succeeds (see
      // "Report Received" in jeepney_booking_flow_screen.dart /
      // commuter_history_screen.dart) — same type+referenceId as above so
      // the notifications feed de-dups the local and server copies into
      // one entry.
      await notifyCommuter({
        recipientId: req.auth!.sub,
        title: 'Report Received',
        message: `Your report about ${driver.fullName} has been received. Thank you for helping us improve.`,
        type: 'COMPLAINT_FILED',
        referenceId: complaint.id,
      });

      res.status(201).json({ complaint: { id: complaint.id, status: complaint.status, createdAt: complaint.createdAt } });
    } catch (err2) {
      next(err2);
    }
  });
});

// ---------------------------------------------------------------------------
// NOTIFICATIONS — server-triggered async events (see Notification's doc
// comment in schema.prisma). Kept separate from each app's own local,
// client-generated notifications (trip completed, etc.) — the app merges
// both feeds together.
// ---------------------------------------------------------------------------

const notificationsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
});

router.get('/notifications', requireAuth('commuter'), async (req, res, next) => {
  try {
    const query = notificationsQuerySchema.parse(req.query);
    const where = { recipientId: req.auth!.sub };
    const [notifications, totalNotifications] = await Promise.all([
      prisma.commuterNotification.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
      }),
      prisma.commuterNotification.count({ where }),
    ]);
    const totalPages = Math.max(1, Math.ceil(totalNotifications / query.pageSize));
    res.json({
      notifications,
      currentPage: query.page,
      pageSize: query.pageSize,
      totalNotifications,
      totalPages,
      hasNextPage: query.page < totalPages,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/notifications/mark-read', requireAuth('commuter'), async (req, res, next) => {
  try {
    await prisma.commuterNotification.updateMany({
      where: { recipientId: req.auth!.sub, isRead: false },
      data: { isRead: true },
    });
    res.json({ message: 'Marked read.' });
  } catch (err) {
    next(err);
  }
});

// "Clear All" — a real delete, not a soft-dismiss; there's no undo, same
// as the rest of this app's delete actions. Only ever clears this
// commuter's own notifications (recipientId scoped), never anyone else's.
router.delete('/notifications', requireAuth('commuter'), async (req, res, next) => {
  try {
    await prisma.commuterNotification.deleteMany({ where: { recipientId: req.auth!.sub } });
    res.json({ message: 'Notifications cleared.' });
  } catch (err) {
    next(err);
  }
});

export default router;
