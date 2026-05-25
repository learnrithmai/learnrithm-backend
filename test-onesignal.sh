#!/bin/bash

# OneSignal Testing Script
# Run this script to test the OneSignal integration

echo "🧪 OneSignal Testing Script"
echo "============================"

# Check if we're in the backend directory
if [ ! -f "package.json" ] || [ ! -d "src" ]; then
  echo "❌ Error: Please run this script from the backend directory"
  echo "   cd /Users/tech/Desktop/app-learnrithm/learnrithm-backend"
  exit 1
fi

echo ""
echo "📋 Choose what to test:"
echo "1) Quick Backend Test"
echo "2) Full Backend Test Suite"
echo "3) Frontend Testing Instructions"
echo "4) Check Environment Variables"
echo "5) Exit"

read -p "Enter your choice (1-5): " choice

case $choice in
  1)
    echo ""
    echo "🚀 Running quick backend test..."
    npx tsx tests/oneSignalTests.ts
    ;;
  2)
    echo ""
    echo "🧪 Running full backend test suite..."
    npx tsx -e "import('./tests/oneSignalTests.ts').then(async (module) => { const results = await module.OneSignalBackendTestSuite.runAllTests(); console.log('\\n📊 Final Results:', results); process.exit(results.failed > 0 ? 1 : 0); });"
    ;;
  3)
    echo ""
    echo "📱 Frontend Testing Instructions:"
    echo ""
    echo "1. Build and run the development build:"
    echo "   cd ../learnrithm-app-expo-frontend"
    echo "   eas build --platform ios --profile development"
    echo ""
    echo "2. Install the development build on your device"
    echo ""
    echo "3. Navigate to: /test-onesignal"
    echo ""
    echo "4. Run the quick test and check results"
    echo ""
    echo "5. Or add the test component to any page:"
    echo "   import { OneSignalTestComponent } from '@/components/OneSignalTestComponent';"
    echo "   <OneSignalTestComponent />"
    ;;
  4)
    echo ""
    echo "🔍 Checking environment variables..."
    echo ""
    if [ -f ".env" ]; then
      echo "✅ .env file found"
      echo ""
      if grep -q "ONESIGNAL_APP_ID" .env; then
        echo "✅ ONESIGNAL_APP_ID is set"
      else
        echo "❌ ONESIGNAL_APP_ID is missing"
      fi

      if grep -q "ONESIGNAL_REST_API_KEY" .env; then
        echo "✅ ONESIGNAL_REST_API_KEY is set"
      else
        echo "❌ ONESIGNAL_REST_API_KEY is missing"
      fi

      if grep -q "EXPO_PUBLIC_ONESIGNAL_APP_ID" ../learnrithm-app-expo-frontend/.env 2>/dev/null; then
        echo "✅ EXPO_PUBLIC_ONESIGNAL_APP_ID is set (frontend)"
      else
        echo "❌ EXPO_PUBLIC_ONESIGNAL_APP_ID is missing (frontend)"
      fi
    else
      echo "❌ .env file not found"
      echo "   Please create a .env file with your OneSignal credentials"
    fi
    ;;
  5)
    echo "👋 Exiting..."
    exit 0
    ;;
  *)
    echo "❌ Invalid choice"
    exit 1
    ;;
esac

echo ""
echo "📝 For detailed testing instructions, check the testing guide:"
echo "   cat ONE_SIGNAL_TESTING_GUIDE.md"