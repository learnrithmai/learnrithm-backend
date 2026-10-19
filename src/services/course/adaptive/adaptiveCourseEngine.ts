/**
 * Adaptive Course Engine (Phase 51/52) — orchestrates the personalized course
 * pipeline and produces the same CourseGenerationResult shape the existing
 * job pipeline + mobile app already consume:
 *
 *   learner context → curriculum plan → per-lesson generation (concepts,
 *   objective-aware video, course memory) → legacy topic/subtopic shape.
 *
 * Compatible drop-in for runCourseGeneration's generateTopicsParallel /
 * generateFromDocument stages. Every AI failure degrades gracefully; the job
 * only fails if EVERYTHING fails (matching legacy behaviour).
 */
import jobManager from '@/services/jobs/jobManager';
import { planPersonalizedCourse, type CoursePlan } from './curriculumPlanner';
import { generateLessonContent, registerLessonConcepts, type GeneratedLessonContent } from './lessonGenerator';
import { buildLearnerContext, type LearnerContext } from './learnerContextService';
import { PROMPT_VERSIONS } from './prompts';
import logger from '@/utils/chalkLogger';

// ---------------------------------------------------------------------------
// Types (mirror legacy courseGenerationService)
// ---------------------------------------------------------------------------

export interface CourseGenerationInput {
  course: string;
  subtopic: string;
  educationLevel: string;
  language?: string;
  selectedLevel?: string;
  topicCount?: number;
  documentContent?: string;
  learningMaterials?: { pdf?: boolean; video?: boolean; text?: boolean };
  country?: string;
  school?: string;
  curriculum?: string;
  selectedTopics?: Array<{ id: string; name: string; subtopics: string[] }>;
}

interface GeneratedSubtopic {
  title: string;
  theory: string;
  youtube: string;
  image: string;
  done: boolean;
  quizRequired: boolean;
  quizGenerated: boolean;
  objective?: string;
  concepts?: string[];
  youtubeReason?: string;
  estimatedMinutes?: number;
  difficulty?: string;
}

interface GeneratedTopic {
  title: string;
  subtopics: GeneratedSubtopic[];
  order: number;
  description?: string;
  emphasis?: string;
  rationale?: string;
  concepts?: string[];
  learning_objectives?: string[];
}

export interface AdaptiveGenerationMetadata {
  engine: 'adaptive-course-engine';
  engineVersion: string;
  promptVersion: string;
  plannerModel: string;
  /** The personalized course goal this course was planned around. */
  courseGoal?: string;
  plannedAt: string;
  planningDurationMs: number;
  isNewLearner: boolean;
  strengthsUsed: string[];
  weaknessesUsed: string[];
  moduleEmphases: Array<{ title: string; emphasis: string; rationale?: string }>;
  conceptsRegistered: number;
  videosSelected: number;
  lessonsGenerated: number;
  generationDurationMs: number;
}

export interface AdaptiveCourseResult {
  success: boolean;
  data: Record<string, GeneratedTopic[]>;
  mainTopic: string;
  type: string;
  language: string;
  educationLevel: string;
  selectedLevel: string;
  isDocumentBased: boolean;
  /** Real AI-generated per-course description (the plan's courseGoal). */
  description: string;
  adaptive: AdaptiveGenerationMetadata;
}

const ENGINE_VERSION = 'adaptive-course-engine-v1';
// BUG-004: at 6 concurrent workers, GLM throughput (~40 tok/s) made 15-30
// lesson courses take 150-260s. 10 workers cut the wall roughly in half while
// staying under the rate limits observed on the OpenAI-compat endpoint. No env
// override existed for this; add one before making it tunable.
const MAX_CONCURRENT_LESSONS = 10;

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

