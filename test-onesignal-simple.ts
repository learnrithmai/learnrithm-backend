/**
 * Simple OneSignal Test (No Environment Variables Required)
 *
 * Tests OneSignal service without full environment validation
 */

import axios from 'axios';

// Simple test without environment validation
const simpleOneSignalTest = async () => {
  console.log('🧪 Simple OneSignal Backend Test (No Environment Validation)\n');

  // Check if credentials are available
  const appId = process.env.ONESIGNAL_APP_ID;
  const restApiKey = process.env.ONESIGNAL_REST_API_KEY;

  console.log('📋 Configuration Check:');
  console.log(`  App ID: ${appId ? '✅ Set' : '❌ Missing'}`);
  console.log(`  REST API Key: ${restApiKey ? '✅ Set' : '❌ Missing'}`);

  if (!appId || !restApiKey) {
    console.log('\n❌ OneSignal credentials not configured');
    console.log('💡 Add these to your .env file:');
    console.log('   ONESIGNAL_APP_ID=your-app-id');
    console.log('   ONESIGNAL_REST_API_KEY=your-rest-api-key');
    return false;
  }

  console.log('\n🚀 Testing OneSignal API...');

  try {
    // Test sending a simple notification
    const testPayload = {
      app_id: appId,
      headings: { en: '🧪 Backend Test' },
      contents: { en: 'OneSignal backend is working correctly!' },
      included_segments: ['Subscribed Users'],
      data: {
        type: 'backend_test',
        timestamp: new Date().toISOString()
      }
    };

    console.log('📤 Sending test notification...');

    const response = await axios.post(
      'https://onesignal.com/api/v1/notifications',
      testPayload,
      {
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Basic ${restApiKey}`
        },
        timeout: 10000
      }
    );

    console.log('✅ Notification sent successfully!');
    console.log('Response:', response.data);

    return true;
  } catch (error: any) {
    console.log('❌ Failed to send notification');

    if (error.response) {
      console.log('API Response:', error.response.data);
      console.log('Status:', error.response.status);
    }

    console.log('Error:', error.message);

    // This might be expected if there are no subscribed users
    if (error.response?.data?.errors?.[0]?.includes('No subscribed users')) {
      console.log('💡 This is expected if no users have enabled notifications yet');
    }

    return false;
  }
};

// Run the test
simpleOneSignalTest()
  .then(success => {
    console.log('\n📊 Test Result:', success ? '✅ SUCCESS' : '❌ FAILED');
    process.exit(success ? 0 : 1);
  })
  .catch(error => {
    console.error('❌ Test execution failed:', error);
    process.exit(1);
  });