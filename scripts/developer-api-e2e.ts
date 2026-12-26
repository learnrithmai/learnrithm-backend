/**
 * End-to-end check of the developer API. Run from the repo root:
 *   npx tsx scripts/developer-api-e2e.ts
 * Real server.ts, real MongoDB (throwaway), real multipart upload,
 * real openaiService talking to a local stand-in for the model provider.
 */
import http from 'node:http';
import { spawn } from 'node:child_process';
import { MongoMemoryReplSet } from 'mongodb-memory-server';

const NOTES = `Photosynthesis is the process by which green plants make glucose using light energy.
It takes place in the chloroplast. The light-dependent reactions happen in the thylakoid membranes and produce ATP and NADPH.
The Calvin cycle happens in the stroma and uses ATP and NADPH to fix carbon dioxide into glucose.
Chlorophyll absorbs mostly red and blue light and reflects green light.`;
const QUIZ = { topic: 'Photosynthesis', questions: [
  { question: 'Where does the Calvin cycle take place?', options: ['Stroma', 'Thylakoid membrane', 'Nucleus', 'Cell wall'], answer_index: 0, explanation: 'The Calvin cycle runs in the stroma.', difficulty: 'medium', concept: 'Calvin cycle' },
  { question: 'What do the light-dependent reactions produce?', options: ['Glucose', 'ATP and NADPH', 'Carbon dioxide', 'Chlorophyll'], answer_index: 'B', explanation: 'They make ATP and NADPH.', difficulty: 'medium', concept: 'Light-dependent reactions' },
  { question: 'Which light does chlorophyll reflect?', options: ['Red', 'Blue', 'Green', 'Violet'], answer_index: 2, explanation: 'It reflects green, which is why leaves look green.', difficulty: 'easy', concept: 'Chlorophyll' },
  { question: 'What does the Calvin cycle fix into glucose?', options: ['Oxygen', 'Water', 'Nitrogen', 'Carbon dioxide'], answer_index: 3, explanation: 'It fixes carbon dioxide.', difficulty: 'hard', concept: 'Calvin cycle' },
] };
const CARDS = { title: 'Deck', cards: [{ front: 'Where does photosynthesis happen?', back: 'In the chloroplast.', concept: 'Chloroplast function' }, { front: 'What fixes carbon dioxide?', back: 'The Calvin cycle.', concept: 'Calvin cycle' }] };
const SNAP = { readable: true, question: 'Solve 2x + 6 = 14', subject: 'Mathematics', concept: 'Linear equations', steps: ['Subtract 6: 2x = 8.', 'Divide by 2: x = 4.'], answer: 'x = 4' };
const OUTLINE = { title: 'Photosynthesis from scratch', description: 'Light to sugar, step by step.', modules: [1, 2].map((m) => ({ title: `Module ${m}`, lessons: [1, 2].map((l) => ({ title: `Lesson ${m}.${l}`, concept: `Course idea ${m}.${l}` })) })) };
const LESSONS = { lessons: [1, 2].map((n) => ({ content: `Plants catch light with chlorophyll and store the energy as sugar. Part ${n}. `.repeat(4), key_points: ['Light is the energy source', 'Sugar stores the energy', 'It happens in the chloroplast'], check: { question: `Where is light caught? (${n})`, options: ['Chlorophyll', 'Root hair', 'Bark', 'Pollen'], answer_index: 0, explanation: 'Chlorophyll absorbs the light.' } })) };
const CHAT = "No problem. The Calvin cycle is the part that builds sugar.\nFirst: where in the chloroplast do you think it happens?\nNEXT_TOPICS: Stroma | Carbon fixation | ATP and NADPH\nWEAK_TOPICS: Calvin cycle";
const seen: any[] = [];

function fakeModel(): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      seen.push(body);
      const wantsJson = body.response_format?.type === 'json_object' || /Reply with JSON only/.test(body.messages?.[0]?.content ?? '');
      const system = body.messages?.[0]?.content ?? '';
      const text = /You write flashcards/.test(system) ? JSON.stringify(CARDS) : /sent a photo/.test(system) ? JSON.stringify(SNAP) : /You plan a short course/.test(system) ? JSON.stringify(OUTLINE) : /Write the lessons of one module/.test(system) ? JSON.stringify(LESSONS) : wantsJson ? JSON.stringify(QUIZ) : CHAT;
      const usage = { prompt_tokens: 420, completion_tokens: 180, total_tokens: 600 };
      if (body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        for (let i = 0; i < text.length; i += 9) res.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: text.slice(i, i + 9) } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', choices: [], usage })}\n\n`);
        res.end('data: [DONE]\n\n');
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'c', object: 'chat.completion', model: 'fake', choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage }));
      }
    });
  });
  return new Promise((r) => server.listen(4801, () => r(server)));
}

