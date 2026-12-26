/** Flashcards, snap a question, exam mode and study plans. */
import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ai = vi.hoisted(() => ({ chatCompletion: vi.fn(), streamChatCompletion: vi.fn() }));
vi.mock('@/services/openai/openaiService', () => ({ default: ai }));
vi.mock('@/services/monitoring/alerts', () => ({ sendAlert: vi.fn() }));
vi.mock('@/utils/paystackUtils', () => ({ paystackService: {} }));
vi.mock('@/config/db/prisma', () => ({ default: {}, prisma: {} }));
vi.mock('@/services/fileService', () => ({ extractTextFromFile: vi.fn() }));
vi.mock('@/utils/emailUtils', () => ({ sendEmail: vi.fn(async () => ({})) }));

import { createDeveloperRouter } from '@/routes/developers';
import { buildPlan } from '@/services/developerApi/examsPlans';
import { imageType } from '@/services/developerApi/flashcards';
import { resetGuards } from '@/services/developerApi/guard';
import { recordEvidence } from '@/services/developerApi/learning';
import { createMemoryStore, setDevStore, type DevStore } from '@/services/developerApi/store';
import { resetWebhookState, setWebhookTransport } from '@/services/developerApi/webhooks';

const ADMIN = { 'x-admin-key': 'test-jwt-secret-key' };
const DAY = 86_400_000;
const NOTES = 'Photosynthesis happens in the chloroplast. Light reactions make ATP and NADPH. The Calvin cycle fixes carbon dioxide into glucose.';
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
const usage = { prompt_tokens: 1000, completion_tokens: 400, total_tokens: 1400 };
let app: express.Express;
let store: DevStore;
let key = '';
let partnerId = '';
let snapReply: unknown;
const A = (k = key) => ({ Authorization: `Bearer ${k}` });
const api = () => request(app);
const q = (n: number, concept: string) => ({ question: `Question ${n}?`, options: ['Right', 'Wrong one', 'Wrong two', 'Wrong three'], answer_index: 0, explanation: `Because ${n}.`, difficulty: 'medium', concept });
const reply = (body: unknown) => ({ content: JSON.stringify(body), model: 'x', usage });

async function document(count = 6) {
  ai.chatCompletion.mockResolvedValueOnce(reply({ topic: 'Photosynthesis', questions: Array.from({ length: count }, (_, i) => q(i, i % 2 ? 'Calvin cycle' : 'Light reactions')) }));
  return (await api().post('/developers/v1/documents').set(A()).send({ user: 'teacher', text: NOTES, num_questions: count })).body;
}

beforeEach(async () => {
  vi.clearAllMocks();
  resetGuards();
  resetWebhookState();
  setWebhookTransport(async () => ({ ok: true, httpStatus: 200, error: null }), true);
  store = createMemoryStore();
  setDevStore(store);
  app = express();
  app.use(createDeveloperRouter());
  const made = (await api().post('/developers/admin/partners').set(ADMIN).send({ name: 'Passify' })).body;
  key = made.api_key.key;
  partnerId = made.partner.id;
  snapReply = { readable: true, question: 'Solve 2x + 6 = 14', subject: 'Mathematics', concept: 'Linear equations', steps: ['Subtract 6 from both sides: 2x = 8.', 'Divide both sides by 2: x = 4.'], answer: 'x = 4' };
  ai.chatCompletion.mockReset();
  ai.chatCompletion.mockImplementation(async (messages: Array<{ content: unknown }>) => {
    const system = String(messages[0].content);
    if (/You write flashcards/.test(system)) return reply({ title: 'Photosynthesis basics', cards: [{ front: 'Where does photosynthesis happen?', back: 'In the chloroplast.', concept: 'Chloroplast function' }, { front: 'What does the Calvin cycle fix?', back: 'Carbon dioxide, into glucose.', concept: 'Calvin cycle' }, { front: 'Where does photosynthesis happen?', back: 'duplicate', concept: 'x' }, { front: 'no back' }, { front: 'What do light reactions make?', back: 'ATP and NADPH.', concept: 'Light reactions' }] });
    if (/sent a photo/.test(system)) return reply(snapReply);
    return reply({ topic: 'Photosynthesis', questions: [q(1, 'Light reactions')] });
  });
});

