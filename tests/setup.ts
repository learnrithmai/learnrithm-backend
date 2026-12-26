// Test setup file - runs before all tests
// Set environment variables for testing

// Set required environment variables for testing
process.env.NODE_ENV = 'development';
process.env.ALLOWED_ORIGINS = JSON.stringify(['http://localhost:19006', 'exp://localhost:19006']);

// OneSignal configuration
process.env.ONESIGNAL_APP_ID = 'test-app-id';
process.env.ONESIGNAL_REST_API_KEY = 'test-rest-api-key';

// Google Sign-In configuration for testing
process.env.GOOGLE_CLIENT_ID = 'test-android-client-id.apps.googleusercontent.com';
process.env.GOOGLE_IOS_CLIENT_ID = 'test-ios-client-id.apps.googleusercontent.com';
process.env.GOOGLE_WEB_CLIENT_ID = 'test-web-client-id.apps.googleusercontent.com';

// Database configuration
process.env.DATABASE_URL = 'mongodb://localhost:27017/learnrithm-test';
process.env.JWT_SECRET = 'test-jwt-secret-key';

// Email configuration (for tests that use email)
process.env.EMAIL_SMTP_HOST = 'smtp.test.com';
process.env.EMAIL_SMTP_USERNAME = 'test@example.com';
process.env.EMAIL_SMTP_PASSWORD = 'test-password';

// Questions keep the order the (fake) model wrote them in, so tests can answer by position.
process.env.DEVELOPER_API_SHUFFLE_OPTIONS = 'false';

// No video searches in tests: they would reach the network. The video tests put their own searcher in.
process.env.DEVELOPER_API_VIDEOS = 'false';
