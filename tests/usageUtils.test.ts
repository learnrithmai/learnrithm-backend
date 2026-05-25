import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  incrementCourseCount,
  incrementQuizQuestionCount,
  getUserUsageStats,
  canGenerateCourse,
  canGenerateQuizQuestions
} from '@/utils/usageUtils';

// Mock the prisma module
vi.mock('@/config/db/prisma', () => ({
  default: {
    user: {
      update: vi.fn(),
      findUnique: vi.fn(),
    },
  },
}));

import prisma from '@/config/db/prisma';

describe('usageUtils', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('incrementCourseCount', () => {
    it('should increment course count atomically', async () => {
      const mockUser = { id: 'user123', coursesGeneratedCount: 3 };
      vi.mocked(prisma.user.update).mockResolvedValue({
        ...mockUser,
        coursesGeneratedCount: 4
      } as any);

      const result = await incrementCourseCount('user123');
      expect(result.coursesGeneratedCount).toBe(4);
    });
  });

  describe('incrementQuizQuestionCount', () => {
    it('should increment quiz question count by specified amount', async () => {
      const mockUser = { id: 'user123', quizQuestionsGeneratedCount: 50 };
      vi.mocked(prisma.user.update).mockResolvedValue({
        ...mockUser,
        quizQuestionsGeneratedCount: 60
      } as any);

      const result = await incrementQuizQuestionCount('user123', 10);
      expect(result.quizQuestionsGeneratedCount).toBe(60);
    });
  });

  describe('getUserUsageStats', () => {
    it('should return user usage statistics', async () => {
      const mockUser = {
        id: 'user123',
        coursesGeneratedCount: 3,
        quizQuestionsGeneratedCount: 45,
        isPro: false
      };
      vi.mocked(prisma.user.findUnique).mockResolvedValue(mockUser as any);

      const stats = await getUserUsageStats('user123');
      expect(stats).toEqual({
        coursesGenerated: 3,
        quizQuestionsGenerated: 45,
        isPro: false,
        remainingCourses: 2,
        remainingQuizQuestions: 55
      });
    });

    it('should return Infinity for pro users', async () => {
      const mockUser = {
        id: 'user123',
        coursesGeneratedCount: 100,
        quizQuestionsGeneratedCount: 500,
        isPro: true
      };
      vi.mocked(prisma.user.findUnique).mockResolvedValue(mockUser as any);

      const stats = await getUserUsageStats('user123');
      expect(stats.remainingCourses).toBe(Infinity);
      expect(stats.remainingQuizQuestions).toBe(Infinity);
    });
  });

  describe('canGenerateCourse', () => {
    it('should allow generation for pro users', async () => {
      const mockUser = {
        id: 'user123',
        coursesGeneratedCount: 100,
        isPro: true
      };
      vi.mocked(prisma.user.findUnique).mockResolvedValue(mockUser as any);

      const result = await canGenerateCourse('user123');
      expect(result.canGenerate).toBe(true);
    });

    it('should allow generation for free users under limit', async () => {
      const mockUser = {
        id: 'user123',
        coursesGeneratedCount: 3,
        isPro: false
      };
      vi.mocked(prisma.user.findUnique).mockResolvedValue(mockUser as any);

      const result = await canGenerateCourse('user123');
      expect(result.canGenerate).toBe(true);
      expect(result.remainingQuota).toBe(2);
    });

    it('should block generation for free users at limit', async () => {
      const mockUser = {
        id: 'user123',
        coursesGeneratedCount: 5,
        isPro: false
      };
      vi.mocked(prisma.user.findUnique).mockResolvedValue(mockUser as any);

      const result = await canGenerateCourse('user123');
      expect(result.canGenerate).toBe(false);
      expect(result.reason).toContain('Free tier limit reached');
      expect(result.remainingQuota).toBe(0);
    });
  });

  describe('canGenerateQuizQuestions', () => {
    it('should allow generation for pro users', async () => {
      const mockUser = {
        id: 'user123',
        quizQuestionsGeneratedCount: 500,
        isPro: true
      };
      vi.mocked(prisma.user.findUnique).mockResolvedValue(mockUser as any);

      const result = await canGenerateQuizQuestions('user123', 50);
      expect(result.canGenerate).toBe(true);
      expect(result.allowedQuestionCount).toBe(50);
    });

    it('should allow generation for free users under limit', async () => {
      const mockUser = {
        id: 'user123',
        quizQuestionsGeneratedCount: 45,
        isPro: false
      };
      vi.mocked(prisma.user.findUnique).mockResolvedValue(mockUser as any);

      const result = await canGenerateQuizQuestions('user123', 10);
      expect(result.canGenerate).toBe(true);
      expect(result.remainingQuota).toBe(55);
    });

    it('should block generation for free users at limit', async () => {
      const mockUser = {
        id: 'user123',
        quizQuestionsGeneratedCount: 100,
        isPro: false
      };
      vi.mocked(prisma.user.findUnique).mockResolvedValue(mockUser as any);

      const result = await canGenerateQuizQuestions('user123', 10);
      expect(result.canGenerate).toBe(false);
      expect(result.reason).toContain('Free tier limit reached');
      expect(result.remainingQuota).toBe(0);
    });

    it('should handle partial quota remaining', async () => {
      const mockUser = {
        id: 'user123',
        quizQuestionsGeneratedCount: 96,
        isPro: false
      };
      vi.mocked(prisma.user.findUnique).mockResolvedValue(mockUser as any);

      const result = await canGenerateQuizQuestions('user123', 10);
      expect(result.canGenerate).toBe(false);
      expect(result.reason).toContain('only 4 questions remaining');
      expect(result.remainingQuota).toBe(4);
      expect(result.allowedQuestionCount).toBe(4);
    });
  });
});