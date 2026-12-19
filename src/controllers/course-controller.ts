import { Request, Response } from "express";
import { courseCompleteAward, courseCompleteWithheld } from "@/services/xp/sourceAwards";
import prisma from "@/config/db/prisma";
import { z } from "zod";
import { sendEmail } from "@/utils/emailUtils";

// Helper function to generate UUID (handles both ES module and CommonJS)
async function generateUUID(): Promise<string> {
  try {
    const uuid = await import("uuid");
    return uuid.v4();
  } catch {
    // Fallback for CommonJS environments
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const uuid = require("uuid");
    return uuid.v4();
  }
}
import { generateAssignment, createAssignment } from "@/services/assignment/assignmentGenerationService";
import { sendAssignmentEmail } from "@/utils/assignmentEmailUtils";
import logger from "@/utils/chalkLogger";
import { readCourseAccess, materialsWithAccess, lessonTeaser } from "@/services/course/courseAccess";
import { getLessonQuiz, LessonQuizError, storedLessonQuiz, contentWithLessonQuiz } from "@/services/course/lessonQuizService";
import { isUserPro } from "@/utils/paymentUtils";
import { recordEvent } from "@/services/activityService";
import { ActivityEventType } from "@/notifications/constants";
import { emitSubtopicCompletedEvent } from '@/services/mastery/learningEventWiring';
import { generateCourseSummary } from '@/services/course/adaptive/courseSummaryService';
import { syncSubtopicCompletion, parseContentSections } from '@/services/course/progressSync';
import { extractLessonTitles } from '@/controllers/adaptive-course-controller';
import { findCertificate, getCertificateEligibility } from "@/services/certificate/certificateService";
import { dispatchViewContentEvent } from "@/services/adTracking";
import {
  CreateCourseSchema,
  InvalidCourseMetadataError,
  saveCourseForUser,
} from "@/services/course/courseCreationService";


export { stripStrayMetadataKeys } from "@/services/course/courseCreationService";

// ─── Zod Schemas ──────────────────────────────────────────


const UpdateCourseSchema = z.object({
  title: z.string().optional(),
  content: z.string().optional(),
  contentType: z.string().optional(),
  difficulty: z.string().optional(),
  originalCourseName: z.string().optional(),
  selectedSubtopics: z.string().optional(),
  courseIdentifier: z.string().optional(),
  videoId: z.string().nullable().optional(),
  /** Owner-set course access (see services/course/courseAccess). */
  access: z.object({ proOnly: z.boolean().optional(), lessonQuizzes: z.boolean().optional() }).optional(),
});

const ShareCourseSchema = z.object({
  isPublic: z.boolean(),
});

const ProgressSchema = z.object({
  progress: z.number().min(0).max(100),
});

const SubtopicCompleteSchema = z.object({
  subtopic: z.string().min(1),
  topics: z
    .union([z.string(), z.array(z.string())])
    .optional()
    .default("")
    .transform((val) => (typeof val === "string" ? val : JSON.stringify(val))),
});

// ─── Helpers ──────────────────────────────────────────────

/**
 * Resolves a subtopic identifier (either a title or an index-based ID like "calc-0-sub-1")
 * into human-readable title and theory content from course metadata.
 */
