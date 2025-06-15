import { transporter } from "@/config/email/nodemailConfig";
import logger from "@/utils/chalkLogger";
import { ENV } from "@/validations/envSchema";
import { format } from "date-fns";
import { SendMailOptions } from "nodemailer";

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

// @ts-expect-error : test is not defined in process.env
if (ENV.NODE_ENV !== "test") {
  try {
    // await transporter.verify();
    const formattedDate = format(new Date(), "yyyy-MM-dd HH:mm:ss");
    logger.info("NODEMAILER", `Connected to email server at ${formattedDate}`);
  } catch {
    const formattedDate = format(new Date(), "yyyy-MM-dd HH:mm:ss");
    logger.warning(
      "NODEMAILER",
      `Unable to connect to email server at ${formattedDate}. Make sure you have configured the SMTP options in .env`,
    );
  }
}

/**
 * Send an email using the transporter
 * @param {SendMailOptions} mailOptions
 * @returns {Promise<any>}
 */
export const sendEmail = async (
  mailOptions: SendMailOptions,
): Promise<any> => {
  try {
    console.log(`[EMAIL] Attempting to send email to ${mailOptions.to} with subject: ${mailOptions.subject}`);
    
    // Add a fallback from address if it's not provided
    if (!mailOptions.from) {
      console.log('[EMAIL] No from address specified, using default');
      mailOptions.from = `Learnrithm AI <noreply@learnrithm.com>`;
    }
    
    // Check if SMTP is configured
    if (!ENV.EMAIL_SMTP_PASSWORD) {
      console.warn('[EMAIL] ⚠️ ZeptoMail SMTP credentials are not configured properly. Email will not be sent.');
      console.log('[EMAIL] This would have been sent:', {
        to: mailOptions.to,
        from: mailOptions.from,
        subject: mailOptions.subject
      });
      
      // For development environment, just log instead of failing
      if (ENV.NODE_ENV === 'development') {
        console.log('[EMAIL] In development mode. Email sending simulated successfully.');
        return { messageId: 'simulated-dev-mode', accepted: [mailOptions.to] };
      }
    }
    
    // Attempt to send the email
    const result = await transporter.sendMail(mailOptions);
    console.log(`[EMAIL] ✅ Email sent successfully to ${mailOptions.to} (messageId: ${result.messageId})`);
    return result;
  } catch (error: any) {
    console.error(`[EMAIL] ❌ Failed to send email to ${mailOptions.to}: ${error.message}`);
    console.error('[EMAIL] Error details:', {
      error: error.message,
      code: error.code,
      command: error.command,
      responseCode: error.responseCode,
      response: error.response
    });
    console.error('[EMAIL] Stack trace:', error.stack);
    
    // For development, don't fail the application when emails don't send
    if (ENV.NODE_ENV === 'development') {
      console.log('[EMAIL] In development mode. Continuing despite email failure.');
      return { 
        messageId: 'error-dev-mode-continue', 
        error: error.message,
        accepted: [], 
        rejected: [mailOptions.to] 
      };
    }
    
    // Re-throw the error to be handled by the caller
    throw error;
  }
};

// Reusable HTML styles for all emails
const emailStyles = `
  <style>
    * {
      margin: 0;
      padding: 0;
      box-sizing: border-box;
      font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif;
    }
    body {
      background-color: #f9fafb;
      padding: 20px;
    }
    .container {
      max-width: 600px;
      margin: 0 auto;
      background-color: #ffffff;
      border-radius: 8px;
      overflow: hidden;
      box-shadow: 0 4px 6px rgba(0, 0, 0, 0.1);
    }
    .header {
      background-color: #f0f4f8;
      padding: 20px;
      text-align: center;
      border-bottom: 1px solid #e5e7eb;
    }
    .logo {
      max-width: 150px;
      height: auto;
    }
    .content {
      padding: 30px;
      color: #1f2937;
    }
    .footer {
      background-color: #f0f4f8;
      padding: 15px;
      text-align: center;
      font-size: 12px;
      color: #6b7280;
      border-top: 1px solid #e5e7eb;
    }
    h1 {
      color: #111827;
      margin-bottom: 20px;
      font-size: 24px;
    }
    p {
      margin-bottom: 16px;
      line-height: 1.6;
      font-size: 16px;
    }
    .button {
      display: inline-block;
      background-color: #3b82f6;
      color: white !important;
      text-decoration: none;
      padding: 12px 24px;
      border-radius: 4px;
      font-weight: 500;
      transition: background-color 0.2s;
    }
    .button:hover {
      background-color: #2563eb;
    }
    .signature {
      margin-top: 30px;
      border-top: 1px solid #e5e7eb;
      padding-top: 20px;
      font-style: italic;
      color: #4b5563;
    }
    
    /* Theme variations */
    .minimalistic {
      font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif;
      line-height: 1.7;
    }
    .minimalistic h1 {
      font-size: 24px;
      margin-bottom: 24px;
      color: #111827;
    }
    .minimalistic p {
      margin-bottom: 16px;
      color: #374151;
    }
    .minimalistic .signature p {
      margin-bottom: 4px;
    }
  </style>
`;

