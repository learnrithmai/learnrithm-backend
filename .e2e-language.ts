// Live end-to-end language test: save French as a test user, confirm it
// persists, then fire a quiz generation and check the AI receives French.
import jwt from "jsonwebtoken";
import prisma from "./src/config/db/prisma";

const API = "http://127.0.0.1:5000/api/v2";

async function main() {
  const email = `e2e-lang-${Math.random().toString(36).slice(2, 8)}@learnrithm.test`;
  const now = new Date();
  const user = await prisma.user.create({
    data: { email, name: "E2E-TEST lang", country: "Nigeria", coursesGeneratedCount: 0, createdAt: now, lastLogin: now, isVerified: true, method: "email", plan: "free" } as any,
  });
  const token = jwt.sign({ user: { id: user.id } }, process.env.JWT_SECRET as string, { expiresIn: "1h" });
  const call = async (method: string, path: string, body?: any) => {
    const res = await fetch(`${API}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: (await res.json().catch(() => ({}))) as any };
  };

  // 1. Save French exactly as the mobile app does (display name)
  const save = await call("POST", "/user/update-language", { id: user.id, language: "French" });
  console.log(`1. POST /user/update-language: HTTP ${save.status}`, JSON.stringify(save.data).slice(0, 120));

  // 2. Read it back
  const me = await call("GET", "/user/me");
  console.log(`2. user.language after save: ${JSON.stringify(me.data?.language ?? me.data?.user?.language)}`);

  // 3. Fire a quiz generation WITHOUT sending language — middleware should inject French
  const q = await call("POST", "/ai/generate-quiz", { topic: "Les couleurs", numberOfQuestions: 2 });
  const questions = q.data?.questions ?? q.data?.data?.questions ?? [];
  const firstQ = JSON.stringify(questions[0] ?? q.data).slice(0, 200);
  console.log(`3. generate-quiz (no language sent): HTTP ${q.status} in ${q.status === 200 ? "ok" : "?"}`);
  console.log(`   first question: ${firstQ}`);

  // cleanup
  await (prisma as any).user.delete({ where: { id: user.id } });
  console.log("cleaned up", email);
  await prisma.$disconnect();
}
main().catch(async (e) => { console.error("ERR:", e?.message || e); await prisma.$disconnect(); process.exit(1); });
