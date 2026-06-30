// src/validations/quizValidation.ts
import { z } from 'zod';
import { stringNonEmpty } from '@/utils/zodUtils';

// ────────────────────────────────────────────────────────────────
// Quiz Generate Schema
// ────────────────────────────────────────────────────────────────

/**
 * Schema for validating quiz generation requests
 * Used for: POST /ai/generate-quiz
 */
export const quizGenerateSchema = z.object({
  topic: stringNonEmpty().trim(),
  difficulty: z.enum(['beginner', 'intermediate', 'advanced', 'expert']).optional(),
  numberOfQuestions: z.number().int().min(1).max(50).optional(),
  educationLevel: z.string().optional(),
  language: z.string().optional(),
  subtopics: z.array(z.string().min(1)).min(1).optional(),
});

export type QuizGenerateBody = z.infer<typeof quizGenerateSchema>;

// ────────────────────────────────────────────────────────────────
// Topic Identifier Schema
// ────────────────────────────────────────────────────────────────

/**
 * Schema for validating topic identifiers (can be single string or array of strings)
 * Used for: Topic identification and filtering
 */
export const topicIdentifierSchema = z.union([
  stringNonEmpty().trim(),
  z.array(stringNonEmpty().trim()).min(1),
]);

export type TopicIdentifier = z.infer<typeof topicIdentifierSchema>;

// ────────────────────────────────────────────────────────────────
// Topic Complete Schema
// ────────────────────────────────────────────────────────────────

/**
 * Schema for validating topic completion requests
 * Used for: Marking topics/subtopics as complete
 */
export const topicCompleteSchema = z.object({
  subtopic: stringNonEmpty().trim(),
  topics: z
    .union([
      stringNonEmpty().trim(),
      z.array(stringNonEmpty().trim()).optional(),
    ])
    .optional(),
  progress: z.number().min(0).max(100).optional(),
  courseId: stringNonEmpty().trim(),
});

export type TopicCompleteBody = z.infer<typeof topicCompleteSchema>;
