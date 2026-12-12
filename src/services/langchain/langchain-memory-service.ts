/**
 * MongoDB-based Chat Message History for LangChain
 *
 * Implements BaseChatMessageHistory to provide persistent conversation memory.
 * Messages are stored in the existing MongoDB Message collection via Prisma.
 *
 * Key Features:
 * - Automatic token budget management (configurable, default 100 000 tokens)
 * - Message trimming to prevent token overflow
 * - Compatible with existing Prisma schema (Message + Conversation models)
 * - Cross-conversation context support via userId + conversationId
 *
 * @architecture
 * Uses Prisma ORM with MongoDB connection pooling.
 * Messages are indexed by (conversationId, timestamp) for fast retrieval.
 * Token estimation: ~4 characters per token (GPT-4 encoding approximation).
 */

import {
  BaseChatMessageHistory,
} from "@langchain/core/chat_history";
import {
  BaseMessage,
  HumanMessage,
  AIMessage,
  SystemMessage,
} from "@langchain/core/messages";
import prisma from "../../config/db/prisma";

// ---------------------------------------------------------------------------
// History implementation
// ---------------------------------------------------------------------------

export class MongoDBChatMessageHistory extends BaseChatMessageHistory {
  lc_namespace = ["langchain", "stores", "message"];

  private conversationId: string;
  private userId: string;
  private sessionId: string;
  private maxTokens: number;

  constructor(config: {
    conversationId: string;
    userId: string;
    sessionId?: string;
    maxTokens?: number;
  }) {
    super();
    this.conversationId = config.conversationId;
    this.userId = config.userId;
    this.sessionId =
      config.sessionId || `${config.userId}_${config.conversationId}`;
    this.maxTokens = config.maxTokens || 100_000;
  }

  /**
   * Load all messages for this conversation from MongoDB.
   * Returns LangChain BaseMessage instances ordered by timestamp.
   */
  async getMessages(): Promise<BaseMessage[]> {
    try {
      const messages = await prisma.message.findMany({
        where: { conversationId: this.conversationId },
        orderBy: { timestamp: "asc" },
      });

      return messages.map((msg) => {
        const content = msg.content || "";
        switch (msg.role) {
          case "user":
            return new HumanMessage(content);
          case "assistant":
            return new AIMessage(content);
          case "system":
            return new SystemMessage(content);
          default:
            console.warn(
              `[MongoDBHistory] Unknown role: ${msg.role}, treating as user`,
            );
            return new HumanMessage(content);
        }
      });
    } catch (error) {
      console.error("[MongoDBHistory] Failed to get messages:", error);
      return [];
    }
  }

  /**
   * Persist a message to MongoDB and touch the parent conversation.
   */
  async addMessage(message: BaseMessage): Promise<void> {
    try {
      const role = this._getRoleFromMessage(message);
      const content =
        typeof message.content === "string"
          ? message.content
          : JSON.stringify(message.content);

      await prisma.message.create({
        data: {
          conversationId: this.conversationId,
          role,
          content,
          timestamp: new Date(),
        },
      });

      // Touch conversation's updatedAt
      await prisma.conversation.update({
        where: { id: this.conversationId },
        data: { updatedAt: new Date() },
      });
    } catch (error) {
      console.error("[MongoDBHistory] Failed to add message:", error);
      throw error;
    }
  }

  /**
   * Add a user message (required by BaseChatMessageHistory).
   */
  async addUserMessage(message: string): Promise<void> {
    await this.addMessage(new HumanMessage(message));
  }

  /**
   * Add an AI message (required by BaseChatMessageHistory).
   */
  async addAIMessage(message: string): Promise<void> {
    await this.addMessage(new AIMessage(message));
  }

  /**
   * Clear all messages for this conversation.
   */
  async clear(): Promise<void> {
    try {
      await prisma.message.deleteMany({
        where: { conversationId: this.conversationId },
      });
    } catch (error) {
      console.error("[MongoDBHistory] Failed to clear messages:", error);
      throw error;
    }
  }

  /**
   * Rough token count for this conversation (~4 chars / token).
   */
  async getTokenCount(): Promise<number> {
    try {
      const messages = await this.getMessages();
      const totalChars = messages.reduce((sum, msg) => {
        const content =
          typeof msg.content === "string"
            ? msg.content
            : JSON.stringify(msg.content);
        return sum + content.length;
      }, 0);
      return Math.ceil(totalChars / 4);
    } catch {
      return 0;
    }
  }

  /**
   * Return the most-recent window of messages that fits within
   * `this.maxTokens`.
   */
  async trimToFitBudget(): Promise<BaseMessage[]> {
    try {
      const allMessages = await this.getMessages();
      let totalTokens = 0;
      const trimmed: BaseMessage[] = [];
      const maxMessages = 200;

      for (let i = allMessages.length - 1; i >= 0; i--) {
        const msg = allMessages[i];
        const content =
          typeof msg.content === "string"
            ? msg.content
            : JSON.stringify(msg.content);
        const msgTokens = Math.ceil(content.length / 4);

        if (
          totalTokens + msgTokens > this.maxTokens ||
          trimmed.length >= maxMessages
        )
          break;

        totalTokens += msgTokens;
        trimmed.unshift(msg);
      }

      if (allMessages.length > trimmed.length) {
        console.log(
          `[MongoDBHistory] Trimmed ${allMessages.length} → ${trimmed.length} msgs (${totalTokens} tokens)`,
        );
      }

      return trimmed;
    } catch {
      return this.getMessages();
    }
  }

  // ── helpers ────────────────────────────────────────────────

  private _getRoleFromMessage(message: BaseMessage): string {
    return roleForMessage(message);
  }
}

/**
 * Stored role for a LangChain message. Uses the message TYPE, not instanceof:
 * streamed replies are AIMessageChunk, which is NOT an AIMessage subclass, so
 * the old instanceof check saved every streamed AI answer as role "user"
 * (reopened AI Helper chats rendered the assistant's replies as the user's).
 */
export function roleForMessage(message: BaseMessage): string {
  const type = message._getType();
  if (type === "ai") return "assistant";
  if (type === "system") return "system";
  return "user";
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export interface CreateHistoryParams {
  sessionId: string;
  userId: string;
  conversationId: string;
  maxTokens?: number;
}

export async function createMongoDBHistory(
  params: CreateHistoryParams,
): Promise<MongoDBChatMessageHistory> {
  return new MongoDBChatMessageHistory({
    conversationId: params.conversationId,
    userId: params.userId,
    sessionId: params.sessionId,
    maxTokens: params.maxTokens || 100_000,
  });
}
