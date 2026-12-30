/**
 * Jerry's Path — plan executor (Stream J4).
 *
 * Turns a validated PathPlan into Path course changes:
 *   add_lesson      → generate the lesson via the EXISTING course-generation
 *                     machinery (openaiService.generateSubtopicContent — the
 *                     same call courseGenerationService.ts:758 and the
 *                     /ai/generate-content route make), grade it with the
 *                     judge (second AI call), insert at its position.
 *   remove_lesson   → remove by normalized-title match.
 *   reorder         → move a lesson to start/end by title match.
 *   schedule_review → recorded into AgentDecisionLog.actionsApplied (the
 *                     NEXT run's dossier reads it back).
 *   keep_as_is      → no structural change.
 *
 * Progress never resets: rebuilds go through carryOverCompletion(old, new)
 * before rebuildPathContent (Stream J1's pathCourse module owns all DB I/O).
 *
 * Shadow mode (rollout phase 1): the plan is written to AgentDecisionLog and
 * NOTHING else happens — no reads beyond that, no Path writes, no AI calls.
 *
 * Model rule: no `model` option is ever passed to openaiService, so every AI
 * call (generation + judge) resolves from openaiConfig.model = ENV.OPENAI_MODEL.
 *
 * PathPlan / ExecutionResult are LAW: src/services/agentPath/types.ts.
 */
import type { ExecutionResult, PathPlan, PlanAction } from "./types";
import {
  getPathCourse,
  createPathCourse,
  rebuildPathContent,
  carryOverCompletion,
  appendDecisionLog,
} from "./pathCourse";
import openaiService from "../openai/openaiService";
import { selectVideoForLesson } from "../course/adaptive/lessonGenerator";
import logger from "../../utils/chalkLogger";

// ---------------------------------------------------------------------------
// Content shape — mirrors course/topicCreationService CourseContent
// ({sections:[{title, subtopics:[{title, theory, done}]}]}), the exact shape
// web + mobile already render.
// ---------------------------------------------------------------------------

export interface PathLesson {
  title: string;
  theory: string;
  objective?: string;
  youtube?: string;
  image?: string;
  done?: boolean;
}

export interface PathSection {
  title: string;
  subtopics: PathLesson[];
}

export interface GeneratedLesson {
  title: string;
  theory: string;
  objective: string;
  done: boolean;
  /** Attached at generation so mobile shows a video instantly (web self-heals). */
  youtube?: string;
}

export interface JudgeVerdict {
  pass: boolean;
  accuracy: number;
  levelFit: number;
  weaknessFit: number;
  reason: string;
}

export interface JudgePlanContext {
  topic: string;
  objective: string;
  difficulty: string;
  diagnosis: string;
  educationLevel: string;
}

/** Minimum score on EVERY dimension for a lesson to publish. */
export const JUDGE_PASS_SCORE = 7;

const normTitle = (s: string): string => (s || "").trim().toLowerCase();

type AddAction = Extract<PlanAction, { type: "add_lesson" }>;

// ---------------------------------------------------------------------------
// Generation + judge (exported via `internals` so tests can spy on the
// generation internals without network).
// ---------------------------------------------------------------------------

/**
 * Map the plan's RELATIVE difficulty ("easier"|"same"|"harder") onto the
 * educationLevel knob the existing generation machinery already accepts
 * (generateSubtopicContent defaults to "Intermediate"). Honors difficulty
 * without inventing a parallel generator.
 */
function difficultyToLevel(difficulty: string): "Beginner" | "Intermediate" | "Advanced" {
  if (difficulty === "easier") return "Beginner";
  if (difficulty === "harder") return "Advanced";
  return "Intermediate";
}

async function generateLessonContent(
  topic: string,
  objective: string,
  difficulty: string,
  subject: string,
): Promise<GeneratedLesson> {
  const result = await openaiService.generateSubtopicContent({ feature: "agent_path",
    mainTopic: subject || topic,
    subtopicTitle: topic,
    contentType: "Text",
    educationLevel: difficultyToLevel(difficulty),
    language: "English",
  });
  const theory = result?.content ?? "";

  // Same video pipeline as adaptive lessons (objective-aware query, scored
  // candidates, quota-free search chain) — Path courses were shipping with
  // zero videos because only the adaptive generator attached them. Best-effort:
  // a failed search must never fail the lesson.
  let youtube: string | undefined;
  try {
    const video = await selectVideoForLesson(
      { title: topic, objective, concepts: [topic], estimatedMinutes: 10, difficulty: "medium" },
      subject || topic,
      difficultyToLevel(difficulty),
    );
    youtube = video?.videoId || undefined;
  } catch (err) {
    logger.warn("AgentPath", `video selection failed for "${topic}": ${err instanceof Error ? err.message : String(err)}`);
  }

  return { title: topic, theory, objective, done: false, youtube };
}

