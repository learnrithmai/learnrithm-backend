import prisma from '@/config/db/prisma';
import logger from '@/utils/chalkLogger';

/**
 * Shared subtopic-completion pipeline (BUG-034).
 *
 * The two completion write paths used to diverge:
 *   - web   POST /course/:id/subtopic/complete (course-controller.completeSubtopic)
 *           wrote SubtopicCompletion + course.progress and best-effort synced the
 *           content `done` flag + Topic.lessonCompleted fire-and-forget.
 *   - mobile POST /topic/:topicId/complete (topicControllerSimple.completeTopicHandler)
 *           ONLY flipped the content `done` flag — no SubtopicCompletion row, no
 *           Topic.lessonCompleted, no course.progress. Mobile-only learners sat
 *           at 0% on the dashboard forever.
 * The dashboard then read a third source (SubtopicCompletion ÷ selectedSubtopics,
 * or Topic rows frozen at their creation-time snapshot), so the surfaces
 * disagreed.
 *
 * Every write now goes through here:
 *   (a) content sections[].subtopics[].done = true — the source the course-detail
 *       screen (GET /course/:id/topics) renders
 *   (b) SubtopicCompletion upsert, matched by the lesson title exactly as
 *       completeSubtopic always matched
 *   (c) Topic.lessonCompleted refreshed from the current content flags — also
 *       un-freezes existing courses whose Topic rows were seeded at creation
 *       time (topicCreationService seeds lessonCompleted = done-at-creation)
 *   (d) course.progress recomputed as completed lessons ÷ the course's lessons
 *       (see courseLessonRefs: selectedSubtopics lists topics, not lessons, so
 *       counting against it marked courses complete far too early)
 */

/** Normalize a lesson/subtopic title for cross-app matching. */
export function normalizeTitle(value: unknown): string {
  return (value ?? '').toString().trim().toLowerCase();
}

/**
 * Course content comes in three shapes:
 *  - legacy:  { sections: [{ title, subtopics: [...] }] }
 *  - adaptive: { <mainTopic>: [{ title, subtopics: [...] }] } (keyed array)
 *  - bare array: [{ title, subtopics: [...] }] (web app save shape)
 * Normalize to the sections shape so every handler works with all.
 * (Same semantics as the read-side normalizer in topicControllerSimple.)
 */
export function normalizeContentSections(courseContent: unknown): any[] {
  if (!courseContent || typeof courseContent !== 'object') return [];
  if (Array.isArray((courseContent as any).sections)) return (courseContent as any).sections;
  // bare array of modules (web save shape)
  if (Array.isArray(courseContent)) {
    return courseContent.length > 0 && (courseContent[0] as any)?.subtopics
      ? courseContent
      : [];
  }
  // adaptive shape: first array-of-modules value in the object
  for (const value of Object.values(courseContent)) {
    if (Array.isArray(value) && value.length > 0 && (value[0] as any)?.subtopics) return value;
  }
  return [];
}

/** Parse course.content JSON into normalized sections; [] when missing/unparseable. */
export function parseContentSections(content: string | null | undefined): any[] {
  if (!content) return [];
  try {
    return normalizeContentSections(JSON.parse(content));
  } catch {
    return [];
  }
}

/** One lesson of a course and every stored completion key that marks it done. */
export interface LessonRef {
  title: string;
  keys: string[];
}

/**
 * The lessons a course really consists of, read from its content.
 *
 * `selectedSubtopics` on a web-created course lists its TOPICS (modules), not
 * its lessons, so it cannot be used to count lessons: a 3-topic, 12-lesson
 * course used to read as 100% after 3 lessons. A completion row marks a lesson
 * done when it stores the lesson's title (mobile app, current web app) or the
 * web viewer's older synthetic id `{topicId}-sub-{n}`.
 *
 * Returns [] when the content cannot be read; callers then fall back to the
 * selectedSubtopics count.
 */
