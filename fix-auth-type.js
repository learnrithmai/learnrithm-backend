// This file adds the 'local' option to the AuthType enum in the Prisma schema
const fs = require('fs');
const path = require('path');

const prismaSchemaPath = path.join(__dirname, 'prisma', 'schema.prisma');
const content = fs.readFileSync(prismaSchemaPath, 'utf8');

// Find the AuthType enum definition
const authTypeEnumRegex = /enum AuthType \{\s*([^}]+)\}/;
const match = content.match(authTypeEnumRegex);

if (match) {
  const currentEnumContent = match[1];
  
  // Check if 'local' is already in the enum
  if (!currentEnumContent.includes('local')) {
    // Add 'local' to the AuthType enum
    const newEnumContent = currentEnumContent + '  local\n';
    const updatedSchema = content.replace(match[0], `enum AuthType {\n${newEnumContent}}`);
    
    // Write the updated schema back to the file
    fs.writeFileSync(prismaSchemaPath, updatedSchema, 'utf8');
    console.log('Updated AuthType enum in schema.prisma to include "local"');
    
    console.log('Now run "npx prisma generate" to update your Prisma client');
  } else {
    console.log('"local" already exists in AuthType enum');
  }
} else {
  console.error('Could not find AuthType enum in schema.prisma');
}
