/** Notes → questions → attempts → mastery, and evidence from a partner's own tests. */
import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ai = vi.hoisted(() => ({ chatCompletion: vi.fn(), streamChatCompletion: vi.fn() }));
vi.mock('@/services/openai/openaiService', () => ({ default: ai }));
vi.mock('@/services/monitoring/alerts', () => ({ sendAlert: vi.fn() }));
vi.mock('@/utils/paystackUtils', () => ({ paystackService: {} }));
vi.mock('@/config/db/prisma', () => ({ default: {}, prisma: {} }));
const files = vi.hoisted(() => ({ extractTextFromFile: vi.fn() }));
vi.mock('@/services/fileService', () => files);

import { createDeveloperRouter } from '@/routes/developers';
import { resetGuards } from '@/services/developerApi/guard';
import { conceptKey, recordEvidence, studentMastery } from '@/services/developerApi/learning';
import { parseQuestions, resolveAnswer } from '@/services/developerApi/questions';
import { createMemoryStore, setDevStore, type DevStore } from '@/services/developerApi/store';

const ADMIN = { 'x-admin-key': 'test-jwt-secret-key' };
const NOTES = 'Photosynthesis happens in the chloroplast. Light reactions make ATP and NADPH. The Calvin cycle fixes carbon dioxide into glucose.';
let app: express.Express;
let store: DevStore;
let key = '';
const A = (k = key) => ({ Authorization: `Bearer ${k}` });
const q = (question: string, answer_index: number, concept: string, difficulty = 'medium') => ({ question, options: ['Chloroplast', 'Mitochondrion', 'Nucleus', 'Ribosome'], answer_index, explanation: `Because of ${concept}.`, difficulty, concept });
const quiz = (questions: unknown[]) => ({ content: JSON.stringify({ topic: 'Photosynthesis basics', questions }), model: 'x', usage: { prompt_tokens: 800, completion_tokens: 600, total_tokens: 1400 } });

beforeEach(async () => {
  vi.clearAllMocks();
  resetGuards();
  store = createMemoryStore();
  setDevStore(store);
  app = express();
  app.use(createDeveloperRouter());
  key = (await request(app).post('/developers/admin/partners').set(ADMIN).send({ name: 'Passify' })).body.api_key.key;
  ai.chatCompletion.mockResolvedValue(quiz([q('Where does photosynthesis happen?', 0, 'Chloroplast function'), q('What does the Calvin cycle fix?', 1, 'Calvin cycle'), q('Which organelle holds chlorophyll?', 0, 'Chloroplast function', 'easy')]));
});

describe('helpers', () => {
  it('reads answers given as an index, a letter or the option text', () => {
    const options = ['Chloroplast', 'Mitochondrion', 'Nucleus', 'Ribosome'];
    expect(resolveAnswer(options, 1)).toBe(1);
    expect(resolveAnswer(options, 'B')).toBe(1);
    expect(resolveAnswer(options, 'c)')).toBe(2);
    expect(resolveAnswer(options, ' nucleus. ')).toBe(2);
    expect(resolveAnswer(options, 'Golgi')).toBe(-1);
    expect(resolveAnswer(options, 9)).toBe(-1);
  });

  it('drops malformed questions from the model instead of failing', () => {
    const out = parseQuestions(JSON.stringify({ topic: 'T', questions: [q('A valid question?', 2, 'C1'), { question: 'Too few options?', options: ['a', 'b'], answer_index: 0 }, { ...q('Bad index question?', 7, 'C2') }, { ...q('Duplicate options here?', 0, 'C3'), options: ['x', 'x', 'y', 'z'] }, q('A valid question?', 1, 'dup')] }), 'fallback', 'mixed');
    expect(out.questions).toHaveLength(1);
    expect(out.questions[0]).toMatchObject({ answerIndex: 2, concept: 'C1' });
    expect(parseQuestions('not json', 'fallback', 'easy')).toEqual({ topic: 'fallback', questions: [] });
  });

  it('keys concepts consistently, including non-Latin names', () => {
    expect(conceptKey(' Photosynthesis ')).toBe(conceptKey('photosynthesis'));
    expect(conceptKey("Newton's 2nd Law")).toBe('newtons-2nd-law');
    expect(conceptKey('光合作用')).not.toBe(conceptKey('細胞呼吸'));
    expect(conceptKey('光合作用')).toMatch(/^c-[0-9a-f]{16}$/);
  });
});

