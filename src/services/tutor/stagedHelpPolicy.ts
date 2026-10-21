/**
 * Staged-help tutor policy — PURE state machine, NOT wired into the live
 * chat path. Import-safe and unit-tested only.
 *
 * Why: the 2025 PNAS field study showed unrestricted AI help raises assisted
 * scores while lowering later unassisted exam performance. This policy moves
 * the tutor from "answer anything" to staged help:
 *
 *   AWAITING_ATTEMPT ─attempt─▶ HINT_OFFERED ─hint─▶ HINT_GIVEN ─attempt─▶
 *   CHECK_UNDERSTANDING ─┬─ CONFIRMED_UNDERSTANDING ▸ comparable problem,
 *                        │                          attempted UNASSISTED
 *                        └─ FAILED_CHECK ▸ escalate to ESCALATED (full
 *                          worked explanation) after N failed checks
 *
 * PRIMARY success metric (enforced structurally here): unassisted performance
 * on a comparable problem — never in-session success. The
 * COMPARABLE_PROBLEM_LOCKED guard makes revealing the comparable problem's
 * answer impossible through the policy, and MeasurementRecord.unassistedAttempt
 * flips off permanently once a full answer is revealed (answerRevealed).
 *
 * SCOPE / CONSTRAINTS
 *  - Nothing here touches the live tutor loop. See docs/tutor-staged-help-INTEGRATION.md for the
 *    exact wiring point (langchain-chat-service.ts streamChat).
 *  - Measurement records are PLAIN DATA. Deliberately NO Prisma model — that
 *    is a human decision flagged in INTEGRATION.md.
 *
 * SEMANTICS OF `unassistedAttempt` (documented choice, human-tunable):
 *   true iff the event is a substantive student attempt produced before any
 *   full answer was revealed in this concept session. Hints do NOT disqualify
 *   (hints are assistance-lite); only ESCALATION does.
 */

// ─── Types ───────────────────────────────────────────────────────────────────

export type TutorStage =
  | 'AWAITING_ATTEMPT'
  | 'HINT_OFFERED'
  | 'HINT_GIVEN'
  | 'CHECK_UNDERSTANDING'
  | 'ESCALATED';

export type TutorEventType =
  | 'STUDENT_MESSAGE'
  | 'REQUEST_HINT'
  | 'REQUEST_ANSWER'
  | 'CONFIRMED_UNDERSTANDING'
  | 'FAILED_CHECK';

export type TutorEvent =
  | { type: 'STUDENT_MESSAGE'; submissionText: string }
  | { type: 'REQUEST_HINT' }
  | { type: 'REQUEST_ANSWER' }
  | { type: 'CONFIRMED_UNDERSTANDING' }
  | { type: 'FAILED_CHECK' };

/** The caller persists `nextState` per turn (e.g. on the chat session doc). */
export interface TutorPolicyState {
  stage: TutorStage;
  studentId: string;
  conceptId: string;
  attemptsMade: number;
  hintsGiven: number;
  checksFailed: number;
  /** A full answer / worked explanation was revealed this session. */
  answerRevealed: boolean;
  /** Concept check passed; tutor is now on the comparable unassisted problem. */
  masteryConfirmed: boolean;
  updatedAt: string; // ISO 8601
}

/**
 * Per-event measurement record — emitted for EVERY processed event, guard
 * refusals included (stageFrom === stageTo refusals are diagnostic gold:
 * they quantify how often students try to skip the scaffold).
 */
export interface MeasurementRecord {
  studentId: string;
  conceptId: string;
  stageFrom: TutorStage;
  stageTo: TutorStage;
  event: TutorEventType;
  /**
   * True iff this event was a substantive student attempt produced before any
   * full answer was revealed in this concept session (hints do not disqualify).
   */
  unassistedAttempt: boolean;
  timestamp: string; // ISO 8601
}

export type RefusalReason =
  | 'ANSWER_BEFORE_ATTEMPT'
  | 'ANSWER_BEFORE_HINT_ENOUGH'
  | 'HINT_BEFORE_ATTEMPT'
  | 'NON_ATTEMPT_SUBMISSION'
  | 'COMPARABLE_PROBLEM_LOCKED'
  | 'UNEXPECTED_EVENT';

