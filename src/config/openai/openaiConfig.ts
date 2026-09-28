import { ENV } from "../../validations/envSchema";

// Model-specific token limits to prevent truncation
const MODEL_TOKEN_LIMITS: Record<string, number> = {
  "gpt-4o": 127000,
  "gpt-4o-mini": 127000,
  "gpt-4-turbo": 4096,
  "gpt-3.5-turbo": 4096,
  "gpt-5-nano": 4096, // Small models have lower limits
  "gpt-5-nano-2025-08-07": 4096, // Specific nano model variant
  "o1-mini": 65536,
  "o1": 32768,
};

/**
 * MAX COMPLETION tokens per model — the cap the API enforces on
 * `max_completion_tokens` (NOT the context window). Sending a value above
 * this is an immediate 400 ("max_tokens is too large"), which is what broke
 * /ai/generate-topics (50000 > gpt-4o-mini's 16384).
 */
export const COMPLETION_TOKEN_LIMITS: Record<string, number> = {
  "gpt-4o": 16384,
  "gpt-4o-mini": 16384,
  "gpt-4-turbo": 4096,
  "gpt-3.5-turbo": 4096,
  "gpt-5-nano": 4096,
  "o1-mini": 65536,
  "o1": 32768,
};

export const getCompletionTokenLimit = (model: string): number => {
  for (const [pattern, limit] of Object.entries(COMPLETION_TOKEN_LIMITS)) {
    if (model.includes(pattern)) return limit;
  }
  return 4096; // conservative default for unknown models
};

const getModelMaxTokens = (model: string): number => {
  // Find matching model limit (supports partial model names)
  for (const [modelPattern, limit] of Object.entries(MODEL_TOKEN_LIMITS)) {
    if (model.includes(modelPattern)) {
      return limit;
    }
  }
  // Default to conservative limit if model not found
  return 4096;
};

export const openaiConfig = {
  apiKey: ENV.OPENAI_API_KEY,
  model: ENV.OPENAI_MODEL || "gpt-4o-mini",
  temperature: 0.7,
  maxTokens: ENV.OPENAI_MODEL ? getModelMaxTokens(ENV.OPENAI_MODEL) : 120000, // Model-specific limits
  // Optional generic proxy override. Respan is tracing-only now (see src/config/respan.ts)
  // and must never appear here.
  baseUrl: ENV.OPENAI_BASE_URL || undefined,
};
