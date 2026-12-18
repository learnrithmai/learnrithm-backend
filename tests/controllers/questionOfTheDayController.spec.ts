import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/services/quiz/questionOfTheDay', async () => {
  class QotdError extends Error {
    constructor(public status: number, public code: string, message: string) {
      super(message);
    }
  }
  return {
    QotdError,
    getQuestionOfTheDay: vi.fn(),
    answerQuestionOfTheDay: vi.fn(),
    toPublic: (d: any) => ({ id: d.date, question: d.question, options: d.options, topic: d.topic, answered: false })
  };
});

import { getQuestionOfTheDay, answerQuestionOfTheDay, QotdError } from '@/services/quiz/questionOfTheDay';
import { getQuestionOfTheDayHandler, answerQuestionOfTheDayHandler } from '@/controllers/questionOfTheDayController';

function res() {
  const r: any = { statusCode: 200, body: undefined, headers: {} };
  r.status = (c: number) => ((r.statusCode = c), r);
  r.json = (b: unknown) => ((r.body = b), r);
  r.set = (k: string, v: string) => ((r.headers[k] = v), r);
  return r;
}
const req = (body?: unknown) => ({ user: { id: 'u1', email: 'a@b.c' }, body }) as any;

beforeEach(() => vi.resetAllMocks());

describe('question of the day endpoints', () => {
  it('GET returns the public question for the signed-in user, uncached', async () => {
    (getQuestionOfTheDay as any).mockResolvedValue({ date: '2026-12-18', question: 'Q?', options: ['a', 'b', 'c', 'd'], topic: 'T', correctIndex: 2 });
    const r = res();
    await getQuestionOfTheDayHandler(req(), r);
    expect(getQuestionOfTheDay).toHaveBeenCalledWith('u1');
    expect(r.body).toEqual({ id: '2026-12-18', question: 'Q?', options: ['a', 'b', 'c', 'd'], topic: 'T', answered: false });
    expect(r.headers['Cache-Control']).toContain('no-store');
  });

  it('GET is a 404 with a code when there is nothing to ask', async () => {
    (getQuestionOfTheDay as any).mockResolvedValue(null);
    const r = res();
    await getQuestionOfTheDayHandler(req(), r);
    expect(r.statusCode).toBe(404);
    expect(r.body.code).toBe('NO_QUESTION');
  });

  it('POST validates the body and returns the verdict', async () => {
    const bad = res();
    await answerQuestionOfTheDayHandler(req({ id: 'nope', answerIndex: 9 }), bad);
    expect(bad.statusCode).toBe(400);
    expect(answerQuestionOfTheDay).not.toHaveBeenCalled();

    const verdict = { correct: true, correctIndex: 1, explanation: 'e', streakDays: 13, xpAwarded: 10, alreadyAnswered: false };
    (answerQuestionOfTheDay as any).mockResolvedValue(verdict);
    const ok = res();
    // Notification action handlers send the index as a string.
    await answerQuestionOfTheDayHandler(req({ id: '2026-12-18', answerIndex: '1' }), ok);
    expect(answerQuestionOfTheDay).toHaveBeenCalledWith('u1', '2026-12-18', 1);
    expect(ok.body).toEqual(verdict);
  });

  it('POST maps service errors to their status', async () => {
    (answerQuestionOfTheDay as any).mockRejectedValue(new QotdError(404, 'NOT_FOUND', 'Question not found'));
    const r = res();
    await answerQuestionOfTheDayHandler(req({ id: '2026-12-17', answerIndex: 0 }), r);
    expect(r.statusCode).toBe(404);
    expect(r.body.code).toBe('NOT_FOUND');
  });
});
