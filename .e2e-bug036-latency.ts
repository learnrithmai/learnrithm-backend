/**
 * BUG-036 latency isolation: pure openaiService latency vs endpoint overhead.
 *
 * Measures, in-process (no HTTP route, no YouTube attach, no persistence):
 *   A. One 2-question GLM batch EXACTLY as generateQuizBatch issues it
 *      (maxTokens 6000, timeoutMs 30000, retries=2) — does a single batch
 *      blow its own 30s client timeout?
 *   B. Same single call with timeoutMs 180000 — true model latency (thinking as configured).
 *   C. openaiService.generateQuiz("Law", 10) end-to-end service time — the
 *      exact call POST /ai/generate-quiz awaits.
 *
 * Run (thinking = whatever env says, currently "enabled"):
 *   npx tsx --env-file .env.development.local .e2e-bug036-latency.ts
 * Run with thinking disabled (env var beats --env-file):
 *   OPENAI_GLM_THINKING=disabled npx tsx --env-file .env.development.local .e2e-bug036-latency.ts
 */
import openaiService from "./src/services/openai/openaiService";
import { openaiConfig } from "./src/config/openai/openaiConfig";

const fmt = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
const t = <T>(fn: () => Promise<T>) => {
  const t0 = Date.now();
  return fn().then(
    (v) => ({ ms: Date.now() - t0, v }),
    (e) => ({ ms: Date.now() - t0, err: e }),
  );
};

const MESSAGES = (n: number) => [
  {
    role: "system" as const,
    content:
      "You are an expert quiz generator. Return valid JSON only. No markdown, no extra text. Array of questions with question, options, correctAnswer, explanation.",
  },
  {
    role: "user" as const,
    content: `Generate ${n} multiple-choice questions about "Law".

Parameters:
- Difficulty: medium
- Education Level: intermediate
- Language: english

Return JSON: {"questions":[{"question":"text","options":["A","B","C","D"],"correctAnswer":"A","explanation":"brief"}]}`,
  },
];

async function main() {
  console.log(
    `[config] model=${openaiConfig.model} glmThinking=${openaiConfig.glmThinking} baseUrl=${openaiConfig.baseUrl} reasoningEffort=${openaiConfig.reasoningEffort}\n`,
  );

  // A. single 2-question batch, exactly as generateQuizBatch calls it (30s client timeout, retries 2)
  const a = await t(() =>
    (openaiService as any).chatCompletion(MESSAGES(2), {
      responseFormat: "json",
      maxTokens: 6000,
      timeoutMs: 30000,
    }),
  );
  if (a.err) {
    console.log(`[A] batch(2q, maxTokens6000, timeout30s): FAILED after ${fmt(a.ms)} — ${a.err.message}`);
  } else {
    console.log(`[A] batch(2q, maxTokens6000, timeout30s): OK in ${fmt(a.ms)} (${a.v.content.length} chars)`);
    if (a.ms > 30000) console.log(`  >>> exceeded its own 30s per-call timeout window (timeout param didn't apply?)`);
  }

  // B. single 2-question batch, generous timeout — true model latency
  const b = await t(() =>
    (openaiService as any).chatCompletion(MESSAGES(2), {
      responseFormat: "json",
      maxTokens: 6000,
      timeoutMs: 180000,
      retries: 0,
    }),
  );
  if (b.err) {
    console.log(`[B] batch(2q, timeout180s, retries0): FAILED after ${fmt(b.ms)} — ${b.err.message}`);
  } else {
    console.log(`[B] batch(2q, timeout180s, retries0): OK in ${fmt(b.ms)} | usage=${JSON.stringify(b.v.usage)}`);
  }

  // C. the exact call the route awaits
  const c = await t(() => openaiService.generateQuiz({ topic: "Law", numberOfQuestions: 10, difficulty: "medium", educationLevel: "intermediate", language: "english" }));
  if (c.err) {
    console.log(`[C] generateQuiz(Law,10): FAILED after ${fmt(c.ms)} — ${c.err.message}`);
  } else {
    const parsed = JSON.parse(c.v.content);
    console.log(
      `[C] generateQuiz(Law,10): OK in ${fmt(c.ms)} | model=${c.v.model} | questions=${parsed.questions?.length} | usage=${JSON.stringify(c.v.usage)}`,
    );
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => process.exit(0));
