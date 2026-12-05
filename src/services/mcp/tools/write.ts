/**
 * Sync tools — what the learner does in the chatbot is saved to Learnrithm
 * (spec: "Every record lands on Learnrithm" / "Keep your streak from your
 * favourite chatbot").
 *
 * Each tool reuses the app's own write path, so XP, coins, mastery, streaks
 * and course progress behave exactly as they do on web and mobile:
 *   submit_quiz_answers → persistSoloQuizResult (POST /quiz/save-result)
 *   complete_topic      → recordSubtopicCompletion (POST /courses/:id/subtopic/complete)
 *   check_in_streak     → applyStreakAdvanceOnActivity (streakService)
 *   log_study_session   → UserProgress.totalStudyTime (seconds) + a
 *                         LEARNING_SESSION_COMPLETED activity event
 *
 * Idempotency without new collections: a replayed quiz is recognised by its
 * content fingerprint against the learner's recent results; a study session
 * by its key stored as the activity event's entityId; lesson completion and
 * streak check-in are idempotent in their shared services.
 */
import crypto from "node:crypto";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Prisma } from "@prisma/client";
import { RateLimiterMemory } from "rate-limiter-flexible";
import prisma from "@/config/db/prisma";
import { DuplicateQuizSaveError, persistSoloQuizResult } from "@/controllers/quiz-result-controller";
import { recordSubtopicCompletion } from "@/controllers/course-controller";
import { applyStreakAdvanceOnActivity } from "@/services/streakService";
import { ActivityEventType } from "@/notifications/constants";
import { localDayStartUtc } from "@/utils/streakEngine";
import { newUserProgressCreate } from "@/utils/userProgressDefaults";
import { MCP_LIMITS } from "../config";
import { cardToolMeta } from "../ui";
import {
  McpToolError,
  clientSlug,
  ok,
  round2,
  runTool,
  toNumber,
  truncate,
  viewUrl,
  type McpToolContext,
} from "./shared";

const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const OBJECT_ID = /^[a-f0-9]{24}$/i;
const DAY_SECONDS = 86_400;

/** Events that count as studying today for check_in_streak. */
export const QUALIFYING_ACTIVITY = [
  ActivityEventType.QUIZ_COMPLETED,
  ActivityEventType.SUBTOPIC_COMPLETED,
  ActivityEventType.COURSE_LESSON_COMPLETED,
  ActivityEventType.LEARNING_SESSION_COMPLETED,
];

// Soft daily caps (single backend instance; reset on restart). They bound
// XP farming through a chatbot without blocking real study.
const quizSavesToday = new RateLimiterMemory({ keyPrefix: "mcp_quiz_day", points: MCP_LIMITS.quizSavesPerDay, duration: DAY_SECONDS });
const studyMinutesToday = new RateLimiterMemory({ keyPrefix: "mcp_study_day", points: MCP_LIMITS.studyMinutesPerDay, duration: DAY_SECONDS });

async function consumeDaily(limiter: RateLimiterMemory, key: string, points: number, message: string): Promise<void> {
  try {
    await limiter.consume(key, points);
  } catch (rejection) {
    if (rejection instanceof Error) throw rejection;
    throw new McpToolError(message);
  }
}

const sha256 = (value: string) => crypto.createHash("sha256").update(value, "utf8").digest("hex");
const norm = (value: unknown) => String(value ?? "").trim().replace(/\s+/g, " ").toLowerCase();

// ── Quiz grading ────────────────────────────────────────────────────────────

/** "B", "(b)", "B." → the option text; an option typed out in any case → that option. */
export function resolveAnswer(answer: string, options: string[]): string {
  const trimmed = answer.trim();
  const letter = /^\(?([A-Ha-h])[).:]?$/.exec(trimmed);
  if (letter && options.length > 0) {
    const option = options[letter[1].toUpperCase().charCodeAt(0) - 65];
    if (option !== undefined) return option;
  }
  return options.find((option) => norm(option) === norm(trimmed)) ?? trimmed;
}

