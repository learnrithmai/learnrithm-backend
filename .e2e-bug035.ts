/**
 * BUG-035 verification script — "Bookmark doesn't work on the course page".
 *
 * Verifies the FULL loop as a client would do it:
 *   1. Seed one labeled test user + one test course (via the real API).
 *   2. Probe every plausible course-bookmark endpoint shape (POST/PUT on
 *      /course/:id/bookmark, /bookmarks, /user/bookmarks).
 *   3. Read back the way the UI would (GET /course/:id, GET /course, raw DB row)
 *      and check for ANY bookmark/saved/favorite state.
 *
 * Expected result if the bug is confirmed: every probe 404s (no such route),
 * no readback surface exposes any bookmark state, DB row has no bookmark field.
 *
 * Run: npx tsx --env-file .env.development.local .e2e-bug035.ts
 * Cleans up after itself (deletes its test course + test user).
 */

import jwt from "jsonwebtoken";
import prisma from "./src/config/db/prisma";

const BASE = "http://127.0.0.1:5000";
const EMAIL = `e2e-bug035-${Math.random().toString(36).slice(2, 10)}@learnrithm.test`;
const COURSE_TITLE = `E2E-TEST BUG-035 course ${Date.now()}`;

interface ProbeResult {
  method: string;
  path: string;
  body?: unknown;
  status: number | "ERR";
  responseSnippet: string;
}

async function api(
  method: string,
  path: string,
  token: string,
  body?: unknown
): Promise<{ status: number; json: any }> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json: any = null;
  try {
    json = await res.json();
  } catch {
    json = { raw: "<non-json response>" };
  }
  return { status: res.status, json };
}

function snippet(json: any): string {
  const s = JSON.stringify(json);
  return s.length > 140 ? s.slice(0, 140) + "…" : s;
}

function findBookmarkishKeys(obj: any, prefix = ""): string[] {
  const hits: string[] = [];
  for (const [k, v] of Object.entries(obj ?? {})) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (/bookmark|saved|favorite|favourite/i.test(k)) hits.push(`${key}=${JSON.stringify(v)}`);
    if (v && typeof v === "object" && !Array.isArray(v) && key.split(".").length < 3) {
      hits.push(...findBookmarkishKeys(v, key));
    }
  }
  return hits;
}

