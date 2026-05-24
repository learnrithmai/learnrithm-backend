#!/usr/bin/env node

/**
 * Apple OAuth Debugging Script
 *
 * This script helps debug Apple OAuth issues by:
 * 1. Testing Apple OAuth configuration
 * 2. Providing detailed error information
 * 3. Simulating Apple OAuth callback requests
 *
 * Usage:
 *   node scripts/debug-apple-oauth.js
 */

const axios = require('axios');

// Configuration - Update these values based on your setup
const config = {
  baseUrl: 'http://localhost:5002', // Your backend URL
  timeout: 10000 // Request timeout in ms
};

console.log('🍎 Apple OAuth Debugging Script');
console.log('================================\n');

// Test 1: Health Check
async function testHealthCheck() {
  console.log('Test 1: Apple OAuth Health Check');
  console.log('-------------------------------');

  try {
    const response = await axios.get(`${config.baseUrl}/api/v2/oauth/apple/health`, {
      timeout: config.timeout
    });

    console.log('✅ Health check passed!');
    console.log('Status:', response.data.status);
    console.log('\nConfiguration:');
    console.log('- Client ID:', response.data.configuration.clientId.present ? '✅ Present' : '❌ Missing');
    console.log('- Redirect URI:', response.data.configuration.redirectUri.present ? '✅ Present' : '❌ Missing');
    console.log('- Team ID:', response.data.configuration.teamId.present ? '✅ Present' : '❌ Missing');
    console.log('- Key ID:', response.data.configuration.keyId.present ? '✅ Present' : '❌ Missing');

    console.log('\nEnvironment Variables:');
    console.log('- APPLE_CLIENT_ID:', response.data.environmentVariables.APPLE_CLIENT_ID ? '✅ Set' : '❌ Missing');
    console.log('- APPLE_REDIRECT_URI:', response.data.environmentVariables.APPLE_REDIRECT_URI ? '✅ Set' : '❌ Missing');
    console.log('- APPLE_TEAM_ID:', response.data.environmentVariables.APPLE_TEAM_ID ? '✅ Set' : '❌ Missing');
    console.log('- APPLE_KEY_ID:', response.data.environmentVariables.APPLE_KEY_ID ? '✅ Set' : '❌ Missing');
    console.log('- APPLE_PRIVATE_KEY:', response.data.environmentVariables.APPLE_PRIVATE_KEY.present ? '✅ Set' : '❌ Missing');

    console.log('\nClient Secret Generation:', response.data.clientSecretGeneration);
    if (response.data.clientSecretError) {
      console.log('Error:', response.data.clientSecretError);
    }

    return response.data.status === 'configured';
  } catch (error) {
    console.log('❌ Health check failed!');
    if (error.response) {
      console.log('Status:', error.response.status);
      console.log('Error:', error.response.data);
    } else if (error.request) {
      console.log('No response received. Is the server running?');
    } else {
      console.log('Error:', error.message);
    }
    return false;
  }
}

// Test 2: Simulate Callback with Invalid Code
async function testCallbackWithInvalidCode() {
  console.log('\nTest 2: Callback with Invalid Code');
  console.log('-----------------------------------');

  try {
    const response = await axios.post(`${config.baseUrl}/api/v2/oauth/apple/callback`, {
      code: 'invalid_test_code_12345'
    }, {
      timeout: config.timeout,
      headers: {
        'Content-Type': 'application/json'
      }
    });

    console.log('✅ Request completed (unexpected success)');
    console.log('Response:', response.data);
  } catch (error) {
    console.log('❌ Request failed (expected):');
    if (error.response) {
      console.log('Status:', error.response.status);
      console.log('Error Response:', error.response.data);
    } else {
      console.log('Error:', error.message);
    }
  }
}

// Test 3: Test Missing Code
async function testMissingCode() {
  console.log('\nTest 3: Callback with Missing Code');
  console.log('-----------------------------------');

  try {
    const response = await axios.post(`${config.baseUrl}/api/v2/oauth/apple/callback`, {}, {
      timeout: config.timeout,
      headers: {
        'Content-Type': 'application/json'
      }
    });

    console.log('✅ Request completed (unexpected success)');
    console.log('Response:', response.data);
  } catch (error) {
    console.log('❌ Request failed (expected):');
    if (error.response) {
      console.log('Status:', error.response.status);
      console.log('Error Response:', error.response.data);
    } else {
      console.log('Error:', error.message);
    }
  }
}

// Main execution
async function main() {
  try {
    const healthCheckPassed = await testHealthCheck();

    if (!healthCheckPassed) {
      console.log('\n⚠️  Health check failed. Please fix configuration issues before proceeding.');
      console.log('Common issues:');
      console.log('1. Missing Apple Developer credentials');
      console.log('2. Invalid redirect URI');
      console.log('3. Missing or malformed private key');
      console.log('4. Environment variables not set');
      return;
    }

    console.log('\nProceeding with additional tests...\n');
    await testCallbackWithInvalidCode();
    await testMissingCode();

    console.log('\n🎉 All debugging tests completed!');
    console.log('\nNext steps:');
    console.log('1. Check the server logs for detailed error messages');
    console.log('2. Verify Apple Developer account configuration');
    console.log('3. Test with a real Apple Sign In flow from your frontend');
    console.log('4. Monitor the logs during real authentication attempts');

  } catch (error) {
    console.error('\n❌ Script execution failed:', error.message);
    console.error('Make sure the backend server is running at:', config.baseUrl);
  }
}

// Run the tests
main().catch(console.error);