describe('notes to questions', () => {
  it('turns pasted notes into concept-tagged questions and bills the tokens', async () => {
    const res = await request(app).post('/developers/v1/documents').set(A()).send({ user_id: 'u_123', text: NOTES, num_questions: 3, difficulty: 'mixed', level: 'JAMB' });
    expect(res.status).toBe(201);
    expect(res.body.document_id).toMatch(/^doc_/);
    expect(res.body.topic).toBe('Photosynthesis basics');
    expect(res.body.extracted_text_preview).toContain('chloroplast');
    expect(res.body.questions).toHaveLength(3);
    expect(res.body.questions[0]).toMatchObject({ type: 'mcq', answer: 'Chloroplast', answer_index: 0, concept: 'Chloroplast function' });
    expect(res.body.usage.total_tokens).toBe(1400);
    const prompt = ai.chatCompletion.mock.calls[0][0][1].content as string;
    expect(prompt).toContain('JAMB');
    expect(prompt).toContain('Calvin cycle fixes');

    const list = await request(app).get('/developers/v1/questions').query({ document_id: res.body.document_id }).set(A());
    expect(list.body.questions.map((x: any) => x.id)).toEqual(res.body.questions.map((x: any) => x.id));
    const log = (await request(app).get('/developers/v1/logs').set(A())).body.logs[0];
    expect(log).toMatchObject({ kind: 'questions', user_id: 'u_123', total_tokens: 1400 });
  });

  it('reads an uploaded file through the extractor and never stores the file', async () => {
    files.extractTextFromFile.mockResolvedValue({ content: NOTES, truncated: false });
    const res = await request(app).post('/developers/v1/upload').set(A()).field('user_id', 'u_1').field('num_questions', '2').attach('file', Buffer.from('%PDF-fake-bytes'), { filename: 'bio notes.pdf', contentType: 'application/octet-stream' });
    expect(res.status).toBe(201);
    expect(res.body.filename).toBe('bio notes.pdf');
    expect(files.extractTextFromFile.mock.calls[0][2]).toBe('application/pdf');
    expect(JSON.stringify([...(store as any).c.documents.docs.values()])).not.toContain('%PDF-fake-bytes');

    const bad = await request(app).post('/developers/v1/upload').set(A()).field('user', 'u_1').attach('file', Buffer.from('MZ'), 'virus.exe');
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('invalid_file');
    files.extractTextFromFile.mockRejectedValueOnce(new Error('No readable content found in document'));
    const scanned = await request(app).post('/developers/v1/upload').set(A()).field('user', 'u_1').attach('file', Buffer.from('x'), 'scan.pdf');
    expect(scanned.body.error.message).toContain('Scanned');
  });

  it('needs auth before any upload is read, and keeps documents private to the partner', async () => {
    const anon = await request(app).post('/developers/v1/upload').attach('file', Buffer.from('x'), 'a.txt');
    expect(anon.status).toBe(401);
    expect(files.extractTextFromFile).not.toHaveBeenCalled();
    const doc = (await request(app).post('/developers/v1/documents').set(A()).send({ user: 'u_1', text: NOTES })).body;
    const other = (await request(app).post('/developers/admin/partners').set(ADMIN).send({ name: 'Other' })).body.api_key.key;
    expect((await request(app).get('/developers/v1/questions').query({ document_id: doc.document_id }).set(A(other))).status).toBe(404);
    expect((await request(app).get(`/developers/v1/documents/${doc.document_id}`).set(A(other))).status).toBe(404);
    const steal = await request(app).post('/developers/v1/attempts').set(A(other)).send({ user: 'u_1', answers: [{ question_id: doc.questions[0].id, answer: 0 }] });
    expect(steal.status).toBe(404);
  });

  it('reports an upstream failure cleanly and logs it', async () => {
    ai.chatCompletion.mockRejectedValueOnce(new Error('timeout'));
    const res = await request(app).post('/developers/v1/documents').set(A()).send({ user: 'u_1', text: NOTES });
    expect(res.status).toBe(502);
    expect((await request(app).get('/developers/v1/logs').set(A())).body.logs[0]).toMatchObject({ kind: 'questions', status: 'error' });
  });
});