// Email template interface for advanced templating
export interface EmailTemplateOptions {
  subject: string;
  heading: string;
  previewText?: string;
  paragraphs: string[];
  ctaButton?: {
    text: string;
    url: string;
  };
  footerText?: string;
}

/**
 * Create an HTML email from structured content
 * @param options Email template options
 * @returns Formatted HTML email
 */
export const createStructuredEmail = (options: EmailTemplateOptions): string => {
  const { heading, paragraphs, ctaButton, footerText, previewText } = options;
  
  // Create paragraphs from array
  const paragraphsHtml = paragraphs.map(p => `<p>${p}</p>`).join('\n      ');
  
  // Add CTA button if provided
  const ctaButtonHtml = ctaButton ? `
      <div style="text-align: center; margin: 30px 0;">
        <a href="${ctaButton.url}" class="button">${ctaButton.text}</a>
      </div>
  ` : '';

  // Add footer text if provided
  const footerTextHtml = footerText ? `<p style="font-size: 14px; color: #6b7280; margin-top: 20px;">${footerText}</p>` : '';
  
  // Create content
  return `
    <div class="minimalistic">
      ${previewText ? `<span class="preheader">${previewText}</span>` : ''}
      <h1>${heading}</h1>
      ${paragraphsHtml}
      ${ctaButtonHtml}
      ${footerTextHtml}
      <div class="signature">
        <p>Best regards,</p>
        <p>Peter</p>
        <p>Founder & CEO, Learnrithm AI</p>
      </div>
    </div>
  `;
};

// Helper function to create email template
export const createEmailTemplate = (content: string | EmailTemplateOptions): string => {
  // If content is an object, format it using createStructuredEmail
  const formattedContent = typeof content === 'object' 
    ? createStructuredEmail(content)
    : content;

  return `<!DOCTYPE html>
  <html>
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>Learnrithm AI</title>
      ${emailStyles}
      <style>
        .community-links {
          text-align: center;
          margin-top: 20px;
          margin-bottom: 20px;
          padding: 15px;
          background-color: #f9fafb;
          border-radius: 4px;
        }
        .community-links p {
          margin-bottom: 15px;
          font-weight: 500;
          color: #374151;
        }
        .community-button {
          display: inline-block;
          margin: 0 10px;
          padding: 10px 20px;
          border-radius: 4px;
          color: white;
          font-weight: 500;
          text-decoration: none;
        }
        .discord {
          background-color: #5865F2;
        }
        .whatsapp {
          background-color: #25D366;
        }
        .preheader {
          display: none;
          max-height: 0;
          max-width: 0;
          opacity: 0;
          overflow: hidden;
          mso-hide: all;
          visibility: hidden;
          width: 0;
        }
      </style>
    </head>
    <body>
      <div class="container">
        <div class="header">
          <img src="cid:logo.png" alt="Learnrithm AI Logo" class="logo">
        </div>
        <div class="content">
          ${formattedContent}
        </div>
        <div class="community-links">
          <p>Join our learning communities to connect with other students!</p>
          <a href="https://discord.gg/mDpdEjGGpJ" class="community-button discord">Join Discord</a>
          <a href="https://whatsapp.com/channel/0029Var9cUOBvvsnbSVAY141" class="community-button whatsapp">Join WhatsApp</a>
        </div>
        <div class="footer">
          <p>© ${new Date().getFullYear()} Learnrithm AI. All rights reserved.</p>
        </div>
      </div>
    </body>
  </html>`;
};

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
  const resetPasswordUrl = `${ENV.CLIENT_URL}/reset-password?token=${token}`;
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

  await sendEmail({
    to: user.email,
    subject,
    html: createEmailTemplate(content),
  });
};

