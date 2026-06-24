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
  apiKey: ENV.RESPAN_API_KEY || ENV.OPENAI_API_KEY,
  model: ENV.OPENAI_MODEL || "gpt-4o-mini",
  temperature: 0.7,
  maxTokens: ENV.OPENAI_MODEL ? getModelMaxTokens(ENV.OPENAI_MODEL) : 120000, // Model-specific limits
  baseUrl: ENV.OPENAI_BASE_URL || (ENV.RESPAN_API_KEY ? "https://api.respan.ai/api/" : undefined),
};
