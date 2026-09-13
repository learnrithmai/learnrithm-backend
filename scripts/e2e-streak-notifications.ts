/**
 * Live e2e: streak notification fixes (run with: npx tsx --env-file .env.development.local scripts/e2e-streak-notifications.ts)
 * Verifies: (1) timezone persisted by expo-token route, (2) immediate sends use
 * TEMPLATE copy + full preflight, (3) engine tick does NOT double-send (dedup),
 * (4) quiet hours suppress immediate sends, (5) cleanup.
 */
import prisma from '@/config/db/prisma';
import { sendImmediateNotification } from '@/services/notifications/sender';
import { runEngineForUser } from '@/services/notifications/engine';
import { NotificationReason } from '@/notifications/constants';

const EMAIL = 'peter@learnrithm.com';
const BASE = 'http://localhost:5000/api/v2';
const FAKE_TOKEN = 'ExponentPushToken[e2estreakverification0001]'; // ≥20 alphanumerics per EXPO_TOKEN_RE

async function main() {
  const user = await prisma.user.findUnique({ where: { email: EMAIL }, select: { id: true, timezone: true } });
  if (!user) throw new Error('peter not found');
  const H = { 'Content-Type': 'application/json', Authorization: '' };
  const login = await fetch(`${BASE}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: EMAIL, password: 'ChuChu@_2005', method: 'normal' }) });
  const { userData } = await login.json();
  H.Authorization = 'Bearer ' + userData.tokens.access.token;

  // ── 1. expo-token route persists timezone (backfill path) ──
  const tzBefore = user.timezone;
  const reg = await fetch(`${BASE}/notifications/expo-token`, { method: 'POST', headers: H, body: JSON.stringify({ expoToken: FAKE_TOKEN, platform: 'ios', timezone: 'Africa/Lagos', appVersion: 'e2e' }) });
  const regBody = await reg.json();
  const userAfter = await prisma.user.findUnique({ where: { id: user.id }, select: { timezone: true } });
  console.log(`[1] expo-token: HTTP ${reg.status} success=${regBody.success} | user.timezone: ${tzBefore} → ${userAfter?.timezone} | device created: ${!!regBody.deviceId}`);

  // ── 2. immediate milestone send uses TEMPLATE copy + logs ──
  const before = await prisma.notificationLog.count({ where: { userId: user.id, reason: NotificationReason.STREAK_MILESTONE } });
  const send1 = await sendImmediateNotification(NotificationReason.STREAK_MILESTONE, user.id, { streak: 30 }, { entityType: 'streak' });
  const logs = await prisma.notificationLog.findMany({ where: { userId: user.id, reason: NotificationReason.STREAK_MILESTONE }, orderBy: { createdAt: 'desc' }, take: 1 });
  const latest = logs[0];
  console.log(`[2] immediate send: sent=${send1.sent} skipped=${send1.skippedReason ?? '-'} | log title="${latest?.title}" body="${latest?.body}" | idempotencyKey set: ${!!latest?.idempotencyKey}`);

  // ── 3. engine tick must NOT double-send the same milestone ──
  const midCountAfterImmediate = await prisma.notificationLog.count({ where: { userId: user.id, reason: NotificationReason.STREAK_MILESTONE } });
  const engineResult = await runEngineForUser(user.id);
  const afterCount = await prisma.notificationLog.count({ where: { userId: user.id, reason: NotificationReason.STREAK_MILESTONE } });
  const noDup = afterCount === midCountAfterImmediate;
  console.log(`[3] engine tick: candidates=${engineResult.candidates} sent=${engineResult.sent} | milestone logs after-immediate=${midCountAfterImmediate} after-engine=${afterCount} → ${noDup ? 'NO DOUBLE-SEND ✓' : 'DOUBLE-SENT ✗'}`);

  // ── 4. quiet hours suppress the immediate path ──
  // The fake token gets pruned (DeviceNotRegistered) after step 2's send —
  // correct behavior. Re-register it so a push channel exists for this check.
  await fetch(`${BASE}/notifications/expo-token`, { method: 'POST', headers: H, body: JSON.stringify({ expoToken: FAKE_TOKEN, platform: 'ios', timezone: 'Africa/Lagos' }) });
  const prefs = await prisma.notificationPreference.findUnique({ where: { userId: user.id } });
  const quietBackup = { quietHoursEnabled: prefs?.quietHoursEnabled ?? false, quietHoursStart: prefs?.quietHoursStart ?? null, quietHoursEnd: prefs?.quietHoursEnd ?? null };
  // 22→08 covers the current small-hours local time in any timezone
  await prisma.notificationPreference.upsert({ where: { userId: user.id }, update: { quietHoursEnabled: true, quietHoursStart: 22, quietHoursEnd: 8 }, create: { userId: user.id, quietHoursEnabled: true, quietHoursStart: 22, quietHoursEnd: 8 } as any });
  const send2 = await sendImmediateNotification(NotificationReason.STREAK_EXTENDED, user.id, { streak: 2 }, { entityType: 'streak' });
  console.log(`[4] quiet-hours send: sent=${send2.sent} skippedReason=${send2.skippedReason} → ${send2.skippedReason === 'quiet_hours' ? 'SUPPRESSED ✓' : 'NOT SUPPRESSED ✗'}`);
  await prisma.notificationPreference.update({ where: { userId: user.id }, data: { quietHoursEnabled: quietBackup.quietHoursEnabled, quietHoursStart: quietBackup.quietHoursStart, quietHoursEnd: quietBackup.quietHoursEnd } });

  // ── 5. cleanup: deactivate the fake device, note the audit rows ──
  await prisma.device.updateMany({ where: { userId: user.id, pushToken: FAKE_TOKEN }, data: { isActive: false, invalidAt: new Date(), invalidReason: 'e2e_cleanup' } });
  console.log('[5] cleanup: fake device deactivated; audit log rows retained');

  await prisma.$disconnect();
}

main().catch(async (e) => { console.error('E2E ERR:', e.message); process.exit(1); });
