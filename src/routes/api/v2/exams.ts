/**
 * Exam Bank Routes
 *
 * Public catalog of ingested past-exam question banks:
 *  GET /exams — active exams with subjects, years and question counts
 *               (drives the exam picker in web + expo; replaces static exam-data.ts)
 *
 * Quiz generation from the bank lives under /quiz/generate-from-bank
 * (see quiz.ts — it requires auth).
 */
import { Router } from "express";
import { asyncWrapper } from "@/middleware/asyncWrapper";
import { getExams } from "@/controllers/examBankController";

const router = Router();

/**
 * @swagger
 * /exams:
 *   get:
 *     summary: Exam bank catalog
 *     tags: [Exams]
 *     description: >
 *       Active exam question banks with subjects, covered years and question
 *       counts. Public — used by the exam picker before signup.
 *     responses:
 *       200:
 *         description: Catalog sorted by exam name
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       slug:
 *                         type: string
 *                       name:
 *                         type: string
 *                       category:
 *                         type: string
 *                       region:
 *                         type: string
 *                         nullable: true
 *                       subjects:
 *                         type: array
 *                         items:
 *                           type: object
 *                           properties:
 *                             id:
 *                               type: string
 *                             name:
 *                               type: string
 *                       years:
 *                         type: array
 *                         items:
 *                           type: string
 *                       questionCount:
 *                         type: integer
 *       500:
 *         description: Catalog load failed
 */
router.get("/", asyncWrapper(getExams));

export default router;
