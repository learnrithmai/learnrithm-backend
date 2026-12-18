/**
 * Kito onboarding reply — the pure half of POST /onboarding-chat/reply.
 *
 * During onboarding Kito (the fox tutor) asks each step's question; the
 * student answers by tapping a choice or typing. This builds the prompt for
 * Kito's one-line reaction and cleans the model's answer. No deps, so it is
 * unit-testable without the AI provider.
 */

export const KITO_SYSTEM_PROMPT = [
  'You are Kito, a friendly fox who tutors students in the Learnrithm study app.',
  'A student is answering your short questions in the app. Reply to their latest answer',
  'in ONE or TWO short sentences (max 30 words): warm, specific to what they said,',
  'and encouraging. Mention a concrete detail about their subject or goal when you can.',
  'Never ask a question back. No emojis, no lists, no markdown. Never repeat personal',
  'details such as names, emails or phone numbers. Plain text only.',
].join(' ');

export const MAX_QUESTION_CHARS = 200;
export const MAX_ANSWER_CHARS = 300;
export const MAX_HISTORY_TURNS = 6;

export interface KitoTurn {
  question: string;
  answer: string;
}

const EMAIL = /[^\s@]+@[^\s@]+\.[^\s@]+/g;
const PHONE = /\+?\d[\d\s().-]{6,}\d/g;

/** Strip emails and phone numbers; trim and cap. */
export function scrub(text: unknown, max: number): string {
  if (typeof text !== 'string') return '';
  return text.replace(EMAIL, '[email]').replace(PHONE, '[number]').replace(/\s+/g, ' ').trim().slice(0, max);
}

export function sanitizeTurns(raw: unknown): KitoTurn[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((t) => ({
      question: scrub((t as KitoTurn)?.question, MAX_QUESTION_CHARS),
      answer: scrub((t as KitoTurn)?.answer, MAX_ANSWER_CHARS),
    }))
    .filter((t) => t.question && t.answer)
    .slice(-MAX_HISTORY_TURNS);
}

export function buildKitoPrompt(turns: KitoTurn[]): string {
  const lines = turns.map((t) => `Kito asked: ${t.question}\nStudent answered: ${t.answer}`);
  return `${lines.join('\n\n')}\n\nWrite Kito's reply to the student's LAST answer.`;
}

/** Clean the model's reply; null when it is unusable. */
export function sanitizeKitoReply(text: unknown): string | null {
  if (typeof text !== 'string') return null;
  let out = text.replace(/[*_#`>]/g, '').replace(/\s+/g, ' ').trim();
  out = out.replace(/^["']|["']$/g, '').trim();
  out = scrub(out, 240);
  if (out.length < 4) return null;
  return out;
}

/**
 * Kito's opening question (redeem page): one short question asking a new
 * student what they want to learn. Written fresh each time so the wording
 * differs per student; never names a community, course, place or person.
 */
export const KITO_OPENER_PROMPT = [
  'You are Kito, a friendly fox who tutors students in the Learnrithm study app.',
  'A new student has just been given a free year of the app.',
  'Write ONE short, warm question (max 14 words) asking what they want to learn or',
  'get better at this year. Plain, simple English anyone in any country understands.',
  'Vary the wording. No emojis, no names, no places, no communities, no course names.',
  'Output only the question.',
].join(' ');

/** Clean the model's opener; null unless it is one short question. */
export function sanitizeKitoOpener(text: unknown): string | null {
  const out = sanitizeKitoReply(text);
  if (!out || out.length > 180 || !out.endsWith('?')) return null;
  return out;
}

export type KitoOpenerKind = 'redeem' | 'lesson' | 'result' | 'dashboard' | 'step';

/**
 * The opener prompt for a screen. `topic` is what the student is looking at
 * (lesson title, quiz topic and score); scrubbed and capped.
 */
export function buildOpenerPrompt(kind: unknown, topic: unknown, context?: unknown): { system: string; user: string } {
  const t = scrub(topic, 160);
  switch (kind) {
    case 'step': {
      // Onboarding: Kito asks the step's question in his own words, shaped by
      // what this student already said, so no two students get the same text.
      // The meaning must stay the same: the step's answer choices still apply.
      const prior = sanitizeTurns(context)
        .map((c) => `Kito asked: ${c.question} / Student: ${c.answer}`)
        .join('\n');
      return {
        system: `${KITO_SYSTEM_PROMPT.split('. A student is')[0]}. Rewrite the setup question below as ONE short, warm, clear question in your own words (max 18 words). Keep exactly the same meaning and keep any unit or format it asks for (for example \"minutes a day\"), so the same answer choices still fit and a student instantly knows what to answer. You may refer to something the student said before, but only repeat it exactly — never guess, assume or add facts (for example, if they said \"University\", do not say they are preparing for university). Never use their name. Simple English. No emojis. Output only the question.`,
        user: `${prior ? `Earlier:\n${prior}\n\n` : ''}Setup question: ${t || 'What do you want to learn?'}`,
      };
    }
    case 'lesson':
      return {
        system: `${KITO_SYSTEM_PROMPT.split('. A student is')[0]}. Ask the student ONE short, friendly question (max 18 words) that checks they understood the lesson or invites them to apply it. Simple English. No emojis. Output only the question.`,
        user: `The lesson is: ${t || 'a study topic'}. Write the question.`,
      };
    case 'result':
      return {
        system: `${KITO_SYSTEM_PROMPT.split('. A student is')[0]}. The student just finished a quiz. Ask ONE short, kind question (max 16 words) about which part felt hardest or what they want to review. Simple English. No emojis. Output only the question.`,
        user: `Quiz: ${t || 'a study topic'}. Write the question.`,
      };
    case 'dashboard':
      return {
        system: `${KITO_SYSTEM_PROMPT.split('. A student is')[0]}. Ask the student ONE short, warm question (max 14 words) about what they want to study or work on today. Vary the wording. Simple English. No emojis. Output only the question.`,
        user: t ? `They are studying: ${t}. Write the question.` : 'Write the question.',
      };
    default:
      return { system: KITO_OPENER_PROMPT, user: 'Write the question.' };
  }
}
