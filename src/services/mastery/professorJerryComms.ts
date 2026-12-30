/**
 * Professor Jerry — email comms (sub-project 7). The new-assignment email body
 * is AI-GENERATED per student using their verified learning data, written for a
 * 12-16 year old audience (simple language, no jargon like "mastery %", warm
 * teacher voice, introduces the sending teacher as their personal teacher).
 * Every send draws a RANDOM teacher from the 100-mailbox pool — From header,
 * AI body intro and signature all use the same identity. Reply-to: team@.
 * No emojis in emails.
 */
import { sendEmail, createEmailTemplate } from '@/utils/emailUtils';
import { pickRandomTeacher, TeacherIdentity } from '@/services/email/teacherIdentity';
import openAIService from '@/services/openai/openaiService';
import logger from '@/utils/chalkLogger';

/** Assignment link — our OWN domain (no OneLink). Students with the app:
 *  Universal/App Links open the app directly on the assignment once the
 *  associated-domain config ships (expo app.json). Without it — or on
 *  desktop — they get the assignment landing page with an "Open in App"
 *  tap through learnrithm:// (scheme already registered in shipped builds).
 *  Not-installed users get store buttons on the same page. */
const ONE_LINK = (id: string) => `https://app.learnrithm.com/assignments/${id}`;
const BTN = (id: string) =>
  `<div style="text-align:center;margin:24px 0;"><a href="${ONE_LINK(id)}" style="display:inline-block;padding:14px 36px;background:#4f46e5;color:#fff;text-decoration:none;border-radius:12px;font-weight:600;font-size:17px;">Open assignment</a></div>`;
const SIGN = (name: string) => `<div class="signature"><p>— ${name}</p><p>Your teacher at Learnrithm AI</p></div>`;

/**
 * AI-generate a personal email body for a 12-16 year old student.
 * Uses simple language (no "mastery %" or jargon). Introduces Jerry as
 * their teacher. References real data in kid-friendly terms.
 */
async function generatePersonalalizedBody(p: {
  userName: string; teacherName: string; evidence: string; reason: string;
  assignmentTitle: string; learningObjective: string; estimatedMinutes: number; dueDate: string;
}): Promise<string> {
  try {
    const result = await openAIService.chatCompletion([
      {
        role: 'system',
        content: `You are ${p.teacherName}, a friendly personal AI teacher at Learnrithm AI. You are writing an email to a student who is 12-16 years old.

CRITICAL RULES:
- Write in SIMPLE, everyday language. You are talking to a teenager, not a professor.
- NEVER use words like "mastery," "accuracy," "percentile," "concept," "distribution," "statistical," or any academic jargon. Instead of "your mastery is 33%" say "you've been finding this topic tricky." Instead of "recent accuracy is 25%" say "the last few questions were tough."
- The student should feel like you're a real teacher who knows them personally — not a robot.
- Start by introducing yourself: "Hey, it's ${p.teacherName} here — I'm your teacher on Learnrithm." Only on the FIRST line. After that, get into the real stuff. Always use exactly this name, never any other.
- Do NOT use emojis.
- Do NOT write a greeting like "Hi NAME" or a sign-off — just start with the intro line and the body.
- Keep it 120-180 words. Short paragraphs. Easy to scan.`,
      },
      {
        role: 'user',
        content: `Student name: ${p.userName}

Here is their real learning data (translate these numbers into simple, friendly language — do NOT repeat the percentages or technical terms to the student):
${p.evidence}

Why you picked this assignment for them: ${p.reason}

Assignment: ${p.assignmentTitle}
What it'll help them do: ${p.learningObjective}
Time needed: about ${p.estimatedMinutes} minutes
Due: ${p.dueDate}

Write the email body. You MUST include:
1. First line: "Hey, it's ${p.teacherName} here — I'm your teacher on Learnrithm." (so they know who you are)
2. Tell them what you noticed about how they've been doing (use the data above, but in SIMPLE words — like "I noticed you've been finding probability a bit tricky lately" instead of "your mastery is 33%")
3. Explain why you made THIS assignment for them — what it'll help them get better at, in words they'd actually use
4. Tell them what they'll be able to do after finishing it (something exciting or useful)
5. End with a real, specific encouragement — something that shows you actually pay attention to them

Talk like a cool, caring teacher — not stiff, not trying too hard, just genuine.`,
      },
    ], { feature: "professor_jerry", responseFormat: 'text', maxTokens: 500, temperature: 0.85, timeoutMs: 30000 });
    return result.content.trim();
  } catch (err) {
    logger.warn('ProfessorJerry', `AI body generation failed, using fallback: ${err}`);
    return `Hey, it's ${p.teacherName} here — I'm your teacher on Learnrithm.\n\nI noticed you've been finding this topic a bit tricky lately, so I put together a special assignment just for you. It's designed to help you get the hang of ${p.assignmentTitle} — once you finish it, ${p.learningObjective.toLowerCase()}. It'll take about ${p.estimatedMinutes} minutes. You've got this.`;
  }
}

// ─── New assignment (AI-personalized for 12-16 year olds) ───────────────────

export interface JerryNewAssignmentParams {
  userEmail: string; userName: string; assignmentId: string;
  assignmentTitle: string; topic: string; reason: string; dueDate: Date;
  evidence: string; learningObjective: string; estimatedMinutes: number;
}

