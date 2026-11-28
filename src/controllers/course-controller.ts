import { Request, Response } from "express";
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
import { recordEvent } from "@/services/activityService";
import { ActivityEventType } from "@/notifications/constants";
import { createTopicsForCourse } from "@/services/course/topicCreationService";
import { notifyCourseGenerated } from "@/services/oneSignalService";
import { notifyTelegramActivity } from "@/services/telegramActivityNotifier";
import { emitSubtopicCompletedEvent } from '@/services/mastery/learningEventWiring';
import { generateCourseSummary } from '@/services/course/adaptive/courseSummaryService';
import { syncSubtopicCompletion, parseContentSections } from '@/services/course/progressSync';
import { extractLessonTitles } from '@/controllers/adaptive-course-controller';
import { dispatchViewContentEvent } from "@/services/adTracking";


/**
 * Stored course.metadata docs can carry keys that predate the current
 * Prisma CourseMetadata composite (e.g. `contentPreGenerated`, written by
 * an older pregenerator). Spreading the stored doc back into an update
 * then fails validation ("Unknown argument"). Strip the known strays.
 */
export function stripStrayMetadataKeys<T extends Record<string, unknown>>(metadata: T): T {
  const { contentPreGenerated, ...rest } = metadata as Record<string, unknown>;
  void contentPreGenerated;
  return rest as T;
}

// ─── Zod Schemas ──────────────────────────────────────────

const CreateCourseSchema = z.object({
  title: z.string().min(1),
  content: z.string().min(1),
  mainTopic: z.string().min(1),
  subtopic: z.string().min(1),
  contentType: z.string().optional().default("text"),
  difficulty: z.string().optional().default("medium"),
  originalCourseName: z.string().optional(),
  selectedSubtopics: z.string().optional(),
  courseIdentifier: z.string().optional(),
  videoId: z.string().nullable().optional(),
  description: z.string().optional(),
  metadata: z.any().optional(),
});

