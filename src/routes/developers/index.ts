/**
 * Learnrithm AI for Developers: the public API other apps call.
 *
 *   POST /developers/v1/chat              Kito tutor reply (JSON or SSE stream)
 *   POST /developers/v1/sessions          one-hour end-user token for the widget
 *   GET  /developers/v1/usage             tokens, messages and cost per day
 *   GET  /developers/v1/logs              request logs
 *   GET  /developers/v1/users[/:id]       per end user: email, name, messages, tokens, cost
 *   GET  /developers/v1/balance           API credits + recent top-ups
 *   POST /developers/v1/billing/checkout  add credits (Paystack in Africa, Polar elsewhere)
 *   /developers/admin/*                   partners, keys, grants (x-admin-key)
 *   /developers/widget.js, /widget/frame  the embeddable chat widget
 *
 * Mounted in server.ts BEFORE the browser-oriented middleware (CORS whitelist,
 * origin filter, per-IP limiter): callers are partner servers with bearer
 * keys. The router sends NO CORS headers on purpose, so no other site's
 * browser code can call it; it brings its own body parser and limits.
 * Storage is outside the shared Prisma schema (services/developerApi/store).
 */
import express, { Router, type NextFunction, type Request, type Response } from 'express';
import cors from 'cors';
import multer from 'multer';
import { ZodError, z } from 'zod';
import { asyncWrapper } from '@/middleware/asyncWrapper';
import { requireAdminKey } from '@/middleware/requireAdminKey';
import { developerApiAuth } from '@/middleware/auth/developerApiAuth';
import { getClientIp } from '@/utils/clientIp';
import { DASH_PREFIX, changePassword, isEmailVerified, login, logout, requestPasswordReset, requireVerifiedEmail, resendVerification, resetPassword, resolveSession, signup, verifyEmail } from '@/services/developerApi/accounts';
import { listDeliveries, removeWebhook, rotateWebhookSecret, sendTestWebhook, setWebhook, webhookView } from '@/services/developerApi/webhooks';
import { applyConfiguredGrants, createCheckout, createLocalCheckout, reconcilePendingTopups, settlePaystackTopup, thankForCredits } from '@/services/developerApi/billing';
import { chatBodySchema, completeChat, endUserSchema, prepareChat, streamChat } from '@/services/developerApi/chat';
import { sendWebhookChangedEmail } from '@/services/developerApi/emails';
import { listApiErrors, newRequestId, recordApiError } from '@/services/developerApi/errors';
import { startRateRefresh } from '@/services/developerApi/fxRate';
import { receiptFileName, receiptFor, renderReceiptPdf } from '@/services/developerApi/receipts';
import { DEV_LIMITS, dashboardOrigins, developerApiEnabled, fundingProviderFor, microsToUsd, minTopupUsdFor, topupLimitsFor } from '@/services/developerApi/config';
import { DevApiError, HOLD, holdFunds, requireFunds, reserveMessage, takeSlot } from '@/services/developerApi/guard';
import { generateKey, mintSession } from '@/services/developerApi/keys';
import { partnerInsights, recordEvidence, studentMastery } from '@/services/developerApi/learning';
import { MAX_QUESTIONS, generateQuestions, gradeAttempt, questionView, readDocument } from '@/services/developerApi/questions';
import { ASSIGNMENT_LIMITS, assignmentDetail, assignmentFor, checkInStreak, createAssignment, deleteAssignment, getStreak, listAssignments, notificationsFor, notificationsForAll, submitAssignment } from '@/services/developerApi/engagement';
import { FLASHCARD_LIMITS, RATINGS, SNAP_LIMITS, cardView, cardsOf, deckFor, deckView, deleteDeck, dueCards, generateDeck, listDecks, reviewCard, solveSnap } from '@/services/developerApi/flashcards';
import { EXAM_LIMITS, PLAN_LIMITS, createExam, createPlan, examFor, examView, listExams, listPlans, planFor, planToday, planView, setTaskDone, submitExam } from '@/services/developerApi/examsPlans';
import { validTimeZone } from '@/services/developerApi/engagement';
import { COURSE_LIMITS, activeBuild, courseFor, courseSummary, courseView, createCourse, listCourses, recordLessonProgress, runCourseBuild } from '@/services/developerApi/courses';
import { dayOf, devStore, newId, type ApiKey, type DevAccount, type EndUser, type LearnDocument, type LearnQuestion, type Partner, type RequestLog } from '@/services/developerApi/store';
import { AGENT_GUIDE } from '@/services/developerApi/agentGuide';
import { DEMO_HTML, FRAME_HTML, FRAME_JS, WIDGET_JS, kitoSvg } from '@/services/developerApi/widget';

const iso = (ms: number | null | undefined) => (ms ? new Date(ms).toISOString() : null);

function auth(req: Request) {
  if (!req.devAuth) throw new DevApiError(401, 'invalid_api_key', 'Missing or invalid API key.');
  return req.devAuth;
}

// ── Views (what partners see; never hashes or internal fields) ──────────────
function partnerView(p: Partner) {
  return {
    id: p._id,
    name: p.name,
    email: p.email,
    country: p.country,
    enabled: p.enabled,
    billing_mode: p.billingMode,
    balance_usd: microsToUsd(p.balanceMicros),
    daily_message_cap: p.dailyMessageCap,
    per_user_daily_cap: p.perUserDailyCap,
    allowed_origins: p.allowedOrigins,
    ip_allowlist: p.ipAllowlist,
    log_content: p.logContent,
    widget_color: p.widgetColor,
    created_at: iso(p.createdAt),
  };
}
function keyView(k: ApiKey) {
  const now = Date.now();
  return {
    id: k._id,
    name: k.name,
    key: k.display,
    status: k.revokedAt ? 'revoked' : k.expiresAt && k.expiresAt <= now ? 'expired' : 'active',
    created_at: iso(k.createdAt),
    expires_at: iso(k.expiresAt),
    last_used_at: iso(k.lastUsedAt),
  };
}
function logView(l: RequestLog) {
  return {
    id: l._id,
    at: iso(l.at),
    user_id: l.endUserId,
    model: l.model,
    prompt_tokens: l.promptTokens,
    completion_tokens: l.completionTokens,
    total_tokens: l.totalTokens,
    cost_usd: microsToUsd(l.costMicros),
    latency_ms: l.latencyMs,
    status: l.status,
    error: l.error,
    kind: l.kind ?? 'chat',
    stream: l.stream,
    source: l.via === 'session' ? 'widget' : 'api',
    input: l.input,
    output: l.output,
  };
}
function userView(u: EndUser) {
  return {
    id: u.endUserId,
    email: u.email,
    name: u.name,
    messages: u.messages,
    prompt_tokens: u.promptTokens,
    completion_tokens: u.completionTokens,
    total_tokens: u.promptTokens + u.completionTokens,
    cost_usd: microsToUsd(u.costMicros),
    weak_topics: (u.weakTopics ?? []).map((w) => w.topic),
    first_seen_at: iso(u.firstSeenAt),
    last_seen_at: iso(u.lastSeenAt),
  };
}

const intParam = (value: unknown, fallback: number, min: number, max: number) => {
  const n = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : fallback;
};

