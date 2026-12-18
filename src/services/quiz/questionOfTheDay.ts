/**
 * Question of the Day.
 *
 * One multiple-choice question per user per LOCAL day, answerable from the
 * app, a push notification action or a home-screen widget:
 *   1. a question the student previously got wrong (QuizResult.questions with
 *      isCorrect === false), newest first, not reused within two weeks;
 *   2. otherwise one generated on their current course / last quiz topic with
 *      the existing quiz generator.
 *
 * Stored in the raw MongoDB collection `question_of_the_day` (no Prisma
 * model — same raw-command approach as live_activity_tokens / generation_jobs),
 * `_id = <userId>:<yyyy-MM-dd>`, so the day's question is stable across
 * devices and the correct answer never leaves the server before answering.
 *
 * Answering counts as the day's activity for the streak (streakService) and
 * awards XP once per local day.
 */
import prisma from "@/config/db/prisma";
import logger from "@/utils/chalkLogger";
import openaiService from "@/services/openai/openaiService";
import { applyStreakAdvanceOnActivity } from "@/services/streakService";
import { recordEvent } from "@/services/activityService";
import { ActivityEventType } from "@/notifications/constants";
import { localDayString } from "@/utils/streakEngine";
import { applyXp } from "@/utils/xpLeveling";
import { newUserProgressCreate } from "@/utils/userProgressDefaults";

export const QOTD_COLLECTION = "question_of_the_day";
export const QOTD_XP_CORRECT = 10;
export const QOTD_XP_ATTEMPT = 5;
const RETENTION_MS = 60 * 24 * 60 * 60 * 1000;
const REUSE_WINDOW = 14;
const ID_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export interface QotdDoc {
  _id: string;
  userId: string;
  date: string;
  question: string;
  options: string[];
  correctIndex: number;
  explanation: string;
  topic: string;
  source: "missed" | "generated";
  sourceId: string | null;
  createdAtMs: number;
  answeredAtMs: number | null;
  answerIndex: number | null;
  correct: boolean | null;
  xpAwarded: number;
}

export interface PublicQuestion {
  id: string;
  question: string;
  options: string[];
  topic: string;
  answered: boolean;
  /** Present only once answered. */
  answerIndex?: number;
  correct?: boolean;
  correctIndex?: number;
  explanation?: string;
}

export interface AnswerResult {
  correct: boolean;
  correctIndex: number;
  explanation: string;
  streakDays: number;
  xpAwarded: number;
  alreadyAnswered: boolean;
}

type RunCommand = (cmd: Record<string, unknown>) => Promise<unknown>;
let runCommand: RunCommand = (cmd) => (prisma as any).$runCommandRaw(cmd);
let indexEnsured = false;

/** Test hook. */
export function __setRunCommandForTests(fn: RunCommand): void {
  runCommand = fn;
  indexEnsured = false;
}

