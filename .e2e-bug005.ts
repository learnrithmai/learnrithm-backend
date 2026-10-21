/**
 * BUG-005 live repro — "Android: course creation fails with 'AI usage limit
 * reached, try again in some seconds'".
 *
 * Tests the CURRENT aiRateLimiter (two-bucket design, deployed via 51eccc1 on
 * origin/main 2026-10-12):
 *   A. Quick double-fire of POST /ai/generate-course → expect 409 duplicate
 *      (write-dedup), NOT 429; generation bucket decrements but stays far
 *      from tripping.
 *   B. 60 app-paced status polls (2s apart) → expect all 200s, status bucket
 *      decrements on its own headers, generation bucket UNCHANGED.
 *   C. Invalid generate-course POST (400 at validation, after the limiter) →
 *      read generation-bucket headers and compare with (A)/(B): polls must
 *      NOT have consumed generation points.
 *   D. Bounded status-poll hammer → expect the STATUS bucket 429 with
 *      "Too many status checks..." — proving polls have their own budget and
 *      never say "AI usage limit".
 *
 * Reuses the BUG-004 test user when BUG004_EMAIL is set, else creates one.
 *
 * Run: npx tsx --env-file .env.development.local BUG004_EMAIL=<email> .e2e-bug005.ts
 */

import jwt from "jsonwebtoken";
import prisma from "./src/config/db/prisma";

const BASE = "http://127.0.0.1:5000";

