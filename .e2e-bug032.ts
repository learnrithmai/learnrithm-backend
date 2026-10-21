/**
 * BUG-032 repro — "Settings shows country 'Unknown' even though the user
 * entered a country during onboarding" (Amy, 2026-10-14, platform Both).
 *
 * What this script does (VERIFICATION ONLY — no fixes, no source edits):
 *
 *  A. EMAIL-SIGNUP PATH (the path where onboarding collects a country):
 *     1. POST /auth/register with country:'Nigeria'  (real API, real DB)
 *     2. GET  /user/me            with a minted JWT  (expo Settings/Profile read)
 *     3. GET  /user/:email                           (web Profile read)
 *     → does the country survive the round trip?
 *
 *  B. WEB /information "Refine Model Results" step (the forced onboarding
 *     completion web users hit when country is missing):
 *     4. POST /user/update-info {id, country:'Kenya'} → GET /user/me again
 *
 *  C. OAUTH PATH evidence (cannot mint a real Google/Apple token here):
 *     5. Read-only DB census of prod users with country='Unknown', grouped by
 *        auth method + a masked sample → proves the population that renders
 *        "Unknown" in Settings.
 *     6. One masked prod user read back through GET /user/:email → shows the
 *        literal 'Unknown' the UI displays.
 *
 *  D. TDZ race demo: replicate the exact statement ORDER used in
 *     googleAuthController.ts:119-132 / :483-496 and oauth-controller.ts:765-785
 *     (background promise started BEFORE `const newUser = await prisma.user.create`)
 *     to show the swallowed ReferenceError that silently skips the update.
 *
 *  E. Cleanup: delete the E2E test user.
 *
 * Run: npx tsx --env-file .env.development.local .e2e-bug032.ts
 */

import axios from 'axios';
import jwt from 'jsonwebtoken';
import prisma from './src/config/db/prisma';

const RAW_BASE = process.env.SERVER_API_URL || 'http://127.0.0.1:5000/api/v2';
const API = RAW_BASE.replace(/\/+$/, '');
const rand = Math.random().toString(36).slice(2, 8);
const EMAIL = `e2e-bug032-${rand}@learnrithm.test`;
const PASSWORD = 'Bug032!xK9pq';
const mask = (email: string) => email.replace(/^(.).*(@.*)$/, '$1***$2');

let createdUserId: string | null = null;

