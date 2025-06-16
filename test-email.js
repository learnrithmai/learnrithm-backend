// Basic test for email functionality using ZeptoMail
require('dotenv').config();
const nodemailer = require('nodemailer');
const { format } = require('date-fns');

// Check environment variables
const emailHost = process.env.EMAIL_SMTP_HOST || 'smtp.zeptomail.com';
const emailPort = process.env.EMAIL_SMTP_PORT || '587';
const emailUser = process.env.EMAIL_SMTP_USERNAME || 'emailapikey';
const emailPass = process.env.EMAIL_SMTP_PASSWORD;

// Validate configuration
console.log('\n📧 Email Configuration Check:');
console.log('-------------------------');
console.log(`Host: ${emailHost}`);
console.log(`Port: ${emailPort}`);
console.log(`Secure: ${emailPort === '465' ? 'Yes (SSL)' : 'No (TLS)'}`);
console.log(`User: ${emailUser}`);
console.log(`Password: ${emailPass ? '✓ Configured' : '❌ MISSING'}`);
console.log(`Domain: learnrithm.com`);

// Exit if no password
if (!emailPass) {
  console.error('\n❌ Error: EMAIL_SMTP_PASSWORD is not configured in your .env file');
  console.log('Please add it and try again.');
  process.exit(1);
}

// Simple function to send test email
async function sendTestEmail() {
  try {    // Create transporter with improved configuration to fix "Relaying disallowed" error
    const transporter = nodemailer.createTransport({
      host: emailHost,
      port: parseInt(emailPort),
      secure: emailPort === '465',
      auth: {
        user: emailUser,
        pass: emailPass
      },
      // Critical settings to fix the "Relaying disallowed" error
      name: "learnrithm.com", // Identifies your domain to ZeptoMail
      // The 'from' option tells nodemailer to use this address in the MAIL FROM command
      from: '"Learnrithm AI" <noreply@learnrithm.com>', 
      // Add TLS configuration to avoid certificate issues
      tls: {
        rejectUnauthorized: false // Accept self-signed certificates in development
      }
    });

    // Set recipient (default or from command line)
    const recipient = process.argv[2] || 'smartminds2005@gmail.com';
      console.log(`\n📤 Sending test email to ${recipient}...`);
    
    // Current time for testing purposes
    const now = new Date();
    const formattedDate = format(now, "MMMM do, yyyy 'at' h:mm a");

    // Create a nicer HTML email
    const htmlContent = `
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
            <h1>ZeptoMail Test Email</h1>
          </div>
          <div class="content">
            <p>This is a test email sent from the Learnrithm backend using ZeptoMail on ${formattedDate}.</p>
            <p>If you're seeing this email with proper formatting, the ZeptoMail integration is working correctly!</p>
            <p style="text-align: center; margin: 30px 0;">
              <a href="https://learnrithm.com" class="button" style="color: white;">Visit Learnrithm</a>
            </p>
          </div>
          <div class="footer">
            <p>© ${now.getFullYear()} Learnrithm AI. All rights reserved.</p>
          </div>
        </div>
      </body>
    </html>
    `;

    // Send mail with enhanced content
    const info = await transporter.sendMail({
      from: '"Learnrithm AI" <noreply@learnrithm.com>',
      to: recipient,
      subject: 'ZeptoMail Test - ' + formattedDate,
      text: `This is a test email from Learnrithm backend using ZeptoMail sent on ${formattedDate}.`,
      html: htmlContent
    });

    console.log('\n✅ Email sent successfully!');
    console.log('Message ID:', info.messageId);
    console.log('Accepted recipients:', info.accepted.join(', '));
    console.log('Response:', info.response);
    process.exit(0);
    
  } catch (error) {
    console.error('\n❌ Error sending email:');
    console.error('Error message:', error.message);
    
    // Provide more helpful error information based on error code
    if (error.code === 'EAUTH') {
      console.error('\nAuthentication failed. Please check your ZeptoMail API key.');
    } else if (error.code === 'ESOCKET') {
      console.error('\nConnection failed. Please check your network settings and firewall.');
    } else if (error.code === 'EENVELOPE') {
      console.error('\nInvalid envelope. Please check sender and recipient addresses.');
    }
    
    console.error('\nFull error details:', error);
    process.exit(1);
  }
}

// Run the test
sendTestEmail().catch(err => {
  console.error('Unhandled error:', err);
  process.exit(1);
});
