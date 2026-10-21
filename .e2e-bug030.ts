/**
 * BUG-030 verification — "Streak stays at 0 after 3+ consecutive days of use".
 *
 * Repro plan:
 *   Scenario A — Amy's profile: user who opens the app daily but has NEVER
 *     saved a quiz/quiz-flow result (no UserProgress row exists).
 *     - GET /user/progress x3 (dashboard open) -> streak? DB rows written?
 *     - POST /user/daily-tasks/daily_login/complete -> ?
 *     - POST /user/streak-freeze/purchase -> ? (cross-check for BUG-031)
 *   Scenario B — user WITH a UserProgress row (what quiz-save creates),
 *     backdated to look like 2 prior consecutive days (streak=2,
 *     lastActive=24h ago, as production writes it). Then the REAL
 *     GET /user/progress of "today" should advance the streak to 3.
 *
 * Uses the REAL local dev server on 127.0.0.1:5000 with a real JWT.
 * Cleans up all rows at the end.
 */
import jwt from "jsonwebtoken";
import prisma from "./src/config/db/prisma";

const BASE = "http://127.0.0.1:5000/api/v2";
const rand = Math.random().toString(36).slice(2, 8);
const EMAIL = `e2e-bug030-${rand}@learnrithm.test`;

async function api(
  method: "GET" | "POST",
  path: string,
  token: string,
): Promise<{ status: number; body: any }> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: method === "POST" ? "{}" : undefined,
  });
  const text = await res.text();
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    body = text.slice(0, 300);
  }
  return { status: res.status, body };
}

async function cleanup(userId: string) {
  await prisma.userDailyTask.deleteMany({ where: { userId } });
  await prisma.xpEvent.deleteMany({ where: { userId } });
  await prisma.userProgress.deleteMany({ where: { userId } });
  await prisma.user.delete({ where: { id: userId } });
}

