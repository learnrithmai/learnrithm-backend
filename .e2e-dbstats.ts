/**
 * READ-ONLY probe for BUG-033/034 verification.
 * Sizes the collections the /course/dashboard handler hits and finds a heavy
 * real user (most courses) — never writes anything.
 */
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient({ log: [] });

async function collStats(name: string) {
  const res: any = await prisma.$runCommandRaw({ collStats: name });
  return {
    count: res?.count ?? res?.raw?.count,
    avgObjSize: res?.avgObjSize ?? res?.raw?.avgObjSize,
    sizeBytes: res?.size ?? res?.raw?.size,
    indexSizes: Object.keys(res?.indexSizes?.raw ?? res?.indexSizes ?? {}),
  };
}

async function timed<T>(label: string, fn: () => Promise<T>): Promise<T> {
  const t0 = Date.now();
  const out = await fn();
  console.log(`  [${label}] ${Date.now() - t0}ms`);
  return out;
}

async function main() {
  for (const c of ["Course", "Topic", "SubtopicCompletion", "QuizResult", "User"]) {
    try {
      const s = await timed(`collStats ${c}`, () => collStats(c));
      console.log(`  ${c}: count=${s.count} avgObj=${s.avgObjSize}B indexes=${s.indexSizes.join(",")}`);
    } catch (e: any) {
      console.log(`  ${c}: stats failed: ${e.message}`);
    }
  }

  // Heavy users (read-only): top 3 by course count
  const heavy = await timed("groupBy userEmail", () =>
    (prisma as any).course.groupBy({
      by: ["userEmail"],
      _count: { _all: true },
      orderBy: { _count: { userEmail: "desc" } },
      take: 3,
    })
  );
  console.log("HEAVY USERS (courses):", JSON.stringify(heavy, null, 2));
}

main()
  .catch((e) => { console.error("FATAL", e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