function resolveSubtopicData(course: any, subtopicIdentifier: string): { title: string; theory: string } | null {
  try {
    let sourceData = course.content || course.metadata;
    if (!sourceData) {
      logger.warn(`No content or metadata found for course ${course.id}`);
      return null;
    }

    // Usually stored as stringified JSON in `content` field
    if (typeof sourceData === "string") {
      try {
        sourceData = JSON.parse(sourceData);
      } catch {
        logger.error(`Failed to parse course content string for course ${course.id}`);
        return null;
      }
    }

    if (typeof sourceData !== "object") {
      logger.warn(`Data for course ${course.id} is not an object/JSON.`);
      return null;
    }

    let topics: any[] | undefined;

    // Direct Array check: if the data IS the topics array itself
    if (Array.isArray(sourceData)) {
      topics = sourceData;
      logger.info("Course data recognized as a direct array of topics.");
    } else {
      const keys = Object.keys(sourceData);
      logger.info(`Course data format: ${typeof sourceData}, Keys: ${keys.join(", ")}`);

      if (course.mainTopic) {
        topics = sourceData[course.mainTopic.toLowerCase()] || sourceData[course.mainTopic];
      }
      if (!topics) {
        topics = Object.values(sourceData).find(val => Array.isArray(val)) as any[];
      }
    }

    if (!Array.isArray(topics) || topics.length === 0) {
      logger.warn(`Could not find topics array in data for course ${course.id}`);
      return null;
    }

    logger.info(`Searching for "${subtopicIdentifier}" against ${topics.length} topics`);

    // 1. Try fuzzy name match (ID might contain parts of the title)
    const slugPart = subtopicIdentifier.toLowerCase().replace(/-/g, ' ');
    for (const topic of topics) {
      if (topic.subtopics && Array.isArray(topic.subtopics)) {
        for (const s of topic.subtopics) {
          const subTitle = (s.title || "").toLowerCase();
          if (subTitle && (subTitle === slugPart || slugPart.includes(subTitle) || subTitle.includes(slugPart))) {
            logger.info(`Resolved by FUZZY NAME: "${subtopicIdentifier}" -> "${s.title}"`);
            return { title: s.title, theory: s.theory };
          }
        }
      }
    }

    // 2. Try index-based lookup
    const match = subtopicIdentifier.match(/.+-(\d+)-sub-(\d+)$/);
    if (match) {
      const topicIdx = parseInt(match[1], 10);
      const subtopicIdx = parseInt(match[2], 10);

      // Try multiple index variations (0-based, 1-based, and Order-based)
      const attempts = [
        { t: topicIdx, s: subtopicIdx },      // 0-indexed
        { t: topicIdx - 1, s: subtopicIdx },  // Topic is 1-indexed
        { t: topicIdx, s: subtopicIdx - 1 },  // Subtopic is 1-indexed
        { t: topicIdx - 1, s: subtopicIdx - 1 }, // Both are 1-indexed
      ];

      for (const att of attempts) {
        const topic = topics[att.t];
        if (topic && topic.subtopics && Array.isArray(topic.subtopics)) {
          const found = topic.subtopics[att.s];
          if (found) {
            logger.info(`Resolved by INDEX ATTEMPT (t:${att.t}, s:${att.s}): "${subtopicIdentifier}" -> "${found.title}"`);
            return { title: found.title, theory: found.theory };
          }
        }
      }

      // Check "order" field instead of array index
      const orderTopic = topics.find(t => t.order === topicIdx || t.order === topicIdx + 1);
      if (orderTopic && orderTopic.subtopics) {
        const found = orderTopic.subtopics[subtopicIdx] || orderTopic.subtopics[subtopicIdx - 1];
        if (found) {
          logger.info(`Resolved by ORDER/INDEX: "${subtopicIdentifier}" -> "${found.title}"`);
          return { title: found.title, theory: found.theory };
        }
      }
    }

    logger.warn(`FAILED to resolve subtopic data for "${subtopicIdentifier}" in course ${course.id}`);
    return null;
  } catch (err) {
    logger.error(`Error resolving subtopic data: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

async function executeWithRetry<T>(fn: () => Promise<T>, maxRetries = 3, delay = 100): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      const msg = error instanceof Error ? error.message : "";
      if (msg.includes("deadlock") || msg.includes("write conflict")) {
        if (attempt < maxRetries) {
          await new Promise((r) => setTimeout(r, delay * Math.pow(2, attempt - 1)));
          continue;
        }
      }
      throw error;
    }
  }
  throw lastError;
}

// ─── Handlers ─────────────────────────────────────────────



/** GET /courses — list all courses for the authenticated user */
export const listCourses = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string };
  const sortBy = (req.query.sortBy as string) || "createdAt"; // Allow customization, default to createdAt
  const sortOrder = (req.query.sortOrder as string) || "desc";

  // Validate sortBy to prevent injection
  const validSortFields = ["createdAt", "updatedAt", "title", "progress"];
  const sortField = validSortFields.includes(sortBy) ? sortBy : "createdAt";

  const courses = await prisma.course.findMany({
    where: { userEmail: user.email },
    orderBy: { [sortField]: sortOrder },
  });
  res.json({ success: true, courses });
};

/** GET /courses/dashboard — optimized list for dashboard (lightweight, limited) */
export const listDashboardCourses = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string };
  // Capped: the select below now includes `content` (needed to count lessons
  // and done flags) so an unbounded ?limit could pull a lot of lesson bodies.
  const limit = Math.min(parseInt(req.query.limit as string) || 10, 50);

  const courses = await prisma.course.findMany({
    where: { userEmail: user.email },
    select: {
      id: true,
      title: true,
      mainTopic: true,
      subtopic: true,
      progress: true,
      completed: true,
      createdAt: true,
      updatedAt: true,
      contentType: true,
      difficulty: true,
      selectedSubtopics: true,
      // BUG-034: content is the progress source the course-detail screen reads
      // (sections[].subtopics[].done); it is counted below and stripped from
      // the response. Metadata stays excluded.
      content: true,
    },
    orderBy: { createdAt: "desc" }, // Fixed: Show newest created courses first
    take: limit,
  });

  // Compute real lesson counts + completion. BUG-034: the content JSON is the
  // PRIMARY source — the same sections/subtopics the course-detail screen
  // (GET /course/:id/topics) renders — so the dashboard % equals the detail %
  // by construction. Topic rows (refreshed at write time by
  // services/course/progressSync) and the SubtopicCompletion ÷
  // selectedSubtopics formula remain as fallbacks for courses whose content
  // yields no lessons; stored course.progress stays the last resort.
  const courseIds = courses.map((c) => c.id);
  const [topicTotals, topicCompletions, subCompletions] = await Promise.all([
    prisma.topic.groupBy({
      by: ["courseId"],
      where: { courseId: { in: courseIds } },
      _count: { _all: true },
    }),
    prisma.topic.groupBy({
      by: ["courseId"],
      where: { courseId: { in: courseIds }, lessonCompleted: true },
      _count: { _all: true },
    }),
    prisma.subtopicCompletion.groupBy({
      by: ["courseId"],
      where: {
        courseId: { in: courseIds },
        userEmail: user.email,
        completed: true,
      },
      _count: { _all: true },
    }),
  ]);
  const topicStats = new Map<string, { total: number; done: number }>();
  for (const t of topicTotals) {
    topicStats.set(t.courseId, { total: t._count._all, done: 0 });
  }
  for (const c of topicCompletions) {
    const entry = topicStats.get(c.courseId);
    if (entry) entry.done = c._count._all;
  }
  const subCompByCourse = new Map<string, number>();
  for (const s of subCompletions) {
    subCompByCourse.set(s.courseId, s._count._all);
  }

  const coursesWithCounts = courses.map((course) => {
    // Content lesson count + done flags — exactly what the detail screen shows.
    let contentLessons = 0;
    let contentDone = 0;
    for (const section of parseContentSections(course.content)) {
      const lessons: any[] = section?.subtopics || [];
      contentLessons += lessons.length;
      contentDone += lessons.filter((lesson) => lesson?.done === true).length;
    }

    const topics = topicStats.get(course.id);
    const selectedCount = course.selectedSubtopics
      ? course.selectedSubtopics.split(",").filter(Boolean).length
      : 0;

    let totalLessons: number;
    let completedLessons: number;
    if (contentLessons > 0) {
      // Primary: the content JSON both apps render on the detail screen.
      totalLessons = contentLessons;
      completedLessons = contentDone;
    } else if (topics && topics.total > 0) {
      // Fallback: no parseable content lessons but Topic rows exist. Kept fresh
      // by progressSync at write time (creation-seeded rows catch up on the
      // next completion of any lesson in the course).
      totalLessons = topics.total;
      completedLessons = topics.done;
    } else if (selectedCount > 0) {
      // Fallback: the selected subtopics are the lessons.
      totalLessons = selectedCount;
      completedLessons = subCompByCourse.get(course.id) ?? 0;
    } else {
      totalLessons = 0;
      completedLessons = 0;
    }

    const computedProgress =
      totalLessons > 0
        ? Math.min(Math.round((completedLessons / totalLessons) * 100), 100)
        : course.progress;
    // content is internal-only — never ship the lesson bodies on the list.
    const { content: _content, ...courseLite } = course as any;
    void _content;
    return {
      ...courseLite,
      totalLessons,
      completedLessons,
      progress: computedProgress,
      completed: computedProgress >= 100,
    };
  });

  res.json({ success: true, courses: coursesWithCounts });
};

/** POST /courses — create (or upsert) a course */
export const createCourse = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string };
  const data = CreateCourseSchema.parse(req.body);
  try {
    const { course, created } = await saveCourseForUser(user, data);
    if (!created) return res.json({ success: true, course, message: "Course updated successfully" });
    res.status(201).json({ success: true, course, message: "Course created successfully" });
  } catch (error) {
    if (error instanceof InvalidCourseMetadataError) {
      return res.status(400).json({ success: false, message: error.message });
    }
    throw error;
  }
};

/** GET /courses/:id — get a single course (ownership-checked) */
export const getCourse = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string };
  const { id } = req.params;

  const course = await prisma.course.findUnique({ where: { id } });
  if (!course) return res.status(404).json({ success: false, message: "Course not found" });
  if (course.userEmail !== user.email) return res.status(403).json({ success: false, message: "Unauthorized" });

  // TikTok ViewContent — course opened (non-commerce: no value/currency).
  dispatchViewContentEvent({
    userId: user.id,
    userEmail: user.email,
    contentId: course.id,
    contentName: course.title,
    url: `${process.env.CLIENT_URL || "https://app.learnrithm.com"}/course/${course.id}`,
    userIp: req.metadata?.ip,
    userAgent: req.metadata?.userAgent,
  }).catch(() => { /* non-blocking by contract */ });

  res.json({ success: true, course });
};

/** PUT /courses/:id — update a course (with deadlock retry) */
export const updateCourse = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string };
  const { id } = req.params;
  const data = UpdateCourseSchema.parse(req.body);

  // Ownership check
  const course = await prisma.course.findUnique({ where: { id } });
  if (!course) return res.status(404).json({ success: false, message: "Course not found" });
  if (course.userEmail !== user.email) return res.status(403).json({ success: false, message: "Unauthorized" });

  const { access, ...fields } = data;
  // Update only metadata.materials: rewriting the whole composite fails on
  // older rows whose stored metadata no longer matches the strict type.
  const materials = access ? materialsWithAccess(course.metadata, access) : null;
  const metadataPatch = materials
    ? { metadata: { upsert: { set: { materials, focusAreas: [] }, update: { materials } } } as any }
    : {};
  const updatedCourse = await executeWithRetry(() =>
    prisma.course.update({
      where: { id },
      data: { ...fields, ...metadataPatch, videoId: fields.videoId ?? null, updatedAt: new Date() },
    })
  );
  res.json({ success: true, course: updatedCourse, message: "Course updated successfully" });
};

/** DELETE /courses/:id — delete a course */
export const deleteCourse = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string };
  const { id } = req.params;

  const course = await prisma.course.findUnique({ where: { id } });
  if (!course) return res.status(404).json({ success: false, message: "Course not found" });
  if (course.userEmail !== user.email) return res.status(403).json({ success: false, message: "Unauthorized" });

  await prisma.course.delete({ where: { id } });
  res.json({ success: true, message: "Course deleted successfully" });
};

/** POST /courses/:id/progress — update course progress */
export const updateProgress = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string };
  const { id } = req.params;
  const { progress } = ProgressSchema.parse(req.body);

  const course = await prisma.course.findUnique({ where: { id } });
  if (!course) return res.status(404).json({ success: false, message: "Course not found" });
  if (course.userEmail !== user.email) return res.status(403).json({ success: false, message: "Unauthorized" });

  const normalizedProgress = Math.max(Math.min(Math.round(progress), 100), 0);
  const isComplete = normalizedProgress >= 100;

  const updatedCourse = await prisma.course.update({
    where: { id },
    data: { progress: normalizedProgress, completed: isComplete },
  });
  res.json({ success: true, course: updatedCourse, message: isComplete ? "Course completed!" : "Progress updated" });
};

/** POST /courses/:id/share — toggle public sharing */
export const toggleShare = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string };
  const { id } = req.params;
  const { isPublic } = ShareCourseSchema.parse(req.body);

  const course = await prisma.course.findUnique({ where: { id, userEmail: user.email } });
  if (!course) return res.status(404).json({ success: false, message: "Course not found or access denied" });

  let publicId = course.publicId;
  if (isPublic && !publicId) {
    // Generate unique publicId
    for (let i = 0; i < 5; i++) {
      const candidate = await generateUUID();
      const existing = await prisma.course.findFirst({ where: { publicId: candidate }, select: { id: true } });
      if (!existing) { publicId = candidate; break; }
    }
    if (!publicId) throw new Error("Failed to generate unique public ID");
  }

  const updatedCourse = await prisma.course.update({
    where: { id },
    data: {
      isPublic,
      publicId: isPublic ? publicId : null,
      sharedAt: isPublic ? new Date() : null,
    },
  });
  res.json({ success: true, course: { id: updatedCourse.id, isPublic: updatedCourse.isPublic, publicId: updatedCourse.publicId } });
};

/** GET /courses/:id/subtopics — get subtopic completions with certificates */
export const getSubtopicCompletions = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string };
  const { id } = req.params;

  const course = await prisma.course.findUnique({ where: { id } });
  if (!course) return res.status(404).json({ success: false, message: "Course not found" });
  if (course.userEmail !== user.email) return res.status(403).json({ success: false, message: "Unauthorized" });

  const [subtopicCompletions, certificates] = await Promise.all([
    prisma.subtopicCompletion.findMany({
      where: { courseId: id, userEmail: user.email, completed: true },
    }),
    prisma.certificate.findMany({
      where: { courseId: id, userId: user.id },
    }),
  ]);

  const subtopicsWithCertificates = subtopicCompletions.map((c) => {
    const cert = certificates.find((ct) => ct.subtopicName === c.subtopic);
    return { ...c, certificateUUID: cert?.certificateUUID || null };
  });

  res.json({ success: true, subtopicCompletions: subtopicsWithCertificates });
};

/** GET /courses/:id/subtopic/completions — lightweight subtopic completion list */
export const getSubtopicCompletionList = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string };
  const { id } = req.params;

  const completions = await prisma.subtopicCompletion.findMany({
    where: { courseId: id, userEmail: user.email, completed: true },
    select: { subtopic: true, completed: true, createdAt: true },
    orderBy: { createdAt: "asc" },
  });
  res.json({ success: true, completions });
};

/** POST /courses/:id/subtopic/complete — mark subtopic as complete */
export type SubtopicCompletionOutcome =
  | { status: "not_found" }
  | { status: "forbidden" }
  | { status: "already_completed"; completion: unknown }
  | { status: "completed"; completion: unknown; progress: number | null; courseCompleted: boolean };

/**
 * Record a lesson (subtopic) completion with all of its side effects — the one
 * path for POST /courses/:id/subtopic/complete and the MCP connector's
 * complete_topic tool. Ownership is checked here (course.userEmail).
 */
export async function recordSubtopicCompletion(args: {
  courseId: string;
  user: { id: string; email: string; name?: string };
  subtopic: string;
  topics?: string;
}): Promise<SubtopicCompletionOutcome> {
  const { courseId: id, user, subtopic } = args;
  const topics = args.topics ?? "";

  // Verify course ownership
  const course = await prisma.course.findUnique({ where: { id } });
  if (!course) return { status: "not_found" };
  if (course.userEmail !== user.email) return { status: "forbidden" };

  // BUG-034: both write paths (web here, mobile completeTopicHandler) now go
  // through the shared pipeline — content done flag, SubtopicCompletion upsert,
  // Topic.lessonCompleted refresh and stored course.progress — so every
  // progress surface agrees no matter which app recorded the completion.
  const result = await syncSubtopicCompletion({
    courseId: id,
    userEmail: user.email,
    userId: user.id,
    subtopicTitle: subtopic,
    topics,
  });

  if (result.alreadyCompleted) {
    return { status: "already_completed", completion: result.completion };
  }

  if (result.progressUpdated) {
    // Trigger assignment for this subtopic specifically (fire-and-forget)
    triggerAssignmentGeneration(id, user, course, { subtopic, subtopicContent: topics });

    // If course reached 100%, trigger completion events (certificate only now)
    if (result.isComplete) {
      ensureCourseCompletionEvents(id, user, course).catch(err => {
        logger.error(`Error in auto-completion events for course ${id}: ${err.message}`);
      });
    }
  }

  // ── Professor Jerry: subtopic completion = engagement signal (not an assessment) ──
  void emitSubtopicCompletedEvent({
    userId: user.id,
    subtopic,
    courseId: id,
    mainTopic: course.mainTopic,
    courseName: course.title,
  }).catch(() => { /* engagement log never blocks completion */ });

  return {
    status: "completed",
    completion: result.completion,
    progress: result.progressUpdated ? result.newProgress : null,
    courseCompleted: result.isComplete,
  };
}

export const completeSubtopic = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string; name?: string };
  const { id } = req.params;
  const { subtopic, topics } = SubtopicCompleteSchema.parse(req.body);

  const outcome = await recordSubtopicCompletion({ courseId: id, user, subtopic, topics });
  if (outcome.status === "not_found") return res.status(404).json({ success: false, message: "Course not found" });
  if (outcome.status === "forbidden") return res.status(403).json({ success: false, message: "Unauthorized" });
  if (outcome.status === "already_completed") {
    return res.json({ success: true, message: "Subtopic already completed", completion: outcome.completion });
  }
  res.json({ success: true, message: "Subtopic completed", completion: outcome.completion });
};

/**
 * POST /courses/:id/complete — mark a course complete.
 *
 * The request is not taken on trust: the course is only marked complete when
 * every lesson has a recorded completion. A certificate is a separate step
 * (final assessment → services/certificate).
 */
export const completeCourse = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string; name?: string };
  const { id } = req.params;

  const course = await prisma.course.findUnique({ where: { id } });
  if (!course) return res.status(404).json({ success: false, message: "Course not found" });
  if (course.userEmail !== user.email) return res.status(403).json({ success: false, message: "Unauthorized" });

  const eligibility = await getCertificateEligibility(course, { id: user.id, email: user.email, name: user.name });
  if (!eligibility.lessonsDone) {
    return res.status(409).json({
      success: false,
      code: "LESSONS_INCOMPLETE",
      message: "Finish every lesson to complete this course.",
      lessonsCompleted: eligibility.lessonsCompleted,
      lessonsTotal: eligibility.lessonsTotal,
    });
  }

  if (!course.completed) {
    await prisma.course.update({ where: { id }, data: { completed: true, progress: 100 } });
  }
  await ensureCourseCompletionEvents(id, user, course);
  // XP for finishing the course — once per course, however often this is
  // called, and only once the course is old enough for its lessons to have
  // been read (see courseCompleteWithheld).
  const withheld = await courseCompleteWithheld(user.id, course, eligibility.lessonsTotal);
  const award = withheld ? null : await courseCompleteAward(user.id, id);

  const certificate = await findCertificate(id, user.id);
  res.json({
    success: true,
    award: award?.awarded ? award : null,
    // Why no XP was paid this time (null when paid or already paid before).
    awardWithheld: withheld,
    message: "Course completed successfully",
    certificateId: certificate?.certificateUUID ?? null,
    verifyUrl: certificate ? `/certificates/verify?id=${encodeURIComponent(certificate.certificateUUID)}` : null,
    // What is left before a certificate can be issued (usually the assessment).
    certificateEligibility: eligibility,
  });
};

/**
 * Side effects of a course reaching 100%: the personalised course report and
 * the COURSE_COMPLETED learning event. It does NOT issue a certificate — that
 * needs a passed final assessment (services/certificate).
 */
const ensureCourseCompletionEvents = async (
  id: string,
  user: { id: string; email: string; name?: string },
  course: any
) => {
  // 2. We no longer trigger a "whole course" assignment here
  // because assignments are now generated per-subtopic.

  // 3. Evidence-based personalized course report (Phase 41-43) — fire-and-forget;
  //    the GET /course/:id/report endpoint regenerates on demand if this fails.
  void generateCourseSummary({
    courseIdentifier: course.courseIdentifier ?? course.id,
    userEmail: user.email,
    userId: user.id,
    courseGoal: (course.metadata as any)?.courseGoal ?? undefined,
    lessonTitles: extractLessonTitles(course.content),
  })
    .then((report) =>
      report
        ? prisma.course.update({
            where: { id },
            data: { metadata: { ...(course.metadata as object), courseReport: report } as never },
          })
        : null
    )
    .catch((err) => logger.warn(`[Course] report generation failed for ${id}: ${err instanceof Error ? err.message : String(err)}`));

  // 4. COURSE_COMPLETED learning event (engine personalization signal).
  recordEvent({
    userId: user.id,
    eventType: ActivityEventType.COURSE_COMPLETED,
    entityId: id,
    entityType: "course",
    metadata: { title: course.title, mainTopic: course.mainTopic },
  }).catch((error) => logger.warn('[Course] COURSE_COMPLETED event failed:', error));
};

/**
 * Helper to trigger assignment generation (fire-and-forget)
 */
const triggerAssignmentGeneration = (
  id: string,
  user: { id: string; email: string; name?: string },
  course: any,
  options: { subtopic?: string; subtopicContent?: string } = {}
) => {
  const { subtopic, subtopicContent } = options;
  (async () => {
    try {
      // Fetch a fresh instance of the course specifically to guarantee `metadata` is loaded.
      // Sometimes `findUnique` drops JSON columns or we pass a stale object.
      const fullCourse = await prisma.course.findUnique({
        where: { id },
        select: {
          id: true,
          title: true,
          content: true,
          mainTopic: true,
          subtopic: true,
          difficulty: true,
          originalCourseName: true,
          metadata: true
        }
      });

      if (!fullCourse) return;

      // Check for existing assignment for this specific subtopic (idempotency)
      const existingAssignment = await prisma.assignment.findFirst({
        where: {
          courseId: id,
          userId: user.id,
          subtopicName: subtopic || null
        }
      });

      if (existingAssignment) {
        logger.info(`Assignment already exists for course ${id} ${subtopic ? `subtopic ${subtopic}` : 'full course'}, skipping creation.`);
        return;
      }

      const courseName = fullCourse.originalCourseName || fullCourse.mainTopic || fullCourse.title;
      const targetLabel = subtopic ? `subtopic "${subtopic}"` : "completed course";
      logger.info(`Creating assignment for ${targetLabel} (${id})`);

      // Resolve human-readable title and accurate theory from database metadata
      let contentToUse = subtopicContent;
      let displaySubtopicName = subtopic;

      if (subtopic) {
        const resolved = resolveSubtopicData(fullCourse, subtopic);
        if (resolved) {
          logger.info(`Resolved identifier "${subtopic}" to title "${resolved.title}"`);
          displaySubtopicName = resolved.title;
          contentToUse = resolved.theory;
        }
      }

      // Generate AI assignment
      const generated = await generateAssignment({
        userId: user.id,
        userEmail: user.email,
        courseId: id,
        courseName,
        courseSubject: fullCourse.mainTopic || fullCourse.subtopic || "N/A",
        courseContent: contentToUse || fullCourse.content || "",
        courseDifficulty: fullCourse.difficulty || undefined,
        subtopicName: displaySubtopicName
      });

      // Create assignment in database
      const assignment = await createAssignment({
        userId: user.id,
        userEmail: user.email,
        courseId: id,
        courseName,
        courseContent: contentToUse || course.content || "",
        courseSubject: course.mainTopic || "N/A",
        courseDifficulty: course.difficulty || undefined,
        subtopicName: subtopic,
        generated
      });

      // Send assignment email IMMEDIATELY
      await sendAssignmentEmail({
        userEmail: user.email,
        userName: user.name || user.email.split('@')[0],
        assignmentId: assignment.id,
        assignmentTitle: assignment.title,
        courseName: displaySubtopicName ? `${courseName} (${displaySubtopicName})` : courseName,
        dueDate: assignment.dueDate,
        submissionUrl: `${process.env.CLIENT_URL}/dashboard/assignments/${assignment.id}/submit`
      });

      logger.info(`Assignment created and emailed for ${targetLabel}`);
    } catch (error) {
      logger.error(`Failed to create assignment for course ${id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  })();
};

/** POST /courses/fix-completion-status — fix courses with 100% progress but not marked complete */
export const fixCompletionStatus = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string };

  // Only fix user's own courses (security fix from original)
  const coursesToFix = await prisma.course.findMany({
    where: { progress: 100, completed: false, userEmail: user.email },
    select: { id: true, title: true, mainTopic: true },
  });

  const fixedCourses = [];
  for (const course of coursesToFix) {
    await prisma.course.update({ where: { id: course.id }, data: { completed: true } });

    fixedCourses.push(course);
  }

  res.json({ success: true, fixedCount: fixedCourses.length, fixedCourses });
};

