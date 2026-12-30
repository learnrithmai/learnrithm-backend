/**
 * Jerry's Path — brief delivery (plan §5 + §12).
 *
 * After the agent plans/applies the weekly Path update, `deliverBrief` tells the
 * student:
 *  - EMAIL: one personal email drawn from the 100-teacher pool via
 *    RANDOM teacher per send; the PUSH title carries the SAME name so the
 *    notification matches the email that preceded it. From header, the
 *    AI-written body intro and the signature all use the SAME identity; reply-to
 *    stays team@ so replies land in the team inbox (promise #2 of §12).
 *    The body is AI-written in the established Jerry voice (kid-friendly, no
 *    jargon, no emojis) and is EVIDENCE-FIRST: it quotes a real missed question
 *    + the student's answer + where the thinking went wrong, then frames the new
 *    course as the teacher's personal answer to that mistake, with a
 *    "reply to this email" loop. Suppression/bounce handling is respected by
 *    emailUtils exactly as for every other send.
 *  - PUSH: best-effort Expo push + NotificationLog row (type `path_updated`)
 *    with a deep link to the Path course. Email is the primary channel — any
 *    push failure logs and returns false without touching the email leg.
 *
 * Skip rules (plan §5): no email when the plan was keep_as_is or confidence is
 * "low"; no push when confidence is "low" (plan §3.2). In shadow mode
 * (execution === null — see types.ts) nothing is delivered at all.
 *
 * Model rule: the AI call NEVER passes a model — openaiService resolves
 * process.env.OPENAI_MODEL. No model name is hardcoded in this directory.
 */
import { SendMailOptions, SentMessageInfo } from 'nodemailer';
import prisma from '@/config/db/prisma';
import { sendEmail, createEmailTemplate } from '@/utils/emailUtils';
import { pickRandomTeacher, TeacherIdentity } from '@/services/email/teacherIdentity';
import { sendToDevices } from '@/services/expoNotificationService';
import openAIService from '@/services/openai/openaiService';
import logger from '@/utils/chalkLogger';
import type { PathRunOutcome, DossierMissedQuestion } from './types';

const TAG = 'AgentPathComms';
const MAX_SUBJECT_LEN = 60;

// Same onelink pattern as professorJerryComms — deep link straight into the
// Path course on mobile (web falls back to the onelink landing page).
// Same direct-link pattern as professorJerryComms (the assignment emails):
// universal link to the course detail page. On mobile it opens the app
// (associated domain app.learnrithm.com); on desktop it opens the web app.
// The old OneLink approach never deep-linked reliably AND targeted a wrong
// route (learnrithm://course/{id} — the real route is course/detail/{id}).
const COURSE_LINK = (courseId: string) =>
  `https://app.learnrithm.com/course/detail/${courseId}`;
const BTN = (courseId: string) =>
  `<div style="text-align:center;margin:24px 0;"><a href="${COURSE_LINK(courseId)}" style="display:inline-block;padding:14px 36px;background:#4f46e5;color:#fff;text-decoration:none;border-radius:12px;font-weight:600;font-size:17px;">Start your course</a></div>`;
const SIGN = (name: string, subject?: string) =>
  `<div class="signature"><p>— Professor ${name}${subject ? `, ${subject} Teacher` : ``}</p><p>Learnrithm AI</p></div>`;

// ─── Evidence: the real missed question the email quotes (§12) ──────────────

interface MissedEvidence {
  topic: string;
  score: number;
  total: number;
  missed: DossierMissedQuestion;
}

/**
 * The student's most recent quiz that actually has a missed question — the
 * concrete evidence the email is built around. Pure read; any failure yields
 * null and the email is still written (weaker, but never lies).
 */
