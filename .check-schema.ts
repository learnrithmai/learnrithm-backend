import prisma from "./src/config/db/prisma";

async function main() {
  const p = prisma as any;
  const cols: any = await p.$runCommandRaw({ listCollections: 1 });
  const names = (cols.cursor.firstBatch as any[]).map((c: any) => c.name);
  console.log("CourseBookmark collection:", names.includes("CourseBookmark") ? "EXISTS" : "MISSING");
  if (names.includes("CourseBookmark")) {
    const idx: any = await p.$runCommandRaw({ listIndexes: "CourseBookmark" });
    console.log("CourseBookmark indexes:", (idx.cursor.firstBatch as any[]).map((i: any) => JSON.stringify(i.key)).join(" | "));
  }
  const ti: any = await p.$runCommandRaw({ listIndexes: "Topic" });
  console.log("Topic indexes:", (ti.cursor.firstBatch as any[]).map((i: any) => JSON.stringify(i.key)).join(" | "));
  const si: any = await p.$runCommandRaw({ listIndexes: "SubtopicCompletion" });
  console.log("SubtopicCompletion indexes:", (si.cursor.firstBatch as any[]).map((i: any) => JSON.stringify(i.key)).join(" | "));
  await prisma.$disconnect();
}
main().catch(async (e) => { console.error("ERR:", e?.message || e); await prisma.$disconnect(); process.exit(1); });
