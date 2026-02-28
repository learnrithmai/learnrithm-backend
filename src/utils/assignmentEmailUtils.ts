/**
 * Assignment Email Functions
 *
 * Handles all email communications for assignments:
 * - Initial assignment delivery
 * - Reminder emails
 * - Graded assignment notifications
 */

import { sendEmail, createEmailTemplate } from "./emailUtils";
import prisma from "@/config/db/prisma";
import logger from "@/utils/chalkLogger";
import { ENV } from "@/validations/envSchema";

export interface AssignmentEmailParams {
  userEmail: string;
  userName: string;
  assignmentId: string;
  assignmentTitle: string;
  courseName: string;
  dueDate: Date;
  submissionUrl: string;
}

/**
 * Send initial assignment email with submit button
 */
export const sendAssignmentEmail = async (params: AssignmentEmailParams): Promise<void> => {
  const { userEmail, userName, assignmentId, assignmentTitle, courseName, dueDate, submissionUrl } = params;

  const formattedDueDate = dueDate.toLocaleDateString('en-US', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: 'short'
  });

  const subject = `New Assignment: ${assignmentTitle}`;

  const content = `
    <div class="minimalistic">
      <h1>You've Got an Assignment!</h1>

      <p>Hey ${userName},</p>

      <p>Congratulations on completing <strong>${courseName}</strong>! Now let's put that knowledge to the test.</p>

      <p>I've prepared a practical assignment for you to reinforce what you've learned. This will help you:</p>

      <ul>
        <li>Apply your new skills to real-world scenarios</li>
        <li>Identify any areas that need reinforcement</li>
        <li>Get personalized feedback from our AI grader</li>
        <li>Earn recognition for your learning journey</li>
      </ul>

      <div class="details">
        <p><strong>Assignment:</strong> ${assignmentTitle}</p>
        <p><strong>Due Date:</strong> ${formattedDueDate}</p>
        <p><strong>Time to Complete:</strong> ~30-60 minutes</p>
      </div>

      <p>This assignment is designed to be completed in one focused session. Take your time, apply what you've learned, and submit when you're ready.</p>

      <div style="text-align: center; margin: 30px 0;">
        <a href="${submissionUrl}" class="button">Submit Your Assignment</a>
      </div>

      <p>Need help or have questions? Reply directly to this email and I'll assist you!</p>

      <div class="signature">
        <p>Good luck with your assignment,</p>
        <p>Peter</p>
        <p>Founder & CEO, Learnrithm AI</p>
      </div>
    </div>
  `;

  const mailOptions = {
    from: 'Learnrithm AI <noreply@learnrithm.com>',
    to: userEmail,
    subject,
    html: createEmailTemplate(content)
  };

  await sendEmail(mailOptions);

  // Update email sent timestamp
  await prisma.assignment.update({
    where: { id: assignmentId },
    data: { emailSentAt: new Date(), status: "sent" }
  });

  logger.info(`Assignment email sent to ${userEmail} for ${assignmentId}`);
};

/**
 * Send reminder email (3 days, 1 day, or due day)
 */
