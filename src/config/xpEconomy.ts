/**
 * XP economy — every tunable in one place.
 *
 * Nothing here touches the database. The award formula (services/xp/xpMath.ts),
 * the shop (services/xp/shop.ts), weekly leagues (services/xp/leagues.ts) and
 * the pushes (services/xp/xpPushes.ts) all read their numbers from this file.
 *
 * Award formula for a learning award:
 *
 *   pre   = round(base × difficulty × accuracyFactor) + comboBonus
 *   mult  = min(maxTotalMultiplier, streakMult × firstSessionMult × doubleXpMult)
 *   xp    = softCap(round(pre × mult), xpAlreadyEarnedToday) + luckyXp
 *   coins = round(xp × coinsPerXp) + level-up coins
 *
 * "Flat" sources (daily tasks, creating a quiz, milestones) skip the
 * multipliers and the soft cap.
 */

// ─── sources ─────────────────────────────────────────────────────────────────

export type XpSource =
  | "quiz"
  | "lesson"
  | "shared_quiz"
  | "study_session"
  | "qotd"
  | "daily_task"
  | "course_complete"
  | "certificate"
  | "assignment_submit"
  | "assignment_grade"
  | "live_quiz_play"
  | "live_quiz_top3"
  | "live_quiz_create"
  | "live_quiz_join"
  | "streak_milestone";

export interface XpSourceRule {
  /** XpEvent.source written to the ledger (legacy values are kept so existing idempotency keys still match). */
  ledgerSource: string;
  /** Default base XP when the caller does not pass one. */
  baseXp: number;
  /** Flat awards skip multipliers, combo and the daily soft cap. */
  flat: boolean;
  /** Can this award use up the day's first-session 2×? */
  firstSession: boolean;
  /** A flat award that still goes through (and counts towards) the daily soft cap. */
  softCapped?: boolean;
}

export const XP_SOURCES: Record<XpSource, XpSourceRule> = {
  quiz: { ledgerSource: "quiz", baseXp: 0, flat: false, firstSession: true },
  lesson: { ledgerSource: "quiz", baseXp: 0, flat: false, firstSession: true },
  shared_quiz: { ledgerSource: "quiz", baseXp: 0, flat: false, firstSession: true },
  study_session: { ledgerSource: "study_session", baseXp: 0, flat: false, firstSession: true },
  qotd: { ledgerSource: "daily", baseXp: 5, flat: true, firstSession: false },
  daily_task: { ledgerSource: "daily", baseXp: 0, flat: true, firstSession: false },
  course_complete: { ledgerSource: "course_complete", baseXp: 150, flat: true, firstSession: false },
  certificate: { ledgerSource: "certificate", baseXp: 100, flat: true, firstSession: false },
  assignment_submit: { ledgerSource: "assignment", baseXp: 30, flat: false, firstSession: true },
  assignment_grade: { ledgerSource: "assignment", baseXp: 40, flat: false, firstSession: false },
  live_quiz_play: { ledgerSource: "live_quiz", baseXp: 20, flat: true, firstSession: false },
  live_quiz_top3: { ledgerSource: "live_quiz", baseXp: 0, flat: true, firstSession: false },
  live_quiz_create: { ledgerSource: "live_quiz", baseXp: 100, flat: true, firstSession: false },
  live_quiz_join: { ledgerSource: "live_quiz", baseXp: 25, flat: true, firstSession: false, softCapped: true },
  streak_milestone: { ledgerSource: "streak", baseXp: 0, flat: true, firstSession: false },
};

/** XpEvent.source values that are COIN movements. XP totals must exclude them. */
export const COIN_EARN_SOURCE = "coin_earn";
export const COIN_SPEND_SOURCE = "coin_spend";
/** `spend` is the legacy coin-spend source (rows written before this redesign). */
export const NON_XP_LEDGER_SOURCES = [COIN_EARN_SOURCE, COIN_SPEND_SOURCE, "spend"];

// ─── tunables ────────────────────────────────────────────────────────────────

