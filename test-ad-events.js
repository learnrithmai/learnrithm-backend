/**
 * Ad Conversion Tracking Test Script
 *
 * Tests all ad platform integrations with sample event data.
 * Run with: node test-ad-events.js
 *
 * Make sure to set up your environment variables first!
 */

require('dotenv').config();

const { sendMetaEvent } = require('./dist/services/adTracking/metaCapiService');
const { sendTikTokEvent } = require('./dist/services/adTracking/tiktokEventsService');
const { sendXEvent } = require('./dist/services/adTracking/xAdsService');

// Test data - replace with your actual test values
const testPayload = {
  value: 9.99,
  currency: 'USD',
  orderId: `test_${Date.now()}`,
  userEmail: 'test@example.com',
  userPhone: '+11234567890',
  userIp: '1.2.3.4',
  userAgent: 'TestAgent/1.0',
  appUserId: 'test_user_123',
};

async function testAllPlatforms() {
  console.log('🧪 Testing Ad Platform Integrations...\n');

  // Test Meta (Facebook/Instagram)
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('Testing Meta (Facebook/Instagram) CAPI...');
  try {
    const metaResult = await sendMetaEvent({
      ...testPayload,
      eventName: 'Purchase',
    });
    if (metaResult.success) {
      console.log('✅ Meta CAPI: SUCCESS');
      console.log(`   Event ID: ${metaResult.eventId}`);
    } else {
      console.log('❌ Meta CAPI: FAILED');
      console.log(`   Error: ${metaResult.error}`);
    }
  } catch (error) {
    console.log('❌ Meta CAPI: ERROR');
    console.log(`   ${error.message}`);
  }
  console.log('');

  // Test TikTok
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('Testing TikTok Events API...');
  try {
    const tiktokResult = await sendTikTokEvent({
      ...testPayload,
      eventName: 'CompletePayment',
    });
    if (tiktokResult.success) {
      console.log('✅ TikTok Events: SUCCESS');
      console.log(`   Event ID: ${tiktokResult.eventId}`);
    } else {
      console.log('❌ TikTok Events: FAILED');
      console.log(`   Error: ${tiktokResult.error}`);
    }
  } catch (error) {
    console.log('❌ TikTok Events: ERROR');
    console.log(`   ${error.message}`);
  }
  console.log('');

  // Test X (Twitter)
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('Testing X (Twitter) Ads CAPI...');
  try {
    const xResult = await sendXEvent({
      ...testPayload,
      eventName: 'PURCHASE',
    });
    if (xResult.success) {
      console.log('✅ X Ads CAPI: SUCCESS');
      console.log(`   Event ID: ${xResult.eventId}`);
    } else {
      console.log('❌ X Ads CAPI: FAILED');
      console.log(`   Error: ${xResult.error}`);
    }
  } catch (error) {
    console.log('❌ X Ads CAPI: ERROR');
    console.log(`   ${error.message}`);
  }
  console.log('');

  // Test Registration Events
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('Testing Registration Events (Meta)...');
  try {
    const regResult = await sendMetaEvent({
      ...testPayload,
      eventName: 'CompleteRegistration',
      value: 0,
    });
    if (regResult.success) {
      console.log('✅ Meta Registration: SUCCESS');
    } else {
      console.log('❌ Meta Registration: FAILED');
    }
  } catch (error) {
    console.log('❌ Meta Registration: ERROR');
  }
  console.log('');

  // Summary
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('📊 Test Summary');
  console.log('');
  console.log('🔍 Check your ad platform dashboards:');
  console.log('   • Meta: Events Manager → Test Events');
  console.log('   • TikTok: Ads Manager → Events → Test Events');
  console.log('   • X: Ads Manager → Analytics → Conversions');
  console.log('');
  console.log('📝 Remember to:');
  console.log('   • Remove test event codes before going live');
  console.log('   • Set up proper conversion actions in each platform');
  console.log('   • Verify deduplication settings');
  console.log('   • Monitor event match quality scores');
}

// Run the tests
console.log('🚀 Ad Conversion Tracking Test Suite\n');
console.log('Environment Check:');
console.log(`   META_PIXEL_ID: ${process.env.META_PIXEL_ID ? '✅ Set' : '❌ Missing'}`);
console.log(`   META_ACCESS_TOKEN: ${process.env.META_ACCESS_TOKEN ? '✅ Set' : '❌ Missing'}`);
console.log(`   TIKTOK_PIXEL_ID: ${process.env.TIKTOK_PIXEL_ID ? '✅ Set' : '❌ Missing'}`);
console.log(`   TIKTOK_ACCESS_TOKEN: ${process.env.TIKTOK_ACCESS_TOKEN ? '✅ Set' : '❌ Missing'}`);
console.log(`   X_PIXEL_ID: ${process.env.X_PIXEL_ID ? '✅ Set' : '❌ Missing'}`);
console.log(`   X_ADS_ACCESS_TOKEN: ${process.env.X_ADS_ACCESS_TOKEN ? '✅ Set' : '❌ Missing'}`);
console.log('\nStarting tests...\n');

testAllPlatforms().catch(error => {
  console.error('Test suite failed:', error);
  process.exit(1);
});