/**
 * Send email verification email
 * @param {User} user
 * @param {string} token
 * @returns {Promise<void>}
 */
export const sendVerificationEmail = async (
  user: User,
  token: string,
): Promise<void> => {
  const subject = "Verify Your Learnrithm AI Email";
  const verifyEmailUrl = `${ENV.CLIENT_URL}/verify-email?token=${token}`;
  
  const content = `
    <div class="minimalistic">
      <h1>Welcome to Learnrithm AI!</h1>
      
      <p>Hey ${user.name},</p>
      
      <p>I'm Peter, the founder of Learnrithm AI, and I'm thrilled to have you join our community of learners!</p>
      
      <p>To get started, please verify your email address by clicking the button below:</p>
      
      <div style="text-align: center; margin: 30px 0;">
        <a href="${verifyEmailUrl}" class="button">Verify My Email</a>
      </div>
      
      <p>This link will expire in 60 minutes. If you need a new verification link after that, you can request one by logging in to your account.</p>
      
      <p>If you're having trouble with the button above, you can also copy and paste this link into your browser:</p>
      <p style="word-break: break-all; font-size: 14px; color: #6b7280;">${verifyEmailUrl}</p>
      
      <p>I'm excited to see what you'll achieve with Learnrithm AI. Our platform is designed to help you learn in a personalized, engaging way that fits your unique style.</p>
      
      <div class="signature">
        <p>Best regards,</p>
        <p>Peter</p>
        <p>Founder & CEO, Learnrithm AI</p>
      </div>
    </div>
  `;

  await sendEmail({
    to: user.email,
    subject,
    html: createEmailTemplate(content),
  });
};

/**
 * Send email to notify parent that their child registered for Learnrithm
 * @param {User} user - The child user
 * @param {string} parentEmail - Parent's email address
 * @returns {Promise<void>}
 */
export const sendParentNotificationEmail = async (
  user: User,
  parentEmail: string,
): Promise<void> => {
  const subject = `Your child ${user.name} has started learning with Learnrithm AI`;
  
  // Adjust content based on child's age
  const isYounger = user.age && user.age < 13;
  const pricing = isYounger 
    ? "In less than $1 per day, your child will have unlimited access to our full learning platform."
    : "For less than a daily cup of coffee, your child will have unlimited access to our full learning platform.";

  const content = `
    <div class="minimalistic">
      <h1>Your child is exploring AI-powered learning</h1>
      
      <p>Hello!</p>
      
      <p>I'm Peter, the founder of Learnrithm AI. I wanted to personally let you know that your child, ${user.name}, has just created an account on our educational platform.</p>
      
      <p>Learnrithm AI is an education platform that uses cutting-edge AI to personalize the learning experience for each student. We help students master everything from math and science to language skills through interactive lessons, adaptive quizzes, and fun learning games.</p>
      
      <p>Your child has started with our free plan, which gives them limited access to our platform. To unlock the full learning experience with unlimited quizzes, personalized learning paths, and AI-powered tutoring, you might want to consider upgrading to our Pro plan.</p>
      
      <p>${pricing}</p>
      
      <div style="text-align: center; margin: 30px 0;">
        <a href="${ENV.CLIENT_URL}/upgrade?email=${encodeURIComponent(user.email)}" class="button">Upgrade to Pro</a>
      </div>
      
      <p>If you have any questions about our platform or how it works, please don't hesitate to reach out. Your child's educational journey is important to us.</p>
      
      <div class="signature">
        <p>Best regards,</p>
        <p>Peter</p>
        <p>Founder & CEO, Learnrithm AI</p>
        <p><a href="mailto:peter@learnrithm.com">peter@learnrithm.com</a></p>
      </div>
    </div>
  `;

  await sendEmail({
    to: parentEmail,
    subject,
    html: createEmailTemplate(content),
  });
};

/**
 * Send email to remind parent about subscription after 2 days
 * @param {User} user - The child user
 * @param {string} parentEmail - Parent's email address
 * @returns {Promise<void>}
 */
