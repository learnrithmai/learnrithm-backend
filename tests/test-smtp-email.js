// Simple script to test SMTP email sending
require('dotenv').config();
const nodemailer = require('nodemailer');

// SMTP configuration
const smtpConfig = {
  host: process.env.EMAIL_SMTP_HOST || 'smtp.zeptomail.com',
  port: parseInt(process.env.EMAIL_SMTP_PORT || '587', 10),
  secure: false, // true for 465, false for other ports
  auth: {
    user: process.env.EMAIL_SMTP_USERNAME || 'emailapikey',
    pass: process.env.EMAIL_SMTP_PASSWORD
  }
};

// Create transporter
const transporter = nodemailer.createTransport(smtpConfig);

// Email options
const mailOptions = {
  from: process.env.EMAIL_FROM || 'notifications@learnrithm.com',
  to: 'test@example.com', // Replace with actual email for testing
  subject: 'Test Email from Learnrithm',
  text: 'This is a test email from Learnrithm backend.',
  html: '<h1>Test Email</h1><p>This is a test email from Learnrithm backend.</p>'
};

// Verify connection configuration
transporter.verify(function(error, success) {
  if (error) {
    console.error('❌ SMTP Connection Error:', error);
  } else {
    console.log('✅ Server is ready to take our messages');
    
    // Send test email
    transporter.sendMail(mailOptions, (error, info) => {
      if (error) {
        console.error('❌ Error sending email:', error);
      } else {
        console.log('✅ Email sent:', info.messageId);
        console.log('Preview URL:', nodemailer.getTestMessageUrl(info));
      }
    });
  }
});
