/**
 * Learning-event wiring (Foundation §4.3) — thin orchestrators called from the
 * three learning flows. Swallow-safe; intended to be called fire-and-forget.
 */
import { recordEvent } from '@/services/activityService';
import { ActivityEventType } from '@/notifications/constants';
import { resolveOrCreateConcept } from '@/services/concept/conceptService';
import { recordQuizEvidence, recordAggregateEvidence } from '@/services/mastery/learningEvidenceService';

const isRealUser = (userId?: string) => !!userId && userId !== 'anonymous';

/** Solo-quiz save → per-question evidence against the quiz's concept. */
export async function emitQuizEvidence(args: {
  userId: string;
  quizResultId: string;
  topic: string;
  questions: Array<{ id?: string | number; userAnswer?: string | null; selectedAnswer?: string | null; correctAnswer?: string | null; difficulty?: string }>;
}): Promise<void> {
  if (!isRealUser(args.userId) || !args.questions?.length) return;
  const concept = await resolveOrCreateConcept({ subject: args.topic, topic: args.topic, source: 'quiz' });
  await recordQuizEvidence({ userId: args.userId, quizResultId: args.quizResultId, conceptId: concept.id, questions: args.questions });
}

/** In-lesson topic completion → one aggregate evidence row. dayKey makes retakes distinct per day. */
export async function emitTopicCompletionEvidence(args: {
  userId: string; topic: string; subtopic: string; dayKey: string; accuracy: number; totalQuestions: number;
}): Promise<void> {
  if (!isRealUser(args.userId)) return;
  const concept = await resolveOrCreateConcept({ subject: args.topic, topic: args.topic, source: 'course' });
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