function parseVerdict(raw: string): JudgeVerdict {
  const fail: JudgeVerdict = {
    pass: false,
    accuracy: 0,
    levelFit: 0,
    weaknessFit: 0,
    reason: "judge returned unparsable output",
  };
  try {
    let cleaned = (raw || "").trim();
    if (cleaned.startsWith("```")) {
      cleaned = cleaned.replace(/^```(?:json)?\s*/, "").replace(/\s*```$/, "");
    }
    const parsed = JSON.parse(cleaned);
    const accuracy = Number(parsed.accuracy);
    const levelFit = Number(parsed.level_fit ?? parsed.levelFit);
    const weaknessFit = Number(parsed.weakness_fit ?? parsed.weaknessFit);
    if ([accuracy, levelFit, weaknessFit].some((n) => !Number.isFinite(n))) return fail;
    const pass =
      accuracy >= JUDGE_PASS_SCORE && levelFit >= JUDGE_PASS_SCORE && weaknessFit >= JUDGE_PASS_SCORE;
    return { pass, accuracy, levelFit, weaknessFit, reason: String(parsed.reason ?? "") };
  } catch {
    return fail;
  }
}

/**
 * The quality gate (plan §6.2): a SECOND AI call grading the generated lesson
 * 1-10 on accuracy, level-fit, and whether it directly targets the student's
 * diagnosed weakness. Unparsable/failed judge output fails SAFE (drop).
 */
