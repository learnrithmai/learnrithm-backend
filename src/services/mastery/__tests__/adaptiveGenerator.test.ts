import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@/services/openai/openaiService', () => ({ default: { chatCompletion: vi.fn() } }));

import openAIService from '@/services/openai/openaiService';
import { generateAssignment } from '@/services/mastery/adaptiveGenerator';
import type { AdaptivePlan } from '@/services/mastery/adaptiveTypes';

const mockAI = openAIService as unknown as { chatCompletion: ReturnType<typeof vi.fn> };
const plan: AdaptivePlan = {
  userId: 'u1', conceptId: 'c1', subject: 'Math', topic: 'Probability',
  reason: 'PERSISTENT_WEAKNESS', assignmentType: 'remediation', difficulty: 'foundation',
  strategy: 'persistent_weakness-remediation', sourceType: 'mastery', sourceIds: ['m1'],
  evidenceSummary: 'Math → Probability: mastery 20%, 4 attempts', promptVersion: 'adaptive-engine-v1',
};
const valid = {
  title: 'Probability Practice', description: 'd', learningObjective: 'lo', estimatedMinutes: 15,
  questions: [
    { type: 'mcq', prompt: 'q1', options: ['a','b','c','d'], correctAnswer: 'a', points: 1, difficulty: 'foundation', explanation: 'e' },
    { type: 'true_false', prompt: 'q2', correctAnswer: 'true', points: 1, difficulty: 'foundation' },
    { type: 'numeric', prompt: 'q3', correctAnswer: '2', points: 1, difficulty: 'standard' },
  ],
};
beforeEach(() => vi.clearAllMocks());

describe('generateAssignment', () => {
  it('parses valid AI output and returns it', async () => {
    mockAI.chatCompletion.mockResolvedValue({ content: JSON.stringify(valid), model: 'gpt-4o-mini' });
    const a = await generateAssignment(plan);
    expect(a).not.toBeNull();
    expect(a!.title).toBe('Probability Practice');
    expect(a!.questions).toHaveLength(3);
    expect(mockAI.chatCompletion).toHaveBeenCalledTimes(1);
  });

  it('retries once on a zod failure (too few questions) then succeeds', async () => {
    mockAI.chatCompletion
      .mockResolvedValueOnce({ content: JSON.stringify({ ...valid, questions: [valid.questions[0]] }), model: 'gpt-4o-mini' })
      .mockResolvedValueOnce({ content: JSON.stringify(valid), model: 'gpt-4o-mini' });
    const a = await generateAssignment(plan);
    expect(a).not.toBeNull();
    expect(mockAI.chatCompletion).toHaveBeenCalledTimes(2);
  });

  it('returns null after retries are exhausted', async () => {
    mockAI.chatCompletion.mockResolvedValue({ content: JSON.stringify({ ...valid, questions: [valid.questions[0]] }), model: 'gpt-4o-mini' });
    expect(await generateAssignment(plan)).toBeNull();
  });

  it('returns null when the AI call throws', async () => {
    mockAI.chatCompletion.mockRejectedValue(new Error('openai down'));
    expect(await generateAssignment(plan)).toBeNull();
  });

  it('grounds the prompt in the plan (no invented history)', async () => {
    mockAI.chatCompletion.mockResolvedValue({ content: JSON.stringify(valid), model: 'gpt-4o-mini' });
    await generateAssignment(plan);
    const userMsg = mockAI.chatCompletion.mock.calls[0][0][1].content as string;
    expect(userMsg).toContain('Probability');          // the topic
    expect(userMsg).toContain('mastery 20%');          // the verified evidence
    expect(userMsg).not.toContain('calculus');         // must not inject unrelated subjects
  });
});
