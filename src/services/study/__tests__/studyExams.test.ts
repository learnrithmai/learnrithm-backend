import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/config/db/prisma', () => {
  const m: any = {
    user: { findUnique: vi.fn() },
    quizResult: { findMany: vi.fn() },
    course: { findFirst: vi.fn() }
  };
  return { default: m };
});

vi.mock('@/services/openai/openaiService', () => ({ default: { generateQuiz: vi.fn(), chatCompletion: vi.fn() } }));

import prisma from '@/config/db/prisma';
import openaiService from '@/services/openai/openaiService';
import { cleanSyllabus } from '@/services/study/studyContent';
import { fakeAi } from './fakeAi';
import { __setRunCommandForTests, STUDY_EXAMS_COLLECTION, STUDY_SESSIONS_COLLECTION } from '@/services/study/studyStore';
import {
  StudyError,
  __resetSyllabusRetryForTests,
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
const mChat = (openaiService as any).chatCompletion as ReturnType<typeof vi.fn>;
const SYLLABUS = ['Cell structure', 'Enzymes', 'Respiration', 'Photosynthesis', 'Genetics', 'Ecology'];
const useAi = (syllabus: string[] = []) => {
  const ai = fakeAi({ syllabus });
  mChat.mockImplementation(ai.chat as any);
  return ai;
};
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
  __resetSyllabusRetryForTests();
  useAi();
});

