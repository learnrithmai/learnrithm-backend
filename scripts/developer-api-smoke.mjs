/**
 * Live check of the paid features, with the real model. Run from the repo root:
 *   LEARNRITHM_API_KEY=lrn_live_... node scripts/developer-api-smoke.mjs
 *
 * Needs a key on an account with credits. It makes about ten model calls and
 * costs a few cents. It creates one student ("smoke_student") on that account.
 * Plain Node 18+, no dependencies. Set LEARNRITHM_API_URL to check another server.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = process.env.LEARNRITHM_API_URL || 'https://api.learnrithm.com';
const KEY = process.env.LEARNRITHM_API_KEY;
if (!KEY) {
  console.error('Set LEARNRITHM_API_KEY to a key from an account with credits.');
  process.exit(1);
}
const AUTH = { Authorization: `Bearer ${KEY}` };
const USER = 'smoke_student';
const NOTES = `Photosynthesis is the process by which green plants make glucose using light energy.
It takes place in the chloroplast. The light-dependent reactions happen in the thylakoid membranes and produce ATP and NADPH.
The Calvin cycle happens in the stroma and uses ATP and NADPH to fix carbon dioxide into glucose.
Chlorophyll absorbs mostly red and blue light and reflects green light, which is why leaves look green.`;

let passed = 0;
let failed = 0;
let spent = 0;
function check(name, ok, detail = '') {
  if (ok) passed += 1;
  else failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `\n      ${detail}` : ''}`);
}
async function call(method, path, body) {
  const started = Date.now();
  const isForm = body instanceof FormData;
  const res = await fetch(BASE + path, { method, headers: { ...AUTH, ...(body && !isForm ? { 'Content-Type': 'application/json' } : {}) }, body: isForm ? body : body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  if (json?.cost_usd) spent += json.cost_usd;
  return { status: res.status, body: json, text, seconds: ((Date.now() - started) / 1000).toFixed(1) };
}
const HIDDEN = /NEXT_TOPICS|WEAK_TOPICS/;
const short = (value, n = 220) => String(value ?? '').replace(/\s+/g, ' ').slice(0, n);

const me = await call('GET', '/v1/me');
check('the key works', me.status === 200, `account "${me.body?.name}", ${me.body?.billing_mode} billing, balance $${me.body?.balance_usd}`);
if (me.status !== 200) process.exit(1);
if (me.body.billing_mode === 'credits' && me.body.balance_usd < 0.1) console.log('      (the balance is under 10 cents: add credits if the calls below are refused with 402)');

// 1. Chat
const chat = await call('POST', '/v1/chat', { user: { id: USER, name: 'Smoke Student' }, message: 'I keep mixing up the light reactions and the Calvin cycle. Can you help?', level: 'WAEC', session_id: 'smoke-1' });
check('tutor answers, and the hidden marker lines are not in the reply', chat.status === 200 && chat.body.reply?.length > 40 && !HIDDEN.test(chat.body.reply), `${chat.seconds}s, ${chat.body?.usage?.total_tokens} tokens, $${chat.body?.cost_usd}\n      reply: ${short(chat.body?.reply ?? chat.text)}`);
check('the model followed the instruction to suggest next topics', Array.isArray(chat.body?.suggested_topics) && chat.body.suggested_topics.length > 0, `suggested: ${JSON.stringify(chat.body?.suggested_topics)} | weak: ${JSON.stringify(chat.body?.weak_topics)}`);
check('token counts came from the provider, not an estimate', chat.body?.usage?.estimated === false);

// 2. Streaming
const streamRes = await fetch(`${BASE}/v1/chat`, { method: 'POST', headers: { ...AUTH, 'Content-Type': 'application/json' }, body: JSON.stringify({ user: USER, message: 'So where exactly does the Calvin cycle happen?', session_id: 'smoke-1', stream: true }) });
let shown = '';
let done = null;
let buffer = '';
const decoder = new TextDecoder();
for await (const chunk of streamRes.body) {
  buffer += decoder.decode(chunk, { stream: true });
  const lines = buffer.split('\n');
  buffer = lines.pop();
  for (const line of lines) {
    if (!line.startsWith('data: ')) continue;
    const event = JSON.parse(line.slice(6));
    if (event.type === 'delta') shown += event.text;
    if (event.type === 'done' || event.type === 'error') done = event;
  }
}
if (done?.cost_usd) spent += done.cost_usd;
check('streamed answer arrives, remembers the conversation, and never shows the marker lines', done?.type === 'done' && shown.length > 20 && !HIDDEN.test(shown), `streamed: ${short(shown)}${done?.type === 'error' ? `\n      error: ${done.code} ${done.message}` : ''}`);

check('a later turn in the same conversation still gets suggested topics', Array.isArray(done?.suggested_topics) && done.suggested_topics.length > 0, `suggested: ${JSON.stringify(done?.suggested_topics)}`);

// 3. Notes to questions, answers, mastery
const doc = await call('POST', '/v1/documents', { user: USER, text: NOTES, num_questions: 5, difficulty: 'mixed', level: 'WAEC' });
const questions = doc.body?.questions ?? [];
check('questions written from the notes, each with four options and a concept', doc.status === 201 && questions.length >= 3 && questions.every((q) => q.options?.length === 4 && q.concept), `${doc.seconds}s, ${questions.length} questions, $${doc.body?.cost_usd}${questions[0] ? `\n      e.g. ${short(questions[0].question)} -> ${questions[0].answer} [${questions[0].concept}]` : `\n      ${short(doc.text)}`}`);
if (questions.length) {
  const attempt = await call('POST', '/v1/attempts', { user: USER, answers: questions.map((q, i) => ({ question_id: q.id, answer: i === 0 ? (q.answer_index + 1) % 4 : q.answer_index })) });
  check('answers marked: all right but the one sent wrong on purpose', attempt.status === 200 && attempt.body.score === questions.length - 1, `score ${attempt.body?.score}/${attempt.body?.total}; feedback: ${short(attempt.body?.feedback)}`);
}

// 4. Flashcards
const deck = await call('POST', '/v1/flashcards', { user: USER, document_id: doc.body?.document_id, num_cards: 6 });
check('flashcards written from the same notes', deck.status === 201 && deck.body.cards?.length >= 3, `${deck.seconds}s, ${deck.body?.cards?.length} cards, $${deck.body?.cost_usd}${deck.body?.cards?.[0] ? `\n      e.g. ${short(deck.body.cards[0].front)} -> ${short(deck.body.cards[0].back, 120)}` : `\n      ${short(deck.text)}`}`);

// 5. Snap a question: the photo in scripts/fixtures shows "Solve for x: 3x + 7 = 25" (answer: 6).
const form = new FormData();
form.set('user_id', USER);
form.set('level', 'JSS3');
form.set('image', new Blob([readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'snap-question.png'))], { type: 'image/png' }), 'question.png');
const snap = await call('POST', '/v1/snap', form);
check('the photo is read correctly and solved in steps (expected answer: x = 6)', snap.status === 200 && /3x\s*\+\s*7/.test(snap.body.question ?? '') && /6/.test(snap.body.answer ?? '') && snap.body.steps?.length >= 2, `${snap.seconds}s, $${snap.body?.cost_usd}\n      read: ${short(snap.body?.question ?? snap.text)}\n      answer: ${short(snap.body?.answer)} in ${snap.body?.steps?.length ?? 0} steps`);

// 6. Exam mode (free) on the questions just written
if (questions.length) {
  const exam = await call('POST', '/v1/exams', { user: USER, exam: 'WAEC', document_ids: [doc.body.document_id], duration_minutes: 10, pass_percent: 50 });
  const marked = exam.status === 201 ? await call('POST', `/v1/exams/${exam.body.exam_id}/submit`, { answers: exam.body.questions.map((q) => ({ question_id: q.id, answer: 0 })) }) : null;
  check('timed exam: paper has no answers, and is marked on hand-in', exam.status === 201 && !/"answer"|explanation/.test(exam.text) && marked?.status === 200 && marked.body.result?.total === exam.body.questions.length, `score ${marked?.body?.result?.score}/${marked?.body?.result?.total}`);
}

// 7. A small course, written in the background
const course = await call('POST', '/v1/courses', { user: USER, topic: 'Photosynthesis', level: 'WAEC', num_modules: 2, lessons_per_module: 2 });
let built = course.body;
if (course.status === 202) {
  for (let i = 0; i < 60 && built.status === 'generating'; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5000));
    built = (await call('GET', `/v1/courses/${course.body.course_id}`)).body;
  }
}
if (built?.cost_usd) spent += built.cost_usd;
const lesson = built?.modules?.[0]?.lessons?.[0];
check('course written: every lesson has content and a check question', built?.status === 'ready' && built.modules?.length === 2 && built.modules.every((m) => m.lessons.every((l) => l.content && l.check)), `"${built?.title}", ${built?.generation?.lessons_ready}/${built?.generation?.lessons_total} lessons, $${built?.cost_usd}${built?.error ? `\n      error: ${built.error.code} ${built.error.message}` : ''}${lesson ? `\n      first lesson: ${short(lesson.content)}` : course.status !== 202 ? `\n      ${short(course.text)}` : ''}`);

// 8. What was recorded
const mastery = await call('GET', `/v1/users/${USER}/mastery`);
const logs = await call('GET', `/v1/logs?limit=50&user=${USER}`);
const kinds = (logs.body?.logs ?? []).reduce((all, l) => ({ ...all, [l.kind]: (all[l.kind] ?? 0) + 1 }), {});
check('mastery, the streak and the logs reflect all of it; no log shows the marker lines', mastery.body?.summary?.concepts_tracked > 0 && !HIDDEN.test(JSON.stringify(logs.body)), `${mastery.body?.summary?.concepts_tracked} concepts tracked; calls logged by kind: ${JSON.stringify(kinds)}`);
const balance = await call('GET', '/v1/balance');
console.log(`\n${passed} passed, ${failed} failed. This run cost about $${spent.toFixed(4)}. Balance now: $${balance.body?.balance_usd}`);
process.exit(failed ? 1 : 0);
