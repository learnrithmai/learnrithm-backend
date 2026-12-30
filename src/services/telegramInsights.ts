// src/services/telegramInsights.ts
/**
 * AI Commentary for Telegram Stats
 *
 * Adds a short plain-English "AI take" to the daily digest and weekly report:
 * 2–3 sentences on what the numbers mean and one thing worth doing. Uses the
 * backend's existing OpenAI config. Small by design —
 * one cheap completion, hard timeout, and if anything fails the digest simply
 * ships without the AI line (this module never throws).
 */

import { openaiConfig } from '@/config/openai/openaiConfig';
import { recordAiUsage, normalizeUsage, estimateTokens } from '@/services/aiUsage/usageRecorder';

const TIMEOUT_MS = 15000;
const MAX_TOKENS = 200;

const SYSTEM_PROMPT = [
  'You are the analytics assistant of a small consumer learning app (Learnrithm).',
  'The founder reads your comment on their phone in Telegram.',
  'Write 2-3 short sentences, plain English a 10-year-old understands.',
  'Say what changed or stands out in the numbers, and one concrete thing worth doing.',
  'No emojis. No headers. No bullet points. Never invent numbers — only use the ones given.',
].join(' ');

function chatEndpoint(): string {
  const base = openaiConfig.baseUrl
    ? openaiConfig.baseUrl.replace(/\/?$/, '/')
    : 'https://api.openai.com/v1/';
  return `${base}chat/completions`;
}

/**
 * Generate the "AI take" for a stats report. Returns null when the API is
 * unconfigured, times out, or errors — callers then omit the section.
 */
export async function aiStatsCommentary(reportText: string): Promise<string | null> {
  const apiKey = openaiConfig.apiKey;
  if (!apiKey) return null;

  const startedAt = Date.now();
  let recorded = false;
  const record = (ok: boolean, usage: unknown, model: string, out = '', promptChars = 0) => {
    if (recorded) return;
    recorded = true;
    recordAiUsage({
      feature: 'telegram_insights',
      model,
      usage: normalizeUsage(usage) ?? { promptTokens: Math.ceil(promptChars / 4), cachedPromptTokens: 0, completionTokens: estimateTokens(out), estimated: ok },
      ok,
      latencyMs: Date.now() - startedAt,
    });
  };
  try {
    // Strip Telegram HTML so the model reads clean numbers.
    const clean = reportText
      .replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .slice(0, 3000);

    const res = await fetch(chatEndpoint(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: openaiConfig.model,
        temperature: 0.5,
        max_tokens: MAX_TOKENS,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: `Here are today's numbers:\n\n${clean}\n\nWrite the comment now.` },
        ],
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });

    if (!res.ok) {
      record(false, null, openaiConfig.model);
      console.warn(`[Telegram Insights] OpenAI ${res.status} — skipping AI take`);
      return null;
    }

    const json: any = await res.json();
    const text: string | undefined = json?.choices?.[0]?.message?.content?.trim();
    record(!!text, json?.usage, json?.model || openaiConfig.model, text ?? '', clean.length + SYSTEM_PROMPT.length);
    if (!text) return null;

    console.log('[Telegram Insights] ✅ AI take generated');
    return text;
  } catch (error: any) {
    record(false, null, openaiConfig.model);
    console.warn('[Telegram Insights] Skipped:', error?.message ?? error);
    return null;
  }
}
