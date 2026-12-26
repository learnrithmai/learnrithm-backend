/** Streaks, assignments, notifications and the founder's welcome email. */
import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ai = vi.hoisted(() => ({ chatCompletion: vi.fn(), streamChatCompletion: vi.fn() }));
vi.mock('@/services/openai/openaiService', () => ({ default: ai }));
vi.mock('@/services/monitoring/alerts', () => ({ sendAlert: vi.fn() }));
vi.mock('@/utils/paystackUtils', () => ({ paystackService: {} }));
vi.mock('@/config/db/prisma', () => ({ default: {}, prisma: {} }));
vi.mock('@/services/fileService', () => ({ extractTextFromFile: vi.fn() }));
const mailer = vi.hoisted(() => ({ sendEmail: vi.fn(async () => ({})) }));
vi.mock('@/utils/emailUtils', () => mailer);

import { createDeveloperRouter } from '@/routes/developers';
import { resetAccountLimits } from '@/services/developerApi/accounts';
import { localDay, notificationsFor, touchStreak } from '@/services/developerApi/engagement';
import { resetGuards } from '@/services/developerApi/guard';
import { recordEvidence } from '@/services/developerApi/learning';
import { createMemoryStore, setDevStore, type DevStore } from '@/services/developerApi/store';
import { resetWebhookState, setWebhookTransport } from '@/services/developerApi/webhooks';

const ADMIN = { 'x-admin-key': 'test-jwt-secret-key' };
const DAY = 86_400_000;
const NOTES = 'Photosynthesis happens in the chloroplast. Light reactions make ATP and NADPH. The Calvin cycle fixes carbon dioxide into glucose.';
let app: express.Express;
let store: DevStore;
let key = '';
let partnerId = '';
const sent: any[] = [];
const A = (k = key) => ({ Authorization: `Bearer ${k}` });
const api = () => request(app);
const q = (question: string, concept: string) => ({ question, options: ['Chloroplast', 'Mitochondrion', 'Nucleus', 'Ribosome'], answer_index: 0, explanation: 'x', difficulty: 'medium', concept });

async function document(user = 'teacher') {
  return (await api().post('/developers/v1/documents').set(A()).send({ user, text: NOTES, num_questions: 3 })).body;
}

beforeEach(async () => {
  vi.clearAllMocks();
  resetGuards();
  resetAccountLimits();
  resetWebhookState();
  sent.length = 0;
  setWebhookTransport(async (_url, _headers, raw) => {
    sent.push(JSON.parse(raw));
    return { ok: true, httpStatus: 200, error: null };
  }, true);
  store = createMemoryStore();
  setDevStore(store);
  app = express();
  app.use(createDeveloperRouter());
  const made = (await api().post('/developers/admin/partners').set(ADMIN).send({ name: 'Passify' })).body;
  key = made.api_key.key;
  partnerId = made.partner.id;
  ai.chatCompletion.mockImplementation(async (messages: Array<{ content: string }>) =>
    /Reply with JSON only/.test(messages[0].content)
      ? { content: JSON.stringify({ topic: 'Photosynthesis', questions: [q('Where does it happen?', 'Chloroplast function'), q('What fixes carbon?', 'Calvin cycle'), q('What holds chlorophyll?', 'Chloroplast function')] }), model: 'x', usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } }
      : { content: 'An answer.\nNEXT_TOPICS: A\nWEAK_TOPICS:', model: 'x', usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } },
  );
});

