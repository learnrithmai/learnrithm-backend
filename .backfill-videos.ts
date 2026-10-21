// One-off: attach YouTube videos to the existing Path course subtopics
// (generation-time attach now exists; this fixes courses made before it).
import prisma from "./src/config/db/prisma";
import { selectVideoForLesson } from "./src/services/course/adaptive/lessonGenerator";

const COURSE_ID = process.argv[2] || "6ad538566450e1fd26c61427";

async function main() {
  const course: any = await prisma.course.findUnique({
    where: { id: COURSE_ID },
    select: { title: true, mainTopic: true, content: true },
  });
  if (!course) throw new Error("course not found");
  const doc: any = JSON.parse(course.content);
  const subs: any[] = doc.sections?.[0]?.subtopics ?? [];
  console.log(`course "${course.title}" — ${subs.length} subtopics`);

  let attached = 0;
  for (const sub of subs) {
    if (sub.youtube) {
      console.log(`  ✓ "${sub.title}" already has a video`);
      continue;
    }
    const video = await selectVideoForLesson(
      { title: sub.title, objective: sub.objective || sub.title, concepts: [sub.title], estimatedMinutes: 10, difficulty: "medium" },
      course.mainTopic || course.title,
    );
    if (video?.videoId) {
      sub.youtube = video.videoId;
      attached++;
      console.log(`  + "${sub.title}" → ${video.videoId}`);
    } else {
      console.log(`  - "${sub.title}" → no suitable video found`);
    }
  }

  if (attached > 0) {
    await prisma.course.update({
      where: { id: COURSE_ID },
      data: { content: JSON.stringify(doc) },
    });
    console.log(`saved — ${attached} video(s) attached`);
  } else {
    console.log("nothing to save");
  }
  await prisma.$disconnect();
}
main().catch(async (e) => { console.error("ERR:", e?.message || e); await prisma.$disconnect(); process.exit(1); });