/** Same topic + same questions + same answers = same quiz. */
export function quizFingerprint(topic: string, questions: Array<{ question?: unknown; userAnswer?: unknown }>): string {
  return sha256(JSON.stringify([norm(topic), ...questions.map((q) => [norm(q.question), norm(q.userAnswer)])]));
}

const QuizQuestionInput = z.object({
  questionId: z.string().max(40).optional().describe("id from get_practice_questions, when the question came from Learnrithm"),
  question: z.string().min(1).max(2_000),
  options: z.array(z.string().max(500)).max(8).optional(),
  correctAnswer: z.string().max(500).optional().describe("Required unless questionId is a Learnrithm question"),
  learnerAnswer: z.string().max(500).describe("What the learner answered: the option text or its letter"),
  explanation: z.string().max(2_000).optional(),
  difficulty: z.string().max(30).optional(),
});

type GradedQuestion = {
  id: string;
  question: string;
  options: string[];
  correctAnswer: string;
  userAnswer: string;
  selectedAnswer: string;
  isCorrect: boolean;
  explanation: string;
  difficulty?: string;
  sourceModel: string;
};

/**
 * Grades against Learnrithm's stored answer when the question came from the
 * bank (the chatbot can't overrule it), else against the answer it supplies.
 */
export async function gradeQuestions(
  ctx: McpToolContext,
  questions: Array<z.infer<typeof QuizQuestionInput>>,
): Promise<GradedQuestion[]> {
  const bankIds = [...new Set(questions.map((q) => q.questionId).filter((id): id is string => !!id && OBJECT_ID.test(id)))];
  const visible: Prisma.QuizQuestionWhereInput = {
    OR: [{ userEmail: null }, { userEmail: { isSet: false } }, { userEmail: ctx.userEmail }],
  };
  const bank = bankIds.length
    ? await prisma.quizQuestion.findMany({
        where: { AND: [{ id: { in: bankIds } }, visible] },
        select: { id: true, question: true, options: true, correctAnswer: true, explanation: true, difficulty: true },
      })
    : [];
  const byId = new Map(bank.map((row) => [row.id, row]));
  const source = `mcp:${clientSlug(ctx.clientName)}`;

  return questions.map((input, index) => {
    const stored = input.questionId ? byId.get(input.questionId) : undefined;
    const options = stored?.options ?? input.options ?? [];
    const rawCorrect = stored?.correctAnswer ?? input.correctAnswer;
    if (!rawCorrect) {
      throw new McpToolError(`Question ${index + 1} needs a correctAnswer (it isn't a Learnrithm question).`);
    }
    const correctAnswer = resolveAnswer(rawCorrect, options);
    const answer = resolveAnswer(input.learnerAnswer, options);
    const isCorrect = norm(answer) === norm(correctAnswer);
    // The save path compares userAnswer to correctAnswer exactly, so a correct
    // answer is stored as the canonical text.
    const userAnswer = isCorrect ? correctAnswer : answer;
    return {
      id: stored?.id ?? String(index + 1),
      question: stored?.question ?? input.question,
      options,
      correctAnswer,
      userAnswer,
      selectedAnswer: userAnswer,
      isCorrect,
      explanation: stored?.explanation ?? input.explanation ?? "",
      difficulty: stored?.difficulty ?? input.difficulty,
      sourceModel: source,
    };
  });
}

async function findReplayedQuiz(ctx: McpToolContext, topic: string, fingerprint: string) {
  const since = new Date(Date.now() - MCP_LIMITS.quizReplayWindowMinutes * 60_000);
  const recent = await prisma.quizResult.findMany({
    where: { userId: ctx.userId, topic, createdAt: { gte: since } },
    orderBy: { createdAt: "desc" },
    take: 20,
    select: { id: true, score: true, totalQuestions: true, accuracy: true, questions: true },
  });
  return recent.find((result) => quizFingerprint(topic, result.questions ?? []) === fingerprint) ?? null;
}

// ── Lessons ─────────────────────────────────────────────────────────────────

