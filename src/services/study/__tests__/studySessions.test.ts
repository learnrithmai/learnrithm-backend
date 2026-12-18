import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/config/db/prisma', () => {
  const m: any = {
    user: { findUnique: vi.fn() },
    quizResult: { findMany: vi.fn(), create: vi.fn() },
    course: { findFirst: vi.fn(), findMany: vi.fn() },
    conceptMastery: { findMany: vi.fn() },
    userProgress: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn() },
    xpEvent: { findFirst: vi.fn(), create: vi.fn() },
    $transaction: vi.fn(async (ops: unknown[]) => ops)
  };
  return { default: m };
});
vi.mock('@/services/openai/openaiService', () => ({ default: { generateQuiz: vi.fn(), chatCompletion: vi.fn() } }));
vi.mock('@/services/streakService', () => ({ applyStreakAdvanceOnActivity: vi.fn() }));
vi.mock('@/services/activityService', () => ({ recordEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@/services/course/progressSync', async (orig) => ({
  ...(await orig<typeof import('@/services/course/progressSync')>()),
  syncSubtopicCompletion: vi.fn().mockResolvedValue({})
}));

import prisma from '@/config/db/prisma';
import openaiService from '@/services/openai/openaiService';
import { applyStreakAdvanceOnActivity } from '@/services/streakService';
import { syncSubtopicCompletion } from '@/services/course/progressSync';
import { __setRunCommandForTests, STUDY_SESSIONS_COLLECTION } from '@/services/study/studyStore';
import { createExam } from '@/services/study/studyExams';
import {
  completeStudySession,
  computeSessionXp,
  gradeProve,
  missedQuestionsFor,
  planStudySession,
  splitMinutes
} from '@/services/study/studySessions';
import { fakeMongo } from './fakeMongo';

const mp = prisma as any;
const mGen = (openaiService as any).generateQuiz as ReturnType<typeof vi.fn>;
const mChat = (openaiService as any).chatCompletion as ReturnType<typeof vi.fn>;
const NOW = new Date('2026-12-18T10:00:00Z');
let db: ReturnType<typeof fakeMongo>;

const gen = (n: number, tag = 'G') =>
  JSON.stringify(
    Array.from({ length: n }, (_, i) => ({
      question: `${tag} question ${i + 1}?`,
      options: ['Alpha', 'Beta', 'Gamma', 'Delta'],
      correctAnswer: 'Beta',
      explanation: `Because ${i + 1}.`
    }))
  );

const COURSE_ID = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const COURSE = {
  id: COURSE_ID,
  title: 'Chemistry',
  mainTopic: 'Chemistry',
  difficulty: 'medium',
  content: JSON.stringify({
    sections: [
      { title: 'M1', subtopics: [{ title: 'Atoms', done: true, theory: 'x' }, { title: 'Electrolysis', done: false, theory: 'Ions move to electrodes.' }] }
    ]
  })
};

const MISSED = (q: string) => ({
  question: q,
  options: ['Nucleus', 'Mitochondria', 'Ribosome', 'Golgi body'],
  correctAnswer: 'Mitochondria',
  selectedAnswer: 'Nucleus',
  explanation: 'Mitochondria make ATP.',
  isCorrect: false
});

beforeEach(() => {
  vi.resetAllMocks();
  db = fakeMongo();
  __setRunCommandForTests(db.run);
  mp.user.findUnique.mockResolvedValue({ email: 'a@b.c', timezone: 'UTC' });
  mp.quizResult.findMany.mockResolvedValue([]);
  mp.quizResult.create.mockResolvedValue({ id: 'qr1' });
  mp.course.findFirst.mockResolvedValue(null);
  mp.course.findMany.mockResolvedValue([]);
  mp.conceptMastery.findMany.mockResolvedValue([]);
  mp.userProgress.findUnique.mockResolvedValue({ id: 'p1', currentXp: BigInt(100), currentStreak: BigInt(4) });
  mp.xpEvent.findFirst.mockResolvedValue(null);
  mp.$transaction.mockImplementation(async (ops: unknown[]) => ops);
  mGen.mockImplementation(async (p: any) => ({ content: gen(p.numberOfQuestions) }));
  mChat.mockResolvedValue({ content: JSON.stringify({ keyPoints: ['Point one.', 'Point two.'] }) });
});

