import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import app from '@/server';
import prisma from '@/config/db/prisma';

describe('Course Generation Limits', () => {
  let freeUser: any;
  let proUser: any;

  beforeAll(async () => {
    // Create free user with 5 courses (at limit)
    freeUser = await prisma.user.create({
      data: {
        email: 'free-limit@example.com',
        name: 'Free Limit User',
        method: 'normal',
        password: 'hashedpassword',
        isVerified: true,
        coursesGeneratedCount: 5,
        isPro: false,
      },
    });

    // Create pro user
    proUser = await prisma.user.create({
      data: {
        email: 'pro-user@example.com',
        name: 'Pro User',
        method: 'normal',
        password: 'hashedpassword',
        isVerified: true,
        coursesGeneratedCount: 100,
        isPro: true,
      },
    });
  });

  afterAll(async () => {
    await prisma.user.deleteMany({
      where: { id: { in: [freeUser.id, proUser.id] } },
    });
  });

  it('should block course generation for free users at limit', async () => {
    const response = await request(app)
      .post('/api/v2/ai/generate-course')
      .set('Authorization', 'Bearer test-token')
      .send({
        course: 'Mathematics',
        subtopic: 'Calculus',
        educationLevel: 'undergraduate',
      });

    expect(response.status).toBe(403);
    expect(response.body.error).toContain('Free tier limit reached');
  });

  it('should allow course generation for pro users regardless of count', async () => {
    const response = await request(app)
      .post('/api/v2/ai/generate-course')
      .set('Authorization', 'Bearer test-token')
      .send({
        course: 'Physics',
        subtopic: 'Quantum Mechanics',
        educationLevel: 'graduate',
      });

    expect(response.status).toBe(202);
    expect(response.body.success).toBe(true);
    expect(response.body.jobId).toBeDefined();
  });
});