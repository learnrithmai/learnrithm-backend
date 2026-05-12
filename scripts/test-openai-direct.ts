/**
 * Direct OpenAI API Key Test Script
 *
 * This script tests if your OpenAI API key is working by sending a simple "hi" message.
 * It directly reads the .env.development.local file to avoid module loading issues.
 *
 * Usage: node scripts/test-openai-direct.js
 */

const fs = require('fs');
const path = require('path');
const https = require('https');

// Read .env.development.local file directly
const envPath = path.join(__dirname, '..', '.env.development.local');
let envContent = {};

try {
  envContent = fs.readFileSync(envPath, 'utf8');
  console.log('📄 Environment file loaded from:', envPath);
} catch (error) {
  console.log('❌ Error reading .env.development.local:', error.message);
  process.exit(1);
}

// Parse environment variables
const envVars = {};
const lines = envContent.split('\n');
lines.forEach(line => {
  const [key, value] = line.split('=');
  if (key && value) {
    // Remove surrounding quotes if present
    let cleanValue = value.trim();
    if ((cleanValue.startsWith('"') && cleanValue.endsWith('"')) ||
        (cleanValue.startsWith("'") && cleanValue.endsWith("'"))) {
      cleanValue = cleanValue.slice(1, -1);
    }
    envVars[key.trim()] = cleanValue;
  }
});

const apiKey = envVars['OPENAI_API_KEY'];
const model = envVars['OPENAI_MODEL'] || 'gpt-4o-mini';

async function testOpenAIConnection() {
  console.log('\n' + '='.repeat(60));
  console.log('🧪 Testing OpenAI API Key');
  console.log('='.repeat(60) + '\n');

  // Display the API key configuration (partially masked for security)
  const maskedKey = apiKey
    ? `${apiKey.slice(0, 8)}...${apiKey.slice(-8)}`
    : 'NOT SET';

  console.log('📝 Configuration:');
  console.log(`   API Key: ${maskedKey}`);
  console.log(`   Model: ${model}`);
  console.log(`   Key Length: ${apiKey ? apiKey.length : 0} characters`);

  if (!apiKey) {
    console.log('\n❌ Error: OPENAI_API_KEY is not set in .env.development.local!');
    console.log('💡 Please add OPENAI_API_KEY to your .env.development.local file');
    console.log('\n🛠️ How to fix:');
    console.log('   1. Get API key from https://platform.openai.com/account/api-keys');
    console.log('   2. Add to .env.development.local: OPENAI_API_KEY=sk-proj-...');
    console.log('   3. Run this test again: node scripts/test-openai-direct.js');
    return;
  }

  try {
    console.log('\n🚀 Testing connection...');

    // Test with actual OpenAI API call
    const testPayload = {
      model: model,
      messages: [
        {
          role: 'user',
          content: 'hi'
        }
      ],
      max_tokens: 10
    };

    console.log('📡 Test Payload:', JSON.stringify(testPayload, null, 2));

    const response = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`
      },
      body: JSON.stringify(testPayload)
    });

    const data = await response.json();

    if (data.error) {
      console.log('\n' + '='.repeat(60));
      console.log('❌ Test failed!');
      console.log('='.repeat(60) + '\n');

      console.log('🔴 Error Details:');
      console.log('   Status:', response.status);
      console.log('   Type:', data.error.type || 'Unknown');
      console.log('   Message:', data.error.message || 'Unknown');

      if (response.status === 401) {
        console.log('\n💡 Problem: Invalid API Key');
        console.log('   Your OpenAI API key is incorrect or expired.');
        console.log('   Please get a new API key from: https://platform.openai.com/account/api-keys');
      } else if (response.status === 429) {
        console.log('\n💡 Problem: Rate Limited');
        console.log('   You\'ve exceeded the API rate limit.');
        console.log('   Please try again later.');
      } else {
        console.log('   Full error:', JSON.stringify(data.error, null, 2));
      }
    } else {
      console.log('\n' + '='.repeat(60));
      console.log('✅ API Test Passed!');
      console.log('='.repeat(60) + '\n');

      if (data.choices && data.choices[0]) {
        console.log('📞 Chat Response:');
        console.log('   Content:', data.choices[0].message?.content);
        console.log('   Model:', data.model);
        console.log('   Usage:', JSON.stringify(data.usage || {}, null, 2));
      }
    }

  } catch (error) {
    console.log('\n' + '='.repeat(60));
    console.log('❌ Test failed!');
    console.log('='.repeat(60) + '\n');

    console.log('🔴 Error Details:');
    console.log('   Name:', error.name);
    console.log('   Message:', error.message);

    console.log('\n🛠️ Quick Fix Checklist:');
    console.log('   □ Update OPENAI_API_KEY in .env.development.local');
    console.log('   □ Make sure the key starts with "sk-" (not "sk-proj-")');
    console.log('   □ Restart the backend server: npm run dev');
    console.log('   □ Try this test again: node scripts/test-openai-direct.js');
  }
}

// Run the test
testOpenAIConnection();
