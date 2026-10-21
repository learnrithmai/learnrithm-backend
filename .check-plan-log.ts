import prisma from "./src/config/db/prisma";

async function main() {
  const logs: any[] = await (prisma as any).agentDecisionLog.findMany({
    where: { userId: "68b2ee6025b4cfea881ec1a3" },
    orderBy: { createdAt: "desc" },
    take: 1,
  });
  const log = logs[0];
  console.log("diagnosis:", log.diagnosis);
  const plan = log.planJson as any;
  console.log("actions:", plan.actions.map((a: any) => `${a.type}: ${a.topic ?? a.reason ?? ""}`).join(" | "));
  const applied = log.actionsApplied as any[];
  console.log("applied:", applied.map((a: any) => `${a.type}${a.title ? ` → "${a.title}"` : ""}${a.status ? ` (${a.status})` : ""}`).join(" | "));
  await prisma.$disconnect();
}
main().catch(async (e) => { console.error("ERR:", e?.message || e); await prisma.$disconnect(); process.exit(1); });