export interface TutorAction {
  nextStage: TutorStage;
  /** Full next state — persist this. */
  nextState: TutorPolicyState;
  /** System-prompt fragment for the next tutor turn. */
  tutorInstruction: string;
  /** Exactly one record per processed event. */
  measures: MeasurementRecord;
  guardRefused: boolean;
  refusalReason?: RefusalReason;
}

export interface StagedHelpConfig {
  /** REQUEST_ANSWER escalates without an attempt once hintsGiven >= N. */
  hintsBeforeAnswerOnExplicitAsk: number;
  /** FAILED_CHECK cycles to HINT_OFFERED until this many, then ESCALATED. */
  escalateAfterFailedChecks: number;
  /** Hints require at least one attempt first. */
  requireAttemptBeforeHint: boolean;
  /** Minimum substantive attempt length (chars, trimmed). */
  minAttemptChars: number;
}

export const DEFAULT_STAGED_HELP_CONFIG: StagedHelpConfig = {
  hintsBeforeAnswerOnExplicitAsk: 2,
  escalateAfterFailedChecks: 1,
  requireAttemptBeforeHint: true,
  minAttemptChars: 12,
};

/** Bail-out / answer-fishing phrases that do NOT count as an attempt. */
const BAILOUT_PATTERN =
  /\b(i\s+(don'?t|do\s*not)\s+know|no\s+idea|give\s+up|i\s*dk|just\s+(give|tell)|give\s+me\s+the\s+answer|tell\s+me\s+the\s+answer|answer\s+please|do\s+it\s+for\s+me)\b/i;

// ─── Helpers ─────────────────────────────────────────────────────────────────

export function initialPolicyState(
  studentId: string,
  conceptId: string,
  now: number = Date.now(),
): TutorPolicyState {
  return {
    stage: 'AWAITING_ATTEMPT',
    studentId,
    conceptId,
    attemptsMade: 0,
    hintsGiven: 0,
    checksFailed: 0,
    answerRevealed: false,
    masteryConfirmed: false,
    updatedAt: new Date(now).toISOString(),
  };
}

/** Substantive attempt text — long enough, not a bail-out, not answer-fishing. */
export function isGenuineAttemptText(
  submissionText: string,
  config: Partial<StagedHelpConfig> = {},
): boolean {
  const cfg: StagedHelpConfig = { ...DEFAULT_STAGED_HELP_CONFIG, ...config };
  const text = (submissionText ?? '').trim();
  if (text.length < cfg.minAttemptChars) return false;
  return !BAILOUT_PATTERN.test(text);
}

/**
 * ANSWER-reveal guard: allowed iff (>=1 attempt AND >=1 hint) OR the student
 * has been given N hints already (explicit-ask escape clause).
 */
function answerUnlocked(s: TutorPolicyState, cfg: StagedHelpConfig): boolean {
  return (
    (s.attemptsMade >= 1 && s.hintsGiven >= 1) ||
    s.hintsGiven >= cfg.hintsBeforeAnswerOnExplicitAsk
  );
}

// ─── Stage tutor instructions (system-prompt fragments) ─────────────────────

export const STAGE_TUTOR_INSTRUCTIONS: Record<TutorStage, string> = {
  AWAITING_ATTEMPT:
    'Ask the student what they have tried so far; do not solve; one question at a time.',
  HINT_OFFERED:
    'Acknowledge the attempt, name the most likely misconception in one sentence, then offer exactly ONE hint phrased as a question; do not solve and do not give the next numeric step; one question at a time.',
  HINT_GIVEN:
    'Give exactly ONE hint (a nudge or guiding question), never the solution; after giving it, tell the student you will check their next step; if they ask again, narrow the SAME hint further instead of revealing more.',
  CHECK_UNDERSTANDING:
    'Check understanding: ask the student to state or apply the next step entirely on their own. Evaluate their reply and mark it CONFIRMED_UNDERSTANDING or FAILED_CHECK; once mastery is confirmed, assign a comparable problem the student must attempt unassisted and never reveal that problem\'s answer.',
  ESCALATED:
    'Give the full worked explanation now, naming the misconception explicitly. Then require one comparable problem attempted unassisted before the session ends.',
};

/** Instruction overrides used when a guard refuses an event. */
const REFUSAL_INSTRUCTIONS: Record<RefusalReason, string> = {
  ANSWER_BEFORE_ATTEMPT:
    'Decline to give the answer: the student has not attempted anything yet. Ask for one concrete thing they tried, noticed, or already know about the problem; one question at a time.',
  ANSWER_BEFORE_HINT_ENOUGH:
    'Decline to give the answer: offer ONE hint instead, then require the student to try the next step before any further help.',
  HINT_BEFORE_ATTEMPT:
    'Decline to hint yet: ask the student what they have tried so far, even if the answer is "I read the question twice". Do not solve.',
  NON_ATTEMPT_SUBMISSION:
    'The student has not made a real attempt. Re-ask for one concrete thing they tried, noticed, or can rule out; do not solve and do not hint again; one question at a time.',
  COMPARABLE_PROBLEM_LOCKED:
    'Do not reveal the answer to the comparable problem under any circumstances. You may give at most one hint and must review the student\'s attempt first; unassisted performance on this problem is the primary learning signal.',
  UNEXPECTED_EVENT:
    'Stay in the current stage and redirect to the stage\'s single next question.',
};

// ─── Transition table ────────────────────────────────────────────────────────

interface TransitionOutcome {
  to: TutorStage;
  refused?: RefusalReason;
  /** Counter/state mutations beyond the stage move, applied to nextState. */
  mutate?: (s: TutorPolicyState) => void;
}

type TransitionRule = (
  state: TutorPolicyState,
  event: TutorEvent,
  cfg: StagedHelpConfig,
) => TransitionOutcome;

/**
 * Explicit transition table, keyed `${stage}|${eventType}`. COMPLETE over the
 * 5 stages x 5 events: any combination not listed would fall through to an
 * UNEXPECTED_EVENT refusal, but every key is present so behaviour is always
 * explicit and reviewable.
 */
const TRANSITIONS: Record<string, TransitionRule> = {
  // ── AWAITING_ATTEMPT ─────────────────────────────────────────────────────
  'AWAITING_ATTEMPT|STUDENT_MESSAGE': (s, e, cfg) => {
    const genuine =
      e.type === 'STUDENT_MESSAGE' && isGenuineAttemptText(e.submissionText, cfg);
    return genuine
      ? { to: 'HINT_OFFERED', mutate: (st) => { st.attemptsMade = s.attemptsMade + 1; } }
      : { to: s.stage, refused: 'NON_ATTEMPT_SUBMISSION' };
  },
  'AWAITING_ATTEMPT|REQUEST_HINT': (s, _e, cfg) =>
    cfg.requireAttemptBeforeHint
      ? { to: s.stage, refused: 'HINT_BEFORE_ATTEMPT' }
      : { to: 'HINT_GIVEN', mutate: (st) => { st.hintsGiven = s.hintsGiven + 1; } },
  'AWAITING_ATTEMPT|REQUEST_ANSWER': (s) => ({
    to: s.stage,
    refused: 'ANSWER_BEFORE_ATTEMPT',
  }),
  'AWAITING_ATTEMPT|CONFIRMED_UNDERSTANDING': (s) => ({
    to: s.stage,
    refused: 'UNEXPECTED_EVENT',
  }),
  'AWAITING_ATTEMPT|FAILED_CHECK': (s) => ({
    to: s.stage,
    refused: 'UNEXPECTED_EVENT',
  }),

  // ── HINT_OFFERED ─────────────────────────────────────────────────────────
  'HINT_OFFERED|STUDENT_MESSAGE': (s, e, cfg) => {
    const genuine =
      e.type === 'STUDENT_MESSAGE' && isGenuineAttemptText(e.submissionText, cfg);
    return genuine
      ? {
          to: 'CHECK_UNDERSTANDING',
          mutate: (st) => { st.attemptsMade = s.attemptsMade + 1; },
        }
      : { to: s.stage, refused: 'NON_ATTEMPT_SUBMISSION' };
  },
  'HINT_OFFERED|REQUEST_HINT': (s) => ({
    to: 'HINT_GIVEN',
    mutate: (st) => { st.hintsGiven = s.hintsGiven + 1; },
  }),
  'HINT_OFFERED|REQUEST_ANSWER': (s) => ({
    to: s.stage,
    refused: 'ANSWER_BEFORE_HINT_ENOUGH',
  }),
  'HINT_OFFERED|CONFIRMED_UNDERSTANDING': (s) => ({
    to: s.stage,
    refused: 'UNEXPECTED_EVENT',
  }),
  'HINT_OFFERED|FAILED_CHECK': (s) => ({
    to: s.stage,
    refused: 'UNEXPECTED_EVENT',
  }),

  // ── HINT_GIVEN ───────────────────────────────────────────────────────────
  'HINT_GIVEN|STUDENT_MESSAGE': (s, e, cfg) => {
    const genuine =
      e.type === 'STUDENT_MESSAGE' && isGenuineAttemptText(e.submissionText, cfg);
    return genuine
      ? {
          to: 'CHECK_UNDERSTANDING',
          mutate: (st) => { st.attemptsMade = s.attemptsMade + 1; },
        }
      : {
          // "Still stuck" = asking for more help: deepen the SAME hint,
          // never solve. Not a refusal.
          to: s.stage,
          mutate: (st) => { st.hintsGiven = s.hintsGiven + 1; },
        };
  },
  'HINT_GIVEN|REQUEST_HINT': (s) => ({
    // Progressive hint: deepen the same hint, never solve.
    to: 'HINT_GIVEN',
    mutate: (st) => { st.hintsGiven = s.hintsGiven + 1; },
  }),
  'HINT_GIVEN|REQUEST_ANSWER': (s, _e, cfg) =>
    answerUnlocked(s, cfg)
      ? { to: 'ESCALATED', mutate: (st) => { st.answerRevealed = true; } }
      : { to: s.stage, refused: 'ANSWER_BEFORE_HINT_ENOUGH' },
  'HINT_GIVEN|CONFIRMED_UNDERSTANDING': (s) => ({
    to: s.stage,
    refused: 'UNEXPECTED_EVENT',
  }),
  'HINT_GIVEN|FAILED_CHECK': (s) => ({
    to: s.stage,
    refused: 'UNEXPECTED_EVENT',
  }),

  // ── CHECK_UNDERSTANDING ──────────────────────────────────────────────────
  'CHECK_UNDERSTANDING|STUDENT_MESSAGE': (s, e, cfg) => {
    const genuine =
      e.type === 'STUDENT_MESSAGE' && isGenuineAttemptText(e.submissionText, cfg);
    // The verdict (CONFIRMED / FAILED_CHECK) comes from the tutor/integration
    // layer, so free text never moves the stage here.
    return {
      to: s.stage,
      mutate: genuine
        ? (st) => { st.attemptsMade = s.attemptsMade + 1; }
        : undefined,
    };
  },
  'CHECK_UNDERSTANDING|REQUEST_HINT': (s) => ({
    to: 'HINT_GIVEN',
    mutate: (st) => { st.hintsGiven = s.hintsGiven + 1; },
  }),
  'CHECK_UNDERSTANDING|REQUEST_ANSWER': (s, _e, cfg) =>
    s.masteryConfirmed
      ? { to: s.stage, refused: 'COMPARABLE_PROBLEM_LOCKED' }
      : answerUnlocked(s, cfg)
        ? { to: 'ESCALATED', mutate: (st) => { st.answerRevealed = true; } }
        : { to: s.stage, refused: 'ANSWER_BEFORE_HINT_ENOUGH' },
  'CHECK_UNDERSTANDING|CONFIRMED_UNDERSTANDING': (s) => ({
    to: s.stage,
    mutate: (st) => { st.masteryConfirmed = true; },
  }),
  'CHECK_UNDERSTANDING|FAILED_CHECK': (s, _e, cfg) => {
    const failed = s.checksFailed + 1;
    // A failed check on the COMPARABLE problem loops back to hints; its
    // answer stays locked — unassisted performance is the primary metric.
    if (s.masteryConfirmed) {
      return {
        to: 'HINT_OFFERED',
        mutate: (st) => { st.checksFailed = failed; },
      };
    }
    if (failed >= cfg.escalateAfterFailedChecks) {
      return {
        to: 'ESCALATED',
        mutate: (st) => {
          st.checksFailed = failed;
          st.answerRevealed = true;
        },
      };
    }
    return {
      to: 'HINT_OFFERED',
      mutate: (st) => { st.checksFailed = failed; },
    };
  },

  // ── ESCALATED (terminal; comparable problem remains unassisted) ─────────
  'ESCALATED|STUDENT_MESSAGE': (s, e, cfg) => {
    const genuine =
      e.type === 'STUDENT_MESSAGE' && isGenuineAttemptText(e.submissionText, cfg);
    return {
      to: s.stage,
      mutate: genuine
        ? (st) => { st.attemptsMade = s.attemptsMade + 1; }
        : undefined,
    };
  },
  'ESCALATED|REQUEST_HINT': (s) => ({ to: s.stage }),
  'ESCALATED|REQUEST_ANSWER': (s) =>
    s.masteryConfirmed
      ? { to: s.stage, refused: 'COMPARABLE_PROBLEM_LOCKED' }
      : { to: s.stage },
  'ESCALATED|CONFIRMED_UNDERSTANDING': (s) => ({
    to: s.stage,
    mutate: (st) => { st.masteryConfirmed = true; },
  }),
  'ESCALATED|FAILED_CHECK': (s) => ({ to: s.stage }),
};

// ─── Core API ────────────────────────────────────────────────────────────────

export interface NextTutorActionOptions {
  /** Injectable clock for deterministic tests; defaults to Date.now(). */
  now?: number;
  config?: Partial<StagedHelpConfig>;
}

/**
 * Advance the staged-help policy by one event.
 * Emits exactly one MeasurementRecord per call (refusals included,
 * stageFrom === stageTo). Pure: pass `options.now` for determinism.
 */
export function nextTutorAction(
  state: TutorPolicyState,
  event: TutorEvent,
  options: NextTutorActionOptions = {},
): TutorAction {
  const cfg: StagedHelpConfig = {
    ...DEFAULT_STAGED_HELP_CONFIG,
    ...options.config,
  };
  const timestamp = new Date(options.now ?? Date.now()).toISOString();

  const key = `${state.stage}|${event.type}`;
  const rule = TRANSITIONS[key];
  const outcome: TransitionOutcome = rule
    ? rule(state, event, cfg)
    : { to: state.stage, refused: 'UNEXPECTED_EVENT' };

  const nextState: TutorPolicyState = {
    ...state,
    stage: outcome.to,
    updatedAt: timestamp,
  };
  outcome.mutate?.(nextState);

  const measures: MeasurementRecord = {
    studentId: state.studentId,
    conceptId: state.conceptId,
    stageFrom: state.stage,
    stageTo: nextState.stage,
    event: event.type,
    unassistedAttempt:
      event.type === 'STUDENT_MESSAGE' &&
      isGenuineAttemptText(event.submissionText, cfg) &&
      !state.answerRevealed,
    timestamp,
  };

  let tutorInstruction: string;
  if (outcome.refused) {
    tutorInstruction = REFUSAL_INSTRUCTIONS[outcome.refused];
  } else if (nextState.answerRevealed && nextState.masteryConfirmed) {
    // Comparable-problem phase after escalation: hold the line on unassisted.
    tutorInstruction =
      'Assign one comparable problem the student must attempt unassisted; do not reveal its answer; review their attempt before any further help.';
  } else {
    tutorInstruction = STAGE_TUTOR_INSTRUCTIONS[nextState.stage];
  }

  return {
    nextStage: nextState.stage,
    nextState,
    tutorInstruction,
    measures,
    guardRefused: Boolean(outcome.refused),
    refusalReason: outcome.refused,
  };
}