async function nextLessonAfter(courseId: string) {
  const topics = await prisma.topic.findMany({
    where: { courseId },
    select: { id: true, title: true, moduleIndex: true, lessonIndex: true, lessonCompleted: true, quizRequired: true },
    take: 500,
  });
  const ordered = topics.sort(
    (a, b) => toNumber(a.moduleIndex) - toNumber(b.moduleIndex) || toNumber(a.lessonIndex) - toNumber(b.lessonIndex),
  );
  const next = ordered.find((topic) => !topic.lessonCompleted);
  return {
    total: ordered.length,
    completed: ordered.filter((topic) => topic.lessonCompleted).length,
    next: next
      ? { topicId: next.id, title: next.title, module: toNumber(next.moduleIndex) + 1, lesson: toNumber(next.lessonIndex) + 1 }
      : null,
  };
}

// ── Study sessions ──────────────────────────────────────────────────────────

const inFlightSessions = new Set<string>();

export function studySessionKey(ctx: McpToolContext, input: { sessionId?: string; topic?: string; minutes: number }, now = Date.now()): string {
  // Without a client session id, the same topic + length within a 15-minute
  // bucket from the same chatbot connection counts once (covers retries).
  const basis = input.sessionId
    ? `${ctx.grantId}|id|${input.sessionId}`
    : `${ctx.grantId}|${norm(input.topic)}|${input.minutes}|${Math.floor(now / (15 * 60_000))}`;
  return `mcp-study:${sha256(basis).slice(0, 32)}`;
}

// ── Registration ────────────────────────────────────────────────────────────

