/**
 * Quiz Session Controller
 *
 * Handles the full shared-quiz session lifecycle:
 * - Create session (with unique code generation)
 * - List user's sessions
 * - Start/join a session
 * - Submit answers (with scoring, QuizResult creation, emails)
 * - Leaderboard
 * - Close session
 * - Invite students by email
 */

import { Request, Response } from "express";
import prisma from "@/config/db/prisma";
import { z } from "zod";
import { sendEmail } from "@/utils/emailUtils";
import { notifyQuizGenerated } from "@/services/oneSignalService";
import { notifyTelegramActivity } from "@/services/telegramActivityNotifier";
import { recordEvent } from "@/services/activityService";
import { ActivityEventType } from "@/notifications/constants";
import { emitQuizEvidence } from "@/services/mastery/learningEventWiring";
import {
  calculateQuizXPAward,
  rollLuckyXp,
  xpForLevel,
} from "@/utils/xpLeveling";
import { advanceDayStreak, AdvanceStreakResult } from "@/utils/streakEngine";
import { runAwardTransaction, awardXp, awardXpSafe, XpAwardResult } from "@/services/xp/awardXp";
import { correctnessFromQuestions } from "@/services/xp/xpMath";
import { onStreakAdvanced } from "@/services/xp/streakRewards";
import { awardLiveQuizPlacements, liveQuizCreateAward, liveQuizJoinAward } from "@/services/xp/sourceAwards";
import { guestParticipants, writeGuestsAllowed } from "@/services/quiz/clipGrowth";

// ─── Validation Schemas ────────────────────────────────────────

const MAX_SESSION_QUESTIONS = 100;
const textish = z.union([z.string(), z.number()]).transform(String);
const SessionQuestionSchema = z.object({
  question: z.string().min(1),
  options: z.array(textish).min(2),
  correctAnswer: textish.pipe(z.string().min(1)),
  explanation: z.string().nullish(),
  difficulty: z.string().nullish(),
  topic: z.string().nullish(),
  type: z.string().nullish(),
  educationLevel: z.string().nullish(),
  explanationVideo: z.string().nullish(),
});

const CreateSessionSchema = z.object({
  title: z.string().min(1),
  topic: z.string().min(1),
  subtopics: z.array(z.string()).default([]),
  difficulty: z.string().min(1),
  numberOfQuestions: z.number().int().min(1),
  // Each question must have what the SharedQuizSessionQuestions composite
  // requires; a missing field used to reach Prisma and answer 500. difficulty
  // and topic default to the session's own.
  questions: z.array(SessionQuestionSchema).min(1).max(MAX_SESSION_QUESTIONS),
  // The client sends `timeLimit: null` when no limit — accept nullish
  // (previously a hard ZodError → 500 on every group-quiz create).
  timeLimit: z.number().int().nullish(),
  allowMultipleAttempts: z.boolean().optional().default(false),
  showAnswersAfter: z.boolean().optional().default(true),
  expiresAt: z.string().datetime().optional(),
  // "Allow guests" (default) vs "Accounts only" for the no-account join link.
  allowGuests: z.boolean().optional(),
});

const SubmitSchema = z.object({
  completedQuestions: z.array(z.any()),
  timeSpent: z.number().int().optional(),
});

const InviteStudentsSchema = z.object({
  sessionCode: z.string().min(1),
  emails: z.array(z.string().email()).min(1).max(100),
});

// ─── Helpers ───────────────────────────────────────────────────

