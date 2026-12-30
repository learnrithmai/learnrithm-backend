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
 * Most requests carry no per-user text (a placeholder turn plus the screen),
 * so their sentences are written ahead of time in batches and handed out
 * from a queue with no model call on the request path (services/adIntentPool).
 * A real conversation is answered with one small model call. Transcript
 * capped at the last 12 messages × 300 chars.
 *
 * NEVER hard-fails: any validation/AI/parse problem degrades to
 * { message: null, commercial: false } with a 200 — the client then falls back
 * to its static force-fill message, so this endpoint must never be the reason
 * a banner disappears or an error surfaces in the app.
 */
import { Request, Response } from 'express';
import openaiService from '@/services/openai/openaiService';
import { asyncWrapper } from '@/middleware/asyncWrapper';
import logger from '@/utils/chalkLogger';
import {
  SYSTEM_PROMPT,
  MAX_CONTENT_CHARS,
  sanitizeMessages,
  sanitizeContext,
  sanitizeModelMessage,
  buildIntentPrompt,
  buildBatchInstruction,
  parseBatchMessages,
  type IntentMessage,
} from '@/lib/adIntentPrompt';
import {
  takeIntent,
  prewarmIntents,
  setRefillFailureListener,
  type IntentGenerators,
  type IntentResult,
} from '@/services/adIntentPool';

const NO_MESSAGE: IntentResult = { message: null, commercial: false };

/** One sentence, on the request path. Never throws. */
async function generateSingle(prompt: string): Promise<IntentResult> {
  try {
    const result = await openaiService.chatCompletion(
      [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: prompt },
      ],
      { feature: "ads_intent",
        // inherit openaiService default model (OPENAI_MODEL) — a hardcoded
        // model bypasses the provider switch and calls OpenAI directly.
        // Warm (NOT 0) on purpose — the whole point is the model phrasing
        // the message differently on every call.
        temperature: 0.8,
        maxTokens: 60,
        // The app waits 10s for this endpoint (it waited 2.5s before app
        // update 2026-11-24). A real conversation is answered here with one
        // model call, which has taken up to ~9s.
        timeoutMs: 9000,
        responseFormat: 'json',
      }
    );
    const parsed = JSON.parse(result.content);
    const message = sanitizeModelMessage(parsed.message);
    // A nulled message (junk) never ships with a commercial flag — the null
    // shape stays consistent for the client.
    return { message, commercial: message ? parsed.commercial === true : false };
  } catch {
    // AI outage / rate limit / unparseable output — degrade, never fail.
    return NO_MESSAGE;
  }
}

/** A batch of sentences, off the request path (see adIntentPool). */
async function generateBatch(prompt: string, count: number) {
  let result: { content: string };
  try {
    result = await openaiService.chatCompletion(
      [
        { role: 'system', content: `${SYSTEM_PROMPT}\n\n${buildBatchInstruction(count)}` },
        { role: 'user', content: prompt },
      ],
      { feature: "ads_intent",
        temperature: 1,
        // ~30 tokens a sentence plus the JSON wrapper, with wide headroom: on
        // reasoning models the hidden reasoning tokens come out of this same
        // budget, and a tight cap cut the JSON off mid-list.
        maxTokens: count * 60 + 1200,
        // Background call: nobody is waiting on it, so give the model room.
        timeoutMs: 30000,
        responseFormat: 'json',
      }
    );
  } catch (error) {
    logger.warn(
      'AdIntentPool',
      `batch call failed: ${error instanceof Error ? error.message : String(error)}`
    );
    throw error;
  }
  const parsed = parseBatchMessages(result.content);
  if (parsed.messages.length === 0) {
    logger.warn(
      'AdIntentPool',
      `batch answer had no usable sentences: ${String(result.content).slice(0, 200)}`
    );
  }
  return parsed;
}

const generators: IntentGenerators = { single: generateSingle, batch: generateBatch };

setRefillFailureListener(key => {
  logger.warn(
    'AdIntentPool',
    `refill added nothing for: ${key.slice(0, 160).replace(/\n/g, ' | ')}`
  );
});

/**
 * Inputs with no per-user text: one short placeholder turn (the app sends
 * "Learnrithm study app" and the like) plus an optional screen hint. Their
 * answer depends on that input alone, so it can be written ahead of time.
 * A real conversation is different for everyone and is answered directly.
 */
const POOLABLE_MAX_CHARS = 80;
function isPoolable(messages: IntentMessage[]): boolean {
  return messages.length === 1 && messages[0].content.length <= POOLABLE_MAX_CHARS;
}

/**
 * The screens the mobile app is known to ask from, as (placeholder, context)
 * pairs, exactly as it sends them. Their queues are filled on the first
 * request after boot so even the first learner on each screen is answered
 * from the queue. Screens whose context carries a topic (quiz, lesson) fill
 * on first use.
 */
const KNOWN_INPUTS: [string, string | null][] = [
  ['Learnrithm study app', null],
  ['Learnrithm study app', 'user is picking their grade level during onboarding'],
  ['Learnrithm study app', 'user is picking their study level during onboarding'],
  ['Learnrithm study app', 'user is entering the subjects they want to learn'],
  ['Learnrithm study app', 'user is describing their study struggles'],
  ['Learnrithm study app', 'user is watching the app demo during onboarding'],
  ['Learnrithm study app', 'user is setting up a new course'],
  ['Learnrithm study app', 'user just created their course'],
  ['Learnrithm study app', 'user is answering quiz questions'],
  ['Learnrithm study app', 'user just finished a quiz'],
  ['Learnrithm study app', 'user is reading a lesson'],
  ['Learnrithm welcome screen', null],
  ['Learnrithm dashboard', 'user is on their learning dashboard'],
  ['user is chatting with the AI helper', 'user is chatting with the AI helper'],
];

let prewarmed = false;
function prewarmOnce() {
  if (prewarmed) return;
  prewarmed = true;
  void prewarmIntents(
    KNOWN_INPUTS.map(([content, context]) =>
      buildIntentPrompt([{ role: 'user', content: content.slice(0, MAX_CONTENT_CHARS) }], context)
    ),
    generators
  );
}

export const AdIntentHandler = asyncWrapper(async (req: Request, res: Response) => {
  const messages = sanitizeMessages(req.body?.messages);
  if (messages.length === 0) {
    res.status(200).json(NO_MESSAGE);
    return;
  }

  prewarmOnce();

  const prompt = buildIntentPrompt(messages, sanitizeContext(req.body?.context));
  try {
    const result = isPoolable(messages)
      ? await takeIntent(prompt, generators)
      : await generateSingle(prompt);
    res.status(200).json(result);
  } catch {
    res.status(200).json(NO_MESSAGE);
  }
});
