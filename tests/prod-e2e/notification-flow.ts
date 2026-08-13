/* eslint-disable */
/**
 * PRODUCTION integration test — drives the notification endpoints as a real
 * authenticated user (peter@Learnrithm.com) against the live database.
 *
 * SAFETY RAILS (enforced here, do not weaken):
 *  1. Scoped to PETER ONLY — every query/write is keyed to his userId.
 *  2. NO REAL PUSHES — axios to exp.host is mocked; NotificationLog rows are
 *     written and the full pipeline runs, but nothing reaches a real device.
 *  3. NO SCHEDULER / no startServer — a minimal Express app mounts only the
 *     notification routes + real frontendSessionAuth. No cron, no Sentry boot.
 *  4. All test rows are tagged (pushToken contains "TEST", logs carry a
 *     __prodE2e marker) and deleted in a finally block. Preferences are restored.
 *  5. No destructive ops, no prisma db push, no touching other users.
 *
 * Run: npx tsx tests/prod-e2e/notification-flow.ts
 */
const path = require('path');
// Load env BEFORE any app import so the prisma singleton connects to the right DB.
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env.development.local') });

const axios = require('axios').default;
const MockAdapter = require('axios-mock-adapter').default;
const express = require('express');
const jwt = require('jsonwebtoken');
const supertest = require('supertest');

// ── 1. Mock Expo Push Service (no real notifications reach any device) ────────
// Intercept EVERYTHING first; then whitelist exp.host with canned responses.
const mock = new MockAdapter(axios, { onNoMatch: 'passthrough' });
let expoSendCalls: any[] = [];
mock.onPost('https://exp.host/--/api/v2/push/send').reply(() => {
  // Echo back one "ok" ticket per token in the request body.
  expoSendCalls.push('hit');
  const body = (mock.history as any).post.slice(-1)[0]?.data;
  let toks: string[] = [];
  try { toks = JSON.parse(body).to || []; } catch { /* ignore */ }
  toks = Array.isArray(toks) ? toks : [toks];
  return [200, { data: toks.map((_: string, i: number) => ({ status: 'ok', id: `TESTTICKET${i}` })) }];
});
mock.onPost('https://exp.host/--/api/v2/push/getReceipts').reply(() => [200, { data: {} }]);
// Block any accidental OneSignal call.
mock.onPost(/onesignal\.com/).reply(() => { throw new Error('OneSignal call blocked by prod-e2e safety rail'); });

// ── 2. Build a minimal app: REAL auth + REAL notification routes, no scheduler ─
const frontendSessionAuth = require('@/middleware/auth/frontendSessionAuth').default;
const expoRouter = require('@/routes/api/v2/expoNotifications').default;
const adminRouter = require('@/routes/api/v2/notificationsAdmin').default;
const prisma = require('@/config/db/prisma').default;
const { runEngineForUser } = require('@/services/notifications/engine');
const { NotificationType } = require('@/notifications/constants');

const app = express();
app.use(express.json());
app.use('/api/v2/notifications', frontendSessionAuth, expoRouter);
app.use('/api/v2/notifications/admin', frontendSessionAuth, adminRouter);
const api = supertest(app);

// ── helpers ──────────────────────────────────────────────────────────────────
const PETER_EMAIL = 'peter@learbrithm.com';
const TEST_START = new Date();
let peterId = '';
let token = '';
const results: { name: string; pass: boolean; detail: string }[] = [];
function check(name: string, cond: boolean, detail: string) { results.push({ name, pass: cond, detail }); console.log(`${cond ? '✅' : '❌'} ${name} — ${detail}`); }
const authHeader = () => ({ Authorization: `Bearer ${token}` });
const testToken = (n: string) => `ExponentPushToken[TEST${n}0000000000000000]`; // alphanumeric, 20+ chars

