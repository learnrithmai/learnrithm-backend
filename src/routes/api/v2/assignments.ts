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

export default router;
