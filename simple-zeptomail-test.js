// Simple ZeptoMail test script
require('dotenv').config();

const nodemailer = require('nodemailer');

// Create a transporter with ZeptoMail settings from the .env file or fallback to defaults
const transport = nodemailer.createTransport({
    host: process.env.EMAIL_SMTP_HOST || "smtp.zeptomail.com",
    port: parseInt(process.env.EMAIL_SMTP_PORT || "587"),
    secure: parseInt(process.env.EMAIL_SMTP_PORT || "587") === 465, // true for 465, false for other ports
    auth: {
        user: process.env.EMAIL_SMTP_USERNAME || "emailapikey", // Fixed username for ZeptoMail
        pass: process.env.EMAIL_SMTP_PASSWORD || "" // ZeptoMail API key as password
    },
    // Critical settings to fix the "Relaying disallowed" error
    name: "learnrithm.com", // Identifies your domain to ZeptoMail
    from: '"Learnrithm AI" <noreply@learnrithm.com>', // Sets default FROM
    tls: {
        rejectUnauthorized: false // Accept self-signed certificates
    }
});

// Log configuration (with password masked)
console.log('Email Configuration:');
console.log(`- Host: ${process.env.EMAIL_SMTP_HOST}`);
console.log(`- Port: ${process.env.EMAIL_SMTP_PORT}`);
console.log(`- Username: ${process.env.EMAIL_SMTP_USERNAME}`);
console.log(`- Password: ${process.env.EMAIL_SMTP_PASSWORD ? '******' : 'NOT SET'}`);
console.log(`- From: noreply@learnrithm.com`);

// Define the email
const mailOptions = {
    from: '"Learnrithm Team" <noreply@learnrithm.com>',
    to: 'peter@learnrithm.com', // Change this if needed
    subject: 'ZeptoMail Test Email',
    html: '<h1>Test Email</h1><p>This email was sent successfully using ZeptoMail from the Learnrithm backend.</p>',
};

// Send the email
console.log(`\nAttempting to send email to ${mailOptions.to}...`);
transport.sendMail(mailOptions)
    .then(info => {
        console.log('✅ Email sent successfully!');
        console.log('Message ID:', info.messageId);
        console.log('Response:', info.response);
        console.log('Accepted:', info.accepted);
        console.log('\nEmail delivery was successful.');
    })
    .catch(error => {
        console.error('❌ Failed to send email:');
        console.error('Error code:', error.code);
        console.error('Error message:', error.message);
        
        if (error.code === 'EAUTH') {
            console.error('\nAuthentication failed. Please check your ZeptoMail API key.');
        } else if (error.code === 'ESOCKET') {
            console.error('\nConnection failed. Please check your network settings and firewall.');
        } else if (error.code === 'EENVELOPE') {
            console.error('\nInvalid envelope. Please check sender and recipient addresses.');
        }
        
        console.error('\nFull error details:', error);
    });