export const sendReminderEmail = async (
  params: AssignmentEmailParams,
  reminderType: '3-days' | '1-day' | 'due-day'
): Promise<void> => {
  const { userEmail, userName, assignmentTitle, dueDate, submissionUrl } = params;

  const formattedDueDate = dueDate.toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric'
  });

  const daysUntilDue = Math.ceil((dueDate.getTime() - new Date().getTime()) / (1000 * 60 * 60 * 24));

  let subject: string;
  let content: string;

  if (reminderType === '3-days') {
    subject = `Friendly Reminder: ${assignmentTitle}`;
    content = `
      <div class="minimalistic">
        <h1>3 Days Until Your Assignment is Due</h1>

        <p>Hey ${userName},</p>

        <p>Just a friendly reminder that you have <strong>3 days</strong> left to submit your assignment <strong>${assignmentTitle}</strong>.</p>

        <div class="details">
          <p><strong>Due Date:</strong> ${formattedDueDate}</p>
        </div>

        <p>Remember, this should only take 30-60 minutes to complete. You've got this!</p>

        <div style="text-align: center; margin: 30px 0;">
          <a href="${submissionUrl}" class="button">Start Your Assignment</a>
        </div>

        <div class="signature">
          <p>Keep learning strong,</p>
          <p>Peter</p>
        </div>
      </div>
    `;
  } else if (reminderType === '1-day') {
    subject = `Last Day: ${assignmentTitle}`;
    content = `
      <div class="minimalistic">
        <h1>Your Assignment is Due Tomorrow</h1>

        <p>Hey ${userName},</p>

        <p>This is your <strong>final reminder</strong> that <strong>${assignmentTitle}</strong> is due tomorrow!</p>

        <div class="details">
          <p><strong>Due Date:</strong> ${formattedDueDate}</p>
        </div>

        <p>Make sure to complete it today so you don't miss the deadline. It should only take 30-60 minutes.</p>

        <div style="text-align: center; margin: 30px 0;">
          <a href="${submissionUrl}" class="button">Complete Your Assignment</a>
        </div>

        <div class="signature">
          <p>You can do this!</p>
          <p>Peter</p>
        </div>
      </div>
    `;
  } else {
    subject = `Today is Due Day: ${assignmentTitle}`;
    content = `
      <div class="minimalistic">
        <h1>Your Assignment is Due Today</h1>

        <p>Hey ${userName},</p>

        <p>Just a quick note: <strong>${assignmentTitle}</strong> is due <strong>today</strong>!</p>

        <div class="details">
          <p><strong>Due:</strong> ${formattedDueDate}</p>
        </div>

        <p>Complete it now to ensure you get your AI-graded feedback. You've got 30-60 minutes - you can crush this!</p>

        <div style="text-align: center; margin: 30px 0;">
          <a href="${submissionUrl}" class="button" style="background-color: #ef4444;">Submit Now</a>
        </div>

        <div class="signature">
          <p>Time to shine!</p>
          <p>Peter</p>
        </div>
      </div>
    `;
  }

  const mailOptions = {
    from: 'Learnrithm AI <noreply@learnrithm.com>',
    to: userEmail,
    subject,
    html: createEmailTemplate(content)
  };

  await sendEmail(mailOptions);
  logger.info(`Reminder email sent to ${userEmail} for ${reminderType}`);
};

/**
 * Send graded assignment email with score and feedback
 */