export const XP_ECONOMY = {
  difficulty: { easy: 1.0, medium: 1.3, hard: 1.6 } as Record<string, number>,
  defaultDifficulty: 1.0,

  /** accuracyFactor = clamp(min + accuracy(0–1) × slope, min, max). 67% ≈ 1.0, 100% = 1.25. */
  accuracy: { min: 0.5, slope: 0.75, max: 1.25 },

  /** +5% per streak day, capped at +50% (10 days). */
  streak: { perDayPct: 5, maxPct: 50 },

  /** The first learning award of the user's LOCAL day pays double, once. */
  firstSessionMultiplier: 2,
  /** Double-XP power-up. */
  doubleXpMultiplier: 2,
  /** Streak × first-session × double-XP never multiplies by more than this. */
  maxTotalMultiplier: 4,

  /**
   * Consecutive-correct combo inside one quiz: the 3rd correct answer in a row
   * pays `step`, the 4th 2×step … up to `maxSteps`×step each, `maxTotal` per quiz.
   */
  combo: { startsAt: 3, step: 2, maxSteps: 5, maxTotal: 60 },

  /** Daily soft cap on multiplied XP (per local day). */
  softCap: {
    fullUntil: 600, // 100% value up to here
    halfUntil: 1200, // 50% value up to here
    tailRate: 0.2, // 20% beyond
    halfRate: 0.5,
  },

  /** ≈1 coin per 10 XP, at least 1 coin for any positive award. */
  coinsPerXp: 0.1,

  /** Top-3 finish in a live quiz (needs at least `minPlayers` players). */
  liveQuizTop3: { 1: 60, 2: 40, 3: 25 } as Record<number, number>,
  liveQuizMinPlayers: 3,
  /** Creating a live quiz pays once per session, at most this many times per local day. */
  liveQuizCreatePerDay: 3,
  /** Joining someone else's live quiz pays at most this many times per local day (and goes through the soft cap). */
  liveQuizJoinPerDay: 5,

  /** Most questions one quiz (solo save, quiz-flow lesson) can be paid for. */
  maxQuizQuestions: 100,
  /** The same solo quiz (same questions and answers) saved again within this window is a double submit: 409. */
  quizSaveDuplicateMs: 60_000,
  /** ...and after that, within this window, it is saved but pays no XP. */
  quizSaveRepayAfterMs: 24 * 3_600_000,

  /** Course completion pays at most this many times per local day. */
  courseCompletePerDay: 3,
  /** A course must be at least this old per lesson before its completion pays (no instant self-made courses). */
  courseCompleteMinSecondsPerLesson: 60,

  /** Streak milestones pay coins (no XP). */
  streakMilestoneCoins: {
    3: 20,
    7: 50,
    14: 100,
    30: 250,
    60: 400,
    90: 600,
    180: 1000,
    365: 2500,
  } as Record<number, number>,

  /** Raw-collection retention for the per-day counters. */
  dailyDocRetentionDays: 60,
} as const;

// ─── level unlocks (cosmetic / feature flags only) ───────────────────────────

export interface LevelUnlock {
  level: number;
  /** Stable flag the app switches on. */
  key: string;
  /** Short noun phrase, used in "Level {n} unlocks {name}". */
  name: string;
  kind: "feature" | "cosmetic";
}

export const LEVEL_UNLOCKS: LevelUnlock[] = [
  { level: 3, key: "challenge_links", name: "challenge links", kind: "feature" },
  { level: 5, key: "profile_frame_bronze", name: "a bronze profile frame", kind: "cosmetic" },
  { level: 8, key: "streak_flame_blue", name: "the blue streak flame", kind: "cosmetic" },
  { level: 10, key: "kito_outfit_scholar", name: "Kito's scholar outfit", kind: "cosmetic" },
  { level: 15, key: "profile_frame_silver", name: "a silver profile frame", kind: "cosmetic" },
  { level: 20, key: "kito_outfit_explorer", name: "Kito's explorer outfit", kind: "cosmetic" },
  { level: 25, key: "app_icon_night", name: "the night app icon", kind: "cosmetic" },
  { level: 30, key: "profile_frame_gold", name: "a gold profile frame", kind: "cosmetic" },
  { level: 40, key: "kito_outfit_champion", name: "Kito's champion outfit", kind: "cosmetic" },
  { level: 50, key: "profile_frame_diamond", name: "a diamond profile frame", kind: "cosmetic" },
];

// ─── shop ────────────────────────────────────────────────────────────────────

export type ShopItemId =
  | "streak_freeze"
  | "streak_restore"
  | "double_xp_30"
  | "extra_course"
  | "extra_quiz_questions"
  | "pro_pass_24h";

export interface ShopItemConfig {
  id: ShopItemId;
  name: string;
  description: string;
  price: number;
  /** Max purchases per league week (Monday 00:00 UTC), null = no weekly limit. */
  weeklyLimit: number | null;
  /** Rolling window limit in days (used by the Pro pass), null = none. */
  rollingLimitDays: number | null;
  /** Shown only to users who are not Pro. */
  freeUsersOnly: boolean;
}

export const XP_PRO_PASS_PLAN = "xp_pass_24h";
export const DOUBLE_XP_POWER_UP_ID = "double-xp-30";