// ── Read handlers, shared by the partner routes and the admin routes ────────
async function usageFor(partner: Partner, req: Request) {
  const days = intParam(req.query.days, 30, 1, 365);
  const since = dayOf(Date.now() - (days - 1) * 86_400_000);
  const rows = await devStore().listDaily(partner._id, since);
  const total = { messages: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cost_usd: 0 };
  let costMicros = 0;
  const daily = rows.map((r) => {
    const p = r.promptTokens ?? 0;
    const c = r.completionTokens ?? 0;
    total.messages += r.messages ?? 0;
    total.prompt_tokens += p;
    total.completion_tokens += c;
    costMicros += r.costMicros ?? 0;
    return { day: r.day, messages: r.messages ?? 0, prompt_tokens: p, completion_tokens: c, total_tokens: p + c, cost_usd: microsToUsd(r.costMicros ?? 0) };
  });
  total.total_tokens = total.prompt_tokens + total.completion_tokens;
  total.cost_usd = microsToUsd(costMicros);
  const today = daily.find((d) => d.day === dayOf(Date.now()));
  return {
    days,
    total,
    today: { messages: today?.messages ?? 0, daily_message_cap: partner.dailyMessageCap },
    daily,
  };
}
async function logsFor(partner: Partner, req: Request) {
  const limit = intParam(req.query.limit, 50, 1, 200);
  const before = req.query.before ? Date.parse(String(req.query.before)) : undefined;
  const logs = await devStore().listLogs(partner._id, {
    limit,
    before: before && Number.isFinite(before) ? before : undefined,
    endUserId: typeof req.query.user === 'string' ? req.query.user : undefined,
  });
  return {
    logs: logs.map(logView),
    // Pass as ?before= for the next page.
    next_before: logs.length === limit ? iso(logs[logs.length - 1].at) : null,
  };
}
/** Requests of this account that the API refused, newest first, with a count per error code. */
function errorsFor(partner: Partner, req: Request) {
  const before = req.query.before ? Date.parse(String(req.query.before)) : undefined;
  const code = typeof req.query.code === 'string' && /^[a-z_]{2,60}$/.test(req.query.code) ? req.query.code : undefined;
  return listApiErrors(partner._id, { limit: intParam(req.query.limit, 50, 1, 200), before: before && Number.isFinite(before) ? before : undefined, code, days: intParam(req.query.days, 7, 1, 30) });
}
async function usersFor(partner: Partner, req: Request) {
  const limit = intParam(req.query.limit, 50, 1, 200);
  const offset = intParam(req.query.offset, 0, 0, 100_000);
  const sort = req.query.sort === 'cost' || req.query.sort === 'messages' ? req.query.sort : 'recent';
  const users = await devStore().listEndUsers(partner._id, { limit, skip: offset, sort });
  return { users: users.map(userView), next_offset: users.length === limit ? offset + limit : null };
}
async function balanceFor(partner: Partner) {
  await reconcilePendingTopups(partner._id);
  const fresh = (await devStore().getPartner(partner._id)) ?? partner;
  const ledger = await devStore().listLedger(partner._id, 20);
  return {
    billing_mode: fresh.billingMode,
    balance_usd: microsToUsd(fresh.balanceMicros),
    funding_provider: fundingProviderFor(fresh.country),
    min_topup_usd: minTopupUsdFor(fundingProviderFor(fresh.country)),
    max_topup_usd: DEV_LIMITS.maxTopupUsd,
    // The currency this account types top-ups in, its limits in that currency, and what one dollar of credit costs in it.
    topup: (() => {
      const t = topupLimitsFor(fresh.country);
      return { currency: t.currency, min: t.min, max: t.max, per_usd: t.perUsd };
    })(),
    transactions: ledger.map((e) => ({ id: e._id, type: e.type, amount_usd: microsToUsd(e.amountMicros), provider: e.provider, note: e.note, at: iso(e.at), receipt: e.type === 'topup' })),
  };
}

/** The webhook address, the events wanted, or both. Events: a list of names, or "*" for all. */
const webhookBody = z
  .object({ url: z.string().min(1).max(500).optional(), events: z.union([z.literal('*'), z.literal('all'), z.array(z.string().max(60)).max(50)]).optional() })
  .strict()
  .refine((b) => b.url !== undefined || b.events !== undefined, { message: 'Send "url", "events", or both.' });

/**
 * Starts a top-up. Either `{ amount_usd }`, or `{ amount, currency? }` in the developer's own currency
 * (the account's currency when none is named), which the live rate turns into dollars of credit.
 */
const checkoutBody = z.union([
  z.object({ amount_usd: z.number() }).strict(),
  z.object({ amount: z.number(), currency: z.string().trim().regex(/^[A-Za-z]{3}$/).optional() }).strict(),
]);
function startCheckout(partner: Partner, raw: unknown) {
  const body = checkoutBody.parse(raw);
  if ('amount_usd' in body) return createCheckout(partner, body.amount_usd);
  return createLocalCheckout(partner, body.amount, body.currency ?? topupLimitsFor(partner.country).currency);
}

/** The PDF receipt of one of this partner's payments. Another partner's payment, a gift or an unknown id: 404. */
async function sendReceipt(partner: Partner, id: string, res: Response): Promise<void> {
  const entry = /^[\w:.-]{6,160}$/.test(id) ? await devStore().getLedgerEntry(id) : null;
  const receipt = entry && entry.partnerId === partner._id ? receiptFor(entry, partner, await devStore().accountForPartner(partner._id)) : null;
  if (!receipt) throw new DevApiError(404, 'not_found', 'No receipt with that id. Receipts exist for payments, not for credits given by Learnrithm.');
  const pdf = await renderReceiptPdf(receipt);
  res
    .status(200)
    .set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="${receiptFileName(receipt)}"`, 'Content-Length': String(pdf.length), 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' })
    .end(pdf);
}

// ── Chat ────────────────────────────────────────────────────────────────────
/** Accepts the short form too: { message: "…", user: "student_42" }. */
function normalizeChatBody(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object') return raw;
  const body = { ...(raw as Record<string, unknown>) };
  if (typeof body.message === 'string' && body.messages === undefined) body.messages = [{ role: 'user', content: body.message }];
  if (typeof body.user === 'string') body.user = { id: body.user };
  // `user_id` is accepted as another way to name the student.
  if (typeof body.user_id === 'string' && body.user === undefined) body.user = { id: body.user_id };
  delete body.user_id;
  delete body.message;
  return body;
}

const chatHandler = asyncWrapper(async (req: Request, res: Response) => {
  const { partner, keyId, via, session } = auth(req);
  const body = chatBodySchema.parse(normalizeChatBody(req.body));
  // A session is bound to one end user; a secret-key call names its own.
  const endUser = session ? { id: session.endUserId, email: session.email, name: session.name } : body.user;
  if (!endUser) throw new DevApiError(400, 'user_required', 'Send "user": an id for the student (any stable string from your app).');
  const ctx = await prepareChat({ partner, keyId, via, endUser, body });

  requireFunds(partner);
  const release = takeSlot(partner._id);
  let releaseHold: () => Promise<void> = async () => undefined;
  try {
    releaseHold = await holdFunds(partner, HOLD.chat());
    await reserveMessage(partner, endUser.id);
    if (!body.stream) {
      const out = await completeChat(ctx);
      res.json({ id: out.id, reply: out.content, session_id: out.session_id, suggested_topics: out.suggested_topics, weak_topics: out.weak_topics, model: out.model, usage: out.usage, cost_usd: out.cost_usd });
      return;
    }
    res.status(200).set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    const send = (event: Record<string, unknown>) => {
      if (!res.writableEnded) res.write(`data: ${JSON.stringify(event)}\n\n`);
    };
    try {
      const out = await streamChat(ctx, (text) => send({ type: 'delta', text }));
      send({ type: 'done', id: out.id, session_id: out.session_id, suggested_topics: out.suggested_topics, weak_topics: out.weak_topics, model: out.model, usage: out.usage, cost_usd: out.cost_usd });
    } catch (error) {
      const e = error instanceof DevApiError ? error : new DevApiError(502, 'upstream_error', 'The tutor could not answer right now. Please try again.');
      const requestId = newRequestId();
      send({ type: 'error', code: e.code, message: e.message, request_id: requestId });
      // Model failures are in the request log already; anything else (credits ran out, a limit) goes in the error log.
      if (e.code !== 'upstream_error') recordApiError(req, requestId, { status: e.status, code: e.code, message: e.message });
    }
    res.end();
  } finally {
    await releaseHold();
    release();
  }
});

// ── Notes, questions, attempts, evidence ───────────────────────────────────
// Files are read in memory and only their text is kept, so one upload is held
// in RAM on a server shared with the rest of the app. The cap is far above any
// set of notes; without one, a single account could exhaust the server's memory.
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const photoUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: SNAP_LIMITS.maxBytes, files: 1, fields: 10, fieldSize: 10_000, parts: 12 } });
const bigJson = express.json({ limit: '12mb' });
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 20, fieldSize: 500_000, parts: 25 } });
/**
 * Runs before an upload is read: the account must be able to pay and must have
 * a free slot, so an empty or flooding account cannot make the server buffer
 * files. The slot is held until the response ends.
 */
function uploadGate(req: Request, res: Response, next: NextFunction): void {
  try {
    const { partner } = auth(req);
    requireFunds(partner);
    if (Number(req.headers['content-length'] ?? 0) > MAX_UPLOAD_BYTES + 1_000_000) throw new DevApiError(413, 'file_too_large', 'This file is too large. The limit is 50 MB.');
    const release = takeSlot(partner._id);
    let released = false;
    res.on('close', () => {
      if (!released) release();
      released = true;
    });
    next();
  } catch (error) {
    next(error);
  }
}
const userField = z.union([endUserSchema, z.string().transform((id) => ({ id }))]).pipe(endUserSchema);
const documentBody = z.object({
  user: userField,
  num_questions: z.coerce.number().int().min(1).max(MAX_QUESTIONS).default(10),
  difficulty: z.enum(['easy', 'medium', 'hard', 'mixed']).default('mixed'),
  level: z.string().trim().min(1).max(40).optional(),
  topic: z.string().trim().min(1).max(120).optional(),
  text: z.string().max(400_000).optional(),
  filename: z.string().trim().max(200).optional(),
  // "false" (or false) leaves out the explanation videos.
  videos: z.preprocess((v) => (v === 'false' ? false : v === 'true' ? true : v), z.boolean().optional()),
});
const courseBody = z
  .object({
    user: userField,
    topic: z.string().trim().min(2).max(160).optional(),
    document_id: z.string().trim().min(1).max(80).optional(),
    text: z.string().max(60_000).optional(),
    level: z.string().trim().min(1).max(40).optional(),
    num_modules: z.coerce.number().int().min(1).max(COURSE_LIMITS.maxModules).default(4),
    lessons_per_module: z.coerce.number().int().min(1).max(COURSE_LIMITS.maxLessonsPerModule).default(3),
  })
  .refine((b) => b.topic || b.document_id || (b.text && b.text.trim().length >= 40), { message: 'Send "topic", "document_id" or "text" (a few sentences of notes).' });
const progressBody = z.object({
  user: userField.optional(),
  lesson_id: z.string().trim().min(1).max(20),
  completed: z.boolean().default(true),
  answer: z.union([z.string().max(400), z.number()]).optional(),
});
const deckBody = z
  .object({
    user: userField,
    topic: z.string().trim().min(2).max(160).optional(),
    document_id: z.string().trim().min(1).max(80).optional(),
    text: z.string().max(60_000).optional(),
    level: z.string().trim().min(1).max(40).optional(),
    num_cards: z.coerce.number().int().min(1).max(FLASHCARD_LIMITS.maxCards).default(12),
  })
  .refine((b) => b.topic || b.document_id || (b.text && b.text.trim().length >= 40), { message: 'Send "topic", "document_id" or "text" (a few sentences of notes).' });
const snapBody = z.object({
  user: userField,
  note: z.string().trim().max(500).optional(),
  level: z.string().trim().min(1).max(40).optional(),
  image_base64: z.string().max(12_000_000).optional(),
  // "false" (or false) leaves out the explanation videos.
  videos: z.preprocess((v) => (v === 'false' ? false : v === 'true' ? true : v), z.boolean().optional()),
});
const examBody = z
  .object({
    user: userField,
    title: z.string().trim().min(1).max(160).optional(),
    exam: z.string().trim().min(1).max(40).optional(),
    document_ids: z.array(z.string().trim().min(1).max(80)).min(1).max(EXAM_LIMITS.maxDocuments),
    num_questions: z.number().int().min(1).max(EXAM_LIMITS.maxQuestions).optional(),
    duration_minutes: z.number().int().min(1).max(EXAM_LIMITS.maxMinutes),
    pass_percent: z.number().min(1).max(100).optional(),
    shuffle: z.boolean().default(true),
  })
  .strict();
const examSubmitBody = z.object({ answers: z.array(z.object({ question_id: z.string().min(1).max(80), answer: z.union([z.string().max(400), z.number()]) })).max(EXAM_LIMITS.maxQuestions) }).strict();
const weekday = z.enum(['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']);
const planBody = z
  .object({
    user: userField,
    title: z.string().trim().min(1).max(160).optional(),
    exam: z.string().trim().min(1).max(40).optional(),
    exam_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'exam_date must look like 2027-05-14').refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`)), 'exam_date is not a real date'),
    topics: z.array(z.string().trim().min(1).max(120)).max(PLAN_LIMITS.maxTopics).default([]),
    document_id: z.string().trim().min(1).max(80).optional(),
    daily_minutes: z.number().int().min(15).max(480).default(60),
    rest_days: z.array(weekday).max(6).default([]),
    timezone: z.string().trim().min(1).max(64).refine(validTimeZone, 'timezone must be an IANA name such as "Africa/Lagos"').default('UTC'),
  })
  .strict();
