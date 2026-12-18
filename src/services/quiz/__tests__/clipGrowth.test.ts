import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/config/db/prisma', () => {
  const m: any = {
    user: { findUnique: vi.fn() },
    quizResult: { findUnique: vi.fn() },
    sharedQuizSession: { findUnique: vi.fn() }
  };
  return { default: m };
});
vi.mock('@/validations/envSchema', () => ({ ENV: { JWT_SECRET: 'test-secret-test-secret-test-secret' } }));
vi.mock('@/services/notifications/studyPushes.js', () => ({ notifyChallengeTaken: vi.fn().mockResolvedValue({ sent: true }) }));
vi.mock('@/services/openai/openaiService', () => ({ default: { generateQuiz: vi.fn() } }));
vi.mock('@/services/streakService', () => ({ applyStreakAdvanceOnActivity: vi.fn() }));
vi.mock('@/services/activityService', () => ({ recordEvent: vi.fn() }));

import prisma from '@/config/db/prisma';
import { notifyChallengeTaken } from '@/services/notifications/studyPushes.js';
import {
  __setRunCommandForTests,
  CHALLENGE_ATTEMPT_COLLECTION,
  CHALLENGE_COLLECTION,
  LIVE_GUEST_COLLECTION,
  MAX_GUESTS_PER_SESSION,
  answerLive,
  attemptChallenge,
  cleanNickname,
  createChallenge,
  firstName,
  getChallenge,
  getLiveInfo,
  getLiveLeaderboard,
  getLiveQuestions,
  guestParticipants,
  issueGuestToken,
  joinLive,
  guestsAllowed,
  setGuestsAllowed,
  GUESTS_OFF_MESSAGE,
  toPlayable,
  verifyGuestToken
} from '@/services/quiz/clipGrowth';

const mp = prisma as any;
const mPush = notifyChallengeTaken as unknown as ReturnType<typeof vi.fn>;
const NOW = new Date('2026-12-18T10:00:00Z');

/** In-memory stand-in for the raw collection commands the service uses. */
function fakeMongo() {
  const cols = new Map<string, Map<string, any>>();
  const col = (n: string) => cols.get(n) ?? cols.set(n, new Map()).get(n)!;
  const matches = (d: any, f: Record<string, any>) =>
    Object.entries(f).every(([k, v]) => {
      const cur = k.split('.').reduce((o: any, p) => (o == null ? undefined : o[p]), d);
      if (v && typeof v === 'object' && '$exists' in v) return (cur !== undefined) === v.$exists;
      return cur === v;
    });
  const apply = (d: any, u: any) => {
    const put = (k: string, fn: (old: any) => any) => {
      const parts = k.split('.');
      let o = d;
      for (const p of parts.slice(0, -1)) o = o[p] ??= {};
      o[parts[parts.length - 1]!] = fn(o[parts[parts.length - 1]!]);
    };
    for (const [k, v] of Object.entries(u.$set ?? {})) put(k, () => v);
    for (const [k, v] of Object.entries(u.$inc ?? {})) put(k, (old) => (old ?? 0) + (v as number));
  };
  const run = vi.fn(async (cmd: any) => {
    if (cmd.createIndexes) return { ok: 1 };
    if (cmd.insert) {
      for (const d of cmd.documents) col(cmd.insert).set(d._id, structuredClone(d));
      return { ok: 1 };
    }
    if (cmd.find) {
      const rows = [...col(cmd.find).values()].filter((d) => matches(d, cmd.filter ?? {}));
      return { cursor: { firstBatch: rows.slice(0, cmd.limit ?? 100).map((r) => structuredClone(r)) } };
    }
    if (cmd.findAndModify) {
      const cur = [...col(cmd.findAndModify).values()].find((d) => matches(d, cmd.query));
      if (!cur) return { value: null };
      apply(cur, cmd.update);
      return { value: structuredClone(cur) };
    }
    if (cmd.update) {
      for (const u of cmd.updates) {
        const hit = [...col(cmd.update).values()].filter((d) => matches(d, u.q));
        if (!hit.length && u.upsert) col(cmd.update).set(u.q._id, { ...u.q });
        for (const d of col(cmd.update).values()) if (matches(d, u.q)) apply(d, u.u);
      }
      return { ok: 1 };
    }
    throw new Error('unexpected command ' + JSON.stringify(cmd));
  });
  return { col, run };
}

