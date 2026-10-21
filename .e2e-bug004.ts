/**
 * BUG-004 live repro — "Course generation takes a very long time" (target < 2 min).
 *
 * Reproduces the REAL mobile wizard flow end-to-end against the local dev
 * server (shared prod Mongo, GLM-4.7-FlashX + thinking mode per env):
 *   1. Create one labeled test user.
 *   2. POST /api/v2/ai/generate-topics   (wizard Step 5, synchronous) — timed.
 *   3. POST /api/v2/ai/generate-course   (final submit → 202 + jobId) — timed.
 *   4. Poll GET /api/v2/ai/jobs/:jobId every 2s like the app
 *      (expo AIGenerationProgress: interval 2000, maxAttempts 150) — log every
 *      stage transition with timestamps so the pipeline breakdown is visible.
 *   5. GET /api/v2/ai/jobs/:jobId/result, then POST /api/v2/course like
 *      createCourseWithAIContent does.
 *
 * Run: npx tsx --env-file .env.development.local .e2e-bug004.ts
 */

import jwt from "jsonwebtoken";
import prisma from "./src/config/db/prisma";

const BASE = "http://127.0.0.1:5000";
const EMAIL = `e2e-bug004-${Math.random().toString(36).slice(2, 10)}@learnrithm.test`;
const NAME = `E2E-TEST BUG004 ${Date.now()}`;
const COURSE_SUBJECT = "Photosynthesis";

interface StageLog {
  t: number; // ms since generate-course POST
  status: string;
  step?: string;
  pct?: number;
}

