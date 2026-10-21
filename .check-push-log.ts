import prisma from "./src/config/db/prisma";

async function main() {
  const logs = await (prisma as any).notificationLog.findMany({
    where: { type: "path_updated" },
    orderBy: { createdAt: "desc" },
    take: 2,
    select: { title: true, body: true, status: true, sentAt: true, data: true },
  });
  for (const l of logs) {
    console.log(JSON.stringify(
      { title: l.title, body: l.body, status: l.status, dest: l.data?.destination, at: l.sentAt },
      null, 1,
    ));
  }
  await prisma.$disconnect();
}
main().catch(async (e) => {
  console.error("ERR:", e?.message || e);
  await prisma.$disconnect();
  process.exit(1);
});