const QUESTIONS = [
  { id: 1, question: 'Powerhouse of the cell?', options: ['Nucleus', 'Mitochondria', 'Ribosome', 'Golgi'], correctAnswer: 'Mitochondria', explanation: 'Makes ATP.' },
  { id: 2, question: 'Gas plants absorb?', options: ['Oxygen', 'Nitrogen', 'Carbon dioxide', 'Helium'], correctAnswer: 'C', explanation: 'CO2.' },
  { id: 3, question: 'Explain osmosis.', options: [], correctAnswer: 'free text', explanation: '' }
];
const SESSION = {
  sessionCode: 'ABC234',
  title: 'Cells',
  topic: 'Biology',
  creatorName: 'Ada Lovelace',
  isActive: true,
  expiresAt: null,
  timeLimit: null,
  numberOfQuestions: 3,
  questions: QUESTIONS,
  participants: [{ userId: 'u9', email: 'sam@x.com', name: 'Sam Smith', score: 1, accuracy: 50, completedAt: '2026-12-18T09:00:00.000Z', resultId: 'r9' }]
};

let db: ReturnType<typeof fakeMongo>;
beforeEach(() => {
  vi.clearAllMocks();
  db = fakeMongo();
  __setRunCommandForTests(db.run);
  mp.sharedQuizSession.findUnique.mockResolvedValue(SESSION);
});

describe('pure helpers', () => {
  it('cleans nicknames', () => {
    expect(cleanNickname('  Ada   L. ')).toBe('Ada L.');
    expect(cleanNickname('<b>Bo</b>')).toBe('bBob');
    expect(cleanNickname('x'.repeat(50))).toHaveLength(20);
    expect(cleanNickname('   ')).toBeNull();
    expect(cleanNickname('!!!')).toBeNull();
    expect(cleanNickname(42)).toBeNull();
  });
  it('shows a first name, never an email', () => {
    expect(firstName('Ada Lovelace')).toBe('Ada');
    expect(firstName('ada@x.com')).toBe('A friend');
    expect(firstName(null, 'Your host')).toBe('Your host');
  });
  it('keeps only gradable multiple-choice questions', () => {
    const p = toPlayable(QUESTIONS);
    expect(p).toHaveLength(2);
    expect(p[1]).toMatchObject({ correctIndex: 2 });
    expect(toPlayable([JSON.stringify(QUESTIONS[0])])).toHaveLength(1);
    expect(toPlayable(null)).toEqual([]);
  });
  it('guest tokens are bound to one session code', () => {
    const t = issueGuestToken('ABC234', 'g_1');
    expect(verifyGuestToken(t, 'ABC234')).toBe('g_1');
    expect(verifyGuestToken(t, 'ZZZ999')).toBeNull();
    expect(verifyGuestToken('junk', 'ABC234')).toBeNull();
    expect(verifyGuestToken(issueGuestToken('ABC234', 'g_1', new Date('2020-01-01')), 'ABC234')).toBeNull();
  });
});

