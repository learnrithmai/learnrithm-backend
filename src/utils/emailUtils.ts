import { transporter } from "@/config/email/nodemailConfig";
import logger from "@/utils/chalkLogger";
import { ENV } from "@/validations/envSchema";
import { format } from "date-fns";
import nodemailer, { SendMailOptions, SentMessageInfo } from "nodemailer";
import { Attachment } from "nodemailer/lib/mailer";
import { STANDARD_FROM_ADDRESS } from "@/config/email/emailConstants";
import { TEACHER_REPLY_TO, pickRandomTeacher } from "@/services/email/teacherIdentity";
import { isEmailSuppressed, isEmailUnsubscribed } from "@/services/email/emailSuppression";
import { evaluateSend, isEssentialOnlyMode, EmailKind } from "@/services/email/emailGate";
import { unsubUrls, LIST_UNSUBSCRIBE_MAILTO } from "@/services/email/unsubscribeToken";
import dns from 'dns';
import { promisify } from 'util';
import * as path from 'path';
import * as fs from 'fs';

// Promisify DNS lookup
const lookup = promisify(dns.lookup);

type User = {
  name: string;
  email: string;
  country?: string | null;
  userType?: string | null;
  whoAreYou?: string | null;
  howDidYouFindUs?: string | null;
  image?: string | null;
  age?: number | null;
  password?: string | null;
  method?: string;
};

// Get environment configuration
const getNodeEnv = (): string => {
  // Check process.env.NODE_ENV first
  if (typeof process !== 'undefined' && process?.env?.NODE_ENV) {
    return process.env.NODE_ENV;
  }

  // Fall back to ENV.NODE_ENV
  const envNodeEnv = (ENV as { NODE_ENV?: string }).NODE_ENV;
  if (envNodeEnv === 'development' || envNodeEnv === 'production' || envNodeEnv === 'test') {
    return envNodeEnv;
  }

  // Default to development if nothing else is set
  return 'development';
};

const nodeEnv = getNodeEnv();
const isTestEnv = nodeEnv === 'test';

// Always verify SMTP in non-test environments, including production
const shouldVerifySmtp = !isTestEnv;

// Verify email connectivity on startup in all non-test environments
if (shouldVerifySmtp) {
  const formattedDate = format(new Date(), "yyyy-MM-dd HH:mm:ss");

  // Log ZeptoMail configuration on startup
  logger.info("EMAIL", `=== Email Service Initialization (${nodeEnv.toUpperCase()}) ===`);
  logger.info("EMAIL", `SMTP Configuration:`);
  logger.info("EMAIL", `- Host: ${ENV.EMAIL_SMTP_HOST || "smtp.zeptomail.com"}`);
  logger.info("EMAIL", `- Port: ${ENV.EMAIL_SMTP_PORT || "587"}`);
  logger.info("EMAIL", `- Username: ${ENV.EMAIL_SMTP_USERNAME || "emailapikey"}`);
  logger.info("EMAIL", `- Password: ${ENV.EMAIL_SMTP_PASSWORD ? "[CONFIGURED]" : "[MISSING - EMAILS WILL FAIL]"}`);
  logger.info("EMAIL", `- Domain: learnrithm.com`);

  // Verify SMTP connection
  const verifySMTP = async () => {
    try {
      await transporter.verify();
      logger.info("EMAIL", `✅ Successfully connected to email server at ${formattedDate}`);
      return true;
    } catch (err) {
      const error = err as Error;
      logger.error(
        "EMAIL",
        `❌ Failed to connect to email server at ${formattedDate}: ${error.message || 'Unknown error'}`,
        { error: error.stack }
      );
      return false;
    }
  };

  // Run verification immediately and log result
  verifySMTP().then(success => {
    if (!success) {
      logger.warn("EMAIL", "Email service is not properly configured. Email sending will fail!");
    }
  });
}

/**
 * Send an email using the transporter
 * @param {SendMailOptions} mailOptions
 * @returns {Promise<any>}
 */

const resolveHost = async (hostname: string, maxRetries = 3): Promise<string> => {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      logger.info(`[EMAIL] 🔍 Resolving DNS for ${hostname} (attempt ${attempt}/${maxRetries})`);
      const { address } = await lookup(hostname);
      logger.info(`[EMAIL] ✅ Resolved ${hostname} to ${address}`);
      return address;
    } catch (error: unknown) {
      const errorMessage = (error as Error)?.message || 'Unknown error';
      logger.error(`[EMAIL] ❌ DNS resolution failed (attempt ${attempt}): ${errorMessage}`);
      if (attempt === maxRetries) throw error;
      await new Promise(resolve => setTimeout(resolve, 1000 * attempt));
    }
  }
  throw new Error(`Failed to resolve ${hostname} after ${maxRetries} attempts`);
};

/** Fake-success info for gate-suppressed sends — callers proceed unchanged. */
const fakeSendInfo = (response: string, from: string, to: string): SentMessageInfo =>
  ({
    messageId: `gate-${Date.now()}`,
    accepted: [] as string[],
    rejected: [to],
    response,
    envelope: { from, to },
    messageTime: Date.now(),
    messageSize: 0,
  }) as unknown as SentMessageInfo;

