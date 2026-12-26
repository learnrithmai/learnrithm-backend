/**
 * AI Teacher endpoints (/api/v2/teacher). A voice teacher on a checked
 * teaching board: the browser speaks and listens through Cartesia with a
 * short-lived token minted here; every teacher reply streams from /turn as
 * beats whose board steps already passed board/validate.ts.
 *
 * Metering is server-side: a session's cap comes from the allowance at start,
 * /turn refuses once it is spent, the Cartesia token never outlives it, and
 * settle charges what the server measured (start → last sign of life).
 */
import type { Request, Response } from "express";
import { z } from "zod";
import prisma from "@/config/db/prisma";
import logger from "@/utils/chalkLogger";
import { isValidObjectId } from "@/utils/userUtils";
import { findLessonForAvatar } from "@/services/avatar/lessonResolver";
import { trimTheory } from "@/services/avatar/anamService";
import { buildLearnerContext, type LearnerConceptState } from "@/services/course/adaptive/learnerContextService";
import type { SafeUser } from "@/utils/paymentUtils";
import { billableSeconds, charge, getAllowance, teacherLimits } from "@/services/teacher/access";
import { CARTESIA_STT_MODEL, CARTESIA_TTS_MODEL, CARTESIA_VERSION, CartesiaError, mintCartesiaToken } from "@/services/teacher/cartesia";
import { buildTeacherSystemPrompt, studentTurnText } from "@/services/teacher/prompt";
import { runTeacherTurn } from "@/services/teacher/brain";
import {
  closeSession,
  createSession,
  getSession,
  newSessionId,
  openSessionsFor,
  recordTurn,
  touchSession,
  truncateLastAssistant,
  type TeacherContext,
  type TeacherSessionDoc,
} from "@/services/teacher/teacherStore";
import { pickTeacherVoice } from "@/services/teacher/voices";
import { checkHomeworkImage, ImageError } from "@/services/teacher/image";

const SESSION_ID = z.string().regex(/^[a-zA-Z0-9-]{8,64}$/);

const StartBody = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("lesson"),
    courseId: z.string().min(1).max(64),
    lessonId: z.string().regex(/^lesson-\d{1,3}-\d{1,3}$/),
    topicId: z.string().max(200).optional(),
  }),
  z.object({
    mode: z.literal("homework"),
    /** Optional hint from the student ("maths", "chemistry"). */
    subject: z.string().max(60).optional(),
  }),
]);

const TurnBody = z.object({
  sessionId: SESSION_ID,
  text: z.string().max(2000).default(""),
  /** What the student heard before interrupting (the teacher's words up to the cut). */
  heard: z.string().max(2000).optional(),
  /** The teacher said she would carry on ("next":"continue"): no student input. */
  continue: z.boolean().optional(),
  /** The student said nothing after the teacher's question. */
  silent: z.boolean().optional(),
  /** A photo of the student's work (homework mode), as a data: URL. */
  image: z.string().max(6_000_000).optional(),
});

const SessionOnly = z.object({ sessionId: SESSION_ID });

const label = (s: LearnerConceptState) => s.title ?? s.topic ?? s.conceptId;

function voiceConfig(session: Pick<TeacherSessionDoc, "voice">) {
  return {
    ...session.voice,
    ttsModel: CARTESIA_TTS_MODEL,
    sttModel: CARTESIA_STT_MODEL,
    cartesiaVersion: CARTESIA_VERSION,
  };
}

const secondsLeft = (s: TeacherSessionDoc, nowMs: number) =>
  Math.max(0, s.capSeconds - Math.round((nowMs - s.startedAtMs) / 1000));

/** Close a session and charge it (no-op when it was already closed). */
async function settle(user: SafeUser, s: TeacherSessionDoc, nowMs: number) {
  const usedSeconds = billableSeconds(s, nowMs);
  // Close first (exactly once), then charge — a retry or a race finds it closed.
  const placeholder = { usedSeconds, freeSeconds: 0, proSeconds: 0, creditsCharged: 0 };
  if (!(await closeSession(s._id, nowMs, placeholder))) return null;
  const billing = await charge(user, s._id, usedSeconds, nowMs);
  await closeSession(s._id, nowMs, billing).catch(() => {}); // already closed: record the final billing best-effort
  return billing;
}

