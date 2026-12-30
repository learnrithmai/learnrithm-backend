/**
 * 10-question practice quizzes for courses with access.lessonQuizzes:
 * one on a single lesson (asked before moving to the next lesson) and a final
 * one across the whole course (asked on the last lesson).
 *
 * Questions are generated from the lesson text itself (documentContent), so
 * they test what the learner just read. They are practice, not a certificate
 * exam, so answers travel with the questions and the client scores them.
 * Results are cached per course + lesson for an hour to save tokens on retakes.
 */
import openaiService from "@/services/openai/openaiService";
import { cleanGeneratedQuestions, dropNearDuplicates } from "@/services/certificate/assessmentService";
import { parseContentSections } from "@/services/course/progressSync";
import logger from "@/utils/chalkLogger";

export const LESSON_QUIZ_COUNT = 10;

export interface LessonQuizQuestion {
  question: string;
  options: string[];
  answer: number;
  explanation: string;
}

export interface LessonQuiz {
  title: string;
  final: boolean;
  questions: LessonQuizQuestion[];
}

export class LessonQuizError extends Error {
  constructor(public code: "LESSON_NOT_FOUND" | "GENERATION_FAILED", message: string) {
    super(message);
  }
}

const cache = new Map<string, { at: number; quiz: LessonQuiz }>();
const TTL_MS = 60 * 60 * 1000;

/** Strip markdown noise so the model reads the lesson, not its formatting. */
export function lessonPlainText(theory: string): string {
  return (theory || "")
    .replace(/```question[\s\S]*?```/g, "")
    .replace(/^#+\s*Check yourself\s*$/gim, "")
    .replace(/[#>*_`|]/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function quizSource(content: string, target: { module: number; lesson: number } | "final") {
  const sections = parseContentSections(content);
  if (target === "final") {
    const lessons = sections.flatMap((s: any) => (s?.subtopics || []).map((l: any) => ({ title: String(l?.title || ""), theory: String(l?.theory || "") })));
    if (!lessons.length) return null;
    // Even share of the budget per lesson so the final quiz covers everything.
    const per = Math.max(400, Math.floor(24000 / lessons.length));
    return {
      title: "Final quiz",
      lessons: lessons.map((l: { title: string }) => l.title),
      text: lessons.map((l: { title: string; theory: string }) => `## ${l.title}\n${lessonPlainText(l.theory).slice(0, per)}`).join("\n\n"),
    };
  }
  const lesson = sections[target.module]?.subtopics?.[target.lesson];
  if (!lesson?.title) return null;
  return {
    title: String(lesson.title),
    lessons: [String(lesson.title)],
    text: lessonPlainText(String(lesson.theory || "")).slice(0, 12000),
  };
}

/** A quiz stored on the lesson itself (subtopic.lessonQuiz), if it is complete. */
export function storedLessonQuiz(content: string, target: { module: number; lesson: number }): LessonQuizQuestion[] | null {
  const lesson = parseContentSections(content)[target.module]?.subtopics?.[target.lesson];
  const saved = lesson?.lessonQuiz;
  if (!Array.isArray(saved)) return null;
  const ok = saved.filter(
    (q: any) =>
      q && typeof q.question === "string" && Array.isArray(q.options) && q.options.length === 4 &&
      Number.isInteger(q.answer) && q.answer >= 0 && q.answer < 4,
  );
  return ok.length >= LESSON_QUIZ_COUNT ? ok.slice(0, LESSON_QUIZ_COUNT) : null;
}

/** Course content with `questions` stored on that lesson (same JSON shape back). */
export function contentWithLessonQuiz(
  content: string,
  target: { module: number; lesson: number },
  questions: LessonQuizQuestion[],
): string | null {
  try {
    const parsed = JSON.parse(content);
    const sections = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.sections) ? parsed.sections : null;
    const lesson = sections?.[target.module]?.subtopics?.[target.lesson];
    if (!lesson || typeof lesson !== "object") return null;
    lesson.lessonQuiz = questions;
    return JSON.stringify(parsed);
  } catch {
    return null;
  }
}

/** Every stored lesson question in the course, grouped per lesson. */
export function storedQuestionBank(content: string): LessonQuizQuestion[][] {
  const groups: LessonQuizQuestion[][] = [];
  parseContentSections(content).forEach((section: any, m: number) =>
    (section?.subtopics || []).forEach((_: unknown, l: number) => {
      const q = storedLessonQuiz(content, { module: m, lesson: l });
      if (q) groups.push(q);
    }),
  );
  return groups;
}

const SOURCE_REF =
  "(?:the (?:text|document|lesson(?: text)?|course(?: context)?|key takeaways|'?check yourself'? section)|step \\d+)";

/** Questions must read on their own: drop "According to the text," etc. and A./B. option prefixes. */
export function standalone(q: LessonQuizQuestion): LessonQuizQuestion {
  let question = q.question
    .replace(new RegExp(`^according to ${SOURCE_REF},?\\s*`, "i"), "")
    .replace(new RegExp(`,?\\s*according to ${SOURCE_REF}`, "ig"), "")
    .replace(/^In Step \d+,\s*/i, "")
    .replace(/ (?:as )?(?:described|mentioned|addressed) in (?:the text|step \d+)/gi, "")
    .replace(/\s+\?/, "?")
    .trim();
  question = question.charAt(0).toUpperCase() + question.slice(1);
  return { ...q, question, options: q.options.map((o) => o.replace(/^[A-D][.)]\s+/, "")) };
}

export async function getLessonQuiz(
  courseId: string,
  courseName: string,
  content: string,
  target: { module: number; lesson: number } | "final",
): Promise<LessonQuiz> {
  const key = `${courseId}:${target === "final" ? "final" : `${target.module}-${target.lesson}`}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.quiz;

  const source = quizSource(content, target);
  if (!source) throw new LessonQuizError("LESSON_NOT_FOUND", "Lesson not found");
  const final = target === "final";
  const topic = final
    ? `${courseName}: a final quiz covering every lesson evenly (${source.lessons.slice(0, 30).join("; ")})`
    : `${courseName}: ${source.title}`;

  let collected: LessonQuizQuestion[] = [];
  for (let attempt = 0; attempt < 2 && collected.length < LESSON_QUIZ_COUNT; attempt++) {
    try {
      const result = await openaiService.generateQuiz({ feature: "lesson_quiz",
        topic,
        numberOfQuestions: LESSON_QUIZ_COUNT + 4,
        difficulty: "easy",
        educationLevel: "university",
        language: "english",
        subtopics: source.lessons.slice(0, 30),
        documentContent: `Only ask about what this lesson text teaches. Ask each question on its own: never refer to "the text", "the document", "the lesson", a section or a step.\n\n${source.text}`,
      });
      const parsed = JSON.parse(result.content) as { questions?: unknown };
      const merged = [...collected, ...cleanGeneratedQuestions(parsed.questions).map(standalone)];
      const unique = new Map(merged.map((q) => [q.question.toLowerCase(), q]));
      collected = dropNearDuplicates(Array.from(unique.values()));
    } catch (error) {
      logger.warn(`[LessonQuiz] generation failed (try ${attempt + 1}): ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (collected.length < LESSON_QUIZ_COUNT) {
    throw new LessonQuizError("GENERATION_FAILED", "Couldn't write the quiz right now. Please try again.");
  }
  const quiz: LessonQuiz = { title: source.title, final, questions: collected.slice(0, LESSON_QUIZ_COUNT) };
  cache.set(key, { at: Date.now(), quiz });
  if (cache.size > 500) cache.delete(cache.keys().next().value as string);
  return quiz;
}
