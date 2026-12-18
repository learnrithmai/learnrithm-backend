import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/config/db/prisma', () => {
  const m: any = {
    user: { findUnique: vi.fn() },
    quizResult: { findMany: vi.fn(), findFirst: vi.fn() },
    course: { findFirst: vi.fn() },
    userProgress: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn() },
    xpEvent: { findFirst: vi.fn(), create: vi.fn() },
    $transaction: vi.fn(async (ops: unknown[]) => ops)
  };
  return { default: m };
});
vi.mock('@/services/openai/openaiService', () => ({ default: { generateQuiz: vi.fn() } }));
vi.mock('@/services/streakService', () => ({ applyStreakAdvanceOnActivity: vi.fn() }));
vi.mock('@/services/activityService', () => ({ recordEvent: vi.fn().mockResolvedValue(undefined) }));

import prisma from '@/config/db/prisma';
import openaiService from '@/services/openai/openaiService';
import { applyStreakAdvanceOnActivity } from '@/services/streakService';
import { recordEvent } from '@/services/activityService';
import {
  __setRunCommandForTests,
  QOTD_COLLECTION,
  QOTD_XP_ATTEMPT,
  QOTD_XP_CORRECT,
  answerQuestionOfTheDay,
  getQuestionOfTheDay,
  pickMissedQuestion,
  resolveCorrectIndex,
  toCandidate,
  toPublic
} from '@/services/quiz/questionOfTheDay';

const mp = prisma as any;
const mGen = (openaiService as any).generateQuiz as ReturnType<typeof vi.fn>;
const NOW = new Date('2026-12-18T10:00:00Z');

/** Minimal in-memory stand-in for the raw collection commands the service uses. */
function fakeMongo() {
  const docs = new Map<string, any>();
  const run = vi.fn(async (cmd: any) => {
    if (cmd.createIndexes) return { ok: 1 };
    if (cmd.find) {
      const f = cmd.filter ?? {};
      let rows = [...docs.values()].filter((d) => (f._id ? d._id === f._id : d.userId === f.userId));
      if (cmd.sort?.createdAtMs) rows = rows.sort((a, b) => b.createdAtMs - a.createdAtMs);
      return { cursor: { firstBatch: rows.slice(0, cmd.limit ?? 100) } };
    }
    if (cmd.update && !cmd.findAndModify) {
      for (const u of cmd.updates) {
        const cur = docs.get(u.q._id);
        if (u.u.$setOnInsert) {
          if (!cur && u.upsert) docs.set(u.q._id, { _id: u.q._id, ...u.u.$setOnInsert });
        } else if (cur && u.u.$set) Object.assign(cur, u.u.$set);
      }
      return { ok: 1 };
    }
    if (cmd.findAndModify) {
      const cur = docs.get(cmd.query._id);
      if (!cur || cur.answeredAtMs !== cmd.query.answeredAtMs) return { value: null };
      Object.assign(cur, cmd.update.$set);
      return { value: { ...cur } };
    }
    throw new Error('unexpected command ' + JSON.stringify(cmd));
  });
  return { docs, run };
}

const MISSED = {
  question: 'What is the powerhouse of the cell?',
  options: ['Nucleus', 'Mitochondria', 'Ribosome', 'Golgi body'],
  correctAnswer: 'Mitochondria',
  explanation: 'Mitochondria make ATP.',
  isCorrect: false,
  selectedAnswer: 'Nucleus'
};

let db: ReturnType<typeof fakeMongo>;

beforeEach(() => {
  vi.resetAllMocks();
  db = fakeMongo();
  __setRunCommandForTests(db.run);
  mp.user.findUnique.mockResolvedValue({ email: 'a@b.c', timezone: 'UTC' });
  mp.quizResult.findMany.mockResolvedValue([]);
  mp.quizResult.findFirst.mockResolvedValue(null);
  mp.course.findFirst.mockResolvedValue(null);
  mp.userProgress.findUnique.mockResolvedValue({ id: 'p1', currentXp: BigInt(100), currentStreak: BigInt(13) });
  mp.xpEvent.findFirst.mockResolvedValue(null);
  mp.$transaction.mockImplementation(async (ops: unknown[]) => ops);
  (applyStreakAdvanceOnActivity as any).mockResolvedValue({ changed: true });
  (recordEvent as any).mockResolvedValue(undefined);
});

