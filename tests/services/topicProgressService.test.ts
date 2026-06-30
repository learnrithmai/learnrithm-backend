// tests/services/topicProgressService.test.ts
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  getOrCreateTopicProgress,
  updateTopicProgress,
  determineNextAction
} from '@/services/course/topicProgressService';

// Mock Prisma client
vi.mock('@/config/db/prisma', () => {
  const mockPrisma = {
    topicProgress: {
      deleteMany: vi.fn(),
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    course: {
      findMany: vi.fn(),
    }
  };
  return {
    default: mockPrisma,
    prisma: mockPrisma,
  };
});

describe('Topic Progress Service', () => {
  const mockUserId = 'test-user-id';
  const mockCourseIdentifier = 'test-course';

  beforeEach(async () => {
    vi.clearAllMocks();
    const { prisma } = await import('@/config/db/prisma');
    await prisma.topicProgress.deleteMany();
  });

  describe('getOrCreateTopicProgress', () => {
    it('should create progress if it does not exist', async () => {
      const { prisma } = await import('@/config/db/prisma');
      const topicId = 'topic-1';

      const mockProgress = {
        id: 'progress-1',
        userId: mockUserId,
        courseIdentifier: mockCourseIdentifier,
        currentTopic: topicId,
        lastCompletedTopic: null,
        quizPending: true,
        quizRequired: true,
        userEmail: '',
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      vi.mocked(prisma.topicProgress.findUnique).mockResolvedValueOnce(null);
      vi.mocked(prisma.topicProgress.create).mockResolvedValueOnce(mockProgress);

      const progress = await getOrCreateTopicProgress(
        mockUserId,
        mockCourseIdentifier,
        topicId
      );

      expect(progress).toBeDefined();
      expect(progress.currentTopic).toBe(topicId);
      expect(progress.quizRequired).toBe(true);
      expect(prisma.topicProgress.findUnique).toHaveBeenCalledWith({
        where: {
          userId_courseIdentifier: {
            userId: mockUserId,
            courseIdentifier: mockCourseIdentifier
          }
        }
      });
      expect(prisma.topicProgress.create).toHaveBeenCalled();
    });

    it('should return existing progress if it exists', async () => {
      const { prisma } = await import('@/config/db/prisma');

      const existingProgress = {
        id: 'existing-progress',
        userId: mockUserId,
        courseIdentifier: mockCourseIdentifier,
        currentTopic: 'topic-1',
        lastCompletedTopic: null,
        quizPending: true,
        quizRequired: true,
        userEmail: 'test@example.com',
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      vi.mocked(prisma.topicProgress.findUnique).mockResolvedValueOnce(existingProgress);

      const progress = await getOrCreateTopicProgress(
        mockUserId,
        mockCourseIdentifier,
        'topic-2'
      );

      expect(progress.id).toBe(existingProgress.id);
      expect(progress.currentTopic).toBe('topic-1'); // Should not update
      expect(prisma.topicProgress.create).not.toHaveBeenCalled();
    });
  });

  describe('updateTopicProgress', () => {
    it('should update last completed topic and current topic', async () => {
      const { prisma } = await import('@/config/db/prisma');

      const updatedProgress = {
        id: 'progress-1',
        userId: mockUserId,
        courseIdentifier: mockCourseIdentifier,
        lastCompletedTopic: 'topic-1',
        currentTopic: 'topic-2',
        quizPending: true,
        quizRequired: true,
        userEmail: 'test@example.com',
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      vi.mocked(prisma.topicProgress.update).mockResolvedValueOnce(updatedProgress);

      await updateTopicProgress(
        mockUserId,
        mockCourseIdentifier,
        'topic-1',
        'topic-2'
      );

      expect(prisma.topicProgress.update).toHaveBeenCalledWith({
        where: {
          userId_courseIdentifier: {
            userId: mockUserId,
            courseIdentifier: mockCourseIdentifier
          }
        },
        data: {
          lastCompletedTopic: 'topic-1',
          currentTopic: 'topic-2',
          quizPending: true,
          updatedAt: expect.any(Date)
        }
      });
    });
  });

  describe('determineNextAction', () => {
    it('should return final_quiz for final topic', async () => {
      const { prisma } = await import('@/config/db/prisma');

      const mockTopic = {
        id: 'topic-final',
        title: 'Final Topic',
        isFinalTopic: true,
        parentCourseId: mockCourseIdentifier
      };

      const mockProgress = {
        lastCompletedTopic: 'topic-2',
        quizRequired: true
      };

      const mockAllTopics = [
        { id: 'topic-1', title: 'Topic 1', topicOrder: 1, isFinalTopic: false },
        { id: 'topic-2', title: 'Topic 2', topicOrder: 2, isFinalTopic: false },
        { id: 'topic-final', title: 'Final Topic', topicOrder: 3, isFinalTopic: true },
      ];

      vi.mocked(prisma.course.findMany).mockResolvedValueOnce(mockAllTopics);

      const result = await determineNextAction(mockTopic, mockProgress);

      expect(result.action).toBe('final_quiz');
      expect(result.quizConfig.quizType).toBe('comprehensive');
      expect(result.navigation.canSkipQuiz).toBe(false);
      expect(result.quizConfig.topicsCovered).toEqual(['topic-1', 'topic-2', 'topic-final']);
    });

    it('should return quiz for non-final topic', async () => {
      const mockTopic = {
        id: 'topic-1',
        title: 'Topic 1',
        isFinalTopic: false,
        nextTopicId: 'topic-2',
        previousTopicId: null
      };

      const mockProgress = {
        lastCompletedTopic: null,
        quizRequired: true
      };

      const result = await determineNextAction(mockTopic, mockProgress);

      expect(result.action).toBe('quiz');
      expect(result.quizConfig.quizType).toBe('topic');
      expect(result.quizConfig.topicId).toBe('topic-1');
      expect(result.targetTopicId).toBe('topic-2');
    });

    it('should auto-create progress if missing', async () => {
      const mockTopic = {
        id: 'topic-1',
        title: 'Topic 1',
        isFinalTopic: false,
        nextTopicId: 'topic-2',
        previousTopicId: null
      };

      const result = await determineNextAction(mockTopic, null);

      expect(result.action).toBe('quiz');
      expect(result.navigation.canSkipQuiz).toBe(false); // quizRequired defaults to true
    });
  });
});
