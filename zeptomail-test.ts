// ZeptoMail test script
import dotenv from "dotenv";
import { format } from "date-fns";
import readline from "readline";
import nodemailer, { TransportOptions } from "nodemailer";
import SMTPTransport from "nodemailer/lib/smtp-transport";
import { ENV } from "./src/validations/envSchema";

// Load environment variables
dotenv.config();

// Create readline interface for user input
const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout
});

// Create transporter using ZeptoMail settings
const createTransporter = () => {
  const smtpConfig: SMTPTransport.Options = {
    host: (ENV.EMAIL_SMTP_HOST as string) || "smtp.zeptomail.com",
    port: parseInt(`${ENV.EMAIL_SMTP_PORT || "587"}`, 10),
    secure: parseInt(`${ENV.EMAIL_SMTP_PORT || "587"}`, 10) === 465,
    auth: {
      user: (ENV.EMAIL_SMTP_USERNAME as string) || "emailapikey",
      pass: (ENV.EMAIL_SMTP_PASSWORD as string) || "",
    },
    // Critical settings to fix the "Relaying disallowed" error
    name: "learnrithm.com", // Identifies your domain to ZeptoMail
    // The 'from' option tells nodemailer to use this address in the MAIL FROM command
    from: '"Learnrithm AI" <noreply@learnrithm.com>',
    // Adding additional TLS options to ensure proper connection
    tls: {
      // Do not fail on invalid certificates - useful in development
      rejectUnauthorized: ENV.NODE_ENV === "production",
    }
  };

  console.log("\n🔐 SMTP Configuration:");
  console.log(`- Host: ${ENV.EMAIL_SMTP_HOST || "smtp.zeptomail.com"}`);
  console.log(`- Port: ${ENV.EMAIL_SMTP_PORT || "587"}`);
  console.log(`- Secure: ${parseInt(`${ENV.EMAIL_SMTP_PORT || "587"}`, 10) === 465}`);
  console.log(`- Username: ${ENV.EMAIL_SMTP_USERNAME || "emailapikey"}`);
  console.log(`- Password: ${ENV.EMAIL_SMTP_PASSWORD ? "****" : "NOT SET!"}`);
  console.log(`- Sender Domain: learnrithm.com\n`);

  return nodemailer.createTransport(smtpConfig);
};

async function testZeptoMail() {
  console.log("\n🌐 Testing ZeptoMail integration...\n");
  
  // Check if ZeptoMail credentials are configured
  if (!ENV.EMAIL_SMTP_PASSWORD) {
    console.error("❌ ZeptoMail SMTP password is not configured in .env file.");
    console.log("\nPlease ensure you have the following in your .env file:");
    console.log("EMAIL_SMTP_HOST=smtp.zeptomail.com");
    console.log("EMAIL_SMTP_PORT=587"); 
    console.log("EMAIL_SMTP_USERNAME=emailapikey");
    console.log("EMAIL_SMTP_PASSWORD=your_zepto_api_key");
    rl.close();
    return;
  }

  // Ask for recipient email
  const recipient = await new Promise<string>((resolve) => {
    rl.question("Enter recipient email address: ", (email) => {
      resolve(email);
    });
  });

  if (!recipient || !recipient.includes('@')) {
    console.error("❌ Invalid email address provided. Test aborted.");
    rl.close();
    return;
  }

  console.log(`\n📧 Sending test email to ${recipient}...\n`);

  try {
    // Create the email HTML
    const emailContent = `
    <!DOCTYPE html>
    <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>ZeptoMail Test</title>
        <style>
          body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; }
          .container { max-width: 600px; margin: 0 auto; padding: 20px; }
          .header { background-color: #f0f4f8; padding: 20px; text-align: center; }
          .content { padding: 20px; }
          .button { display: inline-block; background-color: #3b82f6; color: white; text-decoration: none; padding: 10px 20px; border-radius: 4px; }
          .footer { margin-top: 30px; text-align: center; font-size: 12px; color: #666; }
        </style>
      </head>
      <body>
        <div class="container">
          <div class="header">
            <h1>ZeptoMail Integration Test</h1>
          </div>
          <div class="content">
            <p>This is a test email sent from the Learnrithm backend using ZeptoMail on ${format(new Date(), "MMMM do, yyyy 'at' h:mm a")}.</p>
            <p>If you're seeing this email with proper formatting, the ZeptoMail integration is working correctly!</p>
            <p>You can now use ZeptoMail for all your email sending needs in the Learnrithm platform.</p>
            <p style="text-align: center; margin: 30px 0;">
              <a href="https://learnrithm.com" class="button" style="color: white;">Visit Learnrithm</a>
            </p>
            <p style="font-size: 14px; color: #666;">This is an automated test message. Please ignore if received in error.</p>
          </div>
          <div class="footer">
            <p>© ${new Date().getFullYear()} Learnrithm AI. All rights reserved.</p>
          </div>
        </div>
      </body>
    </html>
    `;

    // Create transporter and send email
    const transporter = createTransporter();
    const result = await transporter.sendMail({
      from: `Learnrithm AI <noreply@learnrithm.com>`,
      to: recipient,
      subject: "ZeptoMail Test from Learnrithm",
      html: emailContent
    });

    console.log("✅ Email sent successfully!");
    console.log("📝 Message ID:", result.messageId);
    console.log("👥 Accepted recipients:", result.accepted);
    console.log("\n✨ ZeptoMail integration is working correctly!");
  } catch (error: any) {
    console.error("❌ Failed to send test email:", error.message);
    console.error("Details:", error);
  } finally {
    rl.close();
  }
}

// Run the test
testZeptoMail();
