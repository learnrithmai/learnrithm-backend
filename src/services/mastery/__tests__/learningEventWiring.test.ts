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
import { emitQuizEvidence, emitTopicCompletionEvidence, emitSubtopicCompletedEvent, emitAiTeacherSignal } from '@/services/mastery/learningEventWiring';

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
  it('records an aggregate row at SUBTOPIC concept granularity whose sourceId embeds dayKey', async () => {
    await emitTopicCompletionEvidence({ userId: 'u1', topic: 'Algebra', subtopic: 'Linear Equations', dayKey: '2026-08-13', accuracy: 80, totalQuestions: 5 });
    // Concept must resolve to the subtopic (fine-grained), scoped to the subject (topic)
    expect(resolveOrCreateConcept).toHaveBeenCalledWith(expect.objectContaining({
      subject: 'Algebra', topic: 'Linear Equations', title: 'Linear Equations', source: 'course',
    }));
    expect(recordAggregateEvidence).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'u1', source: 'lesson', conceptId: 'c-topic',
      sourceId: 'lesson:Algebra:Linear Equations:2026-08-13',
      score: 0.8, weight: 5,
    }));
  });
});

describe('emitAiTeacherSignal', () => {
  it('classifies confusion messages and records an AI_TEACHER_USED event (no evidence row)', async () => {
    await emitAiTeacherSignal({ userId: 'u1', message: 'I don\'t understand "Bayes Theorem"', mode: 'study' });
    expect(recordEvent).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'AI_TEACHER_USED',
      metadata: expect.objectContaining({ signal: 'CONFUSION', concepts: ['Bayes Theorem'] }),
    }));
    expect(recordQuizEvidence).not.toHaveBeenCalled();
    expect(recordAggregateEvidence).not.toHaveBeenCalled();
  });

  it('classifies example requests separately', async () => {
    await emitAiTeacherSignal({ userId: 'u1', message: 'Can you show me another example please' });
    expect(recordEvent).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({ signal: 'EXAMPLE_REQUEST' }),
    }));
  });

  it('general questions are recorded as GENERAL_QUESTION, never guessed concepts', async () => {
    await emitAiTeacherSignal({ userId: 'u1', message: 'What is the capital of France?' });
    expect(recordEvent).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({ signal: 'GENERAL_QUESTION', concepts: [] }),
    }));
  });

  it('no-ops for anonymous users and empty messages', async () => {
    await emitAiTeacherSignal({ userId: 'anonymous', message: 'I don\'t understand' });
    await emitAiTeacherSignal({ userId: 'u1', message: '   ' });
    expect(recordEvent).not.toHaveBeenCalled();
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