describe('flashcards', () => {
  it('writes a deck from notes, dropping duplicate and broken cards', async () => {
    const res = await api().post('/developers/v1/flashcards').set(A()).send({ user: 'ada', text: NOTES, num_cards: 10, level: 'WAEC' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ title: 'Photosynthesis basics', cards_total: 3, user_id: 'ada', cost_usd: expect.any(Number) });
    expect(res.body.cards.map((c: { concept: string }) => c.concept)).toEqual(['Chloroplast function', 'Calvin cycle', 'Light reactions']);
    const prompt = ai.chatCompletion.mock.calls[0][0];
    expect(prompt[1].content).toContain('Calvin cycle fixes carbon dioxide');
    expect(prompt[1].content).toContain('WAEC');
    expect((await api().get('/developers/v1/logs').set(A())).body.logs[0]).toMatchObject({ kind: 'flashcards', total_tokens: 1400 });
    expect((await api().get('/developers/v1/flashcards?user=ada').set(A())).body.decks).toHaveLength(1);
    expect((await api().get(`/developers/v1/flashcards/decks/${res.body.deck_id}`).set(A())).body.cards).toHaveLength(3);
    expect((await api().post('/developers/v1/flashcards').set(A()).send({ user: 'ada' })).status).toBe(400);
    expect((await api().post('/developers/v1/flashcards').set(A()).send({ user: 'ada', topic: 'X', num_cards: 500 })).status).toBe(400);
  });

  it('shows new cards first, then brings back the ones the student is forgetting or failing', async () => {
    const deck = (await api().post('/developers/v1/flashcards').set(A()).send({ user: 'ada', topic: 'Photosynthesis' })).body;
    const [c1, c2, c3] = deck.cards;
    let due = (await api().get('/developers/v1/flashcards/due?user=ada').set(A())).body;
    expect(due).toMatchObject({ due_total: 3, cards_total: 3 });
    expect(due.cards.every((c: { reason: string }) => c.reason === 'new')).toBe(true);

    const good = await api().post(`/developers/v1/flashcards/cards/${c1.id}/review`).set(A()).send({ rating: 'good' });
    expect(good.body).toMatchObject({ card_id: c1.id, user_id: 'ada', concept: 'Chloroplast function', next_review_at: expect.any(String) });
    await api().post(`/developers/v1/flashcards/cards/${c2.id}/review`).set(A()).send({ rating: 'again' });
    due = (await api().get('/developers/v1/flashcards/due?user=ada').set(A())).body;
    // The remembered card is gone; the missed one comes before the unseen one.
    expect(due.cards.map((c: { id: string; reason: string }) => [c.id, c.reason])).toEqual([[c2.id, 'missed_last_time'], [c3.id, 'new']]);
    // Reviews are evidence: they show in mastery and count toward the streak.
    expect((await api().get('/developers/v1/users/ada/mastery').set(A())).body.summary.concepts_tracked).toBe(2);
    expect((await api().get('/developers/v1/users/ada/streak').set(A())).body.current).toBe(1);

    // Learned weeks ago and never seen since: the concept has faded, so its card is due again.
    await recordEvidence(partnerId, 'ada', [0, 1, 2].map((d) => ({ concept: 'Light reactions', correct: true, at: Date.now() - (42 - d) * DAY, source: 'partner' as const })), Date.now() - 40 * DAY);
    await store.colls.flashcards.findAndModify({ _id: c3.id }, { $set: { reviews: 3, lastRating: 'good' } });
    due = (await api().get('/developers/v1/flashcards/due?user=ada').set(A())).body;
    expect(due.cards.find((c: { id: string }) => c.id === c3.id).reason).toBe('review_due');
    expect((await api().post(`/developers/v1/flashcards/cards/${c1.id}/review`).set(A()).send({ rating: 'perfect' })).status).toBe(400);
    expect((await api().get('/developers/v1/flashcards/due').set(A())).body.error.code).toBe('user_required');
  });

  it('keeps decks and cards private to their partner, and deletes a deck with its cards', async () => {
    const deck = (await api().post('/developers/v1/flashcards').set(A()).send({ user: 'ada', topic: 'Photosynthesis' })).body;
    const rival = (await api().post('/developers/admin/partners').set(ADMIN).send({ name: 'Rival' })).body.api_key.key;
    expect((await api().get(`/developers/v1/flashcards/decks/${deck.deck_id}`).set(A(rival))).status).toBe(404);
    expect((await api().post(`/developers/v1/flashcards/cards/${deck.cards[0].id}/review`).set(A(rival)).send({ rating: 'good' })).status).toBe(404);
    expect((await api().get('/developers/v1/flashcards/due?user=ada').set(A(rival))).body.cards).toEqual([]);
    expect((await api().delete(`/developers/v1/flashcards/decks/${deck.deck_id}`).set(A(rival))).status).toBe(404);
    expect((await api().delete(`/developers/v1/flashcards/decks/${deck.deck_id}`).set(A())).body).toEqual({ deleted: true });
    expect(await store.colls.flashcards.find({})).toHaveLength(0);
  });
});

