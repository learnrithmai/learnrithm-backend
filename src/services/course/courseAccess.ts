/**
 * Per-course access settings, kept inside metadata.materials (a JSON string)
 * because CourseMetadata is a strict composite type — no schema change.
 *
 *   proOnly        — lesson text and videos are for Pro learners only
 *                    (share page shows a teaser + upgrade; copying needs Pro)
 *   lessonQuizzes  — the course reader asks a 10-question quiz on each lesson
 *                    before moving on, and a final quiz on the last lesson
 *
 * Copies made with "Add to my courses" carry the same settings.
 */
export interface CourseAccess {
  proOnly: boolean;
  lessonQuizzes: boolean;
}

const NONE: CourseAccess = { proOnly: false, lessonQuizzes: false };

function parseMaterials(metadata: unknown): Record<string, unknown> {
  const raw = (metadata as { materials?: unknown } | null | undefined)?.materials;
  if (typeof raw !== "string" || !raw.trim().startsWith("{")) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function readCourseAccess(metadata: unknown): CourseAccess {
  const access = parseMaterials(metadata).access as Partial<CourseAccess> | undefined;
  if (!access || typeof access !== "object") return NONE;
  return { proOnly: access.proOnly === true, lessonQuizzes: access.lessonQuizzes === true };
}

/**
 * New metadata.materials string with `access` merged in. The adaptivePlan key
 * stays first so courseCreationService keeps the string on copies (it only
 * preserves materials that start with {"adaptive…).
 */
export function materialsWithAccess(metadata: unknown, patch: Partial<CourseAccess>): string {
  const materials = parseMaterials(metadata);
  const next: Record<string, unknown> = { adaptivePlan: materials.adaptivePlan ?? { modules: [] } };
  for (const [k, v] of Object.entries(materials)) if (k !== "adaptivePlan" && k !== "access") next[k] = v;
  next.access = { ...readCourseAccess(metadata), ...patch };
  return JSON.stringify(next);
}

/** First paragraphs of a lesson, shown blurred behind the upgrade card. */
export function lessonTeaser(theory: string, maxChars = 700): string {
  const text = (theory || "").replace(/```[\s\S]*?```/g, "").trim();
  if (text.length <= maxChars) return text;
  const cut = text.lastIndexOf("\n\n", maxChars);
  return text.slice(0, cut > 200 ? cut : maxChars).trim();
}
