/**
 * Developer API data access: partners, API keys, usage counters, request
 * logs, end users and the credit ledger. All logic is written against `Coll`
 * (collections.ts), so tests run it on the in-memory implementation.
 *
 * Money is kept in micro-dollars (1 USD = 1,000,000) as integers.
 */
import type { VideoRef } from './videos';
import crypto from 'node:crypto';
import { MemoryColl, MongoColl, type Coll, type Doc } from './collections';

export type BillingMode = 'free' | 'credits';

export interface Partner {
  _id: string;
  name: string;
  email: string | null;
  /** ISO country code; decides the funding provider (Paystack in Africa, Polar elsewhere). */
  country: string | null;
  enabled: boolean;
  /** free: we cover the cost, bounded by caps. credits: each request is paid from the balance. */
  billingMode: BillingMode;
  balanceMicros: number;
  dailyMessageCap: number;
  perUserDailyCap: number;
  /** Sites allowed to embed the widget (empty = none). */
  allowedOrigins: string[];
  /** When set, secret keys work only from these IPs. */
  ipAllowlist: string[];
  /** Keep message text in request logs (off = metadata only). */
  logContent: boolean;
  widgetColor: string | null;
  /** Where events are sent (https), and the signing secret, encrypted (see webhooks.ts). */
  webhookUrl?: string | null;
  webhookSecret?: string | null;
  /** The events this account wants. Missing or null: all of them (how every account started). */
  webhookEvents?: string[] | null;
  createdAt: number;
}

export interface FlashcardDeck {
  _id: string;
  partnerId: string;
  endUserId: string;
  title: string;
  topic: string | null;
  level: string | null;
  cardCount: number;
  createdAt: number;
}
export interface Flashcard {
  _id: string;
  partnerId: string;
  endUserId: string;
  deckId: string;
  order: number;
  front: string;
  back: string;
  concept: string;
  reviews: number;
  lastRating: 'again' | 'hard' | 'good' | 'easy' | null;
  lastReviewedAt: number | null;
  createdAt: number;
}

/** A timed paper for one student, drawn from the questions of the partner's documents. */
export interface Exam {
  _id: string;
  partnerId: string;
  endUserId: string;
  title: string;
  exam: string | null;
  questionIds: string[];
  durationMinutes: number;
  passPercent: number | null;
  startedAt: number;
  endsAt: number;
  submittedAt: number | null;
  result: {
    score: number;
    total: number;
    percent: number;
    passed: boolean | null;
    unanswered: number;
    timedOut: boolean;
    timeTakenSec: number;
    byConcept: Array<{ concept: string; correct: number; total: number; percent: number }>;
    answers: Array<{ questionId: string; answerIndex: number | null }>;
  } | null;
}

export interface StudyTask {
  id: string;
  type: 'learn' | 'practise' | 'review' | 'revise' | 'mock_exam';
  topic: string;
  minutes: number;
  reason: string;
}
export interface StudyPlanDay {
  date: string;
  weekday: string;
  tasks: StudyTask[];
}
/** A day-by-day timetable up to an exam date. */
export interface StudyPlan {
  _id: string;
  partnerId: string;
  endUserId: string;
  title: string;
  exam: string | null;
  examDate: string;
  timezone: string;
  dailyMinutes: number;
  restDays: string[];
  topics: string[];
  days: StudyPlanDay[];
  unscheduled: string[];
  completed: string[];
  createdAt: number;
}

/** Days in a row a student has done some learning. */
export interface Streak {
  _id: string;
  partnerId: string;
  endUserId: string;
  /** IANA zone the days are counted in. */
  timezone: string;
  current: number;
  longest: number;
  /** YYYY-MM-DD of the last active day, in `timezone`. */
  lastDay: string;
  activeDays: number;
  updatedAt: number;
}

/** Questions from a document, given to a list of students. */
export interface Assignment {
  _id: string;
  partnerId: string;
  title: string;
  instructions: string | null;
  documentId: string;
  topic: string;
  questionIds: string[];
  userIds: string[];
  dueAt: number | null;
  createdAt: number;
}
export interface AssignmentSubmission {
  _id: string;
  assignmentId: string;
  partnerId: string;
  endUserId: string;
  score: number;
  total: number;
  percent: number;
  late: boolean;
  submittedAt: number;
  attemptId: string | null;
}