export function registerWriteTools(server: McpServer): void {
  server.registerTool(
    "submit_quiz_answers",
    {
      title: "Save a quiz to Learnrithm",
      description:
        "Grade and save a quiz the learner took in this chat. Learnrithm records the score, awards XP and coins, updates " +
        "accuracy and mastery, and remembers missed questions. Use questionId for questions from get_practice_questions " +
        "(Learnrithm grades those itself); otherwise include the correctAnswer. Call once per finished quiz.",
      inputSchema: {
        topic: z.string().min(1).max(200).describe("What the quiz covered, e.g. \"Derivatives\""),
        questions: z.array(QuizQuestionInput).min(1).max(MCP_LIMITS.quizMaxQuestions),
        timeSpentSeconds: z.number().int().min(0).max(4 * 3600).optional(),
      },
      annotations: WRITE,
    },
    async ({ topic, questions, timeSpentSeconds }, extra) =>
      runTool("submit_quiz_answers", "quizzes:write", extra.authInfo, async (ctx) => {
        const cleanTopic = topic.trim();
        const graded = await gradeQuestions(ctx, questions);
        const fingerprint = quizFingerprint(cleanTopic, graded);

        const replay = await findReplayedQuiz(ctx, cleanTopic, fingerprint);
        if (replay) {
          return ok({
            saved: false,
            alreadySaved: true,
            quizResultId: replay.id,
            score: toNumber(replay.score),
            totalQuestions: toNumber(replay.totalQuestions),
            accuracyPercent: round2(replay.accuracy),
            message: "This quiz was already saved to Learnrithm.",
          });
        }

        await consumeDaily(
          quizSavesToday,
          ctx.userId,
          1,
          `Learnrithm saves up to ${MCP_LIMITS.quizSavesPerDay} chatbot quizzes a day. This one wasn't saved; try again tomorrow.`,
        );

        const score = graded.filter((q) => q.isCorrect).length;
        let outcome;
        try {
          outcome = await persistSoloQuizResult(
            { id: ctx.userId, email: ctx.userEmail },
            { topic: cleanTopic, score, totalQuestions: graded.length, timeSpent: timeSpentSeconds ?? 0, questions: graded },
            { activityMetadata: { source: "mcp", client: clientSlug(ctx.clientName) } },
          );
        } catch (error) {
          if (error instanceof DuplicateQuizSaveError) {
            return ok({ saved: false, alreadySaved: true, message: "This quiz was just saved to Learnrithm." });
          }
          throw error;
        }

        return ok({
          saved: true,
          quizResultId: outcome.quizResultId,
          topic: cleanTopic,
          score: outcome.score,
          totalQuestions: outcome.totalQuestions,
          accuracyPercent: round2(outcome.accuracy),
          xpEarned: outcome.reward.xpEarned,
          coinsGained: outcome.reward.coinsGained,
          leveledUp: outcome.reward.leveledUp,
          ...(outcome.reward.leveledUp ? { newLevel: outcome.reward.newLevel } : {}),
          missed: graded
            .filter((q) => !q.isCorrect)
            .slice(0, MCP_LIMITS.listDefault)
            .map((q) => ({
              question: truncate(q.question, 300),
              learnerAnswer: q.userAnswer,
              correctAnswer: q.correctAnswer,
              explanation: truncate(q.explanation, 500),
            })),
          viewUrl: viewUrl(`/dashboard/quiz/result/${outcome.quizResultId}`, ctx),
        });
      }),
  );

  server.registerTool(
    "complete_topic",
    {
      title: "Mark a lesson complete",
      description:
        "Mark a Learnrithm lesson as finished after the learner works through it in this chat. Updates course progress " +
        "(a certificate additionally needs the final assessment, taken in the Learnrithm app). Returns the next lesson and whether a quiz is required.",
      inputSchema: {
        topicId: z.string().describe("topicId from get_course_position (nextLesson) or search_learnrithm_content"),
      },
      annotations: WRITE,
    },
    async ({ topicId }, extra) =>
      runTool("complete_topic", "courses:write", extra.authInfo, async (ctx) => {
        const notFound = "No lesson with that id in this learner's courses.";
        if (!OBJECT_ID.test(topicId)) throw new McpToolError(notFound);
        const topic = await prisma.topic.findUnique({
          where: { id: topicId },
          select: { id: true, title: true, theory: true, courseId: true, moduleIndex: true, lessonIndex: true, quizRequired: true },
        });
        if (!topic) throw new McpToolError(notFound);

        const outcome = await recordSubtopicCompletion({
          courseId: topic.courseId,
          user: { id: ctx.userId, email: ctx.userEmail, name: ctx.userName ?? undefined },
          subtopic: topic.title,
          topics: topic.theory ?? "",
        });
        if (outcome.status === "not_found" || outcome.status === "forbidden") throw new McpToolError(notFound);

        const lessons = await nextLessonAfter(topic.courseId);
        return ok({
          completed: true,
          alreadyCompleted: outcome.status === "already_completed",
          lesson: { topicId: topic.id, title: topic.title, module: toNumber(topic.moduleIndex) + 1, lesson: toNumber(topic.lessonIndex) + 1 },
          quizRequired: topic.quizRequired,
          lessons: { total: lessons.total, completed: lessons.completed },
          courseCompleted: outcome.status === "completed" ? outcome.courseCompleted : lessons.total > 0 && lessons.completed === lessons.total,
          nextLesson: lessons.next,
          viewUrl: viewUrl(
            `/dashboard/course/${topic.courseId}`,
            ctx,
            lessons.next ? { lesson: `${lessons.next.module - 1}-${lessons.next.lesson - 1}` } : {},
          ),
        });
      }),
  );

  server.registerTool(
    "log_study_session",
    {
      title: "Log study time",
      description:
        "Add time the learner spent studying in this chat to their Learnrithm study time. Call once at the end of a study " +
        "session with its length in minutes. Pass a sessionId if you might retry the call.",
      inputSchema: {
        minutes: z.number().int().min(1).max(MCP_LIMITS.studySessionMaxMinutes),
        topic: z.string().max(200).optional().describe("What they studied"),
        courseId: z.string().max(40).optional().describe("Course id from list_my_courses, if it was a Learnrithm course"),
        sessionId: z.string().max(100).optional().describe("Any id unique to this session; makes retries safe"),
      },
      annotations: WRITE,
    },
    async ({ minutes, topic, courseId, sessionId }, extra) =>
      runTool("log_study_session", "progress:write", extra.authInfo, async (ctx) => {
        const entityId = studySessionKey(ctx, { sessionId, topic, minutes });
        if (inFlightSessions.has(entityId)) {
          return ok({ saved: false, alreadySaved: true, message: "This study session is already being saved." });
        }
        inFlightSessions.add(entityId);
        try {
          const existing = await prisma.userActivityEvent.findFirst({
            where: { userId: ctx.userId, eventType: ActivityEventType.LEARNING_SESSION_COMPLETED, entityId },
            select: { id: true },
          });
          if (existing) {
            return ok({ saved: false, alreadySaved: true, message: "This study session was already saved." });
          }

          await consumeDaily(
            studyMinutesToday,
            ctx.userId,
            minutes,
            `Learnrithm records up to ${MCP_LIMITS.studyMinutesPerDay} minutes of chatbot study a day. This session wasn't saved.`,
          );

          // The event is the replay marker, so it's written first; if the
          // time can't be added, it's removed again so a retry can succeed.
          const event = await prisma.userActivityEvent.create({
            data: {
              userId: ctx.userId,
              eventType: ActivityEventType.LEARNING_SESSION_COMPLETED,
              entityId,
              entityType: "session",
              metadata: {
                source: "mcp",
                client: clientSlug(ctx.clientName),
                minutes,
                ...(topic ? { topic: topic.trim() } : {}),
                ...(courseId && OBJECT_ID.test(courseId) ? { courseId } : {}),
              },
            },
          });
          try {
            await prisma.userProgress.upsert({
              where: { userId: ctx.userId },
              create: { ...newUserProgressCreate(ctx.userId, ctx.userEmail), totalStudyTime: BigInt(minutes * 60) },
              update: { totalStudyTime: { increment: BigInt(minutes * 60) } },
            });
          } catch (error) {
            await prisma.userActivityEvent.delete({ where: { id: event.id } }).catch(() => undefined);
            throw error;
          }

          const progress = await prisma.userProgress.findUnique({
            where: { userId: ctx.userId },
            select: { totalStudyTime: true },
          });
          return ok({
            saved: true,
            minutes,
            totalLoggedStudyMinutes: Math.round(toNumber(progress?.totalStudyTime) / 60),
            nextStep: "Call check_in_streak so today counts toward the learner's streak.",
          });
        } finally {
          inFlightSessions.delete(entityId);
        }
      }),
  );

  server.registerTool(
    "check_in_streak",
    {
      title: "Check in today's streak",
      description:
        "Count today's study toward the learner's Learnrithm daily streak. Works once something was saved today " +
        "(a quiz, a finished lesson or a study session, here or in the app). Safe to call more than once a day.",
      annotations: WRITE,
      _meta: cardToolMeta(),
    },
    async (extra) =>
      runTool("check_in_streak", "progress:write", extra.authInfo, async (ctx) => {
        const user = await prisma.user.findUnique({ where: { id: ctx.userId }, select: { timezone: true } });
        const dayStart = localDayStartUtc(new Date(), user?.timezone ?? null);
        const studied = await prisma.userActivityEvent.findFirst({
          where: { userId: ctx.userId, occurredAt: { gte: dayStart }, eventType: { in: QUALIFYING_ACTIVITY } },
          select: { eventType: true },
        });
        if (!studied) {
          return ok({
            checkedIn: false,
            message:
              "Nothing studied yet today. Save a quiz (submit_quiz_answers), a finished lesson (complete_topic) or a study " +
              "session (log_study_session) first, then check in.",
          }, "streak");
        }

        const { result, changed } = await applyStreakAdvanceOnActivity(ctx.userId);
        const progress = await prisma.userProgress.findUnique({
          where: { userId: ctx.userId },
          select: { currentStreak: true, maxStreak: true, streakFreezeCount: true },
        });
        return ok({
          checkedIn: true,
          streakExtended: changed && result.extended,
          streakRestarted: changed && result.broke,
          alreadyCountedToday: !changed,
          freezeUsed: changed && result.freezePreserved,
          milestone: changed && result.isMilestone,
          currentStreakDays: toNumber(progress?.currentStreak),
          longestStreakDays: toNumber(progress?.maxStreak),
          freezesLeft: progress?.streakFreezeCount ?? 0,
          viewUrl: viewUrl("/dashboard", ctx),
        }, "streak");
      }),
  );
}
