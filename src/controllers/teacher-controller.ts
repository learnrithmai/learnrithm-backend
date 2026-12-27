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
  getPrefs,
  savePrefs,
  setExamResult,
} from "@/services/teacher/teacherStore";
import { generateBankQuiz, getExamCatalog } from "@/services/examBank/bankService";
import { completeDailyClass, dailyDoneToday, dailyMaterial, DAILY_MINUTES, pickDailyTopic } from "@/services/teacher/daily";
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
  z.object({
    mode: z.literal("exam"),
    /** Exam-bank slug; omit (with examName) for an exam we have no bank for. */
    examSlug: z.string().max(60).optional(),
    examName: z.string().max(60).optional(),
    subjectId: z.string().max(60).optional(),
    subjectName: z.string().max(60).optional(),
  }),
  z.object({ mode: z.literal("daily") }),
]);

const PrefsBody = z.object({
  examSlug: z.string().max(60).nullable().optional(),
  examName: z.string().max(60).optional(),
  subjectId: z.string().max(60).nullable().optional(),
  subjectName: z.string().max(60).nullable().optional(),
});

/**
 * Check an exam choice against the exam bank and normalise it. A slug must be a
 * real exam (and the subject one of its subjects); otherwise a typed exam name is kept as is.
 */
async function normaliseExam(input: { examSlug?: string | null; examName?: string; subjectId?: string | null; subjectName?: string | null }) {
  const clean = (v?: string | null) => (v ?? "").replace(/[<>{}\\]/g, "").trim().slice(0, 60);
  if (input.examSlug) {
    const exam = (await getExamCatalog()).find((e) => e.slug === input.examSlug);
    if (!exam) return null;
    const subject = input.subjectId ? exam.subjects.find((s) => s.id === input.subjectId) : undefined;
    if (input.subjectId && !subject) return null;
    return { examSlug: exam.slug, examName: exam.name, subjectId: subject?.id ?? null, subjectName: subject?.name ?? null };
  }
  const examName = clean(input.examName);
  if (!examName) return null;
  return { examSlug: null, examName, subjectId: null, subjectName: clean(input.subjectName) || null };
}

