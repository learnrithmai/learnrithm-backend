/**
 * One-off: also grant Ted Lattis' gmail account (ted***@gmail.com) the same
 * Pro window as his real account. Peter's call — zero friction across his own
 * accounts, no extra charge. The gmail account has NO RevenueCat linkage (the
 * purchase lives on his theproductcounsel account), so only the DB fields are
 * written; revenuecatUserId is left untouched.
 *
 * DRY RUN by default — pass --run to execute.
 */
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

const RUN = process.argv.includes("--run");
const USER_ID = "6a7a399b37990f348e4b2473"; // Ted's gmail account (duplicate)

async function main() {
  console.log(`Mode: ${RUN ? "⚠️  RUN — writes will execute" : "DRY RUN (pass --run to execute)"}\n`);

  const user = await prisma.user.findUnique({
    where: { id: USER_ID },
    select: { id: true, email: true, name: true, isPro: true, plan: true, revenuecatUserId: true },
  });
  if (!user) throw new Error(`User ${USER_ID} not found — aborting`);
  console.log(`User: ${user.name} (${user.email.replace(/(.{3}).*(@.*)/, "$1***$2")}) isPro=${user.isPro} plan=${user.plan}`);
  if (user.isPro === true) {
    console.log("Already pro — nothing to do");
    return;
  }

  const grant = {
    isPro: true,
    subscriptionStatus: "active",
    subscriptionPlan: "000003",
    // Same window as the real purchase on his main account.
    subscriptionExpiresAt: new Date("2027-08-10T20:53:12Z"),
    subscriptionPurchasedAt: new Date("2026-08-10T20:53:21Z"),
    revenuecatEntitlements: ["pro"],
    // Deliberately NOT set: this account has no RC linkage and no alias.
    plan: "charged_yearly",
  };
  console.log("Grant payload:", JSON.stringify(grant, null, 2));

  if (!RUN) {
    console.log("\nDRY RUN — no writes performed.");
    return;
  }

  await prisma.user.update({ where: { id: USER_ID }, data: grant });
  const verify = await prisma.user.findUnique({ where: { id: USER_ID }, select: { isPro: true, subscriptionExpiresAt: true } });
  console.log(`\nVERIFY: DB isPro=${verify?.isPro} expires=${verify?.subscriptionExpiresAt?.toISOString() ?? null}`);
  console.log("Done — gmail account has Pro until 2027-08-10.");
}

main()
  .catch((e) => {
    console.error("Grant failed:", e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
