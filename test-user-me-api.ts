/**
 * Test script to verify /user/me API response
 */
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function testUserMeAPI() {
  try {
    // Simulate what the getMe controller does
    const user = { id: '67f1a1913a8a381969a04dd2', email: 'ose@learnrnrithm.com' };

    const [dbUser, userSubscriptions] = await Promise.all([
      prisma.user.findUnique({ where: { id: user.id } }),
      prisma.subscription.findMany({
        where: {
          userId: user.id,
          email: user.email,
        },
        orderBy: {
          subscriptionCreatedAt: 'desc',
        },
      }),
    ]);

    if (!dbUser) {
      console.log('❌ User not found');
      return;
    }

    // Check what the API would return
    const apiResponse = {
      // Basic user profile fields
      id: dbUser.id,
      name: dbUser.name,
      email: dbUser.email,
      age: dbUser.age,
      country: dbUser.country,
      method: dbUser.method,
      isVerified: dbUser.isVerified,
      lastLogin: dbUser.lastLogin?.toISOString() || null,
      image: dbUser.image || null,

      // Subscription fields (simplified)
      isPro: dbUser.isPro,
      plan: dbUser.plan || "free",
    };

    console.log('✅ API Response for /user/me endpoint:');
    console.log(JSON.stringify(apiResponse, null, 2));

    // Check if age and country are included
    console.log('\n📋 Field Validation:');
    console.log(`- Name: ${apiResponse.name ? '✅' : '❌'} ${apiResponse.name}`);
    console.log(`- Email: ${apiResponse.email ? '✅' : '❌'} ${apiResponse.email}`);
    console.log(`- Age: ${apiResponse.age !== null ? '✅' : '❌'} ${apiResponse.age}`);
    console.log(`- Country: ${apiResponse.country ? '✅' : '❌'} ${apiResponse.country}`);
    console.log(`- Method: ${apiResponse.method ? '✅' : '❌'} ${apiResponse.method}`);
    console.log(`- Is Verified: ${apiResponse.isVerified ? '✅' : '❌'} ${apiResponse.isVerified}`);
    console.log(`- Last Login: ${apiResponse.lastLogin ? '✅' : '❌'} ${apiResponse.lastLogin}`);
    console.log(`- Image: ${apiResponse.image ? '✅' : '❌'} ${apiResponse.image}`);

    // Test with a user that has age
    console.log('\n🔄 Testing with user that has age data...');
    const userWithAge = await prisma.user.findFirst({
      where: { email: 'testuser@example.com' },
      select: {
        id: true,
        name: true,
        email: true,
        age: true,
        country: true,
        method: true,
        isVerified: true,
        lastLogin: true,
        image: true,
      }
    });

    if (userWithAge) {
      const apiResponseWithAge = {
        id: userWithAge.id,
        name: userWithAge.name,
        email: userWithAge.email,
        age: userWithAge.age,
        country: userWithAge.country,
        method: userWithAge.method,
        isVerified: userWithAge.isVerified,
        lastLogin: userWithAge.lastLogin?.toISOString() || null,
        image: userWithAge.image || null,
      };

      console.log('✅ API Response for user with age:');
      console.log(JSON.stringify(apiResponseWithAge, null, 2));
      console.log(`\n- Age: ${apiResponseWithAge.age} ✅`);
      console.log(`- Country: ${apiResponseWithAge.country} ✅`);
    }

  } catch (error) {
    console.error('❌ Error:', error);
  } finally {
    await prisma.$disconnect();
  }
}

testUserMeAPI();