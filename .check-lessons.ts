import prisma from "./src/config/db/prisma";

async function main() {
  const course: any = await prisma.course.findUnique({
    where: { id: "6ad538566450e1fd26c61427" },
    select: { content: true },
  });
  const parsed: any = JSON.parse(course.content);
  const subs: any[] = parsed.sections[0].subtopics;
  console.log(`subtopics (${subs.length}):`);
  for (const s of subs) {
    const q = (s?.quizQuestions ?? s?.questions ?? []).length;
    console.log(` - "${s.title}" | theory ${(s.theory ?? "").length} chars | quiz questions: ${q} | keys: ${Object.keys(s).join(",")}`);
  }
  // sample the theory quality (first 700 chars of the weakest one)
  console.log("\n--- sample (Newton's First Law theory, first 700 chars) ---");
  console.log(subs[0].theory?.slice(0, 700));
  const vids = course.content.match(/(?:youtube\.com\/watch\?v=|youtu\.be\/)[\w-]{6,}/g) ?? [];
  console.log("\nyoutube links:", vids.length ? [...new Set(vids)] : "0 — none");
  await prisma.$disconnect();
}
main().catch(async (e) => { console.error("ERR:", e?.message || e); await prisma.$disconnect(); process.exit(1); });
