/**
 * Building a whole course from the chat (create_course / get_course_status):
 * the app's own generation job (mocked here at runCourseGeneration, driving
 * the real job manager), saved through the same path as the apps
 * (saveCourseForUser → Topic records), permission and allowance checks, and
 * learner isolation. Plus the generated-result → course transform.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakePrisma, type FakePrisma } from "./fakePrisma";

const state = vi.hoisted(() => ({ prisma: undefined as unknown as FakePrisma, sessionUser: { id: "", email: "" } }));
const runCourseGeneration = vi.hoisted(() => vi.fn());
const canGenerateCourse = vi.hoisted(() => vi.fn());
const notifyCourseGenerated = vi.hoisted(() => vi.fn(async () => undefined));
const notifyTelegramActivity = vi.hoisted(() => vi.fn(async () => undefined));
const recordEvent = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock("@/config/db/prisma", () => {
  const proxy = new Proxy({}, { get: (_target, key) => (state.prisma as any)[key] });
  return { default: proxy, prisma: proxy };
});
vi.mock("@/middleware/auth/frontendSessionAuth", () => ({
  default: (req: any, _res: any, next: any) => {
    req.user = { ...state.sessionUser };
    next();
  },
}));
vi.mock("@/services/course/courseGenerationService", () => ({ runCourseGeneration }));
vi.mock("@/utils/usageUtils", () => ({ canGenerateCourse, incrementCourseCount: vi.fn(async () => undefined) }));
vi.mock("@/services/oneSignalService", () => ({ notifyCourseGenerated }));
vi.mock("@/services/telegramActivityNotifier", () => ({ notifyTelegramActivity }));
vi.mock("@/services/activityService", () => ({ recordEvent }));

import jobManager from "@/services/jobs/jobManager";
import { buildMcpApp, callTool, connectLearner } from "./harness";
import { __setCreateCourseWaitMs } from "@/services/mcp/tools/courses";
import { __resetCourseBuildsForTests } from "@/services/mcp/courseBuilds";
import {
  EmptyGeneratedCourseError,
  buildCourseFromGeneration,
  modulesFromGenerationResult,
} from "@/services/course/generatedCourse";

/** The adaptive engine's result shape: { data: { [mainTopic]: modules }, mainTopic, description, adaptive }. */
const RESULT = {
  success: true,
  mainTopic: "photosynthesis",
  data: {
    photosynthesis: [
      {
        title: "How plants make food",
        emphasis: "core",
        subtopics: [
          { title: "Light reactions", theory: "<p>Light hits chlorophyll.</p>", youtube: "", image: "", done: false, objective: "Explain the light reactions" },
          { title: "The Calvin cycle", theory: "<p>Carbon is fixed.</p>" },
        ],
      },
      { title: "Why it matters", subtopics: [{ title: "Food chains", theory: "<p>Energy flows up.</p>" }] },
      { title: "Empty module", subtopics: [] },
    ],
  },
  description: "Understand how plants turn light into food.",
  adaptive: { courseGoal: "Understand how plants turn light into food." },
};

const BUILD = "courses:create courses:read";
const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

/** Pipeline that reports progress, then waits until release() to complete the job. */
function holdPipeline() {
  let release: () => void = () => undefined;
  runCourseGeneration.mockImplementation((jobId: string) => {
    jobManager.updateProgress(jobId, { percentage: 40, currentStepName: "Writing lessons" });
    return new Promise<void>((resolve) => {
      release = () => {
        jobManager.completeJob(jobId, RESULT);
        resolve();
      };
    });
  });
  return { release: () => release() };
}

let app: ReturnType<typeof buildMcpApp>;
let learner: { id: string; email: string };

beforeEach(() => {
  vi.clearAllMocks();
  __resetCourseBuildsForTests();
  __setCreateCourseWaitMs(2_000);
  state.prisma = createFakePrisma();
  learner = state.prisma.user.seed({ email: "ada@example.com", name: "Ada" }) as any;
  state.sessionUser = { id: learner.id, email: learner.email };
  app = buildMcpApp();
  canGenerateCourse.mockResolvedValue({ canGenerate: true, remainingQuota: 3 });
  runCourseGeneration.mockImplementation(async (jobId: string) => {
    jobManager.updateProgress(jobId, { percentage: 60, currentStepName: "Writing lessons" });
    jobManager.completeJob(jobId, RESULT);
  });
});