export function courseLessonRefs(
  content: string | null | undefined,
  selectedSubtopics: string | null | undefined,
): LessonRef[] {
  const sections = parseContentSections(content);
  const topicIds = (selectedSubtopics ?? '')
    .split(',')
    .map((id) => id.trim().replace(/[\r\n]+/g, ''))
    .filter(Boolean);
  const refs: LessonRef[] = [];
  sections.forEach((section, moduleIndex) => {
    (section?.subtopics || []).forEach((lesson: any, lessonIndex: number) => {
      const title = typeof lesson?.title === 'string' ? lesson.title.trim() : '';
      const keys: string[] = [];
      if (title) keys.push(normalizeTitle(title));
      if (topicIds[moduleIndex]) keys.push(normalizeTitle(`${topicIds[moduleIndex]}-sub-${lessonIndex}`));
      if (keys.length) refs.push({ title: title || `Lesson ${refs.length + 1}`, keys });
    });
  });
  return refs;
}

/** How many of the course's lessons the given completion rows cover. */
export function countCompletedLessons(refs: LessonRef[], completedSubtopics: string[]): number {
  const done = new Set(completedSubtopics.map(normalizeTitle));
  return refs.filter((ref) => ref.keys.some((key) => done.has(key))).length;
}

/**
 * Flip every content lesson whose title matches `subtopicTitle` to done=true
 * and refresh the course's Topic rows from the resulting flags. One content
 * read, one write when anything changed, one Topic read, at most two bulk
 * Topic updates.
 */
async function syncContentFlagAndTopics(courseId: string, subtopicTitle: string): Promise<void> {
  const key = normalizeTitle(subtopicTitle);
  if (!key) return;

  let content: any;
  let sections: any[];
  try {
    const course = await prisma.course.findUnique({
      where: { id: courseId },
      select: { content: true },
    });
    if (!course?.content) return;
    content = JSON.parse(course.content);
    sections = normalizeContentSections(content);
    if (sections.length === 0) return;
  } catch (err) {
    logger.warn('[progressSync] Failed to parse course content:', (err as Error).message);
    return;
  }

  // (a) content done flag
  let changed = false;
  for (const section of sections) {
    for (const lesson of section?.subtopics || []) {
      if (normalizeTitle(lesson?.title) === key && !lesson.done) {
        lesson.done = true;
        changed = true;
      }
    }
  }
  if (changed) {
    try {
      await prisma.course.update({
        where: { id: courseId },
        data: { content: JSON.stringify(content) },
      });
    } catch (err) {
      logger.warn('[progressSync] Failed to sync content done flag:', (err as Error).message);
      // Fall through: the flags map below still reflects the intended state.
    }
  }

  // (c) Topic rows — refresh ALL of them from the current content flags so the
  // dashboard's Topic fallback can't stay frozen at the creation-time snapshot
  // (pre-existing courses seeded by topicCreationService catch up here too).
  try {
    const doneByTitle = new Map<string, boolean>();
    for (const section of sections) {
      for (const lesson of section?.subtopics || []) {
        const lessonKey = normalizeTitle(lesson?.title);
        if (lessonKey) doneByTitle.set(lessonKey, lesson.done === true);
      }
    }
    if (doneByTitle.size === 0) return;

    const rows = await prisma.topic.findMany({
      where: { courseId },
      select: { id: true, title: true, lessonCompleted: true },
    });
    if (rows.length === 0) return;

    const toComplete: string[] = [];
    const toUncomplete: string[] = [];
    for (const row of rows) {
      const flag = doneByTitle.get(normalizeTitle(row.title));
      if (flag === undefined || flag === row.lessonCompleted) continue;
      (flag ? toComplete : toUncomplete).push(row.id);
    }
    if (toComplete.length > 0) {
      await prisma.topic.updateMany({
        where: { id: { in: toComplete } },
        data: { lessonCompleted: true },
      });
    }
    if (toUncomplete.length > 0) {
      await prisma.topic.updateMany({
        where: { id: { in: toUncomplete } },
        data: { lessonCompleted: false },
      });
    }
  } catch (err) {
    logger.warn('[progressSync] Failed to sync Topic.lessonCompleted:', (err as Error).message);
  }
}

