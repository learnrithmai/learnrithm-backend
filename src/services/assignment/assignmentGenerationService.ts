/**
 * Assignment Generation Service
 *
 * Generates AI-based assignments from completed courses.
 * Creates assignments with 7-day due dates.
 */

import prisma from "@/config/db/prisma";
import openAIService from "@/services/openai/openaiService";
import costTracker from "@/services/openai/costTracker";
import logger from "@/utils/chalkLogger";
import { addDays } from "date-fns";

interface GenerateAssignmentParams {
  userId: string;
  userEmail: string;
  courseId: string;
  courseName: string;
  courseSubject: string;
  courseContent: string;
  courseDifficulty?: string;
  subtopicName?: string;
}

interface GeneratedAssignment {
  title: string;
  description: string;
  instructions: string;
  submissionType: "text" | "file" | "mixed";
  maxWords?: number;
  subtopicName?: string;
}

/**
 * Generate an assignment from completed course
 */
export const generateAssignment = async (params: GenerateAssignmentParams): Promise<GeneratedAssignment> => {
  const { userId, userEmail, courseId, courseName, courseSubject, courseContent, courseDifficulty, subtopicName } = params;

  const targetDescription = subtopicName
    ? `the subtopic "${subtopicName}" within the course "${courseName}"`
    : `the following course: ${courseName}`;

  logger.info(`Generating assignment for ${targetDescription} (user: ${userEmail})`);

  const prompt = `Generate a high-quality, practical assignment for a student who just completed a specific part of a course.

CRITICAL INSTRUCTIONS:
1. FOCUS: The assignment MUST be based ONLY on the "${subtopicName || 'provided'}" content. Ignore general course topics that are not mentioned in the specific content provided below.
2. TITLE: The title MUST include the subtopic name. Format: "${subtopicName}: [Creative Assignment Title]"
3. RELEVANCE: Ensure the tasks directly test the specific theories/rules mentioned in the content (e.g., if it's about Derivative Rules, ask about the Power Rule, Product Rule, etc.)

Course Context: ${courseName}
Subtopic Name: ${subtopicName || "N/A"}
Subject Area: ${courseSubject}
Difficulty: ${courseDifficulty || 'Intermediate'}

--- SPECIFIC LEARNING CONTENT (GENERATE FROM THIS): ---
${courseContent || 'N/A'}
--- END OF CONTENT ---

Requirements:
- Create a meaningful assignment that tests deep understanding of specifically "${subtopicName || 'these concepts'}".
- Should take approximately 30-60 minutes to complete.
- Provide clear, actionable, step-by-step instructions.
- Word limit for student submission: 300-500 words.

Return valid JSON format:
{
  "title": "${subtopicName ? `${subtopicName}: ` : ""}Assignment Title",
  "description": "Brief 2-3 sentence description",
  "instructions": "Step-by-step instructions (5-7 steps)",
  "submissionType": "text",
  "maxWords": 500
}`;

  try {
    const result = await openAIService.chatCompletion(
      [
        {
          role: "system",
          content: "You are an expert curriculum designer creating practical, engaging assignments."
        },
        { role: "user", content: prompt }
      ],
      { feature: "assignment_generation", responseFormat: "json", maxTokens: 2000, timeoutMs: 120000 }
    );

    const generated = JSON.parse(result.content) as GeneratedAssignment;

    // Force subtopic name into title if missing or doesn't start with it
    if (subtopicName && !generated.title.toLowerCase().includes(subtopicName.toLowerCase())) {
      generated.title = `${subtopicName}: ${generated.title}`;
    }

    // Track AI usage
    if (result.usage) {
      await costTracker.track({
        userId,
        endpoint: "assignment_generation",
        model: result.model,
        usage: result.usage,
        success: true
      });
    }

    logger.info(`Assignment generated successfully for course: ${courseName}`);
    return generated;
  } catch (error) {
    logger.error(`Failed to generate assignment for course ${courseName}:`, error as any);

    // Track failed usage
    await costTracker.track({
      userId,
      endpoint: "assignment_generation",
      model: "gpt-4o-mini",
      success: false,
      errorMessage: error instanceof Error ? error.message : String(error)
    });

    throw error;
  }
};

/**
 * Create assignment record in database
 */
export const createAssignment = async (
  params: GenerateAssignmentParams & { generated: GeneratedAssignment }
) => {
  const { userId, userEmail, courseId, courseName, courseSubject, courseDifficulty, subtopicName, generated } = params;

  const dueDate = addDays(new Date(), 7);

  const assignment = await prisma.assignment.create({
    data: {
      userId,
      userEmail,
      courseId,
      courseName: courseName || '',
      courseSubject: courseSubject || '',
      courseDifficulty: courseDifficulty || '',
      subtopicName: subtopicName || null,
      title: generated.title,
      description: generated.description,
      instructions: Array.isArray(generated.instructions) ? generated.instructions.join("\n") : (generated.instructions || ""),
      submissionType: generated.submissionType || "text",
      maxWords: Number(generated.maxWords) || 500,
      dueDate,
      status: "pending",
      generatedUsing: "gpt-4o-mini",
      createdAt: new Date(),
      emailSentAt: new Date(),
      idempotencyKey: `subtopic:${courseId}:${userId}:${subtopicName || "general"}`,
    } as any
  });

  // Real-data "new assignment" push (quiet hours defer it to the study-push tick).
  void import('@/services/notifications/studyPushes.js')
    .then((m) => m.notifyNewAssignment(assignment.id))
    .catch(() => { /* push never blocks creation */ });
  logger.info(`Assignment created: ${assignment.id} for course: ${courseName}`);
  return assignment;
};
