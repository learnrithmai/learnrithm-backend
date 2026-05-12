import { ENV } from "../../validations/envSchema";

export const openaiConfig = {
  apiKey: ENV.RESPAN_API_KEY || ENV.OPENAI_API_KEY,
  model: ENV.OPENAI_MODEL || "gpt-4o-mini",
  temperature: 0.7,
  maxTokens: 120000, // Using full 128k model capacity with 8k buffer for prompt
  baseUrl: ENV.OPENAI_BASE_URL || (ENV.RESPAN_API_KEY ? "https://api.respan.ai/api/" : undefined),
};
