/**
 * POST /api/v2/notifications/live-activity-token
 * Registers an iOS ActivityKit push token so the server can update the Live
 * Activity (course / quiz / topics generation, and the XP economy ones:
 * league final hours, double XP running, Pro pass ending) directly through APNs.
 * Mounted behind frontendSessionAuth in routes/api/v2/index.ts.
 */
import { Router, Request, Response } from "express";
import { z } from "zod";
import { asyncWrapper } from "@/middleware/asyncWrapper";
import { saveLiveActivityToken } from "@/services/notifications/liveActivityTokens";

export const LiveActivityTokenSchema = z.object({
  activityId: z.string().trim().min(1).max(128),
  pushToken: z.string().trim().regex(/^[0-9a-fA-F]{16,512}$/, "pushToken must be hex"),
  kind: z.enum(["course", "quiz", "topics", "league", "double_xp", "pro_pass"]),
  jobId: z.string().trim().min(1).max(128).optional(),
  title: z.string().trim().min(1).max(120).optional(),
});

const router = Router();

router.post(
  "/live-activity-token",
  asyncWrapper(async (req: Request, res: Response) => {
    const user = req.user as { id?: string } | undefined;
    if (!user?.id) return res.status(401).json({ success: false, message: "Unauthorized" });
    const parsed = LiveActivityTokenSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ success: false, message: "Invalid request", errors: parsed.error.flatten().fieldErrors });
    }
    const doc = await saveLiveActivityToken({ userId: user.id, ...parsed.data });
    res.status(201).json({ success: true, data: { activityId: doc.activityId, expiresAt: new Date(doc.expiresAtMs).toISOString() } });
  }),
);

export default router;
