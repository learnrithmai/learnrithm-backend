// Final retry: strip the subtitle after ":" — video titles say "Newton's Third
// Law", not "Newton's Third Law: Action-Reaction Pairs".
import prisma from "./src/config/db/prisma";
import { selectVideoForLesson } from "./src/services/course/adaptive/lessonGenerator";

const COURSE_ID = "6ad538566450e1fd26c61427";

async function main() {
  const course: any = await prisma.course.findUnique({ where: { id: COURSE_ID }, select: { content: true } });
  const doc: any = JSON.parse(course.content);
  const subs: any[] = doc.sections[0].subtopics;
  let attached = 0;
  for (const sub of subs) {
    if (sub.youtube) continue;
    const cleanTitle = sub.title.split(":")[0].trim();
    const video = await selectVideoForLesson(
      { title: cleanTitle, objective: sub.objective || cleanTitle, concepts: [cleanTitle], estimatedMinutes: 10, difficulty: "medium" },
      "",
    );
    if (video?.videoId) {
      sub.youtube = video.videoId;
      attached++;
      console.log(`+ "${sub.title}" (queried "${cleanTitle}") → ${video.videoId}`);
    } else {
      console.log(`- "${sub.title}" → giving up`);
    }
  }
  if (attached > 0) {
    await prisma.course.update({ where: { id: COURSE_ID }, data: { content: JSON.stringify(doc) } });
    console.log(`saved — ${attached} more`);
  }
  await prisma.$disconnect();
}
main().catch(async (e) => { console.error("ERR:", e?.message || e); await prisma.$disconnect(); process.exit(1); });
