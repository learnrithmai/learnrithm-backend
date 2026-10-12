/**
 * Jerry's Path — planSchema tests.
 * The validator is the LAST LINE OF DEFENSE between the model and the rest of
 * the pipeline: these tests pin every rule the task spec demands.
 */
import { describe, expect, it } from 'vitest';
import {
  PLAN_JSON_INSTRUCTIONS,
  validatePlan,
} from '../planSchema';
import type { PathPlan } from '../types';

/** A plan that passes EVERY rule — one of each action type (5 ≤ 6). */
const validPlan = {
  updated_mastery_notes: 'Algebra computation solid; word-problem translation weak. Review solving-for-x in 3 days.',
  diagnosis: 'Kemi computes 2x + 3 = 11 correctly every time but fails every story problem, so the gap is translating words into equations, not algebra itself.',
  actions: [
    { type: 'add_lesson', topic: 'Turning stories into equations', objective: 'Read a word problem and write the matching equation before solving', difficulty: 'same', position: 'after:What is x' },
    { type: 'remove_lesson', title: 'Advanced factorising', reason: 'Too far ahead while story-problem basics are shaky' },
    { type: 'reorder', title: 'Real-life algebra stories', moveTo: 'start' },
    { type: 'schedule_review', topic: 'Solving for x', inDays: 3 },
    { type: 'keep_as_is', reason: 'Linear equations lessons already match her level' },
  ],
  student_message: 'Hey Kemi, your sums are solid, but the story questions keep tripping you up. I added a lesson that teaches you to turn stories into equations. Three sums this week, then you will fly.',
  email_subject: '3 story problems caught you, Kemi',
  confidence: 'high',
};

const clone = (o: unknown) => JSON.parse(JSON.stringify(o));

describe('validatePlan — happy path', () => {
  it('accepts a plan using every action type and echoes it', () => {
    const r = validatePlan(clone(validPlan));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.plan.actions).toHaveLength(5);
      expect(r.plan.confidence).toBe('high');
      expect(r.plan.diagnosis).toContain('story problem');
    }
  });

  it('accepts exactly 6 actions', () => {
    const p = clone(validPlan);
    p.actions = Array.from({ length: 6 }, (_, i) => ({
      type: 'schedule_review', topic: `Topic ${i}`, inDays: i + 1,
    }));
    const r = validatePlan(p);
    expect(r.ok).toBe(true);
  });
});

describe('validatePlan — top-level shape', () => {
  it('rejects null, arrays and primitives', () => {
    for (const bad of [null, undefined, [], 'plan', 42]) {
      const r = validatePlan(bad);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toMatch(/JSON object/i);
    }
  });

  it('rejects a missing top-level field and names it', () => {
    const p = clone(validPlan);
    delete (p as Record<string, unknown>).diagnosis;
    const r = validatePlan(p);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('diagnosis');
  });

  it('rejects whitespace-only strings', () => {
    const p = clone(validPlan);
    p.student_message = '   ';
    const r = validatePlan(p);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('student_message');
  });

  it('rejects actions that are not an array', () => {
    const p = clone(validPlan);
    (p as Record<string, unknown>).actions = 'do stuff';
    const r = validatePlan(p);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/actions/i);
  });
});

describe('validatePlan — actions', () => {
  it('rejects more than 6 actions', () => {
    const p = clone(validPlan);
    p.actions = Array.from({ length: 7 }, (_, i) => ({
      type: 'schedule_review', topic: `Topic ${i}`, inDays: 1,
    }));
    const r = validatePlan(p);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/6/);
  });

  it('rejects an action type outside the exact menu', () => {
    const p = clone(validPlan);
    p.actions = [{ type: 'move_lesson', title: 'x' }];
    const r = validatePlan(p);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain('move_lesson');
      expect(r.error).toContain('add_lesson'); // names the allowed menu
    }
  });

  it('rejects a non-object action entry', () => {
    const p = clone(validPlan);
    p.actions = ['add a lesson please'];
    const r = validatePlan(p);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/actions\[0\]/);
  });

  it('enforces add_lesson fields: topic, objective, difficulty, position', () => {
    const base = () => ({
      type: 'add_lesson', topic: 'T', objective: 'O', difficulty: 'same', position: 'start',
    });

    for (const key of ['topic', 'objective', 'position']) {
      const p = clone(validPlan);
      const a = base();
      delete (a as Record<string, unknown>)[key];
      p.actions = [a];
      const r = validatePlan(p);
      expect(r.ok, `missing ${key} should fail`).toBe(false);
      if (!r.ok) expect(r.error).toContain(key);
    }

    for (const bad of [{ difficulty: 'impossible' }, { position: 'end' }, { position: 'after:' }, { position: 3 }]) {
      const p = clone(validPlan);
      p.actions = [{ ...base(), ...bad } as unknown as Record<string, unknown>];
      const r = validatePlan(p);
      expect(r.ok, `bad value ${JSON.stringify(bad)} should fail`).toBe(false);
    }

    // "after:<existing title>" is valid
    const p = clone(validPlan);
    p.actions = [{ ...base(), position: 'after:What is x' }];
    expect(validatePlan(p).ok).toBe(true);
  });

  it('enforces remove_lesson fields: title and reason', () => {
    for (const key of ['title', 'reason']) {
      const p = clone(validPlan);
      const a: Record<string, unknown> = { type: 'remove_lesson', title: 'T', reason: 'R' };
      delete a[key];
      p.actions = [a];
      const r = validatePlan(p);
      expect(r.ok, `missing ${key} should fail`).toBe(false);
      if (!r.ok) expect(r.error).toContain(key);
    }
  });

  it('enforces reorder.moveTo ∈ {start, end}', () => {
    for (const moveTo of ['middle', 'END', 1, null]) {
      const p = clone(validPlan);
      p.actions = [{ type: 'reorder', title: 'T', moveTo } as unknown as Record<string, unknown>];
      const r = validatePlan(p);
      expect(r.ok, `moveTo=${JSON.stringify(moveTo)} should fail`).toBe(false);
    }
    const ok = clone(validPlan);
    ok.actions = [{ type: 'reorder', title: 'T', moveTo: 'end' }];
    expect(validatePlan(ok).ok).toBe(true);
  });

  it('enforces schedule_review.inDays as a whole number >= 1', () => {
    for (const inDays of [0, -2, 2.5, '3', null]) {
      const p = clone(validPlan);
      p.actions = [{ type: 'schedule_review', topic: 'T', inDays } as unknown as Record<string, unknown>];
      const r = validatePlan(p);
      expect(r.ok, `inDays=${JSON.stringify(inDays)} should fail`).toBe(false);
    }
    const ok = clone(validPlan);
    ok.actions = [{ type: 'schedule_review', topic: 'T', inDays: 3 }];
    expect(validatePlan(ok).ok).toBe(true);
  });

  it('enforces keep_as_is.reason as non-empty', () => {
    const p = clone(validPlan);
    p.actions = [{ type: 'keep_as_is', reason: '' }];
    const r = validatePlan(p);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('reason');
  });
});

