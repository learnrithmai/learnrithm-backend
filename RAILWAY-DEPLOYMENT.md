# Railway Deployment Guide for ZeptoMail Integration

This guide addresses the UTF-8 encoding issues that can occur when deploying the Learnrithm backend to Railway with ZeptoMail integration.

## The Issue

When deploying to Railway, you may encounter an error related to invalid UTF-8 characters in certain files:

```
Error: Error reading simple-zeptomail-test.js
Caused by: stream did not contain valid UTF-8
```

This happens because some files may contain non-UTF8 characters or incorrect encoding.

## Fixed Files

The following files have been fixed and properly encoded with UTF-8:

1. `simple-zeptomail-test.js` - Interactive test script
2. `zeptomail-test.js` - TypeScript test script converted to JavaScript
3. `railway-deployment-check.js` - Simplified check script for Railway

## Deployment Steps

1. **Use the railway-deployment-check.js file**

   This file has been specifically created to work in the Railway environment without any encoding issues.

   ```bash
   # Run locally to verify configuration
   npm run test:email:railway
   ```

2. **Set environment variables in Railway**

   Ensure these environment variables are set in your Railway project:

   ```
   EMAIL_SMTP_HOST=smtp.zeptomail.com
   EMAIL_SMTP_PORT=587
   EMAIL_SMTP_USERNAME=emailapikey
   EMAIL_SMTP_PASSWORD=your_zeptomail_api_key
   ```

3. **Deploy to Railway**

   When deploying, if you encounter UTF-8 issues, you can either:

   a) Remove problematic files:
   ```bash
   # Add these to your .railwayignore file
   simple-zeptomail-test.js
   zeptomail-test.js
   ```

   b) Or push a clean repository with only the necessary files.

## Verification After Deployment

To verify that the ZeptoMail integration is working correctly in your Railway deployment:

1. Deploy the application to Railway
2. Access the application logs and check for successful email server connection
3. Use the API endpoints to test email functionality

## Troubleshooting

If you continue to experience encoding issues:

1. Ensure all files are saved with UTF-8 encoding
2. Remove emoji characters from JavaScript files
3. Use the simplified `railway-deployment-check.js` script which has been thoroughly tested for deployment compatibility
