/**
 * Avatar tutor endpoints. Cost model:
 *  - mint requires only a balance ≥ 1 credit — the tutor is open to free AND
 *    Pro users; credits are prepaid, so usage is self-financing either way
 *  - reserves min(balance, 10) credits; Anam's maxSessionLengthSeconds makes the
 *    reservation a HARD cap (server-enforced by Anam, no client trust)
 *  - settle is SERVER-AUTHORITATIVE: it reads the CONSUME ledger row written at
 *    mint (`session:<uuid>`) for the start time and reservation size, and is
 *    idempotent via the `refund:<uuid>` ADJUST row. The client sends ONLY the
 *    sessionId — forged timestamps / replays cannot mint free credits.
 */
import { randomUUID } from "crypto";
import type { Request, Response } from "express";
import prisma from "@/config/db/prisma";
import {
  getBalance,
  consumeCredits,
  grantCredits,
  findReservation,
  hasLedgerEntry,
} from "@/services/avatar/creditService";
import {
  buildTutorSystemPrompt,
  TUTOR_INITIAL_MESSAGE,
  mintTutorSessionToken,
} from "@/services/avatar/anamService";
import { findLessonForAvatar } from "@/services/avatar/lessonResolver";
import {
  buildLearnerContext,
  type LearnerConceptState,
} from "@/services/course/adaptive/learnerContextService";
import { isValidObjectId } from "@/utils/userUtils";
import logger from "@/utils/chalkLogger";
import openAIService from "@/services/openai/openaiService";

const MAX_RESERVE = 10; // minutes per session

// sessionId: real ids are 36-char uuids, but settle's security does not depend
// on strict uuid shape — the reservation lookup is an exact-match on
// `reason: "session:<id>"` in a parameterized Prisma query (no injection
// surface), and a forged id simply finds no row → 404. So we accept any short
// alphanumeric/dash token (which also admits the short synthetic ids used in
// tests); a strict 36-char uuid check would reject legitimate callers' ids
// without adding any security.
const SESSION_ID_RE = /^[a-zA-Z0-9-]{1,64}$/;

/** Map a mastery-row concept state to the label the prompt composer wants. */
const toConcept = (s: LearnerConceptState) => ({ concept: s.title ?? s.topic ?? s.conceptId });

/**
 * Learner context for the tutor prompt, or null when unavailable — the tutor
 * must still start without it. (buildLearnerContext is itself swallow-safe;
 * this guards the remaining failure modes, e.g. malformed return.)
 */
async function learnerContextOrNull(
  userId: string,
  courseSubject: string
): Promise<{ teachingHint: string | null; strengths: { concept: string }[]; weaknesses: { concept: string }[] } | null> {
  try {
    const lc = await buildLearnerContext({ userId, courseSubject });
    if (!lc) return null;
    return {
      teachingHint: lc.teachingHint ?? null,
      strengths: (lc.strengths ?? []).map(toConcept),
      weaknesses: (lc.weaknesses ?? []).map(toConcept),
    };
  } catch (err) {
    logger.warn("avatar", `learner context failed (continuing without): ${err instanceof Error ? err.message : err}`);
    return null;
  }
}

export const getCreditsHandler = async (req: Request, res: Response): Promise<void> => {
  const balance = await getBalance(req.user!.id);
  res.json({ success: true, balance });
};

