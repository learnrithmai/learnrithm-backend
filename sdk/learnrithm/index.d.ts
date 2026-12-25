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

export interface Question { id: string; type: 'mcq'; question: string; options: string[]; answer: string; answer_index: number; explanation: string; difficulty: 'easy' | 'medium' | 'hard'; concept: string }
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
export interface Mastery {
  user_id: string;
  summary: Record<string, number | string>;
  next_step: { concept: string; action: string; difficulty: string; reason: string } | null;
  weak_concepts: string[];
  strengths: string[];
  review_due: string[];
  concepts: ConceptMastery[];
}

export declare class LearnrithmError extends Error {
  code: string;
  status: number;
}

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
    options: { user: string | EndUser; questions?: number; difficulty?: 'easy' | 'medium' | 'hard' | 'mixed'; level?: string; topic?: string },
  ): Promise<{ document_id: string; topic: string; questions: Question[]; [key: string]: unknown }>;
  questions(documentId: string): Promise<{ document_id: string; questions: Question[] }>;
  submitAnswers(user: string | EndUser, answers: Array<{ question_id: string; answer: string | number }>): Promise<any>;
  recordResults(user: string | EndUser, results: Array<{ concept: string; subject?: string; correct?: boolean; score?: number; difficulty?: 'easy' | 'medium' | 'hard'; choices?: number; at?: string }>): Promise<any>;
  mastery(userId: string): Promise<Mastery>;
  insights(): Promise<any>;
  usage(options?: { days?: number }): Promise<any>;
  logs(options?: { limit?: number; before?: string; user?: string }): Promise<any>;
  users(options?: { limit?: number; offset?: number; sort?: 'recent' | 'cost' | 'messages' }): Promise<any>;
  user(id: string): Promise<any>;
  balance(): Promise<any>;
  addCredits(amountUsd: number): Promise<{ provider: 'paystack' | 'polar'; checkout_url: string; reference: string; amount_usd: number }>;
}
export default Learnrithm;
