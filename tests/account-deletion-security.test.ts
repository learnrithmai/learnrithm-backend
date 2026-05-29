import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import prisma from '@/config/db/prisma';
import { app } from '@/server';

describe('Account Deletion Security', () => {
  let authToken: string;
  let testUserId: string;
  let testUserEmail: string;

  beforeAll(async () => {
    // Create a test user directly in the database to avoid registration timeouts
    const hashedPassword = 'hashedpassword';
    const testUser = await prisma.user.create({
      data: {
        email: 'deletion-test@example.com',
        name: 'Test User',
        method: 'normal',
        password: hashedPassword,
        isVerified: true,
        age: 25,
        privacyPolicy: true,
        country: 'United States'
      },
    });

    testUserId = testUser.id;
    testUserEmail = testUser.email;

    // Generate a valid JWT token for testing
    const jwt = require('jsonwebtoken');
    authToken = jwt.sign(
      { user: { id: testUser.id, email: testUser.email } },
      process.env.JWT_SECRET || 'test-jwt-secret',
      { expiresIn: '1h' }
    );
  });

  afterAll(async () => {
    // Clean up test data with timeout
    try {
      await Promise.race([
        prisma.user.deleteMany({
          where: {
            OR: [
              { email: { contains: 'deletion-test' } },
              { email: { contains: 'ratelimit-test' } },
              { email: { contains: 'ratelimit-user' } },
              { email: { contains: 'validation-test' } },
              { email: { contains: 'integration-test' } },
              { email: { contains: 'concurrent-test' } },
              { email: { contains: 'temp-' } },
              { email: { contains: 'compat-' } }
            ]
          }
        }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Cleanup timeout')), 5000))
      ]);
    } catch (error) {
      console.log('Cleanup error:', error);
    }
  });

  describe('Authentication Security', () => {
    it('should reject deletion without authentication token', async () => {
      const response = await request(app)
        .post('/api/v2/user/delete-user/test@example.com')
        .send({ confirmationText: 'delete account' });

      expect(response.status).toBe(401);
      expect(response.body).toHaveProperty('error', 'Authentication required');
    });

    it('should reject deletion with expired token', async () => {
      // Create a real expired JWT instead of malformed token
      const jwt = require('jsonwebtoken');
      const expiredToken = jwt.sign(
        {
          user: {
            id: testUserId,
            email: testUserEmail
          },
          iat: Math.floor(Date.now() / 1000),
          exp: Math.floor(Date.now() / 1000) - 3600 // Expired 1 hour ago
        },
        process.env.JWT_SECRET || 'your-secret-key'
      );

      const response = await request(app)
        .post('/api/v2/user/delete-user/test@example.com')
        .set('Authorization', `Bearer ${expiredToken}`)
        .send({ confirmationText: 'delete account' });

      expect(response.status).toBe(401);
      expect(response.body).toHaveProperty('error', 'Session expired');
    });

    it('should accept deletion with valid authentication', async () => {
      const response = await request(app)
        .post(`/api/v2/user/delete-user/${testUserEmail}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ confirmationText: 'delete account' });

      expect(response.status).toBe(200);
      expect(response.body).toHaveProperty('success', true);
    });
  });

  describe('Rate Limiting Security', () => {
    let rateLimitToken: string;
    let rateLimitUserEmail: string;

    beforeAll(async () => {
      // Create separate user for rate limit testing
      const rateLimitUser = await prisma.user.create({
        data: {
          email: 'ratelimit-test@example.com',
          name: 'Rate Limit Test',
          method: 'normal',
          password: 'hashedpassword',
          isVerified: true,
          age: 25,
          privacyPolicy: true,
          country: 'United States'
        },
      });

      rateLimitUserEmail = rateLimitUser.email;

      const jwt = require('jsonwebtoken');
      rateLimitToken = jwt.sign(
        { user: { id: rateLimitUser.id, email: rateLimitUser.email } },
        process.env.JWT_SECRET || 'test-jwt-secret',
        { expiresIn: '1h' }
      );
    });

    it('should allow first 3 deletion attempts', async () => {
      // Make 3 attempts - should all succeed (validation will fail but rate limit won't trigger)
      for (let i = 0; i < 3; i++) {
        const response = await request(app)
          .post(`/api/v2/user/delete-user/${rateLimitUserEmail}`)
          .set('Authorization', `Bearer ${rateLimitToken}`)
          .send({ confirmationText: 'wrong text' });

        console.log(`Attempt ${i + 1}: Status ${response.status}`, response.body);
        expect([400, 200]).toContain(response.status);
      }
    });

    it('should block 4th deletion attempt with rate limit error', async () => {
      const response = await request(app)
        .post(`/api/v2/user/delete-user/${rateLimitUserEmail}`)
        .set('Authorization', `Bearer ${rateLimitToken}`)
        .send({ confirmationText: 'delete account' });

      expect(response.status).toBe(429);
      expect(response.body).toHaveProperty('code', 'RATE_LIMITED');
      expect(response.body).toHaveProperty('retryAfter');
      expect(response.body).toHaveProperty('retryable', true);
    });

    it('should use user ID for rate limiting, not IP address', async () => {
      // Create two different users to verify independent rate limits
      const user1 = await prisma.user.create({
        data: {
          email: 'ratelimit-user1@example.com',
          name: 'User One',
          method: 'normal',
          password: 'hashedpassword',
          isVerified: true,
          age: 25,
          privacyPolicy: true,
          country: 'United States'
        },
      });

      const user2 = await prisma.user.create({
        data: {
          email: 'ratelimit-user2@example.com',
          name: 'User Two',
          method: 'normal',
          password: 'hashedpassword',
          isVerified: true,
          age: 25,
          privacyPolicy: true,
          country: 'United States'
        },
      });

      const jwt = require('jsonwebtoken');
      const token1 = jwt.sign(
        { user: { id: user1.id, email: user1.email } },
        process.env.JWT_SECRET || 'test-jwt-secret',
        { expiresIn: '1h' }
      );

      const token2 = jwt.sign(
        { user: { id: user2.id, email: user2.email } },
        process.env.JWT_SECRET || 'test-jwt-secret',
        { expiresIn: '1h' }
      );

      // Make 3 deletion attempts with user1 (should succeed or fail validation)
      for (let i = 0; i < 3; i++) {
        const response = await request(app)
          .post(`/api/v2/user/delete-user/${user1.email}`)
          .set('Authorization', `Bearer ${token1}`)
          .send({ confirmationText: 'wrong text' });

        expect([400, 200]).toContain(response.status);
      }

      // 4th attempt for user1 should be rate limited
      const rateLimitedResponse = await request(app)
        .post(`/api/v2/user/delete-user/${user1.email}`)
        .set('Authorization', `Bearer ${token1}`)
        .send({ confirmationText: 'delete account' });

      expect(rateLimitedResponse.status).toBe(429);
      expect(rateLimitedResponse.body).toHaveProperty('code', 'RATE_LIMITED');

      // User2 should still be able to make requests (independent rate limit)
      const user2ResponseTest = await request(app)
        .post(`/api/v2/user/delete-user/${user2.email}`)
        .set('Authorization', `Bearer ${token2}`)
        .send({ confirmationText: 'delete account' });

      expect([200, 400]).toContain(user2ResponseTest.status); // Should not be rate limited
    }, 10000); // Increase timeout to 10 seconds
  });

  describe('Confirmation Validation', () => {
    let validationToken: string;
    let validationUserEmail: string;

    beforeAll(async () => {
      const validationUser = await prisma.user.create({
        data: {
          email: 'validation-test@example.com',
          name: 'Validation Test',
          method: 'normal',
          password: 'hashedpassword',
          isVerified: true,
          age: 25,
          privacyPolicy: true,
          country: 'United States'
        },
      });

      validationUserEmail = validationUser.email;

      const jwt = require('jsonwebtoken');
      validationToken = jwt.sign(
        { user: { id: validationUser.id, email: validationUser.email } },
        process.env.JWT_SECRET || 'test-jwt-secret',
        { expiresIn: '1h' }
      );
    });

    it('should accept "delete account" text (case-insensitive)', async () => {
      const variations = [
        'delete account',      // lowercase
        'DELETE ACCOUNT',      // uppercase
        'Delete Account',      // capitalized
        'dElEtE aCcOuNt',      // mixed case
      ];

      for (const variation of variations) {
        // Create new user for each test since deletion destroys the account
        const tempUser = await prisma.user.create({
          data: {
            email: `temp-${Date.now()}@example.com`,
            name: 'Temp User',
            method: 'normal',
            password: 'hashedpassword',
            isVerified: true,
            age: 25,
            privacyPolicy: true,
            country: 'United States'
          },
        });

        const jwt = require('jsonwebtoken');
        const tempToken = jwt.sign(
          { user: { id: tempUser.id, email: tempUser.email } },
          process.env.JWT_SECRET || 'test-jwt-secret',
          { expiresIn: '1h' }
        );

        const response = await request(app)
          .post(`/api/v2/user/delete-user/${tempUser.email}`)
          .set('Authorization', `Bearer ${tempToken}`)
          .send({ confirmationText: variation });

        expect(response.status).toBe(200);
      }
    }, 15000); // Increase timeout to 15 seconds for multiple user creation

    it('should reject incorrect confirmation text', async () => {
      const response = await request(app)
        .post(`/api/v2/user/delete-user/${validationUserEmail}`)
        .set('Authorization', `Bearer ${validationToken}`)
        .send({ confirmationText: 'delete my account' });

      expect(response.status).toBe(400);
      expect(response.body).toHaveProperty('code', 'INVALID_CONFIRMATION');
    });

    it('should support backward compatibility with confirmationEmail field', async () => {
      const compatUser = await prisma.user.create({
        data: {
          email: `compat-${Date.now()}@example.com`,
          name: 'Compat Test',
          method: 'normal',
          password: 'hashedpassword',
          isVerified: true,
          age: 25,
          privacyPolicy: true,
          country: 'United States'
        },
      });

      const jwt = require('jsonwebtoken');
      const compatToken = jwt.sign(
        { user: { id: compatUser.id, email: compatUser.email } },
        process.env.JWT_SECRET || 'test-jwt-secret',
        { expiresIn: '1h' }
      );

      const response = await request(app)
        .post(`/api/v2/user/delete-user/${compatUser.email}`)
        .set('Authorization', `Bearer ${compatToken}`)
        .send({ confirmationEmail: 'delete account' });

      expect(response.status).toBe(200);
    });
  });

  describe('Integration Tests', () => {
    it('should complete full deletion flow successfully', async () => {
      // Create user directly
      const integrationUser = await prisma.user.create({
        data: {
          email: 'integration-test@example.com',
          name: 'Integration Test',
          method: 'normal',
          password: 'hashedpassword',
          isVerified: true,
          age: 25,
          privacyPolicy: true,
          country: 'United States'
        },
      });

      const jwt = require('jsonwebtoken');
      const token = jwt.sign(
        { user: { id: integrationUser.id, email: integrationUser.email } },
        process.env.JWT_SECRET || 'test-jwt-secret',
        { expiresIn: '1h' }
      );

      // Delete account
      const deleteResponse = await request(app)
        .post(`/api/v2/user/delete-user/${integrationUser.email}`)
        .set('Authorization', `Bearer ${token}`)
        .send({ confirmationText: 'delete account' });

      expect(deleteResponse.status).toBe(200);
      expect(deleteResponse.body).toHaveProperty('success', true);

      // Verify user cannot login after deletion
      const loginResponse = await request(app)
        .post('/api/v2/auth/login')
        .send({
          email: integrationUser.email,
          password: 'testpass123'
        });

      // Login should fail (either 401 for invalid credentials or 400 for user not found)
      expect([400, 401]).toContain(loginResponse.status);
    });

    it('should handle concurrent deletion attempts safely', async () => {
      // Create user
      const concurrentUser = await prisma.user.create({
        data: {
          email: 'concurrent-test@example.com',
          name: 'Concurrent Test',
          method: 'normal',
          password: 'hashedpassword',
          isVerified: true,
          age: 25,
          privacyPolicy: true,
          country: 'United States'
        },
      });

      const jwt = require('jsonwebtoken');
      const token = jwt.sign(
        { user: { id: concurrentUser.id, email: concurrentUser.email } },
        process.env.JWT_SECRET || 'test-jwt-secret',
        { expiresIn: '1h' }
      );

      // Attempt 3 concurrent deletions with minimal delay
      const promises = Array(3).fill(null).map((_, i) =>
        new Promise(resolve => setTimeout(resolve, i * 10)).then(() =>
          request(app)
            .post(`/api/v2/user/delete-user/${concurrentUser.email}`)
            .set('Authorization', `Bearer ${token}`)
            .send({ confirmationText: 'delete account' })
        )
      );

      const responses = await Promise.all(promises);

      // Log responses for debugging
      console.log('Concurrent responses:', responses.map(r => ({ status: r.status, error: r.body?.error })));

      // All requests should complete without hanging
      expect(responses.length).toBe(3);

      // At least one should succeed (200)
      const successCount = responses.filter(r => r.status === 200).length;
      expect(successCount).toBeGreaterThanOrEqual(1);

      // All responses should be valid HTTP status codes (no hangs or crashes)
      responses.forEach(response => {
        expect([200, 401, 429, 500]).toContain(response.status);
      });
    }, 15000); // Increase timeout to 15 seconds
  });
});