function generateSessionCode(length = 6): string {
  const chars = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < length; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

async function uniqueSessionCode(): Promise<string> {
  for (let i = 0; i < 10; i++) {
    const code = generateSessionCode(6);
    const existing = await prisma.sharedQuizSession.findUnique({
      where: { sessionCode: code },
    });
    if (!existing) return code;
  }
  throw new Error("Failed to generate unique session code");
}

function computeScore(
  completedQuestions: Record<string, unknown>[]
): { score: number; total: number; accuracy: number } {
  const total = completedQuestions.length;
  const score = completedQuestions.reduce((acc, q) => {
    const userAnswer = (q?.userAnswer ?? q?.selectedAnswer) as string | undefined;
    const correctAnswer = q?.correctAnswer as string | undefined;
    return (
      acc +
      (userAnswer &&
        correctAnswer &&
        String(userAnswer).trim() === String(correctAnswer).trim()
        ? 1
        : 0)
    );
  }, 0);
  const accuracy =
    total > 0 ? Math.round((score / total) * 10000) / 100 : 0;
  return { score, total, accuracy };
}

/**
 * The submitted answers, at most one per session question, each carrying the
 * session's correct answer. Answers are matched by question id (the session
 * stores ids 0..n-1), else by position; extra or repeated answers are dropped.
 */
export function gradeAgainstSession(
  submitted: unknown[],
  sessionQuestions: unknown[] | null | undefined
): Record<string, unknown>[] {
  const qs = Array.isArray(sessionQuestions) ? (sessionQuestions as Array<Record<string, unknown>>) : [];
  if (qs.length === 0) return [];
  const byId = new Map<string, number>();
  qs.forEach((q, i) => byId.set(String(q?.id ?? i), i));
  const used = new Set<number>();
  const out: Record<string, unknown>[] = [];
  submitted.forEach((raw, pos) => {
    if (!raw || typeof raw !== "object") return;
    const a = raw as Record<string, unknown>;
    let idx = a.id !== undefined && a.id !== null ? byId.get(String(a.id)) : undefined;
    if (idx === undefined) idx = pos < qs.length ? pos : undefined;
    if (idx === undefined || used.has(idx)) return;
    used.add(idx);
    const q = qs[idx];
    out.push({
      ...a,
      id: q?.id ?? idx,
      question: q?.question ?? a.question,
      options: Array.isArray(q?.options) ? q.options : a.options,
      correctAnswer: q?.correctAnswer,
      explanation: q?.explanation ?? a.explanation,
      difficulty: q?.difficulty ?? a.difficulty,
      isCorrect: undefined,
    });
  });
  return out;
}

// In-memory deduplication for double-submit prevention
const recentSubmissions = new Map<string, number>();
/** Tries at paying a live-quiz submission before giving up (the attempt itself is already saved). */
const SUBMIT_AWARD_ATTEMPTS = 2;
const DEDUP_WINDOW_MS = 10_000;

// Cleanup stale entries every 60 s
setInterval(() => {
  const cutoff = Date.now() - DEDUP_WINDOW_MS * 6;
  for (const [key, ts] of recentSubmissions) {
    if (ts < cutoff) recentSubmissions.delete(key);
  }
}, 60_000);

// ─── Handlers ──────────────────────────────────────────────────

/**
 * GET /quiz/sessions — List authenticated user's sessions
 */
export const listSessions = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string };
  const sessions = await prisma.sharedQuizSession.findMany({
    where: { creatorEmail: user.email },
    orderBy: [{ isActive: "desc" }, { createdAt: "desc" }],
    select: {
      id: true,
      title: true,
      topic: true,
      sessionCode: true,
      isActive: true,
      createdAt: true,
      expiresAt: true,
      participants: true,
    },
  });

  const formatted = sessions.map((s) => {
    const participantsArray = Array.isArray(s.participants)
      ? (s.participants as unknown[])
      : [];
    return {
      id: s.id,
      title: s.title,
      topic: s.topic,
      sessionCode: s.sessionCode,
      isActive: s.isActive,
      createdAt: s.createdAt,
      expiresAt: s.expiresAt,
      participantCount: participantsArray.length,
    };
  });

  res.json({ success: true, sessions: formatted });
};

/**
 * POST /quiz/sessions — Create a new shared quiz session
 */