export const SHOP_CONFIG = {
  doubleXpMinutes: 30,
  extraCourseAmount: 1,
  extraQuizQuestionsAmount: 25,
  proPassHours: 24,
  /**
   * Plan label written to User.plan / User.subscriptionPlan while a pass runs.
   * Must NOT contain "lifetime" or "promo": the expiry sweep treats those as
   * protected grants and never revokes them.
   */
  proPassPlan: XP_PRO_PASS_PLAN,
  items: {
    streak_freeze: {
      id: "streak_freeze",
      name: "Streak freeze",
      description: "Covers one missed day so your streak survives.",
      price: 100,
      weeklyLimit: 2,
      rollingLimitDays: null,
      freeUsersOnly: false,
    },
    streak_restore: {
      id: "streak_restore",
      name: "Streak restore",
      description: "Brings back a streak that broke in the last 48 hours.",
      price: 200,
      weeklyLimit: 1,
      rollingLimitDays: null,
      freeUsersOnly: false,
    },
    double_xp_30: {
      id: "double_xp_30",
      name: "Double XP · 30 minutes",
      description: "Every learning award pays 2× for the next 30 minutes.",
      price: 150,
      weeklyLimit: 5,
      rollingLimitDays: null,
      freeUsersOnly: false,
    },
    extra_course: {
      id: "extra_course",
      name: "+1 course",
      description: "Adds one course to your free allowance, for good.",
      price: 250,
      weeklyLimit: 2,
      rollingLimitDays: null,
      freeUsersOnly: true,
    },
    extra_quiz_questions: {
      id: "extra_quiz_questions",
      name: "+25 quiz questions",
      description: "Adds 25 quiz questions to your free allowance, for good.",
      price: 120,
      weeklyLimit: 3,
      rollingLimitDays: null,
      freeUsersOnly: true,
    },
    pro_pass_24h: {
      id: "pro_pass_24h",
      name: "Pro pass · 24 hours",
      description: "Unlimited courses and videos for a day.",
      price: 1000,
      weeklyLimit: null,
      rollingLimitDays: 7,
      freeUsersOnly: true,
    },
  } as Record<ShopItemId, ShopItemConfig>,
} as const;

// ─── weekly leagues ──────────────────────────────────────────────────────────

export const LEAGUE_TIERS = ["Bronze", "Silver", "Gold", "Platinum", "Diamond"] as const;
export type LeagueTierName = (typeof LEAGUE_TIERS)[number];

export const LEAGUE_CONFIG = {
  /**
   * ONE boundary for everyone: the league week runs Monday 00:00:00 UTC to the
   * next Monday 00:00:00 UTC ("Sunday 24:00 UTC"). Pushes translate the closing
   * instant into the user's local time; the boundary itself never moves.
   */
  timezone: "UTC",
  cohortSize: 20,
  promoteCount: 3,
  relegateCount: 3,
  /** A cohort this size or larger uses the full 3-up / 3-down zones. */
  fullZonesFromSize: 9,
  /** Missing a whole week drops a user one tier per missed week when they come back. */
  inactiveWeekDemotion: true,
  /** A stalled rollover can be picked up again after this long. */
  rolloverLockMinutes: 30,
} as const;

// ─── pushes + live activities ────────────────────────────────────────────────

export const XP_PUSH_CONFIG = {
  /** Local quiet hours for the economy pushes (end exclusive). */
  quietStartHour: 22,
  quietEndHour: 7,
  /** Max league pushes per user per local day. */
  maxLeaguePerDay: 2,
  /** "{name} just passed you" / "slipped out of the top 3": max per local day. */
  maxPassedPerDay: 1,
  /** How many overtaken members hear about one award. */
  maxPassedRecipientsPerAward: 3,
  /** Users inactive longer than this get only the Monday new-week push. */
  inactiveDays: 7,
  /** Hours between the result push and the new-week push on Monday. */
  mondayGapHours: 3,
  /** Final-hour push: only when the gap to 1st is at most this (a 10-minute session). */
  finalHourMaxGap: 80,
  /** Local hour window for "Your double XP is still unused" (end exclusive). */
  doubleUnusedHourStart: 19,
  doubleUnusedHourEnd: 21,
  /** "{gap} XP to Level {n}": only when one quiz gets you there. */
  nearLevelMaxGap: 60,
  /** Coins / shop nudges: at most one of each per this many days. */
  coinNudgeEveryDays: 7,
  /** Minimum streak worth protecting in the freeze nudge. */
  freezeNudgeMinStreak: 3,
  proPassEndingHours: 2,
  /** Live Activities. */
  leagueLiveHours: 3,
  /** "Within reach of promotion": XP behind the last promotion place. */
  leagueLiveReachXp: 150,
  proPassLiveHours: 3,
  tickBatchSize: 2000,
} as const;
