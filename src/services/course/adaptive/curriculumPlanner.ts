/**
 * Personalized Curriculum Planner (Phase 9-13, 52, 53).
 *
 * Two-step planning: (1) deterministic prerequisite/weakness analysis over the
 * learner's verified mastery; (2) ONE structured LLM call that produces the
 * course plan JSON, validated by zod. Planner output drives lesson generation
 * and is persisted in Course.metadata for later adaptation and reporting.
 */
import { z } from 'zod';
import openAIService from '@/services/openai/openaiService';
import costTracker from '@/services/openai/costTracker';
import { buildLearnerContext, describeStrength, describeWeakness, type LearnerContext } from './learnerContextService';
import { buildPlannerPrompt, renderLearnerBlock, PROMPT_VERSIONS } from './prompts';
import logger from '@/utils/chalkLogger';

// ---------------------------------------------------------------------------
// Plan schema (strict)
// ---------------------------------------------------------------------------

export const LessonPlanSchema = z.object({
  title: z.string().min(1),
  objective: z.string().min(1),
  concepts: z.array(z.string().min(1)).min(1).max(5),
  estimatedMinutes: z.number().int().min(5).max(30).default(10),
  difficulty: z.enum(['easy', 'medium', 'hard']).default('medium'),
});

export const ModulePlanSchema = z.object({
  title: z.string().min(1),
  description: z.string().min(1),
  emphasis: z.enum(['standard', 'compressed', 'foundation', 'extra-practice']).default('standard'),
  rationale: z.string().optional().default(''),
  concepts: z.array(z.string().min(1)).default([]),
  lessons: z.array(LessonPlanSchema).min(1).max(6),
});

export const CoursePlanSchema = z.object({
  courseGoal: z.string().min(1),
  targetLevel: z.enum(['beginner', 'intermediate', 'advanced']),
  modules: z.array(ModulePlanSchema).min(1).max(10),
});

export type LessonPlan = z.infer<typeof LessonPlanSchema>;
export type ModulePlan = z.infer<typeof ModulePlanSchema>;
export type CoursePlan = z.infer<typeof CoursePlanSchema>;

// ---------------------------------------------------------------------------
// Deterministic pre-analysis (no LLM): prerequisite gaps
// ---------------------------------------------------------------------------

export interface PriorKnowledgeAnalysis {
  knownConcepts: string[];     // strong + verified → candidates for compression
  gapConcepts: string[];       // weak + verified → candidates for extra practice
  newConcepts: string[];       // in plan but no mastery state
  hasVerifiedHistory: boolean;
}

