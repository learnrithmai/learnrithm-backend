/**
 * Durable copy of JobManager state.
 *
 * JobManager keeps jobs in memory, so a container restart (Cloudflare
 * Containers restarts the backend on every version rollout) used to turn an
 * in-flight course generation into GET /ai/jobs/:id → 404 "Job not found",
 * even when the old container went on to finish the job (and consume the
 * user's course quota). Every job change is now mirrored to the MongoDB
 * collection `generation_jobs` (raw commands, no Prisma model), and a poll that
 * misses memory reads it from there:
 *  - completed / failed jobs are served exactly as before;
 *  - a pending/processing job with no progress for INTERRUPTED_AFTER_MS is
 *    reported as failed ("interrupted"), so the client stops and can retry.
 */
import prisma from "@/config/db/prisma";
import jobManager, { type Job } from "@/services/jobs/jobManager";
import logger from "@/utils/chalkLogger";
import { onJobChanged } from "@/services/notifications/liveActivityUpdater";

export const JOB_COLLECTION = "generation_jobs";
/** A persisted in-flight job with no progress for this long is treated as lost. */
export const INTERRUPTED_AFTER_MS = 3 * 60 * 1000;
/** Persisted jobs are deleted after a day. */
const RETENTION_MS = 24 * 60 * 60 * 1000;
export const INTERRUPTED_ERROR =
  "Course generation was interrupted by a server update. Please try again.";

interface PersistedJob {
  _id: string;
  userId: string;
  type: string;
  status: Job["status"];
  progress: Job["progress"];
  result?: unknown;
  error?: string | null;
  errorDetails?: Job["errorDetails"] | null;
  createdAtMs: number;
  updatedAtMs: number;
}

type RunCommand = (cmd: Record<string, unknown>) => Promise<unknown>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let runCommand: RunCommand = (cmd) => (prisma as any).$runCommandRaw(cmd);

/** Test hook. */
export function __setRunCommandForTests(fn: RunCommand): void {
  runCommand = fn;
}

// Serialize writes per job so an older progress write never lands after the final state.
const writeChains = new Map<string, Promise<void>>();

export function persistJob(job: Job): Promise<void> {
  const doc: Omit<PersistedJob, "_id"> = {
    userId: job.userId,
    type: job.type,
    status: job.status,
    progress: job.progress,
    result: job.status === "completed" ? (job.result ?? null) : null,
    error: job.error ?? null,
    errorDetails: job.status === "failed" ? (job.errorDetails ?? null) : null,
    createdAtMs: new Date(job.createdAt).getTime(),
    updatedAtMs: new Date(job.updatedAt).getTime(),
  };
  const prev = writeChains.get(job.jobId) ?? Promise.resolve();
  const next = prev
    .then(async () => {
      await runCommand({
        update: JOB_COLLECTION,
        updates: [{ q: { _id: job.jobId }, u: { $set: doc }, upsert: true }],
      });
    })
    .catch((err) => {
      logger.error("JobStore", `Failed to persist job ${job.jobId}: ${err instanceof Error ? err.message : String(err)}`);
    })
    .finally(() => {
      if (writeChains.get(job.jobId) === next) writeChains.delete(job.jobId);
    });
  writeChains.set(job.jobId, next);
  return next;
}

function toJob(doc: PersistedJob): Job {
  return {
    jobId: doc._id,
    userId: doc.userId,
    type: doc.type,
    status: doc.status,
    progress: doc.progress,
    result: doc.result ?? undefined,
    error: doc.error ?? undefined,
    errorDetails: doc.errorDetails ?? undefined,
    createdAt: new Date(doc.createdAtMs),
    updatedAt: new Date(doc.updatedAtMs),
  };
}

/**
 * Resolve a persisted job's state as seen by an instance that is NOT running
 * it: an in-flight job that stopped reporting progress is reported failed.
 */
export function resolvePersistedJob(job: Job, nowMs: number): Job {
  if ((job.status === "pending" || job.status === "processing") &&
      nowMs - job.updatedAt.getTime() > INTERRUPTED_AFTER_MS) {
    return {
      ...job,
      status: "failed",
      error: INTERRUPTED_ERROR,
      progress: { ...job.progress, currentStepName: "Interrupted" },
    };
  }
  return job;
}

export async function loadPersistedJob(jobId: string, userId?: string): Promise<Job | null> {
  try {
    const res = (await runCommand({
      find: JOB_COLLECTION,
      filter: { _id: jobId },
      limit: 1,
    })) as { cursor?: { firstBatch?: PersistedJob[] } };
    const doc = res?.cursor?.firstBatch?.[0];
    if (!doc) return null;
    if (userId && doc.userId !== userId) return null;
    return resolvePersistedJob(toJob(doc), Date.now());
  } catch (err) {
    logger.error("JobStore", `Failed to load job ${jobId}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/** Memory first (this instance runs the job), then the durable copy. */
export async function getJobAnywhere(jobId: string, userId?: string): Promise<Job | null> {
  return jobManager.getJob(jobId, userId) ?? (await loadPersistedJob(jobId, userId));
}

/** Mark a persisted (not in-memory) in-flight job as cancelled. */
export async function cancelPersistedJob(jobId: string, userId: string): Promise<boolean> {
  const job = await loadPersistedJob(jobId, userId);
  if (!job || job.status === "completed" || job.status === "failed") return false;
  await persistJob({
    ...job,
    status: "failed",
    error: "Cancelled by user",
    progress: { ...job.progress, currentStepName: "Cancelled" },
    updatedAt: new Date(),
  });
  return true;
}

async function pruneOldJobs(): Promise<void> {
  try {
    await runCommand({
      delete: JOB_COLLECTION,
      deletes: [{ q: { updatedAtMs: { $lt: Date.now() - RETENTION_MS } }, limit: 0 }],
    });
  } catch (err) {
    logger.error("JobStore", `Failed to prune jobs: ${err instanceof Error ? err.message : String(err)}`);
  }
}

let installed = false;
/** Mirror every JobManager change to MongoDB. Idempotent. */
export function installJobPersistence(): void {
  if (installed) return;
  // Tolerate test doubles of jobManager that don't implement the hook.
  if (typeof jobManager.setPersistListener !== "function") return;
  installed = true;
  jobManager.setPersistListener((job) => {
    void persistJob(job);
    // iOS Live Activity remote updates (no-op without APNs config / tokens).
    void onJobChanged(job);
  });
  if (process.env.NODE_ENV !== "test") {
    const t = setInterval(() => void pruneOldJobs(), 60 * 60 * 1000);
    t.unref?.();
  }
}