/** A lesson from the student's own course, with what we know about their weak spots. */
async function resolveLesson(user: { id: string; email: string }, courseId: string, lessonId: string, topicId?: string) {
  const course = await prisma.course.findFirst({
    where: {
      OR: [...(isValidObjectId(courseId) ? [{ id: courseId }] : []), { publicId: courseId }],
      userEmail: user.email,
    },
    select: { id: true, content: true, metadata: true, subtopic: true, mainTopic: true },
  });
  if (!course) return null;
  let content: unknown = {};
  try {
    content = JSON.parse(course.content || "{}");
  } catch {
    /* malformed → not found */
  }
  const lesson = findLessonForAvatar(content, lessonId);
  if (!lesson) return null;
  const meta = (course.metadata ?? {}) as { educationLevel?: string | null; language?: string | null };

  let learner: Pick<TeacherContext, "weaknesses" | "strengths" | "teachingHint"> = {};
  try {
    const lc = await buildLearnerContext({ userId: user.id, courseSubject: course.subtopic ?? "" });
    learner = {
      weaknesses: (lc?.weaknesses ?? []).slice(0, 6).map(label),
      strengths: (lc?.strengths ?? []).slice(0, 4).map(label),
      teachingHint: lc?.teachingHint ?? null,
    };
  } catch {
    /* the class still starts without learner context */
  }
  return {
    courseId: course.id,
    lessonId,
    topicId: topicId ?? null,
    language: meta.language ?? null,
    context: {
      title: lesson.title,
      material: trimTheory(lesson.content || "", 1800),
      objective: lesson.objective ?? null,
      keyPoints: lesson.keyTakeaways ?? lesson.concepts ?? [],
      subject: course.subtopic ?? course.mainTopic ?? null,
      educationLevel: meta.educationLevel ?? null,
      ...learner,
    } satisfies TeacherContext,
  };
}

export const getTeacherAllowanceHandler = async (req: Request, res: Response): Promise<void> => {
  const allowance = await getAllowance(req.user as SafeUser);
  res.json({ success: true, allowance, limits: teacherLimits() });
};

export const startTeacherSessionHandler = async (req: Request, res: Response): Promise<void> => {
  const user = req.user!;
  const parsed = StartBody.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: "mode, courseId and lessonId are required" });
    return;
  }
  const body = parsed.data;
  let resolved: { context: TeacherContext; courseId: string | null; lessonId: string | null; topicId: string | null; language?: string | null } | null;
  if (body.mode === "lesson") {
    resolved = await resolveLesson(user, body.courseId, body.lessonId, body.topicId);
    if (!resolved) {
      res.status(404).json({ error: "Lesson not found in course" });
      return;
    }
  } else {
    resolved = {
      courseId: null,
      lessonId: null,
      topicId: null,
      context: {
        title: body.subject ? `Homework help: ${body.subject}` : "Homework help",
        material:
          "The student will show you a photo of their homework and tell you where they are stuck. Read the photo carefully. " +
          "If you cannot read part of it, say so and ask them to show it again or read it out. Never invent what the question says.",
        subject: body.subject ?? null,
      },
    };
  }

  const nowMs = Date.now();
  // One class at a time: close (and charge) any class left open.
  for (const open of await openSessionsFor(user.id)) {
    await settle(user as SafeUser, open, nowMs).catch((e) =>
      logger.warn("teacher", `closing stale session ${open._id} failed: ${e instanceof Error ? e.message : e}`),
    );
  }

  const allowance = await getAllowance(user as SafeUser, nowMs);
  if (allowance.totalSeconds < 60) {
    res.status(402).json({ error: "You've used your AI Teacher minutes.", code: "NO_TEACHER_MINUTES", allowance });
    return;
  }
  const capSeconds = Math.min(allowance.totalSeconds, teacherLimits().maxSessionMinutes * 60);

  const voice = pickTeacherVoice({ country: user.country, language: resolved.language ?? user.language });
  const context = resolved.context;

  const session = await createSession({
    _id: newSessionId(),
    userId: user.id,
    mode: body.mode,
    courseId: resolved.courseId,
    lessonId: resolved.lessonId,
    topicId: resolved.topicId,
    studentName: user.name ?? null,
    voice,
    context,
    history: [],
    boardIds: [],
    pendingNotes: [],
    startedAtMs: nowMs,
    lastSeenAtMs: nowMs,
    capSeconds,
    endedAtMs: null,
    billing: null,
    turns: 0,
  });

  try {
    const token = await mintCartesiaToken(capSeconds + 60);
    res.json({
      success: true,
      sessionId: session._id,
      title: context.title,
      capSeconds,
      allowance,
      voice: voiceConfig(session),
      cartesia: { token: token.token, expiresAt: token.expiresAtMs },
    });
  } catch (err) {
    await closeSession(session._id, Date.now(), { usedSeconds: 0, freeSeconds: 0, proSeconds: 0, creditsCharged: 0 }).catch(() => {});
    logger.error("teacher", `token mint failed: ${err instanceof Error ? err.message : err}`);
    res.status(err instanceof CartesiaError ? err.status : 502).json({ error: "The teacher's voice is unavailable right now. Try again in a minute." });
  }
};

