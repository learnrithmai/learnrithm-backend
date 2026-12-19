/**
 * Certificates + final assessment — END-TO-END acceptance suite.
 *
 * REAL routes, REAL middleware (session auth, rate limiters, admin key), REAL
 * Prisma against an in-process MongoDB replica set (same boot strategy as
 * community.e2e). The only fakes: the AI question writer (so the answer key
 * is known to the test) and outgoing email.
 *
 * What it proves: a certificate cannot be had without finishing the lessons
 * AND passing a server-graded assessment; the answer key never reaches the
 * client; ids are unique per learner and course; the public check leaks no
 * email; revocation sticks.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import express from 'express';
import type { Express } from 'express';

const ai = vi.hoisted(() => ({ generateQuiz: vi.fn() }));
vi.mock('@/services/openai/openaiService', () => ({ default: ai, openaiService: ai }));

const mail = vi.hoisted(() => ({ send: vi.fn(async (message: { to: string; html: string }) => void message) }));
vi.mock('@/utils/emailUtils', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sendEmail: mail.send,
}));

let prisma: typeof import('@/config/db/prisma').default;
let ENV: typeof import('@/validations/envSchema').ENV;
let mongod: MongoMemoryReplSet;
let app: Express;

/** Ten well-formed questions; option "Right n" is always the answer. */
const paper = (count = 12, tag = 'Q') =>
  JSON.stringify({
    questions: Array.from({ length: count }, (_, i) => ({
      // Distinct wording per question: papers drop questions that repeat each other.
      question: `${tag}${i + 1} asks about item${i + 1}, thing${i + 1} and entry${i + 1}?`,
      options: [`Wrong ${i}a`, `Right ${i}`, `Wrong ${i}b`, `Wrong ${i}c`],
      correctAnswer: `Right ${i}`,
      explanation: `Because ${i}.`,
    })),
  });

beforeAll(async () => {
  mongod = await MongoMemoryReplSet.create({
    binary: { version: process.env.E2E_MONGO_VERSION || '5.0.28' },
    replSet: { count: 1, storageEngine: 'wiredTiger' },
    instanceOpts: [{ launchTimeout: 60000 }],
  });
  process.env.DATABASE_URL = mongod.getUri('learnrithm-certificate-e2e');

  const [prismaMod, routerMod, envMod] = await Promise.all(
    (['../../config/db/prisma', '../../routes/api/v2', '../../validations/envSchema'] as const).map(
      (s) => import(/* @vite-ignore */ s),
    ),
  );
  prisma = prismaMod.default;
  ENV = envMod.ENV;
  app = express();
  app.set('trust proxy', true);
  app.use(express.json({ limit: '10mb' }));
  app.use('/api/v2', routerMod.default);

  // `prisma db push` never runs here: create the unique id index it would.
  await prisma.$runCommandRaw({
    createIndexes: 'Certificate',
    indexes: [{ key: { certificateUUID: 1 }, name: 'Certificate_certificateUUID_key', unique: true }],
  });
}, 240_000);

afterAll(async () => {
  await prisma?.$disconnect();
  await mongod?.stop();
});

afterEach(() => {
  ai.generateQuiz.mockReset();
  mail.send.mockClear();
  vi.restoreAllMocks();
});

// ─── Fixtures ────────────────────────────────────────────────────────────────

const unique = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
interface TestUser { id: string; email: string; token: string; name: string }

async function seedUser(name?: string | null): Promise<TestUser> {
  const email = `e2etest-cert-${unique()}@test.com`;
  const finalName = name === undefined ? `Ada Lovelace ${unique().slice(-4)}` : name;
  const user = await prisma.user.create({
    data: {
      email, name: finalName ?? email.split('@')[0], method: 'email', plan: 'free', isVerified: true,
      archived: false, createdAt: new Date(), lastLogin: new Date(), revenuecatEntitlements: [],
    } as any,
  });
  const token = jwt.sign({ user: { id: user.id, email, name: user.name } }, ENV.JWT_SECRET, { expiresIn: '1h' });
  return { id: user.id, email, token, name: user.name };
}

const LESSONS = ['Cells', 'Photosynthesis', 'Genetics'];

