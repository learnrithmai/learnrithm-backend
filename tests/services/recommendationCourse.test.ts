import { describe, it, expect, vi } from 'vitest';
vi.mock('@/config/db/prisma', () => ({ default: {} }));
vi.mock('@/services/course/courseGenerationJobs', () => ({ startCourseGenerationJob: vi.fn() }));
vi.mock('@/services/course/courseCreationService', () => ({ saveCourseForUser: vi.fn() }));
import { isRecommendationStale, STALE_RECOMMENDATION_MS } from '@/services/course/recommendationCourse';

describe('isRecommendationStale', () => {
  const now = Date.now();
  it('expires a generating record older than the limit', () => {
    expect(isRecommendationStale({ status: 'generating', generationStarted: new Date(now - STALE_RECOMMENDATION_MS - 1) }, now)).toBe(true);
  });
  it('keeps a fresh generating record', () => {
    expect(isRecommendationStale({ status: 'generating', generationStarted: new Date(now - 60_000) }, now)).toBe(false);
  });
  it('never expires terminal records', () => {
    expect(isRecommendationStale({ status: 'completed', generationStarted: new Date(0) }, now)).toBe(false);
    expect(isRecommendationStale({ status: 'failed', generationStarted: new Date(0) }, now)).toBe(false);
  });
});