/** Match plan concepts against learner mastery states by normalized title. */
export function analyzePriorKnowledge(plan: CoursePlan, ctx: LearnerContext): PriorKnowledgeAnalysis {
  const normalize = (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const stateByTitle = new Map<string, LearnerContext['concepts'][number]>();
  for (const c of ctx.concepts) {
    stateByTitle.set(normalize(c.topic), c);
    stateByTitle.set(normalize(c.subject), c);
  }
  const knownConcepts = new Set<string>();
  const gapConcepts = new Set<string>();
  for (const module of plan.modules) {
    for (const concept of module.concepts) {
      const state = stateByTitle.get(normalize(concept));
      if (!state) continue;
      if (state.mastery >= 0.85 && state.confidence >= 0.5) knownConcepts.add(concept);
      else if (state.mastery < MASTERY_THRESHOLD_WEAK && state.attempts >= 2) gapConcepts.add(concept);
    }
  }
  const plannedConcepts = new Set(plan.modules.flatMap((m) => m.concepts));
  const seen = new Set<string>();
  const newConcepts: string[] = [];
  for (const c of plannedConcepts) {
    const n = normalize(c);
    if (seen.has(n)) continue;
    seen.add(n);
    if (!knownConcepts.has(c) && !gapConcepts.has(c) && !stateByTitle.has(n)) newConcepts.push(c);
  }
  return {
    knownConcepts: [...knownConcepts],
    gapConcepts: [...gapConcepts],
    newConcepts,
    hasVerifiedHistory: ctx.concepts.length > 0,
  };
}

const MASTERY_THRESHOLD_WEAK = 0.5;

// ---------------------------------------------------------------------------
// Planner
// ---------------------------------------------------------------------------

export interface PlanCourseInput {
  userId: string;
  course: string;
  subtopic?: string;
  educationLevel: string;
  difficulty: string;
  language: string;
  topicCount: number;
  country?: string;
  school?: string;
  curriculum?: string;
  documentContent?: string;
  focusAreas?: string[];
}

export interface CoursePlanResult {
  plan: CoursePlan;
  learnerContext: LearnerContext;
  priorKnowledge: PriorKnowledgeAnalysis;
  promptVersion: string;
  model: string;
  generationDurationMs: number;
}

function stripMarkdownCodeFence(content: string): string {
  const trimmed = content.trim();
  if (trimmed.startsWith('```')) {
    return trimmed.replace(/^```(?:json)?\s*/, '').replace(/\s*```$/, '');
  }
  return trimmed;
}

/**
 * Plan a personalized course. Falls back to a structured generic plan when the
 * LLM fails or returns invalid JSON — generation must never hard-fail here.
 */
export async function planPersonalizedCourse(input: PlanCourseInput): Promise<CoursePlanResult> {
  const started = Date.now();
  const learnerContext = await buildLearnerContext({
    userId: input.userId,
    courseSubject: input.course,
    focusAreas: input.subtopic ? input.subtopic.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
  });

  const { system, user } = buildPlannerPrompt({
    course: input.course,
    subtopicFocus: input.subtopic,
    educationLevel: input.educationLevel,
    difficulty: input.difficulty,
    language: input.language,
    topicCount: input.topicCount,
    country: input.country,
    school: input.school,
    curriculum: input.curriculum,
    isDocumentBased: !!(input.documentContent && input.documentContent.length > 100),
    documentExcerpt: input.documentContent?.substring(0, 2000),
    learnerBlock: renderLearnerBlock({
      isNewLearner: learnerContext.isNewLearner,
      educationLevel: input.educationLevel,
      strengths: learnerContext.strengths.map(describeStrength),
      weaknesses: learnerContext.weaknesses.map(describeWeakness),
      recentAccuracy: learnerContext.recentAccuracy,
      quizzesTaken: learnerContext.quizzesTaken,
      teachingHint: learnerContext.teachingHint,
    }),
  });

  let plan: CoursePlan | null = null;
  let model = 'fallback';
  try {
    const result = await openAIService.chatCompletion(
      [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      // BUG-004 latency: the planner is ONE small JSON call; on gpt-4o-mini a
      // healthy plan returns well inside 30s. A 90s ceiling meant a wedged
      // planner burned 90s of the 2-minute budget before the structured
      // fallback even started. 60s keeps the quality path, bounds the dead
      // wait, and the deterministic fallback plan still produces a course.
      { feature: "curriculum_planner", responseFormat: 'json', maxTokens: 8000, timeoutMs: 60000, retries: 1 },
    );
    if (result?.content) {
      plan = CoursePlanSchema.safeParse(JSON.parse(stripMarkdownCodeFence(result.content))).data ?? null;
      if (plan) model = result.model;
      void costTracker.track({
        userId: input.userId,
        endpoint: 'adaptive-course/planner',
        model: result.model,
        usage: result.usage,
        durationMs: Date.now() - started,
      }).catch(() => {});
    }
  } catch (err) {
    logger.warn('AdaptivePlanner', `LLM plan failed, using structured fallback: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (!plan) {
    plan = buildFallbackPlan(input, learnerContext);
    model = 'fallback';
  }

  const priorKnowledge = analyzePriorKnowledge(plan, learnerContext);
  return {
    plan,
    learnerContext,
    priorKnowledge,
    promptVersion: PROMPT_VERSIONS.COURSE_PLANNER,
    model,
    generationDurationMs: Date.now() - started,
  };
}

// ---------------------------------------------------------------------------
// Fallback plan — deterministic, still learner-aware
// ---------------------------------------------------------------------------

function buildFallbackPlan(input: PlanCourseInput, ctx: LearnerContext): CoursePlan {
  const weakFirst = ctx.weaknesses.length > 0;
  const moduleTitles = weakFirst
    ? [
        `Foundations of ${input.course}`,
        `Core ${input.course}`,
        `Deep Dive: ${ctx.weaknesses.slice(0, 2).map((w) => w.topic).join(' & ') || input.course}`,
        `Applications of ${input.course}`,
        `Review & Practice`,
      ]
    : [
        `Introduction to ${input.course}`,
        `Core Concepts of ${input.course}`,
        `Intermediate ${input.course}`,
        `Advanced Topics in ${input.course}`,
        `Review & Practice`,
      ];
  const modules: ModulePlan[] = [];
  const count = Math.max(2, Math.min(input.topicCount, moduleTitles.length));
  for (let i = 0; i < count; i++) {
    const emphasis = weakFirst && i === 2 ? 'extra-practice' : 'standard';
    modules.push({
      title: moduleTitles[i],
      description: `${moduleTitles[i]} for a ${input.educationLevel} learner.`,
      emphasis,
      rationale: emphasis === 'extra-practice' ? `Learner has verified weakness in ${ctx.weaknesses.slice(0, 2).map((w) => w.topic).join(', ')}.` : '',
      concepts: [input.course],
      lessons: [
        { title: `${moduleTitles[i]}: Key Ideas`, objective: `Explain the key ideas of ${moduleTitles[i]}.`, concepts: [input.course], estimatedMinutes: 10, difficulty: 'medium' },
        { title: `${moduleTitles[i]}: Worked Examples`, objective: `Apply the ideas of ${moduleTitles[i]} to solved problems.`, concepts: [input.course], estimatedMinutes: 15, difficulty: 'medium' },
      ],
    });
  }
  return {
    courseGoal: `Build working understanding of ${input.course} at ${input.educationLevel} level.`,
    targetLevel: input.difficulty?.toLowerCase() === 'advanced' ? 'advanced' : input.difficulty?.toLowerCase() === 'beginner' ? 'beginner' : 'intermediate',
    modules,
  };
}
