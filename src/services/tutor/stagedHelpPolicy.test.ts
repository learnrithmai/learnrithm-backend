import { describe, it, expect } from 'vitest';

import {
  DEFAULT_STAGED_HELP_CONFIG,
  STAGE_TUTOR_INSTRUCTIONS,
  initialPolicyState,
  isGenuineAttemptText,
  nextTutorAction,
  type TutorPolicyState,
} from './stagedHelpPolicy';

const FIXED_NOW = 1_760_000_000_000; // deterministic clock
const STUDENT = 'student_123';
const CONCEPT = 'concept_quadratic_equations';

const GENUINE_ATTEMPT =
  'I moved the 5 to the other side and got x squared equals 9, then I squared-rooted both sides';

function fresh(): TutorPolicyState {
  return initialPolicyState(STUDENT, CONCEPT, FIXED_NOW);
}

/** Happy-path driver: attempt -> hint -> check, starting from a fresh state. */
function driveToCheck(state: TutorPolicyState = fresh()): TutorPolicyState {
  let s = nextTutorAction(state, { type: 'STUDENT_MESSAGE', submissionText: GENUINE_ATTEMPT }, { now: FIXED_NOW }).nextState;
  s = nextTutorAction(s, { type: 'REQUEST_HINT' }, { now: FIXED_NOW }).nextState;
  s = nextTutorAction(
    s,
    { type: 'STUDENT_MESSAGE', submissionText: 'Using the hint: the two roots should be 3 and -3' },
    { now: FIXED_NOW },
  ).nextState;
  return s;
}

describe('isGenuineAttemptText', () => {
  it('accepts a substantive attempt', () => {
    expect(isGenuineAttemptText(GENUINE_ATTEMPT)).toBe(true);
  });

  it('rejects bail-out and answer-fishing phrases', () => {
    expect(isGenuineAttemptText("I don't know, just give me the answer")).toBe(false);
    expect(isGenuineAttemptText('idk no idea')).toBe(false);
    expect(isGenuineAttemptText('answer please')).toBe(false);
  });

  it('rejects text shorter than minAttemptChars', () => {
    expect(isGenuineAttemptText('x = 3?')).toBe(false);
    expect(isGenuineAttemptText('   ')).toBe(false);
  });

  it('honours a custom config threshold', () => {
    expect(
      isGenuineAttemptText('x = 3 because 9 roots to 3', { minAttemptChars: 4 }),
    ).toBe(true);
  });
});

describe('happy path: attempt -> hint -> check -> escalate on failed check', () => {
  it('walks the full ladder with correct counters and instructions', () => {
    let s = fresh();

    // 1. Attempt
    const a = nextTutorAction(s, { type: 'STUDENT_MESSAGE', submissionText: GENUINE_ATTEMPT }, { now: FIXED_NOW });
    expect(a.nextStage).toBe('HINT_OFFERED');
    expect(a.nextState.attemptsMade).toBe(1);
    expect(a.tutorInstruction).toBe(STAGE_TUTOR_INSTRUCTIONS.HINT_OFFERED);
    expect(a.guardRefused).toBe(false);
    s = a.nextState;

    // 2. Hint offered -> requested -> given
    const h = nextTutorAction(s, { type: 'REQUEST_HINT' }, { now: FIXED_NOW });
    expect(h.nextStage).toBe('HINT_GIVEN');
    expect(h.nextState.hintsGiven).toBe(1);
    expect(h.tutorInstruction).toBe(STAGE_TUTOR_INSTRUCTIONS.HINT_GIVEN);
    s = h.nextState;

    // 3. Student applies the hint -> check understanding
    const c = nextTutorAction(
      s,
      { type: 'STUDENT_MESSAGE', submissionText: 'Applying the hint I get roots 3 and -3' },
      { now: FIXED_NOW },
    );
    expect(c.nextStage).toBe('CHECK_UNDERSTANDING');
    expect(c.nextState.attemptsMade).toBe(2);
    expect(c.tutorInstruction).toBe(STAGE_TUTOR_INSTRUCTIONS.CHECK_UNDERSTANDING);
    s = c.nextState;

    // 4. Failed check escalates to the full explanation
    const f = nextTutorAction(s, { type: 'FAILED_CHECK' }, { now: FIXED_NOW });
    expect(f.nextStage).toBe('ESCALATED');
    expect(f.nextState.checksFailed).toBe(1);
    expect(f.nextState.answerRevealed).toBe(true);
    expect(f.tutorInstruction).toBe(STAGE_TUTOR_INSTRUCTIONS.ESCALATED);
  });

  it('CONFIRMED_UNDERSTANDING flips masteryConfirmed and keeps the comparable problem unassisted', () => {
    const s = driveToCheck();
    const confirmed = nextTutorAction(s, { type: 'CONFIRMED_UNDERSTANDING' }, { now: FIXED_NOW });
    expect(confirmed.nextStage).toBe('CHECK_UNDERSTANDING');
    expect(confirmed.nextState.masteryConfirmed).toBe(true);
    expect(confirmed.nextState.answerRevealed).toBe(false);
    expect(confirmed.tutorInstruction).toContain('comparable problem');

    // Asking for the answer on the comparable problem is refused — this is
    // the primary-metric guard.
    const answerAttempt = nextTutorAction(
      confirmed.nextState,
      { type: 'REQUEST_ANSWER' },
      { now: FIXED_NOW },
    );
    expect(answerAttempt.guardRefused).toBe(true);
    expect(answerAttempt.refusalReason).toBe('COMPARABLE_PROBLEM_LOCKED');
    expect(answerAttempt.nextStage).toBe('CHECK_UNDERSTANDING');
    expect(answerAttempt.tutorInstruction).toContain('Do not reveal the answer');

    // A failed comparable check loops back to hints, never to the answer.
    const failedComparable = nextTutorAction(
      confirmed.nextState,
      { type: 'FAILED_CHECK' },
      { now: FIXED_NOW },
    );
    expect(failedComparable.nextStage).toBe('HINT_OFFERED');
    expect(failedComparable.nextState.checksFailed).toBe(1);
    expect(failedComparable.nextState.answerRevealed).toBe(false);
  });
});