/** The outcome of sending one event to a partner's webhook. */
export interface WebhookDelivery {
  _id: string;
  partnerId: string;
  eventId: string;
  type: string;
  url: string;
  status: 'delivered' | 'failed';
  httpStatus: number | null;
  attempts: number;
  ms: number;
  error: string | null;
  at: number;
}

export interface ApiKey {
  _id: string;
  partnerId: string;
  name: string;
  hash: string;
  /** What the dashboard shows: "lrn_live_AbCd…wXyZ". */
  display: string;
  createdAt: number;
  expiresAt: number | null;
  revokedAt: number | null;
  lastUsedAt: number | null;
}

export interface RequestLog {
  _id: string;
  partnerId: string;
  keyId: string;
  endUserId: string;
  at: number;
  model: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  costMicros: number;
  latencyMs: number;
  status: 'ok' | 'error';
  error: string | null;
  stream: boolean;
  via: 'key' | 'session';
  /** What was done. Older rows have none and are chats. */
  kind?: 'chat' | 'questions' | 'course' | 'flashcards' | 'snap';
  input: string | null;
  output: string | null;
}

export interface EndUser {
  _id: string;
  partnerId: string;
  endUserId: string;
  email: string | null;
  name: string | null;
  messages: number;
  promptTokens: number;
  completionTokens: number;
  costMicros: number;
  firstSeenAt: number;
  lastSeenAt: number;
  /** Topics this student finds hard: sent by the partner or picked up in chat. */
  weakTopics: WeakTopic[];
}

export interface WeakTopic {
  topic: string;
  source: 'partner' | 'chat' | 'quiz';
  at: number;
}

/** A saved conversation, so a partner can send one message at a time. */
export interface ChatSession {
  _id: string;
  partnerId: string;
  endUserId: string;
  sessionId: string;
  messages: Array<{ role: 'user' | 'assistant'; content: string; at: number }>;
  createdAt: number;
  updatedAt: number;
}

export interface DailyUsage {
  _id: string;
  partnerId: string;
  day: string;
  messages: number;
  promptTokens: number;
  completionTokens: number;
  costMicros: number;
}

export interface LedgerEntry {
  _id: string;
  partnerId: string;
  type: 'topup' | 'grant';
  amountMicros: number;
  provider: 'paystack' | 'polar' | 'admin';
  note: string | null;
  at: number;
  /** Payments only, for the receipt: the provider's reference, what was charged and what we asked for (minor units). */
  reference?: string;
  paidMinor?: number;
  paidCurrency?: string;
  askedMinor?: number;
}

export interface PendingTopup {
  _id: string;
  partnerId: string;
  provider: 'paystack' | 'polar';
  creditMicros: number;
  /** Amount we asked the provider to charge, in its minor units. */
  expectedMinor: number;
  status: 'pending' | 'credited' | 'failed';
  at: number;
}

/** A person who signs in to the developer dashboard; owns one partner account. */
export interface DevAccount {
  _id: string;
  email: string;
  name: string;
  /** Argon2id PHC string. */
  passwordHash: string;
  partnerId: string;
  createdAt: number;
  lastLoginAt: number | null;
  /** When the address was confirmed. Null: not yet. Missing: an account from before confirmation existed (treated as confirmed). */
  emailVerifiedAt?: number | null;
}

/** A one-time link sent by email. Only the SHA-256 of the token is stored. */
export interface EmailToken {
  _id: string;
  accountId: string;
  kind: 'verify' | 'reset';
  createdAt: number;
  expiresAt: number;
  usedAt: number | null;
}

export interface DashSession {
  /** SHA-256 of the session token. */
  _id: string;
  accountId: string;
  partnerId: string;
  createdAt: number;
  expiresAt: number;
}

/** Notes a partner sent for a student: the extracted text only, never the file. */
export interface LearnDocument {
  _id: string;
  partnerId: string;
  endUserId: string;
  filename: string;
  topic: string;
  level: string | null;
  text: string;
  textLength: number;
  truncated: boolean;
  createdAt: number;
}

export interface CourseLesson {
  id: string;
  title: string;
  concept: string;
  /** Null until the lesson has been written. */
  content: string | null;
  keyPoints: string[];
  check: { question: string; options: string[]; answerIndex: number; explanation: string } | null;
  /** A short video on the lesson's idea, when one was found. */
  video?: VideoRef | null;
}