describe('pure helpers', () => {
  it('resolves the correct option from text, letter or index', () => {
    const o = ['Nucleus', 'Mitochondria', 'Ribosome', 'Golgi body'];
    expect(resolveCorrectIndex(o, 'mitochondria')).toBe(1);
    expect(resolveCorrectIndex(o, 'C')).toBe(2);
    expect(resolveCorrectIndex(o, 'Option D')).toBe(3);
    expect(resolveCorrectIndex(o, 'b)')).toBe(1);
    expect(resolveCorrectIndex(o, 0)).toBe(0);
    expect(resolveCorrectIndex(o, '3')).toBe(3);
    expect(resolveCorrectIndex(o, 'Chloroplast')).toBe(-1);
    expect(resolveCorrectIndex(o, 'E')).toBe(-1);
    expect(resolveCorrectIndex(['A) Nucleus', 'B) Mitochondria', 'C) Ribosome', 'D) Golgi'], 'Mitochondria')).toBe(1);
  });

  it('only accepts four distinct options with a resolvable answer, and strips letter prefixes', () => {
    expect(toCandidate({ ...MISSED, options: ['True', 'False'] }, 'Bio', 'missed', 'r1')).toBeNull();
    expect(toCandidate({ ...MISSED, correctAnswer: 'Nope' }, 'Bio', 'missed', 'r1')).toBeNull();
    expect(toCandidate({ ...MISSED, options: ['x', 'x', 'y', 'z'], correctAnswer: 'y' }, 'Bio', 'missed', 'r1')).toBeNull();
    const c = toCandidate(
      { question: 'Q?', options: ['A) one', 'B) two', 'C) three', 'D) four'], correctAnswer: 'B' },
      'Bio',
      'generated',
      null
    );
    expect(c).toMatchObject({ options: ['one', 'two', 'three', 'four'], correctIndex: 1 });
  });

  it('picks the newest missed question that was not asked recently', () => {
    const results = [
      { id: 'r2', topic: 'Cells', questions: [{ ...MISSED, isCorrect: true }, MISSED] },
      { id: 'r1', topic: 'Plants', questions: [{ ...MISSED, question: 'Older miss?' }] }
    ];
    expect(pickMissedQuestion(results, [])).toMatchObject({ question: MISSED.question, topic: 'Cells', sourceId: 'r2' });
    expect(pickMissedQuestion(results, [MISSED.question.toUpperCase()])).toMatchObject({ question: 'Older miss?' });
    expect(pickMissedQuestion([{ id: 'r', topic: 't', questions: [{ ...MISSED, isCorrect: true }] }], [])).toBeNull();
  });
});

describe('getQuestionOfTheDay', () => {
  it('serves a previously missed question, without the answer key, and caches it for the day', async () => {
    mp.quizResult.findMany.mockResolvedValue([{ id: 'r1', topic: 'Cell biology', questions: [MISSED] }]);
    const doc = await getQuestionOfTheDay('u1', { now: NOW });
    expect(doc).toMatchObject({ _id: 'u1:2026-12-18', date: '2026-12-18', source: 'missed', correctIndex: 1 });
    expect(mGen).not.toHaveBeenCalled();

    const pub = toPublic(doc!);
    expect(pub).toEqual({
      id: '2026-12-18',
      question: MISSED.question,
      options: MISSED.options,
      topic: 'Cell biology',
      answered: false
    });

    mp.quizResult.findMany.mockResolvedValue([{ id: 'r9', topic: 'Other', questions: [{ ...MISSED, question: 'Different?' }] }]);
    const again = await getQuestionOfTheDay('u1', { now: new Date(NOW.getTime() + 3_600_000) });
    expect(again!.question).toBe(MISSED.question);
    expect(db.docs.size).toBe(1);
  });

  it('uses the local day of the user timezone', async () => {
    mp.user.findUnique.mockResolvedValue({ email: 'a@b.c', timezone: 'Pacific/Auckland' });
    mp.quizResult.findMany.mockResolvedValue([{ id: 'r1', topic: 'T', questions: [MISSED] }]);
    const doc = await getQuestionOfTheDay('u1', { now: new Date('2026-12-18T13:00:00Z') });
    expect(doc!.date).toBe('2026-12-19');
  });

  it('generates on the current course when nothing was missed', async () => {
    mp.course.findFirst.mockResolvedValue({ title: 'Intro to Biology', mainTopic: 'Biology', difficulty: 'medium' });
    mGen.mockResolvedValue({
      model: 'm',
      content: JSON.stringify({
        questions: [
          { question: 'Bad', options: ['a', 'b'], correctAnswer: 'a' },
          { question: 'What do ribosomes make?', options: ['Lipids', 'Proteins', 'DNA', 'Sugars'], correctAnswer: 'B', explanation: 'They translate mRNA.' }
        ]
      })
    });
    const doc = await getQuestionOfTheDay('u1', { now: NOW });
    expect(mGen).toHaveBeenCalledWith(expect.objectContaining({ topic: 'Biology', numberOfQuestions: 2 }));
    expect(doc).toMatchObject({ source: 'generated', topic: 'Biology', correctIndex: 1, question: 'What do ribosomes make?' });
  });

  it('returns null when there is no real data, when generation fails, or when generation is not allowed', async () => {
    expect(await getQuestionOfTheDay('u1', { now: NOW })).toBeNull();
    expect(mGen).not.toHaveBeenCalled();
    mp.course.findFirst.mockResolvedValue({ title: 'Bio', mainTopic: 'Bio', difficulty: 'easy' });
    mGen.mockRejectedValue(new Error('upstream down'));
    expect(await getQuestionOfTheDay('u1', { now: NOW })).toBeNull();
    mGen.mockClear();
    expect(await getQuestionOfTheDay('u1', { now: NOW, allowGenerate: false })).toBeNull();
    expect(mGen).not.toHaveBeenCalled();
    expect(db.docs.size).toBe(0);
  });
});

