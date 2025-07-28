// This script updates the SubscriptionInvoice model to include payment details
// Run this when you're ready to update your database schema
// Make sure your server is stopped before running this script

const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

console.log('Preparing to update SubscriptionInvoice model...');

// Step 1: Make sure schema update was applied
const prismaSchemaPath = path.join(__dirname, 'prisma', 'schema.prisma');
let schemaContent = fs.readFileSync(prismaSchemaPath, 'utf8');

// Check if the changes are already there
if (!schemaContent.includes('amount               Int?')) {
  console.log('Updating schema to include payment amount fields...');
  
  // Update the schema
  schemaContent = schemaContent.replace(
    /model SubscriptionInvoice \{[\s\S]*?subscriptionStartAt\s+String[\s\S]*?subscriptionEndAt\s+String[\s\S]*?\}/,
    `model SubscriptionInvoice {
  id                   String @id @map("_id") // Remove @default(auto()) @db.ObjectId
  
  // Relationships
  subscriptionId       String
  userId               String
  email                String
  
  // Invoice Details
  status               String
  product              String
  billingReason        String
  
  // Payment Details
  amount               Int?    // Total payment amount in cents
  currency             String? // Currency code (USD, EUR, etc.)
  
  // Period
  subscriptionStartAt  String
  subscriptionEndAt    String
}`
  );
  
  // Write updated schema back
  fs.writeFileSync(prismaSchemaPath, schemaContent, 'utf8');
  console.log('Schema updated.');
} else {
  console.log('Schema already contains payment amount fields.');
}

// Step 2: Instructions for next steps
console.log('\nTo complete the update:');
console.log('1. Stop your Node.js server if it\'s running');
console.log('2. Run: npx prisma generate');
console.log('3. Restart your server');
console.log('\nAfter this, your Prisma client will have the new fields and your code will work correctly.');
