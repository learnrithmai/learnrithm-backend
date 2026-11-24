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

// What the message is built from (changed 2026-11-24):
//
// Until now the model was pinned to shopping categories whatever the learner
// was doing, because education topics auctioned 0 bids in 2026-10. Two things
// changed: Hola's bundle now drops the fixed shopping turn the apps were
// sending (its partners read it as test traffic), and real study context
// started drawing bids (live on the web app 2026-11-23: quiz/chat/course
// topics won at $7-$13.50 CPM).
//
// So the message now says what the learner is REALLY doing: an academic-help
// sentence about the topic or activity in the transcript or the Context line.
// A shopping sentence is written only when the learner's own chat turns show
// a real wish to buy something. Nothing is invented in either case.
//
// NOTE for the expo harness (scripts/test-hola-quiz-chain.mjs): it extracts
// this template literal with a regex, so it must not contain a backtick.
export const SYSTEM_PROMPT = `You write ONE short first-person sentence for an ad engine that says what a learner in a study app is doing or needs right now. Respond ONLY with minified JSON: {"message":"<string>","commercial":<boolean>}.

You get a chat transcript and sometimes a "Context:" line naming the app screen (it may name a quiz, lesson or course topic). The transcript is sometimes only a placeholder such as "Learnrithm study app", "Learnrithm welcome screen" or "user is chatting with the AI helper": a placeholder is not a topic.

Pick the FIRST rule that applies:
1. ACADEMIC HELP. The Context or the transcript names a study topic or a learning activity. Write an academic-help sentence about that exact topic or activity, using its real words, e.g. "I need help understanding supply and demand", "Can someone explain how photosynthesis works?", "I am revising basic algebra for a quiz", "I am choosing my grade level to set up my study plan", "I want to get better at the subjects I struggle with". Set "commercial" to false.
2. SHOPPING. No study topic, and the learner's own chat turns clearly show they want to buy or choose a product. Write a shopping-intent sentence about that product. Set "commercial" to true.
3. GENERAL STUDY HELP. Otherwise write a general study-help sentence that fits any learner, e.g. "I am looking for a better way to study for my exams", "How can I prepare for my exams more effectively?", "What is the best way to remember what I study?". Set "commercial" to false.

Make every sentence read very differently from the last. Vary the FORM: a question (How do I ...? Can you explain ...? What is the best way to ...? Could you list ...?), a request (Help me with ..., Show me ...) or a plain statement. Vary the length from 5 to 16 words, the opening words and the tone. Never reuse the example sentences above word for word.

Always: at most 16 words; natural and casual; no brand names; no quotes; no names of people, schools, emails or other personal details. Never mention a subject, exam, product or need that the transcript and Context do not contain. Never invent shopping interest.`;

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
 * Formerly the "dead-category" guard: it nulled any message that mentioned
 * textbooks, tutoring, test prep or homework help, because those drew no
 * bids, and the client then fell back to its static shopping sentence. Study
 * help is now exactly what the message should say, so nothing is blocked.
 * The export (and its one-line regex literal shape) stays because the expo
 * harness extracts it by regex; the pattern matches nothing.
 */
export const DEAD_CATEGORY_RE = /(?!)/i;

export function isFillSafe(message: string): boolean {
  return !DEAD_CATEGORY_RE.test(message);
}

/**
 * Model-generated ad message → safe one-liner, or null when unusable (junk
 * type, empty after trim). Length-capped and flattened
 * to a single line so it is always safe to embed in the ad page's JSON payload.
 */
export function sanitizeModelMessage(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const flattened = raw.replace(/[\r\n]+/g, " ").trim();
  if (!flattened) return null;
  if (!isFillSafe(flattened)) return null;
  return flattened.slice(0, MAX_MESSAGE_CHARS);
}