describe('attempts and mastery', () => {
  it('scores answers, explains them and updates mastery per concept', async () => {
    const doc = (await request(app).post('/developers/v1/documents').set(A()).send({ user: 'u_1', text: NOTES })).body;
    const [q1, q2, q3] = doc.questions;
    const res = await request(app).post('/developers/v1/attempt').set(A()).send({ user_id: 'u_1', answers: [{ question_id: q1.id, answer: 'A' }, { question_id: q2.id, answer: 'Nucleus' }, { question_id: q3.id, answer: 0 }] });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ score: 2, total: 3, percent: 67 });
    expect(res.body.results[1]).toMatchObject({ correct: false, your_answer: 'Nucleus', correct_answer: 'Mitochondrion', concept: 'Calvin cycle' });
    expect(res.body.feedback).toContain('Calvin cycle');
    const byConcept = Object.fromEntries(res.body.concepts.map((c: any) => [c.concept, c]));
    expect(byConcept['Chloroplast function'].attempts).toBe(2);
    // Two right answers in one sitting: learned, but capped until it is repeated on other days.
    expect(byConcept['Chloroplast function'].learned).toBeGreaterThan(0.8);
    expect(byConcept['Chloroplast function'].mastery).toBeCloseTo(0.6, 2);
    expect(byConcept['Calvin cycle'].learned).toBeLessThan(0.2);

    const mastery = await request(app).get('/developers/v1/users/u_1/mastery').set(A());
    expect(mastery.body.summary).toMatchObject({ concepts_tracked: 2, answers: 3, accuracy_percent: 67, learning_state: 'learning' });
    expect(mastery.body.concepts[0]).toMatchObject({ concept: 'Calvin cycle', status: 'struggling', spaced_days: 0 });
    expect(mastery.body.concepts[1]).toMatchObject({ concept: 'Chloroplast function', status: 'learning', spaced_days: 1, review_due: false });
    expect(mastery.body.next_step).toMatchObject({ concept: 'Calvin cycle', action: 'reteach', difficulty: 'easy' });
  });

  it('makes a repeatedly missed concept a weak topic that Kito then teaches, and clears it once mastered', async () => {
    const miss = { concept: 'Calvin cycle', correct: false };
    await request(app).post('/developers/v1/evidence').set(A()).send({ user: { id: 'u_1', name: 'Ada', email: 'ada@x.test' }, results: [miss, miss] });
    expect((await request(app).get('/developers/v1/weak-topics/u_1').set(A())).body.weak_topics).toMatchObject([{ topic: 'Calvin cycle', source: 'quiz' }]);
    ai.chatCompletion.mockResolvedValueOnce({ content: 'Sure.', model: 'x' });
    await request(app).post('/developers/v1/chat').set(A()).send({ user: 'u_1', message: 'help me' });
    expect(ai.chatCompletion.mock.calls[0][0][0].content).toContain('Calvin cycle');

    const hit = { concept: 'calvin cycle', correct: true, difficulty: 'hard' };
    await request(app).post('/developers/v1/evidence').set(A()).send({ user: 'u_1', results: Array(8).fill(hit) });
    expect((await request(app).get('/developers/v1/weak-topics/u_1').set(A())).body.weak_topics).toEqual([]);
    const user = (await request(app).get('/developers/v1/users').set(A())).body.users[0];
    expect(user).toMatchObject({ id: 'u_1', name: 'Ada', messages: 1 });
  });

  it('lets knowledge fade, flags it for review, and needs three separate days for mastered', async () => {
    const day = 86_400_000;
    const ok = (daysAgo: number) => ({ concept: 'Fractions', correct: true, source: 'partner' as const, at: Date.now() - daysAgo * day });
    await recordEvidence('dp_x', 'u_old', [ok(40), ok(40), ok(40)]);
    await recordEvidence('dp_x', 'u_new', [ok(0), ok(0), ok(0)]);
    await recordEvidence('dp_x', 'u_spaced', [ok(9), ok(5), ok(0)]);
    const old = await studentMastery('dp_x', 'u_old');
    const fresh = await studentMastery('dp_x', 'u_new');
    const spaced = await studentMastery('dp_x', 'u_spaced');
    expect(fresh.concepts[0]).toMatchObject({ status: 'learning', spaced_days: 1, review_due: false });
    expect(fresh.concepts[0].mastery).toBeCloseTo(0.6, 2);
    expect(old.concepts[0].retention).toBeLessThan(0.5);
    expect(old.concepts[0]).toMatchObject({ status: 'learning', review_due: true });
    expect(old.review_due).toEqual(['Fractions']);
    expect(old.next_step).toMatchObject({ concept: 'Fractions', action: 'review' });
    expect(spaced.concepts[0]).toMatchObject({ status: 'mastered', spaced_days: 3 });
    expect(spaced.strengths).toEqual(['Fractions']);
    expect(fresh.next_step).toMatchObject({ action: 'practise_again_later' });
  });

  it('shows the partner where the whole class is weakest', async () => {
    const send = (user: string, results: unknown[]) => request(app).post('/developers/v1/evidence').set(A()).send({ user, results });
    const wrong = (concept: string) => ({ concept, correct: false });
    const right = (concept: string) => ({ concept, correct: true });
    await send('s1', [wrong('Stoichiometry'), wrong('Stoichiometry'), right('Bonding'), right('Bonding')]);
    await send('s2', [wrong('Stoichiometry'), wrong('Stoichiometry'), right('Bonding')]);
    await send('s3', [right('Stoichiometry'), right('Bonding')]);
    const res = await request(app).get('/developers/v1/insights').set(A());
    expect(res.body).toMatchObject({ students_tracked: 3, concepts_tracked: 2 });
    expect(res.body.hardest_concepts[0]).toMatchObject({ concept: 'Stoichiometry', students: 3, struggling_students: 2 });
    expect(res.body.strongest_concepts[0].concept).toBe('Bonding');
    expect(res.body.students_needing_help.map((s: any) => s.user_id).sort()).toEqual(['s1', 's2']);
    const other = (await request(app).post('/developers/admin/partners').set(ADMIN).send({ name: 'Other' })).body.api_key.key;
    expect((await request(app).get('/developers/v1/insights').set(A(other))).body.students_tracked).toBe(0);
    expect((await request(app).get('/developers/v1/users/s1/mastery').set(A(other))).body.summary.concepts_tracked).toBe(0);
  });

  it('validates evidence', async () => {
    expect((await request(app).post('/developers/v1/evidence').set(A()).send({ user: 'u', results: [{ concept: 'X' }] })).status).toBe(400);
    expect((await request(app).post('/developers/v1/evidence').set(A()).send({ user: 'u', results: [{ concept: 'X', score: 2 }] })).status).toBe(400);
    const partial = await request(app).post('/developers/v1/evidence').set(A()).send({ user: 'u', results: [{ concept: 'Essay structure', score: 0.6, difficulty: 'hard', choices: 4 }] });
    expect(partial.body.concepts[0]).toMatchObject({ concept: 'Essay structure', attempts: 1 });
    expect(partial.body.concepts[0].next_review_at).toMatch(/^20/);
  });
});

