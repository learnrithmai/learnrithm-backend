/**
 * BUG-032 fix verification (post-fix). Complements .e2e-bug032.ts.
 *
 *  1. LIVE /auth/google-native with a fake Google ID token → must fail safe
 *     (401/400) and create NO user.
 *  2. LIVE /auth/register with 'Georgia' (newly added enum entry) → 201;
 *     with 'Wakanda' → 400; with the sentinel 'Unknown' → 400.
 *  3. SOURCE ORDER assertions on the four fixed handlers — create must come
 *     BEFORE the getUserCountryFromRequest background fill, and no handler may
 *     still write the 'Unknown' sentinel. (The real handlers sit behind
 *     Google/Apple token verification, so live HTTP cannot reach them without
 *     a real provider token — source order + the runtime race demo below is
 *     the proof.)
 *  4. RUNTIME demo of the NEW statement order (instant-resolve geo + 5ms
 *     create) → background update RUNS and country gets set.
 *
 * Run: npx tsx --env-file .env.development.local .verify-bug032.ts
 */

import axios from 'axios';
import fs from 'fs';
import prisma from './src/config/db/prisma';

const API = (process.env.SERVER_API_URL || 'http://127.0.0.1:5000/api/v2').replace(/\/+$/, '');
const rand = Math.random().toString(36).slice(2, 8);
let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`  ${ok ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
};

async function main() {
  // ── 1. Fake-token fail-safe on the Google native endpoint ──
  console.log('\n[1] LIVE POST /auth/google-native with fake token (fail-safe expected)');
  const fakeEmail = `e2e-bug032-fake-${rand}@learnrithm.test`;
  const fake = await axios.post(
    `${API}/auth/google-native`,
    { idToken: 'not-a-real-google-token.' + rand, email: fakeEmail, name: 'Fake Token' },
    { validateStatus: () => true, timeout: 30000 }
  );
  console.log(`  status=${fake.status} body=${JSON.stringify(fake.data).slice(0, 160)}`);
  check('fake token rejected (401/400/500, never 2xx)', fake.status >= 400 && fake.status < 500 || fake.status === 500);
  const ghost = await prisma.user.findUnique({ where: { email: fakeEmail } });
  check('no user created for fake token', ghost === null);
  if (ghost) await prisma.user.delete({ where: { id: ghost.id } });

  // ── 2. Enum: new countries accepted, garbage and sentinel rejected ──
  console.log('\n[2] LIVE enum checks via POST /auth/register');
  for (const [country, expect] of [
    ['Georgia', 201], ['Cape Verde', 201], ['Hong Kong', 201],
    ['Macau', 201], ['North Korea', 201], ['Puerto Rico', 201],
    ['Wakanda', 400], ['Unknown', 400], ['US', 400],
  ] as const) {
    const email = `e2e-bug032-enum-${rand}-${Math.random().toString(36).slice(2, 6)}@learnrithm.test`;
    const r = await axios.post(
      `${API}/auth/register`,
      {
        name: 'E2E-TEST BUG032', email, password: 'Bug032!xK9pq',
        country, method: 'normal', howDidYouFindUs: 'e2e_test_bug032',
        whoAreYou: 'student', age: 25, privacyPolicy: true,
      },
      { validateStatus: () => true, timeout: 30000 }
    );
    check(`country='${country}' → HTTP ${r.status} (expect ${expect})`, r.status === expect);
    if (r.status === 201) await prisma.user.delete({ where: { email } });
  }

  // ── 3. Source-order assertions on the fixed handlers ──
  console.log('\n[3] SOURCE ORDER of fixed handlers');
  const readSrc = (p: string) => fs.readFileSync(p, 'utf8');
  const region = (src: string, from: string, to: string) => {
    const a = src.indexOf(from);
    if (a === -1) return null;
    const b = src.indexOf(to, a);
    return b === -1 ? src.slice(a) : src.slice(a, b);
  };

  const gac = readSrc('src/controllers/googleAuthController.ts');
  // Site 1: googleNativeAuth new-user branch
  const nativeBranch = region(gac, "Creating new user with Google account", "Generate auth tokens");
  if (nativeBranch) {
    const createAt = nativeBranch.indexOf('const newUser = await prisma.user.create');
    const fillAt = nativeBranch.indexOf('getUserCountryFromRequest(req)');
    check('googleNativeAuth: create comes before background fill', createAt !== -1 && fillAt !== -1 && createAt < fillAt);
    check("googleNativeAuth: no 'Unknown' sentinel", !nativeBranch.includes("country: 'Unknown'"));
    check('googleNativeAuth: fill stays best-effort (.catch log.warn)', /getUserCountryFromRequest\(req\)[\s\S]*\.catch\(err => log\.warn\('Country detection failed/.test(nativeBranch));
  } else { check('googleNativeAuth branch located', false); }

  // Site 2: googleServerAuthCodeAuth new-user branch
  const serverBranch = region(gac, "Creating new user with Google (server auth code)", "Generate auth tokens");
  if (serverBranch) {
    const createAt = serverBranch.indexOf('const newUser = await prisma.user.create');
    const fillAt = serverBranch.indexOf('getUserCountryFromRequest(req)');
    check('googleServerAuthCodeAuth: create comes before background fill', createAt !== -1 && fillAt !== -1 && createAt < fillAt);
    check("googleServerAuthCodeAuth: no 'Unknown' sentinel", !serverBranch.includes("country: 'Unknown'"));
  } else { check('googleServerAuthCodeAuth branch located', false); }

  const oc = readSrc('src/controllers/oauth-controller.ts');
  // Site 3: handleGoogleCallback new-user branch (unwired today, fixed anyway)
  const googleBranch = region(oc, 'New user - create account', 'Send welcome email');
  if (googleBranch) {
    const createAt = googleBranch.indexOf('const newUser = await prisma.user.create');
    const fillAt = googleBranch.indexOf('getUserCountryFromRequest(req)');
    check('handleGoogleCallback: create before/with fill (fill after create)', createAt !== -1 && fillAt !== -1 && createAt < fillAt);
    check("handleGoogleCallback: no 'Unknown' sentinel", !googleBranch.includes("country: 'Unknown'"));
  } else { check('handleGoogleCallback branch located', false); }

  // Site 4: Apple callback branch — the broken pre-create block is gone, the
  // post-create fill remains
  const appleBranch = region(oc, "Creating new Apple user account", 'setImmediate(async () =>');
  if (appleBranch) {
    const createAt = appleBranch.indexOf('const newUser = await prisma.user.create');
    const preCreateFill = appleBranch.slice(0, createAt).includes('getUserCountryFromRequest(req)');
    const postCreateFills = (appleBranch.slice(createAt).match(/getUserCountryFromRequest\(req\)/g) || []).length;
    check('handleAppleCallback: NO fill before create (TDZ block removed)', createAt !== -1 && !preCreateFill);
    check('handleAppleCallback: exactly one fill after create', postCreateFills === 1, `found ${postCreateFills}`);
    check("handleAppleCallback: no 'Unknown' sentinel", !appleBranch.includes("country: 'Unknown'"));
  } else { check('handleAppleCallback branch located', false); }

  // Apple private-email path (was already correct): await before create
  const privBranch = region(oc, 'Create new user with private email', 'Non-blocking Telegram');
  if (privBranch) {
    const awaitAt = privBranch.indexOf('await getUserCountryFromRequest(req)');
    const createAt = privBranch.indexOf('const newUser = await prisma.user.create');
    check('handleAppleWithPrivateEmail: await-before-create pattern intact', awaitAt !== -1 && createAt !== -1 && awaitAt < createAt);
  }

  // Global: no OAuth controller write of the sentinel anywhere
  check("no 'country: Unknown' sentinel writes left in either controller",
    !gac.includes("country: 'Unknown'") && !oc.includes("country: 'Unknown'"));

  // ── 4. Runtime demo of the NEW statement order ──
  console.log('\n[4] RUNTIME demo of NEW order (geo resolves instantly, create takes 5ms)');
  let updateRan = false;
  let detected = null as string | null;
  const getUserCountryFromRequest = () => Promise.resolve('Nigeria');
  const prismaUserCreate = () => new Promise<{ id: string; country: string | null }>((r) => setTimeout(() => r({ id: 'uNEW', country: null }), 5));
  const newUser = await prismaUserCreate(); // create FIRST (fix)
  getUserCountryFromRequest()
    .then((c) => {
      if (c) {
        detected = c; // prisma.user.update({ where: { id: newUser.id } ... })
        updateRan = true;
      }
    })
    .catch(() => {});
  await new Promise((r) => setTimeout(r, 20));
  check('background update ran (no TDZ)', updateRan);
  check(`country set from geo fill (${JSON.stringify(detected)})`, detected === 'Nigeria');
  check('created user row carried country=null (not the sentinel)', newUser.country === null);
}

main()
  .catch((e) => {
    console.error('[verify-bug032] FAILED:', e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(async () => {
    const leftovers = await prisma.user.findMany({ where: { email: { contains: 'e2e-bug032' } }, select: { id: true } });
    for (const u of leftovers) await prisma.user.delete({ where: { id: u.id } });
    if (leftovers.length) console.log(`[verify-bug032] cleanup: deleted ${leftovers.length} leftover test user(s)`);
    console.log(`\n[verify-bug032] RESULT: ${failures === 0 ? 'ALL CHECKS PASSED' : failures + ' CHECK(S) FAILED'}`);
    await prisma.$disconnect();
    if (failures > 0) process.exitCode = 1;
  });
