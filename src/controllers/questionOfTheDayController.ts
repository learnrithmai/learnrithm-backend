/**
 * Question of the day endpoints (see services/quiz/questionOfTheDay.ts).
 *
 *  GET  /api/v2/quiz/question-of-the-day
 *       → { id, question, options[4], topic, answered, ...(result once answered) }
 *       → 404 { code: "NO_QUESTION" } when there is nothing real to ask yet
 *  POST /api/v2/quiz/question-of-the-day/answer  { id, answerIndex }
 *       → { correct, correctIndex, explanation, streakDays, xpAwarded, alreadyAnswered }
 *  POST /api/v2/quiz/question-of-the-day/widget-token   (session auth only)
 *       → { token, expiresAt }  scoped token for the home-screen widget
 */
import { Request, Response } from "express";
import { z } from "zod";
import { getUserInfo } from "@/utils/requestUtils";
import {
  getQuestionOfTheDay,
  answerQuestionOfTheDay,
  toPublic,
  QotdError,
} from "@/services/quiz/questionOfTheDay";

import { issueQotdWidgetToken } from "@/middleware/auth/qotdWidgetAuth";

const answerSchema = z.object({
  id: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  answerIndex: z.coerce.number().int().min(0).max(3),
});

export const getQuestionOfTheDayHandler = async (req: Request, res: Response): Promise<void> => {
  const { id: userId } = getUserInfo(req);
  const doc = await getQuestionOfTheDay(userId);
  if (!doc) {
    res.status(404).json({ success: false, code: "NO_QUESTION", error: "No question available yet" });
    return;
  }
  res.set("Cache-Control", "private, no-store");
  res.json(toPublic(doc));
};

export const answerQuestionOfTheDayHandler = async (req: Request, res: Response): Promise<void> => {
  const { id: userId } = getUserInfo(req);
  const parsed = answerSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ success: false, code: "INVALID_BODY", error: "id and answerIndex (0-3) are required" });
    return;
  }
  try {
    res.json(await answerQuestionOfTheDay(userId, parsed.data.id, parsed.data.answerIndex));
  } catch (err) {
    if (err instanceof QotdError) {
      res.status(err.status).json({ success: false, code: err.code, error: err.message });
      return;
    }
    throw err;
  }
};

export const issueWidgetTokenHandler = async (req: Request, res: Response): Promise<void> => {
  const { id: userId } = getUserInfo(req);
  res.set("Cache-Control", "private, no-store");
  res.json(issueQotdWidgetToken(userId));
};
