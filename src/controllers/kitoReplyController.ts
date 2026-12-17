/**
 * POST /onboarding-chat/reply — Kito's one-line reaction to an onboarding
 * answer. Body: { turns: [{ question, answer }, ...] } (latest last).
 *
 * NEVER hard-fails: any validation/AI problem answers { reply: null } with a
 * 200, and the app shows a fixed friendly line instead. Onboarding must never
 * wait on or break because of this endpoint.
 */
import { Request, Response } from 'express';
import openaiService from '@/services/openai/openaiService';
import { asyncWrapper } from '@/middleware/asyncWrapper';
import {
  KITO_SYSTEM_PROMPT,
  buildKitoPrompt,
  sanitizeKitoReply,
  sanitizeTurns,
} from '@/lib/kitoReplyPrompt';

export const KitoReplyHandler = asyncWrapper(async (req: Request, res: Response) => {
  const turns = sanitizeTurns(req.body?.turns);
  if (turns.length === 0) {
    res.status(200).json({ reply: null });
    return;
  }
  try {
    const result = await openaiService.chatCompletion(
      [
        { role: 'system', content: KITO_SYSTEM_PROMPT },
        { role: 'user', content: buildKitoPrompt(turns) },
      ],
      // Default model (OPENAI_MODEL); the app waits 20s, so give up just before.
      { temperature: 0.8, maxTokens: 80, timeoutMs: 19000 },
    );
    res.status(200).json({ reply: sanitizeKitoReply(result.content) });
  } catch {
    res.status(200).json({ reply: null });
  }
});
