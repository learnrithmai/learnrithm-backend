/**
 * Quick script to check user data without full env validation
 */
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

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

    // Get all users with age and country
    const usersWithAgeCountry = await prisma.user.findMany({
      where: {
        OR: [
          { age: { not: null } },
          { country: { not: null } }
        ]
      },
      select: {
        email: true,
        name: true,
        age: true,
        country: true,
      },
      take: 5
    });

    console.log('\n👥 Users with age or country data:');
    usersWithAgeCountry.forEach((u, i) => {
      console.log(`${i + 1}. ${u.email} - Age: ${u.age}, Country: ${u.country}`);
    });

  } catch (error) {
    console.error('❌ Error checking user data:', error);
  } finally {
    await prisma.$disconnect();
  }
}

checkUserData();