describe('live quiz guests', () => {
  it('describes a session without questions or emails', async () => {
    const info = await getLiveInfo('abc234', NOW);
    expect(info).toEqual({ code: 'ABC234', title: 'Cells', topic: 'Biology', hostFirstName: 'Ada', questionCount: 2, timeLimit: null, state: 'open', guestsAllowed: true });
    expect(mp.sharedQuizSession.findUnique).toHaveBeenCalledWith({ where: { sessionCode: 'ABC234' } });
  });

  it('404s unknown and malformed codes', async () => {
    mp.sharedQuizSession.findUnique.mockResolvedValue(null);
    await expect(getLiveInfo('NOPE22')).rejects.toMatchObject({ status: 404 });
    await expect(getLiveInfo('../x')).rejects.toMatchObject({ status: 404 });
  });

  it('never sends the answer key with the questions', async () => {
    const out = await getLiveQuestions('ABC234', NOW);
    expect(out.questions).toHaveLength(2);
    expect(JSON.stringify(out)).not.toMatch(/correct|explanation|Makes ATP/i);
  });

  it('refuses to join a closed or expired session, or without a nickname', async () => {
    await expect(joinLive('ABC234', ' ', NOW)).rejects.toMatchObject({ status: 400, code: 'INVALID_NICKNAME' });
    mp.sharedQuizSession.findUnique.mockResolvedValue({ ...SESSION, isActive: false });
    await expect(joinLive('ABC234', 'Bo', NOW)).rejects.toMatchObject({ status: 410, code: 'CLOSED' });
    mp.sharedQuizSession.findUnique.mockResolvedValue({ ...SESSION, expiresAt: new Date(NOW.getTime() - 1) });
    await expect(joinLive('ABC234', 'Bo', NOW)).rejects.toMatchObject({ status: 410, code: 'EXPIRED' });
  });

  it('caps guests per session', async () => {
    for (let i = 0; i < MAX_GUESTS_PER_SESSION; i++) db.col(LIVE_GUEST_COLLECTION).set(`g${i}`, { _id: `g${i}`, code: 'ABC234' });
    await expect(joinLive('ABC234', 'Bo', NOW)).rejects.toMatchObject({ status: 429, code: 'SESSION_FULL' });
  });

  it('join → answer → leaderboard, first answer wins, guests marked', async () => {
    const j = await joinLive('ABC234', 'Bo', NOW);
    expect(j).toMatchObject({ nickname: 'Bo', questionCount: 2 });
    expect(j.guestId).toMatch(/^g_/);

    const a1 = await answerLive('ABC234', { guestToken: j.guestToken, questionIndex: 0, selectedIndex: 1 }, NOW);
    expect(a1).toEqual({ correct: true, correctIndex: 1, explanation: 'Makes ATP.', score: 1, answered: 1, total: 2, finished: false });

    // Changing the answer afterwards does nothing.
    const replay = await answerLive('ABC234', { guestToken: j.guestToken, questionIndex: 0, selectedIndex: 0 }, NOW);
    expect(replay).toMatchObject({ correct: true, score: 1, answered: 1 });

    const a2 = await answerLive('ABC234', { guestToken: j.guestToken, questionIndex: 1, selectedIndex: 2 }, new Date(NOW.getTime() + 30_000));
    expect(a2).toMatchObject({ correct: true, score: 2, answered: 2, finished: true });
    expect(db.col(LIVE_GUEST_COLLECTION).get(j.guestId).completedAtMs).toBe(NOW.getTime() + 30_000);

    const board = await getLiveLeaderboard('ABC234', j.guestToken);
    expect(board.players).toBe(2);
    expect(board.rows[0]).toEqual({ rank: 1, name: 'Bo', score: 2, total: 2, guest: true, you: true });
    expect(board.rows[1]).toMatchObject({ rank: 2, name: 'Sam', guest: false, you: false });
    expect(board.you).toMatchObject({ rank: 1 });
    expect(JSON.stringify(board)).not.toContain('sam@x.com');

    const forHost = await guestParticipants('ABC234', 2);
    expect(forHost).toEqual([
      expect.objectContaining({ guest: true, name: 'Bo', score: 2, accuracy: 100, timeSpent: 30, userId: '', resultId: '' })
    ]);
  });

  it('rejects bad tokens, other sessions\' tokens and out-of-range answers', async () => {
    const j = await joinLive('ABC234', 'Bo', NOW);
    await expect(answerLive('ABC234', { guestToken: 'x', questionIndex: 0, selectedIndex: 0 }, NOW)).rejects.toMatchObject({ status: 401 });
    await expect(answerLive('ABC234', { guestToken: issueGuestToken('OTHER2', j.guestId), questionIndex: 0, selectedIndex: 0 }, NOW)).rejects.toMatchObject({ status: 401 });
    await expect(answerLive('ABC234', { guestToken: j.guestToken, questionIndex: 7, selectedIndex: 0 }, NOW)).rejects.toMatchObject({ code: 'INVALID_QUESTION' });
    await expect(answerLive('ABC234', { guestToken: j.guestToken, questionIndex: 0, selectedIndex: 9 }, NOW)).rejects.toMatchObject({ code: 'INVALID_ANSWER' });
    mp.sharedQuizSession.findUnique.mockResolvedValue({ ...SESSION, isActive: false });
    await expect(answerLive('ABC234', { guestToken: j.guestToken, questionIndex: 0, selectedIndex: 1 }, NOW)).rejects.toMatchObject({ status: 410 });
  });

  it('guests who never answered are not on the board; lookup failures return none', async () => {
    await joinLive('ABC234', 'Idle', NOW);
    expect(await guestParticipants('ABC234', 2)).toEqual([]);
    __setRunCommandForTests(async () => {
      throw new Error('mongo down');
    });
    expect(await guestParticipants('ABC234', 2)).toEqual([]);
  });
});

