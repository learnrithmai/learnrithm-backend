import { ENV } from "../../validations/envSchema";

// Model-specific token limits to prevent truncation
const MODEL_TOKEN_LIMITS: Record<string, number> = {
  "gpt-4o": 127000,
  "gpt-4o-mini": 127000,
  "gpt-4-turbo": 4096,
  "gpt-3.5-turbo": 4096,
  // gpt-5-nano actually supports 128K completion; 16384 matches the
  // gpt-4o-mini precedent so caller budgets (6000-20000) are honored while a
  // reasoning runaway still can't burn unbounded output tokens.
  "gpt-5-nano": 16384,
  "gpt-5-nano-2025-08-07": 16384, // Specific nano model variant
  // Zhipu GLM (OpenAI-compat endpoint accepts max_completion_tokens — verified
  // live 2026-10-16). Conservative cap matches the gpt-5-nano precedent.
  "glm-4.7": 16384,
  "deepseek": 16384,
  "glm-4.5": 16384,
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
  "gpt-5-nano": 16384,
  "glm-4.7": 16384,
  "deepseek": 16384,
  "glm-4.5": 16384,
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
  model: ENV.OPENAI_MODEL || "gpt-5-nano", // cheapest model if env is missing
  temperature: 0.7,
  maxTokens: ENV.OPENAI_MODEL ? getModelMaxTokens(ENV.OPENAI_MODEL) : 120000, // Model-specific limits
  // gpt-5 models bill REASONING tokens as output tokens; default medium
  // reasoning was ~2.5K output tokens per call when the content is a few
  // hundred. "minimal" cuts nano spend 3-4x. Override with
  // OPENAI_REASONING_EFFORT ("low" | "medium" | "high") if quality dips.
  // Applied ONLY to gpt-5* models (other models reject the parameter).
  reasoningEffort: ENV.OPENAI_REASONING_EFFORT || "minimal",
  // Z.ai GLM thinking switch. "disabled" (default): 9.7s / 533 tokens on a
  // JSS2 word problem vs 24.1s / 1,800 tokens enabled — same final answer.
  glmThinking: ENV.OPENAI_GLM_THINKING || "disabled",
  // Optional generic proxy override. Respan is tracing-only now (see src/config/respan.ts)
  // and must never appear here.
  baseUrl: ENV.OPENAI_BASE_URL || undefined,
};

/**
 * Models that think by default and take a `thinking: {type}` switch on the
 * OpenAI-compatible API: Zhipu GLM and DeepSeek. We send OPENAI_GLM_THINKING
 * (default "disabled") to all of them — same answers, much faster/cheaper.
 */
export const takesThinkingToggle = (model: string): boolean => /^(glm-|deepseek-)/i.test(model || "");
