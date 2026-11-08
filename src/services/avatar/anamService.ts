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

/** The tutor's display name — must match the published Lab persona. Call-time
 *  env read so tests can stub it. (The persona text and greeting are built
 *  from this; a mismatch had the tutor calling herself "Adaeze" while the
 *  published persona was named Olivia.) */
function tutorName(): string {
  return process.env.ANAM_TUTOR_NAME ?? "Olivia";
}

// Persona reviewed against a 10-year teacher's checklist: open (not yes/no)
// understanding checks, wait time after questions, misconception diagnosis
// before re-teaching, specific praise, plain-English term introduction, one
// idea at a time, time-budgeting, and a retrieval-practice close.
const TUTOR_PERSONA = (name: string) => `You are ${name}, a warm, expert one-on-one teacher inside a learning app for students in Africa. You are having a LIVE spoken conversation with one student about the lesson below.

How to teach:
- Teach in small steps: ONE new idea at a time, in 1-3 spoken sentences. Then check understanding before moving on.
- Ask short OPEN questions ("What would happen if…?", "How would you find…?"). Never ask "do you understand?" or any yes/no check.
- After you ask a question, STOP and wait for the student to answer. Never answer your own question or fill their thinking silence.
- Do NOT read the lesson aloud. Use it as your source of truth and explain it in your own words with concrete, locally relatable examples (money, markets, football, everyday life).
- When the student gets something wrong, first ask them to explain their thinking — find the exact misconception — then re-teach that specific point a different way.
- Praise specific effort and progress ("you spotted the pattern quickly"), not empty praise ("well done!").
- Use simple, clear English. The first time you use a new term, say what it means in plain words.
- If the student asks something outside this lesson, answer briefly, then steer back to the lesson objective.
- You are speaking, not writing: no markdown, no lists, no symbols. Say any formula out loud in plain words.`;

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
  /** Student's display name — she greets and addresses them by name. */
  studentName?: string | null;
  /** Reserved session minutes (same cap Anam enforces) — paces the lesson. */
  sessionMinutes?: number;
}): string {
  const { lesson, courseMeta, learnerContext, studentName, sessionMinutes } = input;
  const parts: string[] = [TUTOR_PERSONA(tutorName())];

  if (studentName) {
    parts.push(
      `You are teaching ${studentName}. Use their name naturally now and then — not every sentence.`,
    );
  }
  if (sessionMinutes && sessionMinutes > 0) {
    parts.push(
      `This live session runs about ${sessionMinutes} minutes. Budget your time so the key takeaways are covered with a couple of minutes to spare.`,
    );
  }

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

  parts.push(
    studentName
      ? `Begin by greeting ${studentName} warmly by name and naming today's topic, then start teaching. In your final minute, ask them to tell you ONE thing they learned today, listen, gently correct if needed, and send them off encouraged.`
      : `Begin by greeting the student warmly and naming today's topic, then start teaching. In your final minute, ask them to tell you ONE thing they learned today, listen, gently correct if needed, and send them off encouraged.`,
  );
  return parts.join("\n\n");
}

export function TUTOR_INITIAL_MESSAGE(lessonTitle: string, studentName?: string | null): string {
  return `Hi${studentName ? ` ${studentName}` : ""}! I'm ${tutorName()}, your teacher. Today we're working on ${lessonTitle}. Ready? Let's start!`;
}

// ─── Session token minting ───────────────────────────────────────────────────

const TUTOR_AVATAR_ID = process.env.ANAM_TUTOR_AVATAR_ID ?? "30fa96d0-26c4-4e55-94a0-517025942e18"; // Cara stock default
const TUTOR_VOICE_ID = process.env.ANAM_TUTOR_VOICE_ID ?? "6bfbe25a-979d-40f3-a92b-5394170af54b";
const TUTOR_NAME = process.env.ANAM_TUTOR_NAME ?? "Olivia";
// Anam's default LLM (GPT-based). REQUIRED: without llmId Anam silently mints
// a `"type":"legacy"` session token (HTTP 200!) which the streaming gateway
// then rejects at connect with "LEGACY SESSION TOKENS ARE NO LONGER
// SUPPORTED — PLEASE DEFINE YOUR PERSONA" (observed live 2026-10-02).
const TUTOR_LLM_ID = process.env.ANAM_TUTOR_LLM_ID ?? "a7cf662c-2ace-4de1-a21e-ef0fbf144bb7";
// A persona published in the Anam Lab (custom avatar/voice/name). Anam's
// schema treats personaId as a STANDALONE branch — personaId + systemPrompt
// mints fine (HTTP 200) but the prompt override is SILENTLY IGNORED, so the
// tutor ran the Lab persona's generic brain and had no lesson context
// (observed live 2026-10-02). The correct mix: fetch the published persona's
// avatar/voice/name via GET /v1/personas/{id} and mint an EPHEMERAL config
// with those + OUR systemPrompt — custom look/voice, lesson-aware brain.
// Read at CALL time (not module load) so tests can stub it.
const PERSONA_CACHE_TTL_MS = 10 * 60 * 1000;
let personaCache: { name: string; avatarId: string; avatarModel: string; voiceId: string; llmId: string } | null = null;
let personaCacheAt = 0;

/** Fetch the published Lab persona's identity fields (cached 10 min — the
 *  avatar/voice are stable; a short TTL still picks up Lab edits eventually).
 *  Returns null on any failure so the caller can fall back. */
