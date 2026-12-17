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
  buildOpenerPrompt,
  KITO_SYSTEM_PROMPT,
  sanitizeKitoOpener,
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

/** POST /onboarding-chat/opener — a freshly worded opening question. Never hard-fails. */
export const KitoOpenerHandler = asyncWrapper(async (req: Request, res: Response) => {
  try {
    // Optional: { kind: 'redeem' | 'lesson' | 'result' | 'dashboard', topic }.
    const prompt = buildOpenerPrompt(req.body?.kind, req.body?.topic, req.body?.context);
    const result = await openaiService.chatCompletion(
      [
        { role: 'system', content: prompt.system },
        { role: 'user', content: prompt.user },
      ],
      // Warm on purpose: the wording should differ per student.
      { temperature: 1, maxTokens: 60, timeoutMs: 10000 },
    );
    res.status(200).json({ question: sanitizeKitoOpener(result.content) });
  } catch {
    res.status(200).json({ question: null });
  }
});