const UpdateCourseSchema = z.object({
  title: z.string().optional(),
  content: z.string().optional(),
  contentType: z.string().optional(),
  difficulty: z.string().optional(),
  originalCourseName: z.string().optional(),
  selectedSubtopics: z.string().optional(),
  courseIdentifier: z.string().optional(),
  videoId: z.string().nullable().optional(),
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

const CertificateClaimSchema = z.object({
  courseId: z.string().min(1),
  subtopicName: z.string().optional(),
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

/**
 * Merge client-sent metadata with the adaptive engine's plan info extracted
 * from the generated content JSON (module emphases, per-lesson concepts and
 * objectives). MongoDB's CourseMetadata is a STRICT composite type, so the
 * plan is stored as JSON inside the existing `materials` string field — no
 * schema change, no unknown-field rejection.
 */
function enrichCourseMetadata(clientMetadata: unknown, content: string, mainTopic: string): Record<string, unknown> {
  const base = (typeof clientMetadata === 'object' && clientMetadata !== null ? clientMetadata : {}) as Record<string, unknown>;
  try {
    const parsed = JSON.parse(content);
    // The web app saves content as a BARE ARRAY of topics, the mobile app as
    // {mainTopic: [...]} / {sections: [...]} — tolerate both so web courses
    // persist the adaptivePlan the engine produced.
    const topics: any[] = Array.isArray(parsed)
      ? parsed
      : parsed?.[mainTopic] ?? parsed?.[mainTopic.toLowerCase()] ?? Object.values(parsed ?? {})[0];
    if (!Array.isArray(topics)) return base;
    const plan = {
      modules: topics.map((t: any) => ({
        title: t.title,
        emphasis: t.emphasis ?? 'standard',
        rationale: t.rationale ?? '',
        concepts: t.concepts ?? [],
        lessons: Array.isArray(t.subtopics)
          ? t.subtopics.map((s: any) => ({
              title: s.title,
              objective: s.objective ?? '',
              concepts: s.concepts ?? [],
              youtubeReason: s.youtubeReason ?? '',
            }))
          : [],
      })),
      savedAt: new Date().toISOString(),
    };
    // `materials` is a legacy free-text field in the composite — repurposed as
    // the adaptive-plan carrier. Never overwrite a non-plan value blindly.
    const existing = typeof base.materials === 'string' ? base.materials : '';
    return { ...base, materials: existing.startsWith('{"adaptive"') ? existing : JSON.stringify({ adaptivePlan: plan }) };
  } catch {
    return base;
  }
}

/**
 * Keys the STRICT Prisma CourseMetadata composite actually accepts
 * (prisma/schema.prisma `type CourseMetadata`). Hardening: POST /course used
 * to spread raw client metadata straight into that composite, so any unknown
 * key made Prisma reject the write and the endpoint 500. Callers are now
 * allowlisted: known keys are picked, extras get a 400 with a clear message.
 */
const COURSE_METADATA_KEYS: ReadonlySet<string> = new Set([
  "contentPreGenerated",
  "country",
  "courseName",
  "createdAt",
  "curriculum",
  "description",
  "difficulty",
  "educationLevel",
  "failedConcepts",
  "focusAreas",
  "generatedAt",
  "learningMaterials",
  "mainTopic",
  "materials",
  "school",
  "schoolName",
  "source",
  "topicsGenerationFailed",
  "topicsCreated",
  "topicsCreatedAt",
  "type",
]);

/**
 * Pick only allowlisted CourseMetadata keys out of a client-supplied object.
 * Returns the picked metadata plus the rejected key names (empty when the
 * input is missing or not a plain object).
 */
export function pickKnownMetadataKeys(metadata: unknown): {
  metadata: Record<string, unknown>;
  unknownKeys: string[];
} {
  if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) {
    return { metadata: {}, unknownKeys: [] };
  }
  const picked: Record<string, unknown> = {};
  const unknownKeys: string[] = [];
  for (const [key, value] of Object.entries(metadata as Record<string, unknown>)) {
    if (COURSE_METADATA_KEYS.has(key)) {
      picked[key] = value;
    } else {
      unknownKeys.push(key);
    }
  }
  return { metadata: picked, unknownKeys };
}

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

  // Hardening: metadata goes into the STRICT CourseMetadata composite — an
  // unknown key used to 500 the whole create. Reject extras with a clear
  // message instead of letting Prisma blow up.
  const { metadata: clientMetadata, unknownKeys } = pickKnownMetadataKeys(data.metadata);
  if (unknownKeys.length > 0) {
    return res.status(400).json({
      success: false,
      message: `Invalid course metadata key(s): ${unknownKeys.join(", ")}. Allowed keys: ${[...COURSE_METADATA_KEYS].sort().join(", ")}.`,
    });
  }

  // Check for existing course with same mainTopic + subtopic
  const existing = await prisma.course.findFirst({
    where: { mainTopic: data.mainTopic, subtopic: data.subtopic, userEmail: user.email },
  });

  if (existing) {
    const updatedCourse = await prisma.course.update({
      where: { id: existing.id },
      data: {
        title: data.title,
        content: data.content,
        contentType: data.contentType,
        difficulty: data.difficulty,
        originalCourseName: data.originalCourseName,
        selectedSubtopics: data.selectedSubtopics,
        courseIdentifier: data.courseIdentifier,
        videoId: data.videoId ?? existing.videoId ?? null,
        completed: existing.completed, // Preserve existing completion status
        progress: existing.progress, // Preserve existing progress
        // updatedAt will be automatically updated by Prisma
      },
    });
    return res.json({ success: true, course: updatedCourse, message: "Course updated successfully" });
  }

  const course = await prisma.course.create({
    data: {
      title: data.title,
      content: data.content,
      contentType: data.contentType,
      mainTopic: data.mainTopic,
      subtopic: data.subtopic,
      difficulty: data.difficulty,
      // userId: user.id, // Temporarily commented out - schema expects Json? but passing String
      userEmail: user.email,
      originalCourseName: data.originalCourseName,
      selectedSubtopics: data.selectedSubtopics,
      courseIdentifier: data.courseIdentifier,
      videoId: data.videoId ?? null,
      description: data.description,
      metadata: enrichCourseMetadata(clientMetadata, data.content, data.mainTopic),
      completed: false, // Required field - new courses start as incomplete
      progress: 0, // Required field - new courses start at 0% progress
      isFinalTopic: false, // Required field - new courses start as non-final topics; migration backfills ordering
      createdAt: new Date(), // Required field - set creation timestamp
      updatedAt: new Date(), // Required field - set update timestamp
    },
  });

  // Create topic records from course content (synchronous to ensure topics exist before response)
  if (course?.id && course?.content) {
    try {
      const topicResult = await createTopicsForCourse(course.id, course.content);
      logger.info(`[Course] Successfully created ${topicResult.count} topics for course ${course.id}`);

      // Add metadata to course about topics status
      if (topicResult.count === 0) {
        logger.warn(`[Course] No topics were created for course ${course.id} - content may be malformed`);
      }
    } catch (error) {
      logger.error('[Course] Failed to create topics:', error);
      // Don't fail the course creation, but log the error
      // The frontend can retry fetching topics separately

      // Mark the course with a flag indicating topics need to be regenerated
      try {
        await prisma.course.update({
          where: { id: course.id },
          data: {
            metadata: {
              ...stripStrayMetadataKeys(course.metadata as Record<string, unknown>),
              topicsGenerationFailed: true,
              topicsGenerationError: error instanceof Error ? error.message : String(error),
            } as any,
          }
        });
      } catch (metadataError) {
        logger.error('[Course] Failed to update course metadata for topics error:', metadataError);
      }
    }
  } else {
    logger.warn(`[Course] Skipping topic creation - course ID or content missing`);
  }

  // Send push notification for course generation (fire and forget)
  if (user?.id && course?.id && course?.title) {
    notifyCourseGenerated(user.id, course.id, course.title).catch((error) => {
      logger.error('[Course] Failed to send course notification:', error);
    });
    // Record the learning event for engine personalization (fire-and-forget).
    recordEvent({
      userId: user.id,
      eventType: ActivityEventType.COURSE_CREATED,
      entityId: course.id,
      entityType: "course",
      metadata: { title: course.title, mainTopic: course.mainTopic },
    }).catch((error) => logger.warn('[Course] activity event failed:', error));

    // Non-blocking founder Telegram alert
    notifyTelegramActivity('course_created', user.id, course.title).catch(() => {});
  }

  res.status(201).json({ success: true, course, message: "Course created successfully" });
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

  const updatedCourse = await executeWithRetry(() =>
    prisma.course.update({
      where: { id },
      data: { ...data, videoId: data.videoId ?? null, updatedAt: new Date() },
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

/** POST /courses/:id/complete — mark course as complete + create certificate */
export const completeCourse = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string; name?: string };
  const { id } = req.params;

  const course = await prisma.course.findUnique({ where: { id } });
  if (!course) return res.status(404).json({ success: false, message: "Course not found" });
  if (course.userEmail !== user.email) return res.status(403).json({ success: false, message: "Unauthorized" });

  // Mark course as complete if not already
  if (!course.completed) {
    await prisma.course.update({
      where: { id },
      data: { completed: true, progress: 100 },
    });
  }

  // Ensure certificate and assignment are generated
  const certificate = await ensureCourseCompletionEvents(id, user, course);

  res.json({
    success: true,
    message: "Course completed successfully",
    certificateId: certificate.id,
    verifyUrl: `/certificates/verify?id=${certificate.certificateUUID || certificate.id}`,
  });
};

/**
 * Ensures that a certificate and an assignment exist for a completed course.
 * This is called from both completeCourse and completeSubtopic.
 */
const ensureCourseCompletionEvents = async (
  id: string,
  user: { id: string; email: string; name?: string },
  course: any
) => {
  // 1. Ensure certificate exists
  let certificate = await prisma.certificate.findFirst({
    where: { courseId: id, userId: user.id },
  });

  if (!certificate) {
    const certificateUUID = `LR-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 10).toUpperCase()}`;
    const courseName = course.originalCourseName || course.mainTopic || course.title;
    const userName = user.name || user.email.split("@")[0];

    certificate = await prisma.certificate.create({
      data: {
        certificateUUID,
        userId: user.id,
        userName,
        userEmail: user.email,
        courseId: id,
        courseName,
        courseSubject: course.mainTopic || "N/A",
        subtopicName: course.mainTopic || "N/A",
        issueDate: new Date(),
        emailSent: false,
      },
    });
    logger.info(`Certificate created for completed course ${id}`);
  }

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

  return certificate;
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

    // Create certificate if missing
    const existingCert = await prisma.certificate.findFirst({
      where: { courseId: course.id, userId: user.id },
    });
    if (!existingCert) {
      await prisma.certificate.create({
        data: {
          certificateUUID: `LR-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 10).toUpperCase()}`,
          userId: user.id,
          userName: user.email.split("@")[0],
          userEmail: user.email,
          courseId: course.id,
          courseName: course.mainTopic || course.title,
          courseSubject: course.mainTopic || "N/A",
          issueDate: new Date(),
          emailSent: false,
        },
      });
    }
    fixedCourses.push(course);
  }

  res.json({ success: true, fixedCount: fixedCourses.length, fixedCourses });
};

/** GET /courses/public/:publicId — get a public course (no auth) */
export const getPublicCourse = async (req: Request, res: Response) => {
  const { publicId } = req.params;

  const course = await prisma.course.findFirst({
    where: { publicId, isPublic: true },
    select: {
      id: true, title: true, description: true, mainTopic: true, subtopic: true,
      content: true, contentType: true, difficulty: true, selectedSubtopics: true,
      progress: true, completed: true, publicId: true, createdAt: true,
      userId: true, courseIdentifier: true, originalCourseName: true, videoId: true,
    },
  });

  if (!course) return res.status(404).json({ success: false, message: "Course not found" });

  // Get author info
  let author = null;
  if (course.userId) {
    const user = await prisma.user.findUnique({
      where: { id: course.userId as string },
      select: { name: true, image: true },
    });
    author = user;
  }

  res.json({ success: true, course, author });
};

/** GET /courses/share/:publicId — get shared course with topics */
export const getSharedCourse = async (req: Request, res: Response) => {
  const { publicId } = req.params;
  const topicId = req.query.topicId as string | undefined;

  const course = await prisma.course.findFirst({ where: { publicId, isPublic: true } });
  if (!course) return res.status(404).json({ success: false, message: "Course not found or not public" });

  // Compute lesson topics from the course content JSON (the mobile app's data
  // model: one Course row whose content holds sections/subtopics). The legacy
  // courseIdentifier-sibling lookup returned [] for these courses, and the
  // share page requires topics[0]/currentTopic — its absence crashed the page
  // into the error boundary.
  const contentTopics: Array<{ id: string; title: string; theory: string; youtube: string | null }> = [];
  try {
    const parsed = JSON.parse(course.content || "{}");
    const sections = Array.isArray(parsed?.sections) ? parsed.sections : [];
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
      const computed = contentTopics[Number(computedMatch[1])] ?? contentTopics[Number(computedMatch[2])];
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
          content: JSON.stringify({ theory: t.theory, videoId: t.youtube || undefined }),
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
      content: currentTopic.content,
      contentType: currentTopic.contentType,
      difficulty: currentTopic.difficulty,
      videoId: currentTopic.videoId,
      viewCount: currentTopic.viewCount || 0,
    },
    currentTopic: topicsPayload.find((t) => t.isCurrent) || topicsPayload[0] || null,
    topics: topicsPayload,
    shareUrl: `${appUrl}/course/share/${publicId}`,
    originalCourseName: course.originalCourseName || course.mainTopic,
  });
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

/** POST /certificates/claim — claim (generate + email) a course certificate */
export const claimCertificate = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string; name?: string };
  const { courseId, subtopicName } = CertificateClaimSchema.parse(req.body);

  const course = await prisma.course.findUnique({
    where: { id: courseId },
    select: { id: true, title: true, mainTopic: true, originalCourseName: true, isPublic: true, publicId: true, userEmail: true },
  });
  if (!course) return res.status(404).json({ success: false, message: "Course not found" });

  // Allow if public OR owned by user
  if ((!course.isPublic || !course.publicId) && course.userEmail !== user.email) {
    return res.status(403).json({ success: false, message: "Certificate not available for this course" });
  }

  const dbUser = await prisma.user.findUnique({
    where: { email: user.email },
    select: { id: true, email: true, name: true },
  });
  if (!dbUser) return res.status(404).json({ success: false, message: "User not found" });

  // Check for existing certificate
  const existing = await prisma.certificate.findFirst({
    where: { courseId: course.id, userId: dbUser.id },
  });

  if (existing) {
    // Resend email for existing certificate
    const courseName = course.originalCourseName || course.mainTopic || course.title;
    void sendEmail({
      to: dbUser.email,
      from: "Peter from Learnrithm AI <noreply@learnrithm.com>",
      subject: `Your certificate for ${courseName}`,
      html: `<p>Hi ${dbUser.name || dbUser.email.split("@")[0]},</p><p>Your certificate for <strong>${courseName}</strong> is ready. Visit <a href="https://learnrithm.com/certificates/verify?id=${existing.certificateUUID || existing.id}">this link</a> to view and download it.</p>`,
    }).catch(() => { });

    const verifyId = existing.certificateUUID || existing.id;
    return res.json({
      success: true,
      message: "Certificate resent successfully",
      verifyUrl: `/certificates/verify?id=${verifyId}`,
      certificateId: existing.id,
    });
  }

  // Create new certificate
  const certificateUUID = `LR-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 10).toUpperCase()}`;
  const courseName = course.originalCourseName || course.mainTopic || course.title;
  const userName = user.name || user.email.split("@")[0];

  const certificate = await prisma.certificate.create({
    data: {
      certificateUUID,
      userId: dbUser.id,
      userName,
      userEmail: dbUser.email,
      courseId: course.id,
      courseName,
      courseSubject: course.mainTopic || "N/A",
      subtopicName: subtopicName || course.mainTopic || "N/A",
      issueDate: new Date(),
      emailSent: false,
    },
  });

  // Send email (fire-and-forget)
  sendEmail({
    to: dbUser.email,
    from: "Peter from Learnrithm AI <noreply@learnrithm.com>",
    subject: `Your certificate for ${courseName}`,
    html: `<p>Hi ${userName},</p><p>Congratulations! Your certificate for <strong>${courseName}</strong> is ready. Visit <a href="https://learnrithm.com/certificates/verify?id=${certificateUUID}">this link</a> to view and download it.</p>`,
  })
    .then(() => prisma.certificate.update({ where: { id: certificate.id }, data: { emailSent: true } }).catch(() => { }))
    .catch(() => { });

  res.json({
    success: true,
    message: "Certificate generated and sent",
    verifyUrl: `/certificates/verify?id=${certificateUUID}`,
    certificateId: certificate.id,
  });
};

