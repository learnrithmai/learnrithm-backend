/**
 * The Learnrithm MCP App (card): runtime packaging, MCP wiring over HTTP, and
 * the card's behaviour in a DOM with a fake host (jsdom).
 */
import { JSDOM } from "jsdom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakePrisma, type FakePrisma } from "./fakePrisma";

const state = vi.hoisted(() => ({ prisma: undefined as unknown as FakePrisma, sessionUser: { id: "", email: "" } }));
const canGenerateCourse = vi.hoisted(() => vi.fn());
vi.mock("@/utils/usageUtils", () => ({ canGenerateCourse }));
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

import { buildMcpApp, callTool, connectLearner, rpc } from "./harness";
import { appsRuntimeScript, inlineSafe, toGlobalScript } from "@/services/mcp/ui/runtime";
import { CARD_SCRIPT, renderCardHtml } from "@/services/mcp/ui/card";
import { LEARNRITHM_CARD_URI, MCP_APP_MIME_TYPE } from "@/services/mcp/ui";

describe("runtime packaging", () => {
  it("turns the trailing export clause into a global", () => {
    const script = toGlobalScript('const a=1;function b(){return a}export{b as App,a};', "G");
    expect(script).toBe('(function(){"use strict";\nconst a=1;function b(){return a}\nwindow.G={"App":b,"a":a};})();');
    const sandbox: { G?: { App: () => number; a: number } } = {};
    new Function("window", script)(sandbox);
    expect(sandbox.G?.App()).toBe(1);
  });

  it("refuses bundles with other module syntax", () => {
    expect(() => toGlobalScript('import{x}from"y";export{x};')).toThrow(/module syntax/);
    expect(() => toGlobalScript("const a = 1;")).toThrow(/export clause/);
  });

  it("packages the real ext-apps runtime as an inline-safe classic script", () => {
    const runtime = appsRuntimeScript();
    expect(runtime).toContain('window.LearnrithmMcpApps={');
    expect(runtime).toContain('"App":');
    expect(runtime).not.toMatch(/<\/script/i);
    expect(() => new Function(runtime)).not.toThrow();
  });

  it("escapes </script in inlined code", () => {
    expect(inlineSafe('a="</script>"')).toBe('a="<\\/script>"');
  });

  it("builds a self-contained card document", () => {
    const html = renderCardHtml();
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain('<main id="app"');
    expect(html).not.toMatch(/<script[^>]+src=|<link[^>]+href=/); // nothing to fetch: no CSP origins needed
    expect(() => new Function(CARD_SCRIPT)).not.toThrow();
  });
});

