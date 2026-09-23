// src/services/telegramAnalytics.ts
/**
 * Telegram Analytics Queries
 *
 * Every number shown to the founder in digests, weekly reports, and bot
 * commands comes from here. All ranges are **UTC, half-open [start, end)** —
 * pass explicit Dates so callers (and e2e verification) can pin exact windows.
 *
 * Data sources (ground truth):
 *   - Users created          → User.createdAt
 *   - Engaged activity       → UserActivityEvent.occurredAt (distinct userId)
 *     ("engaged" = did something the app records: quiz/course/streak/AI-teacher
 *      actions; there is no app-open event, so this is activity-truth, not
 *      session-truth)
 *   - Revenue                → SubscriptionInvoice (status 'paid'; refunds reported
 *     separately as status 'refunded'). NOTE: covers Polar + Paystack invoices
 *     only — RevenueCat mobile purchases write no invoice rows.
 *   - Streaks                → UserProgress.currentStreak (streak source of truth)
 */

import prisma from '@/config/db/prisma';

export interface CurrencyTotals {
  [currency: string]: number;
}

/** Count users whose signup (createdAt) falls in [start, end). */
export async function signupsIn(start: Date, end: Date): Promise<number> {
  return prisma.user.count({ where: { createdAt: { gte: start, lt: end } } });
}

/** Total users ever. */
export async function totalUsers(): Promise<number> {
  return prisma.user.count();
}

/** Distinct users with ≥1 recorded activity event in [start, end). */
export async function activeUsersIn(start: Date, end: Date): Promise<number> {
  const groups = await prisma.userActivityEvent.groupBy({
    by: ['userId'],
    where: { occurredAt: { gte: start, lt: end } },
  });
  return groups.length;
}

/** Count of a specific activity event type in [start, end). */
export async function eventCountIn(eventType: string, start: Date, end: Date): Promise<number> {
  return prisma.userActivityEvent.count({
    where: { eventType, occurredAt: { gte: start, lt: end } },
  });
}

export type SignupDimension = 'country' | 'howDidYouFindUs' | 'method';

/** Top-N breakdown of a User field among users who signed up in [start, end). */
export async function signupBreakdown(
  dimension: SignupDimension,
  start: Date,
  end: Date,
  topN = 3,
): Promise<{ key: string; count: number }[]> {
  // No Prisma-side orderBy/take: `orderBy: { _count: { <field>: 'desc' } }` is
  // silently ignored (valid form is `_all`), and take-then-filter can drop a
  // top group. Fetch all groups, filter + sort deterministically in JS.
  const groups = await prisma.user.groupBy({
    by: [dimension],
    where: { createdAt: { gte: start, lt: end } },
    _count: { _all: true },
  });

  return groups
    .filter((g: any) => {
      const key = g[dimension];
      return key !== null && key !== undefined && key !== '' && key !== 'Unknown';
    })
    .map((g: any) => ({ key: String(g[dimension]), count: g._count._all }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key))
    .slice(0, topN);
}

export interface RevenueResult {
  /** Sum of status:'paid' invoice amounts per currency. */
  paid: CurrencyTotals;
  /** Sum of status:'refunded' invoice amounts per currency. */
  refunded: CurrencyTotals;
}

/**
 * Revenue from SubscriptionInvoices whose subscriptionStartAt (ISO string —
 * filtered lexicographically, same precedent as analyticsReportService) falls
 * in [start, end). Amount is a Json field → Number().
 */
export async function revenueIn(start: Date, end: Date): Promise<RevenueResult> {
  const invoices = await prisma.subscriptionInvoice.findMany({
    where: {
      subscriptionStartAt: { gte: start.toISOString(), lt: end.toISOString() },
      status: { in: ['paid', 'refunded'] },
    },
    select: { amount: true, currency: true, status: true },
  });

  const result: RevenueResult = { paid: {}, refunded: {} };
  for (const inv of invoices) {
    const amount = Number(inv.amount) || 0;
    const currency = (inv.currency || 'unknown').toUpperCase();
    const bucket = inv.status === 'refunded' ? result.refunded : result.paid;
    bucket[currency] = (bucket[currency] || 0) + amount;
  }
  return result;
}

/** Users whose first/latest purchase timestamp (subscriptionPurchasedAt) is in [start, end). */
export async function newProIn(start: Date, end: Date): Promise<number> {
  return prisma.user.count({
    where: { subscriptionPurchasedAt: { gte: start, lt: end } },
  });
}

/** Current Pro subscriber count. */
export async function proCount(): Promise<number> {
  return prisma.user.count({ where: { isPro: true } });
}

/** Streak snapshot from UserProgress (currentStreak is BigInt → compare with n). */
export async function streakCounts(): Promise<{ active: number; weekPlus: number }> {
  const [active, weekPlus] = await Promise.all([
    prisma.userProgress.count({ where: { currentStreak: { gte: 1n } } }),
    prisma.userProgress.count({ where: { currentStreak: { gte: 7n } } }),
  ]);
  return { active, weekPlus };
}

const CANCELLED_STATUSES = ['cancelled', 'canceled', 'expired', 'refunded'];

/**
 * Subscriptions currently in a cancelled/expired/refunded state, most recent
 * renewal-period first. NOTE: no cancellation timestamp is persisted, so this
 * is a state snapshot, not a dated event list.
 */
export async function recentCancellations(limit = 10): Promise<
  { email: string | null; product: string | null; status: string | null; renewsAt: string | null; userName: string | null }[]
> {
  const subs = await prisma.subscription.findMany({
    where: { status: { in: CANCELLED_STATUSES } },
    orderBy: { subscriptionRenewsAt: 'desc' },
    take: limit,
    select: { email: true, product: true, status: true, subscriptionRenewsAt: true, userId: true },
  });

  // Emails may be missing/outdated — enrich with the User record where possible.
  return Promise.all(
    subs.map(async (s) => {
      const user = s.email
        ? await prisma.user.findUnique({ where: { email: s.email }, select: { name: true } })
        : null;
      return {
        email: s.email,
        product: s.product,
        status: s.status,
        renewsAt: s.subscriptionRenewsAt ?? null,
        userName: user?.name ?? null,
      };
    }),
  );
}

/** Lookup a user by exact email (case-insensitive) or name substring, for /find. */
export async function findUser(query: string): Promise<null | {
  id: string;
  name: string;
  email: string;
  method: string;
  plan: string;
  isPro: boolean | null;
  country: string | null;
  howDidYouFindUs: string | null;
  createdAt: Date;
  lastLogin: Date;
  subscriptionStatus: string | null;
  subscriptionExpiresAt: Date | null;
}> {
  const byEmail = await prisma.user.findUnique({
    where: { email: query.toLowerCase() },
  });
  const user = byEmail ?? (await prisma.user.findFirst({ where: { name: { contains: query } } }));
  if (!user) return null;
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    method: user.method,
    plan: user.plan,
    isPro: user.isPro,
    country: user.country,
    howDidYouFindUs: user.howDidYouFindUs,
    createdAt: user.createdAt,
    lastLogin: user.lastLogin,
    subscriptionStatus: user.subscriptionStatus,
    subscriptionExpiresAt: user.subscriptionExpiresAt,
  };
}
