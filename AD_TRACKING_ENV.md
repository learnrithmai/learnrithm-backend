# Ad Conversion Tracking Environment Variables

## Backend Environment Variables (add to your `.env` file)

### Meta (Facebook/Instagram) Conversions API
```bash
# Get these from: Meta Events Manager → Data Sources → App
META_PIXEL_ID=your_pixel_id_here
META_ACCESS_TOKEN=your_capi_access_token_here
META_API_VERSION=v21.0  # Optional, defaults to v21.0
```

### TikTok Events API
```bash
# Get these from: TikTok Ads Manager → Assets → Events → App Events
TIKTOK_PIXEL_ID=your_pixel_id_here
TIKTOK_ACCESS_TOKEN=your_access_token_here
```

### X (Twitter) Ads Conversions API
```bash
# Get these from: X Ads Manager → Conversion Tracking → Create Pixel
X_PIXEL_ID=your_pixel_id_here
X_ADS_ACCESS_TOKEN=your_bearer_token_here

# X Ads Specific Event IDs from Dashboard
# These are the event IDs shown in your X Ads Manager for each conversion type
# Navigate to: Conversion Tracking → Your Pixel → Events → Copy Event ID
X_PURCHASE_EVENT_ID=tw-omy0x-rcot5
X_REGISTRATION_EVENT_ID=tw-omy0x-rcot7
X_DOWNLOAD_EVENT_ID=tw-omy0x-rcot8
X_CUSTOM_EVENT_ID=tw-omy0x-rcot9
```

## Frontend Environment Variables (add to your `.env` file)

### Firebase Analytics for Google Ads
```bash
# Firebase configuration (iOS)
EXPO_PUBLIC_REVENUECAT_IOS_API_KEY=appl_your_ios_key_here
EXPO_PUBLIC_REVENUECAT_ENTITLEMENT_ID=pro

# Firebase configuration (Android)
EXPO_PUBLIC_REVENUECAT_ANDROID_API_KEY=goog_your_android_key_here

# Firebase configuration (optional, if using Firebase services)
EXPO_PUBLIC_FIREBASE_API_KEY=your_firebase_api_key
EXPO_PUBLIC_FIREBASE_AUTH_DOMAIN=your_project.firebaseapp.com
EXPO_PUBLIC_FIREBASE_PROJECT_ID=your_project_id
EXPO_PUBLIC_FIREBASE_STORAGE_BUCKET=your_project.appspot.com
EXPO_PUBLIC_FIREBASE_MESSAGING_SENDER_ID=your_messaging_sender_id
EXPO_PUBLIC_FIREBASE_APP_ID=your_firebase_app_id
EXPO_PUBLIC_FIREBASE_MEASUREMENT_ID=your_measurement_id
```

## Setup Instructions

### 1. Meta (Facebook/Instagram) Setup
1. Go to [Meta Events Manager](https://business.facebook.com/events_manager2)
2. Click "Connect Data Sources" → "App" → "Web"
3. Create a new pixel or select existing one
4. Get Pixel ID and generate Access Token in Settings
5. Add environment variables to your `.env`

### 2. TikTok Setup
1. Go to [TikTok Ads Manager](https://ads.tiktok.com)
2. Navigate to Assets → Events → App Events
3. Create a new app and get Pixel ID
4. Generate Access Token in the Events section
5. Add environment variables to your `.env`

### 3. X (Twitter) Ads Setup
1. Go to [X Ads Portal](https://ads.x.com)
2. Navigate to Tools → Conversion Tracking
3. Create a conversion pixel and get Pixel ID
4. Generate OAuth 2.0 Bearer Token
5. Add environment variables to your `.env`

### 4. Firebase/Google Ads Setup
1. Go to [Firebase Console](https://console.firebase.google.com)
2. Create a new project or select existing one
3. Enable Google Analytics for the project
4. Add an iOS app to your Firebase project
5. Add an Android app to your Firebase project
6. Download `google-services.json` (Android) and `GoogleService-Info.plist` (iOS)
7. Place config files in your project root
8. Link Firebase to Google Ads in Firebase Console → Integrations
9. Add Firebase environment variables to your `.env`

## Testing

### Backend Testing
```bash
# Test all ad platforms from backend
cd learnrithm-backend
node test-ad-events.js
```

### Frontend Testing
```bash
# Build development version (required for Firebase)
cd learnrithm-app-expo-frontend
eas build --profile development

# Test purchases in development build
# Check Firebase Console → Analytics for events
```

## Important Notes

- **Environment Variables**: Never commit `.env` files to version control
- **Firebase Requirements**: Firebase Analytics does NOT work in Expo Go - requires development build
- **Testing**: Use test event codes during development to verify events before going live
- **PII Requirements**: Email and phone numbers are automatically hashed before sending to ad platforms
- **Rate Limits**: All ad platforms have rate limits - monitor your usage
- **Deduplication**: Use unique `orderId` for each event to prevent duplicate conversions

## Troubleshooting

### Events Not Showing in Meta Events Manager
- Check that `META_PIXEL_ID` and `META_ACCESS_TOKEN` are correct
- Verify test event code is removed in production
- Check server logs for CAPI errors

### Events Not Showing in TikTok
- Verify pixel code and access token are correct
- Check that value is sent as string (not number)
- Ensure PII is properly hashed

### Firebase Events Not Logging
- Ensure you're using a development build (not Expo Go)
- Verify Firebase configuration files are in place
- Check that `@react-native-firebase/app` and `@react-native-firebase/analytics` are installed
- Enable Firebase DebugView to see events in real-time

## Security Considerations

- Keep access tokens secure and rotate them regularly
- Use separate pixels for development and production
- Monitor your conversion data for unusual activity
- Implement proper error handling to prevent token exposure in logs