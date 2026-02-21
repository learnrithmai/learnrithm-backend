/**
 * LangChain Chat Service with Persistent Memory
 *
 * Provides LangChain-powered chat with MongoDB-backed conversation memory.
 * Uses RunnableWithMessageHistory for automatic history management.
 *
 * Key Features:
 * - Automatic conversation history management via MongoDB
 * - Streaming support for real-time responses (SSE)
 * - Token budget enforcement with automatic trimming
 * - Compatible with existing chat modes (default, study, reason, quiz, homeworkhelper)
 *
 * @architecture
 * ChatOpenAI -> RunnableWithMessageHistory -> MongoDB (via Prisma)
 * History is loaded/saved automatically by the runnable wrapper.
 * Streaming responses are preserved for real-time UX.
 */

import { ChatOpenAI } from "@langchain/openai";
import {
  ChatPromptTemplate,
  MessagesPlaceholder,
} from "@langchain/core/prompts";
import { RunnableWithMessageHistory } from "@langchain/core/runnables";
import { createMongoDBHistory } from "./langchain-memory-service";
import { openaiConfig } from "../../config/openai/openaiConfig";
import openaiService from "../openai/openaiService";
import logger from "../../utils/chalkLogger";

// --- Constants ---

/**
 * Maximum tokens reserved for conversation history.
 * Leaves room for the system prompt (~2K) and completion (~4K).
 * Adjusted per model context window (gpt-4o-mini = 128K).
 */
const DEFAULT_MAX_HISTORY_TOKENS = 100_000;

/** Models whose API forbids setting temperature (defaults to 1). */
const RESTRICTED_TEMP_MODELS = ["o1", "o3", "gpt-5-"];

/** Valid chat modes -- guards system-prompt lookup. */
const VALID_MODES = new Set([
  "default",
  "reason",
  "quiz",
  "study",
  "homeworkhelper",
]);

// --- Types ---

export interface LangChainChatConfig {
  userId: string;
  conversationId: string;
  mode: string;
  model?: string;
  temperature?: number;
  maxTokens?: number;
  /** Extra context (e.g. source material) to prepend to the user message. */
  sourceContext?: string;
}

// --- Service ---

export class LangChainChatService {
  private chatModel: ChatOpenAI;
  private promptTemplate: ChatPromptTemplate;
  private maxHistoryTokens: number;

  constructor(config?: { maxHistoryTokens?: number }) {
    const modelName = openaiConfig.model;

    // Build model config -- skip temperature for restricted models
    const modelConfig: Record<string, unknown> = {
      modelName,
      openAIApiKey: openaiConfig.apiKey,
      streaming: true,
      maxRetries: 2,
    };

    const isRestricted = RESTRICTED_TEMP_MODELS.some((m) =>
      modelName.toLowerCase().includes(m),
    );
    if (!isRestricted) {
      modelConfig.temperature = openaiConfig.temperature;
    }

    this.chatModel = new ChatOpenAI(modelConfig);
    this.maxHistoryTokens =
      config?.maxHistoryTokens ?? DEFAULT_MAX_HISTORY_TOKENS;

    // system -> history (auto-injected) -> human input
    this.promptTemplate = ChatPromptTemplate.fromMessages([
      ["system", "{system_prompt}"],
      new MessagesPlaceholder("chat_history"),
      ["human", "{input}"],
    ]);
  }
}