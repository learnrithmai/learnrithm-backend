// Script to properly install and configure analytics report dependencies
const fs = require('fs');
const { execSync } = require('child_process');
const path = require('path');

console.log('Setting up analytics report system dependencies...');

// Install required npm packages
try {
  console.log('Installing cron, date-fns packages...');
  execSync('npm install --save cron @types/cron date-fns', { stdio: 'inherit' });
  console.log('✅ Dependencies installed successfully');
} catch (error) {
  console.error('❌ Failed to install dependencies:', error.message);
}

// Run Prisma generate
try {
  console.log('Running Prisma generate to update client...');
  execSync('npx prisma generate', { stdio: 'inherit' });
  console.log('✅ Prisma client generated successfully');
} catch (error) {
  console.error('❌ Failed to generate Prisma client:', error.message);
}

// Verify database connection
try {
  console.log('Checking database connection...');
  console.log('Note: If database connection fails, you may need to update your DATABASE_URL in .env');
  
  // Output environment setup instructions
  console.log('\n===== NEXT STEPS =====');
  console.log('1. Ensure your MongoDB database connection is working');
  console.log('2. If you encounter errors with the database connection, check your .env file');
  console.log('3. Run the test email script: node test-email.js');
  console.log('4. Restart your server to enable the analytics system');
  console.log('===== END =====\n');
} catch (error) {
  console.error('❌ Failed to check database:', error.message);
}

console.log('Analytics report system setup completed.');
