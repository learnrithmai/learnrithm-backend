import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/config/db/prisma', () => {
  const prisma = {
    user: { findUnique: vi.fn().mockResolvedValue({ email: 'l@t.com' }) },
    conceptMastery: { findMany: vi.fn().mockResolvedValue([]) },
    quizResult: { count: vi.fn().mockResolvedValue(0) },
    course: { count: vi.fn().mockResolvedValue(0) },
    learningEvidence: { findMany: vi.fn().mockResolvedValue([]) },
  };
  return { default: prisma, prisma };
});
vi.mock('@/services/openai/openaiService', () => ({
  default: { chatCompletion: vi.fn().mockResolvedValue({ content: '', model: 'gpt-4o-mini', usage: {} }) },
}));
vi.mock('@/services/mastery/conceptMasteryService', () => ({
  getWeakConcepts: vi.fn().mockResolvedValue([]),
}));

import openAIService from '@/services/openai/openaiService';
import { getWeakConcepts } from '@/services/mastery/conceptMasteryService';
import { buildMicroLesson } from '../remediationService';

/** AI relevance mock: answer YES/NO by inspecting the prompt content. */
function mockRelevance(decide: (prompt: string) => boolean) {
  (openAIService.chatCompletion as any).mockImplementation(async (messages: any[]) => {
    const userMsg = messages[1]?.content ?? '';
    if (userMsg.includes('Subject domain:')) {
      return { content: decide(userMsg) ? 'YES' : 'NO', model: 'gpt-4o-mini', usage: {} };
    }
    if (userMsg.includes('Which indexes belong')) {
      return { content: '[]', model: 'gpt-4o-mini', usage: {} };
    }
    return { content: JSON.stringify(remediationJson), model: 'gpt-4o-mini', usage: {} };
  });
}

const remediationJson = {
  title: 'Quick fix: Z-score',
  explanation: 'A z-score tells you how far a value is from the mean...',
  workedExample: 'Mean = 50, SD = 10, value = 70 → z = 2',
  practiceQuestions: [
    { question: 'Q1?', options: ['A', 'B', 'C', 'D'], correctAnswer: 'A', explanation: 'Because A.' },
    { question: 'Q2?', options: ['A', 'B', 'C', 'D'], correctAnswer: 'B', explanation: 'Because B.' },
    { question: 'Q3?', options: ['A', 'B', 'C', 'D'], correctAnswer: 'C', explanation: 'Because C.' },
  ],
  estimatedMinutes: 5,
};

beforeEach(() => vi.clearAllMocks());

describe('buildMicroLesson (Phase 37/74)', () => {
  it('builds a targeted micro-lesson for the weakest verified RELEVANT concept', async () => {
    (getWeakConcepts as any).mockResolvedValue([
      // Unrelated weakness must be ignored (e2e bug: "How To Cook" in Statistics)
      { conceptId: 'c0', subject: 'How To Cook', topic: 'How To Cook', mastery: 0.0, attempts: 2, incorrect: 2 },
      { conceptId: 'c1', subject: 'Statistics', topic: 'Z-score', mastery: 0.2, attempts: 5, incorrect: 4 },
    ]);
    mockRelevance((p) => !p.includes('How To Cook')); // Z-score yes, cooking no
    const result = await buildMicroLesson({ userId: 'u1', subject: 'Statistics' });
    expect(result).not.toBeNull();
    expect(result!.conceptTitle).toBe('Z-score');
    expect(result!.payload.practiceQuestions).toHaveLength(3);
    // Remediation prompt embeds the evidence summary
    const remediationCall = (openAIService.chatCompletion as any).mock.calls
      .map((c: any[]) => c[0][1].content)
      .find((c: string) => c.includes('mastery over'));
    expect(remediationCall).toMatch(/20% mastery over 5 recent questions/);
  });

  it('returns null when the only weaknesses are UNRELATED to the subject', async () => {
    (getWeakConcepts as any).mockResolvedValue([
      { conceptId: 'c0', subject: 'How To Cook', topic: 'How To Cook', mastery: 0.0, attempts: 2, incorrect: 2 },
    ]);
    const result = await buildMicroLesson({ userId: 'u1', subject: 'Statistics' });
    expect(result).toBeNull();
  });

  it('skips concepts below the attempt threshold (no over-personalization)', async () => {
    (getWeakConcepts as any).mockResolvedValue([
      { conceptId: 'c1', subject: 'Statistics', topic: 'Sampling', mastery: 0.1, attempts: 1, incorrect: 1 },
    ]);
    const result = await buildMicroLesson({ userId: 'u1', subject: 'Statistics' });
    expect(result).toBeNull();
  });

  it('no weakness → null (no forced remediation)', async () => {
    (getWeakConcepts as any).mockResolvedValue([]);
    const result = await buildMicroLesson({ userId: 'u1', subject: 'Statistics' });
    expect(result).toBeNull();
  });

  it('invalid LLM JSON → null, never throws', async () => {
    (getWeakConcepts as any).mockResolvedValue([
      { conceptId: 'c1', subject: 'Statistics', topic: 'Z-score', mastery: 0.2, attempts: 5, incorrect: 4 },
    ]);
    (openAIService.chatCompletion as any).mockResolvedValue({ content: '{invalid', model: 'gpt-4o-mini', usage: {} });
    const result = await buildMicroLesson({ userId: 'u1', subject: 'Statistics' });
    expect(result).toBeNull();
  });

  it('AI failure → null, never throws', async () => {
    (getWeakConcepts as any).mockResolvedValue([
      { conceptId: 'c1', subject: 'Statistics', topic: 'Z-score', mastery: 0.2, attempts: 5, incorrect: 4 },
    ]);
    (openAIService.chatCompletion as any).mockRejectedValue(new Error('500'));
    await expect(buildMicroLesson({ userId: 'u1', subject: 'Statistics' })).resolves.toBeNull();
  });
});
