import OpenAI from "openai";
import { openaiConfig } from "../../config/openai/openaiConfig";
import logger from "../../utils/chalkLogger";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface OpenAIUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

export interface CompletionResult {
  content: string;
  usage?: OpenAIUsage;
  model: string;
}

export interface StreamCallbacks {
  onToken: (token: string) => void;
  onDone: (fullText: string, usage?: OpenAIUsage) => void;
  onError: (error: Error) => void;
}

// ---------------------------------------------------------------------------
// System Prompts (ported from Frontend openAI-service.ts)
// ---------------------------------------------------------------------------


class OpenAIService {
  private openai: OpenAI;
  private model: string;
  constructor() {
    this.openai = new OpenAI({ apiKey: openaiConfig.apiKey });
    this.model = openaiConfig.model;
  }
}

export default new OpenAIService();