async function seedCourse(owner: TestUser, opts: { lessons?: string[]; isPublic?: boolean } = {}) {
  const lessons = opts.lessons ?? LESSONS;
  return prisma.course.create({
    data: {
      title: 'Biology basics', mainTopic: 'Biology', subtopic: 'Intro', originalCourseName: 'Biology Basics',
      content: JSON.stringify([{ title: 'Biology', subtopics: lessons.map((title) => ({ title })) }]),
      contentType: 'text', difficulty: 'beginner', completed: false, isFinalTopic: false, progress: 0,
      selectedSubtopics: lessons.join(','), userEmail: owner.email, userId: owner.id,
      isPublic: opts.isPublic ?? false, publicId: opts.isPublic ? `pub-${unique()}` : null,
      createdAt: new Date(), updatedAt: new Date(),
    } as any,
  });
}

const auth = (u?: TestUser) => (u ? (['Authorization', `Bearer ${u.token}`] as [string, string]) : (['X-No-Auth', '1'] as [string, string]));
const api = {
  eligibility: (u: TestUser, id: string) => request(app).get(`/api/v2/course/${id}/certificate/eligibility`).set(...auth(u)),
  completeLesson: (u: TestUser, id: string, subtopic: string) =>
    request(app).post(`/api/v2/course/${id}/subtopic/complete`).set(...auth(u)).send({ subtopic }),
  completeCourse: (u: TestUser, id: string) => request(app).post(`/api/v2/course/${id}/complete`).set(...auth(u)).send({}),
  start: (u: TestUser | undefined, id: string) => request(app).post(`/api/v2/course/${id}/assessment/start`).set(...auth(u)).send({}),
  submit: (u: TestUser, id: string, attemptToken: string, answers: unknown) =>
    request(app).post(`/api/v2/course/${id}/assessment/submit`).set(...auth(u)).send({ attemptToken, answers }),
  claim: (u: TestUser, courseId: string) => request(app).post('/api/v2/course/certificate/claim').set(...auth(u)).send({ courseId }),
  verify: (id?: string, ip = '10.0.0.1') =>
    request(app).get(`/api/v2/course/certificate/verify${id === undefined ? '' : `?id=${encodeURIComponent(id)}`}`).set('X-Forwarded-For', ip),
};

async function finishLessons(u: TestUser, courseId: string, lessons = LESSONS) {
  for (const lesson of lessons) expect((await api.completeLesson(u, courseId, lesson)).status).toBe(200);
}

/** Answers that get exactly `correct` questions right, from the questions the client was sent. */
function answersWith(questions: Array<{ options: string[] }>, correct: number): number[] {
  return questions.map((q, i) => {
    const right = q.options.findIndex((o) => o.startsWith('Right'));
    return i < correct ? right : (right + 1) % 4;
  });
}

async function startOk(u: TestUser, courseId: string) {
  ai.generateQuiz.mockResolvedValue({ content: paper() });
  const res = await api.start(u, courseId);
  expect(res.status).toBe(200);
  return res.body as { attemptToken: string; questions: Array<{ id: number; question: string; options: string[] }> };
}

async function passAssessment(u: TestUser, courseId: string, correct = 10) {
  const started = await startOk(u, courseId);
  return api.submit(u, courseId, started.attemptToken, answersWith(started.questions, correct));
}

