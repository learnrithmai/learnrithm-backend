/**
 * HTTP layer for no-account quiz play (services/quiz/clipGrowth.ts):
 * live quiz guests and challenge links.
 */
import { Request, Response } from "express";
import {
  ClipError,
  answerLive,
  attemptChallenge,
  createChallenge,
  getChallenge,
  getLiveInfo,
  getLiveLeaderboard,
  getLiveQuestions,
  joinLive,
  setGuestsAllowed,
} from "@/services/quiz/clipGrowth";

const handle = (fn: (req: Request) => Promise<unknown>) => async (req: Request, res: Response) => {
  try {
    res.json({ success: true, ...((await fn(req)) as object) });
  } catch (err) {
    if (err instanceof ClipError) {
      res.status(err.status).json({ success: false, error: err.message, code: err.code });
      return;
    }
    throw err;
  }
};

export const liveInfoHandler = handle((req) => getLiveInfo(req.params.code));
export const liveJoinHandler = handle((req) => joinLive(req.params.code, req.body?.nickname));
export const liveQuestionsHandler = handle((req) => getLiveQuestions(req.params.code));
export const liveAnswerHandler = handle((req) => answerLive(req.params.code, req.body ?? {}));
export const liveLeaderboardHandler = handle((req) =>
  getLiveLeaderboard(req.params.code, req.query.guestToken ?? req.headers["x-guest-token"])
);

export const createChallengeHandler = handle((req) =>
  createChallenge(req.user as { id: string; name?: string | null }, req.body?.quizResultId)
);
export const getChallengeHandler = handle((req) => getChallenge(req.params.id));
export const attemptChallengeHandler = handle((req) => attemptChallenge(req.params.id, req.body ?? {}));

/** POST /quiz/session/:sessionCode/guests { allowGuests } — host only. */
export const setGuestsAllowedHandler = handle((req) =>
  setGuestsAllowed(req.user as { id: string; email?: string }, req.params.sessionCode, req.body?.allowGuests)
);
