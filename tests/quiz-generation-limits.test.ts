import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import app from '@/server';
import prisma from '@/config/db/prisma';

describe('Quiz Generation Limits', () => {
  let freeUser: any;
  let proUser: any;

  beforeAll(async () => {
    // Create free user at 100 question limit
    freeUser = await prisma.user.create({
      data: {
        email: 'quiz-free-limit@example.com',
        name: 'Quiz Free Limit',
        method: 'normal',
        password: 'hashedpassword',
        isVerified: true,
        quizQuestionsGeneratedCount: 100,
        isPro: false,
      },
    });

    // Create pro user
    proUser = await prisma.user.create({
      data: {
        email: 'quiz-pro@example.com',
        name: 'Quiz Pro',
        method: 'normal',
        password: 'hashedpassword',
        isVerified: true,
        quizQuestionsGeneratedCount: 1000,
        isPro: true,
      },
    });
  });

  afterAll(async () => {
    await prisma.user.deleteMany({
      where: { id: { in: [freeUser.id, proUser.id] } },
    });
  });

  it('should block quiz generation for free users at 100 question limit', async () => {
    const response = await request(app)
      .post('/api/v2/ai/generate-quiz')
      .set('Authorization', 'Bearer test-token')
      .send({
        topic: 'Biology',
        numberOfQuestions: 10,
        difficulty: 'medium',
      });

    expect(response.status).toBe(403);
    expect(response.body.error).toContain('Free tier limit reached');
  });

  it('should allow quiz generation for pro users regardless of count', async () => {
    const response = await request(app)
      .post('/api/v2/ai/generate-quiz')
      .set('Authorization', 'Bearer test-token')
      .send({
        topic: 'History',
        numberOfQuestions: 50,
        difficulty: 'hard',
      });

    expect(response.status).toBe(200);
    expect(response.body.questions).toBeDefined();
    expect(response.body.questions.length).toBe(50);
  });

  it('should handle partial quota remaining (96 questions used, request 10)', async () => {
    const user = await prisma.user.create({
      data: {
        email: 'quiz-partial@example.com',
        name: 'Quiz Partial',
        method: 'normal',
        password: 'hashedpassword',
        isVerified: true,
        quizQuestionsGeneratedCount: 96,
        isPro: false,
      },
    });

    const response = await request(app)
      .post('/api/v2/ai/generate-quiz')
      .set('Authorization', 'Bearer test-token')
      .send({
        topic: 'Geography',
        numberOfQuestions: 10,
        difficulty: 'medium',
      });

    expect(response.status).toBe(403);
    expect(response.body.error).toContain('only 4 questions remaining');
    expect(response.body.allowedQuestionCount).toBe(4);

    await prisma.user.delete({ where: { id: user.id } });
  });
});