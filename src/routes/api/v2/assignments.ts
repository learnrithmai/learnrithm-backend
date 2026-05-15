/**
 * Assignment Routes
 *
 * RESTful API for assignment management
 */

import { Router } from "express";
import {
  listAssignments,
  getAssignment,
  submitAssignment,
  getAssignmentResults
} from "@/controllers/assignment-controller";
import prisma from "@/config/db/prisma";

const router = Router();

// All routes require authentication (middleware already applied at route level)

// List user's assignments
router.get("/", listAssignments);

// Get single assignment
router.get("/:id", getAssignment);

// Submit assignment
router.post("/:id/submit", submitAssignment);

// Get assignment results
router.get("/:id/results", getAssignmentResults);

// Debug endpoint (development only)
router.get("/debug/submissions", async (req, res) => {
  const { user } = req as any;
  if (!user) {
    return res.status(401).json({ success: false, message: "Unauthorized" });
  }

  try {
    const submissions = await prisma.assignmentSubmission.findMany({
      where: { userId: user.id },
      include: {
        grade: true
      } as any,
      orderBy: { submittedAt: 'desc' as any }
    } as any);

    const assignments = await prisma.assignment.findMany({
      where: { userId: user.id },
      include: {
        submission: {
          include: { grade: true }
        } as any,
        grade: true
      } as any,
      orderBy: { dueDate: 'desc' as any }
    } as any);

    res.json({
      success: true,
      debug: {
        userEmail: user.email,
        totalAssignments: assignments.length,
        totalSubmissions: submissions.length,
        assignments: assignments.map(a => ({
          id: a.id,
          title: a.title,
          status: a.status,
          hasSubmission: !!a.submission,
          submissionId: a.submission?.id,
          submissionStatus: a.submission?.status,
          gradeScore: a.submission?.grade?.score
        })),
        submissions: submissions.map(s => ({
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
});

export default router;