describe('exam plan (pure)', () => {
  it('counts days on the calendar', () => {
    expect(daysBetween('2026-12-18', '2026-12-30')).toBe(12);
    expect(daysBetween('2026-12-18', '2026-12-18')).toBe(0);
    expect(daysBetween('2026-12-18', '2026-12-17')).toBe(-1);
    expect(daysBetween('2026-12-30', '2027-01-02')).toBe(3);
  });

  it('teaches a different part each day, practises earlier parts on spare days, and ends with mixed revision', () => {
    const plan = buildExamPlan({
      today: '2026-12-18',
      examDate: '2026-12-25',
      subject: 'Chemistry',
      topics: ['Bonding', 'Electrolysis', 'Acids'],
      weakTopics: ['Electrolysis'],
      allTopics: ['Atoms', 'Bonding', 'Electrolysis', 'Acids']
    });
    expect(plan).toHaveLength(7);
    expect(plan[0]).toEqual({ date: '2026-12-18', minutes: 25, title: 'Bonding', topic: 'Bonding', kind: 'learn' });
    expect(plan.map((d) => d.title)).toEqual([
      'Bonding',
      'Electrolysis',
      'Acids',
      // spare days: one earlier part each, the weak one first
      'Practice: Electrolysis',
      'Practice: Atoms',
      'Mixed revision: Chemistry',
      'Final mixed revision: Chemistry'
    ]);
    expect(plan[5]).toMatchObject({ kind: 'revision', topic: 'Chemistry', focus: ['Electrolysis', 'Atoms', 'Bonding', 'Acids'] });
    expect(plan[6].date).toBe('2026-12-24');
    // no two days share a title (it used to be "Revision: Biology" six times)
    expect(new Set(plan.map((d) => d.title)).size).toBe(7);
  });

  it('a subject broken into a syllabus gives every learning day its own subtopic', () => {
    const plan = buildExamPlan({ today: '2026-12-18', examDate: '2026-12-25', subject: 'Biology', topics: SYLLABUS, weakTopics: [], allTopics: SYLLABUS });
    expect(plan.map((d) => d.title)).toEqual([
      'Cell structure + 1 more',
      'Respiration + 1 more',
      'Genetics + 1 more',
      'Practice: Cell structure',
      'Practice: Enzymes',
      'Mixed revision: Biology',
      'Final mixed revision: Biology'
    ]);
    expect(plan[0]).toMatchObject({ minutes: 45, focus: ['Cell structure', 'Enzymes'] });
    const twelve = buildExamPlan({ today: '2026-12-18', examDate: '2026-12-30', subject: 'Biology', topics: SYLLABUS, weakTopics: [], allTopics: SYLLABUS });
    expect(twelve.slice(0, 6).map((d) => d.title)).toEqual(SYLLABUS);
    expect(twelve.slice(-2).map((d) => d.kind)).toEqual(['revision', 'revision']);
  });

  it('doubles up with 45 minutes when there are more lessons than days', () => {
    const plan = buildExamPlan({ today: '2026-12-18', examDate: '2026-12-20', subject: 'Bio', topics: ['A', 'B', 'C', 'D'], weakTopics: [] });
    expect(plan).toHaveLength(2);
    expect(plan[0]).toMatchObject({ minutes: 45, title: 'A + 3 more', topic: 'A', focus: ['A', 'B', 'C', 'D'] });
    // even two days out, the last day is mixed revision
    expect(plan[1]).toMatchObject({ kind: 'revision', title: 'Mixed revision: Bio' });
  });

  it('is a 10-minute mixed warm-up on exam day and empty afterwards', () => {
    expect(buildExamPlan({ today: '2026-12-18', examDate: '2026-12-18', subject: 'Bio', topics: [], weakTopics: ['Cells'] })).toEqual([
      { date: '2026-12-18', minutes: 10, title: 'Exam-day warm-up: Bio', topic: 'Bio', kind: 'warmup', focus: ['Cells'] }
    ]);
    expect(buildExamPlan({ today: '2026-12-19', examDate: '2026-12-18', subject: 'Bio', topics: [], weakTopics: [] })).toEqual([]);
  });

  it('revision days scale with the time left', () => {
    expect([1, 2, 3, 6, 7, 30].map(revisionDays)).toEqual([0, 1, 1, 1, 2, 2]);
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
      { id: 'r1', topic: 'Bonding', courseId: COURSE.id, score: 8, totalQuestions: 10, questions: [] },
      { id: 'r2', topic: 'Bonding', courseId: COURSE.id, score: 8, totalQuestions: 10, questions: [] },
      { id: 'r3', topic: 'Atoms', courseId: COURSE.id, score: 8, totalQuestions: 10, questions: [] }
    ]);
    const ai = useAi(SYLLABUS);
    const exam = await createExam('u1', { subject: ' Chemistry ', examDate: '2026-12-30', courseId: COURSE.id }, NOW);
    expect(exam).toMatchObject({ subject: 'Chemistry', daysLeft: 12, courseId: COURSE.id, coverage: 0.25, accuracy: 0.8, readinessStatus: 'ok' });
    expect(exam.evidence).toEqual({ sessions: 0, quizzes: 3, lessonsDone: 1 });
    // round(100 * (0.5 * 0.25 + 0.5 * 0.8))
    expect(exam.readiness).toBe(53);
    expect(exam.today).toMatchObject({ title: 'Bonding', minutes: 25, done: false, goal: { type: 'exam', examId: exam.id } });
    // the course's lessons are the plan: no syllabus is written
    expect(exam.plan.slice(0, 3).map((d) => d.title)).toEqual(['Bonding', 'Electrolysis', 'Acids']);
    expect(exam.topics).toEqual(['Atoms', 'Bonding', 'Electrolysis', 'Acids']);
    expect(ai.count('syllabus')).toBe(0);
    expect(db.col(STUDY_EXAMS_COLLECTION).size).toBe(1);
  });

  it('one quiz is weak evidence: accuracy counts in full only from three results', async () => {
    mp.course.findFirst.mockResolvedValue(COURSE);
    mp.quizResult.findMany.mockResolvedValue([{ id: 'r1', topic: 'Bonding', courseId: COURSE.id, score: 10, totalQuestions: 10, questions: [] }]);
    const exam = await createExam('u1', { subject: 'Chemistry', examDate: '2026-12-30', courseId: COURSE.id }, NOW);
    // round(100 * (0.5 * 0.25 + 0.5 * 1 * 1/3))
    expect(exam.readiness).toBe(29);
  });

  it('without a course: writes a syllabus once and plans a distinct subtopic per day, ending in mixed revision', async () => {
    const ai = useAi(SYLLABUS);
    const exam = await createExam('u1', { subject: 'Biology', examDate: '2026-12-25' }, NOW);
    expect(ai.count('syllabus')).toBe(1);
    expect(ai.calls[0].prompt).toContain('"Biology"');
    // 7 days: 5 to learn in (one subtopic each was asked for), 2 of mixed revision
    expect(ai.calls[0].prompt).toContain('List the 5 most important subtopics');
    expect(exam.topics).toEqual(SYLLABUS.slice(0, 5));
    expect(exam.plan.map((d) => d.title)).toEqual([...SYLLABUS.slice(0, 5), 'Mixed revision: Biology', 'Final mixed revision: Biology']);
    expect(exam.plan.map((d) => d.title)).not.toContain('Biology');
    expect(exam.plan.filter((d) => /^Revision: Biology/.test(d.title))).toHaveLength(0);
    expect(new Set(exam.plan.map((d) => d.title)).size).toBe(exam.plan.length);
    expect(exam.plan[exam.plan.length - 1].title).toBe('Final mixed revision: Biology');
    expect([...db.col(STUDY_EXAMS_COLLECTION).values()][0].syllabus).toEqual(SYLLABUS.slice(0, 5));
    await listExams('u1', NOW);
    await getStudyToday('u1', NOW, { generate: true });
    expect(ai.count('syllabus')).toBe(1);
  });

  it('an exam saved before syllabuses existed gets one on first read, but never from a background read', async () => {
    const exam = await createExam('u1', { subject: 'Biology', examDate: '2026-12-25' }, NOW);
    expect(exam.plan[0].title).toBe('Biology');
    __resetSyllabusRetryForTests();
    const ai = useAi(SYLLABUS);
    // widget / push tick
    expect((await getStudyToday('u1', NOW)).session?.title).toBe('Biology');
    expect(ai.count('syllabus')).toBe(0);
    expect((await listExams('u1', NOW))[0].plan[0].title).toBe('Cell structure');
    expect(ai.count('syllabus')).toBe(1);
  });

  it('readiness starts from evidence: nothing to measure is 0 and "not_enough_data", not a guess', async () => {
    // quizzes on the subject from before the exam was added are not evidence for it
    mp.quizResult.findMany.mockResolvedValue([
      { id: 'old', topic: 'Biology', score: 8, totalQuestions: 10, createdAt: new Date(NOW.getTime() - 5 * 86_400_000), questions: [] }
    ]);
    useAi(SYLLABUS);
    const exam = await createExam('u1', { subject: 'Biology', examDate: '2026-12-30' }, NOW);
    expect(exam).toMatchObject({ readiness: 0, readinessStatus: 'not_enough_data', evidence: { sessions: 0, quizzes: 0, lessonsDone: 0 } });
    expect((await getStudyToday('u1', NOW)).exam).toMatchObject({ readiness: 0, readinessStatus: 'not_enough_data' });
    // a quiz on the subject after adding the exam counts
    mp.quizResult.findMany.mockResolvedValue([
      { id: 'new', topic: 'Biology basics', score: 6, totalQuestions: 10, createdAt: new Date(NOW.getTime() + 3_600_000), questions: [] }
    ]);
    const later = (await listExams('u1', new Date(NOW.getTime() + 7_200_000)))[0];
    // round(100 * (0 + 0.5 * 0.6 * 1/3))
    expect(later).toMatchObject({ readiness: 10, readinessStatus: 'ok', evidence: { sessions: 0, quizzes: 1, lessonsDone: 0 } });
  });

  it('cleans a generated syllabus', () => {
    expect(cleanSyllabus(['1. Cells', 'cells', ' Biology ', '', 'Enzymes', 'Genetics'], 'Biology')).toEqual(['Cells', 'Enzymes', 'Genetics']);
    expect(cleanSyllabus(['Only one', 'Biology'], 'Biology')).toEqual([]);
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
    expect(today.exam).toEqual({ id: exam.id, subject: 'Chemistry', examDate: '2026-12-30', daysLeft: 12, readiness: 0, readinessStatus: 'not_enough_data' });
    expect(today.session).toMatchObject({ minutes: 25, title: 'Chemistry', done: false });

    db.col(STUDY_SESSIONS_COLLECTION).set('s1', {
      _id: 's1', userId: 'u1', examId: exam.id, date: '2026-12-18', title: 'Electrolysis', topic: 'Electrolysis', minutes: 45,
      completedAtMs: NOW.getTime(), gaveUp: false, createdAtMs: NOW.getTime(), quizResultId: 'r9'
    });
    mp.quizResult.findMany.mockResolvedValue([{ id: 'r9', topic: 'Electrolysis', score: 3, totalQuestions: 4, questions: [] }]);
    today = await getStudyToday('u1', NOW);
    expect(today.session).toMatchObject({ title: 'Electrolysis', minutes: 45, done: true });
    // coverage 1/12 sessions, accuracy 0.75 from one quiz (confidence 1/3) → round(100 * (0.5/12 + 0.375/3))
    expect(today.exam?.readiness).toBe(17);

    // a session finished too quickly to count does not tick today off
    db.col(STUDY_SESSIONS_COLLECTION).get('s1').fullCompletion = false;
    today = await getStudyToday('u1', NOW);
    expect(today.session).toMatchObject({ title: 'Chemistry', done: false });
  });
});