let pass = 0, fail = 0;
function check(name: string, ok: boolean, detail = '') { if (ok) pass++; else fail++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -> ' + detail : ''}`); }

async function main() {
  const model = await fakeModel();
  const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const env = { ...process.env, DATABASE_URL: mongo.getUri('e2e'), NODE_ENV: 'development', POLAR_API_KEY: 'polar_dummy', PORT: '4800', JWT_SECRET: 'e2e-secret-0123456789abcdef', ADMIN_API_KEY: 'e2e-admin-key-0123456789', ALLOWED_ORIGINS: 'https://app.learnrithm.com', OPENAI_API_KEY: 'sk-fake', OPENAI_BASE_URL: 'http://127.0.0.1:4801/v1', OPENAI_MODEL: 'fake-model', DEVELOPER_API_SHUFFLE_OPTIONS: 'false', DEVELOPER_API_VIDEOS: 'false' };
  const child = spawn('npx', ['tsx', 'src/server.ts'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; child.stdout.on('data', (d) => (log += d)); child.stderr.on('data', (d) => (log += d));
  const B = 'http://127.0.0.1:4800/developers';
  let up = false;
  for (let i = 0; i < 90 && !up; i++) { await new Promise((r) => setTimeout(r, 1000)); try { up = (await fetch('http://127.0.0.1:4800/api/v2/health')).ok; } catch {} }
  if (!up) { console.log('SERVER NOT UP\n' + log.slice(-1500)); child.kill(); await mongo.stop(); process.exit(1); }
  const call = async (method: string, path: string, body?: any, headers: Record<string, string> = {}) => {
    const r = await fetch(B + path, { method, headers: { ...(body && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined });
    const t = await r.text(); let j: any = t; try { j = JSON.parse(t); } catch {} return { s: r.status, b: j, t };
  };
  const created = await call('POST', '/admin/partners', { name: 'Passify', country: 'NG' }, { 'x-admin-key': env.ADMIN_API_KEY });
  const K = { Authorization: 'Bearer ' + created.b.api_key.key };
  const U = 'u_123';
  const day = 86_400_000;

  console.log('\n-- 1. Chat: teach a weak topic, remember the session --');
  const c1 = await call('POST', '/v1/chat', { user_id: U, session_id: 'sess_abc', level: 'JAMB', message: "I'm weak in the Calvin cycle, teach me" }, K);
  check('chat replies without the hidden marker lines', c1.s === 200 && !/NEXT_TOPICS|WEAK_TOPICS/.test(c1.b.reply), c1.b.reply?.slice(0, 60));
  check('suggested next topics returned', JSON.stringify(c1.b.suggested_topics) === JSON.stringify(['Stroma', 'Carbon fixation', 'ATP and NADPH']));
  check('weak topic picked up from what the student said', c1.b.weak_topics?.includes('Calvin cycle'));
  check('the model was told the exam level', /JAMB/.test(seen[0].messages[0].content));
  await call('POST', '/v1/chat', { user_id: U, session_id: 'sess_abc', message: 'In the stroma?' }, K);
  check('second turn sent the saved history and the remembered weak topic', seen[1].messages.length === 5 && seen[1].messages[4].role === 'system' && /Calvin cycle/.test(seen[1].messages[0].content), `messages sent: ${seen[1].messages.length}`);
  const hist = await call('GET', '/v1/sessions/sess_abc', undefined, K);
  check('session history has 4 messages, none with markers', hist.b.messages?.length === 4 && !/NEXT_TOPICS/.test(hist.t));
  const sres = await fetch(B + '/v1/chat', { method: 'POST', headers: { ...K, 'Content-Type': 'application/json' }, body: JSON.stringify({ user_id: U, message: 'again', stream: true }) });
  const stext = await sres.text();
  const shown = stext.split('\n\n').filter((l) => l.includes('"delta"')).map((l) => JSON.parse(l.slice(6)).text).join('');
  check('streamed reply never shows the marker lines, and real token usage arrives', !/NEXT_TOPICS|WEAK_TOPICS/.test(shown) && shown.endsWith('happens?') && /"total_tokens":600/.test(stext), JSON.stringify(shown.slice(-40)));

  console.log('\n-- 2. Upload notes (real multipart file) -> questions --');
  const form = new FormData();
  form.append('user_id', U); form.append('num_questions', '4'); form.append('difficulty', 'mixed'); form.append('level', 'JAMB');
  form.append('file', new Blob([NOTES], { type: 'application/octet-stream' }), 'photosynthesis notes.md');
  const up1 = await call('POST', '/v1/upload', form, K);
  check('upload accepted and text extracted', up1.s === 201 && /chloroplast/.test(up1.b.extracted_text_preview ?? ''), `status ${up1.s} ${JSON.stringify(up1.b.error ?? '')}`);
  check('4 questions, each tagged with a concept', up1.b.questions?.length === 4 && up1.b.questions.every((x: any) => x.concept && x.options.length === 4));
  check('letter answer from the model resolved to the right option', up1.b.questions?.[1]?.answer === 'ATP and NADPH');
  const quizCall = seen.find((b) => /Reply with JSON only/.test(b.messages[0].content));
  check('the model saw the notes, the level and the student\'s weak topic', /thylakoid/.test(quizCall.messages[1].content) && /JAMB/.test(quizCall.messages[1].content) && /Calvin cycle/.test(quizCall.messages[1].content));
  const big = new FormData(); big.append('user_id', U); big.append('file', new Blob([NOTES.repeat(40000)], { type: 'text/plain' }), 'big.txt');
  const up2 = await call('POST', '/v1/upload', big, K);
  check('a large file (about 14 MB) is accepted, no size cap of ours', up2.s === 201, `status ${up2.s}, truncated=${up2.b.truncated}`);
  const exe = new FormData(); exe.append('user_id', U); exe.append('file', new Blob(['MZ']), 'x.exe');
  check('unsupported file type refused', (await call('POST', '/v1/upload', exe, K)).b.error?.code === 'invalid_file');

  console.log('\n-- 3. Attempt: score, explain, update mastery --');
  const qs = up1.b.questions;
  const a1 = await call('POST', '/v1/attempt', { user_id: U, answers: [{ question_id: qs[0].id, answer: 'Nucleus' }, { question_id: qs[1].id, answer: 'B' }, { question_id: qs[2].id, answer: 2 }, { question_id: qs[3].id, answer: 'Oxygen' }] }, K);
  check('scored 2 of 4 with explanations and the right answers', a1.b.score === 2 && a1.b.total === 4 && a1.b.results?.[0]?.correct_answer === 'Stroma' && !!a1.b.results?.[0]?.explanation);
  const m1 = await call('GET', `/v1/users/${U}/mastery`, undefined, K);
  const con = (m: any, name: string) => m.b.concepts.find((c: any) => c.concept === name);
  check('two wrong answers on Calvin cycle -> struggling, flagged weak', con(m1, 'Calvin cycle')?.status === 'struggling' && m1.b.weak_concepts.includes('Calvin cycle'), `learned=${con(m1, 'Calvin cycle')?.learned}`);
  check('ONE right answer is not mastery (research: about 0.55, not 1.0)', Math.abs(con(m1, 'Chlorophyll')?.learned - 0.553) < 0.01 && con(m1, 'Chlorophyll')?.status === 'learning', `learned=${con(m1, 'Chlorophyll')?.learned} mastery=${con(m1, 'Chlorophyll')?.mastery}`);
  check('next step is to reteach the weakest concept at easy level', m1.b.next_step?.concept === 'Calvin cycle' && m1.b.next_step?.action === 'reteach' && m1.b.next_step?.difficulty === 'easy');

  console.log('\n-- 4. Learning science rules, on real stored data --');
  const ev = (user: string, results: any[]) => call('POST', '/v1/evidence', { user, results }, K);
  const ago = (d: number) => new Date(Date.now() - d * day).toISOString();
  await ev('crammer', Array.from({ length: 6 }, () => ({ concept: 'Fractions', correct: true, choices: 4 })));
  await ev('spacer', [9, 5, 0].map((d) => ({ concept: 'Fractions', correct: true, choices: 4, at: ago(d) })));
  await ev('forgetter', [40, 40, 40].map((d) => ({ concept: 'Fractions', correct: true, choices: 4, at: ago(d) })));
  await ev('guesser', [{ concept: 'True or false', correct: true, choices: 2 }]);
  await ev('slipper', [...[8, 6, 4, 2].map((d) => ({ concept: 'Fractions', correct: true, choices: 4, at: ago(d) })), { concept: 'Fractions', correct: false, choices: 4 }]);
  const get = async (u: string) => (await call('GET', `/v1/users/${u}/mastery`, undefined, K)).b;
  const [cr, sp, fo, gu, sl] = await Promise.all(['crammer', 'spacer', 'forgetter', 'guesser', 'slipper'].map(get));
  check('cramming: 6 right in one sitting is capped at 0.6, not "mastered"', cr.concepts[0].mastery <= 0.6 && cr.concepts[0].status === 'learning' && cr.next_step.action === 'practise_again_later', `mastery=${cr.concepts[0].mastery}, next=${cr.next_step.action}`);
  check('spacing: 3 right on 3 separate days IS mastered', sp.concepts[0].status === 'mastered' && sp.concepts[0].spaced_days === 3, `mastery=${sp.concepts[0].mastery}`);
  check('spaced memory is scheduled for review later than crammed memory', Date.parse(sp.concepts[0].next_review_at) > Date.parse(cr.concepts[0].next_review_at), `spaced in ${((Date.parse(sp.concepts[0].next_review_at) - Date.now()) / day).toFixed(1)} days, crammed in ${((Date.parse(cr.concepts[0].next_review_at) - Date.now()) / day).toFixed(1)} days`);
  check('forgetting: learned 40 days ago and never reviewed -> retention low, review due', fo.concepts[0].retention < 0.5 && fo.concepts[0].review_due && fo.next_step.action === 'review' && fo.concepts[0].status !== 'struggling', `learned=${fo.concepts[0].learned}, retention=${fo.concepts[0].retention}`);
  check('guessing: a right answer on a 2-option question counts for less than on a 4-option one', gu.concepts[0].learned < con(m1, 'Chlorophyll').learned, `2 options=${gu.concepts[0].learned}, 4 options=${con(m1, 'Chlorophyll').learned}`);
  check('one slip after four right answers does not undo the learning', sl.concepts[0].learned > 0.6 && sl.concepts[0].status !== 'struggling', `learned=${sl.concepts[0].learned}`);

  console.log('\n-- 5. The loop closes: quizzes drive teaching; class view; accounting --');
  const before = seen.length;
  await call('POST', '/v1/chat', { user_id: U, message: 'what should I study?' }, K);
  check('Kito is told the concepts the quiz showed are weak', /Calvin cycle/.test(seen[before].messages[0].content));
  const ins = await call('GET', '/v1/insights', undefined, K);
  check('class insights: hardest concept and who needs help', ins.b.hardest_concepts?.[0]?.concept === 'Calvin cycle' && ins.b.students_needing_help?.some((s: any) => s.user_id === U) && ins.b.reviews_due >= 1, `students=${ins.b.students_tracked}, reviews due=${ins.b.reviews_due}`);
  const logs = await call('GET', '/v1/logs?limit=50', undefined, K);
  const kinds = logs.b.logs.reduce((m: any, l: any) => ((m[l.kind] = (m[l.kind] ?? 0) + 1), m), {});
  check('every model call is logged with real token counts', kinds.chat === 4 && kinds.questions === 2 && logs.b.logs.every((l: any) => l.total_tokens === 600), JSON.stringify(kinds));
  const usage = await call('GET', '/v1/usage', undefined, K);
  check('usage totals add up (6 calls x 600 tokens)', usage.b.total.total_tokens === 3600, `tokens=${usage.b.total.total_tokens}, cost=$${usage.b.total.cost_usd}`);
  const users = await call('GET', '/v1/users?sort=cost', undefined, K);
  check('per-student cost and weak topics visible', users.b.users[0].id === U && users.b.users[0].weak_topics.includes('Calvin cycle') && users.b.users[0].cost_usd > 0);
  const other = await call('POST', '/admin/partners', { name: 'Other' }, { 'x-admin-key': env.ADMIN_API_KEY });
  const K2 = { Authorization: 'Bearer ' + other.b.api_key.key };
  check('another partner sees none of it', (await call('GET', `/v1/users/${U}/mastery`, undefined, K2)).b.summary.concepts_tracked === 0 && (await call('GET', '/v1/sessions/sess_abc', undefined, K2)).s === 404 && (await call('GET', `/v1/questions?document_id=${up1.b.document_id}`, undefined, K2)).s === 404);

  console.log('\n-- 6. Courses: built in the background, polled, lessons completed --');
  const C = 'course_student';
  const made = await call('POST', '/v1/courses', { user: { id: C, name: 'Course Student' }, document_id: up1.b.document_id, level: 'WAEC', num_modules: 2, lessons_per_module: 2 }, K);
  check('course request answers at once with 202 and status generating', made.s === 202 && made.b.status === 'generating' && /^crs_/.test(made.b.course_id ?? ''), `status ${made.s} ${JSON.stringify(made.b.error ?? '')}`);
  let course: any = null;
  for (let i = 0; i < 60; i++) { course = (await call('GET', `/v1/courses/${made.b.course_id}`, undefined, K)).b; if (course.status !== 'generating') break; await new Promise((r) => setTimeout(r, 250)); }
  check('course becomes ready with 2 modules x 2 lessons, each with content and a check question', course.status === 'ready' && course.modules?.length === 2 && course.modules.every((m: any) => m.lessons.length === 2 && m.lessons.every((l: any) => l.content && l.check?.options.length === 4)), `status=${course.status} ${JSON.stringify(course.error ?? '')}`);
  const outlineCall = seen.find((b) => /You plan a short course/.test(b.messages?.[0]?.content ?? ''));
  check('the course was planned from the uploaded notes and the exam level', /thylakoid/.test(outlineCall?.messages?.[1]?.content ?? '') && /WAEC/.test(outlineCall?.messages?.[1]?.content ?? ''));
  check('course cost is the sum of its 3 model calls', course.usage?.total_tokens === 1800 && course.cost_usd > 0, `tokens=${course.usage?.total_tokens}, cost=$${course.cost_usd}`);
  const p1 = await call('POST', `/v1/courses/${made.b.course_id}/progress`, { user: C, lesson_id: 'm1l1', answer: 'A' }, K);
  check('finishing a lesson with a right check answer: progress 25% and mastery recorded', p1.b.progress?.percent === 25 && p1.b.check?.correct === true && p1.b.progress.next_lesson_id === 'm1l2', JSON.stringify(p1.b.progress ?? p1.b));
  const cm = await get(C);
  check('the lesson check shows up in the student mastery', cm.concepts?.some((x: any) => x.concept === 'Course idea 1.1'), `concepts=${cm.concepts?.map((x: any) => x.concept).join(', ')}`);
  const again = (await call('GET', `/v1/courses/${made.b.course_id}`, undefined, K)).b;
  check('progress is saved on the course', again.modules[0].lessons[0].completed === true && again.progress.completed_lessons === 1);
  check('course list for the student; another partner cannot read it', (await call('GET', `/v1/courses?user=${C}`, undefined, K)).b.courses?.length === 1 && (await call('GET', `/v1/courses/${made.b.course_id}`, undefined, K2)).s === 404);
  const clog = (await call('GET', `/v1/logs?limit=50&user=${C}`, undefined, K)).b.logs;
  check('each course model call is in the logs', clog.filter((l: any) => l.kind === 'course').length === 3, `course logs=${clog.filter((l: any) => l.kind === 'course').length}`);

  console.log('\n-- 7. Flashcards, a photo question, a timed exam and a study plan --');
  const T = 'tools_student';
  const deck = await call('POST', '/v1/flashcards', { user: T, document_id: up1.b.document_id, num_cards: 5 }, K);
  check('flashcards written from the uploaded notes and stored', deck.s === 201 && deck.b.cards?.length === 2 && deck.b.cost_usd > 0, `status ${deck.s} ${JSON.stringify(deck.b.error ?? '')}`);
  const due1 = await call('GET', `/v1/flashcards/due?user=${T}`, undefined, K);
  await call('POST', `/v1/flashcards/cards/${deck.b.cards[0].id}/review`, { rating: 'good' }, K);
  await call('POST', `/v1/flashcards/cards/${deck.b.cards[1].id}/review`, { rating: 'again' }, K);
  const due2 = await call('GET', `/v1/flashcards/due?user=${T}`, undefined, K);
  check('new cards are due; after review only the one that was missed is', due1.b.due_total === 2 && due2.b.due_total === 1 && due2.b.cards[0].reason === 'missed_last_time', `before=${due1.b.due_total}, after=${due2.b.due_total} (${due2.b.cards?.[0]?.reason})`);
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200_000, 7)]);
  const photo = new FormData(); photo.set('user_id', T); photo.set('level', 'JSS3'); photo.set('image', new Blob([png], { type: 'image/png' }), 'question.png');
  const snap = await call('POST', '/v1/snap', photo, K);
  const snapCall = seen.find((b) => /sent a photo/.test(b.messages?.[0]?.content ?? ''));
  check('a real multipart photo reaches the model as an image and comes back as steps and an answer', snap.s === 200 && snap.b.answer === 'x = 4' && snap.b.steps?.length === 2 && String(snapCall?.messages?.[1]?.content?.[1]?.image_url?.url).startsWith('data:image/png;base64,'), `status ${snap.s} ${JSON.stringify(snap.b.error ?? '')}`);
  const notPhoto = new FormData(); notPhoto.set('user_id', T); notPhoto.set('image', new Blob(['<svg onload=alert(1)/>'], { type: 'image/png' }), 'x.png');
  check('a file that only claims to be a photo is refused', (await call('POST', '/v1/snap', notPhoto, K)).b?.error?.code === 'invalid_image');
  const paper = await call('POST', '/v1/exams', { user: T, exam: 'JAMB', document_ids: [up1.b.document_id], duration_minutes: 20, pass_percent: 50, shuffle: false }, K);
  check('exam paper goes out with every question and no answers', paper.s === 201 && paper.b.questions?.length === 4 && !/answer|explanation/.test(paper.t), `status ${paper.s}`);
  const marked = await call('POST', `/v1/exams/${paper.b.exam_id}/submit`, { answers: [{ question_id: paper.b.questions[0].id, answer: 'A' }, { question_id: paper.b.questions[1].id, answer: 'B' }, { question_id: paper.b.questions[2].id, answer: 'A' }] }, K);
  check('exam marked out of all questions with a per-topic breakdown; second hand-in refused', marked.b.result?.score === 2 && marked.b.result?.total === 4 && marked.b.result?.unanswered === 1 && marked.b.passed === true && marked.b.result.by_concept?.length === 3 && (await call('POST', `/v1/exams/${paper.b.exam_id}/submit`, { answers: [] }, K)).s === 409, JSON.stringify(marked.b.result ?? marked.b));
  const examDay = new Date(Date.now() + 21 * day).toISOString().slice(0, 10);
  const plan = await call('POST', '/v1/study-plans', { user: T, exam: 'JAMB', exam_date: examDay, document_id: up1.b.document_id, topics: ['Respiration'], daily_minutes: 50, rest_days: ['sunday'], timezone: 'Africa/Lagos' }, K);
  const types = (plan.b.days ?? []).flatMap((d: any) => d.tasks.map((t: any) => t.type));
  check('study plan stored with spaced returns, revision and a mock exam, and no Sunday', plan.s === 201 && plan.b.topics_total === 4 && types.includes('review') && types.includes('mock_exam') && plan.b.days.every((d: any) => d.weekday !== 'sunday'), `status ${plan.s} ${JSON.stringify(plan.b.error ?? '')} topics=${plan.b.topics_total}`);
  const today = await call('GET', `/v1/study-plans/${plan.b.plan_id}/today`, undefined, K);
  const ticked = today.b.tasks?.[0] ? await call('POST', `/v1/study-plans/${plan.b.plan_id}/tasks/${today.b.tasks[0].id}`, { completed: true }, K) : null;
  check("today's tasks can be read and ticked off, and it survives a re-read", (today.b.rest_day === true && today.b.tasks.length === 0) || (ticked?.b.progress?.tasks_completed === 1 && (await call('GET', `/v1/study-plans/${plan.b.plan_id}`, undefined, K)).b.progress.tasks_completed === 1), JSON.stringify(today.b).slice(0, 160));
  const streak = await call('GET', `/v1/users/${T}/streak`, undefined, K);
  check('all of that studying counted as one day on the streak', streak.b.current === 1 && streak.b.active_today === true, JSON.stringify(streak.b));
  check('another partner sees none of the deck, exam or plan', (await call('GET', `/v1/flashcards/decks/${deck.b.deck_id}`, undefined, K2)).s === 404 && (await call('GET', `/v1/exams/${paper.b.exam_id}`, undefined, K2)).s === 404 && (await call('GET', `/v1/study-plans/${plan.b.plan_id}`, undefined, K2)).s === 404);

  console.log(`\n${pass} passed, ${fail} failed`);
  child.kill(); await mongo.stop(); model.close(); process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error('E2E CRASHED', e); process.exit(1); });
