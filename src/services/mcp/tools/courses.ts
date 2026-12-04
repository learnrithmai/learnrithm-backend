/**
 * Building courses from the chat: create_course builds and saves a whole
 * Learnrithm course (plan → lessons → saved to the learner's library) with
 * the app's own generation pipeline; get_course_status reports progress and,
 * once it's saved, returns the course with its modules and lessons. Both
 * render as the Learnrithm card's "coursebuild" view, which polls
 * get_course_status by itself until the course is ready.
 */
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { RateLimiterMemory } from "rate-limiter-flexible";
import prisma from "@/config/db/prisma";
import { canGenerateCourse } from "@/utils/usageUtils";
import { normalizeStoredLanguage } from "@/middleware/attachUserLanguage";
import { MCP_LIMITS } from "../config";
import { cardToolMeta } from "../ui";
import {
  activeCourseBuild,
  courseBuildProgress,
  getCourseBuild,
  startCourseBuild,
  type CourseBuild,
} from "../courseBuilds";
import { McpToolError, clientSlug, ok, runTool, toNumber, truncate, viewUrl, type McpToolContext } from "./shared";

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
/** Not idempotent: each call can use one course from the learner's plan (a repeat for the same topic is coalesced). */
const CREATES = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;

const LEVELS = { beginner: "Beginner", intermediate: "Intermediate", advanced: "Advanced" } as const;
const AUDIENCES = { k12: "K-12", high_school: "High School", university: "University", skills: "Skill Development" } as const;

const DAY_SECONDS = 24 * 60 * 60;
const courseBuildsToday = new RateLimiterMemory({
  keyPrefix: "mcp_course_day",
  points: MCP_LIMITS.courseBuildsPerDay,
  duration: DAY_SECONDS,
});

let createWaitMs = MCP_LIMITS.courseBuildWaitSeconds * 1000;
/** Test hook: how long create_course waits for the course before returning progress. */
export function __setCreateCourseWaitMs(ms: number): void {
  createWaitMs = ms;
}

const MAX_MODULES_SHOWN = 12;
const MAX_LESSONS_PER_MODULE = 15;

/** One line of learner text: no control characters, single spaces, capped. */
function oneLine(value: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

function titleFor(topic: string): string {
  return topic.charAt(0).toUpperCase() + topic.slice(1);
}

async function waitForBuild(build: CourseBuild, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([build.done, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
  if (timer) clearTimeout(timer);
}

async function learnerLanguage(userId: string): Promise<string> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { language: true } });
  return normalizeStoredLanguage(user?.language) ?? "English";
}

/** Module titles from the saved content (the `{ sections }` shape create_course saves, or the apps' other shapes). */
function moduleTitles(content: string | null | undefined): string[] {
  if (!content) return [];
  try {
    const parsed: unknown = JSON.parse(content);
    const record = parsed as Record<string, unknown> | null;
    const sections = Array.isArray(parsed)
      ? parsed
      : Array.isArray(record?.sections)
        ? (record!.sections as unknown[])
        : (Object.values(record ?? {}).find(Array.isArray) as unknown[] | undefined) ?? [];
    return sections.map((section) =>
      typeof (section as { title?: unknown })?.title === "string" ? (section as { title: string }).title : "",
    );
  } catch {
    return [];
  }
}

