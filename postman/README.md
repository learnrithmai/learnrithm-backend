# Learnrithm OAuth Postman Tests

Comprehensive Postman collection for testing all OAuth endpoints of the Learnrithm backend API.

## 📁 Collection Structure

```
Learnrithm OAuth Tests/
├── 01. Normal OAuth (Email/Password)
│   ├── Health Check - Auth Method
│   ├── Validate Signup Email
│   ├── Register New User
│   ├── Login with Email/Password
│   ├── Refresh Access Token
│   ├── Send Verification Email
│   ├── Forgot Password
│   └── Logout
├── 02. Google OAuth
│   ├── Google OAuth Health Check
│   ├── Get Google Auth URL
│   └── Google OAuth Callback (Manual)
├── 03. iOS/Apple OAuth
│   ├── Apple OAuth Health Check
│   ├── Get Apple Auth URL
│   ├── Apple OAuth Callback (iOS Native)
│   └── Apple OAuth with Private Email
├── 04. Account Linking
│   ├── Link Social Account
│   └── Unlink Social Account
└── 05. Protected Endpoint Test
    └── Get User Profile (Protected)
```

## 🚀 Quick Start

### 1. Import the Collection

1. Open Postman
2. Click **Import** (or drag & drop the file)
3. Select `Learnrithm-OAuth-Tests.postman_collection.json`
4. Click **Import**

### 2. Configure Environment Variables

The collection uses the following variables (configure in Postman Environment or Collection Variables):

| Variable       | Description                 | Example Value                                 |
| -------------- | --------------------------- | --------------------------------------------- |
| `baseUrl`      | API base URL                | <https://6110-154-121-28-154.ngrok-free.app/> |
| `testEmail`    | Test email for registration | `test@example.com`                            |
| `testPassword` | Test password               | `Test123456`                                  |
| `accessToken`  | Auto-filled after login     | \-                                            |
| `refreshToken` | Auto-filled after login     | \-                                            |

### 3. Update Base URL

Before running tests, update the `baseUrl` variable to match your current ngrok URL:

1. Click on the collection name
2. Go to **Variables** tab
3. Update `baseUrl` value to your current ngrok URL

## 📋 Test Flows

### Normal OAuth Flow (Email/Password)

1. **Health Check** → Check if email exists
2. **Validate Signup Email** → Check email availability
3. **Register New User** → Create account
4. **Login** → Get access tokens
5. **Refresh Token** → Get new access token
6. **Send Verification Email** → Send email verification
7. **Forgot Password** → Request password reset
8. **Logout** → Invalidate refresh token

### Google OAuth Flow

1. **Health Check** → Verify Google OAuth configuration
2. **Get Auth URL** → Get Google OAuth URL
3. **Manual Callback** → Handle OAuth callback (requires real authorization code)

**Note:** For Google OAuth callback test:

- Get authorization code from actual Google OAuth flow
- Replace `TEST_CODE` in the callback request
- The test will save tokens automatically on success

### Apple/iOS OAuth Flow

1. **Health Check** → Verify Apple OAuth configuration
2. **Get Auth URL** → Get Apple OAuth URL (for web flow)
3. **iOS Callback** → Handle native iOS callback (requires real identity token)
4. **Private Email** → Handle Apple private relay email

**Note:** For Apple OAuth callback test:

- Get identity token from actual Apple Sign In
- Replace `TEST_APPLE_ID_TOKEN` in the callback request
- The test will save tokens automatically on success

## 🧪 Running Tests

### Run Individual Tests

Click **Send** on any request to run it individually.

### Run Full Collection

1. Click on the collection name
2. Click **Run collection** (or right-click → Run collection)
3. Select which folder to run (or run all)
4. Click **Run** button

### Automated Token Handling

The collection automatically saves `accessToken` and `refreshToken` when:

- Register New User succeeds
- Login succeeds
- Google/Apple OAuth callback succeeds

Tokens are then used automatically in protected endpoints.

## 🔐 Important Notes

### Google OAuth Testing

1. Your Google OAuth redirect URI must be configured to match your ngrok URL:

   ```
   https://your-ngrok-url.ngrok-free.app/api/v2/oauth/google/callback
   ```

2. To get a real authorization code:

   - Use the "Get Google Auth URL" request
   - Open the returned URL in a browser
   - Complete the OAuth flow
   - Copy the `code` parameter from the callback URL

### Apple OAuth Testing

1. For iOS native apps, use the identity token from Apple Sign In SDK
2. The identity token is a JWT that contains user information
3. Apple OAuth requires:
   - App ID (Bundle ID): `com.learnrithm.learnrithmai`
   - Team ID
   - Key ID
   - Private Key

### Account Linking

Account linking requires:

- Existing user account (created via email/password)
- Social account ID from Google/Apple
- Social account access token

## 📊 Test Scripts

Each request includes test scripts that validate:

- ✅ Response status codes
- ✅ Response structure
- ✅ Token presence (for auth endpoints)
- ✅ User data presence (for successful auth)

Tests will log results to Postman Console (View → Show Postman Console).

## 🛠️ Troubleshooting

### "Base URL not found"

- Update the `baseUrl` collection variable
- Ensure your ngrok tunnel is running

### "Invalid credentials"

- Use the test email/password from collection variables
- Or update `testEmail` and `testPassword` variables

### "OAuth configuration error"

- Check health check endpoint response
- Verify environment variables are configured
- For Google: Check `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`
- For Apple: Check `APPLE_APP_ID`, `APPLE_TEAM_ID`, `APPLE_KEY_ID`, `APPLE_PRIVATE_KEY`

### "Authorization code expired"

- Google authorization codes expire quickly (\~10 minutes)
- Get a fresh authorization code and retry

## 📝 Example Response Format

### Successful Login

```json
{
  "success": "Login successful: Test User!",
  "userData": {
    "user": {
      "id": "...",
      "email": "test@example.com",
      "name": "Test User",
      ...
    },
    "tokens": {
      "access": {
        "token": "eyJhbGciOiJIUzI1NiIs...",
        "expires": "2025-01-02T00:00:00.000Z"
      },
      "refresh": {
        "token": "eyJhbGciOiJIUzI1NiIs...",
        "expires": "2025-01-16T00:00:00.000Z"
      }
    }
  }
}
```

## 🔗 API Documentation

Full API documentation available at: `{{baseUrl}}/api-docs`

## 📧 Support

For issues or questions:

- Check the [CLAUDE.md](../CLAUDE.md) documentation
- Review server logs for detailed error messages
- Verify environment variables are properly configured

---

**Last Updated:** 2025-06-03 **Version:** 1.0.0