describe('snap a question', () => {
  it('recognises real images by their bytes, whatever they are called', () => {
    expect(imageType(PNG)).toBe('image/png');
    expect(imageType(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(20)]))).toBe('image/jpeg');
    expect(imageType(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(8)]))).toBe('image/webp');
    expect(imageType(Buffer.from('<svg onload=alert(1)></svg>'))).toBeNull();
    expect(imageType(Buffer.from('GIF89a..........'))).toBeNull();
  });

  it('reads a photo and explains the question in steps, without storing the photo', async () => {
    const res = await api().post('/developers/v1/snap').set(A()).field('user_id', 'ada').field('level', 'JSS3').field('note', 'I do not get step 2').attach('image', PNG, 'homework.png');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ question: 'Solve 2x + 6 = 14', subject: 'Mathematics', concept: 'Linear equations', answer: 'x = 4', cost_usd: expect.any(Number) });
    expect(res.body.steps).toHaveLength(2);
    const sent = ai.chatCompletion.mock.calls[0][0][1].content;
    expect(sent[0].text).toContain('JSS3');
    expect(sent[0].text).toContain('I do not get step 2');
    expect(sent[1].image_url.url.startsWith('data:image/png;base64,')).toBe(true);
    const log = (await api().get('/developers/v1/logs').set(A())).body.logs[0];
    expect(log).toMatchObject({ kind: 'snap', output: 'Solve 2x + 6 = 14' });
    // Nothing in storage holds the image.
    const everything = JSON.stringify(await Promise.all(Object.values(store.colls).map((c) => c.find({}))));
    expect(everything).not.toContain(PNG.toString('base64').slice(0, 40));
  });

  it('reads photos with the DeepSeek model that accepts images, whatever the main model is', async () => {
    const { visionModel } = await import('@/services/developerApi/flashcards');
    vi.stubEnv('OPENAI_BASE_URL', 'https://api.deepseek.com');
    expect(visionModel()).toBe('deepseek-flash');
    await api().post('/developers/v1/snap').set(A()).field('user_id', 'ada').attach('image', PNG, 'a.png');
    expect(ai.chatCompletion.mock.calls[0][1]).toMatchObject({ model: 'deepseek-flash' });
    vi.stubEnv('DEVELOPER_API_VISION_MODEL', 'some-other-vision-model');
    expect(visionModel()).toBe('some-other-vision-model');
    vi.stubEnv('DEVELOPER_API_VISION_MODEL', '');
    vi.stubEnv('OPENAI_BASE_URL', 'https://api.openai.com/v1');
    expect(visionModel()).toBeUndefined();
    vi.unstubAllEnvs();
  });

  it('also takes the photo as base64 in JSON', async () => {
    const res = await api().post('/developers/v1/snap').set(A()).send({ user: 'ada', image_base64: `data:image/png;base64,${PNG.toString('base64')}` });
    expect(res.status).toBe(200);
    expect(res.body.answer).toBe('x = 4');
  });

  it('refuses things that are not photos, and says so when a photo cannot be read', async () => {
    const svg = await api().post('/developers/v1/snap').set(A()).field('user_id', 'ada').attach('image', Buffer.from('<svg onload=alert(1)></svg>'), { filename: 'x.png', contentType: 'image/png' });
    expect(svg.body.error.code).toBe('invalid_image');
    expect((await api().post('/developers/v1/snap').set(A()).send({ user: 'ada' })).body.error.code).toBe('invalid_image');
    expect((await api().post('/developers/v1/snap').set(A()).field('user_id', 'ada').attach('file', PNG, 'a.png')).status).toBe(400);
    expect(ai.chatCompletion).not.toHaveBeenCalled();
    snapReply = { readable: false, problem: 'The photo is too blurred to read.' };
    const blurred = await api().post('/developers/v1/snap').set(A()).field('user_id', 'ada').attach('image', PNG, 'a.png');
    expect(blurred.status).toBe(422);
    expect(blurred.body.error).toMatchObject({ code: 'unreadable_image', message: 'The photo is too blurred to read.' });
    ai.chatCompletion.mockRejectedValueOnce(new Error('model does not support images'));
    const down = await api().post('/developers/v1/snap').set(A()).field('user_id', 'ada').attach('image', PNG, 'a.png');
    expect(down.status).toBe(502);
    expect(down.body.error.message).not.toContain('does not support');
  });

  it('needs credits before the photo is even read', async () => {
    const poor = (await api().post('/developers/admin/partners').set(ADMIN).send({ name: 'Poor', billingMode: 'credits' })).body.api_key.key;
    expect((await api().post('/developers/v1/snap').set(A(poor)).field('user_id', 'ada').attach('image', PNG, 'a.png')).status).toBe(402);
  });
});

