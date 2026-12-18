/**
 * Assignment Controller
 *
 * Handles all assignment-related endpoints
 */

import { Request, Response } from "express";
import { assignmentSubmitAward } from "@/services/xp/sourceAwards";
import { z } from "zod";
import prisma from "@/config/db/prisma";
import { gradeAssignment } from "@/services/assignment/assignmentGradingService";
import { gradeQuestionAssignment } from "@/services/assignment/questionGradingService";
import logger from "@/utils/chalkLogger";

// Zod Schemas
const SubmitAssignmentSchema = z.object({
  assignmentId: z.string().min(1),
  submissionType: z.enum(["text", "file"]),
  textContent: z.string().optional(),
  fileUrl: z.string().optional(),
  fileName: z.string().optional(),
  fileSize: z.number().optional(),
  answers: z.array(z.object({ questionId: z.string(), answer: z.string() })).optional(),
}).refine((data) => {
  // file submissions need a fileUrl
  if (data.submissionType === "file" && !data.fileUrl?.trim()) {
    return false;
  }
  // text submissions need textContent OR per-question answers (question-based assignments)
  if (data.submissionType === "text" && !data.textContent?.trim() && !(data.answers && data.answers.length > 0)) {
    return false;
  }
  return true;
}, {
  message: "textContent (or answers) is required for text submissions; fileUrl is required for file submissions",
});

const GetAssignmentSchema = z.object({
  assignmentId: z.string().min(1),
});

/**
 * GET /assignments - List user's assignments
 */
export const listAssignments = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string; name?: string };

  try {
    const assignments = await prisma.assignment.findMany({
      where: { userId: user.id },
      orderBy: { dueDate: 'desc' },
    });

    // Manually fetch submissions and grades since schema lacks relationships
    const assignmentIds = assignments.map(a => a.id);
    const submissions = assignmentIds.length > 0
      ? await prisma.assignmentSubmission.findMany({
        where: { assignmentId: { in: assignmentIds } },
      } as any)
      : [];

    const gradeIds = submissions.map(s => s.id).filter(Boolean);
    const grades = gradeIds.length > 0
      ? await prisma.assignmentGrade.findMany({
        where: { submissionId: { in: gradeIds } },
      } as any)
      : [];

    // Map submissions and grades to assignments
    const assignmentsWithRelations = assignments.map(assignment => {
      const submission = submissions.find(s => s.assignmentId === assignment.id);
      const grade = submission ? grades.find(g => g.submissionId === submission.id) : null;

      return {
        ...assignment,
        submission: submission ? {
          ...submission,
          grade
        } : null,
        grade
      };
    });

    res.json({ success: true, assignments: assignmentsWithRelations });
  } catch (error) {
    console.error('Error in listAssignments:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to load assignments',
      error: error instanceof Error ? error.message : String(error)
    });
  }
};

/**
 * GET /assignments/:id - Get single assignment
 */
export const getAssignment = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string };
  const { id } = req.params;

  try {
    const assignment = await prisma.assignment.findUnique({
      where: { id },
    });

    if (!assignment) {
      res.status(404).json({ success: false, message: "Assignment not found" });
      return;
    }

    if (assignment.userId !== user.id) {
      res.status(403).json({ success: false, message: "Unauthorized" });
      return;
    }

    // Manually fetch submission and grade
    const submission = await prisma.assignmentSubmission.findUnique({
      where: { assignmentId: id }
    } as any);

    let grade = null;
    if (submission) {
      grade = await prisma.assignmentGrade.findUnique({
        where: { submissionId: submission.id }
      } as any);
    }

    const assignmentWithRelations = {
      ...assignment,
      // Normalize absent/null readingPassages (older assignments) to [] so clients
      // can rely on the field's shape.
      readingPassages: Array.isArray(assignment.readingPassages) ? assignment.readingPassages : [],
      submission: submission ? {
        ...submission,
        grade
      } : null,
      grade
    };

    res.json({ success: true, assignment: assignmentWithRelations });
  } catch (error) {
    console.error('Error in getAssignment:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to load assignment',
      error: error instanceof Error ? error.message : String(error)
    });
  }
};

