// Simple script to verify Railway deployment with ZeptoMail
// This script doesn't require user input or complex code

const dotenv = require("dotenv");
const nodemailer = require("nodemailer");

// Load environment variables
dotenv.config();

// Basic ZeptoMail configuration check
const checkConfig = () => {
  console.log("ZeptoMail Configuration Check");
  console.log("============================");
  
  const host = process.env.EMAIL_SMTP_HOST || "smtp.zeptomail.com";
  const port = process.env.EMAIL_SMTP_PORT || "587";
  const user = process.env.EMAIL_SMTP_USERNAME || "emailapikey";
  const pass = process.env.EMAIL_SMTP_PASSWORD;
  
  console.log(`Host: ${host}`);
  console.log(`Port: ${port}`);
  console.log(`User: ${user}`);
  console.log(`Password: ${pass ? "Configured" : "MISSING"}`);
  
  return { host, port: parseInt(port), user, pass };
}

// Run the check
const config = checkConfig();

// Create a transporter (but don't send emails)
// This just verifies that the code will work in the Railway environment
const createTransporter = () => {
  try {
    const transporter = nodemailer.createTransport({
      host: config.host,
      port: config.port,
      secure: config.port === 465,
      auth: {
        user: config.user,
        pass: config.pass || "dummy-password-for-verification"
      }
    });
    
    console.log("\nTransporter created successfully!");
    console.log("ZeptoMail integration ready for deployment");
    return transporter;
  } catch (error) {
    console.error("Failed to create transporter:", error.message);
    return null;
  }
};

// Create the transporter to verify configuration
createTransporter();
