/**
 * Raw-MongoDB storage for the XP economy (no Prisma model — same raw-command
 * approach as question_of_the_day / study_sessions / live_activity_tokens).
 *
 *   xp_daily            _id = <userId>:<local yyyy-MM-dd>   day counters + the first-session 2× claim
 *   xp_allowances       _id = <userId>                      bonus free-tier allowance bought with coins
 *   xp_shop_purchases   _id = <userId>:<idempotencyKey>     one row per purchase attempt
 *   xp_shop_limits      _id = <userId>:<itemId>:<window>    purchase counters (weekly / rolling)
 *   xp_pro_passes       _id = <userId>:<startMs>            a 24-hour Pro pass
 *   xp_league_users     _id = <userId>                      current tier + last week's result
 *   xp_league_members   _id = <weekKey>:<userId>            a user's week in a cohort
 *   xp_league_cohorts   _id = <weekKey>:<tier>:<n>          a cohort of ~20 same-tier users
 *   xp_league_weeks     _id = <weekKey>                     rollover lock / marker
 *   xp_award_claims     _id = <userId>:<ledgerSource>:<sourceId>  one award per key (atomic claim)
 *   xp_double_xp        _id = <userId>                      double-XP window end (atomic extension)
 *   xp_quiz_save_claims _id = <userId>:<content hash>       identical solo-quiz saves pay once per window (TTL)
 *
 * Nothing here is ever deleted by code (except an award claim whose award
 * did not go through); `xp_daily` carries a long TTL.
 */
import prisma from "@/config/db/prisma";
import logger from "@/utils/chalkLogger";

export const XP_COLLECTIONS = {
  daily: "xp_daily",
  allowances: "xp_allowances",
  purchases: "xp_shop_purchases",
  limits: "xp_shop_limits",
  proPasses: "xp_pro_passes",
  leagueUsers: "xp_league_users",
  leagueMembers: "xp_league_members",
  leagueCohorts: "xp_league_cohorts",
  leagueWeeks: "xp_league_weeks",
  awardClaims: "xp_award_claims",
  doubleXp: "xp_double_xp",
  quizSaveClaims: "xp_quiz_save_claims",
} as const;

type RunCommand = (cmd: Record<string, unknown>) => Promise<unknown>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let runCommand: RunCommand = (cmd) => (prisma as any).$runCommandRaw(cmd);
let indexEnsured = false;

/** Test hook. */
export function __setXpRunCommandForTests(fn: RunCommand | null): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  runCommand = fn ?? ((cmd) => (prisma as any).$runCommandRaw(cmd));
  indexEnsured = false;
}

async function ensureIndexes(): Promise<void> {
  if (indexEnsured) return;
  indexEnsured = true;
  const mk = (collection: string, indexes: unknown[]) =>
    runCommand({ createIndexes: collection, indexes }).catch((err) =>
      logger.warn("XpStore", `Index ensure failed for ${collection}: ${err instanceof Error ? err.message : String(err)}`)
    );
  // Create every collection up front. Creating a collection inside a
  // multi-document transaction write-conflicts on first use, and these are new
  // in production. "Already exists" (code 48) is the normal case.
  await Promise.all(
    Object.values(XP_COLLECTIONS).map((name) =>
      runCommand({ create: name }).catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (!/already exists|NamespaceExists|\b48\b/i.test(msg)) logger.warn("XpStore", `Create failed for ${name}: ${msg}`);
      })
    )
  );
  await Promise.all([
    mk(XP_COLLECTIONS.daily, [
      { key: { expiresAt: 1 }, name: "expiresAt_ttl", expireAfterSeconds: 0 },
      { key: { userId: 1, date: -1 }, name: "userId_date" },
    ]),
    mk(XP_COLLECTIONS.purchases, [{ key: { userId: 1, createdAtMs: -1 }, name: "userId_createdAtMs" }]),
    mk(XP_COLLECTIONS.proPasses, [
      { key: { userId: 1, startAtMs: -1 }, name: "userId_startAtMs" },
      { key: { endedAtMs: 1, endAtMs: 1 }, name: "endedAtMs_endAtMs" },
    ]),
    mk(XP_COLLECTIONS.leagueMembers, [
      { key: { cohortId: 1, weekXp: -1 }, name: "cohortId_weekXp" },
      { key: { weekKey: 1, userId: 1 }, name: "weekKey_userId" },
    ]),
    mk(XP_COLLECTIONS.leagueCohorts, [{ key: { weekKey: 1, tier: 1, size: 1 }, name: "weekKey_tier_size" }]),
    mk(XP_COLLECTIONS.quizSaveClaims, [{ key: { expiresAt: 1 }, name: "expiresAt_ttl", expireAfterSeconds: 0 }]),
  ]);
}

