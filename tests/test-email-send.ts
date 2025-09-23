import { sendEmail } from "./src/utils/emailUtils";
import { ENV } from "./src/validations/envSchema";

async function testEmailSending() {
  console.log('Testing email sending...');
  
  // Log current environment
  console.log('Environment:', ENV.NODE_ENV);
  console.log('SMTP Host:', ENV.EMAIL_SMTP_HOST);
  console.log('SMTP Port:', ENV.EMAIL_SMTP_PORT);
  console.log('SMTP Username:', ENV.EMAIL_SMTP_USERNAME ? '[CONFIGURED]' : 'NOT CONFIGURED');
  
  try {
    const result = await sendEmail({
      to: 'test@example.com', // Replace with a real email for testing
      subject: 'Test Email from Learnrithm',
      text: 'This is a test email from Learnrithm backend.',
      html: '<h1>Test Email</h1><p>This is a test email from Learnrithm backend.</p>'
    });
    
    if (result) {
      console.log('✅ Email sent successfully!');
      console.log('Message ID:', result.messageId);
    } else {
      console.log('❌ Email sending failed (no error thrown but no result)');
    }
  } catch (error) {
    console.error('❌ Error sending email:', error);
  }
}

testEmailSending().catch(console.error);