export const createSession = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string; name?: string };
  const data = CreateSessionSchema.parse(req.body);
  const sessionCode = await uniqueSessionCode();

  const created = await prisma.sharedQuizSession.create({
    data: {
      creatorId: user.id,
      creatorEmail: user.email,
      creatorName: user.name || '',
      sessionCode,
      title: data.title,
      topic: data.topic,
      subtopics: data.subtopics,
      difficulty: data.difficulty,
      numberOfQuestions: data.numberOfQuestions,
      // Embedded composite requires an explicit Int id per question; the
      // client sends plain objects without one. explanationVideo rides along
      // (schema type declares it) so group-quiz joiners get videos too.
      questions: data.questions.map((q, index) => ({
        id: index,
        type: q.type ?? 'multiple-choice',
        question: q.question,
        options: q.options,
        correctAnswer: q.correctAnswer,
        explanation: q.explanation ?? '',
        difficulty: q.difficulty || data.difficulty,
        topic: q.topic || data.topic,
        ...(q.educationLevel ? { educationLevel: q.educationLevel } : {}),
        ...(q.explanationVideo ? { explanationVideo: q.explanationVideo } : {}),
      })),
      timeLimit: data.timeLimit ?? null,
      allowMultipleAttempts: data.allowMultipleAttempts ?? false,
      showAnswersAfter: data.showAnswersAfter ?? true,
      isActive: true,
      participants: [],
      expiresAt: data.expiresAt ? new Date(data.expiresAt) : null,
      // Schema has no @default(now()) on createdAt — required explicitly.
      createdAt: new Date(),
    } as any,
  });

  // Only "Accounts only" needs a row; guests are allowed by default.
  if (data.allowGuests === false) {
    await writeGuestsAllowed(created.sessionCode, false).catch((e) =>
      console.warn("[quiz] could not store the guest setting:", e)
    );
  }

  const baseUrl =
    process.env.NEXT_PUBLIC_APP_URL || "https://app.learnrithm.com";
  const joinLink = `${baseUrl}/quiz/join/${created.sessionCode}`;

  // Fire-and-forget email to creator
  sendEmail({
    from: "Learnrithm AI <noreply@learnrithm.com>",
    to: user.email,
    subject: `Live Quiz Created: ${created.title}`,
    html: `<p>Your live quiz "<strong>${created.title}</strong>" on <strong>${created.topic}</strong> has been created.</p>
           <p>Session code: <strong>${created.sessionCode}</strong></p>
           <p>Share link: <a href="${joinLink}">${joinLink}</a></p>
           <p>Questions: ${created.numberOfQuestions}</p>`,
  }).catch((e) => console.warn("[quiz] Creator email failed:", e));

  // Fire-and-forget: push notification for quiz session creation
  notifyQuizGenerated(user.id, created.id, created.title).catch((e) => {
    console.warn("[quiz] Push notification failed:", e);
  });

  // Fire-and-forget: record the learning event so the notification engine has a
  // personalization signal (never blocks the response).
  recordEvent({
    userId: user.id,
    eventType: ActivityEventType.QUIZ_CREATED,
    entityId: created.id,
    entityType: "quiz",
    metadata: { title: created.title },
  }).catch((e) => console.warn("[quiz] activity event failed:", e));

  // Non-blocking founder Telegram alert
  notifyTelegramActivity('quiz_created', user.id, created.title).catch(() => {});

  // Creating a live quiz pays XP server-side (replaces the client-only +100).
  const createAward = await liveQuizCreateAward(user.id, created.sessionCode);

  res.status(201).json({
    success: true,
    award: createAward,
    sessionCode: created.sessionCode,
    joinLink,
    // No-account link: App Clip on iOS, web page elsewhere, the app if installed.
    liveLink: `https://app.learnrithm.com/live/${created.sessionCode}`,
    allowGuests: data.allowGuests !== false,
    sessionId: created.id,
  });
};

/**
 * GET /quiz/join/:sessionCode — Public join metadata (no auth required)
 */
export const joinSession = async (req: Request, res: Response) => {
  const { sessionCode } = req.params;
  const session = await prisma.sharedQuizSession.findUnique({
    where: { sessionCode },
  });

  if (!session) {
    res.status(404).json({ error: "Session not found" });
    return;
  }
  if (!session.isActive) {
    res.status(410).json({ error: "Session is closed" });
    return;
  }
  if (session.expiresAt && session.expiresAt.getTime() < Date.now()) {
    res.status(410).json({ error: "Session expired" });
    return;
  }

  res.json({
    success: true,
    metadata: {
      title: session.title,
      topic: session.topic,
      subtopics: session.subtopics,
      difficulty: session.difficulty,
      numberOfQuestions: session.numberOfQuestions,
      timeLimit: session.timeLimit ?? null,
      allowMultipleAttempts: session.allowMultipleAttempts,
      showAnswersAfter: session.showAnswersAfter,
      isActive: session.isActive,
      creatorEmail: session.creatorEmail,
      createdAt: session.createdAt,
      expiresAt: session.expiresAt,
    },
  });
};