async function savedCourse(build: CourseBuild, ctx: McpToolContext) {
  if (!build.courseId) return null;
  const course = await prisma.course.findFirst({
    where: { id: build.courseId, userEmail: ctx.userEmail },
    select: { id: true, title: true, description: true, difficulty: true, content: true },
  });
  if (!course) return null;
  const topics = await prisma.topic.findMany({
    where: { courseId: course.id },
    select: { id: true, title: true, moduleIndex: true, lessonIndex: true },
    take: 500,
  });
  const titles = moduleTitles(course.content);
  const byModule = new Map<number, typeof topics>();
  for (const topic of topics) {
    const index = toNumber(topic.moduleIndex);
    byModule.set(index, [...(byModule.get(index) ?? []), topic]);
  }
  const modules = [...byModule.entries()]
    .sort(([a], [b]) => a - b)
    .map(([moduleIndex, lessons]) => ({
      title: titles[moduleIndex] || `Module ${moduleIndex + 1}`,
      lessons: [...lessons]
        .sort((a, b) => toNumber(a.lessonIndex) - toNumber(b.lessonIndex))
        .slice(0, MAX_LESSONS_PER_MODULE)
        .map((lesson) => ({
          topicId: lesson.id,
          title: lesson.title,
          module: moduleIndex + 1,
          lesson: toNumber(lesson.lessonIndex) + 1,
        })),
    }));
  return {
    id: course.id,
    title: course.title,
    description: truncate(course.description, 600),
    difficulty: course.difficulty,
    moduleCount: modules.length,
    lessonCount: topics.length,
    modules: modules.slice(0, MAX_MODULES_SHOWN),
    viewUrl: viewUrl(`/dashboard/course/${course.id}`, ctx),
  };
}

/** What create_course / get_course_status return for a build (the card's "coursebuild" view). */
async function courseBuildView(build: CourseBuild, ctx: McpToolContext): Promise<Record<string, unknown>> {
  const base = { jobId: build.jobId, topic: build.topic, title: build.title, status: build.status };

  if (build.status === "generating" || build.status === "saving") {
    const { percent, step } = courseBuildProgress(build);
    return {
      ...base,
      progressPercent: percent,
      step,
      pollAfterSeconds: MCP_LIMITS.courseBuildPollSeconds,
      message:
        `Learnrithm is building "${build.title}" (${percent}%: ${step}). It usually takes a minute or two. ` +
        `Check again with get_course_status and this jobId.`,
    };
  }

  if (build.status === "failed") {
    return {
      ...base,
      message: build.error ?? "Learnrithm couldn't build this course.",
      viewUrl: viewUrl("/dashboard/create", ctx, { course: build.topic }),
    };
  }

  const course = await savedCourse(build, ctx);
  if (!course) {
    return {
      ...base,
      status: "failed",
      message: "The course was saved, but it's no longer in the learner's library (it may have been deleted).",
    };
  }
  const firstLesson = course.modules[0]?.lessons[0] ?? null;
  return {
    ...base,
    course,
    firstLesson,
    message:
      `"${course.title}" is ready in the learner's Learnrithm library: ${course.moduleCount} modules, ${course.lessonCount} lessons.` +
      (firstLesson ? ` Offer to start the first lesson, "${firstLesson.title}" (get_topic_lesson with topicId ${firstLesson.topicId}).` : ""),
  };
}

