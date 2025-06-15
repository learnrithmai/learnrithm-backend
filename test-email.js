// Basic test for email functionality
require('dotenv').config();
const nodemailer = require('nodemailer');

// Check environment variables
const emailHost = process.env.EMAIL_SMTP_HOST || 'smtp.zeptomail.com';
const emailPort = process.env.EMAIL_SMTP_PORT || '587';
const emailUser = process.env.EMAIL_SMTP_USERNAME || 'emailapikey';
const emailPass = process.env.EMAIL_SMTP_PASSWORD;

// Validate configuration
console.log('Email configuration check:');
console.log('-------------------------');
console.log(`Host: ${emailHost}`);
console.log(`Port: ${emailPort}`);
console.log(`User: ${emailUser}`);
console.log(`Password: ${emailPass ? 'Configured' : 'MISSING'}`);

// Exit if no password
if (!emailPass) {
  console.error('\nError: EMAIL_SMTP_PASSWORD is not configured in your .env file');
  console.log('Please add it and try again.');
  process.exit(1);
}

// Simple function to send test email
async function sendTestEmail() {
  try {
    // Create transporter
    const transporter = nodemailer.createTransport({
      host: emailHost,
      port: emailPort,
      secure: emailPort === '465',
      auth: {
        user: emailUser,
        pass: emailPass
      }
    });

    // Set recipient (default or from command line)
    const recipient = process.argv[2] || 'smartminds2005@gmail.com';
    
    console.log(`\nSending test email to ${recipient}...`);

    // Send mail
    const info = await transporter.sendMail({
      from: 'Learnrithm AI <noreply@learnrithm.com>',
      to: recipient,
      subject: 'ZeptoMail Test',
      text: 'This is a test email from Learnrithm backend using ZeptoMail',
      html: '<h1>ZeptoMail Test</h1><p>This is a test email from Learnrithm backend.</p>'
    });

    console.log('Email sent successfully!');
    console.log('Message ID:', info.messageId);
    console.log('Preview URL:', nodemailer.getTestMessageUrl(info));
    
  } catch (error) {
    console.error('Error sending email:', error);
  }
}

// Run the test
sendTestEmail();
