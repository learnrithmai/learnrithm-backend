// Final integration smoke: all five fixes live together on the hot-reloaded
// server. Fresh user → streak row auto-creates (030) → progress reads clean →
// freeze endpoint answers 400 not 404 (031) → dashboard endpoint compiles (034)
// → bookmark endpoints exist (035). Cleanup after.
import jwt from "jsonwebtoken";
import prisma from "./src/config/db/prisma";

const API = "http://127.0.0.1:5000/api/v2";

async function main() {
  const email = `e2e-final-smoke-${Math.random().toString(36).slice(2, 8)}@learnrithm.test`;
  const now = new Date();
  const user = await prisma.user.create({
    data: {
      email,
      name: "E2E-TEST final smoke",
      country: "Nigeria",
      coursesGeneratedCount: 0,
      createdAt: now,
      lastLogin: now,
      isVerified: true,
      method: "email",
      plan: "free",
    } as any,
  });
  const token = jwt.sign({ user: { id: user.id } }, process.env.JWT_SECRET as string, { expiresIn: "1h" });
  const call = async (method: string, path: string, body?: any) => {
    const res = await fetch(`${API}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json().catch(() => ({})) as any };
  };

  const checks: string[] = [];
  // BUG-030: fresh user's first progress read creates the row and starts the streak
  const prog = await call("GET", "/user/progress");
  const streak = prog.data?.data?.currentStreak ?? prog.data?.currentStreak;
  checks.push(`progress: HTTP ${prog.status} streak=${streak} (030 fix: expect 200 + 1)`);
  const row = await (prisma as any).userProgress.findUnique({ where: { userId: user.id } });
  checks.push(`UserProgress row exists: ${!!row} (030 fix: expect true)`);

  // BUG-031: freeze purchase answers a BUSINESS error, not 404
  const freeze = await call("POST", "/user/streak-freeze/purchase");
  const msg = freeze.data?.message ?? "";
  checks.push(`freeze purchase: HTTP ${freeze.status} "${msg}" (031 fix: expect 400 insufficient coins, NOT 404)`);

  // BUG-034: dashboard endpoint compiles + responds
  const dash = await call("GET", "/course/dashboard?limit=5");
  checks.push(`course/dashboard: HTTP ${dash.status} (034 fix: expect 200)`);

  // BUG-035: bookmark endpoints exist
  const bm = await call("GET", "/course/bookmarks");
  checks.push(`GET /course/bookmarks: HTTP ${bm.status} (035 fix: expect 200 + [])`);

  // BUG-032 spot: OAuth sentinel is gone from source
  const { execSync } = await import("child_process");
  const sentinels = execSync(
    `grep -rn "country: 'Unknown'" src/controllers/ | wc -l`,
    { cwd: process.cwd(), encoding: "utf8" },
  ).trim();
  checks.push(`sentinel writes remaining in controllers: ${sentinels} (032 fix: expect 0)`);

  for (const c of checks) console.log(c);

  // cleanup: user + progress + any task rows
  await (prisma as any).userProgress.deleteMany({ where: { userId: user.id } });
  await (prisma as any).userDailyTask.deleteMany({ where: { userId: user.id } });
  await prisma.user.delete({ where: { id: user.id } });
  // leaked user from the earlier BUG-033 verification run
  const leaked = await prisma.user.findMany({ where: { email: { startsWith: "e2e-bug033-" } } });
  for (const l of leaked) {
    await (prisma as any).userProgress.deleteMany({ where: { userId: l.id } });
    await prisma.user.delete({ where: { id: l.id } });
  }
  console.log(`cleanup: smoke user deleted; leaked bug033 users removed: ${leaked.length}`);
  await prisma.$disconnect();
}
main().catch(async (e) => { console.error("ERR:", e?.message || e); await prisma.$disconnect(); process.exit(1); });