describe('guard violations', () => {
  it('refuses REQUEST_ANSWER before any attempt', () => {
    const r = nextTutorAction(fresh(), { type: 'REQUEST_ANSWER' }, { now: FIXED_NOW });
    expect(r.guardRefused).toBe(true);
    expect(r.refusalReason).toBe('ANSWER_BEFORE_ATTEMPT');
    expect(r.nextStage).toBe('AWAITING_ATTEMPT');
    expect(r.nextState.answerRevealed).toBe(false);
    expect(r.tutorInstruction).toContain('Decline to give the answer');
  });

  it('refuses REQUEST_ANSWER after an attempt but before any hint', () => {
    const s = nextTutorAction(
      fresh(),
      { type: 'STUDENT_MESSAGE', submissionText: GENUINE_ATTEMPT },
      { now: FIXED_NOW },
    ).nextState;
    const r = nextTutorAction(s, { type: 'REQUEST_ANSWER' }, { now: FIXED_NOW });
    expect(r.guardRefused).toBe(true);
    expect(r.refusalReason).toBe('ANSWER_BEFORE_HINT_ENOUGH');
    expect(r.nextStage).toBe('HINT_OFFERED');
    expect(r.nextState.answerRevealed).toBe(false);
  });

  it('refuses REQUEST_HINT before an attempt when requireAttemptBeforeHint is on', () => {
    const r = nextTutorAction(fresh(), { type: 'REQUEST_HINT' }, { now: FIXED_NOW });
    expect(r.guardRefused).toBe(true);
    expect(r.refusalReason).toBe('HINT_BEFORE_ATTEMPT');
    expect(r.nextStage).toBe('AWAITING_ATTEMPT');
  });

  it('allows REQUEST_HINT before an attempt when requireAttemptBeforeHint is off', () => {
    const r = nextTutorAction(
      fresh(),
      { type: 'REQUEST_HINT' },
      { now: FIXED_NOW, config: { requireAttemptBeforeHint: false } },
    );
    expect(r.guardRefused).toBe(false);
    expect(r.nextStage).toBe('HINT_GIVEN');
    expect(r.nextState.hintsGiven).toBe(1);
  });

  it('refuses non-attempt submissions instead of advancing', () => {
    const r = nextTutorAction(
      fresh(),
      { type: 'STUDENT_MESSAGE', submissionText: "no idea, just tell me the answer" },
      { now: FIXED_NOW },
    );
    expect(r.guardRefused).toBe(true);
    expect(r.refusalReason).toBe('NON_ATTEMPT_SUBMISSION');
    expect(r.nextStage).toBe('AWAITING_ATTEMPT');
    expect(r.nextState.attemptsMade).toBe(0);
    expect(r.measures.unassistedAttempt).toBe(false);
  });

  it('treats a bail-out mid-hint as a request for a deeper hint, never the answer', () => {
    let s = fresh();
    s = nextTutorAction(s, { type: 'STUDENT_MESSAGE', submissionText: GENUINE_ATTEMPT }, { now: FIXED_NOW }).nextState;
    s = nextTutorAction(s, { type: 'REQUEST_HINT' }, { now: FIXED_NOW }).nextState;
    const deeper = nextTutorAction(
      s,
      { type: 'STUDENT_MESSAGE', submissionText: 'still stuck, give me the answer' },
      { now: FIXED_NOW },
    );
    expect(deeper.nextStage).toBe('HINT_GIVEN');
    expect(deeper.nextState.hintsGiven).toBe(2);
    expect(deeper.guardRefused).toBe(false);
    expect(deeper.measures.unassistedAttempt).toBe(false);
  });

  it('unlocks REQUEST_ANSWER only after an attempt AND a hint, or N hints', () => {
    // Attempt + 1 hint -> allowed
    const oneHint = driveToCheck();
    expect(oneHint.hintsGiven).toBe(1);
    const unlocked = nextTutorAction(oneHint, { type: 'REQUEST_ANSWER' }, { now: FIXED_NOW });
    expect(unlocked.guardRefused).toBe(false);
    expect(unlocked.nextStage).toBe('ESCALATED');
    expect(unlocked.nextState.answerRevealed).toBe(true);

    // No attempt, 2 hints -> allowed by the explicit-ask escape clause
    let s = fresh();
    s = nextTutorAction(
      s,
      { type: 'REQUEST_HINT' },
      { now: FIXED_NOW, config: { requireAttemptBeforeHint: false } },
    ).nextState;
    s = nextTutorAction(s, { type: 'REQUEST_HINT' }, { now: FIXED_NOW }).nextState;
    expect(s.hintsGiven).toBe(2);
    const explicitAsk = nextTutorAction(s, { type: 'REQUEST_ANSWER' }, { now: FIXED_NOW });
    expect(explicitAsk.guardRefused).toBe(false);
    expect(explicitAsk.nextStage).toBe('ESCALATED');

    // No attempt, 1 hint -> still locked (below the N=2 default)
    const oneHintNoAttempt = nextTutorAction(
      fresh(),
      { type: 'REQUEST_HINT' },
      { now: FIXED_NOW, config: { requireAttemptBeforeHint: false } },
    ).nextState;
    const locked = nextTutorAction(oneHintNoAttempt, { type: 'REQUEST_ANSWER' }, { now: FIXED_NOW });
    expect(locked.guardRefused).toBe(true);
    expect(locked.nextStage).toBe('HINT_GIVEN');
  });

  it('refuses unexpected check events in early stages', () => {
    for (const eventType of ['CONFIRMED_UNDERSTANDING', 'FAILED_CHECK'] as const) {
      const r = nextTutorAction(fresh(), { type: eventType }, { now: FIXED_NOW });
      expect(r.guardRefused).toBe(true);
      expect(r.refusalReason).toBe('UNEXPECTED_EVENT');
      expect(r.nextStage).toBe('AWAITING_ATTEMPT');
    }
  });

  it('escalateAfterFailedChecks=2 gives one more hint round before escalating', () => {
    let s = driveToCheck();
    const first = nextTutorAction(
      s,
      { type: 'FAILED_CHECK' },
      { now: FIXED_NOW, config: { escalateAfterFailedChecks: 2 } },
    );
    expect(first.nextStage).toBe('HINT_OFFERED');
    expect(first.nextState.answerRevealed).toBe(false);
    // Cycle once more: hint -> attempt -> check -> failed check -> escalate.
    s = nextTutorAction(first.nextState, { type: 'REQUEST_HINT' }, { now: FIXED_NOW }).nextState;
    s = nextTutorAction(
      s,
      { type: 'STUDENT_MESSAGE', submissionText: 'I think the discriminant matters here' },
      { now: FIXED_NOW },
    ).nextState;
    const second = nextTutorAction(
      s,
      { type: 'FAILED_CHECK' },
      { now: FIXED_NOW, config: { escalateAfterFailedChecks: 2 } },
    );
    expect(second.nextStage).toBe('ESCALATED');
    expect(second.nextState.answerRevealed).toBe(true);
  });
});

