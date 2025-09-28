# 🛡️ Webhook Security System

This document describes the security measures implemented for the Polar webhook endpoints to protect against bots, hackers, and malicious requests.

## 🚀 Security Features

### 1. **Bot and Hacker Detection**

- **Malicious User Agent Blocking**: Automatically blocks known scanning tools
  - sqlmap, nmap, nikto, masscan, zap, burp, havij, acunetix, w3af, etc.
- **Bot Pattern Recognition**: Identifies suspicious bot behavior
- **Empty/Short User Agent Detection**: Flags requests with missing or very short user agents

### 2. **Rate Limiting**

- **Per-IP Rate Limiting**: Maximum 30 requests per minute per IP address
- **Automatic Cleanup**: Old rate limit entries are cleaned up automatically
- **429 Response**: Rate-limited requests receive proper HTTP 429 status

### 3. **IP-Based Protection**

- **Trusted IP Whitelist**: Known webhook sources bypass security checks
- **Suspicious IP Filtering**: Blocks known malicious IP ranges
- **Configurable IP Ranges**: Easy to add/remove trusted IPs

### 4. **Content Validation**

- **Content Type Checking**: Ensures webhooks use proper `application/json`
- **Payload Size Limits**: Maximum 1MB payload size (reduced from 10MB)
- **Proper JSON Validation**: Only accepts valid JSON payloads

### 5. **Signature Verification** (Optional)

- **HMAC SHA-256 Verification**: Validates webhook signatures when `POLAR_WEBHOOK_SECRET` is configured
- **Timestamp Validation**: Prevents replay attacks (5-minute window)
- **Timing-Safe Comparison**: Uses cryptographically secure comparison

### 6. **Comprehensive Logging**

- **Risk-Based Logging**: Different log levels based on threat assessment
- **Security Context**: Logs IP, User Agent, and security decisions
- **Audit Trail**: Complete record of security events

## 📋 Protected Endpoints

### Main Webhook Endpoints

- `POST /webhooks/polar` - Main Polar webhook endpoint
- `POST /api/v2/payment/polar/webhook` - Alternative webhook endpoint

### Status Endpoints

- `GET /api/v2/payment/polar/health` - Health check with security status
- `GET /api/v2/payment/security/status` - Detailed security status

## ⚙️ Configuration

### Environment Variables

```bash
# Optional: Enable signature verification
POLAR_WEBHOOK_SECRET=your_webhook_secret_here

# Other Polar settings
POLAR_ACCESS_TOKEN=your_access_token
POLAR_API_KEY=your_api_key
POLAR_BASE_URL=https://api.polar.sh
```

### Security Levels

- **Low Risk**: Normal requests that pass all checks
- **Medium Risk**: Suspicious but allowed (e.g., bot user agents from trusted IPs)
- **High Risk**: Blocked requests (malicious tools, suspicious IPs)

## 🔧 Customization

### Adding Trusted IPs

Edit `src/middleware/webhookSecurity.ts`:

```typescript
const TRUSTED_WEBHOOK_IPS = [
  '127.0.0.1', // Localhost
  '::1', // IPv6 localhost
  '185.199.108.0/22', // Example: Polar's IP range
  // Add more trusted IPs here
];
```

### Adjusting Rate Limits

```typescript
const RATE_LIMIT_WINDOW = 60000; // 1 minute
const RATE_LIMIT_MAX_REQUESTS = 30; // Max requests per window
```

### Adding Malicious Patterns

```typescript
const MALICIOUS_USER_AGENTS = [
  /sqlmap/i,
  /nmap/i,
  // Add more patterns here
];
```

## 🧪 Testing

Use the test utility to verify security features:

```bash
# Run security tests
npm run test:security
```

Or manually test endpoints:

```bash
# Normal request (should work)
curl -X POST http://localhost:5000/webhooks/polar \
  -H "Content-Type: application/json" \
  -H "User-Agent: Polar-Webhooks/1.0" \
  -d '{"test": "data"}'

# Malicious request (should be blocked)
curl -X POST http://localhost:5000/webhooks/polar \
  -H "Content-Type: application/json" \
  -H "User-Agent: sqlmap/1.0" \
  -d '{"test": "data"}'
```

## 📊 Monitoring

### Security Status

Check the security status endpoint:

```
GET /api/v2/payment/security/status
```

Response:

```json
{
  "service": "webhook-security",
  "status": "active",
  "features": {
    "maliciousUserAgentBlocking": "enabled",
    "suspiciousIPFiltering": "enabled",
    "rateLimiting": "enabled (30 req/min per IP)",
    "contentTypeValidation": "enabled",
    "payloadSizeLimit": "enabled (1MB max)",
    "signatureVerification": "enabled/disabled",
    "timestampValidation": "enabled"
  }
}
```

### Log Monitoring

Security events are logged with these prefixes:

- `[WEBHOOK-SECURITY] HIGH RISK:` - Blocked malicious requests
- `[WEBHOOK-SECURITY] MEDIUM RISK:` - Suspicious but allowed requests
- `[WEBHOOK-SECURITY] Security check passed` - Normal requests

## 🚨 Incident Response

### High-Risk Blocked Requests

1. Check logs for IP addresses and patterns
2. Consider adding IPs to permanent blocklist
3. Review and update malicious patterns if needed

### Rate Limit Violations

1. Investigate source IP for legitimacy
2. Consider adding legitimate sources to trusted IPs
3. Adjust rate limits if needed for legitimate traffic

### Signature Verification Failures

1. Verify webhook secret configuration
2. Check with Polar for any changes to signature format
3. Review timestamp validation settings

## 🔄 Maintenance

### Regular Tasks

- Monitor security logs for new attack patterns
- Update malicious user agent patterns
- Review and update trusted IP lists
- Test security features after updates

### Emergency Procedures

- Temporarily block all webhook traffic by returning early in middleware
- Add emergency IP blocks to SUSPICIOUS_IP_PATTERNS
- Disable signature verification if needed (remove POLAR_WEBHOOK_SECRET)

## ✅ Security Checklist

- [x] Malicious user agent detection
- [x] Rate limiting per IP
- [x] Trusted IP whitelisting
- [x] Content type validation
- [x] Payload size limits
- [x] Optional signature verification
- [x] Timestamp validation
- [x] Comprehensive logging
- [x] Security status monitoring
- [x] Graceful error handling

The webhook security system provides a balanced approach between protection and functionality, ensuring legitimate Polar webhooks work while blocking malicious requests.
