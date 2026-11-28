/**
 * Learner tools — the learner's own data, scoped to the token's user.
 *
 * Profile tools read ConceptMastery (the live mastery engine). The spec named
 * UserLearningProfile, but nothing writes that model; ConceptMastery is fed by
 * quizzes, courses and chat (services/mastery/learningEventWiring.ts).
 */
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import prisma from "@/config/db/prisma";
import { canGenerateCourse } from "@/utils/usageUtils";
import { MCP_LIMITS } from "../config";
import { cardToolMeta } from "../ui";
import {
  MASTERED_AT,
  STRUGGLING_BELOW,
  McpToolError,
  capLimit,
  isoDate,
  ok,
  percent,
  round2,
  runTool,
  toNumber,
  truncate,
  viewUrl,
  type McpToolContext,
} from "./shared";

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const DAY_MS = 24 * 60 * 60 * 1000;

// ── Mastery summaries ───────────────────────────────────────────────────────

interface MasteryRow {
  conceptId: string;
  subject: string;
  topic: string;
  mastery: number;
  confidence: number;
  attempts: number;
  correct: number;
  trend: string | null;
  lastPracticed: Date | null;
}

async function loadMastery(userId: string, subject?: string): Promise<MasteryRow[]> {
  return prisma.conceptMastery.findMany({
    where: { userId, ...(subject ? { subject: { equals: subject, mode: "insensitive" } } : {}) },
    select: {
      conceptId: true,
      subject: true,
      topic: true,
      mastery: true,
      confidence: true,
      attempts: true,
      correct: true,
      trend: true,
      lastPracticed: true,
    },
    orderBy: { lastPracticed: "desc" },
    take: 1_000,
  });
}

const mean = (values: number[]) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0);

/** The mastery engine's difficulty ladder, picked from overall mastery. */
export function recommendedDifficulty(averageMastery: number | null): string {
  if (averageMastery === null) return "standard";
  if (averageMastery < 0.35) return "foundation";
  if (averageMastery < 0.55) return "standard";
  if (averageMastery < 0.75) return "intermediate";
  if (averageMastery < 0.9) return "advanced";
  return "challenge";
}

export function summarizeMastery(rows: MasteryRow[]) {
  const practiced = rows.filter((row) => row.attempts > 0);
  if (practiced.length === 0) {
    return {
      conceptsTracked: 0,
      averageMastery: null as number | null,
      learningState: "new",
      mastered: 0,
      struggling: 0,
      improving: 0,
      declining: 0,
      profileConfidence: 0,
    };
  }
  const averageMastery = mean(practiced.map((row) => row.mastery));
  // Thin evidence → low confidence: under ~0.3 the chatbot should treat the profile as a rough guess.
  const profileConfidence = mean(practiced.map((row) => row.confidence)) * Math.min(1, practiced.length / 5);
  return {
    conceptsTracked: practiced.length,
    averageMastery: round2(averageMastery),
    learningState: averageMastery < STRUGGLING_BELOW ? "struggling" : averageMastery < MASTERED_AT ? "learning" : "mastering",
    mastered: practiced.filter((row) => row.mastery >= MASTERED_AT).length,
    struggling: practiced.filter((row) => row.mastery < STRUGGLING_BELOW).length,
    improving: practiced.filter((row) => row.trend === "improving").length,
    declining: practiced.filter((row) => row.trend === "declining").length,
    profileConfidence: round2(profileConfidence),
  };
}

async function conceptTitles(conceptIds: string[]): Promise<Map<string, string>> {
  if (conceptIds.length === 0) return new Map();
  const concepts = await prisma.concept.findMany({
    where: { id: { in: conceptIds } },
    select: { id: true, title: true },
  });
  return new Map(concepts.map((concept) => [concept.id, concept.title]));
}

// ── Courses ─────────────────────────────────────────────────────────────────

/** Lesson counts per course, the way the dashboard counts them (Topic.lessonCompleted). */
async function lessonCounts(courseIds: string[]): Promise<Map<string, { total: number; done: number }>> {
  if (courseIds.length === 0) return new Map();
  const [totals, done] = await Promise.all([
    prisma.topic.groupBy({ by: ["courseId"], where: { courseId: { in: courseIds } }, _count: { _all: true } }),
    prisma.topic.groupBy({
      by: ["courseId"],
      where: { courseId: { in: courseIds }, lessonCompleted: true },
      _count: { _all: true },
    }),
  ]);
  const stats = new Map<string, { total: number; done: number }>();
  for (const row of totals) stats.set(row.courseId, { total: row._count._all, done: 0 });
  for (const row of done) {
    const entry = stats.get(row.courseId);
    if (entry) entry.done = row._count._all;
  }
  return stats;
}