describe('exam mode', () => {
  it('hands out a timed paper with no answers on it', async () => {
    const doc = await document(6);
    const res = await api().post('/developers/v1/exams').set(A()).send({ user: 'ada', exam: 'JAMB', document_ids: [doc.document_id], num_questions: 4, duration_minutes: 30, pass_percent: 50 });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ title: 'JAMB practice exam', status: 'in_progress', questions_total: 4, duration_minutes: 30, pass_percent: 50, score: null });
    expect(res.body.seconds_left).toBeGreaterThan(1790);
    expect(res.body.questions).toHaveLength(4);
    expect(JSON.stringify(res.body)).not.toMatch(/answer|explanation|Because/);
    expect((await api().get(`/developers/v1/exams/${res.body.exam_id}`).set(A())).body.questions).toHaveLength(4);
  });

  it('marks the paper once, out of every question, with a breakdown by concept', async () => {
    const doc = await document(4);
    const exam = (await api().post('/developers/v1/exams').set(A()).send({ user: 'ada', document_ids: [doc.document_id], duration_minutes: 20, pass_percent: 50, shuffle: false })).body;
    const [a, b, c] = exam.questions;
    // Two right, one wrong, one left blank.
    const done = await api().post(`/developers/v1/exams/${exam.exam_id}/submit`).set(A()).send({ answers: [{ question_id: a.id, answer: 'A' }, { question_id: b.id, answer: 0 }, { question_id: c.id, answer: 'D' }] });
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ status: 'submitted', score: 2, percent: 50, passed: true, seconds_left: 0 });
    expect(done.body.result).toMatchObject({ score: 2, total: 4, percent: 50, unanswered: 1, timed_out: false });
    expect(done.body.result.by_concept).toHaveLength(2);
    expect(done.body.result.by_concept).toEqual(expect.arrayContaining([expect.objectContaining({ concept: 'Calvin cycle', correct: 1, total: 2, percent: 50 }), expect.objectContaining({ concept: 'Light reactions', correct: 1, total: 2, percent: 50 })]));
    // The marked paper now shows the answers.
    expect(done.body.review[2]).toMatchObject({ your_answer: 'Wrong three', correct_answer: 'Right', correct: false, explanation: 'Because 2.' });
    expect(done.body.review[3]).toMatchObject({ your_answer: null, correct: false });
    expect((await api().post(`/developers/v1/exams/${exam.exam_id}/submit`).set(A()).send({ answers: [{ question_id: a.id, answer: 0 }] })).body.error.code).toBe('already_submitted');
    expect((await api().get('/developers/v1/users/ada/mastery').set(A())).body.summary.answers).toBe(3);
    expect((await api().get('/developers/v1/exams?user=ada').set(A())).body.exams[0]).toMatchObject({ status: 'submitted', percent: 50, passed: true });
  });

  it('flags a late paper, accepts a blank one, and keeps a bad hand-in from using up the attempt', async () => {
    const doc = await document(3);
    const make = async () => (await api().post('/developers/v1/exams').set(A()).send({ user: 'ada', document_ids: [doc.document_id], duration_minutes: 10 })).body;
    const late = await make();
    await store.colls.exams.findAndModify({ _id: late.exam_id }, { $set: { endsAt: Date.now() - 5 * 60_000 } });
    expect((await api().get(`/developers/v1/exams/${late.exam_id}`).set(A())).body).toMatchObject({ status: 'expired', seconds_left: 0 });
    expect((await api().post(`/developers/v1/exams/${late.exam_id}/submit`).set(A()).send({ answers: [{ question_id: late.questions[0].id, answer: 0 }] })).body.result).toMatchObject({ timed_out: true, score: 1 });
    const blank = await make();
    expect((await api().post(`/developers/v1/exams/${blank.exam_id}/submit`).set(A()).send({ answers: [] })).body.result).toMatchObject({ score: 0, unanswered: 3, percent: 0 });
    const third = await make();
    const other = await document(2);
    expect((await api().post(`/developers/v1/exams/${third.exam_id}/submit`).set(A()).send({ answers: [{ question_id: other.questions[0].id, answer: 0 }, { question_id: 'q_made_up', answer: 0 }] })).status).toBe(404);
    expect((await api().post(`/developers/v1/exams/${third.exam_id}/submit`).set(A()).send({ answers: [{ question_id: third.questions[0].id, answer: 0 }] })).status).toBe(200);
  });

  it('is private to its partner and validates what it is given', async () => {
    const doc = await document(3);
    const exam = (await api().post('/developers/v1/exams').set(A()).send({ user: 'ada', document_ids: [doc.document_id], duration_minutes: 10 })).body;
    const rival = (await api().post('/developers/admin/partners').set(ADMIN).send({ name: 'Rival' })).body.api_key.key;
    expect((await api().get(`/developers/v1/exams/${exam.exam_id}`).set(A(rival))).status).toBe(404);
    expect((await api().post(`/developers/v1/exams/${exam.exam_id}/submit`).set(A(rival)).send({ answers: [] })).status).toBe(404);
    expect((await api().post('/developers/v1/exams').set(A(rival)).send({ user: 'x', document_ids: [doc.document_id], duration_minutes: 10 })).status).toBe(404);
    expect((await api().get('/developers/v1/exams').set(A(rival))).body.exams).toEqual([]);
    for (const bad of [{ user: 'a', document_ids: [], duration_minutes: 10 }, { user: 'a', document_ids: [doc.document_id] }, { user: 'a', document_ids: [doc.document_id], duration_minutes: 0 }, { user: 'a', document_ids: [doc.document_id], duration_minutes: 10, pass_percent: 150 }, { document_ids: [doc.document_id], duration_minutes: 10 }]) {
      expect((await api().post('/developers/v1/exams').set(A()).send(bad)).status).toBe(400);
    }
  });
});

