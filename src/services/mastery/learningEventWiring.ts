/**
 * Learning-event wiring (Foundation §4.3) — thin orchestrators called from the
 * three learning flows. Swallow-safe; intended to be called fire-and-forget.
 */
import prisma from '@/config/db/prisma';
import { recordEvent } from '@/services/activityService';
import { ActivityEventType } from '@/notifications/constants';
import { resolveOrCreateConcept } from '@/services/concept/conceptService';
import { recordQuizEvidence, recordAggregateEvidence, recordEvidence } from '@/services/mastery/learningEvidenceService';
import { applyEvidence } from '@/services/mastery/conceptMasteryService';
import { assessAnswer, AI_EVIDENCE_WEIGHT, MAX_ASSESSMENTS_PER_SAVE } from '@/services/mastery/aiEvidenceGrader';

const isRealUser = (userId?: string) => !!userId && userId !== 'anonymous';

/** Solo-quiz save → per-question evidence against the quiz's concept.
 *  Evidence must land on the learner's EXISTING concept row when one exists
 *  (lesson-path rows are keyed subject=<course>, topic=<subtopic>) so quiz and
 *  lesson evidence aggregate onto the same ConceptMastery instead of
 *  fragmenting into two rows per concept.
 *  FAILED answers with question text also get a fresh AI understanding
 *  assessment (never cached) recorded as a separate lower-weight evidence row. */
export async function emitQuizEvidence(args: {
  userId: string;
  quizResultId: string;
  topic: string;
  questions: Array<{
    id?: string | number;
    userAnswer?: string | null;
    selectedAnswer?: string | null;
    correctAnswer?: string | null;
    difficulty?: string;
    question?: string | null;
    options?: string[];
    explanation?: string | null;
  }>;
}): Promise<void> {
  if (!isRealUser(args.userId) || !args.questions?.length) return;
  const concept = await resolveConceptForTopic(args.userId, args.topic);
  await recordQuizEvidence({ userId: args.userId, quizResultId: args.quizResultId, conceptId: concept.id, questions: args.questions });

  // ── AI understanding assessment for failed answers (Phase 36/48/76) ──
  const failed = args.questions.filter((q) => {
    const ua = q.userAnswer ?? q.selectedAnswer;
    return !(ua != null && q.correctAnswer != null && String(ua).trim() === String(q.correctAnswer).trim());
  }).slice(0, MAX_ASSESSMENTS_PER_SAVE);

  for (const q of failed) {
    if (!q.question?.trim()) continue; // nothing to judge without question text
    const assessment = await assessAnswer({
      question: q.question,
      options: q.options,
      userAnswer: q.userAnswer ?? q.selectedAnswer ?? null,
      correctAnswer: q.correctAnswer ?? null,
      explanation: q.explanation ?? null,
      concept: args.topic,
    });
    if (!assessment) continue;
    await recordEvidence({
      userId: args.userId,
      conceptId: concept.id,
      source: 'quiz',
      sourceId: args.quizResultId,
      questionId: q.id != null ? `${q.id}-ai` : undefined,
      correct: null,
      score: assessment.understood,
      weight: AI_EVIDENCE_WEIGHT,
      difficulty: q.difficulty,
      metadata: {
        aiAssessment: true,
        errorType: assessment.errorType,
        misconception: assessment.misconception ?? null,
      },
    });
  }
  if (failed.length > 0) {
    await applyEvidence({ userId: args.userId, conceptId: concept.id }).catch(() => { /* swallow */ });
  }
}

/** Find the learner's existing concept row whose topic matches this quiz topic
 *  (any subject); create a fresh one only when none exists. */
async function resolveConceptForTopic(userId: string, topic: string) {
  const norm = (s: string) => String(s ?? '').trim().toLowerCase();
  try {
    // NOTE: no `distinct` — unsupported in Prisma findMany on MongoDB. Dedup in JS.
    const evidence = await prisma.learningEvidence.findMany({
      where: { userId, source: 'lesson' },
      select: { conceptId: true },
      orderBy: { observedAt: 'desc' },
      take: 300,
    });
    const ids = [...new Set(evidence.map((e) => e.conceptId))];
    if (ids.length) {
      const concepts = await prisma.concept.findMany({ where: { id: { in: ids } } });
      const match = concepts.find((c) => norm(c.topic) === norm(topic) || norm(c.title) === norm(topic));
      if (match) return match;
    }
  } catch { /* fall through to create */ }
  return resolveOrCreateConcept({ subject: topic, topic, source: 'quiz' });
}

