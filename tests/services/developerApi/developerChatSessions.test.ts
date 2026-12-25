/** Chat sessions, weak topics and suggested topics. */
import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ai = vi.hoisted(() => ({ chatCompletion: vi.fn(), streamChatCompletion: vi.fn() }));
vi.mock('@/services/openai/openaiService', () => ({ default: ai }));
vi.mock('@/services/monitoring/alerts', () => ({ sendAlert: vi.fn() }));
vi.mock('@/utils/paystackUtils', () => ({ paystackService: {} }));
vi.mock('@/config/db/prisma', () => ({ default: {}, prisma: {} }));

import { createDeveloperRouter } from '@/routes/developers';
import { TrailerFilter, splitTrailer } from '@/services/developerApi/chat';
import { resetGuards } from '@/services/developerApi/guard';
import { createMemoryStore, setDevStore } from '@/services/developerApi/store';

const ADMIN = { 'x-admin-key': 'test-jwt-secret-key' };
let app: express.Express;
let key = '';
const A = () => ({ Authorization: `Bearer ${key}` });
const chat = (body: Record<string, unknown>, k = key) => request(app).post('/developers/v1/chat').set({ Authorization: `Bearer ${k}` }).send(body);
const reply = (text: string) => ({ content: text, model: 'x', usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } });
const sentToModel = (call = 0) => ai.chatCompletion.mock.calls[call][0] as Array<{ role: string; content: string }>;

beforeEach(async () => {
  vi.clearAllMocks();
  resetGuards();
  setDevStore(createMemoryStore());
  app = express();
  app.use(createDeveloperRouter());
  key = (await request(app).post('/developers/admin/partners').set(ADMIN).send({ name: 'Passify' })).body.api_key.key;
});

describe('trailer', () => {
  it('separates the reply from the topic lines', () => {
    const out = splitTrailer('Plants make food.\nWhat gas do they take in?\n\nNEXT_TOPICS: Chloroplast structure | Light reactions | chloroplast structure | \nWEAK_TOPICS: photosynthesis');
    expect(out.reply).toBe('Plants make food.\nWhat gas do they take in?');
    expect(out.suggested).toEqual(['Chloroplast structure', 'Light reactions']);
    expect(out.weak).toEqual(['photosynthesis']);
    expect(splitTrailer('No trailer here.')).toEqual({ reply: 'No trailer here.', suggested: [], weak: [] });
    expect(splitTrailer('Hi\nNEXT_TOPICS: none').suggested).toEqual([]);
    expect(splitTrailer('Hi\nNEXT_TOPICS: Fractions\nWEAK_TOPICS: (none stated yet)').weak).toEqual([]);
    expect(splitTrailer('Hi\nWEAK_TOPICS: Not mentioned | Nothing yet | Notation | No topics').weak).toEqual(['Notation']);
  });

  it('never streams the trailer, however the tokens are split', () => {
    const raw = 'No worries. Photosynthesis has two stages.\nNext, a question:\nNEXT_TOPICS: Calvin cycle | Stomata\nWEAK_TOPICS: photosynthesis';
    for (const size of [1, 2, 3, 5, 7, 11, 200]) {
      const filter = new TrailerFilter();
      let shown = '';
      for (let i = 0; i < raw.length; i += size) shown += filter.push(raw.slice(i, i + size));
      shown += filter.flush();
      expect(shown, `chunk ${size}`).toBe('No worries. Photosynthesis has two stages.\nNext, a question:');
    }
    const plain = new TrailerFilter();
    expect(plain.push('Line one\nNEXT steps are easy') + plain.flush()).toBe('Line one\nNEXT steps are easy');
  });
});

