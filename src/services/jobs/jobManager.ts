/**
 * Job Manager
 *
 * Simple in-memory job tracker for long-running tasks (course generation, etc.).
 * Stores job state with progress updates for frontend polling.
 * Jobs auto-expire after 10 minutes to prevent memory leaks.
 */

import logger from "../../utils/chalkLogger";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface JobProgress {
  step: number;
  totalSteps: number;
  currentStepName: string;
  percentage: number;
}

export interface Job {
  jobId: string;
  userId: string;
  type: string;
  status: "pending" | "processing" | "completed" | "failed";
  progress: JobProgress;
  result?: unknown;
  error?: string;
  /** Background handler jobs: the HTTP status + body the sync endpoint would have returned. */
  errorDetails?: { httpStatus: number; body: unknown };
  createdAt: Date;
  updatedAt: Date;
}

// ---------------------------------------------------------------------------
// Job Manager
// ---------------------------------------------------------------------------

const JOB_EXPIRY_MS = 10 * 60 * 1000; // 10 minutes
const JOB_TIMEOUT_MS = 5 * 60 * 1000; // 5-minute execution timeout

export type JobPersistListener = (job: Job) => void;

class JobManager {
  private jobs: Map<string, Job> = new Map();
  private cleanupInterval: ReturnType<typeof setInterval>;
  private persistListener: JobPersistListener | null = null;

  /**
   * Register a listener that receives a copy of a job every time it changes
   * (jobStore.ts writes it to MongoDB so polls survive a container restart).
   */
  setPersistListener(listener: JobPersistListener | null): void {
    this.persistListener = listener;
  }

  private persist(jobId: string): void {
    const job = this.jobs.get(jobId);
    if (!job || !this.persistListener) return;
    try {
      this.persistListener({ ...job, progress: { ...job.progress } });
    } catch (err) {
      logger.error("JobManager", `Persist listener threw for ${jobId}: ${err}`);
    }
  }

  constructor() {
    // Clean up expired jobs every 2 minutes
    this.cleanupInterval = setInterval(() => this.cleanup(), 2 * 60 * 1000);
  }

  /**
   * Create a new job and return its ID.
   */
  createJob(userId: string, type: string): string {
    const jobId = this.generateId();
    const now = new Date();

    this.jobs.set(jobId, {
      jobId,
      userId,
      type,
      status: "pending",
      progress: {
        step: 0,
        totalSteps: 1,
        currentStepName: "Initializing",
        percentage: 0,
      },
      createdAt: now,
      updatedAt: now,
    });

    this.persist(jobId);
    logger.info("JobManager", `Created job ${jobId} (${type}) for user ${userId.substring(0, 8)}...`);
    return jobId;
  }

  /**
   * Get job by ID. Returns null if not found or if user doesn't own it.
   */
  getJob(jobId: string, userId?: string): Job | null {
    const job = this.jobs.get(jobId);
    if (!job) return null;

    // If userId provided, enforce ownership
    if (userId && job.userId !== userId) return null;

    return { ...job }; // Return copy
  }

  /**
   * Update job progress.
   */
  updateProgress(
    jobId: string,
    progress: Partial<JobProgress>,
  ): void {
    const job = this.jobs.get(jobId);
    if (!job) return;

    job.progress = { ...job.progress, ...progress };
    job.status = "processing";
    job.updatedAt = new Date();
    this.persist(jobId);
  }

  /**
   * Mark job as completed with result data.
   */
  completeJob(jobId: string, result: unknown): void {
    const job = this.jobs.get(jobId);
    if (!job) return;

    job.status = "completed";
    job.result = result;
    job.progress.percentage = 100;
    job.progress.currentStepName = "Complete";
    job.updatedAt = new Date();
    this.persist(jobId);

    logger.success("JobManager", `Job ${jobId} completed`);
  }

  /**
   * Mark job as failed with error message.
   */
  failJob(jobId: string, error: string, errorDetails?: Job["errorDetails"]): void {
    const job = this.jobs.get(jobId);
    if (!job) return;

    job.status = "failed";
    job.error = error;
    if (errorDetails) job.errorDetails = errorDetails;
    job.progress.currentStepName = "Failed";
    job.updatedAt = new Date();
    this.persist(jobId);

    logger.error("JobManager", `Job ${jobId} failed: ${error}`);
  }

  /**
   * Cancel a job (user-initiated).
   */
  cancelJob(jobId: string, userId: string): boolean {
    const job = this.jobs.get(jobId);
    if (!job || job.userId !== userId) return false;

    if (job.status === "completed" || job.status === "failed") return false;

    job.status = "failed";
    job.error = "Cancelled by user";
    job.progress.currentStepName = "Cancelled";
    job.updatedAt = new Date();
    this.persist(jobId);

    logger.info("JobManager", `Job ${jobId} cancelled by user`);
    return true;
  }

  /**
   * Get the execution timeout for jobs.
   */
  getTimeoutMs(): number {
    return JOB_TIMEOUT_MS;
  }

  /**
   * Remove expired jobs.
   */
  private cleanup(): void {
    const now = Date.now();
    let removed = 0;

    for (const [jobId, job] of this.jobs.entries()) {
      const age = now - job.createdAt.getTime();

      // Remove expired jobs
      if (age > JOB_EXPIRY_MS) {
        this.jobs.delete(jobId);
        removed++;
        continue;
      }

      // Timeout processing jobs that exceeded the limit
      if (
        job.status === "processing" &&
        now - job.updatedAt.getTime() > JOB_TIMEOUT_MS
      ) {
        job.status = "failed";
        job.error = "Job timed out after 5 minutes";
        job.progress.currentStepName = "Timed out";
        job.updatedAt = new Date();
        this.persist(jobId);
        removed++;
      }
    }

    if (removed > 0) {
      logger.debug("JobManager", `Cleaned up ${removed} job(s)`);
    }
  }

  /**
   * Generate a simple unique ID.
   */
  private generateId(): string {
    return `job_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
  }
}

export default new JobManager();