describe("create_course", () => {
  it("builds the course with the app's pipeline and saves it to the learner's library", async () => {
    const token = await connectLearner(app, BUILD);
    const result = await callTool(app, token, "create_course", {
      topic: "photosynthesis",
      focus: "light reactions, exam prep",
      level: "beginner",
      audience: "high_school",
    });

    expect(result.isError).toBeFalsy();
    expect((result as any)._meta?.["learnrithm/view"]).toBe("coursebuild");
    const out = result.structuredContent;
    expect(out.status).toBe("ready");
    expect(out.course).toMatchObject({ title: "Photosynthesis", moduleCount: 2, lessonCount: 3, difficulty: "Beginner" });
    expect(out.course.description).toBe("Understand how plants turn light into food.");
    expect(out.course.modules.map((m: any) => m.title)).toEqual(["How plants make food", "Why it matters"]);
    expect(out.course.modules[0].lessons.map((l: any) => [l.title, l.module, l.lesson])).toEqual([
      ["Light reactions", 1, 1],
      ["The Calvin cycle", 1, 2],
    ]);
    expect(out.firstLesson.title).toBe("Light reactions");
    expect(out.course.viewUrl).toMatch(/^https:\/\/app\.learnrithm\.com\/dashboard\/course\/[a-f0-9]{24}\?utm_source=claude/);

    // Same pipeline input the mobile app sends.
    expect(runCourseGeneration).toHaveBeenCalledTimes(1);
    expect(runCourseGeneration.mock.calls[0][1]).toBe(learner.id);
    expect(runCourseGeneration.mock.calls[0][2]).toMatchObject({
      course: "photosynthesis",
      subtopic: "light reactions, exam prep",
      educationLevel: "High School",
      selectedLevel: "Beginner",
      topicCount: 4,
      language: "English",
    });

    // Saved like the apps save courses: { sections } content, lesson records, notification + activity event.
    const [course] = state.prisma.course.rows;
    expect(course).toMatchObject({ userEmail: "ada@example.com", mainTopic: "photosynthesis", title: "Photosynthesis", completed: false, progress: 0 });
    expect(JSON.parse(course.content).sections).toHaveLength(2);
    expect(course.metadata).toMatchObject({ source: "mcp:claude", focusAreas: ["light reactions", "exam prep"], educationLevel: "High School" });
    expect(String(course.metadata.materials)).toContain("adaptivePlan");
    const topics = state.prisma.topic.rows.filter((t) => t.courseId === course.id);
    expect(topics.map((t) => t.title).sort()).toEqual(["Food chains", "Light reactions", "The Calvin cycle"]);
    expect(out.firstLesson.topicId).toBe(topics.find((t) => t.title === "Light reactions")!.id);
    expect(notifyCourseGenerated).toHaveBeenCalledWith(learner.id, course.id, "Photosynthesis");
    expect(recordEvent).toHaveBeenCalledWith(expect.objectContaining({ userId: learner.id, entityId: course.id }));
  });

  it("writes in the learner's Learnrithm language unless told otherwise", async () => {
    state.prisma.user.rows[0].language = "fr";
    const token = await connectLearner(app, BUILD);
    await callTool(app, token, "create_course", { topic: "Algebra" });
    expect(runCourseGeneration.mock.calls[0][2].language).toBe("French");
    __resetCourseBuildsForTests();
    await callTool(app, token, "create_course", { topic: "Geometry", language: "Spanish" });
    expect(runCourseGeneration.mock.calls[1][2].language).toBe("Spanish");
  });

  it("returns progress while building, and get_course_status returns the course once saved", async () => {
    __setCreateCourseWaitMs(30);
    const pipeline = holdPipeline();
    const token = await connectLearner(app, BUILD);

    const started = (await callTool(app, token, "create_course", { topic: "Photosynthesis" })).structuredContent;
    expect(started).toMatchObject({ status: "generating", progressPercent: 40, step: "Writing lessons", pollAfterSeconds: 5 });
    expect(started.jobId).toBeTruthy();
    expect(state.prisma.course.rows).toHaveLength(0);

    const polled = await callTool(app, token, "get_course_status", { jobId: started.jobId });
    expect(polled.structuredContent.status).toBe("generating");

    pipeline.release();
    await tick(20);
    const done = await callTool(app, token, "get_course_status", { jobId: started.jobId });
    expect(done.structuredContent.status).toBe("ready");
    expect(done.structuredContent.course.lessonCount).toBe(3);
    expect(state.prisma.course.rows).toHaveLength(1);
  });

  it("coalesces a retried call for the same topic and refuses a second course while one is building", async () => {
    __setCreateCourseWaitMs(30);
    const pipeline = holdPipeline();
    const token = await connectLearner(app, BUILD);

    const first = (await callTool(app, token, "create_course", { topic: "Photosynthesis" })).structuredContent;
    const retry = (await callTool(app, token, "create_course", { topic: "  photosynthesis " })).structuredContent;
    expect(retry.jobId).toBe(first.jobId);
    expect(runCourseGeneration).toHaveBeenCalledTimes(1);

    const other = await callTool(app, token, "create_course", { topic: "World War II" });
    expect(other.isError).toBe(true);
    expect(other.content[0].text).toContain(`still building "Photosynthesis"`);
    expect(runCourseGeneration).toHaveBeenCalledTimes(1);

    pipeline.release();
    await tick(20);
    expect(state.prisma.course.rows).toHaveLength(1);
  });

  it("stops at the plan's course allowance without starting a build", async () => {
    canGenerateCourse.mockResolvedValue({ canGenerate: false, reason: "Free tier limit reached (5 courses).", remainingQuota: 0 });
    const token = await connectLearner(app, BUILD);
    const result = await callTool(app, token, "create_course", { topic: "Photosynthesis" });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ status: "limit", message: "Free tier limit reached (5 courses)." });
    expect(result.structuredContent.viewUrl).toContain("/dashboard/pricing");
    expect(runCourseGeneration).not.toHaveBeenCalled();
  });

  it("needs the courses:create permission", async () => {
    const token = await connectLearner(app, "courses:read courses:write");
    const result = await callTool(app, token, "create_course", { topic: "Photosynthesis" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('"courses:create" permission');
    expect(runCourseGeneration).not.toHaveBeenCalled();
  });

  it("reports a failed generation and saves nothing", async () => {
    runCourseGeneration.mockImplementation(async (jobId: string) => jobManager.failJob(jobId, "OpenAI timed out"));
    const token = await connectLearner(app, BUILD);
    const out = (await callTool(app, token, "create_course", { topic: "Photosynthesis" })).structuredContent;
    expect(out.status).toBe("failed");
    expect(out.message).toContain("OpenAI timed out");
    expect(out.viewUrl).toContain("/dashboard/create?course=Photosynthesis");
    expect(state.prisma.course.rows).toHaveLength(0);
  });

  it("fails cleanly when the generated course has no lessons", async () => {
    runCourseGeneration.mockImplementation(async (jobId: string) => jobManager.completeJob(jobId, { success: true, data: { x: [] }, mainTopic: "x" }));
    const token = await connectLearner(app, BUILD);
    const out = (await callTool(app, token, "create_course", { topic: "Photosynthesis" })).structuredContent;
    expect(out.status).toBe("failed");
    expect(out.message).toMatch(/couldn't save it/);
    expect(state.prisma.course.rows).toHaveLength(0);
  });

  it("doesn't show one learner's build to another", async () => {
    __setCreateCourseWaitMs(30);
    const pipeline = holdPipeline();
    const ada = await connectLearner(app, BUILD);
    const started = (await callTool(app, ada, "create_course", { topic: "Photosynthesis" })).structuredContent;

    const eve = state.prisma.user.seed({ email: "eve@example.com", name: "Eve" }) as any;
    state.sessionUser = { id: eve.id, email: eve.email };
    const eveToken = await connectLearner(app, BUILD);
    const peek = await callTool(app, eveToken, "get_course_status", { jobId: started.jobId });
    expect(peek.isError).toBe(true);
    expect(peek.content[0].text).toContain("No course build with that jobId");
    pipeline.release();
    await tick(20);
  });
});

describe("generated result → saved course", () => {
  it("reads both result shapes, keeps plan fields and drops empty modules", () => {
    const modules = modulesFromGenerationResult(RESULT);
    expect(modules.map((m) => m.title)).toEqual(["How plants make food", "Why it matters"]);
    expect(modules[0].emphasis).toBe("core");
    expect(modules[0].subtopics[0]).toMatchObject({ title: "Light reactions", objective: "Explain the light reactions", done: false });
    expect(modules[0].subtopics[1]).toMatchObject({ youtube: "", image: "", done: false });
    expect(modulesFromGenerationResult({ topics: [{ title: "A", subtopics: [{ name: "B" }] }] })[0].subtopics[0].title).toBe("B");
    expect(modulesFromGenerationResult(null)).toEqual([]);
  });

  it("builds the apps' { sections } payload and refuses an empty course", () => {
    const payload = buildCourseFromGeneration(RESULT, {
      title: "Photosynthesis",
      mainTopic: "photosynthesis",
      difficulty: "Intermediate",
      educationLevel: "University",
      source: "mcp:chatgpt",
    });
    expect(payload).toMatchObject({ title: "Photosynthesis", mainTopic: "photosynthesis", subtopic: "How plants make food", difficulty: "Intermediate" });
    expect(JSON.parse(payload.content).sections[1].subtopics[0].title).toBe("Food chains");
    expect(payload.metadata).toMatchObject({ source: "mcp:chatgpt", focusAreas: [], learningMaterials: "text" });
    expect(() => buildCourseFromGeneration({ data: {} }, { title: "X", mainTopic: "x", difficulty: "Beginner", educationLevel: "K-12", source: "mcp" })).toThrow(
      EmptyGeneratedCourseError,
    );
  });
});