async function judgeLesson(
  lesson: { title: string; theory: string },
  ctx: JudgePlanContext,
): Promise<JudgeVerdict> {
  const prompt = `You are a strict curriculum reviewer for Learnrithm AI. Grade this generated lesson.

STUDENT DIAGNOSIS: "${ctx.diagnosis}"
LESSON TOPIC: "${ctx.topic}"
PLANNED OBJECTIVE: "${ctx.objective}"
TARGET DIFFICULTY: ${ctx.difficulty} (education level: ${ctx.educationLevel})

LESSON CONTENT:
"""
${lesson.theory}
"""

Score each 1-10:
- accuracy: is the content factually correct and free of misleading explanations?
- level_fit: is it pitched at the right level for this student?
- weakness_fit: does it DIRECTLY target the diagnosed weakness above?

Return ONLY JSON: {"accuracy": <1-10>, "level_fit": <1-10>, "weakness_fit": <1-10>, "reason": "<one sentence>"}`;

  try {
    const result = await openaiService.chatCompletion(
      [
        {
          role: "system",
          content:
            "You are a strict curriculum reviewer. Return ONLY raw JSON — no markdown, no backticks, no extra text.",
        },
        { role: "user", content: prompt },
      ],
      { feature: "agent_path", responseFormat: "json", maxTokens: 4000, timeoutMs: 45000, retries: 1 },
    );
    return parseVerdict(result?.content ?? "");
  } catch (error) {
    return {
      pass: false,
      accuracy: 0,
      levelFit: 0,
      weaknessFit: 0,
      reason: `judge call failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * Generate + judge one lesson, regenerating ONCE on a judge failure
 * (plan §6.2). Returns the lesson, or `{ failure: topic }` when both
 * attempts fail — callers record the topic and move on.
 */
async function generateAndJudgeLesson(
  action: AddAction,
  subject: string,
  diagnosis: string,
): Promise<{ lesson: GeneratedLesson; verdict: JudgeVerdict } | { failure: string }> {
  const ctx: JudgePlanContext = {
    topic: action.topic,
    objective: action.objective,
    difficulty: action.difficulty,
    diagnosis,
    educationLevel: difficultyToLevel(action.difficulty),
  };

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const lesson = await internals.generateLessonContent(
        action.topic,
        action.objective,
        action.difficulty,
        subject,
      );
      if (!lesson.theory || !lesson.theory.trim()) {
        throw new Error("generation returned empty theory");
      }
      const verdict = await internals.judgeLesson(lesson, ctx);
      if (verdict.pass) return { lesson, verdict };
      logger.warn(
        "AgentPath",
        `judge REJECTED "${action.topic}" (attempt ${attempt}/2): ${verdict.reason}`,
      );
    } catch (error) {
      logger.warn(
        "AgentPath",
        `generation failed for "${action.topic}" (attempt ${attempt}/2): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return { failure: action.topic };
}

/** Test seam — applyPlan routes all generation/judging through this object. */
export const internals = {
  difficultyToLevel,
  generateLessonContent,
  judgeLesson,
};

// ---------------------------------------------------------------------------
// Section surgery
// ---------------------------------------------------------------------------

function sectionIndexWithLesson(sections: PathSection[], title: string): { si: number; li: number } | null {
  for (let si = 0; si < sections.length; si++) {
    const li = sections[si].subtopics.findIndex((l) => normTitle(l.title) === normTitle(title));
    if (li >= 0) return { si, li };
  }
  return null;
}

function insertLesson(
  sections: PathSection[],
  lesson: PathLesson,
  position: "start" | string,
  fallbackSectionTitle: string,
): void {
  if (position === "start") {
    if (sections.length === 0) sections.push({ title: fallbackSectionTitle, subtopics: [lesson] });
    else sections[0].subtopics.unshift(lesson);
    return;
  }
  const anchor =
    typeof position === "string" && position.startsWith("after:")
      ? position.slice("after:".length).trim()
      : null;
  if (anchor) {
    const hit = sectionIndexWithLesson(sections, anchor);
    if (hit) {
      sections[hit.si].subtopics.splice(hit.li + 1, 0, lesson);
      return;
    }
    // Anchor lesson missing (e.g. dropped by the judge) → append, never kill the run.
    logger.warn("AgentPath", `position anchor "${anchor}" not found — appending "${lesson.title}"`);
  }
  if (sections.length === 0) sections.push({ title: fallbackSectionTitle, subtopics: [lesson] });
  else sections[sections.length - 1].subtopics.push(lesson);
}

// ---------------------------------------------------------------------------
// Content-doc normalization
// ---------------------------------------------------------------------------

/** Normalize what pathCourse.getPathCourse hands back (`{courseId, content}`
 *  where content is the parsed `{sections:[…]}` doc, or null) into plain
 *  sections for surgery. Accepts both the doc and the bare legacy array of
 *  sections (web-created courses) — same leniency as pathCourse/lessonResolver. */
export function sectionsFromContent(content: unknown): PathSection[] {
  const arr: unknown[] | null = Array.isArray(content)
    ? (content as unknown[])
    : content !== null &&
        typeof content === "object" &&
        Array.isArray((content as { sections?: unknown }).sections)
      ? ((content as { sections: unknown[] }).sections)
      : null;
  if (!arr) return [];

  return arr
    .filter((s): s is Record<string, unknown> => !!s && typeof s === "object")
    .map((s) => ({
      title: typeof s.title === "string" ? s.title : "",
      subtopics: (Array.isArray(s.subtopics) ? (s.subtopics as unknown[]) : [])
        .filter((l): l is Record<string, unknown> => !!l && typeof l === "object")
        .map((l) => ({
          title: typeof l.title === "string" && l.title.trim() !== "" ? l.title : "Untitled",
          theory: typeof l.theory === "string" ? l.theory : "",
          objective: typeof l.objective === "string" ? l.objective : undefined,
          youtube: typeof l.youtube === "string" ? l.youtube : undefined,
          image: typeof l.image === "string" ? l.image : undefined,
          done: l.done === true,
        })),
    }));
}

// ---------------------------------------------------------------------------
// Decision log (audit + next week's dossier input)
// ---------------------------------------------------------------------------

type ActionsApplied = Array<Record<string, unknown>>;

async function logDecision(
  userId: string,
  plan: PathPlan,
  actionsApplied: ActionsApplied,
): Promise<void> {
  try {
    await appendDecisionLog({
      userId,
      weekOf: new Date(),
      diagnosis: plan.diagnosis,
      planJson: plan, // exactly what the model returned
      model: openaiService.getModel(), // sourced from ENV.OPENAI_MODEL (audit)
      actionsApplied, // schedule_review entries live here → next plan's context
    });
  } catch (error) {
    // Audit failure must never take the run down.
    logger.error("AgentPath", `appendDecisionLog failed for ${userId}`, error);
  }
}

// ---------------------------------------------------------------------------
// Executor
// ---------------------------------------------------------------------------

export async function applyPlan(
  userId: string,
  plan: PathPlan,
  opts?: { shadow?: boolean },
): Promise<ExecutionResult> {
  const result: ExecutionResult = {
    courseId: "",
    created: false,
    lessonsAdded: [],
    lessonsRemoved: [],
    reordered: [],
    generationFailures: [],
  };
  const actionsApplied: ActionsApplied = [];

  // ── Shadow mode: plan logged only (rollout phase 1) — zero Path writes ──
  if (opts?.shadow) {
    logger.info("AgentPath", `[shadow] ${userId}: plan logged, not applied — ${plan.diagnosis}`);
    await logDecision(userId, plan, actionsApplied);
    return result;
  }

  const current = await getPathCourse(userId);
  const adds = plan.actions.filter((a): a is AddAction => a.type === "add_lesson");

  // ── Brand-new student: create the Path from the plan's add_lesson actions ──
  if (!current) {
    if (adds.length === 0) {
      logger.warn("AgentPath", `${userId}: no Path and no add_lesson actions — nothing to create`);
      await logDecision(userId, plan, actionsApplied);
      return result;
    }
    // The Path is named after what it TEACHES (Peter, 2026-10-10: "Fractions",
    // not "Your Path") — the ⭐ badge marks it as agent-owned, not the title.
    // Non-add actions on a brand-new path still get audited (schedule_review
    // queues for next week; remove/reorder are no-ops on an empty path) —
    // month-simulation bug #3 dropped them silently, and a plan with zero
    // add_lesson actions would have crashed on adds[0].
    const reviews = plan.actions.filter((a) => a.type === "schedule_review");
    if (adds.length === 0) {
      logger.warn("AgentPath", `${userId}: plan for a new path has no add_lesson actions — nothing to create`);
      const queued = reviews.map((a) => ({ type: a.type, topic: a.topic, status: "queued_next_plan" }));
      await logDecision(userId, plan, queued);
      return result;
    }
    const subject = adds[0].topic.trim();
    const sections: PathSection[] = [{ title: subject, subtopics: [] }];

    for (const add of adds) {
      const outcome = await generateAndJudgeLesson(add, subject, plan.diagnosis);
      if ("failure" in outcome) {
        result.generationFailures.push(outcome.failure);
        actionsApplied.push({ type: "add_lesson", topic: add.topic, status: "dropped_judge" });
        continue;
      }
      insertLesson(sections, outcome.lesson, add.position, subject);
      result.lessonsAdded.push({ topic: add.topic, title: outcome.lesson.title });
      actionsApplied.push({
        type: "add_lesson",
        topic: add.topic,
        title: outcome.lesson.title,
        status: "applied",
      });
    }

    if (result.lessonsAdded.length === 0) {
      logger.error("AgentPath", `${userId}: every lesson failed the judge — not creating an empty Path`);
      await logDecision(userId, plan, actionsApplied);
      return result;
    }

    result.courseId = await createPathCourse(userId, { title: subject, subject, sections });
    result.created = true;
    logger.success(
      "AgentPath",
      `${userId}: created Path "${subject}" (${result.lessonsAdded.length} lessons, ${result.generationFailures.length} dropped)`,
    );
    await logDecision(userId, plan, actionsApplied);
    return result;
  }

  // ── Existing path: apply actions, carry over completion, rebuild ──
  result.courseId = current.courseId;
  const currentSections = sectionsFromContent(current.content);
  const primaryTopic = adds[0]?.topic.trim() ?? "";
  const fallbackSubject = currentSections.find((s) => s.title.trim() !== "")?.title.trim() || primaryTopic || "Review";

  // Structural copy — done flags are STRIPPED here and restored exclusively by
  // carryOverCompletion (J1's normalized-title match against the RAW content
  // doc, so legacy `completed`/`isDone` flags survive too). Completion state
  // has a single owner and can never silently reset during a rebuild.
  const newSections: PathSection[] = currentSections.map((s) => ({
    title: s.title,
    subtopics: s.subtopics.map((l) => ({
      title: l.title,
      theory: l.theory,
      objective: l.objective,
      youtube: l.youtube,
      image: l.image,
      done: false,
    })),
  }));
  let structuralChange = false;

  for (const action of plan.actions) {
    switch (action.type) {
      case "add_lesson": {
        // Duplicate guard: the planner sees the outline as titles only and
        // sometimes re-adds a lesson the path already carries. Regenerating
        // would stack a second copy of the same lesson every week — skip it.
        if (sectionIndexWithLesson(newSections, action.topic)) {
          logger.warn(
            "AgentPath",
            `add_lesson: "${action.topic}" already exists in the path — skipped (no duplicate)`
          );
          actionsApplied.push({ type: "add_lesson", topic: action.topic, status: "already_exists" });
          break;
        }
        const outcome = await generateAndJudgeLesson(action, fallbackSubject, plan.diagnosis);
        if ("failure" in outcome) {
          result.generationFailures.push(outcome.failure);
          actionsApplied.push({ type: "add_lesson", topic: action.topic, status: "dropped_judge" });
          continue;
        }
        insertLesson(newSections, outcome.lesson, action.position, fallbackSubject);
        result.lessonsAdded.push({ topic: action.topic, title: outcome.lesson.title });
        structuralChange = true;
        actionsApplied.push({
          type: "add_lesson",
          topic: action.topic,
          title: outcome.lesson.title,
          status: "applied",
        });
        break;
      }

      case "remove_lesson": {
        const hit = sectionIndexWithLesson(newSections, action.title);
        if (!hit) {
          logger.warn("AgentPath", `remove_lesson: "${action.title}" not found — skipped`);
          actionsApplied.push({ type: "remove_lesson", title: action.title, status: "not_found" });
          break;
        }
        const removed = newSections[hit.si].subtopics.splice(hit.li, 1)[0];
        result.lessonsRemoved.push(removed.title);
        structuralChange = true;
        actionsApplied.push({ type: "remove_lesson", title: removed.title, status: "applied" });
        break;
      }

      case "reorder": {
        const hit = sectionIndexWithLesson(newSections, action.title);
        if (!hit) {
          logger.warn("AgentPath", `reorder: "${action.title}" not found — skipped`);
          actionsApplied.push({
            type: "reorder",
            title: action.title,
            status: "not_found",
          });
          break;
        }
        const moved = newSections[hit.si].subtopics.splice(hit.li, 1)[0];
        if (newSections.length === 0) {
          newSections.push({ title: fallbackSubject, subtopics: [moved] });
        } else if (action.moveTo === "start") {
          newSections[0].subtopics.unshift(moved);
        } else {
          newSections[newSections.length - 1].subtopics.push(moved);
        }
        result.reordered.push(moved.title);
        structuralChange = true;
        actionsApplied.push({
          type: "reorder",
          title: moved.title,
          moveTo: action.moveTo,
          status: "applied",
        });
        break;
      }

      case "schedule_review": {
        // No structural change now — recorded so NEXT week's plan context
        // knows to bring this topic back (AgentDecisionLog.actionsApplied).
        actionsApplied.push({
          type: "schedule_review",
          topic: action.topic,
          inDays: action.inDays,
          status: "queued_next_plan",
        });
        break;
      }

      case "keep_as_is": {
        actionsApplied.push({ type: "keep_as_is", status: "no_change" });
        break;
      }
    }
  }

  if (structuralChange) {
    // Progress never resets: completed titles keep their done flag through the
    // rebuild (J1's carry-over), then the fresh content doc is persisted.
    // Old side = the RAW content doc (legacy completion flags intact); new
    // side = bare section array, which carryOverCompletion mirrors back.
    const carried = (await carryOverCompletion(current.content, newSections)) as PathSection[];
    await rebuildPathContent(userId, carried);
  } else {
    logger.info("AgentPath", `${userId}: plan made no structural changes — rebuild skipped`);
  }

  await logDecision(userId, plan, actionsApplied);
  return result;
}