describe('pure helpers', () => {
  it('xp: full base when passed, half when not, nothing when given up', () => {
    expect(computeSessionXp(25, true, 4)).toBe(50);
    expect(computeSessionXp(25, false, 1)).toBe(20);
    expect(computeSessionXp(10, true, 3)).toBe(25);
    expect(computeSessionXp(45, true, 5)).toBe(85);
    expect(computeSessionXp(45, true, 5, true)).toBe(0);
  });

  it('grades against the stored key and passes at 60%', () => {
    const prove = [0, 1, 2, 3, 0].map((c, i) => ({ id: `x${i}`, question: 'q', options: ['a', 'b', 'c', 'd'], correctIndex: c, explanation: '' }));
    const g = gradeProve(prove, [0, 1, 2, 0, null]);
    expect(g).toMatchObject({ correct: 3, answered: 4, total: 5, score: 60, passed: true });
    expect(gradeProve(prove, [0, 1, 9, 'x']).passed).toBe(false);
    expect(gradeProve(prove, undefined)).toMatchObject({ correct: 0, answered: 0, passed: false });
  });

  it('splits the time between the three phases', () => {
    expect(splitMinutes(25)).toEqual({ learn: 10, practise: 9, prove: 6 });
    const s = splitMinutes(10);
    expect(s.learn + s.practise + s.prove).toBe(10);
  });

  it('collects missed questions for a topic once each', () => {
    const rows = [
      { id: 'r1', topic: 'Cell biology', questions: [MISSED('What is the powerhouse of the cell?'), { ...MISSED('Right one?'), isCorrect: true }] },
      { id: 'r2', topic: 'cell biology', questions: [MISSED('What is the powerhouse of the cell?')] },
      { id: 'r3', topic: 'Algebra', questions: [MISSED('Other?')] }
    ];
    const m = missedQuestionsFor(rows, { topic: 'Cell Biology' });
    expect(m).toHaveLength(1);
    expect(m[0]).toMatchObject({ correctIndex: 1, yourAnswer: 'Nucleus' });
  });
});

