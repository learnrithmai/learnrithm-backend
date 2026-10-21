// Clone the fixed IELTS assignment to peter@learnrithm.com so he can test the
// full flow (read passages → answer → submit) on the web app.
import prisma from "./src/config/db/prisma";

const SOURCE_ID = "6ad4c2e141e5363caefff9f7";
const PETER_EMAIL = "peter@learnrithm.com";

async function main() {
  const p = prisma as any;
  const peter = await prisma.user.findUnique({ where: { email: PETER_EMAIL }, select: { id: true } });
  if (!peter) throw new Error("peter user not found");

  // Don't duplicate on re-run
  const existing = await p.assignment.findFirst({
    where: { userId: peter.id, title: { contains: "IELTS Academic Reading Diagnostic" } },
    select: { id: true, title: true },
  });
  if (existing) {
    console.log(`already assigned: ${existing.id} "${existing.title}"`);
    await prisma.$disconnect();
    return;
  }

  const src = await p.assignment.findUnique({
    where: { id: SOURCE_ID },
  });
  if (!src) throw new Error("source assignment not found");

  const now = new Date();
  const clone = await p.assignment.create({
    data: {
      userId: peter.id,
      userEmail: PETER_EMAIL,
      courseId: src.courseId,
      courseName: src.courseName,
      courseSubject: src.courseSubject,
      courseDifficulty: src.courseDifficulty,
      title: src.title,
      description: src.description,
      instructions: src.instructions,
      submissionType: src.submissionType,
      maxWords: src.maxWords,
      dueDate: new Date(now.getTime() + 7 * 86_400_000),
      status: "assigned",
      generatedUsing: src.generatedUsing,
      createdAt: now,
      emailSentAt: now,
      assignmentType: src.assignmentType,
      reason: src.reason,
      difficulty: src.difficulty,
      estimatedMinutes: src.estimatedMinutes,
      learningObjective: src.learningObjective,
      strategy: src.strategy,
      sourceType: src.sourceType,
      readingPassages: src.readingPassages ?? [],
    },
  });

  const questions = await p.assignmentQuestion.findMany({ where: { assignmentId: SOURCE_ID } });
  for (const q of questions) {
    await p.assignmentQuestion.create({
      data: {
        assignmentId: clone.id,
        conceptIds: q.conceptIds ?? [],
        type: q.type,
        prompt: q.prompt,
        options: q.options ?? [],
        correctAnswer: q.correctAnswer,
        acceptableAnswers: q.acceptableAnswers ?? [],
        points: q.points,
        difficulty: q.difficulty,
        rubric: q.rubric,
        explanation: q.explanation,
        sourceType: q.sourceType,
        sourceId: q.sourceId,
        order: q.order,
      },
    });
  }

  const passages: any[] = Array.isArray(clone.readingPassages) ? clone.readingPassages : [];
  console.log(`cloned: ${clone.id} "${clone.title}"`);
  console.log(`questions: ${questions.length} | passages: ${passages.length} (${passages.map((x: any) => x.title).join(", ")})`);
  console.log(`web: https://app.learnrithm.com/dashboard/assignments`);
  await prisma.$disconnect();
}
main().catch(async (e) => { console.error("ERR:", e?.message || e); await prisma.$disconnect(); process.exit(1); });