export const sendEmail = async (
  mailOptions: SendMailOptions,
  opts?: { retries?: number; kind?: EmailKind }
): Promise<SentMessageInfo | null> => {
  const retries = opts?.retries ?? 3;
  const env = getNodeEnv();
  const isTestEnv = env === 'test';
  const isDevEnv = env === 'development';

  // Don't attempt to send real emails in test environment
  if (isTestEnv) {
    logger.info('[EMAIL] Test environment - email sending disabled');
    return {
      messageId: `test-${Date.now()}`,
      accepted: [],
      rejected: [],
      response: '250 2.0.0 Test mode - email not actually sent',
      envelope: {
        from: mailOptions.from as string || '',
        to: Array.isArray(mailOptions.to) ? mailOptions.to : [mailOptions.to as string],
      },
      messageTime: Date.now(),
      messageSize: 0,
    };
  }

  // Check SMTP configuration
  if (!ENV.EMAIL_SMTP_USERNAME || !ENV.EMAIL_SMTP_PASSWORD) {
    const errorMsg = '❌ SMTP credentials not configured - email sending disabled';
    logger.error(`[EMAIL] ${errorMsg}`);
    if (isDevEnv) {
      logger.warn('[EMAIL] Running in development mode without SMTP config - simulating success');
      return {
        messageId: `simulated-${Date.now()}`,
        accepted: Array.isArray(mailOptions.to) ? mailOptions.to : [mailOptions.to as string],
        rejected: [],
        response: '250 2.0.0 Development mode - email not actually sent',
        envelope: {
          from: mailOptions.from as string || STANDARD_FROM_ADDRESS,
          to: Array.isArray(mailOptions.to) ? mailOptions.to : [mailOptions.to as string],
        },
        messageTime: Date.now(),
        messageSize: 0,
      };
    }
    throw new Error('SMTP credentials not configured');
  }

  // --- Send gate (services/email/emailGate.ts) ---
  // Layers: bounce/complaint suppression (always blocks) → unsubscribe
  // (blocks non-essential only) → EMAIL_ESSENTIAL_ONLY recovery switch
  // (blocks "standard" kinds; Jerry/teacher-pool/assignment mail ships via
  // push instead). Suppressed sends return fake-success so caller flows are
  // unaffected. The kind is chosen at each call site: essential wrappers and
  // the data-export controller pass "essential"; analytics reports pass
  // "internal"; everything else defaults to "standard".
  const kind: EmailKind = opts?.kind ?? "standard";
  const firstTo = (Array.isArray(mailOptions.to) ? String(mailOptions.to[0]) : String(mailOptions.to ?? "")).trim().toLowerCase();
  if (firstTo) {
    const [hardSuppressed, unsubscribed] = await Promise.all([
      isEmailSuppressed(firstTo),
      isEmailUnsubscribed(firstTo),
    ]);
    const decision = evaluateSend(kind, {
      hardSuppressed,
      unsubscribed,
      essentialOnly: isEssentialOnlyMode(),
    });
    if (!decision.allow) {
      logger.warn(
        `[EMAIL] ⛔ Gate blocked ${kind} email to ${firstTo} (${decision.reason}) — subject: ${mailOptions.subject}`,
      );
      return fakeSendInfo(`250 2.0.0 gate: ${decision.reason}`, mailOptions.from as string || "", firstTo);
    }

    // RFC 8058 unsubscribe headers — Google/Yahoo bulk-sender requirement.
    if (firstTo.includes("@")) {
      const { oneClickUrl } = unsubUrls(firstTo);
      mailOptions.headers = {
        ...((mailOptions.headers as Record<string, string>) ?? {}),
        "List-Unsubscribe": `<${oneClickUrl}>, ${LIST_UNSUBSCRIBE_MAILTO}`,
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
      };

      // Visible unsubscribe link appended to the rendered body of essential
      // mail (done here, once, so every template gets it for free).
      if (kind === "essential" && typeof mailOptions.html === "string") {
        mailOptions.html = mailOptions.html.replace(
          /<\/body>/i,
          `<div style="text-align:center;padding:16px;color:#9ca3af;font-size:12px;"><a href="${unsubUrls(firstTo).linkUrl}" style="color:#9ca3af;">Unsubscribe</a></div></body>`,
        );
      }
    }
  }

  const attemptSend = async (attempt = 1): Promise<SentMessageInfo | null> => {
    try {
      logger.info(`[EMAIL] 🔍 Attempting to send email (attempt ${attempt}/${retries})`);
      logger.info(`[EMAIL] 📧 To: ${mailOptions.to}, Subject: ${mailOptions.subject}`);

      // Set the from address
      mailOptions.from = mailOptions.from || STANDARD_FROM_ADDRESS;

      // Resolve hostname before attempting to connect
      const host = ENV.EMAIL_SMTP_HOST || "smtp.zeptomail.com";

      try {
        await resolveHost(host);
      } catch (error: unknown) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        logger.error(`[EMAIL] ⚠️ DNS resolution failed: ${errorMessage}`);
        if (attempt >= retries) throw error;
      }

      // Verify connection with timeout
      logger.info('[EMAIL] 🔄 Verifying SMTP connection...');
      try {
        await Promise.race([
          transporter.verify(),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error('SMTP verification timeout')), 10000)
          )
        ]);
        logger.info('[EMAIL] ✅ SMTP Connection verified');
      } catch (error: unknown) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        logger.error(`[EMAIL] ⚠️ SMTP verification failed: ${errorMessage}`);
        if (attempt >= retries) throw error;
      }

      // Send the email with timeout
      logger.info('[EMAIL] 📤 Sending email...');
      const result = await Promise.race([
        transporter.sendMail(mailOptions),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('SMTP send timeout')), 30000)
        )
      ]);

      logger.info(`[EMAIL] ✅ Email sent successfully (Message ID: ${result.messageId})`);
      return result;
    } catch (error) {
      const err = error as Error & {
        code?: string;
        response?: string;
        command?: string;
        responseCode?: number;
        stack?: string;
      };

      logger.error(`[EMAIL] ❌ Attempt ${attempt} failed: ${err.message}`);

      // Don't retry on permanent errors
      if (isPermanentError(err)) {
        logger.error('[EMAIL] ⚠️ Permanent error detected, not retrying');
        return null;
      }

      if (attempt >= retries) {
        logger.error('[EMAIL] ❌ All retry attempts exhausted');

        if (isDevEnv) {
          logger.warn('[EMAIL] 🚨 In development mode - simulating successful email delivery');
          return {
            messageId: `simulated-${Date.now()}`,
            accepted: Array.isArray(mailOptions.to) ? mailOptions.to : [mailOptions.to as string],
            rejected: [],
            response: '250 2.0.0 Development mode - email not actually sent',
            envelope: {
              from: mailOptions.from as string || STANDARD_FROM_ADDRESS,
              to: Array.isArray(mailOptions.to) ? mailOptions.to : [mailOptions.to as string],
            },
            messageTime: Date.now(),
            messageSize: 0,
          };
        }

        // In production, throw the error to be handled by the application
        throw new Error(`Failed to send email after ${retries} attempts: ${err.message}`);
      }

      // Wait before retrying (exponential backoff with jitter)
      const baseDelay = Math.min(1000 * Math.pow(2, attempt), 30000);
      const jitter = Math.random() * 1000; // Add up to 1s jitter
      const delay = Math.floor(baseDelay + jitter);

      logger.info(`[EMAIL] ⏳ Retrying in ${delay}ms...`);
      await new Promise(resolve => setTimeout(resolve, delay));

      return attemptSend(attempt + 1);
    }
  };

  try {
    return await attemptSend(1);
  } catch (error) {
    logger.error(`[EMAIL] ❌ Unhandled email error: ${(error as Error).message}`);
    return null;
  }
};

// Helper function to determine if an error is permanent
function isPermanentError(error: Error): boolean {
  const permanentErrorCodes = [
    'EAUTH', // Authentication error
    'EENVELOPE', // Envelope error
    'EMESSAGE', // Message error
    'EENVELOPE', // Envelope error
    'ETIMEDOUT', // Connection timeout
    'ECONNECTION', // Connection error
    'EDNS' // DNS error
  ];

  return permanentErrorCodes.some(code =>
    error.message.includes(code) ||
    (error as Error & { code?: string }).code === code ||
    (error as Error & { responseCode?: string }).responseCode === code
  );
}

// Common email template styles
const emailStyles = `
  <style>
    @media only screen and (max-width: 620px) {
      .container {
        width: 100% !important;
        padding: 0 !important;
      }
      .content {
        padding: 0 !important;
      }
    }
    body {
      margin: 0;
      padding: 0;
      background-color: #f9fafb;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
      color: #374151;
      line-height: 1.5;
    }
    .container {
      max-width: 600px;
      margin: 0 auto;
      padding: 20px;
    }
    .header {
      text-align: center;
      padding: 20px 0;
    }
    .logo {
      max-width: 180px;
      height: auto;
    }
    .content {
      background-color: #ffffff;
      padding: 30px;
      border-radius: 4px;
    }
    .title {
      color: #111827;
      font-size: 24px;
      font-weight: 600;
      margin-bottom: 20px;
    }
    .text {
      color: #374151;
      font-size: 16px;
      line-height: 1.6;
      margin-bottom: 20px;
    }
    .button {
      display: inline-block;
      background-color: #4f46e5;
      color: #ffffff;
      padding: 12px 24px;
      border-radius: 4px;
      text-decoration: none;
      font-weight: 500;
      margin: 20px 0;
    }
    .footer {
      text-align: center;
      padding: 20px;
      color: #6b7280;
      font-size: 14px;
      margin-top: 20px;
    }
    .details {
      background-color: #f3f4f6;
      padding: 15px;
      border-radius: 4px;
      margin: 15px 0;
    }
    .details p {
      margin: 8px 0;
    }
    /* Minimalistic styles */
    .minimalistic {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
      color: #374151;
      line-height: 1.6;
    }
    .minimalistic h1 {
      font-size: 24px;
      font-weight: 600;
      margin-bottom: 24px;
      color: #111827;
    }
    .minimalistic p {
      margin-bottom: 16px;
    }
    .minimalistic ul {
      margin-bottom: 16px;
      padding-left: 20px;
    }
    .minimalistic li {
      margin-bottom: 8px;
    }
    .minimalistic .signature {
      margin-top: 24px;
    }
    .minimalistic .signature p {
      margin-bottom: 4px;
    }
  </style>
`;

