/**
 * Professor Jerry adaptive validator (sub-project 5). Strict zod schema for the
 * AI generator's output. Every AI-generated assignment MUST pass this before it
 * is persisted or shown to the student.
 */
import { z } from 'zod';
import { ADAPTIVE_CONFIG as C } from '@/services/mastery/adaptiveConfig';

export const QuestionSchema = z.object({
  type: z.enum(['mcq', 'true_false', 'numeric', 'short_answer', 'essay']),
  prompt: z.string().min(1),
  options: z.array(z.string()).optional(),
  correctAnswer: z.string().optional(),
  acceptableAnswers: z.array(z.string()).optional(),
  points: z.number().int().min(1).default(1),
  difficulty: z.enum(['foundation', 'standard', 'intermediate', 'advanced', 'challenge']),
  explanation: z.string().optional(),
});

/** A reading passage the questions refer to. Defaults to [] (no passage-based questions). */
export const PassageSchema = z.object({
  title: z.string().min(1),
  text: z.string().min(1),
});

export const AssignmentSchema = z.object({
  title: z.string().min(1),
  description: z.string().min(1),
  learningObjective: z.string().min(1),
  estimatedMinutes: z.number().int().min(1).max(180),
  passages: z.array(PassageSchema).default([]),
  questions: z.array(QuestionSchema).min(C.MIN_QUESTIONS).max(C.MAX_QUESTIONS),
});

/** Strict parse — throws ZodError on invalid AI output. */
export function parseGeneratedAssignment(raw: unknown) {
  return AssignmentSchema.parse(raw);
}

/**
 * Deterministic passage-grounding regex. Matches prompts that cite a text the
 * student is supposed to be reading ("the text", "the passage", "according to
 * the text", "the article describes", …). A prompt matching this WITHOUT a
 * corresponding passage is the phantom-passage bug this module guards against.
 */
const PASSAGE_REFERENCE_RE = /the\s+text|the\s+passage|the\s+article|according\s+to\s+the/i;

export function questionReferencesPassage(prompt: string): boolean {
  return PASSAGE_REFERENCE_RE.test(prompt);
}

/** Safe parse — returns { success, data? | error? }. */
export function safeParseGeneratedAssignment(raw: unknown) {
  return AssignmentSchema.safeParse(raw);
}