export const teacherTurnHandler = async (req: Request, res: Response): Promise<void> => {
  const user = req.user!;
  const parsed = TurnBody.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: "sessionId is required" });
    return;
  }
  const { sessionId, text, heard, continue: carryOn, silent } = parsed.data;
  let image: string | null = null;
  if (parsed.data.image) {
    try {
      image = checkHomeworkImage(parsed.data.image);
    } catch (e) {
      res.status(400).json({ error: e instanceof ImageError ? e.message : "Couldn't read that photo." });
      return;
    }
  }
  const session = await getSession(sessionId, user.id);
  if (!session) {
    res.status(404).json({ error: "Unknown class" });
    return;
  }
  if (session.endedAtMs) {
    res.status(409).json({ error: "This class has ended", code: "CLASS_ENDED" });
    return;
  }
  const nowMs = Date.now();
  const left = secondsLeft(session, nowMs);
  if (left <= 0) {
    res.status(402).json({ error: "Time is up for this class", code: "TIME_UP" });
    return;
  }

  let history = session.history;
  if (heard !== undefined && history.length) history = await truncateLastAssistant(session._id, history, heard);

  const studentText = studentTurnText({
    text,
    isFirstTurn: session.turns === 0,
    interruptedAfter: heard ?? null,
    carryOn: Boolean(carryOn),
    silent: Boolean(silent),
    boardNotes: session.pendingNotes,
    secondsLeft: left,
    hasImage: Boolean(image),
  });
  const system = buildTeacherSystemPrompt({
    mode: session.mode,
    teacherName: session.voice.name,
    language: session.voice.language,
    studentName: session.studentName,
    context: session.context,
    maxMinutes: Math.round(session.capSeconds / 60),
  });

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();
  const send = (event: string, data: unknown) => {
    if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  const abort = new AbortController();
  req.on("close", () => abort.abort());

  try {
    const result = await runTeacherTurn({
      system,
      history,
      studentText,
      imageDataUrl: image,
      boardIds: session.boardIds,
      signal: abort.signal,
      onBeat: (beat) => send("beat", beat),
    });
    await recordTurn(session._id, {
      add: [
        { role: "user", content: studentText },
        { role: "assistant", content: result.historyText || "…" },
      ],
      boardIds: result.boardIds,
      pendingNotes: result.notes,
      nowMs: Date.now(),
    });
    send("done", { next: result.next, summary: result.summary, secondsLeft: secondsLeft(session, Date.now()), dropped: result.notes.length });
  } catch (err) {
    logger.error("teacher", `turn failed: ${err instanceof Error ? err.message : err}`);
    send("error", { error: "The teacher lost her train of thought. Say that again?" });
  } finally {
    res.end();
  }
};

export const teacherHeartbeatHandler = async (req: Request, res: Response): Promise<void> => {
  const parsed = SessionOnly.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: "sessionId is required" });
    return;
  }
  const session = await getSession(parsed.data.sessionId, req.user!.id);
  if (!session || session.endedAtMs) {
    res.status(409).json({ error: "This class has ended", code: "CLASS_ENDED" });
    return;
  }
  const nowMs = Date.now();
  await touchSession(session._id, nowMs);
  res.json({ success: true, secondsLeft: secondsLeft(session, nowMs) });
};

export const teacherTokenHandler = async (req: Request, res: Response): Promise<void> => {
  const parsed = SessionOnly.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: "sessionId is required" });
    return;
  }
  const session = await getSession(parsed.data.sessionId, req.user!.id);
  if (!session || session.endedAtMs) {
    res.status(409).json({ error: "This class has ended", code: "CLASS_ENDED" });
    return;
  }
  const left = secondsLeft(session, Date.now());
  if (left <= 0) {
    res.status(402).json({ error: "Time is up for this class", code: "TIME_UP" });
    return;
  }
  try {
    const token = await mintCartesiaToken(left + 60);
    res.json({ success: true, cartesia: { token: token.token, expiresAt: token.expiresAtMs }, secondsLeft: left });
  } catch (err) {
    res.status(err instanceof CartesiaError ? err.status : 502).json({ error: "The teacher's voice is unavailable right now." });
  }
};

export const settleTeacherSessionHandler = async (req: Request, res: Response): Promise<void> => {
  const parsed = SessionOnly.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: "sessionId is required" });
    return;
  }
  const user = req.user as SafeUser;
  const session = await getSession(parsed.data.sessionId, user.id);
  if (!session) {
    res.status(404).json({ error: "Unknown class" });
    return;
  }
  if (session.endedAtMs) {
    res.json({ success: true, alreadySettled: true, billing: session.billing });
    return;
  }
  const billing = await settle(user, session, Date.now());
  res.json({ success: true, billing, allowance: await getAllowance(user) });
};