const assignmentBody = z
  .object({
    title: z.string().trim().min(1).max(160),
    instructions: z.string().trim().max(2000).optional(),
    document_id: z.string().trim().min(1).max(80),
    user_ids: z.array(endUserSchema.shape.id).min(1).max(ASSIGNMENT_LIMITS.maxStudents),
    due_at: z.string().datetime({ offset: true }).optional(),
    num_questions: z.number().int().min(1).max(ASSIGNMENT_LIMITS.maxQuestions).optional(),
  })
  .strict();
const attemptBody = z.object({
  user: userField,
  answers: z.array(z.object({ question_id: z.string().min(1).max(80), answer: z.union([z.string().max(400), z.number()]) })).min(1).max(100),
});
const evidenceBody = z.object({
  user: userField,
  results: z
    .array(
      z
        .object({
          concept: z.string().trim().min(1).max(120),
          subject: z.string().trim().max(80).optional(),
          correct: z.boolean().optional(),
          score: z.number().min(0).max(1).optional(),
          difficulty: z.enum(['easy', 'medium', 'hard']).optional(),
          // Options on a multiple-choice question, so lucky guesses are discounted.
          choices: z.number().int().min(2).max(10).optional(),
          at: z.string().datetime().optional(),
        })
        .refine((r) => r.correct !== undefined || r.score !== undefined, 'Each result needs "correct" or "score".'),
    )
    .min(1)
    .max(200),
});
/** `user_id` is accepted wherever `user` is. */
function withUser(raw: unknown): Record<string, unknown> {
  const body = { ...((raw ?? {}) as Record<string, unknown>) };
  if (typeof body.user_id === 'string' && body.user === undefined) body.user = body.user_id;
  delete body.user_id;
  return body;
}
function documentView(d: LearnDocument) {
  return { document_id: d._id, user_id: d.endUserId, filename: d.filename, topic: d.topic, level: d.level, text_length: d.textLength, truncated: d.truncated, created_at: iso(d.createdAt) };
}
async function documentFor(partner: Partner, id: string): Promise<LearnDocument> {
  const doc = (await devStore().colls.documents.findOne({ _id: id })) as LearnDocument | null;
  if (!doc || doc.partnerId !== partner._id) throw new DevApiError(404, 'document_not_found', 'No such document.');
  return doc;
}

const sessionBody = z.object({ user: z.union([endUserSchema, z.string().transform((id) => ({ id }))]).pipe(endUserSchema) });

// ── Admin bodies ────────────────────────────────────────────────────────────
// A site that may embed the widget: an exact https origin (http only for localhost).
// No wildcards and nothing but scheme, host and port, because the value goes into a response header.
const origin = z
  .string()
  .trim()
  .max(200)
  .url()
  .refine((u) => {
    try {
      const url = new URL(u);
      const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
      return (url.protocol === 'https:' || (url.protocol === 'http:' && local)) && !/[*\s'";,]/.test(u) && url.origin !== 'null';
    } catch {
      return false;
    }
  }, 'must be a site address like https://yourapp.com (no wildcards)')
  .transform((u) => new URL(u).origin);
const partnerPatch = z
  .object({
    name: z.string().trim().min(1).max(120),
    email: z.string().trim().email().nullable(),
    country: z.string().trim().length(2).toUpperCase().nullable(),
    enabled: z.boolean(),
    billingMode: z.enum(['free', 'credits']),
    dailyMessageCap: z.number().int().min(0).max(1_000_000),
    perUserDailyCap: z.number().int().min(0).max(100_000),
    allowedOrigins: z.array(origin).max(20),
    ipAllowlist: z.array(z.string().trim().ip()).max(50),
    logContent: z.boolean(),
    widgetColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable(),
  })
  .partial()
  .strict();
const partnerCreate = partnerPatch.required({ name: true });
const keyCreate = z
  .object({
    name: z.string().trim().min(1).max(80).default('Default key'),
    /** Auto-expiry: days from now, or an exact time. Omit for a key that never expires. */
    expires_in_days: z.number().int().min(1).max(3650).optional(),
    expires_at: z.string().datetime().optional(),
  })
  .strict();
const grantBody = z.object({ amount_usd: z.number().min(-10_000).max(10_000), note: z.string().trim().max(200).optional() }).strict();

async function partnerParam(req: Request): Promise<Partner> {
  const partner = await devStore().getPartner(String(req.params.id));
  if (!partner) throw new DevApiError(404, 'not_found', 'No such partner.');
  return partner;
}

async function issueKey(partnerId: string, input: z.infer<typeof keyCreate>) {
  const now = Date.now();
  const expiresAt = input.expires_at ? Date.parse(input.expires_at) : input.expires_in_days ? now + input.expires_in_days * 86_400_000 : null;
  if (expiresAt !== null && expiresAt <= now) throw new DevApiError(400, 'invalid_request', 'expires_at must be in the future.');
  const { key, hash, display } = generateKey();
  const stored = await devStore().createKey({ _id: newId('dk'), partnerId, name: input.name, hash, display, createdAt: now, expiresAt });
  // The only time the full key leaves the server.
  return { ...keyView(stored), key, note: 'Store this key now. It cannot be shown again.' };
}

// ── Dashboard (browser, signed-in developer) ───────────────────────────────
const password = z.string().min(DEV_LIMITS.minPasswordChars, `Use at least ${DEV_LIMITS.minPasswordChars} characters.`).max(200);
const signupBody = z
  .object({
    email: z.string().trim().email().max(254),
    password,
    name: z.string().trim().min(1).max(120),
    company: z.string().trim().min(1).max(120),
    // Required: it decides the funding provider. The dashboard pre-fills it
    // from Cloudflare's country for the visitor.
    country: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, 'Choose your country.'),
  })
  .strict();