// Helper function to create email template
export const createEmailTemplate = (content: string) => {
  let logoDataUrl = '';

  try {
    // Try to load the logo from the public directory
    const logoPath = path.join(process.cwd(), 'public', 'images', 'Full logo.png');
    if (fs.existsSync(logoPath)) {
      const logoBuffer = fs.readFileSync(logoPath);
      const base64Logo = logoBuffer.toString('base64');
      const logoMimeType = 'image/png';
      logoDataUrl = `data:${logoMimeType};base64,${base64Logo}`;
    } else {
      // Fallback to a placeholder if logo is not found
      logger.warn('Logo file not found at path:', logoPath);
      logoDataUrl = 'https://via.placeholder.com/200x50?text=Learnrithm+Logo';
    }
  } catch (error) {
    logger.error('Error loading logo:', String(error));
    logoDataUrl = 'https://via.placeholder.com/200x50?text=Learnrithm+Logo';
  }

  return `
  <!DOCTYPE html>
  <html>
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>Learnrithm AI</title>
      ${emailStyles}
    </head>
    <body>
      <div class="container">
        <div class="header">
          <img src="${logoDataUrl}" alt="Learnrithm Logo" style="max-width: 200px; height: auto; margin: 0 auto 20px; display: block;">
        </div>
        <div class="content">
          ${content}
        </div>
        <div class="footer">
          <p style="margin: 0 0 8px;">Need help or have questions? <a href="https://meetings.learnrithm.com/customers" style="color: #4f46e5; font-weight: 600;">Talk to a member of our team</a> — we're happy to help.</p>
          <p>  ${new Date().getFullYear()} Learnrithm AI. All rights reserved.</p>
        </div>
      </div>
    </body>
  </html>
`;
}

/**
 * Send reset password email
 * @param {User} user
 * @param {string} token
 * @returns {Promise<void>}
 */
export const sendResetPasswordEmail = async (
  user: User,
  token: string,
): Promise<void> => {
  const subject = "Reset Your Learnrithm AI Password";
  const resetPasswordUrl = `${ENV.CLIENT_URL}/auth/reset-password?token=${token}`;
  const content = `
    <div class="minimalistic">
      <h1>Reset Your Password</h1>
      
      <p>Hey there,</p>
      
      <p>It's Peter here, the Founder and CEO of Learnrithm AI. I noticed you requested to reset your password for your Learnrithm account.</p>
      
      <p>No worries! These things happen to all of us. To reset your password, simply click the button below:</p>
      
      <div style="text-align: center; margin: 30px 0;">
        <a href="${resetPasswordUrl}" class="button">Reset Password</a>
      </div>
      
      <p>This link will expire in 60 minutes for security reasons. If you didn't request this password reset, you can safely ignore this email and your password will remain unchanged.</p>
      
      <p>If you're having trouble with the button above, you can also copy and paste this link into your browser:</p>
      <p style="word-break: break-all; font-size: 14px; color: #6b7280;">${resetPasswordUrl}</p>
      
      <div class="signature">
        <p>Best regards,</p>
        <p>Peter</p>
        <p>Founder & CEO, Learnrithm AI</p>
      </div>
    </div>
  `;

  // Use hosted logo URL
  const attachments: Attachment[] = [];

  const mailOptions: SendMailOptions = {
    from: 'Learnrithm AI <noreply@learnrithm.com>',
    to: user.email,
    subject,
    html: createEmailTemplate(content),
    attachments,
  };

  const mailInfo = await sendEmail(mailOptions, { kind: "essential" });
  console.log("Message: %s", JSON.stringify(mailInfo));
  logger.info(
    `An e-mail has been sent to ${user.email} with further instructions.`,
  );
};

/**
 * Send successful reset password email
 * @param {User} user
 * @returns {Promise<void>}
 */
export const sendSuccessResetPasswordEmail = async (
  user: User,
): Promise<void> => {
  const subject = "Password Reset Successfully";
  const content = `
    <h1 class="title">Password Reset Successful</h1>
    <p class="text">Hey ${user.name}!</p>
    <p class="text">This is a confirmation that the password for your account ${user.email} has been successfully reset.</p>
    <p class="text">If you did not request this, please contact us immediately.</p>
  `;

  // Use hosted logo URL
  const attachments: Attachment[] = [];

  const mailOptions: SendMailOptions = {
    from: 'Learnrithm AI <noreply@learnrithm.com>',
    to: user.email,
    subject,
    html: createEmailTemplate(content),
    attachments,
  };

  const mailInfo = await sendEmail(mailOptions, { kind: "essential" });
  console.log("Message: %s", JSON.stringify(mailInfo));
  logger.info(
    `An e-mail has been sent to ${user.email} with further instructions.`,
  );
};

/**
 * Send verification email
 * @param {User} user
 * @param {string} token
 * @returns {Promise<any>}
 */
export const sendVerificationEmail = async (
  user: User,
  token: string,
): Promise<nodemailer.SentMessageInfo> => {
  console.log(`[VERIFICATION] Preparing verification email for ${user.email}`);

  try {
    const subject = "Verify Your Learnrithm AI Account";
    const verificationUrl = `${ENV.CLIENT_URL}/auth/verify-email?token=${token}`;

    console.log(`[VERIFICATION] Using verification URL: ${verificationUrl}`);

    const content = `
      <div class="minimalistic">
        <h1>Verify Your Email Address</h1>
        
        <p>Hey there,</p>
        
        <p>Its Peter here, the Founder and CEO of Learnrithm AI. Thanks for signing up for Learnrithm AI! To get started with your learning journey, we need to verify your email address.</p>
        
        <p>Please click the button below to verify your account:</p>
        
        <div style="text-align: center; margin: 30px 0;">
          <a href="${verificationUrl}" class="button">Verify Email Address</a>
        </div>
        
        <p>If you didn't create an account with Learnrithm AI, you can safely ignore this email.</p>
        
        <div class="signature">
          <p>Best regards,</p>
          <p>Peter</p>
          <p>Founder & CEO, Learnrithm AI</p>
        </div>
      </div>
    `;

    // Using hosted logo URL
    const attachments: Attachment[] = [];

    const mailOptions: SendMailOptions = {
      from: '"Learnrithm AI" <noreply@learnrithm.com>',
      to: user.email,
      subject,
      html: createEmailTemplate(content),
      attachments,
    };

    const mailInfo = await sendEmail(mailOptions, { kind: "essential" });
    console.log(`[VERIFICATION] ✅ Verification email sent successfully to ${user.email}`);
    logger.info(`An e-mail has been sent to ${user.email} with verification instructions.`);
    return mailInfo;
  } catch (error) {
    const err = error as Error;
    console.error(`[VERIFICATION] ❌ Failed to send verification email to ${user.email}: ${err.message || 'Unknown error'}`);
    console.error(`[VERIFICATION] Error details:`, err);

    // For development, don't fail the application when emails don't send
    if (ENV.NODE_ENV === 'development') {
      console.log('[VERIFICATION] In development mode. Continuing despite email failure.');
      return {
        messageId: 'error-dev-mode-continue',
        error: err.message || 'Unknown error',
        status: 'failed but continuing'
      };
    }

    throw error;
  }
};

/**
 * Send welcome email upon user registration
 * @param {User} user
 * @returns {Promise<void>}
 */
export const sendRegisterEmail = async (user: User): Promise<void> => {
  const subject = "Welcome to Learnrithm AI";
  const content = `
    <div class="minimalistic">
      <h1>Welcome to Learnrithm AI!</h1>
      
      <p>Hey there,</p>
      
      <p>I'm Peter, the founder of Learnrithm AI, and I just wanted to say a big welcome!</p>
      
      <p>We built Learnrithm to make learning easier, faster, and more enjoyable. Whether you're struggling with a subject or just looking to pick up something new, our AI Teacher and Quiz tools are here to support you every step of the way.</p>
      
      <p>You're now part of a growing community of learners who are using AI to study smarter. We're constantly improving the platform based on your feedback, so feel free to reply to this email and let me know:</p>
      <ul>
        <li>What subject are you currently focused on?</li>
        <li>What would make Learnrithm even better for you?</li>
      </ul>
      
      <p>I'm really excited to have you with us—and I can't wait to see what you'll learn!</p>
      
      <div class="signature">
        <p>Talk soon,</p>
        <p>Peter</p>
        <p>Founder & CEO, Learnrithm AI</p>
      </div>
    </div>
  `;

  const attachments: Attachment[] = [];

  const mailOptions: SendMailOptions = {
    from: 'Learnrithm AI <noreply@learnrithm.com>',
    to: user.email,
    subject,
    html: createEmailTemplate(content),
    attachments,
  };

  const mailInfo = await sendEmail(mailOptions, { kind: "essential" });
  console.log("Message: %s", JSON.stringify(mailInfo));
  logger.info(`A welcome email has been sent to ${user.email}`);
};

