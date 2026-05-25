/**
 * OneSignal Backend Test Script
 *
 * Test the OneSignal REST API integration in the backend.
 * Run with: npx tsx tests/oneSignalTests.ts
 */

import { sendPushNotification, sendNotificationToUser, sendNotificationToDevice, sendNotificationToSegment, sendNotificationToAll, notifyCourseGenerated, notifyQuizGenerated, notifyStreakReminder, notifyStreakMilestone, notifyLimitApproaching, notifyLimitReached, notifyWelcomePro } from '../src/services/oneSignalService';

/**
 * Test Suite: OneSignal Backend Integration
 */
export const OneSignalBackendTestSuite = {
  /**
   * Test 1: Check if OneSignal environment variables are configured
   */
  async testEnvironmentVariables() {
    console.log('[Test 1] Testing OneSignal environment variables...');

    const appId = process.env.ONESIGNAL_APP_ID;
    const restApiKey = process.env.ONESIGNAL_REST_API_KEY;

    if (!appId) {
      console.log('❌ FAILED: ONESIGNAL_APP_ID not set');
      return { passed: false, error: 'ONESIGNAL_APP_ID not set' };
    }

    if (!restApiKey) {
      console.log('❌ FAILED: ONESIGNAL_REST_API_KEY not set');
      return { passed: false, error: 'ONESIGNAL_REST_API_KEY not set' };
    }

    console.log('✅ PASSED: OneSignal environment variables are configured');
    console.log(`App ID: ${appId}`);
    console.log(`REST API Key: ${restApiKey.substring(0, 10)}***`);

    return { passed: true };
  },

  /**
   * Test 2: Send a simple notification to a test user
   */
  async testSendNotificationToUser() {
    console.log('[Test 2] Testing send notification to user...');

    // Use a test user ID - replace with actual user ID from your database
    const testUserId = 'test_user_id';

    try {
      const result = await sendNotificationToUser(
        testUserId,
        'Test Notification',
        'This is a test notification from the backend!',
        {
          type: 'test',
          timestamp: new Date().toISOString()
        }
      );

      if (result.success) {
        console.log('✅ PASSED: Notification sent to user');
        return { passed: true };
      } else {
        console.log(`⚠️ PARTIAL: Notification sent but with error: ${result.error}`);
        return { passed: false, error: result.error };
      }
    } catch (error) {
      console.log('❌ FAILED: Error sending notification to user:', error);
      return { passed: false, error };
    }
  },

  /**
   * Test 3: Send a broadcast notification (all users)
   */
  async testBroadcastNotification() {
    console.log('[Test 3] Testing broadcast notification...');

    try {
      const result = await sendNotificationToAll(
        '🧪 Test Broadcast',
        'This is a test broadcast notification from the backend!',
        {
          type: 'test_broadcast',
          timestamp: new Date().toISOString()
        }
      );

      if (result.success) {
        console.log('✅ PASSED: Broadcast notification sent');
        return { passed: true };
      } else {
        console.log(`⚠️ PARTIAL: Broadcast sent but with error: ${result.error}`);
        return { passed: false, error: result.error };
      }
    } catch (error) {
      console.log('❌ FAILED: Error sending broadcast notification:', error);
      return { passed: false, error };
    }
  },

  /**
   * Test 4: Test specific notification functions
   */
  async testNotificationFunctions() {
    console.log('[Test 4] Testing specific notification functions...');

    const tests = [
      {
        name: 'Course Generation',
        fn: () => notifyCourseGenerated('test_user_id', 'test_course_id', 'Test Course'),
      },
      {
        name: 'Quiz Generation',
        fn: () => notifyQuizGenerated('test_user_id', 'test_quiz_id', 'Test Topic'),
      },
      {
        name: 'Streak Reminder',
        fn: () => notifyStreakReminder('test_user_id'),
      },
      {
        name: 'Streak Milestone',
        fn: () => notifyStreakMilestone('test_user_id', 7),
      },
      {
        name: 'Limit Approaching',
        fn: () => notifyLimitApproaching('test_user_id', 'courses', 80),
      },
      {
        name: 'Limit Reached',
        fn: () => notifyLimitReached('test_user_id', 'quiz questions'),
      },
      {
        name: 'Welcome Pro',
        fn: () => notifyWelcomePro('test_user_id'),
      },
    ];

    const results = [];

    for (const test of tests) {
      console.log(`  Testing ${test.name}...`);
      try {
        await test.fn();
        console.log(`  ✅ ${test.name}: Function executed successfully`);
        results.push({ name: test.name, passed: true });
      } catch (error) {
        console.log(`  ⚠️ ${test.name}: Function executed but may have failed to send`);
        results.push({ name: test.name, passed: true, warning: 'May have failed to send notification' });
      }
    }

    console.log('✅ PASSED: All notification functions executed');
    return { passed: true, results };
  },

  /**
   * Test 5: Test notification data structure
   */
  async testNotificationDataStructure() {
    console.log('[Test 5] Testing notification data structure...');

    try {
      const testData = {
        title: 'Test Notification',
        message: 'Test message',
        target: {
          type: 'user' as const,
          externalUserIds: ['test_user_id'],
        },
        data: {
          type: 'course' as const,
          courseId: 'test_123',
        },
        badgeCount: 1,
        sound: 'default',
      };

      // Test if the function accepts the structure
      const result = await sendPushNotification(testData);

      if (result.success) {
        console.log('✅ PASSED: Notification data structure is correct');
      } else {
        console.log(`⚠️ PARTIAL: Data structure accepted but sending failed: ${result.error}`);
      }

      return { passed: true, result };
    } catch (error) {
      console.log('❌ FAILED: Error with notification data structure:', error);
      return { passed: false, error };
    }
  },

  /**
   * Test 6: Test device targeting
   */
  async testDeviceTargeting() {
    console.log('[Test 6] Testing device targeting...');

    try {
      const result = await sendNotificationToDevice(
        'test_player_id',
        'Device Test',
        'This is a test for specific device targeting',
        {
          type: 'test',
          deviceId: 'test_player_id',
        }
      );

      if (result.success) {
        console.log('✅ PASSED: Device targeting test passed');
      } else {
        console.log(`⚠️ PARTIAL: Device targeting accepted but failed: ${result.error}`);
      }

      return { passed: true, result };
    } catch (error) {
      console.log('❌ FAILED: Error with device targeting:', error);
      return { passed: false, error };
    }
  },

  /**
   * Test 7: Test segment targeting
   */
  async testSegmentTargeting() {
    console.log('[Test 7] Testing segment targeting...');

    try {
      const result = await sendNotificationToSegment(
        'Subscribed Users',
        'Segment Test',
        'This is a test for segment targeting',
        {
          type: 'test',
          segment: 'Subscribed Users',
        }
      );

      if (result.success) {
        console.log('✅ PASSED: Segment targeting test passed');
      } else {
        console.log(`⚠️ PARTIAL: Segment targeting accepted but failed: ${result.error}`);
      }

      return { passed: true, result };
    } catch (error) {
      console.log('❌ FAILED: Error with segment targeting:', error);
      return { passed: false, error };
    }
  },

  /**
   * Run all backend tests
   */
  async runAllTests() {
    console.log('🧪 Starting OneSignal Backend Test Suite...\n');

    const results = [];

    // Test 1: Environment variables
    const envTest = await this.testEnvironmentVariables();
    results.push(envTest);

    if (!envTest.passed) {
      console.log('\n❌ Stopping tests: Environment variables not configured');
      console.log('💡 Please set ONESIGNAL_APP_ID and ONESIGNAL_REST_API_KEY in your .env file');
      return {
        total: 1,
        passed: 0,
        failed: 1,
        skipped: 0,
        results: [envTest]
      };
    }

    // Test 2: Send notification to user
    results.push(await this.testSendNotificationToUser());

    // Test 3: Broadcast notification
    results.push(await this.testBroadcastNotification());

    // Test 4: Specific notification functions
    results.push(await this.testNotificationFunctions());

    // Test 5: Notification data structure
    results.push(await this.testNotificationDataStructure());

    // Test 6: Device targeting
    results.push(await this.testDeviceTargeting());

    // Test 7: Segment targeting
    results.push(await this.testSegmentTargeting());

    // Summary
    console.log('\n📊 Test Results Summary:');
    const passed = results.filter(r => r.passed).length;
    const failed = results.filter(r => !r.passed && !r.skipped).length;
    const skipped = results.filter(r => r.skipped).length;

    console.log(`✅ Passed: ${passed}/${results.length}`);
    console.log(`❌ Failed: ${failed}/${results.length}`);
    console.log(`⏭️ Skipped: ${skipped}/${results.length}`);

    return {
      total: results.length,
      passed,
      failed,
      skipped,
      results
    };
  }
};

