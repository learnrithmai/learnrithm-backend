/** E2E: group submit awards real XP — taker's UserProgress.currentXp rises
 *  and an XpEvent lands in the ledger. Also re-checks the owner push. */
import jwt from 'jsonwebtoken';
import prisma from '@/config/db/prisma';
const BASE = 'http://localhost:5000/api/v2';

(async () => {
  const secret = process.env.JWT_SECRET!;
  const owner = await prisma.user.findUnique({ where: { email: 'peter@learnrithm.com' }, select: { id: true, email: true, name: true } });

  // Taker: fresh user (archived probes 401)
  let reg = await fetch(`${BASE}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'xp-e2e9@learnrithm.test', password: 'E2epass123', method: 'normal' }) });
  if (reg.status !== 200) reg = await fetch(`${BASE}/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'XP E2E', email: 'xp-e2e9@learnrithm.test', password: 'E2epass123', method: 'normal', age: 30, acceptedPrivacyPolicy: true, privacyPolicy: true }) });
  const regBody: any = await reg.json();
  const takerTok = regBody?.userData?.tokens?.access?.token;
  if (!takerTok) { console.log('taker auth failed', reg.status); process.exit(1); }
  const takerId = regBody.userData.user.id;
  const HT = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + takerTok };

  // Taker's XP BEFORE (ensure a progress row exists)
  const before = await prisma.userProgress.findUnique({ where: { userId: takerId }, select: { currentXp: true, totalQuizzesTaken: true } });
  const xpBefore = Number(before?.currentXp ?? 0);
  console.log(`0) taker xp before: ${xpBefore} (progress row: ${!!before})`);

  const H = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + jwt.sign({ user: { id: owner!.id, email: owner!.email, name: owner!.name } }, secret, { expiresIn: '15m' }) };
  const create = await fetch(`${BASE}/quiz/sessions`, { method: 'POST', headers: H,
    body: JSON.stringify({ title: 'XP E2E', topic: 'XP E2E', subtopics: [], difficulty: 'medium', numberOfQuestions: 2,
      questions: [
        { question: '1+1?', options: ['1','2','3','4'], correctAnswer: 'B', explanation: 'x', difficulty: 'medium', topic: 'math' },
        { question: 'Sky color?', options: ['Blue','Red','Green','Black'], correctAnswer: 'A', explanation: 'y', difficulty: 'medium', topic: 'gen' },
      ], timeLimit: null, allowMultipleAttempts: false, showAnswersAfter: true }) });
  const code = (await create.json()).sessionCode;
  const qs: any[] = (await (await fetch(`${BASE}/quiz/session/${code}/start`, { method: 'POST', headers: HT })).json()).questions ?? [];

  const completed = qs.map((q, i) => ({
    id: q.id, question: q.question, options: q.options ?? [],
    correctAnswer: q.options?.[i === 0 ? 1 : 0] ?? String(q.correctAnswer),
    userAnswer: q.options?.[i === 0 ? 1 : 1] ?? null, selectedAnswer: '1', explanation: '',
  }));
  const submit = await fetch(`${BASE}/quiz/session/${code}/submit`, { method: 'POST', headers: HT,
    body: JSON.stringify({ completedQuestions: completed, timeSpent: 20 }) });
  console.log(`1) CREATE ${create.status} | SUBMIT ${submit.status}`);

  const after = await prisma.userProgress.findUnique({ where: { userId: takerId }, select: { currentXp: true, totalQuizzesTaken: true, currentLevel: true } });
  const xpAfter = Number(after?.currentXp ?? 0);
  const ev = await prisma.xpEvent.findFirst({ where: { userId: takerId, source: 'quiz', sourceId: `session-${code}` }, orderBy: { createdAt: 'desc' } });
  console.log(`2) XP: ${xpBefore} → ${xpAfter} (+${xpAfter - xpBefore}) | quizzes: ${Number(after?.totalQuizzesTaken ?? 0)} | XpEvent: ${ev ? `+${Number(ev.amount)} balance=${Number(ev.balanceAfter)}` : '❌ none'}`);

  await new Promise((r) => setTimeout(r, 3500));
  const notif = await prisma.notificationLog.findFirst({ where: { userId: owner!.id, reason: 'QUIZ_PARTICIPANT_SUBMITTED' }, orderBy: { createdAt: 'desc' } });
  console.log(`3) owner push: ${notif?.status ?? '❌'}`);

  const pass = submit.status === 200 && xpAfter > xpBefore && ev && notif?.status === 'sent';
  console.log('VERDICT:', pass ? 'PASS — XP stored in DB + ledger + owner notified' : 'FAIL');
  try { await prisma.user.update({ where: { email: 'xp-e2e9@learnrithm.test' }, data: { archived: true, archivedAt: new Date(), archivedReason: 'e2e' } }); } catch {}
  process.exit(pass ? 0 : 1);
})();
