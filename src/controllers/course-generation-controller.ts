  /**
 * Course Generation Controller
 *
 * Handles async course generation via the job system.
 * - POST /ai/generate-course — start a generation job
 * - GET  /ai/jobs/:jobId     — poll job status / progress
 * - DELETE /ai/jobs/:jobId   — cancel a running job
 */

import { Request, Response } from "express";
import jobManager, { Job } from "../services/jobs/jobManager";
import { runCourseGeneration } from "../services/course/courseGenerationService";
import logger from "../utils/chalkLogger";
import { canGenerateCourse, incrementCourseCount } from "@/utils/usageUtils";

// ---------------------------------------------------------------------------
// Helper
// ---------------------------------------------------------------------------

function getUserId(req: Request): string {
  const user = req.user as { id?: string } | undefined;
  return user?.id || "anonymous";
}

/**
 * A job is stalled when it has not reported progress for `timeoutMs`.
 * Exported for tests — this is the BUG-013/004 watchdog decision.
 */
export function isJobStale(job: Pick<Job, "updatedAt">, nowMs: number, timeoutMs: number): boolean {
  return nowMs - new Date(job.updatedAt).getTime() > timeoutMs;
}

// ---------------------------------------------------------------------------
// POST /ai/generate-course — start job
// ---------------------------------------------------------------------------

export const startCourseGeneration = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const userId = getUserId(req);

  // Check if user can generate a course (server-side enforcement)
  const courseCheck = await canGenerateCourse(userId);
  if (!courseCheck.canGenerate) {
    res.status(403).json({
      error: courseCheck.reason,
      requiresUpgrade: true,
      remainingQuota: courseCheck.remainingQuota,
    });
    return;
  }

  const {
    course,
    subtopic,
    educationLevel,
    language,
    selectedLevel,
    topicCount,
    documentContent,
    learningMaterials,
    country,
    school,
    curriculum,
    selectedTopics,
  } = req.body;

  // Validate required fields
  const isDocumentBased = !!(documentContent && documentContent.length > 100);

  if (!isDocumentBased && (!course || !subtopic)) {
    res.status(400).json({
      error: "course and subtopic are required (or provide documentContent)",
    });
    return;
  }

  if (!educationLevel) {
    res.status(400).json({ error: "educationLevel is required" });
    return;
  }

  // Create job
  const jobId = jobManager.createJob(userId, "course-generation");

  // NOTE: the free-tier course quota is NO LONGER incremented here. It is
  // incremented when the job COMPLETES (courseGenerationService), so failed
  // generations stop burning the free 5-course allowance — one of the ways
  // BUG-013 stranded free users at "Free tier limit reached".

  // Start generation in background (don't await)
  runCourseGeneration(jobId, userId, {
    course: course || "Document Course",
    subtopic: subtopic || educationLevel,
    educationLevel,
    language,
    selectedLevel,
    topicCount: topicCount ? parseInt(String(topicCount), 10) : 4,
    documentContent,
    learningMaterials,
    country,
    school,
    curriculum,
    selectedTopics,
  }).catch((err) => {
    logger.error(
      "CourseGeneration",
      `Unhandled error in job ${jobId}: ${err}`,
    );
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
      jobManager.failJob(
        jobId,
        "Generation stalled — no progress for 5 minutes. Please try again.",
      );
      if (watchdog) clearInterval(watchdog);
    }
  }, 30_000);

  // Never keep the process alive just for the watchdog
  watchdog.unref?.();

  // Return jobId immediately
  res.status(202).json({
    success: true,
    jobId,
    message: "Course generation started. Poll /ai/jobs/:jobId for progress.",
  });
};

// ---------------------------------------------------------------------------
// GET /ai/jobs/:jobId — poll status
// ---------------------------------------------------------------------------

export const getJobStatus = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const { jobId } = req.params;
  const userId = getUserId(req);

  logger.info("JobManager", `Job status requested: ${jobId} by user ${userId.substring(0, 8)}...`);

  const job = jobManager.getJob(jobId, userId);

  if (!job) {
    logger.warn("JobManager", `Job not found: ${jobId} for user ${userId.substring(0, 8)}...`);
    res.status(404).json({ error: "Job not found" });
    return;
  }

  const responseData = {
    jobId: job.jobId,
    status: job.status,
    progress: job.progress,
    result: job.status === "completed" ? job.result : undefined,
    error: job.status === "failed" ? job.error : undefined,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  };

  logger.debug("JobManager", `Job ${jobId} status: ${job.status}, progress: ${job.progress.percentage}%`);
  res.json(responseData);
};

// ---------------------------------------------------------------------------
// GET /ai/jobs/:jobId/result — fetch a completed job's result
//
// Compatibility endpoint: the mobile client (expo AIGenerationProgress.tsx)
// fetches the course from this path when the status payload carries no result.
// It previously 404'd, turning a finished generation into a client-side error.
// ---------------------------------------------------------------------------

export const getJobResult = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const { jobId } = req.params;
  const userId = getUserId(req);

  const job = jobManager.getJob(jobId, userId);

  if (!job) {
    res.status(404).json({ error: "Job not found" });
    return;
  }

  if (job.status !== "completed") {
    res.status(409).json({
      error: `Job is not completed (status: ${job.status})`,
      status: job.status,
      progress: job.progress,
    });
    return;
  }

  res.json({ jobId: job.jobId, status: job.status, result: job.result });
};

// ---------------------------------------------------------------------------
// DELETE /ai/jobs/:jobId — cancel job
// ---------------------------------------------------------------------------

export const cancelJob = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const { jobId } = req.params;
  const userId = getUserId(req);

  const cancelled = jobManager.cancelJob(jobId, userId);

  if (!cancelled) {
    res.status(404).json({ error: "Job not found or already completed" });
    return;
  }

  res.json({ success: true, message: "Job cancelled" });
};
