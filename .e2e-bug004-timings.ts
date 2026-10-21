/** Per-call timing breakdown for the bug004 test user's live generation. */
import prisma from "./src/config/db/prisma";

async function main() {
  const uid = process.env.BUG004_UID ?? "6ad54b96eff593c5443ed6a1";
  const logs = await prisma.auditLog.findMany({
    where: { action: "ai_usage", userId: uid },
    orderBy: { createdAt: "asc" },
  });
  let first: number | null = null;
  let lastEnd: number | null = null;
  for (const l of logs) {
    const at = typeof l.createdAt === "string" ? Date.parse(l.createdAt) : NaN;
    const d = (l.details ?? {}) as Record<string, unknown>;
    const dur = Number(d.durationMs ?? 0);
    if (!Number.isFinite(at)) continue;
    first ??= at;
    lastEnd = Math.max(lastEnd ?? at, at + dur);
    console.log(
      `${new Date(at).toISOString().slice(11, 19)} ${String(l.entityId).padEnd(26)} model=${String(d.model).slice(0, 20).padEnd(20)} dur=${(dur / 1000).toFixed(1)}s tokens=${d.totalTokens}`,
    );
  }
  if (first && lastEnd) {
    console.log(`\nwall (first AI call start → last AI call end): ${((lastEnd - first) / 1000).toFixed(1)}s across ${logs.length} calls`);
  }
}
main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
