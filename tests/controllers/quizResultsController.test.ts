// tests/controllers/quizResultsController.test.ts
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock Prisma before importing the controller
vi.mock('../../src/config/db/prisma', () => ({
  prisma: {
    quizResult: {
      findMany: vi.fn(),
    },
    course: {
      findUnique: vi.fn(),
    },
  },
  default: {
    quizResult: {
      findMany: vi.fn(),
    },
    course: {
      findUnique: vi.fn(),
    },
  },
}));

import { getQuizResults } from '../../src/controllers/quizResultsController';
import prisma from '../../src/config/db/prisma';

const prismaMock = prisma as any;

describe('quizResultsController', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('getQuizResults', () => {
    it('should return differentiated quiz results by type for a course', async () => {
      const mockReq = {
        params: {
          courseId: '507f1f77bcf86cd799439011', // Valid MongoDB ObjectId
        },
        user: { id: 'user-123', email: 'test@example.com' },
      };
      const mockRes = {
        json: vi.fn(),
        status: vi.fn().mockReturnThis(),
      };

      const mockCourse = {
        id: '507f1f77bcf86cd799439011',
        mainTopic: 'JavaScript',
        title: 'JavaScript Fundamentals',
      };

      const mockQuizResults = [
        {
          id: 'result-1',
          topic: 'JavaScript',
          quizType: 'pre-assessment',
          score: 8,
          totalQuestions: 10,
          accuracy: 80,
          createdAt: new Date('2024-01-01'),
        },
        {
          id: 'result-2',
          topic: 'JavaScript',
          quizType: 'post-assessment',
          score: 9,
          totalQuestions: 10,
          accuracy: 90,
          createdAt: new Date('2024-01-02'),
        },
        {
          id: 'result-3',
          topic: 'JavaScript',
          quizType: 'practice',
          score: 7,
          totalQuestions: 10,
          accuracy: 70,
          createdAt: new Date('2024-01-03'),
        },
      ];

      (prismaMock.course.findUnique as any).mockResolvedValue(mockCourse);
      (prismaMock.quizResult.findMany as any).mockResolvedValue(mockQuizResults);

      await getQuizResults(mockReq as any, mockRes as any);

      expect(prismaMock.course.findUnique).toHaveBeenCalledWith({
        where: { id: '507f1f77bcf86cd799439011' },
        select: { mainTopic: true, title: true },
      });

      expect(prismaMock.quizResult.findMany).toHaveBeenCalledWith({
        where: {
          userId: 'user-123',
          topic: 'JavaScript',
        },
        orderBy: { createdAt: 'desc' },
      });

      expect(mockRes.json).toHaveBeenCalledWith({
        success: true,
        courseId: '507f1f77bcf86cd799439011',
        courseTitle: 'JavaScript Fundamentals',
        courseTopic: 'JavaScript',
        results: {
          'pre-assessment': [
            expect.objectContaining({
              id: 'result-1',
              quizType: 'pre-assessment',
            }),
          ],
          'post-assessment': [
            expect.objectContaining({
              id: 'result-2',
              quizType: 'post-assessment',
            }),
          ],
          'practice': [
            expect.objectContaining({
              id: 'result-3',
              quizType: 'practice',
            }),
          ],
        },
      });
    });

    it('should handle empty results for a course', async () => {
      const mockReq = {
        params: {
          courseId: '507f1f77bcf86cd799439012',
        },
        user: { id: 'user-123', email: 'test@example.com' },
      };
      const mockRes = {
        json: vi.fn(),
        status: vi.fn().mockReturnThis(),
      };

      const mockCourse = {
        id: '507f1f77bcf86cd799439012',
        mainTopic: 'Python',
        title: 'Python Basics',
      };

      (prismaMock.course.findUnique as any).mockResolvedValue(mockCourse);
      (prismaMock.quizResult.findMany as any).mockResolvedValue([]);

      await getQuizResults(mockReq as any, mockRes as any);

      expect(mockRes.json).toHaveBeenCalledWith({
        success: true,
        courseId: '507f1f77bcf86cd799439012',
        courseTitle: 'Python Basics',
        courseTopic: 'Python',
        results: {},
      });
    });

    it('should handle results with no quizType', async () => {
      const mockReq = {
        params: {
          courseId: '507f1f77bcf86cd799439013',
        },
        user: { id: 'user-123', email: 'test@example.com' },
      };
      const mockRes = {
        json: vi.fn(),
        status: vi.fn().mockReturnThis(),
      };

      const mockCourse = {
        id: '507f1f77bcf86cd799439013',
        mainTopic: 'React',
        title: 'React Fundamentals',
      };

      const mockQuizResults = [
        {
          id: 'result-1',
          topic: 'React',
          quizType: null,
          score: 8,
          totalQuestions: 10,
          accuracy: 80,
          createdAt: new Date('2024-01-01'),
        },
        {
          id: 'result-2',
          topic: 'React',
          quizType: undefined,
          score: 9,
          totalQuestions: 10,
          accuracy: 90,
          createdAt: new Date('2024-01-02'),
        },
      ];

      (prismaMock.course.findUnique as any).mockResolvedValue(mockCourse);
      (prismaMock.quizResult.findMany as any).mockResolvedValue(mockQuizResults);

      await getQuizResults(mockReq as any, mockRes as any);

      expect(mockRes.json).toHaveBeenCalledWith({
        success: true,
        courseId: '507f1f77bcf86cd799439013',
        courseTitle: 'React Fundamentals',
        courseTopic: 'React',
        results: {
          general: [
            expect.objectContaining({ id: 'result-1' }),
            expect.objectContaining({ id: 'result-2' }),
          ],
        },
      });
    });

    it('should handle database errors', async () => {
      const mockReq = {
        params: {
          courseId: '507f1f77bcf86cd799439014',
        },
        user: { id: 'user-123', email: 'test@example.com' },
      };
      const mockRes = {
        json: vi.fn(),
        status: vi.fn().mockReturnThis(),
      };

      (prismaMock.course.findUnique as any).mockRejectedValue(new Error('Database error'));

      await getQuizResults(mockReq as any, mockRes as any);

      expect(mockRes.status).toHaveBeenCalledWith(500);
      expect(mockRes.json).toHaveBeenCalledWith({
        success: false,
        error: 'Failed to fetch quiz results',
      });
    });

    it('should handle missing courseId parameter', async () => {
      const mockReq = {
        params: {
          courseId: '',
        },
        user: { id: 'user-123', email: 'test@example.com' },
      };
      const mockRes = {
        json: vi.fn(),
        status: vi.fn().mockReturnThis(),
      };

      await getQuizResults(mockReq as any, mockRes as any);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith({
        success: false,
        error: 'Course ID is required',
      });
    });

    it('should handle missing user', async () => {
      const mockReq = {
        params: {
          courseId: '507f1f77bcf86cd799439015',
        },
        user: undefined,
      };
      const mockRes = {
        json: vi.fn(),
        status: vi.fn().mockReturnThis(),
      };

      await getQuizResults(mockReq as any, mockRes as any);

      expect(mockRes.status).toHaveBeenCalledWith(401);
      expect(mockRes.json).toHaveBeenCalledWith({
        success: false,
        error: 'User not authenticated',
      });
    });

    it('should handle course not found', async () => {
      const mockReq = {
        params: {
          courseId: '507f1f77bcf86cd799439016',
        },
        user: { id: 'user-123', email: 'test@example.com' },
      };
      const mockRes = {
        json: vi.fn(),
        status: vi.fn().mockReturnThis(),
      };

      (prismaMock.course.findUnique as any).mockResolvedValue(null);

      await getQuizResults(mockReq as any, mockRes as any);

      expect(mockRes.status).toHaveBeenCalledWith(404);
      expect(mockRes.json).toHaveBeenCalledWith({
        success: false,
        error: 'Course not found',
      });
    });
  });
});