describe("MCP wiring", () => {
  let app: ReturnType<typeof buildMcpApp>;
  let learnerId: string;

  beforeEach(() => {
    state.prisma = createFakePrisma();
    const learner = state.prisma.user.seed({ email: "ada@example.com", name: "Ada" });
    learnerId = learner.id;
    state.sessionUser = { id: learner.id, email: learner.email };
    app = buildMcpApp();
  });

  it("lists and serves the card resource as an MCP App", async () => {
    const token = await connectLearner(app, "profile:read progress:read");
    const list = await rpc(app, token, "resources/list");
    expect(list.body.result.resources).toEqual([
      expect.objectContaining({ uri: LEARNRITHM_CARD_URI, mimeType: MCP_APP_MIME_TYPE }),
    ]);
    const read = await rpc(app, token, "resources/read", { uri: LEARNRITHM_CARD_URI });
    const [content] = read.body.result.contents;
    expect(content).toMatchObject({ uri: LEARNRITHM_CARD_URI, mimeType: MCP_APP_MIME_TYPE });
    expect(content.text).toContain("window.LearnrithmMcpApps={");
    expect(content._meta).toEqual({ ui: { csp: {}, prefersBorder: true } });
  });

  it("points the nine visual tools at the card", async () => {
    const token = await connectLearner(app, "profile:read");
    const list = await rpc(app, token, "tools/list");
    const withCard = (list.body.result.tools as any[])
      .filter((tool) => tool._meta?.ui?.resourceUri === LEARNRITHM_CARD_URI && tool._meta?.["ui/resourceUri"] === LEARNRITHM_CARD_URI)
      .map((tool) => tool.name)
      .sort();
    expect(withCard).toEqual([
      "check_in_streak",
      "create_course",
      "get_course_status",
      "get_practice_questions",
      "get_progress",
      "get_topic_lesson",
      "list_my_courses",
      "search_learnrithm_content",
      "start_new_course",
    ]);
  });

  it("hands a new course off to the web builder, prefilled, within the learner's allowance", async () => {
    canGenerateCourse.mockResolvedValue({ canGenerate: true, remainingQuota: 3 });
    const token = await connectLearner(app, "courses:read");
    const result = await callTool(app, token, "start_new_course", { topic: "Python for data analysis", focus: "pandas, plotting" });
    expect(canGenerateCourse).toHaveBeenCalledWith(learnerId);
    expect(result.structuredContent).toMatchObject({ canCreate: true, remainingFreeCourses: 3, topic: "Python for data analysis" });
    const url = new URL(result.structuredContent.viewUrl);
    expect(url.origin + url.pathname).toBe("https://app.learnrithm.com/dashboard/create");
    expect(url.searchParams.get("course")).toBe("Python for data analysis");
    expect(url.searchParams.get("focus")).toBe("pandas, plotting");

    canGenerateCourse.mockResolvedValue({ canGenerate: false, reason: "Free tier limit reached: 5 courses maximum.", remainingQuota: 0 });
    const full = await callTool(app, token, "start_new_course", { topic: "Chemistry" });
    expect(full.structuredContent).toMatchObject({ canCreate: false, remainingFreeCourses: 0, message: "Free tier limit reached: 5 courses maximum." });
    expect(full.structuredContent.viewUrl).toContain("/dashboard/pricing");
  });

  it("tags results with the view the card should render", async () => {
    state.prisma.userProgress.seed({ userId: learnerId, currentLevel: BigInt(3), currentXp: BigInt(420) });
    const token = await connectLearner(app, "progress:read");
    const res = await rpc(app, token, "tools/call", { name: "get_progress", arguments: {} });
    expect(res.body.result._meta).toEqual({ "learnrithm/view": "progress" });
    const plain = await callTool(app, token, "get_progress");
    expect(plain.structuredContent).toMatchObject({ level: 3, xp: 420 });
  });
});

// ── The card in a DOM, with a fake host ──────────────────────────────────────

const FAKE_RUNTIME = `
window.LearnrithmMcpApps = {
  App: function () {
    var self = this;
    window.__app = self;
    self.calls = [];
    function record(name) { return function (params) { self.calls.push([name, params]); return Promise.resolve(name === "callServerTool" ? window.__toolReply(params) : {}); }; }
    self.connect = function () { return Promise.resolve(); };
    self.getHostContext = function () { return { theme: "dark" }; };
    self.openLink = record("openLink");
    self.sendMessage = record("sendMessage");
    self.updateModelContext = record("updateModelContext");
    self.callServerTool = record("callServerTool");
  },
  applyDocumentTheme: function (theme) { document.documentElement.setAttribute("data-theme", theme); },
  applyHostStyleVariables: function () {},
  applyHostFonts: function () {}
};`;

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

async function mountCard() {
  const dom = new JSDOM(renderCardHtml(FAKE_RUNTIME), { runScripts: "dangerously", pretendToBeVisual: true });
  await tick();
  const win = dom.window as any;
  const doc = dom.window.document;
  return {
    win,
    doc,
    show: async (structuredContent: unknown, extra: Record<string, unknown> = {}) => {
      win.__app.ontoolresult({ content: [{ type: "text", text: JSON.stringify(structuredContent) }], structuredContent, ...extra });
      await tick();
    },
    button: (label: string) => {
      const found = [...doc.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);
      if (!found) throw new Error(`no button "${label}" in: ${doc.body.textContent}`);
      return found as HTMLButtonElement;
    },
    text: () => doc.getElementById("app")!.textContent ?? "",
    calls: (name: string) => (win.__app.calls as Array<[string, any]>).filter(([n]) => n === name).map(([, p]) => p),
  };
}