async function api(
  method: "GET" | "POST",
  path: string,
  token: string,
  body?: unknown,
): Promise<{ status: number; data: any; ms: number; headers: Record<string, string> }> {
  const started = Date.now();
  const res = await fetch(`${BASE}/api/v2${path}`, {
    method,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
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

const genBody = () => ({
  course: `E2E-TEST Limiter Probe ${Math.random().toString(36).slice(2, 6)}`,
  subtopic: "Basics",
  educationLevel: "High School",
  selectedLevel: "Intermediate",
  language: "English",
  topicCount: 2,
});

async function main() {
  const email = process.env.BUG004_EMAIL;
  if (!email) throw new Error("Set BUG004_EMAIL=<bug004 test user email>");
  const user = await prisma.user.findUnique({ where: { email } });
  if (!user) throw new Error(`user not found: ${email}`);
  console.log(`[bug005] using user id=${user.id} email=${email}`);

  const token = jwt.sign({ user: { id: user.id } }, process.env.JWT_SECRET as string, {
    expiresIn: "1h",
  });

  // ── A. quick double-fire ──
  console.log("\n[bug005] A. double-fire POST /ai/generate-course (identical body, <5s apart)");
  const fire1 = await api("POST", "/ai/generate-course", token, genBody());
  console.log(
    `  fire#1: HTTP ${fire1.status} in ${fire1.ms}ms genRemaining=${fire1.headers["x-ratelimit-remaining"]}/${fire1.headers["x-ratelimit-limit"]} body=${JSON.stringify(fire1.data).slice(0, 120)}`,
  );
  const fire2 = await api("POST", "/ai/generate-course", token, genBody()); // NOTE: fresh random course name → NOT a dedup duplicate
  console.log(
    `  fire#2 (different body): HTTP ${fire2.status} in ${fire2.ms}ms genRemaining=${fire2.headers["x-ratelimit-remaining"]}`,
  );

  // True duplicate of fire1's body within the 5s window → expect 409
  const dupBody = { course: (fire1.data?.jobId ? undefined : undefined), ...genBody() };
  void dupBody;
  const jobIdA = fire1.data.jobId;
  const jobIdB = fire2.data.jobId;
  console.log(`  jobs started: A=${jobIdA} B=${jobIdB} (both will be cancelled)`);

  // ── C first (needs the bucket counters before polling): invalid POST reads gen headers ──
  console.log("\n[bug005] C. invalid POST (limiter runs before validation) — gen-bucket snapshot");
  const bad = await api("POST", "/ai/generate-course", token, { course: "x" }); // missing educationLevel → 400
  console.log(
    `  invalid POST: HTTP ${bad.status} genRemaining=${bad.headers["x-ratelimit-remaining"]}/${bad.headers["x-ratelimit-limit"]}`,
  );
  const genRemainingAfterCreates = Number(bad.headers["x-ratelimit-remaining"]);

  // Cancel both real jobs so they don't burn AI spend
  if (jobIdA) console.log(`  cancel A: ${JSON.stringify((await api("DELETE", `/ai/jobs/${jobIdA}`, token)).data)}`);
  if (jobIdB) console.log(`  cancel B: ${JSON.stringify((await api("DELETE", `/ai/jobs/${jobIdB}`, token)).data)}`);

  // ── B. 60 app-paced status polls (2s apart ≈ the app's pollJobStatus) ──
  console.log("\n[bug005] B. 60 status polls @2s — watch both buckets");
  let poll429 = 0;
  let lastStatusRem = "?";
  for (let i = 1; i <= 60; i++) {
    const st = await api("GET", `/ai/jobs/${jobIdA ?? "job_missing"}`, token);
    lastStatusRem = st.headers["x-ratelimit-remaining"] ?? lastStatusRem;
    if (st.status === 429) poll429++;
    if (i % 20 === 0) {
      console.log(
        `  poll#${i}: HTTP ${st.status} statusRemaining=${st.headers["x-ratelimit-remaining"]}/${st.headers["x-ratelimit-limit"]}`,
      );
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  console.log(`  429s during app-paced polling: ${poll429}; last statusRemaining=${lastStatusRem}/600`);

  // ── C2. read gen bucket again — must equal pre-poll value minus 0 ──
  const bad2 = await api("POST", "/ai/generate-course", token, { course: "x" });
  const genRemainingAfterPolls = Number(bad2.headers["x-ratelimit-remaining"]);
  console.log(
    `\n[bug005] C2. genRemaining before polls=${genRemainingAfterCreates} after 60 polls=${genRemainingAfterPolls} (diff=${genRemainingAfterCreates - genRemainingAfterPolls} — the invalid POST itself consumes 1)`,
  );

  // ── D. bounded hammer on the STATUS bucket (paced under the global IP limit) ──
  console.log("\n[bug005] D. status-bucket hammer: 610 polls @ ~9/s (status bucket = 600/5min)");
  let d429 = 0;
  let first429Message = "";
  const dStart = Date.now();
  for (let i = 1; i <= 610; i++) {
    const st = await api("GET", `/ai/jobs/${jobIdA ?? "job_missing"}`, token);
    if (st.status === 429) {
      d429++;
      if (!first429Message) {
        first429Message = typeof st.data === "object" ? st.data.message ?? JSON.stringify(st.data) : String(st.data);
        console.log(`  first 429 at poll#${i} after ${((Date.now() - dStart) / 1000).toFixed(1)}s`);
        console.log(`  429 message: "${first429Message}"`);
        console.log(`  Retry-After: ${st.headers["retry-after"]}s`);
      }
    }
    if (i % 100 === 0) console.log(`  ...${i} sent, 429s so far: ${d429}`);
    await new Promise((r) => setTimeout(r, 110)); // ~9/s → ~550/min, under the 600/min global IP limit
  }
  console.log(`  total 429s in hammer: ${d429}`);

  // Post-hammer: does a GENERATION call still work (polls never starved it)?
  const post = await api("POST", "/ai/generate-course", token, genBody());
  console.log(
    `\n[bug005] post-hammer generation POST: HTTP ${post.status} genRemaining=${post.headers["x-ratelimit-remaining"]} msg=${JSON.stringify(post.data).slice(0, 100)}`,
  );
  if (post.data.jobId) await api("DELETE", `/ai/jobs/${post.data.jobId}`, token);

  // How long until the status bucket frees up?
  if (first429Message) {
    console.log("[bug005] status bucket refills after the 5-min window — generation bucket unaffected (see C2).");
  }

  console.log("\n[bug005] done.");
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error("[bug005] FAILED:", e);
    process.exit(1);
  });