async function ensureIndexes(): Promise<void> {
  if (indexEnsured) return;
  indexEnsured = true;
  try {
    await runCommand({
      createIndexes: QOTD_COLLECTION,
      indexes: [
        { key: { expiresAt: 1 }, name: "expiresAt_ttl", expireAfterSeconds: 0 },
        { key: { userId: 1, createdAtMs: -1 }, name: "userId_createdAtMs" },
      ],
    });
  } catch (err) {
    logger.warn("QOTD", `Index ensure failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ─── pure helpers ────────────────────────────────────────────────────────────

function clean(s: unknown): string {
  return String(s ?? "").replace(/\s+/g, " ").trim();
}

const norm = (s: unknown) => clean(s).toLowerCase().replace(/^[a-d][).:]\s+/, "");

/**
 * Index of the correct option. Stored answers are the option text, a letter
 * ("B", "b)", "Option C") or a 0-based index; -1 when it cannot be resolved.
 */
export function resolveCorrectIndex(options: string[], correctAnswer: unknown): number {
  if (!Array.isArray(options) || options.length === 0 || correctAnswer == null) return -1;
  if (typeof correctAnswer === "number") {
    return Number.isInteger(correctAnswer) && correctAnswer >= 0 && correctAnswer < options.length ? correctAnswer : -1;
  }
  const raw = clean(correctAnswer);
  if (!raw) return -1;
  const exact = options.findIndex((o) => clean(o).toLowerCase() === raw.toLowerCase());
  if (exact >= 0) return exact;
  const loose = options.findIndex((o) => norm(o) === norm(raw));
  if (loose >= 0) return loose;
  const letter = raw.match(/^(?:option\s+)?([a-z])[).:]?$/i);
  if (letter) {
    const i = letter[1].toUpperCase().charCodeAt(0) - 65;
    return i < options.length ? i : -1;
  }
  if (/^\d+$/.test(raw)) {
    const i = Number(raw);
    return i < options.length ? i : -1;
  }
  return -1;
}

type Candidate = Pick<QotdDoc, "question" | "options" | "correctIndex" | "explanation" | "topic" | "source" | "sourceId">;

/** A usable 4-option question, or null. Strips "A) " style prefixes from options. */
export function toCandidate(
  q: { question?: unknown; options?: unknown; correctAnswer?: unknown; explanation?: unknown },
  topic: string,
  source: Candidate["source"],
  sourceId: string | null
): Candidate | null {
  const question = clean(q?.question);
  const rawOptions = Array.isArray(q?.options) ? (q.options as unknown[]).map(clean) : [];
  if (!question || rawOptions.length !== 4 || rawOptions.some((o) => !o)) return null;
  const correctIndex = resolveCorrectIndex(rawOptions, q.correctAnswer);
  if (correctIndex < 0) return null;
  const prefixed = rawOptions.every((o, i) => new RegExp(`^${String.fromCharCode(65 + i)}[).:]\\s+`, "i").test(o));
  const options = prefixed ? rawOptions.map((o) => o.replace(/^[a-d][).:]\s+/i, "")) : rawOptions;
  if (new Set(options.map((o) => o.toLowerCase())).size !== 4) return null;
  return { question, options, correctIndex, explanation: clean(q.explanation), topic: clean(topic) || "Review", source, sourceId };
}

type ResultRow = { id: string; topic: string; questions?: unknown[] | null };

/** Newest missed question not asked in the recent window. */
export function pickMissedQuestion(results: ResultRow[], recentlyAsked: string[]): Candidate | null {
  const asked = new Set(recentlyAsked.map((q) => clean(q).toLowerCase()));
  for (const r of results) {
    for (const q of (Array.isArray(r.questions) ? r.questions : []) as Array<Record<string, unknown>>) {
      if (!q || q.isCorrect !== false) continue;
      const c = toCandidate(q, r.topic, "missed", r.id);
      if (c && !asked.has(c.question.toLowerCase())) return c;
    }
  }
  return null;
}

export function toPublic(doc: QotdDoc): PublicQuestion {
  const base: PublicQuestion = {
    id: doc.date,
    question: doc.question,
    options: doc.options,
    topic: doc.topic,
    answered: doc.answeredAtMs != null,
  };
  if (doc.answeredAtMs == null) return base;
  return {
    ...base,
    answerIndex: doc.answerIndex ?? undefined,
    correct: Boolean(doc.correct),
    correctIndex: doc.correctIndex,
    explanation: doc.explanation,
  };
}

// ─── storage ─────────────────────────────────────────────────────────────────

async function findDoc(_id: string): Promise<QotdDoc | null> {
  const res = (await runCommand({ find: QOTD_COLLECTION, filter: { _id }, limit: 1 })) as {
    cursor?: { firstBatch?: QotdDoc[] };
  };
  return res?.cursor?.firstBatch?.[0] ?? null;
}

async function recentQuestions(userId: string): Promise<string[]> {
  try {
    const res = (await runCommand({
      find: QOTD_COLLECTION,
      filter: { userId },
      sort: { createdAtMs: -1 },
      limit: REUSE_WINDOW,
      projection: { question: 1 },
    })) as { cursor?: { firstBatch?: Array<{ question?: string }> } };
    return (res?.cursor?.firstBatch ?? []).map((d) => String(d.question ?? ""));
  } catch {
    return [];
  }
}

// ─── selection ───────────────────────────────────────────────────────────────

async function currentTopic(userId: string, email: string | null): Promise<{ topic: string; difficulty?: string } | null> {
  if (email) {
    const course = await prisma.course.findFirst({
      where: { userEmail: email },
      orderBy: [{ completed: "asc" }, { updatedAt: "desc" }],
      select: { title: true, mainTopic: true, difficulty: true },
    });
    const topic = clean(course?.mainTopic) || clean(course?.title);
    if (topic) return { topic, difficulty: clean(course?.difficulty) || undefined };
  }
  const last = await prisma.quizResult.findFirst({
    where: { userId },
    orderBy: { createdAt: "desc" },
    select: { topic: true },
  });
  const topic = clean(last?.topic);
  return topic ? { topic } : null;
}

async function generateCandidate(userId: string, email: string | null, asked: string[]): Promise<Candidate | null> {
  const subject = await currentTopic(userId, email);
  if (!subject) return null;
  const result = await openaiService.generateQuiz({
    topic: subject.topic,
    difficulty: subject.difficulty,
    numberOfQuestions: 2,
  });
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.content);
  } catch {
    return null;
  }
  const list = Array.isArray(parsed) ? parsed : Array.isArray((parsed as { questions?: unknown[] })?.questions) ? (parsed as { questions: unknown[] }).questions : [];
  const seen = new Set(asked.map((q) => clean(q).toLowerCase()));
  const candidates = (list as Array<Record<string, unknown>>)
    .map((q) => toCandidate(q, subject.topic, "generated", null))
    .filter((c): c is Candidate => Boolean(c));
  return candidates.find((c) => !seen.has(c.question.toLowerCase())) ?? candidates[0] ?? null;
}

async function loadUser(userId: string): Promise<{ email: string | null; tz: string } | null> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true, timezone: true } });
  if (!user) return null;
  return { email: (user as any).email ?? null, tz: (user as any).timezone || "UTC" };
}

export interface GetOptions {
  now?: Date;
  /** false = never call the generator (used by the push tick for dormant accounts). */
  allowGenerate?: boolean;
}

/**
 * Today's question for the user, creating it on first request. Returns null
 * when there is nothing real to ask (no missed questions, no course or quiz).
 */
export async function getQuestionOfTheDay(userId: string, opts: GetOptions = {}): Promise<QotdDoc | null> {
  const now = opts.now ?? new Date();
  const user = await loadUser(userId);
  if (!user) return null;
  const date = localDayString(now, user.tz);
  const _id = `${userId}:${date}`;

  await ensureIndexes();
  const existing = await findDoc(_id);
  if (existing) return existing;

  const asked = await recentQuestions(userId);
  const results = (await prisma.quizResult.findMany({
    where: { userId },
    orderBy: { createdAt: "desc" },
    take: 15,
    select: { id: true, topic: true, questions: true },
  })) as unknown as ResultRow[];

  let candidate = pickMissedQuestion(results ?? [], asked);
  if (!candidate && opts.allowGenerate !== false) {
    try {
      candidate = await generateCandidate(userId, user.email, asked);
    } catch (err) {
      logger.warn("QOTD", `Generation failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (!candidate) return null;

  const nowMs = now.getTime();
  const fields = {
    userId,
    date,
    ...candidate,
    createdAtMs: nowMs,
    answeredAtMs: null,
    answerIndex: null,
    correct: null,
    xpAwarded: 0,
    expiresAt: { $date: new Date(nowMs + RETENTION_MS).toISOString() },
  };
  // $setOnInsert: two devices asking at once both end up with the first writer's question.
  await runCommand({
    update: QOTD_COLLECTION,
    updates: [{ q: { _id }, u: { $setOnInsert: fields }, upsert: true }],
  });
  return (await findDoc(_id)) ?? ({ _id, ...fields } as unknown as QotdDoc);
}

// ─── answering ───────────────────────────────────────────────────────────────

async function currentStreak(userId: string): Promise<number> {
  const p = await prisma.userProgress.findUnique({ where: { userId }, select: { currentStreak: true } });
  return Number(p?.currentStreak ?? 0);
}

/** XP once per local day (XpEvent sourceId `qotd-<date>` is the guard). */
async function awardXp(userId: string, today: string, amount: number, correct: boolean): Promise<number> {
  const sourceId = `qotd-${today}`;
  const prior = await prisma.xpEvent.findFirst({ where: { userId, source: "daily", sourceId }, select: { id: true } });
  if (prior) return 0;
  const progress = await prisma.userProgress.findUnique({ where: { userId }, select: { currentXp: true } });
  if (!progress) return 0;
  const applied = applyXp(Number(progress.currentXp), amount);
  await prisma.$transaction([
    prisma.userProgress.update({
      where: { userId },
      data: {
        currentXp: BigInt(applied.newTotalXp),
        currentLevel: BigInt(applied.newLevel),
        nextLevelThreshold: BigInt(applied.nextLevelThreshold),
        coins: { increment: BigInt(applied.coinsFromLevelUp) },
      },
    }),
    prisma.xpEvent.create({
      data: {
        userId,
        source: "daily",
        sourceId,
        amount: BigInt(amount),
        balanceAfter: BigInt(applied.newTotalXp),
        metadata: { taskType: "question_of_the_day", correct, leveledUp: applied.leveledUp } as any,
      },
    }),
  ]);
  return amount;
}

export class QotdError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

export async function answerQuestionOfTheDay(
  userId: string,
  id: string,
  answerIndex: number,
  now: Date = new Date()
): Promise<AnswerResult> {
  if (typeof id !== "string" || !ID_PATTERN.test(id)) throw new QotdError(400, "INVALID_ID", "Invalid question id");
  if (!Number.isInteger(answerIndex) || answerIndex < 0 || answerIndex > 3) {
    throw new QotdError(400, "INVALID_ANSWER", "answerIndex must be 0-3");
  }
  const _id = `${userId}:${id}`;
  const doc = await findDoc(_id);
  if (!doc) throw new QotdError(404, "NOT_FOUND", "Question not found");

  const replay = async (d: QotdDoc): Promise<AnswerResult> => ({
    correct: Boolean(d.correct),
    correctIndex: d.correctIndex,
    explanation: d.explanation,
    streakDays: await currentStreak(userId),
    xpAwarded: 0,
    alreadyAnswered: true,
  });
  if (doc.answeredAtMs != null) return replay(doc);

  const correct = answerIndex === doc.correctIndex;
  // Atomic claim: a notification tap and a widget tap racing still grade once.
  const claim = (await runCommand({
    findAndModify: QOTD_COLLECTION,
    query: { _id, answeredAtMs: null },
    update: { $set: { answeredAtMs: now.getTime(), answerIndex, correct } },
    new: true,
  })) as { value?: QotdDoc | null };
  if (!claim?.value) {
    const latest = await findDoc(_id);
    return replay(latest ?? doc);
  }

  const user = await loadUser(userId);
  const tz = user?.tz ?? "UTC";

  // Counts as today's activity: make sure the progress row exists, then advance.
  let xpAwarded = 0;
  try {
    const existing = await prisma.userProgress.findUnique({ where: { userId }, select: { id: true } });
    if (!existing && user?.email) {
      await prisma.userProgress.create({ data: newUserProgressCreate(userId, user.email, tz) as never });
    }
    await applyStreakAdvanceOnActivity(userId, now);
    xpAwarded = await awardXp(userId, localDayString(now, tz), correct ? QOTD_XP_CORRECT : QOTD_XP_ATTEMPT, correct);
    if (xpAwarded > 0) {
      await runCommand({ update: QOTD_COLLECTION, updates: [{ q: { _id }, u: { $set: { xpAwarded } } }] });
    }
  } catch (err) {
    logger.warn("QOTD", `Streak/XP update failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  void recordEvent({
    userId,
    eventType: ActivityEventType.LEARNING_SESSION_COMPLETED,
    entityId: _id,
    entityType: "qotd",
    metadata: { correct, source: doc.source },
    occurredAt: now,
  });

  return {
    correct,
    correctIndex: doc.correctIndex,
    explanation: doc.explanation,
    streakDays: await currentStreak(userId),
    xpAwarded,
    alreadyAnswered: false,
  };
}
