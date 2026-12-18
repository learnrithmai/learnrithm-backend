/**
 * ActivityKit push tokens registered by the iOS app, stored in the raw MongoDB
 * collection `live_activity_tokens` (no Prisma model — same raw-command
 * approach as the `generation_jobs` mirror in jobStore.ts). Documents expire
 * via a TTL index on `expiresAt` (~8h, the Live Activity lifetime).
 */
import prisma from "@/config/db/prisma";
import logger from "@/utils/chalkLogger";

export const LIVE_ACTIVITY_COLLECTION = "live_activity_tokens";
export const TOKEN_TTL_MS = 8 * 60 * 60 * 1000;

export type LiveActivityKind = "course" | "quiz" | "topics" | "league" | "double_xp" | "pro_pass";

export interface LiveActivityToken {
  _id: string;
  userId: string;
  activityId: string;
  pushToken: string;
  kind: LiveActivityKind;
  jobId: string | null;
  title: string | null;
  createdAtMs: number;
  expiresAtMs: number;
}

type RunCommand = (cmd: Record<string, unknown>) => Promise<unknown>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let runCommand: RunCommand = (cmd) => (prisma as any).$runCommandRaw(cmd);
let indexEnsured = false;

/** Test hook. */
export function __setRunCommandForTests(fn: RunCommand): void {
  runCommand = fn;
  indexEnsured = false;
}

async function ensureTtlIndex(): Promise<void> {
  if (indexEnsured) return;
  indexEnsured = true;
  try {
    await runCommand({
      createIndexes: LIVE_ACTIVITY_COLLECTION,
      indexes: [
        { key: { expiresAt: 1 }, name: "expiresAt_ttl", expireAfterSeconds: 0 },
        { key: { userId: 1, kind: 1 }, name: "userId_kind" },
      ],
    });
  } catch (err) {
    logger.warn("LiveActivity", `TTL index ensure failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function saveLiveActivityToken(input: {
  userId: string;
  activityId: string;
  pushToken: string;
  kind: LiveActivityKind;
  jobId?: string | null;
  title?: string | null;
}): Promise<LiveActivityToken> {
  await ensureTtlIndex();
  const now = Date.now();
  const doc: LiveActivityToken = {
    _id: `${input.userId}:${input.activityId}`,
    userId: input.userId,
    activityId: input.activityId,
    pushToken: input.pushToken.toLowerCase(),
    kind: input.kind,
    jobId: input.jobId ?? null,
    title: input.title ?? null,
    createdAtMs: now,
    expiresAtMs: now + TOKEN_TTL_MS,
  };
  const { _id, ...fields } = doc;
  await runCommand({
    update: LIVE_ACTIVITY_COLLECTION,
    updates: [{
      q: { _id },
      u: { $set: { ...fields, expiresAt: { $date: new Date(doc.expiresAtMs).toISOString() } } },
      upsert: true,
    }],
  });
  return doc;
}

/**
 * Live tokens for a job: those registered with this jobId, plus the user's
 * tokens of the same kind registered without one (activity started before the
 * app knew the jobId). Owner-scoped by userId.
 */
export async function findTokensForJob(userId: string, kind: LiveActivityKind, jobId: string): Promise<LiveActivityToken[]> {
  try {
    const res = (await runCommand({
      find: LIVE_ACTIVITY_COLLECTION,
      filter: {
        userId,
        kind,
        expiresAtMs: { $gt: Date.now() },
        $or: [{ jobId }, { jobId: null }],
      },
      limit: 10,
    })) as { cursor?: { firstBatch?: LiveActivityToken[] } };
    return res?.cursor?.firstBatch ?? [];
  } catch (err) {
    logger.warn("LiveActivity", `Token lookup failed: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

/** Expire a token now (soft — the TTL index reaps it; no delete command). */
export async function expireLiveActivityToken(id: string): Promise<void> {
  try {
    await runCommand({
      update: LIVE_ACTIVITY_COLLECTION,
      updates: [{ q: { _id: id }, u: { $set: { expiresAtMs: 0, expiresAt: { $date: new Date().toISOString() } } } }],
    });
  } catch (err) {
    logger.warn("LiveActivity", `Token expire failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Every live token of one kind for a user (XP economy activities have no job id). */
export async function findTokensForUserKind(userId: string, kind: LiveActivityKind): Promise<LiveActivityToken[]> {
  try {
    const res = (await runCommand({
      find: LIVE_ACTIVITY_COLLECTION,
      filter: { userId, kind, expiresAtMs: { $gt: Date.now() } },
      limit: 10,
    })) as { cursor?: { firstBatch?: LiveActivityToken[] } };
    return res?.cursor?.firstBatch ?? [];
  } catch (err) {
    logger.warn("LiveActivity", `Token lookup failed: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}