export const sendParentSubscriptionReminderEmail = async (
  user: any,
  parentEmail: string,
): Promise<void> => {
  const subject = `Special limited-time offer for ${user.name}'s Learnrithm AI account`;
  
  // Personalize content based on child's age
  const childAge = user.age || 16;
  const isYounger = childAge < 13;
  const pricing = isYounger 
    ? "For a limited time, I'd like to offer you a special 20% discount on our Pro plan to help your child unlock their full learning potential."
    : "I'm reaching out with a special offer: 20% off our Pro plan for the first 3 months to help your child maximize their learning experience.";

  const content = `
    <div class="minimalistic">
      <h1>Give your child the gift of better learning</h1>
      
      <p>Hello,</p>
      
      <p>It's Peter again, the founder of Learnrithm AI. I noticed that ${user.name} has been exploring our platform since signing up, and I wanted to check in to see how you're finding the experience.</p>
      
      <p>As an educator and parent myself, I understand how important it is to provide children with the best learning tools. Our Pro plan gives students unlimited access to AI-powered tutoring, personalized learning paths, and adaptive quizzes that adjust to their skill level.</p>
      
      <p>${pricing}</p>
      
      <div style="text-align: center; margin: 30px 0;">
        <a href="${ENV.CLIENT_URL}/special-offer?email=${encodeURIComponent(user.email)}&discount=20" class="button">Get 20% Off Pro Plan</a>
      </div>
      
      <p>This offer is valid for the next 48 hours only. If you have any questions about how our platform can benefit ${user.name}'s education, please feel free to email me directly.</p>
      
      <div class="signature">
        <p>Best regards,</p>
        <p>Peter</p>
        <p>Founder & CEO, Learnrithm AI</p>
        <p><a href="mailto:peter@learnrithm.com">peter@learnrithm.com</a></p>
      </div>
    </div>
  `;

  await sendEmail({
    to: parentEmail,
    subject,
    html: createEmailTemplate(content),
  });
};

/**
 * Send successful password reset notification email
 * @param {User} user
 * @returns {Promise<void>}
 */
export const sendSuccessResetPasswordEmail = async (
  user: User,
): Promise<void> => {
  const subject = "Your Password Was Successfully Reset";
  
  const content = `
    <div class="minimalistic">
      <h1>Password Reset Successful</h1>
      
      <p>Hey ${user.name},</p>
      
      <p>This is a confirmation that the password for your Learnrithm AI account has been successfully reset.</p>
      
      <p>If you made this change, you can disregard this email.</p>
      
      <p>If you didn't request this password change, please contact our support team immediately at <a href="mailto:support@learnrithm.com">support@learnrithm.com</a> as your account may be compromised.</p>
      
      <div style="text-align: center; margin: 30px 0;">
        <a href="${ENV.CLIENT_URL}/login" class="button">Log In to Your Account</a>
      </div>
      
      <div class="signature">
        <p>Best regards,</p>
        <p>Peter</p>
        <p>Founder & CEO, Learnrithm AI</p>
      </div>
    </div>
  `;

  await sendEmail({
    to: user.email,
    subject,
    html: createEmailTemplate(content),
  });
};

/**
 * Send registration confirmation email
 * @param {User} user
 * @returns {Promise<void>}
 */
export const sendRegisterEmail = async (
  user: User,
): Promise<void> => {
  const subject = "Welcome to Learnrithm AI!";
  
  // Personalize based on user age
  const isYouth = user.age && user.age < 18;
  const welcomeText = isYouth 
    ? `Welcome to Learnrithm AI, ${user.name}! I'm excited to have you join our community of young learners.`
    : `Welcome to Learnrithm AI, ${user.name}! I'm thrilled to welcome you to our platform.`;
  
  const content = `
    <div class="minimalistic">
      <h1>Welcome to Learnrithm AI!</h1>
      
      <p>Hi ${user.name},</p>
      
      <p>${welcomeText}</p>
      
      <p>I'm Peter, the founder of Learnrithm, and I wanted to personally thank you for creating an account. Our mission is to make learning more engaging, personalized, and effective through AI technology.</p>
      
      <p>Here's what you can do with your new account:</p>
      <ul style="margin-left: 20px; margin-bottom: 20px;">
        <li>Take interactive quizzes that adapt to your knowledge level</li>
        <li>Explore courses across various subjects</li>
        <li>Track your progress and identify areas for improvement</li>
        <li>Use our AI-powered tutoring for personalized assistance</li>
      </ul>
      
      <div style="text-align: center; margin: 30px 0;">
        <a href="${ENV.CLIENT_URL}/dashboard" class="button">Explore Your Dashboard</a>
      </div>
      
      <p>If you have any questions or need assistance, please don't hesitate to reach out. I'm here to ensure you have the best possible learning experience.</p>
      
      <div class="signature">
        <p>Best regards,</p>
        <p>Peter</p>
        <p>Founder & CEO, Learnrithm AI</p>
      </div>
    </div>
  `;

  await sendEmail({
    to: user.email,
    subject,
    html: createEmailTemplate(content),
  });
};

