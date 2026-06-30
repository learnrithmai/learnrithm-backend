// tests/migrations/quizResultMigration.test.ts
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { migrateQuizResults } from '@/migrations/quizResultMigration';

// Mock the backup utils
vi.mock('@/migrations/backupUtils', () => ({
  createQuizResultBackup: vi.fn().mockResolvedValue(undefined),
}));

// Mock Prisma client
vi.mock('@/config/db/prisma', () => {
  const mockPrisma = {
    quizResult: {
      findMany: vi.fn(),
      update: vi.fn(),
    },
    course: {
      findFirst: vi.fn(),
    }
  };
  return {
    default: mockPrisma,
  };
});

describe('QuizResult Migration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should add quizType and topicsCovered to existing quiz results', async () => {
    const { default: prisma } = await import('@/config/db/prisma');

    const mockQuizResults = [
      {
        id: 'quiz1-id',
        topic: 'test-course',
        userId: 'user1',
      },
      {
        id: 'quiz2-id',
        topic: 'another-course',
        userId: 'user2',
      },
    ];

    const mockCourses = [
      {
        id: 'course1-id',
        courseIdentifier: 'test-course',
        topicOrder: 1,
      },
      {
        id: 'course2-id',
        courseIdentifier: 'another-course',
        topicOrder: 2,
      },
    ];

    vi.mocked(prisma.quizResult.findMany).mockResolvedValueOnce(mockQuizResults);
    vi.mocked(prisma.course.findFirst).mockResolvedValueOnce(mockCourses[0]);
    vi.mocked(prisma.course.findFirst).mockResolvedValueOnce(mockCourses[1]);
    vi.mocked(prisma.quizResult.update).mockResolvedValueOnce({ id: 'quiz1-id' });
    vi.mocked(prisma.quizResult.update).mockResolvedValueOnce({ id: 'quiz2-id' });

    await migrateQuizResults();

    // Verify findMany was called correctly
    expect(prisma.quizResult.findMany).toHaveBeenCalledWith({
      where: {
        quizType: null
      }
    });

    // Verify update was called for each quiz result (2 times)
    expect(prisma.quizResult.update).toHaveBeenCalledTimes(2);

    // Verify first quiz result update
    expect(prisma.quizResult.update).toHaveBeenNthCalledWith(1, {
      where: { id: 'quiz1-id' },
      data: {
        quizType: 'topic',
        topicsCovered: JSON.stringify([mockCourses[0].courseIdentifier]),
        topicOrder: mockCourses[0].topicOrder
      }
    });

    // Verify second quiz result update
    expect(prisma.quizResult.update).toHaveBeenNthCalledWith(2, {
      where: { id: 'quiz2-id' },
      data: {
        quizType: 'topic',
        topicsCovered: JSON.stringify([mockCourses[1].courseIdentifier]),
        topicOrder: mockCourses[1].topicOrder
      }
    });
  });

  it('should handle empty quiz result list gracefully', async () => {
    const { default: prisma } = await import('@/config/db/prisma');

    vi.mocked(prisma.quizResult.findMany).mockResolvedValueOnce([]);

    await migrateQuizResults();

    expect(prisma.quizResult.findMany).toHaveBeenCalled();
    expect(prisma.quizResult.update).not.toHaveBeenCalled();
  });

  it('should call createQuizResultBackup before migration', async () => {
    const { createQuizResultBackup } = await import('@/migrations/backupUtils');
    const { default: prisma } = await import('@/config/db/prisma');

    vi.mocked(prisma.quizResult.findMany).mockResolvedValueOnce([]);

    await migrateQuizResults();

    expect(createQuizResultBackup).toHaveBeenCalled();
  });

  it('should handle quiz results without associated course', async () => {
    const { default: prisma } = await import('@/config/db/prisma');

    const mockQuizResults = [
      {
        id: 'quiz1-id',
        topic: 'unknown-course',
        userId: 'user1',
      },
    ];

    vi.mocked(prisma.quizResult.findMany).mockResolvedValueOnce(mockQuizResults);
    vi.mocked(prisma.course.findFirst).mockResolvedValueOnce(null); // No course found
    vi.mocked(prisma.quizResult.update).mockResolvedValueOnce({ id: 'quiz1-id' });

    await migrateQuizResults();

    // Verify update still happened with fallback values
    expect(prisma.quizResult.update).toHaveBeenCalledWith({
      where: { id: 'quiz1-id' },
      data: {
        quizType: 'topic',
        topicsCovered: JSON.stringify(['unknown-course']),
        topicOrder: 1 // Default value
      }
    });
  });
});