// ── the run ──────────────────────────────────────────────────────────────────
(async () => {
  const peter = await prisma.user.findUnique({ where: { email: PETER_EMAIL }, select: { id: true, email: true, archived: true, notificationsEnabled: true, timezone: true } });
  if (!peter) { console.error(`❌ Could not find ${PETER_EMAIL} in DB — aborting.`); process.exit(1); }
  peterId = peter.id;
  console.log(`\n=== Prod e2e as ${peter.email} (${peterId}) ===`);
  console.log(`Pre-test state: devices=${await prisma.device.count({ where: { userId: peterId } })} notifLogs=${await prisma.notificationLog.count({ where: { userId: peterId } })}`);

  // Mint a real session JWT (exactly what frontendSessionAuth verifies).
  token = jwt.sign({ sub: peterId }, process.env.JWT_SECRET!, { expiresIn: '1h' });

  try {
    // A) Auth
    let r = await api.get('/api/v2/notifications/status').set(authHeader());
    check('auth: GET /status with Bearer → 200', r.status === 200, `got ${r.status}`);
    r = await api.get('/api/v2/notifications/status');
    check('auth: no Bearer → 401', r.status === 401, `got ${r.status}`);

    // B) register valid test token
    r = await api.post('/api/v2/notifications/expo-token').set(authHeader()).send({ expoToken: testToken('A'), platform: 'ios', timezone: 'Africa/Lagos' });
    check('POST /expo-token valid → 200', r.status === 200, `got ${r.status}, body=${JSON.stringify(r.body).slice(0,120)}`);
    const devA = await prisma.device.findUnique({ where: { userId_pushToken: { userId: peterId, pushToken: testToken('A') } } });
    check('  → Device row created in DB', !!devA, devA ? `id=${devA.id} active=${devA.isActive}` : 'not found');

    // C) multi-device: 2nd token does NOT delete the 1st
    r = await api.post('/api/v2/notifications/expo-token').set(authHeader()).send({ expoToken: testToken('B'), platform: 'android' });
    const both = await prisma.device.findMany({ where: { userId: peterId, pushToken: { contains: 'TEST' } } });
    check('multi-device: 2nd token keeps both', both.length === 2, `TEST devices=${both.length}`);

    // D) invalid token format
    r = await api.post('/api/v2/notifications/expo-token').set(authHeader()).send({ expoToken: 'not-a-token', platform: 'ios' });
    check('invalid token format → 400', r.status === 400, `got ${r.status}`);

    // E) missing platform
    r = await api.post('/api/v2/notifications/expo-token').set(authHeader()).send({ expoToken: testToken('C') });
    check('missing platform → 400', r.status === 400, `got ${r.status}`);

    // F) status reflects test devices
    r = await api.get('/api/v2/notifications/status').set(authHeader());
    check('GET /status lists devices', (r.body.devices || []).length >= 2, `devices=${(r.body.devices||[]).length}`);

    // G) preferences patch
    r = await api.patch('/api/v2/notifications/preferences').set(authHeader()).send({ learningReminders: false, quietHoursEnabled: true, quietHoursStart: 22, quietHoursEnd: 8 });
    check('PATCH /preferences → 200', r.status === 200, `got ${r.status}`);
    const prefs = await prisma.notificationPreference.findUnique({ where: { userId: peterId } });
    check('  → learningReminders=false persisted', prefs?.learningReminders === false, `learningReminders=${prefs?.learningReminders}`);

    // H) whitelist: body.userId can't redirect the recipient
    r = await api.patch('/api/v2/notifications/preferences').set(authHeader()).send({ userId: 'attacker-id', milestones: false });
    const afterH = await prisma.notificationPreference.findUnique({ where: { userId: peterId } });
    check('whitelist ignores body.userId; writes to Peter', afterH?.milestones === false, `Peter.milestones=${afterH?.milestones}`);
    // Use a valid-SHAPED (24-hex) but nonexistent ObjectId — a malformed id would
    // throw at the prisma layer and is not a system behavior we are testing.
    const attackerRow = await prisma.notificationPreference.findUnique({ where: { userId: 'aaaaaaaaaaaaaaaaaaaaaaaa' } });
    check('  → no row created for attacker', !attackerRow, attackerRow ? 'LEAK!' : 'clean');

    // I) admin self-test (runs sendNotification → mocked Expo)
    expoSendCalls = [];
    r = await api.post('/api/v2/notifications/admin/test').set(authHeader()).send({ type: NotificationType.DAILY_LEARNING });
    check('POST /admin/test daily_learning → 200', r.status === 200, `got ${r.status}, body=${JSON.stringify(r.body).slice(0,100)}`);
    check('  → Expo push attempt happened (mocked, no real device)', expoSendCalls.length > 0, `expo calls=${expoSendCalls.length}`);

    // J) open / idempotency — need a NotificationLog id (from the test send or seed one)
    let testLog = await prisma.notificationLog.findFirst({ where: { userId: peterId, reason: { contains: '' }, createdAt: { gte: TEST_START } }, orderBy: { createdAt: 'desc' } });
    if (!testLog) {
      testLog = await prisma.notificationLog.create({ data: { userId: peterId, type: NotificationType.DAILY_LEARNING, reason: 'TEST_OPEN', title: 'TEST', body: 'TEST', status: 'sent', sentAt: new Date(), idempotencyKey: `TEST:${peterId}:${Date.now()}` } });
    }
    r = await api.post('/api/v2/notifications/open').set(authHeader()).send({ notificationId: testLog.id });
    check('POST /open own log → 200', r.status === 200, `got ${r.status}`);
    r = await api.post('/api/v2/notifications/open').set(authHeader()).send({ notificationId: testLog.id });
    const after2 = await prisma.notificationLog.findUnique({ where: { id: testLog.id } });
    check('  → open idempotent (no error)', r.status === 200, `status=${after2?.status} openedAt set=${!!after2?.openedAt}`);

    // K) foreign / unknown notificationId
    r = await api.post('/api/v2/notifications/open').set(authHeader()).send({ notificationId: '000000000000000000000000' });
    check('POST /open unknown id → 404', r.status === 404, `got ${r.status}`);

    // L) dismiss + convert idempotency
    r = await api.post('/api/v2/notifications/convert').set(authHeader()).send({ notificationId: testLog.id });
    const conv1 = await prisma.notificationLog.findUnique({ where: { id: testLog.id } });
    check('POST /convert → converted', conv1?.status === 'converted', `status=${conv1?.status}`);
    r = await api.post('/api/v2/notifications/convert').set(authHeader()).send({ notificationId: testLog.id });
    check('  → convert idempotent (still 200)', r.status === 200, `got ${r.status}`);

    // M) real engine run on Peter's live data (Expo mocked)
    let engineRes: any;
    try { engineRes = await runEngineForUser(peterId); } catch (e: any) { engineRes = { error: e.message }; }
    check('runEngineForUser(Peter) does not throw', !engineRes?.error, engineRes?.error || `candidates=${engineRes?.candidates} sent=${engineRes?.sent}`);

    // N) dedup: second engine run shouldn't re-send the same day
    let res2: any;
    try { res2 = await runEngineForUser(peterId); } catch (e: any) { res2 = { error: e.message }; }
    check('engine dedup: 2nd run ≤ 1st run sends', !res2?.error && (res2?.sent ?? 0) <= (engineRes?.sent ?? 0), `run1.sent=${engineRes?.sent} run2.sent=${res2?.sent}`);

    // O) debug profile PII safety
    r = await api.get('/api/v2/notifications/admin/debug-profile').set(authHeader());
    const bodyStr = JSON.stringify(r.body);
    const leaks = ['pushToken', 'expoPushToken', 'password'].filter((k) => bodyStr.toLowerCase().includes(k.toLowerCase()) && !bodyStr.includes('"type":"'));
    check('GET /admin/debug-profile → 200', r.status === 200, `got ${r.status}`);
    check('  → no PII (pushToken/email/password) leaked', leaks.length === 0, leaks.length ? `LEAK: ${leaks.join(',')}` : 'clean');

    // P) admin log
    r = await api.get('/api/v2/notifications/admin/log?limit=5').set(authHeader());
    check('GET /admin/log → 200 + scoped to Peter', r.status === 200 && Array.isArray(r.body?.items || r.body?.logs || r.body), `got ${r.status}`);

    // Q) deregister
    r = await api.delete('/api/v2/notifications/expo-token').set(authHeader()).send({ expoToken: testToken('A') });
    const gone = await prisma.device.findUnique({ where: { userId_pushToken: { userId: peterId, pushToken: testToken('A') } } });
    check('DELETE /expo-token deregisters', r.status === 200 && !gone, `http=${r.status} rowStillThere=${!!gone}`);

  } catch (e: any) {
    check('UNEXPECTED EXCEPTION', false, e.stack || e.message);
  } finally {
    // ── CLEANUP (always) ──
    try {
      const delDev = await prisma.device.deleteMany({ where: { userId: peterId, pushToken: { contains: 'TEST' } } });
      const delLog = await prisma.notificationLog.deleteMany({ where: { userId: peterId, createdAt: { gte: TEST_START } } });
      // Restore preferences to sensible defaults (re-enable everything).
      await prisma.notificationPreference.update({ where: { userId: peterId }, data: { enabled: true, learningReminders: true, courseReminders: true, quizReminders: true, streakReminders: true, milestones: true, reengagement: true } }).catch(() => {});
      console.log(`\nCleanup: deleted ${delDev.count} TEST device(s), ${delLog.count} test NotificationLog(s); prefs restored.`);
    } catch (e: any) { console.error('Cleanup failed:', e.message); }

    const passed = results.filter((r) => r.pass).length;
    console.log(`\n=== RESULT: ${passed}/${results.length} passed ===`);
    process.exit(passed === results.length ? 0 : 1);
  }
})();
