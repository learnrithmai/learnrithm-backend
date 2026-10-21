import jwt from "jsonwebtoken";
import prisma from "./src/config/db/prisma";

async function main() {
  const peter = await prisma.user.findUnique({ where: { email: "peter@learnrithm.com" }, select: { id: true } });
  const token = jwt.sign({ user: { id: peter!.id } }, process.env.JWT_SECRET as string, { expiresIn: "1h" });
  for (const base of ["https://backend.learnrithm.com/api/v2"]) {
    const res = await fetch(`${base}/assignments/6ad92f3737b2a02c5276acc3/questions`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const data = await res.json().catch(() => ({}));
    const passages = (data as any).readingPassages ?? (data as any).data?.readingPassages;
    console.log(`${base}: HTTP ${res.status} | passages: ${Array.isArray(passages) ? passages.length : "FIELD MISSING"}`);
  }
  await prisma.$disconnect();
}
main().catch(async (e) => { console.error("ERR:", e?.message || e); process.exit(1); });