describe('study plans', () => {
  const base = { exam: 'WAEC', examDate: '2027-03-22', dailyMinutes: 60, restDays: [] as never[], timezone: 'UTC' };

  it('meets weak topics first, brings each topic back after growing gaps, and ends with revision and a mock exam', () => {
    const topics = ['Algebra', 'Fractions', 'Geometry', 'Statistics'];
    const standing = new Map([['geometry', 'struggling' as const], ['statistics', 'mastered' as const]]);
    const { days, unscheduled } = buildPlan({ ...base, topics }, standing, '2027-03-01');
    expect(unscheduled).toEqual([]);
    expect(days[0].date).toBe('2027-03-01');
    expect(days.at(-1)!.date).toBe('2027-03-21');
    // The topic being failed is first.
    expect(days[0].tasks[0]).toMatchObject({ type: 'learn', topic: 'Geometry' });
    // Geometry comes back 1, 3, 7 and 14 study days after it is first met.
    const geometry = days.flatMap((d, i) => d.tasks.filter((t) => t.topic === 'Geometry' && (t.type === 'learn' || t.type === 'review')).map(() => i));
    expect(geometry).toEqual([0, 1, 3, 7, 14]);
    // No day before the exam is left empty.
    expect(days).toHaveLength(21);
    // A mastered topic is looked at once, not drilled.
    expect(days.flatMap((d) => d.tasks).filter((t) => t.topic === 'Statistics' && t.type !== 'revise')).toEqual([expect.objectContaining({ type: 'review' })]);
    // No day is over the time the student has.
    expect(Math.max(...days.map((d) => d.tasks.reduce((n, t) => n + t.minutes, 0)))).toBeLessThanOrEqual(60);
    const last = days.slice(-3).flatMap((d) => d.tasks.map((t) => t.type));
    expect(last).toContain('mock_exam');
    expect(last.filter((t) => t === 'learn')).toHaveLength(0);
    expect(days.at(-2)!.tasks).toEqual([expect.objectContaining({ type: 'mock_exam', topic: 'WAEC', minutes: 60 })]);
    // The same inputs always give the same plan.
    expect(buildPlan({ ...base, topics }, standing, '2027-03-01').days).toEqual(days);
  });

  it('skips rest days and says which topics did not fit', () => {
    const many = Array.from({ length: 30 }, (_, i) => `Topic ${i + 1}`);
    const { days, unscheduled } = buildPlan({ ...base, topics: many, dailyMinutes: 25, restDays: ['saturday', 'sunday'] as never[], examDate: '2027-03-12' }, new Map(), '2027-03-01');
    expect(days.every((d) => d.weekday !== 'saturday' && d.weekday !== 'sunday')).toBe(true);
    expect(unscheduled.length).toBeGreaterThan(15);
    expect(unscheduled.length + new Set(days.flatMap((d) => d.tasks).filter((t) => t.type === 'learn').map((t) => t.topic)).size).toBe(30);
  });

  it('builds a plan from the student, shows today, and tracks what is done', async () => {
    await recordEvidence(partnerId, 'ada', [1, 2, 3].map(() => ({ concept: 'Calvin cycle', correct: false, source: 'partner' as const })));
    const examDate = new Date(Date.now() + 20 * DAY).toISOString().slice(0, 10);
    const res = await api().post('/developers/v1/study-plans').set(A()).send({ user: 'ada', exam: 'JAMB', exam_date: examDate, topics: ['Osmosis', 'Calvin cycle', 'Respiration'], daily_minutes: 50 });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ title: 'JAMB study plan', exam_date: examDate, days_until_exam: 20, topics_total: 3, unscheduled_topics: [], progress: { tasks_completed: 0, percent: 0, tasks_behind: 0 } });
    // What she is failing comes first, with the reason.
    expect(res.body.days[0].tasks[0]).toMatchObject({ topic: 'Calvin cycle', type: 'learn', completed: false, reason: expect.stringContaining('finding this hard') });

    const today = (await api().get(`/developers/v1/study-plans/${res.body.plan_id}/today`).set(A())).body;
    expect(today).toMatchObject({ rest_day: false, days_until_exam: 20, catch_up: [] });
    expect(today.tasks.length).toBeGreaterThan(0);
    const done = await api().post(`/developers/v1/study-plans/${res.body.plan_id}/tasks/${today.tasks[0].id}`).set(A()).send({});
    expect(done.body).toMatchObject({ completed: true, progress: { tasks_completed: 1 } });
    expect((await api().get('/developers/v1/users/ada/streak').set(A())).body.current).toBe(1);
    expect((await api().post(`/developers/v1/study-plans/${res.body.plan_id}/tasks/${today.tasks[0].id}`).set(A()).send({ completed: false })).body.progress.tasks_completed).toBe(0);
    expect((await api().post(`/developers/v1/study-plans/${res.body.plan_id}/tasks/d99t9`).set(A()).send({})).body.error.code).toBe('task_not_found');

    // Days that have passed with work undone show up as catch-up.
    const plan = (await store.colls.studyPlans.find({}))[0];
    const shifted = plan.days.map((d: { date: string }) => ({ ...d, date: new Date(Date.parse(d.date) - 3 * DAY).toISOString().slice(0, 10) }));
    await store.colls.studyPlans.findAndModify({ _id: plan._id }, { $set: { days: shifted } });
    const later = (await api().get(`/developers/v1/study-plans/${res.body.plan_id}/today`).set(A())).body;
    expect(later.catch_up.length).toBeGreaterThan(0);
    expect(later.progress.tasks_behind).toBeGreaterThan(0);
  });

  it('uses the concepts of a document or of the student when no topics are given, and refuses impossible dates', async () => {
    const examDate = new Date(Date.now() + 10 * DAY).toISOString().slice(0, 10);
    const doc = await document(4);
    const fromDoc = await api().post('/developers/v1/study-plans').set(A()).send({ user: 'bola', exam_date: examDate, document_id: doc.document_id });
    expect(fromDoc.body.topics_total).toBe(2);
    await recordEvidence(partnerId, 'chi', [{ concept: 'Fractions', correct: true, source: 'partner' as const }]);
    expect((await api().post('/developers/v1/study-plans').set(A()).send({ user: 'chi', exam_date: examDate })).body.topics_total).toBe(1);
    expect((await api().post('/developers/v1/study-plans').set(A()).send({ user: 'nobody', exam_date: examDate })).status).toBe(400);
    for (const bad of [{ exam_date: '2020-01-01' }, { exam_date: new Date().toISOString().slice(0, 10) }, { exam_date: 'next month' }, { exam_date: '2027-13-45' }, { exam_date: examDate, daily_minutes: 5 }, { exam_date: examDate, rest_days: ['funday'] }, { exam_date: examDate, timezone: 'Mars/Base' }, { exam_date: examDate, rest_days: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'] }]) {
      expect((await api().post('/developers/v1/study-plans').set(A()).send({ user: 'ada', topics: ['Algebra'], ...bad })).status, JSON.stringify(bad)).toBe(400);
    }
    const rival = (await api().post('/developers/admin/partners').set(ADMIN).send({ name: 'Rival' })).body.api_key.key;
    expect((await api().get(`/developers/v1/study-plans/${fromDoc.body.plan_id}`).set(A(rival))).status).toBe(404);
    expect((await api().get(`/developers/v1/study-plans/${fromDoc.body.plan_id}/today`).set(A(rival))).status).toBe(404);
    expect((await api().get('/developers/v1/study-plans?user=bola').set(A(rival))).body.plans).toEqual([]);
    expect((await api().delete(`/developers/v1/study-plans/${fromDoc.body.plan_id}`).set(A())).body).toEqual({ deleted: true });
  });
});

