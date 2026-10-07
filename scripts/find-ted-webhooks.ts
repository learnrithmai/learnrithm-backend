/**
 * READ-ONLY — all webhook events in Ted's purchase window with status.
 */
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

async function main() {
  const events = await prisma.webhookEvent.findMany({
    where: { createdAt: { gte: new Date("2026-08-10T20:00:00Z"), lte: new Date("2026-08-10T23:00:00Z") } },
    orderBy: { createdAt: "asc" },
  });
  for (const e of events) {
    const evt = (((e.rawPayload as Record<string, unknown>)?.data as Record<string, unknown>)?.event ?? {}) as Record<string, unknown>;
    console.log(`${e.createdAt.toISOString()} ${e.eventType.replace("revenuecat:", "")} type=${evt.type ?? "?"} processed=${e.processed} user=${String(evt.app_user_id ?? "").slice(0, 30)}`);
  }
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