describe('validatePlan — student_message word limit', () => {
  it('accepts exactly 60 words', () => {
    const p = clone(validPlan);
    p.student_message = Array(60).fill('word').join(' ');
    expect(validatePlan(p).ok).toBe(true);
  });

  it('rejects 61 words', () => {
    const p = clone(validPlan);
    p.student_message = Array(61).fill('word').join(' ');
    const r = validatePlan(p);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/60 words/i);
  });
});

describe('validatePlan — email_subject (60 chars + name-or-number rule)', () => {
  it('accepts 60 chars with a name-like token', () => {
    const p = clone(validPlan);
    p.email_subject = 'Kemi ' + 'a'.repeat(55); // exactly 60 chars, "Kemi" capitalized
    expect(p.email_subject.length).toBe(60);
    expect(validatePlan(p).ok).toBe(true);
  });

  it('accepts a digit-bearing subject with no name', () => {
    const p = clone(validPlan);
    p.email_subject = 'your 3 fixes for this week are waiting';
    expect(validatePlan(p).ok).toBe(true);
  });

  it('rejects 61 chars', () => {
    const p = clone(validPlan);
    p.email_subject = '3 ' + 'a'.repeat(59); // 61 chars, has a digit
    const r = validatePlan(p);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/60 (characters|chars)/i);
  });

  it('rejects a subject with no capitalized name-like token and no digit', () => {
    const p = clone(validPlan);
    p.email_subject = 'your weekly plan is ready now';
    const r = validatePlan(p);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/name-or-number|name or number/i);
  });
});

describe('validatePlan — confidence', () => {
  it('accepts high, medium, low', () => {
    for (const confidence of ['high', 'medium', 'low']) {
      const p = clone(validPlan);
      p.confidence = confidence;
      expect(validatePlan(p).ok).toBe(true);
    }
  });

  it('rejects anything else', () => {
    for (const confidence of ['certain', 'HIGH', 'moderate', 0.9]) {
      const p = clone(validPlan);
      p.confidence = confidence as unknown as string;
      const r = validatePlan(p);
      expect(r.ok, `confidence=${JSON.stringify(confidence)} should fail`).toBe(false);
      if (!r.ok) expect(r.error).toContain('confidence');
    }
  });
});

describe('validatePlan — error quality (feeds the retry prompt)', () => {
  it('joins multiple problems into one message', () => {
    const p = clone(validPlan);
    p.confidence = 'certain';
    p.actions = [{ type: 'nope' }];
    const r = validatePlan(p);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain('confidence');
      expect(r.error).toContain('nope');
    }
  });
});

describe('PLAN_JSON_INSTRUCTIONS', () => {
  it('is a string naming every action type and the limits', () => {
    expect(typeof PLAN_JSON_INSTRUCTIONS).toBe('string');
    for (const t of ['add_lesson', 'remove_lesson', 'reorder', 'schedule_review', 'keep_as_is']) {
      expect(PLAN_JSON_INSTRUCTIONS).toContain(t);
    }
    expect(PLAN_JSON_INSTRUCTIONS).toMatch(/60/);      // word + char limits
    expect(PLAN_JSON_INSTRUCTIONS).toMatch(/confidence/i);
    expect(PLAN_JSON_INSTRUCTIONS).toMatch(/JSON/i);
  });
});

// Type-level smoke: a valid raw plan must widen to PathPlan without casts at
// the call site after validation.
describe('validatePlan — typed result', () => {
  it('returns a PathPlan the pipeline can code against', () => {
    const r = validatePlan(clone(validPlan));
    if (r.ok) {
      const plan: PathPlan = r.plan;
      expect(plan.student_message.length).toBeGreaterThan(0);
    } else {
      throw new Error('expected ok');
    }
  });
});