describe('where the right answer sits', () => {
  it('is spread across all four positions, and still points at the same option', async () => {
    const { mixOptions } = await import('@/services/developerApi/questions');
    const options = ['Stroma', 'Thylakoid', 'Nucleus', 'Cytoplasm'];
    const seen = [0, 0, 0, 0];
    for (let i = 0; i < 400; i++) {
      const mixed = mixOptions(options, 1, () => Math.random());
      expect(mixed.options[mixed.answerIndex]).toBe('Thylakoid');
      expect([...mixed.options].sort()).toEqual([...options].sort());
      seen[mixed.answerIndex] += 1;
    }
    // The model writes the answer second almost every time; after mixing no position gets it most of the time.
    for (const count of seen) expect(count).toBeGreaterThan(50);
  });

  it('leaves options alone when they refer to each other by position', async () => {
    const { mixOptions } = await import('@/services/developerApi/questions');
    for (const last of ['All of the above', 'None of the above', 'Both A and C', 'A and B', 'Neither A nor B is correct', 'Same as option B']) {
      const options = ['Light', 'Water', 'Carbon dioxide', last];
      expect(mixOptions(options, 3, () => 0)).toEqual({ options, answerIndex: 3 });
    }
    expect(mixOptions(['Above the leaf', 'Both sides', 'None', 'All cells'], 0, () => 0).options).not.toEqual(['Above the leaf', 'Both sides', 'None', 'All cells']);
  });
});
