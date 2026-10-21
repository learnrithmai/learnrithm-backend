/** Remove the E2E-TEST bug004/005 test user and every row it created. */
import prisma from "./src/config/db/prisma";

async function main() {
  const email = process.env.BUG004_EMAIL!;
  const user = await prisma.user.findUnique({ where: { email } });
  if (!user) {
    console.log("already cleaned");
    return;
  }
  const courses = await prisma.course.deleteMany({ where: { userEmail: email } });
  const audits = await prisma.auditLog.deleteMany({ where: { userId: user.id, action: "ai_usage" } });
  const u = await prisma.user.delete({ where: { id: user.id } });
  console.log(`deleted: user=${u.email} courses=${courses.count} auditLogs=${audits.count}`);
}
main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