const certCount = (courseId: string, userId: string) => prisma.certificate.count({ where: { courseId, userId } });

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('a certificate has to be earned', () => {
  it('a new course is not eligible, and nothing can be claimed or forced', async () => {
    const u = await seedUser();
    const course = await seedCourse(u);

    const e = await api.eligibility(u, course.id);
    expect(e.status).toBe(200);
    expect(e.body.eligibility).toMatchObject({ eligible: false, lessonsCompleted: 0, lessonsTotal: 3, assessmentPassed: false, bestScore: null });
    expect(e.body.eligibility.missing).toEqual(['lessons', 'assessment']);
    expect(e.body.certificate).toBeNull();

    const claim = await api.claim(u, course.id);
    expect(claim.status).toBe(409);
    expect(claim.body.code).toBe('CERTIFICATE_NOT_EARNED');

    // "Complete course" is no longer taken on trust.
    const complete = await api.completeCourse(u, course.id);
    expect(complete.status).toBe(409);
    expect(complete.body.code).toBe('LESSONS_INCOMPLETE');
    expect((await prisma.course.findUnique({ where: { id: course.id } }))?.completed).toBe(false);

    const start = await api.start(u, course.id);
    expect(start.status).toBe(409);
    expect(start.body.code).toBe('LESSONS_INCOMPLETE');
    expect(ai.generateQuiz).not.toHaveBeenCalled();
    expect(await certCount(course.id, u.id)).toBe(0);
  });

  it('repeating one lesson does not stand in for the others', async () => {
    const u = await seedUser();
    const course = await seedCourse(u);
    for (let i = 0; i < 4; i++) await api.completeLesson(u, course.id, 'Cells');
    const e = await api.eligibility(u, course.id);
    expect(e.body.eligibility).toMatchObject({ lessonsCompleted: 1, lessonsDone: false });
    expect((await api.start(u, course.id)).status).toBe(409);
  });

  it('finishing every lesson completes the course but issues no certificate', async () => {
    const u = await seedUser();
    const course = await seedCourse(u);
    await finishLessons(u, course.id);

    expect((await prisma.course.findUnique({ where: { id: course.id } }))?.completed).toBe(true);
    // The completion hook runs in the background; give it a moment.
    await new Promise((r) => setTimeout(r, 300));
    expect(await certCount(course.id, u.id)).toBe(0);

    const complete = await api.completeCourse(u, course.id);
    expect(complete.status).toBe(200);
    expect(complete.body.certificateId).toBeNull();
    expect(complete.body.certificateEligibility.missing).toEqual(['assessment']);

    const claim = await api.claim(u, course.id);
    expect(claim.status).toBe(409);
    expect(claim.body.eligibility.missing).toEqual(['assessment']);
  });

  it('a quiz score reported by the client does not count as the assessment', async () => {
    const u = await seedUser();
    const course = await seedCourse(u);
    await finishLessons(u, course.id);
    const save = await request(app).post('/api/v2/quiz/save-result').set(...auth(u)).send({
      topic: 'Biology Basics', score: 1, totalQuestions: 1, courseId: course.id, quizType: 'course_assessment',
      questions: [{ question: 'x', options: ['a', 'b'], correctAnswer: 'a', selectedAnswer: 'a' }],
    });
    expect([200, 201]).toContain(save.status);
    const e = await api.eligibility(u, course.id);
    expect(e.body.eligibility.assessmentPassed).toBe(false);
    expect((await api.claim(u, course.id)).status).toBe(409);
  });
});

describe('lessons are counted from the course, not from its topic list', () => {
  /** A web-created course: 2 topics kept out of 3, three lessons each. */
  async function seedWebCourse(owner: TestUser) {
    const modules = [
      { title: 'Cells', subtopics: [{ title: 'Membranes' }, { title: 'Organelles' }, { title: 'Division' }] },
      { title: 'Genetics', subtopics: [{ title: 'DNA' }, { title: 'Inheritance' }, { title: 'Mutation' }] },
    ];
    return prisma.course.create({
      data: {
        title: 'Biology Course', mainTopic: 'biology', subtopic: 'Cells, Genetics', content: JSON.stringify(modules),
        contentType: 'text', difficulty: 'medium', completed: false, isFinalTopic: false, progress: 0,
        // The web app stores the picked TOPIC ids here; topic 1 was deselected.
        selectedSubtopics: 'biology-0,biology-2', userEmail: owner.email, userId: owner.id,
        createdAt: new Date(), updatedAt: new Date(),
      } as any,
    });
  }

  it('a 6-lesson course is not complete after 2 lessons', async () => {
    const u = await seedUser();
    const course = await seedWebCourse(u);
    await api.completeLesson(u, course.id, 'Membranes');
    await api.completeLesson(u, course.id, 'Organelles');

    const row = await prisma.course.findUnique({ where: { id: course.id } });
    expect(Number(row?.progress)).toBe(33);
    expect(row?.completed).toBe(false);
    const e = await api.eligibility(u, course.id);
    expect(e.body.eligibility).toMatchObject({ lessonsCompleted: 2, lessonsTotal: 6, lessonsDone: false });
    expect((await api.start(u, course.id)).status).toBe(409);
    expect((await api.completeCourse(u, course.id)).status).toBe(409);
  });

  it('counts the older id form, and a lesson stored under both forms once', async () => {
    const u = await seedUser();
    const course = await seedWebCourse(u);
    // Older web clients stored the viewer's id; note topic id biology-2 is module 1.
    for (const key of ['biology-0-sub-0', 'Membranes', 'biology-0-sub-1', 'biology-0-sub-2', 'biology-2-sub-0', 'biology-2-sub-1']) {
      await api.completeLesson(u, course.id, key);
    }
    let e = await api.eligibility(u, course.id);
    expect(e.body.eligibility).toMatchObject({ lessonsCompleted: 5, lessonsTotal: 6, lessonsDone: false });
    // Unrelated rows do not pad the count.
    await api.completeLesson(u, course.id, 'Something that is not a lesson');
    await api.completeLesson(u, course.id, 'biology-1-sub-0');
    e = await api.eligibility(u, course.id);
    expect(e.body.eligibility.lessonsCompleted).toBe(5);
    expect((await prisma.course.findUnique({ where: { id: course.id } }))?.completed).toBe(false);

    await api.completeLesson(u, course.id, 'Mutation');
    e = await api.eligibility(u, course.id);
    expect(e.body.eligibility).toMatchObject({ lessonsCompleted: 6, lessonsDone: true });
    const row = await prisma.course.findUnique({ where: { id: course.id } });
    expect(Number(row?.progress)).toBe(100);
    expect(row?.completed).toBe(true);
    // The assessment is written from the real lesson titles.
    await startOk(u, course.id);
    expect(ai.generateQuiz.mock.calls[0][0].topic).toContain('Inheritance');
  });
});

