/**
 * Personalized courses recommended after a quiz (QuizCourseRecommendation).
 *
 * Previously each caller ran runCourseGeneration() and, in `.then`, marked the
 * recommendation "completed" with `job.result.courseId`. That never worked:
 *  - runCourseGeneration never rejects (it fails the job instead), so a failed
 *    generation was recorded as "completed";
 *  - the generation result is not a saved course and has no courseId, so the
 *    recommendation never pointed at a course;
 *  - a restart/hang left the record "generating" forever, and the dedup check
 *    then blocked every new attempt for that topic, so the web summary polled
 *    {"status":"generating","course":null} indefinitely.
 * Now the course is generated with the shared job runner (stall watchdog),
 * SAVED to the learner's library, and the record is always finished as
 * completed (with courseId) or failed (with errorMessage). Records still
 * "generating" after STALE_RECOMMENDATION_MS are expired to failed.
 */
import prisma from "@/config/db/prisma";
import jobManager from "@/services/jobs/jobManager";
import { startCourseGenerationJob } from "@/services/course/courseGenerationJobs";
import { buildCourseFromGeneration } from "@/services/course/generatedCourse";
import { saveCourseForUser } from "@/services/course/courseCreationService";
import logger from "@/utils/chalkLogger";

export const STALE_RECOMMENDATION_MS = 10 * 60 * 1000;
export const STALE_RECOMMENDATION_ERROR =
  "Course generation did not finish. Please try again.";

const IN_FLIGHT = ["pending", "generating"];

/** True when an in-flight recommendation started too long ago to still be running. */
export function isRecommendationStale(
  rec: { status: string; generationStarted?: Date | null; createdAt?: Date | null },
  nowMs: number = Date.now(),
): boolean {
  if (!IN_FLIGHT.includes(rec.status)) return false;
  const started = rec.generationStarted ?? rec.createdAt;
  if (!started) return true;
  return nowMs - new Date(started).getTime() > STALE_RECOMMENDATION_MS;
}

/** Mark this user's stale in-flight recommendations (optionally for one topic) as failed. */
export async function expireStaleRecommendations(userId: string, quizTopic?: string): Promise<number> {
  const cutoff = new Date(Date.now() - STALE_RECOMMENDATION_MS);
  const res = await prisma.quizCourseRecommendation.updateMany({
    where: {
      userId,
      ...(quizTopic !== undefined ? { quizTopic } : {}),
      status: { in: IN_FLIGHT },
      generationStarted: { lt: cutoff },
    },
    data: {
      status: "failed",
      errorMessage: STALE_RECOMMENDATION_ERROR,
      generationCompleted: new Date(),
      updatedAt: new Date(),
    },
  });
  return res.count;
}

async function finishRecommendation(
  recommendationId: string,
  data: { status: "completed"; courseId: string } | { status: "failed"; errorMessage: string },
): Promise<void> {
  const now = new Date();
  await prisma.quizCourseRecommendation.update({
    where: { id: recommendationId },
    data: { ...data, generationCompleted: now, updatedAt: now },
  });
}

export interface RecommendationCourseRequest {
  recommendationId: string;
  user: { id: string; email: string };
  topic: string;
  subtopic: string;
  educationLevel: string;
  /** Log tag, e.g. "PersonalizedCourse". */
  tag: string;
}

/**
 * Generate + save the course in the background and always finish the
 * recommendation record. The returned promise settles (never rejects) when done.
 */
export function startRecommendationCourse(req: RecommendationCourseRequest): Promise<void> {
  const { recommendationId, user, topic, subtopic, educationLevel, tag } = req;
  const { jobId, finished } = startCourseGenerationJob(user.id, {
    course: topic,
    subtopic,
    educationLevel,
  });

  return finished
    .then(async () => {
      const job = jobManager.getJob(jobId);
      if (!job || job.status !== "completed") {
        await finishRecommendation(recommendationId, {
          status: "failed",
          errorMessage: (job?.error || "Course generation failed").slice(0, 500),
        });
        return;
      }
      const payload = buildCourseFromGeneration(job.result, {
        title: topic,
        mainTopic: topic,
        difficulty: "Intermediate",
        educationLevel,
        focus: null,
        source: "quiz-recommendation",
      });
      const { course } = await saveCourseForUser(user, payload);
      await finishRecommendation(recommendationId, { status: "completed", courseId: course.id });
    })
    .catch(async (err) => {
      logger.error(tag, `Generation failed for ${recommendationId}: ${err instanceof Error ? err.message : String(err)}`);
      await finishRecommendation(recommendationId, {
        status: "failed",
        errorMessage: (err instanceof Error ? err.message : String(err)).slice(0, 500),
      }).catch(() => { });
    });
}
