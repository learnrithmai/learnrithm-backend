/**
 * Jerry's Path — shared type contracts for the whole agent pipeline.
 *
 * Every agentPath module (dossier, planner, executor, comms, scheduler) codes
 * against THESE types only. Plan doc: docs/superpowers/plans/2026-10-10-jerrys-path.md
 *
 * Model rule: ALL AI calls resolve the model from process.env.OPENAI_MODEL.
 * Never hardcode a model name anywhere in this directory.
 */

export type PathStatus = "active" | "paused" | "dismissed";

/** One missed question, exactly as stored by QuizResult.failedConcepts —
 *  the evidence the email quotes ("Question 7: … you answered ₦120…"). */
export interface DossierMissedQuestion {
  question: string;
  userAnswer: string | null;
  correctAnswer: string | null;
  explanation: string | null;
}

/** A quiz the student took since the last run. */
export interface DossierQuizEvent {
  quizId: string;
  courseId: string | null;
  topic: string;
  score: number;
  total: number;
  takenAt: string; // ISO
  missedQuestions: DossierMissedQuestion[];
}

/** Compressed avatar-tutor session (TutorSessionSummary.summary). */
export interface DossierTutorSession {
  courseId: string | null;
  lessonId: string | null;
  summary: string;
  at: string; // ISO
}

/** The current Path course outline (titles only — cheap). */
export interface DossierPathOutline {
  courseId: string;
  title: string;
  /** lessonTitles[i] parallels doneFlags[i] — lets the planner see what the
   *  student already completed (evidence its plan worked) and never re-add
   *  an existing lesson. */
  sections: { title: string; lessonTitles: string[]; doneFlags: boolean[] }[];
}

export interface Dossier {
  /** null when the agent has never run for this student (brand-new student). */
  lastWeekSnapshot: { diagnosis: string; planSummary: string; outcomeNote: string | null } | null;
  student: {
    userId: string;
    name: string;
    email: string;
    country: string | null;
    educationLevel: string | null;
    curriculum: string | null;
  };
  /** Onboarding-created context — present even for brand-new students. */
  interests: string[];
  engagement: { daysActiveLastWeek: number; streakDays: number | null; daysSinceLastActive: number };
  quizEvents: DossierQuizEvent[];
  /** The subject the weekly rebuild is anchored to — planner must cite
   * only evidence from this scope (cross-subject coherence fix). */
  subjectFocus: string;
  /** Precomputed so the planner cannot miss it: score trajectory newest-first
   *  + what the FRESHEST misses actually are. This is the pivot signal —
   *  month-simulation audit showed the model anchors on its prior diagnosis
   *  unless the trend is handed to it as data. */
  trend: string;
  tutorSessions: DossierTutorSession[];
  path: DossierPathOutline | null; // null → the agent must CREATE the Path (first run / new student)
  examDate: string | null;
}

export type PlanAction =
  | { type: "add_lesson"; topic: string; objective: string; difficulty: "easier" | "same" | "harder"; position: "start" | ("after:" & string) }
  | { type: "remove_lesson"; title: string; reason: string }
  | { type: "reorder"; title: string; moveTo: "start" | "end" }
  | { type: "schedule_review"; topic: string; inDays: number }
  | { type: "keep_as_is"; reason: string };

/** The strict JSON the planner model must return — validated before use. */
export interface PathPlan {
  updated_mastery_notes: string;
  diagnosis: string;
  actions: PlanAction[]; // max 6, enforced by validator
  student_message: string; // ≤60 words, enforced by validator
  email_subject: string; // ≤60 chars, name-or-number rule
  confidence: "high" | "medium" | "low";
}

/** Result of executing a plan against the Path course. */
export interface ExecutionResult {
  courseId: string;
  created: boolean; // Path row created this run (brand-new student)
  lessonsAdded: { topic: string; title: string }[];
  lessonsRemoved: string[];
  reordered: string[];
  generationFailures: string[]; // topics that failed judge — logged, not fatal
}

export interface PathRunOutcome {
  userId: string;
  ranAt: string;
  plan: PathPlan;
  execution: ExecutionResult | null; // null in shadow mode (plan logged, not applied)
  delivered: { push: boolean; email: boolean };
}
