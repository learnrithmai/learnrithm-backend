import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function cleanupTestData() {
  try {
    console.log('🧹 Cleaning up test accounts from security testing...\n');

    // Test email patterns to identify test accounts
    const testPatterns = [
      'deletion-test',
      'ratelimit',
      'validation-test',
      'integration-test',
      'concurrent-test',
      'temp-',
      'compat-',
      '@example.com',
      'deleted_user_',
    ];

    // Count how many test accounts exist
    const testAccountsCount = await prisma.user.count({
      where: {
        OR: testPatterns.map(pattern => ({
          email: { contains: pattern }
        }))
      }
    });

    console.log(`Found ${testAccountsCount} test accounts to delete\n`);

    // Delete all test accounts (both active and archived)
    const deleteResult = await prisma.user.deleteMany({
      where: {
        OR: testPatterns.map(pattern => ({
          email: { contains: pattern }
        }))
      }
    });

    console.log(`✅ Successfully deleted ${deleteResult.count} test accounts\n`);

    // Verify cleanup
    const remainingTestAccounts = await prisma.user.count({
      where: {
        OR: testPatterns.map(pattern => ({
          email: { contains: pattern }
        }))
      }
    });

    if (remainingTestAccounts === 0) {
      console.log('✨ All test data cleaned up successfully!\n');
    } else {
      console.log(`⚠️  ${remainingTestAccounts} test accounts remain\n`);
    }

    // Show total user count (excluding test accounts)
    const totalUsers = await prisma.user.count();
    console.log(`📊 Total real users in database: ${totalUsers}\n`);

    // Show some real users for verification
    const realUsers = await prisma.user.findMany({
      where: {
        NOT: [
          ...testPatterns.map(pattern => ({
            email: { contains: pattern }
          })),
          { email: { contains: 'deleted_user_' } }
        ]
      },
      select: {
        email: true,
        name: true,
        createdAt: true
      },
      take: 5
    });

    console.log('Sample real users (for verification):');
    realUsers.forEach(user => {
      console.log(`  - ${user.name} (${user.email})`);
    });
    console.log('');

  } catch (error) {
    console.error('❌ Error cleaning up test data:', error);
    throw error;
  } finally {
    await prisma.$disconnect();
  }
}

cleanupTestData()
  .then(() => {
    console.log('✅ Cleanup completed');
    process.exit(0);
  })
  .catch((error) => {
    console.error('❌ Cleanup failed:', error);
    process.exit(1);
  });