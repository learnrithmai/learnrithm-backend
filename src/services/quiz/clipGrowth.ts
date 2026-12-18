/**
 * No-account quiz play for the iOS App Clip and the web fallback pages.
 *
 *  1. LIVE QUIZ GUESTS — someone scans the host's QR (/live/<code>), picks a
 *     nickname and plays the shared session without an account. Guests live in
 *     their own raw collection (the SharedQuizSession participant composite has
 *     no room for them and the Prisma schema is frozen) and are merged into the
 *     leaderboard at read time, marked `guest: true`.
 *  2. CHALLENGE LINKS — a signed-in learner turns a finished quiz into a link
 *     (/challenge/<id>). Anyone can take the same questions; the answer key
 *     never leaves the server before they submit.
 *
 * Both are stored through raw Mongo commands (same pattern as
 * questionOfTheDay.ts). Guest sessions expire after a day, challenges after
 * 90 days (TTL indexes).
 */
import { createHmac, randomBytes } from "crypto";
import jwt, { JwtPayload } from "jsonwebtoken";
import prisma from "@/config/db/prisma";
import logger from "@/utils/chalkLogger";
import { ENV } from "@/validations/envSchema";
import { resolveCorrectIndex } from "@/services/quiz/questionOfTheDay";

export const LIVE_GUEST_COLLECTION = "clip_live_guests";
/** Per-session host setting: `{ _id: <session code>, allowGuests }`. No row = guests allowed. */
export const LIVE_SETTINGS_COLLECTION = "clip_live_settings";
export const GUESTS_OFF_MESSAGE =
  "This quiz is for Learnrithm accounts only. Create a free account or open the app to join.";
export const CHALLENGE_COLLECTION = "quiz_challenges";
export const CHALLENGE_ATTEMPT_COLLECTION = "quiz_challenge_attempts";