/**
 * Send invitation email to join social channels
 * @param {User} user
 * @returns {Promise<void>}
 */
export const sendSocialChannelsInvitationEmail = async (
  user: User,
): Promise<void> => {
  const subject = "Join Our Learning Community!";
  
  const content = `
    <div class="minimalistic">
      <h1>Connect with Fellow Learners</h1>
      
      <p>Hi ${user.name},</p>
      
      <p>I hope you're enjoying your experience with Learnrithm AI so far! I wanted to personally invite you to join our community platforms where you can connect with other students, share your learning journey, and get exclusive tips and updates.</p>
      
      <p>Our community platforms are great places to:</p>
      <ul style="margin-left: 20px; margin-bottom: 20px;">
        <li>Connect with other learners</li>
        <li>Get study tips and learning strategies</li>
        <li>Participate in challenges and competitions</li>
        <li>Be the first to know about new features and updates</li>
        <li>Get direct support from our team</li>
      </ul>
      
      <p>Click the buttons below to join our communities today:</p>
      
      <div style="text-align: center; margin: 30px 0;">
        <a href="https://discord.gg/mDpdEjGGpJ" style="background-color: #5865F2; margin-right: 15px;" class="button">Join Discord</a>
        <a href="https://whatsapp.com/channel/0029Var9cUOBvvsnbSVAY141" style="background-color: #25D366;" class="button">Join WhatsApp</a>
      </div>
      
      <p>I look forward to seeing you there!</p>
      
      <div class="signature">
        <p>Best regards,</p>
        <p>Peter</p>
        <p>Founder & CEO, Learnrithm AI</p>
      </div>
    </div>
  `;

  await sendEmail({
    to: user.email,
    subject,
    html: createEmailTemplate(content),
  });
};

/**
 * Send subscription follow-up email to users who haven't upgraded after 2 days
 * @param {User} user
 * @returns {Promise<void>}
 */
export const sendSubscriptionFollowUpEmail = async (
  user: any,
): Promise<void> => {
  const subject = "Unlock Your Full Learning Potential";
  const userName = user.name?.split(' ')[0] || "there"; // Get first name or fallback

  const content = `
    <div class="minimalistic">
      <h1>Ready to Take Your Learning to the Next Level?</h1>
      
      <p>Hey ${userName},</p>
      
      <p>It's Peter from Learnrithm AI. I noticed you've been using our platform for a couple of days now, and I wanted to check in to see how you're finding the experience.</p>
      
      <p>I'm writing personally to let you know that you're still on the free plan, which means you're only accessing a limited set of our learning tools. To really accelerate your learning and unlock the full potential of our AI-powered platform, I'd like to offer you a special discount to upgrade to Learnrithm Pro.</p>
      
      <p>For the next 48 hours, you can get <strong>15% off</strong> your first month of Learnrithm Pro by using the button below.</p>
      
      <div style="text-align: center; margin: 30px 0;">
        <a href="${ENV.CLIENT_URL}/upgrade?discount=15&email=${encodeURIComponent(user.email)}" class="button">Get 15% Off Pro</a>
      </div>
      
      <p>With Learnrithm Pro, you'll get:</p>
      <ul style="margin-left: 20px; margin-bottom: 20px;">
        <li>Unlimited access to all courses and quizzes</li>
        <li>Personalized learning paths tailored to your goals</li>
        <li>Advanced AI tutoring for complex topics</li>
        <li>Detailed progress tracking and analytics</li>
        <li>Premium study materials and resources</li>
      </ul>
      
      <p>If you have any questions or need help deciding if Pro is right for you, just reply to this email. I'd be happy to chat about your learning goals and how we can help you achieve them.</p>
      
      <div class="signature">
        <p>Best regards,</p>
        <p>Peter</p>
        <p>Founder & CEO, Learnrithm AI</p>
      </div>
    </div>
  `;

  await sendEmail({
    to: user.email,
    subject,
    html: createEmailTemplate(content),
  });
};

