/**
 * services/notifications/eligibility.ts
 *
 * The eligibility gate (spec Phase 13/32). Given a candidate + context,
 * decide send / suppress — BEFORE any expensive delivery work.
 *
 * Design:
 *  - `checkEligibility` is PURE: same (candidate, ctx) → same decision, no I/O.
 *    Every other notification module can reason about it without touching the DB.
 *  - The two DB-touching helpers (`hasValidDevice`, `alreadySentToday`) are thin
 *    async wrappers kept here so the gate's collaborators live in one file.
 *
 * Suppression order is deliberate (most-specific → least), so the persisted
 * reason captures the strongest signal about why a notification was dropped.
 */

import prisma from '@/config/db/prisma';
import {
  NotificationReason,
  NotificationStatus,
  NotificationType,
  TYPE_TO_PREFERENCE,
  idempotencyKey
} from '@/notifications/constants';
import type {
  NotificationCandidate,
  NotificationContext,
  NotificationPreferenceFlags,
  EligibilityDecision
} from '@/notifications/types';

const MS_PER_HOUR = 3_600_000;

/**
 * Does `localHour` fall inside the [start, end) quiet window?
 *
 * - Returns false when either bound is null (no window configured).
 * - When start > end the window crosses midnight (e.g. 22→8): the quiet hours
 *   are `>= start` OR `< end`.
 * - When start < end it is a normal same-day window: `>= start && < end`.
 * - When start === end the window is zero-length → nothing is quiet.
 *
 * `end` is exclusive so adjacent windows don't overlap by an hour.
 */
export function isInQuietHours(
  localHour: number,
  start: number | null,
  end: number | null
): boolean {
  if (start === null || end === null) return false;
  if (start === end) return false;
  if (start < end) {
    return localHour >= start && localHour < end;
  }
  // Overnight wrap (start > end).
  return localHour >= start || localHour < end;
}

/**
 * True if enough time has elapsed since the last send.
 * - No prior notification → always respects spacing.
 * - `minHours <= 0` disables the check.
 * - Boundary is inclusive: exactly `minHours` elapsed → true.
 */
export function respectsMinSpacing(
  lastNotificationAt: Date | undefined,
  now: Date,
  minHours: number
): boolean {
  if (lastNotificationAt === undefined) return true;
  if (!minHours || minHours <= 0) return true;
  const elapsedHours = (now.getTime() - lastNotificationAt.getTime()) / MS_PER_HOUR;
  return elapsedHours >= minHours;
}

/**
 * Is this notification's category turned on for the user?
 *
 * Composes the global `enabled` kill-switch with the per-category flag mapped
 * via TYPE_TO_PREFERENCE. Types with no category mapping fall back to the
 * global flag only (transactional types map to 'enabled' explicitly in the
 * constant table, so every type is covered in practice).
 */
export function categoryEnabled(
  type: NotificationType,
  prefs: NotificationPreferenceFlags
): boolean {
  if (!prefs.enabled) return false;
  const flag = TYPE_TO_PREFERENCE[type];
  if (flag === undefined) return true;
  return prefs[flag] === true;
}

/**
 * PURE eligibility decision for one candidate given its context.
 *
 * Suppressions, in priority order:
 *   1. global kill-switch off           → 'disabled'
 *   2. per-category flag off            → 'category_disabled'
 *   3. inside quiet hours               → 'quiet_hours'
 *   4. daily cap reached                → 'daily_cap'
 *   5. sent too recently (min spacing)  → 'min_spacing'
 * Otherwise eligible.
 *
 * Quiet-hours bounds are only honored when `prefs.quietHoursEnabled` is on;
 * otherwise null is passed and `isInQuietHours` short-circuits to false.
 */
/**
 * Urgent reasons override the SOFT frequency gates (daily cap + min spacing) but
 * NOT the hard ones (global kill-switch, per-category opt-out, quiet hours).
 *
 * Rationale: a streak-at-risk "last chance" nudge and a streak milestone are
 * time-sensitive and high-value — they must fire even if the user has already
 * hit their daily cap or received another notification recently. Quiet hours
 * still apply (never wake a sleeping user), and the user's explicit category
 * opt-out always wins.
 */
function isUrgent(reason: string): boolean {
  return (
    reason === NotificationReason.STREAK_AT_RISK ||
    reason === NotificationReason.STREAK_LAST_CHANCE ||
    reason === NotificationReason.STREAK_BROKEN || // 48h restore window — time-sensitive
    reason === NotificationReason.STREAK_MILESTONE
  );
}

export function checkEligibility(
  candidate: NotificationCandidate,
  ctx: NotificationContext
): EligibilityDecision {
  const { prefs } = ctx;
  const urgent = isUrgent(candidate.reason);

  if (!prefs.enabled) {
    return { eligible: false, reason: 'disabled' };
  }

  if (!categoryEnabled(candidate.type, prefs)) {
    return { eligible: false, reason: 'category_disabled' };
  }

  if (
    isInQuietHours(
      ctx.localHour,
      prefs.quietHoursEnabled ? prefs.quietHoursStart : null,
      prefs.quietHoursEnabled ? prefs.quietHoursEnd : null
    )
  ) {
    return { eligible: false, reason: 'quiet_hours' };
  }

  // Soft caps — skipped for urgent reasons so the streak-at-risk last-chance
  // nudge / milestone still escape when the daily cap is already reached.
  if (!urgent && ctx.notificationsToday >= prefs.maxPerDay) {
    return { eligible: false, reason: 'daily_cap' };
  }

  if (
    !urgent &&
    !respectsMinSpacing(
      ctx.lastNotificationAt,
      ctx.now,
      prefs.minHoursBetweenNotifications
    )
  ) {
    return { eligible: false, reason: 'min_spacing' };
  }

  return { eligible: true };
}

/**
 * Does the user have anywhere to deliver? At least one active Device, or a
 * legacy `expoPushToken` on the User itself. Both checks run in parallel; the
 * User fallback covers pre-Device-table installs that still have a token.
 */
export async function hasValidDevice(userId: string): Promise<boolean> {
  const [device, user] = await Promise.all([
    prisma.device.findFirst({
      where: { userId, isActive: true },
      select: { id: true }
    }),
    prisma.user.findUnique({
      where: { id: userId },
      select: { expoPushToken: true }
    })
  ]);
  return device !== null || Boolean(user?.expoPushToken);
}

/**
 * Has this exact notification already been sent today (or is in flight)?
 *
 * Matches on the idempotency key against any "successful" terminal state —
 * sent, delivered, opened, or converted. `suppressed` / `failed` rows do NOT
 * count, so a retried scheduler tick can still fire a previously-failed send.
 */
export async function alreadySentToday(idemKey: string): Promise<boolean> {
  const existing = await prisma.notificationLog.findFirst({
    where: {
      idempotencyKey: idemKey,
      status: {
        in: [
          NotificationStatus.SENT,
          NotificationStatus.DELIVERED,
          NotificationStatus.OPENED,
          NotificationStatus.CONVERTED
        ]
      }
    },
    select: { id: true }
  });
  return existing !== null;
}

/**
 * Deterministic dedup key for a candidate in this context.
 * Thin wrapper over `idempotencyKey` so callers depend on the eligibility
 * module rather than reaching into constants directly.
 */
export function computeIdempotencyKey(
  candidate: NotificationCandidate,
  ctx: NotificationContext
): string {
  return idempotencyKey(ctx.userId, candidate.reason, ctx.localDate, candidate.entityId);
}