const loginBody = z.object({ email: z.string().trim().email().max(254), password: z.string().min(1).max(200) }).strict();
// What a developer may change about their own account. Caps, billing mode
// and the enabled flag stay admin-only.
const settingsBody = z
  .object({
    name: z.string().trim().min(1).max(120),
    country: z.string().trim().length(2).toUpperCase().nullable(),
    allowedOrigins: z.array(origin).max(20),
    logContent: z.boolean(),
    widgetColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable(),
  })
  .partial()
  .strict();

interface Dash {
  account: DevAccount;
  partner: Partner;
  sessionId: string;
}
const dashOf = (res: Response): Dash => res.locals.dash as Dash;
const accountView = (a: DevAccount) => ({ id: a._id, email: a.email, name: a.name, email_verified: isEmailVerified(a), created_at: iso(a.createdAt) });

const dashAuth = asyncWrapper(async (req: Request, res: Response, next: NextFunction) => {
  if (!developerApiEnabled()) throw new DevApiError(503, 'service_unavailable', 'The developer API is temporarily unavailable.');
  const header = req.headers.authorization ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  const dash = token.startsWith(DASH_PREFIX) ? await resolveSession(token) : null;
  if (!dash) throw new DevApiError(401, 'not_signed_in', 'Please sign in again.');
  res.locals.dash = dash;
  next();
});

function createDashboardRouter(json: ReturnType<typeof express.json>): Router {
  const dash = Router();
  // Only the dashboard site may call these from a browser. Bearer header, no cookies.
  dash.use(
    cors({
      origin: (requestOrigin, done) => {
        const allowed = !requestOrigin || dashboardOrigins().includes(requestOrigin) || (process.env.NODE_ENV !== 'production' && /^http:\/\/localhost(:\d+)?$/.test(requestOrigin));
        done(null, allowed);
      },
      methods: ['GET', 'POST', 'PATCH', 'DELETE'],
      allowedHeaders: ['Authorization', 'Content-Type'],
      maxAge: 600,
    }),
  );
  dash.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  dash.use(json);

  dash.post(
    '/signup',
    asyncWrapper(async (req: Request, res: Response) => {
      const out = await signup(signupBody.parse(req.body), getClientIp(req));
      res.status(201).json({ ...out.session, account: accountView(out.account), partner: partnerView(out.partner) });
    }),
  );
  dash.post(
    '/login',
    asyncWrapper(async (req: Request, res: Response) => {
      const body = loginBody.parse(req.body);
      const out = await login(body.email, body.password, getClientIp(req));
      res.json({ ...out.session, account: accountView(out.account) });
    }),
  );

  // Links from email. The token in the link is the proof; no sign-in is needed.
  dash.post(
    '/verify-email',
    asyncWrapper(async (req: Request, res: Response) => {
      const { token } = z.object({ token: z.string().min(1).max(200) }).strict().parse(req.body);
      res.json({ verified: true, email: (await verifyEmail(token, getClientIp(req))).email });
    }),
  );
  dash.post(
    '/password/forgot',
    asyncWrapper(async (req: Request, res: Response) => {
      const { email } = z.object({ email: z.string().trim().email().max(254) }).strict().parse(req.body);
      await requestPasswordReset(email, getClientIp(req));
      // The same answer whether or not the email has an account.
      res.json({ ok: true, message: 'If that email has an account, a reset link is on its way.' });
    }),
  );
  dash.post(
    '/password/reset',
    asyncWrapper(async (req: Request, res: Response) => {
      const body = z.object({ token: z.string().min(1).max(200), password }).strict().parse(req.body);
      res.json(await resetPassword(body.token, body.password, getClientIp(req)));
    }),
  );

  dash.use(dashAuth);
  dash.post(
    '/verify-email/resend',
    asyncWrapper(async (_req: Request, res: Response) => {
      await resendVerification(dashOf(res).account);
      res.json({ ok: true });
    }),
  );
  dash.get('/webhook', asyncWrapper(async (_req, res) => void res.json({ ...webhookView(dashOf(res).partner), deliveries: await listDeliveries(dashOf(res).partner._id) })));
  dash.post(
    '/webhook',
    asyncWrapper(async (req: Request, res: Response) => {
      const body = webhookBody.parse(req.body);
      requireVerifiedEmail(dashOf(res).account);
      res.json(await setWebhook(dashOf(res).partner, body));
    }),
  );
  dash.post('/webhook/rotate', asyncWrapper(async (_req, res) => void res.json(await rotateWebhookSecret(dashOf(res).partner))));
  dash.post('/webhook/test', asyncWrapper(async (_req, res) => void res.json(await sendTestWebhook(dashOf(res).partner))));
  dash.delete(
    '/webhook',
    asyncWrapper(async (_req: Request, res: Response) => {
      await removeWebhook(dashOf(res).partner);
      res.json({ removed: true });
    }),
  );
  dash.post('/logout', asyncWrapper(async (_req, res) => {
    await logout(dashOf(res).sessionId);
    res.json({ ok: true });
  }));
  dash.post(
    '/password',
    asyncWrapper(async (req: Request, res: Response) => {
      const body = z.object({ current: z.string().min(1).max(200), next: password }).strict().parse(req.body);
      res.json(await changePassword(dashOf(res).account, body.current, body.next));
    }),
  );
  dash.get('/me', asyncWrapper(async (_req, res) => void res.json({ account: accountView(dashOf(res).account), partner: partnerView(dashOf(res).partner) })));
  dash.patch(
    '/settings',
    asyncWrapper(async (req: Request, res: Response) => {
      const { partner } = dashOf(res);
      const updated = await devStore().updatePartner(partner._id, settingsBody.parse(req.body));
      res.json(partnerView(updated ?? partner));
    }),
  );
  dash.get('/usage', asyncWrapper(async (req, res) => void res.json(await usageFor(dashOf(res).partner, req))));
  dash.get('/logs', asyncWrapper(async (req, res) => void res.json(await logsFor(dashOf(res).partner, req))));
  dash.get('/errors', asyncWrapper(async (req, res) => void res.json(await errorsFor(dashOf(res).partner, req))));
  dash.get('/users', asyncWrapper(async (req, res) => void res.json(await usersFor(dashOf(res).partner, req))));
  dash.get('/insights', asyncWrapper(async (_req, res) => void res.json(await partnerInsights(dashOf(res).partner._id))));
  dash.get('/users/:userId/mastery', asyncWrapper(async (req, res) => void res.json(await studentMastery(dashOf(res).partner._id, String(req.params.userId)))));
  dash.get('/balance', asyncWrapper(async (_req, res) => void res.json(await balanceFor(dashOf(res).partner))));
  dash.get('/billing/receipts/:id', asyncWrapper(async (req, res) => sendReceipt(dashOf(res).partner, String(req.params.id), res)));
  dash.post(
    '/billing/checkout',
    asyncWrapper(async (req: Request, res: Response) => {
      requireVerifiedEmail(dashOf(res).account);
      res.json(await startCheckout(dashOf(res).partner, req.body));
    }),
  );

  dash.get('/keys', asyncWrapper(async (_req, res) => void res.json({ keys: (await devStore().listKeys(dashOf(res).partner._id)).map(keyView) })));
  dash.post(
    '/keys',
    asyncWrapper(async (req: Request, res: Response) => {
      const { partner, account } = dashOf(res);
      requireVerifiedEmail(account);
      const now = Date.now();
      const active = (await devStore().listKeys(partner._id)).filter((k) => !k.revokedAt && (!k.expiresAt || k.expiresAt > now));
      if (active.length >= DEV_LIMITS.maxActiveKeys) throw new DevApiError(400, 'too_many_keys', `You can have up to ${DEV_LIMITS.maxActiveKeys} active keys. Revoke one first.`);
      res.status(201).json(await issueKey(partner._id, keyCreate.parse(req.body ?? {})));
    }),
  );
  dash.delete(
    '/keys/:keyId',
    asyncWrapper(async (req: Request, res: Response) => {
      const key = await devStore().getKey(String(req.params.keyId));
      // Someone else's key looks exactly like a key that does not exist.
      if (!key || key.partnerId !== dashOf(res).partner._id) throw new DevApiError(404, 'not_found', 'No such key.');
      res.json(keyView((await devStore().revokeKey(key._id)) ?? key));
    }),
  );
  // A one-hour widget token for the signed-in developer, to preview the widget.
  dash.post(
    '/widget-session',
    asyncWrapper(async (_req: Request, res: Response) => {
      const { partner, account } = dashOf(res);
      const now = Date.now();
      const key = (await devStore().listKeys(partner._id)).find((k) => !k.revokedAt && (!k.expiresAt || k.expiresAt > now));
      if (!key) throw new DevApiError(400, 'api_key_required', 'Create an API key first.');
      const session = mintSession({ partnerId: partner._id, keyId: key._id, endUserId: `preview_${account._id.slice(-8)}`, email: null, name: 'Dashboard preview' });
      res.json({ token: session.token, expires_at: iso(session.expiresAt) });
    }),
  );
  return dash;
}

