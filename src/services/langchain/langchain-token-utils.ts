/**
 * Token Counting and Management Utilities for LangChain
 *
 * Provides helper functions for:
 * - Token estimation (rough approximation: ~4 chars/token)
 * - Message array token counting
 * - Message trimming to fit within token budgets
 * - Summarization triggers
 *
 * @architecture
 * Uses character-based estimation for GPT-4 token approximation.
 * Token counting is approximate but sufficient for budget management.
 */

import { BaseMessage } from "@langchain/core/messages";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface TokenInfo {
  count: number;
  estimated: boolean;
  encoding: string;
}

// ---------------------------------------------------------------------------
// Core utilities
// ---------------------------------------------------------------------------

/**
 * Estimate token count for text.
 * Uses rough estimation: ~4 characters per token (GPT-4 approximation).
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

/**
 * Calculate total tokens for an array of messages.
 */
export function calculateMessageTokens(
  messages: Array<BaseMessage | { content: string | unknown }>,
): number {
  return messages.reduce((total, msg) => {
    const content =
      typeof msg.content === "string"
        ? msg.content
        : JSON.stringify(msg.content);
    return total + estimateTokens(content);
  }, 0);
}