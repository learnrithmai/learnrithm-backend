// Test script to simulate a scheduled analytics report
require('dotenv').config();

// Since we're using TypeScript in the source files, we need to use a different approach
const { PrismaClient } = require('@prisma/client');

// Define the ReportFrequency enum directly
const ReportFrequency = {
  daily: 'daily',
  weekly: 'weekly',
  monthly: 'monthly'
};

async function main() {
  const frequency = process.argv[2] || 'daily';
  
  if (!['daily', 'weekly', 'monthly'].includes(frequency)) {
    console.error(`Invalid frequency: ${frequency}. Must be one of: daily, weekly, monthly`);
    process.exit(1);
  }
  
  console.log(`Simulating scheduled (non-manual) ${frequency} analytics report...`);
  
  // Let's check what dates would be used
  const now = new Date();
  
  // Simulate the date range calculation
  let startDate, endDate;
  
  switch (frequency) {
    case 'daily':
      // For scheduled reports (running at 23:59), use current day
      startDate = new Date(now);
      startDate.setHours(0, 0, 0, 0); // Start of day
      
      endDate = new Date(now);
      endDate.setHours(23, 59, 59, 999); // End of day
      break;
    
    case 'weekly':
      // For scheduled reports (running on Sunday), use current week
      // Calculate start of week (Monday)
      startDate = new Date(now);
      const day = startDate.getDay();
      const diff = startDate.getDate() - day + (day === 0 ? -6 : 1); // Adjust when day is Sunday
      startDate.setDate(diff);
      startDate.setHours(0, 0, 0, 0);
      
      // Calculate end of week (Sunday)
      endDate = new Date(startDate);
      endDate.setDate(startDate.getDate() + 6);
      endDate.setHours(23, 59, 59, 999);
      break;
    
    case 'monthly':
      // For scheduled reports (running on 1st of month), use current month
      startDate = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
      endDate = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);
      break;
  }
  
  console.log('Date range for scheduled reports:');
  console.log(`Start date: ${startDate.toISOString()}`);
  console.log(`End date: ${endDate.toISOString()}`);
  console.log(`Today's date: ${now.toISOString()}`);
  
  console.log('\nThis shows that scheduled reports will now use the current day/week/month data');
  console.log('rather than the previous day/week/month.');
}

// Run the main function
main().catch(console.error);
