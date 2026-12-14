// Pro-only shared courses and lesson quizzes.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Request, Response } from 'express';

const h = vi.hoisted(() => ({
  findFirst: vi.fn(),
  findUnique: vi.fn(),
  update: vi.fn(),
  save: vi.fn(),
  isPro: vi.fn(),
  quiz: vi.fn(),
}));

vi.mock('@/config/db/prisma', () => ({
  default: { course: { findFirst: h.findFirst, findUnique: h.findUnique, update: h.update, findMany: vi.fn(async () => []) }, user: { findUnique: vi.fn(async () => null) } },
}));
vi.mock('@/services/course/courseCreationService', async (orig) => ({ ...(await orig<any>()), saveCourseForUser: h.save }));
vi.mock('@/utils/paymentUtils', async (orig) => ({ ...(await orig<any>()), isUserPro: h.isPro }));
vi.mock('@/services/course/lessonQuizService', async (orig) => ({ ...(await orig<any>()), getLessonQuiz: h.quiz }));
vi.mock('@/utils/chalkLogger', () => ({
  default: { info: vi.fn(), success: vi.fn(), warning: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

import { getSharedCourse, copySharedCourse, getPublicCourse, lessonQuiz, updateCourse } from '@/controllers/course-controller';
import { readCourseAccess, materialsWithAccess, lessonTeaser } from '@/services/course/courseAccess';

const longTheory = 'Intro paragraph about automation.\n\n' + 'Secret detail. '.repeat(100);
const content = JSON.stringify([{ title: 'M', subtopics: [{ title: 'L1', theory: longTheory, youtube: 'vid1' }] }]);
const proMeta = { materials: JSON.stringify({ adaptivePlan: { modules: [] }, access: { proOnly: true, lessonQuizzes: true } }) };
const course = { id: 'c1', publicId: 'p1', isPublic: true, userEmail: 'owner@x.com', title: 'n8n', content, mainTopic: 'n8n', subtopic: 'M', metadata: proMeta, viewCount: 0, courseIdentifier: null, originalCourseName: 'n8n' };

function mockRes() {
  const res: any = {};
  res.status = vi.fn(() => res);
  res.json = vi.fn(() => res);
  return res as Response & { status: any; json: any };
}
const shareReq = (user?: object) => ({ params: { publicId: 'p1' }, query: {}, user }) as unknown as Request;

beforeEach(() => {
  Object.values(h).forEach((f) => f.mockReset());
  h.update.mockResolvedValue({});
});

describe('course access settings', () => {
  it('reads and merges access without losing the adaptive plan', () => {
    const m = materialsWithAccess({ materials: JSON.stringify({ adaptivePlan: { modules: [1] } }) }, { proOnly: true });
    expect(m.startsWith('{"adaptivePlan"')).toBe(true);
    expect(JSON.parse(m).adaptivePlan).toEqual({ modules: [1] });
    expect(readCourseAccess({ materials: m })).toEqual({ proOnly: true, lessonQuizzes: false });
    expect(readCourseAccess(null)).toEqual({ proOnly: false, lessonQuizzes: false });
  });
  it('teaser keeps the opening and drops the rest', () => {
    const t = lessonTeaser(longTheory);
    expect(t.length).toBeLessThan(800);
    expect(t).toContain('Intro paragraph');
  });
});

describe('Pro-only share page', () => {
  it('signed-out visitors get teasers, no video, and locked=true', async () => {
    h.findFirst.mockResolvedValueOnce(course);
    const res = mockRes();
    await getSharedCourse(shareReq(), res);
    const body = res.json.mock.calls[0][0];
    const lesson = JSON.parse(body.topics[0].content);
    expect(body.access).toEqual({ proOnly: true, locked: true, signedIn: false });
    expect(lesson.videoId).toBeUndefined();
    expect(lesson.theory.length).toBeLessThan(800);
    expect(body.course.content).toBe('');
    expect(h.isPro).not.toHaveBeenCalled();
  });
  it('free signed-in users are locked too', async () => {
    h.findFirst.mockResolvedValueOnce(course);
    h.isPro.mockResolvedValueOnce(false);
    const res = mockRes();
    await getSharedCourse(shareReq({ id: 'u', email: 'free@x.com' }), res);
    expect(res.json.mock.calls[0][0].access.locked).toBe(true);
  });
  it('Pro users get the full lesson and video', async () => {
    h.findFirst.mockResolvedValueOnce(course);
    h.isPro.mockResolvedValueOnce(true);
    const res = mockRes();
    await getSharedCourse(shareReq({ id: 'u', email: 'pro@x.com' }), res);
    const body = res.json.mock.calls[0][0];
    expect(body.access.locked).toBe(false);
    expect(JSON.parse(body.topics[0].content)).toEqual({ theory: longTheory, videoId: 'vid1' });
  });
  it('the public endpoint strips lessons for non-Pro visitors', async () => {
    h.findFirst.mockResolvedValueOnce({ ...course });
    const res = mockRes();
    await getPublicCourse({ params: { publicId: 'p1' }, query: { share: '1' } } as unknown as Request, res);
    const sent = res.json.mock.calls[0][0].course;
    expect(sent.metadata).toBeUndefined();
    const sub = JSON.parse(sent.content)[0].subtopics[0];
    expect(sub.youtube).toBeUndefined();
    expect(sub.theory.length).toBeLessThan(800);
  });
  it('copying needs Pro', async () => {
    h.findFirst.mockResolvedValueOnce(course);
    h.isPro.mockResolvedValueOnce(false);
    const res = mockRes();
    await copySharedCourse({ params: { publicId: 'p1' }, user: { id: 'u', email: 'free@x.com' } } as unknown as Request, res);
    expect(res.status).toHaveBeenCalledWith(402);
    expect(h.save).not.toHaveBeenCalled();
  });
});

describe('lesson quizzes', () => {
  const req = (body: unknown, email = 'owner@x.com') =>
    ({ params: { id: 'c1' }, body, user: { id: 'u', email } }) as unknown as Request;
  it('returns a lesson quiz for the owner', async () => {
    h.findUnique.mockResolvedValueOnce(course);
    h.quiz.mockResolvedValueOnce({ title: 'L1', final: false, questions: [] });
    const res = mockRes();
    await lessonQuiz(req({ module: 0, lesson: 0 }), res);
    expect(h.quiz).toHaveBeenCalledWith('c1', 'n8n', content, { module: 0, lesson: 0 });
    expect(res.json).toHaveBeenCalledWith({ success: true, quiz: { title: 'L1', final: false, questions: [] } });
  });
  it('final quiz', async () => {
    h.findUnique.mockResolvedValueOnce(course);
    h.quiz.mockResolvedValueOnce({ title: 'Final quiz', final: true, questions: [] });
    await lessonQuiz(req({ final: true }), mockRes());
    expect(h.quiz.mock.calls[0][3]).toBe('final');
  });
  it('refuses other users and courses without quizzes', async () => {
    h.findUnique.mockResolvedValueOnce(course);
    const r1 = mockRes();
    await lessonQuiz(req({ final: true }, 'other@x.com'), r1);
    expect(r1.status).toHaveBeenCalledWith(403);
    h.findUnique.mockResolvedValueOnce({ ...course, metadata: {} });
    const r2 = mockRes();
    await lessonQuiz(req({ final: true }), r2);
    expect(r2.status).toHaveBeenCalledWith(404);
  });
  it('owners can switch the settings on', async () => {
    h.findUnique.mockResolvedValueOnce({ ...course, metadata: { materials: '{"adaptivePlan":{"modules":[]}}' } });
    h.update.mockResolvedValueOnce({ id: 'c1' });
    await updateCourse({ params: { id: 'c1' }, body: { access: { proOnly: true, lessonQuizzes: true } }, user: { id: 'u', email: 'owner@x.com' } } as unknown as Request, mockRes());
    const data = h.update.mock.calls[0][0].data;
    expect(readCourseAccess({ materials: data.metadata.upsert.update.materials })).toEqual({ proOnly: true, lessonQuizzes: true });
    expect(data.metadata.upsert.set.materials).toBe(data.metadata.upsert.update.materials);
    expect(data.access).toBeUndefined();
  });
});
