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
 * ChatOpenAI → RunnableWithMessageHistory → MongoDB (via Prisma)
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

// ─── Constants ───────────────────────────────────────────────

/**
 * Maximum tokens reserved for conversation history.
 * Leaves room for the system prompt (~2K) and completion (~4K).
 * Adjusted per model context window (gpt-4o-mini = 128K).
 */
const DEFAULT_MAX_HISTORY_TOKENS = 100_000;

/** Models whose API forbids setting temperature (defaults to 1). */
const RESTRICTED_TEMP_MODELS = ["o1", "o3", "gpt-5-"];

/** Valid chat modes — guards system-prompt lookup. */
const VALID_MODES = new Set([
  "default",
  "reason",
  "quiz",
  "study",
  "homeworkhelper",
]);

// ─── Types ───────────────────────────────────────────────────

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

// ─── Service ─────────────────────────────────────────────────

export class LangChainChatService {
  private chatModel: ChatOpenAI;
  private promptTemplate: ChatPromptTemplate;
  private maxHistoryTokens: number;

  constructor(config?: { maxHistoryTokens?: number }) {
    const modelName = openaiConfig.model;

    // Build model config — skip temperature for restricted models
    const modelConfig: Record<string, unknown> = {
      modelName,
      openAIApiKey: openaiConfig.apiKey,
      configuration: {
        baseURL: openaiConfig.baseUrl,
      },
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

    // system → history (auto-injected) → human input
    this.promptTemplate = ChatPromptTemplate.fromMessages([
      ["system", "{system_prompt}"],
      new MessagesPlaceholder("chat_history"),
      ["human", "{input}"],
    ]);
  }

  // ── Private helpers ──────────────────────────────────────

  /**
   * Build a chain wrapped with automatic MongoDB-backed message history.
   * `RunnableWithMessageHistory` handles loading + saving messages.
   */
  private async _createRunnableWithHistory(config: LangChainChatConfig) {
    const chain = this.promptTemplate.pipe(this.chatModel);
    const sessionId = `${config.userId}_${config.conversationId}`;

    const runnableWithHistory = new RunnableWithMessageHistory({
      runnable: chain,
      getMessageHistory: async () =>
        createMongoDBHistory({
          sessionId,
          userId: config.userId,
          conversationId: config.conversationId,
          maxTokens: this.maxHistoryTokens,
        }),
      inputMessagesKey: "input",
      historyMessagesKey: "chat_history",
    });

    return { runnable: runnableWithHistory, sessionId };
  }

  /**
   * Resolve system prompt for a given mode string.
   * Falls back to "default" if the mode is unrecognised.
   */
  private _getSystemPromptForMode(mode: string): string {
    const safeMode = VALID_MODES.has(mode) ? mode : "default";
    return openaiService.getSystemPrompt(safeMode);
  }

  // ── Public API ───────────────────────────────────────────

  /**
   * Stream chat response with full conversation history.
   *
   * History is loaded and saved automatically by `RunnableWithMessageHistory`.
   * The caller only supplies the new user message.
   *
   * @yields Response text chunks as they arrive from OpenAI.
   */
  async *streamChat(
    config: LangChainChatConfig,
    userMessage: string,
  ): AsyncGenerator<string, void, unknown> {
    const { runnable, sessionId } =
      await this._createRunnableWithHistory(config);

    const systemPrompt = this._getSystemPromptForMode(config.mode);

    // If source context was provided, prepend it to the user message
    const input = config.sourceContext
      ? `Reference material:\n${config.sourceContext}\n\nUser question: ${userMessage}`
      : userMessage;

    logger.info(
      "LangChain",
      `Streaming session=${sessionId} mode=${config.mode}`,
    );

    try {
      const stream = await runnable.stream(
        { system_prompt: systemPrompt, input },
        { configurable: { sessionId } },
      );

      for await (const chunk of stream) {
        if (!chunk || typeof chunk !== "object") continue;

        const content = (chunk as unknown as Record<string, unknown>).content;

        if (typeof content === "string") {
          yield content;
        } else if (Array.isArray(content)) {
          for (const block of content) {
            if (typeof block === "string") {
              yield block;
            } else if (
              block &&
              typeof block === "object" &&
              (block as Record<string, unknown>).type === "text"
            ) {
              yield (block as Record<string, string>).text;
            }
          }
        }
      }
    } catch (error) {
      logger.error("LangChain", `Streaming error: ${error}`);
      throw error;
    }
  }

  /**
   * Get token usage statistics for a conversation.
   */
  async getTokenUsage(config: LangChainChatConfig) {
    const history = await createMongoDBHistory({
      sessionId: `${config.userId}_${config.conversationId}`,
      userId: config.userId,
      conversationId: config.conversationId,
      maxTokens: this.maxHistoryTokens,
    });

    const messages = await history.getMessages();
    const tokenCount = await history.getTokenCount();

    return {
      currentTokenCount: tokenCount,
      messageCount: messages.length,
      withinBudget: tokenCount <= this.maxHistoryTokens,
    };
  }
}

// ── Singleton ────────────────────────────────────────────────

export const langchainService = new LangChainChatService({
  maxHistoryTokens: DEFAULT_MAX_HISTORY_TOKENS,
});