/**
 * POST /quiz/session/:sessionCode/start — Start the quiz (get questions)
 */
export const startSession = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string };
  const { sessionCode } = req.params;

  const session = await prisma.sharedQuizSession.findUnique({
    where: { sessionCode },
  });

  if (!session) {
    res.status(404).json({ error: "Session not found" });
    return;
  }
  if (!session.isActive) {
    res.status(410).json({ error: "Session is closed" });
    return;
  }
  if (session.expiresAt && session.expiresAt.getTime() < Date.now()) {
    res.status(410).json({ error: "Session expired" });
    return;
  }

  // Enforce single attempt
  if (!session.allowMultipleAttempts) {
    const alreadyCompleted =
      Array.isArray(session.participants) &&
      session.participants.some((p: unknown) => {
        try {
          const obj = (
            typeof p === "string" ? JSON.parse(p) : p
          ) as Record<string, unknown>;
          return (
            (obj?.userId === user.id || obj?.email === user.email) &&
            !!obj?.completedAt
          );
        } catch {
          return false;
        }
      });
    if (alreadyCompleted) {
      res.status(409).json({ error: "Attempt already completed" });
      return;
    }
  }

  // Joining someone else's live quiz pays once per session (replaces the client-only +25).
  const joinAward =
    session.creatorId !== user.id
      ? await liveQuizJoinAward(user.id, sessionCode)
      : null;

  res.json({
    success: true,
    award: joinAward,
    questions: session.questions,
    timeLimit: session.timeLimit ?? null,
    showAnswersAfter: session.showAnswersAfter,
    metadata: {
      title: session.title,
      topic: session.topic,
      difficulty: session.difficulty,
      numberOfQuestions: session.numberOfQuestions,
    },
  });
};

/**
 * POST /quiz/session/:sessionCode/submit
 *
 * Scores the quiz, creates a QuizResult, appends participant to session,
 * notifies the teacher, and triggers personalized course generation (async).
 */