/** In-lesson topic completion → one aggregate evidence row. dayKey makes retakes distinct per day.
 * Evidence lands on the SUBTOPIC-level concept (finer granularity: "Bayes' Theorem"
 * not just "Probability") with the subject-scoped registry. */
export async function emitTopicCompletionEvidence(args: {
  userId: string; topic: string; subtopic: string; dayKey: string; accuracy: number; totalQuestions: number;
}): Promise<void> {
  if (!isRealUser(args.userId)) return;
  const concept = await resolveOrCreateConcept({ subject: args.topic, topic: args.subtopic, title: args.subtopic, source: 'course' });
  await recordAggregateEvidence({
    userId: args.userId, source: 'lesson',
    sourceId: `lesson:${args.topic}:${args.subtopic}:${args.dayKey}`,
    conceptId: concept.id, score: args.accuracy / 100, weight: args.totalQuestions,
  });
}

/** Subtopic completion → engagement event ONLY (completion is not an assessment). */
export async function emitSubtopicCompletedEvent(args: {
  userId: string; subtopic: string; courseId: string; mainTopic: string; courseName?: string;
}): Promise<void> {
  if (!isRealUser(args.userId)) return;
  await recordEvent({
    userId: args.userId, eventType: ActivityEventType.SUBTOPIC_COMPLETED,
    entityId: args.subtopic, entityType: 'subtopic',
    metadata: { courseId: args.courseId, mainTopic: args.mainTopic, courseName: args.courseName },
  });
}

/**
 * AI-teacher interaction → low-confidence learning signal (Phase 47/48).
 * Help-seeking messages ("I don't understand X", "explain X again", "another
 * example") are recorded as engagement events with a classified signal type —
 * NOT as evidence rows. One chat is never proof of a weakness; the adaptive
 * planner only escalates when quiz/assignment evidence corroborates.
 */
export async function emitAiTeacherSignal(args: {
  userId: string; message: string; mode?: string;
}): Promise<void> {
  if (!isRealUser(args.userId) || !args.message?.trim()) return;
  const signal = classifyHelpSeeking(args.message);
  await recordEvent({
    userId: args.userId,
    eventType: ActivityEventType.AI_TEACHER_USED,
    entityType: 'chat',
    entityId: 'ai-teacher',
    metadata: { signal: signal.type, concepts: signal.concepts, mode: args.mode },
  });
}

const HELP_SIGNAL_PATTERNS: Array<{ type: string; re: RegExp }> = [
  { type: 'CONFUSION', re: /\b(i don'?t understand|don'?t get (it|this)|confus(ed|ing)|what does .* mean|lost me)\b/i },
  { type: 'EXPLANATION_REQUEST', re: /\b(explain (it |this |that )?again|can you explain|re-?explain|go over (it|this) again)\b/i },
  { type: 'EXAMPLE_REQUEST', re: /\b(another example|more examples|show me an example|worked example|different example)\b/i },
  { type: 'SIMPLIFY_REQUEST', re: /\b(simpl(er|ify)|too complicated|too complex|in simple terms|break it down|eli5)\b/i },
];

function classifyHelpSeeking(message: string): { type: string; concepts: string[] } {
  for (const { type, re } of HELP_SIGNAL_PATTERNS) {
    if (re.test(message)) {
      return { type, concepts: extractQuotedConcepts(message) };
    }
  }
  return { type: 'GENERAL_QUESTION', concepts: extractQuotedConcepts(message) };
}

/** Concepts are only extracted when the learner names them in quotes — never guessed.
 * Apostrophes inside words (don't, it's) are NOT treated as quote delimiters. */
function extractQuotedConcepts(message: string): string[] {
  const matches = [
    ...(message.match(/"([^"]{3,60})"/g) ?? []),
    ...(message.match(/“([^”]{3,60})”/g) ?? []),
    ...(message.match(/(^|\s)'([^']{3,60})'(?=\s|$|[.,!?])/g) ?? []),
  ];
  return matches
    .map((m) => m.replace(/^[\s"“']+|[\s"”']+$/g, '').trim())
    .filter((m) => m.length >= 3)
    .slice(0, 3);
}
