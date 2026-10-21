/**
 * BUG-004 + BUG-036 post-fix verification.
 *
 * In-process (no HTTP route, no dev-server dependency): calls the exact
 * openaiService.generateQuiz path that POST /ai/generate-quiz awaits —
 * topic "Law", 10 questions — and times it. Thinking mode comes from env
 * (.env.development.local has OPENAI_GLM_THINKING="enabled" — do not change).
 *
 * What to look for in the output:
 *   1. wall well under the client's hard 90s ceiling on POST /ai/generate-quiz;
 *   2. the new "Quiz generation complete" summary line: batchesFailed=0,
 *      batchRetriesUsed=0, sequentialFallback=false → no silent retry cascade;
 *   3. no "Primary attempt failed, retrying with doubled budget" /
 *      "Transient error ... Retrying" lines above it (same check, at the batch
 *      and transport layers).
 *
 * Run twice:
 *   npx tsx --env-file .env.development.local .e2e-bug036-verify.ts
 */
import openaiService from "./src/services/openai/openaiService";
import { openaiConfig } from "./src/config/openai/openaiConfig";

const CLIENT_CEILING_MS = 90_000; // hard client timeout on POST /ai/generate-quiz

async function main() {
  const runTag = process.env.VERIFY_RUN ?? "1";
  console.log(
    `[config] run=${runTag} model=${openaiConfig.model} glmThinking=${openaiConfig.glmThinking} baseUrl=${openaiConfig.baseUrl}`,
  );
  if (openaiConfig.glmThinking !== "enabled") {
    console.log(`[config] WARNING: glmThinking="${openaiConfig.glmThinking}" — expected "enabled" for this verify`);
  }

  // Pre-warm the dynamic import of the OpenAI SDK (Respan tracing design:
  // loaded via await import on first use). In a fresh tsx process this cold
  // load costs 10-46s and would pollute the timing — a real server pays it
  // once per boot, before any request. Measured separately so the quiz wall
  // below is the steady-state service time.
  const importStart = Date.now();
  await import("openai");
  console.log(`[prewarm] import("openai") cold cost: ${((Date.now() - importStart) / 1000).toFixed(1)}s (not part of quiz wall)`);

  const t0 = Date.now();
  const result = await openaiService.generateQuiz({
    topic: "Law",
    numberOfQuestions: 10,
  });
  const wallMs = Date.now() - t0;

  const parsed = JSON.parse(result.content);
  const questions: unknown[] = Array.isArray(parsed) ? parsed : parsed.questions;

  console.log("=== VERIFY RESULT ===");
  console.log(`wall=${(wallMs / 1000).toFixed(1)}s (${wallMs}ms)`);
  console.log(`questions=${questions?.length} model=${result.model}`);
  console.log(
    `verdict: ${wallMs < CLIENT_CEILING_MS ? "PASS" : "FAIL"} — wall ${wallMs < CLIENT_CEILING_MS ? "under" : "OVER"} client 90s ceiling`,
  );
  // The retry-cascade check is read off the "Quiz generation complete" log
  // line above: batchRetriesUsed / batchesFailed / sequentialFallback.
}

main()
  .catch((e) => {
    console.error("VERIFY FAILED:", e?.message ?? e);
    process.exitCode = 1;
  })
  .finally(() => process.exit(0));
