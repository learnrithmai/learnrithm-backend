/**
 * Quick script to check user data in the database
 */
import prisma from './src/config/db/prisma';

async function checkUserData() {
  try {
    console.log('Connecting to database...');

    // Get a sample user
    const user = await prisma.user.findFirst({
      select: {
        id: true,
        email: true,
        name: true,
        age: true,
        country: true,
        method: true,
        isVerified: true,
        lastLogin: true,
        image: true,
        plan: true,
        isPro: true,
        createdAt: true,
      }
    });

    if (user) {
      console.log('\n✅ User data found:');
      console.log('ID:', user.id);
      console.log('Email:', user.email);
      console.log('Name:', user.name);
      console.log('Age:', user.age);
      console.log('Country:', user.country);
      console.log('Method:', user.method);
      console.log('Is Verified:', user.isVerified);
      console.log('Last Login:', user.lastLogin);
      console.log('Image:', user.image);
      console.log('Plan:', user.plan);
      console.log('Is Pro:', user.isPro);
      console.log('Created At:', user.createdAt);
    } else {
      console.log('❌ No users found in database');
    }

    // Count total users
    const userCount = await prisma.user.count();
    console.log('\n📊 Total users in database:', userCount);

  } catch (error) {
    console.error('❌ Error checking user data:', error);
  } finally {
    await prisma.$disconnect();
  }
}

checkUserData();