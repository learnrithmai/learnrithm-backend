/**
 * Background (async) mode for request-bound AI endpoints.
 *
 * The mobile app loses an in-flight HTTP request as soon as the student leaves
 * the app (iOS drops the socket within seconds), and its retry then made the
 * server generate a second time. In async mode the endpoint answers at once
 * with `{ jobId }` and the EXISTING handler runs unchanged in the background,
 * writing into a capturing Response instead of the socket. Its JSON body
 * becomes the job result (status < 400) or the job error (status >= 400).
 *
 * Opt-in contract (default stays synchronous so the web app and old app
 * builds are unaffected):
 *   - request body `async: true`, or header `X-Async-Job: 1`
 *   - response 202 `{ jobId, status: "pending", kind }`
 *   - poll GET /api/v2/ai/jobs/:jobId (owner only) → { status, result, error }
 *   - on completion a push is sent (TOPICS_READY / QUIZ_READY / LESSON_READY)
 *     unless the app polled the job within the last POLL_PRESENCE_MS (the
 *     student is still on screen and sees the result directly).
 *
 * Jobs use the same jobManager + MongoDB mirror (jobStore, `generation_jobs`
 * collection, no Prisma model) as course generation.
 */
import type { NextFunction, Request, Response } from "express";
import jobManager from "@/services/jobs/jobManager";
import { installJobPersistence } from "@/services/jobs/jobStore";
import { sendNotification, NotificationType } from "@/services/notificationRouter";
import logger from "@/utils/chalkLogger";

installJobPersistence();

export type BackgroundJobKind = "topics" | "quiz" | "lesson";

type Handler = (req: Request, res: Response, next: NextFunction) => unknown;

/** A poll within this window means the student is looking at the screen. */
export const POLL_PRESENCE_MS = 20_000;
/** Keep updatedAt fresh so the stall/interrupt detectors don't fail a healthy run. */
const HEARTBEAT_MS = 30_000;

const lastPolledAt = new Map<string, number>();

/** Called by GET /ai/jobs/:jobId. */
export function markJobPolled(jobId: string, nowMs: number = Date.now()): void {
  lastPolledAt.set(jobId, nowMs);
}

export function wasRecentlyPolled(jobId: string, nowMs: number = Date.now()): boolean {
  const t = lastPolledAt.get(jobId);
  return t !== undefined && nowMs - t < POLL_PRESENCE_MS;
}

export function isAsyncRequest(req: Request): boolean {
  const body = (req.body ?? {}) as Record<string, unknown>;
  if (body.async === true || body.async === "true") return true;
  const h = req.headers?.["x-async-job"];
  const v = Array.isArray(h) ? h[0] : h;
  return v === "1" || v === "true";
}

interface Captured {
  statusCode: number;
  body: unknown;
}

/**
 * A minimal Response stand-in: supports status/json/send/set/setHeader, which
 * is everything the wrapped handlers use. Resolves when the handler responds.
 */
export function createCapturingResponse(): { res: Response; done: Promise<Captured> } {
  let resolve!: (c: Captured) => void;
  const done = new Promise<Captured>((r) => (resolve = r));
  let statusCode = 200;
  let finished = false;
  const finish = (body: unknown) => {
    if (finished) return;
    finished = true;
    resolve({ statusCode, body });
  };
  const res = {
    get headersSent() {
      return finished;
    },
    get statusCode() {
      return statusCode;
    },
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(body: unknown) {
      finish(body);
      return res;
    },
    send(body: unknown) {
      finish(body);
      return res;
    },
    end() {
      finish(undefined);
      return res;
    },
    set() {
      return res;
    },
    setHeader() {
      return res;
    },
    header() {
      return res;
    },
    locals: {},
  };
  return { res: res as unknown as Response, done };
}

function errorMessageOf(body: unknown, statusCode: number): string {
  if (body && typeof body === "object") {
    const b = body as Record<string, unknown>;
    for (const k of ["message", "error"]) {
      if (typeof b[k] === "string" && b[k]) return b[k] as string;
    }
  }
  return `Generation failed (${statusCode})`;
}