/**
 * Send social channels invitation email
 * @param {User} user
 * @returns {Promise<void>}
 */
export const sendSocialChannelsInvitationEmail = async (user: User): Promise<void> => {
  // Extract all available user information for personalization
  const { name, country, userType, howDidYouFindUs } = user;

  // Define personalized greeting based on time of day
  const hour = new Date().getHours();
  let timeBasedGreeting = "Hey";
  if (hour < 12) timeBasedGreeting = "Good morning";
  else if (hour < 18) timeBasedGreeting = "Good afternoon";
  else timeBasedGreeting = "Good evening";

  // Personalize content based on country if available
  let countryMessage = "";
  if (country) {
    countryMessage = `It's amazing to have someone from ${country} join our global community! Our learners span across 50+ countries, and your perspective will be valuable.`;
  }

  // Personalize content based on user type if available
  let userTypeMessage = "";
  if (userType) {
    if (userType.toLowerCase().includes("student")) {
      userTypeMessage = "As a student, you'll find our Discord especially helpful for study groups, exam prep resources, and connecting with peers who are learning similar subjects.";
    } else if (userType.toLowerCase().includes("professional")) {
      userTypeMessage = "As a professional, our community offers networking opportunities, industry discussions, and ways to apply what you learn to real-world challenges in your field.";
    } else if (userType.toLowerCase().includes("educator")) {
      userTypeMessage = "As an educator, you'll discover how others are incorporating AI into their teaching methods and find resources to enhance your curriculum.";
    } else {
      userTypeMessage = "Your unique background will bring valuable insights to our diverse community of learners!";
    }
  }

  // Personalize based on how they found us
  let discoveryMessage = "";
  if (howDidYouFindUs && howDidYouFindUs !== "Not specified") {
    discoveryMessage = `I noticed you found us through ${howDidYouFindUs}. Many of our most engaged community members came from there too!`;
  }

  // Current date for relevance
  const currentDate = new Date();
  const isJune = currentDate.getMonth() === 5; // June is month 5 (zero-indexed)

  // Seasonal message
  let seasonalMessage = "";
  if (isJune) {
    seasonalMessage = "By the way, June is our 'Community Collaboration Month' where we highlight projects and collaborations from our members. Perfect timing to join!";
  }

  const subject = "Join Our Learnrithm AI Community!";
  const content = `
    <div class="minimalistic">
      <h1>Let's Connect, ${name}!</h1>
      
      <p>${timeBasedGreeting} ${name},</p>
      
      <p>Peter here – founder of Learnrithm AI. I personally wanted to invite you to our learning communities!</p>
      
      ${countryMessage ? `<p>${countryMessage}</p>` : ''}
      
      ${discoveryMessage ? `<p>${discoveryMessage}</p>` : ''}
      
      <p>I created these community spaces because I firmly believe that learning together is more effective (and a lot more fun!) than learning alone. Our members are sharing insights, helping each other, and making connections that go beyond just education.</p>
      
      ${userTypeMessage ? `<p>${userTypeMessage}</p>` : ''}
      
      ${seasonalMessage ? `<p>${seasonalMessage}</p>` : ''}
      
      <p>Here's what you'll get when you join:</p>
      <ul>
        <li>Learning tips and strategies from other students</li>
        <li>Exclusive content and resources I only share with community members</li>
        <li>Early access to new features (our community members test everything first!)</li>
        <li>Direct support from me and my team when you need help</li>
        <li>Meaningful connections with like-minded learners around the world</li>
      </ul>
      
      <div style="text-align: center; margin: 30px 0;">
        <a href="https://discord.gg/mDpdEjGGpJ" class="button" style="background-color: #5865F2; margin-right: 10px;">Join Our Discord</a>
        <a href="https://whatsapp.com/channel/0029Var9cUOBvvsnbSVAY141" class="button" style="background-color: #25D366;">Join Our WhatsApp</a>
      </div>
      
      <p>I personally check in with both communities daily, and I can't wait to welcome you there! If you have any questions before joining, just hit reply – this email comes straight to me.</p>
      
      <div class="signature">
        <p>Looking forward to seeing you,</p>
        <p>Peter</p>
        <p>Founder & CEO, Learnrithm AI</p>
        <p><small>P.S. The communities are completely optional, but they're where the magic happens! Hope to see you there.</small></p>
      </div>
    </div>
  `;

  const attachments: Attachment[] = [];

  const mailOptions: SendMailOptions = {
    from: 'Learnrithm AI <noreply@learnrithm.com>',
    to: user.email,
    subject,
    html: createEmailTemplate(content),
    attachments,
  };

  const mailInfo = await sendEmail(mailOptions, { kind: "essential" });
  console.log("Social channels invitation email sent: %s", JSON.stringify(mailInfo));
  logger.info(`A social channels invitation email has been sent to ${user.email}`);
};

// Define a union type for subscription events
export type SubscriptionEvent =
  | "subscription_created"
  | "subscription_updated"
  | "subscription_cancelled"
  | "subscription_expired"
  | "subscription_payment_success"
  | "subscription_payment_failed"
  | "subscription_payment_refunded";

export interface PaymentDetails {
  product: string;
  id: string;
  orderAmount?: number;
  orderDate?: string | Date;
  cardBrand?: string;
  cardLastFour?: string;
  country?: string;
  trialEndsAt?: string | Date;
  subscriptionRenewsAt?: string | Date;
  status?: string;
}

// This interface holds the email content
export interface EmailContent {
  subject: string;
  body: string;
}