/** A course written for one student. Built in the background; lessons fill in as modules finish. */
export interface Course {
  _id: string;
  partnerId: string;
  endUserId: string;
  title: string;
  description: string;
  topic: string | null;
  level: string | null;
  status: 'generating' | 'ready' | 'failed';
  error: { code: string; message: string } | null;
  modules: Array<{ id: string; title: string; lessons: CourseLesson[] }>;
  /** Ids of the lessons the student has finished. */
  completed: string[];
  lessonsTotal: number;
  lessonsReady: number;
  totalTokens: number;
  costMicros: number;
  createdAt: number;
  updatedAt: number;
}

export interface LearnQuestion {
  _id: string;
  partnerId: string;
  endUserId: string;
  documentId: string;
  order: number;
  question: string;
  options: string[];
  answerIndex: number;
  explanation: string;
  difficulty: 'easy' | 'medium' | 'hard';
  /** The single idea this question tests; mastery is tracked per concept. */
  concept: string;
  /** A short video that explains the idea, when one was found (see videos.ts). */
  video?: VideoRef | null;
  createdAt: number;
}

/** One observation of a student on a concept: the raw material of mastery. */
export interface Evidence {
  _id: string;
  partnerId: string;
  endUserId: string;
  conceptKey: string;
  concept: string;
  subject: string | null;
  correct: boolean | null;
  score: number | null;
  difficulty: string | null;
  /** Options on a multiple-choice question (null when open or unknown). */
  choices?: number | null;
  weight: number;
  source: 'quiz' | 'partner';
  sourceId: string | null;
  at: number;
}

/** Latest mastery of one student on one concept (rebuilt from evidence on every write). */
export interface MasterySnapshot {
  _id: string;
  partnerId: string;
  endUserId: string;
  conceptKey: string;
  concept: string;
  subject: string | null;
  mastery: number;
  confidence: number;
  attempts: number;
  correct: number;
  incorrect: number;
  /** Probability the concept is learned, and probability it is still remembered. */
  learned: number;
  retention: number;
  stabilityDays: number;
  spacedDays: number;
  nextReviewAt: number;
  trend: 'improving' | 'stable' | 'declining';
  lastPracticed: number | null;
  updatedAt: number;
}

export interface Attempt {
  _id: string;
  partnerId: string;
  endUserId: string;
  documentId: string | null;
  score: number;
  total: number;
  results: Array<{ questionId: string; concept: string; correct: boolean; answerIndex: number | null }>;
  at: number;
}