describe('host setting: allow guests vs accounts only', () => {
  const HOST = { sessionCode: 'ABC234', creatorId: 'host1', creatorEmail: 'host@x.com' };

  it('guests are allowed by default and when the lookup fails', async () => {
    expect(await guestsAllowed('ABC234')).toBe(true);
    __setRunCommandForTests(async () => {
      throw new Error('mongo down');
    });
    expect(await guestsAllowed('ABC234')).toBe(true);
  });

  it('only the host can switch it, and it must be a boolean', async () => {
    mp.sharedQuizSession.findUnique.mockResolvedValue(HOST);
    await expect(setGuestsAllowed({ id: 'someone' }, 'ABC234', false)).rejects.toMatchObject({ status: 403 });
    await expect(setGuestsAllowed({ id: 'host1' }, 'ABC234', 'no')).rejects.toMatchObject({ status: 400 });
    expect(await setGuestsAllowed({ id: 'host1' }, 'abc234', false)).toEqual({ code: 'ABC234', allowGuests: false });
    expect(await guestsAllowed('ABC234')).toBe(false);
    mp.sharedQuizSession.findUnique.mockResolvedValue(null);
    await expect(setGuestsAllowed({ id: 'host1' }, 'ABC234', true)).rejects.toMatchObject({ status: 404 });
  });

  it('accounts only: info says so, joining and answering are refused with a clear message; back on works', async () => {
    const early = await joinLive('ABC234', 'Early', NOW);
    mp.sharedQuizSession.findUnique.mockResolvedValueOnce(HOST);
    await setGuestsAllowed({ id: 'host1' }, 'ABC234', false);
    expect((await getLiveInfo('ABC234', NOW)).guestsAllowed).toBe(false);
    await expect(joinLive('ABC234', 'Bo', NOW)).rejects.toMatchObject({ status: 403, code: 'GUESTS_OFF', message: GUESTS_OFF_MESSAGE });
    await expect(
      answerLive('ABC234', { guestToken: early.guestToken, questionIndex: 0, selectedIndex: 1 }, NOW)
    ).rejects.toMatchObject({ status: 403, code: 'GUESTS_OFF' });
    mp.sharedQuizSession.findUnique.mockResolvedValueOnce(HOST);
    await setGuestsAllowed({ id: 'host1' }, 'ABC234', true);
    await expect(joinLive('ABC234', 'Bo', NOW)).resolves.toMatchObject({ nickname: 'Bo' });
  });
});

