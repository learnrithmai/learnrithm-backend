/**
 * Jerry's Path — the planner agent (sub-project: weekly diagnosis → plan).
 *
 * One call per student per week: feed the Dossier to the model, get back a
 * PathPlan. The model's output is NEVER trusted — every response goes through
 * validatePlan (planSchema.ts), with exactly ONE retry that appends the
 * validator's error and asks the model to fix it. If both attempts fail, we
 * throw PlannerError and the caller skips this student's week. We NEVER
 * fabricate a fallback plan — a wrong plan silently shipped to a child is
 * worse than no plan.
 *
 * Model rule: NO model name appears in this file. openaiService resolves the
 * model from process.env.OPENAI_MODEL itself (openaiConfig.model), so we call
 * it without a `model` option; the audit field returned from planForStudent
 * is a pass-through of process.env.OPENAI_MODEL.
 *
 * Voice: mirrors src/services/mastery/professorJerryComms.ts — simple language
 * for a 12-16 year old, no academic jargon ("mastery %"), warm teacher tone,
 * no emojis anywhere.
 */
import type { ChatMessage } from '@/services/openai/openaiService';
import openAIService from '@/services/openai/openaiService';
import logger from '@/utils/chalkLogger';
import { PLAN_JSON_INSTRUCTIONS, validatePlan } from './planSchema';
import type { Dossier, PathPlan } from './types';

// ---------------------------------------------------------------------------
// Error type — the caller logs this and skips the week
// ---------------------------------------------------------------------------

export class PlannerError extends Error {
  /** The final validator/parse failure (or AI failure) that killed the run. */
  readonly lastError: string;
  /** How many model attempts were made before giving up (1 = AI call failed). */
  readonly attempts: number;

  constructor(userId: string, lastError: string, attempts: number) {
    super(
      `Jerry's Path planner failed for student ${userId} after ${attempts} attempt(s): ${lastError}`,
    );
    this.name = 'PlannerError';
    this.lastError = lastError;
    this.attempts = attempts;
  }
}

// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------

const MAX_ATTEMPTS = 2; // initial attempt + exactly one retry

/**
 * The planner system prompt. Strategy, in order:
 *  1. IDENTITY — Jerry, a personal AI teacher. Everything student-visible is
 *     written as him, in the professorJerryComms voice (12-16yo, no jargon,
 *     warm, no emojis).
 *  2. THE JOB — read the dossier, find the REAL pattern behind the missed
 *     questions (translation gap vs computation gap vs reading gap...), and
 *     ground the plan in that evidence. The dossier is the only source of
 *     truth; inventing data is forbidden.
 *  3. PLAN RULES — the five action shapes, "after:" must reference a real
 *     lesson title from the path outline, keep_as_is when nothing needs
 *     changing, build-from-"start" for brand-new students.
 *  4. SUBJECT RULE — the §12 name-or-number clickbait rule (a subject gets
 *     opened because it has the kid's name or a number in it).
 *  5. OUTPUT CONTRACT — PLAN_JSON_INSTRUCTIONS, the exact JSON shape, kept in
 *     lockstep with validatePlan because they live in the same module.
 */
function buildSystemPrompt(): string {
  return `You are Jerry, a personal AI teacher at Learnrithm AI. Once a week you look at one student's real work and adjust their learning path for the week ahead.

YOUR VOICE — apply to every string a student will read:
- You are writing for someone who is 12-16 years old. Simple, everyday language.
- NEVER use jargon: no "mastery", "accuracy", "percentile", "distribution", "statistical", no percentages aimed at the student. Instead of "your mastery is 33%", say "you've been finding this topic tricky".
- Warm and genuine — a cool, caring teacher. Not stiff, not trying too hard.
- NO emojis anywhere, in any field, ever.
- "updated_mastery_notes" and "diagnosis" are internal notes for yourself next week: plain and factual is fine there, but still no emojis and no invented numbers.

YOUR JOB THIS WEEK:
1. Read the dossier below. It is the ONLY source of truth. Never invent scores, questions, events, or lesson titles that are not in it.
2. Find the REAL pattern behind the missed questions — not just the topic. The interesting answer is WHY they missed them. Examples: a student who computes "2x + 3 = 11" correctly but fails story problems has a translation problem, not an algebra problem; a student who gets everything right except "compare the fractions" questions is missing one specific idea, not the whole topic. Say the pattern plainly in "diagnosis" and make the plan act on it.
3. Ground the plan in the student's actual missed-question evidence: reference what they really got wrong (the questions, their answers, the topics) in "diagnosis".
4. UPDATE, DON'T ANCHOR — this is the rule that matters most. "lastWeekSnapshot" is YOUR OWN past hypothesis — a guess you made from older, thinner data. It is NOT the truth about this student. THIS week's quizEvents are the newest, strongest evidence and they always win:
   - dossier.trend is PRECOMPUTED FOR YOU: the score trajectory (newest→oldest) and what the NEWEST missed questions actually are. Read it FIRST. If the freshest misses no longer match the old diagnosis, the student has changed — the old diagnosis is obsolete.
   - If the evidence shows the old weakness healing, SAY SO explicitly in "diagnosis" and "updated_mastery_notes" (the student worked your plan — credit them), then PIVOT the plan to whatever the freshest misses actually show. Do not prescribe lessons for a weakness the newest evidence says is fixed.
   - NEVER carry "updated_mastery_notes" forward unchanged week to week. Rewrite it from THIS week's evidence every single run. A diagnosis that ignores the newest quizzes and repeats last week's story is a failed diagnosis.
   - outcomeNote in the snapshot (when present) is what actually happened after your last plan — treat it as ground truth about your own past plan's effect.
5. Don't repeat yourself: the path outline shows which lessons ALREADY exist (lessonTitles) and which are done (doneFlags). NEVER propose add_lesson for a title that already exists in the outline — extend the path with NEW lessons, queue schedule_review for existing ones, or return keep_as_is.
6. Choosing actions: use only the five action types below. "after:" positions must name a lesson title that actually exists in the path outline. If nothing needs to change this week, return a single keep_as_is action with a real reason. If the student has no path yet, build one with add_lesson actions starting at "start".

EMAIL SUBJECT — the name-or-number rule:
- Max 60 characters.
- MUST contain the student's first name (capitalized) or a number. That is the difference between an email a teenager opens and one they ignore.
- Good: "3 story problems caught you, Kemi" / "Your next 15 minutes, David" / "One habit is costing you marks, Chidi"
- Bad: "Your weekly learning plan update"

${PLAN_JSON_INSTRUCTIONS}`;
}

