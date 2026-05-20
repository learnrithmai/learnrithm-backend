# Backend Scripts

This directory contains utility scripts for debugging and testing the Learnrithm backend.

## Available Scripts

### Apple OAuth Debug Script

**File:** `debug-apple-oauth.js`

**Purpose:** Debug Apple Sign In OAuth integration issues

**Usage:**
```bash
# Make sure the backend server is running
npm run dev

# In another terminal, run the debug script
node scripts/debug-apple-oauth.js
```

**What it tests:**
1. Apple OAuth health check endpoint
2. Configuration validation
3. Client secret generation
4. Error handling with invalid codes
5. Request validation

**Expected Output:**
```
🍎 Apple OAuth Debugging Script
================================

Test 1: Apple OAuth Health Check
-------------------------------
✅ Health check passed!
Status: configured

Configuration:
- Client ID: ✅ Present
- Redirect URI: ✅ Present
- Team ID: ✅ Present
- Key ID: ✅ Present

Client Secret Generation: success
```

## Environment Setup

Make sure your `.env.development.local` file contains:

```bash
# Apple OAuth Configuration
APPLE_CLIENT_ID=com.yourcompany.app
APPLE_REDIRECT_URI=http://localhost:5002/api/v2/oauth/apple/callback
APPLE_TEAM_ID=ABC123XYZ
APPLE_KEY_ID=XYZ789ABC
APPLE_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----
MIGTAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBHkwdwIBAQQg...
-----END PRIVATE KEY-----"
```

## Troubleshooting

### Script fails to connect
- Ensure backend server is running: `npm run dev`
- Check the port configuration (default: 5002)
- Verify no firewall issues

### Health check fails
- Check environment variables are set
- Verify Apple Developer credentials
- See [APPLE_OAUTH_DEBUG.md](../docs/APPLE_OAUTH_DEBUG.md) for detailed guide

## Adding New Scripts

1. Create script file in this directory
2. Add shebang: `#!/usr/bin/env node`
3. Make executable: `chmod +x scripts/your-script.js`
4. Update this README with usage instructions
5. Test thoroughly before committing

## Security Notes

- Never commit scripts with real credentials or API keys
- Use environment variables for sensitive data
- Remove debug scripts before production deployment
- Keep scripts simple and focused on single purpose