/**
 * Assignment Routes
 *
 * RESTful API for assignment management
 */

import { Router, Request, Response } from "express";
import {
  listAssignments,
  getAssignment,
  getAssignmentQuestions,
  submitAssignment,
  getAssignmentResults
} from "@/controllers/assignment-controller";
import prisma from "@/config/db/prisma";

const router = Router();

// All routes require authentication (middleware already applied at route level)

// List user's assignments
router.get("/", listAssignments as any);

// Get single assignment
router.get("/:id", getAssignment as any);

// Get an assignment's questions (question-based assignments)
router.get("/:id/questions", getAssignmentQuestions as any);

// Submit assignment
router.post("/:id/submit", submitAssignment as any);

// Get assignment results
router.get("/:id/results", (async (req: Request, res: Response) => {
  await getAssignmentResults(req, res);
}) as any);

// Debug endpoint (development only)
router.get("/debug/submissions", (async (req: Request, res: Response) => {
  const { user } = req as any;
  if (!user) {
    return res.status(401).json({ success: false, message: "Unauthorized" });
  }

  try {
    // Get submissions and their grades
    const submissions = await prisma.assignmentSubmission.findMany({
      where: { userId: user.id },
      orderBy: { submittedAt: 'desc' as any }
    } as any);

    // Get grades for submissions
    const submissionIds = submissions.map(s => s.id);
    const grades = submissionIds.length > 0
      ? await prisma.assignmentGrade.findMany({
        where: { submissionId: { in: submissionIds } },
      } as any)
      : [];

    // Map grades to submissions
    const submissionsWithGrades = submissions.map(submission => ({
      ...submission,
      grade: grades.find(g => g.submissionId === submission.id) || null
    }));

    // Get assignments
    const assignments = await prisma.assignment.findMany({
      where: { userId: user.id },
      orderBy: { dueDate: 'desc' as any }
    } as any);

    // Map submissions to assignments
    const assignmentsWithRelations = assignments.map(assignment => {
      const submission = submissionsWithGrades.find(s => s.assignmentId === assignment.id);
      return {
        id: assignment.id,
        title: assignment.title,
        status: assignment.status,
        hasSubmission: !!submission,
        submissionId: submission?.id,
        submissionStatus: submission?.status,
        gradeScore: submission?.grade?.score
      };
    });

    res.json({
      success: true,
      debug: {
        userEmail: user.email,
        totalAssignments: assignments.length,
        totalSubmissions: submissions.length,
        assignments: assignmentsWithRelations,
        submissions: submissionsWithGrades.map(s => ({
          id: s.id,
          assignmentId: s.assignmentId,
          status: s.status,
          textLength: s.textContent?.length || 0,
          hasGrade: !!s.grade,
          gradeScore: s.grade?.score
        }))
      }
    });
  } catch (error) {
    console.error("Debug endpoint error:", error);
    res.status(500).json({ success: false, error: String(error) });
  }
}) as any);

export default router;