export const MAX_GUESTS_PER_SESSION = 300;
export const MAX_ATTEMPTS_PER_CHALLENGE = 500;
/** Attempts beyond this many on one challenge stop pushing the challenger. */
export const MAX_CHALLENGE_PUSHES = 25;
export const MAX_CHALLENGE_QUESTIONS = 30;
export const NICKNAME_MAX = 20;
const GUEST_TOKEN_HOURS = 12;
const GUEST_RETENTION_MS = 24 * 60 * 60 * 1000;
const CHALLENGE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const TOKEN_AUDIENCE = "clip-live-guest";
const PUBLIC_WEB_URL = "https://app.learnrithm.com";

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
      createIndexes: LIVE_GUEST_COLLECTION,
      indexes: [
        { key: { expiresAt: 1 }, name: "expiresAt_ttl", expireAfterSeconds: 0 },
        { key: { code: 1 }, name: "code" },
      ],
    });
    await runCommand({
      createIndexes: CHALLENGE_COLLECTION,
      indexes: [
        { key: { expiresAt: 1 }, name: "expiresAt_ttl", expireAfterSeconds: 0 },
        { key: { quizResultId: 1 }, name: "quizResultId" },
      ],
    });
    await runCommand({
      createIndexes: CHALLENGE_ATTEMPT_COLLECTION,
      indexes: [
        { key: { expiresAt: 1 }, name: "expiresAt_ttl", expireAfterSeconds: 0 },
        { key: { challengeId: 1 }, name: "challengeId" },
      ],
    });
  } catch (err) {
    logger.warn("ClipGrowth", `Index ensure failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function find<T>(collection: string, filter: Record<string, unknown>, limit: number): Promise<T[]> {
  const res = (await runCommand({ find: collection, filter, limit, batchSize: limit })) as {
    cursor?: { firstBatch?: T[] };
  };
  return res?.cursor?.firstBatch ?? [];
}

// ─── pure helpers ────────────────────────────────────────────────────────────

export class ClipError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

function clean(s: unknown): string {
  return String(s ?? "").replace(/\s+/g, " ").trim();
}

/** Letters, digits, spaces and a little punctuation; 1–20 characters. Null when nothing usable is left. */
export function cleanNickname(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const name = clean(raw.replace(/[^\p{L}\p{N} ._'-]/gu, "")).slice(0, NICKNAME_MAX).trim();
  return name.length > 0 ? name : null;
}

export function firstName(name: unknown, fallback = "A friend"): string {
  const first = clean(name).split(" ")[0] ?? "";
  // An email used as a name is not shown publicly.
  if (!first || first.includes("@")) return fallback;
  return first.slice(0, NICKNAME_MAX);
}

export interface PlayableQuestion {
  question: string;
  options: string[];
  correctIndex: number;
  explanation: string;
}

/** Keep only multiple-choice questions whose stored answer resolves to an option. */
export function toPlayable(raw: unknown): PlayableQuestion[] {
  const out: PlayableQuestion[] = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    let q = item as Record<string, unknown> | null;
    if (typeof item === "string") {
      try {
        q = JSON.parse(item);
      } catch {
        q = null;
      }
    }
    if (!q || typeof q !== "object") continue;
    const question = clean(q.question);
    const options = Array.isArray(q.options) ? (q.options as unknown[]).map(clean) : [];
    if (!question || options.length < 2 || options.length > 6 || options.some((o) => !o)) continue;
    const correctIndex = resolveCorrectIndex(options, q.correctAnswer);
    if (correctIndex < 0) continue;
    out.push({ question, options, correctIndex, explanation: clean(q.explanation) });
  }
  return out;
}

export function publicQuestions(qs: PlayableQuestion[]): Array<{ index: number; question: string; options: string[] }> {
  return qs.map((q, index) => ({ index, question: q.question, options: q.options }));
}

function parseParticipants(raw: unknown): Array<Record<string, unknown>> {
  return (Array.isArray(raw) ? raw : [])
    .map((p) => {
      try {
        return typeof p === "string" ? JSON.parse(p) : p;
      } catch {
        return null;
      }
    })
    .filter((p): p is Record<string, unknown> => !!p && typeof p === "object");
}

// ─── guest token ─────────────────────────────────────────────────────────────

function guestKey(): string {
  // Derived key: no other verifier in the API accepts these tokens.
  return createHmac("sha256", ENV.JWT_SECRET).update("clip-live-guest:v1").digest("hex");
}

export function issueGuestToken(code: string, guestId: string, now: Date = new Date()): string {
  const iat = Math.floor(now.getTime() / 1000);
  return jwt.sign({ gid: guestId, code, iat, exp: iat + GUEST_TOKEN_HOURS * 3600 }, guestKey(), {
    audience: TOKEN_AUDIENCE,
  });
}

/** The guest id when the token is valid for this session code, else null. */
export function verifyGuestToken(token: unknown, code: string): string | null {
  if (typeof token !== "string" || !token) return null;
  try {
    const p = jwt.verify(token, guestKey(), { audience: TOKEN_AUDIENCE }) as JwtPayload;
    return p.code === code && typeof p.gid === "string" ? p.gid : null;
  } catch {
    return null;
  }
}

// ─── live quiz guests ────────────────────────────────────────────────────────

export interface LiveGuestDoc {
  _id: string;
  code: string;
  nickname: string;
  /** question index → chosen option index */
  answers: Record<string, number>;
  score: number;
  answered: number;
  createdAtMs: number;
  completedAtMs: number | null;
}

type SessionRow = {
  sessionCode: string;
  title: string | null;
  topic: string | null;
  creatorName: string | null;
  isActive: boolean;
  expiresAt: Date | null;
  timeLimit: bigint | number | null;
  questions: unknown;
  participants: unknown;
};

export function normalizeCode(raw: unknown): string {
  return String(raw ?? "").trim().toUpperCase().slice(0, 12);
}

export function sessionState(s: Pick<SessionRow, "isActive" | "expiresAt">, now: Date = new Date()): "open" | "closed" | "expired" {
  if (!s.isActive) return "closed";
  if (s.expiresAt && s.expiresAt.getTime() < now.getTime()) return "expired";
  return "open";
}

async function loadSession(rawCode: unknown): Promise<SessionRow> {
  const code = normalizeCode(rawCode);
  if (!/^[A-Z0-9]{4,12}$/.test(code)) throw new ClipError(404, "NOT_FOUND", "Quiz not found");
  const session = (await prisma.sharedQuizSession.findUnique({ where: { sessionCode: code } })) as SessionRow | null;
  if (!session) throw new ClipError(404, "NOT_FOUND", "Quiz not found");
  return session;
}

function requireOpen(session: SessionRow, now: Date): void {
  const state = sessionState(session, now);
  if (state !== "open") throw new ClipError(410, state === "closed" ? "CLOSED" : "EXPIRED", "This quiz has ended");
}

/** Whether the host lets people without an account play. Default (and on any lookup failure): yes. */
export async function guestsAllowed(rawCode: unknown): Promise<boolean> {
  try {
    const [row] = await find<{ allowGuests?: boolean }>(LIVE_SETTINGS_COLLECTION, { _id: normalizeCode(rawCode) }, 1);
    return row?.allowGuests !== false;
  } catch (err) {
    logger.warn("ClipGrowth", `Guest setting lookup failed: ${err instanceof Error ? err.message : String(err)}`);
    return true;
  }
}

/** Store the host's choice. Callers check ownership first. */
export async function writeGuestsAllowed(rawCode: unknown, allow: boolean, now: Date = new Date()): Promise<void> {
  await runCommand({
    update: LIVE_SETTINGS_COLLECTION,
    updates: [{ q: { _id: normalizeCode(rawCode) }, u: { $set: { allowGuests: allow, updatedAtMs: now.getTime() } }, upsert: true }],
  });
}

/** Host only: "Allow guests" (default) vs "Accounts only" for one live session. */
export async function setGuestsAllowed(user: { id: string; email?: string }, rawCode: unknown, allow: unknown) {
  if (typeof allow !== "boolean") throw new ClipError(400, "INVALID_SETTING", "allowGuests must be true or false");
  const code = normalizeCode(rawCode);
  const session = await prisma.sharedQuizSession.findUnique({
    where: { sessionCode: code },
    select: { sessionCode: true, creatorId: true, creatorEmail: true },
  });
  if (!session) throw new ClipError(404, "NOT_FOUND", "Quiz not found");
  if (session.creatorId !== user.id && session.creatorEmail !== user.email) {
    throw new ClipError(403, "FORBIDDEN", "Only the host can change this");
  }
  await writeGuestsAllowed(session.sessionCode, allow);
  return { code: session.sessionCode, allowGuests: allow };
}

export async function getLiveInfo(rawCode: unknown, now: Date = new Date()) {
  const session = await loadSession(rawCode);
  return {
    code: session.sessionCode,
    title: clean(session.title) || clean(session.topic) || "Live quiz",
    topic: clean(session.topic),
    hostFirstName: firstName(session.creatorName, "Your host"),
    questionCount: toPlayable(session.questions).length,
    timeLimit: session.timeLimit == null ? null : Number(session.timeLimit),
    state: sessionState(session, now),
    guestsAllowed: await guestsAllowed(session.sessionCode),
  };
}

export async function joinLive(rawCode: unknown, rawNickname: unknown, now: Date = new Date()) {
  const nickname = cleanNickname(rawNickname);
  if (!nickname) throw new ClipError(400, "INVALID_NICKNAME", "Enter a nickname");
  const session = await loadSession(rawCode);
  requireOpen(session, now);
  if (!(await guestsAllowed(session.sessionCode))) throw new ClipError(403, "GUESTS_OFF", GUESTS_OFF_MESSAGE);
  const questionCount = toPlayable(session.questions).length;
  if (questionCount === 0) throw new ClipError(409, "NO_QUESTIONS", "This quiz has no questions to play");

  await ensureIndexes();
  const existing = await find<{ _id: string }>(LIVE_GUEST_COLLECTION, { code: session.sessionCode }, MAX_GUESTS_PER_SESSION + 1);
  if (existing.length >= MAX_GUESTS_PER_SESSION) throw new ClipError(429, "SESSION_FULL", "This quiz is full");

  const guestId = `g_${randomBytes(9).toString("base64url")}`;
  const doc = {
    _id: guestId,
    code: session.sessionCode,
    nickname,
    answers: {},
    score: 0,
    answered: 0,
    createdAtMs: now.getTime(),
    completedAtMs: null,
    expiresAt: { $date: new Date(now.getTime() + GUEST_RETENTION_MS).toISOString() },
  };
  await runCommand({ insert: LIVE_GUEST_COLLECTION, documents: [doc] });
  return { guestId, guestToken: issueGuestToken(session.sessionCode, guestId, now), nickname, questionCount };
}

export async function getLiveQuestions(rawCode: unknown, now: Date = new Date()) {
  const session = await loadSession(rawCode);
  requireOpen(session, now);
  return {
    title: clean(session.title) || clean(session.topic) || "Live quiz",
    timeLimit: session.timeLimit == null ? null : Number(session.timeLimit),
    questions: publicQuestions(toPlayable(session.questions)),
  };
}

export async function answerLive(
  rawCode: unknown,
  body: { guestToken?: unknown; questionIndex?: unknown; selectedIndex?: unknown },
  now: Date = new Date()
) {
  const session = await loadSession(rawCode);
  const guestId = verifyGuestToken(body?.guestToken, session.sessionCode);
  if (!guestId) throw new ClipError(401, "INVALID_GUEST", "Join the quiz again");
  requireOpen(session, now);
  if (!(await guestsAllowed(session.sessionCode))) throw new ClipError(403, "GUESTS_OFF", GUESTS_OFF_MESSAGE);

  const questions = toPlayable(session.questions);
  const qi = Number(body?.questionIndex);
  const si = Number(body?.selectedIndex);
  if (!Number.isInteger(qi) || qi < 0 || qi >= questions.length) throw new ClipError(400, "INVALID_QUESTION", "Unknown question");
  const q = questions[qi]!;
  if (!Number.isInteger(si) || si < 0 || si >= q.options.length) throw new ClipError(400, "INVALID_ANSWER", "Unknown option");

  const [guest] = await find<LiveGuestDoc>(LIVE_GUEST_COLLECTION, { _id: guestId, code: session.sessionCode }, 1);
  if (!guest) throw new ClipError(401, "INVALID_GUEST", "Join the quiz again");

  const correct = si === q.correctIndex;
  // First answer per question wins: the claim only matches while it is unanswered.
  const claim = (await runCommand({
    findAndModify: LIVE_GUEST_COLLECTION,
    query: { _id: guestId, [`answers.${qi}`]: { $exists: false } },
    update: { $set: { [`answers.${qi}`]: si }, $inc: { answered: 1, score: correct ? 1 : 0 } },
    new: true,
  })) as { value?: LiveGuestDoc | null };

  let latest = claim?.value ?? null;
  const counted = !!latest;
  if (!latest) latest = (await find<LiveGuestDoc>(LIVE_GUEST_COLLECTION, { _id: guestId }, 1))[0] ?? guest;

  const finished = latest.answered >= questions.length;
  if (counted && finished && latest.completedAtMs == null) {
    await runCommand({
      update: LIVE_GUEST_COLLECTION,
      updates: [{ q: { _id: guestId }, u: { $set: { completedAtMs: now.getTime() } } }],
    });
  }
  const first = latest.answers?.[String(qi)];
  return {
    // Replays report the answer that was actually recorded.
    correct: counted ? correct : first === q.correctIndex,
    correctIndex: q.correctIndex,
    explanation: q.explanation,
    score: latest.score,
    answered: latest.answered,
    total: questions.length,
    finished,
  };
}

export interface GuestParticipant {
  userId: "";
  email: "";
  resultId: "";
  guest: true;
  guestId: string;
  name: string;
  score: number;
  accuracy: number;
  timeSpent: number | null;
  completedAt: string;
}

/**
 * Guests of a session in the participant shape the host leaderboard and the
 * results push already rank. Only guests who answered at least one question.
 * Never throws — a host leaderboard must not fail because of guests.
 */
export async function guestParticipants(rawCode: unknown, questionCount: number): Promise<GuestParticipant[]> {
  try {
    const code = normalizeCode(rawCode);
    const guests = await find<LiveGuestDoc>(LIVE_GUEST_COLLECTION, { code }, MAX_GUESTS_PER_SESSION);
    const total = Math.max(1, questionCount);
    return guests
      .filter((g) => (g.answered ?? 0) > 0)
      .map((g) => {
        const done = g.completedAtMs ?? g.createdAtMs;
        return {
          userId: "" as const,
          email: "" as const,
          resultId: "" as const,
          guest: true as const,
          guestId: g._id,
          name: g.nickname,
          score: g.score ?? 0,
          accuracy: Math.round(((g.score ?? 0) / total) * 100),
          timeSpent: g.completedAtMs ? Math.max(0, Math.round((g.completedAtMs - g.createdAtMs) / 1000)) : null,
          completedAt: new Date(done).toISOString(),
        };
      });
  } catch (err) {
    logger.warn("ClipGrowth", `Guest lookup failed: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

/** Public leaderboard: first names and scores only (never emails). Works after the session closes. */
export async function getLiveLeaderboard(rawCode: unknown, guestToken?: unknown) {
  const session = await loadSession(rawCode);
  const total = toPlayable(session.questions).length;
  const me = verifyGuestToken(guestToken, session.sessionCode);
  const members = parseParticipants(session.participants).map((p) => ({
    id: "",
    name: firstName(p.name, "Player"),
    score: Number(p.score ?? 0) || 0,
    guest: false,
    at: new Date(String(p.completedAt ?? "")).getTime() || 0,
  }));
  const guests = (await guestParticipants(session.sessionCode, total)).map((g) => ({
    id: g.guestId,
    name: g.name,
    score: g.score,
    guest: true,
    at: new Date(g.completedAt).getTime(),
  }));
  const ranked = [...members, ...guests]
    .sort((a, b) => b.score - a.score || a.at - b.at)
    .map((r, i) => ({ rank: i + 1, name: r.name, score: r.score, total, guest: r.guest, you: !!me && r.id === me }));
  const you = ranked.find((r) => r.you) ?? null;
  return {
    title: clean(session.title) || clean(session.topic) || "Live quiz",
    state: sessionState(session),
    players: ranked.length,
    rows: ranked.slice(0, 20),
    you,
  };
}

// ─── challenges ──────────────────────────────────────────────────────────────

export interface ChallengeDoc {
  _id: string;
  quizResultId: string;
  challengerId: string;
  challengerFirstName: string;
  challengerScore: number;
  title: string;
  topic: string;
  questions: PlayableQuestion[];
  attempts: number;
  createdAtMs: number;
}

export function challengeUrl(id: string): string {
  return `${PUBLIC_WEB_URL}/challenge/${id}`;
}

async function findChallenge(rawId: unknown): Promise<ChallengeDoc> {
  const id = String(rawId ?? "");
  if (!/^[A-Za-z0-9_-]{6,32}$/.test(id)) throw new ClipError(404, "NOT_FOUND", "Challenge not found");
  const [doc] = await find<ChallengeDoc>(CHALLENGE_COLLECTION, { _id: id }, 1);
  if (!doc) throw new ClipError(404, "NOT_FOUND", "Challenge not found");
  return doc;
}

export async function createChallenge(user: { id: string; name?: string | null }, quizResultId: unknown, now: Date = new Date()) {
  const rid = String(quizResultId ?? "");
  if (!/^[a-f0-9]{24}$/i.test(rid)) throw new ClipError(400, "INVALID_RESULT", "quizResultId is required");
  const result = await prisma.quizResult.findUnique({
    where: { id: rid },
    select: { id: true, userId: true, topic: true, questions: true },
  });
  if (!result || result.userId !== user.id) throw new ClipError(404, "NOT_FOUND", "Quiz result not found");

  await ensureIndexes();
  // One link per result: sharing twice gives the same challenge.
  const [existing] = await find<ChallengeDoc>(CHALLENGE_COLLECTION, { quizResultId: rid, challengerId: user.id }, 1);
  if (existing) return { challengeId: existing._id, url: challengeUrl(existing._id) };

  // Score is counted over the questions that made it into the challenge, so
  // both sides are compared on exactly the same set.
  const rows = (Array.isArray(result.questions) ? result.questions : []) as Array<Record<string, unknown>>;
  const questions: PlayableQuestion[] = [];
  let challengerScore = 0;
  for (const row of rows) {
    if (questions.length >= MAX_CHALLENGE_QUESTIONS) break;
    const [q] = toPlayable([row]);
    if (!q) continue;
    questions.push(q);
    const chosen = row.selectedAnswer == null ? -1 : resolveCorrectIndex(q.options, row.selectedAnswer);
    if (row.isCorrect === true || (row.isCorrect == null && chosen === q.correctIndex)) challengerScore++;
  }
  if (questions.length === 0) throw new ClipError(422, "NO_QUESTIONS", "This quiz has no multiple-choice questions to share");

  let name = user.name;
  if (!name) {
    const u = await prisma.user.findUnique({ where: { id: user.id }, select: { name: true } });
    name = (u as { name?: string | null } | null)?.name ?? null;
  }
  const topic = clean(result.topic) || "Quiz";
  const id = randomBytes(8).toString("base64url");
  await runCommand({
    insert: CHALLENGE_COLLECTION,
    documents: [
      {
        _id: id,
        quizResultId: rid,
        challengerId: user.id,
        challengerFirstName: firstName(name),
        challengerScore,
        title: `${topic} challenge`,
        topic,
        questions,
        attempts: 0,
        createdAtMs: now.getTime(),
        expiresAt: { $date: new Date(now.getTime() + CHALLENGE_RETENTION_MS).toISOString() },
      },
    ],
  });
  return { challengeId: id, url: challengeUrl(id) };
}

export async function getChallenge(rawId: unknown) {
  const c = await findChallenge(rawId);
  return {
    id: c._id,
    title: c.title,
    topic: c.topic,
    challengerFirstName: c.challengerFirstName,
    challengerScore: c.challengerScore,
    total: c.questions.length,
    attempts: c.attempts ?? 0,
    questions: publicQuestions(c.questions),
  };
}

export async function attemptChallenge(rawId: unknown, body: { nickname?: unknown; answers?: unknown }, now: Date = new Date()) {
  const nickname = cleanNickname(body?.nickname);
  if (!nickname) throw new ClipError(400, "INVALID_NICKNAME", "Enter a nickname");
  const c = await findChallenge(rawId);
  const answers = Array.isArray(body?.answers) ? (body.answers as unknown[]) : null;
  if (!answers || answers.length !== c.questions.length) {
    throw new ClipError(400, "INVALID_ANSWERS", `Send one answer for each of the ${c.questions.length} questions`);
  }
  if ((c.attempts ?? 0) >= MAX_ATTEMPTS_PER_CHALLENGE) throw new ClipError(429, "CHALLENGE_FULL", "This challenge has been taken too many times");

  const picked = c.questions.map((q, i) => {
    const a = Number(answers[i]);
    // null / out of range = skipped, graded wrong
    return Number.isInteger(a) && a >= 0 && a < q.options.length ? a : -1;
  });
  const perQuestion = c.questions.map((q, i) => ({
    correct: picked[i] === q.correctIndex,
    correctIndex: q.correctIndex,
    explanation: q.explanation,
  }));
  const score = perQuestion.filter((p) => p.correct).length;
  const total = c.questions.length;

  const previous = await find<{ score: number }>(CHALLENGE_ATTEMPT_COLLECTION, { challengeId: c._id }, MAX_ATTEMPTS_PER_CHALLENGE);
  // Rank among everyone who has played, the challenger included.
  const rank = 1 + [c.challengerScore, ...previous.map((p) => Number(p.score ?? 0))].filter((s) => s > score).length;
  const players = previous.length + 2;

  const attemptId = `a_${randomBytes(9).toString("base64url")}`;
  await runCommand({
    insert: CHALLENGE_ATTEMPT_COLLECTION,
    documents: [
      {
        _id: attemptId,
        challengeId: c._id,
        nickname,
        answers: picked,
        score,
        total,
        createdAtMs: now.getTime(),
        expiresAt: { $date: new Date(now.getTime() + CHALLENGE_RETENTION_MS).toISOString() },
      },
    ],
  });
  await runCommand({ update: CHALLENGE_COLLECTION, updates: [{ q: { _id: c._id }, u: { $inc: { attempts: 1 } } }] });

  if (previous.length < MAX_CHALLENGE_PUSHES) {
    void import("@/services/notifications/studyPushes.js")
      .then((m) =>
        m.notifyChallengeTaken({
          challengerId: c.challengerId,
          attemptId,
          resultId: c.quizResultId,
          nickname,
          score,
          total,
          challengerScore: c.challengerScore,
          topic: c.topic,
        })
      )
      .catch(() => {
        /* a push never fails the attempt */
      });
  }

  return {
    attemptId,
    score,
    total,
    challengerScore: c.challengerScore,
    challengerFirstName: c.challengerFirstName,
    perQuestion,
    rank,
    players,
  };
}