const PUSH: Record<BackgroundJobKind, { type: NotificationType; title: string; message: string; dataType: string }> = {
  topics: {
    type: NotificationType.TOPICS_READY,
    title: "Your topics are ready!",
    message: "Tap to pick what you want to learn",
    dataType: "topics",
  },
  quiz: {
    type: NotificationType.QUIZ_READY,
    title: "Your quiz is ready!",
    message: "Tap to test yourself now",
    dataType: "quiz",
  },
  lesson: {
    type: NotificationType.LESSON_READY,
    title: "Your lesson is ready!",
    message: "Tap to keep learning",
    dataType: "lesson",
  },
};

type Notify = typeof sendNotification;
let notify: Notify = sendNotification;
/** Test hook. */
export function __setNotifierForTests(fn: Notify): void {
  notify = fn;
}

async function pushCompletion(kind: BackgroundJobKind, jobId: string, userId: string, label?: string): Promise<void> {
  if (!userId || userId === "anonymous") return;
  if (wasRecentlyPolled(jobId)) return;
  const p = PUSH[kind];
  try {
    await notify(p.type, userId, p.title, label ? `${label} - ${p.message}` : p.message, {
      type: p.dataType,
      jobId,
    });
  } catch (err) {
    logger.warn("BackgroundJobs", `Push for ${jobId} failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Start `handler` as a background job for `userId`. `finished` settles once
 * the job is completed or failed (never rejects).
 */
export function startHandlerJob(
  kind: BackgroundJobKind,
  userId: string,
  req: Request,
  handler: Handler,
  label?: string,
): { jobId: string; finished: Promise<void> } {
  const jobId = jobManager.createJob(userId, `${kind}-generation`);
  jobManager.updateProgress(jobId, { step: 1, totalSteps: 1, currentStepName: "Generating", percentage: 10 });

  const heartbeat = setInterval(() => {
    const job = jobManager.getJob(jobId);
    if (!job || job.status === "completed" || job.status === "failed") return;
    jobManager.updateProgress(jobId, {});
  }, HEARTBEAT_MS);
  heartbeat.unref?.();

  const { res, done } = createCapturingResponse();
  let nextErr: unknown;
  const next: NextFunction = (err?: unknown) => {
    nextErr = err ?? new Error("Handler called next() without responding");
    res.status(500).json({ error: err instanceof Error ? err.message : "Internal error during generation" });
  };

  const run = Promise.resolve()
    .then(() => handler(req, res, next))
    .catch((err) => next(err));

  const finished = Promise.race([done, run.then(() => done)])
    .then(async ({ statusCode, body }) => {
      // A user cancel (DELETE /ai/jobs/:id) already failed the job — keep that.
      const current = jobManager.getJob(jobId);
      if (current?.status === "failed") return;
      if (statusCode < 400) {
        jobManager.completeJob(jobId, body);
        await pushCompletion(kind, jobId, userId, label);
      } else {
        if (nextErr) logger.error("BackgroundJobs", `Job ${jobId} errored: ${String(nextErr)}`);
        jobManager.failJob(jobId, errorMessageOf(body, statusCode), { httpStatus: statusCode, body });
      }
    })
    .catch((err) => {
      logger.error("BackgroundJobs", `Unhandled error in job ${jobId}: ${err}`);
      jobManager.failJob(jobId, "Internal error during generation");
    })
    .finally(() => {
      clearInterval(heartbeat);
      setTimeout(() => lastPolledAt.delete(jobId), POLL_PRESENCE_MS).unref?.();
    });

  return { jobId, finished };
}

/**
 * Route wrapper: synchronous by default; async (202 + jobId) when the client
 * opts in. `labelOf` picks a short human label for the push text.
 */
export function withAsyncJob(
  kind: BackgroundJobKind,
  handler: Handler,
  labelOf?: (body: Record<string, unknown>) => string | undefined,
): (req: Request, res: Response, next: NextFunction) => Promise<unknown> {
  return async (req, res, next) => {
    if (!isAsyncRequest(req)) return handler(req, res, next);
    const userId = (req.user as { id?: string } | undefined)?.id || "anonymous";
    const body = (req.body ?? {}) as Record<string, unknown>;
    const label = labelOf?.(body);
    const { jobId } = startHandlerJob(kind, userId, req, handler, typeof label === "string" ? label.slice(0, 80) : undefined);
    res.status(202).json({ jobId, status: "pending", kind });
    return undefined;
  };
}