/**
 * Send re-engagement email to inactive users
 * @param {Object} user - User data with minimal fields required
 * @returns {Promise<void>}
 */
export const sendReengagementEmail = async (
  user: any
): Promise<void> => {
  // Personalize the subject line
  const firstName = user.name?.split(' ')[0] || "there";
  const subject = `${firstName}, we miss you at Learnrithm AI!`;
  
  // Calculate days since last login if available
  const lastActivity = user.lastLogin || user.createdAt;
  const daysSince = Math.floor((Date.now() - new Date(lastActivity).getTime()) / (1000 * 3600 * 24));
  
  // Personalize the message based on country if available
  const countrySpecificMessage = user.country 
    ? `We have many students from ${user.country} who are improving their skills every day.` 
    : `We have students from all over the world improving their skills daily.`;
  
  const content = `
    <div class="minimalistic">
      <h1>We Miss You at Learnrithm!</h1>
      
      <p>Hey ${firstName},</p>
      
      <p>It's been ${daysSince} days since you've logged into Learnrithm AI, and we wanted to check in. Learning is a journey, and sometimes we all need a little encouragement to keep going.</p>
      
      <p>${countrySpecificMessage} We've also added several new features and courses that we think you might enjoy.</p>
      
      <p>To welcome you back, we're offering you a special discount: <strong>30% off</strong> if you upgrade to Learnrithm Pro within the next 7 days.</p>
      
      <div style="text-align: center; margin: 30px 0;">
        <a href="${ENV.CLIENT_URL}/welcome-back?discount=30&email=${encodeURIComponent(user.email)}" class="button">Return to Learning</a>
      </div>
      
      <p>We've designed Learnrithm AI to adapt to your unique learning style and pace. Whether you want to brush up on existing skills or learn something completely new, our AI-powered platform is here to support you every step of the way.</p>
      
      <p>If there's anything we can do to improve your experience or if you have any questions, please don't hesitate to reach out.</p>
      
      <div class="signature">
        <p>Best regards,</p>
        <p>Peter</p>
        <p>Founder & CEO, Learnrithm AI</p>
      </div>
    </div>
  `;

  await sendEmail({
    to: user.email,
    subject,
    html: createEmailTemplate(content),
  });
};

/**
 * Send a dynamic email based on payment/subscription events
 * This is used in payment-controller.ts to send emails for different payment events
 * @param {User} user - The user receiving the email
 * @param {Object} data - The payment/subscription details
 * @param {string} eventType - The type of event that triggered this email
 * @returns {Promise<void>}
 */
