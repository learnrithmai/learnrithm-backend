/**
 * Starting a course-generation job: the same pipeline (runCourseGeneration)
 * and stall watchdog for every caller — POST /ai/generate-course (mobile) and
 * the MCP connector's create_course. Moved out of course-generation-controller
 * without behaviour changes.
 */
import jobManager, { type Job } from "@/services/jobs/jobManager";
import { runCourseGeneration, type CourseGenerationInput } from "@/services/course/courseGenerationService";
import logger from "@/utils/chalkLogger";
import { installJobPersistence } from "@/services/jobs/jobStore";

// Mirror job state to MongoDB so polls survive a container restart.
installJobPersistence();

/**
 * A job is stalled when it has not reported progress for `timeoutMs`.
 * This is the BUG-013/004 watchdog decision.
 */
export function isJobStale(job: Pick<Job, "updatedAt">, nowMs: number, timeoutMs: number): boolean {
  return nowMs - new Date(job.updatedAt).getTime() > timeoutMs;
}

/**
 * Create the job and run generation in the background. `finished` settles
 * once the pipeline has completed or failed the job (it never rejects); read
 * the outcome with jobManager.getJob(jobId).
 *
 * The free-tier course quota is NOT incremented here: the pipeline does it
 * when the job completes, so failed generations don't burn the allowance.
 */
export function startCourseGenerationJob(
  userId: string,
  input: CourseGenerationInput,
): { jobId: string; finished: Promise<void> } {
  const jobId = jobManager.createJob(userId, "course-generation");

  const finished = runCourseGeneration(jobId, userId, input).catch((err) => {
    logger.error("CourseGeneration", `Unhandled error in job ${jobId}: ${err}`);
    jobManager.failJob(jobId, "Internal error during generation");
  });

  // Timeout safety net — STALENESS-based, not absolute. The old check failed
  // any job still "processing" 5 minutes after start, which killed large-but-
  // healthy generations that were still making progress (BUG-013/004). Now a
  // job only fails if it has not reported progress for 5 minutes (a real
  // hang). Every pipeline stage calls jobManager.updateProgress, which bumps
  // updatedAt, so healthy runs are never killed; a wedged run still fails
  // cleanly instead of hanging forever.
  let watchdog: ReturnType<typeof setInterval> | null = setInterval(() => {
    const job = jobManager.getJob(jobId);
    if (!job) {
      if (watchdog) clearInterval(watchdog);
      return;
    }
    if (job.status !== "processing" && job.status !== "pending") {
      if (watchdog) clearInterval(watchdog);
      return;
    }
    if (isJobStale(job, Date.now(), jobManager.getTimeoutMs())) {
      logger.error(
        "CourseGeneration",
        `Job ${jobId} stalled: no progress for ${Math.round(jobManager.getTimeoutMs() / 60000)} minutes — failing`,
      );
      jobManager.failJob(jobId, "Generation stalled — no progress for 5 minutes. Please try again.");
      if (watchdog) clearInterval(watchdog);
      watchdog = null;
    }
  }, 30_000);

  // Never keep the process alive just for the watchdog
  watchdog.unref?.();

  return { jobId, finished };
}