/** GET /courses/public/:publicId — get a public course (no auth) */
export const getPublicCourse = async (req: Request, res: Response) => {
  const { publicId } = req.params;

  // `?share=1` (web share page): publicId alone is the capability — the web
  // share page never required isPublic, so shared links to unlisted courses
  // must keep working. Default behavior (public catalog) still gates on
  // isPublic. updatedAt/viewCount/userEmail feed the web share page + SEO
  // metadata (Accelerate-reroute fields).
  const shareMode = req.query.share === '1';

  const course = await prisma.course.findFirst({
    where: shareMode ? { publicId } : { publicId, isPublic: true },
    select: {
      id: true, title: true, description: true, mainTopic: true, subtopic: true,
      content: true, contentType: true, difficulty: true, selectedSubtopics: true,
      progress: true, completed: true, publicId: true, createdAt: true,
      updatedAt: true, viewCount: true, userEmail: true,
      userId: true, courseIdentifier: true, originalCourseName: true, videoId: true,
      metadata: true,
    },
  });

  if (!course) return res.status(404).json({ success: false, message: "Course not found" });

  // Pro-only courses: same gate as the share page — teasers, no videos.
  const viewer = req.user as { id: string; email: string } | undefined;
  const { metadata, ...publicFields } = course;
  if (
    readCourseAccess(metadata).proOnly &&
    !(viewer && (viewer.email === course.userEmail || (await isUserPro(viewer as any))))
  ) {
    try {
      const parsed = JSON.parse(course.content || "[]");
      const strip = (topics: any[]) =>
        topics.forEach((t) =>
          (t?.subtopics || []).forEach((sub: any) => {
            if (sub && typeof sub === "object") {
              sub.theory = lessonTeaser(String(sub.theory || ""));
              delete sub.youtube;
            }
          })
        );
      if (Array.isArray(parsed)) strip(parsed);
      else if (Array.isArray(parsed?.sections)) strip(parsed.sections);
      publicFields.content = JSON.stringify(parsed);
    } catch {
      publicFields.content = "";
    }
  }

  // Get author info
  let author = null;
  if (course.userId) {
    const user = await prisma.user.findUnique({
      where: { id: course.userId as string },
      select: { name: true, image: true },
    });
    author = user;
  }

  res.json({ success: true, course: publicFields, author });
};