async function latestMissedEvidence(userId: string): Promise<MissedEvidence | null> {
  const rows = await prisma.quizResult.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
    take: 5,
    select: { topic: true, score: true, totalQuestions: true, failedConcepts: true },
  });
  for (const row of rows) {
    const missed = (row.failedConcepts ?? []).find((f) => f && f.question);
    if (missed) {
      return {
        topic: row.topic,
        score: Number(row.score),
        total: Number(row.totalQuestions),
        missed: {
          question: missed.question,
          userAnswer: missed.userAnswer ?? null,
          correctAnswer: missed.correctAnswer ?? null,
          explanation: missed.explanation ?? null,
        },
      };
    }
  }
  return null;
}

// ─── AI-written subject + body (§12 — one call, strict JSON) ────────────────

interface AiEmail {
  subject: string;
  body: string;
}

export async function generateEmailContent(p: {
  teacher: TeacherIdentity;
  subject?: string;
  studentName: string;
  evidence: MissedEvidence | null;
  diagnosis: string;
  studentMessage: string;
  courseTitle: string;
}): Promise<AiEmail> {
  const evidenceBlock = p.evidence
    ? `Most recent quiz: "${p.evidence.topic}" — ${p.evidence.score} out of ${p.evidence.total}.
MISSED QUESTION (quote it in the email, verbatim): ${p.evidence.missed.question}
Their answer: ${p.evidence.missed.userAnswer ?? "(left blank)"}
Correct answer: ${p.evidence.missed.correctAnswer ?? "(n/a)"}
Explanation: ${p.evidence.missed.explanation ?? "(none recorded)"}`
    : `No quiz data this week — reference their topic (${p.courseTitle}) in plain words instead. Do NOT invent a specific question, answer, or number that isn't above.`;

  const result = await openAIService.chatCompletion(
    [
      {
        role: 'system',
        content: `You are ${p.teacher.name}${p.subject ? `, the ${p.subject} teacher` : ``} at Learnrithm AI, writing ONE short email to a student aged 12-16. You just marked their work and adjusted their course to fix what you found. You are the teacher who marked their paper — NOT a newsletter, NOT a marketer. You assign; you don't sell.

CRITICAL RULES:
- SIMPLE everyday language. Never use "mastery", "diagnosis", "accuracy", "plan", "agent", "algorithm", or any jargon. You are talking to a teenager.
- No emojis. No marketing speak. Warm, direct, honest.
- EVIDENCE FIRST: quote the real missed question, tell them what they answered, and pinpoint exactly where their thinking went wrong — in kind, specific words ("you solved before you finished reading").
- Then the course, AUTHORITATIVELY: tell them you CREATED a course that teaches exactly what they missed. Name it. Then state the OUTCOME — "after you finish this course, you'll be able to <capability>" — grounded in the course name and their mistake (e.g. a course on "Introduction to Programming" → "you'll be able to write and read simple programs on your own"). Then INSTRUCT them to take it today — you expect it done, like homework. Never "I changed/rebuilt your course" (sounds like an advert); the course is NEW, and it TEACHES.
- COHERENCE: the quoted question and the course must feel like one story. The course is named "${p.courseTitle}" — if the quoted question is about a different topic than the course name, bridge it in one plain sentence (e.g. "that ratio slip and your fraction slips come from the same habit"), never leave the mismatch unexplained.
- OUTCOME RULE: somewhere after naming the course, include one sentence in this shape — "after you finish this course, you'll be able to <capability>" — where <capability> is the concrete skill the course title promises (e.g. "read and write simple programs on your own").
- Keep BOTH promises the email makes: "I'll be watching for when you take it" and "reply to this email and tell me when you've done it — I check on you myself".
- The SUBJECT: at most ${MAX_SUBJECT_LEN} characters, must contain the student's first name OR one specific hard number from their real data, curiosity + direct address, no emojis, never deceptive — the promise inside must be kept. Examples: "Chidi, it's not the maths. It's this." / "4 questions beat you last week. Same mistake every time."
- BODY: 120-180 words, plain text, paragraphs separated by a blank line. First line starts "Hey <their first name>, it's Professor ${p.teacher.name}${p.subject ? `, the ${p.subject} teacher` : ``} at Learnrithm AI." — use the student's actual first name. No sign-off, no "From" line — the signature is added by the system.
- If a detail is missing, write around it. NEVER fabricate a quiz question, answer, or score that isn't in the data given to you.

Return STRICT JSON only: {"subject": "...", "body": "..."}`,
      },
      {
        role: 'user',
        content: `Student first name: ${p.studentName}
${evidenceBlock}

What's actually going on with them (translate into simple words, never repeat this phrasing): ${p.diagnosis}

Short message the course page shows them (you may echo its spirit): ${p.studentMessage}

New course created for them: "${p.courseTitle}"

Write the subject and the body.`,
      },
    ],
    { feature: "agent_path_comms", responseFormat: 'json', maxTokens: 700, temperature: 0.8, timeoutMs: 30000 },
  );

  const parsed = JSON.parse(result.content) as { subject?: unknown; body?: unknown };
  const subject = typeof parsed.subject === 'string' ? parsed.subject.trim() : '';
  const body = typeof parsed.body === 'string' ? parsed.body.trim() : '';
  if (!body) throw new Error('AI returned an empty body');
  return { subject: clampSubject(subject), body };
}

