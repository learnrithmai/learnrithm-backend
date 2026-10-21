/**
 * BUG-035 FIX verification — course bookmark endpoints.
 *
 * Creates a labeled test user + a minimal course via the real API, then
 * exercises all 4 bookmark endpoints:
 *   PUT    /api/v2/course/:id/bookmark   (idempotent)
 *   DELETE /api/v2/course/:id/bookmark   (idempotent)
 *   GET    /api/v2/course/:id/bookmark
 *   GET    /api/v2/course/bookmarks      (small payload)
 * Plus error paths: unknown course 404, unauthenticated 401, cross-user 403,
 * and the DB-level @@unique([userId, courseId]) constraint.
 *
 * Run: npx tsx --env-file .env.development.local .e2e-bug035-verify.ts
 * Cleans up all test rows (bookmark, course, user) on success AND failure.
 */

import jwt from "jsonwebtoken";
import prisma from "./src/config/db/prisma";

const BASE = "http://127.0.0.1:5000";
const EMAIL = `e2e-bug035v-${Math.random().toString(36).slice(2, 10)}@learnrithm.test`;
const EMAIL2 = `e2e-bug035v-${Math.random().toString(36).slice(2, 10)}@learnrithm.test`;
const COURSE_TITLE = `E2E-TEST BUG-035 verify course ${Date.now()}`;

