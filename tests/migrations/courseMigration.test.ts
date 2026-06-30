// tests/migrations/courseMigration.test.ts
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { migrateCoursesToTopicOrder } from '@/migrations/courseMigration';

// Mock the backup utils
vi.mock('@/migrations/backupUtils', () => ({
  createCourseBackup: vi.fn().mockResolvedValue(undefined),
}));

// Mock Prisma client
vi.mock('@/config/db/prisma', () => {
  const mockPrisma = {
    course: {
      findMany: vi.fn(),
      update: vi.fn(),
    }
  };
  return {
    default: mockPrisma,
  };
});

describe('Course Migration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should assign topicOrder and navigation fields to courses grouped by courseIdentifier', async () => {
    const { default: prisma } = await import('@/config/db/prisma');

    const mockCourses = [
      {
        id: 'course1-id',
        courseIdentifier: 'test-course',
        createdAt: new Date('2024-01-01'),
        title: 'Topic 1',
      },
      {
        id: 'course2-id',
        courseIdentifier: 'test-course',
        createdAt: new Date('2024-01-02'),
        title: 'Topic 2',
      },
      {
        id: 'course3-id',
        courseIdentifier: 'another-course',
        createdAt: new Date('2024-01-03'),
        title: 'Topic 1 (Another)',
      },
    ];

    vi.mocked(prisma.course.findMany).mockResolvedValueOnce(mockCourses);
    vi.mocked(prisma.course.update).mockResolvedValueOnce({ id: 'course1-id' });

    await migrateCoursesToTopicOrder();

    // Verify findMany was called correctly
    expect(prisma.course.findMany).toHaveBeenCalledWith({
      where: {
        courseIdentifier: { not: null }
      }
    });

    // Verify update was called for each course (3 times)
    expect(prisma.course.update).toHaveBeenCalledTimes(3);

    // Verify first course update
    expect(prisma.course.update).toHaveBeenNthCalledWith(1, {
      where: { id: 'course1-id' },
      data: {
        topicOrder: 1,
        isFinalTopic: false,
        previousTopicId: null,
        nextTopicId: 'course2-id',
        parentCourseId: 'test-course'
      }
    });

    // Verify second course update
    expect(prisma.course.update).toHaveBeenNthCalledWith(2, {
      where: { id: 'course2-id' },
      data: {
        topicOrder: 2,
        isFinalTopic: true,
        previousTopicId: 'course1-id',
        nextTopicId: null,
        parentCourseId: 'test-course'
      }
    });

    // Verify third course (different identifier) update
    expect(prisma.course.update).toHaveBeenNthCalledWith(3, {
      where: { id: 'course3-id' },
      data: {
        topicOrder: 1,
        isFinalTopic: true,
        previousTopicId: null,
        nextTopicId: null,
        parentCourseId: 'another-course'
      }
    });
  });

  it('should handle empty course list gracefully', async () => {
    const { default: prisma } = await import('@/config/db/prisma');

    vi.mocked(prisma.course.findMany).mockResolvedValueOnce([]);

    await migrateCoursesToTopicOrder();

    expect(prisma.course.findMany).toHaveBeenCalled();
    expect(prisma.course.update).not.toHaveBeenCalled();
  });

  it('should call createCourseBackup before migration', async () => {
    const { createCourseBackup } = await import('@/migrations/backupUtils');
    const { default: prisma } = await import('@/config/db/prisma');

    vi.mocked(prisma.course.findMany).mockResolvedValueOnce([]);

    await migrateCoursesToTopicOrder();

    expect(createCourseBackup).toHaveBeenCalled();
  });
});