/** Enforce the ≤60-char subject rule at a word boundary. */
function clampSubject(subject: string): string {
  const clean = subject.replace(/\s+/g, ' ').trim().replace(/^["']|["']$/g, '');
  if (clean.length <= MAX_SUBJECT_LEN) return clean;
  const cut = clean.slice(0, MAX_SUBJECT_LEN);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace > MAX_SUBJECT_LEN * 0.5 ? cut.slice(0, lastSpace) : cut).trim();
}

/** Deterministic fallback that keeps §12's rules even when the AI fails. */
export function fallbackEmail(p: {
  teacher: TeacherIdentity;
  subject?: string;
  studentName: string;
  evidence: MissedEvidence | null;
  courseTitle: string;
  studentMessage: string;
}): AiEmail {
  const rawFirst = p.studentName.split(' ')[0] || 'there';
  const first = rawFirst.charAt(0).toUpperCase() + rawFirst.slice(1);
  const questionLine = p.evidence
    ? `I marked your ${p.evidence.topic} quiz — you got ${p.evidence.score} out of ${p.evidence.total}, and I found the exact spot where it went wrong.\n\nQuestion: "${p.evidence.missed.question}"\n\nYou answered ${p.evidence.missed.userAnswer ?? "(nothing)"}${p.evidence.missed.correctAnswer ? `, but the answer was ${p.evidence.missed.correctAnswer}` : ''}. That's the habit we're going to fix.`
    : `I've been looking at how your learning has been going, and I rebuilt your course around exactly what you need next.`;
  const role = p.subject ? `, the ${p.subject} teacher` : '';
  const body = `Hey ${first}, it's Professor ${p.teacher.name}${role} at Learnrithm AI.\n\n${questionLine}\n\nSo I created a course that teaches you exactly this — ${p.courseTitle}. It starts from the basics and builds up step by step, and after you finish it, you'll be able to handle these questions on your own.\n\nTake it today — the first lesson is short. I'll be watching for when you take it. And once you're done, reply to this email and tell me you did it — I check on you myself.\n\n${p.studentMessage}`;
  return { subject: clampSubject(`${first}, I created a course for you`), body };
}

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function renderEmailHtml(body: string, teacher: TeacherIdentity, courseId: string, subject?: string): string {
  const paragraphs = escapeHtml(body)
    .split(/\n{2,}/)
    .map((p) => `<p>${p.replace(/\n/g, '<br>')}</p>`)
    .join('');
  return `<div class="minimalistic">${paragraphs}${BTN(courseId)}${SIGN(teacher.name)}</div>`;
}

// ─── Email leg ──────────────────────────────────────────────────────────────


// ─── Subject classification (Peter's call 2026-10-18) ──────────────────────
// The teacher's ROLE binds to the email's subject: a quiz about fractions is
// graded by the Mathematics teacher. One small AI call classifies it; a
// keyword map is the swallow-safe fallback so a classifier failure can never
// kill the email.

const KNOWN_SUBJECTS = [
  "Mathematics", "Physics", "Chemistry", "Biology", "English Language",
  "Computer Science", "Economics", "Geography", "History", "Government",
  "Agricultural Science", "Business Studies", "Civic Education",
  "Literature", "Further Mathematics",
];

const KEYWORD_SUBJECTS: [RegExp, string][] = [
  [/math|algebra|fraction|percent|geometry|trigonometr|equation|calcul|number/i, "Mathematics"],
  [/physic|motion|force|energy|electric|circuit|wave/i, "Physics"],
  [/chemis|atom|element|compound|reaction|mole|acid/i, "Chemistry"],
  [/biolog|cell|plant|photosynthes|organism|genetic|blanch/i, "Biology"],
  [/comprehens|essay|grammar|english|literature|poem|novel/i, "English Language"],
  [/code|program|javascript|python|variable|function|loop|algorithm|comput/i, "Computer Science"],
  [/econom|demand|supply|inflation|market/i, "Economics"],
  [/geograph|climate|map|river/i, "Geography"],
  [/histor|war|colonial|independen/i, "History"],
  [/government|civic|constitution|democra/i, "Government"],
  [/business|account|commerce|entrepreneur/i, "Business Studies"],
  [/farm|crop|soil|agricultur/i, "Agricultural Science"],
];

function fallbackSubject(haystack: string): string {
  for (const [re, subject] of KEYWORD_SUBJECTS) {
    if (re.test(haystack)) return subject;
  }
  return "";
}

/**
 * Classify the email's subject via one small AI call (JSON mode). Returns ""
 * when the call fails or answers off-list — the caller then falls back to
 * keywords, and the persona degrades to a plain "teacher" (never wrong).
 */
async function classifySubject(input: {
  courseTitle: string;
  topic?: string;
  missedQuestion?: string;
  diagnosis?: string;
}): Promise<string> {
  try {
    const result = await openAIService.chatCompletion(
      [
        {
          role: "system",
          content: `You label school subjects for a learning app. Given what a student's quiz and course are about, reply with ONLY strict JSON: {"subject": "<one subject>"}. Choose the single best-fitting subject from this list: ${KNOWN_SUBJECTS.join(", ")}. If nothing fits, choose the closest academic subject anyway.`,
        },
        {
          role: "user",
          content: `Course: ${input.courseTitle}\nQuiz topic: ${input.topic ?? "(none)"}\nMissed question: ${input.missedQuestion ?? "(none)"}\nDiagnosis: ${input.diagnosis ?? "(none)"}\n\nWhat subject is this?`,
        },
      ],
      { feature: "agent_path_comms", responseFormat: "json", maxTokens: 30, timeoutMs: 20000 }
    );
    const parsed = JSON.parse(result.content) as { subject?: string };
    const subject = String(parsed.subject || "").trim();
    if (!subject) return "";
    const match = KNOWN_SUBJECTS.find(
      (k) => k.toLowerCase() === subject.toLowerCase()
    );
    return match ?? subject; // accept close variants the model returns
  } catch {
    return "";
  }
}

async function sendPathEmail(
  userId: string,
  outcome: PathRunOutcome,
  teacher: TeacherIdentity,
): Promise<boolean> {
  const student = await prisma.user.findUnique({
    where: { id: userId },
    select: { name: true, email: true },
  });
  if (!student?.email) {
    logger.warn(TAG, `no email on file for ${userId} — email skipped`);
    return false;
  }

  const evidence = await latestMissedEvidence(userId).catch((err) => {
    logger.warn(TAG, `evidence read failed for ${userId} (continuing without): ${err instanceof Error ? err.message : err}`);
    return null;
  });
  const execution = outcome.execution!;
  // Title fallback chain: first added lesson's topic → the Path course's REAL
  // title → generic. Never render a placeholder — "a course called 'your
  // course'" broke the never-deceptive rule (found in the month simulation).
  let pathTitle: string | null = null;
  if (execution.courseId) {
    try {
      pathTitle = (await prisma.course.findUnique({ where: { id: execution.courseId }, select: { title: true } }))?.title ?? null;
    } catch {
      pathTitle = null; // swallow-safe — title lookup must never kill the email
    }
  }
  const courseTitle = execution.lessonsAdded[0]?.topic || pathTitle || 'your new course';

  // What subject is this email about? (AI call, keyword fallback — never fatal)
  const subject = await classifySubject({
    courseTitle,
    topic: evidence?.topic,
    missedQuestion: evidence?.missed.question,
    diagnosis: outcome.plan.diagnosis,
  }).catch(() => "");
  const roleLabel = subject || 'AI'; // "the Mathematics teacher" / plain "AI teacher"
  logger.info(TAG, `path email subject classified as "${subject || '(unclassified — plain AI teacher)'}" (${courseTitle})`);

  let ai: AiEmail;
  try {
    ai = await generateEmailContent({
      teacher,
      subject,
      studentName: student.name || 'there',
      evidence,
      diagnosis: outcome.plan.diagnosis,
      studentMessage: outcome.plan.student_message,
      courseTitle,
    });
  } catch (err) {
    logger.warn(TAG, `AI email generation failed for ${userId}, using fallback: ${err instanceof Error ? err.message : err}`);
    ai = fallbackEmail({
      teacher,
      subject,
      studentName: student.name || 'there',
      evidence,
      courseTitle,
      studentMessage: outcome.plan.student_message,
    });
  }

  const mailOptions: SendMailOptions = {
    from: teacher.from,
    to: student.email,
    replyTo: teacher.replyTo, // team@ — the "reply to this email" promise (§12 #2)
    subject: ai.subject,
    html: createEmailTemplate(renderEmailHtml(ai.body, teacher, execution.courseId, subject)),
  };
  const info = (await sendEmail(mailOptions).catch((err) => {
    logger.error(TAG, `send failed for ${userId}: ${err instanceof Error ? err.message : err}`);
    return null;
  })) as SentMessageInfo | null;

  const rejected = Array.isArray((info as { rejected?: unknown[] } | null)?.rejected)
    ? ((info as { rejected: unknown[] }).rejected.length > 0)
    : false;
  const sent = Boolean(info) && !rejected;
  if (sent) {
    logger.info(TAG, `path email sent to ${student.email} from ${teacher.name} — subject "${ai.subject}"`);
  }
  return sent;
}

// ─── Push leg (NotificationLog type "path_updated") ─────────────────────────

function clipText(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  const sp = cut.lastIndexOf(' ');
  return (sp > max * 0.5 ? cut.slice(0, sp) : cut) + '…';
}

/** Push copy from the real course title + the quiz evidence behind it (null when unknown). */
export async function pathPushCopy(
  userId: string,
  outcome: PathRunOutcome,
): Promise<{ title: string; body: string } | null> {
  const execution = outcome.execution!;
  let courseTitle = execution.lessonsAdded[0]?.topic || '';
  if (!courseTitle && execution.courseId) {
    courseTitle =
      (await prisma.course
        .findUnique({ where: { id: execution.courseId }, select: { title: true } })
        .catch(() => null))?.title ?? '';
  }
  if (!courseTitle.trim()) return null;
  const evidence = await latestMissedEvidence(userId).catch(() => null);
  const lessons = execution.lessonsAdded.length;
  const title = `New course for you: ${clipText(courseTitle, 50)}`;
  let body: string;
  if (evidence && evidence.total > 0) {
    body = `You scored ${evidence.score}/${evidence.total} on ${clipText(evidence.topic, 40)} — this course targets what you missed.`;
  } else if (lessons > 1) {
    body = `${lessons} short lessons, starting with ${clipText(execution.lessonsAdded[0].title || courseTitle, 50)}.`;
  } else {
    body = `Built from your recent quiz answers. First lesson: ${clipText(execution.lessonsAdded[0]?.title || courseTitle, 50)}.`;
  }
  return { title, body };
}

async function sendPathPush(userId: string, outcome: PathRunOutcome, teacherName: string): Promise<boolean> {
  const courseId = outcome.execution!.courseId;
  const devices = await prisma.device.findMany({
    where: { userId, isActive: true },
    select: { pushToken: true },
  });
  const tokens = devices.map((d) => d.pushToken).filter(Boolean);
  if (tokens.length === 0) {
    logger.info(TAG, `no active devices for ${userId} — push skipped`);
    return false;
  }

  // Real-data copy only: the course's actual title and, when we have it, the
  // quiz result that triggered it. No title → no push (never generic).
  const copy = await pathPushCopy(userId, outcome);
  if (!copy) {
    logger.info(TAG, `no real course title for ${userId} — push skipped`);
    return false;
  }
  void teacherName; // the push no longer leans on a teacher persona
  const { title, body } = copy;
  const destination = `course/detail/${courseId}`;

  let anySent = false;
  try {
    const res = await sendToDevices(tokens, title, body, { destination, courseId });
    anySent = res.results.some((r) => r.success);
  } catch (err) {
    logger.warn(TAG, `push send failed for ${userId}: ${err instanceof Error ? err.message : err}`);
  }

  // Lifecycle/analytics row — the same log the notification engine writes.
  await prisma.notificationLog
    .create({
      data: {
        userId,
        type: 'path_updated',
        reason: 'AGENT_PATH_UPDATED',
        title,
        body,
        data: { destination },
        status: anySent ? 'sent' : 'failed',
        provider: 'expo',
        sentAt: anySent ? new Date() : null,
        entityId: courseId,
        entityType: 'course',
      },
    })
    .catch((err) => {
      logger.warn(TAG, `notification log write failed for ${userId}: ${err instanceof Error ? err.message : err}`);
    });

  return anySent;
}

// ─── Public API ─────────────────────────────────────────────────────────────

/**
 * Deliver the weekly brief for one student. Never throws — a delivery failure
 * must not fail the run. Returns which channels actually went out.
 */
export async function deliverBrief(
  userId: string,
  outcome: PathRunOutcome
): Promise<{ push: boolean; email: boolean }> {
  const delivered = { push: false, email: false };
  try {
    // Shadow run: plan was logged, not applied — nothing touches the student (§8).
    if (!outcome.execution) {
      logger.info(TAG, `shadow outcome for ${userId} — nothing delivered`);
      return delivered;
    }

    // Applied but produced no course (e.g. every lesson dropped by the judge)
    // — there is nothing to open, so promising one would break §12's
    // "never deceptive" rule. Nothing goes out.
    if (!outcome.execution.courseId) {
      logger.warn(TAG, `no Path course for ${userId} this week — delivery skipped`);
      return delivered;
    }

    const keepAsIs = outcome.plan.actions.some((a) => a.type === 'keep_as_is');
    const lowConfidence = outcome.plan.confidence === 'low';

    if (lowConfidence) {
      logger.info(TAG, `low-confidence plan for ${userId} — push and email skipped (§5)`);
      return delivered;
    }

    // ONE teacher per send: the email From/intro/signature AND the push title
    // all carry the same name, so the notification matches the email.
    const teacher = pickRandomTeacher();

    delivered.push = await sendPathPush(userId, outcome, teacher.name).catch((err) => {
      logger.warn(TAG, `push leg failed for ${userId}: ${err instanceof Error ? err.message : err}`);
      return false;
    });

    if (keepAsIs) {
      logger.info(TAG, `keep_as_is plan for ${userId} — email skipped (§5)`);
    } else {
      delivered.email = await sendPathEmail(userId, outcome, teacher);
    }
  } catch (err) {
    logger.error(TAG, `deliverBrief failed for ${userId}: ${err instanceof Error ? err.message : err}`);
  }
  return delivered;
}
