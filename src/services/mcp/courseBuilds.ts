/**
 * Courses built from a chatbot (create_course). A build runs the app's own
 * generation job (startCourseGenerationJob — the pipeline the mobile app
 * uses), then saves the course through the same path as the apps
 * (saveCourseForUser), so it lands in the learner's library with its lesson
 * records, notification and activity event, without the chatbot having to
 * come back for it.
 *
 * Build state lives in memory, like the job manager's: the backend runs as a
 * single instance. A restart loses in-flight builds; get_course_status then
 * says so and points at list_my_courses.
 */
import * as Sentry from "@sentry/node";
import jobManager from "@/services/jobs/jobManager";
import { startCourseGenerationJob } from "@/services/course/courseGenerationJobs";
import { buildCourseFromGeneration } from "@/services/course/generatedCourse";
import { saveCourseForUser } from "@/services/course/courseCreationService";
import logger from "@/utils/chalkLogger";

export type CourseBuildStatus = "generating" | "saving" | "ready" | "failed";

export interface CourseBuildRequest {
  userId: string;
  userEmail: string;
  /** What the learner asked for. */
  topic: string;
  /** Course title shown in the library. */
  title: string;
  focus: string | null;
  /** "Beginner" | "Intermediate" | "Advanced" (prompt label and course difficulty). */
  difficulty: string;
  /** "K-12" | "High School" | "University" | "Skill Development". */
  educationLevel: string;
  modules: number;
  language: string;
  /** metadata.source, e.g. "mcp:chatgpt". */
  source: string;
}

export interface CourseBuild extends CourseBuildRequest {
  jobId: string;
  status: CourseBuildStatus;
  courseId: string | null;
  error: string | null;
  startedAt: number;
  finishedAt: number | null;
  /** Settles (never rejects) once the build is ready or failed. */
  done: Promise<void>;
}

/** Finished builds stay readable this long (the job manager forgets jobs after 10 minutes). */
const BUILD_TTL_MS = 2 * 60 * 60 * 1000;
const builds = new Map<string, CourseBuild>();

const normalizeTopic = (topic: string) => topic.trim().toLowerCase().replace(/\s+/g, " ");

function prune(now = Date.now()): void {
  for (const [jobId, build] of builds) {
    if (build.finishedAt !== null && now - build.finishedAt > BUILD_TTL_MS) builds.delete(jobId);
  }
}

async function finishBuild(build: CourseBuild): Promise<void> {
  const job = jobManager.getJob(build.jobId, build.userId);
  if (!job || job.status !== "completed") {
    build.status = "failed";
    build.error = job?.error ? `Learnrithm couldn't build this course: ${job.error}` : "Learnrithm couldn't build this course.";
    return;
  }
  build.status = "saving";
  const payload = buildCourseFromGeneration(job.result, {
    title: build.title,
    mainTopic: build.topic,
    difficulty: build.difficulty,
    educationLevel: build.educationLevel,
    focus: build.focus,
    source: build.source,
  });
  const { course } = await saveCourseForUser({ id: build.userId, email: build.userEmail }, payload);
  build.courseId = course.id;
  build.status = "ready";
}

/** Start building. The caller has already checked permission, plan allowance and limits. */
export function startCourseBuild(request: CourseBuildRequest): CourseBuild {
  prune();
  const { jobId, finished } = startCourseGenerationJob(request.userId, {
    course: request.topic,
    subtopic: request.focus || request.topic,
    educationLevel: request.educationLevel,
    selectedLevel: request.difficulty,
    language: request.language,
    topicCount: request.modules,
    learningMaterials: { text: true },
  });

  const build: CourseBuild = {
    ...request,
    jobId,
    status: "generating",
    courseId: null,
    error: null,
    startedAt: Date.now(),
    finishedAt: null,
    done: Promise.resolve(),
  };
  build.done = finished
    .then(() => finishBuild(build))
    .catch((error) => {
      // Generated but not saved (or the result was unusable): never leave the build hanging.
      Sentry.captureException(error, { tags: { feature: "mcp", tool: "create_course" } });
      logger.error("MCP", `course build ${jobId} failed to save: ${error instanceof Error ? error.message : String(error)}`);
      build.status = "failed";
      build.error = "Learnrithm built the course but couldn't save it. Try again in a moment.";
    })
    .finally(() => {
      build.finishedAt = Date.now();
    });
  builds.set(jobId, build);
  return build;
}

/** The learner's own build, or null (unknown, expired or someone else's). */
export function getCourseBuild(jobId: string, userId: string): CourseBuild | null {
  prune();
  const build = builds.get(jobId);
  return build && build.userId === userId ? build : null;
}

/** A build still running for this learner (optionally for this topic). */
export function activeCourseBuild(userId: string, topic?: string): CourseBuild | null {
  const wanted = topic === undefined ? null : normalizeTopic(topic);
  for (const build of builds.values()) {
    if (build.userId !== userId || build.finishedAt !== null) continue;
    if (wanted === null || normalizeTopic(build.topic) === wanted) return build;
  }
  return null;
}

/** Progress for display: the generation job's own, then saving, then done. */
export function courseBuildProgress(build: CourseBuild): { percent: number; step: string } {
  if (build.status === "ready") return { percent: 100, step: "Ready" };
  if (build.status === "saving") return { percent: 97, step: "Saving the course to your library" };
  if (build.status === "failed") return { percent: 0, step: "Failed" };
  const job = jobManager.getJob(build.jobId, build.userId);
  if (!job) return { percent: 0, step: "Starting" };
  // The pipeline reports 100% just before the job completes; saving comes after.
  return { percent: Math.min(95, Math.max(1, Math.round(job.progress.percentage))), step: job.progress.currentStepName };
}

/** Test hook. */
export function __resetCourseBuildsForTests(): void {
  builds.clear();
}
