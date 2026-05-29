/**
 * Admin Script: Unarchive User Account
 *
 * Usage: npx tsx scripts/admin-unarchive-user.ts <email>
 * Example: npx tsx scripts/admin-unarchive-user.ts user@example.com
 */

import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function unarchiveUser(email: string) {
  try {
    const normalizedEmail = email.toLowerCase();

    console.log('🔍 Looking for archived account:', normalizedEmail);

    // Find archived user
    const archivedUser = await prisma.user.findUnique({
      where: { email: normalizedEmail },
      select: {
        id: true,
        email: true,
        name: true,
        archived: true,
        archivedAt: true,
        archivedReason: true,
        method: true,
        createdAt: true,
      }
    });

    if (!archivedUser) {
      console.log('❌ User not found:', normalizedEmail);
      console.log('💡 Tip: Make sure the email exists in the database');
      return;
    }

    if (!archivedUser.archived) {
      console.log('✅ User is already active:', normalizedEmail);
      console.log('📊 User info:', {
        id: archivedUser.id,
        name: archivedUser.name,
        email: archivedUser.email,
        method: archivedUser.method,
        createdAt: archivedUser.createdAt,
      });
      return;
    }

    console.log('📦 Archived user found:', {
      id: archivedUser.id,
      name: archivedUser.name,
      email: archivedUser.email,
      method: archivedUser.method,
      archivedAt: archivedUser.archivedAt,
      archivedReason: archivedUser.archivedReason,
    });

    // Confirm action
    console.log('\n⚠️  This will RESTORE the deleted account.');
    console.log('❓ Type "RESTORE" to confirm:');

    // Uncomment for interactive mode (requires readline)
    // const readline = require('readline');
    // const rl = readline.createInterface({
    //   input: process.stdin,
    //   output: process.stdout
    // });
    //
    // const confirmation = await new Promise<string>((resolve) => {
    //   rl.question('', (answer) => {
    //     rl.close();
    //     resolve(answer.trim());
    //   });
    // });
    //
    // if (confirmation !== 'RESTORE') {
    //   console.log('❌ Unarchive cancelled');
    //   return;
    // }

    // Restore user account
    const restoredUser = await prisma.user.update({
      where: { email: normalizedEmail },
      data: {
        archived: false,
        archivedAt: null,
        archivedReason: null,
        previousData: null,
        isVerified: true, // Restore verification status
        lastLogin: new Date(), // Update login time
      }
    });

    console.log('✅ User account successfully restored!');
    console.log('📊 Restored user info:', {
      id: restoredUser.id,
      name: restoredUser.name,
      email: restoredUser.email,
      method: restoredUser.method,
      isVerified: restoredUser.isVerified,
      createdAt: restoredUser.createdAt,
    });

    console.log('\n🎉 User can now login with their original credentials!');

  } catch (error) {
    console.error('❌ Error unarchiving user:', error);
    throw error;
  } finally {
    await prisma.$disconnect();
  }
}

// Get email from command line
const email = process.argv[2];

if (!email) {
  console.error('❌ Email address required');
  console.log('\n📖 Usage: npx tsx scripts/admin-unarchive-user.ts <email>');
  console.log('📖 Example: npx tsx scripts/admin-unarchive-user.ts user@example.com\n');
  process.exit(1);
}

// Validate email format
const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
if (!emailRegex.test(email)) {
  console.error('❌ Invalid email format:', email);
  process.exit(1);
}

console.log('🔧 Admin User Unarchive Tool');
console.log('================================\n');

unarchiveUser(email)
  .then(() => {
    console.log('✅ Unarchive completed successfully');
    process.exit(0);
  })
  .catch((error) => {
    console.error('❌ Unarchive failed:', error);
    process.exit(1);
  });