export const sendGradedEmail = async (params: {
  userEmail: string;
  userName: string;
  assignmentTitle: string;
  score: number;
  resultsUrl: string;
  strengths: string[];
  improvements: string[];
  detailedFeedback: string;
  whereWentWrong?: string[];
  correctAnswer?: string;
}): Promise<void> => {
  const { userEmail, userName, assignmentTitle, score, resultsUrl, strengths, improvements, detailedFeedback, whereWentWrong, correctAnswer } = params;

  const subject = `Assignment Graded: ${assignmentTitle}`;

  const scoreColor = score >= 80 ? '#10b981' : score >= 60 ? '#f59e0b' : '#ef4444';
  const scoreMessage = score >= 80 ? 'Excellent work! 🎉' : score >= 60 ? 'Good effort! Keep it up.' : 'Keep practicing — you\'ll get there!';
  const passed = score >= 60;

  const strengthsList = strengths.map(s =>
    `<li style="margin-bottom:8px;color:#374151;">${s}</li>`
  ).join('');

  const improvementsList = improvements.map(i =>
    `<li style="margin-bottom:8px;color:#374151;">${i}</li>`
  ).join('');

  const whereWentWrongSection = (!passed && whereWentWrong && whereWentWrong.length > 0) ? `
    <h2 style="font-size:18px;font-weight:600;color:#dc2626;margin:24px 0 12px;">❌ Where You Went Wrong</h2>
    <ul style="padding-left:0;list-style:none;margin-bottom:20px;">
      ${whereWentWrong.map((m, i) => `<li style="display:flex;gap:10px;margin-bottom:10px;padding:10px;background:#fef2f2;border-radius:6px;border-left:4px solid #ef4444;">
        <strong style="color:#dc2626;min-width:24px;">#${i + 1}</strong>
        <span style="color:#374151;">${m}</span>
      </li>`).join('')}
    </ul>
  ` : '';

  const correctAnswerSection = (!passed && correctAnswer) ? `
    <h2 style="font-size:18px;font-weight:600;color:#059669;margin:24px 0 12px;">✅ Correct Answer / Model Answer</h2>
    <div style="background:#f0fdf4;padding:16px;border-radius:6px;border-left:4px solid #10b981;margin-bottom:20px;">
      <p style="color:#374151;line-height:1.6;margin:0;white-space:pre-wrap;">${correctAnswer}</p>
    </div>
    <p style="font-size:13px;color:#059669;margin-bottom:20px;">💡 Study this model answer and review the topic before your next attempt.</p>
  ` : '';

  const content = `
    <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#374151;line-height:1.6;">
      <h1 style="font-size:22px;font-weight:600;color:#111827;margin-bottom:20px;">Your Assignment Has Been Graded!</h1>

      <p style="margin-bottom:14px;">Hey ${userName},</p>

      <p style="margin-bottom:24px;">Your AI grader has reviewed <strong>${assignmentTitle}</strong>. Here's how you did:</p>

      <div style="text-align:center;margin:30px 0;padding:24px;background:#f9fafb;border-radius:8px;">
        <div style="font-size:64px;font-weight:700;color:${scoreColor};line-height:1;">
          ${score}<span style="font-size:28px;color:#9ca3af;">/100</span>
        </div>
        <p style="font-size:16px;color:#6b7280;margin:10px 0 0;">${scoreMessage}</p>
      </div>

      ${whereWentWrongSection}
      ${correctAnswerSection}

      <h2 style="font-size:18px;font-weight:600;color:#111827;margin:24px 0 12px;">What You Did Well</h2>
      <ul style="padding-left:20px;margin-bottom:20px;">
        ${strengthsList}
      </ul>

      <h2 style="font-size:18px;font-weight:600;color:#111827;margin:24px 0 12px;">Areas to Improve</h2>
      <ul style="padding-left:20px;margin-bottom:20px;">
        ${improvementsList}
      </ul>

      <h2 style="font-size:18px;font-weight:600;color:#111827;margin:24px 0 12px;">Detailed Feedback</h2>
      <p style="margin-bottom:24px;color:#374151;">${detailedFeedback}</p>

      <div style="text-align:center;margin:32px 0;">
        <a href="${resultsUrl}" style="display:inline-block;background-color:#4f46e5;color:#ffffff;padding:14px 28px;border-radius:6px;text-decoration:none;font-weight:600;font-size:15px;">View Detailed Results →</a>
      </div>

      <p style="color:#374151;margin-bottom:24px;">Review your detailed results page for in-depth guidance and study recommendations.</p>

      <div style="margin-top:32px;border-top:1px solid #e5e7eb;padding-top:20px;">
        <p style="margin-bottom:4px;color:#374151;">Keep learning strong,</p>
        <p style="margin-bottom:4px;font-weight:600;color:#111827;">Peter</p>
        <p style="color:#6b7280;font-size:14px;">Founder & CEO, Learnrithm AI</p>
      </div>
    </div>
  `;

  const mailOptions = {
    from: 'Learnrithm AI <noreply@learnrithm.com>',
    to: userEmail,
    subject,
    html: createEmailTemplate(content)
  };

  await sendEmail(mailOptions);
  logger.info(`Graded email sent to ${userEmail} for assignment - Score: ${score}`);
};
