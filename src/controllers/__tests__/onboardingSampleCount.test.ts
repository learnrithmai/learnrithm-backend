import { describe, it, expect, vi, beforeEach } from 'vitest';

const generateQuiz = vi.fn();
vi.mock('@/services/openai/openaiService', () => ({ default: { generateQuiz: (...a: unknown[]) => generateQuiz(...a) } }));
vi.mock('@/services/youtube/youtubeService', () => ({ searchYouTubeVideos: vi.fn(async () => []) }));
vi.mock('@/utils/chalkLogger', () => ({ default: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));

import { getOnboardingSample } from '@/controllers/onboardingSampleController';

const q = (i: number) => ({ question: `Q${i}?`, options: ['a', 'b', 'c', 'd'], correctAnswer: 0, explanation: 'because' });
function run(query: Record<string, string>) {
  const res: { body?: unknown; status: (c: number) => typeof res; json: (b: unknown) => void } = {
    status: () => res,
    json: (b) => { res.body = b; },
  };
  return getOnboardingSample({ query } as never, res as never).then(() => res.body as unknown[]);
}

describe('onboarding sample ?count=', () => {
  beforeEach(() => {
    generateQuiz.mockReset();
    generateQuiz.mockImplementation(async ({ numberOfQuestions }: { numberOfQuestions: number }) => ({
      content: JSON.stringify({ questions: Array.from({ length: numberOfQuestions }, (_, i) => q(i)) }),
    }));
  });
  it('defaults to 3 (the app)', async () => {
    expect(await run({ subject: 'Biology' })).toHaveLength(3);
  });
  it('serves 5 when asked (web signup), capped at 5', async () => {
    expect(await run({ subject: 'Biology', count: '5' })).toHaveLength(5);
    await run({ subject: 'Biology', count: '50' });
    expect(generateQuiz).toHaveBeenLastCalledWith(expect.objectContaining({ numberOfQuestions: 5 }));
  });
});