/** GET /certificates/verify — public certificate verification */
export const verifyCertificate = async (req: Request, res: Response) => {
  const id = req.query.id as string;
  if (!id) return res.status(400).json({ success: false, message: "Certificate ID is required" });

  const isValidObjectId = /^[0-9a-fA-F]{24}$/.test(id);

  const certificate = isValidObjectId
    ? await prisma.certificate.findFirst({ where: { OR: [{ id }, { certificateUUID: id }] } })
    : await prisma.certificate.findFirst({ where: { certificateUUID: id } });

  if (!certificate) return res.status(404).json({ success: false, message: "Certificate not found" });

  // Backfill userName/userEmail if missing
  let userName = certificate.userName;
  let userEmail = certificate.userEmail;
  if (!userName || !userEmail) {
    const user = await prisma.user.findUnique({
      where: { id: certificate.userId },
      select: { name: true, email: true },
    });
    if (user) {
      userName = userName || user.name;
      userEmail = userEmail || user.email;
      prisma.certificate.update({
        where: { id: certificate.id },
        data: { userName, userEmail },
      }).catch(() => { });
    }
  }

  res.json({
    success: true,
    certificate: {
      id: certificate.certificateUUID || certificate.id,
      issueDate: certificate.issueDate,
      courseName: certificate.courseName,
      courseSubject: certificate.courseSubject,
      subtopicName: certificate.subtopicName,
    },
    user: { name: userName || "Student", email: userEmail || "Not available" },
    course: { subject: certificate.courseSubject, title: certificate.courseName },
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
