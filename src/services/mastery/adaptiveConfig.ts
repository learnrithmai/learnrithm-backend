/**
 * Professor Jerry — Adaptive engine config (sub-project 5). One source of truth.
 */
export const ADAPTIVE_CONFIG = {
  PROMPT_VERSION: 'adaptive-engine-v1',

  // Generation sizing
  DEFAULT_QUESTION_COUNT: 5,
  MIN_QUESTIONS: 3,
  MAX_QUESTIONS: 8,

  // Lifecycle
  DEFAULT_DUE_DAYS: 7,

  // Mastery bands → reason / type / difficulty selection
  WEAK_MASTERY_THRESHOLD: 0.5, // below = "weak" (remediation candidates)
  STRONG_MASTERY_THRESHOLD: 0.85, // above = mastered (spaced review / challenge)
  MIN_ATTEMPTS_FOR_WEAKNESS: 2, // need ≥ this many attempts to call it a weakness

  /**
   * Ordered mastery bands. The planner picks the first band whose `max` exceeds
   * the concept's mastery. Lower mastery → remediation/foundation; higher → challenge.
   */
  REASON_BY_MASTERY: [
    { max: 0.35, reason: 'PERSISTENT_WEAKNESS', type: 'remediation', difficulty: 'foundation' },
    { max: 0.5, reason: 'RECENT_FAILURE', type: 'reinforcement', difficulty: 'standard' },
    { max: 0.7, reason: 'REINFORCEMENT', type: 'concept_check', difficulty: 'intermediate' },
    { max: 0.85, reason: 'SPACED_REVIEW', type: 'spaced_review', difficulty: 'advanced' },
    { max: 1.01, reason: 'MASTERY_CHALLENGE', type: 'challenge', difficulty: 'challenge' },
  ] as const,

  // AI generation
  MODEL: undefined as string | undefined, // inherit openAIService default (OPENAI_MODEL)
  MAX_TOKENS: 4000, // cost ceiling per call — a 5-question JSON w/ explanations ~1000; reading-comprehension assignments may add 2-3 passages × up to 350 words (~1400 tokens), which truncated at the old 1600 ceiling
  TIMEOUT_MS: 120000,
  GENERATION_RETRIES: 1, // one zod-failure retry (re-prompt)
} as const;
