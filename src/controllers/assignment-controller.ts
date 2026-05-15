/**
 * Assignment Controller
 *
 * Handles all assignment-related endpoints
 */

import { Request, Response } from "express";
import { z } from "zod";
import prisma from "@/config/db/prisma";
import { gradeAssignment } from "@/services/assignment/assignmentGradingService";
import logger from "@/utils/chalkLogger";

// Zod Schemas
const SubmitAssignmentSchema = z.object({
  assignmentId: z.string().min(1),
  submissionType: z.enum(["text", "file"]),
  textContent: z.string().optional(),
  fileUrl: z.string().optional(),
  fileName: z.string().optional(),
  fileSize: z.number().optional(),
}).refine((data) => {
  // Validate that textContent is provided for text submissions
  if (data.submissionType === "text" && !data.textContent?.trim()) {
    return false;
  }
  // Validate that fileUrl is provided for file submissions
  if (data.submissionType === "file" && !data.fileUrl?.trim()) {
    return false;
  }
  return true;
}, {
  message: "textContent is required for text submissions, or fileUrl is required for file submissions",
});

const GetAssignmentSchema = z.object({
  assignmentId: z.string().min(1),
});

/**
 * GET /assignments - List user's assignments
 */
export const listAssignments = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string; name?: string };

  const assignments = await prisma.assignment.findMany({
    where: { userId: user.id },
    orderBy: { dueDate: 'desc' },
    include: {
      submission: {
        include: {
          grade: true
        }
      } as any
    } as any
  });

  res.json({ success: true, assignments });
};

/**
 * GET /assignments/:id - Get single assignment
 */
export const getAssignment = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string };
  const { id } = req.params;

  const assignment = await prisma.assignment.findUnique({
    where: { id },
    include: {
      submission: {
        include: {
          grade: true
        }
      } as any
    } as any
  });

  if (!assignment) {
    res.status(404).json({ success: false, message: "Assignment not found" });
    return;
  }

  if (assignment.userId !== user.id) {
    res.status(403).json({ success: false, message: "Unauthorized" });
    return;
  }

  res.json({ success: true, assignment });
};

/**
 * POST /assignments/:id/submit - Submit assignment
 */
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
        status: isLate ? 'late' : 'submitted'
      }
    });

    // Trigger AI grading (fire-and-forget)
    gradeAssignment({
      assignmentId: id,
      submissionId: submission.id,
      assignment,
      submission
    }).catch(error => {
      logger.error(`Failed to grade assignment ${id}:`, error);
    });

    res.json({
      success: true,
      message: "Assignment submitted successfully! You'll receive an email with your grade soon.",
      submissionId: submission.id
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

  const assignment = await prisma.assignment.findUnique({
    where: { id },
    include: {
      submission: {
        include: {
          grade: true
        }
      } as any
    } as any
  });

  if (!assignment) {
    res.status(404).json({ success: false, message: "Assignment not found" });
    return;
  }

  if (assignment.userId !== user.id) {
    res.status(403).json({ success: false, message: "Unauthorized" });
    return;
  }

  const assignmentWithSubmission = assignment as any;

  if (!assignmentWithSubmission.submission || !assignmentWithSubmission.submission.grade) {
    res.status(400).json({ success: false, message: "Assignment not graded yet" });
    return;
  }

  res.json({
    success: true,
    assignment: assignmentWithSubmission,
    submission: assignmentWithSubmission.submission,
    grade: assignmentWithSubmission.submission.grade
  });
};
