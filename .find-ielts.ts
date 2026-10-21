import prisma from "./src/config/db/prisma";

async function main() {
  const p = prisma as any;
  const a = await p.assignment.findFirst({
    where: { title: { contains: "ielts", mode: "insensitive" } },
    orderBy: { createdAt: "desc" },
    select: { id: true, title: true, instructions: true, sourceType: true, strategy: true, generatedUsing: true },
  });
  console.log("assignment:", a.title, "| sourceType:", a.sourceType, "| strategy:", a.strategy, "| using:", a.generatedUsing);
  console.log("instructions full:", String(a.instructions ?? ""));

  const qs = await p.assignmentQuestion.findMany({
    where: { assignmentId: a.id },
    orderBy: { order: "asc" },
    select: { order: true, type: true, prompt: true, options: true },
  });
  console.log(`\nquestions: ${qs.length}`);
  for (const q of qs.slice(0, 3)) {
    console.log(`\n--- q${q.order} [${q.type}] prompt (${String(q.prompt).length} chars):`);
    console.log(String(q.prompt).slice(0, 600));
  }
  const totalPromptLen = qs.reduce((n: number, q: any) => n + String(q.prompt).length, 0);
  console.log(`\ntotal prompt chars across ${qs.length} questions: ${totalPromptLen}`);
  await prisma.$disconnect();
}
main().catch(async (e) => { console.error("ERR:", e?.message || e); await prisma.$disconnect(); process.exit(1); });