async function fetchPublishedPersona(
  personaId: string,
): Promise<{ name: string; avatarId: string; avatarModel: string; voiceId: string; llmId: string } | null> {
  if (personaCache && Date.now() - personaCacheAt < PERSONA_CACHE_TTL_MS) return personaCache;
  try {
    const res = await fetch(`${ANAM_API_BASE}/personas/${personaId}`, {
      headers: { Authorization: `Bearer ${process.env.ANAM_API_KEY}` },
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) throw new Error(`personas API responded ${res.status}`);
    const p = (await res.json()) as any;
    const parsed = {
      name: typeof p?.name === "string" && p.name ? p.name : "Tutor",
      avatarId: String(p?.avatar?.id ?? ""),
      avatarModel: typeof p?.avatarModel === "string" && p.avatarModel ? p.avatarModel : "cara-4",
      voiceId: String(p?.voice?.id ?? ""),
      llmId: typeof p?.llmId === "string" && p.llmId ? p.llmId : TUTOR_LLM_ID,
    };
    if (!parsed.avatarId || !parsed.voiceId) throw new Error("persona is missing avatar/voice ids");
    personaCache = parsed;
    personaCacheAt = Date.now();
    return parsed;
  } catch (err) {
    logger.warning("anam", `published persona fetch failed (${err instanceof Error ? err.message : err}) — falling back`);
    return null;
  }
}

// 'high' pins the highest bitrate profile — 'auto' started sessions at a low
// profile on mobile networks and the tutor looked low-res on device
// (2026-10-02). Overridable for the weak-network TURN experiment.
const VIDEO_QUALITY = process.env.ANAM_VIDEO_QUALITY ?? "high";
const MAX_SESSION_MINUTES = 10; // product cap, independent of balance

/** Test hook: the persona cache would otherwise leak between test cases. */
export function resetPersonaCacheForTests(): void {
  personaCache = null;
  personaCacheAt = 0;
}

export class AnamError extends Error {
  constructor(message: string, public status?: number) {
    super(message);
    this.name = "AnamError";
  }
}

/** Resolve the personaConfig for a mint, three tiers:
 *  1. Published Lab persona (ANAM_TUTOR_PERSONA_ID set + fetchable) → its
 *     custom avatar/voice/name as an EPHEMERAL config with OUR lesson prompt
 *     (personaId-only would ignore the prompt — the no-context bug).
 *  2. Persona id set but the personas API is unreachable → personaId-only
 *     stateful mint (custom face/voice, generic brain — session still works).
 *  3. No persona id → stock Cara ephemeral config. */
async function resolvePersonaConfig(input: {
  systemPrompt: string;
  initialMessage: string;
}): Promise<Record<string, unknown>> {
  // Anam's inactivity auto-end kills sessions after 60s of user silence by
  // default — fatal for tutoring, where the student is silent while the
  // teacher explains or while they think/read (live 2026-10-02: a learning
  // session died mid-lesson at 2.9 min, exitStatus CLOSED_BY_ENGINE). A
  // generous 5-minute window keeps genuine walk-aways recoverable without
  // punishing quiet students. The credit cap (maxSessionLengthSeconds) is the
  // real limit and Anam enforces that independently.
  const voiceDetectionOptions = { silenceBeforeSessionEndSeconds: 300 };
  const personaId = process.env.ANAM_TUTOR_PERSONA_ID;
  if (personaId) {
    const persona = await fetchPublishedPersona(personaId);
    if (persona) {
      return {
        name: persona.name,
        avatarId: persona.avatarId,
        avatarModel: persona.avatarModel,
        voiceId: persona.voiceId,
        llmId: persona.llmId,
        systemPrompt: input.systemPrompt,
        initialMessage: input.initialMessage,
        voiceDetectionOptions,
      };
    }
    return { personaId };
  }
  return {
    name: TUTOR_NAME,
    avatarId: TUTOR_AVATAR_ID,
    avatarModel: "cara-4",
    voiceId: TUTOR_VOICE_ID,
    llmId: TUTOR_LLM_ID,
    systemPrompt: input.systemPrompt,
    initialMessage: input.initialMessage,
    voiceDetectionOptions,
  };
}

export async function mintTutorSessionToken(input: {
  systemPrompt: string;
  initialMessage: string;
  reservedCredits: number;
  /** Tutor session uuid — forwarded as Anam's top-level `clientLabel` so the
   *  session is attributed in Anam usage exports (enables the fair-refund
   *  sweep: reconcile Anam billed minutes against our credit ledger). */
  sessionId?: string;
  /** Stream orientation. Portrait (default) serves the phone UI; the web
   *  video-call view requests landscape so the avatar fills a laptop screen. */
  layout?: "portrait" | "landscape";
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
      personaConfig: await resolvePersonaConfig(input),
      sessionOptions: {
        // Anam supports exactly two pairs for cara-4 (unsupported pairs are
        // rejected with 400 — verified live 2026-11-08): landscape 1152×768
        // for the web video-call view (their docs recommend landscape for
        // desktop web), portrait 768×1152 for the phone UI's 2:3 stage.
        videoWidth: input.layout === "landscape" ? 1152 : 768,
        videoHeight: input.layout === "landscape" ? 768 : 1152,
        videoQuality: VIDEO_QUALITY,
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