describe('streaks', () => {
  it('counts days in a row, breaks after a missed day, and remembers the longest', async () => {
    const t0 = Date.parse('2026-03-02T10:00:00Z');
    for (const day of [0, 1, 2]) await touchStreak(partnerId, 's1', { now: t0 + day * DAY });
    // Several activities on one day count once.
    expect((await touchStreak(partnerId, 's1', { now: t0 + 2 * DAY + 3_600_000 }))!.current).toBe(3);
    expect((await touchStreak(partnerId, 's1', { now: t0 + 5 * DAY }))).toMatchObject({ current: 1, longest: 3, activeDays: 4 });
  });

  it('does not count one evening twice when the time zone becomes known after the first activity', async () => {
    // 23:30 UTC on the 25th is already 00:30 on the 26th in Lagos.
    const late = Date.parse('2026-12-25T23:30:00Z');
    expect(await touchStreak(partnerId, 's9', { now: late })).toMatchObject({ current: 1, lastDay: '2026-12-25', timezone: 'UTC' });
    expect(await touchStreak(partnerId, 's9', { now: late + 60_000, timezone: 'Africa/Lagos' })).toMatchObject({ current: 1, activeDays: 1, lastDay: '2026-12-26', timezone: 'Africa/Lagos' });
    // The next Lagos day still counts as the next day.
    expect(await touchStreak(partnerId, 's9', { now: late + DAY })).toMatchObject({ current: 2, activeDays: 2, lastDay: '2026-12-27' });
  });

  it('uses the student time zone to decide which day it is', async () => {
    // 23:30 UTC on 2 March is already 3 March in Lagos (UTC+1).
    const late = Date.parse('2026-03-02T23:30:00Z');
    expect(localDay(late, 'UTC')).toBe('2026-03-02');
    expect(localDay(late, 'Africa/Lagos')).toBe('2026-03-03');
    await touchStreak(partnerId, 's2', { now: late - DAY, timezone: 'Africa/Lagos' });
    expect((await touchStreak(partnerId, 's2', { now: late }))!.current).toBe(2);
    expect((await api().post('/developers/v1/users/s2/streak/check-in').set(A()).send({ timezone: 'Mars/Olympus' })).status).toBe(400);
  });

  it('grows by itself when a student chats or answers, and reports when it is at risk', async () => {
    expect((await api().get('/developers/v1/users/s3/streak').set(A())).body).toMatchObject({ current: 0, longest: 0, active_today: false, at_risk: false });
    await api().post('/developers/v1/chat').set(A()).send({ user: 's3', message: 'hi' });
    expect((await api().get('/developers/v1/users/s3/streak').set(A())).body).toMatchObject({ current: 1, active_today: true, at_risk: false });
    await api().post('/developers/v1/evidence').set(A()).send({ user: 's4', results: [{ concept: 'Fractions', correct: true }] });
    expect((await api().get('/developers/v1/users/s4/streak').set(A())).body.current).toBe(1);
    // Old results being imported do not count as studying today.
    await api().post('/developers/v1/evidence').set(A()).send({ user: 's5', results: [{ concept: 'Fractions', correct: true, at: new Date(Date.now() - 9 * DAY).toISOString() }] });
    expect((await api().get('/developers/v1/users/s5/streak').set(A())).body.current).toBe(0);
    // Active yesterday, not yet today.
    await touchStreak(partnerId, 's6', { now: Date.now() - 2 * DAY });
    await touchStreak(partnerId, 's6', { now: Date.now() - DAY });
    expect((await api().get('/developers/v1/users/s6/streak').set(A())).body).toMatchObject({ current: 2, active_today: false, at_risk: true });
    expect((await api().post('/developers/v1/users/s6/streak/check-in').set(A()).send({})).body).toMatchObject({ current: 3, active_today: true, at_risk: false });
    // Two days missed: the streak is over, the record stays.
    await touchStreak(partnerId, 's7', { now: Date.now() - 3 * DAY });
    expect((await api().get('/developers/v1/users/s7/streak').set(A())).body).toMatchObject({ current: 0, longest: 1 });
  });

  it('sends a webhook at milestones only', async () => {
    await store.colls.partners.findAndModify({ _id: partnerId }, { $set: { webhookUrl: 'https://partner.example.org/h' } });
    const { rotateWebhookSecret } = await import('@/services/developerApi/webhooks');
    await rotateWebhookSecret((await store.getPartner(partnerId))!);
    const t0 = Date.now() - 2 * DAY;
    for (const day of [0, 1, 2]) await touchStreak(partnerId, 's8', { now: t0 + day * DAY });
    await new Promise((r) => setTimeout(r, 20));
    expect(sent.filter((e) => e.type === 'streak.milestone')).toHaveLength(1);
    expect(sent[0].data).toEqual({ user_id: 's8', days: 3 });
  });
});