async function main() {
  console.log(`[bug032] API base: ${new URL(API).host}`);

  // 0. Health
  const health = await axios.get(`${API}/health`, { validateStatus: () => true });
  console.log(`[bug032] health: HTTP ${health.status}`);

  // ── A1. The onboarding country WRITE (email signup wizard, expo + web) ──
  // expo: SignupStepCountry.tsx → SignupStepDiscoveryReferral.tsx:79-92 →
  //       authService.register → POST /auth/register  { country: state.country?.name }
  // web:  signup/page.tsx:628 → registerUser → POST /auth/register { country }
  const reg = await axios.post(
    `${API}/auth/register`,
    {
      name: 'E2E-TEST BUG032',
      email: EMAIL,
      password: PASSWORD,
      country: 'Nigeria', // exact enum name from backend/src/data/countries.json
      method: 'normal',
      howDidYouFindUs: 'e2e_test_bug032',
      whoAreYou: 'student',
      age: 25, // zod preprocess turns a missing age into Number(undefined)=NaN → 400
      privacyPolicy: true,
    },
    { validateStatus: () => true, timeout: 30000 }
  );
  console.log(`\n[A1] POST /auth/register (country:'Nigeria') → HTTP ${reg.status}`);
  if (reg.status !== 201) {
    console.log('[A1] body:', JSON.stringify(reg.data).slice(0, 400));
    throw new Error('register failed — cannot continue');
  }
  createdUserId = reg.data.userData.user.id;
  console.log(`[A1] created user id=${createdUserId} email=${EMAIL}`);

  const token = jwt.sign({ user: { id: createdUserId } }, process.env.JWT_SECRET as string, {
    expiresIn: '1h',
  });
  const auth = { headers: { Authorization: `Bearer ${token}` }, validateStatus: () => true };

  // ── A2. expo Settings/Profile source: GET /user/me ──
  const me1 = await axios.get(`${API}/user/me`, { ...auth });
  console.log(`\n[A2] GET /user/me → country=${JSON.stringify(me1.data.country)}`);

  // ── A3. web Profile source: GET /user/:email ──
  const prof1 = await axios.get(`${API}/user/${encodeURIComponent(EMAIL)}`, { validateStatus: () => true });
  console.log(`[A3] GET /user/:email → user.country=${JSON.stringify(prof1.data.user?.country)}`);

  // ── B. Web /information onboarding-completion write ──
  const upd = await axios.post(
    `${API}/user/update-info`,
    { id: createdUserId, country: 'Kenya' },
    { validateStatus: () => true, timeout: 20000 }
  );
  console.log(`\n[B1] POST /user/update-info (country:'Kenya') → HTTP ${upd.status}`);
  if (upd.status !== 200) console.log('[B1] body:', JSON.stringify(upd.data).slice(0, 300));
  const me2 = await axios.get(`${API}/user/me`, { ...auth });
  console.log(`[B2] GET /user/me after update-info → country=${JSON.stringify(me2.data.country)}`);

  // ── C5. Read-only prod census: who carries 'Unknown'? ──
  console.log('\n[C5] PROD DB CENSUS (read-only):');
  const total = await prisma.user.count();
  const unknownTotal = await prisma.user.count({ where: { country: 'Unknown' } });
  const unknownGoogle = await prisma.user.count({ where: { country: 'Unknown', method: 'google' } });
  const unknownApple = await prisma.user.count({ where: { country: 'Unknown', method: 'apple' } });
  const unknownNormal = await prisma.user.count({ where: { country: 'Unknown', method: 'normal' } });
  const nullCount = await prisma.user.count({ where: { country: null } });
  console.log(`  total users: ${total}`);
  console.log(`  country='Unknown': ${unknownTotal} (google=${unknownGoogle}, apple=${unknownApple}, normal=${unknownNormal}, other/legacy=${unknownTotal - unknownGoogle - unknownApple - unknownNormal})`);
  console.log(`  country=null: ${nullCount}`);
  const recentUnknownCount = await prisma.user.count({
    where: { country: 'Unknown', createdAt: { gte: new Date(Date.now() - 30 * 24 * 3600 * 1000) } },
  });
  console.log(`  country='Unknown' created in last 30 days: ${recentUnknownCount}`);

  const recentUnknown = await prisma.user.findMany({
    where: { country: 'Unknown' },
    orderBy: { createdAt: 'desc' as const },
    take: 5,
    select: { email: true, method: true, createdAt: true },
  });
  console.log('  5 most recent country=Unknown users:');
  for (const u of recentUnknown) {
    console.log(`    ${mask(u.email)}  method=${u.method}  createdAt=${u.createdAt?.toISOString?.() ?? u.createdAt}`);
  }

  // ── C6. One masked prod user through the settings read endpoint ──
  if (recentUnknown.length > 0) {
    const sample = recentUnknown[0];
    const sampleRes = await axios.get(`${API}/user/${encodeURIComponent(sample.email)}`, {
      validateStatus: () => true,
    });
    console.log(
      `\n[C6] GET /user/:email for masked prod user ${mask(sample.email)} → user.country=${JSON.stringify(sampleRes.data.user?.country)}`
    );
  }

  // ── D. TDZ race demo (same statement order as googleAuthController.ts) ──
  console.log('\n[D] TDZ race demo — googleAuthController.ts:119-132 statement order replicated:');
  let updateRan = false;
  let updateError: string | null = null;
  const getUserCountryFromRequest = () => Promise.resolve('Nigeria'); // geo API answers fast
  const prismaUserCreate = () => new Promise<{ id: string }>((r) => setTimeout(() => r({ id: 'u123' }), 5));
  try {
    // EXACT order from the controller:
    getUserCountryFromRequest()
      .then((detectedCountry: string | null) => {
        if (detectedCountry) {
          void newUser; // prisma.user.update({ where: { id: newUser.id } ... })
          updateRan = true;
        }
      })
      .catch((err: Error) => {
        updateError = err.message; // controller: log.warn('Country detection failed:', err.message)
      });
    const newUser = await prismaUserCreate(); // country: 'Unknown'
    console.log(`  created ${JSON.stringify(newUser)} with country:'Unknown'`);
  } catch (e) {
    console.log('  outer error (not expected):', e);
  }
  await new Promise((r) => setTimeout(r, 30));
  console.log(`  background update ran? ${updateRan}`);
  console.log(`  swallowed error: ${JSON.stringify(updateError)}`);
  console.log('  → user stays country=\'Unknown\' forever (UI renders "Unknown")');
}

main()
  .catch((e) => {
    console.error('[bug032] FAILED:', e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(async () => {
    // ── E. Cleanup ──
    if (createdUserId) {
      try {
        await prisma.user.delete({ where: { id: createdUserId } });
        console.log(`\n[E] cleanup: deleted E2E test user ${EMAIL}`);
        const gone = await prisma.user.findUnique({ where: { email: EMAIL } });
        console.log(`[E] verify gone: ${gone ? 'STILL PRESENT' : 'confirmed deleted'}`);
      } catch (err) {
        console.error('[E] cleanup failed:', err instanceof Error ? err.message : err);
      }
    }
    await prisma.$disconnect();
  });
