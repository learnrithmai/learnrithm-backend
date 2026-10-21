/**
 * Professor Jerry — Adaptive engine types (sub-project 5).
 * The shared contract the planner / validator / generator / orchestrator use.
 */

export type AdaptiveReason =
  | 'PERSISTENT_WEAKNESS'
  | 'RECENT_FAILURE'
  | 'SPACED_REVIEW'
  | 'COURSE_PROGRESS'
  | 'QUIZ_PATTERN'
  | 'EXAM_PREPARATION'
  | 'MASTERY_CHALLENGE'
  | 'REINFORCEMENT'
  | 'DIAGNOSTIC';

export type AssignmentType =
  | 'remediation'
  | 'reinforcement'
  | 'new_material'
  | 'spaced_review'
  | 'quiz_retry'
  | 'course_review'
  | 'concept_check'
  | 'application'
  | 'exam_prep'
  | 'challenge';

export type Difficulty =
  | 'foundation'
  | 'standard'
  | 'intermediate'
  | 'advanced'
  | 'challenge';

export type QuestionType = 'mcq' | 'true_false' | 'numeric' | 'short_answer' | 'essay';

/** The planner's output: what to study next, and why (evidence-grounded). */
export interface AdaptivePlan {
  userId: string;
  conceptId: string;
  subject: string;
  topic: string;
  reason: AdaptiveReason;
  assignmentType: AssignmentType;
  difficulty: Difficulty;
  /** short strategy id, e.g. "persistent-weakness-remediation" */
  strategy: string;
  sourceType: 'mastery' | 'course' | 'quiz_history' | 'diagnostic';
  /** ids that motivated this plan (conceptMastery / quizResult / course ids) */
  sourceIds: string[];
  /** verified facts only — fed to the generator prompt, never invented */
  evidenceSummary: string;
  promptVersion: string;
}

/** A single AI-generated question (pre-persist). */
export interface GeneratedQuestion {
  type: QuestionType;
  prompt: string;
  options?: string[]; // mcq / true_false
  correctAnswer?: string; // objective types → deterministic grading
  acceptableAnswers?: string[]; // numeric / short_answer (normalized forms)
  points: number;
  difficulty: Difficulty;
  explanation?: string;
}

/** A reading passage the assignment's questions refer to ("the text", "the passage"). */
export interface ReadingPassage {
  title: string;
  text: string;
}

/** The AI generator's output: a full question-based assignment. */
export interface GeneratedAdaptiveAssignment {
  title: string;
  description: string;
  learningObjective: string;
  estimatedMinutes: number;
  /** Reading passages referenced by the questions ([] when no question cites a text). */
  passages: ReadingPassage[];
  questions: GeneratedQuestion[];
}
