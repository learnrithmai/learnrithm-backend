/**
 * Create Test User Script
 * Run this script to create a test user for development
 */

const { PrismaClient } = require('@prisma/client');
const bcrypt = require('bcryptjs');

const prisma = new PrismaClient();

async function createTestUser() {
  try {
    const email = 'test@learnrithm.com';
    const password = 'Test123!';
    const name = 'Test User';

    // Check if user already exists
    const existingUser = await prisma.user.findUnique({
      where: { email }
    });

    if (existingUser) {
      console.log('✅ Test user already exists:', email);
      console.log('📝 Email:', email);
      console.log('🔑 Password:', password);
      return;
    }

    // Hash password
    const hashedPassword = await bcrypt.hash(password, 10);

    // Create user
    const user = await prisma.user.create({
      data: {
        email,
        name,
        password: hashedPassword,
        method: 'normal',
        plan: 'free',
        language: 'english',
        lastLogin: new Date(),
        howDidYouFindUs: 'Development',
        whoAreYou: 'Student',
        isVerified: true, // Skip email verification for development
      }
    });

    console.log('✅ Test user created successfully!');
    console.log('📝 Email:', email);
    console.log('🔑 Password:', password);
    console.log('🆔 User ID:', user.id);
  } catch (error) {
    console.error('❌ Error creating test user:', error);
  } finally {
    await prisma.$disconnect();
  }
}

createTestUser();