const FAKE_COURSE_ID = "000000000000000000000000"; // well-formed, no such course

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail?: string) {
  if (ok) {
    passed++;
    console.log(`  PASS  ${name}${detail ? ` — ${detail}` : ""}`);
  } else {
    failed++;
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

async function api(
  method: string,
  path: string,
  token: string | null,
  body?: unknown
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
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

async function createTestUser(email: string, name: string) {
  const now = new Date();
  // Data shape copied from .e2e-bug004.ts (works on the shared prod DB).
  return prisma.user.create({
    data: {
      email,
      name,
      coursesGeneratedCount: 0,
      createdAt: now,
      lastLogin: now,
      isVerified: true,
      method: "email",
      plan: "free",
    } as any,
  });
}

async function cleanup() {
  const emails = [EMAIL, EMAIL2];
  // CourseBookmark has no Prisma relation to User — resolve ids first.
  const users = await prisma.user.findMany({
    where: { email: { in: emails } },
    select: { id: true },
  });
  const ids = users.map((u) => u.id);
  if (ids.length) await prisma.courseBookmark.deleteMany({ where: { userId: { in: ids } } });
  await prisma.course.deleteMany({ where: { userEmail: { in: emails } } });
  await prisma.user.deleteMany({ where: { email: { in: emails } } });
}

async function main() {
  console.log("=".repeat(72));
  console.log("BUG-035 FIX verification: course bookmark endpoints");
  console.log("=".repeat(72));

  // 0. Remove leftovers from earlier runs of this script
  const stale = await prisma.user.findMany({
    where: { email: { startsWith: "e2e-bug035v-" } },
    select: { id: true },
  });
  if (stale.length) {
    const staleIds = stale.map((u) => u.id);
    await prisma.courseBookmark.deleteMany({ where: { userId: { in: staleIds } } });
    await prisma.course.deleteMany({ where: { userEmail: { startsWith: "e2e-bug035v-" } } });
    await prisma.user.deleteMany({ where: { id: { in: staleIds } } });
    console.log(`[cleanup] removed ${stale.length} stale e2e-bug035v user(s)`);
  }

  // 1. Seed users + course
  const userA = await createTestUser(EMAIL, "E2E-TEST BUG-035 Owner");
  const userB = await createTestUser(EMAIL2, "E2E-TEST BUG-035 Other");
  const tokenA = jwt.sign({ user: { id: userA.id } }, process.env.JWT_SECRET as string, {
    expiresIn: "1h",
  });
  const tokenB = jwt.sign({ user: { id: userB.id } }, process.env.JWT_SECRET as string, {
    expiresIn: "1h",
  });
  console.log(`[seed] userA=${userA.id} userB=${userB.id}`);

  const created = await api("POST", "/api/v2/course", tokenA, {
    title: COURSE_TITLE,
    content: "E2E-TEST minimal content for BUG-035 bookmark verification.",
    mainTopic: "E2E-TEST Topic",
    subtopic: "E2E-TEST Subtopic",
    contentType: "text",
    difficulty: "medium",
  });
  const courseId = created.json?.course?.id as string;
  if (![200, 201].includes(created.status) || !courseId)
    throw new Error(`Course create failed (${created.status}) — aborting.`);
  console.log(`[seed] course=${courseId}`);

  // 2. PUT → bookmark
  console.log("\n[1] PUT /course/:id/bookmark");
  const put1 = await api("PUT", `/api/v2/course/${courseId}/bookmark`, tokenA);
  check("PUT returns 200", put1.status === 200, `got ${put1.status} ${JSON.stringify(put1.json)}`);
  check("PUT body bookmarked:true", put1.json?.bookmarked === true);
  const dbAfterPut = await prisma.courseBookmark.findMany({ where: { userId: userA.id, courseId } });
  check("DB row created", dbAfterPut.length === 1, `rows=${dbAfterPut.length}`);

  console.log("\n[2] PUT again (idempotent + unique constraint)");
  const put2 = await api("PUT", `/api/v2/course/${courseId}/bookmark`, tokenA);
  check("second PUT returns 200", put2.status === 200, `got ${put2.status}`);
  check("second PUT bookmarked:true", put2.json?.bookmarked === true);
  const dbAfterPut2 = await prisma.courseBookmark.findMany({ where: { userId: userA.id, courseId } });
  check("still exactly 1 DB row (no duplicate)", dbAfterPut2.length === 1, `rows=${dbAfterPut2.length}`);
  // DB-level constraint, independent of the upsert path
  let dupRejected = false;
  try {
    await prisma.courseBookmark.create({ data: { userId: userA.id, courseId } });
  } catch (e: any) {
    dupRejected = e?.code === "P2002";
  }
  check("raw duplicate create rejected by @@unique (P2002)", dupRejected);
  const dbAfterDup = await prisma.courseBookmark.findMany({ where: { userId: userA.id, courseId } });
  check("still 1 row after raw duplicate attempt", dbAfterDup.length === 1, `rows=${dbAfterDup.length}`);

  console.log("\n[3] GET /course/:id/bookmark (one course)");
  const getOne = await api("GET", `/api/v2/course/${courseId}/bookmark`, tokenA);
  check("GET one returns 200", getOne.status === 200, `got ${getOne.status}`);
  check("GET one bookmarked:true", getOne.json?.bookmarked === true, JSON.stringify(getOne.json));

  console.log("\n[4] GET /course/bookmarks (list)");
  const getList = await api("GET", "/api/v2/course/bookmarks", tokenA);
  check("GET list returns 200", getList.status === 200, `got ${getList.status}`);
  const items: any[] = getList.json?.bookmarks ?? [];
  const mine = items.find((i) => i.course?.id === courseId);
  check("list contains the bookmarked course", !!mine);
  check("list has no content blob", !!mine && !("content" in mine.course) && !("metadata" in mine.course),
    `keys=${mine ? Object.keys(mine.course).join(",") : "n/a"}`);
  check("list exposes bookmarkedAt", !!mine?.bookmarkedAt);
  check("list payload small", (() => {
    const bytes = JSON.stringify(mine ?? {}).length;
    return bytes < 2048;
  })(), `${JSON.stringify(mine ?? {}).length} bytes`);
  check("list count matches", getList.json?.count === items.length, `count=${getList.json?.count}`);

  console.log("\n[5] DELETE /course/:id/bookmark");
  const del1 = await api("DELETE", `/api/v2/course/${courseId}/bookmark`, tokenA);
  check("DELETE returns 200", del1.status === 200, `got ${del1.status} ${JSON.stringify(del1.json)}`);
  check("DELETE body bookmarked:false", del1.json?.bookmarked === false);
  const dbAfterDel = await prisma.courseBookmark.findMany({ where: { userId: userA.id, courseId } });
  check("DB row removed", dbAfterDel.length === 0, `rows=${dbAfterDel.length}`);
  const getListAfterDel = await api("GET", "/api/v2/course/bookmarks", tokenA);
  check(
    "course gone from list after DELETE",
    !(getListAfterDel.json?.bookmarks ?? []).some((i: any) => i.course?.id === courseId)
  );

  console.log("\n[6] DELETE again (idempotent)");
  const del2 = await api("DELETE", `/api/v2/course/${courseId}/bookmark`, tokenA);
  check("second DELETE returns 200", del2.status === 200, `got ${del2.status}`);
  check("second DELETE bookmarked:false", del2.json?.bookmarked === false);
  const statusAfterDel = await api("GET", `/api/v2/course/${courseId}/bookmark`, tokenA);
  check("status false after removal", statusAfterDel.json?.bookmarked === false);

  console.log("\n[7] error paths");
  const getUnknown = await api("GET", `/api/v2/course/${FAKE_COURSE_ID}/bookmark`, tokenA);
  check("GET unknown course → 404", getUnknown.status === 404, `got ${getUnknown.status}`);
  const putUnknown = await api("PUT", `/api/v2/course/${FAKE_COURSE_ID}/bookmark`, tokenA);
  check("PUT unknown course → 404", putUnknown.status === 404, `got ${putUnknown.status}`);
  const delUnknown = await api("DELETE", `/api/v2/course/${FAKE_COURSE_ID}/bookmark`, tokenA);
  check("DELETE unknown course → 404", delUnknown.status === 404, `got ${delUnknown.status}`);

  const unauthPut = await api("PUT", `/api/v2/course/${courseId}/bookmark`, null);
  check("unauthenticated PUT → 401", unauthPut.status === 401, `got ${unauthPut.status}`);
  const unauthList = await api("GET", "/api/v2/course/bookmarks", null);
  check("unauthenticated list → 401", unauthList.status === 401, `got ${unauthList.status}`);

  const crossPut = await api("PUT", `/api/v2/course/${courseId}/bookmark`, tokenB);
  check("other user's course PUT → 403", crossPut.status === 403, `got ${crossPut.status}`);
  const crossGet = await api("GET", `/api/v2/course/${courseId}/bookmark`, tokenB);
  check("other user's course status → 403", crossGet.status === 403, `got ${crossGet.status}`);
  const bCount = await prisma.courseBookmark.count({ where: { userId: userB.id } });
  check("no bookmark row written for user B", bCount === 0, `rows=${bCount}`);

  // 3. Cleanup
  await cleanup();
  const leftovers = await prisma.user.count({ where: { email: { in: [EMAIL, EMAIL2] } } });
  check("cleanup removed test users + course + bookmarks", leftovers === 0);

  console.log("\n" + "=".repeat(72));
  console.log(`RESULT: ${passed} passed, ${failed} failed`);
  console.log("=".repeat(72));
  if (failed > 0) process.exitCode = 1;
}

main()
  .catch(async (err) => {
    console.error("[fatal]", err);
    try {
      await cleanup();
      console.log("[cleanup] removed test artifacts after failure");
    } catch {}
    process.exitCode = 1;
  });
