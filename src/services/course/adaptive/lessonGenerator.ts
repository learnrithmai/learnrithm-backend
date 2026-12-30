/**
 * Adaptive Lesson Generator (Phase 27/29/54/61).
 *
 * Generates ONE lesson at a time with: learning objective, concepts, prior-
 * course memory (ALREADY TAUGHT), and per-lesson generation metadata. Each
 * lesson records which concepts it teaches so evidence can flow back through
 * the shared learner model.
 */

import openAIService from '@/services/openai/openaiService';
import costTracker from '@/services/openai/costTracker';
import youtubeService from '@/services/youtube/youtubeService';
import { resolveOrCreateConcept } from '@/services/concept/conceptService';
import { buildLessonPrompt, renderLearnerBlock, PROMPT_VERSIONS } from './prompts';
import type { LearnerContext } from './learnerContextService';
import type { LessonPlan } from './curriculumPlanner';
import logger from '@/utils/chalkLogger';

export interface GeneratedLessonContent {
  title: string;
  theory: string;
  objective: string;
  concepts: string[];
  youtubeVideoId: string;
  youtubeReason?: string;
  estimatedMinutes: number;
  difficulty: string;
  generation: {
    promptVersion: string;
    model: string;
    generatedAt: string;
    durationMs: number;
  };
}

interface TaughtRecord { concept: string; where: string }

/**
 * Generate one lesson. Never throws — on AI failure returns a minimal
 * placeholder lesson so course assembly can continue (Phase 105).
 */
