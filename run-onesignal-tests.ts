/**
 * OneSignal Test Runner
 *
 * Properly loads environment variables before running tests
 */

import { config } from 'dotenv';
import path from 'path';

// Load environment variables
const envPath = path.resolve(__dirname, '.env');
config({ path: envPath });

// Import test module after environment variables are loaded
import('./tests/oneSignalTests').then(async (module) => {
  try {
    console.log('🧪 Starting OneSignal Test Suite with loaded environment...\n');

    const results = await module.OneSignalBackendTestSuite.runAllTests();

    console.log('\n📊 Final Results:');
    console.log(`  Total: ${results.total}`);
    console.log(`  ✅ Passed: ${results.passed}`);
    console.log(`  ❌ Failed: ${results.failed}`);
    console.log(`  ⏭️ Skipped: ${results.skipped}`);

    // Exit with appropriate code
    process.exit(results.failed > 0 ? 1 : 0);
  } catch (error) {
    console.error('❌ Test execution failed:', error);
    process.exit(1);
  }
}).catch(error => {
  console.error('❌ Failed to load test module:', error);
  process.exit(1);
});