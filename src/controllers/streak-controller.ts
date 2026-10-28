/* Streak Service, Zhouzhou, Backend Intern team */
import {
  createNewStreak,
  getScore,
  getStreak,
  logStreakActivity,
} from "@/utils/streakUtil";
import { Request, Response } from "express";
import { Prisma, Streak } from "@prisma/client";
import { StreakActivity } from "@/types/streak";
import { asyncWrapper } from "@/middleware/asyncWrapper";

// Simple type for score data
interface ScoreData {
  email: string;
  score: number;
}

export const StreakHandler = asyncWrapper(
  async (req: Request, res: Response) => {
    // SECURITY (dd remediation): self-scoped. The route previously trusted the
    // body email with no auth middleware, so anyone could create or log
    // activity on any account's streak. The body email is IGNORED — streak
    // writes apply to the AUTHENTICATED user only.
    const email: string | null = (req as any).user?.email ?? null;
    // Get Activity
    const activity: StreakActivity | null = req.body.activity;
    // Email comes from the session (middleware guarantees it); activity must
    // still be supplied by the caller.
    if (!email) {
      return res.status(401).json({ error: "Authentication required" });
    }
    if (!activity) {
      return res.status(400).json({ error: "Activity not provided" });
    }
    try {
      // Case 1: Today's first login. Create new streak
      if (activity == "login") {
        const response: Streak | null = await createNewStreak(email);
        if (!response) {
          return res.status(400).json({ error: "Failed to create streak" });
        }
        const score: ScoreData | null = await getScore(email);
        res.status(200).json({
          message: "Successfully created the new streak",
          streak: response,
          score: score?.score,
        });
        // Case 2: Add activity on an existing streak
      } else if (
        activity == "create_course" ||
        activity == "create_quiz" ||
        activity == "unlock_subtopic"
      ) {
        const response: Streak | null = await logStreakActivity(email, activity);
        if (!response) {
          return res.status(400).json({ error: "Failed to log streak activity" });
        }
        const score: ScoreData | null = await getScore(email);
        res.status(200).json({
          message: "Successfully updated the streak",
          streak: response,
          score: score?.score,
        });
      } else {
        res.status(400).json({
          error: "Unknown activity",
          message:
            "Supported activity: login, create_course, unlock_subtopic, create_quiz",
        });
      }
    } catch (error) {
      if (
        // Unique error
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        return res
          .status(400)
          .json({ message: "Streak Already exist", error: error });
      } else {
        return res.status(400).json({
          message:
            "Unknown Error. Can not create new streak. Check the Database connecting",
          error: error,
        });
      }
    }
  });

export const GetStreakHandler = asyncWrapper(async (req: Request, res: Response) => {
  // SECURITY (dd remediation): self-scoped — the body email is ignored and the
  // read is limited to the AUTHENTICATED user's streak.
  const email: string | null = (req as any).user?.email ?? null;
  if (!email) {
    return res.status(401).json({ error: "Authentication required" });
  }

  // Get streak
  const thisStreak: Streak | null = await getStreak(email);

  if (!thisStreak) {
    return res.status(400).json({ error: "Streak not found." });
  }

  // Get score
  const score: ScoreData | null = await getScore(email);
  if (!score) {
    return res
      .status(400)
      .json({ error: "Score not found. Try log in first." });
  }

  res.status(200).json({
    message: "Streak and Score successfully found.",
    streak: thisStreak,
    score: score.score,
  });
})