describe('challenge links', () => {
  const RID = 'a'.repeat(24);
  const RESULT = {
    id: RID,
    userId: 'u1',
    topic: 'Photosynthesis',
    questions: [
      { question: 'Q1?', options: ['a1', 'b1', 'c1', 'd1'], correctAnswer: 'b1', selectedAnswer: 'b1', isCorrect: true, explanation: 'E1' },
      { question: 'Q2?', options: ['a2', 'b2', 'c2', 'd2'], correctAnswer: 'c2', selectedAnswer: 'a2', isCorrect: false, explanation: 'E2' },
      { question: 'Essay?', options: [], correctAnswer: 'text', selectedAnswer: 'text', isCorrect: true },
      { question: 'Q3?', options: ['True', 'False'], correctAnswer: 'True', selectedAnswer: 'True', isCorrect: null, explanation: '' }
    ]
  };
  beforeEach(() => {
    mp.quizResult.findUnique.mockResolvedValue(RESULT);
    mp.user.findUnique.mockResolvedValue({ name: 'Ada Lovelace' });
  });

  it('creates one challenge per result with the score over the shared questions', async () => {
    const out = await createChallenge({ id: 'u1' }, RID, NOW);
    expect(out.url).toBe(`https://app.learnrithm.com/challenge/${out.challengeId}`);
    const doc = db.col(CHALLENGE_COLLECTION).get(out.challengeId);
    expect(doc).toMatchObject({ challengerFirstName: 'Ada', challengerScore: 2, topic: 'Photosynthesis', quizResultId: RID });
    expect(doc.questions).toHaveLength(3);
    expect(await createChallenge({ id: 'u1', name: 'Ada' }, RID, NOW)).toEqual(out);
    expect(db.col(CHALLENGE_COLLECTION).size).toBe(1);
  });

  it('only the owner of a result can share it', async () => {
    await expect(createChallenge({ id: 'someone-else' }, RID)).rejects.toMatchObject({ status: 404 });
    await expect(createChallenge({ id: 'u1' }, 'nope')).rejects.toMatchObject({ status: 400 });
    mp.quizResult.findUnique.mockResolvedValue({ ...RESULT, questions: [RESULT.questions[2]] });
    await expect(createChallenge({ id: 'u1' }, RID)).rejects.toMatchObject({ status: 422, code: 'NO_QUESTIONS' });
  });

  it('serves the challenge without the answer key', async () => {
    const { challengeId } = await createChallenge({ id: 'u1' }, RID, NOW);
    const c = await getChallenge(challengeId);
    expect(c).toMatchObject({ title: 'Photosynthesis challenge', challengerFirstName: 'Ada', challengerScore: 2, total: 3, attempts: 0 });
    expect(c.questions[0]).toEqual({ index: 0, question: 'Q1?', options: ['a1', 'b1', 'c1', 'd1'] });
    expect(JSON.stringify(c)).not.toMatch(/correctIndex|explanation|E1/);
    await expect(getChallenge('missing-id')).rejects.toMatchObject({ status: 404 });
    await expect(getChallenge('$ne')).rejects.toMatchObject({ status: 404 });
  });

  it('grades an attempt, ranks it, stores it and pushes the challenger', async () => {
    const { challengeId } = await createChallenge({ id: 'u1' }, RID, NOW);
    const out = await attemptChallenge(challengeId, { nickname: 'Bo', answers: [1, 2, 0] }, NOW);
    expect(out).toMatchObject({ score: 3, total: 3, challengerScore: 2, challengerFirstName: 'Ada', rank: 1, players: 2 });
    expect(out.perQuestion).toEqual([
      { correct: true, correctIndex: 1, explanation: 'E1' },
      { correct: true, correctIndex: 2, explanation: 'E2' },
      { correct: true, correctIndex: 0, explanation: '' }
    ]);
    expect(db.col(CHALLENGE_ATTEMPT_COLLECTION).size).toBe(1);
    expect(db.col(CHALLENGE_COLLECTION).get(challengeId).attempts).toBe(1);
    await vi.waitFor(() => expect(mPush).toHaveBeenCalledTimes(1));
    expect(mPush).toHaveBeenCalledWith(
      expect.objectContaining({ challengerId: 'u1', resultId: RID, nickname: 'Bo', score: 3, total: 3, challengerScore: 2, topic: 'Photosynthesis', attemptId: out.attemptId })
    );

    // Skipped / junk answers are graded wrong; rank counts the challenger and earlier attempts.
    const second = await attemptChallenge(challengeId, { nickname: 'Cy', answers: [1, null, 'x'] }, NOW);
    expect(second).toMatchObject({ score: 1, rank: 3, players: 3 });
  });

  it('rejects a wrong number of answers or a missing nickname', async () => {
    const { challengeId } = await createChallenge({ id: 'u1' }, RID, NOW);
    await expect(attemptChallenge(challengeId, { nickname: 'Bo', answers: [1] })).rejects.toMatchObject({ code: 'INVALID_ANSWERS' });
    await expect(attemptChallenge(challengeId, { nickname: '', answers: [1, 2, 0] })).rejects.toMatchObject({ code: 'INVALID_NICKNAME' });
    expect(mPush).not.toHaveBeenCalled();
  });
});
