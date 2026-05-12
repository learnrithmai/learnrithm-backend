/**
 * OpenAI API Key Test Script
 *
 * This script tests if your OpenAI API key is working by sending a simple "hi" message.
 *
 * Usage: npm run test:openai
 */

import OpenAI from "openai";
import { openaiConfig } from "../src/config/openai/openaiConfig";
import logger from "../src/utils/chalkLogger";

// Get API key from environment or config
const apiKey = openaiConfig.apiKey;

async function testOpenAIConnection() {
  console.log("\n" + "=".repeat(60));
  console.log("🧪 Testing OpenAI API Key");
  console.log("=".repeat(60) + "\n");

  // Display the API key configuration (partially masked for security)
  const maskedKey = apiKey
    ? `${apiKey.slice(0, 8)}...${apiKey.slice(-8)}`
    : "NOT SET";

  console.log("📝 Configuration:");
  console.log(`   API Key: ${maskedKey}`);
  console.log(`   Model: ${openaiConfig.model}`);
  console.log(`   Base URL: ${openaiConfig.baseUrl || "default (OpenAI)"}`);

  if (!apiKey) {
    console.log("\n❌ Error: OPENAI_API_KEY is not set in environment variables!");
    console.log("💡 Please add OPENAI_API_KEY to your .env.development.local file");
    console.log("\n🛠️ How to fix:");
    console.log("   1. Get API key from https://platform.openai.com/account/api-keys");
    console.log("   2. Add to .env.development.local: OPENAI_API_KEY=sk-proj-...");
    console.log("   3. Restart backend: npm run dev");
    return;
  }

  try {
    console.log("\n🚀 Testing connection...");

    // Initialize OpenAI client
    const openai = new OpenAI({
      apiKey: apiKey,
      baseURL: openaiConfig.baseUrl,
    });

    console.log("✅ OpenAI client initialized successfully");

    // Test 1: Simple completion (chat.completions)
    console.log("\n📞 Test 1: Chat Completion");
    console.log("   Sending: 'hi'");

    const completionResponse = await openai.chat.completions.create({
      model: openaiConfig.model,
      messages: [
        {
          role: "user",
          content: "hi"
        }
      ],
      max_tokens: 10,
    });

    console.log("✅ Chat completion successful!");
    console.log("   Response:", completionResponse.choices[0]?.message?.content);
    console.log("   Model:", completionResponse.model);
    console.log("   Usage:", JSON.stringify(completionResponse.usage, null, 2));

    // Test 2: Get available models (list.models)
    console.log("\n📚 Test 2: List Available Models");

    const models = await openai.models.list();
    console.log("✅ Models list retrieved successfully!");
    console.log("   Available models:", models.data.length);

    // Show first few models
    const sampleModels = models.data.slice(0, 3);
    sampleModels.forEach((model, index) => {
      console.log(`   ${index + 1}. ${model.id} (${model.owned ? "owned" : "accessible"})`);
    });

    // Test 3: Simple completion (completion)
    console.log("\n🎯 Test 3: Text Completion");
    console.log("   Sending: 'hi'");

    const textResponse = await openai.completions.create({
      model: openaiConfig.model,
      prompt: "hi",
      max_tokens: 10,
    });

    console.log("✅ Text completion successful!");
    console.log("   Response:", textResponse.choices[0]?.text);
    console.log("   Model:", textResponse.model);
    console.log("   Usage:", JSON.stringify(textResponse.usage, null, 2));

    // Success summary
    console.log("\n" + "=".repeat(60));
    console.log("✅ All tests passed! Your OpenAI API key is working correctly.");
    console.log("=".repeat(60) + "\n");

  } catch (error: any) {
    console.log("\n" + "=".repeat(60));
    console.log("❌ Test failed!");
    console.log("=".repeat(60) + "\n");

    console.log("🔴 Error Details:");
    console.log("   Status:", error.status || "Unknown");
    console.log("   Status Code:", error.code || "Unknown");
    console.log("   Name:", error.name || "Unknown");

    if (error.status === 401) {
      console.log("\n💡 Problem: Invalid API Key");
      console.log("   Your OpenAI API key is incorrect or expired.");
      console.log("   Please get a new API key from: https://platform.openai.com/account/api-keys");
    } else if (error.status === 429) {
      console.log("\n💡 Problem: Rate Limited");
      console.log("   You've exceeded the API rate limit.");
      console.log("   Please try again later or check your usage at: https://platform.openai.com/usage");
    } else if (error.message?.includes("insufficient_quota")) {
      console.log("\n💡 Problem: Insufficient Quota");
      console.log("   Your API key has no credits remaining.");
      console.log("   Please check your billing at: https://platform.openai.com/usage");
    } else if (error.message?.includes("Environment variable validation error")) {
      console.log("\n💡 Problem: Missing Environment Variables");
      console.log("   The script requires environment variables to be loaded.");
      console.log("   Run from backend directory with: npm run dev");
      console.log("   The script will then work properly.");
    } else {
      console.log("   Message:", error.message);
    }

    if (error.stack) {
      console.log("\n🔍 Stack Trace:");
      console.log("   " + error.stack.split('\n').slice(0, 3).join('\n   '));
    }

    console.log("\n🛠️ Quick Fix Checklist:");
    console.log("   □ Update OPENAI_API_KEY in .env.development.local");
    console.log("   □ Make sure the key starts with 'sk-' (not 'sk-proj-')");
    console.log("   □ Restart the backend server: npm run dev");
    console.log("   □ Try this test again: npm run test:openai");
    console.log("");
  }
}

// Run the test
testOpenAIConnection().catch((error) => {
  console.error("Unexpected error in test script:", error);
  process.exit(1);
});