export async function runAdaptiveCourseGeneration(
  jobId: string,
  userId: string,
  input: CourseGenerationInput,
): Promise<AdaptiveCourseResult | null> {
  const startedAll = Date.now();
  const {
    course,
    subtopic,
    educationLevel,
    language = 'English',
    selectedLevel = 'medium',
    topicCount = 4,
    documentContent,
    learningMaterials,
    country,
    school,
    curriculum,
    selectedTopics,
  } = input;

  const isDocumentBased = !!(documentContent && documentContent.length > 100);
  const hasUserSelections = !!(selectedTopics && selectedTopics.length > 0);
  const totalTopics = hasUserSelections ? selectedTopics.length : Math.min(Math.max(topicCount, 2), 10);
  const mainTopic = (course || 'Generated Course').toLowerCase();

  // ── Stage 1: personalized curriculum plan ──────────────────────────────
  jobManager.updateProgress(jobId, {
    step: 1, totalSteps: 5,
    currentStepName: 'Understanding your learning profile',
    percentage: 8,
  });

  let plan: CoursePlan | null = null;
  let learnerContext: LearnerContext | null = null;
  let plannerModel = 'fallback';
  let planningDurationMs = 0;
  let promptVersion: string = PROMPT_VERSIONS.COURSE_PLANNER;

  if (hasUserSelections) {
    // User picked topics in the wizard — build the plan deterministically from
    // their selections (still learner-aware via emphases below).
    plan = planFromSelections(selectedTopics!, subtopic || course, educationLevel, selectedLevel);
  } else {
    const planned = await planPersonalizedCourse({
      userId,
      course,
      subtopic,
      educationLevel,
      difficulty: selectedLevel,
      language,
      topicCount: totalTopics,
      country,
      school,
      curriculum,
      documentContent,
      focusAreas: subtopic ? subtopic.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
    });
    plan = planned.plan;
    learnerContext = planned.learnerContext;
    plannerModel = planned.model;
    planningDurationMs = planned.generationDurationMs;
    promptVersion = planned.promptVersion;
  }

  if (!learnerContext) {
    learnerContext = await buildLearnerContext({ userId, courseSubject: course });
  }

  if (!plan) {
    logger.error('AdaptiveCourseEngine', 'Plan is null after all fallbacks — aborting');
    return null;
  }

  // ── Stage 2: concept registration + emphasis application ───────────────
  jobManager.updateProgress(jobId, {
    step: 2, totalSteps: 5,
    currentStepName: 'Building your learning path',
    percentage: 20,
  });

  const moduleEmphases = plan.modules.map((m) => ({ title: m.title, emphasis: m.emphasis, rationale: m.rationale }));
  const lessonsPlan = flattenLessons(plan);

  // Register course concepts in the shared registry so quiz evidence later
  // lands on real concept rows (course ↔ quiz shared learner model).
  let conceptsRegistered = 0;
  {
    const conceptNames = new Set<string>();
    for (const l of lessonsPlan) for (const c of l.lesson.concepts) conceptNames.add(c);
    const ids = await registerLessonConcepts({ subject: course, topic: course, concepts: [...conceptNames] });
    conceptsRegistered = ids.length;
  }

  // ── Stage 3: lesson generation (parallel, bounded) ──────────────────────
  jobManager.updateProgress(jobId, {
    step: 3, totalSteps: 5,
    currentStepName: 'Creating your lessons',
    percentage: 35,
  });

  const alreadyTaught: Array<{ concept: string; where: string }> = [];
  const generatedLessons = await generateLessonsBounded(
    lessonsPlan,
    { userId, mainTopic: course, educationLevel, language, learnerContext },
    (done, total) => {
      jobManager.updateProgress(jobId, {
        step: 3, totalSteps: 5,
        currentStepName: `Creating your lessons (${done}/${total})`,
        percentage: 35 + Math.round((done / Math.max(total, 1)) * 45),
      });
    },
  );

  // Track what was taught, in order, for course memory in later regenerations.
  for (const g of generatedLessons) {
    for (const c of g.content.concepts) alreadyTaught.push({ concept: c, where: `Module ${g.moduleIndex + 1}, Lesson ${g.lessonIndex + 1}` });
  }

  const videosSelected = generatedLessons.filter((g) => g.content.youtubeVideoId).length;

  // ── Stage 4: assemble legacy shape ──────────────────────────────────────
  jobManager.updateProgress(jobId, {
    step: 4, totalSteps: 5,
    currentStepName: 'Finalizing your course',
    percentage: 88,
  });

  const allTopics = assembleTopics(plan, generatedLessons);

  jobManager.updateProgress(jobId, {
    step: 5, totalSteps: 5,
    currentStepName: 'Course generation complete',
    percentage: 100,
  });

  const metadata: AdaptiveGenerationMetadata = {
    engine: 'adaptive-course-engine',
    engineVersion: ENGINE_VERSION,
    promptVersion,
    plannerModel,
    plannedAt: new Date().toISOString(),
    planningDurationMs,
    isNewLearner: learnerContext.isNewLearner,
    strengthsUsed: learnerContext.strengths.map((s) => s.topic),
    weaknessesUsed: learnerContext.weaknesses.map((w) => w.topic),
    moduleEmphases,
    conceptsRegistered,
    videosSelected,
    lessonsGenerated: generatedLessons.length,
    generationDurationMs: Date.now() - startedAll,
  };

  return {
    success: true,
    data: { [mainTopic]: allTopics },
    mainTopic,
    type: learningMaterials?.video ? 'Video & Text Course' : 'Text & Image Course',
    language,
    educationLevel,
    selectedLevel,
    isDocumentBased,
    // Real per-course description from the personalized plan (courseGoal) —
    // consumed by the app for "About This Course". Fallback mirrors the plan
    // goal; never a generic template.
    description: plan.courseGoal,
    adaptive: { ...metadata, courseGoal: plan.courseGoal },
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface FlattenedLesson {
  moduleIndex: number;
  lessonIndex: number;
  moduleTitle: string;
  lesson: CoursePlan['modules'][number]['lessons'][number];
}

function flattenLessons(plan: CoursePlan): FlattenedLesson[] {
  const out: FlattenedLesson[] = [];
  plan.modules.forEach((m, moduleIndex) => {
    m.lessons.forEach((lesson, lessonIndex) => {
      out.push({ moduleIndex, lessonIndex, moduleTitle: m.title, lesson });
    });
  });
  return out;
}

async function generateLessonsBounded(
  lessons: FlattenedLesson[],
  ctx: {
    userId: string;
    mainTopic: string;
    educationLevel: string;
    language: string;
    learnerContext: LearnerContext;
  },
  onProgress: (done: number, total: number) => void,
): Promise<Array<{ moduleIndex: number; lessonIndex: number; content: GeneratedLessonContent }>> {
  const results: Array<{ moduleIndex: number; lessonIndex: number; content: GeneratedLessonContent } | null> = new Array(lessons.length).fill(null);
  let cursor = 0;
  let completed = 0;

  // Shared across all concurrent workers: video IDs already picked for this
  // course. Without it, sibling lessons whose searches surface the same top
  // result all end up with one identical video (observed on data-structures
  // courses where one broad intro outranks specific videos for every lesson).
  const assignedVideoIds = new Set<string>();

  async function worker() {
    while (cursor < lessons.length) {
      const i = cursor++;
      const item = lessons[i];
      const alreadyTaught = lessons
        .slice(0, i)
        .flatMap((prev) => prev.lesson.concepts.map((c) => ({ concept: c, where: `${prev.moduleTitle}` })));
      const content = await generateLessonContent({
        userId: ctx.userId,
        mainTopic: ctx.mainTopic,
        moduleTitle: item.moduleTitle,
        lesson: item.lesson,
        educationLevel: ctx.educationLevel,
        language: ctx.language,
        learnerContext: ctx.learnerContext,
        alreadyTaught,
        assignedVideoIds,
      });
      results[i] = { moduleIndex: item.moduleIndex, lessonIndex: item.lessonIndex, content };
      completed++;
      onProgress(completed, lessons.length);
    }
  }

  const workers = Array.from({ length: Math.min(MAX_CONCURRENT_LESSONS, lessons.length) }, () => worker());
  await Promise.all(workers);
  return results.filter((r): r is NonNullable<typeof r> => r != null);
}

function assembleTopics(plan: CoursePlan, generated: Array<{ moduleIndex: number; lessonIndex: number; content: GeneratedLessonContent }>): GeneratedTopic[] {
  const byPosition = new Map(generated.map((g) => [`${g.moduleIndex}-${g.lessonIndex}`, g.content]));
  return plan.modules.map((m, moduleIndex) => ({
    title: m.title,
    subtopics: m.lessons.map((lesson, lessonIndex) => {
      const content = byPosition.get(`${moduleIndex}-${lessonIndex}`);
      return {
        title: lesson.title,
        theory: content?.theory ?? '',
        youtube: content?.youtubeVideoId ?? '',
        image: '',
        done: false,
        quizRequired: true,
        quizGenerated: false,
        // Adaptive enrichment fields (consumed by report + future UI, ignored by legacy app)
        objective: content?.objective ?? lesson.objective,
        concepts: content?.concepts ?? lesson.concepts,
        youtubeReason: content?.youtubeReason,
        estimatedMinutes: content?.estimatedMinutes ?? lesson.estimatedMinutes,
        difficulty: content?.difficulty ?? lesson.difficulty,
      };
    }),
    order: moduleIndex + 1,
    description: m.description,
    emphasis: m.emphasis,
    rationale: m.rationale,
    concepts: m.concepts,
    learning_objectives: [m.description],
  }));
}

function planFromSelections(
  selectedTopics: Array<{ id: string; name: string; subtopics: string[] }>,
  course: string,
  educationLevel: string,
  selectedLevel: string,
): CoursePlan {
  const modules = selectedTopics.map((t) => ({
    title: t.name,
    description: `Covers ${t.name} within ${course}.`,
    emphasis: 'standard' as const,
    rationale: '',
    concepts: [t.name],
    lessons: (t.subtopics?.length ? t.subtopics : ['Introduction', 'Core Ideas']).map((sub) => ({
      title: sub,
      objective: `Understand and apply ${sub} within ${t.name}.`,
      concepts: [t.name],
      estimatedMinutes: 10,
      difficulty: 'medium' as const,
    })),
  }));
  return {
    courseGoal: `Master the selected topics in ${course}.`,
    targetLevel: selectedLevel?.toLowerCase() === 'advanced' ? 'advanced' : selectedLevel?.toLowerCase() === 'beginner' ? 'beginner' : 'intermediate',
    modules,
  };
}
