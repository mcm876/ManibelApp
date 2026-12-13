/**
 * IAS2 security test cases (T1-T5, T10-T12) against a RUNNING LOCAL backend.
 *
 *   DATABASE_URL=<local test db> JWT_SECRET=<local> PORT=4100 node -r ts-node/register src/index.ts
 *   DATABASE_URL=<same db> node scripts/security-tests.js http://localhost:4100
 *
 * Seeds its own synthetic accounts (prefix SECTEST), prints PASS/FAIL per
 * test with actual results, and removes what it created. LOCAL DB ONLY - it
 * refuses to run against anything that is not localhost.
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const { PrismaClient } = require('@prisma/client');

const BASE = process.argv[2] || 'http://localhost:4100';
if (!/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(BASE)) {
  console.error('Refusing to run: target must be localhost.');
  process.exit(2);
}
if (!/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL || '')) {
  console.error('Refusing to run: DATABASE_URL must point at a local database.');
  process.exit(2);
}

const prisma = new PrismaClient();
const RUN = Date.now().toString(36).toUpperCase();
const PASSWORD = 'SecTest-Pass-123';
const results = [];

async function api(method, path, { token, body } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try {
    json = await res.json();
  } catch {}
  return { status: res.status, json };
}

function record(id, name, expected, actual, pass) {
  results.push({ id, pass });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${id}  ${name}\n      expected: ${expected}\n      actual:   ${actual}`);
}

async function main() {
  console.log(`IAS2 security tests - run ${RUN} - ${new Date().toISOString()} - target ${BASE}\n`);
  const hash = await bcrypt.hash(PASSWORD, 4);
  const phone = (n) => `+639${String(Date.now()).slice(-7)}${n}`.slice(0, 13);
  const created = { commuters: [], drivers: [], admins: [] };

  const mkCommuter = async (n) => {
    const c = await prisma.commuter.create({
      data: {
        commuterId: `SECTEST-C${RUN}${n}`,
        fullName: `SECTEST Commuter ${n}`,
        mobileNumber: phone(n),
        passwordHash: hash,
        phoneVerifiedAt: new Date(),
        verificationStatus: 'APPROVED',
        isActive: true,
      },
    });
    created.commuters.push(c.id);
    return c;
  };
  const mkDriver = async (n) => {
    const d = await prisma.driver.create({
      data: {
        driverId: `SECTEST-D${RUN}${n}`,
        fullName: `SECTEST Driver ${n}`,
        mobileNumber: phone(n + 5),
        passwordHash: hash,
        plateNumber: `SEC${n}${RUN}`.slice(0, 7),
        qrToken: `sectest-${RUN}-${n}`,
      },
    });
    created.drivers.push(d.id);
    return d;
  };
  const mkAdmin = async (role, n) => {
    const a = await prisma.admin.create({
      data: { fullName: `SECTEST ${role}`, email: `sectest-${role.toLowerCase()}-${RUN.toLowerCase()}-${n}@example.test`, passwordHash: hash, role },
    });
    created.admins.push(a.id);
    return a;
  };
  const login = async (path, payload) => {
    const r = await api('POST', path, { body: payload });
    if (!r.json?.token) console.log(`  setup login ${path} -> ${r.status} ${r.json?.error ?? ''}`);
    return r.json?.token;
  };

  try {
    const commuter = await mkCommuter(1);
    const lockCommuter = await mkCommuter(2);
    const driver = await mkDriver(1);
    const admin = await mkAdmin('ADMIN', 1);
    const manibela = await mkAdmin('MANIBELA', 2);
    const operator = await mkAdmin('OPERATOR', 3);

    const commuterToken = await login('/api/commuter/login', { mobileNumber: commuter.mobileNumber, password: PASSWORD });
    const adminToken = await login('/api/admin/login', { email: admin.email, password: PASSWORD });
    const manibelaToken = await login('/api/admin/login', { email: manibela.email, password: PASSWORD });
    const operatorToken = await login('/api/admin/login', { email: operator.email, password: PASSWORD });
    const driverToken = await login('/api/driver/login', { mobileNumber: driver.mobileNumber, password: PASSWORD });
    if (!commuterToken || !adminToken || !manibelaToken || !operatorToken || !driverToken) {
      throw new Error('Setup failed: could not log in a seeded account (check phone format / server).');
    }

    // T1 lockout - negative
    const wrong = [];
    for (let i = 0; i < 5; i++) {
      wrong.push((await api('POST', '/api/commuter/login', { body: { mobileNumber: lockCommuter.mobileNumber, password: 'wrong-password' } })).status);
    }
    const sixth = await api('POST', '/api/commuter/login', { body: { mobileNumber: lockCommuter.mobileNumber, password: PASSWORD } });
    record('T1', 'Account locks after 5 wrong passwords (correct password refused on 6th)',
      '5x 401 then 429 ACCOUNT_LOCKED', `${wrong.join(',')} then ${sixth.status} ${sixth.json?.code ?? ''}`,
      wrong.every((s) => s === 401) && sixth.status === 429 && sixth.json?.code === 'ACCOUNT_LOCKED');

    // T2 lockout - positive (expire the lock, then log in)
    await prisma.commuter.update({ where: { id: lockCommuter.id }, data: { lockedUntil: new Date(Date.now() - 1000) } });
    const after = await api('POST', '/api/commuter/login', { body: { mobileNumber: lockCommuter.mobileNumber, password: PASSWORD } });
    const row = await prisma.commuter.findUnique({ where: { id: lockCommuter.id }, select: { failedLoginCount: true, lockedUntil: true } });
    record('T2', 'Login works again after lock expires; counter reset',
      '200 with token, failedLoginCount 0, lockedUntil null',
      `${after.status}, token=${Boolean(after.json?.token)}, count=${row.failedLoginCount}, lockedUntil=${row.lockedUntil}`,
      after.status === 200 && Boolean(after.json?.token) && row.failedLoginCount === 0 && row.lockedUntil === null);

    // T3 MANIBELA cannot write
    const t3 = await api('PATCH', `/api/admin/drivers/${driver.id}/status`, { token: manibelaToken, body: { isActive: false } });
    record('T3', 'MANIBELA account cannot change a driver status', '403 ROLE_FORBIDDEN', `${t3.status} ${t3.json?.code ?? ''}`,
      t3.status === 403 && t3.json?.code === 'ROLE_FORBIDDEN');

    // T4 commuter token on admin route
    const t4 = await api('GET', '/api/admin/drivers', { token: commuterToken });
    record('T4', 'Commuter token is refused on an admin route', '403', `${t4.status} ${t4.json?.error ?? ''}`, t4.status === 403);

    // T5 operator positive + operator blocked elsewhere
    const t5a = await api('GET', '/api/admin/complaints', { token: operatorToken });
    const t5b = await api('GET', '/api/admin/drivers', { token: operatorToken });
    record('T5', 'Operator can read complaints but not the full drivers list',
      'complaints 200, drivers 403 ROLE_FORBIDDEN', `complaints ${t5a.status}, drivers ${t5b.status} ${t5b.json?.code ?? ''}`,
      t5a.status === 200 && t5b.status === 403 && t5b.json?.code === 'ROLE_FORBIDDEN');

    // T6 / T7 upload signature check. Uses a nonexistent plate so a valid
    // upload stops at "No driver found" BEFORE anything is sent to Cloudinary.
    const postComplaint = async (bytes, filename, type) => {
      const form = new FormData();
      form.append('plateNumber', 'ZZZ9999');
      form.append('complaintType', 'Other');
      form.append('description', 'SECTEST upload check');
      form.append('attachment', new Blob([bytes], { type }), filename);
      const res = await fetch(BASE + '/api/commuter/complaints', { method: 'POST', headers: { authorization: `Bearer ${commuterToken}` }, body: form });
      let json = null;
      try { json = await res.json(); } catch {}
      return { status: res.status, json };
    };
    const fake = await postComplaint(Buffer.from('MZ-this-is-not-an-image-just-text-renamed-to-jpg'), 'photo.jpg', 'image/jpeg');
    record('T6', 'A non-image file renamed .jpg (declared image/jpeg) is rejected',
      '400 "not a valid JPEG, PNG, or WEBP image"', `${fake.status} ${fake.json?.error ?? ''}`,
      fake.status === 400 && /not a valid/i.test(fake.json?.error ?? ''));
    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]);
    const real = await postComplaint(jpegBytes, 'photo.jpg', 'image/jpeg');
    record('T7', 'A file with a real JPEG signature passes the upload check',
      'not rejected as invalid image (reaches the plate lookup: 404 "No driver found")', `${real.status} ${real.json?.error ?? ''}`,
      real.status === 404 && /No driver found/i.test(real.json?.error ?? ''));

    // T13 role-access matrix: every GET route declared in routes/admin.ts,
    // called as MANIBELA, Operator and a commuter. Expectations are written
    // here, independent of the guard's own lists.
    const src = fs.readFileSync(path.join(__dirname, '../src/routes/admin.ts'), 'utf8');
    const getRoutes = [...src.matchAll(/router\.get\('([^']+)'/g)].map((m) => m[1]);
    const operatorOk = new Set(['/me', '/complaints', '/complaints/:id', '/complaint-stats']);
    const bad = [];
    for (const route of getRoutes) {
      const url = '/api/admin' + route.replace(/:\w+/g, 'x');
      const asMan = await api('GET', url, { token: manibelaToken });
      const asOp = await api('GET', url, { token: operatorToken });
      const asCom = await api('GET', url, { token: commuterToken });
      const forbidden = (r) => r.status === 403;
      if (route === '/admins' ? !forbidden(asMan) : forbidden(asMan)) bad.push(`MANIBELA ${route} -> ${asMan.status}`);
      if (operatorOk.has(route) ? forbidden(asOp) : !forbidden(asOp)) bad.push(`OPERATOR ${route} -> ${asOp.status}`);
      if (!forbidden(asCom)) bad.push(`COMMUTER ${route} -> ${asCom.status}`);
    }
    record('T13', `Role matrix over all ${getRoutes.length} admin GET routes (MANIBELA, Operator, commuter)`,
      'MANIBELA: all allowed except /admins; Operator: only me/complaints/complaint-stats; commuter: all 403',
      bad.length ? bad.join('; ') : `${getRoutes.length} routes x 3 roles as expected`, bad.length === 0 && getRoutes.length >= 30);

    // T14 deny by default: a route the allow-list has never heard of.
    const unlistedMan = await api('GET', '/api/admin/some-future-route', { token: manibelaToken });
    const unlistedAdmin = await api('GET', '/api/admin/some-future-route', { token: adminToken });
    record('T14', 'MANIBELA is denied an unlisted admin GET route (an ADMIN just gets 404)',
      'MANIBELA 403 ROLE_FORBIDDEN; ADMIN 404', `MANIBELA ${unlistedMan.status} ${unlistedMan.json?.code ?? ''}; ADMIN ${unlistedAdmin.status}`,
      unlistedMan.status === 403 && unlistedMan.json?.code === 'ROLE_FORBIDDEN' && unlistedAdmin.status === 404);

    // T9 audit trail: an approval writes who/what/when. (AuditLog rows are
    // append-only by design, so this test's row stays in the local test DB.)
    const pending = await prisma.commuter.create({
      data: {
        commuterId: `SECTEST-P${RUN}`,
        fullName: 'SECTEST Pending Commuter',
        mobileNumber: phone(7),
        passwordHash: hash,
        phoneVerifiedAt: new Date(),
        verificationStatus: 'PENDING',
        isActive: false,
        idFrontUrl: 'https://example.test/synthetic-id-front.jpg',
      },
    });
    created.commuters.push(pending.id);
    const approve = await api('POST', `/api/admin/commuters/${pending.id}/verify`, { token: adminToken, body: { status: 'APPROVED' } });
    const audit = await prisma.auditLog.findFirst({ where: { action: 'COMMUTER_ID_APPROVED', targetId: pending.id }, orderBy: { createdAt: 'desc' } });
    const fresh = audit && Date.now() - audit.createdAt.getTime() < 60000;
    record('T9', 'Approving an ID writes an audit row with the admin id and a timestamp',
      '200; AuditLog COMMUTER_ID_APPROVED, actorId = approving admin, createdAt within 1 minute',
      `${approve.status}; row=${Boolean(audit)}, actorMatches=${audit?.actorId === admin.id}, actorType=${audit?.actorType}, recent=${Boolean(fresh)}`,
      approve.status === 200 && Boolean(audit) && audit.actorId === admin.id && audit.actorType === 'admin' && Boolean(fresh));

    // T10 input validation / injection string
    const t10a = await api('POST', '/api/commuter/login', { body: { mobileNumber: '09171234567', password: '' } });
    const t10b = await api('POST', '/api/commuter/login', { body: { mobileNumber: "' OR 1=1 --", password: 'x' } });
    const t10c = await api('POST', '/api/admin/login', { body: { email: "admin@x.test' OR '1'='1", password: 'x' } });
    const ok10 = (r) => r.status >= 400 && r.status < 500 && !r.json?.token;
    record('T10', 'Empty password and SQL-injection strings are rejected (no 5xx, no token)',
      'each 4xx, no token', `empty-pw ${t10a.status}, injection-mobile ${t10b.status}, injection-email ${t10c.status}`,
      ok10(t10a) && ok10(t10b) && ok10(t10c));

    // T11 deactivation takes effect immediately
    const before = await api('GET', '/api/driver/me', { token: driverToken });
    await api('PATCH', `/api/admin/drivers/${driver.id}/status`, { token: adminToken, body: { isActive: false } });
    const t11 = await api('GET', '/api/driver/me', { token: driverToken });
    record('T11', 'Old token stops working once the account is deactivated',
      'before 200; after 401 ACCOUNT_DEACTIVATED', `before ${before.status}; after ${t11.status} ${t11.json?.code ?? ''}`,
      before.status === 200 && t11.status === 401 && t11.json?.code === 'ACCOUNT_DEACTIVATED');

    // T12 rate limit (unknown number so lockout is not involved)
    const statuses = [];
    for (let i = 0; i < 22; i++) {
      statuses.push((await api('POST', '/api/commuter/login', { body: { mobileNumber: '+639000000000', password: 'x' } })).status);
    }
    const first429 = statuses.indexOf(429) + 1;
    record('T12', 'Login rate limit: 21st request in 15 minutes is throttled',
      'attempts 1-20 not 429; attempt 21 is 429', `first 429 at attempt ${first429 || 'never'} of 22`, first429 === 21);
  } finally {
    // cleanup of synthetic rows
    await prisma.commuter.deleteMany({ where: { commuterId: { startsWith: 'SECTEST-' } } }).catch(() => {});
    await prisma.driver.deleteMany({ where: { driverId: { startsWith: 'SECTEST-' } } }).catch(() => {});
    await prisma.admin.deleteMany({ where: { email: { startsWith: 'sectest-' } } }).catch(() => {});
    await prisma.$disconnect();
  }

  const failed = results.filter((r) => !r.pass);
  console.log(`\n${results.length - failed.length}/${results.length} passed${failed.length ? ' - FAILED: ' + failed.map((f) => f.id).join(', ') : ''}`);
  process.exitCode = failed.length ? 1 : 0;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
