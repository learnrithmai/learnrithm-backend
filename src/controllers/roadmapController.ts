/**
 * Roadmap Controller — post-signup "your plan" hook
 *
 * Generates a LIGHT, topic-structure roadmap for a subject: a handful of topics
 * with subtopic titles ONLY (no lesson content / theory / youtube). The FULL
 * course (with lesson content) is generated later, only after the paywall — so
 * this endpoint stays cheap and fast.
 *
 *  - Reuses the centralized, cost-tracked OpenAI service method
 *    `generateCourseTopics` (the same one POST /ai/generate-topics uses), which
 *    runs on the service's default model — gpt-4o-mini, the cheapest supported.
 *  - Returns the standard course-topic shape `{ id, title, order,
 *    subtopics: {title}[] }` so the mobile can render it with the existing
 *    topics UI (CourseProgressIndicator / Topic).
 *  - Graceful: on ANY AI failure (thrown error, non-JSON, or no usable topics)
 *    it returns a deterministic fallback roadmap seeded with the subject — the
 *    onboarding funnel NEVER receives a 500.
 *  - NO DB read/write, NO schema change, NO course record. Cost is still tracked
 *    via the centralized costTracker (fire-and-forget on the success path).
 */
import { recordFallback } from '@/services/monitoring/dependencyWatch';
import { Request, Response } from "express";
import openaiService from "@/services/openai/openaiService";
import costTracker from "@/services/openai/costTracker";
import logger from "@/utils/chalkLogger";

/** Number of roadmap topics to ask the AI for (post-signup plan). */
const ROADMAP_TOPIC_COUNT = 5;

interface RoadmapSubtopic {
  title: string;
}

interface RoadmapTopic {
  id: string;
  title: string;
  order: number;
  subtopics: RoadmapSubtopic[];
}

interface RoadmapResponse {
  subject: string;
  topics: RoadmapTopic[];
}

function getUserId(req: Request): string {
  const user = req.user as { id?: string } | undefined;
  return user?.id || "anonymous";
}

/**
 * Coerce a raw AI subtopic value into a trimmed title string. The
 * `generateCourseTopics` prompt returns subtopics as STRINGS, but it has been
 * observed to occasionally return `{ title }` objects — handle both defensively.
 * Returns "" for anything unusable.
 */
function coerceSubtopicTitle(raw: unknown): string {
  if (typeof raw === "string") return raw.trim();
  if (raw && typeof raw === "object" && typeof (raw as { title?: unknown }).title === "string") {
    return ((raw as { title: string }).title).trim();
  }
  return "";
}

/**
 * Normalize the AI topic response into the standard course-topic shape.
 * `generateCourseTopics` returns:
 *   `{ topics: [{ title, description, subtopics: ["s1", "s2", ...] }] }`
 * We coerce subtopics to `{ title }` objects, drop any topic missing a title,
 * and assign stable ids + order. Returns [] if the payload is unparseable or
 * has no usable topics.
 */
function normalizeAiTopics(content: string): RoadmapTopic[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return [];
  }

  const rawTopics =
    parsed && typeof parsed === "object" && Array.isArray((parsed as { topics?: unknown }).topics)
      ? ((parsed as { topics: unknown[] }).topics)
      : [];

  const topics: RoadmapTopic[] = [];
  rawTopics.forEach((raw, index) => {
    if (!raw || typeof raw !== "object") return;
    const t = raw as { title?: unknown; subtopics?: unknown };
    const title = typeof t.title === "string" ? t.title.trim() : "";
    if (!title) return;

    const subtopics: RoadmapSubtopic[] = Array.isArray(t.subtopics)
      ? t.subtopics
          .map(coerceSubtopicTitle)
          .filter((s: string) => s.length > 0)
          .map((title: string) => ({ title }))
      : [];

    topics.push({
      id: `roadmap-${index}`,
      title,
      order: index + 1,
      subtopics,
    });
  });
  return topics;
}

/**
 * Deterministic fallback roadmap seeded with the subject. Used when the AI call
 * fails or returns nothing usable — keeps the post-signup funnel intact and is
 * fully predictable (no randomness).
 */
function buildFallbackRoadmap(subject: string): RoadmapTopic[] {
  const seed = subject.trim() || "this subject";
  const templates: Array<{ title: string; subtopics: string[] }> = [
    { title: `Foundations of ${seed}`, subtopics: ["Key terminology", "Core principles"] },
    { title: "Core concepts", subtopics: ["Main ideas", "Important techniques"] },
    { title: "Exam technique", subtopics: ["Question analysis", "Time management"] },
    { title: "Past papers & practice", subtopics: ["Worked examples", "Timed practice"] },
  ];
  return templates.map((t, index) => ({
    id: `roadmap-${index}`,
    title: t.title,
    order: index + 1,
    subtopics: t.subtopics.map((title) => ({ title })),
  }));
}

/**
 * POST /api/v2/course/roadmap
 *
 * Body:
 *   - subject (required): e.g. "Biology", "  algebra  ". Trimmed; empty → 400.
 *   - level   (optional): education level forwarded to the AI (e.g. "igcse").
 *
 * Response: 200 with `{ subject, topics: [{ id, title, order, subtopics: [{title}] }] }`.
 * Never surfaces a 500 to the client: AI failures fall back to a deterministic
 * roadmap (still 200).
 */
export const generateRoadmap = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const rawSubject =
    typeof req.body?.subject === "string" ? req.body.subject.trim() : "";
  const level =
    typeof req.body?.level === "string" && req.body.level.trim()
      ? req.body.level.trim()
      : undefined;

  if (!rawSubject) {
    res.status(400).json({ error: "subject is required" });
    return;
  }

  const userId = getUserId(req);
  const startTime = Date.now();

  // ── Primary: AI-generated roadmap (topics + subtopic titles only) ───────
  try {
    const result = await openaiService.generateCourseTopics({ feature: "roadmap",
      courseName: rawSubject,
      educationLevel: level,
      numberOfTopics: ROADMAP_TOPIC_COUNT,
    });

    // Cost is tracked on the success path only (no tokens consumed on failure).
    await costTracker.track({
      userId,
      endpoint: "generate-roadmap",
      model: result.model,
      usage: result.usage,
      durationMs: Date.now() - startTime,
    });

    const topics = normalizeAiTopics(result.content);

    if (topics.length > 0) {
      const response: RoadmapResponse = { subject: rawSubject, topics };
      res.status(200).json(response);
      return;
    }

    logger.warn(
      "Roadmap",
      "AI returned no usable topics; falling back to deterministic roadmap.",
    );
  } catch (error) {
    logger.warn(
      "Roadmap",
      "AI generateCourseTopics failed; falling back to deterministic roadmap.",
      error instanceof Error ? error.message : String(error),
    );
    recordFallback("AI (roadmap fallback)", error);
  }

  // ── Fallback: deterministic roadmap seeded with the subject ─────────────
  const response: RoadmapResponse = {
    subject: rawSubject,
    topics: buildFallbackRoadmap(rawSubject),
  };
  res.status(200).json(response);
};
