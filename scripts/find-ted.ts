/**
 * READ-ONLY diagnostic — find Ted's user record and why he reads as free.
 * Prints subscription fields + Subscription rows. Writes nothing.
 *
 * Run: cd backend && npx ts-node --transpile-only scripts/find-ted.ts
 * (or npx tsx scripts/find-ted.ts)
 */
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

function mask(email: string): string {
  const [name, domain] = email.split("@");
  if (!domain) return "***";
  const visible = name.slice(0, 3);
  return `${visible}${"*".repeat(Math.max(name.length - 3, 2))}@${domain}`;
}

async function main() {
  // Find users matching "ted" in email or name (case-insensitive).
  const users = await prisma.user.findMany({
    where: {
      OR: [
        { email: { contains: "ted", mode: "insensitive" } },
        { name: { contains: "ted", mode: "insensitive" } },
      ],
    },
    select: {
      id: true,
      email: true,
      name: true,
      createdAt: true,
      isPro: true,
      coursesGeneratedCount: true,
      subscriptionStatus: true,
      subscriptionPlan: true,
      subscriptionExpiresAt: true,
      subscriptionPurchasedAt: true,
      revenuecatUserId: true,
      revenuecatEntitlements: true,
      plan: true,
    },
    take: 20,
  });

  console.log(`Found ${users.length} candidate user(s):\n`);
  for (const u of users) {
    console.log("──────────────────────────────────────────────");
    console.log(`id:            ${u.id}`);
    console.log(`email:         ${mask(u.email)}`);
    console.log(`name:          ${u.name || "(none)"}`);
    console.log(`createdAt:     ${u.createdAt?.toISOString?.() ?? u.createdAt}`);
    console.log(`isPro:         ${u.isPro} (${typeof u.isPro})`);
    console.log(`coursesGen:    ${u.coursesGeneratedCount ?? "null"}`);
    console.log(`plan:          ${u.plan}`);
    console.log(`subStatus:     ${u.subscriptionStatus}`);
    console.log(`subPlan:       ${u.subscriptionPlan}`);
    console.log(`subExpiresAt:  ${u.subscriptionExpiresAt ? new Date(u.subscriptionExpiresAt).toISOString() : "null"}  ${u.subscriptionExpiresAt && new Date(u.subscriptionExpiresAt).getTime() < Date.now() ? "  ⚠️ ALREADY EXPIRED" : ""}`);
    console.log(`subPurchasedAt:${u.subscriptionPurchasedAt ? new Date(u.subscriptionPurchasedAt).toISOString() : "null"}`);
    console.log(`rcUserId:      ${u.revenuecatUserId ?? "null"}`);
    console.log(`rcEntitlements:${JSON.stringify(u.revenuecatEntitlements)}`);

    const subs = await prisma.subscription.findMany({
      where: { OR: [{ userId: u.id }, { email: u.email }] },
      orderBy: { subscriptionCreatedAt: "desc" },
      take: 5,
    });
    if (subs.length === 0) {
      console.log(`Subscription rows: NONE`);
    } else {
      console.log(`Subscription rows (${subs.length}):`);
      for (const s of subs) {
        console.log(`  - id=${s.id} provider=${s.provider ?? "?"} status=${s.status} plan=${String(s.plan ?? s.product ?? "?")} createdAt=${s.subscriptionCreatedAt?.toISOString?.() ?? s.subscriptionCreatedAt} renewsAt=${s.subscriptionRenewsAt?.toISOString?.() ?? s.subscriptionRenewsAt ?? "null"}`);
      }
    }
  }

  // ALSO: any recently-granted RC entitlements around the last 14 days, to
  // catch a webhook that updated a DIFFERENT user than Ted's account.
  const cutoff = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
  const recentPro = await prisma.user.findMany({
    where: {
      OR: [
        { subscriptionPurchasedAt: { gte: cutoff } },
        { updatedAt: { gte: cutoff }, isPro: true },
      ],
    },
    select: {
      id: true,
      email: true,
      isPro: true,
      subscriptionExpiresAt: true,
      subscriptionPlan: true,
      revenuecatUserId: true,
      updatedAt: true,
    },
    orderBy: { updatedAt: "desc" },
    take: 25,
  });
  console.log("\n════ Recently active/Pro users (last 14d, newest first) ════");
  for (const u of recentPro) {
    console.log(`${mask(u.email)}  isPro=${u.isPro} expires=${u.subscriptionExpiresAt ? new Date(u.subscriptionExpiresAt).toISOString() : "null"} rcUser=${u.revenuecatUserId ?? "null"} updated=${u.updatedAt.toISOString()}`);
  }
}

main()
  .catch((e) => {
    console.error("Diagnostic failed:", e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