describe('the final assessment', () => {
  it('sends questions without the answer key', async () => {
    const u = await seedUser();
    const course = await seedCourse(u);
    await finishLessons(u, course.id);
    ai.generateQuiz.mockResolvedValue({ content: paper() });
    const res = await api.start(u, course.id);

    expect(res.status).toBe(200);
    expect(res.body.questions).toHaveLength(10);
    expect(res.body.passMark).toBe(70);
    for (const q of res.body.questions) {
      expect(Object.keys(q).sort()).toEqual(['id', 'options', 'question']);
      expect(q.options).toHaveLength(4);
    }
    const wire = JSON.stringify(res.body);
    expect(wire).not.toMatch(/correctAnswer|explanation|"answer"|Because/);
    // The sealed token is not readable.
    expect(Buffer.from(res.body.attemptToken.split('.')[2], 'base64url').toString('latin1')).not.toContain('Right');
    // The lessons were given to the question writer.
    expect(ai.generateQuiz.mock.calls[0][0].topic).toContain('Photosynthesis');
    // Options are shuffled per attempt: the answer is not always in one place.
    const positions = new Set(res.body.questions.map((q: any) => q.options.findIndex((o: string) => o.startsWith('Right'))));
    expect(positions.size).toBeGreaterThan(1);
  });

  it('needs sign-in, an owned course and a real course id', async () => {
    const owner = await seedUser();
    const other = await seedUser();
    const course = await seedCourse(owner, { isPublic: true });
    await finishLessons(owner, course.id);

    expect((await api.start(undefined, course.id)).status).toBe(401);
    const foreign = await api.start(other, course.id);
    expect(foreign.status).toBe(403);
    expect(foreign.body.code).toBe('NOT_YOUR_COURSE');
    expect((await api.claim(other, course.id)).status).toBe(403);
    expect((await api.eligibility(other, course.id)).status).toBe(403);
    expect((await api.start(owner, 'not-an-id')).status).toBe(404);
    expect((await api.start(owner, '0123456789abcdef01234567')).status).toBe(404);
    expect((await api.claim(owner, 'not-an-id')).status).toBe(404);
    expect(ai.generateQuiz).not.toHaveBeenCalled();
  });

  it('fails closed when the question writer returns too few or broken questions', async () => {
    const u = await seedUser();
    const course = await seedCourse(u);
    await finishLessons(u, course.id);

    ai.generateQuiz.mockResolvedValue({ content: paper(5) });
    const short = await api.start(u, course.id);
    expect(short.status).toBe(503);
    expect(short.body.code).toBe('GENERATION_FAILED');

    ai.generateQuiz.mockResolvedValue({ content: 'not json at all' });
    expect((await api.start(u, course.id)).status).toBe(503);

    ai.generateQuiz.mockResolvedValue({
      content: JSON.stringify({ questions: Array.from({ length: 12 }, (_, i) => ({ question: `Malformed ${i} question?`, options: ['a', 'a', 'b', 'c'], correctAnswer: 'z' })) }),
    });
    expect((await api.start(u, course.id)).status).toBe(503);

    ai.generateQuiz.mockRejectedValue(new Error('provider down'));
    expect((await api.start(u, course.id)).status).toBe(503);

    // None of that used up an attempt.
    expect((await api.eligibility(u, course.id)).body.attempts.attemptsLeft).toBe(3);
  });

  it('accepts letter answers and drops duplicates when cleaning AI output', async () => {
    const spec = '../../services/certificate/assessmentService';
    const { cleanGeneratedQuestions } = (await import(/* @vite-ignore */ spec)) as typeof import('@/services/certificate/assessmentService');
    const cleaned = cleanGeneratedQuestions([
      { question: 'Which letter is second in the alphabet?', options: ['A1', 'B2', 'C3', 'D4'], correctAnswer: 'B' },
      { question: 'Which letter is second in the alphabet?', options: ['A1', 'B2', 'C3', 'D4'], correctAnswer: 'B2' },
      { question: 'Only three options here, is that fine?', options: ['a', 'b', 'c'], correctAnswer: 'a' },
      { question: 'Answer is not among the options?', options: ['a', 'b', 'c', 'd'], correctAnswer: 'e' },
      { question: 'short', options: ['a', 'b', 'c', 'd'], correctAnswer: 'a' },
      null,
      'nonsense',
    ]);
    expect(cleaned).toHaveLength(1);
    expect(cleaned[0].answer).toBe(1);
  });

  it('drops questions that repeat an earlier one in other words', async () => {
    const spec = '../../services/certificate/assessmentService';
    const { dropNearDuplicates } = (await import(/* @vite-ignore */ spec)) as typeof import('@/services/certificate/assessmentService');
    const q = (question: string, right: string) => ({ question, options: [right, 'Wrong one', 'Wrong two', 'Wrong three'], answer: 0, explanation: '' });
    // Taken from a real generated paper: three versions of one question.
    const kept = dropNearDuplicates([
      q('Why do plants appear green to the human eye?', 'They reflect green light and absorb other colors.'),
      q('Why are plants typically green?', 'Because they absorb red and blue light while reflecting green light.'),
      q('Chlorophyll is the primary pigment responsible for the green color in plants. Why does it appear green to our eyes rather than absorbing green light?', 'Chlorophyll reflects green light wavelengths while absorbing red and blue light for photosynthesis.'),
      q('What is the primary function of Photosystem II?', 'To capture light energy and split water molecules to release oxygen and electrons.'),
      q('Where does the light-dependent reaction take place?', 'In the thylakoid membranes, converting light energy into ATP and NADPH.'),
      q('Which organelle carries out cellular respiration?', 'The mitochondrion.'),
    ]);
    expect(kept.map((k) => k.question)).toEqual([
      'Why do plants appear green to the human eye?',
      'What is the primary function of Photosystem II?',
      'Where does the light-dependent reaction take place?',
      'Which organelle carries out cellular respiration?',
    ]);
  });

  it('prints an all-lowercase course name in title case and leaves others alone', async () => {
    const spec = '../../services/certificate/certificateService';
    const { presentCourseName } = (await import(/* @vite-ignore */ spec)) as typeof import('@/services/certificate/certificateService');
    expect(presentCourseName('photosynthesis')).toBe('Photosynthesis');
    expect(presentCourseName('  introduction to   organic chemistry ')).toBe('Introduction to Organic Chemistry');
    expect(presentCourseName('the art of war')).toBe('The Art of War');
    expect(presentCourseName('iOS development with SwiftUI')).toBe('iOS development with SwiftUI');
    expect(presentCourseName('DNA Replication')).toBe('DNA Replication');
    expect(presentCourseName('çağdaş türk edebiyatı')).toBe('Çağdaş Türk Edebiyatı');
    expect(presentCourseName('')).toBe('');
  });

  it('rejects forged, foreign, incomplete and reused attempts', async () => {
    const u = await seedUser();
    const course = await seedCourse(u);
    const second = await seedCourse(u);
    await finishLessons(u, course.id);
    await finishLessons(u, second.id);
    const started = await startOk(u, course.id);
    const right = answersWith(started.questions, 10);

    // Tampered and made-up tokens.
    const [iv, tag, body] = started.attemptToken.split('.');
    const flipped = `${iv}.${tag}.${body.slice(0, -4)}${body.slice(-4) === 'AAAA' ? 'BBBB' : 'AAAA'}`;
    expect((await api.submit(u, course.id, flipped, right)).body.code).toBe('INVALID_ATTEMPT');
    expect((await api.submit(u, course.id, 'a'.repeat(40), right)).body.code).toBe('INVALID_ATTEMPT');
    // A token for one course cannot grade another.
    expect((await api.submit(u, second.id, started.attemptToken, right)).body.code).toBe('INVALID_ATTEMPT');
    // Wrong number of answers, wrong types.
    expect((await api.submit(u, course.id, started.attemptToken, right.slice(0, 9))).status).toBe(400);
    expect((await api.submit(u, course.id, started.attemptToken, 'all of them')).status).toBe(400);
    expect((await api.submit(u, course.id, started.attemptToken, right.map(String))).status).toBe(400);
    expect(await prisma.quizResult.count({ where: { courseId: course.id } })).toBe(0);

    // Out-of-range and blank answers are simply wrong, not an error.
    const blank = await api.submit(u, course.id, started.attemptToken, [null, 9, ...right.slice(2)]);
    expect(blank.status).toBe(200);
    expect(blank.body.score).toBe(8);

    // The same token cannot be graded again, even with better answers.
    const again = await api.submit(u, course.id, started.attemptToken, right);
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('ATTEMPT_ALREADY_GRADED');
    expect(await prisma.quizResult.count({ where: { courseId: course.id } })).toBe(1);
  });

  it('a simultaneous double submit is graded once', async () => {
    const u = await seedUser();
    const course = await seedCourse(u);
    await finishLessons(u, course.id);
    const started = await startOk(u, course.id);
    const answers = answersWith(started.questions, 10);
    const results = await Promise.all([1, 2, 3].map(() => api.submit(u, course.id, started.attemptToken, answers)));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(await prisma.quizResult.count({ where: { courseId: course.id } })).toBe(1);
    expect(await certCount(course.id, u.id)).toBe(1);
  });

  it('expires after its time limit', async () => {
    const u = await seedUser();
    const course = await seedCourse(u);
    await finishLessons(u, course.id);
    const started = await startOk(u, course.id);
    const realNow = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(realNow + 46 * 60 * 1000);
    const late = await api.submit(u, course.id, started.attemptToken, answersWith(started.questions, 10));
    expect(late.status).toBe(410);
    expect(late.body.code).toBe('ATTEMPT_EXPIRED');
  });

  it('69% fails and 70% passes', async () => {
    const u = await seedUser();
    const course = await seedCourse(u);
    await finishLessons(u, course.id);

    const failed = await passAssessment(u, course.id, 6);
    expect(failed.status).toBe(200);
    expect(failed.body).toMatchObject({ passed: false, score: 6, totalQuestions: 10, accuracy: 60, attemptsLeft: 2, certificate: null });
    // The review (shown only after grading) explains the misses.
    expect(failed.body.review).toHaveLength(10);
    expect(failed.body.review[9]).toMatchObject({ isCorrect: false });
    expect(await certCount(course.id, u.id)).toBe(0);
    expect(mail.send).not.toHaveBeenCalled();

    const passed = await passAssessment(u, course.id, 7);
    expect(passed.body).toMatchObject({ passed: true, score: 7, accuracy: 70, attemptsLeft: 1 });
    expect(passed.body.certificate.id).toMatch(/^LR-[A-Z2-9]{5}-[A-Z2-9]{5}-[A-Z2-9]{5}-[A-Z2-9]{5}$/);
    expect(await certCount(course.id, u.id)).toBe(1);
  });

  it('limits attempts per day, including attempts started before the limit', async () => {
    const u = await seedUser();
    const course = await seedCourse(u);
    await finishLessons(u, course.id);
    const held = await startOk(u, course.id); // started early, submitted late
    for (let i = 0; i < 3; i++) expect((await passAssessment(u, course.id, 0)).body.passed).toBe(false);

    ai.generateQuiz.mockResolvedValue({ content: paper() });
    const fourth = await api.start(u, course.id);
    expect(fourth.status).toBe(429);
    expect(fourth.body.code).toBe('ATTEMPT_LIMIT');
    expect(new Date(fourth.body.nextAttemptAt).getTime()).toBeGreaterThan(Date.now() + 23 * 3600 * 1000);

    const lateSubmit = await api.submit(u, course.id, held.attemptToken, answersWith(held.questions, 10));
    expect(lateSubmit.status).toBe(429);
    expect(await certCount(course.id, u.id)).toBe(0);

    // A day later the window reopens.
    await prisma.quizResult.updateMany({ where: { courseId: course.id }, data: { createdAt: new Date(Date.now() - 25 * 3600 * 1000) } });
    expect((await passAssessment(u, course.id, 10)).body.passed).toBe(true);
  });
});

