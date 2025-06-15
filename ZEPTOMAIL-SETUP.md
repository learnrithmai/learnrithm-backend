# ZeptoMail Integration Guide for Learnrithm

This guide explains how to set up and test the ZeptoMail email service integration with Learnrithm backend.

## Setup Instructions

1. **Update your `.env` file with ZeptoMail credentials**:

   ```
   # ZeptoMail SMTP Configuration
   EMAIL_SMTP_HOST=smtp.zeptomail.com
   EMAIL_SMTP_PORT=587
   EMAIL_SMTP_USERNAME=emailapikey
   EMAIL_SMTP_PASSWORD=your_zeptomail_api_key_here
   ```

   Replace `your_zeptomail_api_key_here` with your actual ZeptoMail API key.

2. **Restart your server** to apply the new configuration.

## Testing the Integration

You can test the ZeptoMail integration in several ways:

### 1. Using the PowerShell Script (Recommended)

The easiest way to test the email integration is with the PowerShell script:

```powershell
# Run the script and provide email when prompted
.\test-email.ps1

# Or specify email directly
.\test-email.ps1 recipient@example.com
```

### 2. Using Simple Node.js Test

For a basic test without complex HTML templates:

```bash
# Basic test (sends to test@example.com by default)
npm run test:email:basic

# Basic test with custom recipient
node test-email.js recipient@example.com
```

### 3. Using the Interactive Test

For a full HTML template test with interactive prompts:

```bash
npm run test:email:simple
```

This will:
- Prompt you to enter a recipient email address
- Send a test email using ZeptoMail with full HTML formatting
- Show the delivery status

### 2. Using Postman

You can also test via the API endpoints:

1. **Send Test Parent Reminder Email**:
   - Method: POST
   - URL: `http://localhost:3000/api/v2/email-test/send-parent-reminder`
   - Body:
     ```json
     {
       "childName": "John Doe",
       "childEmail": "child@example.com",
       "parentEmail": "your-test-email@example.com",
       "age": 16
     }
     ```

## Troubleshooting

If you encounter issues with email delivery:

1. **Check Server Logs**:
   - Look for error messages related to email sending
   - Verify that the connection to ZeptoMail's SMTP server is successful

2. **Verify Credentials**:
   - Ensure your ZeptoMail API key is correct
   - Make sure you're using the correct SMTP settings

3. **Email Delivery Issues**:
   - Check spam/junk folders
   - Verify sender domain is properly configured in ZeptoMail

## Email Template Usage

The system supports two ways to create email content:

1. **String-based templates** (legacy):
   ```javascript
   const htmlContent = createEmailTemplate(`
     <h1>Your Email Title</h1>
     <p>Your content here...</p>
   `);
   ```

2. **Structured templates** (recommended):
   ```javascript
   const htmlContent = createEmailTemplate({
     subject: "Your Email Subject",
     heading: "Welcome to Learnrithm!",
     previewText: "This text appears in email previews",
     paragraphs: [
       "First paragraph of content",
       "Second paragraph with <strong>formatted</strong> text"
     ],
     ctaButton: {
       text: "Click Here",
       url: "https://learnrithm.com"
     },
     footerText: "Additional information at the bottom"
   });
   ```

The structured approach is recommended for new email templates as it ensures consistent styling and formatting.

## Available Email Functions

The `emailUtils.ts` file provides the following email sending functions:

| Function | Description |
|----------|-------------|
| `sendRegisterEmail` | Welcome email for new users |
| `sendVerificationEmail` | Email verification link |
| `sendResetPasswordEmail` | Password reset link |
| `sendSuccessResetPasswordEmail` | Password reset confirmation |
| `sendParentNotificationEmail` | Notification to parents about child registration |
| `sendParentSubscriptionReminderEmail` | Subscription reminder to parents |
| `sendSocialChannelsInvitationEmail` | Invitation to join Discord/WhatsApp communities |
| `sendSubscriptionFollowUpEmail` | Follow-up for users who haven't upgraded |
| `sendReengagementEmail` | Re-engagement email for inactive users |

## Helper Functions

| Function | Description |
|----------|-------------|
| `sendEmail` | Base function to send emails |
| `createEmailTemplate` | Creates HTML email templates |
| `createStructuredEmail` | Creates structured HTML emails from components |

## Notes

- ZeptoMail replaces the previously used Zoho Mail configuration
- The legacy Zoho configuration is still available but will be removed in future updates
- All email templates include Discord and WhatsApp community links in the footer
- Email templates use a responsive design that works well on desktop and mobile devices
