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

/**
 * Trim messages array to fit within token budget.
 * Preserves most recent messages while staying under budget.
 *
 * @param messages - Array of messages to trim
 * @param maxTokens - Maximum tokens allowed
 * @param preserveFirst - Number of messages to preserve from start (e.g., system messages)
 */
export function trimMessagesToBudget(
  messages: BaseMessage[],
  maxTokens: number,
  preserveFirst: number = 0,
): BaseMessage[] {
  let totalTokens = 0;
  const trimmed: BaseMessage[] = [];

  const toTrim = messages.slice(preserveFirst);
  const preserved = messages.slice(0, preserveFirst);

  for (let i = toTrim.length - 1; i >= 0; i--) {
    const msg = toTrim[i];
    const content =
      typeof msg.content === "string"
        ? msg.content
        : JSON.stringify(msg.content);
    const msgTokens = estimateTokens(content);

    if (totalTokens + msgTokens > maxTokens) break;

    totalTokens += msgTokens;
    trimmed.unshift(msg);
  }

  return [...preserved, ...trimmed];
}

/**
 * Check if conversation needs summarization based on token count.
 */
export function shouldSummarize(
  currentTokens: number,
  threshold: number = 7000,
): boolean {
  return currentTokens > threshold;
}

/**
 * Calculate token usage statistics.
 */
export function getTokenUsageStats(
  messages: Array<BaseMessage | { content: string | unknown }>,
  maxTokens: number,
) {
  const currentTokens = calculateMessageTokens(messages);
  const percentageUsed = (currentTokens / maxTokens) * 100;
  const remaining = Math.max(0, maxTokens - currentTokens);

  return {
    currentTokens,
    maxTokens,
    percentageUsed: Math.round(percentageUsed * 100) / 100,
    remaining,
    needsTrimming: currentTokens > maxTokens,
  };
}

/**
 * Estimate cost in USD for OpenAI API usage.
 */
export function estimateCost(
  tokens: number,
  model: string = "gpt-4o-mini",
): number {
  const pricing: Record<string, number> = {
    "gpt-4o-mini": 0.00015 / 1000,
    "gpt-4o": 0.0015 / 1000,
    "gpt-4-turbo": 0.01 / 1000,
    "gpt-4": 0.03 / 1000,
  };
  return tokens * (pricing[model] || pricing["gpt-4o-mini"]);
}

/**
 * Format token count for display (e.g. "1.5K", "2.1M").
 */
export function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return tokens.toString();
}

/**
 * Calculate percentage of token budget used.
 */
export function calculatePercentageUsed(
  current: number,
  max: number,
): number {
  if (max <= 0) return 100;
  return Math.min(100, Math.round((current / max) * 100));
}
