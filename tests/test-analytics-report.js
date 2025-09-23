import { runManualReport } from './src/services/analytics/analyticsReportScheduler';
import { PrismaClient } from '@prisma/client';

// Dynamically access enum since it's not yet recognized by the client
const ReportFrequency = {
  daily: 'daily',
  weekly: 'weekly',
  monthly: 'monthly'
};

async function main() {
  // If you pass an argument, use it as the report frequency
  const args = process.argv.slice(2);
  const frequency = args[0] || 'daily';
  
  if (!['daily', 'weekly', 'monthly'].includes(frequency)) {
    console.error(`Invalid frequency: ${frequency}. Must be one of: daily, weekly, monthly`);
    process.exit(1);
  }
  
  console.log(`Running manual ${frequency} report...`);
  
  try {
    // @ts-ignore - TypeScript doesn't know about our enum yet
    await runManualReport(frequency);
    console.log('Report completed successfully');
  } catch (error) {
    console.error('Error running report:', error);
  } finally {
    // Ensure process exits
    process.exit(0);
  }
}

main();
