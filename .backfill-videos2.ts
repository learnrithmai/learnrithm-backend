// Retry the two subtopics that scored below threshold — blank mainTopic so the
// query isn't polluted by the course title.
import prisma from "./src/config/db/prisma";
import { selectVideoForLesson } from "./src/services/course/adaptive/lessonGenerator";

const COURSE_ID = "6ad538566450e1fd26c61427";

async function main() {
  const course: any = await prisma.course.findUnique({ where: { id: COURSE_ID }, select: { content: true, title: true } });
  const doc: any = JSON.parse(course.content);
  const subs: any[] = doc.sections[0].subtopics;
  let attached = 0;
  for (const sub of subs) {
    if (sub.youtube) continue;
    const video = await selectVideoForLesson(
      { title: sub.title, objective: sub.objective || sub.title, concepts: [sub.title], estimatedMinutes: 10, difficulty: "medium" },
      "", // no course-name pollution in the query
    );
    if (video?.videoId) {
      sub.youtube = video.videoId;
      attached++;
      console.log(`+ "${sub.title}" → ${video.videoId}`);
    } else {
      console.log(`- "${sub.title}" → still no suitable video`);
    }
  }
  if (attached > 0) {
    await prisma.course.update({ where: { id: COURSE_ID }, data: { content: JSON.stringify(doc) } });
    console.log(`saved — ${attached} more`);
  }
  await prisma.$disconnect();
}
main().catch(async (e) => { console.error("ERR:", e?.message || e); await prisma.$disconnect(); process.exit(1); });
