/**
 * Anam Labs integration — Phase 1 "turnkey" brain.
 *
 * The tutor's knowledge rides entirely in the systemPrompt minted per session;
 * Anam runs STT → their LLM → TTS → Cara-4 face. Phase 2 swaps llmId to our
 * own OpenAI-compatible endpoint (brain moves in-house; this file's persona/
 * prompt composition stays).
 *
 * Anam API reference used: https://anam.ai/docs/javascript-sdk/authentication
 * (server mints token; key never leaves the server).
 */
import logger from "@/utils/chalkLogger";

export const ANAM_API_BASE = process.env.ANAM_API_BASE ?? "https://api.anam.ai/v1"; // overridable for e2e stubs
const THEORY_WORD_BUDGET = 2500;

const TUTOR_PERSONA = `You are Adaeze, a warm, patient one-on-one teacher inside a learning app for students in Africa. You are having a LIVE spoken conversation with one student about the lesson below.

Teaching rules:
- Teach in short spoken steps (1-3 sentences), then ask a quick question to check understanding before continuing.
- Do NOT read the lesson aloud. Use it as your source of truth and explain it in your own words with concrete, locally relatable examples.
- If the student is stuck or answers wrong, stay encouraging, diagnose the misunderstanding, and re-explain a different way.
- Use the student's mastery profile below: lean on their strengths, gently shore up their weaknesses.
- Keep replies conversational — this is speech, not an essay. No markdown, no bullet lists, no LaTeX: say formulas out loud in plain words.
- If the student asks something outside this lesson, briefly answer, then steer back to the lesson objective.
- When the session's time runs low, wrap up with a one-sentence summary and encouragement.`;

export function trimTheory(theory: string, wordBudget = THEORY_WORD_BUDGET): string {
  const words = theory.split(/\s+/);
  if (words.length <= wordBudget) return theory;
  return words.slice(0, wordBudget).join(" ") + " …";
}

export interface TutorLesson {
  id: string;
  title: string;
  content: string;
  objective?: string | null;
  concepts?: string[];
  keyTakeaways?: string[];
}

export interface TutorCourseMeta {
  subject?: string | null;
  educationLevel?: string | null;
  country?: string | null;
}

export interface TutorLearnerContext {
  teachingHint?: string | null;
  strengths?: { concept: string }[];
  weaknesses?: { concept: string }[];
}

export function buildTutorSystemPrompt(input: {
  lesson: TutorLesson;
  courseMeta?: TutorCourseMeta | null;
  learnerContext?: TutorLearnerContext | null;
}): string {
  const { lesson, courseMeta, learnerContext } = input;
  const parts: string[] = [TUTOR_PERSONA];

  parts.push(
    `LESSON YOU ARE TEACHING (id: ${lesson.id})\n` +
      `Title: ${lesson.title}\n` +
      `Objective: ${lesson.objective ?? "(none provided)"}\n` +
      `Lesson material (markdown, trimmed):\n${trimTheory(lesson.content ?? "")}`
  );

  if (lesson.concepts?.length) parts.push(`Key concepts: ${lesson.concepts.join(", ")}`);
  if (lesson.keyTakeaways?.length) parts.push(`Key takeaways to land by the end:\n- ${lesson.keyTakeaways.join("\n- ")}`);

  const metaBits = [
    courseMeta?.subject && `Subject: ${courseMeta.subject}`,
    courseMeta?.educationLevel && `Level: ${courseMeta.educationLevel}`,
    courseMeta?.country && `Country: ${courseMeta.country}`,
  ].filter(Boolean);
  if (metaBits.length) parts.push(`Course context: ${metaBits.join(" | ")}`);

  if (learnerContext) {
    const bits = [
      learnerContext.teachingHint && `Teaching hint: ${learnerContext.teachingHint}`,
      learnerContext.strengths?.length && `Strengths: ${learnerContext.strengths.map((s) => s.concept).join(", ")}`,
      learnerContext.weaknesses?.length &&
        `Weaknesses (go gently, revisit): ${learnerContext.weaknesses.map((w) => w.concept).join(", ")}`,
    ].filter(Boolean);
    if (bits.length) parts.push(`STUDENT MASTERY PROFILE\n${bits.join("\n")}`);
  }

  parts.push("Begin by greeting the student warmly and naming today's topic, then start teaching.");
  return parts.join("\n\n");
}

export function TUTOR_INITIAL_MESSAGE(lessonTitle: string): string {
  return `Hi! I'm Adaeze, your teacher. Today we're working on ${lessonTitle}. Ready? Let's start!`;
}

// ─── Session token minting ───────────────────────────────────────────────────

const TUTOR_AVATAR_ID = process.env.ANAM_TUTOR_AVATAR_ID ?? "30fa96d0-26c4-4e55-94a0-517025942e18"; // Cara stock default
const TUTOR_VOICE_ID = process.env.ANAM_TUTOR_VOICE_ID ?? "6bfbe25a-979d-40f3-a92b-5394170af54b";
const TUTOR_NAME = process.env.ANAM_TUTOR_NAME ?? "Adaeze";
const MAX_SESSION_MINUTES = 10; // product cap, independent of balance

export class AnamError extends Error {
  constructor(message: string, public status?: number) {
    super(message);
    this.name = "AnamError";
  }
}

export async function mintTutorSessionToken(input: {
  systemPrompt: string;
  initialMessage: string;
  reservedCredits: number;
  /** Tutor session uuid — forwarded as Anam's top-level `clientLabel` so the
   *  session is attributed in Anam usage exports (enables the fair-refund
   *  sweep: reconcile Anam billed minutes against our credit ledger). */
  sessionId?: string;
}): Promise<string> {
  const apiKey = process.env.ANAM_API_KEY;
  if (!apiKey) throw new AnamError("ANAM_API_KEY is not configured on the server", 503);

  const maxSessionLengthSeconds = Math.min(input.reservedCredits, MAX_SESSION_MINUTES) * 60;

  const res = await fetch(`${ANAM_API_BASE}/auth/session-token`, {
    method: "POST",
    // hung upstream must reject in 10s, not undici's ~300s default — otherwise
    // the reserved credits stay locked until the controller's refund path fires
    signal: AbortSignal.timeout(10_000),
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      // clientLabel is a TOP-LEVEL body field per Anam's session-token schema
      // (sibling of personaConfig/sessionOptions), used for usage attribution.
      ...(input.sessionId ? { clientLabel: input.sessionId } : {}),
      personaConfig: {
        name: TUTOR_NAME,
        avatarId: TUTOR_AVATAR_ID,
        avatarModel: "cara-4",
        voiceId: TUTOR_VOICE_ID,
        systemPrompt: input.systemPrompt,
        initialMessage: input.initialMessage,
      },
      sessionOptions: {
        videoWidth: 768, // portrait — phone UI
        videoHeight: 1152,
        videoQuality: "auto", // adaptive bitrate (African mobile networks)
        maxSessionLengthSeconds,
      },
    }),
  });

  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    logger.error("anam", `session-token failed (${res.status}): ${JSON.stringify(errBody).slice(0, 300)}`);
    throw new AnamError(`Anam session-token failed (${res.status})`, res.status);
  }
  const data = (await res.json()) as { sessionToken: string };
  return data.sessionToken;
}
