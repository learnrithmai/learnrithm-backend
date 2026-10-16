// GLM thinking ENABLED vs DISABLED on one JSS2 math word problem.
// Correct answer for reference: start with M; books M/4; remainder 3M/4;
// bag = 2/5 of remainder = 3M/10; left = 9M/20 = 2700 -> M = 6000.
const KEY = "6310e8349f354f72ac101178c3f5d62a.3iYdzJmmh4e0rSGS";
const BASE = "https://api.z.ai/api/paas/v4";

const QUESTION = `Adaeze spent 1/4 of her money on books. She spent 2/5 of the REMAINDER on a school bag. If she had ₦2,700 left, how much money did she have at first? Show your working step by step and state the final amount.`;

async function run(label: string, thinking: { type: string }) {
  const t0 = Date.now();
  const res = await fetch(`${BASE}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "glm-4.7-flashx",
      messages: [{ role: "user", content: QUESTION }],
      max_completion_tokens: 2000,
      thinking,
    }),
  });
  const ms = Date.now() - t0;
  if (res.status !== 200) {
    console.log(`\n=== ${label}: HTTP ${res.status}: ${(await res.text()).slice(0, 150)} (${((ms)/1000).toFixed(1)}s)`);
    return;
  }
  const body = await res.json();
  const content = body.choices?.[0]?.message?.content ?? "";
  const usage = body.usage || {};
  const reasoning = usage.completion_tokens_details?.reasoning_tokens ?? 0;
  console.log(`\n=========== ${label} ===========`);
  console.log(`latency: ${(ms / 1000).toFixed(1)}s | completion tokens: ${usage.completion_tokens} (reasoning: ${reasoning}) | prompt: ${usage.prompt_tokens}`);
  console.log(`cost @ FlashX rates: $${(((usage.prompt_tokens||0) * 0.07 + (usage.completion_tokens||0) * 0.40) / 1_000_000).toFixed(6)}`);
  console.log("--- output ---");
  console.log(content.slice(0, 1400));
}

async function main() {
  await run("THINKING ENABLED", { type: "enabled" });
  await run("THINKING DISABLED", { type: "disabled" });
}
main().catch((e) => console.log("FATAL:", e?.message || e));