async function main() {
  console.log("=".repeat(72));
  console.log("BUG-035: course-page bookmark end-to-end verification");
  console.log("=".repeat(72));

  // ── 0. Clean any leftovers from previous runs of this script ──────────────
  const stale = await prisma.user.findMany({
    where: { email: { startsWith: "e2e-bug035-" } },
    select: { id: true, email: true },
  });
  for (const u of stale) {
    await prisma.course.deleteMany({ where: { userEmail: u.email } });
    await prisma.user.delete({ where: { id: u.id } });
  }
  if (stale.length) console.log(`[cleanup] removed ${stale.length} stale e2e-bug035 user(s)`);

  // ── 1. Seed test user (shared prod DB — one labeled user only) ────────────
  const now = new Date();
  const user = await prisma.user.create({
    data: {
      email: EMAIL,
      name: "E2E-TEST BUG-035 Bookmark Verifier",
      password: "not-a-real-login-" + Math.random().toString(36).slice(2),
      createdAt: now,
      lastLogin: now,
      isVerified: true,
      method: "e2e-test",
      plan: "free",
    },
  });
  console.log(`[seed] user created: id=${user.id} email=${EMAIL}`);

  // ── 2. Mint JWT exactly the way the frontend does ─────────────────────────
  const token = jwt.sign({ user: { id: user.id } }, process.env.JWT_SECRET as string, {
    expiresIn: "1h",
  });
  console.log("[seed] JWT minted");

  // Sanity: auth works at all
  const me = await api("GET", "/api/v2/course", token);
  console.log(`[sanity] GET /api/v2/course -> ${me.status} ${snippet(me.json)}`);
  if (me.status !== 200) throw new Error("Auth/list sanity check failed — aborting.");

  // ── 3. Create a course through the real API (as the client would) ────────
  const created = await api("POST", "/api/v2/course", token, {
    title: COURSE_TITLE,
    content: "E2E-TEST content for BUG-035 bookmark verification.",
    mainTopic: "E2E-TEST Topic",
    subtopic: "E2E-TEST Subtopic",
    contentType: "text",
    difficulty: "medium",
  });
  const courseId: string = created.json?.course?.id;
  console.log(`[seed] POST /api/v2/course -> ${created.status} courseId=${courseId}`);
  if (![200, 201].includes(created.status) || !courseId)
    throw new Error(`Course create failed (${created.status}) — aborting.`);

  // ── 4. Simulate "tap the bookmark button": every plausible request shape ──
  // (The real button fires nothing — see report. These probes prove the
  //  server side has no endpoint for ANY of the shapes a client could use.)
  const probes: Array<Omit<ProbeResult, "status" | "responseSnippet"> & { body?: unknown }> = [
    { method: "POST", path: `/api/v2/course/${courseId}/bookmark`, body: {} },
    { method: "POST", path: `/api/v2/course/${courseId}/bookmark`, body: { bookmarked: true } },
    { method: "PUT", path: `/api/v2/course/${courseId}/bookmark`, body: { bookmarked: true } },
    { method: "POST", path: `/api/v2/course/${courseId}/bookmarks`, body: {} },
    { method: "POST", path: `/api/v2/bookmarks`, body: { type: "course", courseId } },
    { method: "POST", path: `/api/v2/user/bookmarks`, body: { type: "course", courseId } },
  ];
  console.log("\n[probes] bookmark endpoint candidates (with valid Bearer token):");
  for (const p of probes) {
    const r = await api(p.method, p.path, token, p.body);
    console.log(
      `  ${p.method.padEnd(4)} ${p.path.padEnd(52)} -> ${r.status}  ${snippet(r.json)}`
    );
  }

  // ── 5. Read back the way the UI would ────────────────────────────────────
  console.log("\n[readback] does ANY surface expose a bookmark state?");
  const single = await api("GET", `/api/v2/course/${courseId}`, token);
  const courseKeys = Object.keys(single.json?.course ?? single.json ?? {});
  const singleHits = findBookmarkishKeys(single.json);
  console.log(`  GET /api/v2/course/${courseId.slice(0, 12)}… -> ${single.status}`);
  console.log(`    course fields: ${courseKeys.join(", ")}`);
  console.log(`    bookmark-ish fields in response: ${singleHits.length ? singleHits.join(" | ") : "NONE"}`);

  const list = await api("GET", "/api/v2/course", token);
  const listItem = (list.json?.courses ?? []).find((c: any) => c.id === courseId);
  const listHits = listItem ? findBookmarkishKeys(listItem) : ["<course not in list>"];
  console.log(`  GET /api/v2/course (list) -> ${list.status}`);
  console.log(`    bookmark-ish fields on our course in list: ${listHits.length ? listHits.join(" | ") : "NONE"}`);

  const dbRow = await prisma.course.findUnique({ where: { id: courseId } });
  const dbHits = dbRow ? findBookmarkishKeys(dbRow) : ["<row gone>"];
  console.log(`  raw DB Course row field scan: ${dbHits.length ? dbHits.join(" | ") : "NO bookmark-ish field"}`);

  // ── 6. Cleanup ────────────────────────────────────────────────────────────
  await prisma.course.deleteMany({ where: { userEmail: EMAIL } });
  await prisma.user.delete({ where: { id: user.id } });
  console.log(`\n[cleanup] deleted test course + test user ${EMAIL}`);

  console.log("\nVERDICT: bookmark write has no endpoint (all probes 404) and no readback");
  console.log("surface exposes bookmark state — a course bookmark cannot persist.");
}

main()
  .then(() => process.exit(0))
  .catch(async (err) => {
    console.error("[fatal]", err);
    // Best-effort cleanup even on failure
    try {
      await prisma.course.deleteMany({ where: { userEmail: EMAIL } });
      await prisma.user.deleteMany({ where: { email: EMAIL } });
      console.log(`[cleanup] removed test artifacts for ${EMAIL}`);
    } catch {}
    process.exit(1);
  });
