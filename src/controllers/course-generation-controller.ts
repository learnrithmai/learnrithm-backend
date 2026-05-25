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

  // Increment course count (atomic operation)
  try {
    await incrementCourseCount(userId);
  } catch (error) {
    logger.error("Failed to increment course count:", error);
    // Don't fail the job if increment fails, but log it
  }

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

  // Timeout safety net
  setTimeout(() => {
    const job = jobManager.getJob(jobId);
    if (job && job.status === "processing") {
      jobManager.failJob(jobId, "Job timed out after 5 minutes");
    }
  }, jobManager.getTimeoutMs());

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