// Helper to dynamically generate email content based on the event
const getEmailContent = (
  event: SubscriptionEvent,
  user: User,
  details: PaymentDetails
): EmailContent => {
  const formatDate = (date?: string | Date) =>
    date ? format(new Date(date), "yyyy-MM-dd") : "N/A";

  switch (event) {
    case "subscription_created":
      return {
        subject: `Thank You For Your Payment!!!!`,
        body: `
          <div class="minimalistic">
            <h1>Its Time To Learn</h1>
            
            <p>Hey ${user.name},</p>
            
            <p>I'm Peter, the Founder and CEO of Learnrithm AI, and I'm so excited to welcome you to our application! Your decision to join ${details.product} means a lot to us, and I wanted to personally reach out to say thank you.</p>
            
            <p>I started Learnrithm AI with a simple mission: to make learning easier, more fun, and more effective for everyone. Your subscription helps us continue this mission and improve our platform every day.</p>
            
            <p>Here's what you can expect from your subscription:</p>
            <ul>
              <li>Ability To Learn Any Subject You Want</li>
              <li>Access to all our Study Modes</li>
              <li>Direct Support from our team</li>
              <li>New features and updates</li>
            </ul>
            
            <p>Your subscription details:</p>
            <div class="details">
              <p><strong>Order ID:</strong> ${details.id}</p>
              <p><strong>Order Date:</strong> ${formatDate(details.orderDate)}</p>
              <p><strong>Order Amount:</strong> ${details.orderAmount || "N/A"}</p>
              <p><strong>Card Brand:</strong> ${details.cardBrand || "N/A"}</p>
              <p><strong>Card Last Four:</strong> ${details.cardLastFour || "N/A"}</p>
              <p><strong>Trial Ends:</strong> ${formatDate(details.trialEndsAt)}</p>
              <p><strong>Renewal Date:</strong> ${formatDate(details.subscriptionRenewsAt)}</p>
              <p><strong>Order Status:</strong> ${details.status || "N/A"}</p>
            </div>
            
            <div style="text-align: center; margin: 30px 0;">
              <a href="https://app.learnrithm.com/profile" class="button" style="background-color: #4f46e5; color: #ffffff; padding: 12px 24px; border-radius: 4px; text-decoration: none; font-weight: 500;">Manage Your Profile & Subscription</a>
            </div>
            
            <p>I'd love to hear about your learning goals! What are you most excited to learn? Feel free to reach out to me directly on X (Twitter) - I read and respond to every message personally. I'm always here to help and would love to connect with you!</p>
            
            <p>Welcome aboard!</p>
            
            <div class="signature">
              <p>Warmly,</p>
              <p>Peter</p>
              <p>Founder & CEO, Learnrithm AI</p>
            </div>
            
            <div class="social-links">
              <p>Connect with me personally:</p>
              <p>X (Twitter): <a href="https://x.com/peterlovescode">@peterlovescode</a> - I respond to every message!</p>
              <p>LinkedIn: <a href="https://www.linkedin.com/in/peterokafor">Peter Okafor</a></p>
              <p>Follow Learnrithm AI:</p>
              <p>Instagram: <a href="https://instagram.com/learnrithm">@learnrithm</a></p>
              <p>Twitter: <a href="https://twitter.com/learnrithmai">@learnrithmai</a></p>
            </div>
          </div>
        `,
      };

    case "subscription_updated":
      return {
        subject: `Your ${details.product} Journey Continues!`,
        body: `
          <div class="minimalistic">
            <h1>Your Learning Journey Continues!</h1>
            
            <p>Hey ${user.name},</p>
            
            <p>It's Peter here! I wanted to personally let you know that we've updated your ${details.product} subscription. Your continued trust in Learnrithm AI means the world to us!</p>
            
            <p>Here are the details of your updated subscription:</p>
            <div class="details">
              <p><strong>Order ID:</strong> ${details.id}</p>
              <p><strong>Status:</strong> ${details.status || "N/A"}</p>
              <p><strong>New Renewal Date:</strong> ${formatDate(details.subscriptionRenewsAt)}</p>
            </div>
            
            <div style="text-align: center; margin: 30px 0;">
              <a href="https://app.learnrithm.com/profile" class="button" style="background-color: #4f46e5; color: #ffffff; padding: 12px 24px; border-radius: 4px; text-decoration: none; font-weight: 500;">Manage Your Profile & Subscription</a>
            </div>
            
            <p>How's your learning journey going? I'd love to hear about your progress and any feedback you might have. Your success is our success! Feel free to reach out to me directly on X (Twitter) - I read and respond to every message personally.</p>
            
            <div class="signature">
              <p>Warmly,</p>
              <p>Peter</p>
              <p>Founder & CEO, Learnrithm AI</p>
            </div>
            
            <div class="social-links">
              <p>Connect with me personally:</p>
              <p>X (Twitter): <a href="https://x.com/peterlovescode">@peterlovescode</a> - I respond to every message!</p>
              <p>LinkedIn: <a href="https://www.linkedin.com/in/peterokafor">Peter Okafor</a></p>
              <p>Follow Learnrithm AI:</p>
              <p>Instagram: <a href="https://instagram.com/learnrithm">@learnrithm</a></p>
              <p>Twitter: <a href="https://twitter.com/learnrithmai">@learnrithmai</a></p>
            </div>
          </div>
        `,
      };

    case "subscription_cancelled":
      return {
        subject: `We'll Miss You at Learnrithm AI`,
        body: `
          <div class="minimalistic">
            <h1>We'll Miss You!</h1>
            
            <p>Hey ${user.name},</p>
            
            <p>It's Peter here, and I wanted to personally reach out regarding your ${details.product} subscription cancellation. While I'm sad to see you go, I completely understand that everyone's journey is different.</p>
            
            <p>Before you leave, I'd love to hear your thoughts. I personally read and respond to every message on X (Twitter), so please reach out to me directly there. Your feedback is incredibly valuable to us and helps us become better.</p>
            
            <p>I'd love to know:</p>
            <ul>
              <li>Was there something specific that didn't meet your expectations?</li>
              <li>How can we improve our platform for future learners?</li>
              <li>Would you consider returning if we made certain changes?</li>
            </ul>
            
            <p>Remember, you can reactivate your subscription anytime by logging into your account. We'll be here if you decide to continue your learning journey with us!</p>
            
            <div style="text-align: center; margin: 30px 0;">
              <a href="https://app.learnrithm.com/profile" class="button" style="background-color: #4f46e5; color: #ffffff; padding: 12px 24px; border-radius: 4px; text-decoration: none; font-weight: 500;">Manage Your Profile & Reactivate</a>
            </div>
            
            <p>Thank you for being part of our community, even if just for a while.</p>
            
            <div class="signature">
              <p>With gratitude,</p>
              <p>Peter</p>
              <p>Founder & CEO, Learnrithm AI</p>
            </div>
            
            <div class="social-links">
              <p>Connect with me personally:</p>
              <p>X (Twitter): <a href="https://x.com/peterlovescode">@peterlovescode</a> - I respond to every message!</p>
              <p>LinkedIn: <a href="https://www.linkedin.com/in/peterokafor">Peter Okafor</a></p>
              <p>Follow Learnrithm AI:</p>
              <p>Instagram: <a href="https://instagram.com/learnrithm">@learnrithm</a></p>
              <p>Twitter: <a href="https://twitter.com/learnrithmai">@learnrithmai</a></p>
            </div>
          </div>
        `,
      };

    case "subscription_expired":
      return {
        subject: `We Are Too Sad to See You Go!`,
        body: `
          <div class="minimalistic">
            <h1>Let's Continue Your Learning Journey!</h1>
            
            <p>Hey ${user.name},</p>
            
            <p>It's Peter here! I noticed your ${details.product} subscription has expired, and I wanted to personally reach out. I hope you've been enjoying your learning experience with us so far!</p>
            
            <p>We miss having you as an active learner in our App. Your journey with Learnrithm AI doesn't have to end here! By renewing your subscription, you'll continue to have access to:</p>
            <ul>
              <li>All your favorite courses and materials</li>
              <li>New features and improvements we're constantly adding</li>
              <li>Our supportive learning community</li>
              <li>Personalized learning recommendations</li>
            </ul>
            
            <p>Ready to continue your learning journey? Simply log into your account to renew your subscription and use discount code <strong>RENEWAL</strong> and you'll get 20% off your subscription. If you need any help or have questions, just reach out to me directly on X (Twitter) - I'm here to help!</p>
            
            <p>Remember, every day is a new opportunity to learn and grow. Let's continue this journey together!</p>
            
            <div class="signature">
              <p>Warmly,</p>
              <p>Peter</p>
              <p>Founder & CEO, Learnrithm AI</p>
            </div>
            
            <div class="social-links">
              <p>Connect with me personally:</p>
              <p>X (Twitter): <a href="https://x.com/peterlovescode">@peterlovescode</a> - I respond to every message!</p>
              <p>LinkedIn: <a href="https://www.linkedin.com/in/peterokafor">Peter Okafor</a></p>
              <p>Follow Learnrithm AI:</p>
              <p>Instagram: <a href="https://instagram.com/learnrithm">@learnrithm</a></p>
              <p>Twitter: <a href="https://twitter.com/learnrithmai">@learnrithmai</a></p>
            </div>
          </div>
        `,
      };

    case "subscription_payment_success":
      return {
        subject: `Thank You for Your Support!`,
        body: `
          <div class="minimalistic">
            <h1>Thank You for Your Support!</h1>
            
            <p>Hey ${user.name},</p>
            
            <p>It's Peter here! I wanted to personally thank you for your payment for ${details.product}. Your continued support means the world to us and helps us keep improving our platform for learners like you.</p>
            
            <p>Your payment details:</p>
            <div class="details">
              <p><strong>Order ID:</strong> ${details.id}</p>
              <p><strong>Order Date:</strong> ${formatDate(details.orderDate)}</p>
              <p><strong>Amount:</strong> ${details.orderAmount || "N/A"}</p>
            </div>
            
            <div style="text-align: center; margin: 30px 0;">
              <a href="https://app.learnrithm.com/profile" class="button" style="background-color: #4f46e5; color: #ffffff; padding: 12px 24px; border-radius: 4px; text-decoration: none; font-weight: 500;">Manage Your Profile & Account</a>
            </div>
            
            <p>Your support helps us:</p>
            <ul>
              <li>Develop new features and improvements</li>
              <li>Create more engaging learning content</li>
              <li>Support our growing community of learners</li>
              <li>Make learning more accessible to everyone</li>
            </ul>
            
            <p>How's your learning journey going? I'd love to hear about your progress and any feedback you might have! Feel free to reach out to me directly on X (Twitter) - I read and respond to every message personally.</p>
            
            <div class="signature">
              <p>With gratitude,</p>
              <p>Peter</p>
              <p>Founder & CEO, Learnrithm AI</p>
            </div>
            
            <div class="social-links">
              <p>Connect with me personally:</p>
              <p>X (Twitter): <a href="https://x.com/peterlovescode">@peterlovescode</a> - I respond to every message!</p>
              <p>LinkedIn: <a href="https://www.linkedin.com/in/peterokafor">Peter Okafor</a></p>
              <p>Follow Learnrithm AI:</p>
              <p>Instagram: <a href="https://instagram.com/learnrithm">@learnrithm</a></p>
              <p>Twitter: <a href="https://twitter.com/learnrithmai">@learnrithmai</a></p>
            </div>
          </div>
        `,
      };

    case "subscription_payment_failed":
      return {
        subject: `Let's Get Your Learning Journey Back on Track!`,
        body: `
          <div class="minimalistic">
            <h1>Let's Get Your Learning Journey Back on Track!</h1>
            
            <p>Hey ${user.name},</p>
            
            <p>It's Peter here! I noticed there was an issue with your payment for ${details.product}. Don't worry - these things happen to all of us! Let's get this sorted out so you can continue your learning journey without interruption.</p>
            
            <p>To ensure uninterrupted access to your subscription, please update your payment details in your account settings. This could be due to:</p>
            <ul>
              <li>An expired card</li>
              <li>Insufficient funds</li>
              <li>Outdated billing information</li>
            </ul>
            
            <p>Need help updating your payment information? Just reach out to me directly on X (Twitter), and I'll make sure our team assists you right away. I read and respond to every message personally, and we're here to help you succeed!</p>
            
            <p>Remember, your learning journey is important to us, and we want to make sure nothing stands in your way!</p>
            
            <div class="signature">
              <p>Warmly,</p>
              <p>Peter</p>
              <p>Founder & CEO, Learnrithm AI</p>
            </div>
            
            <div class="social-links">
              <p>Connect with me personally:</p>
              <p>X (Twitter): <a href="https://x.com/peterlovescode">@peterlovescode</a> - I respond to every message!</p>
              <p>LinkedIn: <a href="https://www.linkedin.com/in/peterokafor">Peter Okafor</a></p>
              <p>Follow Learnrithm AI:</p>
              <p>Instagram: <a href="https://instagram.com/learnrithm">@learnrithm</a></p>
              <p>Twitter: <a href="https://twitter.com/learnrithmai">@learnrithmai</a></p>
            </div>
          </div>
        `,
      };

    case "subscription_payment_refunded":
      return {
        subject: `Your Refund Has Been Processed`,
        body: `
          <div class="minimalistic">
            <h1>Your Refund Has Been Processed</h1>
            
            <p>Hey ${user.name},</p>
            
            <p>It's Peter here! I wanted to personally confirm that your refund for ${details.product} has been processed. We understand that circumstances change, and we want to make sure you're taken care of.</p>
            
            <p>While we're processing your refund, I wanted to take a moment to thank you for being part of our community. Your experience with Learnrithm AI matters to us, and if you'd be willing to share your feedback, it would help us improve our platform for future learners.</p>
            
            <p>If there's anything else we can help you with, or if you'd like to discuss your experience, please don't hesitate to reach out to me directly on X (Twitter). I read and respond to every message personally and would love to hear from you.</p>
            
            <div style="text-align: center; margin: 30px 0;">
              <a href="https://app.learnrithm.com/profile" class="button" style="background-color: #4f46e5; color: #ffffff; padding: 12px 24px; border-radius: 4px; text-decoration: none; font-weight: 500;">Manage Your Profile</a>
            </div>
            
            <p>Wishing you all the best in your learning journey, wherever it may take you!</p>
            
            <div class="signature">
              <p>With gratitude,</p>
              <p>Peter</p>
              <p>Founder & CEO, Learnrithm AI</p>
            </div>
            
            <div class="social-links">
              <p>Connect with me personally:</p>
              <p>X (Twitter): <a href="https://x.com/peterlovescode">@peterlovescode</a> - I respond to every message!</p>
              <p>LinkedIn: <a href="https://www.linkedin.com/in/peterokafor">Peter Okafor</a></p>
              <p>Follow Learnrithm AI:</p>
              <p>Instagram: <a href="https://instagram.com/learnrithm">@learnrithm</a></p>
              <p>Twitter: <a href="https://twitter.com/learnrithmai">@learnrithmai</a></p>
            </div>
          </div>
        `,
      }; default:
      return {
        subject: `A Quick Note from Learnrithm AI`,
        body: `
          <div class="minimalistic">
            <h1>A Quick Note</h1>
            
            <p>Hey ${user.name},</p>
            
            <p>It's Peter here! I wanted to reach out regarding your subscription with Learnrithm AI. Your journey with us is important, and I want to make sure you're getting the most out of your learning experience.</p>
            
            <p>How's everything going? I'd love to hear about your progress and any feedback you might have. Your success is our success! Feel free to reach out to me directly on X (Twitter) - I read and respond to every message personally.</p>
            
            <div class="signature">
              <p>Warmly,</p>
              <p>Peter</p>
              <p>Founder & CEO, Learnrithm AI</p>
            </div>
            
            <div class="social-links">
              <p>Connect with me personally:</p>
              <p>X (Twitter): <a href="https://x.com/peterlovescode">@peterlovescode</a> - I respond to every message!</p>
              <p>LinkedIn: <a href="https://www.linkedin.com/in/peterokafor">Peter Okafor</a></p>
              <p>Follow Learnrithm AI:</p>
              <p>Instagram: <a href="https://instagram.com/learnrithm">@learnrithm</a></p>
              <p>Twitter: <a href="https://twitter.com/learnrithmai">@learnrithmai</a></p>
            </div>
          </div>
        `,
      };
  }
};

