/**
 * AI evidence grader (Phase 36/48/76) — judges HOW WELL a failed answer
 * demonstrates understanding, and classifies the misconception.
 *
 * Design contract:
 *  - NEVER CACHED: every student answer is unique; each call is fresh.
 *  - Called only for FAILED answers with question text (bounded, ≤5 per save)
 *    — correct MCQ answers need no judgment, so no AI spend on them.
 *  - The AI's `understood` score lands as a SEPARATE evidence row (weight 0.8,
 *    less than the objective result) so mastery blends both: the objective
 *    right/wrong fact plus the AI's read of partial understanding. The
 *    deterministic estimator stays the single reproducible source of the 0-1.
 *  - Swallow-safe: any failure means no AI row — mastery falls back to purely
 *    objective evidence, never breaks the quiz save.
 */
import { z } from 'zod';
import openAIService from '@/services/openai/openaiService';
import logger from '@/utils/chalkLogger';

const AssessmentSchema = z.object({
  // Clamp rather than reject: an AI returning 1.7 is signal, not garbage.
  understood: z.preprocess(
    (v) => (typeof v === 'number' ? Math.max(0, Math.min(1, v)) : v),
    z.number().min(0).max(1),
  ),
  errorType: z.enum([
    'CONCEPTUAL_ERROR', 'PROCEDURAL_ERROR', 'CALCULATION_ERROR', 'TERMINOLOGY_ERROR',
    'MISREADING', 'PREREQUISITE_GAP', 'INCOMPLETE_REASONING', 'GUESS', 'UNKNOWN',
  ]),
  misconception: z.string().max(300).optional(),
});

export type AnswerAssessment = z.infer<typeof AssessmentSchema>;

/** Weight of the AI's judgment relative to the objective correct/incorrect row. */
export const AI_EVIDENCE_WEIGHT = 0.8;
/** Max AI calls per quiz save (cost bound). */
export const MAX_ASSESSMENTS_PER_SAVE = 5;

function stripCodeFence(content: string): string {
  const t = content.trim();
  return t.startsWith('```') ? t.replace(/^```(?:json)?\s*/, '').replace(/\s*```$/, '') : t;
}

export interface AssessAnswerInput {
  question?: string | null;
  options?: string[];
  userAnswer?: string | null;
  correctAnswer?: string | null;
  explanation?: string | null;
  concept?: string;
}

/**
 * Assess one failed answer. Returns null on any failure (never throws).
 */
export async function assessAnswer(input: AssessAnswerInput): Promise<AnswerAssessment | null> {
  try {
    if (!input.question?.trim()) return null;
    const lines = [
      input.concept ? `Concept: ${input.concept}` : null,
      `Question: ${input.question}`,
      input.options?.length ? `Options: ${input.options.join(' | ')}` : null,
      `Student's answer: ${input.userAnswer ?? '(no answer)'}`,
      input.correctAnswer ? `Correct answer: ${input.correctAnswer}` : null,
      input.explanation ? `Reference explanation: ${input.explanation}` : null,
    ].filter(Boolean).join('\n');

    const result = await openAIService.chatCompletion(
      [
        {
          role: 'system',
          content:
            'You are an expert assessor of student understanding. The student answered INCORRECTLY. ' +
            'Judge how much understanding their answer demonstrates (not just that it is wrong): a near-miss ' +
            'with the right idea but a slip scores high; a fundamental misunderstanding scores low. ' +
            'Also classify the single dominant error type. Return ONLY JSON: ' +
            '{"understood": <0-1>, "errorType": <one of CONCEPTUAL_ERROR|PROCEDURAL_ERROR|CALCULATION_ERROR|TERMINOLOGY_ERROR|MISREADING|PREREQUISITE_GAP|INCOMPLETE_REASONING|GUESS|UNKNOWN>, "misconception": "<one plain-language sentence>"}',
        },
        { role: 'user', content: lines },
      ],
      { feature: "mastery_grading", responseFormat: 'json', maxTokens: 300, temperature: 0.1, timeoutMs: 20000, retries: 1 },
    );
    if (!result?.content) return null;
    const parsed = AssessmentSchema.safeParse(JSON.parse(stripCodeFence(result.content)));
    if (!parsed.success) {
      logger.warn('AiGrader', `assessment failed validation: ${parsed.error.issues[0]?.message}`);
      return null;
    }
    return {
      ...parsed.data,
      understood: Math.max(0, Math.min(1, parsed.data.understood)),
    };
  } catch (err) {
    logger.warn('AiGrader', `assessment failed (swallowed): ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}