function progressPercent(stats: { total: number; done: number } | undefined, stored: unknown): number {
  if (stats && stats.total > 0) return round2((stats.done / stats.total) * 100);
  return round2(Math.min(100, Math.max(0, toNumber(stored))));
}

async function listCourses(ctx: McpToolContext, opts: { limit: number; includeCompleted: boolean }) {
  const courses = await prisma.course.findMany({
    where: { userEmail: ctx.userEmail, ...(opts.includeCompleted ? {} : { completed: false }) },
    orderBy: { updatedAt: "desc" },
    take: opts.limit,
    select: {
      id: true,
      title: true,
      mainTopic: true,
      difficulty: true,
      progress: true,
      completed: true,
      updatedAt: true,
    },
  });
  const ids = courses.map((course) => course.id);
  const [counts, access] = await Promise.all([
    lessonCounts(ids),
    ids.length
      ? prisma.userCourse.findMany({
          where: { userId: ctx.userId, courseId: { in: ids } },
          select: { courseId: true, lastAccessed: true },
        })
      : Promise.resolve([]),
  ]);
  const lastAccessed = new Map(access.map((row) => [row.courseId, row.lastAccessed]));
  return courses.map((course) => {
    const stats = counts.get(course.id);
    return {
      id: course.id,
      title: course.title,
      mainTopic: course.mainTopic,
      difficulty: course.difficulty,
      progressPercent: course.completed ? 100 : progressPercent(stats, course.progress),
      lessons: stats ? { total: stats.total, completed: stats.done } : null,
      completed: course.completed,
      lastAccessed: isoDate(lastAccessed.get(course.id) ?? course.updatedAt),
      viewUrl: viewUrl(`/dashboard/course/${course.id}`, ctx),
    };
  });
}

async function ownedCourse(ctx: McpToolContext, courseId: string) {
  if (!/^[a-f0-9]{24}$/i.test(courseId)) throw new McpToolError("courseId must be a Learnrithm course id from list_my_courses.");
  const course = await prisma.course.findFirst({
    where: { id: courseId, userEmail: ctx.userEmail },
    select: { id: true, title: true, mainTopic: true, courseIdentifier: true, completed: true, progress: true },
  });
  if (!course) throw new McpToolError("No course with that id in this learner's library.");
  return course;
}

// ── Registration ────────────────────────────────────────────────────────────

