export interface EndUser { id: string; email?: string; name?: string }
export interface ChatMessage { role: 'user' | 'assistant'; content: string }
export interface AskOptions {
  /** The student: any stable id from your app, or { id, email, name }. */
  user: string | EndUser;
  /** What the student is looking at (lesson title, subject…). */
  context?: string;
  maxTokens?: number;
}
export interface Usage { prompt_tokens: number; completion_tokens: number; total_tokens: number; estimated: boolean }
export interface AskResult { id: string; reply: string; model: string; usage: Usage; cost_usd: number }
export interface Session { token: string; expires_at: string; expires_in: number; partner_id: string }

export declare class LearnrithmError extends Error {
  code: string;
  status: number;
}

export declare class Learnrithm {
  constructor(apiKey?: string, options?: { baseUrl?: string });
  ask(input: string | ChatMessage[], options: AskOptions): Promise<AskResult>;
  stream(input: string | ChatMessage[], options: AskOptions): AsyncGenerator<string, void, void>;
  createSession(user: string | EndUser): Promise<Session>;
  usage(options?: { days?: number }): Promise<any>;
  logs(options?: { limit?: number; before?: string; user?: string }): Promise<any>;
  users(options?: { limit?: number; offset?: number; sort?: 'recent' | 'cost' | 'messages' }): Promise<any>;
  user(id: string): Promise<any>;
  balance(): Promise<any>;
  addCredits(amountUsd: number): Promise<{ provider: 'paystack' | 'polar'; checkout_url: string; reference: string; amount_usd: number }>;
}
export default Learnrithm;
