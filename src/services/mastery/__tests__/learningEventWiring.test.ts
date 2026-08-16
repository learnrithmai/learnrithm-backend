import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/services/concept/conceptService', () => ({ resolveOrCreateConcept: vi.fn().mockResolvedValue({ id: 'c-topic' }) }));
vi.mock('@/services/mastery/learningEvidenceService', () => ({
  recordQuizEvidence: vi.fn().mockResolvedValue(undefined),
  recordAggregateEvidence: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/services/activityService', () => ({ recordEvent: vi.fn().mockResolvedValue(undefined) }));

import { resolveOrCreateConcept } from '@/services/concept/conceptService';
import { recordQuizEvidence, recordAggregateEvidence } from '@/services/mastery/learningEvidenceService';
import { recordEvent } from '@/services/activityService';
import { emitQuizEvidence, emitTopicCompletionEvidence, emitSubtopicCompletedEvent } from '@/services/mastery/learningEventWiring';

beforeEach(() => vi.clearAllMocks());

describe('emitQuizEvidence', () => {
  it('resolves a concept and records per-question evidence', async () => {
    await emitQuizEvidence({ userId: 'u1', quizResultId: 'qr1', topic: 'Algebra', questions: [{ id: 'q1', userAnswer: 'A', correctAnswer: 'A' }] });
    expect(resolveOrCreateConcept).toHaveBeenCalledWith(expect.objectContaining({ subject: 'Algebra', topic: 'Algebra', source: 'quiz' }));
    expect(recordQuizEvidence).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u1', quizResultId: 'qr1', conceptId: 'c-topic' }));
  });
  it('no-ops for anonymous users', async () => {
    await emitQuizEvidence({ userId: 'anonymous', quizResultId: 'qr1', topic: 'Algebra', questions: [{ id: 'q1' }] });
    expect(recordQuizEvidence).not.toHaveBeenCalled();
  });
  it('no-ops when there are no questions', async () => {
    await emitQuizEvidence({ userId: 'u1', quizResultId: 'qr1', topic: 'Algebra', questions: [] });
    expect(recordQuizEvidence).not.toHaveBeenCalled();
  });
});

describe('emitTopicCompletionEvidence', () => {
  it('records an aggregate row whose sourceId embeds dayKey (retakes distinct per day)', async () => {
    await emitTopicCompletionEvidence({ userId: 'u1', topic: 'Algebra', subtopic: 'Linear Equations', dayKey: '2026-08-13', accuracy: 80, totalQuestions: 5 });
    expect(resolveOrCreateConcept).toHaveBeenCalledWith(expect.objectContaining({ source: 'course' }));
    expect(recordAggregateEvidence).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'u1', source: 'lesson', conceptId: 'c-topic',
      sourceId: 'lesson:Algebra:Linear Equations:2026-08-13',
      score: 0.8, weight: 5,
    }));
  });
});

describe('emitSubtopicCompletedEvent', () => {
  it('emits a SUBTOPIC_COMPLETED engagement event (NOT evidence)', async () => {
    await emitSubtopicCompletedEvent({ userId: 'u1', subtopic: 'Linear Equations', courseId: 'co1', mainTopic: 'Algebra', courseName: 'Algebra 101' });
    expect(recordEvent).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'SUBTOPIC_COMPLETED', entityType: 'subtopic', entityId: 'Linear Equations',
      metadata: expect.objectContaining({ courseId: 'co1', mainTopic: 'Algebra' }),
    }));
    expect(recordQuizEvidence).not.toHaveBeenCalled();
    expect(recordAggregateEvidence).not.toHaveBeenCalled();
  });
});