describe('issuing', () => {
  it('passing issues one certificate, emails the right link, and claiming again returns the same one', async () => {
    const u = await seedUser('Grace Hopper');
    const course = await seedCourse(u);
    await finishLessons(u, course.id);
    const passed = await passAssessment(u, course.id, 9);
    const id = passed.body.certificate.id;

    await new Promise((r) => setTimeout(r, 100));
    expect(mail.send).toHaveBeenCalledTimes(1);
    const email = mail.send.mock.calls[0][0];
    expect(email.to).toBe(u.email);
    expect(email.html).toContain(`https://app.learnrithm.com/certificates/verify?id=${id}`);
    expect(email.html).not.toContain('https://learnrithm.com/certificates');

    const row = await prisma.certificate.findFirst({ where: { courseId: course.id, userId: u.id } });
    expect(row).toMatchObject({ certificateUUID: id, userName: 'Grace Hopper', courseName: 'Biology Basics' });

    const again = await api.claim(u, course.id);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ certificateId: id, message: 'Certificate resent successfully' });

    const burst = await Promise.all(Array.from({ length: 6 }, () => api.claim(u, course.id)));
    expect(new Set(burst.map((r) => r.body.certificateId))).toEqual(new Set([id]));
    expect(await certCount(course.id, u.id)).toBe(1);
  });

  it('parallel first-time claims still create exactly one certificate', async () => {
    const u = await seedUser();
    const course = await seedCourse(u);
    await finishLessons(u, course.id);
    // Pass without auto-issuing: remove the row the pass created, keep the result.
    await passAssessment(u, course.id, 10);
    await prisma.certificate.deleteMany({ where: { courseId: course.id } });

    const burst = await Promise.all(Array.from({ length: 8 }, () => api.claim(u, course.id)));
    expect(burst.every((r) => r.status === 200)).toBe(true);
    expect(new Set(burst.map((r) => r.body.certificateId)).size).toBe(1);
    expect(await certCount(course.id, u.id)).toBe(1);
  });

  it('the id differs per learner and per course', async () => {
    const a = await seedUser();
    const b = await seedUser();
    const c1 = await seedCourse(a);
    const c2 = await seedCourse(a);
    const c3 = await seedCourse(b);
    const ids: string[] = [];
    for (const [u, c] of [[a, c1], [a, c2], [b, c3]] as const) {
      await finishLessons(u, c.id);
      ids.push((await passAssessment(u, c.id, 10)).body.certificate.id);
    }
    expect(new Set(ids).size).toBe(3);
  });

  it('will not print an email address as a name', async () => {
    const u = await seedUser(null); // name defaults to the email prefix
    const course = await seedCourse(u);
    await finishLessons(u, course.id);
    const passed = await passAssessment(u, course.id, 10);
    expect(passed.body.passed).toBe(true);
    expect(passed.body.certificate).toBeNull();
    expect(passed.body.eligibility.missing).toEqual(['name']);
    expect((await api.claim(u, course.id)).status).toBe(409);

    // The name comes from the account, not from the session token or request.
    const spoofed = await request(app).post('/api/v2/course/certificate/claim').set(...auth(u)).send({ courseId: course.id, userName: 'Dr Fake Name', name: 'Dr Fake Name' });
    expect(spoofed.status).toBe(409);

    await prisma.user.update({ where: { id: u.id }, data: { name: 'Katherine Johnson' } });
    const claim = await api.claim(u, course.id);
    expect(claim.status).toBe(200);
    expect((await prisma.certificate.findFirst({ where: { courseId: course.id } }))?.userName).toBe('Katherine Johnson');
  });

  it('a course with no lessons cannot be completed or certified', async () => {
    const u = await seedUser();
    const course = await seedCourse(u, { lessons: [] });
    const e = await api.eligibility(u, course.id);
    expect(e.body.eligibility).toMatchObject({ lessonsDone: false, lessonsTotal: 0, eligible: false });
    expect(e.body.eligibility.missing).toContain('lessons');
    expect((await api.claim(u, course.id)).status).toBe(409);
    expect((await api.start(u, course.id)).status).toBe(409);
    const complete = await api.completeCourse(u, course.id);
    expect(complete.status).toBe(409);
    expect(complete.body.code).toBe('LESSONS_INCOMPLETE');
  });

  it('fix-completion-status no longer hands out certificates', async () => {
    const u = await seedUser();
    const course = await seedCourse(u);
    await prisma.course.update({ where: { id: course.id }, data: { progress: 100, completed: false } });
    const fix = await request(app).post('/api/v2/course/fix-completion-status').set(...auth(u)).send({});
    expect(fix.status).toBe(200);
    expect(await certCount(course.id, u.id)).toBe(0);
  });

  it('keeps certificates issued before these rules', async () => {
    const u = await seedUser();
    const course = await seedCourse(u);
    await prisma.certificate.create({
      data: { certificateUUID: 'LR-legacy-ABC123', userId: u.id, userName: 'Legacy Learner', userEmail: u.email, courseId: course.id, courseName: 'Biology Basics', courseSubject: 'Biology', issueDate: new Date('2025-03-01'), emailSent: true },
    });
    const claim = await api.claim(u, course.id);
    expect(claim.status).toBe(200);
    expect(claim.body.certificateId).toBe('LR-legacy-ABC123');
    const verify = await api.verify('LR-legacy-ABC123');
    expect(verify.body.certificate).toMatchObject({ learnerName: 'Legacy Learner', grade: null });
  });
});

