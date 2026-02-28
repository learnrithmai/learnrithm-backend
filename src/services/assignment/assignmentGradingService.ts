/**
 * Assignment Grading Service
 *
 * AI-powered grading with detailed feedback generation
 */

import prisma from "@/config/db/prisma";
import openAIService from "@/services/openai/openaiService";
import costTracker from "@/services/openai/costTracker";
import { sendGradedEmail } from "@/utils/assignmentEmailUtils";
import logger from "@/utils/chalkLogger";

interface GradeAssignmentParams {
  assignmentId: string;
  submissionId: string;
  assignment: any;
  submission: any;
}

interface GradingResult {
  score: number;
  accuracy: number;
  strengths: string[];
  improvements: string[];
  detailedFeedback: string;
  whereWentWrong: string[];
  correctAnswer: string;
  aiSuggestions: string[];
  recommendedResources: Array<{
    title: string;
    description: string;
    url: string;
  }>;
}

/**
 * Grade assignment submission using AI
 */
export const gradeAssignment = async (params: GradeAssignmentParams): Promise<void> => {
  const { assignmentId, submissionId, assignment, submission } = params;

  logger.info(`Grading assignment ${assignmentId} for user ${submission.userEmail}`);

  // Mark as grading
  await prisma.assignmentSubmission.update({
    where: { id: submissionId },
    data: { status: 'grading' }
  });

  const startTime = Date.now();

  try {
    const submissionContent = submission.textContent || `[File submitted: ${submission.fileName}]`;

    const prompt = `You are an expert, encouraging AI Teacher. Grade the following student submission against the assignment requirements.

IMPORTANT GRADING RULES:
- Read the student's answer carefully. If they answered the core question correctly, give them a high score (80-100), even if it's brief.
- Only give very low scores (0-30) if the answer is completely wrong, gibberish, or irrelevant to the question.
- If the answer is partially correct or shows good effort but misses some details, give a fair score (50-75).
- Be encouraging and supportive in your feedback.
- If the student provided the right answer, explicitly acknowledge it and praise them. Do not say they missed the point if they got the main idea.
- Provide highly detailed, specific, and actionable feedback in "detailedFeedback". Explain WHY the answer is correct or incorrect, referencing their exact words.

Assignment Title: ${assignment.title}
Course: ${assignment.courseName}
Subject: ${assignment.courseSubject}
Difficulty: ${assignment.courseDifficulty}

Assignment Instructions (this is what the student was asked to do):
${assignment.instructions}

Student's Submitted Answer:
${submissionContent}

Evaluate strictly:
1. Does the student's answer actually address what was asked in the instructions?
2. Are the facts, concepts, or code correct?
3. Is the response complete or does it miss major parts of the question?
4. Is there any sign the student put genuine effort into this?

For failed or poor submissions (score below 60), you MUST:
- Provide the correct answer or a model answer in "correctAnswer"
- Give a specific point-by-point breakdown of exactly what was wrong in "whereWentWrong"

Return ONLY valid JSON with no additional text:
{
  "score": <integer 0-100, be strict>,
  "accuracy": <integer 0-100, how accurately did they answer the actual question>,
  "strengths": [<list 1-3 actual strengths, or ["No significant strengths identified"] if very poor>],
  "improvements": [<list 3-5 specific improvements needed based on what they got wrong>],
  "detailedFeedback": "<honest paragraph about their performance - mention if the answer was wrong, irrelevant, or incomplete>",
  "whereWentWrong": [<list of specific mistakes made, e.g. "You stated X but the correct answer is Y", "This concept was misunderstood: ..." - be very specific>],
  "correctAnswer": "<provide a clear, complete model answer or explanation of what the correct answer should have been>",
  "aiSuggestions": [<list 2-3 concrete study suggestions based on gaps identified>],
  "recommendedResources": [
    {
      "title": "<relevant resource title>",
      "description": "<why this is relevant to their gaps>",
      "url": "https://relevant-url.com"
    }
  ]
}`;

    const result = await openAIService.chatCompletion(
      [
        {
          role: "system",
          content: "You are an expert, encouraging educational AI Teacher. Your job is to fairly evaluate student submissions against assignment requirements. Recognize correct answers even if brief, and avoid being overly harsh. Always provide highly detailed, constructive, and personalized feedback. Always return valid JSON only."
        },
        { role: "user", content: prompt }
      ],
      { responseFormat: "json", maxTokens: 4096 }
    );

    const gradingResult: GradingResult = JSON.parse(result.content);

    const durationMs = Date.now() - startTime;

    // Create grade record
    await prisma.assignmentGrade.create({
      data: {
        assignmentId,
        submissionId,
        score: gradingResult.score,
        maxScore: 100,
        accuracy: gradingResult.accuracy || gradingResult.score,
        strengths: gradingResult.strengths,
        improvements: gradingResult.improvements,
        detailedFeedback: gradingResult.detailedFeedback,
        aiSuggestions: gradingResult.aiSuggestions,
        whereWentWrong: gradingResult.whereWentWrong || [],
        correctAnswer: gradingResult.correctAnswer || null,
        recommendedResources: gradingResult.recommendedResources,
        gradedUsing: result.model,
        gradingDuration: durationMs,
        aiTokensUsed: result.usage?.total_tokens
      }
    });

    // Update submission status
    await prisma.assignmentSubmission.update({
      where: { id: submissionId },
      data: {
        gradedAt: new Date(),
        status: 'graded'
      }
    });

    // Track AI usage
    if (result.usage) {
      await costTracker.track({
        userId: assignment.userId,
        endpoint: "assignment_grading",
        model: result.model,
        usage: result.usage,
        durationMs: durationMs,
        success: true
      });
    }

    // Send email notification
    const user = await prisma.user.findUnique({
      where: { id: assignment.userId },
      select: { name: true, email: true }
    });

    if (user) {
      await sendGradedEmail({
        userEmail: user.email,
        userName: user.name || user.email.split('@')[0],
        assignmentTitle: assignment.title,
        score: gradingResult.score,
        resultsUrl: `${process.env.CLIENT_URL}/dashboard/assignments/${assignmentId}/results`,
        strengths: gradingResult.strengths,
        improvements: gradingResult.improvements,
        detailedFeedback: gradingResult.detailedFeedback,
        whereWentWrong: gradingResult.whereWentWrong,
        correctAnswer: gradingResult.correctAnswer
      });
    }

    logger.info(`Assignment ${assignmentId} graded successfully - Score: ${gradingResult.score}`);

  } catch (error) {
    logger.error(`Failed to grade assignment ${assignmentId}:`, error as any);

    // Track failed usage
    await costTracker.track({
      userId: assignment.userId,
      endpoint: "assignment_grading",
      model: "gpt-4o-mini",
      success: false,
      errorMessage: error instanceof Error ? error.message : String(error)
    });

    // Update status to submitted (allow retry)
    await prisma.assignmentSubmission.update({
      where: { id: submissionId },
      data: { status: 'submitted' }
    });

    throw error;
  }
};
