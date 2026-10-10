/**
 * Live test of the 100-teacher rotation:
 *  1. pool integrity (100 unique mailboxes, From/Reply-To format)
 *  2. randomness sanity (500 draws spread wide; stable variant deterministic)
 *  3. ONE real send via sendReengagementEmail to peter@learnrithm.com
 * Run: cd backend && npx tsx --env-file .env.development.local teacher-rotation-test.ts
 */
import prisma from './src/config/db/prisma';
import { TEACHER_POOL, TEACHER_REPLY_TO, pickRandomTeacher, pickTeacherForKey } from './src/services/email/teacherIdentity';
import { sendReengagementEmail } from './src/utils/emailUtils';

(async () => {
  // 1. Pool integrity
  const emails = TEACHER_POOL.map((t) => t.email);
  console.log(`pool size: ${TEACHER_POOL.length}`);
  if (TEACHER_POOL.length !== 100) throw new Error('pool must be exactly 100');
  if (new Set(emails).size !== 100) throw new Error('duplicate teacher mailboxes');
  const bad = TEACHER_POOL.find((t) => !/^[A-Za-z]+ from Learnrithm AI <[a-z]+@learnrithm\.com>$/.test(t.from) || t.replyTo !== TEACHER_REPLY_TO);
  if (bad) throw new Error(`bad identity: ${bad.from}`);
  console.log('pool integrity: OK (100 unique, From format + replyTo valid)');
  console.log('samples:', TEACHER_POOL.slice(0, 3).map((t) => t.from).join(' | '));

  // 2. Randomness + determinism
  const draws = new Set(Array.from({ length: 500 }, () => pickRandomTeacher().email));
  console.log(`random draw: 500 picks -> ${draws.size} distinct teachers (expect ~95+)`);
  if (draws.size < 80) throw new Error('random pick not spreading');
  const stable = pickTeacherForKey('68b2ee6025b4cfea881ec1a3');
  if (pickTeacherForKey('68b2ee6025b4cfea881ec1a3').email !== stable.email) throw new Error('stable pick not deterministic');
  console.log(`stable variant deterministic: OK -> ${stable.from}`);

  // 3. ONE real send through the real sender path
  const me = await prisma.user.findUnique({ where: { id: '68b2ee6025b4cfea881ec1a3' } });
  if (!me) throw new Error('peter user not found');
  const info = await sendReengagementEmail(me as any, 1);
  console.log('LIVE SEND OK:', (info as any).messageId ?? info);
  console.log('check your inbox — From should be a random teacher, Reply-To team@learnrithm.com');
  await prisma.$disconnect();
  process.exit(0);
})().catch((e) => { console.error('TEST FAILED:', e?.message || e); process.exit(1); });
