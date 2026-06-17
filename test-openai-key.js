#!/usr/bin/env node
/**
 * OpenAI API Key Test Script
 *
 * This script tests if your OpenAI API key is working correctly
 * by sending a simple "hi" message to the API.
 *
 * Usage: node test-openai-key.js
 */

require('dotenv').config();
const OpenAI = require('openai');

async function testOpenAIKey() {
  console.log('🔑 Testing OpenAI API Key...\n');

  // Check if API key is set
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    console.error('❌ OPENAI_API_KEY not found in environment variables');
    console.log('💡 Make sure to set OPENAI_API_KEY in your .env file');
    process.exit(1);
  }

  // Show first few characters of key (for verification)
  const maskedKey = apiKey.slice(0, 8) + '...' + apiKey.slice(-4);
  console.log(`📝 Using API Key: ${maskedKey}\n`);

  try {
    // Initialize OpenAI client
    const openai = new OpenAI({
      apiKey: apiKey,
      // Add custom base URL if configured
      baseURL: process.env.OPENAI_BASE_URL || undefined,
    });

    console.log('🚀 Sending test message to OpenAI...');
    console.log('📨 Message: "hi"\n');

    const startTime = Date.now();

    // Send a simple chat completion request
    const response = await openai.chat.completions.create({
      model: process.env.OPENAI_MODEL || 'gpt-4o-mini',
      messages: [
        {
          role: 'system',
          content: 'You are a helpful assistant. Respond briefly and friendly.'
        },
        {
          role: 'user',
          content: 'hi'
        }
      ],
      max_completion_tokens: 50, // Updated parameter for newer models
      timeout: 10000, // 10 second timeout
    });

    const endTime = Date.now();
    const responseTime = endTime - startTime;

    // Extract response
    const assistantMessage = response.choices[0]?.message?.content || 'No response';
    const tokensUsed = response.usage?.total_tokens || 0;
    const model = response.model;

    // Success!
    console.log('✅ SUCCESS! OpenAI API key is working correctly\n');
    console.log('📊 Response Details:');
    console.log(`   • Model: ${model}`);
    console.log(`   • Response Time: ${responseTime}ms`);
    console.log(`   • Tokens Used: ${tokensUsed}`);
    console.log(`   • Assistant Response: "${assistantMessage.trim()}"`);
    console.log('\n🎉 Your OpenAI integration is ready to go!');

  } catch (error) {
    console.error('❌ ERROR: OpenAI API key test failed\n');

    if (error.response) {
      console.error(`   Status: ${error.response.status}`);
      console.error(`   Error: ${error.response.data?.error?.message || error.message}`);
    } else if (error.message) {
      console.error(`   Error: ${error.message}`);
    } else {
      console.error('   Unknown error occurred');
    }

    console.log('\n💡 Troubleshooting tips:');
    console.log('   1. Check if your API key is valid');
    console.log('   2. Verify you have credits in your OpenAI account');
    console.log('   3. Check your internet connection');
    console.log('   4. Ensure OPENAI_BASE_URL is correct if using a gateway');

    process.exit(1);
  }
}

// Run the test
testOpenAIKey();