describe('assignments', () => {
  it('gives questions to students, scores each once, and reports the class', async () => {
    const doc = await document();
    const due = new Date(Date.now() + 2 * DAY).toISOString();
    const made = await api().post('/developers/v1/assignments').set(A()).send({ title: 'Photosynthesis homework', document_id: doc.document_id, user_ids: ['ada', 'bola', 'ada'], due_at: due });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ title: 'Photosynthesis homework', questions_total: 3, students_total: 2, submitted: 0, average_percent: null, past_due: false });
    const id = made.body.assignment_id;
    const [q1, q2] = made.body.questions;

    // Ada answers two of three: one right, one wrong, one left out.
    const ada = await api().post(`/developers/v1/assignments/${id}/submissions`).set(A()).send({ user: 'ada', answers: [{ question_id: q1.id, answer: 'A' }, { question_id: q2.id, answer: 'B' }] });
    expect(ada.body).toMatchObject({ score: 1, total: 3, percent: 33, unanswered: 1, late: false });
    expect((await api().post(`/developers/v1/assignments/${id}/submissions`).set(A()).send({ user: 'ada', answers: [{ question_id: q1.id, answer: 'A' }] })).body.error.code).toBe('already_submitted');
    expect((await api().post(`/developers/v1/assignments/${id}/submissions`).set(A()).send({ user: 'carl', answers: [{ question_id: q1.id, answer: 'A' }] })).body.error.code).toBe('not_assigned');
    // The answers fed Ada's mastery and streak.
    expect((await api().get('/developers/v1/users/ada/mastery').set(A())).body.summary.concepts_tracked).toBe(2);
    expect((await api().get('/developers/v1/users/ada/streak').set(A())).body.current).toBe(1);

    const detail = (await api().get(`/developers/v1/assignments/${id}`).set(A())).body;
    expect(detail).toMatchObject({ submitted: 1, average_percent: 33 });
    expect(detail.students).toEqual([expect.objectContaining({ user_id: 'ada', status: 'submitted', score: 1, percent: 33 }), expect.objectContaining({ user_id: 'bola', status: 'assigned', score: null })]);
    const forBola = (await api().get('/developers/v1/assignments?user=bola').set(A())).body.assignments;
    expect(forBola[0].student).toMatchObject({ status: 'assigned' });
    expect((await api().get('/developers/v1/assignments?user=carl').set(A())).body.assignments).toHaveLength(0);
  });

  it('marks late work and overdue students', async () => {
    const doc = await document();
    const made = await api().post('/developers/v1/assignments').set(A()).send({ title: 'Late', document_id: doc.document_id, user_ids: ['ada', 'bola'], due_at: new Date(Date.now() + 60_000).toISOString() });
    await store.colls.assignments.findAndModify({ _id: made.body.assignment_id }, { $set: { dueAt: Date.now() - DAY } });
    const late = await api().post(`/developers/v1/assignments/${made.body.assignment_id}/submissions`).set(A()).send({ user: 'ada', answers: [{ question_id: made.body.questions[0].id, answer: 0 }] });
    expect(late.body.late).toBe(true);
    const detail = (await api().get(`/developers/v1/assignments/${made.body.assignment_id}`).set(A())).body;
    expect(detail.past_due).toBe(true);
    expect(detail.students.map((s: { status: string }) => s.status)).toEqual(['submitted_late', 'overdue']);
  });

  it('refuses answers to questions outside the assignment, and keeps a failed submission open', async () => {
    const doc = await document();
    const other = await document('someone');
    const made = (await api().post('/developers/v1/assignments').set(A()).send({ title: 'Two only', document_id: doc.document_id, user_ids: ['ada'], num_questions: 2 })).body;
    expect(made.questions).toHaveLength(2);
    const outside = await api().post(`/developers/v1/assignments/${made.assignment_id}/submissions`).set(A()).send({ user: 'ada', answers: [{ question_id: other.questions[0].id, answer: 0 }] });
    expect(outside.body.error.code).toBe('question_not_found');
    const third = await api().post(`/developers/v1/assignments/${made.assignment_id}/submissions`).set(A()).send({ user: 'ada', answers: [{ question_id: doc.questions[2].id, answer: 0 }] });
    expect(third.status).toBe(404);
    // Neither failure used up Ada's one submission.
    expect((await api().post(`/developers/v1/assignments/${made.assignment_id}/submissions`).set(A()).send({ user: 'ada', answers: [{ question_id: made.questions[0].id, answer: 0 }] })).status).toBe(200);
  });

  it('is private to its partner, validates input and deletes with its submissions', async () => {
    const doc = await document();
    const made = (await api().post('/developers/v1/assignments').set(A()).send({ title: 'Mine', document_id: doc.document_id, user_ids: ['ada'] })).body;
    const rival = (await api().post('/developers/admin/partners').set(ADMIN).send({ name: 'Rival' })).body.api_key.key;
    expect((await api().get(`/developers/v1/assignments/${made.assignment_id}`).set(A(rival))).status).toBe(404);
    expect((await api().post(`/developers/v1/assignments/${made.assignment_id}/submissions`).set(A(rival)).send({ user: 'ada', answers: [{ question_id: made.questions[0].id, answer: 0 }] })).status).toBe(404);
    expect((await api().post('/developers/v1/assignments').set(A(rival)).send({ title: 'Steal', document_id: doc.document_id, user_ids: ['x'] })).status).toBe(404);
    expect((await api().get('/developers/v1/assignments').set(A(rival))).body.assignments).toHaveLength(0);
    for (const bad of [{ title: '', document_id: doc.document_id, user_ids: ['a'] }, { title: 'x', document_id: doc.document_id, user_ids: [] }, { title: 'x', document_id: doc.document_id, user_ids: ['a b'] }, { title: 'x', document_id: doc.document_id, user_ids: ['a'], due_at: 'tomorrow' }, { title: 'x', document_id: doc.document_id, user_ids: ['a'], partnerId: 'dp_x' }]) {
      expect((await api().post('/developers/v1/assignments').set(A()).send(bad)).status).toBe(400);
    }
    await api().post(`/developers/v1/assignments/${made.assignment_id}/submissions`).set(A()).send({ user: 'ada', answers: [{ question_id: made.questions[0].id, answer: 0 }] });
    expect((await api().delete(`/developers/v1/assignments/${made.assignment_id}`).set(A())).body).toEqual({ deleted: true });
    expect(await store.colls.assignmentSubmissions.find({})).toHaveLength(0);
  });
});