export function registerLearnerTools(server: McpServer): void {
  server.registerTool(
    "get_learner_snapshot",
    {
      title: "Learner snapshot",
      description:
        "One-call summary of the learner: name, language, plan, level, XP, streak, accuracy, active courses and current learning state. " +
        "Call this once at the start of a study conversation to personalise explanations.",
      annotations: READ_ONLY,
    },
    async (extra) =>
      runTool("get_learner_snapshot", "profile:read", extra.authInfo, async (ctx) => {
        const canProgress = ctx.scopes.includes("progress:read");
        const canCourses = ctx.scopes.includes("courses:read");
        const [user, progress, mastery, courses] = await Promise.all([
          prisma.user.findUnique({
            where: { id: ctx.userId },
            select: { name: true, language: true, plan: true, isPro: true, country: true, timezone: true },
          }),
          canProgress
            ? prisma.userProgress.findUnique({
                where: { userId: ctx.userId },
                select: { currentLevel: true, currentXp: true, currentStreak: true, overallAccuracy: true },
              })
            : Promise.resolve(null),
          loadMastery(ctx.userId),
          canCourses ? listCourses(ctx, { limit: 5, includeCompleted: false }) : Promise.resolve(null),
        ]);
        const summary = summarizeMastery(mastery);
        return ok({
          name: user?.name ?? ctx.userName,
          language: user?.language ?? null,
          plan: user?.isPro ? "pro" : (user?.plan ?? "free"),
          country: user?.country ?? null,
          timezone: user?.timezone ?? null,
          progress: progress
            ? {
                level: toNumber(progress.currentLevel),
                xp: toNumber(progress.currentXp),
                currentStreakDays: toNumber(progress.currentStreak),
                overallAccuracyPercent: percent(progress.overallAccuracy),
              }
            : canProgress
              ? null
              : "not shared (progress:read not granted)",
          activeCourses: courses ?? "not shared (courses:read not granted)",
          learningState: summary.learningState,
          averageMastery: summary.averageMastery,
          recommendedDifficulty: recommendedDifficulty(summary.averageMastery),
          profileConfidence: summary.profileConfidence,
          viewUrl: viewUrl("/dashboard", ctx),
        });
      }),
  );

  server.registerTool(
    "get_learning_profile",
    {
      title: "Learning profile",
      description:
        "The learner's measured mastery: overall state, per-subject mastery and accuracy, improving/declining concepts, the difficulty to pitch at, " +
        "and profileConfidence (below ~0.3 treat the profile as a rough guess). Use it to decide how hard to push and how much to scaffold.",
      annotations: READ_ONLY,
    },
    async (extra) =>
      runTool("get_learning_profile", "profile:read", extra.authInfo, async (ctx) => {
        const rows = await loadMastery(ctx.userId);
        const summary = summarizeMastery(rows);
        const bySubject = new Map<string, MasteryRow[]>();
        for (const row of rows) {
          if (row.attempts === 0) continue;
          const key = row.subject || "General";
          bySubject.set(key, [...(bySubject.get(key) ?? []), row]);
        }
        const subjects = [...bySubject.entries()]
          .map(([subject, subjectRows]) => {
            const attempts = subjectRows.reduce((sum, row) => sum + row.attempts, 0);
            const correct = subjectRows.reduce((sum, row) => sum + row.correct, 0);
            return {
              subject,
              concepts: subjectRows.length,
              averageMastery: round2(mean(subjectRows.map((row) => row.mastery))),
              accuracyPercent: attempts ? round2((correct / attempts) * 100) : null,
              attempts,
              improving: subjectRows.filter((row) => row.trend === "improving").length,
              declining: subjectRows.filter((row) => row.trend === "declining").length,
            };
          })
          .sort((a, b) => b.attempts - a.attempts)
          .slice(0, 20);
        return ok({
          ...summary,
          recommendedDifficulty: recommendedDifficulty(summary.averageMastery),
          thresholds: { mastered: MASTERED_AT, struggling: STRUGGLING_BELOW },
          subjects,
        });
      }),
  );

  server.registerTool(
    "get_topic_mastery",
    {
      title: "Topic mastery",
      description:
        "Mastery per topic and the concepts the learner is struggling with or has mastered. Optionally filter by subject. " +
        "Use it to choose what to review and what to skip.",
      inputSchema: {
        subject: z.string().max(100).optional().describe("Only this subject, e.g. \"Mathematics\""),
        limit: z.number().int().min(1).max(MCP_LIMITS.listMax).optional().describe("Max concepts per list (default 10)"),
      },
      annotations: READ_ONLY,
    },
    async ({ subject, limit }, extra) =>
      runTool("get_topic_mastery", "profile:read", extra.authInfo, async (ctx) => {
        const cap = capLimit(limit);
        const rows = (await loadMastery(ctx.userId, subject)).filter((row) => row.attempts > 0);
        const struggling = rows.filter((row) => row.mastery < STRUGGLING_BELOW).sort((a, b) => a.mastery - b.mastery).slice(0, cap);
        const mastered = rows.filter((row) => row.mastery >= MASTERED_AT).sort((a, b) => b.mastery - a.mastery).slice(0, cap);
        const titles = await conceptTitles([...struggling, ...mastered].map((row) => row.conceptId));
        const describe = (row: MasteryRow) => ({
          concept: titles.get(row.conceptId) ?? row.topic,
          subject: row.subject,
          topic: row.topic,
          mastery: round2(row.mastery),
          confidence: round2(row.confidence),
          attempts: row.attempts,
          trend: row.trend ?? "stable",
          lastPracticed: isoDate(row.lastPracticed),
        });

        const byTopic = new Map<string, MasteryRow[]>();
        for (const row of rows) {
          const key = `${row.subject}\u0000${row.topic}`;
          byTopic.set(key, [...(byTopic.get(key) ?? []), row]);
        }
        const topics = [...byTopic.values()]
          .map((topicRows) => ({
            subject: topicRows[0].subject,
            topic: topicRows[0].topic,
            concepts: topicRows.length,
            averageMastery: round2(mean(topicRows.map((row) => row.mastery))),
          }))
          .sort((a, b) => a.averageMastery - b.averageMastery)
          .slice(0, MCP_LIMITS.listMax);

        return ok({
          subject: subject ?? null,
          conceptsTracked: rows.length,
          struggling: struggling.map(describe),
          mastered: mastered.map(describe),
          topics,
        });
      }),
  );

  server.registerTool(
    "get_progress",
    {
      title: "Progress and streak",
      description:
        "Level, XP to next level, coins, badges, current and best streak, quizzes taken, questions answered, accuracy, " +
        "quiz study time over the last 30 days, study time saved from chatbots, and the last 14 days of streak activity.",
      annotations: READ_ONLY,
      _meta: cardToolMeta(),
    },
    async (extra) =>
      runTool("get_progress", "progress:read", extra.authInfo, async (ctx) => {
        const since30 = new Date(Date.now() - 30 * DAY_MS);
        const since14 = new Date(Date.now() - 14 * DAY_MS);
        // Streak source of truth is UserProgress; User.currentStreak/longestStreak
        // are ghost fields nothing maintains (see services/streakService.ts).
        const [progress, streakRows, quizTime] = await Promise.all([
          prisma.userProgress.findUnique({ where: { userId: ctx.userId } }),
          prisma.streak.findMany({
            where: { userId: ctx.userId, date: { gte: since14 } },
            orderBy: { date: "desc" },
            take: 200,
            select: { date: true, type: true, points: true },
          }),
          prisma.quizResult.findMany({
            where: { userId: ctx.userId, createdAt: { gte: since30 } },
            select: { timeSpent: true },
            take: 500,
          }),
        ]);

        const days = new Map<string, { points: number; activities: Set<string> }>();
        for (const row of streakRows) {
          const day = row.date.toISOString().slice(0, 10);
          const entry = days.get(day) ?? { points: 0, activities: new Set<string>() };
          entry.points += row.points;
          entry.activities.add(row.type);
          days.set(day, entry);
        }
        const xp = toNumber(progress?.currentXp);
        const threshold = toNumber(progress?.nextLevelThreshold);
        const quizSeconds = quizTime.reduce((sum, row) => sum + toNumber(row.timeSpent), 0);

        return ok({
          level: toNumber(progress?.currentLevel),
          xp,
          xpToNextLevel: threshold > xp ? threshold - xp : 0,
          coins: toNumber(progress?.coins),
          badges: (progress?.badges ?? []).slice(0, MCP_LIMITS.listMax),
          streak: {
            currentDays: toNumber(progress?.currentStreak),
            longestDays: toNumber(progress?.maxStreak),
            lastActiveDay: isoDate(progress?.lastActive),
            freezesAvailable: progress?.streakFreezeCount ?? 0,
            last14Days: [...days.entries()].map(([date, entry]) => ({
              date,
              points: entry.points,
              activities: [...entry.activities],
            })),
          },
          totals: {
            quizzesTaken: toNumber(progress?.totalQuizzesTaken),
            questionsAnswered: toNumber(progress?.totalQuestionsAnswered),
            correctAnswers: toNumber(progress?.totalCorrectAnswers),
            overallAccuracyPercent: percent(progress?.overallAccuracy),
          },
          quizStudyMinutesLast30Days: Math.round(quizSeconds / 60),
          // Study sessions saved from chatbots (log_study_session), all time.
          loggedStudyMinutes: Math.round(toNumber(progress?.totalStudyTime) / 60),
          viewUrl: viewUrl("/dashboard", ctx),
        }, "progress");
      }),
  );

  server.registerTool(
    "list_my_courses",
    {
      title: "My courses",
      description: "The learner's Learnrithm courses, most recently active first, with % progress and lesson counts.",
      inputSchema: {
        limit: z.number().int().min(1).max(MCP_LIMITS.listMax).optional().describe("Max courses (default 10)"),
        includeCompleted: z.boolean().optional().describe("Include finished courses (default true)"),
      },
      annotations: READ_ONLY,
      _meta: cardToolMeta(),
    },
    async ({ limit, includeCompleted }, extra) =>
      runTool("list_my_courses", "courses:read", extra.authInfo, async (ctx) =>
        ok({ courses: await listCourses(ctx, { limit: capLimit(limit), includeCompleted: includeCompleted ?? true }) }, "courses"),
      ),
  );

  server.registerTool(
    "start_new_course",
    {
      title: "Start a new Learnrithm course",
      description:
        "Open Learnrithm's course builder with a topic from this chat filled in. The learner confirms their level and " +
        "focus there and Learnrithm generates the course (a minute or two); it then shows up in list_my_courses. " +
        "Use it when the learner wants a full course on something they don't have yet. You don't build the course " +
        "yourself: tell the learner to finish it in the builder. Also says whether their plan has courses left.",
      inputSchema: {
        topic: z.string().min(2).max(200).describe("What the course is about, e.g. \"Python for data analysis\""),
        focus: z.string().max(200).optional().describe("Specific areas to focus on, comma separated"),
      },
      annotations: READ_ONLY,
      _meta: cardToolMeta(),
    },
    async ({ topic, focus }, extra) =>
      runTool("start_new_course", "courses:read", extra.authInfo, async (ctx) => {
        // Same allowance the app enforces (free tier: 5 courses; Pro: unlimited). Read-only check.
        const quota = await canGenerateCourse(ctx.userId);
        const cleanTopic = topic.trim();
        const cleanFocus = focus?.trim() || undefined;
        return ok(
          {
            topic: cleanTopic,
            focus: cleanFocus ?? null,
            canCreate: quota.canGenerate,
            remainingFreeCourses: quota.canGenerate ? (quota.remainingQuota ?? null) : 0,
            message: quota.canGenerate
              ? "Send the learner to the link to build this course on Learnrithm."
              : quota.reason ?? "The learner has used the courses included in their plan.",
            viewUrl: quota.canGenerate
              ? viewUrl("/dashboard/create", ctx, { course: cleanTopic, ...(cleanFocus ? { focus: cleanFocus } : {}) })
              : viewUrl("/dashboard/pricing", ctx),
          },
          "newcourse",
        );
      }),
  );

  server.registerTool(
    "get_course_position",
    {
      title: "Course position",
      description:
        "Where the learner is in one course: current and last completed topic, whether a quiz is pending before moving on, and the next lesson.",
      inputSchema: {
        courseId: z.string().describe("Course id from list_my_courses"),
      },
      annotations: READ_ONLY,
    },
    async ({ courseId }, extra) =>
      runTool("get_course_position", "courses:read", extra.authInfo, async (ctx) => {
        const course = await ownedCourse(ctx, courseId);
        const [position, topics] = await Promise.all([
          prisma.topicProgress.findUnique({
            where: { userId_courseIdentifier: { userId: ctx.userId, courseIdentifier: course.courseIdentifier ?? course.id } },
          }),
          prisma.topic.findMany({
            where: { courseId: course.id },
            select: { id: true, title: true, moduleIndex: true, lessonIndex: true, lessonCompleted: true, quizRequired: true },
            take: 500,
          }),
        ]);
        const ordered = [...topics].sort(
          (a, b) => toNumber(a.moduleIndex) - toNumber(b.moduleIndex) || toNumber(a.lessonIndex) - toNumber(b.lessonIndex),
        );
        const next = ordered.find((topic) => !topic.lessonCompleted);
        const done = ordered.filter((topic) => topic.lessonCompleted).length;
        return ok({
          course: { id: course.id, title: course.title, mainTopic: course.mainTopic, completed: course.completed },
          currentTopic: position?.currentTopic ?? null,
          lastCompletedTopic: position?.lastCompletedTopic ?? null,
          quizPending: position?.quizPending ?? false,
          lessons: { total: ordered.length, completed: done },
          progressPercent: course.completed ? 100 : progressPercent({ total: ordered.length, done }, course.progress),
          nextLesson: next
            ? {
                topicId: next.id,
                title: next.title,
                module: toNumber(next.moduleIndex) + 1,
                lesson: toNumber(next.lessonIndex) + 1,
                quizRequired: next.quizRequired,
              }
            : null,
          // The course page selects a lesson by ?lesson=<module>-<lesson> (0-based).
          viewUrl: viewUrl(
            `/dashboard/course/${course.id}`,
            ctx,
            next ? { lesson: `${toNumber(next.moduleIndex)}-${toNumber(next.lessonIndex)}` } : {},
          ),
        });
      }),
  );

  server.registerTool(
    "get_recent_quizzes",
    {
      title: "Recent quizzes",
      description: "The learner's latest quiz results: topic, score, accuracy and time spent. Optionally filter by topic.",
      inputSchema: {
        limit: z.number().int().min(1).max(MCP_LIMITS.listMax).optional().describe("Max results (default 10)"),
        topic: z.string().max(100).optional().describe("Only quizzes whose topic contains this text"),
      },
      annotations: READ_ONLY,
    },
    async ({ limit, topic }, extra) =>
      runTool("get_recent_quizzes", "quizzes:read", extra.authInfo, async (ctx) => {
        const results = await prisma.quizResult.findMany({
          where: { userId: ctx.userId, ...(topic ? { topic: { contains: topic.trim(), mode: "insensitive" } } : {}) },
          orderBy: { createdAt: "desc" },
          take: capLimit(limit),
          select: {
            id: true,
            topic: true,
            score: true,
            totalQuestions: true,
            accuracy: true,
            timeSpent: true,
            quizType: true,
            courseId: true,
            createdAt: true,
          },
        });
        return ok({
          quizzes: results.map((result) => ({
            id: result.id,
            topic: result.topic,
            score: toNumber(result.score),
            totalQuestions: toNumber(result.totalQuestions),
            accuracyPercent: percent(result.accuracy),
            timeSpentSeconds: toNumber(result.timeSpent),
            quizType: result.quizType ?? null,
            courseId: result.courseId ?? null,
            takenAt: isoDate(result.createdAt),
            viewUrl: viewUrl(`/dashboard/quiz/result/${result.id}`, ctx),
          })),
        });
      }),
  );

  server.registerTool(
    "get_weak_concepts",
    {
      title: "Weak concepts",
      description:
        "Questions the learner recently got wrong (their answer, the correct answer and the explanation), topics with low accuracy, " +
        "and Learnrithm's AI analysis of their quizzes. Use it to build a review or a quiz on what they missed.",
      inputSchema: {
        limit: z.number().int().min(1).max(MCP_LIMITS.listMax).optional().describe("Max missed questions (default 10)"),
        topic: z.string().max(100).optional().describe("Only quizzes whose topic contains this text"),
      },
      annotations: READ_ONLY,
    },
    async ({ limit, topic }, extra) =>
      runTool("get_weak_concepts", "quizzes:read", extra.authInfo, async (ctx) => {
        const cap = capLimit(limit);
        const results = await prisma.quizResult.findMany({
          where: { userId: ctx.userId, ...(topic ? { topic: { contains: topic.trim(), mode: "insensitive" } } : {}) },
          orderBy: { createdAt: "desc" },
          take: 20,
          select: {
            topic: true,
            accuracy: true,
            createdAt: true,
            failedConcepts: true,
            analysis: { select: { bestTopics: true, needsImprovement: true, aiSuggestions: true } },
          },
        });

        const seen = new Set<string>();
        const missed: Array<Record<string, unknown>> = [];
        for (const result of results) {
          for (const concept of result.failedConcepts ?? []) {
            const key = concept.question.trim().toLowerCase();
            if (!key || seen.has(key)) continue;
            seen.add(key);
            missed.push({
              topic: result.topic,
              question: truncate(concept.question, 400),
              learnerAnswer: concept.userAnswer ?? null,
              correctAnswer: concept.correctAnswer ?? null,
              explanation: truncate(concept.explanation, 600),
              quizDate: isoDate(result.createdAt),
            });
            if (missed.length >= cap) break;
          }
          if (missed.length >= cap) break;
        }

        const accuracyByTopic = new Map<string, number[]>();
        for (const result of results) {
          accuracyByTopic.set(result.topic, [...(accuracyByTopic.get(result.topic) ?? []), percent(result.accuracy)]);
        }
        const weakTopics = [...accuracyByTopic.entries()]
          .map(([name, values]) => ({ topic: name, averageAccuracyPercent: round2(mean(values)), quizzes: values.length }))
          .filter((entry) => entry.averageAccuracyPercent < 60)
          .sort((a, b) => a.averageAccuracyPercent - b.averageAccuracyPercent)
          .slice(0, cap);

        const unique = (values: string[]) => [...new Set(values.map((value) => value.trim()).filter(Boolean))].slice(0, 5);
        const analyses = results.map((result) => result.analysis).filter((analysis) => analysis !== null);
        return ok({
          missedQuestions: missed,
          weakTopics,
          aiAnalysis: analyses.length
            ? {
                bestTopics: unique(analyses.flatMap((analysis) => analysis.bestTopics)),
                needsImprovement: unique(analyses.flatMap((analysis) => analysis.needsImprovement)),
                suggestions: unique(analyses.flatMap((analysis) => analysis.aiSuggestions)).map((text) => truncate(text, 300)),
              }
            : null,
        });
      }),
  );
}
