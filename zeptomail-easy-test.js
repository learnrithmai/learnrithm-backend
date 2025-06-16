// Easy ZeptoMail test for Learnrithm
// Run with: node zeptomail-easy-test.js [recipient-email]
require('dotenv').config();

const nodemailer = require('nodemailer');

// Get the recipient email from command line or use default
const recipient = process.argv[2] || 'sewanu2005@gmail.com';

console.log(`\n🚀 ZeptoMail Test - Learnrithm`);
console.log(`------------------------------\n`);
console.log(`Sending test email to: ${recipient}\n`);

// Create the proper ZeptoMail transporter
const transport = nodemailer.createTransport({
    host: process.env.EMAIL_SMTP_HOST || "smtp.zeptomail.com",
    port: parseInt(process.env.EMAIL_SMTP_PORT || "587"),
    secure: parseInt(process.env.EMAIL_SMTP_PORT || "587") === 465,
    auth: {
        user: process.env.EMAIL_SMTP_USERNAME || "emailapikey",
        pass: process.env.EMAIL_SMTP_PASSWORD
    },
    // Critical settings for ZeptoMail
    name: "learnrithm.com", // Identifies your domain to ZeptoMail
    // The TLS setting helps with development environments
    tls: {
        rejectUnauthorized: false
    }
});

// Create a simple HTML email
const htmlContent = `
<!DOCTYPE html>
<html>
<head>
    <style>
        body { font-family: Arial, sans-serif; line-height: 1.6; }
        .container { max-width: 600px; margin: 0 auto; padding: 20px; }
        .header { background: #4A90E2; color: white; padding: 20px; text-align: center; }
        .content { padding: 20px; background: #f9f9f9; }
        .footer { font-size: 12px; text-align: center; color: #666; margin-top: 20px; }
    </style>
</head>
<body>
    <div class="container">
        <div class="header">
            <h1>ZeptoMail Test Successful!</h1>
        </div>
        <div class="content">
            <h2>Hello from Learnrithm AI!</h2>
            <p>This is a test email sent at ${new Date().toLocaleString()}.</p>
            <p>If you're seeing this email, the ZeptoMail integration is working correctly!</p>
            <p>Some important points about ZeptoMail:</p>
            <ul>
                <li>Always use a verified domain address as the sender</li>
                <li>Set the "name" parameter to your domain in the SMTP config</li>
                <li>Use proper TLS settings</li>
            </ul>
            <p>Happy emailing!</p>
        </div>
        <div class="footer">
            &copy; ${new Date().getFullYear()} Learnrithm AI - This is an automated test message.
        </div>
    </div>
</body>
</html>
`;

// Send the email
transport.sendMail({
    from: '"Learnrithm AI Test" <noreply@learnrithm.com>',
    to: recipient,
    subject: `ZeptoMail Test at ${new Date().toLocaleTimeString()}`,
    html: htmlContent
})
.then(result => {
    console.log(`✅ Email sent successfully!`);
    console.log(`Message ID: ${result.messageId}`);
    console.log(`Response: ${result.response}`);
    console.log(`\nEmail delivered to: ${result.accepted.join(', ')}`);
    
    // Show all the delivery details
    console.log(`\n📧 Email Details:`);
    console.log(`- From: "Learnrithm AI Test" <noreply@learnrithm.com>`);
    console.log(`- To: ${recipient}`);
    console.log(`- Subject: ZeptoMail Test`);
    console.log(`- Sent via: ZeptoMail SMTP (${process.env.EMAIL_SMTP_HOST}:${process.env.EMAIL_SMTP_PORT})`);
})
.catch(error => {
    console.error(`❌ Error sending email: ${error.message}`);
    
    // Show detailed error information
    console.error(`\nError details:`);
    console.error(`- Code: ${error.code}`);
    console.error(`- Command: ${error.command || 'N/A'}`);
    console.error(`- Response code: ${error.responseCode || 'N/A'}`);
    console.error(`- Response: ${error.response || 'N/A'}`);
    
    // Help with common errors
    if (error.code === 'EAUTH') {
        console.error(`\n💡 This is an authentication error. Check your API key.`);
    }
    else if (error.message.includes('Relaying disallowed')) {
        console.error(`\n💡 This is a relaying error. Make sure to:`);
        console.error(`  1. Set name: "learnrithm.com" in your transport config`);
        console.error(`  2. Use a from address with your verified domain (noreply@learnrithm.com)`);
    }
    
    process.exit(1);
});