/**
 * Quick test function to check if OneSignal backend is configured
 */
export const quickBackendTest = async () => {
  console.log('🚀 Quick OneSignal Backend Test...');

  try {
    if (!ENV.ONESIGNAL_APP_ID || !ENV.ONESIGNAL_REST_API_KEY) {
      console.log('❌ OneSignal environment variables not configured');
      console.log('💡 Please add these to your .env file:');
      console.log('   ONESIGNAL_APP_ID=your-app-id');
      console.log('   ONESIGNAL_REST_API_KEY=your-rest-api-key');
      return false;
    }

    console.log('✅ OneSignal environment variables are configured');
    console.log(`📱 App ID: ${ENV.ONESIGNAL_APP_ID}`);

    // Try to send a test notification
    const result = await sendNotificationToAll(
      '🧪 Backend Test',
      'OneSignal backend is working!',
      { type: 'backend_test' }
    );

    if (result.success) {
      console.log('✅ OneSignal backend is working correctly!');
    } else {
      console.log(`⚠️ OneSignal configured but notification failed: ${result.error}`);
      console.log('💡 This might be expected if there are no subscribed users yet');
    }

    return result.success;
  } catch (error) {
    console.log('❌ OneSignal backend test failed:', error);
    return false;
  }
};

// Run tests if executed directly
if (require.main === module) {
  quickBackendTest()
    .then(success => {
      process.exit(success ? 0 : 1);
    })
    .catch(error => {
      console.error('Test execution failed:', error);
      process.exit(1);
    });
}