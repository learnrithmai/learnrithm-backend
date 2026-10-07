/**
 * Ad-intent prompt pipeline — the pure half of POST /ads/intent.
 *
 * Everything here is dependency-free so it can be imported by BOTH the
 * controller (production) and the live test harness
 * (expo/scripts/test-hola-quiz-chain.mjs), guaranteeing the harness always
 * runs the exact prompt, sanitizers, and fill-guard that production runs —
 * the test can never drift from the app.
 */

export const MAX_MESSAGES = 12;
export const MAX_CONTENT_CHARS = 300;
/** Hard cap on the AI-generated ad message embedded in the ad page. */
export const MAX_MESSAGE_CHARS = 140;
/** Optional client screen hint ("user is picking their grade level…"). */
export const MAX_CONTEXT_CHARS = 120;

// Fill-rate contract (measured live 2026-10): bids only exist for a small set
// of categories — "biology textbooks" auctioned 0 bids — so the model is
// pinned to the verified categories no matter what the chat or Context says.
// The Context line varies the SCENE and wording only; it must never drive the
// product category (a "biology course" screen must still produce a backpack/
// sneakers sentence, not a biology-textbook one).
export const SYSTEM_PROMPT = `You write a one-sentence ad-targeting message for an ad engine, based on a chat transcript. Respond ONLY with minified JSON: {"message":"<string>","commercial":<boolean>}. "message" is a natural, casual shopping-intent sentence (max 12 words, no brand names, no quotes) and must be worded differently every time — rotate phrasings like "I'm looking for...", "Any good ... you'd recommend?", "I'm shopping for...", "Where can I find...", "I need...". A "Context:" line, when present, describes which app screen the user is on — use it only to vary the scene and wording, NEVER to pick the product category. The product in "message" must ALWAYS come from these categories: shoes/sneakers, clothes, school supplies, stationery, backpacks, calculators, electronics. Never write about school subjects, courses, textbooks, tutoring, or test prep — those have no ad campaigns. "commercial" is true when the chat or Context plausibly connects to shopping for those categories; otherwise false. When commercial is false, "message" is still a shopping-intent sentence about new shoes or sneakers (any wording, rotate it).`;

export type IntentMessage = { role: "user" | "assistant"; content: string };

/** Keep only user/assistant turns, the last MAX_MESSAGES of them, content truncated. */
export function sanitizeMessages(raw: unknown): IntentMessage[] {
  if (!Array.isArray(raw)) return [];
  return (raw as { role: unknown; content: unknown }[])
    .filter(
      (m) =>
        !!m &&
        typeof m.content === "string" &&
        (m.role === "user" || m.role === "assistant"),
    )
    .slice(-MAX_MESSAGES)
    .map((m) => ({
      role: m.role as "user" | "assistant",
      content: (m.content as string).slice(0, MAX_CONTENT_CHARS),
    }));
}

/** Client screen hint → one capped line, or null when absent/junk. */
export function sanitizeContext(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const flattened = raw.replace(/[\r\n]+/g, " ").trim();
  return flattened ? flattened.slice(0, MAX_CONTEXT_CHARS) : null;
}

/**
 * The exact user prompt sent to the model: flattened transcript plus, when a
 * screen context survived sanitization, the "Context:" line.
 */
export function buildIntentPrompt(
  messages: IntentMessage[],
  context: string | null,
): string {
  const transcript = messages.map((m) => `${m.role}: ${m.content}`).join("\n");
  return context
    ? `${transcript}\nContext: the user is currently on: ${context}`
    : transcript;
}

/**
 * Dead-category guard, second line of defense behind the system prompt.
 * Despite the pinned-category instruction, the model occasionally drifts
 * toward education terms ("biology textbook", "tutor") — and those auctioned
 * 0 bids live. A drift message routes to null → the client falls back to the
 * static force-fill sentence (verified-filling), so a drift costs nothing.
 * Kept tight on unambiguous dead terms — "course"/"class" are too common in
 * legitimate safe-category sentences ("calculator case for my class").
 */
export const DEAD_CATEGORY_RE = /\b(textbooks?|tutor(s|ing)?|test prep|homework help|syllabus)\b/i;

export function isFillSafe(message: string): boolean {
  return !DEAD_CATEGORY_RE.test(message);
}

/**
 * Model-generated ad message → safe one-liner, or null when unusable (junk
 * type, empty after trim, dead-category drift). Length-capped and flattened
 * to a single line so it is always safe to embed in the ad page's JSON payload.
 */
export function sanitizeModelMessage(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const flattened = raw.replace(/[\r\n]+/g, " ").trim();
  if (!flattened) return null;
  if (!isFillSafe(flattened)) return null;
  return flattened.slice(0, MAX_MESSAGE_CHARS);
}
