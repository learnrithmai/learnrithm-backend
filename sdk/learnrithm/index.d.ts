export interface EndUser { id: string; email?: string; name?: string }
export interface ChatMessage { role: 'user' | 'assistant'; content: string }
export interface AskOptions {
  /** The student: any stable id from your app, or { id, email, name }. */
  user: string | EndUser;
  /** What the student is looking at (lesson title, subject…). */
  context?: string;
  /** An id of yours. Kito remembers the conversation, so each call sends only the new message. */
  session?: string;
  /** The student's level or exam, e.g. "JAMB", "WAEC", "Grade 8". */
  level?: string;
  /** Topics the student finds hard. Remembered per student. */
  weakTopics?: string[];
  maxTokens?: number;
}
export interface Usage { prompt_tokens: number; completion_tokens: number; total_tokens: number; estimated: boolean }
export interface AskResult {
  id: string;
  reply: string;
  session_id: string | null;
  suggested_topics: string[];
  weak_topics: string[];
  model: string;
  usage: Usage;
  cost_usd: number;
}
export interface WeakTopic { topic: string; source: 'partner' | 'chat'; added_at: string }
export interface Session { token: string; expires_at: string; expires_in: number; partner_id: string }

/** A short YouTube video that explains an idea. Show it under a wrong answer, or with a lesson. */
export interface Video { id: string; title: string; channel: string; url: string; embed_url: string; thumbnail: string }
export interface Question { id: string; type: 'mcq'; question: string; options: string[]; answer: string; answer_index: number; explanation: string; difficulty: 'easy' | 'medium' | 'hard'; concept: string; video: Video | null }
export interface ConceptMastery {
  concept: string;
  /** Learned, capped until practised on 3 separate days, times what is still remembered. */
  mastery: number;
  learned: number;
  retention: number;
  confidence: number;
  attempts: number;
  accuracy_percent: number;
  spaced_days: number;
  next_review_at: string;
  review_due: boolean;
  trend: 'improving' | 'stable' | 'declining';
  status: 'mastered' | 'learning' | 'struggling';
}
export interface Streak {
  user_id: string;
  current: number;
  longest: number;
  active_today: boolean;
  at_risk: boolean;
  last_active_day: string | null;
  active_days: number;
  timezone: string;
}
export interface StudentNotification {
  id: string;
  type: 'assignment_overdue' | 'assignment_due' | 'streak_at_risk' | 'review_due' | 'struggling' | 'course_ready' | 'course_continue';
  priority: 'high' | 'normal' | 'low';
  title: string;
  body: string;
  data: Record<string, unknown>;
}
export interface CourseSummary {
  course_id: string;
  user_id: string;
  title: string;
  description: string;
  status: 'generating' | 'ready' | 'failed';
  error: { code: string; message: string } | null;
  generation: { lessons_ready: number; lessons_total: number };
  progress: { completed_lessons: number; total_lessons: number; percent: number; next_lesson_id: string | null };
  [key: string]: any;
}
export interface Course extends CourseSummary {
  modules: Array<{
    id: string;
    title: string;
    lessons: Array<{ id: string; title: string; concept: string; ready: boolean; completed: boolean; content: string | null; key_points: string[]; check: { question: string; options: string[]; answer: string; answer_index: number; explanation: string } | null }>;
  }>;
}
export interface Mastery {
  user_id: string;
  summary: Record<string, number | string>;
  next_step: { concept: string; action: string; difficulty: string; reason: string } | null;
  weak_concepts: string[];
  strengths: string[];
  review_due: string[];
  concepts: ConceptMastery[];
}

export type WebhookEvent = 'course.ready' | 'course.failed' | 'assignment.submitted' | 'exam.submitted' | 'streak.milestone' | 'credits.added' | 'credits.low' | 'credits.exhausted';
export declare class LearnrithmError extends Error {
  code: string;
  status: number;
  /** The id of the refused request: find it in errors(), and quote it to support. */
  requestId: string | null;
}
export interface ApiErrorEntry { id: string; at: string; method: string; path: string; status: number; code: string; message: string; user_id: string | null; source: 'api' | 'widget' }

