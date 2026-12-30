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

// Type-only: the runtime import is deferred to LangChainChatService.getChatModel()
// (loading it here would capture an uninstrumented openai client — see the
// comment there).
import type { ChatOpenAI } from "@langchain/openai";
import {
  ChatPromptTemplate,
  MessagesPlaceholder,
} from "@langchain/core/prompts";
import { RunnableWithMessageHistory } from "@langchain/core/runnables";
import { createMongoDBHistory } from "./langchain-memory-service";
import { openaiConfig, takesThinkingToggle } from "../../config/openai/openaiConfig";
import { getRespanLangChainCallbacks } from "../../config/respan";
import openaiService from "../openai/openaiService";
import logger from "../../utils/chalkLogger";
import { recordAiUsage, normalizeUsage, estimateTokens } from "../aiUsage/usageRecorder";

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
  /**
   * Answer language (e.g. "French") — from the stored profile language
   * (Settings → language, BUG A1). When set, the system prompt directs the
   * model to answer in that language.
   */
  language?: string;
}

/**
 * Append the answer-language directive to a base system prompt.
 * Exported for tests; no-op when `language` is unset.
 */
export function withLanguageDirective(
  basePrompt: string,
  language?: string,
): string {
  if (!language || !language.trim()) return basePrompt;
  return `${basePrompt}\n\nIMPORTANT: Always respond in ${language}, regardless of the language the student writes in.`;
}

// ─── Service ─────────────────────────────────────────────────

export class LangChainChatService {
  private chatModel: ChatOpenAI | null = null;
  private modelConfig: Record<string, unknown>;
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
      // Final chunk carries usage_metadata (per-feature AI usage tracking).
      streamUsage: true,
      maxRetries: 2,
    };

    const isRestricted = RESTRICTED_TEMP_MODELS.some((m) =>
      modelName.toLowerCase().includes(m),
    );
    if (!isRestricted) {
      modelConfig.temperature = openaiConfig.temperature;
    }

    // Zhipu GLM thinks by default, which multiplies output tokens on every
    // AI Helper reply. The non-streaming and streaming paths in
    // openaiService already send `thinking` (default "disabled"); this chat
    // path built its model without it, so chat replies still thought.
    if (takesThinkingToggle(modelName)) {
      modelConfig.modelKwargs = { thinking: { type: openaiConfig.glmThinking } };
    }

    this.modelConfig = modelConfig;
    this.maxHistoryTokens =
      config?.maxHistoryTokens ?? DEFAULT_MAX_HISTORY_TOKENS;

    // system → history (auto-injected) → human input
    this.promptTemplate = ChatPromptTemplate.fromMessages([
      ["system", "{system_prompt}"],
      new MessagesPlaceholder("chat_history"),
      ["human", "{input}"],
    ]);
  }

  /**
   * ChatOpenAI is loaded via dynamic import on first use: @langchain/openai's
   * CJS build requires the `openai` package at its own module load, which
   * happens during boot BEFORE Respan tracing initializes — a client class
   * captured that early is never instrumented, so chat calls would silently
   * produce no spans. First use is always post-boot.
   */
  private async getChatModel(): Promise<ChatOpenAI> {
    if (!this.chatModel) {
      const { ChatOpenAI: ChatOpenAIClient } = await import("@langchain/openai");
      this.chatModel = new ChatOpenAIClient(this.modelConfig as never);
    }
    return this.chatModel;
  }

  // ── Private helpers ──────────────────────────────────────

  /**
   * Build a chain wrapped with automatic MongoDB-backed message history.
   * `RunnableWithMessageHistory` handles loading + saving messages.
   */
  private async _createRunnableWithHistory(config: LangChainChatConfig) {
    const chatModel = await this.getChatModel();
    const chain = this.promptTemplate.pipe(chatModel);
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
   * Resolve system prompt for a given mode string, honoring the configured
   * answer language when set.
   * Falls back to "default" if the mode is unrecognised.
   */
  private _getSystemPromptForMode(mode: string, language?: string): string {
    const safeMode = VALID_MODES.has(mode) ? mode : "default";
    return withLanguageDirective(
      openaiService.getSystemPrompt(safeMode),
      language,
    );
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

    const systemPrompt = withSourceContext(
      this._getSystemPromptForMode(config.mode, config.language),
      config.sourceContext,
    );

    // The human input is the learner's own words ONLY: RunnableWithMessageHistory
    // saves `input` verbatim as the stored user message, so the reference
    // material (sent by the web app on every turn) goes in the system prompt.
    // It used to be prepended here, so reopened chats showed the wrapper.
    const input = userMessage;

    logger.info(
      "LangChain",
      `Streaming session=${sessionId} mode=${config.mode}`,
    );

    const startedAt = Date.now();
    let outChars = 0;
    let usageMeta: unknown;
    let ok = false;
    try {
      const stream = await runnable.stream(
        { system_prompt: systemPrompt, input },
        {
          configurable: { sessionId },
          // Respan tracing (empty array when tracing is off — LangChain's
          // nested openai v6 client is invisible to the openai instrumentor,
          // so its runs are traced via this callback handler instead).
          callbacks: getRespanLangChainCallbacks() as never,
        },
      );

      for await (const chunk of stream) {
        if (!chunk || typeof chunk !== "object") continue;

        const content = (chunk as unknown as Record<string, unknown>).content;
        const meta = (chunk as unknown as Record<string, unknown>).usage_metadata;
        if (meta) usageMeta = meta;
        if (typeof content === "string") outChars += content.length;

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
      ok = true;
    } catch (error) {
      logger.error("LangChain", `Streaming error: ${error}`);
      throw error;
    } finally {
      // History tokens are not visible here; the estimate covers the
      // system prompt + new message only when the provider sends no usage.
      recordAiUsage({
        feature: "ai_chat_langchain",
        model: openaiConfig.model,
        usage: normalizeUsage(usageMeta) ?? {
          promptTokens: estimateTokens(systemPrompt) + estimateTokens(input),
          cachedPromptTokens: 0,
          completionTokens: Math.ceil(outChars / 4),
          estimated: true,
        },
        ok,
        latencyMs: Date.now() - startedAt,
      });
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

/**
 * Attach per-turn reference material to the system prompt (not the stored
 * user message).
 */
export function withSourceContext(systemPrompt: string, sourceContext?: string | null): string {
  if (!sourceContext || !sourceContext.trim()) return systemPrompt;
  return `${systemPrompt}\n\nReference material for the user's next question (use it when relevant):\n${sourceContext}`;
}

// ── Singleton ────────────────────────────────────────────────

export const langchainService = new LangChainChatService({
  maxHistoryTokens: DEFAULT_MAX_HISTORY_TOKENS,
});
