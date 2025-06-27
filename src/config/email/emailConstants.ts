/**
 * Email Constants
 * 
 * This file defines standard email settings to ensure consistent email sending
 * across the application. Using these constants helps prevent issues with
 * email delivery and sender addresses.
 */

/**
 * The standard From address for all system emails
 * This must use the authorized domain in ZeptoMail
 */
export const STANDARD_FROM_ADDRESS = '"Learnrithm AI" <noreply@learnrithm.com>';

/**
 * Email signature blocks used in various email templates
 */
export const EMAIL_SIGNATURES = {
  founder: `
    <div class="signature">
      <p>Best regards,</p>
      <p>Peter</p>
      <p>Founder & CEO, Learnrithm AI</p>
    </div>
  `,
  support: `
    <div class="signature">
      <p>Best regards,</p>
      <p>The Learnrithm AI Team</p>
    </div>
  `
};

/**
 * Standard attachment config for logo in emails
 */
export const LOGO_ATTACHMENT = {
  filename: "Full logo.png",
  path: "public/images/Full logo.png",
  cid: "logo.png"
};
