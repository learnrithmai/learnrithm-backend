/**
 * BUG-036 repro: "Create live quiz" takes 2+ minutes (topic "Law", 2026-10-14).
 *
 * Reproduces the exact app flow:
 *   1. POST /api/v2/ai/generate-quiz  { topic, numberOfQuestions: 10, ... }   (expo client timeout: 90s)
 *   2. POST /api/v2/quiz/sessions     { ..., questions }                      (after generation)
 *
 * Usage:
 *   npx tsx --env-file .env.development.local .e2e-bug036.ts            # run repro
 *   npx tsx --env-file .env.development.local .e2e-bug036.ts cleanup    # delete test data
 */
import jwt from "jsonwebtoken";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();
const BASE = "http://127.0.0.1:5000/api/v2";
const CLIENT_CEILING_MS = 90_000; // expo axios timeout (src/lib/api/client.ts:63)
const SCRIPT_TIMEOUT_MS = 480_000; // observe the FULL server response, past the client ceiling
const EMAIL = process.env.E2E_EMAIL || "e2e-bug036-x7k2p9@learnrithm.test";

const fmt = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

async function main() {
  if (process.argv[2] === "cleanup") return cleanup();

  // 1. Test user
  let user = await prisma.user.findUnique({ where: { email: EMAIL } });
  if (!user) {
    user = await prisma.user.create({
      data: {
        email: EMAIL,
        name: "E2E-TEST BUG-036 live quiz timing",
        method: "email",
        plan: "free",
        isVerified: true,
        country: "Unknown",
        createdAt: new Date(),
        lastLogin: new Date(),
      } as any,
    });
  }
  console.log(`[user] ${user.email} id=${user.id}`);

  const token = jwt.sign({ user: { id: user.id } }, process.env.JWT_SECRET as string, {
    expiresIn: "2h",
  });
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };

  const topics = ["Law", "Fractions"];
  let questions: any[] = [];

  for (const topic of topics) {
    const t0 = Date.now();
    console.log(`\n=== POST /ai/generate-quiz topic="${topic}" (10 questions) ===`);
    try {
      const res = await fetch(`${BASE}/ai/generate-quiz`, {
        method: "POST",
        headers,
        signal: AbortSignal.timeout(SCRIPT_TIMEOUT_MS),
        body: JSON.stringify({
          topic,
          numberOfQuestions: 10,
          difficulty: "medium",
          educationLevel: "intermediate",
          language: "english",
          subtopics: [],
        }),
      });
      const dt = Date.now() - t0;
      const body = await res.json().catch(() => ({}));
      const n = Array.isArray(body?.questions) ? body.questions.length : Array.isArray(body) ? body.length : 0;
      console.log(`[generate-quiz "${topic}"] HTTP ${res.status} in ${fmt(dt)} | questions=${n}`);
      if (dt > CLIENT_CEILING_MS) {
        console.log(`  >>> BREACHES expo client 90s ceiling by ${fmt(dt - CLIENT_CEILING_MS)} — app shows failure/spinner`);
      }
      if (topic === "Law" && n > 0) questions = Array.isArray(body) ? body : body.questions;
      if (res.status !== 200) console.log(`  body: ${JSON.stringify(body).slice(0, 400)}`);
    } catch (e: any) {
      const dt = Date.now() - t0;
      console.log(`[generate-quiz "${topic}"] FAILED after ${fmt(dt)}: ${e.name}: ${e.message}`);
      if (dt > CLIENT_CEILING_MS) console.log(`  >>> also breaches 90s client ceiling`);
    }
  }

  // 2. Session creation (step 2 of the app flow) — with whatever questions we got
  if (questions.length > 0) {
    const t0 = Date.now();
    console.log(`\n=== POST /quiz/sessions (topic="Law", ${questions.length} questions) ===`);
    try {
      const res = await fetch(`${BASE}/quiz/sessions`, {
        method: "POST",
        headers,
        signal: AbortSignal.timeout(60_000),
        body: JSON.stringify({
          title: "Law",
          topic: "Law",
          subtopics: [],
          difficulty: "medium",
          numberOfQuestions: questions.length,
          questions,
          timeLimit: null,
          allowMultipleAttempts: false,
          showAnswersAfter: true,
        }),
      });
      const dt = Date.now() - t0;
      const body = await res.json().catch(() => ({}));
      console.log(`[create-session] HTTP ${res.status} in ${fmt(dt)} | sessionCode=${body?.sessionCode ?? "n/a"}`);
    } catch (e: any) {
      console.log(`[create-session] FAILED after ${fmt(Date.now() - t0)}: ${e.message}`);
    }
  } else {
    console.log("\n[create-session] skipped — no generated questions available");
  }

  console.log("\nDone. Run `npx tsx --env-file .env.development.local .e2e-bug036.ts cleanup` to remove test data.");
}

async function cleanup() {
  const user = await prisma.user.findUnique({ where: { email: EMAIL } });
  if (!user) return console.log("nothing to clean");
  const sessions = await (prisma as any).sharedQuizSession.deleteMany({ where: { creatorId: user.id } });
  const quizzes = await (prisma as any).generatedQuiz.deleteMany({ where: { userId: user.id } }).catch(() => null);
  await prisma.user.delete({ where: { id: user.id } });
  console.log(`cleaned: ${sessions.count} sessions, ${quizzes?.count ?? "?"} generatedQuizzes, 1 user (${user.email})`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
