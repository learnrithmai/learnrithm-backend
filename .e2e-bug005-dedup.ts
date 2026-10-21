/** True same-body double-fire: expect 400 then 409 (dedup), and NO new job. */
import jwt from "jsonwebtoken";
import prisma from "./src/config/db/prisma";

async function main() {
  const email = process.env.BUG004_EMAIL!;
  const user = await prisma.user.findUnique({ where: { email } });
  const token = jwt.sign({ user: { id: user!.id } }, process.env.JWT_SECRET as string, { expiresIn: "1h" });
  const body = JSON.stringify({ course: "E2E-TEST dedup probe", subtopic: "x" }); // missing educationLevel → 400 at validation
  const fire = async (n: number) => {
    const res = await fetch("http://127.0.0.1:5000/api/v2/ai/generate-course", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body,
    });
    const text = await res.text();
    console.log(`fire#${n}: HTTP ${res.status} retryAfter=${res.headers.get("retry-after")} genRemaining=${res.headers.get("x-ratelimit-remaining")} body=${text.slice(0, 140)}`);
  };
  await fire(1);
  await fire(2);
}
main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
