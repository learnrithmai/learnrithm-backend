/**
 * Virtual Topic ID Utilities
 *
 * This module provides utilities for generating and parsing virtual topic IDs
 * in the course-centric navigation system.
 *
 * Virtual topic IDs are deterministic and stable, generated from:
 * - courseId (course identifier)
 * - moduleIndex (zero-based module number)
 * - lessonIndex (zero-based lesson number within module)
 *
 * Format: `{courseId}-{moduleIndex}-{lessonIndex}`
 * Example: "course123-0-1" = Module 1, Lesson 2 of course123
 */

/**
 * Generate a stable virtual topic ID from course and indices
 * @param courseId - Course ID or identifier
 * @param moduleIndex - Zero-based module index
 * @param lessonIndex - Zero-based lesson index within module
 * @returns Virtual topic ID string
 */
export function generateVirtualTopicId(
  courseId: string,
  moduleIndex: number,
  lessonIndex: number
): string {
  return `${courseId}-${moduleIndex}-${lessonIndex}`;
}

/**
 * Parse a virtual topic ID into its components
 * @param virtualTopicId - Virtual topic ID to parse
 * @returns Parsed components or null if invalid format
 */
export function parseVirtualTopicId(virtualTopicId: string): {
  courseId: string;
  moduleIndex: number;
  lessonIndex: number;
} | null {
  // Match pattern: courseId-moduleIndex-lessonIndex
  const match = virtualTopicId.match(/^(.+)-(\d+)-(\d+)$/);

  if (!match) {
    return null;
  }

  const [, courseId, moduleIndexStr, lessonIndexStr] = match;

  return {
    courseId,
    moduleIndex: parseInt(moduleIndexStr, 10),
    lessonIndex: parseInt(lessonIndexStr, 10)
  };
}

/**
 * Check if a topic ID is a virtual topic ID
 * @param topicId - Topic ID to check
 * @returns True if topic ID follows virtual ID pattern
 */
export function isVirtualTopicId(topicId: string): boolean {
  return parseVirtualTopicId(topicId) !== null;
}

/**
 * Generate the next virtual topic ID for navigation
 * @param currentVirtualId - Current virtual topic ID
 * @param totalModules - Total number of modules in course
 * @param moduleSizes - Array of lesson counts per module
 * @returns Next virtual topic ID or null if current is last lesson
 */
export function getNextVirtualTopicId(
  currentVirtualId: string,
  totalModules: number,
  moduleSizes: number[]
): string | null {
  const parsed = parseVirtualTopicId(currentVirtualId);
  if (!parsed) return null;

  const { courseId, moduleIndex, lessonIndex } = parsed;

  // Check if there's a next lesson in current module
  if (lessonIndex + 1 < moduleSizes[moduleIndex]) {
    return generateVirtualTopicId(courseId, moduleIndex, lessonIndex + 1);
  }

  // Check if there's a next module
  if (moduleIndex + 1 < totalModules && moduleSizes[moduleIndex + 1] > 0) {
    return generateVirtualTopicId(courseId, moduleIndex + 1, 0);
  }

  // Current lesson is the last lesson
  return null;
}

/**
 * Generate the previous virtual topic ID for navigation
 * @param currentVirtualId - Current virtual topic ID
 * @param moduleSizes - Array of lesson counts per module
 * @returns Previous virtual topic ID or null if current is first lesson
 */
export function getPreviousVirtualTopicId(
  currentVirtualId: string,
  moduleSizes: number[]
): string | null {
  const parsed = parseVirtualTopicId(currentVirtualId);
  if (!parsed) return null;

  const { courseId, moduleIndex, lessonIndex } = parsed;

  // Check if there's a previous lesson in current module
  if (lessonIndex > 0) {
    return generateVirtualTopicId(courseId, moduleIndex, lessonIndex - 1);
  }

  // Check if there's a previous module
  if (moduleIndex > 0 && moduleSizes[moduleIndex - 1] > 0) {
    const previousModuleSize = moduleSizes[moduleIndex - 1];
    return generateVirtualTopicId(courseId, moduleIndex - 1, previousModuleSize - 1);
  }

  // Current lesson is the first lesson
  return null;
}

/**
 * Get human-readable lesson position from virtual topic ID
 * @param virtualTopicId - Virtual topic ID
 * @param moduleSizes - Array of lesson counts per module
 * @returns Human-readable position (e.g., "Module 1, Lesson 2")
 */
export function getLessonPosition(virtualTopicId: string, moduleSizes: number[]): string {
  const parsed = parseVirtualTopicId(virtualTopicId);
  if (!parsed) return 'Unknown Position';

  const { moduleIndex, lessonIndex } = parsed;

  // Calculate overall lesson number (1-based)
  let lessonNumber = 1;
  for (let i = 0; i < moduleIndex; i++) {
    lessonNumber += moduleSizes[i] || 0;
  }
  lessonNumber += lessonIndex;

  return `Module ${moduleIndex + 1}, Lesson ${lessonIndex + 1} (${lessonNumber} overall)`;
}

/**
 * Extract course ID from virtual topic ID
 * @param virtualTopicId - Virtual topic ID
 * @returns Course ID or null if invalid
 */
export function extractCourseId(virtualTopicId: string): string | null {
  const parsed = parseVirtualTopicId(virtualTopicId);
  return parsed?.courseId || null;
}

/**
 * Convert database topic ID to virtual topic ID format
 * @param courseId - Course ID
 * @param moduleIndex - Module index
 * @param lessonIndex - Lesson index
 * @returns Virtual topic ID
 */
export function toVirtualTopicId(
  courseId: string,
  moduleIndex: number,
  lessonIndex: number
): string {
  return generateVirtualTopicId(courseId, moduleIndex, lessonIndex);
}

/**
 * Batch generate virtual topic IDs for a course
 * @param courseId - Course ID
 * @param moduleSizes - Array of lesson counts per module
 * @returns Array of virtual topic IDs
 */
export function generateVirtualTopicIdsForCourse(
  courseId: string,
  moduleSizes: number[]
): string[][] {
  const virtualIds: string[][] = [];

  for (let moduleIndex = 0; moduleIndex < moduleSizes.length; moduleIndex++) {
    const moduleVirtualIds: string[] = [];
    const lessonCount = moduleSizes[moduleIndex];

    for (let lessonIndex = 0; lessonIndex < lessonCount; lessonIndex++) {
      moduleVirtualIds.push(generateVirtualTopicId(courseId, moduleIndex, lessonIndex));
    }

    virtualIds.push(moduleVirtualIds);
  }

  return virtualIds;
}