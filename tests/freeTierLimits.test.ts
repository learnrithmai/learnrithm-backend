import { describe, it, expect } from 'vitest';
import {
  getFreeTierLimits,
  hasExceededCourseLimit,
  hasExceededQuizQuestionLimit,
  getRemainingCourseQuota,
  getRemainingQuizQuestionQuota
} from '@/config/freeTierLimits';

describe('getFreeTierLimits', () => {
  it('should return the correct free tier limits', () => {
    const limits = getFreeTierLimits();
    expect(limits).toBeDefined();
    expect(limits.maxCourses).toBe(5);
    expect(limits.maxQuizQuestions).toBe(100);
  });
});

describe('hasExceededCourseLimit', () => {
  it('should return false when under limit', () => {
    expect(hasExceededCourseLimit(3)).toBe(false);
  });

  it('should return false when exactly at limit', () => {
    expect(hasExceededCourseLimit(5)).toBe(true);
  });

  it('should return true when over limit', () => {
    expect(hasExceededCourseLimit(10)).toBe(true);
  });
});

describe('hasExceededQuizQuestionLimit', () => {
  it('should return false when under limit', () => {
    expect(hasExceededQuizQuestionLimit(75)).toBe(false);
  });

  it('should return true when at limit', () => {
    expect(hasExceededQuizQuestionLimit(100)).toBe(true);
  });

  it('should return true when over limit', () => {
    expect(hasExceededQuizQuestionLimit(150)).toBe(true);
  });
});

describe('getRemainingCourseQuota', () => {
  it('should return remaining courses when under limit', () => {
    expect(getRemainingCourseQuota(3)).toBe(2);
  });

  it('should return 0 when at limit', () => {
    expect(getRemainingCourseQuota(5)).toBe(0);
  });

  it('should return 0 when over limit', () => {
    expect(getRemainingCourseQuota(10)).toBe(0);
  });
});

describe('getRemainingQuizQuestionQuota', () => {
  it('should return remaining questions when under limit', () => {
    expect(getRemainingQuizQuestionQuota(45)).toBe(55);
  });

  it('should return 0 when at limit', () => {
    expect(getRemainingQuizQuestionQuota(100)).toBe(0);
  });

  it('should return 0 when over limit', () => {
    expect(getRemainingQuizQuestionQuota(150)).toBe(0);
  });
});