describe('planning', () => {
  it('course goal: the next unfinished lesson, questions on it, no exit-quiz answer key', async () => {
    mp.course.findFirst.mockResolvedValue(COURSE);
    const plan = await planStudySession('u1', { minutes: 25, goal: { type: 'course', courseId: COURSE_ID } }, NOW);
    expect(plan.title).toBe('Electrolysis');
    expect(plan.learn).toMatchObject({ kind: 'lesson', courseId: COURSE_ID, lessonTitle: 'Electrolysis', lessonNumber: 2, moduleIndex: 0, lessonIndex: 1 });
    expect(plan.learn.summary).toContain('Ions move');
    expect(plan.practise.questions).toHaveLength(5);
    expect(plan.practise.questions[0]).toHaveProperty('correctIndex', 1);
    expect(plan.prove.questions).toHaveLength(4);
    expect(plan.prove.questions[0]).not.toHaveProperty('correctIndex');
    expect(plan.prove.questions[0]).not.toHaveProperty('explanation');
    expect(mGen.mock.calls[0][0]).toMatchObject({ topic: 'Electrolysis', numberOfQuestions: 9, difficulty: 'medium' });
    expect(mGen.mock.calls[0][0].documentContent).toContain('Ions move');
  });

  it('returns the same open plan instead of generating again', async () => {
    mp.course.findFirst.mockResolvedValue(COURSE);
    const a = await planStudySession('u1', { minutes: 10, goal: { type: 'course', courseId: COURSE_ID } }, NOW);
    const b = await planStudySession('u1', { minutes: 10, goal: { type: 'course', courseId: COURSE_ID } }, NOW);
    expect(b.sessionId).toBe(a.sessionId);
    expect(mGen).toHaveBeenCalledTimes(1);
    const c = await planStudySession('u1', { minutes: 25, goal: { type: 'course', courseId: COURSE_ID } }, NOW);
    expect(c.sessionId).not.toBe(a.sessionId);
  });

  it('weak topic: reviews and practises their own missed questions, proves with new ones', async () => {
    mp.quizResult.findMany.mockResolvedValue([
      { id: 'r1', topic: 'Cell biology', questions: [MISSED('What is the powerhouse of the cell?'), MISSED('Where is DNA kept?')] }
    ]);
    const plan = await planStudySession('u1', { minutes: 10, goal: { type: 'topic' } }, NOW);
    expect(plan.topic).toBe('Cell biology');
    expect(plan.learn.kind).toBe('review');
    expect(plan.learn.cards?.[0]).toMatchObject({ yourAnswer: 'Nucleus', correctAnswer: 'Mitochondria' });
    expect(plan.practise.questions.map((q) => q.question).slice(0, 2)).toEqual(['What is the powerhouse of the cell?', 'Where is DNA kept?']);
    // 3 prove + 1 practise top-up
    expect(mGen.mock.calls[0][0].numberOfQuestions).toBe(4);
    expect(plan.prove.questions.every((q) => q.question.startsWith('G question'))).toBe(true);
    expect(mChat).not.toHaveBeenCalled();
  });

  it('prefers the lowest concept mastery, and writes key points for a topic with no history', async () => {
    mp.conceptMastery.findMany.mockResolvedValue([{ topic: 'Stoichiometry' }]);
    const plan = await planStudySession('u1', { minutes: 10, goal: { type: 'topic' } }, NOW);
    expect(plan.topic).toBe('Stoichiometry');
    expect(plan.learn).toMatchObject({ kind: 'notes', keyPoints: ['Point one.', 'Point two.'] });
  });

  it('exam goal: plans today\'s exam session and remembers the readiness before it', async () => {
    const exam = await createExam('u1', { subject: 'Chemistry', examDate: '2026-12-30' }, NOW);
    const plan = await planStudySession('u1', { minutes: 25, goal: { type: 'exam', examId: exam.id } }, NOW);
    expect(plan.goal).toMatchObject({ type: 'exam', examId: exam.id });
    const stored = [...db.col(STUDY_SESSIONS_COLLECTION).values()][0];
    expect(stored).toMatchObject({ examId: exam.id, readinessBefore: 0, topic: 'Chemistry' });
  });

  it('fails clearly when there is nothing to study or no questions could be built', async () => {
    await expect(planStudySession('u1', { minutes: 25, goal: { type: 'topic' } }, NOW)).rejects.toMatchObject({ code: 'NO_TOPIC' });
    await expect(planStudySession('u1', { minutes: 30, goal: { type: 'topic', topic: 'x' } }, NOW)).rejects.toMatchObject({ code: 'INVALID_MINUTES' });
    await expect(planStudySession('u1', { minutes: 25, goal: { type: 'exam', examId: 'nope' } }, NOW)).rejects.toMatchObject({ code: 'EXAM_NOT_FOUND' });
    mGen.mockRejectedValue(new Error('provider down'));
    await expect(planStudySession('u1', { minutes: 25, goal: { type: 'topic', topic: 'Algebra' } }, NOW)).rejects.toMatchObject({
      status: 503,
      code: 'PLAN_UNAVAILABLE'
    });
  });
});

