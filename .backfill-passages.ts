// Backfill missing reading passages for assignments whose questions reference
// "the text" / "the passage" but have no readingPassages stored. Idempotent —
// safe to re-run after a kill; skips anything already fixed.
import prisma from "./src/config/db/prisma";
import openaiService from "./src/services/openai/openaiService";

const CAP = Number(process.argv[2] ?? 30);

async function main() {
  const p = prisma as any;

  // Candidates: questions citing a text + assignment without passages
  const citing = await p.assignmentQuestion.findMany({
    where: {
      OR: [
        { prompt: { contains: "the text", mode: "insensitive" } },
        { prompt: { contains: "the passage", mode: "insensitive" } },
      ],
    },
    select: { assignmentId: true },
  });
  const ids = [...new Set(citing.map((q: any) => q.assignmentId))];
  console.log(`assignments with text-citing questions: ${ids.length}`);

  const broken: any[] = [];
  for (const id of ids) {
    const a = await p.assignment.findUnique({
      where: { id },
      select: { id: true, title: true, courseSubject: true, readingPassages: true, createdAt: true, status: true, dueDate: true },
    });
    // Actionable first: still open and not yet due. Historical (completed/
    // expired) assignments only matter for records, not for students trying
    // to do work right now.
    if (a && !Array.isArray(a.readingPassages) && a.status === "assigned" && new Date(a.dueDate) > new Date()) {
      broken.push(a);
    }
  }
  broken.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  const batch = broken.slice(0, CAP);
  console.log(`broken (no passages): ${broken.length} — processing ${batch.length} (newest first)`);

  let fixed = 0;
  for (const a of batch) {
    try {
      const qs = await p.assignmentQuestion.findMany({
        where: { assignmentId: a.id },
        orderBy: { order: "asc" },
        select: { prompt: true, options: true },
      });
      const res = await openaiService.chatCompletion(
        [
          {
            role: "system",
            content:
              "You are completing a reading assignment for Learnrithm AI. The questions reference reading texts that were never written. Write EVERY referenced text so the assignment is fully answerable. Return ONLY valid JSON.",
          },
          {
            role: "user",
            content: `Subject: ${a.courseSubject}\nAssignment title: ${a.title}\n\nQuestions:\n${qs
              .map((q: any, i: number) => `${i + 1}. ${q.prompt}`)
              .join("\n")}\n\nReturn JSON: { "passages": [ { "title": string (the text's title as referenced, e.g. "The History of Coffee"), "text": string (the complete reading passage, 150-350 words, at the reading level implied by the assignment) } ] }. Include one passage per distinct referenced text. Return ONLY the JSON object.`,
          },
        ],
        { responseFormat: "json", timeoutMs: 120000 },
      );
      const parsed = JSON.parse(res.content);
      const passages = (parsed.passages ?? []).filter((x: any) => x?.title && x?.text?.length > 100);
      if (!passages.length) {
        console.log(`  - ${a.id} "${a.title}" → model returned no usable passages, skipping`);
        continue;
      }
      await p.assignment.update({ where: { id: a.id }, data: { readingPassages: passages } });
      fixed++;
      console.log(`  + ${a.id} "${a.title}" → ${passages.length} passage(s): ${passages.map((x: any) => x.title).join(", ")}`);
    } catch (err) {
      console.log(`  ! ${a.id} "${a.title}" → ${err instanceof Error ? err.message.slice(0, 120) : err}`);
    }
  }
  console.log(`\ndone: ${fixed}/${batch.length} assignments fixed`);
  await prisma.$disconnect();
}
main().catch(async (e) => { console.error("ERR:", e?.message || e); await prisma.$disconnect(); process.exit(1); });
