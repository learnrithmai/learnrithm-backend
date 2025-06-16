# ZeptoMail Integration Tips

This document provides tips and solutions for common issues with ZeptoMail integration in the Learnrithm backend.

## Common Issues

### 553 Relaying Disallowed Error

If you encounter an error like this:
```
Message failed: 553 Relaying disallowed as emailapikey@localhost
```

This happens because ZeptoMail requires proper identification of your domain. The solution is:

1. Set the `name: "learnrithm.com"` parameter in the SMTP transport config
2. Always use a valid `from` address from your verified domain (e.g., `noreply@learnrithm.com`)

### Nodemailer Configuration for ZeptoMail

The key configuration parameters for ZeptoMail are:

```javascript
const transport = nodemailer.createTransport({
    host: "smtp.zeptomail.com",
    port: 587, // Or 465 for SSL
    secure: false, // Use 'true' for port 465, 'false' for 587
    auth: {
        user: "emailapikey", // Fixed username for ZeptoMail
        pass: "your-zepto-api-key" // Your ZeptoMail API key
    },
    name: "learnrithm.com", // CRITICAL - identifies your domain to ZeptoMail
    tls: {
        rejectUnauthorized: false // Only in development
    }
});
```

### Email Best Practices

1. **Always use your verified domain**: Send emails only from addresses at your verified domain, e.g., `noreply@learnrithm.com`

2. **Proper format**: Use this format for the `from` field:
   ```
   '"Learnrithm AI" <noreply@learnrithm.com>'
   ```

3. **Testing**: Use the `npm run test:email` script to test email functionality

## Environment Variables

Ensure these environment variables are set correctly:

```
EMAIL_SMTP_HOST=smtp.zeptomail.com
EMAIL_SMTP_PORT=587
EMAIL_SMTP_USERNAME=emailapikey
EMAIL_SMTP_PASSWORD=your-zepto-api-key
```

## Troubleshooting

If you encounter any issues:

1. Check the error code and message in the logs
2. Verify your API key is correct
3. Make sure your domain is properly verified with ZeptoMail
4. Run the `npm run test:email` script to isolate email issues

## Testing Email Functionality

Use these commands to test email functionality:

```bash
# Simple email test
npm run test:email

# More detailed testing
node simple-zeptomail-test.js
```