describe('measurement records', () => {
  it('emits exactly one complete record per event', () => {
    const r = nextTutorAction(
      fresh(),
      { type: 'STUDENT_MESSAGE', submissionText: GENUINE_ATTEMPT },
      { now: FIXED_NOW },
    );
    expect(r.measures).toEqual({
      studentId: STUDENT,
      conceptId: CONCEPT,
      stageFrom: 'AWAITING_ATTEMPT',
      stageTo: 'HINT_OFFERED',
      event: 'STUDENT_MESSAGE',
      unassistedAttempt: true,
      timestamp: new Date(FIXED_NOW).toISOString(),
    });
  });

  it('marks unassistedAttempt false once the answer was revealed', () => {
    const escalated = nextTutorAction(
      driveToCheck(),
      { type: 'FAILED_CHECK' },
      { now: FIXED_NOW },
    );
    expect(escalated.nextState.answerRevealed).toBe(true);

    const post = nextTutorAction(
      escalated.nextState,
      { type: 'STUDENT_MESSAGE', submissionText: GENUINE_ATTEMPT },
      { now: FIXED_NOW },
    );
    expect(post.measures.unassistedAttempt).toBe(false);
    expect(post.measures.stageFrom).toBe('ESCALATED');
    expect(post.measures.stageTo).toBe('ESCALATED');
  });

  it('records guard refusals with stageFrom === stageTo', () => {
    const r = nextTutorAction(fresh(), { type: 'REQUEST_ANSWER' }, { now: FIXED_NOW });
    expect(r.measures.stageFrom).toBe('AWAITING_ATTEMPT');
    expect(r.measures.stageTo).toBe('AWAITING_ATTEMPT');
    expect(r.measures.event).toBe('REQUEST_ANSWER');
    expect(r.measures.unassistedAttempt).toBe(false);
    expect(r.measures.timestamp).toBe(new Date(FIXED_NOW).toISOString());
  });

  it('carries a full auditable trail across the happy path', () => {
    const s0 = fresh();
    const r1 = nextTutorAction(s0, { type: 'STUDENT_MESSAGE', submissionText: GENUINE_ATTEMPT }, { now: FIXED_NOW });
    const r2 = nextTutorAction(r1.nextState, { type: 'REQUEST_HINT' }, { now: FIXED_NOW });
    const r3 = nextTutorAction(
      r2.nextState,
      { type: 'STUDENT_MESSAGE', submissionText: 'Using the hint: roots are 3 and -3' },
      { now: FIXED_NOW },
    );
    const r4 = nextTutorAction(r3.nextState, { type: 'FAILED_CHECK' }, { now: FIXED_NOW });

    const trail = [r1, r2, r3, r4].map((r) => r.measures);
    expect(trail.map((m) => `${m.stageFrom}->${m.stageTo}`)).toEqual([
      'AWAITING_ATTEMPT->HINT_OFFERED',
      'HINT_OFFERED->HINT_GIVEN',
      'HINT_GIVEN->CHECK_UNDERSTANDING',
      'CHECK_UNDERSTANDING->ESCALATED',
    ]);
    expect(trail.map((m) => m.unassistedAttempt)).toEqual([true, false, true, false]);
    for (const m of trail) {
      expect(m.studentId).toBe(STUDENT);
      expect(m.conceptId).toBe(CONCEPT);
      expect(() => new Date(m.timestamp).toISOString()).not.toThrow();
    }
  });
});

describe('defaults and purity', () => {
  it('exposes the documented default config', () => {
    expect(DEFAULT_STAGED_HELP_CONFIG).toEqual({
      hintsBeforeAnswerOnExplicitAsk: 2,
      escalateAfterFailedChecks: 1,
      requireAttemptBeforeHint: true,
      minAttemptChars: 12,
    });
  });

  it('does not mutate the input state', () => {
    const s = fresh();
    const before = JSON.stringify(s);
    nextTutorAction(s, { type: 'STUDENT_MESSAGE', submissionText: GENUINE_ATTEMPT }, { now: FIXED_NOW });
    nextTutorAction(s, { type: 'REQUEST_ANSWER' }, { now: FIXED_NOW });
    expect(JSON.stringify(s)).toBe(before);
  });

  it('falls back to the real clock when none is injected', () => {
    const before = Date.now();
    const r = nextTutorAction(
      fresh(),
      { type: 'REQUEST_HINT' },
      { config: { requireAttemptBeforeHint: false } },
    );
    expect(new Date(r.measures.timestamp).getTime()).toBeGreaterThanOrEqual(before);
  });
});