export function registerCourseTools(server: McpServer): void {
  server.registerTool(
    "create_course",
    {
      title: "Build a Learnrithm course",
      description:
        "Build a whole Learnrithm course for the learner right here: Learnrithm plans the modules, writes every lesson " +
        "and saves the course to their library (usually one to three minutes). Use it when the learner asks for a course " +
        "on something. It returns the course if it's ready quickly, otherwise progress and a jobId: the Learnrithm card " +
        "updates by itself, and you can call get_course_status with the jobId until status is \"ready\". Uses one course " +
        "from the learner's plan; if none are left it says so and links to plans. One build at a time per learner.",
      inputSchema: {
        topic: z.string().min(2).max(200).describe('What the course is about, e.g. "Python for data analysis"'),
        focus: z
          .string()
          .max(300)
          .optional()
          .describe("Areas to focus on, comma separated, from what the learner said (e.g. their exam, goal or weak spots)"),
        level: z
          .enum(["beginner", "intermediate", "advanced"])
          .optional()
          .describe("How advanced the course should be (default intermediate)"),
        audience: z
          .enum(["k12", "high_school", "university", "skills"])
          .optional()
          .describe("Who it's for: k12, high_school, university, or skills for adults learning a skill (default high_school)"),
        modules: z.number().int().min(2).max(8).optional().describe("Number of modules (default 4)"),
        language: z
          .string()
          .max(40)
          .optional()
          .describe("Language to write the course in; defaults to the learner's Learnrithm language"),
      },
      annotations: CREATES,
      _meta: cardToolMeta(),
    },
    async (args, extra) =>
      runTool("create_course", "courses:create", extra.authInfo, async (ctx) => {
        const topic = oneLine(args.topic, 200);
        if (topic.length < 2) throw new McpToolError("Tell Learnrithm what the course should be about.");
        const title = titleFor(topic);

        // Chatbots retry tool calls: a repeat for the topic already building reports that build.
        const sameTopic = activeCourseBuild(ctx.userId, topic);
        if (sameTopic) {
          await waitForBuild(sameTopic, createWaitMs);
          return ok(await courseBuildView(sameTopic, ctx), "coursebuild");
        }
        const running = activeCourseBuild(ctx.userId);
        if (running) {
          throw new McpToolError(
            `Learnrithm is still building "${running.title}" for this learner (jobId ${running.jobId}). ` +
              "Wait until get_course_status says it's ready, then build the next course.",
          );
        }

        // The plan allowance the apps enforce (free tier: limited; Pro: unlimited).
        const quota = await canGenerateCourse(ctx.userId);
        if (!quota.canGenerate) {
          return ok(
            {
              status: "limit",
              topic,
              title,
              message: quota.reason ?? "The learner has used the courses included in their Learnrithm plan.",
              viewUrl: viewUrl("/dashboard/pricing", ctx),
            },
            "coursebuild",
          );
        }
        try {
          await courseBuildsToday.consume(ctx.userId);
        } catch {
          throw new McpToolError(
            `Learnrithm builds up to ${MCP_LIMITS.courseBuildsPerDay} courses a day from a chatbot. ` +
              "Try again tomorrow, or build it in the Learnrithm app.",
          );
        }

        const focus = args.focus ? oneLine(args.focus, 300) || null : null;
        const language = args.language ? oneLine(args.language, 40) || (await learnerLanguage(ctx.userId)) : await learnerLanguage(ctx.userId);
        const build = startCourseBuild({
          userId: ctx.userId,
          userEmail: ctx.userEmail,
          topic,
          title,
          focus,
          difficulty: LEVELS[args.level ?? "intermediate"],
          educationLevel: AUDIENCES[args.audience ?? "high_school"],
          modules: args.modules ?? 4,
          language,
          source: `mcp:${clientSlug(ctx.clientName)}`,
        });
        await waitForBuild(build, createWaitMs);
        return ok(await courseBuildView(build, ctx), "coursebuild");
      }),
  );

  server.registerTool(
    "get_course_status",
    {
      title: "Course build status",
      description:
        "Progress of a course create_course is building. While status is \"generating\" or \"saving\", call again after " +
        "pollAfterSeconds. When \"ready\", it returns the saved course: modules and lessons (each with a topicId for " +
        "get_topic_lesson) and a link to open it on Learnrithm. \"failed\" includes the reason.",
      inputSchema: {
        jobId: z.string().min(1).max(100).describe("jobId from create_course"),
      },
      annotations: READ_ONLY,
      _meta: cardToolMeta(),
    },
    async ({ jobId }, extra) =>
      runTool("get_course_status", "courses:read", extra.authInfo, async (ctx) => {
        const build = getCourseBuild(jobId.trim(), ctx.userId);
        if (!build) {
          throw new McpToolError(
            "No course build with that jobId for this learner. Builds are forgotten two hours after they finish; " +
              "finished courses are in list_my_courses.",
          );
        }
        return ok(await courseBuildView(build, ctx), "coursebuild");
      }),
  );
}