/** GET /courses/share/:publicId — get shared course with topics */
export const getSharedCourse = async (req: Request, res: Response) => {
  const { publicId } = req.params;
  const topicId = req.query.topicId as string | undefined;

  const course = await prisma.course.findFirst({ where: { publicId, isPublic: true } });
  if (!course) return res.status(404).json({ success: false, message: "Course not found or not public" });

  // Pro-only courses: everyone but Pro learners and the owner gets a teaser of
  // each lesson and no video, so the gate can't be bypassed client-side.
  const access = readCourseAccess(course.metadata);
  const viewer = req.user as { id: string; email: string } | undefined;
  const locked = access.proOnly && !(viewer && (viewer.email === course.userEmail || (await isUserPro(viewer as any))));

  // Compute lesson topics from the course content JSON (the mobile app's data
  // model: one Course row whose content holds sections/subtopics). The legacy
  // courseIdentifier-sibling lookup returned [] for these courses, and the
  // share page requires topics[0]/currentTopic — its absence crashed the page
  // into the error boundary.
  const contentTopics: Array<{ id: string; title: string; theory: string; youtube: string | null }> = [];
  try {
    // Mobile courses store {sections: [...]}, web courses a bare array of
    // topics — parseContentSections reads both.
    const sections = parseContentSections(course.content);
    sections.forEach((section: any, moduleIndex: number) => {
      (section?.subtopics || []).forEach((sub: any, lessonIndex: number) => {
        contentTopics.push({
          id: `lesson-${moduleIndex}-${lessonIndex}`,
          title: sub?.title || `Lesson ${lessonIndex + 1}`,
          theory: sub?.theory || "",
          youtube: sub?.youtube || null,
        });
      });
    });
  } catch {
    // Non-JSON/legacy content — fall through to legacy topic sources below.
  }

  // Legacy data model: sibling courses sharing a courseIdentifier (old web
  // courses). Only used when the content JSON yielded no topics.
  let legacyTopics: Array<{ id: string; title: string; mainTopic: string | null; subtopic: string | null }> = [];
  if (contentTopics.length === 0 && course.courseIdentifier) {
    legacyTopics = await prisma.course.findMany({
      where: { courseIdentifier: course.courseIdentifier, userEmail: course.userEmail },
      select: { id: true, title: true, mainTopic: true, subtopic: true },
      orderBy: { createdAt: "asc" },
    });
  }

  // Determine current topic. topicId is EITHER a computed lesson id
  // (`lesson-{moduleIndex}-{lessonIndex}` — what the mobile/web clients send
  // for content-JSON courses) OR a legacy sibling Course id. Computed ids must
  // NEVER hit prisma.findUnique: they're not ObjectIds and Prisma throws a
  // KnownRequestError (500) on the malformed id. Select from the computed list
  // instead; only legacy ids fall through to the DB lookup.
  let currentTopic = course;
  if (topicId) {
    const computedMatch = topicId.match(/^lesson-(\d+)-(\d+)$/);
    if (computedMatch) {
      const computed = contentTopics.find((t) => t.id === topicId);
      if (computed) {
        // Reuse the course row as the base; the topics payload below marks
        // this lesson as current via its id.
        currentTopic = course;
      }
    } else {
      try {
        const found = await prisma.course.findUnique({ where: { id: topicId } });
        if (found && found.courseIdentifier === course.courseIdentifier) {
          currentTopic = found;
        }
      } catch {
        // Malformed legacy id — fall through to the course itself rather than 500.
      }
    }
  }

  // Increment view count (fire-and-forget)
  prisma.course.update({ where: { id: currentTopic.id }, data: { viewCount: { increment: 1 } } }).catch(() => { });

  const appUrl = process.env.NEXT_PUBLIC_APP_URL || process.env.APP_URL || "https://learnrithm.com";

  // Build the topics payload in the shape the share page expects:
  // { content: theory } per topic — the page's getContent() renders it
  // directly, and a JSON-string content is parsed client-side.
  const topicsPayload =
    contentTopics.length > 0
      ? contentTopics.map((t) => ({
          id: t.id,
          title: t.title,
          subtopic: t.title,
          content: JSON.stringify(
            locked ? { theory: lessonTeaser(t.theory) } : { theory: t.theory, videoId: t.youtube || undefined }
          ),
          isCurrent: t.id === topicId || (!topicId && t.id === contentTopics[0].id),
        }))
      : legacyTopics.map((t) => ({
          id: t.id,
          title: t.title,
          mainTopic: t.mainTopic,
          subtopic: t.subtopic,
          isCurrent: t.id === currentTopic.id,
        }));

  res.json({
    success: true,
    course: {
      id: currentTopic.id,
      title: currentTopic.title,
      mainTopic: currentTopic.mainTopic,
      subtopic: currentTopic.subtopic,
      content: locked ? "" : currentTopic.content,
      contentType: currentTopic.contentType,
      difficulty: currentTopic.difficulty,
      videoId: currentTopic.videoId,
      viewCount: currentTopic.viewCount || 0,
    },
    currentTopic: topicsPayload.find((t) => t.isCurrent) || topicsPayload[0] || null,
    topics: topicsPayload,
    shareUrl: `${appUrl}/course/share/${publicId}`,
    originalCourseName: course.originalCourseName || course.mainTopic,
    access: { proOnly: access.proOnly, locked, signedIn: Boolean(viewer) },
  });
};

