# Apple OAuth Debugging Guide

This guide will help you identify and resolve Apple OAuth issues in the Learnrithm backend.

## Quick Start

1. **Check Apple OAuth Health:**
   ```bash
   curl http://localhost:5002/api/v2/oauth/apple/health
   ```

2. **Run Debug Script:**
   ```bash
   node scripts/debug-apple-oauth.js
   ```

3. **Monitor Logs:**
   Watch the server logs for detailed Apple OAuth information with emojis for easy identification:

## Enhanced Logging

The Apple OAuth flow now includes comprehensive logging at each step:

### Log Levels & Emojis

- 🍎 Apple OAuth initialization
- 🔍 Health check requests
- 🔐 Token generation and signing
- 🔄 Token exchange with Apple
- 🔓 Token decoding
- 👤 User operations (creation, lookup)
- 📧 Email operations
- ✅ Successful operations
- ❌ Failed operations
- ⚠️ Warnings and edge cases

### Log Examples

**Successful Flow:**
```
[INFO] 🍎 Apple OAuth callback initiated
[INFO] Apple callback request data: { hasCode: true, codeLength: 456, hasName: false }
[INFO] Apple OAuth config check: { hasClientId: true, hasRedirectUri: true, ... }
[INFO] 🔑 Generating Apple client secret...
[DEBUG] Apple client secret generation config check: { hasPrivateKey: true, privateKeyLength: 1024, ... }
[DEBUG] 🔐 Signing Apple client secret JWT with ES256 algorithm...
[DEBUG] ✅ Apple client secret generated successfully
[INFO] ✅ Apple client secret generated successfully
[INFO] 🔄 Exchanging authorization code for tokens...
[INFO] ✅ Token exchange successful, response status: 200
[INFO] Token response received: { hasIdToken: true, hasAccessToken: true, ... }
[INFO] 🔓 Decoding Apple ID token...
[INFO] ✅ ID token decoded successfully: { hasEmail: true, hasSub: true, ... }
```

**Error Flow:**
```
[INFO] 🍎 Apple OAuth callback initiated
[ERROR] ❌ Apple token exchange failed: { 
  message: 'invalid_client', 
  status: 400, 
  data: { error: 'invalid_client', error_description: 'The client credentials are invalid' } 
}
```

## Common Issues & Solutions

### 1. Missing Configuration

**Symptom:** Health check returns `"status": "missing_configuration"`

**Solution:**
```bash
# Check environment variables
echo $APPLE_CLIENT_ID
echo $APPLE_REDIRECT_URI
echo $APPLE_TEAM_ID
echo $APPLE_KEY_ID
echo $APPLE_PRIVATE_KEY

# Update .env.development.local with missing variables
```

### 2. Invalid Client Secret

**Symptom:** `"clientSecretGeneration": "failed"` or Apple returns `invalid_client`

**Solution:**
- Verify private key format (must be PEM format starting with `-----BEGIN PRIVATE KEY-----`)
- Check Team ID and Key ID match Apple Developer account
- Ensure private key is not expired

### 3. Invalid Redirect URI

**Symptom:** Apple returns `invalid_redirect_uri`

**Solution:**
- Redirect URI must exactly match what's configured in Apple Developer portal
- Must use HTTPS (except for localhost)
- Check for trailing slashes or protocol mismatches

### 4. Token Exchange Failure

**Symptom:** Various Apple OAuth errors during token exchange

**Common Errors:**
- `invalid_grant`: Authorization code expired or already used
- `invalid_client`: Client credentials invalid
- `invalid_request`: Malformed request

**Debug Steps:**
1. Check detailed error logs with emojis
2. Verify authorization code is fresh
3. Test with health check endpoint
4. Check Apple Developer service status

### 5. Private Email Relay

**Symptom:** User gets `"needsEmail": true` response

**Solution:**
This is normal Apple privacy behavior. Handle the private email flow:
1. Capture the response with `needsEmail: true`
2. Ask user for their email
3. Call `/api/v2/oauth/apple/private-email` endpoint

## Testing Apple OAuth

### Manual Testing

1. **Health Check:**
   ```bash
   curl http://localhost:5002/api/v2/oauth/apple/health
   ```

2. **Get Auth URL:**
   ```bash
   curl "http://localhost:5002/api/v2/oauth/apple/url?state=test_state"
   ```

3. **Debug Script:**
   ```bash
   node scripts/debug-apple-oauth.js
   ```

### Frontend Integration Testing

1. Initiate Apple Sign In from your frontend
2. Monitor backend logs for detailed flow information
3. Check for specific error messages and emojis
4. Test with both regular and private email accounts

## Log Analysis Guide

### Request Entry Point
```
[INFO] 🍎 Apple OAuth callback request received: { 
  method: 'POST', 
  path: '/api/v2/oauth/apple/callback',
  hasCode: true, 
  hasName: false 
}
```

### Configuration Validation
```
[INFO] Apple OAuth config check: { 
  hasClientId: true, 
  hasRedirectUri: true,
  hasTeamId: true,
  hasKeyId: true 
}
```

### Client Secret Generation
```
[DEBUG] Apple client secret generation config check: { 
  hasPrivateKey: true, 
  privateKeyLength: 1024 
}
[DEBUG] 🔐 Signing Apple client secret JWT with ES256 algorithm...
[DEBUG] ✅ Apple client secret generated successfully
```

### Token Exchange
```
[INFO] 🔄 Exchanging authorization code for tokens...
[INFO] ✅ Token exchange successful, response status: 200
```

### User Operations
```
[INFO] 👤 Checking for existing user with email: user@example.com
[INFO] ✅ Existing user found: { userId: 'abc123', method: 'apple' }
[INFO] 🔐 Logging in existing Apple user: user@example.com
```

## Environment Variables Required

```bash
# Apple OAuth Configuration
APPLE_CLIENT_ID=your_app_bundle_id
APPLE_REDIRECT_URI=https://yourdomain.com/api/v2/oauth/apple/callback
APPLE_TEAM_ID=your_team_id
APPLE_KEY_ID=your_key_id
APPLE_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----
MIGTAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBHkwdwIBAQQg...
-----END PRIVATE KEY-----"
```

## Monitoring & Alerts

### Key Metrics to Monitor

1. **Success Rate:** Track successful vs failed Apple OAuth attempts
2. **Error Types:** Categorize errors (config, network, Apple service)
3. **Response Times:** Monitor token exchange and user creation times
4. **Private Email Rate:** Track how many users use private relay

### Alert Conditions

- High failure rate (>10%)
- Configuration errors
- Apple service downtime
- Client secret generation failures

## Support & Resources

- [Apple Sign In JS Documentation](https://developer.apple.com/documentation/signinwithjs)
- [Apple Sign In REST API](https://developer.apple.com/documentation/signinwithapplejs/incorporating_sign_in_with_apple_into_other_platforms)
- [Apple Developer Portal](https://developer.apple.com/account/)

## Troubleshooting Checklist

- [ ] Health check passes
- [ ] All environment variables set
- [ ] Private key in correct PEM format
- [ ] Redirect URI matches Apple Developer config
- [ ] Team ID and Key ID are correct
- [ ] Client secret generates successfully
- [ ] Token exchange works
- [ ] User creation/login works
- [ ] Email services function
- [ ] Private email flow works

---

**Note:** The enhanced logging uses emojis for quick visual identification of issues. Look for ❌ for errors, ⚠️ for warnings, and ✅ for successful operations.