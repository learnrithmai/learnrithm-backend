/**
 * Exam Bank Controller
 *
 * HTTP layer over services/examBank/bankService.ts:
 *  - GET  /api/v2/exams                — active exam catalog (public)
 *  - POST /api/v2/quiz/generate-from-bank — quiz from real past-exam questions (auth)
 *
 * Responses follow the repo envelope: { success: true, data } /
 * { success: false, message }.
 */

import { Request, Response } from "express";
import {
  ExamBankNotFoundError,
  generateBankQuiz,
  getExamCatalog,
} from "@/services/examBank/bankService";
import { recordEvent } from "@/services/activityService";
import { ActivityEventType } from "@/notifications/constants";
import { notifyTelegramActivity } from "@/services/telegramActivityNotifier";
import logger from "@/utils/chalkLogger";

interface GenerateFromBankBody {
  examSlug?: unknown;
  subjectId?: unknown;
  year?: unknown;
  questionCount?: unknown;
  shuffle?: unknown;
}

/**
 * GET /api/v2/exams — public exam catalog
 */
export const getExams = async (req: Request, res: Response) => {
  try {
    const catalog = await getExamCatalog();
    return res.status(200).json({ success: true, data: catalog });
  } catch (error) {
    logger.error("[ExamBank] catalog error:", error as string);
    return res.status(500).json({
      success: false,
      message: "Failed to load exam catalog",
      details: error instanceof Error ? error.message : error,
    });
  }
};

/**
 * POST /api/v2/quiz/generate-from-bank — build a quiz from ingested questions
 */
export const generateFromBank = async (req: Request, res: Response) => {
  try {
    const body = (req.body ?? {}) as GenerateFromBankBody;

    const examSlug =
      typeof body.examSlug === "string" ? body.examSlug.trim() : "";
    if (!examSlug) {
      return res.status(400).json({
        success: false,
        message: "examSlug is required",
      });
    }

    const subjectId =
      typeof body.subjectId === "string" && body.subjectId.trim()
        ? body.subjectId.trim()
        : undefined;
    const year =
      typeof body.year === "string" && body.year.trim()
        ? body.year.trim()
        : undefined;

    let questionCount: number | undefined;
    if (body.questionCount !== undefined && body.questionCount !== null) {
      const raw = Number(body.questionCount);
      if (!Number.isInteger(raw) || raw <= 0) {
        return res.status(400).json({
          success: false,
          message: "questionCount must be a positive integer",
        });
      }
      questionCount = raw;
    }

    const shuffle =
      typeof body.shuffle === "boolean" ? body.shuffle : undefined;

    const quiz = await generateBankQuiz({
      examSlug,
      subjectId,
      year,
      questionCount,
      shuffle,
    });

    // Bank quizzes previously emitted NO activity signal — they were invisible
    // to analytics (and the founder Telegram alerts) until submission. Record
    // QUIZ_CREATED here so creation counts cover AI + bank quizzes alike.
    const user = req.user as { id?: string } | undefined;
    if (user?.id) {
      const title = [
        quiz?.topic ?? examSlug,
        year,
        subjectId,
        "(exam bank)",
      ].filter(Boolean).join(" · ");
      void recordEvent({
        userId: user.id,
        eventType: ActivityEventType.QUIZ_CREATED,
        entityType: "quiz",
        entityId: examSlug,
        metadata: { title, source: "exam_bank" },
      }).catch(() => {});
      notifyTelegramActivity("quiz_created", user.id, title).catch(() => {});
    }

    return res.status(200).json({
      success: true,
      data: {
        ...quiz,
        meta: { examSlug, subjectId: subjectId ?? null, year: year ?? null },
      },
    });
  } catch (error) {
    if (error instanceof ExamBankNotFoundError) {
      return res
        .status(404)
        .json({ success: false, message: error.message });
    }
    logger.error("[ExamBank] generate-from-bank error:", error as string);
    return res.status(500).json({
      success: false,
      message: "Bank quiz generation failed",
      details: error instanceof Error ? error.message : error,
    });
  }
};