export const sendJerryNewAssignmentEmail = async (p: JerryNewAssignmentParams): Promise<void> => {
  // One teacher per email — From header, AI body and signature share the identity
  const teacher: TeacherIdentity = pickRandomTeacher();
  const due = p.dueDate.toLocaleDateString('en-US', { month: 'long', day: 'numeric' });
  const body = await generatePersonalalizedBody({
    userName: p.userName, teacherName: teacher.name, evidence: p.evidence, reason: p.reason,
    assignmentTitle: p.assignmentTitle, learningObjective: p.learningObjective,
    estimatedMinutes: p.estimatedMinutes, dueDate: due,
  });
  const content = `
    <div class="minimalistic">
      <h2>Hi ${p.userName}!</h2>
      <p>${body.replace(/\n\n/g, '</p><p>').replace(/\n/g, '<br>')}</p>
      <div class="details">
        <p><strong>${p.assignmentTitle}</strong></p>
        <p>About ${p.estimatedMinutes} min &nbsp;&middot;&nbsp; Due ${due}</p>
      </div>
      ${BTN(p.assignmentId)}
      ${SIGN(teacher.name)}
    </div>`;
  await sendEmail({ from: teacher.from, to: p.userEmail, replyTo: teacher.replyTo, subject: `I made you an assignment, ${p.userName}`, html: createEmailTemplate(content) });
  logger.info('ProfessorJerry', `new-assignment email (AI, kid-friendly, from ${teacher.name}) -> ${p.userEmail}`);
};

// ─── Graded (simple language, real data) ────────────────────────────────────

export interface JerryGradedParams {
  userEmail: string; userName: string; assignmentTitle: string; topic: string; score: number;
  correctCount: number; totalCount: number;
}

export const sendJerryGradedEmail = async (p: JerryGradedParams): Promise<void> => {
  const teacher: TeacherIdentity = pickRandomTeacher();
  let title: string, body: string;
  const pct = p.score;
  if (pct >= 80) {
    title = `Awesome work, ${p.userName}!`;
    body = `It's ${teacher.name} here. I just finished marking your ${p.assignmentTitle} — you got <strong>${p.correctCount} out of ${p.totalCount} right</strong>. That's seriously impressive!<br><br>You clearly understand ${p.topic} now. I'm going to give you something a bit harder next time to keep you on your toes.`;
  } else if (pct >= 50) {
    title = `Good effort, ${p.userName}!`;
    body = `It's ${teacher.name} here. I marked your ${p.assignmentTitle} — you got <strong>${p.correctCount} out of ${p.totalCount} right</strong>. You're definitely getting there!<br><br>The ones you missed tell me exactly what to practice next. I've already set up your next assignment to focus on those bits.`;
  } else {
    title = `Don't worry, ${p.userName} — we'll get there`;
    body = `It's ${teacher.name} here. I marked your ${p.assignmentTitle} — you got <strong>${p.correctCount} out of ${p.totalCount} right</strong>. Hey, ${p.topic} is genuinely tricky, and the fact that you tried it already says a lot.<br><br>I can see exactly which questions tripped you up. Your next one breaks those down into smaller, easier steps. You'll get the hang of it.`;
  }
  const content = `
    <div class="minimalistic">
      <h2>${title}</h2>
      <p>${body}</p>
      ${SIGN(teacher.name)}
    </div>`;
  await sendEmail({ from: teacher.from, to: p.userEmail, replyTo: teacher.replyTo, subject: title, html: createEmailTemplate(content) });
  logger.info('ProfessorJerry', `graded email (from ${teacher.name}) -> ${p.userEmail} (${pct}%)`);
};

// ─── Reminder (simple, personal, countdown) ──────────────────────────────────

export interface JerryReminderParams {
  userEmail: string; userName: string; assignmentId: string;
  assignmentTitle: string; topic: string; dueDate: Date; daysUntilDue: number;
}

export const sendJerryReminderEmail = async (p: JerryReminderParams): Promise<void> => {
  const teacher: TeacherIdentity = pickRandomTeacher();
  const d = p.daysUntilDue;
  let subject: string, body: string;

  if (d < 0) {
    const abs = Math.abs(d);
    subject = `Your ${p.topic} assignment is waiting`;
    body = `It's ${teacher.name} here. Your <strong>${p.topic}</strong> assignment is ${abs} day${abs === 1 ? '' : 's'} late — but don't stress. It's never too late. Even 5 minutes helps. Just open it and give it a go.`;
  } else if (d === 0) {
    subject = `Due today, ${p.userName}!`;
    body = `It's ${teacher.name} here. Your <strong>${p.topic}</strong> assignment is due <strong>today</strong>. No more putting it off — just 15 minutes and you're done. Go for it!`;
  } else if (d === 1) {
    subject = `Due tomorrow, ${p.userName}!`;
    body = `It's ${teacher.name} here. Your <strong>${p.topic}</strong> assignment is due <strong>tomorrow</strong>. 15 minutes — less time than you spend picking what to watch. You've got this.`;
  } else if (d <= 3) {
    subject = `${d} days left, ${p.userName}!`;
    body = `It's ${teacher.name} here. Your <strong>${p.topic}</strong> assignment is due in <strong>${d} days</strong> and it's just sitting there. I know, I know — procrastination. But getting it done now feels way better than rushing later.`;
  } else {
    subject = `Don't forget about this, ${p.userName}`;
    body = `It's ${teacher.name} here. Just a reminder — your <strong>${p.topic}</strong> assignment is due in <strong>${d} days</strong>. No rush, but doing a little bit now beats stressing about it the night before.`;
  }

  const content = `
    <div class="minimalistic">
      <h2>Hey ${p.userName}!</h2>
      <p>${body}</p>
      ${BTN(p.assignmentId)}
      <p>You've got this.</p>
      ${SIGN(teacher.name)}
    </div>`;
  await sendEmail({ from: teacher.from, to: p.userEmail, replyTo: teacher.replyTo, subject, html: createEmailTemplate(content) });
  logger.info('ProfessorJerry', `reminder email -> ${p.userEmail} (${d < 0 ? Math.abs(d) + 'd overdue' : d + 'd left'})`);
};
