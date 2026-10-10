/**
 * Resolves the app's virtual lesson id (`lesson-{moduleIndex}-{lessonIndex}`)
 * into the shape the avatar prompt composer needs, reading the RAW subtopic
 * from Course.content.sections[m].subtopics[l] so objective/concepts/
 * keyTakeaways survive (computeTopicsFromContent drops them). Keeps avatar
 * lesson IDs byte-compatible with what the Expo app sends.
 */

import type { TutorLesson } from "./anamService";

export type { TutorLesson };

type ContentShape = {
  sections?: { subtopics?: Record<string, unknown>[] }[];
} | null;

export function findLessonForAvatar(courseContent: unknown, lessonId: string): TutorLesson | null {
  const m = /^lesson-(\d+)-(\d+)$/.exec(lessonId);
  if (!m) return null;
  const content = courseContent as ContentShape;
  // Additive fallback: web-created courses store content as a BARE ARRAY of
  // topics (same {title, subtopics} entries — see course-controller's
  // enrichCourseMetadata comment). Identical indexing: topics[m].subtopics[n].
  // The sections path stays first and untouched so mobile-created courses
  // resolve byte-identically.
  const legacySub = Array.isArray(courseContent)
    ? (courseContent as unknown as Array<{ subtopics?: unknown[] }>)[Number(m[1])]?.subtopics?.[Number(m[2])]
    : null;
  const sub = content?.sections?.[Number(m[1])]?.subtopics?.[Number(m[2])] ?? legacySub;
  if (!sub) return null;
  return {
    id: lessonId,
    title: String(sub.title ?? "your lesson"),
    content: String(sub.theory ?? ""),
    objective: (sub.objective as string | undefined) ?? null,
    concepts: (sub.concepts as string[] | undefined) ?? undefined,
    keyTakeaways: (sub.keyTakeaways as string[] | undefined) ?? undefined,
  };
}