export const submitSession = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string; name?: string };
  const { sessionCode } = req.params;
  const { completedQuestions: submitted, timeSpent } = SubmitSchema.parse(req.body);

  const session = await prisma.sharedQuizSession.findUnique({
    where: { sessionCode },
  });

  if (!session) {
    res.status(404).json({ error: "Session not found" });
    return;
  }
  // Grade against the session's own questions: the client's correctAnswer
  // and question count are not trusted (a 200-answer body for a 10-question
  // session was scored as 200).
  const completedQuestions = gradeAgainstSession(submitted, session.questions as unknown[]);
  if (!session.isActive) {
    res.status(410).json({ error: "Session is closed" });
    return;
  }
  if (session.expiresAt && session.expiresAt.getTime() < Date.now()) {
    res.status(410).json({ error: "Session expired" });
    return;
  }

  // Enforce single attempt
  if (!session.allowMultipleAttempts) {
    const alreadyCompleted =
      Array.isArray(session.participants) &&
      session.participants.some((p: unknown) => {
        try {
          const obj = (
            typeof p === "string" ? JSON.parse(p) : p
          ) as Record<string, unknown>;
          return (
            (obj?.userId === user.id || obj?.email === user.email) &&
            !!obj?.completedAt
          );
        } catch {
          return false;
        }
      });
    if (alreadyCompleted) {
      res.status(409).json({ error: "Attempt already completed" });
      return;
    }
  }

  // Deduplication
  const { score, total, accuracy } = computeScore(completedQuestions);
  const dedupKey = `${sessionCode}_${user.id}_${score}_${total}`;
  const now = Date.now();
  const lastSubmit = recentSubmissions.get(dedupKey);
  if (typeof lastSubmit === "number" && now - lastSubmit < DEDUP_WINDOW_MS) {
    res.status(409).json({ error: "Attempt already submitted recently" });
    return;
  }

  // Identify failed questions
  const failedQuestions = completedQuestions.filter(
    (q: Record<string, unknown>) => {
      const userAnswer = (q?.userAnswer ?? q?.selectedAnswer) as string | undefined;
      const correctAnswer = q?.correctAnswer as string | undefined;
      return !(
        userAnswer &&
        correctAnswer &&
        String(userAnswer).trim() === String(correctAnswer).trim()
      );
    }
  );
  const failedQuestionIds = failedQuestions.map(
    (q: Record<string, unknown>, idx: number) => String(q.id || idx)
  );

  // 1. Save the attempt: the result row and the participant entry. These are
  // two small writes outside any transaction, so the submission is never lost
  // to a slow or failing award (the participant list also drives the top-3
  // payout at close). `push` appends atomically: rewriting the whole array
  // from the copy read above lost a concurrent player's entry.
  const quizResult = await prisma.quizResult.create({
    data: {
      userId: user.id,
      userEmail: user.email,
      topic: session.topic,
      subtopics: session.subtopics,
      // Map the client's answer objects into the embedded
      // QuizResultQuestions shape — raw client fields (userAnswer etc.)
      // aren't declared on the composite and fail Prisma validation.
      questions: completedQuestions.map((q: Record<string, unknown>) => {
        const userAnswer = (q.userAnswer ?? q.selectedAnswer) as string | null | undefined;
        const correctAnswer = q.correctAnswer as string | null | undefined;
        const isCorrect = !!(
          userAnswer &&
          correctAnswer &&
          String(userAnswer).trim() === String(correctAnswer).trim()
        );
        return {
          id: (q.id ?? null) as unknown as object | null,
          question: (q.question as string) ?? null,
          options: Array.isArray(q.options) ? (q.options as string[]) : [],
          correctAnswer: correctAnswer ?? null,
          selectedAnswer: userAnswer ?? null,
          isCorrect,
          explanation: (q.explanation as string) ?? null,
          difficulty: (q.difficulty as string) ?? null,
        };
      }),
      score,
      totalQuestions: Number(total),
      accuracy,
      timeSpent: Number(timeSpent ?? 0),
      completed: true,
      failedQuestionIds,
      createdAt: new Date(),
    },
  });
  const result = quizResult;

  // The embedded composite requires every field as a non-null value (name,
  // timeSpent Int, completedAt String): a null 500'd the submit.
  const participant = {
    userId: user.id,
    email: user.email,
    name: user.name || user.email,
    score,
    accuracy,
    timeSpent: Number(timeSpent ?? 0),
    completedAt: new Date().toISOString(),
    resultId: quizResult.id,
  };
  await prisma.sharedQuizSession.update({
    where: { sessionCode },
    data: { participants: { push: participant } },
  });
  recentSubmissions.set(dedupKey, now);

  // 2. Pay the participant (best effort). A failed award never fails the
  // submit: the attempt is saved above, the award is retried once here, and
  // its key keeps a retry from paying twice.
  let xpAward: XpAwardResult | null = null;
  let sharedStreakAdvance: AdvanceStreakResult | null = null;
  let awardFailed = false;
  for (let attempt = 1; attempt <= SUBMIT_AWARD_ATTEMPTS; attempt++) {
    try {
      const paid = await runAwardTransaction(async (tx, effects) => {
        // ── Server-authoritative XP for the PARTICIPANT ──────────────────────
        // Mirrors the solo quiz-result path. Previously group submissions
        // earned nothing server-side — the client's local addXP() calls were
        // cosmetic and lost. Idempotent on (shared_quiz, session-<code>): a retried
        // award finds the first one's ledger row and pays nothing.
        // Ensure a progress row exists (brand-new users have none — previously
        // the award silently skipped for them). Same upsert as the solo path.
        await tx.userProgress.upsert({
          where: { userId: user.id },
          // Full required-field set (mirrors the solo quiz-result upsert).
          create: {
            userId: user.id,
            userEmail: user.email,
            currentXp: BigInt(0),
            currentLevel: BigInt(1),
            nextLevelThreshold: BigInt(xpForLevel(1)),
            coins: BigInt(0),
            currentStreak: BigInt(0),
            maxStreak: BigInt(0),
            overallAccuracy: 0,
            totalQuizzesTaken: BigInt(0),
            totalQuestionsAnswered: BigInt(0),
            totalCorrectAnswers: BigInt(0),
            totalStudyTime: BigInt(0),
            badges: [],
            lastActive: new Date(),
            topicProgress: {},
          } as any,
          update: {},
        });
        const progress = await tx.userProgress.findUnique({
          where: { userId: user.id },
          select: {
            currentXp: true, coins: true, currentStreak: true, maxStreak: true,
            lastActive: true, streakFreezeCount: true,
            totalQuizzesTaken: true, totalQuestionsAnswered: true,
            totalCorrectAnswers: true,
          },
        });
        if (progress) {
          const prevStreak = Number(progress.currentStreak ?? 0);
          const award = calculateQuizXPAward(
            {
              accuracy,
              totalQuestions: total,
              correctAnswers: score,
              timeSpent: Number(timeSpent ?? 0),
              currentStreak: prevStreak,
              isPerfectScore: accuracy >= 100,
              firstAttemptCount: 0,
            },
            { luckyXp: rollLuckyXp() }
          );
          const userRow = await tx.user.findUnique({
            where: { id: user.id },
            select: { timezone: true },
          });
          const streakAdvance = advanceDayStreak({
            prevStreak,
            prevMaxStreak: Number(progress.maxStreak ?? 0),
            lastActive: progress.lastActive ?? null,
            timezone: userRow?.timezone ?? null,
            freezeCount: progress.streakFreezeCount ?? 0,
          });

          const prevTotalQuizzes = Number(progress.totalQuizzesTaken ?? 0);
          const newTotalQ = Number(progress.totalQuestionsAnswered ?? 0) + total;
          const newTotalCorrect = Number(progress.totalCorrectAnswers ?? 0) + score;
          const newAccuracy =
            newTotalQ > 0 ? (newTotalCorrect / newTotalQ) * 100 : accuracy;

          // One award function (services/xp/awardXp); same idempotency key as before.
          const paid = await awardXp(
            {
              userId: user.id,
              source: "shared_quiz",
              sourceId: `session-${sessionCode}`,
              baseXp: award.baseTotal,
              answers: correctnessFromQuestions(completedQuestions),
              luckyXp: award.breakdown.lucky,
              meta: { sessionCode, score, total, accuracy, rubric: award.breakdown },
            },
            {
              tx,
              effects,
              progress,
              timezone: userRow?.timezone ?? null,
              streakDays: streakAdvance.newStreak,
              extraProgressData: {
                totalQuizzesTaken: BigInt(prevTotalQuizzes + 1),
                totalQuestionsAnswered: BigInt(newTotalQ),
                totalCorrectAnswers: BigInt(newTotalCorrect),
                overallAccuracy: newAccuracy,
                currentStreak: BigInt(streakAdvance.newStreak),
                maxStreak: BigInt(streakAdvance.newMaxStreak),
                lastActive: streakAdvance.newLastActive,
                ...(streakAdvance.freezesConsumed > 0
                  ? { streakFreezeCount: { decrement: streakAdvance.freezesConsumed } }
                  : {}),
                ...(streakAdvance.broke
                  ? {
                      lastBrokenStreak: BigInt(streakAdvance.previousStreak),
                      streakBrokenAt: new Date(),
                    }
                  : {}),
              },
            }
          );
          return { xpAward: paid, streakAdvance: streakAdvance.extended ? streakAdvance : null };
        }
        return { xpAward: null, streakAdvance: null };
      });
      xpAward = paid.xpAward;
      sharedStreakAdvance = paid.streakAdvance;
      awardFailed = false;
      break;
    } catch (err) {
      awardFailed = true;
      console.warn(`[submitSession] award attempt ${attempt} failed for ${user.id} in ${sessionCode}:`, err instanceof Error ? err.message : err);
    }
  }

  // ── Learner loop: shared-quiz submission feeds the same evidence ledger as
  // solo quizzes (previously this path emitted nothing — Phase 44/49).
  void emitQuizEvidence({
    userId: user.id,
    quizResultId: result.id,
    topic: session.topic,
    questions: Array.isArray(completedQuestions) ? completedQuestions : [],
  }).catch((e) => console.warn("[quiz] evidence emission failed:", e));

  void recordEvent({
    userId: user.id,
    eventType: ActivityEventType.QUIZ_COMPLETED,
    entityId: result.id,
    entityType: "quiz",
    metadata: { topic: session.topic, score, shared: true },
  }).catch((e) => console.warn("[quiz] activity event failed:", e));

  // Fire-and-forget teacher notification email
  sendEmail({
    from: "Learnrithm AI <noreply@learnrithm.com>",
    to: session.creatorEmail,
    subject: `Quiz Submission: ${session.title}`,
    html: `<p><strong>${user.name || user.email}</strong> completed your quiz "<strong>${session.title}</strong>".</p>
           <p>Score: ${score}/${total} (${accuracy}%)</p>`,
  }).catch((e) => console.warn("[quiz] Teacher email failed:", e));

  if (sharedStreakAdvance) onStreakAdvanced(user.id, sharedStreakAdvance);
  // Playing a live quiz pays a flat bonus on top of the quiz XP, once per session.
  const playAward = await awardXpSafe({
    userId: user.id,
    source: "live_quiz_play",
    sourceId: `play-${sessionCode}`,
    meta: { sessionCode },
  });

  res.json({
    success: true,
    result: {
      id: result.id,
      score,
      total,
      accuracy,
      timeSpent: timeSpent ?? null,
    },
    // XP for this submission (multipliers, coins, level) + the live-play bonus.
    award: xpAward,
    // true when the attempt was saved but its XP could not be paid.
    awardFailed,
    liveAward: playAward,
  });

  // Notify the quiz OWNER that a participant finished (who + score).
  // Self-submits (the creator taking their own quiz) are silent. Non-
  // blocking: goes through the full engine pipeline (prefs, dedup, caps).
  if (session.creatorId && session.creatorId !== user.id) {
    Promise.all([
      import('../services/notifications/sender.js'),
      import('@/notifications/constants.js'),
    ])
      .then(([{ sendImmediateNotification }, { NotificationReason }]) =>
        sendImmediateNotification(
          NotificationReason.QUIZ_PARTICIPANT_SUBMITTED,
          session.creatorId,
          {
            participantName: user.name || user.email,
            score,
            total,
            quizName: session.title,
          },
          { entityId: sessionCode }
        )
      )
      .catch((err: unknown) =>
        console.warn("[submitSession] owner notification failed:", err)
      );
  }
};

