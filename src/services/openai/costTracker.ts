/**
 * AI Cost Tracker Service
 *
 * Logs every OpenAI API call with token usage and estimated cost.
 * Stores records via Prisma AuditLog with action = "ai_usage".
 *
 * Cost estimates are based on OpenAI's published pricing (per 1M tokens):
 *   gpt-4o-mini: $0.15 input / $0.60 output
 *   gpt-4o:      $2.50 input / $10.00 output
 */

import prisma from "../../config/db/prisma";
import logger from "../../utils/chalkLogger";
import type { OpenAIUsage } from "./openaiService";

// ---------------------------------------------------------------------------
// Pricing table (per 1M tokens)
// ---------------------------------------------------------------------------

const PRICING: Record<string, { input: number; output: number }> = {
  "gpt-4o-mini": { input: 0.15, output: 0.6 },
  "gpt-4o": { input: 2.5, output: 10.0 },
  "gpt-4-turbo": { input: 10.0, output: 30.0 },
  "gpt-3.5-turbo": { input: 0.5, output: 1.5 },
};

const DEFAULT_PRICING = { input: 0.15, output: 0.6 }; // fallback

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface CostRecord {
  userId: string;
  endpoint: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  estimatedCost: number;
  durationMs?: number;
}

// ---------------------------------------------------------------------------
// Cost Tracker
// ---------------------------------------------------------------------------

class CostTracker {
  /**
   * Calculate estimated cost from token usage and model.
   */
  estimateCost(model: string, usage: OpenAIUsage): number {
    // Normalize model name for pricing lookup
    const normalizedModel = Object.keys(PRICING).find((key) =>
      model.startsWith(key),
    );
    const pricing = normalizedModel
      ? PRICING[normalizedModel]
      : DEFAULT_PRICING;

    const inputCost = (usage.prompt_tokens / 1_000_000) * pricing.input;
    const outputCost =
      (usage.completion_tokens / 1_000_000) * pricing.output;

    return Math.round((inputCost + outputCost) * 1_000_000) / 1_000_000; // 6 decimal places
  }

  /**
   * Log an AI usage record. Fire-and-forget — never throws.
   */
  async track(params: {
    userId: string;
    endpoint: string;
    model: string;
    usage?: OpenAIUsage;
    durationMs?: number;
    success?: boolean;
    errorMessage?: string;
  }): Promise<void> {
    try {
      const { userId, endpoint, model, usage, durationMs, success = true, errorMessage } =
        params;

      const promptTokens = usage?.prompt_tokens ?? 0;
      const completionTokens = usage?.completion_tokens ?? 0;
      const totalTokens = usage?.total_tokens ?? 0;
      const estimatedCost = usage
        ? this.estimateCost(model, usage)
        : 0;

      await prisma.auditLog.create({
        data: {
          action: "ai_usage",
          entityType: "openai",
          entityId: endpoint,
          userId,
          details: {
            model,
            promptTokens,
            completionTokens,
            totalTokens,
            estimatedCost,
            durationMs,
          },
          success,
          errorMessage,
          createdAt: new Date().toISOString(),
        },
      });

      logger.debug(
        "CostTracker",
        `${endpoint} | ${model} | ${totalTokens} tokens | $${estimatedCost.toFixed(6)} | user:${userId.substring(0, 8)}...`,
      );
    } catch (error) {
      // Never throw — cost tracking failures must not break the AI call
      logger.error(
        "CostTracker",
        `Failed to log AI usage: ${error instanceof Error ? error.message : error}`,
      );
    }
  }
}

export default new CostTracker();
