#!/usr/bin/env tsx

// Quick test to verify Sentry configuration
import * as dotenv from 'dotenv';

// Load environment variables
dotenv.config({ path: '.env.development.local' });

// Import Sentry after dotenv
import * as Sentry from '@sentry/node';
import { nodeProfilingIntegration } from '@sentry/profiling-node';

console.log('==========================================');
console.log('Sentry Configuration Test');
console.log('==========================================');
console.log('');

// Check environment variables
console.log('🔍 Environment Variables:');
console.log(`  SENTRY_DSN: ${process.env.SENTRY_DSN ? '✅ SET' : '❌ NOT SET'}`);
console.log(`  SENTRY_ENVIRONMENT: ${process.env.SENTRY_ENVIRONMENT || 'default'}`);
console.log(`  SENTRY_RELEASE: ${process.env.SENTRY_RELEASE || 'default'}`);
console.log(`  SENTRY_DEBUG: ${process.env.SENTRY_DEBUG === 'true' ? 'true' : 'false'}`);
console.log('');

// Check if DSN is properly configured
if (!process.env.SENTRY_DSN || process.env.SENTRY_DSN.includes('your-dsn')) {
  console.log('❌ Sentry DSN is not properly configured');
  console.log('❌ Update SENTRY_DSN in .env.development.local');
  process.exit(1);
}

console.log('✅ Sentry DSN is properly configured');
console.log('');

// Initialize Sentry
console.log('🔧 Initializing Sentry...');

try {
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    environment: process.env.SENTRY_ENVIRONMENT || 'development',
    release: process.env.SENTRY_RELEASE || '1.0.0',
    debug: process.env.SENTRY_DEBUG === 'true',
    tracesSampleRate: parseFloat(process.env.SENTRY_TRACES_SAMPLE_RATE || '1.0'),
    profilesSampleRate: parseFloat(process.env.SENTRY_PROFILES_SAMPLE_RATE || '1.0'),
    integrations: [
      nodeProfilingIntegration(),
    ],
  });

  console.log('✅ Sentry initialized successfully');
  console.log('');

  // Test basic functionality
  console.log('🧪 Testing Sentry functionality...');

  // Add breadcrumb
  Sentry.addBreadcrumb({
    category: 'test',
    message: 'Configuration test',
    level: 'info',
  });

  // Send test message
  Sentry.captureMessage('Sentry configuration test - from test script', {
    level: 'info',
    tags: {
      test: 'configuration_verification',
      environment: process.env.SENTRY_ENVIRONMENT || 'development',
    },
  });

  console.log('✅ Test event sent to Sentry');
  console.log('');

  console.log('==========================================');
  console.log('✅ SENTRY CONFIGURATION VERIFIED');
  console.log('==========================================');
  console.log('');
  console.log('Check your Sentry dashboard for the test event:');
  console.log('https://learnrithm-ai.sentry.io/');
  console.log('');
  console.log('You should see a message:');
  console.log('"Sentry configuration test - from test script"');

  // Give Sentry time to send the event
  setTimeout(() => {
    process.exit(0);
  }, 2000);

} catch (error) {
  console.error('❌ Sentry initialization failed:', error);
  process.exit(1);
}