/**
 * GET /quiz/session/:sessionCode/leaderboard
 */
export const getLeaderboard = async (req: Request, res: Response) => {
  const user = req.user as { email: string };
  const { sessionCode } = req.params;

  const session = await prisma.sharedQuizSession.findUnique({
    where: { sessionCode },
  });

  if (!session) {
    res.status(404).json({ error: "Session not found" });
    return;
  }
  if (session.creatorEmail !== user.email) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }

  type Participant = {
    userId?: string;
    email: string;
    name?: string | null;
    score?: number;
    accuracy?: number;
    timeSpent?: number | null;
    completedAt?: string | Date;
    resultId?: string;
    guest?: boolean;
  };

  const members: Participant[] = Array.isArray(session.participants)
    ? (session.participants as unknown[])
      .map((p) => {
        try {
          return typeof p === "string" ? JSON.parse(p) : p;
        } catch {
          return p;
        }
      })
      .filter((p): p is Participant => p && typeof p === "object")
    : [];
  // No-account players (App Clip / web link) sit in their own collection and
  // are ranked alongside account participants, marked `guest`.
  const guests = await guestParticipants(sessionCode, Number(session.numberOfQuestions));
  const participants: Participant[] = [...members, ...guests];

  // Batch-fetch totalQuestions if needed
  const resultIds = participants
    .map((p) => p.resultId)
    .filter((id): id is string => typeof id === "string" && id.length > 0);

  let totalsById: Record<string, number> = {};
  if (resultIds.length > 0) {
    const results = await prisma.quizResult.findMany({
      where: { id: { in: resultIds } },
      select: { id: true, totalQuestions: true },
    });
    totalsById = Object.fromEntries(
      results.map((r) => [r.id, Number(r.totalQuestions)])
    );
  }

  const rows = participants
    .map((p) => {
      const qTotal =
        p.resultId && totalsById[p.resultId] !== undefined
          ? totalsById[p.resultId]
          : session.numberOfQuestions;
      const acc =
        typeof p.accuracy === "number"
          ? Math.round(p.accuracy)
          : Math.round(((p.score || 0) / (Number(qTotal) || 1)) * 100);
      const completedAt = p.completedAt
        ? new Date(p.completedAt as string).toISOString()
        : new Date().toISOString();
      return {
        name: p.name ?? null,
        email: p.email,
        score: p.score || 0,
        total: qTotal,
        accuracy: acc,
        timeSpent: p.timeSpent ?? null,
        completedAt,
        guest: p.guest === true,
      };
    })
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (b.accuracy !== a.accuracy) return b.accuracy - a.accuracy;
      return (
        new Date(a.completedAt).getTime() - new Date(b.completedAt).getTime()
      );
    })
    .map((row, idx) => ({ ...row, rank: idx + 1 }));

  res.json({
    title: session.title ?? session.topic ?? "Shared Quiz",
    isActive: session.isActive,
    rows,
  });
};