describe("card rendering", () => {
  it("applies the host theme and shows a loader until a result arrives", async () => {
    const card = await mountCard();
    expect(card.doc.documentElement.getAttribute("data-theme")).toBe("dark");
    expect(card.doc.querySelector(".loading")).not.toBeNull();
  });

  it("renders course cards and opens them on Learnrithm", async () => {
    const card = await mountCard();
    await card.show(
      {
        courses: [
          { id: "c1", title: "Calculus", mainTopic: "Math", difficulty: "Intermediate", progressPercent: 40, lessons: { total: 10, completed: 4 }, viewUrl: "https://app.learnrithm.com/dashboard/course/c1?utm_source=claude" },
        ],
      },
      { _meta: { "learnrithm/view": "courses" } },
    );
    expect(card.text()).toContain("Calculus");
    expect(card.text()).toContain("40% complete · 4 of 10 lessons");
    expect(card.doc.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("40");
    card.button("Continue on Learnrithm").click();
    expect(card.calls("openLink")).toEqual([{ url: "https://app.learnrithm.com/dashboard/course/c1?utm_source=claude" }]);
  });

  it("runs a practice quiz and saves it through submit_quiz_answers", async () => {
    const card = await mountCard();
    card.win.__toolReply = () => ({ structuredContent: { saved: true, xpEarned: 35, leveledUp: false } });
    await card.show({
      topic: "Capitals",
      questions: [
        { questionId: "q1", question: "Capital of France?", options: ["Paris", "Rome"], correctAnswer: "Paris", explanation: "Paris is the capital." },
        { questionId: "q2", question: "Capital of Italy?", options: ["Paris", "Rome"], correctAnswer: "Rome" },
      ],
    });
    expect(card.text()).toContain("Question 1 of 2");
    card.button("AParis").click();
    await tick();
    expect(card.text()).toContain("Correct");
    expect(card.text()).toContain("Paris is the capital.");
    card.button("Next question").click();
    await tick();
    card.button("AParis").click();
    await tick();
    expect(card.text()).toContain("Not quite — the answer is Rome");
    card.button("See my score").click();
    await tick();
    expect(card.text()).toContain("1/2 correct");

    card.button("Save to Learnrithm").click();
    await tick();
    await tick();
    const [call] = card.calls("callServerTool");
    expect(call.name).toBe("submit_quiz_answers");
    expect(call.arguments.topic).toBe("Capitals");
    expect(call.arguments.questions).toEqual([
      expect.objectContaining({ questionId: "q1", learnerAnswer: "Paris" }),
      expect.objectContaining({ questionId: "q2", learnerAnswer: "Paris" }),
    ]);
    expect(card.text()).toContain("Saved to Learnrithm · +35 XP");
    expect(card.calls("updateModelContext").length).toBeGreaterThan(0);
  });

  it("marks a lesson complete and offers the next one", async () => {
    const card = await mountCard();
    card.win.__toolReply = () => ({ structuredContent: { completed: true, quizRequired: false, nextLesson: { topicId: "t2", title: "Derivatives" } } });
    await card.show({
      topicId: "t1",
      title: "Limits",
      course: { id: "c1", title: "Calculus", ownedByLearner: true },
      module: 1,
      lesson: 1,
      completed: false,
      lessonAvailable: true,
      lessonText: "A limit describes a value a function approaches.",
      videoUrl: "https://www.youtube.com/watch?v=abc",
      viewUrl: "https://app.learnrithm.com/dashboard/course/c1?lesson=0-0",
    });
    expect(card.text()).toContain("A limit describes a value");
    card.button("Watch the video").click();
    expect(card.calls("openLink")[0]).toEqual({ url: "https://www.youtube.com/watch?v=abc" });

    card.button("Mark lesson complete").click();
    await tick();
    await tick();
    expect(card.calls("callServerTool")[0]).toEqual({ name: "complete_topic", arguments: { topicId: "t1" } });
    expect(card.text()).toContain("Lesson complete.");
    card.button("Next: Derivatives").click();
    expect(card.calls("sendMessage")[0].content[0].text).toContain("topicId t2");
  });

  it("doesn't offer Mark complete on someone else's public lesson", async () => {
    const card = await mountCard();
    await card.show({ topicId: "t1", title: "Shared", course: { title: "Public course", ownedByLearner: false }, module: 1, lesson: 1, lessonAvailable: true, lessonText: "Text" });
    expect(() => card.button("Mark lesson complete")).toThrow();
  });

  it("renders progress and streak cards", async () => {
    const card = await mountCard();
    const today = new Date().toISOString().slice(0, 10);
    await card.show({
      level: 4,
      xp: 1200,
      xpToNextLevel: 300,
      badges: ["Level 4"],
      streak: { currentDays: 6, longestDays: 9, last14Days: [{ date: today, points: 10, activities: ["quiz"] }] },
      totals: { quizzesTaken: 12, questionsAnswered: 90, overallAccuracyPercent: 78 },
      viewUrl: "https://app.learnrithm.com/dashboard",
    });
    expect(card.text()).toContain("300 XP to level 5");
    expect(card.doc.querySelectorAll(".day.on")).toHaveLength(1);
    expect(card.doc.querySelector(".days")?.getAttribute("aria-label")).toBe("Studied on 1 of the last 14 days");

    await card.show({ checkedIn: true, streakExtended: true, currentStreakDays: 7, longestStreakDays: 9, freezesLeft: 1 });
    expect(card.doc.querySelector(".big")?.textContent).toBe("7");
    expect(card.text()).toContain("Your streak grew!");
  });

  it("renders the new-course hand-off with one button", async () => {
    const card = await mountCard();
    await card.show({ topic: "Organic chemistry", focus: "reactions", canCreate: true, remainingFreeCourses: 2, viewUrl: "https://app.learnrithm.com/dashboard/create?course=x" }, { _meta: { "learnrithm/view": "newcourse" } });
    expect(card.text()).toContain("Organic chemistry");
    expect(card.text()).toContain("You have 2 free courses left.");
    card.button("Build it on Learnrithm").click();
    expect(card.calls("openLink")).toEqual([{ url: "https://app.learnrithm.com/dashboard/create?course=x" }]);

    await card.show({ topic: "Physics", canCreate: false, message: "Free tier limit reached.", viewUrl: "https://app.learnrithm.com/dashboard/pricing" });
    expect(card.text()).toContain("Free tier limit reached.");
    expect(card.button("See plans")).toBeTruthy();
  });

  const READY_COURSE = {
    jobId: "j1",
    topic: "photosynthesis",
    title: "Photosynthesis",
    status: "ready",
    course: {
      id: "c1",
      title: "Photosynthesis",
      description: "Understand how plants turn light into food.",
      difficulty: "Beginner",
      moduleCount: 2,
      lessonCount: 3,
      modules: [
        { title: "How plants make food", lessons: [{ topicId: "t1", title: "Light reactions", module: 1, lesson: 1 }, { topicId: "t2", title: "The Calvin cycle", module: 1, lesson: 2 }] },
        { title: "Why it matters", lessons: [{ topicId: "t3", title: "Food chains", module: 2, lesson: 1 }] },
      ],
      viewUrl: "https://app.learnrithm.com/dashboard/course/c1",
    },
    firstLesson: { topicId: "t1", title: "Light reactions", module: 1, lesson: 1 },
  };
  const BUILD_VIEW = { _meta: { "learnrithm/view": "coursebuild" } };

  it("builds a course live: polls get_course_status until it's ready, then offers the first lesson", async () => {
    const card = await mountCard();
    card.win.__toolReply = () => ({ structuredContent: READY_COURSE });
    await card.show({ jobId: "j1", topic: "photosynthesis", title: "Photosynthesis", status: "generating", progressPercent: 40, step: "Writing lessons", pollAfterSeconds: 2 }, BUILD_VIEW);
    expect(card.text()).toContain("Building your course");
    expect(card.text()).toContain("Writing lessons · 40%");
    expect(card.doc.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("40");

    await new Promise((resolve) => setTimeout(resolve, 2_300));
    expect(card.calls("callServerTool")).toEqual([{ name: "get_course_status", arguments: { jobId: "j1" } }]);
    expect(card.text()).toContain("New Learnrithm course");
    expect(card.text()).toContain("2 modules · 3 lessons · Beginner");
    expect(card.text()).toContain("Module 2: Why it matters");
    expect(card.calls("updateModelContext")[0].content[0].text).toContain("is ready");

    card.button("Start the first lesson").click();
    expect(card.calls("sendMessage")[0].content[0].text).toContain("topicId t1");
    card.button("Food chains").click();
    expect(card.calls("sendMessage")[1].content[0].text).toContain("topicId t3");
    card.button("Open on Learnrithm").click();
    expect(card.calls("openLink")).toEqual([{ url: "https://app.learnrithm.com/dashboard/course/c1" }]);
  }, 10_000);

  it("stops polling an old build when a newer result arrives", async () => {
    const card = await mountCard();
    card.win.__toolReply = () => ({ structuredContent: READY_COURSE });
    await card.show({ jobId: "j1", title: "Photosynthesis", status: "generating", progressPercent: 10, step: "Planning", pollAfterSeconds: 2 }, BUILD_VIEW);
    await card.show({ level: 3, xp: 1200, streak: { currentDays: 2 }, totals: {} }, { _meta: { "learnrithm/view": "progress" } });
    await new Promise((resolve) => setTimeout(resolve, 2_300));
    expect(card.calls("callServerTool")).toEqual([]);
    expect(card.text()).toContain("Your Learnrithm progress");
  }, 10_000);

  it("shows the plan limit and failed builds with a way forward", async () => {
    const card = await mountCard();
    await card.show({ status: "limit", topic: "photosynthesis", title: "Photosynthesis", message: "Free tier limit reached.", viewUrl: "https://app.learnrithm.com/dashboard/pricing" }, BUILD_VIEW);
    expect(card.text()).toContain("Free tier limit reached.");
    card.button("See plans").click();
    expect(card.calls("openLink")).toEqual([{ url: "https://app.learnrithm.com/dashboard/pricing" }]);

    await card.show({ jobId: "j2", status: "failed", topic: "photosynthesis", title: "Photosynthesis", message: "Learnrithm couldn't build this course: OpenAI timed out", viewUrl: "https://app.learnrithm.com/dashboard/create?course=photosynthesis" }, BUILD_VIEW);
    expect(card.doc.querySelector('[role="alert"]')?.textContent).toContain("OpenAI timed out");
    card.button("Try again").click();
    expect(card.calls("sendMessage")[0].content[0].text).toContain("photosynthesis");
    card.button("Build it on Learnrithm").click();
    expect(card.calls("openLink")[1]).toEqual({ url: "https://app.learnrithm.com/dashboard/create?course=photosynthesis" });
  });

  it("shows errors and renders learner text as text, never markup", async () => {
    const card = await mountCard();
    card.win.__app.ontoolresult({ isError: true, content: [{ type: "text", text: "This chatbot wasn't given the \"content:read\" permission." }] });
    await tick();
    expect(card.doc.querySelector('[role="alert"]')?.textContent).toContain("content:read");

    await card.show({ questions: [{ question: '<img src=x onerror="window.__pwned=1">What?', options: ["<b>bold</b>"], correctAnswer: "<b>bold</b>" }] });
    expect(card.doc.querySelector("img")).toBeNull();
    expect(card.doc.querySelector("b")).toBeNull();
    expect(card.text()).toContain('<img src=x onerror="window.__pwned=1">What?');
    expect(card.win.__pwned).toBeUndefined();
  });
});
