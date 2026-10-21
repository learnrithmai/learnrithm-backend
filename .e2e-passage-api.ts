import jwt from "jsonwebtoken";
import prisma from "./src/config/db/prisma";

async function main() {
  const ASSIGNMENT_ID = "6ad4c2e141e5363caefff9f7";
  const a = await (prisma as any).assignment.findUnique({ where: { id: ASSIGNMENT_ID }, select: { userId: true } });
  const token = jwt.sign({ user: { id: a.userId } }, process.env.JWT_SECRET as string, { expiresIn: "1h" });
  const res = await fetch(`http://127.0.0.1:5000/api/v2/assignments/${ASSIGNMENT_ID}/questions`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const data = await res.json();
  const passages = data.readingPassages ?? [];
  console.log(`HTTP ${res.status} | questions: ${(data.questions ?? []).length} | readingPassages: ${passages.length}`);
  for (const p of passages) console.log(`  - "${p.title}" (${String(p.text).length} chars)`);
  await prisma.$disconnect();
}
main().catch(async (e) => { console.error("ERR:", e?.message || e); process.exit(1); });
