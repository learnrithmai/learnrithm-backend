import prisma from "./src/config/db/prisma";

async function main() {
  const p = prisma as any;
  const a = await p.assignment.findUnique({
    where: { id: "6ad4c2e141e5363caefff9f7" },
    select: { title: true, readingPassages: true },
  });
  const passages: any[] = Array.isArray(a?.readingPassages) ? a.readingPassages : [];
  console.log(`assignment: ${a.title}`);
  console.log(`passages: ${passages.length}`);
  for (const x of passages) console.log(`  - "${x.title}" (${String(x.text).length} chars)`);
  await prisma.$disconnect();
}
main().catch(async (e) => { console.error("ERR:", e?.message || e); await prisma.$disconnect(); process.exit(1); });
