# Railway Deployment Troubleshooting Guide

This guide addresses common issues with Railway deployment, specifically the blank screen/loading issue that can occur with the Learnrithm backend.

## The Issue

When the production backend at `backend.learnrithm.com` shows a blank screen that keeps loading indefinitely, this usually indicates one of the following problems:

1. Database connection timeout/failure
2. Missing environment variables
3. CORS configuration issues
4. Static file path problems
5. Error handling issues in the startup process

## Diagnostic Tools

This repository includes several diagnostic tools to help troubleshoot deployment issues:

1. `railway-deployment-healthcheck.js` - A comprehensive health check script
2. `modified-server.js` - A simplified server with improved error handling

## Troubleshooting Steps

### Step 1: Run the Health Check

Run the health check script to diagnose issues:

```bash
npm run diagnose:railway
```

This script will check:
- Required environment variables
- Database connection
- Email configuration
- Static file paths

### Step 2: Try the Debug Server

If the health check identifies issues, try running the modified debug server:

```bash
npm run start:debug
```

This uses a simplified server implementation that:
- Has better error handling
- Won't crash if the database is unavailable
- Provides diagnostic information at the root endpoint

### Step 3: Check Environment Variables

Make sure all required environment variables are set in your Railway project:

```
DATABASE_URL=mongodb+srv://...
NODE_ENV=production
ALLOWED_ORIGINS=["https://app.learnrithm.com","https://learnrithm.com"]
CLIENT_URL=https://learnrithm.com
SERVER_URL=https://backend.learnrithm.com
SERVER_API_URL=https://backend.learnrithm.com/api/v2
JWT_SECRET=your_jwt_secret
OPENAI_API_KEY=your_openai_key
EMAIL_SMTP_PASSWORD=your_zeptomail_password
```

> **Note**: Ensure `ALLOWED_ORIGINS` is properly formatted as a JSON array or comma-separated string.

### Step 4: Verify Database Connection

Make sure your MongoDB database is:
- Accessible from Railway's IP addresses
- Not behind a firewall blocking external connections
- Has the correct connection string with username/password

### Step 5: Check Railway Logs

Look at the Railway logs for error messages:
1. Go to your Railway project dashboard
2. Navigate to the Deployments section
3. Click on the latest deployment
4. View the logs for any errors

### Step 6: Update CORS Configuration

If clients can't connect due to CORS issues, update the `ALLOWED_ORIGINS` environment variable to include all frontend domains.

## Common Solutions

### Fix for Database Timeout

If the database connection is timing out, modify the database connection in `src/config/db/prisma.ts` to include timeout options:

```typescript
const prisma =
  global.prisma ||
  new PrismaClient({
    omit: {
      user: {
        password: true,
      },
    },
    connectionTimeoutMillis: 5000,
    connectTimeoutMS: 5000,
    serverSelectionTimeoutMS: 5000,
  });
```

### Fix for Static File Issues

Ensure the static files are correctly included in your deployment by:
1. Checking that the build process includes copying public files to the dist folder
2. Verifying static file paths in the server configuration

### Fix for CORS Issues

If CORS is blocking connections, update your corsOptions.ts to be more permissive during troubleshooting:

```typescript
export const corsOptions: CorsOptions = {
  origin: function (origin, callback) {
    // During troubleshooting, allow all origins
    callback(null, true);
    
    /* Original code:
    if (!origin && !isProd) return callback(null, true);
    
    if (Array.isArray(ENV.ALLOWED_ORIGINS)) {
      if (ENV.ALLOWED_ORIGINS.includes(origin as string)) {
        callback(null, true);
      }
    } else {
      console.error("ALLOWED_ORIGINS is not an array:", ENV.ALLOWED_ORIGINS);
      callback(new Error("CORS error"));
    }
    */
  },
  credentials: true,
  optionsSuccessStatus: 200,
};
```

## If All Else Fails

If none of the above solutions work, consider:

1. Temporarily deploying the modified debug server to Railway
2. Rolling back to a previous working deployment
3. Checking Railway's status page for service issues
4. Checking MongoDB Atlas (if used) for service issues