describe('answerQuestionOfTheDay', () => {
  beforeEach(async () => {
    mp.quizResult.findMany.mockResolvedValue([{ id: 'r1', topic: 'Cell biology', questions: [MISSED] }]);
    await getQuestionOfTheDay('u1', { now: NOW });
  });

  it('grades a correct answer, advances the streak and awards XP once', async () => {
    const res = await answerQuestionOfTheDay('u1', '2026-12-18', 1, NOW);
    expect(res).toEqual({
      correct: true,
      correctIndex: 1,
      explanation: 'Mitochondria make ATP.',
      streakDays: 13,
      xpAwarded: QOTD_XP_CORRECT,
      alreadyAnswered: false
    });
    expect(applyStreakAdvanceOnActivity).toHaveBeenCalledWith('u1', NOW);
    expect(mp.xpEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ source: 'daily', sourceId: 'qotd-2026-12-18', amount: BigInt(10) }) })
    );
    expect(recordEvent).toHaveBeenCalledTimes(1);
    expect(db.docs.get('u1:2026-12-18')).toMatchObject({ answerIndex: 1, correct: true, xpAwarded: 10 });

    // Second tap (e.g. widget after notification): same verdict, nothing re-awarded.
    const again = await answerQuestionOfTheDay('u1', '2026-12-18', 3, NOW);
    expect(again).toMatchObject({ correct: true, correctIndex: 1, xpAwarded: 0, alreadyAnswered: true });
    expect(applyStreakAdvanceOnActivity).toHaveBeenCalledTimes(1);
    // one XP row and one coin row, written once
    expect(mp.xpEvent.create.mock.calls.map((c: any[]) => c[0].data.source)).toEqual(['daily', 'coin_earn']);
    expect(toPublic(db.docs.get('u1:2026-12-18'))).toMatchObject({ answered: true, answerIndex: 1, correctIndex: 1, correct: true });
  });

  it('a wrong answer still counts as activity and earns the attempt XP', async () => {
    const res = await answerQuestionOfTheDay('u1', '2026-12-18', 0, NOW);
    expect(res).toMatchObject({ correct: false, correctIndex: 1, xpAwarded: QOTD_XP_ATTEMPT });
    expect(applyStreakAdvanceOnActivity).toHaveBeenCalled();
  });

  it('does not award XP twice in one local day (late answer to an older question)', async () => {
    mp.xpEvent.findFirst.mockResolvedValue({ id: 'x1' });
    const res = await answerQuestionOfTheDay('u1', '2026-12-18', 1, NOW);
    expect(res).toMatchObject({ correct: true, xpAwarded: 0 });
    expect(mp.xpEvent.create).not.toHaveBeenCalled();
  });

  it('only one of two racing answers is graded', async () => {
    const [a, b] = await Promise.all([
      answerQuestionOfTheDay('u1', '2026-12-18', 1, NOW),
      answerQuestionOfTheDay('u1', '2026-12-18', 0, NOW)
    ]);
    expect([a.alreadyAnswered, b.alreadyAnswered].sort()).toEqual([false, true]);
    expect(mp.xpEvent.create.mock.calls.filter((c: any[]) => c[0].data.source === 'daily')).toHaveLength(1);
  });

  it('creates the progress row for a learner who has none', async () => {
    mp.userProgress.findUnique.mockResolvedValueOnce(null).mockResolvedValue({ id: 'p1', currentXp: BigInt(0), currentStreak: BigInt(1) });
    const res = await answerQuestionOfTheDay('u1', '2026-12-18', 1, NOW);
    expect(mp.userProgress.create).toHaveBeenCalled();
    expect(res.streakDays).toBe(1);
  });

  it('still returns the verdict when the streak/XP write fails', async () => {
    (applyStreakAdvanceOnActivity as any).mockRejectedValue(new Error('db down'));
    const res = await answerQuestionOfTheDay('u1', '2026-12-18', 1, NOW);
    expect(res).toMatchObject({ correct: true, xpAwarded: 0 });
  });

  it('rejects bad ids, bad indexes, and other users or unknown days', async () => {
    await expect(answerQuestionOfTheDay('u1', 'u2:2026-12-18', 1)).rejects.toMatchObject({ status: 400 });
    await expect(answerQuestionOfTheDay('u1', '2026-12-18', 4)).rejects.toMatchObject({ status: 400 });
    await expect(answerQuestionOfTheDay('u1', '2026-12-17', 1)).rejects.toMatchObject({ status: 404 });
    await expect(answerQuestionOfTheDay('u2', '2026-12-18', 1)).rejects.toMatchObject({ status: 404 });
  });

  it('stores into the raw collection with a TTL date', () => {
    const upsert = db.run.mock.calls.map((c) => c[0]).find((c: any) => c.update === QOTD_COLLECTION);
    expect(upsert.updates[0].u.$setOnInsert.expiresAt.$date).toMatch(/^2027-02-/);
  });
});
