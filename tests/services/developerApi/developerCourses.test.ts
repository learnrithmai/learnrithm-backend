/** Courses: built in the background, polled, lessons completed, checks feeding mastery. */
import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ai = vi.hoisted(() => ({ chatCompletion: vi.fn(), streamChatCompletion: vi.fn() }));
vi.mock('@/services/openai/openaiService', () => ({ default: ai }));
vi.mock('@/services/monitoring/alerts', () => ({ sendAlert: vi.fn() }));
vi.mock('@/utils/paystackUtils', () => ({ paystackService: {} }));
vi.mock('@/config/db/prisma', () => ({ default: {}, prisma: {} }));
vi.mock('@/services/fileService', () => ({ extractTextFromFile: vi.fn() }));

import { createDeveloperRouter } from '@/routes/developers';
import { resetGuards } from '@/services/developerApi/guard';
import { createMemoryStore, setDevStore, type DevStore } from '@/services/developerApi/store';

const ADMIN = { 'x-admin-key': 'test-jwt-secret-key' };
let app: express.Express;
let store: DevStore;
let key = '';
let partnerId = '';
const A = (k = key) => ({ Authorization: `Bearer ${k}` });
const usage = { prompt_tokens: 500, completion_tokens: 500, total_tokens: 1000 };
const reply = (body: unknown) => ({ content: JSON.stringify(body), model: 'x', usage });
const outline = (modules = 2, lessons = 2) =>
  reply({ title: 'Algebra basics', description: 'From variables to equations.', modules: Array.from({ length: modules }, (_, m) => ({ title: `Module ${m + 1}`, lessons: Array.from({ length: lessons }, (_, l) => ({ title: `Lesson ${m + 1}.${l + 1}`, concept: `Concept ${m + 1}.${l + 1}` })) })) });
const lesson = (n: number) => ({ content: `Lesson body ${n}. `.repeat(6), key_points: ['One', 'Two', 'Three'], check: { question: `Check question ${n}?`, options: ['Right', 'Wrong one', 'Wrong two', 'Wrong three'], answer_index: 0, explanation: 'Because.' } });
const lessons = (count = 2) => reply({ lessons: Array.from({ length: count }, (_, i) => lesson(i)) });