/**
 * POST /courses/share/:publicId/copy — "Add to my courses": copies a shared
 * course into the signed-in user's account as a fresh course (no progress,
 * quizzes regenerate), so they get tracking, quizzes, tutor and certificate.
 * Copying the same share again returns the existing copy.
 */
export const copySharedCourse = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string };
  const { publicId } = req.params;

  const source = await prisma.course.findFirst({ where: { publicId, isPublic: true } });
  if (!source) return res.status(404).json({ success: false, message: "Course not found or not public" });
  if (source.userEmail === user.email) {
    return res.json({ success: true, course: { id: source.id }, alreadyOwned: true });
  }

  if (readCourseAccess(source.metadata).proOnly && !(await isUserPro(user as any))) {
    return res.status(402).json({ success: false, code: "PRO_REQUIRED", message: "This course is for Pro learners." });
  }

  const courseIdentifier = `shared-${publicId}`;
  const existing = await prisma.course.findFirst({
    where: { userEmail: user.email, courseIdentifier },
    select: { id: true },
  });
  if (existing) return res.json({ success: true, course: existing, alreadyOwned: true });

  // Reset per-learner state inside the content JSON, keep the shape as-is.
  let content = source.content;
  try {
    const parsed = JSON.parse(source.content);
    const reset = (topics: any[]) =>
      topics.forEach((t) =>
        (t?.subtopics || []).forEach((sub: any) => {
          if (sub && typeof sub === "object") {
            sub.done = false;
            sub.quizGenerated = false;
          }
        })
      );
    if (Array.isArray(parsed)) reset(parsed);
    else if (Array.isArray(parsed?.sections)) reset(parsed.sections);
    content = JSON.stringify(parsed);
  } catch {
    // Unparseable content is copied verbatim.
  }

  const meta = { ...((source.metadata as Record<string, unknown>) || {}) };
  meta.source = "shared-copy";

  // saveCourseForUser treats (mainTopic, subtopic) as "same course" and
  // overwrites it. Never let a copy replace a course the user made themselves.
  const clash = await prisma.course.findFirst({
    where: { userEmail: user.email, mainTopic: source.mainTopic, subtopic: source.subtopic },
    select: { id: true },
  });
  const subtopic = clash ? `${source.subtopic} (shared)` : source.subtopic;

  const { course } = await saveCourseForUser(user, {
    title: source.title,
    content,
    mainTopic: source.mainTopic,
    subtopic,
    contentType: source.contentType || "text",
    difficulty: source.difficulty || "medium",
    originalCourseName: source.originalCourseName || source.mainTopic,
    selectedSubtopics: source.selectedSubtopics || undefined,
    courseIdentifier,
    videoId: source.videoId,
    description: source.description || undefined,
    metadata: meta,
  });

  prisma.course
    .update({ where: { id: source.id }, data: { viewCount: { increment: 1 } } })
    .catch(() => { });
  res.status(201).json({ success: true, course: { id: course.id } });
};

