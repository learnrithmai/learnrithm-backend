import openaiService from "./src/services/openai/openaiService";
import { openaiConfig } from "./src/config/openai/openaiConfig";

async function main() {
  const t0 = Date.now();
  try {
    const r = await (openaiService as any).chatCompletion(
      [
        { role: "system" as const, content: "Return valid JSON only. No markdown. Array of questions." },
        { role: "user" as const, content: `Generate 10 multiple-choice questions about "Law".\n\nParameters:\n- Difficulty: medium\n- Education Level: intermediate\n- Language: english\n\nReturn JSON: {"questions":[{"question":"text","options":["A","B","C","D"],"correctAnswer":"A","explanation":"brief"}]}` },
      ],
      { responseFormat: "json", maxTokens: 20000, timeoutMs: 240000, retries: 0 },
    );
    console.log(`[SEQ 10q] thinking=${openaiConfig.glmThinking}: OK in ${((Date.now()-t0)/1000).toFixed(1)}s, ${r.content.length} chars, usage=${JSON.stringify(r.usage)}`);
  } catch (e: any) {
    console.log(`[SEQ 10q] thinking=${openaiConfig.glmThinking}: FAILED after ${((Date.now()-t0)/1000).toFixed(1)}s — ${e.message}`);
  }
}
main().finally(() => process.exit(0));
