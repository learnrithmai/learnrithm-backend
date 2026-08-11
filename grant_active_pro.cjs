// Grant Pro to users who have an ACTIVE web subscription (Paystack/Polar) but
// are stuck not-Pro. "Active" = a Subscription record with status active/trialing
// OR a latestRenewsAt in the future. Safe: skips expired and unknown.
const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

(async () => {
  const paid = await prisma.user.findMany({
    where: { OR: [ { plan: { notIn: ['free'] } }, { revenuecatUserId: { not: null } }, { revenuecatEntitlements: { isEmpty: false } } ] },
    select: { id:true,email:true,isPro:true,plan:true,subscriptionExpiresAt:true,subscriptionStatus:true },
  });
  const affected = paid.filter((u) => u.isPro !== true);
  const now = Date.now();
  let granted = 0;

  console.log(`Checking ${affected.length} paid-not-Pro users for ACTIVE web subscriptions...`);
  for (const u of affected) {
    const subs = await prisma.subscription.findMany({ where: { OR: [{ userId: u.id }, { email: u.email }] } });
    const renews = subs.map((s) => new Date(s.subscriptionRenewsAt)).filter((d) => !isNaN(d));
    const latestRenew = renews.length ? new Date(Math.max(...renews)) : null;
    const statuses = subs.map((s) => s.status);
    const hasActive = statuses.some((s) => s === 'active' || s === 'trialing');
    const isActive = hasActive || (latestRenew && latestRenew.getTime() > now);

    if (isActive) {
      const product = subs.find((s) => s.product)?.product || u.plan;
      await prisma.user.update({
        where: { id: u.id },
        data: {
          isPro: true,
          subscriptionStatus: 'active',
          subscriptionExpiresAt: latestRenew,
          subscriptionPlan: product,
        },
      });
      granted++;
      console.log(`  ✅ Pro granted: ${u.email} | plan=${u.plan} | expires=${latestRenew?.toISOString() || 'n/a'} | was isPro=${u.isPro}`);
    }
  }
  console.log(`\nDone. ${granted} active user(s) granted Pro.`);
  await prisma.$disconnect();
})().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