/** Called once at server start so first use never creates a collection. Never throws. */
export async function ensureXpCollections(): Promise<void> {
  try {
    await ensureIndexes();
  } catch {
    /* logged inside */
  }
}

type Cursor<T> = { cursor?: { firstBatch?: T[] } };

export function isDuplicateKeyError(err: unknown): boolean {
  const s = err instanceof Error ? `${err.message} ${(err as { code?: unknown }).code ?? ""}` : String(err);
  return /E11000|duplicate key/i.test(s);
}

function writeErrors(res: unknown): Array<{ code?: number; errmsg?: string }> {
  const w = (res as { writeErrors?: Array<{ code?: number; errmsg?: string }> })?.writeErrors;
  return Array.isArray(w) ? w : [];
}

export async function xpFind<T>(
  collection: string,
  filter: Record<string, unknown>,
  opts: { sort?: Record<string, number>; limit?: number } = {}
): Promise<T[]> {
  await ensureIndexes();
  const res = (await runCommand({
    find: collection,
    filter,
    ...(opts.sort ? { sort: opts.sort } : {}),
    limit: opts.limit ?? 500,
    batchSize: opts.limit ?? 500,
  })) as Cursor<T>;
  return res?.cursor?.firstBatch ?? [];
}

export async function xpFindOne<T>(collection: string, filter: Record<string, unknown>): Promise<T | null> {
  return (await xpFind<T>(collection, filter, { limit: 1 }))[0] ?? null;
}

/** Insert one document. Returns false when `_id` already exists. */
export async function xpInsert(collection: string, doc: Record<string, unknown>): Promise<boolean> {
  await ensureIndexes();
  try {
    const res = await runCommand({ insert: collection, documents: [doc] });
    const errs = writeErrors(res);
    if (errs.length > 0) {
      if (errs.some((e) => e.code === 11000 || /E11000/.test(String(e.errmsg)))) return false;
      throw new Error(errs[0].errmsg || "insert failed");
    }
    return true;
  } catch (err) {
    if (isDuplicateKeyError(err)) return false;
    throw err;
  }
}

/** Update (optionally upsert) one document. Returns how many matched. */
export async function xpUpdate(
  collection: string,
  q: Record<string, unknown>,
  u: Record<string, unknown>,
  upsert = false
): Promise<number> {
  await ensureIndexes();
  const res = (await runCommand({ update: collection, updates: [{ q, u, upsert }] })) as { n?: number };
  const errs = writeErrors(res);
  if (errs.length > 0) {
    if (errs.some((e) => e.code === 11000 || /E11000/.test(String(e.errmsg)))) return 0;
    throw new Error(errs[0].errmsg || "update failed");
  }
  return Number(res?.n ?? 0);
}

/** Delete one document by an exact filter. Returns how many were deleted. */
export async function xpDelete(collection: string, q: Record<string, unknown>): Promise<number> {
  await ensureIndexes();
  const res = (await runCommand({ delete: collection, deletes: [{ q, limit: 1 }] })) as { n?: number };
  return Number(res?.n ?? 0);
}

/**
 * Atomic find-and-modify. Returns the document (new or old per `returnNew`),
 * or null when nothing matched. With `upsert`, a filter that excludes an
 * existing `_id` raises a duplicate-key error — reported as `null`, which is
 * how the conditional claims below say "no".
 */
export async function xpFindAndModify<T>(
  collection: string,
  query: Record<string, unknown>,
  /** An update document, or an aggregation pipeline (array of stages). */
  update: Record<string, unknown> | Array<Record<string, unknown>>,
  opts: { upsert?: boolean; returnNew?: boolean; sort?: Record<string, number> } = {}
): Promise<T | null> {
  await ensureIndexes();
  try {
    const res = (await runCommand({
      findAndModify: collection,
      query,
      update,
      new: opts.returnNew !== false,
      upsert: opts.upsert === true,
      ...(opts.sort ? { sort: opts.sort } : {}),
    })) as { value?: T | null };
    return res?.value ?? null;
  } catch (err) {
    if (isDuplicateKeyError(err)) return null;
    throw err;
  }
}

/** Mongo extended-JSON date for raw commands. */
export const xpDate = (ms: number) => ({ $date: new Date(ms).toISOString() });
