// This file will fix the invoice controller code to handle payment amounts properly
// You can apply these changes after running prisma generate

const fs = require('fs');
const path = require('path');

const controllerPath = path.join(__dirname, 'src', 'controllers', 'payment-controller.ts');
let content = fs.readFileSync(controllerPath, 'utf8');

// Temporarily comment out the amount and currency fields in all three places
content = content.replace(/(\s+)amount: attributes\.total \|\| null,\n(\s+)currency: attributes\.currency \|\| null,/g, 
  '$1// amount: attributes.total || null,  // Uncomment after running prisma generate\n$2// currency: attributes.currency || null,  // Uncomment after running prisma generate');

fs.writeFileSync(controllerPath, content, 'utf8');

console.log('Controller code updated with commented payment amount fields.');
console.log('\nTo properly use payment amount tracking:');
console.log('1. Run: node update-invoice-schema.js');
console.log('2. Make sure your server is stopped');
console.log('3. Run: npx prisma generate');
console.log('4. Edit payment-controller.ts and uncomment the amount/currency lines');
console.log('5. Restart your server');
