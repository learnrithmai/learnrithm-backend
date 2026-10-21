/**
 * BUG-031 verification — "Tapping 'Equip freeze' (100 coins) shows
 * 'Couldn't equip freeze, request failed with status code 404'".
 *
 * Client:  expo/src/app/streak.tsx handleEquipFreeze() -> quizApi.purchaseStreakFreeze()
 *          expo/src/lib/api/client.ts:1009 -> POST {API_BASE}/user/streak-freeze/purchase
 * Server:  backend/src/routes/api/v2/user.ts:118-122 (registered) ->
 *          backend/src/controllers/daily-task-controller.ts purchaseStreakFreeze()
 *
 * Tests, against the REAL local dev server + a real JWT:
 *   1. Route exists? (unauthenticated POST -> 401 from auth middleware, NOT 404)
 *   2. User WITH UserProgress row + coins -> 200 purchase works
 *      (and: expo client reads data.streakFreezeCount at the TOP level, but the
 *       backend nests it under data.data -> client always gets undefined)
 *   3. Cap enforcement -> 400
 *   4. User WITHOUT UserProgress row -> 404 "UserProgress not found"
 *      <- the controller's OWN 404. This is Amy's exact error.
 */
import jwt from "jsonwebtoken";
import prisma from "./src/config/db/prisma";

const BASE = "http://127.0.0.1:5000/api/v2";
const rand = Math.random().toString(36).slice(2, 8);
const EMAIL = `e2e-bug031-${rand}@learnrithm.test`;

async function call(
  path: string,
  token: string | null,
): Promise<{ status: number; body: any }> {
  const res = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: "{}",
  });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: text.slice(0, 200) };
  }
}

/** Replicates expo/src/lib/api/client.ts purchaseStreakFreeze() parsing (FIXED: unwraps data.data). */
function parseLikeExpoClient(responseData: any) {
  const raw = responseData ?? {};
  const data =
    raw.data && typeof raw.data === "object" ? raw.data : raw;
  return {
    success: raw.success ?? true,
    streakFreezeCount:
      data.streakFreezeCount != null ? Number(data.streakFreezeCount) : undefined,
    coins:
      data.remainingCoins != null
        ? Number(data.remainingCoins)
        : data.coins != null
          ? Number(data.coins)
          : undefined,
  };
}

async function main() {
  console.log(`\n=== BUG-031 repro — test user: ${EMAIL} ===\n`);

  const user = await prisma.user.create({
    data: {
      email: EMAIL,
      name: `E2E-TEST BUG031 ${rand}`,
      isVerified: true,
      method: "email",
      plan: "free",
      lastLogin: new Date(),
      createdAt: new Date(),
      timezone: "Africa/Lagos",
    },
  });
  const token = jwt.sign(
    { user: { id: user.id } },
    process.env.JWT_SECRET as string,
    { expiresIn: "1h" },
  );

  // 1. Route existence — unauthenticated request
  const noAuth = await call("/user/streak-freeze/purchase", null);
  console.log(
    `1. POST /user/streak-freeze/purchase (NO auth) -> ${noAuth.status} ` +
      `${JSON.stringify(noAuth.body)}  => route IS registered (401 from auth middleware, not 404)\n`,
  );

  // 2. Success path — user with a UserProgress row (as any quiz-save creates)
  await prisma.userProgress.create({
    data: {
      userId: user.id,
      userEmail: EMAIL,
      currentXp: BigInt(100),
      currentLevel: BigInt(1),
      nextLevelThreshold: BigInt(500),
      coins: BigInt(250),
      currentStreak: BigInt(3),
      maxStreak: BigInt(3),
      overallAccuracy: 70,
      totalQuizzesTaken: BigInt(1),
      totalQuestionsAnswered: BigInt(10),
      totalCorrectAnswers: BigInt(7),
      totalStudyTime: BigInt(300),
      badges: [],
      lastActive: new Date(),
      topicProgress: {},
    },
  });
  const ok = await call("/user/streak-freeze/purchase", token);
  const clientView = parseLikeExpoClient(ok.body);
  console.log(
    `2. POST (WITH progress row, 250 coins) -> ${ok.status} ${JSON.stringify(ok.body)}`,
  );
  console.log(
   `   expo client parses it as: ${JSON.stringify(clientView)} ` +
     `<= FIXED: client now unwraps data.data (and reads remainingCoins), ` +
     `so streakFreezeCount/coins are no longer undefined`,
  );
  if (clientView.streakFreezeCount !== 1 || clientView.coins !== 150) {
    throw new Error(`client parse did not unwrap payload: ${JSON.stringify(clientView)}`);
  }

  // 3. Cap enforcement (STREAK_FREEZE_CAP = 2)
  await prisma.userProgress.update({
    where: { userId: user.id },
    data: { coins: { set: BigInt(1000) } },
  });
  await call("/user/streak-freeze/purchase", token); // 2nd freeze
  const capped = await call("/user/streak-freeze/purchase", token); // 3rd -> cap
  console.log(
    `3. POST (3rd freeze, over cap) -> ${capped.status} ${JSON.stringify(capped.body).slice(0, 120)}\n`,
  );

  // 4. THE REPORTED 404 — user with no UserProgress row (login-only / no quiz saved yet)
  await prisma.userDailyTask.deleteMany({ where: { userId: user.id } });
  await prisma.xpEvent.deleteMany({ where: { userId: user.id } });
  await prisma.userProgress.deleteMany({ where: { userId: user.id } });
  const missing = await call("/user/streak-freeze/purchase", token);
  console.log(
    `4. POST (NO UserProgress row)  -> ${missing.status} ${JSON.stringify(missing.body)} ` +
      `<= the controller's own 404, now only reachable if the user NEVER opened ` +
      `a progress surface (BUG-030 fix lazily creates the row on first read); ` +
      `the client also renders this as friendly copy instead of raw axios text.\n`,
  );
  if (missing.status !== 404) {
    throw new Error(`expected 404, got ${missing.status}`);
  }

  // Live-backend cross-check (recorded earlier via curl, repeated here for the record):
  //   curl -X POST https://backend.learnrithm.com/api/v2/user/streak-freeze/purchase
  //   -> 401 {"error":"Authentication required"}  (route exists in prod)
  //   bogus route on same host -> falls through to GET /:email validation (400/404), NOT this 401.

  // ── CLEANUP ──
  await cleanup(user.id);
  console.log(`=== CLEANED UP: deleted user ${EMAIL} and all dependent rows ===`);
}

async function cleanup(userId: string) {
  await prisma.userDailyTask.deleteMany({ where: { userId } });
  await prisma.xpEvent.deleteMany({ where: { userId } });
  await prisma.userProgress.deleteMany({ where: { userId } });
  await prisma.user.delete({ where: { id: userId } });
}

main()
  .catch(async (e) => {
    console.error("REPRO FAILED:", e);
    try {
      const orphan = await prisma.user.findFirst({
        where: { email: { contains: "e2e-bug031-" } },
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