/**
 * POST /quiz/session/:sessionCode/close — Close a session (creator only)
 */
export const closeSession = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string };
  const { sessionCode } = req.params;

  const session = await prisma.sharedQuizSession.findUnique({
    where: { sessionCode },
  });

  if (!session) {
    res.status(404).json({ error: "Session not found" });
    return;
  }
  if (
    session.creatorId !== user.id &&
    session.creatorEmail !== user.email
  ) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }
  if (!session.isActive) {
    res.json({ success: true, message: "Already closed" });
    return;
  }

  await prisma.sharedQuizSession.update({
    where: { sessionCode },
    data: {
      isActive: false,
      expiresAt: session.expiresAt ?? new Date(),
    },
  });

  // Live results push: every participant gets their real rank of n.
  void import("@/services/notifications/studyPushes.js")
    .then(async (m) => {
      // Guests have no account to push, but they count towards everyone's "rank of n".
      const guests = await guestParticipants(sessionCode, Number(session.numberOfQuestions));
      const members = Array.isArray(session.participants) ? (session.participants as unknown[]) : [];
      const everyone = [...members, ...guests];
      void awardLiveQuizPlacements(sessionCode, everyone as Array<Record<string, unknown>>);
      return m.notifyLiveQuizResults({ ...session, participants: everyone });
    })
    .catch(() => { /* push never blocks closing the session */ });

  res.json({ success: true });
};