export const sendDynamicEmail = async (
  user: { name: string; email: string },
  data: {
    product?: string;
    id?: string;
    orderDate?: Date;
    orderAmount?: string | number;
    cardBrand?: string;
    cardLastFour?: string;
    country?: string;
    status?: string;
    trialEndsAt?: string | Date | null;
    subscriptionRenewsAt?: string | Date | null;
    [key: string]: any; // Allow additional properties
  },
  eventType: string
): Promise<void> => {
  // Default subject and content
  let subject = "Learnrithm AI - Payment Update";
  let content = "";
  
  // Format dates for display
  const formatDate = (dateString: string | Date | null | undefined): string => {
    if (!dateString) return "N/A";
    const date = new Date(dateString);
    return date.toLocaleDateString("en-US", {
      year: "numeric",
      month: "long",
      day: "numeric",
    });
  };
  
  // Format amount for display
  const formatAmount = (amount: string | number | undefined): string => {
    if (!amount) return "N/A";
    const numAmount = typeof amount === "string" ? parseFloat(amount) : amount;
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: "USD",
    }).format(numAmount / 100); // Assuming amount is in cents
  };

  // Set subject and content based on event type
  switch (eventType) {
    case "subscription_created":
      subject = `Welcome to ${data.product || "Learnrithm AI Pro"}!`;
      content = `
        <div class="minimalistic">
          <h1>Your Subscription is Active!</h1>
          
          <p>Hey ${user.name},</p>
          
          <p>Great news! Your subscription to ${data.product || "Learnrithm AI Pro"} is now active.</p>
          
          <p>Here's your subscription information:</p>
          <ul style="margin-left: 20px; margin-bottom: 20px;">
            <li>Subscription ID: ${data.id || "N/A"}</li>
            <li>Start Date: ${formatDate(data.orderDate)}</li>
            <li>Amount: ${formatAmount(data.orderAmount)}</li>
            <li>Payment Method: ${data.cardBrand || "Card"} ending in ${data.cardLastFour || "****"}</li>
            ${data.trialEndsAt ? `<li>Trial End Date: ${formatDate(data.trialEndsAt)}</li>` : ""}
            ${data.subscriptionRenewsAt ? `<li>Next Renewal: ${formatDate(data.subscriptionRenewsAt)}</li>` : ""}
          </ul>
          
          <p>You now have unlimited access to all our premium features. Here's what you can do now:</p>
          <ul style="margin-left: 20px; margin-bottom: 20px;">
            <li>Access all courses and learning materials</li>
            <li>Get personalized AI tutoring without limits</li>
            <li>Track your progress with detailed analytics</li>
            <li>Join exclusive live sessions with our educators</li>
          </ul>
          
          <div style="text-align: center; margin: 30px 0;">
            <a href="${ENV.CLIENT_URL}/dashboard" class="button">Explore Your Dashboard</a>
          </div>
          
          <p>If you have any questions about your subscription or need help with anything, please don't hesitate to contact our support team.</p>
          
          <div class="signature">
            <p>Best regards,</p>
            <p>Peter</p>
            <p>Founder & CEO, Learnrithm AI</p>
          </div>
        </div>
      `;
      break;
    
    case "subscription_updated":
      subject = `Your ${data.product || "Learnrithm AI"} Subscription Has Been Updated`;
      content = `
        <div class="minimalistic">
          <h1>Your Subscription Has Been Updated</h1>
          
          <p>Hey ${user.name},</p>
          
          <p>Your subscription to ${data.product || "Learnrithm AI"} has been updated.</p>
          
          <p>Updated subscription details:</p>
          <ul style="margin-left: 20px; margin-bottom: 20px;">
            <li>Subscription ID: ${data.id || "N/A"}</li>
            <li>Status: ${data.status || "Active"}</li>
            <li>Amount: ${formatAmount(data.orderAmount)}</li>
            ${data.subscriptionRenewsAt ? `<li>Next Renewal: ${formatDate(data.subscriptionRenewsAt)}</li>` : ""}
          </ul>
          
          <p>If you did not request this change or have any questions, please contact our support team immediately.</p>
          
          <div style="text-align: center; margin: 30px 0;">
            <a href="${ENV.CLIENT_URL}/account/subscription" class="button">View Subscription Details</a>
          </div>
          
          <div class="signature">
            <p>Best regards,</p>
            <p>Peter</p>
            <p>Founder & CEO, Learnrithm AI</p>
          </div>
        </div>
      `;
      break;
    
    case "subscription_cancelled":
      subject = `Your ${data.product || "Learnrithm AI"} Subscription Has Been Cancelled`;
      content = `
        <div class="minimalistic">
          <h1>Your Subscription Has Been Cancelled</h1>
          
          <p>Hey ${user.name},</p>
          
          <p>We're sorry to see you go. Your subscription to ${data.product || "Learnrithm AI"} has been cancelled as requested.</p>
          
          <p>Here's a summary of your cancelled subscription:</p>
          <ul style="margin-left: 20px; margin-bottom: 20px;">
            <li>Subscription ID: ${data.id || "N/A"}</li>
            <li>Cancellation Date: ${formatDate(data.orderDate)}</li>
          </ul>
          
          <p>You will continue to have access to your premium features until the end of your current billing period. After that, your account will be converted to the free tier.</p>
          
          <p>We'd love to know what we could have done better. If you have a moment, please let us know why you decided to cancel:</p>
          
          <div style="text-align: center; margin: 30px 0;">
            <a href="${ENV.CLIENT_URL}/feedback" class="button">Share Your Feedback</a>
          </div>
          
          <p>If you change your mind, you can always resubscribe from your account settings.</p>
          
          <div class="signature">
            <p>Best regards,</p>
            <p>Peter</p>
            <p>Founder & CEO, Learnrithm AI</p>
          </div>
        </div>
      `;
      break;
    
    case "subscription_payment_success":
      subject = `Payment Received for Your ${data.product || "Learnrithm AI"} Subscription`;
      content = `
        <div class="minimalistic">
          <h1>Payment Successful</h1>
          
          <p>Hey ${user.name},</p>
          
          <p>We've successfully processed your payment for ${data.product || "Learnrithm AI"}.</p>
          
          <p>Payment details:</p>
          <ul style="margin-left: 20px; margin-bottom: 20px;">
            <li>Amount: ${formatAmount(data.orderAmount)}</li>
            <li>Date: ${formatDate(data.orderDate)}</li>
            <li>Payment Method: ${data.cardBrand || "Card"} ending in ${data.cardLastFour || "****"}</li>
            ${data.subscriptionRenewsAt ? `<li>Next Renewal: ${formatDate(data.subscriptionRenewsAt)}</li>` : ""}
          </ul>
          
          <p>Thank you for your continued support. Your subscription is active and you have full access to all premium features.</p>
          
          <div style="text-align: center; margin: 30px 0;">
            <a href="${ENV.CLIENT_URL}/dashboard" class="button">Go to Dashboard</a>
          </div>
          
          <div class="signature">
            <p>Best regards,</p>
            <p>Peter</p>
            <p>Founder & CEO, Learnrithm AI</p>
          </div>
        </div>
      `;
      break;
    
    case "subscription_payment_failed":
      subject = `Action Required: Payment Failed for Your ${data.product || "Learnrithm AI"} Subscription`;
      content = `
        <div class="minimalistic">
          <h1>Payment Failed</h1>
          
          <p>Hey ${user.name},</p>
          
          <p>We weren't able to process your payment for ${data.product || "Learnrithm AI"}.</p>
          
          <p>Here are the details:</p>
          <ul style="margin-left: 20px; margin-bottom: 20px;">
            <li>Amount: ${formatAmount(data.orderAmount)}</li>
            <li>Date: ${formatDate(data.orderDate)}</li>
            <li>Payment Method: ${data.cardBrand || "Card"} ending in ${data.cardLastFour || "****"}</li>
          </ul>
          
          <p>To ensure continued access to your premium features, please update your payment information as soon as possible. We'll try to process your payment again in the next few days.</p>
          
          <div style="text-align: center; margin: 30px 0;">
            <a href="${ENV.CLIENT_URL}/account/payment" class="button">Update Payment Method</a>
          </div>
          
          <p>If you need any assistance, please contact our support team.</p>
          
          <div class="signature">
            <p>Best regards,</p>
            <p>Peter</p>
            <p>Founder & CEO, Learnrithm AI</p>
          </div>
        </div>
      `;
      break;
    
    default:
      // Generic payment notification
      subject = `${data.product || "Learnrithm AI"} - Payment Notification`;
      content = `
        <div class="minimalistic">
          <h1>Payment Notification</h1>
          
          <p>Hey ${user.name},</p>
          
          <p>This is a notification regarding your ${data.product || "Learnrithm AI"} account.</p>
          
          <p>Details:</p>
          <ul style="margin-left: 20px; margin-bottom: 20px;">
            <li>Event: ${eventType}</li>
            <li>Date: ${formatDate(data.orderDate)}</li>
            ${data.orderAmount ? `<li>Amount: ${formatAmount(data.orderAmount)}</li>` : ""}
            ${data.status ? `<li>Status: ${data.status}</li>` : ""}
          </ul>
          
          <p>If you have any questions about this notification, please contact our support team.</p>
          
          <div style="text-align: center; margin: 30px 0;">
            <a href="${ENV.CLIENT_URL}/account" class="button">View Your Account</a>
          </div>
          
          <div class="signature">
            <p>Best regards,</p>
            <p>Peter</p>
            <p>Founder & CEO, Learnrithm AI</p>
          </div>
        </div>
      `;
  }

  // Send the email using our standard sendEmail function
  await sendEmail({
    to: user.email,
    subject,
    html: createEmailTemplate(content),
  });
};

// All functions are already exported with 'export const'