export interface SyncSubtopicCompletionArgs {
  courseId: string;
  userEmail: string;
  userId: string;
  /** Human-readable lesson title — the cross-app completion key. */
  subtopicTitle: string;
  /** Theory/payload stored on the SubtopicCompletion.topics column. */
  topics?: string;
}

export interface SyncSubtopicCompletionResult {
  /** The SubtopicCompletion row (the pre-existing one when alreadyCompleted). */
  completion: any | null;
  /** A completed row already existed for this title before the call. */
  alreadyCompleted: boolean;
  /** Stored course.progress was recomputed and written. */
  progressUpdated: boolean;
  /** The recomputed stored progress (0 when progressUpdated is false). */
  newProgress: number;
  /** The recomputed progress reached 100. */
  isComplete: boolean;
}

/**
 * Record a subtopic completion from ANY app. See the module doc for the four
 * steps. Callers own their side effects (assignment generation, certificates,
 * engagement events) — this service only keeps the three progress stores in
 * agreement.
 */
export async function syncSubtopicCompletion(
  args: SyncSubtopicCompletionArgs
): Promise<SyncSubtopicCompletionResult> {
  const { courseId, userEmail, userId, subtopicTitle } = args;
  const topics = args.topics ?? '';

  // (a) + (c): content done flag and Topic rows, in one pass.
  await syncContentFlagAndTopics(courseId, subtopicTitle);

  // (b) SubtopicCompletion upsert — matched by the incoming title exactly the
  // way completeSubtopic has always matched.
  const existing = await prisma.subtopicCompletion.findFirst({
    where: { courseId, subtopic: subtopicTitle, userEmail },
  });

  if (existing?.completed) {
    // Same early-out completeSubtopic has always had: a repeat completion is a
    // no-op for rows/progress (the content-flag sync above still healed any
    // drift it could).
    return {
      completion: existing,
      alreadyCompleted: true,
      progressUpdated: false,
      newProgress: 0,
      isComplete: false,
    };
  }

  const completion = existing
    ? await prisma.subtopicCompletion.update({
        where: { id: existing.id },
        data: { completed: true, topics },
      })
    : await prisma.subtopicCompletion.create({
        data: {
          courseId,
          subtopic: subtopicTitle,
          topics,
          userEmail,
          userId,
          completed: true,
          certificateGenerated: false,
          createdAt: new Date(),
          updatedAt: new Date(),
        } as any,
      });

  // (d) stored course.progress — completed lessons ÷ the course's lessons.
  // The lesson list comes from the course content; only when that cannot be
  // read does it fall back to the old count against selectedSubtopics.
  const course = await prisma.course.findUnique({
    where: { id: courseId },
    select: { selectedSubtopics: true, content: true },
  });
  const completedRows = await prisma.subtopicCompletion.findMany({
    where: { courseId, userEmail, completed: true },
    select: { subtopic: true },
  });
  const refs = courseLessonRefs(course?.content, course?.selectedSubtopics);

  let total: number;
  let completedCount: number;
  if (refs.length > 0) {
    total = refs.length;
    completedCount = countCompletedLessons(refs, completedRows.map((r) => r.subtopic));
  } else {
    total = course?.selectedSubtopics ? course.selectedSubtopics.split(',').filter(Boolean).length : 0;
    completedCount = completedRows.length;
  }

  if (total === 0) {
    return { completion, alreadyCompleted: false, progressUpdated: false, newProgress: 0, isComplete: false };
  }

  const newProgress = Math.min(Math.round((completedCount / total) * 100), 100);
  const isComplete = completedCount >= total;

  await prisma.course.update({
    where: { id: courseId },
    data: { progress: newProgress, completed: isComplete },
  });

  return { completion, alreadyCompleted: false, progressUpdated: true, newProgress, isComplete };
}
