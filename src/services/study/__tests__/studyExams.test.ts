import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/config/db/prisma', () => {
  const m: any = {
    user: { findUnique: vi.fn() },
    quizResult: { findMany: vi.fn() },
    course: { findFirst: vi.fn() }
  };
  return { default: m };
});

import prisma from '@/config/db/prisma';
import { __setRunCommandForTests, STUDY_EXAMS_COLLECTION, STUDY_SESSIONS_COLLECTION } from '@/services/study/studyStore';
import {
  StudyError,
  buildExamPlan,
  computeReadiness,
  coverageTarget,
  createExam,
  daysBetween,
  getStudyToday,
  listExams,
  removeExam,
  revisionDays,
  weakTopicsFromResults,
  weightedAccuracy
} from '@/services/study/studyExams';
import { fakeMongo } from './fakeMongo';

const mp = prisma as any;
const NOW = new Date('2026-12-18T10:00:00Z');
let db: ReturnType<typeof fakeMongo>;

const COURSE = {
  id: 'aaaaaaaaaaaaaaaaaaaaaaaa',
  title: 'Chemistry',
  mainTopic: 'Chemistry',
  content: JSON.stringify({
    sections: [
      { title: 'M1', subtopics: [{ title: 'Atoms', done: true }, { title: 'Bonding', done: false }] },
      { title: 'M2', subtopics: [{ title: 'Electrolysis', done: false }, { title: 'Acids', done: false }] }
    ]
  })
};

beforeEach(() => {
  vi.resetAllMocks();
  db = fakeMongo();
  __setRunCommandForTests(db.run);
  mp.user.findUnique.mockResolvedValue({ email: 'a@b.c', timezone: 'UTC' });
  mp.quizResult.findMany.mockResolvedValue([]);
  mp.course.findFirst.mockResolvedValue(null);
});

describe('exam plan (pure)', () => {
  it('counts days on the calendar', () => {
    expect(daysBetween('2026-12-18', '2026-12-30')).toBe(12);
    expect(daysBetween('2026-12-18', '2026-12-18')).toBe(0);
    expect(daysBetween('2026-12-18', '2026-12-17')).toBe(-1);
    expect(daysBetween('2026-12-30', '2027-01-02')).toBe(3);
  });

  it('walks the topics, then revises weak areas before the exam', () => {
    const plan = buildExamPlan({
      today: '2026-12-18',
      examDate: '2026-12-25',
      subject: 'Chemistry',
      topics: ['Bonding', 'Electrolysis', 'Acids'],
      weakTopics: ['Electrolysis']
    });
    expect(plan).toHaveLength(7);
    expect(plan[0]).toEqual({ date: '2026-12-18', minutes: 25, title: 'Bonding', topic: 'Bonding', kind: 'learn' });
    expect(plan[2].topic).toBe('Acids');
    // topics exhausted before the revision days: keep the weak area warm
    expect(plan[3].kind).toBe('revision');
    expect(plan.slice(-2).map((d) => d.title)).toEqual(['Revision: Electrolysis', 'Revision: Electrolysis']);
    expect(plan[6].date).toBe('2026-12-24');
  });

  it('doubles up with 45 minutes when there are more lessons than days', () => {
    const plan = buildExamPlan({ today: '2026-12-18', examDate: '2026-12-20', subject: 'Bio', topics: ['A', 'B', 'C', 'D'], weakTopics: [] });
    expect(plan).toHaveLength(2);
    expect(plan[0]).toMatchObject({ minutes: 45, title: 'A + 1 more', topic: 'A' });
    expect(plan[1]).toMatchObject({ minutes: 45, title: 'C + 1 more' });
  });

  it('is a 10-minute warm-up on exam day and empty afterwards', () => {
    expect(buildExamPlan({ today: '2026-12-18', examDate: '2026-12-18', subject: 'Bio', topics: [], weakTopics: ['Cells'] })).toEqual([
      { date: '2026-12-18', minutes: 10, title: 'Exam-day warm-up: Cells', topic: 'Cells', kind: 'warmup' }
    ]);
    expect(buildExamPlan({ today: '2026-12-19', examDate: '2026-12-18', subject: 'Bio', topics: [], weakTopics: [] })).toEqual([]);
  });

  it('revision days scale with the time left', () => {
    expect([1, 3, 6, 7, 30].map(revisionDays)).toEqual([0, 1, 1, 2, 2]);
  });
});

describe('readiness (pure)', () => {
  it('is half coverage, half recent accuracy', () => {
    expect(computeReadiness(0, 0)).toBe(0);
    expect(computeReadiness(1, 1)).toBe(100);
    expect(computeReadiness(0.5, 0.8)).toBe(65);
    expect(computeReadiness(2, -1)).toBe(50);
  });

  it('weights newer scores more', () => {
    expect(weightedAccuracy([])).toBe(0);
    expect(weightedAccuracy([80])).toBeCloseTo(0.8);
    // (1.0*100 + 0.9*0) / 1.9
    expect(weightedAccuracy([100, 0])).toBeCloseTo(100 / 1.9 / 100);
    expect(weightedAccuracy([0, 100])).toBeLessThan(0.5);
  });

  it('targets 3 to 14 sessions without a course', () => {
    expect(coverageTarget('2026-12-18', '2026-12-19')).toBe(3);
    expect(coverageTarget('2026-12-18', '2026-12-28')).toBe(10);
    expect(coverageTarget('2026-12-18', '2027-03-01')).toBe(14);
  });

  it('ranks weak topics by missed questions', () => {
    const weak = weakTopicsFromResults([
      { id: 'r1', topic: 'Acids', questions: [{ isCorrect: false }, { isCorrect: true }] },
      { id: 'r2', topic: 'Electrolysis', questions: [{ isCorrect: false }, { isCorrect: false }] },
      { id: 'r3', topic: 'Atoms', questions: [{ isCorrect: true }] }
    ]);
    expect(weak.map((w) => w.topic)).toEqual(['Electrolysis', 'Acids']);
  });
});

