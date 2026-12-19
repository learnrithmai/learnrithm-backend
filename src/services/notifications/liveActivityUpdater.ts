/**
 * Bridges JobManager progress to iOS Live Activity remote pushes.
 *
 * jobStore's persist listener calls `onJobChanged` for every job change. For a
 * job whose owner registered an ActivityKit token we send:
 *  - `update` — throttled: on the first progress, on every stage change
 *    (each completed lesson changes the stage text "Creating your lessons
 *    (n/N)"), otherwise at most every UPDATE_INTERVAL_MS while the
 *    percentage moves; never more often than MIN_GAP_MS;
 *  - `end` on completion (stage "ready") or failure (stage "failed").
 * Fire-and-forget: never throws, never blocks the job.
 */
import type { Job } from "@/services/jobs/jobManager";
import logger from "@/utils/chalkLogger";
import { sendLiveActivityPush, isApnsConfigured } from "./apnsLiveActivity";
import {
  findTokensForJob,
  expireLiveActivityToken,
  type LiveActivityKind,
  type LiveActivityToken,
} from "./liveActivityTokens";

export const UPDATE_INTERVAL_MS = 10_000;
export const MIN_GAP_MS = 2_000;
const READY_DISMISS_S = 10 * 60;
const FAILED_DISMISS_S = 5 * 60;
const STATE_MAX_AGE_MS = 60 * 60 * 1000;

interface ThrottleState {
  lastSentMs: number;
  lastStage: string;
  lastPct: number;
  ended: boolean;
  touchedMs: number;
}

const states = new Map<string, ThrottleState>();

export function __resetLiveActivityStateForTests(): void {
  states.clear();
}

export function kindForJobType(type: string): LiveActivityKind | null {
  if (type === "course-generation") return "course";
  if (type === "topics-generation") return "topics";
  if (type === "quiz-generation") return "quiz";
  return null;
}

/** Pure throttle decision for an in-flight progress change. */
export function shouldSendUpdate(
  prev: Pick<ThrottleState, "lastSentMs" | "lastStage" | "lastPct"> | undefined,
  stage: string,
  pct: number,
  nowMs: number,
): boolean {
  if (!prev) return true;
  const since = nowMs - prev.lastSentMs;
  if (since < MIN_GAP_MS) return false;
  if (stage !== prev.lastStage) return true;
  return since >= UPDATE_INTERVAL_MS && pct !== prev.lastPct;
}

function prune(nowMs: number): void {
  for (const [id, s] of states) if (nowMs - s.touchedMs > STATE_MAX_AGE_MS) states.delete(id);
}

function resultField(result: unknown, ...keys: string[]): string | null {
  if (!result || typeof result !== "object") return null;
  const r = result as Record<string, unknown>;
  for (const k of keys) {
    const v = r[k];
    if (typeof v === "string" && v) return v;
  }
  return null;
}

/**
 * Content state in the shape the iOS app decodes
 * (LearnrithmProgressAttributes.ContentState: progress, statusText, phase,
 * deepLink, completed?, total?). iOS silently drops a push whose content state
 * doesn't decode, so these four fields must always be present.
 */
export function progressContentState(
  phase: "building" | "ready" | "failed",
  progress: number,
  statusText: string,
  deepLink: string,
): Record<string, unknown> {
  return { progress, statusText, phase, deepLink };
}

const DASHBOARD_LINK = "learnrithm://dashboard";
const courseLink = (courseId: string | null) =>
  courseId ? `learnrithm://course/detail/${encodeURIComponent(courseId)}` : DASHBOARD_LINK;

async function pushToAll(
  tokens: LiveActivityToken[],
  build: (t: LiveActivityToken) => Parameters<typeof sendLiveActivityPush>[0],
): Promise<void> {
  await Promise.all(tokens.map(async (t) => {
    const res = await sendLiveActivityPush(build(t));
    if (res.tokenInvalid) await expireLiveActivityToken(t._id);
  }));
}

export async function onJobChanged(job: Job, nowMs = Date.now()): Promise<void> {
  try {
    const kind = kindForJobType(job.type);
    if (!kind || !job.userId || job.userId === "anonymous") return;
    if (!isApnsConfigured()) return;
    prune(nowMs);

    const prev = states.get(job.jobId);
    if (prev?.ended) return;
    const stage = job.progress?.currentStepName ?? "";
    const pct = Math.max(0, Math.min(100, Number(job.progress?.percentage ?? 0)));
    const terminal = job.status === "completed" || job.status === "failed";

    if (!terminal) {
      if (job.status === "pending" && pct === 0) return;
      if (!shouldSendUpdate(prev, stage, pct, nowMs)) {
        if (prev) prev.touchedMs = nowMs;
        return;
      }
      states.set(job.jobId, { lastSentMs: nowMs, lastStage: stage, lastPct: pct, ended: false, touchedMs: nowMs });
      const tokens = await findTokensForJob(job.userId, kind, job.jobId);
      if (!tokens.length) return;
      await pushToAll(tokens, (t) => ({
        pushToken: t.pushToken,
        event: "update",
        contentState: progressContentState("building", pct / 100, stage, DASHBOARD_LINK),
      }));
      return;
    }

    states.set(job.jobId, { lastSentMs: nowMs, lastStage: stage, lastPct: pct, ended: true, touchedMs: nowMs });
    const tokens = await findTokensForJob(job.userId, kind, job.jobId);
    if (!tokens.length) return;
    const nowS = Math.floor(nowMs / 1000);
    if (job.status === "completed") {
      const courseId = resultField(job.result, "courseId", "id");
      const mainTopic = resultField(job.result, "mainTopic");
      await pushToAll(tokens, (t) => {
        const title = t.title ?? mainTopic ?? "Your course";
        return {
          pushToken: t.pushToken,
          event: "end",
          priority: 10,
          contentState: progressContentState(
            "ready",
            1,
            kind === "course" ? "Your course is ready" : "Ready",
            kind === "course" ? courseLink(courseId) : DASHBOARD_LINK,
          ),
          dismissalDate: nowS + READY_DISMISS_S,
          alert: { title: kind === "course" ? "Your course is ready" : "Ready", body: title },
        };
      });
    } else {
      await pushToAll(tokens, (t) => ({
        pushToken: t.pushToken,
        event: "end",
        priority: 10,
        contentState: progressContentState("failed", pct / 100, "Something went wrong. Tap to try again.", DASHBOARD_LINK),
        dismissalDate: nowS + FAILED_DISMISS_S,
      }));
    }
    for (const t of tokens) await expireLiveActivityToken(t._id);
  } catch (err) {
    logger.warn("LiveActivity", `onJobChanged failed for ${job.jobId}: ${err instanceof Error ? err.message : String(err)}`);
  }
}
