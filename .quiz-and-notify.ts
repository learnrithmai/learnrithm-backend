// Third physics email test: kinematics gaps (none covered by current lessons)
// → forces new add_lesson actions → real rebuild → email fires.
import jwt from "jsonwebtoken";
import prisma from "./src/config/db/prisma";

async function main() {
  const user = await prisma.user.findUnique({
    where: { email: "peter@learnrithm.com" },
    select: { id: true, email: true },
  });
  if (!user) throw new Error("user not found");

  const quiz = await prisma.quizResult.create({
    data: {
      userId: user.id,
      userEmail: user.email,
      topic: "Speed, Velocity and Acceleration",
      score: 2n,
      totalQuestions: 9n,
      accuracy: 22,
      completed: true,
      quizType: "practice",
      createdAt: new Date(),
      timeSpent: 365n,
      subtopics: [],
      questions: [],
      failedConcepts: [
        {
          id: "fc-1",
          question:
            "A runner completes one full 400 m lap of a track in 50 s. What are her average speed and average velocity?",
          userAnswer: "Both are 8 m/s",
          correctAnswer:
            "Average speed is 8 m/s, but average velocity is 0 — she finishes where she started, so displacement is zero",
          explanation:
            "Speed uses total distance; velocity uses displacement (straight-line from start to end).",
        },
        {
          id: "fc-2",
          question:
            "A car drives around a bend at a steady 30 km/h. Is it accelerating?",
          userAnswer: "No — its speed isn't changing",
          correctAnswer:
            "Yes — acceleration is any change in VELOCITY, and the direction is changing as it turns",
          explanation:
            "Velocity has direction. Changing direction at constant speed is still acceleration.",
        },
        {
          id: "fc-3",
          question:
            "On a speed-time graph, a horizontal straight line means the object is:",
          userAnswer: "Not moving",
          correctAnswer:
            "Moving at constant speed — a horizontal line means speed isn't changing, not that it's zero",
          explanation:
            "Zero speed would be a line ON the time axis. Any horizontal line above it = steady speed.",
        },
      ],
    } as any,
  });
  console.log("quiz created:", String(quiz.id), "| 2/9 — speed-vs-velocity, direction acceleration, graphs");

  const token = jwt.sign({ user: { id: user.id } }, process.env.JWT_SECRET as string, { expiresIn: "1h" });
  console.log("firing Jerry's Path…");
  const t0 = Date.now();
  const run = await fetch("http://127.0.0.1:5000/api/v2/agent-path/run", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ shadow: false }),
  });
  const body = await run.json();
  console.log(`run: HTTP ${run.status} in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
  console.log("stats:", JSON.stringify(body.stats || body).slice(0, 300));
  await prisma.$disconnect();
}
main().catch(async (e) => {
  console.error("ERR:", e?.message || e);
  await prisma.$disconnect();
  process.exit(1);
});
