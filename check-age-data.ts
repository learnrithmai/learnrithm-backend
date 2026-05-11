/**
 * Check if any users have age data
 */
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function checkAgeData() {
  try {
    console.log('Checking for users with age data...');

    // Get users with age data
    const usersWithAge = await prisma.user.findMany({
      where: {
        age: { not: null }
      },
      select: {
        email: true,
        name: true,
        age: true,
        country: true,
      },
      take: 10
    });

    console.log(`\n👥 Users with age data (${usersWithAge.length} found):`);
    usersWithAge.forEach((u, i) => {
      console.log(`${i + 1}. ${u.email} - Name: ${u.name}, Age: ${u.age}, Country: ${u.country}`);
    });

    // Check total count
    const ageCount = await prisma.user.count({
      where: { age: { not: null } }
    });

    const countryCount = await prisma.user.count({
      where: { country: { not: null } }
    });

    console.log(`\n📊 Statistics:`);
    console.log(`- Users with age: ${ageCount}`);
    console.log(`- Users with country: ${countryCount}`);
    console.log(`- Total users: ${await prisma.user.count()}`);

  } catch (error) {
    console.error('❌ Error:', error);
  } finally {
    await prisma.$disconnect();
  }
}

checkAgeData();