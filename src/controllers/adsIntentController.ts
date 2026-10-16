/**
 * Ads Intent Controller
 *
 * POST /ads/intent — turns the tail of an in-app AI chat into a single
 * ad-targeting intent for the Hola (TPC/Prebid) banner (expo ChatAdBanner).
 *
 * The prompt, sanitizers, and dead-category fill guard live in
 * src/lib/adIntentPrompt.ts (pure, no deps) so the live test harness
 * (expo/scripts/test-hola-quiz-chain.mjs) runs the EXACT production pipeline.
 *
 * Token-lean by design: gpt-4o-mini, JSON mode, max_tokens 60, transcript
 * capped at the last 12 messages × 300 chars. The client is expected to cache
 * per conversation state (the expo adIntentService does), so this fires at
 * most once per new message, ~150 tokens/call.
 *
 * NEVER hard-fails: any validation/AI/parse problem degrades to
 * { message: null, commercial: false } with a 200 — the client then falls back
 * to its static force-fill message, so this endpoint must never be the reason
 * a banner disappears or an error surfaces in the app.
 */
import { Request, Response } from "express";
import openaiService from "@/services/openai/openaiService";
import { asyncWrapper } from "@/middleware/asyncWrapper";
import {
  SYSTEM_PROMPT,
  sanitizeMessages,
  sanitizeContext,
  sanitizeModelMessage,
  buildIntentPrompt,
} from "@/lib/adIntentPrompt";

export const AdIntentHandler = asyncWrapper(
  async (req: Request, res: Response) => {
    const messages = sanitizeMessages(req.body?.messages);
    if (messages.length === 0) {
      res.status(200).json({ message: null, commercial: false });
      return;
    }

    const prompt = buildIntentPrompt(messages, sanitizeContext(req.body?.context));

    try {
      const result = await openaiService.chatCompletion(
        [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: prompt },
        ],
        {
          // inherit openaiService default model (OPENAI_MODEL) — a hardcoded
          // model bypasses the provider switch and calls OpenAI directly.
          // Warm (NOT 0) on purpose — the whole point is the model phrasing
          // the message differently on every call.
          temperature: 0.8,
          maxTokens: 60,
          timeoutMs: 4000,
          responseFormat: "json",
        },
      );

      let message: string | null = null;
      let commercial = false;
      try {
        const parsed = JSON.parse(result.content);
        message = sanitizeModelMessage(parsed.message);
        // A nulled message (junk or dead-category drift) never ships with a
        // commercial flag — the null shape stays consistent for the client.
        commercial = message ? parsed.commercial === true : false;
      } catch {
        // Unparseable model output — degrade so the client falls back to its
        // static fill message.
      }
      res.status(200).json({ message, commercial });
    } catch {
      // AI outage / rate limit — degrade, never fail the banner.
      res.status(200).json({ message: null, commercial: false });
    }
  },
);