const page = (title: string, body: string) =>
  `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><body style="font:16px system-ui;margin:15vh auto;max-width:420px;padding:0 20px;text-align:center;color:#1c1917"><h1 style="font-size:22px">${title}</h1><p style="color:#57534e">${body}</p>`;

export function createDeveloperRouter(): Router {
  const router = Router();
  // The naira rate for Paystack top-ups is read in the background and kept fresh (not under test: no network there).
  if (!process.env.VITEST && process.env.DEVELOPER_CREDITS_LIVE_RATE !== 'false') startRateRefresh();
  // Credits listed in the configuration are applied shortly after start, once the database is reachable.
  if (process.env.DEVELOPER_CREDIT_GRANTS) {
    const attempt = (triesLeft: number) =>
      setTimeout(() => {
        // A grant is recorded once, so trying again after a failure cannot credit twice.
        applyConfiguredGrants().catch(() => (triesLeft > 0 ? attempt(triesLeft - 1) : undefined));
      }, 20_000).unref();
    attempt(5);
  }
  const json = express.json({ limit: '64kb' });

  // ── Widget + docs (public, static) ────────────────────────────────────────
  router.get('/developers/widget.js', (_req, res) => {
    res.set({ 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=300', 'Cross-Origin-Resource-Policy': 'cross-origin' });
    res.send(WIDGET_JS);
  });
  router.get('/developers/widget/frame.js', (_req, res) => {
    res.set({ 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=300' });
    res.send(FRAME_JS);
  });
  // The Kito mascot: the head is the launcher on the partner's page.
  for (const [file, part] of [['kito.svg', 'full'], ['kito-head.svg', 'head']] as const) {
    router.get(`/developers/widget/${file}`, (_req, res) => {
      res.set({ 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'public, max-age=86400', 'Cross-Origin-Resource-Policy': 'cross-origin' });
      res.send(kitoSvg(part));
    });
  }
  router.get(
    '/developers/widget/frame',
    asyncWrapper(async (req: Request, res: Response) => {
      // Only the partner's registered sites (plus our demo page and dashboard preview) may embed the chat frame.
      const partner = typeof req.query.p === 'string' ? await devStore().getPartner(req.query.p) : null;
      const ancestors = partner?.enabled ? `'self' ${[...dashboardOrigins(), ...partner.allowedOrigins].join(' ')}` : "'self'";
      res.removeHeader('X-Frame-Options');
      res.set({
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': `default-src 'none'; script-src 'self'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors ${ancestors}`,
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'Referrer-Policy': 'no-referrer',
      });
      res.send(FRAME_HTML);
    }),
  );
  router.get('/developers/demo', (_req, res) => {
    res.set({
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self'; frame-src 'self'; connect-src 'self'",
    });
    res.send(DEMO_HTML);
  });
  router.get('/developers/llms.txt', (_req, res) => {
    res.set({ 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=300' });
    res.send(AGENT_GUIDE);
  });

  // ── Funding return pages ──────────────────────────────────────────────────
  router.get(
    '/developers/billing/paystack/callback',
    asyncWrapper(async (req: Request, res: Response) => {
      const reference = String(req.query.reference ?? req.query.trxref ?? '');
      const outcome = reference ? await settlePaystackTopup(reference) : 'unknown';
      const ok = outcome === 'credited' || outcome === 'already_credited';
      res
        .status(ok ? 200 : 400)
        .type('html')
        .send(ok ? page('Credits added', 'Your API credits are in your account. You can close this tab.') : page('Payment not confirmed', 'We could not confirm this payment. If you were charged, your credits will appear shortly.'));
    }),
  );
  router.get('/developers/billing/done', (_req, res) => {
    res.type('html').send(page('Payment received', 'Your API credits will appear in your account within a minute. You can close this tab.'));
  });

  // ── Partner API ───────────────────────────────────────────────────────────
  const v1 = Router();
  v1.post('/chat', json, developerApiAuth({ allowSession: true }), chatHandler);

  const secret = developerApiAuth();
  // One-hour token for the widget. `/sessions` is the older name for the same thing.
  v1.post(
    ['/widget-tokens', '/sessions'],
    json,
    secret,
    asyncWrapper(async (req: Request, res: Response) => {
      const { partner, keyId } = auth(req);
      const { user } = sessionBody.parse(req.body);
      const session = mintSession({ partnerId: partner._id, keyId, endUserId: user.id, email: user.email ?? null, name: user.name ?? null });
      res.json({ token: session.token, expires_at: iso(session.expiresAt), expires_in: DEV_LIMITS.sessionTtlSec, partner_id: partner._id });
    }),
  );
  // Notes in, questions out. Multipart with a `file`, or JSON with `text`.
  v1.post(
    ['/documents', '/upload'],
    secret,
    uploadGate,
    (req, res, next) => (req.is('multipart/form-data') ? upload.single('file')(req, res, next) : json(req, res, next)),
    asyncWrapper(async (req: Request, res: Response) => {
      const { partner, keyId, via } = auth(req);
      const body = documentBody.parse(withUser(req.body));
      const file = (req as Request & { file?: Express.Multer.File }).file;
      const source = await readDocument({ file, text: body.text, filename: body.filename });
      // Funds and the slot were taken by uploadGate, before the file was read.
      const releaseHold = await holdFunds(partner, HOLD.questions());
      try {
        await reserveMessage(partner, body.user.id);
        const out = await generateQuestions({ partner, keyId, via, endUserId: body.user.id }, { ...source, count: body.num_questions, difficulty: body.difficulty, level: body.level, topic: body.topic, videos: body.videos });
        res.status(201).json({
          ...documentView(out.doc),
          extracted_text_preview: out.doc.text.slice(0, 400),
          // True when the notes were longer than one question set can draw on; the first part was used.
          partial: out.partial,
          questions: out.questions.map(questionView),
          usage: out.billed.usage,
          cost_usd: out.billed.cost_usd,
        });
      } finally {
        await releaseHold();
      }
    }),
  );
  v1.get(
    '/documents/:documentId',
    secret,
    asyncWrapper(async (req: Request, res: Response) => {
      const doc = await documentFor(auth(req).partner, String(req.params.documentId));
      res.json({ ...documentView(doc), text: doc.text });
    }),
  );
  v1.delete(
    '/documents/:documentId',
    secret,
    asyncWrapper(async (req: Request, res: Response) => {
      const doc = await documentFor(auth(req).partner, String(req.params.documentId));
      await devStore().colls.questions.deleteMany({ documentId: doc._id });
      await devStore().colls.documents.deleteMany({ _id: doc._id });
      res.json({ deleted: true });
    }),
  );
  v1.get(
    '/questions',
    secret,
    asyncWrapper(async (req: Request, res: Response) => {
      const doc = await documentFor(auth(req).partner, String(req.query.document_id ?? ''));
      const questions = (await devStore().colls.questions.find({ documentId: doc._id }, { sort: { order: 1 }, limit: 100 })) as LearnQuestion[];
      res.json({ document_id: doc._id, questions: questions.map(questionView) });
    }),
  );
  // Score answers to Kito's questions; every answer feeds the student's mastery.
  v1.post(
    ['/attempts', '/attempt'],
    json,
    secret,
    asyncWrapper(async (req: Request, res: Response) => {
      const body = attemptBody.parse(withUser(req.body));
      res.json(await gradeAttempt(auth(req).partner._id, body.user.id, body.answers));
    }),
  );
  // Results from the partner's OWN tests, so mastery covers everything the student does.
  v1.post(
    '/evidence',
    json,
    secret,
    asyncWrapper(async (req: Request, res: Response) => {
      const { partner } = auth(req);
      const body = evidenceBody.parse(withUser(req.body));
      const snapshots = await recordEvidence(
        partner._id,
        body.user.id,
        body.results.map((r) => ({ ...r, at: r.at ? Date.parse(r.at) : undefined, source: 'partner' as const })),
      );
      await devStore().recordEndUser(partner._id, body.user.id, body.user, { messages: 0, promptTokens: 0, completionTokens: 0, costMicros: 0 });
      res.json({ recorded: body.results.length, concepts: snapshots.map((s) => ({ concept: s.concept, mastery: s.mastery, learned: s.learned, confidence: s.confidence, attempts: s.attempts, trend: s.trend, next_review_at: iso(s.nextReviewAt) })) });
    }),
  );
  // Courses: written in the background (202), then polled. `/course/generate` is an alias.
  v1.post(
    ['/courses', '/course/generate'],
    json,
    secret,
    asyncWrapper(async (req: Request, res: Response) => {
      const { partner, keyId, via } = auth(req);
      const body = courseBody.parse(withUser(req.body));
      const notes = body.document_id ? (await documentFor(partner, body.document_id)).text : body.text?.trim() || null;
      requireFunds(partner);
      if (await activeBuild(partner._id, body.user.id)) throw new DevApiError(409, 'course_in_progress', 'A course is already being written for this user. Wait for it to finish.');
      const release = takeSlot(partner._id);
      let started = false;
      try {
        await reserveMessage(partner, body.user.id);
        await devStore().recordEndUser(partner._id, body.user.id, body.user, { messages: 0, promptTokens: 0, completionTokens: 0, costMicros: 0 });
        const ctx = { partner, keyId, via, endUserId: body.user.id };
        const input = { topic: body.topic ?? null, notes, level: body.level ?? null, modules: body.num_modules, lessonsPerModule: body.lessons_per_module };
        const course = await createCourse(ctx, input);
        started = true;
        // Not awaited: the build carries on after this response and frees the slot when it ends.
        void runCourseBuild(ctx, course, input, release);
        res.status(202).json(courseSummary(course));
      } finally {
        if (!started) release();
      }
    }),
  );
  v1.get(
    '/courses',
    secret,
    asyncWrapper(async (req: Request, res: Response) => {
      const user = typeof req.query.user === 'string' ? req.query.user : typeof req.query.user_id === 'string' ? req.query.user_id : null;
      res.json({ courses: await listCourses(auth(req).partner._id, user, intParam(req.query.limit, 50, 1, 100)) });
    }),
  );
  v1.get('/courses/:courseId', secret, asyncWrapper(async (req, res) => void res.json(courseView(await courseFor(auth(req).partner, String(req.params.courseId))))));
  v1.post(
    '/courses/:courseId/progress',
    json,
    secret,
    asyncWrapper(async (req: Request, res: Response) => {
      const course = await courseFor(auth(req).partner, String(req.params.courseId));
      const body = progressBody.parse(withUser(req.body));
      // A course belongs to one student; a different user id is a mistake worth catching.
      if (body.user && body.user.id !== course.endUserId) throw new DevApiError(404, 'course_not_found', 'No such course for this user.');
      res.json(await recordLessonProgress(course, { lessonId: body.lesson_id, completed: body.completed, answer: body.answer }));
    }),
  );
  v1.delete(
    '/courses/:courseId',
    secret,
    asyncWrapper(async (req: Request, res: Response) => {
      const course = await courseFor(auth(req).partner, String(req.params.courseId));
      await devStore().colls.courses.deleteMany({ _id: course._id });
      res.json({ deleted: true });
    }),
  );
  // Flashcards: a deck written from notes or a topic; reviews feed the same forgetting model as mastery.
  v1.post(
    '/flashcards',
    json,
    secret,
    asyncWrapper(async (req: Request, res: Response) => {
      const { partner, keyId, via } = auth(req);
      const body = deckBody.parse(withUser(req.body));
      const notes = body.document_id ? (await documentFor(partner, body.document_id)).text : body.text?.trim() || null;
      requireFunds(partner);
      const release = takeSlot(partner._id);
      try {
        await reserveMessage(partner, body.user.id);
        await devStore().recordEndUser(partner._id, body.user.id, body.user, { messages: 0, promptTokens: 0, completionTokens: 0, costMicros: 0 });
        const out = await generateDeck({ partner, keyId, via, endUserId: body.user.id }, { topic: body.topic ?? null, notes, level: body.level ?? null, count: body.num_cards });
        res.status(201).json({ ...deckView(out.deck), cards: out.cards.map(cardView), usage: out.billed.usage, cost_usd: out.billed.cost_usd });
      } finally {
        release();
      }
    }),
  );
  v1.get(
    '/flashcards',
    secret,
    asyncWrapper(async (req: Request, res: Response) => {
      const user = typeof req.query.user === 'string' ? req.query.user : typeof req.query.user_id === 'string' ? req.query.user_id : null;
      res.json({ decks: await listDecks(auth(req).partner._id, user, intParam(req.query.limit, 50, 1, 100)) });
    }),
  );
  v1.get(
    '/flashcards/due',
    secret,
    asyncWrapper(async (req: Request, res: Response) => {
      const user = typeof req.query.user === 'string' ? req.query.user : typeof req.query.user_id === 'string' ? req.query.user_id : '';
      if (!user) throw new DevApiError(400, 'user_required', 'Add ?user=ID: the student whose cards are due.');
      res.json(await dueCards(auth(req).partner._id, user, { deckId: typeof req.query.deck_id === 'string' ? req.query.deck_id : null, limit: intParam(req.query.limit, 20, 1, 100) }));
    }),
  );
  v1.get(
    '/flashcards/decks/:deckId',
    secret,
    asyncWrapper(async (req: Request, res: Response) => {
      const deck = await deckFor(auth(req).partner._id, String(req.params.deckId));
      res.json({ ...deckView(deck), cards: (await cardsOf(deck._id)).map(cardView) });
    }),
  );
  v1.delete(
    '/flashcards/decks/:deckId',
    secret,
    asyncWrapper(async (req: Request, res: Response) => {
      await deleteDeck(await deckFor(auth(req).partner._id, String(req.params.deckId)));
      res.json({ deleted: true });
    }),
  );
  v1.post(
    '/flashcards/cards/:cardId/review',
    json,
    secret,
    asyncWrapper(async (req: Request, res: Response) => {
      const { rating } = z.object({ rating: z.enum(Object.keys(RATINGS) as [keyof typeof RATINGS, ...Array<keyof typeof RATINGS>]) }).strict().parse(req.body);
      res.json(await reviewCard(auth(req).partner._id, String(req.params.cardId), rating));
    }),
  );

  // Snap a question: a photo in, a step-by-step explanation out. The photo is not stored.
  v1.post(
    '/snap',
    secret,
    uploadGate,
    (req, res, next) => (req.is('multipart/form-data') ? photoUpload.single('image')(req, res, next) : bigJson(req, res, next)),
    asyncWrapper(async (req: Request, res: Response) => {
      const { partner, keyId, via } = auth(req);
      const body = snapBody.parse(withUser(req.body));
      const file = (req as Request & { file?: Express.Multer.File }).file;
      const image = file?.buffer ?? (body.image_base64 ? Buffer.from(body.image_base64.replace(/^data:image\/\w+;base64,/, ''), 'base64') : null);
      if (!image?.length) throw new DevApiError(400, 'invalid_image', 'Send the photo in a form field named "image", or as "image_base64" in JSON.');
      await reserveMessage(partner, body.user.id);
      await devStore().recordEndUser(partner._id, body.user.id, body.user, { messages: 0, promptTokens: 0, completionTokens: 0, costMicros: 0 });
      res.json(await solveSnap({ partner, keyId, via, endUserId: body.user.id }, { image, note: body.note ?? null, level: body.level ?? null, videos: body.videos }));
    }),
  );

  // Exam mode: a timed paper from the partner's own questions. No answers go out until it is handed in.
  v1.post(
    '/exams',
    json,
    secret,
    asyncWrapper(async (req: Request, res: Response) => {
      const { partner } = auth(req);
      const body = examBody.parse(withUser(req.body));
      for (const id of body.document_ids) await documentFor(partner, id);
      const exam = await createExam(partner._id, body.user.id, { title: body.title, exam: body.exam, documentIds: body.document_ids, numQuestions: body.num_questions, durationMinutes: body.duration_minutes, passPercent: body.pass_percent ?? null, shuffle: body.shuffle });
      await devStore().recordEndUser(partner._id, body.user.id, body.user, { messages: 0, promptTokens: 0, completionTokens: 0, costMicros: 0 });
      res.status(201).json(await examView(exam));
    }),
  );
  v1.get(
    '/exams',
    secret,
    asyncWrapper(async (req: Request, res: Response) => {
      const user = typeof req.query.user === 'string' ? req.query.user : typeof req.query.user_id === 'string' ? req.query.user_id : null;
      res.json({ exams: await listExams(auth(req).partner._id, user, intParam(req.query.limit, 50, 1, 100)) });
    }),
  );
  v1.get('/exams/:examId', secret, asyncWrapper(async (req, res) => void res.json(await examView(await examFor(auth(req).partner._id, String(req.params.examId))))));
  v1.post(
    '/exams/:examId/submit',
    json,
    secret,
    asyncWrapper(async (req: Request, res: Response) => {
      const exam = await examFor(auth(req).partner._id, String(req.params.examId));
      res.json(await submitExam(exam, examSubmitBody.parse(req.body).answers));
    }),
  );

  // Study plans: a day-by-day timetable to an exam date, built from what the student is weak in.
  v1.post(
    '/study-plans',
    json,
    secret,
    asyncWrapper(async (req: Request, res: Response) => {
      const { partner } = auth(req);
      const body = planBody.parse(withUser(req.body));
      let topics = body.topics;
      if (body.document_id) {
        const doc = await documentFor(partner, body.document_id);
        const questions = (await devStore().colls.questions.find({ documentId: doc._id }, { sort: { order: 1 }, limit: 100 })) as LearnQuestion[];
        topics = [...new Set([...topics, ...questions.map((q) => q.concept)])].slice(0, PLAN_LIMITS.maxTopics);
      }
      const plan = await createPlan(partner._id, body.user.id, { title: body.title, exam: body.exam, examDate: body.exam_date, topics, dailyMinutes: body.daily_minutes, restDays: body.rest_days, timezone: body.timezone });
      await devStore().recordEndUser(partner._id, body.user.id, body.user, { messages: 0, promptTokens: 0, completionTokens: 0, costMicros: 0 });
      res.status(201).json(planView(plan));
    }),
  );
  v1.get(
    '/study-plans',
    secret,
    asyncWrapper(async (req: Request, res: Response) => {
      const user = typeof req.query.user === 'string' ? req.query.user : typeof req.query.user_id === 'string' ? req.query.user_id : null;
      res.json({ plans: await listPlans(auth(req).partner._id, user, intParam(req.query.limit, 50, 1, 100)) });
    }),
  );
  v1.get('/study-plans/:planId', secret, asyncWrapper(async (req, res) => void res.json(planView(await planFor(auth(req).partner._id, String(req.params.planId))))));
  v1.get('/study-plans/:planId/today', secret, asyncWrapper(async (req, res) => void res.json(planToday(await planFor(auth(req).partner._id, String(req.params.planId))))));
  v1.post(
    '/study-plans/:planId/tasks/:taskId',
    json,
    secret,
    asyncWrapper(async (req: Request, res: Response) => {
      const plan = await planFor(auth(req).partner._id, String(req.params.planId));
      const { completed } = z.object({ completed: z.boolean().default(true) }).strict().parse(req.body ?? {});
      res.json(await setTaskDone(plan, String(req.params.taskId), completed));
    }),
  );
  v1.delete(
    '/study-plans/:planId',
    secret,
    asyncWrapper(async (req: Request, res: Response) => {
      const plan = await planFor(auth(req).partner._id, String(req.params.planId));
      await devStore().colls.studyPlans.deleteMany({ _id: plan._id });
      res.json({ deleted: true });
    }),
  );

  // Streaks: counted automatically from activity; check-in is for learning that happened outside Learnrithm.
  v1.get('/users/:userId/streak', secret, asyncWrapper(async (req, res) => void res.json(await getStreak(auth(req).partner._id, String(req.params.userId)))));
  v1.post(
    '/users/:userId/streak/check-in',
    json,
    secret,
    asyncWrapper(async (req: Request, res: Response) => {
      const userId = endUserSchema.shape.id.parse(String(req.params.userId));
      const { timezone } = z.object({ timezone: z.string().trim().min(1).max(64).optional() }).strict().parse(req.body ?? {});
      res.json(await checkInStreak(auth(req).partner._id, userId, timezone));
    }),
  );
  // What is worth telling a student now. The partner sends it through its own channels.
  v1.get('/users/:userId/notifications', secret, asyncWrapper(async (req, res) => void res.json({ user_id: String(req.params.userId), notifications: await notificationsFor(auth(req).partner._id, String(req.params.userId)) })));
  v1.get('/notifications', secret, asyncWrapper(async (req, res) => void res.json(await notificationsForAll(auth(req).partner._id, intParam(req.query.limit, 50, 1, 100)))));

  // Assignments: questions from a document, given to a list of students.
  v1.post(
    '/assignments',
    json,
    secret,
    asyncWrapper(async (req: Request, res: Response) => {
      const { partner } = auth(req);
      const body = assignmentBody.parse(req.body);
      const dueAt = body.due_at ? Date.parse(body.due_at) : null;
      const doc = await documentFor(partner, body.document_id);
      const created = await createAssignment(partner._id, doc, { title: body.title, instructions: body.instructions, documentId: doc._id, userIds: body.user_ids, dueAt, numQuestions: body.num_questions });
      res.status(201).json(await assignmentDetail(created));
    }),
  );
  v1.get(
    '/assignments',
    secret,
    asyncWrapper(async (req: Request, res: Response) => {
      const user = typeof req.query.user === 'string' ? req.query.user : typeof req.query.user_id === 'string' ? req.query.user_id : null;
      res.json({ assignments: await listAssignments(auth(req).partner._id, user, intParam(req.query.limit, 50, 1, 100)) });
    }),
  );
  v1.get('/assignments/:assignmentId', secret, asyncWrapper(async (req, res) => void res.json(await assignmentDetail(await assignmentFor(auth(req).partner._id, String(req.params.assignmentId))))));
  v1.post(
    '/assignments/:assignmentId/submissions',
    json,
    secret,
    asyncWrapper(async (req: Request, res: Response) => {
      const assignment = await assignmentFor(auth(req).partner._id, String(req.params.assignmentId));
      const body = attemptBody.parse(withUser(req.body));
      res.json(await submitAssignment(assignment, body.user.id, body.answers));
    }),
  );
  v1.delete(
    '/assignments/:assignmentId',
    secret,
    asyncWrapper(async (req: Request, res: Response) => {
      const assignment = await assignmentFor(auth(req).partner._id, String(req.params.assignmentId));
      await deleteAssignment(assignment);
      res.json({ deleted: true });
    }),
  );
  v1.get('/users/:userId/mastery', secret, asyncWrapper(async (req, res) => void res.json(await studentMastery(auth(req).partner._id, String(req.params.userId)))));
  v1.get('/insights', secret, asyncWrapper(async (req, res) => void res.json(await partnerInsights(auth(req).partner._id))));

  // Saved conversations (chat with `session_id`).
  const sessionParam = z.string().regex(/^[\w.:-]{1,100}$/);
  v1.get(
    '/sessions/:sessionId',
    secret,
    asyncWrapper(async (req: Request, res: Response) => {
      const { partner } = auth(req);
      const id = sessionParam.safeParse(req.params.sessionId);
      const session = id.success ? await devStore().getChatSession(partner._id, id.data) : null;
      if (!session) throw new DevApiError(404, 'session_not_found', 'No such session.');
      res.json({
        session_id: session.sessionId,
        user_id: session.endUserId,
        created_at: iso(session.createdAt),
        updated_at: iso(session.updatedAt),
        messages: session.messages.map((m) => ({ role: m.role, content: m.content, at: iso(m.at) })),
      });
    }),
  );
  v1.delete(
    '/sessions/:sessionId',
    secret,
    asyncWrapper(async (req: Request, res: Response) => {
      const { partner } = auth(req);
      const id = sessionParam.safeParse(req.params.sessionId);
      if (id.success) await devStore().deleteChatSession(partner._id, id.data);
      res.json({ deleted: true });
    }),
  );
  v1.get(
    '/weak-topics/:userId',
    secret,
    asyncWrapper(async (req: Request, res: Response) => {
      const user = await devStore().getEndUser(auth(req).partner._id, String(req.params.userId));
      res.json({ user_id: String(req.params.userId), weak_topics: (user?.weakTopics ?? []).map((w) => ({ topic: w.topic, source: w.source, added_at: iso(w.at) })) });
    }),
  );
  v1.delete(
    '/weak-topics/:userId',
    json,
    secret,
    asyncWrapper(async (req: Request, res: Response) => {
      const { partner } = auth(req);
      const userId = String(req.params.userId);
      // Send { "topic": "…" } to remove one (the student has mastered it), or nothing to clear the list.
      const topic = typeof req.body?.topic === 'string' ? req.body.topic.trim().toLowerCase() : null;
      const user = await devStore().getEndUser(partner._id, userId);
      const left = topic ? (user?.weakTopics ?? []).filter((w) => w.topic.toLowerCase() !== topic) : [];
      if (user) await devStore().setWeakTopics(partner._id, userId, left);
      res.json({ user_id: userId, weak_topics: left.map((w) => ({ topic: w.topic, source: w.source, added_at: iso(w.at) })) });
    }),
  );
  v1.get('/me', secret, asyncWrapper(async (req, res) => void res.json(partnerView(auth(req).partner))));
  v1.get('/usage', secret, asyncWrapper(async (req, res) => void res.json(await usageFor(auth(req).partner, req))));
  v1.get('/logs', secret, asyncWrapper(async (req, res) => void res.json(await logsFor(auth(req).partner, req))));
  // Webhooks from your own code: the same as the dashboard's Webhooks page, with a secret key.
  v1.get('/webhook', secret, asyncWrapper(async (req, res) => void res.json({ ...webhookView(auth(req).partner), deliveries: await listDeliveries(auth(req).partner._id) })));
  v1.post(
    '/webhook',
    json,
    secret,
    asyncWrapper(async (req: Request, res: Response) => {
      const { partner } = auth(req);
      const body = webhookBody.parse(req.body);
      const out = await setWebhook(partner, body);
      // A key moving where events go is worth telling the owner about (a stolen key could do it).
      if (out.url !== (partner.webhookUrl ?? null)) {
        void devStore()
          .accountForPartner(partner._id)
          .then((account) => (account?.email ?? partner.email ? sendWebhookChangedEmail((account?.email ?? partner.email) as string, account?.name ?? partner.name, out.url) : undefined))
          .catch(() => undefined);
      }
      res.json(out);
    }),
  );
  v1.post('/webhook/rotate', json, secret, asyncWrapper(async (req, res) => void res.json(await rotateWebhookSecret(auth(req).partner))));
  v1.post('/webhook/test', json, secret, asyncWrapper(async (req, res) => void res.json(await sendTestWebhook(auth(req).partner))));
  v1.delete(
    '/webhook',
    secret,
    asyncWrapper(async (req: Request, res: Response) => {
      await removeWebhook(auth(req).partner);
      res.json({ removed: true });
    }),
  );
  v1.get('/errors', secret, asyncWrapper(async (req, res) => void res.json(await errorsFor(auth(req).partner, req))));
  v1.get('/users', secret, asyncWrapper(async (req, res) => void res.json(await usersFor(auth(req).partner, req))));
  v1.get(
    '/users/:userId',
    secret,
    asyncWrapper(async (req: Request, res: Response) => {
      const { partner } = auth(req);
      const user = await devStore().getEndUser(partner._id, String(req.params.userId));
      if (!user) throw new DevApiError(404, 'not_found', 'No such user.');
      const logs = await devStore().listLogs(partner._id, { endUserId: user.endUserId, limit: 20 });
      res.json({ ...userView(user), recent_logs: logs.map(logView) });
    }),
  );
  v1.get('/balance', secret, asyncWrapper(async (req, res) => void res.json(await balanceFor(auth(req).partner))));
  v1.get('/billing/receipts/:id', secret, asyncWrapper(async (req, res) => sendReceipt(auth(req).partner, String(req.params.id), res)));
  v1.post(
    '/billing/checkout',
    json,
    secret,
    asyncWrapper(async (req: Request, res: Response) => {
      res.json(await startCheckout(auth(req).partner, req.body));
    }),
  );
  router.use('/developers/v1', v1);

  // ── Admin (x-admin-key) ───────────────────────────────────────────────────
  const admin = Router();
  admin.use(requireAdminKey, json);
  admin.get('/partners', asyncWrapper(async (_req, res) => void res.json({ partners: (await devStore().listPartners()).map(partnerView) })));
  admin.post(
    '/partners',
    asyncWrapper(async (req: Request, res: Response) => {
      const { key: keyInput, ...fields } = (req.body ?? {}) as Record<string, unknown>;
      const keyOptions = keyCreate.parse(keyInput ?? {});
      const partner = await devStore().createPartner(partnerCreate.parse(fields));
      // A first key comes with the account, so onboarding is one call.
      res.status(201).json({ partner: partnerView(partner), api_key: await issueKey(partner._id, keyOptions) });
    }),
  );
  admin.get('/partners/:id', asyncWrapper(async (req, res) => void res.json(partnerView(await partnerParam(req)))));
  admin.patch(
    '/partners/:id',
    asyncWrapper(async (req: Request, res: Response) => {
      const partner = await partnerParam(req);
      const updated = await devStore().updatePartner(partner._id, partnerPatch.parse(req.body));
      res.json(partnerView(updated ?? partner));
    }),
  );
  admin.get('/partners/:id/keys', asyncWrapper(async (req, res) => void res.json({ keys: (await devStore().listKeys((await partnerParam(req))._id)).map(keyView) })));
  admin.post('/partners/:id/keys', asyncWrapper(async (req, res) => void res.status(201).json(await issueKey((await partnerParam(req))._id, keyCreate.parse(req.body ?? {})))));
  admin.delete(
    '/keys/:keyId',
    asyncWrapper(async (req: Request, res: Response) => {
      const key = await devStore().revokeKey(String(req.params.keyId));
      if (!key) throw new DevApiError(404, 'not_found', 'No such key.');
      res.json(keyView(key));
    }),
  );
  admin.post(
    '/partners/:id/credits',
    asyncWrapper(async (req: Request, res: Response) => {
      const partner = await partnerParam(req);
      const { amount_usd, note } = grantBody.parse(req.body);
      await devStore().credit({ _id: newId('grant'), partnerId: partner._id, type: 'grant', amountMicros: Math.round(amount_usd * 1_000_000), provider: 'admin', note: note ?? null, at: Date.now() });
      if (amount_usd > 0) thankForCredits(partner._id, Math.round(amount_usd * 1_000_000), 'gift', note);
      res.json(await balanceFor(partner));
    }),
  );
  admin.get('/partners/:id/usage', asyncWrapper(async (req, res) => void res.json(await usageFor(await partnerParam(req), req))));
  admin.get('/partners/:id/logs', asyncWrapper(async (req, res) => void res.json(await logsFor(await partnerParam(req), req))));
  admin.get('/partners/:id/users', asyncWrapper(async (req, res) => void res.json(await usersFor(await partnerParam(req), req))));
  admin.get('/partners/:id/balance', asyncWrapper(async (req, res) => void res.json(await balanceFor(await partnerParam(req)))));
  router.use('/developers/admin', admin);

  router.use('/developers/dashboard', createDashboardRouter(json));

  // ── Errors: one JSON shape; unexpected ones go on to the app's handler ────
  const identify = developerApiAuth({ allowSession: true });
  router.use('/developers', (err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);
    // Every refusal carries a request id (also in X-Request-Id), and is kept in the account's error log.
    const refuse = (status: number, code: string, message: string) => {
      const requestId = newRequestId();
      res.setHeader('X-Request-Id', requestId);
      res.status(status).json({ error: { code, message, request_id: requestId } });
      recordApiError(req, requestId, { status, code, message });
    };
    if (err instanceof DevApiError) {
      if (err.retryAfterSec) res.setHeader('Retry-After', String(err.retryAfterSec));
      refuse(err.status, err.code, err.message);
      return;
    }
    if (err instanceof ZodError) {
      const first = err.issues[0];
      refuse(400, 'invalid_request', `${first.path.join('.') || 'body'}: ${first.message}`);
      return;
    }
    if (err instanceof multer.MulterError) {
      refuse(400, 'invalid_file', err.code === 'LIMIT_UNEXPECTED_FILE' ? 'Send one file, in the form field named "file" (notes) or "image" (a photo).' : err.code === 'LIMIT_FILE_SIZE' ? 'This file is too large. The limit is 50 MB for notes and 8 MB for photos.' : 'The upload could not be read.');
      return;
    }
    const status = (err as { status?: number; type?: string })?.status;
    if (status === 400 || status === 413) {
      const answer = () => refuse(status, 'invalid_request', status === 413 ? 'Request body is too large.' : 'Request body is not valid JSON.');
      // The body is read before the key is checked, so a body that cannot be read is not yet tied to an account.
      // Check the key now, only to know whose error log this belongs in (a bad key simply leaves it out).
      if (!req.devAuth && req.headers.authorization && req.path.startsWith('/v1/')) return void identify(req, res, () => answer());
      answer();
      return;
    }
    next(err);
  });

  return router;
}
