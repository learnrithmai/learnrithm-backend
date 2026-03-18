import { ENV } from "../../validations/envSchema";

export const openaiConfig = {
  apiKey: ENV.RESPAN_API_KEY || ENV.OPENAI_API_KEY,
  model: ENV.OPENAI_MODEL || "gpt-4o-mini",
  temperature: 0.7,
  maxTokens: 4096,
  baseUrl: "https://api.respan.ai/api/",
};