async function api(
  method: "GET" | "POST",
  path: string,
  token: string,
  body?: unknown,
): Promise<{ status: number; data: any; ms: number; headers: Record<string, string> }> {
  const started = Date.now();
  const res = await fetch(`${BASE}/api/v2${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const ms = Date.now() - started;
  const text = await res.text();
  let data: any = text;
  try {
    data = JSON.parse(text);
  } catch {
    /* keep text */
  }
  const headers: Record<string, string> = {};
  res.headers.forEach((v, k) => (headers[k] = v));
  return { status: res.status, data, ms, headers };
}

async function main() {
  console.log(`[bug004] test user: ${EMAIL}`);
  const now = new Date();
  const user = await prisma.user.create({
    data: {
      email: EMAIL,
      name: NAME,
      coursesGeneratedCount: 0,
      createdAt: now,
      lastLogin: now,
      isVerified: true,
      method: "email",
      plan: "free",
    } as any,
  });
  console.log(`[bug004] created user id=${user.id}`);

  const token = jwt.sign({ user: { id: user.id } }, process.env.JWT_SECRET as string, {
    expiresIn: "1h",
  });

  try {
    // ── Step 5 of the wizard: AI topic suggestions (synchronous) ──
    const t0 = Date.now();
    const topicsRes = await api("POST", "/ai/generate-topics", token, {
      courseName: COURSE_SUBJECT,
      description: `Focus areas: ${["Plant cells", "Light reactions", "Calvin cycle"].join(", ")}`,
      educationLevel: "High School",
      numberOfTopics: 5,
      focusAreas: ["Plant cells", "Light reactions", "Calvin cycle"],
    });
    console.log(`[bug004] generate-topics: HTTP ${topicsRes.status} in ${(topicsRes.ms / 1000).toFixed(1)}s`);
    if (topicsRes.status !== 200) {
      console.log("[bug004] topics failed:", JSON.stringify(topicsRes.data).slice(0, 300));
      return;
    }
    const topics: any[] = topicsRes.data.topics ?? [];
    console.log(`[bug004] got ${topics.length} topics`);
    const selected = topics.slice(0, 5).map((t, i) => ({
      id: `ai-topic-${i}`,
      name: t.title ?? `Topic ${i + 1}`,
      subtopics: (t.subtopics ?? []).map((s: any, j: number) =>
        typeof s === "string" ? s : s.title ?? `Subtopic ${j + 1}`,
      ),
    }));

    // ── Final wizard submit → async job ──
    const body = {
      course: COURSE_SUBJECT,
      subtopic: selected.map((t) => t.name).join(", "),
      educationLevel: "High School",
      selectedLevel: "Intermediate",
      language: "English",
      selectedTopics: selected,
      learningMaterials: undefined,
      country: "Nigeria",
      school: "E2E-TEST High School",
      curriculum: "National",
    };
    const genStart = Date.now();
    const genRes = await api("POST", "/ai/generate-course", token, body);
    console.log(
      `[bug004] generate-course: HTTP ${genRes.status} in ${genRes.ms}ms — ${JSON.stringify(genRes.data).slice(0, 200)}`,
    );
    console.log(
      `[bug004] gen limiter headers: limit=${genRes.headers["x-ratelimit-limit"]} remaining=${genRes.headers["x-ratelimit-remaining"]}`,
    );
    if (genRes.status !== 202 || !genRes.data.jobId) {
      console.log("[bug004] generation did not start");
      return;
    }
    const jobId = genRes.data.jobId;

    // ── Poll exactly like the app (2s interval) ──
    const stages: StageLog[] = [];
    let polls = 0;
    let lastKey = "";
    let completed: any = null;
    while (polls < 150) {
      await new Promise((r) => setTimeout(r, 2000));
      const st = await api("GET", `/ai/jobs/${jobId}`, token);
      polls++;
      if (st.status !== 200) {
        console.log(`[bug004] poll #${polls} HTTP ${st.status}: ${JSON.stringify(st.data).slice(0, 160)}`);
        continue;
      }
      const p = st.data.progress ?? {};
      const stepName = typeof p === "object" ? p.currentStepName : undefined;
      const pct = typeof p === "object" ? p.percentage : p;
      const key = `${st.data.status}:${stepName ?? ""}`;
      if (key !== lastKey) {
        stages.push({ t: Date.now() - genStart, status: st.data.status, step: stepName, pct });
        console.log(
          `[bug004] +${((Date.now() - genStart) / 1000).toFixed(0)}s status=${st.data.status} step="${stepName}" ${pct ?? "?"}%`,
        );
        lastKey = key;
      }
      if (st.data.status === "completed") {
        completed = st.data;
        break;
      }
      if (st.data.status === "failed") {
        console.log(`[bug004] JOB FAILED: ${st.data.error}`);
        break;
      }
    }

    if (!completed) {
      console.log(`[bug004] job did not complete within budget (${polls} polls)`);
      return;
    }
    const genWallS = (Date.now() - genStart) / 1000;
    console.log(`\n[bug004] === TIMING (create → completed) = ${genWallS.toFixed(1)}s over ${polls} polls ===`);
    console.log(`[bug004] end-to-end incl. topics step = ${((Date.now() - t0) / 1000).toFixed(1)}s`);

    // ── Result fetch + persist (what the app does next) ──
    const resRes = await api("GET", `/ai/jobs/${jobId}/result`, token);
    console.log(`[bug004] result fetch: HTTP ${resRes.status} in ${resRes.ms}ms`);
    const result = resRes.data.result ?? completed.result;
    const topicsOut: any[] = result?.data?.[result?.mainTopic] ?? result?.topics ?? [];
    const subCount = topicsOut.reduce((s, t) => s + (t.subtopics?.length ?? 0), 0);
    console.log(`[bug004] result: ${topicsOut.length} topics / ${subCount} lessons; adaptive metadata:`,
      JSON.stringify(result?.adaptive ? {
        planningDurationMs: result.adaptive.planningDurationMs,
        generationDurationMs: result.adaptive.generationDurationMs,
        lessonsGenerated: result.adaptive.lessonsGenerated,
        videosSelected: result.adaptive.videosSelected,
        plannerModel: result.adaptive.plannerModel,
      } : null));

    const persistBody = {
      title: COURSE_SUBJECT,
      description: result?.description ?? "E2E",
      mainTopic: COURSE_SUBJECT,
      subtopic: topicsOut[0]?.title ?? "Intro",
      difficulty: "Intermediate",
      educationLevel: "High School",
      content: JSON.stringify({ sections: topicsOut }),
      selectedSubtopics: JSON.stringify(topicsOut),
      metadata: { courseName: COURSE_SUBJECT, e2eTest: true },
    };
    const persistRes = await api("POST", "/course", token, persistBody);
    console.log(`[bug004] persist POST /course: HTTP ${persistRes.status} in ${persistRes.ms}ms`);
    console.log(`[bug004] TOTAL user-visible flow (topics + generation + persist): ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  } finally {
    // Leave the user in place for the BUG-005 script (same user, quota context).
    console.log(`[bug004] test user left for bug005: ${EMAIL} (id=${user.id})`);
  }
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error("[bug004] FAILED:", e);
    process.exit(1);
  });
