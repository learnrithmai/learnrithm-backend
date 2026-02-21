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