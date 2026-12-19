/**
 * Accounts kept off the public rankings (QA / test accounts): the weekly and
 * all-time leaderboard, league cohorts and standings, and league pushes.
 * Nothing is deleted or changed: they are filtered on read, and from now on
 * they do not join a league cohort.
 *
 * Patterns are case-insensitive regexes on the account email. Configure with
 * LEADERBOARD_EXCLUDED_EMAIL_PATTERNS (comma-separated); the default only
 * matches the automated test accounts (qa.e2e.* / qa.xp.*), not staff.
 */
import prisma from "@/config/db/prisma";
import logger from "@/utils/chalkLogger";

export const DEFAULT_EXCLUDED_EMAIL_PATTERNS = ["^qa\\.(e2e|xp)\\."];

function compile(sources: string[]): RegExp[] {
  const out: RegExp[] = [];
  for (const src of sources) {
    try {
      out.push(new RegExp(src, "i"));
    } catch {
      logger.warn("Leaderboard", `ignoring invalid excluded-email pattern: ${src}`);
    }
  }
  return out;
}

let patterns: RegExp[] | null = null;
function currentPatterns(): RegExp[] {
  if (!patterns) {
    const env = process.env.LEADERBOARD_EXCLUDED_EMAIL_PATTERNS;
    const list = env != null && env.trim() !== "" ? env.split(",").map((p) => p.trim()).filter(Boolean) : DEFAULT_EXCLUDED_EMAIL_PATTERNS;
    patterns = compile(list);
  }
  return patterns;
}

/** Test hook: override the patterns (null = back to env / default). */
export function __setExcludedEmailPatternsForTests(list: string[] | null): void {
  patterns = list ? compile(list) : null;
  cache.clear();
}

export function isExcludedEmail(email: string | null | undefined): boolean {
  if (!email) return false;
  return currentPatterns().some((re) => re.test(email));
}

const CACHE_MS = 10 * 60_000;
const cache = new Map<string, { excluded: boolean; atMs: number }>();

/** The ids among `userIds` whose account is excluded. Never throws (fails open). */
export async function excludedUserIds(userIds: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  if (currentPatterns().length === 0 || userIds.length === 0) return out;
  const nowMs = Date.now();
  const missing: string[] = [];
  for (const id of new Set(userIds)) {
    const hit = cache.get(id);
    if (hit && nowMs - hit.atMs < CACHE_MS) {
      if (hit.excluded) out.add(id);
    } else if (/^[0-9a-f]{24}$/i.test(id)) {
      missing.push(id);
    }
  }
  if (missing.length > 0) {
    try {
      const rows = await prisma.user.findMany({ where: { id: { in: missing } }, select: { id: true, email: true } });
      const found = new Map(rows.map((r) => [r.id, r.email]));
      for (const id of missing) {
        const excluded = isExcludedEmail(found.get(id));
        cache.set(id, { excluded, atMs: nowMs });
        if (excluded) out.add(id);
      }
      if (cache.size > 50_000) cache.clear();
    } catch (err) {
      logger.warn("Leaderboard", `exclusion lookup failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return out;
}

export async function isExcludedUser(userId: string): Promise<boolean> {
  return (await excludedUserIds([userId])).has(userId);
}
