import { transporter } from "@/config/email/nodemailConfig";
import logger from "@/utils/chalkLogger";
import { ENV } from "@/validations/envSchema";

/**
 * Tests the email configuration by attempting to verify the connection
 * @returns {Promise<boolean>} True if configuration is valid, false otherwise
 */
export const testEmailConfig = async (): Promise<boolean> => {  try {
    // Verify connection configuration
    await transporter.verify();
    logger.info("EMAIL CONFIG", "Email configuration is valid and connection is working");
    return true;
  } catch (error: unknown) {
    const err = error as Error;
    logger.error("EMAIL CONFIG", `Email configuration error: ${err?.message || 'Unknown error'}`);
      // Log more detailed diagnostics
    logger.warning("EMAIL CONFIG", "Current email settings:");
    logger.warning("EMAIL CONFIG", `Host: ${ENV.EMAIL_SMTP_HOST || 'Not set'}`);
    logger.warning("EMAIL CONFIG", `Port: ${ENV.EMAIL_SMTP_PORT || 'Not set'}`);
    logger.warning("EMAIL CONFIG", `Username: ${ENV.EMAIL_SMTP_USERNAME ? '****' + ENV.EMAIL_SMTP_USERNAME.substring(ENV.EMAIL_SMTP_USERNAME.indexOf('@')) : 'Not set'}`);
    logger.warning("EMAIL CONFIG", `Password: ${'*'.repeat(ENV.EMAIL_SMTP_PASSWORD?.length || 0) || 'Not set'}`);
    
    return false;
  }
};

/**
 * Sends a test email to verify email sending functionality
 * @param {string} testEmailAddress The email address to send the test to
 * @returns {Promise<boolean>} True if email was sent successfully, false otherwise
 */
export const sendTestEmail = async (testEmailAddress: string): Promise<boolean> => {  try {    const result = await transporter.sendMail({
      from: ENV.EMAIL_SMTP_USERNAME
        ? `Learnrithm AI <${ENV.EMAIL_SMTP_USERNAME}>`
        : "support@learnrithm.com",
      to: testEmailAddress,
      subject: "Email Configuration Test",
      text: "This is a test email to verify the email configuration is working correctly.",
      html: "<p>This is a test email to verify the email configuration is working correctly.</p>"
    });
    
    logger.info("EMAIL TEST", `Test email sent successfully: ${JSON.stringify(result)}`);
    return true;
  } catch (error: unknown) {
    const err = error as Error;
    logger.error("EMAIL TEST", `Failed to send test email: ${err?.message || 'Unknown error'}`);
    return false;
  }
};
