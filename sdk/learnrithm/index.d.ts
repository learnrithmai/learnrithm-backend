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
  usage(options?: { days?: number }): Promise<any>;
  logs(options?: { limit?: number; before?: string; user?: string }): Promise<any>;
  users(options?: { limit?: number; offset?: number; sort?: 'recent' | 'cost' | 'messages' }): Promise<any>;
  user(id: string): Promise<any>;
  balance(): Promise<any>;
  addCredits(amountUsd: number): Promise<{ provider: 'paystack' | 'polar'; checkout_url: string; reference: string; amount_usd: number }>;
}
export default Learnrithm;