/**
 * POST /courses/:id/lesson-quiz — 10 questions on one lesson ({module, lesson})
 * or the whole course ({final: true}), for courses with access.lessonQuizzes.
 */
const LessonQuizSchema = z.union([
  z.object({ final: z.literal(true) }),
  z.object({ module: z.number().int().min(0).max(200), lesson: z.number().int().min(0).max(200) }),
]);

export const lessonQuiz = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string };
  const { id } = req.params;
  const parsed = LessonQuizSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Say which lesson the quiz is for." });

  const course = await prisma.course.findUnique({ where: { id } });
  if (!course) return res.status(404).json({ success: false, message: "Course not found" });
  if (course.userEmail !== user.email) return res.status(403).json({ success: false, message: "Unauthorized" });
  if (!readCourseAccess(course.metadata).lessonQuizzes) {
    return res.status(404).json({ success: false, code: "NO_LESSON_QUIZZES", message: "This course has no lesson quizzes." });
  }

  const target = "final" in parsed.data ? ("final" as const) : { module: parsed.data.module, lesson: parsed.data.lesson };
  // Lesson quizzes are written once and kept on the lesson (copies carry them),
  // so most learners get theirs instantly with no AI call.
  if (target !== "final") {
    const saved = storedLessonQuiz(course.content, target);
    if (saved) return res.json({ success: true, quiz: { title: "", final: false, questions: saved, stored: true } });
  }
  try {
    const quiz = await getLessonQuiz(course.id, course.originalCourseName || course.mainTopic || course.title, course.content, target);
    if (target !== "final") {
      // Re-read so a lesson saved meanwhile isn't overwritten.
      const fresh = await prisma.course.findUnique({ where: { id: course.id }, select: { content: true } });
      const next = fresh?.content ? contentWithLessonQuiz(fresh.content, target, quiz.questions) : null;
      if (next) await prisma.course.update({ where: { id: course.id }, data: { content: next } }).catch(() => null);
    }
    res.json({ success: true, quiz });
  } catch (error) {
    if (error instanceof LessonQuizError) {
      return res.status(error.code === "LESSON_NOT_FOUND" ? 404 : 503).json({ success: false, code: error.code, message: error.message });
    }
    throw error;
  }
};

