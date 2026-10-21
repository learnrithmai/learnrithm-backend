/**
 * BUG-004 — real-world generation-time measurement from the SHARED PROD Mongo.
 *
 * Sources:
 *   1. AuditLog { action: "ai_usage", entityId: "adaptive-course/planner" | "adaptive-course/lesson"
 *      | "generate-course/chunk" | "generate-course/subtopic-content" | "adaptive-course/quiz"... }
 *      each carries details.durationMs + details.model + createdAt (Json, ISO string).
 *   2. Course.createdAt — stamped when the CLIENT persists the course (right after the job
 *      completes), so it approximates generation END.
 *
 * A generation is reconstructed by clustering a user's ai_usage records within a 10-min gap.
 * Wall time = (last record createdAt + its durationMs) − first record createdAt.
 * Cross-check: for the latest generations, Course.createdAt (persist time) minus first
 * planner record.
 *
 * Run: npx tsx --env-file .env.development.local .e2e-bug004-dbavg.ts
 */

import prisma from "./src/config/db/prisma";

const ENDPOINTS = [
  "adaptive-course/planner",
  "adaptive-course/lesson",
  "generate-course/chunk",
  "generate-course/document",
  "generate-course/subtopic-content",
];

interface Rec {
  userId: string;
  endpoint: string;
  model: string;
  durationMs: number;
  at: number; // epoch ms
}

