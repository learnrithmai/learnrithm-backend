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
vi.mock('@/controllers/daily-task-controller', () => ({ applyDailyTask: vi.fn().mockResolvedValue({}) }));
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
import { __resetSyllabusRetryForTests } from '@/services/study/studyExams';
import { applyDailyTask } from '@/controllers/daily-task-controller';
import {
  DAILY_XP_CAP,
  MAX_PAID_SESSIONS_PER_DAY,
  applyDailyXpCap,
  completeStudySession,
  computeSessionXp,
  gradeProve,
  measureSession,
  missedQuestionsFor,
  parseGenerated,
  planStudySession,
  splitMinutes
} from '@/services/study/studySessions';
import { fakeMongo } from './fakeMongo';
import { fakeAi } from './fakeAi';

const mp = prisma as any;
const mGen = (openaiService as any).generateQuiz as ReturnType<typeof vi.fn>;
const mChat = (openaiService as any).chatCompletion as ReturnType<typeof vi.fn>;
const NOW = new Date('2026-12-18T10:00:00Z');
const after = (minutes: number, from = NOW) => new Date(from.getTime() + minutes * 60_000);
let db: ReturnType<typeof fakeMongo>;
let ai: ReturnType<typeof fakeAi>;

const useAi = (opts: Parameters<typeof fakeAi>[0] = {}) => {
  ai = fakeAi(opts);
  mChat.mockImplementation(ai.chat as any);
  return ai;
};

const gen = (n: number, tag = 'G') =>
  JSON.stringify(
    Array.from({ length: n }, (_, i) => ({
      question: `${tag} question ${i + 1}?`,
      options: ['Alpha', 'Beta', 'Gamma', 'Delta'],
      correctAnswer: 'Beta',
      explanation: `Because ${i + 1}.`
    }))
  );

const THEORY =
  'Ions move to electrodes during electrolysis. Positive ions (cations) travel to the cathode, where they gain electrons and are reduced. ' +
  'Negative ions (anions) travel to the anode, where they lose electrons and are oxidised. The electrolyte must be molten or dissolved so the ions are free to move.';
const COURSE_ID = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const course = (theory: string) => ({
  id: COURSE_ID,
  title: 'Chemistry',
  mainTopic: 'Chemistry',
  difficulty: 'medium',
  content: JSON.stringify({
    sections: [{ title: 'M1', subtopics: [{ title: 'Atoms', done: true, theory: 'x' }, { title: 'Electrolysis', done: false, theory }] }]
  })
});
const COURSE = course(THEORY);

const MISSED = (q: string) => ({
  question: q,
  options: ['Nucleus', 'Mitochondria', 'Ribosome', 'Golgi body'],
  correctAnswer: 'Mitochondria',
  selectedAnswer: 'Nucleus',
  explanation: 'Mitochondria make ATP.',
  isCorrect: false
});

const stored = (sessionId: string) => db.col(STUDY_SESSIONS_COLLECTION).get(sessionId);
/** The exit-quiz answers that get `right` questions right. */
const answers = (sessionId: string, right: number) =>
  stored(sessionId).prove.map((q: any, i: number) => (i < right ? q.correctIndex : (q.correctIndex + 1) % 4));

beforeEach(() => {
  vi.resetAllMocks();
  __resetSyllabusRetryForTests();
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
  useAi();
});

