// ZeptoMail test script
import { sendEmail } from "./src/utils/emailUtils";
import { createEmailTemplate } from "./src/utils/emailUtils";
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
  const recipient = await new Promise((resolve) => {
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
    // Create email content with the standard template
    const emailContent = createEmailTemplate({
      subject: "ZeptoMail Test from Learnrithm",
      heading: "ZeptoMail Integration Test",
      previewText: "Testing ZeptoMail integration with Learnrithm",
      paragraphs: [
        `This is a test email sent from the Learnrithm backend using ZeptoMail on ${format(new Date(), "MMMM do, yyyy 'at' h:mm a")}.`,
        "If you're seeing this email with proper formatting, the ZeptoMail integration is working correctly!",
        "You can now use ZeptoMail for all your email sending needs in the Learnrithm platform."
      ],
      ctaButton: {
        text: "Visit Learnrithm",
        url: "https://learnrithm.com"
      },
      footerText: "This is an automated test message. Please ignore if received in error."
    });

    const result = await sendEmail({
      to: recipient,
      subject: "ZeptoMail Test from Learnrithm",
      html: emailContent
    });

    console.log("✅ Email sent successfully!");
    console.log("📝 Message ID:", result.messageId);    console.log("👥 Accepted recipients:", result.accepted);
  } catch (error) {
    console.error("❌ Failed to send test email:", error.message);
    console.error("Details:", error);
  } finally {
    rl.close();
  }
}

// Run the test
testZeptoMail();
