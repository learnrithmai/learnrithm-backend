/**
 * Assignment Grading Service
 *
 * AI-powered grading with detailed feedback generation
 */

import prisma from "@/config/db/prisma";
import { assignmentGradeAward } from '@/services/xp/sourceAwards';
import openAIService from "@/services/openai/openaiService";
import costTracker from "@/services/openai/costTracker";
import { sendJerryGradedEmail } from "@/services/mastery/professorJerryComms";
import { recordAggregateEvidence } from "@/services/mastery/learningEvidenceService";
import { applyEvidence } from "@/services/mastery/conceptMasteryService";
import { resolveOrCreateConcept } from "@/services/concept/conceptService";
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
- Be encouraging, supportive, but also highly corrective. Your main goal is to TEACH.
- If the student provided the right answer, explicitly acknowledge it and praise them.
- Provide highly detailed, specific, and actionable feedback in "detailedFeedback". Provide a supportive summary, but clearly explain WHY the answer is correct or incorrect, referencing their exact words.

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

CRITICAL FEEDBACK REQUIREMENTS:
- ALWAYS provide a model answer or explanation in "correctAnswer" so the student knows exactly what the ideal response looks like, regardless of their score.
- For ANY mistakes, missing details, or misconceptions (even if the score is above 60), you MUST give a specific point-by-point breakdown in "whereWentWrong", explicitly correcting their statements.

Return ONLY valid JSON with no additional text:
{
  "score": <integer 0-100, be strict>,
  "accuracy": <integer 0-100, how accurately did they answer the actual question>,
  "strengths": [<list 1-3 actual strengths, or ["No significant strengths identified"] if very poor>],
  "improvements": [<list 3-5 specific improvements needed based on what they got wrong or missed>],
  "detailedFeedback": "<honest, supportive, and highly educational paragraph about their performance - explain specifically what they did right and wrong>",
  "whereWentWrong": [<list of specific mistakes made or details missed, e.g. "You stated X but the correct concept is Y", "You missed explaining Z which was part of the prompt..." - explicitly correct them>],
  "correctAnswer": "<provide a clear, complete model answer or explanation of what the ideal correct answer is>",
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
      { feature: "assignment_grading", responseFormat: "json", maxTokens: 2000, timeoutMs: 120000 }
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
        aiTokensUsed: Number(result.usage?.total_tokens ?? 0),
        gradedAt: new Date()
      } as any
    });

    // Update submission status
    await prisma.assignmentSubmission.update({
      where: { id: submissionId },
      data: {
        gradedAt: new Date(),
        status: 'graded'
      }
    });

    // Update the parent Assignment status too (so the app's list reflects completion)
    await prisma.assignment.update({
      where: { id: assignmentId },
      data: { status: 'graded' }
    }).catch(() => {/* non-critical */});

    // XP for the grade, scaled by the score — once per assignment.
    void assignmentGradeAward(assignment.userId, assignmentId, Number(gradingResult.score));

    // ── Close the learner loop: essay grade → LearningEvidence (Phase 44/46).
    // Adaptive question assignments already emit per-question evidence; this
    // brings the AI-graded (essay/course) path onto the same learner model.
    try {
      const conceptIds: string[] = (assignment as any).conceptIds?.length
        ? (assignment as any).conceptIds
        : [(
            await resolveOrCreateConcept({
              subject: assignment.courseSubject || assignment.courseName || 'General',
              topic: assignment.courseName || assignment.courseSubject || 'General',
              source: 'assignment',
            })
          ).id];
      for (const conceptId of conceptIds) {
        await recordAggregateEvidence({
          userId: assignment.userId,
          source: 'assignment',
          sourceId: `assignment-grade:${assignmentId}:${submissionId}`,
          conceptId,
          score: gradingResult.score / 100,
          weight: 3, // essay grading is richer evidence than one MCQ
          difficulty: assignment.courseDifficulty || undefined,
        });
        await applyEvidence({ userId: assignment.userId, conceptId });
      }
    } catch (loopErr) {
      logger.warn(`Learner-loop evidence write failed for ${assignmentId} (non-critical): ${loopErr instanceof Error ? loopErr.message : String(loopErr)}`);
    }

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
      // Professor Jerry email (replaces old "Peter" template)
      try {
        await sendJerryGradedEmail({
          userEmail: user.email,
          userName: user.name || user.email.split('@')[0],
          assignmentTitle: assignment.title,
          topic: assignment.courseName || assignment.courseSubject || 'this topic',
          score: gradingResult.score,
          correctCount: Math.round((gradingResult.score / 100) * 10),
          totalCount: 10
        });
      } catch (emailErr) {
        logger.error(`Failed to send Jerry graded email for ${assignmentId}:`, emailErr);
      }

      // Graded push with the real score and the number of improvement tips.
      try {
        const { notifyAssignmentGraded } = await import('@/services/notifications/studyPushes.js');
        await notifyAssignmentGraded({
          assignmentId,
          scoreText: `${gradingResult.score}%`,
          tips: (gradingResult.improvements ?? []).filter((t) => typeof t === 'string' && t.trim()).length,
          perfect: gradingResult.score >= 100,
          target: '100%',
        });
      } catch (pushErr) {
        logger.error(`Failed to send graded push for ${assignmentId}:`, pushErr);
      }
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