export const LOG_RETENTION_MS = 30 * 24 * 3_600_000;
const PRUNE_EVERY_MS = 3_600_000;

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(12).toString('hex')}`;
}

export function dayOf(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

export interface Colls {
  partners: Coll;
  keys: Coll;
  daily: Coll;
  userDaily: Coll;
  logs: Coll;
  endUsers: Coll;
  ledger: Coll;
  topups: Coll;
  accounts: Coll;
  sessions: Coll;
  chatSessions: Coll;
  documents: Coll;
  questions: Coll;
  evidence: Coll;
  mastery: Coll;
  attempts: Coll;
  courses: Coll;
  emailTokens: Coll;
  webhookDeliveries: Coll;
  streaks: Coll;
  assignments: Coll;
  assignmentSubmissions: Coll;
  decks: Coll;
  flashcards: Coll;
  exams: Coll;
  studyPlans: Coll;
  errors: Coll;
}

export class DevStore {
  private lastPrune = 0;
  private lastSessionPrune = 0;
  constructor(private readonly c: Colls) {}

  /** Direct collection access for the learning module (documents, questions, evidence, mastery, attempts). */
  get colls(): Colls {
    return this.c;
  }

  // ── Partners ──────────────────────────────────────────────────────────────
  async createPartner(input: Partial<Partner> & { name: string }, now = Date.now()): Promise<Partner> {
    const partner: Partner = {
      _id: newId('dp'),
      name: input.name,
      email: input.email ?? null,
      country: input.country ?? null,
      enabled: input.enabled ?? true,
      billingMode: input.billingMode ?? 'free',
      balanceMicros: 0,
      dailyMessageCap: input.dailyMessageCap ?? 2000,
      perUserDailyCap: input.perUserDailyCap ?? 50,
      allowedOrigins: input.allowedOrigins ?? [],
      ipAllowlist: input.ipAllowlist ?? [],
      logContent: input.logContent ?? true,
      widgetColor: input.widgetColor ?? null,
      createdAt: now,
    };
    await this.c.partners.insert(partner);
    return partner;
  }
  getPartner(id: string): Promise<Partner | null> {
    return this.c.partners.findOne({ _id: id }) as Promise<Partner | null>;
  }
  listPartners(): Promise<Partner[]> {
    return this.c.partners.find({}, { sort: { createdAt: -1 }, limit: 500 }) as Promise<Partner[]>;
  }
  updatePartner(id: string, patch: Partial<Omit<Partner, '_id' | 'balanceMicros' | 'createdAt'>>): Promise<Partner | null> {
    return this.c.partners.findAndModify({ _id: id }, { $set: patch }) as Promise<Partner | null>;
  }
  /** Atomic balance change; returns the balance after it (null for an unknown partner). */
  async adjustBalance(id: string, deltaMicros: number): Promise<number | null> {
    const doc = await this.c.partners.findAndModify({ _id: id }, { $inc: { balanceMicros: Math.round(deltaMicros) } });
    return doc ? (doc.balanceMicros as number) : null;
  }

  // ── Keys ──────────────────────────────────────────────────────────────────
  async createKey(key: Omit<ApiKey, 'revokedAt' | 'lastUsedAt'>): Promise<ApiKey> {
    const doc: ApiKey = { ...key, revokedAt: null, lastUsedAt: null };
    await this.c.keys.insert(doc);
    return doc;
  }
  findKeyByHash(hash: string): Promise<ApiKey | null> {
    return this.c.keys.findOne({ hash }) as Promise<ApiKey | null>;
  }
  getKey(id: string): Promise<ApiKey | null> {
    return this.c.keys.findOne({ _id: id }) as Promise<ApiKey | null>;
  }
  listKeys(partnerId: string): Promise<ApiKey[]> {
    return this.c.keys.find({ partnerId }, { sort: { createdAt: -1 }, limit: 200 }) as Promise<ApiKey[]>;
  }
  revokeKey(id: string, now = Date.now()): Promise<ApiKey | null> {
    return this.c.keys.findAndModify({ _id: id }, { $set: { revokedAt: now } }) as Promise<ApiKey | null>;
  }
  async touchKey(id: string, now = Date.now()): Promise<void> {
    await this.c.keys.findAndModify({ _id: id }, { $set: { lastUsedAt: now } });
  }

  // ── Counters ──────────────────────────────────────────────────────────────
  /** Adds to a partner's (or `global`) day counter and returns the totals after it. */
  async bumpDaily(partnerId: string, day: string, inc: Partial<Record<'messages' | 'promptTokens' | 'completionTokens' | 'costMicros', number>>): Promise<DailyUsage> {
    return (await this.c.daily.findAndModify(
      { _id: `${partnerId}:${day}` },
      { $inc: inc as Record<string, number>, $setOnInsert: { partnerId, day } },
      true,
    )) as DailyUsage;
  }
  /** Adds to one end user's message count for the day and returns the count after it. */
  async bumpUserDaily(partnerId: string, endUserId: string, day: string, by: number): Promise<number> {
    const doc = await this.c.userDaily.findAndModify(
      { _id: `${partnerId}:${day}:${endUserId}` },
      { $inc: { messages: by }, $setOnInsert: { partnerId, day } },
      true,
    );
    return (doc?.messages as number) ?? 0;
  }
  listDaily(partnerId: string, sinceDay: string): Promise<DailyUsage[]> {
    return this.c.daily.find({ partnerId, day: { $gte: sinceDay } }, { sort: { day: 1 }, limit: 400 }) as Promise<DailyUsage[]>;
  }

  // ── Logs and end users ────────────────────────────────────────────────────
  async insertLog(log: RequestLog): Promise<void> {
    await this.c.logs.insert(log);
    if (log.at - this.lastPrune > PRUNE_EVERY_MS) {
      this.lastPrune = log.at;
      const cutoff = log.at - LOG_RETENTION_MS;
      void this.c.logs.deleteMany({ at: { $lt: cutoff } }).catch(() => undefined);
      void this.c.userDaily.deleteMany({ day: { $lt: dayOf(cutoff) } }).catch(() => undefined);
    }
  }
  listLogs(partnerId: string, opts: { before?: number; limit?: number; endUserId?: string } = {}): Promise<RequestLog[]> {
    const filter: Record<string, unknown> = { partnerId };
    if (opts.before) filter.at = { $lt: opts.before };
    if (opts.endUserId) filter.endUserId = opts.endUserId;
    return this.c.logs.find(filter, { sort: { at: -1 }, limit: opts.limit ?? 50 }) as Promise<RequestLog[]>;
  }
  async recordEndUser(
    partnerId: string,
    endUserId: string,
    profile: { email?: string | null; name?: string | null },
    inc: { messages: number; promptTokens: number; completionTokens: number; costMicros: number },
    now = Date.now(),
  ): Promise<void> {
    const set: Record<string, unknown> = { lastSeenAt: now };
    if (profile.email) set.email = profile.email;
    if (profile.name) set.name = profile.name;
    await this.c.endUsers.findAndModify(
      { _id: `${partnerId}:${endUserId}` },
      { $set: set, $inc: inc, $setOnInsert: { partnerId, endUserId, firstSeenAt: now } },
      true,
    );
  }
  async listEndUsers(partnerId: string, opts: { limit?: number; skip?: number; sort?: 'recent' | 'cost' | 'messages' } = {}): Promise<EndUser[]> {
    const sort: Record<string, 1 | -1> = { [opts.sort === 'cost' ? 'costMicros' : opts.sort === 'messages' ? 'messages' : 'lastSeenAt']: -1 };
    const rows = await this.c.endUsers.find({ partnerId }, { sort, limit: opts.limit ?? 50, skip: opts.skip ?? 0 });
    return rows.map(fillEndUser);
  }
  async getEndUser(partnerId: string, endUserId: string): Promise<EndUser | null> {
    const row = await this.c.endUsers.findOne({ _id: `${partnerId}:${endUserId}` });
    return row ? fillEndUser(row) : null;
  }

  // ── Chat sessions and weak topics ────────────────────────────────────────
  getChatSession(partnerId: string, sessionId: string): Promise<ChatSession | null> {
    return this.c.chatSessions.findOne({ _id: `${partnerId}:${sessionId}` }) as Promise<ChatSession | null>;
  }
  async saveChatSession(session: ChatSession): Promise<void> {
    const { _id, partnerId, endUserId, sessionId, createdAt, ...rest } = session;
    await this.c.chatSessions.findAndModify({ _id }, { $set: rest, $setOnInsert: { partnerId, endUserId, sessionId, createdAt } }, true);
    if (session.updatedAt - this.lastSessionPrune > PRUNE_EVERY_MS) {
      this.lastSessionPrune = session.updatedAt;
      void this.c.chatSessions.deleteMany({ updatedAt: { $lt: session.updatedAt - LOG_RETENTION_MS } }).catch(() => undefined);
    }
  }
  async deleteChatSession(partnerId: string, sessionId: string): Promise<void> {
    await this.c.chatSessions.deleteMany({ _id: `${partnerId}:${sessionId}` });
  }
  async setWeakTopics(partnerId: string, endUserId: string, weakTopics: WeakTopic[], now = Date.now()): Promise<void> {
    await this.c.endUsers.findAndModify(
      { _id: `${partnerId}:${endUserId}` },
      { $set: { weakTopics }, $setOnInsert: { partnerId, endUserId, firstSeenAt: now, lastSeenAt: now } },
      true,
    );
  }

  // ── Dashboard accounts ───────────────────────────────────────────────────
  /** False when the email already has an account. */
  createAccount(account: DevAccount): Promise<boolean> {
    return this.c.accounts.insert(account);
  }
  getAccount(id: string): Promise<DevAccount | null> {
    return this.c.accounts.findOne({ _id: id }) as Promise<DevAccount | null>;
  }
  /** The sign-in account of a partner (the first one created), for emails about the account. */
  async accountForPartner(partnerId: string): Promise<DevAccount | null> {
    return ((await this.c.accounts.find({ partnerId }, { sort: { createdAt: 1 }, limit: 1 }))[0] as DevAccount | undefined) ?? null;
  }
  async updateAccount(id: string, patch: Partial<Pick<DevAccount, 'passwordHash' | 'lastLoginAt' | 'name' | 'emailVerifiedAt'>>): Promise<void> {
    await this.c.accounts.findAndModify({ _id: id }, { $set: patch });
  }
  async createSession(session: DashSession): Promise<void> {
    await this.c.sessions.insert(session);
    void this.c.sessions.deleteMany({ expiresAt: { $lt: session.createdAt } }).catch(() => undefined);
  }
  getSession(id: string): Promise<DashSession | null> {
    return this.c.sessions.findOne({ _id: id }) as Promise<DashSession | null>;
  }
  async deleteSession(id: string): Promise<void> {
    await this.c.sessions.deleteMany({ _id: id });
  }
  async deleteSessionsFor(accountId: string): Promise<void> {
    await this.c.sessions.deleteMany({ accountId });
  }

  // ── Credits ───────────────────────────────────────────────────────────────
  /**
   * Credits the balance once per ledger id (the payment reference). Returns
   * false when that id was already credited, so provider retries are harmless.
   */
  async credit(entry: LedgerEntry): Promise<boolean> {
    if (!(await this.c.ledger.insert(entry))) return false;
    await this.adjustBalance(entry.partnerId, entry.amountMicros);
    return true;
  }
  getLedgerEntry(id: string): Promise<LedgerEntry | null> {
    return this.c.ledger.findOne({ _id: id }) as Promise<LedgerEntry | null>;
  }
  listLedger(partnerId: string, limit = 50): Promise<LedgerEntry[]> {
    return this.c.ledger.find({ partnerId }, { sort: { at: -1 }, limit }) as Promise<LedgerEntry[]>;
  }
  async createTopup(topup: PendingTopup): Promise<void> {
    await this.c.topups.insert(topup);
  }
  getTopup(reference: string): Promise<PendingTopup | null> {
    return this.c.topups.findOne({ _id: reference }) as Promise<PendingTopup | null>;
  }
  listPendingTopups(partnerId: string, limit = 5): Promise<PendingTopup[]> {
    return this.c.topups.find({ partnerId, status: 'pending' }, { sort: { at: -1 }, limit }) as Promise<PendingTopup[]>;
  }
  async setTopupStatus(reference: string, status: PendingTopup['status']): Promise<void> {
    await this.c.topups.findAndModify({ _id: reference }, { $set: { status } });
  }
}

function fillEndUser(row: Doc): EndUser {
  return {
    email: null,
    name: null,
    messages: 0,
    promptTokens: 0,
    completionTokens: 0,
    costMicros: 0,
    weakTopics: [] as WeakTopic[],
    ...row,
  } as EndUser;
}

// The admin dashboard deletes an account by clearing every collection listed here (its lib/developer-delete.ts):
// add a new collection there too, or deleted accounts leave its rows behind.
const NAMES: Record<keyof Colls, string> = {
  partners: 'devapi_partners',
  keys: 'devapi_keys',
  daily: 'devapi_usage_daily',
  userDaily: 'devapi_user_daily',
  logs: 'devapi_logs',
  endUsers: 'devapi_end_users',
  ledger: 'devapi_ledger',
  topups: 'devapi_topups',
  accounts: 'devapi_accounts',
  sessions: 'devapi_dash_sessions',
  chatSessions: 'devapi_chat_sessions',
  documents: 'devapi_documents',
  questions: 'devapi_questions',
  evidence: 'devapi_evidence',
  mastery: 'devapi_mastery',
  attempts: 'devapi_attempts',
  courses: 'devapi_courses',
  emailTokens: 'devapi_email_tokens',
  webhookDeliveries: 'devapi_webhook_deliveries',
  streaks: 'devapi_streaks',
  assignments: 'devapi_assignments',
  assignmentSubmissions: 'devapi_assignment_submissions',
  decks: 'devapi_decks',
  flashcards: 'devapi_flashcards',
  exams: 'devapi_exams',
  studyPlans: 'devapi_study_plans',
  errors: 'devapi_errors',
};

function build(make: (name: string) => Coll): DevStore {
  const c = {} as Colls;
  for (const key of Object.keys(NAMES) as Array<keyof Colls>) c[key] = make(NAMES[key]);
  return new DevStore(c);
}

export function createMemoryStore(): DevStore {
  return build(() => new MemoryColl());
}

let active: DevStore | null = null;
export function devStore(): DevStore {
  if (!active) active = build((name) => new MongoColl(name));
  return active;
}
/** Tests swap in a memory store. */
export function setDevStore(store: DevStore | null): void {
  active = store;
}