describe('notifications', () => {
  it('is empty for a student with nothing to be told', async () => {
    expect((await api().get('/developers/v1/users/nobody/notifications').set(A())).body).toEqual({ user_id: 'nobody', notifications: [] });
  });

  it('lists what matters now, most urgent first, with ids that stay the same', async () => {
    const now = Date.now();
    // A streak about to end, a concept learned 40 days ago, and a concept being failed.
    await touchStreak(partnerId, 'ada', { now: now - 2 * DAY });
    await touchStreak(partnerId, 'ada', { now: now - DAY });
    await recordEvidence(partnerId, 'ada', [0, 1, 2].map((d) => ({ concept: 'Osmosis', correct: true, choices: 4, at: now - (42 - d) * DAY, source: 'partner' as const })), now - 40 * DAY);
    await recordEvidence(partnerId, 'ada', [1, 2, 3].map((h) => ({ concept: 'Calvin cycle', correct: false, choices: 4, at: now - DAY - h * 3_600_000, source: 'partner' as const })), now - DAY);
    const doc = await document();
    const soon = (await api().post('/developers/v1/assignments').set(A()).send({ title: 'Due soon', document_id: doc.document_id, user_ids: ['ada'], due_at: new Date(now + 5 * 3_600_000).toISOString() })).body;
    const overdue = (await api().post('/developers/v1/assignments').set(A()).send({ title: 'Missed', document_id: doc.document_id, user_ids: ['ada'], due_at: new Date(now + 60_000).toISOString() })).body;
    await store.colls.assignments.findAndModify({ _id: overdue.assignment_id }, { $set: { dueAt: now - DAY } });
    await api().post('/developers/v1/assignments').set(A()).send({ title: 'Far off', document_id: doc.document_id, user_ids: ['ada'], due_at: new Date(now + 9 * DAY).toISOString() });

    const res = (await api().get('/developers/v1/users/ada/notifications').set(A())).body.notifications;
    const types = res.map((n: { type: string }) => n.type);
    expect(types.slice(0, 3).sort()).toEqual(['assignment_due', 'assignment_overdue', 'streak_at_risk']);
    expect(types).toContain('review_due');
    expect(types).toContain('struggling');
    expect(res.filter((n: { type: string }) => n.type.startsWith('assignment'))).toHaveLength(2);
    expect(res.find((n: { type: string }) => n.type === 'assignment_due')).toMatchObject({ id: `assignment_due:${soon.assignment_id}`, priority: 'high', body: expect.stringContaining('due in 5 hours') });
    expect(res.find((n: { type: string }) => n.type === 'streak_at_risk').title).toBe('Keep your 2-day streak');
    expect(res.find((n: { type: string }) => n.type === 'review_due').body).toContain('Osmosis');
    expect(res.find((n: { type: string }) => n.type === 'struggling').data.concepts).toEqual(['Calvin cycle']);
    expect((await notificationsFor(partnerId, 'ada')).map((n) => n.id)).toEqual(res.map((n: { id: string }) => n.id));

    // Once she studies and hands in, those go away.
    await api().post(`/developers/v1/assignments/${soon.assignment_id}/submissions`).set(A()).send({ user: 'ada', answers: [{ question_id: soon.questions[0].id, answer: 0 }] });
    const after = (await api().get('/developers/v1/users/ada/notifications').set(A())).body.notifications.map((n: { type: string }) => n.type);
    expect(after).not.toContain('assignment_due');
    expect(after).not.toContain('streak_at_risk');
  });

  it('gives every student with something to hear in one call, and nothing about another partner', async () => {
    await api().post('/developers/v1/chat').set(A()).send({ user: { id: 'quiet', name: 'Quiet One' }, message: 'hi' });
    await api().post('/developers/v1/chat').set(A()).send({ user: { id: 'ada', name: 'Ada' }, message: 'hi' });
    await store.colls.streaks.findAndModify({ _id: `${partnerId}:ada` }, { $set: { lastDay: localDay(Date.now() - DAY, 'UTC'), current: 4 } });
    const all = (await api().get('/developers/v1/notifications').set(A())).body;
    expect(all.students_checked).toBe(2);
    expect(all.students).toEqual([expect.objectContaining({ user_id: 'ada', name: 'Ada', notifications: [expect.objectContaining({ type: 'streak_at_risk' })] })]);
    const rival = (await api().post('/developers/admin/partners').set(ADMIN).send({ name: 'Rival' })).body.api_key.key;
    expect((await api().get('/developers/v1/notifications').set(A(rival))).body.students).toEqual([]);
    expect((await api().get('/developers/v1/users/ada/notifications').set(A(rival))).body.notifications).toEqual([]);
    expect((await api().get('/developers/v1/users/ada/streak').set(A(rival))).body.current).toBe(0);
  });
});

