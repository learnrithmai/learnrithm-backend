/** Are prod GLM lesson calls running with thinking? Compare token split: GLM era vs gpt-4o-mini era. */
import prisma from "./src/config/db/prisma";

async function main() {
  const logs = await prisma.auditLog.findMany({
    where: { action: "ai_usage", entityId: { in: ["adaptive-course/lesson", "adaptive-course/planner"] } },
    orderBy: { createdAt: "desc" },
    take: 400,
  });
  const rows = logs.map((l) => {
    const d = (l.details ?? {}) as Record<string, unknown>;
    return {
      model: String(d.model ?? "?"),
      at: typeof l.createdAt === "string" ? Date.parse(l.createdAt) : NaN,
      pt: Number(d.promptTokens ?? 0),
      ct: Number(d.completionTokens ?? 0),
      dur: Number(d.durationMs ?? 0),
    };
  }).filter((r) => Number.isFinite(r.at));

  for (const bucket of [
    { label: "glm-4.7-flashx", match: (m: string) => m.startsWith("glm-") },
    { label: "gpt-4o-mini", match: (m: string) => m.startsWith("gpt-4o-mini") },
    { label: "gpt-5-nano", match: (m: string) => m.startsWith("gpt-5-nano") },
  ]) {
    const sub = rows.filter((r) => bucket.match(r.model));
    if (!sub.length) continue;
    const avg = (f: (r: typeof sub[number]) => number) => (sub.reduce((a, r) => a + f(r), 0) / sub.length);
    console.log(
      `${bucket.label}: n=${sub.length} avgPrompt=${avg((r) => r.pt).toFixed(0)} avgCompletion=${avg((r) => r.ct).toFixed(0)} avgDur=${(avg((r) => r.dur) / 1000).toFixed(1)}s completion-per-second≈${(avg((r) => r.ct) / (avg((r) => r.dur) / 1000)).toFixed(1)}`,
    );
  }
  console.log("\n(high completionTokens relative to visible content length ⇒ thinking tokens; GLM thinking bills into completion)");
}
main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
