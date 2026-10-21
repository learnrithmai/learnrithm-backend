/** Direct prisma.course.create with createCourse's exact data to surface the 500. */
import prisma from "./src/config/db/prisma";

async function main() {
  const email = process.env.BUG004_EMAIL!;
  const user = await prisma.user.findUnique({ where: { email } });
  const content = JSON.stringify({ sections: [{ title: "T", subtopics: [{ title: "S", theory: "x", youtube: "", image: "", done: false }] }] });
  try {
    const course = await prisma.course.create({
      data: {
        title: "E2E-TEST BUG004 persist probe 2",
        content,
        contentType: "text",
        mainTopic: "Photosynthesis",
        subtopic: "T",
        difficulty: "Intermediate",
        userEmail: email,
        selectedSubtopics: content,
        description: "probe",
        metadata: { adaptivePlan: { savedAt: new Date().toISOString() } },
        completed: false,
        progress: 0,
        isFinalTopic: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });
    console.log("created course", course.id);
    await prisma.course.delete({ where: { id: course.id } });
    console.log("deleted");
  } catch (e) {
    console.error("COURSE CREATE FAILED:", (e as Error).message.slice(0, 500));
  }
}
main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