describe('which model answers', () => {
  const saved = { base: process.env.OPENAI_BASE_URL, named: process.env.DEVELOPER_API_MODEL };
  afterEach(() => {
    process.env.OPENAI_BASE_URL = saved.base;
    if (saved.named === undefined) delete process.env.DEVELOPER_API_MODEL;
    else process.env.DEVELOPER_API_MODEL = saved.named;
  });
  it('is the cheapest DeepSeek model on DeepSeek, the named one when set, else the main model', async () => {
    const { tutorModel } = await import('@/services/developerApi/config');
    delete process.env.DEVELOPER_API_MODEL;
    process.env.OPENAI_BASE_URL = 'https://api.deepseek.com/v1';
    expect(tutorModel()).toBe('deepseek-flash');
    process.env.OPENAI_BASE_URL = 'https://api.openai.com/v1';
    expect(tutorModel()).toBeUndefined();
    process.env.DEVELOPER_API_MODEL = ' some-model ';
    expect(tutorModel()).toBe('some-model');
  });
});

describe('the letter a developer gets when credits land', () => {
  it('reads as a personal note for a gift and for a payment, with the real figures', async () => {
    const { creditsLetter } = await import('@/services/developerApi/emails');
    const gift = creditsLetter({ name: 'Ada Obi', company: 'Passify', amountUsd: 10, balanceUsd: 12.5, kind: 'gift', note: 'For the launch week' });
    expect(gift.subject).toBe('Ada, I added $10.00 to your Learnrithm AI account');
    const text = gift.paragraphs.join('\n\n');
    expect(text).toContain('Hi Ada,');
    expect(text).toContain("added $10.00 in credits to Passify's Learnrithm AI account");
    expect(text).toContain('Why: For the launch week');
    expect(text).toContain('Your balance is now $12.50');
    expect(text).toContain('reply to this email');
    expect(text).toMatch(/Founder, Learnrithm AI$/);

    const paid = creditsLetter({ name: '', company: 'Passify', amountUsd: 0.07, balanceUsd: 0.07, kind: 'payment' });
    expect(paid.subject).toBe('Thank you: $0.07 in credits is ready');
    expect(paid.paragraphs.join(' ')).toContain('Your payment came through');
    expect(paid.paragraphs.join(' ')).not.toContain('on me');
    // The default ledger note is not a reason, so it is left out.
    expect(creditsLetter({ name: 'Ada', company: 'Passify', amountUsd: 5, balanceUsd: 5, kind: 'gift', note: 'Credit from Learnrithm' }).paragraphs.join(' ')).not.toContain('Why:');
  });
});

