  /**
 * Course Generation Controller
 *
 * Handles async course generation via the job system.
 * - POST /ai/generate-course — start a generation job
 * - GET  /ai/jobs/:jobId     — poll job status / progress
 * - DELETE /ai/jobs/:jobId   — cancel a running job
 */

import { Request, Response } from "express";
import jobManager from "../services/jobs/jobManager";
import logger from "../utils/chalkLogger";
import { canGenerateCourse } from "@/utils/usageUtils";
import { startCourseGenerationJob } from "@/services/course/courseGenerationJobs";
import { getJobAnywhere, cancelPersistedJob } from "@/services/jobs/jobStore";
import { markJobPolled } from "@/services/jobs/backgroundJobs";
import { markUserPolled } from "@/services/jobs/pollPresence";

export { isJobStale } from "@/services/course/courseGenerationJobs";

// ---------------------------------------------------------------------------
// Helper
// ---------------------------------------------------------------------------

function getUserId(req: Request): string {
  const user = req.user as { id?: string } | undefined;
  return user?.id || "anonymous";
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

  // Start generation in background (same pipeline + stall watchdog as the
  // MCP connector's create_course). The free-tier course quota is incremented
  // when the job COMPLETES, so failed generations don't burn the allowance.
  const { jobId } = startCourseGenerationJob(userId, {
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
  });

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

  const job = await getJobAnywhere(jobId, userId);

  if (!job) {
    logger.warn("JobManager", `Job not found: ${jobId} for user ${userId.substring(0, 8)}...`);
    res.status(404).json({ error: "Job not found" });
    return;
  }

  // The app is on screen polling — background jobs skip the completion push.
  markJobPolled(jobId);
  markUserPolled(userId);

  const responseData = {
    jobId: job.jobId,
    status: job.status,
    progress: job.progress,
    result: job.status === "completed" ? job.result : undefined,
    error: job.status === "failed" ? job.error : undefined,
    errorDetails: job.status === "failed" ? job.errorDetails : undefined,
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

  const job = await getJobAnywhere(jobId, userId);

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

  const cancelled =
    jobManager.cancelJob(jobId, userId) ||
    (!jobManager.getJob(jobId, userId) && (await cancelPersistedJob(jobId, userId)));

  if (!cancelled) {
    res.status(404).json({ error: "Job not found or already completed" });
    return;
  }

  res.json({ success: true, message: "Job cancelled" });
};