// The refactored, dynamic email sending function
export const sendDynamicEmail = async (
  user: User,
  paymentDetails: PaymentDetails,
  event: SubscriptionEvent
): Promise<void> => {
  const { subject, body } = getEmailContent(event, user, paymentDetails);

  // Using hosted logo URL
  const attachments: Attachment[] = [];

  const mailOptions: SendMailOptions = {
    from: 'Learnrithm AI <noreply@learnrithm.com>',
    to: user.email,
    subject,
    html: createEmailTemplate(body),
    attachments,
  };

  try {
    const mailInfo = await sendEmail(mailOptions, { kind: "essential" });
    logger.info(
      `Email sent to ${user.email} for event ${event} with info: ${JSON.stringify(
        mailInfo
      )}`
    );
  } catch (error) {
    logger.error(`Failed to send email to ${user.email}: ${error}`);
    throw error;
  }
};

/**
 * Send a reengagement email to users who have been inactive for a while
 * @param {User} user User object
 * @param {number} daysSinceLogin Number of days since the user's last login
 * @returns {Promise<void>}
 */
export const sendReengagementEmail = async (user: User, daysSinceLogin: number): Promise<void> => {
  // One teacher per email — From header, body and signature all use this identity
  const teacher = pickRandomTeacher();

  // Extract all available user information for personalization
  const { name, userType } = user;

  // Validate that we have at least an email address
  if (!user.email) {
    logger.error(`Cannot send reengagement email: Missing email address`);
    throw new Error("Cannot send reengagement email: Missing email address");
  }

  // Define personalized greeting based on time of day
  const hour = new Date().getHours();
  let timeBasedGreeting = "Hey";
  if (hour < 12) timeBasedGreeting = "Good morning";
  else if (hour < 18) timeBasedGreeting = "Good afternoon";
  else timeBasedGreeting = "Good evening";

  // Customize message based on user type
  let userTypeMessage = "";
  if (userType) {
    if (userType.toLowerCase().includes("student")) {
      userTypeMessage = `As someone in education, I know how tight budgets can be. That's why I'm genuinely curious if the pricing is what's holding you back from the Pro plan, or if there's something else I should know about.`;
    } else if (userType.toLowerCase().includes("professional")) {
      userTypeMessage = `I understand how overwhelming work life can get sometimes. Deadlines, meetings, and trying to maintain work-life balance isn't always easy. I just wanted to check in and see how you're doing with everything.`;
    } else if (userType.toLowerCase().includes("educator")) {
      userTypeMessage = `I have tremendous respect for educators like you. Teaching can be both incredibly rewarding and demanding at the same time. I just wanted to check if everything is going well in your world lately.`;
    } else {
      userTypeMessage = `Life gets busy for all of us in different ways. Sometimes we're focused on work, sometimes on family, sometimes on personal growth or challenges. I just wanted to reach out and see how things are going for you.`;
    }
  } else {
    userTypeMessage = `We all go through busy periods in life where certain things take a back seat. I just wanted to reach out personally and see how you've been doing lately.`;
  }

  // Customize subject line
  let subject = "Just checking in – how are you doing?";
  if (daysSinceLogin > 30) {
    subject = "Reaching out – is everything alright?";
  } else if (daysSinceLogin > 14) {
    subject = `${name}, I wanted to see how you're doing`;
  }

  // Create personalized content with app link
  const appUrl = `${ENV.CLIENT_URL}/dashboard`;
  const content = `
    <div class="minimalistic">
      <h1>Just Checking In</h1>
      
      <p>${timeBasedGreeting} ${name},</p>
      
      <p>It's ${teacher.name} here – your teacher at Learnrithm AI. I wanted to personally reach out since I noticed you created an account ${daysSinceLogin} days ago, and I'm genuinely curious about your experience so far.</p>
      
      <p>This isn't an automated marketing email – I'm truly interested in understanding if there's something specific that's keeping you from trying our Pro features.</p>
      
      <p>${userTypeMessage}</p>
      
      <p>I'd be grateful to hear your thoughts on any of these:</p>
      
      <ul>
        <li><strong>Is the pricing not right for your needs?</strong> If it's a financial constraint, please let me know. We're a small company, but I believe strongly in accessibility, and I'd love to work something out.</li>
        
        <li><strong>Are you missing features that would matter to you?</strong> I'd love to hear what would make the Pro plan more valuable from your perspective.</li>
        
        <li><strong>Did you encounter any issues or friction?</strong> Every piece of feedback helps us improve.</li>
      </ul>
      
      <p>You can view our Pro plan features <a href="${appUrl}" style="color: #4A6FFF; text-decoration: underline;">here</a>, but honestly, I'm more interested in starting a conversation about your specific needs.</p>
      
      <p>This email comes directly to my inbox – just hit reply and I'll personally read and respond to your message. Even a quick note would be incredibly helpful.</p>
      
      <p>Thank you for being part of this journey.</p>
      
      <div class="signature">
        <p>With genuine care,</p>
        <p>${teacher.name}</p>
        <p>Teacher, Learnrithm AI</p>
        <p><small>P.S. I really do read and respond to these emails personally. If you're having any issues or questions about the platform, I'm here to help.</small></p>
      </div>
    </div>
  `;

  // Using hosted logo URL
  const attachments: Attachment[] = [];

  const mailOptions: SendMailOptions = {
    from: teacher.from,
    to: user.email,
    subject,
    html: createEmailTemplate(content),
    attachments,
    replyTo: TEACHER_REPLY_TO, // all teacher-mail replies route to the team inbox
  };

  try {
    const mailInfo = await sendEmail(mailOptions);
    logger.info(`Reengagement email sent to ${user.email} (inactive for ${daysSinceLogin} days)`);
    return mailInfo;
  } catch (error) {
    logger.error(`Failed to send reengagement email to ${user.email}: ${error}`);
    throw error;
  }
};