export const startTutorSessionHandler = async (req: Request, res: Response): Promise<void> => {
  const user = req.user!;
  const { courseId, lessonId } = req.body ?? {};

  if (!courseId || !lessonId) {
    res.status(400).json({ error: "courseId and lessonId are required" });
    return;
  }

  // Resolve the lesson from Course.content (same virtual ids as the app).
  // The id leg is guarded: Prisma throws on a malformed ObjectId in `where`,
  // and the app may legitimately send the publicId instead.
  const course = await prisma.course.findFirst({
    where: {
      OR: [...(isValidObjectId(courseId) ? [{ id: courseId }] : []), { publicId: courseId }],
      userEmail: user.email,
    },
    select: { id: true, content: true, metadata: true, subtopic: true },
  });
  if (!course) {
    res.status(404).json({ error: "Course not found" });
    return;
  }

  let courseContent: unknown;
  try {
    courseContent = JSON.parse(course.content || "{}");
  } catch {
    courseContent = {}; // malformed stored content → lesson resolution 404s below
  }
  const lesson = findLessonForAvatar(courseContent, lessonId);
  if (!lesson) {
    res.status(404).json({ error: `Lesson ${lessonId} not found in course` });
    return;
  }

  // Credits gate + atomic reservation
  const balance = await getBalance(user.id);
  if (balance < 1) {
    res.status(402).json({ error: "You're out of tutor credits.", code: "NO_CREDITS", balance });
    return;
  }
  const reservedCredits = Math.min(balance, MAX_RESERVE);
  const sessionId = randomUUID();
  const reservation = await consumeCredits({ userId: user.id, amount: reservedCredits, reason: `session:${sessionId}` });
  if (!reservation.consumed) {
    // raced to zero between the check and the consume
    res.status(402).json({ error: "You're out of tutor credits.", code: "NO_CREDITS", balance: 0 });
    return;
  }

  // Mint the Anam token with the lesson + learner context baked in
  let sessionToken: string;
  const sessionStartedAt = Date.now();
  // Stream orientation: the web video-call view requests landscape; anything
  // else (and the mobile app, which sends no layout) keeps the portrait stage.
  const layout = req.body?.layout === "landscape" ? "landscape" as const : "portrait" as const;
  try {
    const learnerContext = await learnerContextOrNull(user.id, course.subtopic ?? "");
    sessionToken = await mintTutorSessionToken({
      layout,
      systemPrompt: buildTutorSystemPrompt({
        lesson,
        courseMeta: {
          subject: course.subtopic,
          educationLevel: course.metadata?.educationLevel ?? null,
          country: course.metadata?.country ?? null,
        },
        learnerContext,
        studentName: user.name, // she greets and teaches the student by name
        sessionMinutes: Math.min(reservedCredits, 10), // paces the lesson to the cap
      }),
      initialMessage: TUTOR_INITIAL_MESSAGE(lesson.title, user.name),
      reservedCredits,
      sessionId, // → Anam clientLabel, for the fair-refund usage sweep
    });
  } catch (err) {
    try {
      await grantCredits({ userId: user.id, amount: reservedCredits, type: "ADJUST", reason: `refund:${sessionId}` });
    } catch (e) {
      logger.error("avatar", `REFUND FAILED for ${sessionId}: ${e}`);
    }
    const status = (err as { status?: number }).status ?? 502;
    logger.error("avatar", `mint failed for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`);
    res.status(status).json({
      error: "Couldn't start the tutor session right now. Your credits were refunded.",
      // generic on purpose — internal error text (e.g. upstream bodies, config
      // names) must not leak to clients; the real cause lives in the log above
      detail: "The tutor service is temporarily unavailable.",
    });
    return;
  }

  res.json({ success: true, sessionToken, sessionId, reservedCredits, sessionStartedAt });
};