async function main() {
  const since = new Date(Date.now() - 14 * 24 * 3600 * 1000);

  // createdAt is a Json column holding ISO strings — query broad, filter in JS.
  const logs = await prisma.auditLog.findMany({
    where: { action: "ai_usage", entityId: { in: ENDPOINTS } },
    select: {
      userId: true,
      entityId: true,
      details: true,
      createdAt: true,
      errorMessage: true,
      success: true,
    },
    orderBy: { createdAt: "asc" },
  });

  const recs: Rec[] = [];
  for (const l of logs) {
    const atRaw = l.createdAt as unknown;
    const at = typeof atRaw === "string" ? Date.parse(atRaw) : (atRaw as any)?.$date ? Date.parse((atRaw as any).$date) : NaN;
    if (!Number.isFinite(at) || at < since.getTime()) continue;
    const d = (l.details ?? {}) as Record<string, unknown>;
    recs.push({
      userId: l.userId ?? "?",
      endpoint: l.entityId ?? "?",
      model: String(d.model ?? "?"),
      durationMs: Number(d.durationMs ?? 0),
      at,
    });
  }
  recs.sort((a, b) => a.at - b.at);

  console.log(`[dbavg] ai_usage records in last 14d for course endpoints: ${recs.length}`);
  if (recs.length === 0) {
    console.log("[dbavg] NO recent course-generation ai_usage records.");
    return;
  }

  // Model distribution
  const models = new Map<string, number>();
  for (const r of recs) models.set(r.model, (models.get(r.model) ?? 0) + 1);
  console.log("[dbavg] model distribution:", Object.fromEntries([...models.entries()].sort((a, b) => b[1] - a[1])));

  const endpoints = new Map<string, number>();
  for (const r of recs) endpoints.set(r.endpoint, (endpoints.get(r.endpoint) ?? 0) + 1);
  console.log("[dbavg] endpoint distribution:", Object.fromEntries(endpoints));

  // Per-endpoint duration stats
  const durBy = new Map<string, number[]>();
  for (const r of recs) {
    if (!r.durationMs) continue;
    const arr = durBy.get(r.endpoint) ?? [];
    arr.push(r.durationMs);
    durBy.set(r.endpoint, arr);
  }
  for (const [ep, arr] of durBy) {
    arr.sort((a, b) => a - b);
    const p = (q: number) => arr[Math.min(arr.length - 1, Math.floor(q * arr.length))];
    console.log(
      `[dbavg] ${ep}: n=${arr.length} median=${(p(0.5) / 1000).toFixed(1)}s p90=${(p(0.9) / 1000).toFixed(1)}s max=${(arr[arr.length - 1] / 1000).toFixed(1)}s`,
    );
  }

  // Cluster into generations per user (gap > 10 min = new generation)
  const GAP_MS = 10 * 60 * 1000;
  type Cluster = { userId: string; recs: Rec[]; start: number; end: number };
  const clusters: Cluster[] = [];
  let cur: Cluster | null = null;
  for (const r of recs) {
    if (!cur || r.userId !== cur.userId || r.at - cur.end > GAP_MS) {
      cur = { userId: r.userId, recs: [r], start: r.at, end: r.at + r.durationMs };
      clusters.push(cur);
    } else {
      cur.recs.push(r);
      cur.end = Math.max(cur.end, r.at + r.durationMs);
    }
  }

  // Only clusters with a planner record (true full generations), last 14d
  const gens = clusters.filter((c) => c.recs.some((r) => r.endpoint === "adaptive-course/planner"));
  console.log(`[dbavg] reconstructed full generations (planner present): ${gens.length}`);

  const walls = gens.map((g) => (g.end - g.start) / 1000);
  walls.sort((a, b) => a - b);
  if (walls.length) {
    const p = (q: number) => walls[Math.min(walls.length - 1, Math.floor(q * walls.length))];
    const avg = walls.reduce((a, b) => a + b, 0) / walls.length;
    console.log(
      `[dbavg] generation wall-time (n=${walls.length}): avg=${avg.toFixed(1)}s median=${p(0.5).toFixed(1)}s p90=${p(0.9).toFixed(1)}s min=${walls[0].toFixed(1)}s max=${walls[walls.length - 1].toFixed(1)}s`,
    );
    // Under/over 2-min target
    console.log(`[dbavg] under 120s: ${walls.filter((w) => w < 120).length}/${walls.length}`);
  }

  // ── GLM era only (model switch 2026-10-16): ALL clusters, including the
  // user-selection path (no planner call — deterministic plan). ──
  const GLM_CUTOFF = Date.parse("2026-10-16T00:00:00Z");
  const glmRecs = recs.filter((r) => r.model.startsWith("glm-"));
  const glmClusters: Cluster[] = [];
  cur = null;
  for (const r of glmRecs) {
    if (!cur || r.userId !== cur.userId || r.at - cur.end > GAP_MS) {
      cur = { userId: r.userId, recs: [r], start: r.at, end: r.at + r.durationMs };
      glmClusters.push(cur);
    } else {
      cur.recs.push(r);
      cur.end = Math.max(cur.end, r.at + r.durationMs);
    }
  }
  const glmGens = glmClusters.filter((c) => c.recs.some((r) => r.endpoint === "adaptive-course/lesson") && c.start >= GLM_CUTOFF);
  const glmWalls = glmGens.map((g) => (g.end - g.start) / 1000).sort((a, b) => a - b);
  console.log(`\n[dbavg] GLM-era (since Oct 16) generation clusters (any path, >=1 lesson): n=${glmGens.length}`);
  if (glmWalls.length) {
    const p = (q: number) => glmWalls[Math.min(glmWalls.length - 1, Math.floor(q * glmWalls.length))];
    const avg = glmWalls.reduce((a, b) => a + b, 0) / glmWalls.length;
    console.log(
      `[dbavg] GLM-era wall-time: avg=${avg.toFixed(1)}s median=${p(0.5).toFixed(1)}s p90=${p(0.9).toFixed(1)}s min=${glmWalls[0].toFixed(1)}s max=${glmWalls[glmWalls.length - 1].toFixed(1)}s`,
    );
    console.log(`[dbavg] GLM-era under 120s: ${glmWalls.filter((w) => w < 120).length}/${glmWalls.length}`);
  }
  console.log("[dbavg] GLM-era generations detail:");
  for (const g of glmGens.slice().reverse()) {
    const planner = g.recs.find((r) => r.endpoint === "adaptive-course/planner");
    const lessons = g.recs.filter((r) => r.endpoint === "adaptive-course/lesson");
    const lessonDur = lessons.map((l) => l.durationMs / 1000).sort((a, b) => a - b);
    const max = lessonDur[lessonDur.length - 1] ?? 0;
    // rounds = ceil(lessons / 6 workers)
    const rounds = Math.ceil(lessons.length / 6);
    console.log(
      `  ${new Date(g.start).toISOString()} user=${g.userId.slice(0, 8)} wall=${((g.end - g.start) / 1000).toFixed(1)}s planner=${((planner?.durationMs ?? 0) / 1000).toFixed(1)}s lessons=${lessons.length} (median ${(lessonDur[Math.floor(lessonDur.length / 2)] ?? 0).toFixed(1)}s max ${max.toFixed(1)}s est-rounds=${rounds})`,
    );
  }

  // Recent 12 generations detail (newest first)
  const recent = gens.slice(-12).reverse();
  console.log("\n[dbavg] 12 most recent generations:");
  for (const g of recent) {
    const planner = g.recs.find((r) => r.endpoint === "adaptive-course/planner");
    const lessons = g.recs.filter((r) => r.endpoint === "adaptive-course/lesson");
    const lessonDur = lessons.map((l) => l.durationMs / 1000);
    const lessonMax = lessonDur.length ? Math.max(...lessonDur).toFixed(1) : "0";
    const wall = ((g.end - g.start) / 1000).toFixed(1);
    console.log(
      `  ${new Date(g.start).toISOString()} user=${g.userId.slice(0, 8)} wall=${wall}s planner=${((planner?.durationMs ?? 0) / 1000).toFixed(1)}s lessons=${lessons.length} (slowest ${lessonMax}s) models=${[...new Set(g.recs.map((r) => r.model))].join(",")}`,
    );
  }

  // Cross-check: latest 8 generations vs the user's Course.createdAt (persist = end)
  console.log("\n[dbavg] cross-check vs Course.createdAt (client persist ≈ job completion):");
  for (const g of recent.slice(0, 8)) {
    const user = await prisma.user.findUnique({ where: { id: g.userId }, select: { email: true } });
    if (!user?.email) continue;
    const course = await prisma.course.findFirst({
      where: { userEmail: user.email, createdAt: { gte: new Date(g.start - 60_000) } },
      orderBy: { createdAt: "desc" },
      select: { id: true, title: true, createdAt: true, isAgentPath: true },
    });
    if (!course) {
      console.log(`  user=${g.userId.slice(0, 8)} — no Course row found after ${new Date(g.start).toISOString()}`);
      continue;
    }
    const persistLag = (course.createdAt.getTime() - g.end) / 1000;
    const startToPersist = (course.createdAt.getTime() - g.start) / 1000;
    console.log(
      `  course="${course.title.slice(0, 40)}" isAgentPath=${course.isAgentPath} gen-wall→persist=${persistLag.toFixed(1)}s (plannerStart→persist=${startToPersist.toFixed(1)}s)`,
    );
  }
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error("[dbavg] FAILED:", e);
    process.exit(1);
  });