describe('welcome email from the founder', () => {
  const DASH = 'https://developers.learnrithm.com';
  const post = (path: string, body: unknown, token?: string) => {
    const r = api().post(`/developers/dashboard${path}`).set('cf-connecting-ip', '203.0.113.9').set('Origin', DASH);
    return (token ? r.set('Authorization', `Bearer ${token}`) : r).send(body as object);
  };
  const mails = () => mailer.sendEmail.mock.calls.map((c) => (c as unknown as [{ to: string; subject: string; text: string; html: string; from?: string; replyTo?: string }])[0]);
  const tokenIn = (text: string, kind: string) => new RegExp(`[?]${kind}=([\\w-]+)`).exec(text)![1];

  it('goes out once, when the email is confirmed, as a personal note with the booking link', async () => {
    await post('/signup', { email: 'ada@brightpath.test', password: 'correct horse battery', name: 'Ada Lovelace', company: 'BrightPath <b>Ltd</b>', country: 'NG' });
    await vi.waitFor(() => expect(mails()).toHaveLength(1));
    expect(mails()[0].subject).toMatch(/Confirm your email/);
    // Nothing from the founder until the address is proven.
    expect(mails().some((m) => /Welcome/.test(m.subject))).toBe(false);

    await post('/verify-email', { token: tokenIn(mails()[0].text, 'verify') });
    await vi.waitFor(() => expect(mails()).toHaveLength(2));
    const welcome = mails()[1];
    expect(welcome).toMatchObject({ to: 'ada@brightpath.test', subject: 'Welcome to Learnrithm AI, Ada', from: 'Peter Okafor <developer@learnrithm.com>', replyTo: 'peter@learnrithm.com' });
    expect(welcome.text).toContain("I'm Peter, the founder of Learnrithm AI");
    expect(welcome.text).toContain('https://meetings.learnrithm.com/developers');
    expect(welcome.text).toContain('weekdays between 9 and 11pm West Africa Time');
    expect(welcome.text).toContain('https://developers.learnrithm.com/docs');
    expect(welcome.text).toContain('Peter Okafor\nFounder, Learnrithm AI');
    // A company name is text, never markup.
    expect(welcome.html).toContain('BrightPath &lt;b&gt;Ltd&lt;/b&gt;');
    expect(welcome.html).toContain('<a href="https://meetings.learnrithm.com/developers"');

    // Resetting the password later does not send it again.
    await post('/password/forgot', { email: 'ada@brightpath.test' });
    await vi.waitFor(() => expect(mails()).toHaveLength(3));
    await post('/password/reset', { token: tokenIn(mails()[2].text, 'reset'), password: 'a brand new password' });
    await new Promise((r) => setTimeout(r, 20));
    expect(mails().filter((m) => /Welcome/.test(m.subject))).toHaveLength(1);
  });
});
