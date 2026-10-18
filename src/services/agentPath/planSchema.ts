/**
 * Jerry's Path — plan validation + prompt spec.
 *
 * The planner model returns free text; THIS module is the last line of defense
 * between that text and the rest of the pipeline. Nothing crosses into
 * execution or email without passing `validatePlan`. The same module exports
 * `PLAN_JSON_INSTRUCTIONS` — the JSON contract embedded in the planner's system
 * prompt — so the prompt and the validator can never drift apart: the rules
 * the model is told and the rules we enforce are the same rules, in one file.
 *
 * Contracts (LAW): src/services/agentPath/types.ts
 */
import type { PathPlan, PlanAction } from './types';

// ---------------------------------------------------------------------------
// Limits (single source of truth — prompt instructions and validator agree)
// ---------------------------------------------------------------------------

export const MAX_ACTIONS = 6;
export const MAX_STUDENT_MESSAGE_WORDS = 60;
export const MAX_EMAIL_SUBJECT_CHARS = 60;

// ---------------------------------------------------------------------------
// Result type
// ---------------------------------------------------------------------------

export type PlanValidation =
  | { ok: true; plan: PathPlan }
  | { ok: false; error: string };

// ---------------------------------------------------------------------------
// PLAN_JSON_INSTRUCTIONS — the exact JSON the model must return.
// Embedded verbatim in the planner's system prompt (see planner.ts).
// ---------------------------------------------------------------------------

export const PLAN_JSON_INSTRUCTIONS = `OUTPUT FORMAT — return ONLY one JSON object. No markdown fences, no commentary, no text before or after. Exact shape:

{
  "updated_mastery_notes": "<internal note for YOURSELF next week: what to remember about this student>",
  "diagnosis": "<the real pattern behind the missed questions, citing actual evidence from the dossier>",
  "actions": [ ... 1 to ${MAX_ACTIONS} actions ... ],
  "student_message": "<message for the student, max ${MAX_STUDENT_MESSAGE_WORDS} words. AUTHORITATIVE teacher voice: state what you changed and instruct them to do it. Never promotional, never an offer, no gift-framing.>",
  "email_subject": "<email subject, max ${MAX_EMAIL_SUBJECT_CHARS} characters>",
  "confidence": "high" | "medium" | "low"
}

Each action must be EXACTLY one of these five shapes (never invent other types):

- {"type":"add_lesson","topic":"...","objective":"...","difficulty":"easier"|"same"|"harder","position":"start"|"after:<exact title of an existing lesson>"}
- {"type":"remove_lesson","title":"...","reason":"..."}
- {"type":"reorder","title":"...","moveTo":"start"|"end"}
- {"type":"schedule_review","topic":"...","inDays":<whole number of days, 1 or more>}
- {"type":"keep_as_is","reason":"..."}

Hard rules the output is checked against (it will be rejected and you will be asked to fix it):
- at most ${MAX_ACTIONS} actions
- student_message at most ${MAX_STUDENT_MESSAGE_WORDS} words
- email_subject at most ${MAX_EMAIL_SUBJECT_CHARS} characters AND must contain the student's first name (capitalized) or a number
- confidence is exactly "high", "medium" or "low"
- every string is non-empty`;

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

const ACTION_TYPES = ['add_lesson', 'remove_lesson', 'reorder', 'schedule_review', 'keep_as_is'] as const;
const DIFFICULTIES = ['easier', 'same', 'harder'] as const;
const MOVE_TOS = ['start', 'end'] as const;
const CONFIDENCES = ['high', 'medium', 'low'] as const;

const AFTER_PREFIX = 'after:';

const isNonEmptyString = (v: unknown): v is string =>
  typeof v === 'string' && v.trim().length > 0;

const countWords = (s: string): number => s.trim().split(/\s+/).length;

/** A capitalized first-name-like token, e.g. "Kemi", "David". */
const FIRST_NAME_LIKE = /\b[A-Z][a-z]+\b/;
const HAS_DIGIT = /\d/;