describe('public verification', () => {
  it('confirms a real certificate without exposing the email address', async () => {
    const u = await seedUser('Alan Turing');
    const course = await seedCourse(u);
    await finishLessons(u, course.id);
    const id = (await passAssessment(u, course.id, 8)).body.certificate.id;

    const res = await api.verify(id); // no auth header at all
    expect(res.status).toBe(200);
    expect(res.body.valid).toBe(true);
    expect(res.body.certificate).toMatchObject({ id, learnerName: 'Alan Turing', courseName: 'Biology Basics', grade: 80, issuer: 'Learnrithm AI' });
    expect(res.body.certificate.verifyUrl).toBe(`https://app.learnrithm.com/certificates/verify?id=${id}`);
    const wire = JSON.stringify(res.body);
    expect(wire).not.toContain(u.email);
    expect(wire).not.toContain('@');
    expect(wire).not.toContain(u.id);

    // The database id works too (older links), and ids are case-sensitive.
    const row = await prisma.certificate.findFirst({ where: { certificateUUID: id } });
    expect((await api.verify(row!.id)).body.certificate.id).toBe(id);
    expect((await api.verify(id.toLowerCase())).status).toBe(404);
  });

  it('rejects missing, unknown and hostile ids', async () => {
    expect((await api.verify()).status).toBe(400);
    expect((await api.verify('')).status).toBe(400);
    expect((await api.verify('LR-AAAAA-BBBBB-CCCCC-DDDDD')).status).toBe(404);
    expect((await api.verify('0123456789abcdef01234567')).status).toBe(404);
    expect((await api.verify('{"$ne":null}')).status).toBe(404);
    expect((await api.verify('x'.repeat(200))).status).toBe(400);
    const arr = await request(app).get('/api/v2/course/certificate/verify?id[$ne]=1').set('X-Forwarded-For', '10.0.0.1');
    expect(arr.status).toBe(400);
  });

  it('is rate limited per address', async () => {
    const ip = '10.9.9.9';
    let limited = 0;
    for (let i = 0; i < 65; i++) if ((await api.verify('LR-AAAAA-BBBBB-CCCCC-DDDDD', ip)).status === 429) limited++;
    expect(limited).toBeGreaterThanOrEqual(4);
    // Another address is unaffected.
    expect((await api.verify('LR-AAAAA-BBBBB-CCCCC-DDDDD', '10.9.9.10')).status).toBe(404);
  });
});

