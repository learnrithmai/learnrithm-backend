/**
 * notifications/types.ts
 *
 * The shared contracts every notification module codes against.
 * Mirrors spec Phase 52 (decision engine), 53 (context), 54 (candidate),
 * 26 (ranker interface for future bandit swap-in).
 *
 * Keep this file FREE of runtime imports (no prisma, no axios) — it is a pure
 * type/contract module imported by every agent-built module.
 */

import {
  NotificationType,
  NotificationReason,
  NotificationStatus,
  StreakStatus
} from './constants';

// ─── Template contract (spec Phase 29/30) ─────────────────────────────────────

/** Dynamic variables available to copy. Only use a var if the data is present. */
export interface TemplateVars {
  streak?: number;
  longestStreak?: number;
  nextMilestone?: number;
  daysAway?: number;
  courseName?: string;
  lessonName?: string;
  quizName?: string;
  subject?: string;
  score?: number;
  previousScore?: number;
  scoreDelta?: number;
  completedLessons?: number;
  totalLessons?: number;
  lessonsLeft?: number;
  questionsLeft?: number;
  xpEarned?: number;
  newLevel?: number;
  daysInactive?: number;
  preferredHour?: number;
  /** Group-quiz participant report (creator notification). */
  participantName?: string;
  total?: number;
  quizTitle?: string;
  /** Comeback rules: next lesson number, XP to next level, weekly recap counts. */
  lessonNumber?: number;
  xpToNext?: number;
  lessonsThisWeek?: number;
  quizzesThisWeek?: number;
  xpThisWeek?: number;
}

/** A single rendered notification message. */
export interface RenderedMessage {
  title: string;
  body: string;
  deepLink?: string;
}

/**
 * A template = a set of variants for one (type, reason). Multiple variants
 * enable novelty / message variety (spec Phase 14, 30, 31). The selector
 * rotates variants the user hasn't seen recently.
 */
export type TemplateVariant = (vars: TemplateVars) => RenderedMessage;

export interface NotificationTemplateEntry {
  /** Stable id, e.g. 'daily.progress', 'streak.at_risk.identity'. */
  id: string;
  type: NotificationType;
  reason: NotificationReason;
  /** Base priority 1–10 (higher = more important). Ranker adjusts by context. */
  priority: number;
  /** ≥1 variant. The engine picks one avoiding recently-shown ids. */
  variants: TemplateVariant[];
}

// ─── Engine context (spec Phase 53) ───────────────────────────────────────────

export interface NotificationPreferenceFlags {
  enabled: boolean;
  learningReminders: boolean;
  courseReminders: boolean;
  quizReminders: boolean;
  streakReminders: boolean;
  milestones: boolean;
  reengagement: boolean;
  quietHoursEnabled: boolean;
  quietHoursStart: number | null;
  quietHoursEnd: number | null;
  preferredLocalHour: number | null;
  minHoursBetweenNotifications: number;
  maxPerDay: number;
}

export interface NotificationContext {
  userId: string;
  timezone: string; // IANA
  localDate: string; // YYYY-MM-DD in user TZ
  localHour: number; // 0–23 in user TZ
  now: Date;

  currentStreak: number;
  longestStreak: number;
  streakStatus: StreakStatus;

  lastLearningAt?: Date;

  activeCourseId?: string;
  activeCourseName?: string;
  activeQuizId?: string;
  activeQuizName?: string;

  unfinishedCourseCount: number;
  unfinishedQuizCount: number;

  preferredLearningHour?: number;

  /** Engagement signals (last 30d) for personalization. */
  notificationsToday: number;
  lastNotificationAt?: Date;
  recentNotificationReasons: string[]; // most-recent first

  prefs: NotificationPreferenceFlags;
}

// ─── Candidate (spec Phase 54) ────────────────────────────────────────────────

export interface NotificationCandidate {
  type: NotificationType;
  reason: NotificationReason;
  /** Base priority; the ranker may override via `score`. */
  priority: number;
  title: string;
  body: string;
  scheduledFor: Date;
  deepLink?: string;
  entityId?: string;
  entityType?: string;
  templateId?: string;
  /** Free-form metadata for analytics / ranking features. */
  metadata?: Record<string, unknown>;
}

// ─── Ranker (spec Phase 26 — interface allows a future bandit swap-in) ─────────

export interface RankedCandidate extends NotificationCandidate {
  /** Final ranking score; higher wins. */
  score: number;
}

export interface NotificationRanker {
  rank(candidates: NotificationCandidate[], ctx: NotificationContext): RankedCandidate[];
}

// ─── Delivery result ──────────────────────────────────────────────────────────

export interface DeliveryResult {
  success: boolean;
  status: NotificationStatus;
  providerTicketId?: string;
  errorMessage?: string;
  /** Expo reported the device token as invalid → caller prunes it. */
  invalidDevice?: boolean;
  /** Transient failure worth a bounded retry. */
  retryable?: boolean;
}

/** Eligibility check outcome (spec Phase 13). */
export interface EligibilityDecision {
  eligible: boolean;
  /** Why it was suppressed — logged for debugging/analytics. */
  reason?: string;
}
