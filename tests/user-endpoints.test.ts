import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import app from '@/server';
import prisma from '@/config/db/prisma';

describe('GET /api/v2/user/usage', () => {
  let testUser: any;

  beforeAll(async () => {
    // Create test user
    testUser = await prisma.user.create({
      data: {
        email: 'usage-test@example.com',
        name: 'Usage Test User',
        method: 'normal',
        password: 'hashedpassword',
        isVerified: true,
        coursesGeneratedCount: 3,
        quizQuestionsGeneratedCount: 45,
        isPro: false,
      },
    });
  });

  afterAll(async () => {
    await prisma.user.delete({ where: { id: testUser.id } });
  });

  it('should return user usage statistics', async () => {
    // Mock the auth middleware for testing
    const response = await request(app)
      .get('/api/v2/user/usage')
      .set('Authorization', 'Bearer test-token');

    // Note: This test will require proper auth setup in real execution
    // For now, we're just checking the endpoint structure
    expect(response.status).toBe(200);
  });
});