describe('explanation videos', () => {
  const env = process.env.DEVELOPER_API_VIDEOS;
  afterEach(async () => {
    process.env.DEVELOPER_API_VIDEOS = env;
    (await import('@/services/developerApi/videos')).setVideoSearcher(null);
  });

  it('finds one video per idea, builds safe links, and remembers the answer', async () => {
    const { setVideoSearcher, videosFor, videoQuery } = await import('@/services/developerApi/videos');
    process.env.DEVELOPER_API_VIDEOS = 'true';
    const asked: string[] = [];
    setVideoSearcher(async (query) => {
      asked.push(query);
      return query.includes('Nothing') ? null : { videoId: 'dQw4w9WgXcQ', title: 'Osmosis explained', channelTitle: 'Bio Class', thumbnail: 'x' };
    });
    const found = await videosFor(['Osmosis', 'Osmosis', ' Osmosis ', 'Nothing good'], { topic: 'Cell transport', level: 'WAEC' });
    expect(asked).toEqual(['Osmosis Cell transport WAEC explained', 'Nothing good Cell transport WAEC explained']);
    expect(found.get('Osmosis')).toEqual({
      id: 'dQw4w9WgXcQ',
      title: 'Osmosis explained',
      channel: 'Bio Class',
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      embed_url: 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ',
      thumbnail: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
    });
    expect(found.has('Nothing good')).toBe(false);
    await videosFor(['Osmosis'], { topic: 'Cell transport', level: 'WAEC' });
    expect(asked).toHaveLength(2); // remembered, including the "nothing"
    // The search text is plain words only, whatever the model wrote as the idea.
    expect(videoQuery('Osmosis"; rm -rf / <script>', { topic: 'Osmosis' })).toBe('Osmosis rm -rf / script explained');
  });

  it('never lets a bad id into a link, a slow search hold up a call, or a failure break it', async () => {
    const { setVideoSearcher, videosFor, videoFor, videoRef } = await import('@/services/developerApi/videos');
    process.env.DEVELOPER_API_VIDEOS = 'true';
    for (const videoId of ['', 'short', 'dQw4w9WgXcQ&autoplay=1', '../../etc/pwd', 'javascript:x']) expect(videoRef({ videoId }), videoId).toBeNull();
    setVideoSearcher(() => new Promise((resolve) => setTimeout(() => resolve({ videoId: 'dQw4w9WgXcQ' }), 400)));
    const started = Date.now();
    expect((await videosFor(['Slow one', 'Slow two', 'Slow three', 'Slow four'], {}, 120)).size).toBe(0);
    expect(Date.now() - started).toBeLessThan(350);
    setVideoSearcher(async () => {
      throw new Error('search is down');
    });
    expect(await videoFor('Anything')).toBeNull();
    expect(await videoFor('')).toBeNull();
    process.env.DEVELOPER_API_VIDEOS = 'false';
    setVideoSearcher(async () => ({ videoId: 'dQw4w9WgXcQ' }));
    expect(await videoFor('Osmosis')).toBeNull();
  });

  it('does not hold up a response for a slow search: the video is written onto the question afterwards', async () => {
    const { setVideoSearcher } = await import('@/services/developerApi/videos');
    process.env.DEVELOPER_API_VIDEOS = 'true';
    let searches = 0;
    setVideoSearcher(async () => {
      searches += 1;
      await new Promise((r) => setTimeout(r, 1500));
      return { videoId: 'dQw4w9WgXcQ', title: 'Explained' };
    });
    const started = Date.now();
    const made = (await api().post('/developers/v1/documents').set(A()).send({ user: 'vid_2', text: NOTES, num_questions: 3 })).body;
    expect(Date.now() - started).toBeLessThan(1450); // did not wait for the search
    for (const q of made.questions) expect(q.video).toBeNull();
    await new Promise((r) => setTimeout(r, 600));
    // By the time the answers are marked, it is there. One search per idea, shared by both passes.
    const marked = (await api().post('/developers/v1/attempts').set(A()).send({ user: 'vid_2', answers: made.questions.map((q: any) => ({ question_id: q.id, answer: 0 })) })).body;
    for (const r of marked.results) expect(r.video?.id).toBe('dQw4w9WgXcQ');
    expect(searches).toBe(new Set(made.questions.map((q: any) => q.concept)).size);
  });

  it('comes with questions, marked answers and exam reviews, unless the request says no', async () => {
    const { setVideoSearcher } = await import('@/services/developerApi/videos');
    process.env.DEVELOPER_API_VIDEOS = 'true';
    setVideoSearcher(async () => ({ videoId: 'dQw4w9WgXcQ', title: 'Explained', channelTitle: 'Class' }));
    const made = (await api().post('/developers/v1/documents').set(A()).send({ user: 'vid_1', text: NOTES, num_questions: 3 })).body;
    expect(made.questions.length).toBeGreaterThan(0);
    for (const q of made.questions) expect(q.video).toMatchObject({ id: 'dQw4w9WgXcQ', embed_url: 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ' });
    const marked = (await api().post('/developers/v1/attempts').set(A()).send({ user: 'vid_1', answers: made.questions.map((q: any) => ({ question_id: q.id, answer: 0 })) })).body;
    for (const r of marked.results) expect(r.video.id).toBe('dQw4w9WgXcQ');
    const exam = (await api().post('/developers/v1/exams').set(A()).send({ user: 'vid_1', document_ids: [made.document_id], duration_minutes: 5 })).body;
    // The paper itself carries no video (it would give the topic away); the review after hand-in does.
    for (const q of exam.questions) expect(q.video).toBeUndefined();
    const review = (await api().post(`/developers/v1/exams/${exam.exam_id}/submit`).set(A()).send({ answers: [] })).body.review;
    for (const r of review) expect(r.video.id).toBe('dQw4w9WgXcQ');
    const without = (await api().post('/developers/v1/documents').set(A()).send({ user: 'vid_1', text: NOTES, num_questions: 3, videos: false })).body;
    for (const q of without.questions) expect(q.video).toBeNull();
  });
});
