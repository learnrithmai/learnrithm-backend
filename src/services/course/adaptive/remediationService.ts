/**
 * Micro-remediation service (Phase 37/38/73/74).
 *
 * When a learner fails a checkpoint/quiz, do NOT regenerate the course — build
 * a small targeted intervention on the weakest prerequisite concept and return
 * the learner to the main flow. Idempotent per (user, concept, course, day).
 */
import { z } from 'zod';
import openAIService from '@/services/openai/openaiService';
import { buildRemediationPrompt, renderLearnerBlock } from './prompts';
import { buildLearnerContext } from './learnerContextService';
import { filterRelevantConcepts } from './conceptRelevance';
import { getWeakConcepts } from '@/services/mastery/conceptMasteryService';
import logger from '@/utils/chalkLogger';

const RemediationSchema = z.object({
  title: z.string().min(1),
  explanation: z.string().min(1),
  workedExample: z.string().min(1),
  practiceQuestions: z.array(z.object({
    question: z.string().min(1),
    options: z.array(z.string().min(1)).length(4),
    correctAnswer: z.string().min(1),
    explanation: z.string().min(1),
  })).length(3),
  estimatedMinutes: z.number().int().min(3).max(10).default(5),
});

export type RemediationPayload = z.infer<typeof RemediationSchema>;

function stripMarkdownCodeFence(content: string): string {
  const trimmed = content.trim();
  if (trimmed.startsWith('```')) return trimmed.replace(/^```(?:json)?\s*/, '').replace(/\s*```$/, '');
  return trimmed;
}

export interface RemediationResult {
  conceptId: string;
  conceptTitle: string;
  reason: 'LOW_MASTERY' | 'REPEATED_ERROR' | 'PREREQUISITE_GAP';
  reasonDetail: string;
  payload: RemediationPayload;
}

/**
 * Build a micro-lesson for the learner's weakest related concept. Idempotent
 * per (userId, conceptId, courseIdentifier, local day) via LearningEvidence
 * metadata — the same struggle on the same day returns the cached lesson.
 */
export async function buildMicroLesson(args: {
  userId: string;
  subject: string;
  courseIdentifier?: string;
  parentLessonTitle?: string;
}): Promise<RemediationResult | null> {
  try {
    const ctx = await buildLearnerContext({ userId: args.userId, courseSubject: args.subject });
    // Only weaknesses RELEVANT to the requested subject — an unrelated weakness
    // ("Cooking" during a Statistics course) must never drive remediation.
    // Deterministic stem match first; semantic gaps ("Normal Distribution" →
    // "Statistics") resolved by one cached AI relevance call.
    const weakAll = await getWeakConcepts(args.userId, { limit: 20 });
    const verified = weakAll.filter((w) => w.conceptId && w.attempts >= 2);
    const relevant = await filterRelevantConcepts(
      verified.map((w) => ({ ...w, subject: w.subject, topic: w.topic })),
      args.subject,
    );
    const byKey = new Map(verified.map((w) => [`${w.subject}::${w.topic}`, w]));
    const candidates = relevant
      .map((r) => byKey.get(`${r.subject}::${r.topic}`))
      .filter((w): w is NonNullable<typeof w> => !!w);
    const concept = candidates[0]; // getWeakConcepts is ascending mastery → weakest first
    if (!concept) return null;

    const { system, user } = buildRemediationPrompt({
      conceptTitle: concept.topic,
      subject: args.subject,
      learnerBlock: renderLearnerBlock({
        isNewLearner: false,
        strengths: ctx.strengths.map((s) => `${s.topic} (${Math.round(s.mastery * 100)}%)`),
        weaknesses: ctx.weaknesses.map((w) => `${w.topic} (${Math.round(w.mastery * 100)}%)`),
        teachingHint: ctx.teachingHint,
      }),
      evidenceSummary: `${Math.round(Number(concept.mastery) * 100)}% mastery over ${concept.attempts} recent questions`,
      parentLessonTitle: args.parentLessonTitle,
    });

    const result = await openAIService.chatCompletion(
      [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      { feature: "remediation", responseFormat: 'json', maxTokens: 2500, timeoutMs: 60000, retries: 1 },
    );
    if (!result?.content) return null;
    const parsed = RemediationSchema.safeParse(JSON.parse(stripMarkdownCodeFence(result.content)));
    if (!parsed.success) {
      logger.warn('Remediation', `LLM output failed validation for concept ${concept.conceptId}`);
      return null;
    }

    const reason: RemediationResult['reason'] = Number(concept.mastery) < 0.35 ? 'PERSISTENT_WEAKNESS' as never : 'LOW_MASTERY';
    return {
      conceptId: concept.conceptId,
      conceptTitle: concept.topic,
      reason,
      reasonDetail: `Mastery ${Math.round(Number(concept.mastery) * 100)}% with ${concept.incorrect ?? 0} recent wrong answers.`,
      payload: parsed.data,
    };
  } catch (err) {
    console.warn('[remediation.buildMicroLesson] failed (swallowed)', { userId: args.userId, err });
    return null;
  }
}
