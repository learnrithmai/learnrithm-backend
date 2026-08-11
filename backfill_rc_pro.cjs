// Backfill Pro for users who subscribed via RevenueCat but are stuck on free.
// Root cause (now fixed in src/routes/webhooks/revenuecat.ts): INITIAL_PURCHASE
// arrived with entitlement_ids:[] so the webhook wrote isPro=false on real
// purchases. This script checks each affected user's LIVE entitlement via the
// RevenueCat REST API and corrects isPro.
//
// Phases:
//   Phase 1 (no key needed): list candidate users (revenuecatUserId set, isPro=false).
//   Phase 2 (needs secret key): call RC REST, check entitlements.pro.isActive, correct isPro.
//
// DRY-RUN by default (no writes). Add --apply to actually update MongoDB.
//
// Usage:
//   node backfill_rc_pro.cjs                                      # phase 1 only
//   REVENUECAT_SECRET_API_KEY=sk_... node backfill_rc_pro.cjs     # dry-run w/ RC check
//   REVENUECAT_SECRET_API_KEY=sk_... node backfill_rc_pro.cjs --apply   # grant
//
// NOTE: REVENUECAT_SECRET_API_KEY must be the SECRET key (sk_...), NOT the
// public appl_/goog_ SDK key — the public key will get HTTP 401 from the REST API.

const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();
const RC_SECRET = process.env.REVENUECAT_SECRET_API_KEY;
const APPLY = process.argv.includes('--apply');

(async () => {
  // Phase 1 — candidates: RevenueCat-associated users currently marked free.
  const candidates = await prisma.user.findMany({
    where: { revenuecatUserId: { not: null }, isPro: false },
    select: {
      id: true, email: true, isPro: true, revenuecatUserId: true,
      revenuecatEntitlements: true, subscriptionExpiresAt: true,
      subscriptionPlan: true, plan: true,
    },
  });

  console.log(`Phase 1 — candidate users (revenuecatUserId set, isPro=false): ${candidates.length}`);
  if (candidates.length === 0) {
    console.log('Nothing to backfill. ✅');
    await prisma.$disconnect();
    return;
  }
  console.log('Sample:', JSON.stringify(
    candidates.slice(0, 5).map(u => ({ id: u.id, email: u.email, rcUser: u.revenuecatUserId, plan: u.plan })),
    null, 0,
  ));

  if (!RC_SECRET) {
    console.log('\nPhase 2 SKIPPED — set REVENUECAT_SECRET_API_KEY (the sk_ secret key) to check live entitlements and grant.');
    console.log('Run: REVENUECAT_SECRET_API_KEY=sk_... node backfill_rc_pro.cjs [--apply]');
    await prisma.$disconnect();
    return;
  }

  // Phase 2 — check live RC entitlement and correct.
  console.log(`\nPhase 2 — checking live RevenueCat entitlements (${APPLY ? 'APPLY (writing)' : 'DRY-RUN (no writes)'})...`);
  let wouldGrant = 0, stillInactive = 0, errors = 0;

  for (const u of candidates) {
    try {
      const rcUserId = u.revenuecatUserId || u.id;
      const res = await fetch(`https://api.revenuecat.com/v1/subscribers/${encodeURIComponent(rcUserId)}`, {
        headers: {
          Authorization: 'Basic ' + Buffer.from(RC_SECRET + ':').toString('base64'),
          'Content-Type': 'application/json',
        },
      });
      if (!res.ok) {
        if (res.status === 401) {
          console.error('❌ RC 401 Unauthorized — REVENUECAT_SECRET_API_KEY is wrong. You likely used the public appl_ key; you need the sk_ SECRET key.');
          errors++;
          break;
        }
        console.warn(`  ${u.email}: RC HTTP ${res.status}`);
        errors++;
        continue;
      }
      const data = await res.json();
      const pro = data?.subscriber?.entitlements?.pro;
      if (pro?.isActive === true) {
        wouldGrant++;
        const expiry = pro.expirationDate ? new Date(pro.expirationDate) : null;
        const plan = pro.productIdentifier || 'pro';
        console.log(`  ${APPLY ? '✅ GRANT' : '👉 would grant'} Pro → ${u.email} (expires ${expiry?.toISOString() || 'never'}, product ${plan})`);
        if (APPLY) {
          await prisma.user.update({
            where: { id: u.id },
            data: {
              isPro: true,
              subscriptionStatus: 'active',
              subscriptionPlan: plan,
              subscriptionExpiresAt: expiry,
              plan: 'pro',
            },
          });
        }
      } else {
        stillInactive++;
      }
    } catch (e) {
      errors++;
      console.warn(`  ${u.email}: error ${e.message}`);
    }
  }

  console.log(`\nSummary: ${wouldGrant} ${APPLY ? 'granted' : 'would-be-granted'} Pro | ${stillInactive} confirmed inactive | ${errors} errors`);
  if (!APPLY && wouldGrant > 0) {
    console.log('\n(dry-run only — re-run with --apply to write these changes.)');
  }
  await prisma.$disconnect();
})().catch((e) => {
  console.error('FAILED:', e?.message || e);
  process.exit(1);
});
