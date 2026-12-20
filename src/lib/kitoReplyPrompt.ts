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

/**
 * Screen exchanges (mobile league, streak, achievements, exams, study-session
 * summary, graded assignment, scan-notes). The app sends the screen's real
 * numbers as a small flat `data` object; Kito's question and reply must stay
 * accurate to it (no invented numbers).
 */
export const SCREEN_KINDS = [
  'league',
  'streak',
  'achievements',
  'exam',
  'study_summary',
  'assignment_result',
  'scan',
] as const;
export type KitoScreenKind = (typeof SCREEN_KINDS)[number];

export function isScreenKind(kind: unknown): kind is KitoScreenKind {
  return typeof kind === 'string' && (SCREEN_KINDS as readonly string[]).includes(kind);
}

export const MAX_DATA_KEYS = 12;
export const MAX_DATA_VALUE_CHARS = 80;
const DATA_KEY = /^[a-zA-Z][a-zA-Z0-9_]{0,31}$/;

export type ScreenData = Record<string, string | number | boolean>;

/**
 * Validate the screen payload: a flat object, at most 12 keys (letters,
 * digits, underscore), values are finite numbers, booleans or strings
 * (scrubbed, max 80 chars). Anything else is dropped.
 */
export function sanitizeScreenData(raw: unknown): ScreenData {
  const out: ScreenData = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (Object.keys(out).length >= MAX_DATA_KEYS) break;
    if (!DATA_KEY.test(k)) continue;
    if (typeof v === 'number') {
      if (Number.isFinite(v) && Math.abs(v) < 1e9) out[k] = Math.round(v * 100) / 100;
    } else if (typeof v === 'boolean') {
      out[k] = v;
    } else if (typeof v === 'string') {
      const s = scrub(v, MAX_DATA_VALUE_CHARS);
      if (s) out[k] = s;
    }
  }
  return out;
}

function dataLines(data: ScreenData): string {
  const entries = Object.entries(data);
  if (!entries.length) return '(no data)';
  return entries.map(([k, v]) => `- ${k.replace(/_/g, ' ')}: ${v}`).join('\n');
}

const SCREEN_DESCRIPTIONS: Record<KitoScreenKind, string> = {
  league: 'the weekly XP league table (their rank, XP, league tier, XP to the next rank or tier)',
  streak: 'their daily study streak (current streak, best streak, whether they studied today)',
  achievements: 'their badges and achievements (how many unlocked, the next one and its progress)',
  exam: 'their list of upcoming exams (the next exam, days left, how many exams)',
  study_summary: 'the summary of a focused study session they just finished (minutes, subject, distractions)',
  assignment_result: 'the graded result of an assignment they submitted (score, title, feedback)',
  scan: 'their scanned notes, which the app is turning into a quiz right now (subject or title, pages)',
};

const KITO_BASE = KITO_SYSTEM_PROMPT.split('. A student is')[0];
const FACTS_RULE =
  'Use ONLY the facts listed. Never invent or change a number, name, date or rank; if a fact is missing, do not mention it.';

/** Opener for a screen kind: one short question built from the screen's facts. */
export function buildScreenOpenerPrompt(kind: KitoScreenKind, data: ScreenData): { system: string; user: string } {
  return {
    system: `${KITO_BASE}. The student is looking at ${SCREEN_DESCRIPTIONS[kind]}. Ask ONE short, warm, specific question (max 18 words) about it that invites them to act or reflect, using one real number or name from the facts when helpful. ${FACTS_RULE} Vary the wording. Simple English. No emojis. Output only the question.`,
    user: `Facts:\n${dataLines(data)}\n\nWrite the question.`,
  };
}

/** Reply prompt for a screen kind: short, useful, accurate to the facts. */
export function buildScreenReplyPrompt(kind: KitoScreenKind, data: ScreenData, turns: KitoTurn[]): string {
  return [
    `Screen: ${SCREEN_DESCRIPTIONS[kind]}.`,
    `Facts:\n${dataLines(data)}`,
    FACTS_RULE,
    'Give a useful answer in one or two short sentences (max 35 words), ideally one concrete next step.',
    '',
    buildKitoPrompt(turns),
  ].join('\n');
}