/**
 * Send a personalized subscription follow-up email to users who haven't subscribed to Pro
 * after creating their account
 * @param {User} user User object 
 * @param {number} daysSinceRegistration Number of days since the user registered
 * @returns {Promise<void>}
 */
export const sendSubscriptionFollowUpEmail = async (user: User, daysSinceRegistration: number): Promise<void> => {
  // Extract user information for personalization and handle potentially null values
  const {
    name = "there",
    email,
    whoAreYou = null,
  } = user || {};

  // Validate that we have at least an email address
  if (!email) {
    logger.error(`Cannot send subscription follow-up email: Missing email address`);
    throw new Error("Cannot send subscription follow-up email: Missing email address");
  }

  // Define personalized greeting based on time of day
  const hour = new Date().getHours();
  let timeBasedGreeting = "Hey";
  if (hour < 12) timeBasedGreeting = "Good morning";
  else if (hour < 18) timeBasedGreeting = "Good afternoon";
  else timeBasedGreeting = "Good evening";

  // Customize message based on user type
  let userTypeMessage = "";
  if (whoAreYou) {
    if (whoAreYou.toLowerCase().includes("student") || whoAreYou.toLowerCase().includes("schooler")) {
      userTypeMessage = `As someone in education, I know how tight budgets can be. That's why I'm genuinely curious if the pricing is what's holding you back from the Pro plan, or if there's something else I should know about.`;
    } else if (whoAreYou.toLowerCase().includes("graduate") || whoAreYou.toLowerCase().includes("phd")) {
      userTypeMessage = `I've been thinking about how Learnrithm AI could better support your post-graduation learning journey. I'd love to know if there are specific features or pricing considerations I should be thinking about to make the Pro version more appealing to you.`;
    } else {
      userTypeMessage = `I'm always trying to understand how Learnrithm AI can better serve different learning styles and needs. Your perspective would be incredibly valuable to me.`;
    }
  } else {
    userTypeMessage = `I'm always trying to better understand our users' needs. Your perspective would be immensely helpful to me.`;
  }

  // Rotate the sending teacher — one identity across From, subject, body and signature
  const teacher = pickRandomTeacher();

  // Customize subject line
  const subject = `${name}, a personal note from ${teacher.name} (Learnrithm AI)`;

  // Create personalized content
  const appUrl = `${ENV.CLIENT_URL}/dashboard/pricing?coupon=UNLIMITED`;
  const content = `
    <div style="font-family: Arial, sans-serif; line-height: 1.6; color: #333;">
      <h1 style="font-size: 22px; font-weight: normal; margin-bottom: 20px;">Just Checking In</h1>
      
      <p>${timeBasedGreeting} ${name},</p>
      
      <p>It's ${teacher.name} here – your teacher at Learnrithm AI. I wanted to personally reach out since I noticed you created an account ${daysSinceRegistration} days ago, and I'm genuinely curious about your experience so far.</p>
      
      <p>First off, thank you for signing up. Every person who joins our platform means a lot to me. I built Learnrithm AI because I believe everyone deserves powerful AI learning tools that adapt to their unique needs.</p>
      
      <p>I noticed you're currently using our free plan, and I wanted to check in about that. This isn't an automated marketing email – I'm truly interested in understanding if there's something specific that's keeping you from trying our Pro features.</p>
      
      <p>${userTypeMessage}</p>
      
      <p>I'd be grateful to hear your thoughts on any of these:</p>
      
      <ul>
        <li><strong>Is the pricing not right for your needs?</strong> If it's a financial constraint, please let me know. We're a small company, but I believe strongly in accessibility, and I'd love to work something out.</li>
        
        <li><strong>Are you missing features that would matter to you?</strong> I'd love to hear what would make the Pro plan more valuable from your perspective.</li>
        
        <li><strong>Did you encounter any issues or friction?</strong> Every piece of feedback helps us improve.</li>
      </ul>
      
      <p>You can view our Pro plan features <a href="${appUrl}" style="color: #4A6FFF; text-decoration: underline;">here</a>, but honestly, I'm more interested in starting a conversation about your specific needs.</p>
      
      <p>This email comes directly to my inbox – just hit reply and I'll personally read and respond to your message. Even a quick note would be incredibly helpful.</p>
      
      <p>Thank you for being part of this journey.</p>
      
      <div style="margin-top: 30px;">
        <p>Warmly,</p>
        <p style="font-weight: bold; margin-bottom: 0;">${teacher.name}</p>
        <p style="margin-top: 0;">Teacher, Learnrithm AI</p>
        <p style="font-size: 12px; color: #777; margin-top: 20px;">P.S. I really do read and respond to these emails personally. If you're having any issues or questions about the platform, I'm here to help.</p>
      </div>
    </div>
  `;

  // Using hosted logo URL
  const attachments: Attachment[] = [];

  const mailOptions: SendMailOptions = {
    from: teacher.from,
    to: email,
    subject,
    html: createEmailTemplate(content),
    attachments,
    replyTo: TEACHER_REPLY_TO, // all teacher-mail replies route to the team inbox
  };

  try {
    const mailInfo = await sendEmail(mailOptions);
    logger.info(`Subscription follow-up email sent to ${email} (registered ${daysSinceRegistration} days ago)`);
    return mailInfo;
  } catch (error: unknown) {
    const err = error as Error;
    logger.error(`Failed to send subscription follow-up email to ${email}: ${err?.message}`);
    throw error;
  }
};

