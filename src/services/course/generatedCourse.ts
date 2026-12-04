/**
 * Turning a finished course-generation job's result into the payload that
 * saveCourseForUser stores. The mobile app does this client-side
 * (CourseCreatedSuccess createCourseWithAIContent); the MCP connector's
 * create_course does it here, producing the same `{ sections: [...] }`
 * content shape, which the web and mobile course viewers both render.
 */
import type { CreateCourseInput } from "./courseCreationService";

export interface GeneratedLesson {
  title: string;
  theory: string;
  youtube: string;
  image: string;
  done: boolean;
  [key: string]: unknown;
}

export interface GeneratedModule {
  title: string;
  subtopics: GeneratedLesson[];
  [key: string]: unknown;
}

type Loose = Record<string, unknown>;
const isObject = (value: unknown): value is Loose => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string => (typeof value === "string" ? value : value == null ? "" : String(value));

/**
 * Modules from either result shape: the adaptive / legacy pipelines return
 * `{ data: { [mainTopic]: [...] }, mainTopic }`, older clients `{ topics }`.
 * Extra plan fields (emphasis, concepts, objectives…) are kept: the course
 * metadata's adaptive plan is built from them. Modules without lessons drop.
 */
export function modulesFromGenerationResult(result: unknown): GeneratedModule[] {
  if (!isObject(result)) return [];
  let topics: unknown = Array.isArray(result.topics) ? result.topics : undefined;
  if (!topics && result.data !== undefined) {
    const data = result.data;
    if (Array.isArray(data)) topics = data;
    else if (isObject(data)) {
      const keyed = typeof result.mainTopic === "string" ? data[result.mainTopic] : undefined;
      topics = Array.isArray(keyed) ? keyed : Object.values(data).find(Array.isArray);
    }
  }
  if (!Array.isArray(topics)) return [];

  return topics
    .filter(isObject)
    .map((topic, moduleIndex) => ({
      ...topic,
      title: text(topic.title).trim() || `Module ${moduleIndex + 1}`,
      subtopics: (Array.isArray(topic.subtopics) ? topic.subtopics : []).filter(isObject).map((lesson, lessonIndex) => ({
        ...lesson,
        title: (text(lesson.title) || text(lesson.name)).trim() || `Lesson ${lessonIndex + 1}`,
        theory: text(lesson.theory),
        youtube: text(lesson.youtube),
        image: text(lesson.image),
        done: lesson.done === true,
      })),
    }))
    .filter((module) => module.subtopics.length > 0);
}

/** The AI-written course description (the adaptive plan's courseGoal), or a per-course fallback. */
export function descriptionFromGenerationResult(result: unknown, fallback: string): string {
  if (!isObject(result)) return fallback;
  const adaptive = isObject(result.adaptive) ? result.adaptive : {};
  const metadata = isObject(result.metadata) ? result.metadata : {};
  for (const candidate of [result.description, adaptive.courseGoal, metadata.description]) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return fallback;
}

export interface GeneratedCourseRequest {
  /** Course title as the learner will see it. */
  title: string;
  /** What the course is about (stored as mainTopic). */
  mainTopic: string;
  difficulty: string;
  educationLevel: string;
  focus?: string | null;
  /** Where the course was made, e.g. "mcp:chatgpt" (metadata.source). */
  source: string;
}

export class EmptyGeneratedCourseError extends Error {
  constructor() {
    super("The generated course has no lessons");
    this.name = "EmptyGeneratedCourseError";
  }
}

export function buildCourseFromGeneration(result: unknown, request: GeneratedCourseRequest): CreateCourseInput {
  const modules = modulesFromGenerationResult(result);
  if (modules.length === 0) throw new EmptyGeneratedCourseError();

  const description = descriptionFromGenerationResult(
    result,
    `A ${request.difficulty.toLowerCase()} course on ${request.title}, built for you by Learnrithm.`,
  );
  const focusAreas = (request.focus ?? "")
    .split(",")
    .map((area) => area.trim())
    .filter(Boolean)
    .slice(0, 10);

  return {
    title: request.title,
    description,
    mainTopic: request.mainTopic,
    subtopic: modules[0].title,
    difficulty: request.difficulty,
    contentType: "text",
    content: JSON.stringify({ sections: modules }),
    selectedSubtopics: JSON.stringify(modules),
    metadata: {
      courseName: request.title,
      description,
      mainTopic: request.mainTopic,
      educationLevel: request.educationLevel,
      difficulty: request.difficulty,
      focusAreas,
      learningMaterials: "text",
      source: request.source,
      generatedAt: new Date().toISOString(),
    },
  };
}