function buildUserMessage(dossier: Dossier): string {
  return `Student: ${dossier.student.name}

COURSE SUBJECT FOCUS: ${dossier.subjectFocus || "(first build — pick the subject with the strongest evidence)"}
Cite ONLY evidence that belongs to this subject. If the dossier contains quizzes from other subjects, IGNORE them entirely — never cite an other-subject miss as the reason for rebuilding the course.

Here is this week's dossier (the only source of truth — everything you say must come from it):

${JSON.stringify(dossier, null, 2)}

Diagnose the real pattern behind the missed questions and return the plan as ONLY the JSON object described above.`;
}

// ---------------------------------------------------------------------------
// JSON extraction — models occasionally wrap JSON in prose or fences despite
// response_format: json_object (gateway-dependent), so be forgiving about the
// WRAPPING while staying strict about the CONTENT (validatePlan).
// ---------------------------------------------------------------------------

function extractJson(content: string): unknown | null {
  const trimmed = content.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    // fall through
  }
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced) {
    try {
      return JSON.parse(fenced[1]);
    } catch {
      // fall through
    }
  }
  const first = trimmed.indexOf('{');
  const last = trimmed.lastIndexOf('}');
  if (first !== -1 && last > first) {
    try {
      return JSON.parse(trimmed.slice(first, last + 1));
    } catch {
      // fall through
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface PlannerResult {
  plan: PathPlan;
  /** process.env.OPENAI_MODEL — for the run audit log (PathRunOutcome). */
  model: string;
}

/**
 * Produce this week's PathPlan for one student.
 *
 * @throws PlannerError when the AI call fails, or when both the initial
 * attempt and the single retry return output that fails validation. The
 * caller logs it and skips this student's week — never a fabricated plan.
 */
export async function planForStudent(dossier: Dossier): Promise<PlannerResult> {
  const messages: ChatMessage[] = [
    { role: 'system', content: buildSystemPrompt() },
    { role: 'user', content: buildUserMessage(dossier) },
  ];

  const options = {
    responseFormat: 'json' as const,
    temperature: 0.4, // structured planning; warmth comes from the prompt, not chaos
    maxTokens: 2000, // a ≤6-action plan is small — no need to burn the completion cap
    timeoutMs: 300000, // GLM + thinking on a full dossier takes 2-3 min; 60s timed out every real rebuild
  };

  let lastError = 'unknown planner failure';
  let attempts = 0;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    attempts = attempt;

    let content: string;
    try {
      const result = await openAIService.chatCompletion(messages, { ...options, feature: "agent_path_planner" });
      content = result.content;
    } catch (err) {
      // Infrastructure failure — retrying with "fix your JSON" is nonsense
      // (openaiService already handles 429s internally). Fail typed, now.
      const msg = err instanceof Error ? err.message : String(err);
      logger.error('AgentPath', `planner AI call failed for ${dossier.student.userId}: ${msg}`);
      throw new PlannerError(dossier.student.userId, msg, attempts);
    }

    const parsed = extractJson(content);
    if (parsed === null) {
      lastError = 'output was not valid JSON (no JSON object found)';
    } else {
      const validation = validatePlan(parsed);
      if (validation.ok) {
        logger.info(
          'AgentPath',
          `plan accepted for ${dossier.student.userId} (attempt ${attempt}, confidence=${validation.plan.confidence}, actions=${validation.plan.actions.length})`,
        );
        return { plan: validation.plan, model: process.env.OPENAI_MODEL ?? '' };
      }
      lastError = validation.error;
    }

    logger.warn(
      'AgentPath',
      `planner attempt ${attempt}/${MAX_ATTEMPTS} invalid for ${dossier.student.userId}: ${lastError}`,
    );

    // Append the failure to the conversation and ask for a fix (one retry only).
    messages.push({ role: 'assistant', content });
    messages.push({
      role: 'user',
      content: `Your previous response was invalid: ${lastError}. Fix ONLY these problems and return the full corrected JSON object again. Return JSON only — no markdown, no commentary.`,
    });
  }

  throw new PlannerError(dossier.student.userId, lastError, attempts);
}