describe('completing', () => {
  async function planned() {
    mp.course.findFirst.mockResolvedValue(COURSE);
    return planStudySession('u1', { minutes: 25, goal: { type: 'course', courseId: COURSE_ID } }, NOW);
  }

  it('passed: saves the exit quiz for spaced review, awards XP once, advances the streak, completes the lesson', async () => {
    const plan = await planned();
    // generated key is always index 1
    const summary = await completeStudySession('u1', plan.sessionId, { learnDone: true, practiseScore: 0.8, proveAnswers: [1, 1, 1, 0], minutesFocused: 21 }, NOW);
    expect(summary).toMatchObject({ proveScore: 75, proveCorrect: 3, proveTotal: 4, passed: true, gaveUp: false, xp: 45, streakDays: 4, reviewScheduled: true });
    expect(summary.learnt).toEqual(['Lesson 2: Electrolysis', 'Practised 5 questions, 4 right', 'Exit quiz: 3 of 4 right']);
    expect(summary.review[3]).toMatchObject({ correctIndex: 1, yourIndex: 0 });
    expect(applyStreakAdvanceOnActivity).toHaveBeenCalledWith('u1', NOW);

    const saved = mp.quizResult.create.mock.calls[0][0].data;
    expect(saved).toMatchObject({ userId: 'u1', topic: 'Electrolysis', quizType: 'study_session', score: 3, totalQuestions: 4, accuracy: 75, completed: true, timeSpent: 1260, courseId: COURSE_ID });
    expect(saved.failedQuestionIds).toEqual(['x4']);
    expect(saved.questions[3]).toMatchObject({ isCorrect: false, correctAnswer: 'Beta', selectedAnswer: 'Alpha' });

    expect(mp.xpEvent.create.mock.calls[0][0].data).toMatchObject({ source: 'study_session', sourceId: plan.sessionId, amount: BigInt(45) });
    expect(syncSubtopicCompletion).toHaveBeenCalledWith(expect.objectContaining({ courseId: COURSE_ID, subtopicTitle: 'Electrolysis' }));

    // replay returns the stored summary and credits nothing twice
    const again = await completeStudySession('u1', plan.sessionId, { proveAnswers: [1, 1, 1, 1] }, NOW);
    expect(again).toEqual(summary);
    expect(mp.quizResult.create).toHaveBeenCalledTimes(1);
    expect(mp.xpEvent.create).toHaveBeenCalledTimes(1);
  });

  it('not passed: half the base XP, lesson stays open', async () => {
    const plan = await planned();
    const summary = await completeStudySession('u1', plan.sessionId, { learnDone: true, proveAnswers: [1, 0, 0, 0], minutesFocused: 25 }, NOW);
    expect(summary).toMatchObject({ passed: false, proveScore: 25, xp: 20 });
    expect(syncSubtopicCompletion).not.toHaveBeenCalled();
    expect(summary.nextSession).toMatchObject({ title: 'Electrolysis', goal: { type: 'course', courseId: COURSE_ID } });
  });

  it('giving up forfeits the XP and does not count for the streak', async () => {
    const plan = await planned();
    const summary = await completeStudySession('u1', plan.sessionId, { proveAnswers: [1, 1, 1, 1], minutesFocused: 6, gaveUp: true }, NOW);
    expect(summary).toMatchObject({ gaveUp: true, passed: false, xp: 0, reviewScheduled: false });
    expect(applyStreakAdvanceOnActivity).not.toHaveBeenCalled();
    expect(mp.quizResult.create).not.toHaveBeenCalled();
    expect(mp.xpEvent.create).not.toHaveBeenCalled();
  });

  it('exam session: reports readiness before and after and tomorrow\'s session', async () => {
    const exam = await createExam('u1', { subject: 'Chemistry', examDate: '2026-12-30' }, NOW);
    const plan = await planStudySession('u1', { minutes: 25, goal: { type: 'exam', examId: exam.id } }, NOW);
    mp.quizResult.findMany.mockResolvedValue([{ id: 'qr1', topic: 'Chemistry', score: 4, totalQuestions: 4, questions: [] }]);
    const summary = await completeStudySession('u1', plan.sessionId, { learnDone: true, proveAnswers: [1, 1, 1, 1], minutesFocused: 25 }, NOW);
    // coverage 1/12, accuracy 1 → round(100 * (0.5/12 + 0.5)) = 54
    expect(summary.readiness).toEqual({ subject: 'Chemistry', before: 0, after: 54, daysLeft: 12 });
    expect(summary.nextSession).toMatchObject({ when: 'tomorrow', minutes: 25, goal: { type: 'exam', examId: exam.id } });
  });

  it('404s for a session that is not theirs', async () => {
    const plan = await planned();
    await expect(completeStudySession('u2', plan.sessionId, {}, NOW)).rejects.toMatchObject({ status: 404 });
  });
});
