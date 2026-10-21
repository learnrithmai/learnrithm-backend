// Weekly assignment engagement report: who submitted assignments last week
// (Mon Oct 12 – Sun Oct 18, Africa/Lagos), plus context vs prior weeks.
import prisma from "./src/config/db/prisma";

const WEEK = 7 * 24 * 3600 * 1000;
// Last week = Mon 2026-10-12 00:00 WAT → Sun 2026-10-18 24:00 WAT (UTC+1)
const START = new Date("2026-10-11T23:00:00.000Z");
const END = new Date("2026-10-18T23:00:00.000Z");

async function main() {
  const p = prisma as any;

  const subs = await p.assignmentSubmission.findMany({
    where: { submittedAt: { gte: START, lt: END } },
    select: { userEmail: true, userId: true, submittedAt: true, status: true, assignmentId: true },
  });
  const uniqueUsers = new Set(subs.map((s: any) => s.userEmail));

  console.log(`=== LAST WEEK (Mon Oct 12 – Sun Oct 18, WAT) ===`);
  console.log(`Submissions: ${subs.length}`);
  console.log(`Unique students who submitted: ${uniqueUsers.size}`);

  // Assignments that were due/created in the window (context)
  const created = await p.assignment.count({
    where: { createdAt: { gte: START, lt: END } },
  });
  console.log(`Assignments created that week: ${created}`);

  // Prior week for comparison
  const prev = await p.assignmentSubmission.findMany({
    where: { submittedAt: { gte: new Date(START.getTime() - WEEK), lt: START } },
    select: { userEmail: true },
  });
  const prevUsers = new Set(prev.map((s: any) => s.userEmail));
  console.log(`--- prior week: ${prev.length} submissions, ${prevUsers.size} unique students`);

  // Per-user breakdown for last week
  const perUser = new Map<string, number>();
  for (const s of subs as any[]) perUser.set(s.userEmail, (perUser.get(s.userEmail) ?? 0) + 1);
  const rows = [...perUser.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15);
  console.log(`--- top submitters last week:`);
  for (const [email, n] of rows) console.log(`  ${email}: ${n}`);

  // Daily pattern
  const byDay = new Map<string, number>();
  for (const s of subs as any[]) {
    const d = new Date(s.submittedAt).toISOString().slice(0, 10);
    byDay.set(d, (byDay.get(d) ?? 0) + 1);
  }
  console.log(`--- by day:`);
  [...byDay.entries()].sort().forEach(([d, n]) => console.log(`  ${d}: ${n}`));

  await prisma.$disconnect();
}
main().catch(async (e) => { console.error("ERR:", e?.message || e); await prisma.$disconnect(); process.exit(1); });