/** GET /stats/user-courses — course + quiz stats */
export const getCourseStats = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string };

  const [totalCourses, completedCourses, quizResults] = await Promise.all([
    prisma.course.count({ where: { userEmail: user.email } }),
    prisma.course.count({ where: { userEmail: user.email, completed: true } }),
    prisma.quizResult.findMany({
      where: { userEmail: user.email },
      select: { score: true, totalQuestions: true },
    }),
  ]);

  const totalQuizzes = quizResults.length;
  const totalQuestions = quizResults.reduce((s, q) => s + Number(q.totalQuestions || 0), 0);
  const correctAnswers = quizResults.reduce((s, q) => s + Number(q.score || 0), 0);
  const averageScore = totalQuizzes > 0 && totalQuestions > 0 ? Math.round((correctAnswers / totalQuestions) * 100) : 0;

  res.json({
    success: true,
    stats: {
      totalCourses,
      completedCourses,
      incompleteCourses: totalCourses - completedCourses,
      totalQuizzes,
      totalQuestions,
      correctAnswers,
      averageScore,
    },
  });
};

/** POST /feedback — submit feedback */
export const submitFeedback = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string; name?: string };
  // Accept both Frontend naming (source/comment/sourceId) and legacy naming (type/message/page)
  const source = req.body.source || req.body.type;
  const comment = req.body.comment || req.body.message;
  const sourceId = req.body.sourceId || req.body.page || null;
  const rating = req.body.rating;

  if (!source || !comment) {
    return res.status(400).json({ success: false, error: "Source and comment are required" });
  }

  const feedback = await prisma.feedback.create({
    data: {
      source,
      comment,
      sourceId,
      // Schema field is BigInt — must pass a BigInt, not a Number (tsup doesn't
      // type-check, so a Number compiles and throws PrismaClientValidationError at runtime).
      rating: BigInt(rating || 3),
      userId: user.id,
      email: user.email,
      // createdAt is required in the schema with no @default; set it explicitly
      // (matches the pattern in auth/chat controllers).
      createdAt: new Date(),
    } as any,
  });

  res.json({ success: true, feedback });
};
