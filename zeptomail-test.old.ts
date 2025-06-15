// ZeptoMail test script
import * as emailUtils from "./src/utils/emailUtils";
import { format } from "date-fns";
import dotenv from "dotenv";
import readline from "readline";

// Load environment variables
dotenv.config();

// Create readline interface for user input
const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout
});

async function testZeptoMail() {
  console.log("\n🌐 Testing ZeptoMail integration...\n");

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

  try {    // Create a simple HTML email content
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
              <a href="https://learnrithm.com" class="button">Visit Learnrithm</a>
            </p>
            <p style="font-size: 14px; color: #666;">This is an automated test message. Please ignore if received in error.</p>
          </div>
          <div class="footer">
            <p>© ${new Date().getFullYear()} Learnrithm AI. All rights reserved.</p>
          </div>
        </div>
      </body>
    </html>
    `;    // Import the utilities dynamically to avoid module issues
    const { sendEmail } = require('./src/utils/emailUtils');

    const result = await sendEmail({
      to: recipient,
      subject: "ZeptoMail Test from Learnrithm",
      html: emailContent
    });

    console.log("✅ Email sent successfully!");
    console.log("📝 Message ID:", result.messageId);
    console.log("👥 Accepted recipients:", result.accepted);
  } catch (error: any) {
    console.error("❌ Failed to send test email:", error.message);
    console.error("Details:", error);
  } finally {
    rl.close();
  }
}

// Run the test
testZeptoMail();