export declare class Learnrithm {
  constructor(apiKey?: string, options?: { baseUrl?: string });
  ask(input: string | ChatMessage[], options: AskOptions): Promise<AskResult>;
  stream(input: string | ChatMessage[], options: AskOptions): AsyncGenerator<string, void, void>;
  createWidgetToken(user: string | EndUser): Promise<Session>;
  /** Older name for createWidgetToken. */
  createSession(user: string | EndUser): Promise<Session>;
  session(id: string): Promise<{ session_id: string; user_id: string; created_at: string; updated_at: string; messages: Array<ChatMessage & { at: string }> }>;
  endSession(id: string): Promise<{ deleted: boolean }>;
  weakTopics(userId: string): Promise<{ user_id: string; weak_topics: WeakTopic[] }>;
  clearWeakTopics(userId: string, topic?: string): Promise<{ user_id: string; weak_topics: WeakTopic[] }>;
  createQuestions(
    source: { text: string; filename?: string } | { file: Uint8Array | Blob; filename: string },
    options: { user: string | EndUser; questions?: number; difficulty?: 'easy' | 'medium' | 'hard' | 'mixed'; level?: string; topic?: string; videos?: boolean },
  ): Promise<{ document_id: string; topic: string; questions: Question[]; [key: string]: unknown }>;
  questions(documentId: string): Promise<{ document_id: string; questions: Question[] }>;
  submitAnswers(user: string | EndUser, answers: Array<{ question_id: string; answer: string | number }>): Promise<any>;
  recordResults(user: string | EndUser, results: Array<{ concept: string; subject?: string; correct?: boolean; score?: number; difficulty?: 'easy' | 'medium' | 'hard'; choices?: number; at?: string }>): Promise<any>;
  mastery(userId: string): Promise<Mastery>;
  insights(): Promise<any>;
  createCourse(user: string | { id: string; name?: string; email?: string }, options: { topic?: string; document_id?: string; text?: string; level?: string; num_modules?: number; lessons_per_module?: number }): Promise<CourseSummary>;
  course(courseId: string): Promise<Course>;
  courses(userId?: string): Promise<{ courses: CourseSummary[] }>;
  completeLesson(courseId: string, lessonId: string, options?: { user?: string; completed?: boolean; answer?: string | number }): Promise<any>;
  deleteCourse(courseId: string): Promise<{ deleted: boolean }>;
  streak(userId: string): Promise<Streak>;
  checkInStreak(userId: string, options?: { timezone?: string }): Promise<Streak>;
  createAssignment(assignment: { title: string; document_id: string; user_ids: string[]; due_at?: string; instructions?: string; num_questions?: number }): Promise<any>;
  assignment(assignmentId: string): Promise<any>;
  assignments(userId?: string): Promise<{ assignments: any[] }>;
  submitAssignment(assignmentId: string, user: string, answers: Array<{ question_id: string; answer: string | number }>): Promise<any>;
  deleteAssignment(assignmentId: string): Promise<{ deleted: boolean }>;
  createFlashcards(user: string | { id: string; name?: string; email?: string }, options: { topic?: string; document_id?: string; text?: string; level?: string; num_cards?: number }): Promise<any>;
  dueFlashcards(userId: string, options?: { deck_id?: string; limit?: number }): Promise<any>;
  reviewFlashcard(cardId: string, rating: 'again' | 'hard' | 'good' | 'easy'): Promise<any>;
  flashcardDeck(deckId: string): Promise<any>;
  flashcardDecks(userId?: string): Promise<{ decks: any[] }>;
  snap(image: Blob | Uint8Array | ArrayBuffer, options: { user: string | { id: string }; note?: string; level?: string; filename?: string }): Promise<{ id: string; question: string; subject: string | null; concept: string | null; steps: string[]; answer: string | null; cost_usd: number; [key: string]: any }>;
  startExam(user: string | { id: string; name?: string; email?: string }, options: { document_ids: string[]; duration_minutes: number; num_questions?: number; exam?: string; pass_percent?: number; title?: string; shuffle?: boolean }): Promise<any>;
  submitExam(examId: string, answers: Array<{ question_id: string; answer: string | number }>): Promise<any>;
  exam(examId: string): Promise<any>;
  exams(userId?: string): Promise<{ exams: any[] }>;
  createStudyPlan(user: string | { id: string; name?: string; email?: string }, options: { exam_date: string; topics?: string[]; document_id?: string; daily_minutes?: number; rest_days?: string[]; timezone?: string; exam?: string; title?: string }): Promise<any>;
  studyPlan(planId: string): Promise<any>;
  studyPlanToday(planId: string): Promise<any>;
  completeStudyTask(planId: string, taskId: string, completed?: boolean): Promise<any>;
  notifications(userId: string): Promise<{ user_id: string; notifications: StudentNotification[] }>;
  notifications(): Promise<{ students_checked: number; students: Array<{ user_id: string; name: string | null; email: string | null; notifications: StudentNotification[] }> }>;
  usage(options?: { days?: number }): Promise<any>;
  logs(options?: { limit?: number; before?: string; user?: string }): Promise<any>;
  webhook(): Promise<{ url: string | null; has_secret: boolean; subscribed_events: WebhookEvent[]; events: Array<{ type: string; description: string; subscribed: boolean }>; deliveries: any[] }>;
  /** Set the address, the events you want ('*' for all), or both. "secret" is returned the first time only. */
  setWebhook(options: { url?: string; events?: WebhookEvent[] | '*' }): Promise<{ url: string; secret: string | null; subscribed_events: WebhookEvent[] }>;
  rotateWebhookSecret(): Promise<{ secret: string }>;
  testWebhook(): Promise<{ delivered: boolean; http_status: number | null; duration_ms: number; error: string | null }>;
  removeWebhook(): Promise<{ removed: boolean }>;
  /** Requests of yours that the API refused, newest first, with a count per error code. */
  errors(options?: { days?: number; limit?: number; before?: string; code?: string }): Promise<{ days: number; errors: ApiErrorEntry[]; by_code: Array<{ code: string; status: number; count: number; last_at: string; message: string }>; next_before: string | null }>;
  users(options?: { limit?: number; offset?: number; sort?: 'recent' | 'cost' | 'messages' }): Promise<any>;
  user(id: string): Promise<any>;
  balance(): Promise<any>;
  addCredits(amountUsd: number): Promise<{ provider: 'paystack' | 'polar'; checkout_url: string; reference: string; amount_usd: number }>;
}
export default Learnrithm;