describe('chat extras', () => {
  it('returns suggested topics and hides the trailer from the reply and the logs', async () => {
    ai.chatCompletion.mockResolvedValue(reply("Let's start with the basics.\nNEXT_TOPICS: Chloroplasts | Light-dependent reactions"));
    const res = await chat({ user_id: 'u_123', message: 'Teach me photosynthesis', level: 'JAMB' });
    expect(res.status).toBe(200);
    expect(res.body.reply).toBe("Let's start with the basics.");
    expect(res.body.suggested_topics).toEqual(['Chloroplasts', 'Light-dependent reactions']);
    expect(res.body.session_id).toBeNull();
    expect(sentToModel()[0].content).toContain('JAMB');
    const logs = await request(app).get('/developers/v1/logs').set(A());
    expect(logs.body.logs[0].output).toBe("Let's start with the basics.");
    expect(logs.body.logs[0].user_id).toBe('u_123');
  });

  it('remembers a session so later turns send one message', async () => {
    ai.chatCompletion.mockResolvedValueOnce(reply('A noun names a thing. Can you give one?\nNEXT_TOPICS: Verbs'));
    await chat({ user: 'stu_1', session_id: 'sess_abc', message: 'What is a noun?' });
    ai.chatCompletion.mockResolvedValueOnce(reply('Yes, "dog" is a noun.\nNEXT_TOPICS: Adjectives'));
    const second = await chat({ user: 'stu_1', session_id: 'sess_abc', message: 'dog' });
    expect(second.body.session_id).toBe('sess_abc');
    expect(sentToModel(1).slice(1)).toEqual([
      { role: 'user', content: 'What is a noun?' },
      { role: 'assistant', content: 'A noun names a thing. Can you give one?' },
      { role: 'user', content: 'dog' },
      // Later turns end with a reminder, so the model keeps adding its closing lines.
      { role: 'system', content: expect.stringContaining('NEXT_TOPICS:') },
    ]);
    // The first turn has no earlier replies, so it gets no reminder.
    expect(sentToModel(0).map((m: { role: string }) => m.role)).toEqual(['system', 'user']);

    const history = await request(app).get('/developers/v1/sessions/sess_abc').set(A());
    expect(history.body.user_id).toBe('stu_1');
    expect(history.body.messages.map((m: any) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(JSON.stringify(history.body)).not.toContain('NEXT_TOPICS');

    // Another student cannot use or read into this session through chat.
    const other = await chat({ user: 'stu_2', session_id: 'sess_abc', message: 'hi' });
    expect(other.status).toBe(404);
    expect(other.body.error.code).toBe('session_not_found');

    expect((await request(app).delete('/developers/v1/sessions/sess_abc').set(A())).body.deleted).toBe(true);
    expect((await request(app).get('/developers/v1/sessions/sess_abc').set(A())).status).toBe(404);
  });

  it('keeps sessions private to the partner that owns them', async () => {
    ai.chatCompletion.mockResolvedValue(reply('ok'));
    await chat({ user: 'stu_1', session_id: 'shared_id', message: 'my secret question' });
    const otherKey = (await request(app).post('/developers/admin/partners').set(ADMIN).send({ name: 'Other' })).body.api_key.key;
    expect((await request(app).get('/developers/v1/sessions/shared_id').set({ Authorization: `Bearer ${otherKey}` })).status).toBe(404);
    await chat({ user: 'stu_1', session_id: 'shared_id', message: 'hello' }, otherKey);
    expect(JSON.stringify(sentToModel(1))).not.toContain('my secret question');
  });

  it('does not save a failed turn', async () => {
    ai.chatCompletion.mockRejectedValueOnce(new Error('down'));
    expect((await chat({ user: 'stu_1', session_id: 's1', message: 'hi' })).status).toBe(502);
    expect((await request(app).get('/developers/v1/sessions/s1').set(A())).status).toBe(404);
  });

  it('tracks weak topics from the partner and from the conversation', async () => {
    ai.chatCompletion.mockResolvedValueOnce(reply('No problem, we will fix that.\nNEXT_TOPICS: Balancing equations\nWEAK_TOPICS: Stoichiometry'));
    const res = await chat({ user: 'stu_1', message: "I'm weak in stoichiometry", weak_topics: ['Photosynthesis', 'photosynthesis'] });
    expect(res.body.weak_topics).toEqual(['Photosynthesis', 'Stoichiometry']);
    expect(sentToModel()[0].content).toContain('Photosynthesis');

    ai.chatCompletion.mockResolvedValueOnce(reply('Sure.'));
    await chat({ user: 'stu_1', message: 'Next?' });
    expect(sentToModel(1)[0].content).toContain('Stoichiometry');

    const list = await request(app).get('/developers/v1/weak-topics/stu_1').set(A());
    expect(list.body.weak_topics.map((w: any) => [w.topic, w.source])).toEqual([['Photosynthesis', 'partner'], ['Stoichiometry', 'chat']]);
    expect((await request(app).get('/developers/v1/users').set(A())).body.users[0].weak_topics).toEqual(['Photosynthesis', 'Stoichiometry']);
    expect((await request(app).get('/developers/v1/users').set(A())).body.users[0].messages).toBe(2);

    const removed = await request(app).delete('/developers/v1/weak-topics/stu_1').set(A()).send({ topic: 'photosynthesis' });
    expect(removed.body.weak_topics.map((w: any) => w.topic)).toEqual(['Stoichiometry']);
    expect((await request(app).get('/developers/v1/weak-topics/nobody').set(A())).body.weak_topics).toEqual([]);
  });

  it('streams only the visible reply and reports topics at the end', async () => {
    ai.streamChatCompletion.mockImplementation(async (_m: unknown, cb: any) => {
      const raw = 'Step one.\nReady?\nNEXT_TOPICS: Step two | Step three';
      for (let i = 0; i < raw.length; i += 4) cb.onToken(raw.slice(i, i + 4));
      cb.onDone(raw, { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 });
    });
    const res = await chat({ user: 'stu_1', session_id: 's9', message: 'go', stream: true });
    const events = res.text.trim().split('\n\n').map((e) => JSON.parse(e.replace(/^data: /, '')));
    const shown = events.filter((e) => e.type === 'delta').map((e) => e.text).join('');
    expect(shown).toBe('Step one.\nReady?');
    const done = events[events.length - 1];
    expect(done).toMatchObject({ type: 'done', session_id: 's9', suggested_topics: ['Step two', 'Step three'] });
    expect((await request(app).get('/developers/v1/sessions/s9').set(A())).body.messages[1].content).toBe('Step one.\nReady?');
  });

  it('mints widget tokens under the new name and the old one', async () => {
    for (const path of ['/developers/v1/widget-tokens', '/developers/v1/sessions']) {
      const res = await request(app).post(path).set(A()).send({ user: 'stu_1' });
      expect(res.body.token, path).toMatch(/^lrn_sess_/);
    }
  });

  it('rejects bad session ids and oversized weak-topic lists', async () => {
    expect((await chat({ user: 'u', session_id: 'has spaces', message: 'hi' })).status).toBe(400);
    expect((await chat({ user: 'u', message: 'hi', weak_topics: Array.from({ length: 11 }, (_, i) => `t${i}`) })).status).toBe(400);
    expect(ai.chatCompletion).not.toHaveBeenCalled();
  });
});
