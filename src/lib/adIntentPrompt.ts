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
1. ACADEMIC HELP. The Context or the transcript names a study topic or a learning activity. Write an academic-help sentence about that exact topic or activity, using its real words: what the learner wants to understand, practise, revise, choose or get help with. Set "commercial" to false.
2. SHOPPING. No study topic, and the learner's own chat turns clearly show they want to buy or choose a product. Write a shopping-intent sentence about that product. Set "commercial" to true.
3. GENERAL STUDY HELP. Otherwise write a general study-help sentence that would fit any learner: studying better, preparing for exams, remembering material, staying focused, managing study time, understanding hard lessons. Pick a different one of these angles each time. Set "commercial" to false.

Make every sentence read very differently from the last. Vary the FORM: a question (How do I ...? Can you explain ...? What is the best way to ...? Could you list ...?), a request (Help me with ..., Show me ...) or a plain statement. Vary the length from 5 to 16 words, the opening words and the tone. Write the sentence yourself each time; no stock sentence.

VOICE. The sentence is the LEARNER speaking about themselves: I, me, my. Never speak TO the learner: no "What do you want...", "Are you ready...", "Which subjects do you...". The word "you" may only mean the helper being asked, as in "Can you explain ...". Write as a motivated learner would: neutral or positive about themselves, never self-critical (no "bad at", "stupid", "failing", "struggling").

NO INVENTED DETAILS. Use only what the transcript and Context give you. Do not add a grade number, subject, topic, exam name, score, deadline, age, school or product that is not there. If the Context only names a screen (choosing a grade level, entering subjects, a dashboard, setting up a course), talk about that activity in general terms and name no subject.

Always: at most 16 words; natural and casual; no brand names; no quotes; no names of people, schools, emails or other personal details. Never mention a subject, exam, product or need that the transcript and Context do not contain. Never invent shopping interest.`;

/** How many sentences one batch call asks for. */
export const BATCH_SIZE = 12;

/**
 * Appended to SYSTEM_PROMPT for a batch call: same rules, but N sentences in
 * one answer, so the model can see its own list and keep the entries apart
 * (independent single calls kept landing on the same few openings: in a live
 * sample of 92, 59% started with "I need", "Can you" or "I want").
 */
export function buildBatchInstruction(count: number): string {
  return `BATCH MODE. Ignore the JSON shape above. Write ${count} DIFFERENT sentences for the same input and respond ONLY with minified JSON: {"messages":["<string>", ...],"commercial":<boolean>}. Every sentence must follow all the rules above. Within the list: no two sentences may begin with the same two words; mix questions, requests and statements roughly evenly; mix short (5 to 8 words) and long (12 to 16 words); no two sentences may share more than half of their words; each must take a different angle on the same activity or topic.`;
}

/**
 * Sentences from a batch answer that was cut off mid-JSON (the model ran out
 * of output tokens): every COMPLETE quoted string after "messages":[ is kept,
 * the unfinished last one is dropped.
 */
function salvageBatchStrings(raw: string): string[] {
  const start = raw.search(/"messages"\s*:\s*\[/);
  if (start === -1) return [];
  const body = raw.slice(raw.indexOf("[", start) + 1);
  const end = body.indexOf("]");
  const list = end === -1 ? body : body.slice(0, end);
  const found: string[] = [];
  const quoted = /"((?:[^"\\]|\\.)*)"/g;
  let match: RegExpExecArray | null;
  while ((match = quoted.exec(list)) !== null) {
    try {
      found.push(JSON.parse(`"${match[1]}"`) as string);
    } catch {
      // Unparseable escape: skip this one.
    }
  }
  return found;
}

/**
 * Parse a batch answer into sanitized sentences (junk entries dropped). A
 * truncated answer still yields the sentences that were completed: throwing
 * the whole batch away left that input's queue permanently empty (seen live
 * 2026-11-24 on two inputs, which then repeated one sentence).
 */
export function parseBatchMessages(raw: unknown): { messages: string[]; commercial: boolean } {
  if (typeof raw !== "string") return { messages: [], commercial: false };
  let list: unknown[] = [];
  let commercial = false;
  try {
    const parsed = JSON.parse(raw) as { messages?: unknown; commercial?: unknown };
    list = Array.isArray(parsed?.messages) ? parsed.messages : [];
    commercial = parsed?.commercial === true;
  } catch {
    list = salvageBatchStrings(raw);
  }
  const messages = list
    .map((m) => sanitizeModelMessage(m))
    .filter((m): m is string => m !== null);
  return { messages, commercial: messages.length > 0 && commercial };
}

const normalizeSentence = (text: string): string =>
  text.toLowerCase().replace(/[^a-z0-9 ]/g, "").replace(/\s+/g, " ").trim();

const contentWords = (text: string): Set<string> =>
  new Set(normalizeSentence(text).split(" ").filter((w) => w.length > 2));

/** Share of content words two sentences have in common (0 to 1). */
export function wordOverlap(a: string, b: string): number {
  const wa = contentWords(a);
  const wb = contentWords(b);
  let shared = 0;
  wa.forEach((w) => {
    if (wb.has(w)) shared++;
  });
  const union = wa.size + wb.size - shared;
  return union === 0 ? 1 : shared / union;
}

const openingOf = (text: string): string => normalizeSentence(text).split(" ").slice(0, 2).join(" ");

/**
 * True when candidate reads too much like one of others: the same
 * sentence, more than 60% of its words in common, or the same two opening
 * words as one of the lastFew most recent ones.
 */
export function isTooSimilar(candidate: string, others: string[], lastFew = 6): boolean {
  const key = normalizeSentence(candidate);
  const opening = openingOf(candidate);
  const recent = others.slice(-lastFew);
  return (
    others.some((o) => normalizeSentence(o) === key || wordOverlap(o, candidate) > 0.6) ||
    recent.some((o) => openingOf(o) === opening)
  );
}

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