describe('revocation', () => {
  it('needs the admin key, stops verification, and cannot be undone by claiming again', async () => {
    const u = await seedUser();
    const course = await seedCourse(u);
    await finishLessons(u, course.id);
    const id = (await passAssessment(u, course.id, 10)).body.certificate.id;

    const noKey = await request(app).delete(`/api/v2/admin/certificates/${id}`);
    expect([401, 403]).toContain(noKey.status);
    const badKey = await request(app).delete(`/api/v2/admin/certificates/${id}`).set('x-admin-key', 'wrong');
    expect([401, 403]).toContain(badKey.status);
    expect((await api.verify(id, '10.0.0.2')).status).toBe(200);

    const ok = await request(app).delete(`/api/v2/admin/certificates/${id}`).set('x-admin-key', ENV.JWT_SECRET);
    expect(ok.status).toBe(200);
    expect((await api.verify(id, '10.0.0.2')).status).toBe(404);
    expect(await certCount(course.id, u.id)).toBe(0);

    const reclaim = await api.claim(u, course.id);
    expect(reclaim.status).toBe(409);
    expect(reclaim.body.eligibility.missing).toEqual(['assessment']);

    const missing = await request(app).delete(`/api/v2/admin/certificates/${id}`).set('x-admin-key', ENV.JWT_SECRET);
    expect(missing.status).toBe(404);
  });
});