export const settleTutorSessionHandler = async (req: Request, res: Response): Promise<void> => {
  const user = req.user!;
  const { sessionId } = req.body ?? {};
  if (typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId)) {
    res.status(400).json({ error: "sessionId is required" });
    return;
  }
  const reservation = await findReservation(user.id, sessionId);
  if (!reservation) {
    res.status(404).json({ error: "Unknown session" });
    return;
  }

  if (await hasLedgerEntry(user.id, "ADJUST", `refund:${sessionId}`)) {
    res.json({ success: true, refunded: 0, minutesUsed: -reservation.amount, alreadySettled: true });
    return;
  }

  const reserved = -reservation.amount;
  // 30-second connection grace: mint → WebRTC handshake → first video takes
  // 5-10s, and connect failures settle within seconds — charging ceil(elapsed)
  // burned a full credit on a 3.4s failed connect (observed live 2026-10-02).
  // The first 30s of wall time are on us; full sessions still bill every
  // reserved minute.
  const SETTLE_GRACE_MS = 30_000;
  const billableMs = Math.max(0, Date.now() - reservation.createdAt.getTime() - SETTLE_GRACE_MS);
  const minutesUsed = Math.min(reserved, Math.ceil(billableMs / 60000));
  const refund = reserved - minutesUsed; // ∈ [0, reserved] by construction
  if (refund > 0) {
    await grantCredits({ userId: user.id, amount: refund, type: "ADJUST", reason: `refund:${sessionId}` });
  }
  res.json({ success: true, minutesUsed, refunded: refund });

  // Fire-and-forget: ~50-word session summary persisted for the Jerry's Path
  // dossier (plan §4 — "taught X, still weak on Y" comes from these rows).
  // MUST never block or fail the settle response: fully try/catch-swallowed,
  // floating promise, best-effort AI with a deterministic fallback text.
  // courseId/lessonId are not recoverable here — the mint handler holds them
  // but the settle path only sees the credit ledger (reservation lookup), so
  // we persist what exists (sessionId + userId) until mint persists its own.
  void persistTutorSessionSummary({
    sessionId,
    userId: user.id,
    reserved,
    minutesUsed,
    refunded: refund,
    startedAt: reservation.createdAt,
  }).catch(() => { /* unreachable — persistTutorSessionSummary never throws */ });
};

interface SessionSummaryContext {
  sessionId: string;
  userId: string;
  reserved: number;
  minutesUsed: number;
  refunded: number;
  startedAt: Date;
}

async function persistTutorSessionSummary(ctx: SessionSummaryContext): Promise<void> {
  try {
    let summary = "";
    try {
      const result = await openAIService.chatCompletion(
        [
          {
            role: "system",
            content:
              "You are writing a short teacher's log entry for one avatar-tutor session with a 12-16 year old student. " +
              "Write a factual, plain-English record of about 50 words: what kind of session it was, how long it ran, and what the tutor should pick up next time. " +
              "Simple words, no jargon, no emojis, no student name. Return ONLY the log text.",
          },
          {
            role: "user",
            content:
              `Session record:\n` +
              `- date: ${ctx.startedAt.toISOString().slice(0, 10)}\n` +
              `- billed duration: ${ctx.minutesUsed} minute(s) (of ${ctx.reserved} reserved)\n` +
              `- unused minutes refunded: ${ctx.refunded}\n\n` +
              (ctx.minutesUsed <= 1
                ? "This was a very short session (likely a quick connect-and-drop). Reflect that honestly."
                : "Write the ~50-word session log."),
          },
        ],
        { feature: "avatar", maxTokens: 140, temperature: 0.4, timeoutMs: 15000 }
      );
      summary = result.content.trim();
    } catch {
      summary = ""; // AI unavailable — deterministic fallback below keeps the dossier fed
    }
    if (!summary) {
      summary =
        `Avatar tutor session on ${ctx.startedAt.toISOString().slice(0, 10)}: ` +
        `${ctx.minutesUsed} minute(s) of a ${ctx.reserved}-minute reservation` +
        (ctx.refunded > 0 ? `; ${ctx.refunded} unused minute(s) refunded.` : ".");
    }
    await prisma.tutorSessionSummary.upsert({
      where: { sessionId: ctx.sessionId },
      update: { summary },
      create: { sessionId: ctx.sessionId, userId: ctx.userId, summary },
    });
  } catch (err) {
    // Swallow everything — a missing session summary must never surface anywhere.
    logger.warn(
      "avatar",
      `session summary skipped for ${ctx.sessionId}: ${err instanceof Error ? err.message : err}`
    );
  }
}