/**
 * POST /quiz/invite-students — Send email invitations
 */
export const inviteStudents = async (req: Request, res: Response) => {
  const user = req.user as { id: string; name?: string };
  const data = InviteStudentsSchema.parse(req.body);

  const session = await prisma.sharedQuizSession.findUnique({
    where: { sessionCode: data.sessionCode },
  });

  if (!session) {
    res.status(404).json({ error: "Session not found" });
    return;
  }
  if (session.creatorId !== user.id) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }

  const baseUrl =
    process.env.NEXT_PUBLIC_APP_URL || "https://app.learnrithm.com";
  const joinLink = `${baseUrl}/quiz/join/${session.sessionCode}`;
  const teacherName = session.creatorName || user.name || "Your teacher";

  const uniqueEmails = Array.from(
    new Set(data.emails.map((e) => e.toLowerCase()))
  );

  const results = await Promise.allSettled(
    uniqueEmails.map((email) =>
      sendEmail({
        from: "Learnrithm AI <noreply@learnrithm.com>",
        to: email,
        subject: `You're invited to a quiz: ${session.title}`,
        html: `<p><strong>${teacherName}</strong> has invited you to take a live quiz on <strong>${session.topic}</strong>.</p>
               <p>Session code: <strong>${session.sessionCode}</strong></p>
               <p><a href="${joinLink}">Join the quiz</a></p>`,
      })
    )
  );

  const sent = results.filter((r) => r.status === "fulfilled").length;
  const failed = results
    .map((r, idx) => (r.status === "rejected" ? uniqueEmails[idx] : null))
    .filter((x): x is string => Boolean(x));

  res.json({ success: true, sent, failed });
};

// uploadAndExtract is imported directly from upload-controller in the routes file