/**
 * Send an email to a parent when their child registers
 * @param {User} childUser - The child user who registered
 * @param {string} parentEmail - The parent's email address
 * @returns {Promise<void>}
 */
export const sendParentNotificationEmail = async (childUser: User, parentEmail: string): Promise<void> => {
  // One teacher per email — From header, body and signature all use this identity
  const teacher = pickRandomTeacher();

  const subject = `Important: ${childUser.name}'s new learning journey with Learnrithm AI`;

  // Create a more emotional and personalized content
  const content = `
    <div class="minimalistic">
      <h1>${childUser.name} just joined Learnrithm AI</h1>
      
      <p>Hello,</p>
      
      <p>I'm ${teacher.name}, ${childUser.name}'s teacher at Learnrithm AI, and I wanted to personally reach out about something important - ${childUser.name} has just created an account with our learning platform.</p>
      
      <p>As a parent myself, I know firsthand the mix of emotions that come with watching your child navigate their education journey. The pride when they succeed, the concern when they struggle, and that universal wish we all share: for our children to feel confident in their abilities and excited about learning.</p>
      
      <p>That's exactly why I created Learnrithm AI. I saw too many bright, capable students like ${childUser.name} feeling overwhelmed, discouraged, or simply lost when trying to master difficult subjects.</p>
      
      <p>What makes me especially passionate about our platform is seeing the transformation in students who previously felt defeated by certain topics. I've watched students go from saying "I'm just not good at math" to confidently tackling complex problems, all because they finally had explanations tailored specifically to how <em>they</em> learn.</p>
      
      <p>For ${childUser.name}, our platform offers two powerful tools that can make a real difference:</p>
      
      <ul>
        <li><strong>AI Teacher:</strong> When ${childUser.name} doesn't understand something in class, instead of feeling stuck or embarrassed to ask questions, they can now get personalized, patient explanations anytime. Our AI Teacher adapts to ${childUser.name}'s learning style and pace, ensuring concepts really sink in.</li>
        
        <li><strong>AI Exam Prep:</strong> This helps ${childUser.name} prepare for tests by creating personalized practice questions based on their specific needs. It identifies knowledge gaps and helps build confidence before exams - something I wish I'd had when I was a student!</li>
      </ul>
      
      <p>One of the most heartwarming things I hear from parents is how Learnrithm AI has reduced household stress around schoolwork. When students like ${childUser.name} have a reliable resource to turn to, it often transforms those frustrated homework sessions into moments of genuine discovery and growth.</p>
      
      <p>I believe every child deserves to feel capable and supported in their education. With Learnrithm AI, ${childUser.name} now has a learning companion available 24/7, ready to help whenever a challenging concept appears.</p>
      
      <p>I'd love to hear how ${childUser.name}'s experience with our platform unfolds. You can reply directly to this email - I personally read every message from parents and am always here to answer questions or hear your feedback.</p>
      
      <div class="signature">
        <p>With warmth and commitment to ${childUser.name}'s success,</p>
        <p>${teacher.name}</p>
        <p>Teacher, Learnrithm AI</p>
        <p><small>P.S. If you'd like to see what ${childUser.name} will be experiencing, I'd be happy to arrange a quick demo so you can understand exactly how our platform supports their learning.</small></p>
      </div>
    </div>
  `;

  const attachments: Attachment[] = [];

  const mailOptions: SendMailOptions = {
    from: teacher.from,
    to: parentEmail,
    subject,
    html: createEmailTemplate(content),
    attachments,
    replyTo: TEACHER_REPLY_TO,
  };

  try {
    const mailInfo = await sendEmail(mailOptions);
    console.log(`Parent notification email sent successfully to ${parentEmail} for ${childUser.name}`);
    return mailInfo;
  } catch (error: unknown) {
    const err = error as Error;
    console.error(`Failed to send parent notification email to ${parentEmail}:`, err?.message || "Unknown error");
    throw error;
  }
};

/**
 * Send an email to a parent reminding them about subscription opportunities for their child
 * @param {User} childUser - The child user 
 * @param {string} parentEmail - The parent's email address
 * @returns {Promise<any>}
 */
export const sendParentSubscriptionReminderEmail = async (childUser: User, parentEmail: string): Promise<nodemailer.SentMessageInfo> => {
  const subject = `Special opportunity for ${childUser.name}'s learning journey`;

  // Create personalized content with subscription link
  const subscriptionUrl = `${ENV.CLIENT_URL}/subscription`;

  // One teacher per email — From header, body and signature all use this identity
  const teacher = pickRandomTeacher();

  const content = `
    <div class="minimalistic">
      <h1>Unlock ${childUser.name}'s Full Learning Potential</h1>
      
      <p>Hello,</p>
      
      <p>I'm ${teacher.name}, ${childUser.name}'s teacher at Learnrithm AI. I noticed that ${childUser.name} has been using our platform, and I wanted to reach out personally about a special opportunity to enhance their learning experience.</p>
      
      <p>Our premium features offer significant advantages that could make a real difference in ${childUser.name}'s educational journey:</p>
      
      <ul>
        <li><strong>Unlimited AI Teaching Sessions:</strong> Personalized explanations for any topic, available 24/7</li>
        <li><strong>Advanced Quiz Generation:</strong> Custom practice materials tailored to ${childUser.name}'s specific needs</li>
        <li><strong>Progress Tracking:</strong> Detailed insights into learning patterns and improvements</li>
        <li><strong>Priority Support:</strong> Direct access to our education specialists</li>
      </ul>
      
      <p>As a parent who's invested in your child's education, I believe you'll appreciate the value these tools can bring to ${childUser.name}'s learning process.</p>
      
      <div style="text-align: center; margin: 30px 0;">
        <a href="${subscriptionUrl}" class="button">Explore Subscription Options</a>
      </div>
      
      <p>If you have any questions or would like to discuss how our premium features could benefit ${childUser.name} specifically, please don't hesitate to reply directly to this email. I'm personally committed to supporting every learner on our platform.</p>
      
      <div class="signature">
        <p>With appreciation for your support of ${childUser.name}'s education,</p>
        <p>${teacher.name}</p>
        <p>Teacher, Learnrithm AI</p>
      </div>
    </div>
  `;

  const attachments: Attachment[] = [];

  const mailOptions: SendMailOptions = {
    from: teacher.from,
    to: parentEmail,
    subject,
    html: createEmailTemplate(content),
    attachments,
    replyTo: TEACHER_REPLY_TO,
  };

  try {
    const mailInfo = await sendEmail(mailOptions);
    console.log(`Parent subscription reminder sent successfully to ${parentEmail} for ${childUser.name}`);
    return mailInfo;
  } catch (error: unknown) {
    const err = error as Error;
    console.error(`Failed to send parent subscription reminder to ${parentEmail}:`, err?.message || "Unknown error");
    throw error;
  }
};