/** Reference questions from the real exam bank, so the oral exam matches the exam's style and level. */
async function examMaterial(exam: { examSlug: string | null; examName: string; subjectId: string | null; subjectName: string | null }): Promise<string> {
  const header = `Exam: ${exam.examName}${exam.subjectName ? ` — ${exam.subjectName}` : ""}.`;
  if (!exam.examSlug) {
    return `${header} We have no past papers for this exam: write your own questions in its style and at its level.`;
  }
  try {
    const quiz = await generateBankQuiz({ examSlug: exam.examSlug, subjectId: exam.subjectId ?? undefined, questionCount: 8 });
    const lines = quiz.questions.map(
      (q, i) =>
        `${i + 1}. ${q.question.slice(0, 400)}\n   Options: ${q.options.join(" | ").slice(0, 300)}\n   Answer: ${q.correctAnswer.slice(0, 120)}` +
        (q.explanation ? `\n   Why: ${q.explanation.slice(0, 240)}` : ""),
    );
    return `${header}\nReference questions from real past papers (never reveal the answers before the student answers):\n${lines.join("\n")}`;
  } catch {
    return `${header} No past questions were available: write your own questions in this exam's style and at its level.`;
  }
}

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
  if (!(await closeSession(s._id, nowMs, placeholder))) return { billing: null, daily: null };
  const billing = await charge(user, s._id, usedSeconds, nowMs);
  await closeSession(s._id, nowMs, billing).catch(() => {}); // already closed: record the final billing best-effort
  let daily: { counted: boolean; streak: number | null } | null = null;
  if (s.mode === "daily") {
    const topic = typeof s.context.extra?.dailyTopic === "string" ? s.context.extra.dailyTopic : null;
    const u = user as SafeUser & { timezone?: string | null };
    daily = await completeDailyClass({ id: u.id, email: u.email, timezone: u.timezone }, { sessionId: s._id, usedSeconds, topic }, new Date(nowMs));
  }
  return { billing, daily };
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
  } else if (body.mode === "daily") {
    const [topic, prefs] = await Promise.all([pickDailyTopic(user.id), getPrefs(user.id).catch(() => null)]);
    resolved = {
      courseId: null,
      lessonId: null,
      topicId: null,
      context: {
        title: topic.topic ? `Today's class: ${topic.topic}` : "Today's class",
        material: dailyMaterial(topic, prefs?.examName),
        subject: topic.subject,
        extra: { dailyTopic: topic.topic, dailySource: topic.source },
      },
    };
  } else if (body.mode === "exam") {
    const exam = await normaliseExam(body);
    if (!exam) {
      res.status(400).json({ error: "Choose an exam to practise for" });
      return;
    }
    // Remember the choice: next time the student is not asked again.
    await savePrefs({ _id: user.id, ...exam, updatedAtMs: Date.now() }).catch(() => {});
    resolved = {
      courseId: null,
      lessonId: null,
      topicId: null,
      context: {
        title: `Oral exam: ${exam.examName}${exam.subjectName ? ` — ${exam.subjectName}` : ""}`,
        material: await examMaterial(exam),
        subject: exam.subjectName ?? exam.examName,
      },
    };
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
  const capSeconds = Math.min(
    allowance.totalSeconds,
    (body.mode === "daily" ? DAILY_MINUTES : teacherLimits().maxSessionMinutes) * 60,
  );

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
      onSay: (say) => send("say", say),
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
    if (result.result && session.mode === "exam") await setExamResult(session._id, result.result).catch(() => {});
    send("done", {
      next: result.next,
      summary: result.summary,
      result: session.mode === "exam" ? result.result : null,
      secondsLeft: secondsLeft(session, Date.now()),
      dropped: result.notes.length,
    });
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

/** Today's class: the topic it would teach and whether today's class already counted. */
export const getDailyClassHandler = async (req: Request, res: Response): Promise<void> => {
  const user = req.user as SafeUser & { timezone?: string | null };
  const [topic, done] = await Promise.all([pickDailyTopic(user.id), dailyDoneToday(user.id, user.timezone)]);
  res.json({ success: true, topic: topic.topic, subject: topic.subject, reason: topic.reason, source: topic.source, minutes: DAILY_MINUTES, doneToday: done });
};

export const getTeacherPrefsHandler = async (req: Request, res: Response): Promise<void> => {
  const prefs = await getPrefs(req.user!.id);
  res.json({ success: true, prefs: prefs ? { examSlug: prefs.examSlug, examName: prefs.examName, subjectId: prefs.subjectId, subjectName: prefs.subjectName } : null });
};

/** Save the exam the student is preparing for (onboarding, or changed on the oral exam page). */
export const saveTeacherPrefsHandler = async (req: Request, res: Response): Promise<void> => {
  const parsed = PrefsBody.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid exam choice" });
    return;
  }
  const exam = await normaliseExam(parsed.data);
  if (!exam) {
    res.status(400).json({ error: "Unknown exam" });
    return;
  }
  await savePrefs({ _id: req.user!.id, ...exam, updatedAtMs: Date.now() });
  res.json({ success: true, prefs: exam });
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
  const { billing, daily } = await settle(user, session, Date.now());
  res.json({ success: true, billing, daily, allowance: await getAllowance(user) });
};

/**
 * Voice for a quiz: the student's teacher voice and a short-lived Cartesia token, so the
 * quiz can read questions aloud and hear spoken answers. No class is opened: the quiz
 * itself is marked in the app as before. Ask again for a fresh token before this one ends.
 */
export const VOICE_QUIZ_TOKEN_SECONDS = 30 * 60;
export const teacherVoiceHandler = async (req: Request, res: Response): Promise<void> => {
  const user = req.user as SafeUser & { country?: string | null; language?: string | null };
  const allowance = await getAllowance(user);
  if (!allowance.free && allowance.totalSeconds < 60) {
    res.status(402).json({ error: "You've used your AI Teacher minutes.", code: "NO_TEACHER_MINUTES" });
    return;
  }
  try {
    const token = await mintCartesiaToken(VOICE_QUIZ_TOKEN_SECONDS);
    const voice = pickTeacherVoice({ country: user.country, language: user.language });
    res.json({
      success: true,
      voice: voiceConfig({ voice }),
      cartesia: { token: token.token, expiresAt: token.expiresAtMs },
    });
  } catch (err) {
    logger.error("teacher", `voice token mint failed: ${err instanceof Error ? err.message : err}`);
    res.status(err instanceof CartesiaError ? err.status : 502).json({ error: "The teacher's voice is unavailable right now." });
  }
};