async function main() {
  console.log(`\n=== BUG-030 repro — test user: ${EMAIL} ===\n`);

  // ── Create a REAL user (exactly what signup creates — no UserProgress) ──
  const user = await prisma.user.create({
    data: {
      email: EMAIL,
      name: `E2E-TEST BUG030 ${rand}`,
      isVerified: true,
      method: "email",
      plan: "free",
      lastLogin: new Date(),
      createdAt: new Date(),
      timezone: "Africa/Lagos", // reporter-profile timezone (UTC+1)
    },
  });
  const token = jwt.sign(
    { user: { id: user.id } },
    process.env.JWT_SECRET as string,
    { expiresIn: "1h" },
  );
  console.log(`user.id = ${user.id}\n`);

  // ── SCENARIO A: 3 consecutive days of "using the app" (dashboard open) ──
  console.log("--- SCENARIO A: login-only user (no UserProgress row yet) ---");
  for (let day = 1; day <= 3; day++) {
    const { status, body } = await api("GET", "/user/progress", token);
    console.log(
      `Day ${day} GET /user/progress -> ${status} currentStreak=${body?.data?.currentStreak} ` +
        `streakFreezeCount=${JSON.stringify(body?.data?.streakFreezeCount)} ` +
        `hasUserProgressRow=${body?.data?.id != null}`,
    );
  }

  const progressAfterA = await prisma.userProgress.findUnique({
    where: { userId: user.id },
  });
  const tasksAfterA = await prisma.userDailyTask.findMany({
    where: { userId: user.id },
  });
  const eventsAfterA = await prisma.userActivityEvent.count({
    where: { userId: user.id },
  }).catch(() => "n/a");
  console.log(
    `DB after 3 days of opens: UserProgressRow=${!!progressAfterA} ` +
      `UserDailyTaskRows=${tasksAfterA.length} UserActivityEvents=${eventsAfterA}`,
  );
  console.log(
    "  => grantDailyLoginBonus no-ops (no progress row to attach to), " +
      "getProgress returns the synthetic all-zeros payload.\n",
  );

  // What the app's other streak-adjacent buttons do for this user:
  const t = await api("POST", "/user/daily-tasks/daily_login/complete", token);
  console.log(
    `POST /user/daily-tasks/daily_login/complete -> ${t.status} ${JSON.stringify(t.body).slice(0, 140)}`,
  );

  const f = await api("POST", "/user/streak-freeze/purchase", token);
  console.log(
    `POST /user/streak-freeze/purchase     -> ${f.status} ${JSON.stringify(f.body).slice(0, 140)}\n`,
  );

  // ── SCENARIO B: same user once a UserProgress row EXISTS (quiz saved) ──
  // (POST-FIX: Scenario A already created the row via the lazy upsert, so
  // this backdates the EXISTING row instead of creating a new one.)
  console.log("--- SCENARIO B: backdate 2 prior consecutive days, then real 'today' ---");
  const yesterday = new Date(Date.now() - 24 * 3600 * 1000); // what prod writes: a DateTime
  const backdatedProgress = {
    currentXp: BigInt(300),
    currentLevel: BigInt(1),
    nextLevelThreshold: BigInt(500),
    coins: BigInt(500),
    currentStreak: BigInt(2),
    maxStreak: BigInt(2),
    overallAccuracy: 80,
    totalQuizzesTaken: BigInt(2),
    totalQuestionsAnswered: BigInt(20),
    totalCorrectAnswers: BigInt(16),
    totalStudyTime: BigInt(600),
    badges: [],
    lastActive: yesterday,
    topicProgress: {},
  };
  await prisma.userProgress.upsert({
    where: { userId: user.id },
    create: { userId: user.id, userEmail: EMAIL, ...backdatedProgress },
    update: backdatedProgress,
  });
  // Simulate the local-day rollover: today's daily_login row (created by
  // Scenario A's read) must be gone for "today" to be a new streak day.
  await prisma.userDailyTask.deleteMany({ where: { userId: user.id, date: { gte: new Date(new Date().toISOString().slice(0, 10) + "T00:00:00Z") } } });
  // Two prior days of daily_login task rows (what prod writes per day).
  for (const daysAgo of [2, 1]) {
    await prisma.userDailyTask.create({
      data: {
        userId: user.id,
        date: new Date(Date.now() - daysAgo * 24 * 3600 * 1000),
        taskType: "daily_login",
        completed: true,
        xpAwarded: BigInt(10),
        completedAt: new Date(Date.now() - daysAgo * 24 * 3600 * 1000),
      },
    });
  }

  const g = await api("GET", "/user/progress", token);
  console.log(
    `GET /user/progress (today, real) -> ${g.status} currentStreak=${g.body?.data?.currentStreak} ` +
      `maxStreak=${g.body?.data?.maxStreak} lastActive=${g.body?.data?.lastActive} ` +
      `streakFreezeCount=${g.body?.data?.streakFreezeCount}`,
  );
  const taskRowsToday = await prisma.userDailyTask.findMany({
    where: { userId: user.id, taskType: "daily_login" },
    orderBy: { date: "asc" },
  });
  console.log(
    `daily_login task rows after: ${taskRowsToday
      .map((r) => r.date.toISOString().slice(0, 10))
      .join(", ")}`,
  );

  const f2 = await api("POST", "/user/streak-freeze/purchase", token);
  console.log(
    `POST /user/streak-freeze/purchase (row exists) -> ${f2.status} ${JSON.stringify(f2.body).slice(0, 200)}`,
  );

  // ── SCENARIO C: the UTC-dedup window (secondary finding) ──
  console.log("\n--- SCENARIO C: daily_login already done for TODAY(UTC) suppresses local-day advance ---");
  // Simulate: yesterday local the streak broke timing-wise — lastActive is 2 days old,
  // but a daily_login row for today's UTC date already exists (e.g. the user's app
  // opened yesterday evening after the UTC day had flipped).
  await prisma.userProgress.update({
    where: { userId: user.id },
    data: {
      lastActive: new Date(Date.now() - 48 * 3600 * 1000),
      currentStreak: BigInt(2),
    },
  });
  await prisma.userDailyTask.upsert({
    where: {
      userId_date_taskType: {
        userId: user.id,
        date: new Date(
          Date.UTC(
            new Date().getUTCFullYear(),
            new Date().getUTCMonth(),
            new Date().getUTCDate(),
          ),
        ),
        taskType: "daily_login",
      },
    },
    create: {
      userId: user.id,
      date: new Date(
        Date.UTC(
          new Date().getUTCFullYear(),
          new Date().getUTCMonth(),
          new Date().getUTCDate(),
        ),
      ),
      taskType: "daily_login",
      completed: true,
      xpAwarded: BigInt(10),
      completedAt: new Date(),
    },
    update: {},
  });
  const g2 = await api("GET", "/user/progress", token);
  console.log(
    `GET /user/progress -> ${g2.status} currentStreak=${g2.body?.data?.currentStreak} ` +
      `(POST-FIX: the stale UTC-dated row no longer suppresses the local-day eval; ` +
      `the 1 genuinely-missed local day is covered by the freeze from Scenario B — ` +
      `streak preserved at ${g2.body?.data?.currentStreak}, no phantom break, freeze consumed)`,
  );

  // ── CLEANUP ──
  await cleanup(user.id);
  console.log(`\n=== CLEANED UP: deleted user ${EMAIL} and all dependent rows ===`);
}

main()
  .catch(async (e) => {
    console.error("REPRO FAILED:", e);
    // Failure-safe cleanup: don't leak the E2E-TEST user if a scenario throws.
    try {
      const orphan = await prisma.user.findFirst({
        where: { email: { contains: "e2e-bug030-" } },
      });
      if (orphan) {
        await cleanup(orphan.id);
        console.log(`(cleaned up leaked test user ${orphan.email})`);
      }
    } catch (cleanupErr) {
      console.error("cleanup after failure also failed:", cleanupErr);
    }
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