async function ready(id: string) {
  for (let i = 0; i < 100; i++) {
    const res = await request(app).get(`/developers/v1/courses/${id}`).set(A());
    if (res.body.status !== 'generating') return res.body;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('course never finished');
}

beforeEach(async () => {
  vi.clearAllMocks();
  resetGuards();
  store = createMemoryStore();
  setDevStore(store);
  app = express();
  app.use(createDeveloperRouter());
  const made = (await request(app).post('/developers/admin/partners').set(ADMIN).send({ name: 'Passify' })).body;
  key = made.api_key.key;
  partnerId = made.partner.id;
  ai.chatCompletion.mockReset();
  ai.chatCompletion.mockResolvedValueOnce(outline()).mockResolvedValue(lessons());
});

describe('courses', () => {
  it('answers at once, then builds the course in the background', async () => {
    const res = await request(app).post('/developers/v1/courses').set(A()).send({ user: 'stu_1', topic: 'Algebra', level: 'JAMB', num_modules: 2, lessons_per_module: 2 });
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ status: 'generating', user_id: 'stu_1' });
    const course = await ready(res.body.course_id);
    expect(course).toMatchObject({ status: 'ready', title: 'Algebra basics', generation: { lessons_ready: 4, lessons_total: 4 }, progress: { completed_lessons: 0, total_lessons: 4, percent: 0, next_lesson_id: 'm1l1' } });
    expect(course.modules).toHaveLength(2);
    expect(course.modules[0].lessons[0]).toMatchObject({ id: 'm1l1', concept: 'Concept 1.1', ready: true, completed: false, check: { answer: 'Right', answer_index: 0 } });
    // One outline call and one per module, each logged and counted.
    expect(ai.chatCompletion).toHaveBeenCalledTimes(3);
    expect(course.usage.total_tokens).toBe(3000);
    const logs = (await request(app).get('/developers/v1/logs').set(A())).body.logs;
    expect(logs.filter((l: { kind: string }) => l.kind === 'course')).toHaveLength(3);
  });

  it('charges credits for every call and stops when they run out', async () => {
    await request(app).patch(`/developers/admin/partners/${partnerId}`).set(ADMIN).send({ billingMode: 'credits' });
    expect((await request(app).post('/developers/v1/courses').set(A()).send({ user: 'stu_1', topic: 'Algebra' })).status).toBe(402);
    // Enough to set aside one call's worst case, but not a second after the outline is paid for.
    await store.adjustBalance(partnerId, 14_000);
    const res = await request(app).post('/developers/v1/courses').set(A()).send({ user: 'stu_1', topic: 'Algebra', num_modules: 2, lessons_per_module: 2 });
    expect(res.status).toBe(202);
    const course = await ready(res.body.course_id);
    expect(course).toMatchObject({ status: 'failed', error: { code: 'insufficient_credits' } });
    expect(ai.chatCompletion).toHaveBeenCalledTimes(1);
    // Only the outline was charged, and the holds were all given back.
    expect((await store.getPartner(partnerId))!.balanceMicros).toBe(13_000);
  });

  it('builds from saved notes and refuses another build for the same student meanwhile', async () => {
    let finish: (v: unknown) => void = () => undefined;
    ai.chatCompletion.mockReset();
    ai.chatCompletion.mockReturnValueOnce(new Promise((r) => (finish = r))).mockResolvedValue(lessons());
    const first = await request(app).post('/developers/v1/course/generate').set(A()).send({ user_id: 'stu_1', text: 'Variables stand for numbers. An equation says two expressions are equal. Solve by doing the same to both sides.', num_modules: 2, lessons_per_module: 2 });
    expect(first.status).toBe(202);
    const again = await request(app).post('/developers/v1/courses').set(A()).send({ user: 'stu_1', topic: 'Geometry' });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('course_in_progress');
    finish(outline());
    expect((await ready(first.body.course_id)).status).toBe('ready');
    expect(ai.chatCompletion.mock.calls[0][0][1].content).toContain('Variables stand for numbers');
  });

  it('keeps the lessons that were written when one module fails', async () => {
    ai.chatCompletion.mockReset();
    ai.chatCompletion.mockResolvedValueOnce(outline()).mockResolvedValueOnce(lessons()).mockRejectedValue(new Error('upstream down'));
    const res = await request(app).post('/developers/v1/courses').set(A()).send({ user: 'stu_1', topic: 'Algebra', num_modules: 2, lessons_per_module: 2 });
    const course = await ready(res.body.course_id);
    expect(course.status).toBe('ready');
    expect(course.modules).toHaveLength(1);
    expect(course.progress.total_lessons).toBe(2);
  });

  it('fails cleanly when the plan cannot be read', async () => {
    ai.chatCompletion.mockReset();
    ai.chatCompletion.mockResolvedValue({ content: 'not json', model: 'x', usage });
    const res = await request(app).post('/developers/v1/courses').set(A()).send({ user: 'stu_1', topic: 'Algebra' });
    expect(await ready(res.body.course_id)).toMatchObject({ status: 'failed', error: { code: 'upstream_error' } });
    // The slot was freed: a new course can start.
    expect((await request(app).post('/developers/v1/courses').set(A()).send({ user: 'stu_1', topic: 'Algebra' })).status).toBe(202);
  });

  it('tracks lesson progress and feeds check answers into mastery', async () => {
    const id = (await request(app).post('/developers/v1/courses').set(A()).send({ user: 'stu_1', topic: 'Algebra', num_modules: 2, lessons_per_module: 2 })).body.course_id;
    await ready(id);
    const done = await request(app).post(`/developers/v1/courses/${id}/progress`).set(A()).send({ user: 'stu_1', lesson_id: 'm1l1', answer: 'A' });
    expect(done.body).toMatchObject({ completed: true, check: { correct: true, concept: 'Concept 1.1' }, progress: { completed_lessons: 1, percent: 25, next_lesson_id: 'm1l2' } });
    const wrong = await request(app).post(`/developers/v1/courses/${id}/progress`).set(A()).send({ lesson_id: 'm1l2', answer: 'Wrong two' });
    expect(wrong.body.check).toMatchObject({ correct: false, correct_answer: 'Right' });
    const mastery = (await request(app).get('/developers/v1/users/stu_1/mastery').set(A())).body;
    expect(mastery.concepts.map((c: { concept: string }) => c.concept).sort()).toEqual(['Concept 1.1', 'Concept 1.2']);
    const undo = await request(app).post(`/developers/v1/courses/${id}/progress`).set(A()).send({ lesson_id: 'm1l1', completed: false });
    expect(undo.body.progress.completed_lessons).toBe(1);
    expect((await request(app).post(`/developers/v1/courses/${id}/progress`).set(A()).send({ lesson_id: 'm9l9' })).body.error.code).toBe('lesson_not_found');
    expect((await request(app).post(`/developers/v1/courses/${id}/progress`).set(A()).send({ user: 'someone_else', lesson_id: 'm1l1' })).status).toBe(404);
  });

  it('lists, hides other partners courses, validates and deletes', async () => {
    const id = (await request(app).post('/developers/v1/courses').set(A()).send({ user: 'stu_1', topic: 'Algebra' })).body.course_id;
    await ready(id);
    expect((await request(app).get('/developers/v1/courses?user=stu_1').set(A())).body.courses).toHaveLength(1);
    expect((await request(app).get('/developers/v1/courses?user=stu_2').set(A())).body.courses).toHaveLength(0);
    const other = (await request(app).post('/developers/admin/partners').set(ADMIN).send({ name: 'Other' })).body.api_key.key;
    expect((await request(app).get(`/developers/v1/courses/${id}`).set(A(other))).status).toBe(404);
    expect((await request(app).get('/developers/v1/courses').set(A(other))).body.courses).toHaveLength(0);
    expect((await request(app).post('/developers/v1/courses').set(A()).send({ user: 'stu_1' })).status).toBe(400);
    expect((await request(app).post('/developers/v1/courses').set(A()).send({ user: 'stu_1', topic: 'Algebra', num_modules: 99 })).status).toBe(400);
    expect((await request(app).delete(`/developers/v1/courses/${id}`).set(A())).body).toEqual({ deleted: true });
    expect((await request(app).get(`/developers/v1/courses/${id}`).set(A())).status).toBe(404);
  });
});