/**
 * POST /assignments/:id/submit - Submit assignment
 */
/**
 * GET /assignments/:id/questions - Fetch an assignment's questions (question-based assignments).
 */
export const getAssignmentQuestions = async (req: Request, res: Response) => {
  const user = req.user as { id: string };
  const { id } = req.params;
  try {
    const assignment = await prisma.assignment.findUnique({ where: { id } });
    if (!assignment) { res.status(404).json({ success: false, message: "Assignment not found" }); return; }
    if (assignment.userId !== user.id) { res.status(403).json({ success: false, message: "Unauthorized" }); return; }
    const rows = await prisma.assignmentQuestion.findMany({
      where: { assignmentId: id },
      orderBy: { order: "asc" },
    } as any);
    // Strip the answer key so clients can't read correct answers (anti-cheat).
    const questions = rows.map((q: any) => {
      const { correctAnswer, acceptableAnswers, ...rest } = q;
      return rest;
    });
    // Reading passages the questions refer to (adaptive engine). Rendered above
    // the questions by clients; [] for assignments without passage-based questions.
    const readingPassages = Array.isArray(assignment.readingPassages) ? assignment.readingPassages : [];
    res.json({ success: true, questions, readingPassages });
  } catch (error) {
    logger.error("Assignment", `Error in getAssignmentQuestions: ${error}`);
    res.status(500).json({ success: false, message: "Internal server error" });
  }
};

