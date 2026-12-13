import type { Response } from 'express';
import { prisma } from './prisma';

/** Account lockout after repeated wrong passwords (control C1, risk R2).
 * MAX_FAILED consecutive failures lock the account for LOCK_MINUTES; a
 * successful login clears the counter. Sits on top of the per-IP
 * rate limit (middleware/rateLimit.ts), which can't stop a distributed
 * attack on one account. Trade-off: someone who knows a number can keep it
 * locked out — accepted because the lock is short. */
export const MAX_FAILED = Number(process.env.LOGIN_MAX_FAILED ?? 5);
export const LOCK_MINUTES = Number(process.env.LOGIN_LOCK_MINUTES ?? 15);

export type AccountKind = 'commuter' | 'driver' | 'admin';

// One tiny delegate per table so the logic is written once.
function table(kind: AccountKind) {
  const t = (kind === 'commuter' ? prisma.commuter : kind === 'driver' ? prisma.driver : prisma.admin) as unknown as {
    update(args: { where: { id: string }; data: Record<string, unknown>; select?: Record<string, boolean> }): Promise<{
      failedLoginCount: number;
    }>;
  };
  return t;
}

/** If the account is locked, sends 429 ACCOUNT_LOCKED and returns true. */
export function rejectIfLocked(res: Response, account: { lockedUntil: Date | null }): boolean {
  if (!account.lockedUntil || account.lockedUntil.getTime() <= Date.now()) return false;
  const minutes = Math.max(1, Math.ceil((account.lockedUntil.getTime() - Date.now()) / 60000));
  res.status(429).json({
    error: `Too many failed attempts. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`,
    code: 'ACCOUNT_LOCKED',
  });
  return true;
}

/** Call after a wrong password. Locks the account once MAX_FAILED is reached. */
export async function recordFailedLogin(kind: AccountKind, id: string): Promise<void> {
  const { failedLoginCount } = await table(kind).update({
    where: { id },
    data: { failedLoginCount: { increment: 1 } },
    select: { failedLoginCount: true },
  });
  if (failedLoginCount >= MAX_FAILED) {
    await table(kind).update({
      where: { id },
      data: { failedLoginCount: 0, lockedUntil: new Date(Date.now() + LOCK_MINUTES * 60000) },
    });
  }
}

/** Call after a correct password. */
export async function clearFailedLogins(kind: AccountKind, id: string, current: { failedLoginCount: number; lockedUntil: Date | null }): Promise<void> {
  if (current.failedLoginCount === 0 && !current.lockedUntil) return;
  await table(kind).update({ where: { id }, data: { failedLoginCount: 0, lockedUntil: null } });
}
