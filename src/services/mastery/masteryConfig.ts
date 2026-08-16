/** Tunable mastery weights (Foundation §4.4). One source of truth. */
export const MASTERY_CONFIG = {
  RECENT_WINDOW: 10,
  TREND_RECENT: 5,
  CONFIDENCE_SATURATION_AT: 10,
  DECAY_DAYS: 45,
  WEIGHTS: { RECENT: 0.7, HISTORICAL: 0.3 },
  REPEATED_ERROR_PENALTY: 0.12,
  REPEATED_ERROR_THRESHOLD: 3,
  RECENCY_DAMPEN_LOW: 0.6,
  RECENCY_DAMPEN_HIGH: 0.4,
  WEAKNESS_THRESHOLD: 0.5,
  MIN_ATTEMPTS_FOR_TREND: 4,
  DIFFICULTY_FACTOR: { foundation: 0.85, standard: 1.0, intermediate: 1.15, advanced: 1.3, challenge: 1.5 } as Record<string, number>,
} as const;
