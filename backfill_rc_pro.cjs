// Backfill Pro for users who paid (plan = charged_*/trial/named) but are stuck on free.
// Looks each up in RevenueCat by their app user id (= user.id, what the app's
// identifyUser uses) and grants Pro where RC confirms an active `pro` entitlement.
//
// DRY-RUN by default. --apply to write.
// Needs REVENUECAT_SECRET_API_KEY = the sk_ secret key (NOT the public appl_/goog_).
//
//   REVENUECAT_SECRET_API_KEY=sk_... node backfill_rc_pro.cjs            # dry-run
//   REVENUECAT_SECRET_API_KEY=sk_... node backfill_rc_pro.cjs --apply    # grant

const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();
const RC_SECRET = process.env.REVENUECAT_SECRET_API_KEY;
const APPLY = process.argv.includes('--apply');

(async () => {
  // Candidates: paid plan marker but not Pro. (revenuecatUserId is usually null
  // because the webhook barely ever fired — so we key off `plan` instead.)
  const candidates = await prisma.user.findMany({
    where: { isPro: false, NOT: [{ plan: null }, { plan: 'free' }] },
    select: {
      id: true, email: true, plan: true, isPro: true,
      revenuecatUserId: true, subscriptionExpiresAt: true,
    },
  });

  console.log(`Phase 1 — paid-plan users stuck on free: ${candidates.length}`);
  if (candidates.length === 0) { console.log('Nothing to backfill. ✅'); await prisma.$disconnect(); return; }
  console.log('Sample:', JSON.stringify(candidates.slice(0, 5).map(u => ({ id: u.id, email: u.email, plan: u.plan })), null, 0));

  if (!RC_SECRET) {
    console.log('\nSet REVENUECAT_SECRET_API_KEY (sk_ secret) to check live entitlements.');
    await prisma.$disconnect();
    return;
  }

  console.log(`\nPhase 2 — checking RevenueCat by user.id (${APPLY ? 'APPLY' : 'DRY-RUN'})...`);
  let grant = 0, inactive = 0, notFound = 0, errors = 0;
  const grantList = [], reviewList = [];

  for (const u of candidates) {
    try {
      const res = await fetch(`https://api.revenuecat.com/v1/subscribers/${encodeURIComponent(u.id)}`, {
        headers: { Authorization: 'Basic ' + Buffer.from(RC_SECRET + ':').toString('base64'), 'Content-Type': 'application/json' },
      });
      if (res.status === 401) { console.error('❌ RC 401 — secret key wrong (need sk_, not appl_).'); errors++; break; }
      if (res.status === 404) { notFound++; reviewList.push({ email: u.email, plan: u.plan, reason: 'not in RC (web/legacy?)' }); continue; }
      if (!res.ok) { errors++; console.warn(`  ${u.email}: RC ${res.status}`); continue; }
      const data = await res.json();
      const pro = data?.subscriber?.entitlements?.pro;
      if (pro?.isActive === true) {
        grant++;
        const expiry = pro.expirationDate ? new Date(pro.expirationDate) : null;
        const plan = pro.productIdentifier || u.plan || 'pro';
        grantList.push({ email: u.email, plan, expiry: expiry?.toISOString() || 'never' });
        if (APPLY) {
          await prisma.user.update({ where: { id: u.id }, data: { isPro: true, subscriptionStatus: 'active', subscriptionPlan: plan, subscriptionExpiresAt: expiry, plan: 'pro', revenuecatUserId: u.id } });
        }
      } else {
        inactive++;
        reviewList.push({ email: u.email, plan: u.plan, reason: pro ? 'RC entitlement not active' : 'no pro entitlement' });
      }
    } catch (e) { errors++; console.warn(`  ${u.email}: ${e.message}`); }
  }

  console.log(`\n— ${APPLY ? 'GRANTED' : 'WOULD GRANT'} Pro (RC active): ${grant} —`);
  grantList.slice(0, 15).forEach(g => console.log(`  ${APPLY ? '✅' : '👉'} ${g.email} (plan ${g.plan}, expires ${g.expiry})`));
  if (grantList.length > 15) console.log(`  ...and ${grantList.length - 15} more`);
  console.log(`\n— Needs review (not in RC / not active): ${notFound + inactive} —`);
  reviewList.slice(0, 10).forEach(r => console.log(`  ⚠️ ${r.email} (${r.plan}) — ${r.reason}`));
  if (reviewList.length > 10) console.log(`  ...and ${reviewList.length - 10} more`);
  console.log(`\nSummary: ${grant} ${APPLY ? 'granted' : 'to grant'} | ${notFound} not-in-RC | ${inactive} RC-inactive | ${errors} errors`);
  if (!APPLY && grant > 0) console.log('(dry-run — re-run with --apply to write.)');
  await prisma.$disconnect();
})().catch((e) => { console.error('FAILED:', e?.message || e); process.exit(1); });
