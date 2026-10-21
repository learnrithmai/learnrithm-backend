import prisma from "./src/config/db/prisma";

async function main() {
  const u: any = await prisma.user.findUnique({
    where: { email: "peter@learnrithm.com" },
    select: { name: true, country: true, timezone: true },
  });
  console.log(JSON.stringify(u, null, 1));
  await prisma.$disconnect();
}
main().catch(async (e) => { console.error("ERR:", e?.message || e); await prisma.$disconnect(); process.exit(1); });
