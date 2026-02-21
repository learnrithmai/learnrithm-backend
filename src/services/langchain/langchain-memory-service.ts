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
}