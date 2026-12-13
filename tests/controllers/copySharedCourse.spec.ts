// "Add to my courses" from a shared course link, and the share page reading
// web-format (bare array) course content.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Request, Response } from 'express';

const h = vi.hoisted(() => ({
  findFirst: vi.fn(),
  update: vi.fn(),
  save: vi.fn(),
}));

vi.mock('@/config/db/prisma', () => ({
  default: { course: { findFirst: h.findFirst, update: h.update, findUnique: vi.fn(), findMany: vi.fn(async () => []) } },
}));
vi.mock('@/services/course/courseCreationService', async (orig) => ({
  ...(await orig<any>()),
  saveCourseForUser: h.save,
}));
vi.mock('@/utils/chalkLogger', () => ({
  default: { info: vi.fn(), success: vi.fn(), warning: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

import { copySharedCourse, getSharedCourse } from '@/controllers/course-controller';

const content = JSON.stringify([
  { title: 'Module A', subtopics: [
    { title: 'Lesson 1', theory: 'one', youtube: 'vid1', done: true, quizGenerated: true },
    { title: 'Lesson 2', theory: 'two', youtube: 'vid2', done: false },
  ] },
  { title: 'Module B', subtopics: [{ title: 'Lesson 3', theory: 'three', youtube: 'vid3' }] },
]);
const source = {
  id: 'src1', publicId: 'pub1', isPublic: true, userEmail: 'owner@x.com', title: 'n8n Course',
  content, mainTopic: 'n8n', subtopic: 'Module A, Module B', contentType: 'Text & Image Course',
  difficulty: 'easy', originalCourseName: 'n8n', selectedSubtopics: null, videoId: null,
  description: 'd', metadata: { courseName: 'n8n' }, courseIdentifier: null, viewCount: 0,
};

function mockRes() {
  const res: any = {};
  res.status = vi.fn(() => res);
  res.json = vi.fn(() => res);
  return res as Response & { status: any; json: any };
}

beforeEach(() => {
  h.findFirst.mockReset(); h.update.mockReset().mockResolvedValue({}); h.save.mockReset();
});

describe('copySharedCourse', () => {
  const req = (email = 'student@x.com') =>
    ({ params: { publicId: 'pub1' }, user: { id: 'u', email } }) as unknown as Request;

  it('404s for a course that is not shared', async () => {
    h.findFirst.mockResolvedValueOnce(null);
    const res = mockRes();
    await copySharedCourse(req(), res);
    expect(res.status).toHaveBeenCalledWith(404);
    expect(h.save).not.toHaveBeenCalled();
  });

  it('copies into the student account with progress reset', async () => {
    h.findFirst.mockResolvedValueOnce(source).mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    h.save.mockResolvedValueOnce({ course: { id: 'copy1' }, created: true });
    const res = mockRes();
    await copySharedCourse(req(), res);
    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.json).toHaveBeenCalledWith({ success: true, course: { id: 'copy1' } });
    const [user, data] = h.save.mock.calls[0];
    expect(user.email).toBe('student@x.com');
    expect(data.courseIdentifier).toBe('shared-pub1');
    expect(data.subtopic).toBe('Module A, Module B');
    const lessons = JSON.parse(data.content).flatMap((t: any) => t.subtopics);
    expect(lessons.every((l: any) => l.done === false && l.quizGenerated === false)).toBe(true);
    expect(lessons.map((l: any) => l.youtube)).toEqual(['vid1', 'vid2', 'vid3']);
  });

  it('returns the existing copy instead of making a second one', async () => {
    h.findFirst.mockResolvedValueOnce(source).mockResolvedValueOnce({ id: 'copy1' });
    const res = mockRes();
    await copySharedCourse(req(), res);
    expect(h.save).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({ success: true, course: { id: 'copy1' }, alreadyOwned: true });
  });

  it('never overwrites a course the student made with the same topic', async () => {
    h.findFirst.mockResolvedValueOnce(source).mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'mine' });
    h.save.mockResolvedValueOnce({ course: { id: 'copy2' }, created: true });
    await copySharedCourse(req(), mockRes());
    expect(h.save.mock.calls[0][1].subtopic).toBe('Module A, Module B (shared)');
  });

  it('gives the owner their own course back', async () => {
    h.findFirst.mockResolvedValueOnce(source);
    const res = mockRes();
    await copySharedCourse(req('owner@x.com'), res);
    expect(h.save).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({ success: true, course: { id: 'src1' }, alreadyOwned: true });
  });
});

describe('getSharedCourse with web-format content', () => {
  it('lists every lesson and selects the requested one', async () => {
    h.findFirst.mockResolvedValueOnce(source);
    const res = mockRes();
    await getSharedCourse({ params: { publicId: 'pub1' }, query: { topicId: 'lesson-1-0' } } as unknown as Request, res);
    const body = res.json.mock.calls[0][0];
    expect(body.topics.map((t: any) => t.id)).toEqual(['lesson-0-0', 'lesson-0-1', 'lesson-1-0']);
    expect(body.currentTopic.title).toBe('Lesson 3');
    expect(JSON.parse(body.currentTopic.content)).toEqual({ theory: 'three', videoId: 'vid3' });
  });
});
