import { Request, Response } from "express";
import { asyncWrapper } from "@/middleware/asyncWrapper";
import { transporter } from "@/config/email/nodemailConfig";
import { ENV } from "@/validations/envSchema";
import logger from "@/utils/chalkLogger";

/**
 * Controller to check email configuration
 * GET /api/v2/test/email/config
 */
export const checkEmailConfig = asyncWrapper(async (req: Request, res: Response) => {
  try {
    // Check email connection
    await transporter.verify();
      // Get email configuration (hide sensitive parts)
    const emailConfig = {
      host: ENV.EMAIL_SMTP_HOST,
      port: ENV.EMAIL_SMTP_PORT,
      secure: ENV.EMAIL_SMTP_PORT === 465,
      username: ENV.EMAIL_SMTP_USERNAME ? 
        `${ENV.EMAIL_SMTP_USERNAME.slice(0, 3)}...${ENV.EMAIL_SMTP_USERNAME.slice(ENV.EMAIL_SMTP_USERNAME.indexOf('@'))}` : 
        'not configured',
      passwordConfigured: ENV.EMAIL_SMTP_PASSWORD ? true : false,
      passwordLength: ENV.EMAIL_SMTP_PASSWORD?.length || 0
    };
    
    return res.status(200).json({
      success: true,
      message: "Email configuration is valid!",
      config: emailConfig
    });
  } catch (error: unknown) {
    const err = error as Error & { code?: string; command?: string; response?: string };
    logger.error("EMAIL CONFIG", `Email config test failed: ${err.message}`);
    
    // Return useful error information
    return res.status(500).json({
      success: false,
      message: "Email configuration failed verification",
      error: err.message,
      errorCode: err.code,
      errorCommand: err.command,
      errorResponse: err.response,      config: {
        host: ENV.EMAIL_SMTP_HOST,
        port: ENV.EMAIL_SMTP_PORT,
        secure: ENV.EMAIL_SMTP_PORT === 465,
        username: ENV.EMAIL_SMTP_USERNAME ? 
          `${ENV.EMAIL_SMTP_USERNAME.slice(0, 3)}...${ENV.EMAIL_SMTP_USERNAME.slice(ENV.EMAIL_SMTP_USERNAME.indexOf('@'))}` : 
          'not configured',
        passwordConfigured: ENV.EMAIL_SMTP_PASSWORD ? true : false
      },
      tips: [
        "Check your email provider's app password requirements",
        "Verify you're using the correct SMTP host and port",
        "Some email providers require using an app-specific password instead of your login password",
        "Make sure 2FA settings aren't blocking the connection",
        "Try using port 587 (TLS) instead of 465 (SSL)",
        "Check if your email provider requires additional security settings"
      ]
    });
  }
});

/**
 * Controller to send a test email
 * POST /api/v2/test/email/send
 */
export const sendTestEmail = asyncWrapper(async (req: Request, res: Response) => {
  try {
    const { recipient, subject = "Test Email", content = "This is a test email" } = req.body;
    
    if (!recipient) {
      return res.status(400).json({
        success: false,
        message: "Recipient email address is required"
      });
    }
      const result = await transporter.sendMail({
      from: ENV.EMAIL_SMTP_USERNAME
        ? `Learnrithm AI <${ENV.EMAIL_SMTP_USERNAME}>`
        : "support@learnrithm.com",
      to: recipient,
      subject,
      text: content,
      html: `<p>${content}</p>`
    });
    
    return res.status(200).json({
      success: true,
      message: `Test email sent successfully to ${recipient}`,
      emailId: result.messageId,
      details: result
    });
    
  } catch (error: unknown) {
    const err = error as Error & { code?: string; command?: string; response?: string };
    logger.error("EMAIL TEST", `Test email failed: ${err.message}`);
    
    return res.status(500).json({
      success: false,
      message: "Failed to send test email",
      error: err.message,
      errorCode: err.code,
      errorCommand: err.command,
      errorResponse: err.response
    });
  }
});
