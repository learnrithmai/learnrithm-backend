/**
 * BUG-033: time the same dashboard endpoints against PROD API
 * (https://api.learnrithm.com/api/v2) for the E2E test user (read-only;
 * the test user already exists in the shared DB).
 * Run: npx tsx --env-file .env.development.local .e2e-bug033-prod.ts
 */
import { PrismaClient } from "@prisma/client";
import jwt from "jsonwebtoken";

const prisma = new PrismaClient({ log: [] });
const BASES = ["https://backend.learnrithm.com/api/v2"];

async function timedFetch(label: string, base: string, path: string, token: string, runs = 3) {
  const times: number[] = [];
  let lastStatus = 0;
  let lastBody = "";
  for (let i = 0; i < runs; i++) {
    const t0 = Date.now();
    try {
      const res = await fetch(`${base}${path}`, {
        headers: { Authorization: `Bearer ${token}`, "User-Agent": "Learnrithm/1.0" },
      });
      lastStatus = res.status;
      lastBody = (await res.text()).slice(0, 200);
    } catch (e: any) {
      lastStatus = -1;
      lastBody = e.message;
    }
    times.push(Date.now() - t0);
    if (lastStatus !== 200) break;
  }
  console.log(`${label} ${path} -> status=${lastStatus} times=${times.join(",")}ms`);
  if (lastStatus !== 200 && lastStatus !== -1) console.log(`   body: ${lastBody}`);
}

async function main() {
  const email = process.argv[2];
  if (!email) throw new Error("usage: tsx .e2e-bug033-prod.ts <email>");
  const user = await prisma.user.findUnique({ where: { email } });
  if (!user) throw new Error("user not found");
  const token = jwt.sign({ user: { id: user.id, email } }, process.env.JWT_SECRET as string, { expiresIn: "1h" });

  for (const base of BASES) {
    console.log(`\n== ${base} ==`);
    await timedFetch("prod course/dashboard", base, `/course/dashboard?limit=10`, token);
    await timedFetch("prod progress", base, `/progress/progress`, token);
    await timedFetch("prod quiz/dashboard", base, `/quiz/dashboard?limit=10`, token);
    // detail-screen path: course fetch (full content) + topics
    const c = await prisma.course.findFirst({ where: { userEmail: email }, orderBy: { createdAt: "desc" } });
    if (c) {
      await timedFetch("prod course detail", base, `/course/${c.id}`, token, 2);
      await timedFetch("prod course topics", base, `/course/${c.id}/topics`, token, 2);
    }
  }
}

main()
  .catch((e) => { console.error("FATAL", e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