/** Validate one action against its types.ts shape; push problems onto errs. */
function checkAction(action: unknown, i: number, errs: string[]): void {
  const at = `actions[${i}]`;
  if (typeof action !== 'object' || action === null || Array.isArray(action)) {
    errs.push(`${at} must be an object`);
    return;
  }
  const a = action as Record<string, unknown>;
  const type = a.type;
  if (!ACTION_TYPES.includes(type as (typeof ACTION_TYPES)[number])) {
    errs.push(
      `${at}.type ${JSON.stringify(type ?? undefined)} is not allowed — must be one of: ${ACTION_TYPES.join(', ')}`,
    );
    return;
  }

  switch (type) {
    case 'add_lesson': {
      if (!isNonEmptyString(a.topic)) errs.push(`${at}.topic must be a non-empty string`);
      if (!isNonEmptyString(a.objective)) errs.push(`${at}.objective must be a non-empty string`);
      if (!DIFFICULTIES.includes(a.difficulty as (typeof DIFFICULTIES)[number])) {
        errs.push(`${at}.difficulty must be one of: ${DIFFICULTIES.join(', ')}`);
      }
      const pos = a.position;
      const positionOk =
        pos === 'start' ||
        (typeof pos === 'string' && pos.startsWith(AFTER_PREFIX) && pos.length > AFTER_PREFIX.length);
      if (!positionOk) {
        errs.push(`${at}.position must be "start" or "after:<existing lesson title>"`);
      }
      break;
    }
    case 'remove_lesson': {
      if (!isNonEmptyString(a.title)) errs.push(`${at}.title must be a non-empty string`);
      if (!isNonEmptyString(a.reason)) errs.push(`${at}.reason must be a non-empty string`);
      break;
    }
    case 'reorder': {
      if (!isNonEmptyString(a.title)) errs.push(`${at}.title must be a non-empty string`);
      if (!MOVE_TOS.includes(a.moveTo as (typeof MOVE_TOS)[number])) {
        errs.push(`${at}.moveTo must be "start" or "end"`);
      }
      break;
    }
    case 'schedule_review': {
      if (!isNonEmptyString(a.topic)) errs.push(`${at}.topic must be a non-empty string`);
      const d = a.inDays;
      if (typeof d !== 'number' || !Number.isInteger(d) || d < 1) {
        errs.push(`${at}.inDays must be a whole number of days >= 1`);
      }
      break;
    }
    case 'keep_as_is': {
      if (!isNonEmptyString(a.reason)) errs.push(`${at}.reason must be a non-empty string`);
      break;
    }
  }
}

/**
 * Rebuild the validated raw object as a real PathPlan. Only called after
 * validation passed, so every branch is safe — but it is written without a
 * single cast so TypeScript proves the mapping matches types.ts.
 */
function toPathPlan(raw: Record<string, unknown>): PathPlan {
  const actions: PlanAction[] = (raw.actions as Record<string, unknown>[]).map((a) => {
    switch (a.type) {
      case 'add_lesson':
        return {
          type: 'add_lesson',
          topic: a.topic as string,
          objective: a.objective as string,
          difficulty: a.difficulty as 'easier' | 'same' | 'harder',
          position: a.position as 'start' | ('after:' & string),
        };
      case 'remove_lesson':
        return { type: 'remove_lesson', title: a.title as string, reason: a.reason as string };
      case 'reorder':
        return { type: 'reorder', title: a.title as string, moveTo: a.moveTo as 'start' | 'end' };
      case 'schedule_review':
        return { type: 'schedule_review', topic: a.topic as string, inDays: a.inDays as number };
      default: // 'keep_as_is' — type already checked in validatePlan
        return { type: 'keep_as_is', reason: a.reason as string };
    }
  });

  return {
    updated_mastery_notes: raw.updated_mastery_notes as string,
    diagnosis: raw.diagnosis as string,
    actions,
    student_message: raw.student_message as string,
    email_subject: raw.email_subject as string,
    confidence: raw.confidence as PathPlan['confidence'],
  };
}

// ---------------------------------------------------------------------------
// Public validator
// ---------------------------------------------------------------------------

/**
 * Validate a raw (JSON-parsed) planner output against the PathPlan contract.
 * Collects ALL problems into one joined error string — the planner appends it
 * verbatim to the retry prompt, so one message should tell the model every
 * thing it got wrong.
 */
export function validatePlan(raw: unknown): PlanValidation {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, error: 'planner output must be a single JSON object' };
  }
  const obj = raw as Record<string, unknown>;
  const errs: string[] = [];

  for (const key of ['updated_mastery_notes', 'diagnosis', 'student_message', 'email_subject'] as const) {
    if (!isNonEmptyString(obj[key])) errs.push(`${key} must be a non-empty string`);
  }

  if (!CONFIDENCES.includes(obj.confidence as (typeof CONFIDENCES)[number])) {
    errs.push(`confidence must be one of: ${CONFIDENCES.join(', ')}`);
  }

  if (!Array.isArray(obj.actions)) {
    errs.push('actions must be an array');
  } else {
    if (obj.actions.length > MAX_ACTIONS) {
      errs.push(`actions must have at most ${MAX_ACTIONS} entries (got ${obj.actions.length})`);
    }
    obj.actions.forEach((a, i) => checkAction(a, i, errs));
  }

  const msg = obj.student_message;
  if (typeof msg === 'string' && msg.trim().length > 0 && countWords(msg) > MAX_STUDENT_MESSAGE_WORDS) {
    errs.push(`student_message must be at most ${MAX_STUDENT_MESSAGE_WORDS} words (got ${countWords(msg)})`);
  }

  const subject = obj.email_subject;
  if (typeof subject === 'string' && subject.trim().length > 0) {
    if (subject.length > MAX_EMAIL_SUBJECT_CHARS) {
      errs.push(`email_subject must be at most ${MAX_EMAIL_SUBJECT_CHARS} characters (got ${subject.length})`);
    }
    const nameOrNumber = FIRST_NAME_LIKE.test(subject) || HAS_DIGIT.test(subject);
    if (!nameOrNumber) {
      errs.push(
        'email_subject violates the name-or-number rule: it must contain the student\'s first name (capitalized) or a number',
      );
    }
  }

  if (errs.length > 0) return { ok: false, error: errs.join('; ') };
  return { ok: true, plan: toPathPlan(obj) };
}
