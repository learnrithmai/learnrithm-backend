// testEmail.js - A simple script to test email sending functionality
const { sendRegisterEmail } = require('./dist/utils/emailUtils');

// Set up the test user
const testUser = {
  name: "Test User",
  email: "test@example.com" // Replace with your test email address
};

// Call the email function
async function testEmailSending() {
  console.log("Testing email sending functionality...");
  try {
    const result = await sendRegisterEmail(testUser);
    console.log("Email sent successfully!", result);
  } catch (error) {
    console.error("Failed to send email:", error);
  }
}

// Run the test
testEmailSending();