export const submitAssignment = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string; name?: string };
  const { id } = req.params;

  console.log("DEBUG: Submit Assignment Headers:", req.headers);
  console.log("DEBUG: Submit Assignment Body:", req.body);
  console.log("DEBUG: Assignment ID from params:", id);

  try {
    // Ensure assignmentId is set for validation if missing from body
    if (req.body && !req.body.assignmentId) {
      console.log("DEBUG: Adding assignmentId to body:", id);
      req.body.assignmentId = id;
    }

    // Ensure submissionType is set for robustness (default to 'text' if not specified)
    if (req.body && !req.body.submissionType) {
      logger.warning("Assignment", `submissionType missing in body for assignment ${id}, defaulting to text`);
      req.body.submissionType = req.body.textContent ? 'text' : (req.body.fileUrl ? 'file' : 'text');
    }

    console.log("DEBUG: Attempting to parse with schema");
    console.log("DEBUG: Body for validation:", JSON.stringify(req.body));
    const data = SubmitAssignmentSchema.parse(req.body);
    console.log("DEBUG: Schema validation passed:", JSON.stringify(data));

    // Verify assignment exists and belongs to user
    const assignment = await prisma.assignment.findUnique({
      where: { id }
    });

    if (!assignment) {
      res.status(404).json({ success: false, message: "Assignment not found" });
      return;
    }

    if (assignment.userId !== user.id) {
      res.status(403).json({ success: false, message: "Unauthorized" });
      return;
    }

    // Check if already submitted
    const existingSubmission = await prisma.assignmentSubmission.findUnique({
      where: { assignmentId: id }
    });

    if (existingSubmission) {
      console.log("DEBUG: Existing submission found:", existingSubmission.id, "Status:", existingSubmission.status);
      res.status(400).json({
        success: false,
        message: "Assignment already submitted",
        submissionId: existingSubmission.id,
        submissionStatus: existingSubmission.status,
        submittedAt: existingSubmission.submittedAt
      });
      return;
    }

    // Check if past due date
    const isLate = new Date() > assignment.dueDate;

    // Create submission
    const submission = await prisma.assignmentSubmission.create({
      data: {
        assignmentId: id,
        userId: user.id,
        userEmail: user.email,
        submissionType: data.submissionType,
        textContent: data.textContent,
        fileUrl: data.fileUrl,
        fileName: data.fileName,
        fileSize: data.fileSize,
        answers: data.answers as any,
        status: isLate ? 'late' : 'submitted',
        submittedAt: new Date(),
        gradedAt: new Date()
      } as any
    });

    // Grade: deterministic for question-based assignments (objective), AI for essay.
    const aQuestions = await prisma.assignmentQuestion.findMany({
      where: { assignmentId: id },
      orderBy: { order: 'asc' },
    } as any);
    if (aQuestions.length > 0 && Array.isArray(data.answers) && data.answers.length > 0) {
      gradeQuestionAssignment({
        assignmentId: id,
        submissionId: submission.id,
        assignment,
        questions: aQuestions,
        answers: data.answers,
        assignmentTitle: assignment.title,
        userEmail: user.email,
        userName: user.name,
        topic: assignment.courseName || assignment.courseSubject || "this topic",
      }).catch(error => {
        logger.error(`Failed to grade (question) assignment ${id}:`, error);
      });
    } else {
      gradeAssignment({
        assignmentId: id,
        submissionId: submission.id,
        assignment,
        submission
      }).catch(error => {
        logger.error(`Failed to grade assignment ${id}:`, error);
      });
    }

    // XP for handing it in — once per assignment (grading pays separately).
    const award = await assignmentSubmitAward(user.id, id, isLate);

    res.json({
      success: true,
      message: "Assignment submitted successfully! You'll receive an email with your grade soon.",
      submissionId: submission.id,
      award: award?.awarded ? award : null
    });
  } catch (error) {
    console.log("DEBUG: Error caught:", error);
    if (error instanceof z.ZodError) {
      console.log("DEBUG: Zod validation error:", JSON.stringify(error.errors));
      logger.error("Assignment", `Validation failed for assignment ${id}: ${JSON.stringify(error.errors)}`);

      // Provide more specific error messages
      const firstError = error.errors[0];
      let errorMessage = "Validation error";

      if (firstError) {
        if (firstError.code === "invalid_enum_value") {
          errorMessage = `Invalid submission type. Must be 'text' or 'file'.`;
        } else if (firstError.code === "too_small") {
          errorMessage = `${firstError.path.join('.')} is required and cannot be empty.`;
        } else {
          errorMessage = `${firstError.message}`;
        }
      }

      res.status(400).json({ success: false, message: errorMessage, errors: error.errors });
      return;
    }
    console.log("DEBUG: Non-Zod error:", error);
    logger.error("Assignment", `Error in submitAssignment: ${error}`);
    res.status(500).json({ success: false, message: "Internal server error" });
  }
};

/**
 * GET /assignments/:id/results - Get assignment results
 */
export const getAssignmentResults = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string };
  const { id } = req.params;

  try {
    const assignment = await prisma.assignment.findUnique({
      where: { id },
    });

    if (!assignment) {
      res.status(404).json({ success: false, message: "Assignment not found" });
      return;
    }

    if (assignment.userId !== user.id) {
      res.status(403).json({ success: false, message: "Unauthorized" });
      return;
    }

    // Manually fetch submission and grade
    const submission = await prisma.assignmentSubmission.findUnique({
      where: { assignmentId: id }
    } as any);

    if (!submission) {
      res.status(400).json({ success: false, message: "Assignment not submitted yet" });
      return;
    }

    const grade = await prisma.assignmentGrade.findUnique({
      where: { submissionId: submission.id }
    } as any);

    if (!grade) {
      res.status(400).json({ success: false, message: "Assignment not graded yet" });
      return;
    }

    const assignmentWithRelations = {
      ...assignment,
      submission: {
        ...submission,
        grade
      },
      grade
    };

    res.json({
      success: true,
      assignment: assignmentWithRelations,
      submission: {
        ...submission,
        grade
      },
      grade
    });
  } catch (error) {
    console.error('Error in getAssignmentResults:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to load assignment results',
      error: error instanceof Error ? error.message : String(error)
    });
  }
};