export async function generateLessonContent(args: {
  userId: string;
  mainTopic: string;
  moduleTitle: string;
  lesson: LessonPlan;
  educationLevel: string;
  language: string;
  learnerContext: LearnerContext;
  alreadyTaught: TaughtRecord[];
  /** Video IDs already assigned to sibling lessons — shared across the
   *  engine's concurrent workers so one video doesn't win every lesson. */
  assignedVideoIds?: Set<string>;
}): Promise<GeneratedLessonContent> {
  const started = Date.now();
  const { system, user } = buildLessonPrompt({
    mainTopic: args.mainTopic,
    moduleTitle: args.moduleTitle,
    lessonTitle: args.lesson.title,
    objective: args.lesson.objective,
    concepts: args.lesson.concepts,
    educationLevel: args.educationLevel,
    language: args.language,
    learnerBlock: renderLearnerBlock({
      isNewLearner: args.learnerContext.isNewLearner,
      educationLevel: args.educationLevel,
      strengths: args.learnerContext.strengths.map((s) => `${s.topic} (${Math.round(s.mastery * 100)}%)`),
      weaknesses: args.learnerContext.weaknesses.map((w) => `${w.topic} (${Math.round(w.mastery * 100)}%)`),
      teachingHint: args.learnerContext.teachingHint,
    }),
    alreadyTaught: args.alreadyTaught.map((t) => `${t.concept} (${t.where})`),
    estimatedMinutes: args.lesson.estimatedMinutes,
  });

  let theory = '';
  let model = 'fallback';
  try {
    const result = await openAIService.chatCompletion(
      [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      { feature: "adaptive_lesson", maxTokens: 4000, timeoutMs: 90000, retries: 1 },
    );
    if (result?.content && result.content.length > 200) {
      theory = result.content;
      model = result.model;
      void costTracker.track({
        userId: args.userId,
        endpoint: 'adaptive-course/lesson',
        model: result.model,
        usage: result.usage,
        durationMs: Date.now() - started,
      }).catch(() => {});
    }
  } catch (err) {
    logger.warn('AdaptiveLesson', `Lesson generation failed for "${args.lesson.title}": ${err instanceof Error ? err.message : String(err)}`);
  }

  if (!theory) {
    theory = [
      `## ${args.lesson.title}`,
      '',
      `**Learning objective:** ${args.lesson.objective}`,
      '',
      `This lesson covers ${args.lesson.concepts.join(', ')} within ${args.mainTopic}.`,
      'Full content for this lesson could not be generated just now — tap "Explain this" in the AI Helper to ask about it directly, or retry the lesson from the course page.',
    ].join('\n');
  }

  // Video selection informed by lesson concepts/objective (Phase 25/26):
  // objective-aware query, scored candidates, explicit selection reason.
  const video = await selectVideoForLesson(
    args.lesson,
    args.mainTopic,
    args.educationLevel,
    args.assignedVideoIds,
  );
  if (video?.videoId && args.assignedVideoIds) {
    args.assignedVideoIds.add(video.videoId);
  }

  return {
    title: args.lesson.title,
    theory,
    objective: args.lesson.objective,
    concepts: args.lesson.concepts,
    youtubeVideoId: video?.videoId ?? '',
    youtubeReason: video?.reason,
    estimatedMinutes: args.lesson.estimatedMinutes,
    difficulty: args.lesson.difficulty,
    generation: {
      promptVersion: PROMPT_VERSIONS.LESSON_GENERATOR,
      model,
      generatedAt: new Date().toISOString(),
      durationMs: Date.now() - started,
    },
  };
}

// ---------------------------------------------------------------------------
// Objective-aware video selection with quality scoring + duplicate control
// ---------------------------------------------------------------------------

export interface SelectedVideo { videoId: string; reason: string }

interface VideoCandidate {
  videoId: string;
  title: string;
  description: string;
  channelTitle: string;
}

/** Score a candidate: relevance to objective/concepts, duration signal from title, channel quality. */
export function scoreVideoCandidate(
  candidate: VideoCandidate,
  lesson: LessonPlan,
): number {
  const title = candidate.title.toLowerCase();
  const desc = candidate.description.toLowerCase();
  const concepts = lesson.concepts.map((c) => c.toLowerCase());
  let score = 0;
  // Concept coverage in title (strongest signal) then description
  for (const c of concepts) {
    const cTokens = c.split(/[^a-z0-9]+/).filter((t) => t.length > 2);
    if (!cTokens.length) continue;
    const inTitle = cTokens.filter((t) => title.includes(t)).length / cTokens.length;
    const inDesc = cTokens.filter((t) => desc.includes(t)).length / cTokens.length;
    score += 3 * inTitle + 1 * inDesc;
  }
  // Educational signal
  if (/\b(explain|tutorial|introduction|lesson|how to|worked|example|lecture)\b/.test(title)) score += 2;
  if (/\b(music video|reaction|funny|prank|gameplay|trailer|shorts)\b/.test(title)) score -= 8;
  // Channel quality heuristic
  if (/(khan|academy|mit|coursera|edureka|freecodecamp|3blue1brown|crashcourse|ted[- ]?ed)/i.test(candidate.channelTitle)) score += 3;
  // Prefer short-form teaching clips (the app streams whole videos)
  const durationMatch = title.match(/(\d+)\s*(min|minute)/);
  if (durationMatch) {
    const mins = parseInt(durationMatch[1], 10);
    if (mins >= 4 && mins <= 25) score += 2; else score -= 2;
  }
  return score;
}

/**
 * Pick a video because it serves the lesson objective — not just because the
 * title matches. Returns null when nothing clears the bar (text-only lesson).
 */
export async function selectVideoForLesson(
  lesson: LessonPlan,
  mainTopic: string,
  educationLevel?: string,
  excludeVideoIds: Set<string> = new Set(),
): Promise<SelectedVideo | null> {
  try {
    const query = buildVideoQuery(lesson, mainTopic, educationLevel);
    const result = await youtubeService.searchYouTubeVideos(query, 5);
    if (!result?.videos?.length) return null;
    const ranked = result.videos
      .map((v) => ({ v, score: scoreVideoCandidate(v as VideoCandidate, lesson) }))
      .sort((a, b) => b.score - a.score);
    // Per-course diversity: prefer the best video NOT already assigned to a
    // sibling lesson (concurrent workers share the exclusion set). Fall back
    // to the overall best when every candidate is taken — never leave a
    // lesson video-less just for diversity's sake.
    const fresh = ranked.filter((r) => !excludeVideoIds.has(r.v.videoId));
    const pool = fresh.length > 0 ? fresh : ranked;
    const best = pool[0];
    if (!best || best.score < (VIDEO_MIN_SCORE)) return null;
    const runnerUp = pool[1];
    return {
      videoId: best.v.videoId,
      reason: runnerUp
        ? `Selected over ${ranked.length} candidates (score ${best.score.toFixed(1)}): covers "${lesson.concepts[0]}" and matches the objective "${lesson.objective}".`
        : `Covers "${lesson.concepts[0]}" and matches the objective "${lesson.objective}".`,
    };
  } catch (err) {
    logger.warn('AdaptiveLesson', `Video selection failed for "${lesson.title}": ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

const VIDEO_MIN_SCORE = 3;

function buildVideoQuery(lesson: LessonPlan, mainTopic: string, educationLevel?: string): string {
  const concept = lesson.concepts[0] ?? lesson.title;
  const levelWord = educationLevel ? ` ${educationLevel}` : '';
  return `${concept} ${mainTopic}${levelWord} explained tutorial`.trim();
}

// ---------------------------------------------------------------------------
// Concept registration — link lesson → Concept registry so future evidence
// (quizzes on this lesson) lands on the right concept rows.
// ---------------------------------------------------------------------------

export async function registerLessonConcepts(args: {
  subject: string;
  topic: string;
  concepts: string[];
}): Promise<string[]> {
  // BUG-004 latency fix: this used to await each concept row sequentially
  // before the first lesson call could fire — up to ~30 serial Mongo round
  // trips sitting on the generation critical path. Registration is
  // best-effort, so run all lookups concurrently and keep only the hits.
  const rows = await Promise.all(
    args.concepts.map((concept) =>
      resolveOrCreateConcept({ subject: args.subject, topic: args.topic, title: concept, source: 'course' })
        .then((row) => row?.id ?? null)
        .catch(() => null),
    ),
  );
  return rows.filter((id): id is string => !!id);
}