describe('exams', () => {
  it('creates an exam and reports days left, plan and readiness from the course', async () => {
    mp.course.findFirst.mockResolvedValue(COURSE);
    mp.quizResult.findMany.mockResolvedValue([
      { id: 'r1', topic: 'Bonding', courseId: COURSE.id, score: 8, totalQuestions: 10, questions: [] }
    ]);
    const exam = await createExam('u1', { subject: ' Chemistry ', examDate: '2026-12-30', courseId: COURSE.id }, NOW);
    expect(exam).toMatchObject({ subject: 'Chemistry', daysLeft: 12, courseId: COURSE.id, coverage: 0.25, accuracy: 0.8 });
    // round(100 * (0.5 * 0.25 + 0.5 * 0.8))
    expect(exam.readiness).toBe(53);
    expect(exam.today).toMatchObject({ title: 'Bonding', minutes: 25, done: false, goal: { type: 'exam', examId: exam.id } });
    expect(db.col(STUDY_EXAMS_COLLECTION).size).toBe(1);
  });

  it('rejects past dates, bad input and courses that are not theirs', async () => {
    await expect(createExam('u1', { subject: 'Bio', examDate: '2026-12-17' }, NOW)).rejects.toMatchObject({ code: 'DATE_IN_PAST' });
    await expect(createExam('u1', { subject: ' ', examDate: '2026-12-30' }, NOW)).rejects.toBeInstanceOf(StudyError);
    await expect(createExam('u1', { subject: 'Bio', examDate: '2026-13-45' }, NOW)).rejects.toMatchObject({ code: 'INVALID_DATE' });
    await expect(createExam('u1', { subject: 'Bio', examDate: '2026-12-30', courseId: COURSE.id }, NOW)).rejects.toMatchObject({
      code: 'COURSE_NOT_FOUND'
    });
  });

  it('does not duplicate the same subject and date', async () => {
    const a = await createExam('u1', { subject: 'Biology', examDate: '2026-12-30' }, NOW);
    const b = await createExam('u1', { subject: 'biology', examDate: '2026-12-30' }, NOW);
    expect(b.id).toBe(a.id);
    expect(db.col(STUDY_EXAMS_COLLECTION).size).toBe(1);
  });

  it('lists upcoming exams nearest first and deletes only the owner\'s', async () => {
    await createExam('u1', { subject: 'Physics', examDate: '2027-01-20' }, NOW);
    const chem = await createExam('u1', { subject: 'Chemistry', examDate: '2026-12-30' }, NOW);
    const list = await listExams('u1', NOW);
    expect(list.map((e) => e.subject)).toEqual(['Chemistry', 'Physics']);
    // a week after the Chemistry exam only Physics is left
    expect((await listExams('u1', new Date('2027-01-06T10:00:00Z'))).map((e) => e.subject)).toEqual(['Physics']);
    expect(await removeExam('u2', chem.id)).toBe(false);
    expect(await removeExam('u1', chem.id)).toBe(true);
    expect((await listExams('u1', NOW)).map((e) => e.subject)).toEqual(['Physics']);
  });

  it('today: the nearest exam, the planned session, and done once a session was finished', async () => {
    expect(await getStudyToday('u1', NOW)).toEqual({ exam: null, session: null });
    const exam = await createExam('u1', { subject: 'Chemistry', examDate: '2026-12-30' }, NOW);
    let today = await getStudyToday('u1', NOW);
    expect(today.exam).toEqual({ id: exam.id, subject: 'Chemistry', examDate: '2026-12-30', daysLeft: 12, readiness: 0 });
    expect(today.session).toMatchObject({ minutes: 25, title: 'Chemistry', done: false });

    db.col(STUDY_SESSIONS_COLLECTION).set('s1', {
      _id: 's1', userId: 'u1', examId: exam.id, date: '2026-12-18', title: 'Electrolysis', topic: 'Electrolysis', minutes: 45,
      completedAtMs: NOW.getTime(), gaveUp: false, createdAtMs: NOW.getTime(), quizResultId: 'r9'
    });
    mp.quizResult.findMany.mockResolvedValue([{ id: 'r9', topic: 'Electrolysis', score: 3, totalQuestions: 4, questions: [] }]);
    today = await getStudyToday('u1', NOW);
    expect(today.session).toMatchObject({ title: 'Electrolysis', minutes: 45, done: true });
    // coverage 1/12 sessions, accuracy 0.75 → round(100 * (0.5/12 + 0.375))
    expect(today.exam?.readiness).toBe(42);
  });
});
