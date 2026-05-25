/**
 * Free Tier Limits Configuration
 *
 * Defines the hard caps for free tier users.
 * Pro users have unlimited access.
 */

export interface FreeTierLimits {
  maxCourses: number;              // Maximum courses free users can generate
  maxQuizQuestions: number;        // Maximum quiz questions free users can generate (cumulative)
}

export const FREE_TIER_LIMITS: FreeTierLimits = {
  maxCourses: 5,
  maxQuizQuestions: 100,
};

/**
 * Get free tier limits configuration.
 * @returns Free tier limits object
 */
export function getFreeTierLimits(): FreeTierLimits {
  return FREE_TIER_LIMITS;
}

/**
 * Check if user has exceeded free tier course limit.
 * @param coursesGenerated - Number of courses user has generated
 * @returns True if limit reached or exceeded
 */
export function hasExceededCourseLimit(coursesGenerated: number): boolean {
  return coursesGenerated >= FREE_TIER_LIMITS.maxCourses;
}

/**
 * Check if user has exceeded free tier quiz question limit.
 * @param questionsGenerated - Number of quiz questions user has generated
 * @returns True if limit reached or exceeded
 */
export function hasExceededQuizQuestionLimit(questionsGenerated: number): boolean {
  return questionsGenerated >= FREE_TIER_LIMITS.maxQuizQuestions;
}

/**
 * Get remaining free tier quota for courses.
 * @param coursesGenerated - Number of courses user has generated
 * @returns Number of remaining courses (0 if exceeded)
 */
export function getRemainingCourseQuota(coursesGenerated: number): number {
  return Math.max(0, FREE_TIER_LIMITS.maxCourses - coursesGenerated);
}

/**
 * Get remaining free tier quota for quiz questions.
 * @param questionsGenerated - Number of quiz questions user has generated
 * @returns Number of remaining questions (0 if exceeded)
 */
export function getRemainingQuizQuestionQuota(questionsGenerated: number): number {
  return Math.max(0, FREE_TIER_LIMITS.maxQuizQuestions - questionsGenerated);
}