describe('pure helpers', () => {
  it('xp: full base when passed, half when not, nothing when given up, scaled by the time spent', () => {
    expect(computeSessionXp(25, true, 4)).toBe(50);
    expect(computeSessionXp(25, false, 1)).toBe(20);
    expect(computeSessionXp(10, true, 3)).toBe(25);
    expect(computeSessionXp(45, true, 5)).toBe(85);
    expect(computeSessionXp(45, true, 5, true)).toBe(0);
    // the reported exploit: a 45-minute plan "finished" after 5 seconds
    expect(computeSessionXp(45, true, 5, false, 5 / 2700)).toBe(0);
    expect(computeSessionXp(45, true, 5, false, 0.5)).toBe(43);
    expect(computeSessionXp(45, true, 5, false, 7)).toBe(85);
  });

  it('measures the session on the server clock; the client can only lower it', () => {
    const base = { minutes: 45, startedAtMs: NOW.getTime() };
    expect(measureSession({ ...base, nowMs: NOW.getTime() + 5000, clientMinutes: 0 })).toMatchObject({ elapsedSeconds: 5, focusedSeconds: 5, fullCompletion: false, counted: false });
    expect(measureSession({ ...base, nowMs: NOW.getTime() + 5000, clientMinutes: 45 })).toMatchObject({ focusedSeconds: 5 });
    expect(measureSession({ ...base, nowMs: after(23).getTime() })).toMatchObject({ focusedSeconds: 1380, fullCompletion: true, counted: true });
    expect(measureSession({ ...base, nowMs: after(22).getTime() }).fullCompletion).toBe(false);
    expect(measureSession({ ...base, nowMs: after(300).getTime() })).toMatchObject({ focusedSeconds: 2700, timeShare: 1 });
    expect(measureSession({ ...base, nowMs: after(40).getTime(), clientMinutes: 12 })).toMatchObject({ focusedSeconds: 720 });
    // the clock cannot start before their previous session ended
    expect(measureSession({ ...base, nowMs: after(40).getTime(), previousEndMs: after(38).getTime() })).toMatchObject({ focusedSeconds: 120 });
    expect(measureSession({ ...base, nowMs: after(40).getTime(), gaveUp: true })).toMatchObject({ fullCompletion: false, counted: false });
  });

  it('caps study XP per day by amount and by number of paying sessions', () => {
    expect(applyDailyXpCap(85, [])).toEqual({ xp: 85, capReached: false, left: DAILY_XP_CAP - 85 });
    // No XP clamp here any more: the app-wide soft cap in services/xp is the one XP rule.
    expect(applyDailyXpCap(85, [85, 85, 85])).toEqual({ xp: 85, capReached: false, left: DAILY_XP_CAP - 340 });
    expect(applyDailyXpCap(85, [300, 300]).capReached).toBe(true);
    expect(applyDailyXpCap(85, [100, 100, 100]).xp).toBe(85);
    expect(applyDailyXpCap(10, Array(MAX_PAID_SESSIONS_PER_DAY).fill(10))).toEqual({ xp: 0, capReached: true, left: 0 });
    // sessions that paid nothing do not use up a slot
    expect(applyDailyXpCap(10, [0, 0, 0, 0, 0, 0, 0]).xp).toBe(10);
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

  it('parseGenerated shuffles the options and keeps the key on the right text', () => {
    const qs = parseGenerated(gen(16), new Set());
    expect(qs).toHaveLength(16);
    for (const q of qs) expect(q.options[q.correctIndex]).toBe('Beta');
    // the generator always wrote the answer second; after the shuffle every position is used equally
    const positions = [0, 1, 2, 3].map((i) => qs.filter((q) => q.correctIndex === i).length);
    expect(positions).toEqual([4, 4, 4, 4]);
    expect(parseGenerated(gen(3), new Set(['g question 2?'])).map((q) => q.question)).toEqual(['G question 1?', 'G question 3?']);
    expect(parseGenerated('not json', new Set())).toEqual([]);
  });
});

describe('planning', () => {
  it('course goal: the next unfinished lesson, questions written from its text, no exit-quiz answer key', async () => {
    mp.course.findFirst.mockResolvedValue(COURSE);
    const plan = await planStudySession('u1', { minutes: 25, goal: { type: 'course', courseId: COURSE_ID } }, NOW);
    expect(plan.title).toBe('Electrolysis');
    expect(plan.learn).toMatchObject({ kind: 'lesson', courseId: COURSE_ID, lessonTitle: 'Electrolysis', lessonNumber: 2, moduleIndex: 0, lessonIndex: 1 });
    expect(plan.learn.summary).toContain('Ions move');
    expect(plan.practise.questions).toHaveLength(5);
    expect(plan.prove.questions).toHaveLength(4);
    for (const q of plan.practise.questions) expect(q.options[q.correctIndex]).toMatch(/^Right/);
    expect(plan.prove.questions[0]).not.toHaveProperty('correctIndex');
    expect(plan.prove.questions[0]).not.toHaveProperty('explanation');
    expect(plan.prove.questions[0]).not.toHaveProperty('optionNotes');
    // the stored lesson is the material: no lesson is written, every batch and the check read its text
    expect(ai.count('outline')).toBe(0);
    expect(ai.count('questions')).toBe(6);
    for (const c of ai.calls.filter((x) => x.step !== 'other')) expect(c.prompt).toContain('Positive ions (cations) travel to the cathode');
    expect(ai.count('check')).toBe(1);
    expect(mGen).not.toHaveBeenCalled();
    expect(plan.xp).toEqual({ pass: 30, perCorrect: 5, minimumMinutes: 13, dailyCap: DAILY_XP_CAP, sessionsPerDay: MAX_PAID_SESSIONS_PER_DAY });
    expect(plan.startedAt).toBe(NOW.toISOString());
  });

  it('a course lesson with no text yet gets a written lesson to stand in', async () => {
    mp.course.findFirst.mockResolvedValue(course('Ions move to electrodes.'));
    const plan = await planStudySession('u1', { minutes: 10, goal: { type: 'course', courseId: COURSE_ID } }, NOW);
    expect(plan.learn.kind).toBe('lesson');
    expect(plan.learn.sections).toHaveLength(2);
    expect(ai.count('outline')).toBe(1);
  });

  it('returns the same open plan instead of generating again, and restarts its clock only after a long gap', async () => {
    mp.course.findFirst.mockResolvedValue(COURSE);
    const a = await planStudySession('u1', { minutes: 10, goal: { type: 'course', courseId: COURSE_ID } }, NOW);
    const calls = ai.calls.length;
    const b = await planStudySession('u1', { minutes: 10, goal: { type: 'course', courseId: COURSE_ID } }, after(5));
    expect(b.sessionId).toBe(a.sessionId);
    expect(b.startedAt).toBe(NOW.toISOString());
    expect(ai.calls.length).toBe(calls);
    const later = await planStudySession('u1', { minutes: 10, goal: { type: 'course', courseId: COURSE_ID } }, after(90));
    expect(later.sessionId).toBe(a.sessionId);
    expect(later.startedAt).toBe(after(90).toISOString());
    expect(stored(a.sessionId).startedAtMs).toBe(after(90).getTime());
    const c = await planStudySession('u1', { minutes: 25, goal: { type: 'course', courseId: COURSE_ID } }, NOW);
    expect(c.sessionId).not.toBe(a.sessionId);
  });

  it('new topic: a real lesson sized to the minutes, and every question written from one of its facts', async () => {
    const plan = await planStudySession('u1', { minutes: 25, goal: { type: 'topic', topic: 'Photosynthesis' } }, NOW);
    expect(plan.learn.kind).toBe('notes');
    expect(plan.learn.sections).toHaveLength(3);
    for (const s of plan.learn.sections!) {
      expect(s.keyPoints).toHaveLength(4);
      expect(s.body).toMatch(/^Paragraph/);
    }
    // older clients render summary + keyPoints: the paragraphs and all 12 facts are in there too
    expect(plan.learn.keyPoints).toHaveLength(15);
    expect(plan.learn.keyPoints![0]).toBe('Section 1: Paragraph 1 teaches its facts with an example.');
    const facts = plan.learn.sections!.flatMap((s) => s.keyPoints);
    const batches = ai.calls.filter((c) => c.step === 'questions');
    for (const b of batches) {
      // each batch sees the whole lesson and is told which facts to ask about
      for (const f of facts) expect(b.prompt).toContain(f);
      const targets = b.prompt.split('Write one question on each of these points')[1].split('Rules for every question')[0];
      expect(facts.filter((f) => targets.includes(f)).length).toBeGreaterThan(0);
    }
    // 5 practise + 4 exit + 2 spare, each on a different fact
    const targeted = batches.flatMap((b) => facts.filter((f) => b.prompt.split('Write one question on each of these points')[1].split('Rules for every question')[0].includes(f)));
    expect(new Set(targeted).size).toBe(11);
    expect(plan.practise.questions).toHaveLength(5);
    expect(plan.prove.questions).toHaveLength(4);
    expect(plan.practise.questions[0].optionNotes?.filter(Boolean)).toHaveLength(3);
    expect(plan.practise.questions[0].optionNotes?.[plan.practise.questions[0].correctIndex]).toBe('');
  });

  it('lesson length follows the session length', async () => {
    const short = await planStudySession('u1', { minutes: 10, goal: { type: 'topic', topic: 'Osmosis' } }, NOW);
    const long = await planStudySession('u1', { minutes: 45, goal: { type: 'topic', topic: 'Osmosis' } }, NOW);
    expect(short.learn.sections!.flatMap((s) => s.keyPoints)).toHaveLength(8);
    expect(long.learn.sections!.flatMap((s) => s.keyPoints)).toHaveLength(16);
    expect([short.practise.questions.length, short.prove.questions.length]).toEqual([3, 3]);
    expect([long.practise.questions.length, long.prove.questions.length]).toEqual([8, 5]);
  });

  it('weak topic: teaches a lesson shaped by what they missed; the missed questions come back last, reshuffled, never as the lesson or the exit quiz', async () => {
    mp.quizResult.findMany.mockResolvedValue([
      { id: 'r1', topic: 'Cell biology', questions: [MISSED('What is the powerhouse of the cell?'), MISSED('Where is DNA kept?'), MISSED('What builds proteins?')] }
    ]);
    const plan = await planStudySession('u1', { minutes: 10, goal: { type: 'topic' } }, NOW);
    expect(plan.topic).toBe('Cell biology');
    expect(plan.learn.kind).toBe('notes');
    expect(plan.learn.cards).toBeUndefined();
    expect(plan.learn.sections!.length).toBeGreaterThan(0);
    expect(JSON.stringify(plan.learn)).not.toContain('powerhouse');
    expect(ai.calls.find((c) => c.step === 'outline')!.prompt).toContain('What is the powerhouse of the cell?');
    // 3 lesson questions, then one of their own
    expect(plan.practise.questions.map((q) => q.source)).toEqual(['lesson', 'lesson', 'lesson', 'missed']);
    const back = plan.practise.questions[3];
    expect(back.question).toBe('What is the powerhouse of the cell?');
    expect(back.options[back.correctIndex]).toBe('Mitochondria');
    expect(plan.prove.questions.every((q) => q.question.startsWith('Question'))).toBe(true);
  });

  it('prefers the lowest concept mastery', async () => {
    mp.conceptMastery.findMany.mockResolvedValue([{ topic: 'Stoichiometry' }]);
    const plan = await planStudySession('u1', { minutes: 10, goal: { type: 'topic' } }, NOW);
    expect(plan.topic).toBe('Stoichiometry');
  });

  it('spreads the correct option over the positions', async () => {
    const plan = await planStudySession('u1', { minutes: 45, goal: { type: 'topic', topic: 'Osmosis' } }, NOW);
    const all = [...stored(plan.sessionId).practise, ...stored(plan.sessionId).prove] as Array<{ correctIndex: number; options: string[] }>;
    for (const q of all) expect(q.options[q.correctIndex]).toMatch(/^Right/);
    const positions = [0, 1, 2, 3].map((i) => all.filter((q) => q.correctIndex === i).length);
    // 13 questions: no position holds more than 4 (it was 11 of 16 on A)
    expect(Math.max(...positions)).toBeLessThanOrEqual(4);
    expect(Math.min(...positions)).toBeGreaterThanOrEqual(2);
  });

  it('drops questions that fail the checks or that the answer check disagrees with', async () => {
    useAi({ dispute: [1, 4] });
    const plan = await planStudySession('u1', { minutes: 10, goal: { type: 'topic', topic: 'Osmosis' } }, NOW);
    const used = [...plan.practise.questions, ...plan.prove.questions].map((q) => q.question);
    expect(used).not.toContain('Question 1 about the lesson?');
    expect(used).not.toContain('Question 4 about the lesson?');
    expect(used).toHaveLength(6);

    let n = 0;
    useAi({
      questions: (count) =>
        Array.from({ length: count }, () => {
          const id = ++n;
          const good = { question: `Question ${id} about the lesson?`, options: [`Right ${id}`, `Wrong ${id}a`, `Wrong ${id}b`, `Wrong ${id}c`], correctAnswer: `Right ${id}`, explanation: 'ok' };
          if (id === 1) return { ...good, options: [`Right ${id}`, `right ${id}.`, 'x', 'y'] }; // duplicate options
          if (id === 2) return { ...good, correctAnswer: 'Something else' }; // answer not among the options
          if (id === 3) return { ...good, explanation: `The correct answer is Wrong ${id}b because of the lesson.` }; // explanation names another option
          return good;
        })
    });
    const second = await planStudySession('u1', { minutes: 10, goal: { type: 'topic', topic: 'Diffusion' } }, NOW);
    const kept = [...second.practise.questions, ...second.prove.questions].map((q) => q.question);
    expect(kept).toHaveLength(5);
    for (const bad of [1, 2, 3]) expect(kept).not.toContain(`Question ${bad} about the lesson?`);
  });

  it('exam goal: plans today\'s part of the syllabus and remembers the readiness before it', async () => {
    useAi({ syllabus: ['Cell structure', 'Enzymes', 'Respiration', 'Photosynthesis', 'Genetics'] });
    const exam = await createExam('u1', { subject: 'Biology', examDate: '2026-12-30' }, NOW);
    const plan = await planStudySession('u1', { minutes: 25, goal: { type: 'exam', examId: exam.id } }, NOW);
    expect(plan.goal).toMatchObject({ type: 'exam', examId: exam.id });
    expect(plan.title).toBe('Cell structure');
    expect(stored(plan.sessionId)).toMatchObject({ examId: exam.id, readinessBefore: 0, topic: 'Cell structure', covers: ['Cell structure'] });
    expect(ai.calls.find((c) => c.step === 'outline')!.prompt).toContain('"Cell structure" (part of "Biology")');
    expect(plan.learn.sections).toHaveLength(3);
  });

  it('falls back to the general generator when the lesson questions fail, and fails clearly when nothing works', async () => {
    await expect(planStudySession('u1', { minutes: 25, goal: { type: 'topic' } }, NOW)).rejects.toMatchObject({ code: 'NO_TOPIC' });
    await expect(planStudySession('u1', { minutes: 30, goal: { type: 'topic', topic: 'x' } }, NOW)).rejects.toMatchObject({ code: 'INVALID_MINUTES' });
    await expect(planStudySession('u1', { minutes: 25, goal: { type: 'exam', examId: 'nope' } }, NOW)).rejects.toMatchObject({ code: 'EXAM_NOT_FOUND' });

    useAi({ fail: ['questions'] });
    const plan = await planStudySession('u1', { minutes: 10, goal: { type: 'topic', topic: 'Algebra' } }, NOW);
    expect(plan.learn.sections).toHaveLength(2);
    expect(mGen.mock.calls[0][0].documentContent).toContain('Fact 1.1');
    for (const q of stored(plan.sessionId).prove) expect(q.options[q.correctIndex]).toBe('Beta');

    useAi({ fail: ['outline'] });
    mGen.mockRejectedValue(new Error('provider down'));
    await expect(planStudySession('u1', { minutes: 25, goal: { type: 'topic', topic: 'Geometry' } }, NOW)).rejects.toMatchObject({
      status: 503,
      code: 'PLAN_UNAVAILABLE'
    });
  });
});

describe('completing', () => {
  async function planned(minutes = 25) {
    mp.course.findFirst.mockResolvedValue(COURSE);
    return planStudySession('u1', { minutes, goal: { type: 'course', courseId: COURSE_ID } }, NOW);
  }

  it('passed after the full time: saves the exit quiz, pays XP once, advances the streak, logs study time, ticks the daily tasks, completes the lesson', async () => {
    const plan = await planned();
    const end = after(25);
    const summary = await completeStudySession('u1', plan.sessionId, { learnDone: true, practiseScore: 0.8, proveAnswers: answers(plan.sessionId, 3) }, end);
    expect(summary).toMatchObject({ proveScore: 75, proveCorrect: 3, proveTotal: 4, passed: true, gaveUp: false, xp: 54, streakDays: 4, reviewScheduled: true });
    expect(summary).toMatchObject({ minutesFocused: 25, fullCompletion: true, streakCounted: true });
    expect(summary.timing).toEqual({ plannedMinutes: 25, minimumMinutes: 13, elapsedSeconds: 1500, focusedSeconds: 1500 });
    expect(summary.xpDetail).toEqual({ potential: 45, timeShare: 1, dailyCapReached: false, dailyXpLeft: DAILY_XP_CAP - 45 });
    expect(summary.learnt).toEqual(['Lesson 2: Electrolysis', 'Practised 5 questions, 4 right', 'Exit quiz: 3 of 4 right']);
    expect(applyStreakAdvanceOnActivity).toHaveBeenCalledWith('u1', end);
    expect(mp.userProgress.update).toHaveBeenCalledWith({ where: { userId: 'u1' }, data: { totalStudyTime: { increment: BigInt(1500) } } });
    expect((applyDailyTask as any).mock.calls.map((c: unknown[]) => c[1])).toEqual(['maintain_streak', 'complete_lesson']);

    const saved = mp.quizResult.create.mock.calls[0][0].data;
    expect(saved).toMatchObject({ userId: 'u1', topic: 'Electrolysis', quizType: 'study_session', score: 3, totalQuestions: 4, accuracy: 75, completed: true, timeSpent: 1500, courseId: COURSE_ID });
    expect(saved.failedQuestionIds).toEqual(['x4']);
    expect(saved.questions[3].isCorrect).toBe(false);
    expect(saved.questions[3].correctAnswer).toMatch(/^Right/);

    // the review says why the option they picked is wrong, in `explanation` too for clients that only show that
    const missed = summary.review[3];
    expect(missed.yourIndex).not.toBe(missed.correctIndex);
    expect(missed.whyYoursIsWrong).toBe(`${missed.options[missed.yourIndex!]} is a different thing.`);
    expect(missed.explanation).toContain(`Why "${missed.options[missed.yourIndex!]}" is wrong:`);
    expect(summary.review[0].whyYoursIsWrong).toBeNull();
    expect(summary.review[0].explanation).toBe(summary.review[0].correctExplanation);

    expect(mp.xpEvent.create.mock.calls[0][0].data).toMatchObject({ source: 'study_session', sourceId: plan.sessionId, amount: BigInt(54) });
    // base 45 × the 4-day streak bonus (+20%); the full breakdown rides along
    expect((summary as any).award).toMatchObject({ xp: 54, breakdown: { base: 45, streakBonusPct: 20 } });
    expect(syncSubtopicCompletion).toHaveBeenCalledWith(expect.objectContaining({ courseId: COURSE_ID, subtopicTitle: 'Electrolysis' }));
    expect(stored(plan.sessionId)).toMatchObject({ xp: 54, fullCompletion: true, focusedSeconds: 1500, completedDate: '2026-12-18' });

    // replay returns the stored summary and credits nothing twice
    const again = await completeStudySession('u1', plan.sessionId, { proveAnswers: answers(plan.sessionId, 4) }, after(26));
    expect(again).toEqual(summary);
    expect(mp.quizResult.create).toHaveBeenCalledTimes(1);
    // one XP row + one coin row, written once
    expect(mp.xpEvent.create.mock.calls.map((c: any[]) => c[0].data.source)).toEqual(['study_session', 'coin_earn']);
  });

  it('the reported exploit: a 45-minute plan completed 5 seconds later pays nothing and counts for nothing', async () => {
    const plan = await planned(45);
    const summary = await completeStudySession('u1', plan.sessionId, { learnDone: true, proveAnswers: answers(plan.sessionId, 5), minutesFocused: 0 }, new Date(NOW.getTime() + 5000));
    // passing still unlocks; nothing else is credited
    expect(summary).toMatchObject({ passed: true, xp: 0, minutesFocused: 0, fullCompletion: false, streakCounted: false });
    expect(summary.xpDetail).toMatchObject({ potential: 85, timeShare: 0 });
    expect(summary.timing).toMatchObject({ elapsedSeconds: 5, focusedSeconds: 5, minimumMinutes: 23 });
    expect(mp.xpEvent.create).not.toHaveBeenCalled();
    expect(applyStreakAdvanceOnActivity).not.toHaveBeenCalled();
    expect(mp.userProgress.update).not.toHaveBeenCalled();
    expect(applyDailyTask).not.toHaveBeenCalled();
    expect(syncSubtopicCompletion).not.toHaveBeenCalled();
    expect(stored(plan.sessionId).fullCompletion).toBe(false);
    // a claimed 45 focused minutes does not help either
    const other = await planStudySession('u1', { minutes: 45, goal: { type: 'topic', topic: 'Osmosis' } }, NOW);
    const lied = await completeStudySession('u1', other.sessionId, { proveAnswers: answers(other.sessionId, 5), minutesFocused: 45 }, new Date(NOW.getTime() + 9000));
    expect(lied).toMatchObject({ xp: 0, minutesFocused: 0 });
  });

  it('an early pass pays for the time spent and counts for the streak, but is not a full completion', async () => {
    const plan = await planned();
    const summary = await completeStudySession('u1', plan.sessionId, { learnDone: true, proveAnswers: answers(plan.sessionId, 4) }, after(5));
    // (30 + 4×5) × 5/25
    expect(summary).toMatchObject({ passed: true, xp: 12, minutesFocused: 5, fullCompletion: false, streakCounted: true });
    expect(summary.xpDetail).toMatchObject({ potential: 50, timeShare: 0.2 });
    expect(applyStreakAdvanceOnActivity).toHaveBeenCalled();
    expect((applyDailyTask as any).mock.calls.map((c: unknown[]) => c[1])).toEqual(['maintain_streak']);
    expect(syncSubtopicCompletion).not.toHaveBeenCalled();
  });

  it('not passed: half the base XP, lesson stays open', async () => {
    const plan = await planned();
    const summary = await completeStudySession('u1', plan.sessionId, { learnDone: true, proveAnswers: answers(plan.sessionId, 1) }, after(25));
    expect(summary).toMatchObject({ passed: false, proveScore: 25, xp: 24 });
    expect(syncSubtopicCompletion).not.toHaveBeenCalled();
    expect(summary.nextSession).toMatchObject({ title: 'Electrolysis', goal: { type: 'course', courseId: COURSE_ID } });
  });

  it('time already credited to another session is not credited again', async () => {
    const a = await planned(45);
    const b = await planStudySession('u1', { minutes: 45, goal: { type: 'topic', topic: 'Osmosis' } }, NOW);
    const first = await completeStudySession('u1', a.sessionId, { proveAnswers: answers(a.sessionId, 5) }, after(45));
    expect(first.xp).toBe(102); // 85 × 1.2 streak bonus
    // opened at the same time, finished two minutes after the first
    const second = await completeStudySession('u1', b.sessionId, { proveAnswers: answers(b.sessionId, 5) }, after(47));
    expect(second).toMatchObject({ minutesFocused: 2, fullCompletion: false });
    expect(second.xp).toBe(Math.round(Math.round(85 * (2 / 45)) * 1.2));
  });

  it('stops paying after the daily number of sessions', async () => {
    for (let i = 0; i < MAX_PAID_SESSIONS_PER_DAY - 1; i++) {
      db.col(STUDY_SESSIONS_COLLECTION).set(`old${i}`, { _id: `old${i}`, userId: 'u1', date: '2026-12-18', completedDate: '2026-12-18', completedAtMs: NOW.getTime() - (i + 1) * 3_600_000, gaveUp: false, xp: 85 });
    }
    db.col(STUDY_SESSIONS_COLLECTION).set('yesterday', { _id: 'yesterday', userId: 'u1', date: '2026-12-17', completedDate: '2026-12-17', completedAtMs: NOW.getTime() - 86_400_000, gaveUp: false, xp: 85 });
    const plan = await planned(45);
    const summary = await completeStudySession('u1', plan.sessionId, { proveAnswers: answers(plan.sessionId, 5) }, after(45));
    // the last paying session of the day pays in full (the XP soft cap lives in services/xp)
    expect(summary.xp).toBe(102);
    expect(summary.xpDetail).toMatchObject({ potential: 85, dailyXpLeft: 0 });
    mp.xpEvent.create.mockClear();
    const next = await planStudySession('u1', { minutes: 10, goal: { type: 'topic', topic: 'Osmosis' } }, after(50));
    const none = await completeStudySession('u1', next.sessionId, { proveAnswers: answers(next.sessionId, 3) }, after(60));
    expect(none).toMatchObject({ passed: true, xp: 0, fullCompletion: true });
    expect(none.xpDetail).toMatchObject({ dailyCapReached: true });
    expect(mp.xpEvent.create).not.toHaveBeenCalled();
  });

  it('giving up forfeits the XP and does not count for the streak', async () => {
    const plan = await planned();
    const summary = await completeStudySession('u1', plan.sessionId, { proveAnswers: answers(plan.sessionId, 4), gaveUp: true }, after(20));
    expect(summary).toMatchObject({ gaveUp: true, passed: false, xp: 0, reviewScheduled: false, fullCompletion: false, streakCounted: false });
    expect(applyStreakAdvanceOnActivity).not.toHaveBeenCalled();
    expect(mp.quizResult.create).not.toHaveBeenCalled();
    expect(mp.xpEvent.create).not.toHaveBeenCalled();
    expect(applyDailyTask).not.toHaveBeenCalled();
  });

  it('exam session: reports readiness before and after and tomorrow\'s session', async () => {
    useAi({ syllabus: ['Atomic structure', 'Bonding', 'Moles', 'Acids and bases', 'Electrolysis', 'Rates of reaction'] });
    const exam = await createExam('u1', { subject: 'Chemistry', examDate: '2026-12-30' }, NOW);
    expect(exam).toMatchObject({ readiness: 0, readinessStatus: 'not_enough_data' });
    const plan = await planStudySession('u1', { minutes: 25, goal: { type: 'exam', examId: exam.id } }, NOW);
    mp.quizResult.findMany.mockResolvedValue([{ id: 'qr1', topic: 'Atomic structure', score: 4, totalQuestions: 4, questions: [] }]);
    const summary = await completeStudySession('u1', plan.sessionId, { learnDone: true, proveAnswers: answers(plan.sessionId, 4) }, after(25));
    // coverage 1 of 6 parts, accuracy 1 from one quiz (confidence 1/3) → round(100 × (0.5/6 + 0.5/3)) = 25
    expect(summary.readiness).toEqual({ subject: 'Chemistry', before: 0, after: 25, daysLeft: 12, status: 'ok' });
    expect(summary.nextSession).toMatchObject({ title: 'Bonding', when: 'tomorrow', minutes: 25, goal: { type: 'exam', examId: exam.id } });
    // asking again today moves on instead of repeating the part just done
    const another = await planStudySession('u1', { minutes: 25, goal: { type: 'exam', examId: exam.id } }, after(30));
    expect(another.title).toBe('Bonding');
  });

  it('an exam session finished too quickly does not count as today\'s session or as coverage', async () => {
    useAi({ syllabus: ['Atomic structure', 'Bonding', 'Moles', 'Acids and bases'] });
    const exam = await createExam('u1', { subject: 'Chemistry', examDate: '2026-12-30' }, NOW);
    const plan = await planStudySession('u1', { minutes: 25, goal: { type: 'exam', examId: exam.id } }, NOW);
    const summary = await completeStudySession('u1', plan.sessionId, { learnDone: true, proveAnswers: answers(plan.sessionId, 4) }, new Date(NOW.getTime() + 5000));
    expect(summary.nextSession).toMatchObject({ title: 'Atomic structure', when: 'today' });
  });

  it('404s for a session that is not theirs', async () => {
    const plan = await planned();
    await expect(completeStudySession('u2', plan.sessionId, {}, NOW)).rejects.toMatchObject({ status: 404 });
  });
});
