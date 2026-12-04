/**
 * Saving a course for a learner: the one path every client uses. The mobile
 * app reaches it through POST /api/v2/course (course-controller createCourse)
 * and the MCP connector's create_course calls it directly, so both get the
 * same upsert, lesson Topic records, notification, activity event and
 * founder alert. Extracted from course-controller without behaviour changes.
 */
import type { Course } from "@prisma/client";
import { z } from "zod";
import prisma from "@/config/db/prisma";
import logger from "@/utils/chalkLogger";
import { recordEvent } from "@/services/activityService";
import { ActivityEventType } from "@/notifications/constants";
import { createTopicsForCourse } from "@/services/course/topicCreationService";
import { notifyCourseGenerated } from "@/services/oneSignalService";
import { notifyTelegramActivity } from "@/services/telegramActivityNotifier";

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

export const CreateCourseSchema = z.object({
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

export type CreateCourseInput = z.infer<typeof CreateCourseSchema>;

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
export const COURSE_METADATA_KEYS: ReadonlySet<string> = new Set([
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

/** Metadata carried keys the CourseMetadata composite rejects (400 at the HTTP layer). */
export class InvalidCourseMetadataError extends Error {
  readonly unknownKeys: string[];
  constructor(unknownKeys: string[]) {
    super(
      `Invalid course metadata key(s): ${unknownKeys.join(", ")}. Allowed keys: ${[...COURSE_METADATA_KEYS].sort().join(", ")}.`,
    );
    this.name = "InvalidCourseMetadataError";
    this.unknownKeys = unknownKeys;
  }
}

/**
 * Create the learner's course, or update their existing one with the same
 * mainTopic + subtopic (progress and completion are kept). New courses get
 * their lesson Topic records before this returns.
 */
export async function saveCourseForUser(
  user: { id: string; email: string },
  data: CreateCourseInput,
): Promise<{ course: Course; created: boolean }> {
  // Hardening: metadata goes into the STRICT CourseMetadata composite — an
  // unknown key used to 500 the whole create. Reject extras with a clear
  // message instead of letting Prisma blow up.
  const { metadata: clientMetadata, unknownKeys } = pickKnownMetadataKeys(data.metadata);
  if (unknownKeys.length > 0) throw new InvalidCourseMetadataError(unknownKeys);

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
    return { course: updatedCourse, created: false };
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


  return { course, created: true };
}
