import prisma from "./src/config/db/prisma";

async function main() {
  const p = prisma as any;
  const all = await p.user.findMany({
    where: {
      OR: [
        { name: { contains: "nikita", mode: "insensitive" } },
        { email: { contains: "nikita" } },
      ],
    },
    select: { name: true, email: true, country: true, createdAt: true, plan: true },
  });
  console.log("name-or-email matches:", all.length);
  for (const u of all) {
    console.log(`- ${u.name} | ${u.email} | ${u.country} | joined=${u.createdAt} | plan=${u.plan}`);
  }
  await prisma.$disconnect();
}
main().catch(async (e) => { console.error("ERR:", e?.message || e); await prisma.$disconnect(); process.exit(1); });
