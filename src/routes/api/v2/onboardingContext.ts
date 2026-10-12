/**
 * Onboarding-context route — what the student declared at onboarding (subject,
 * level, curriculum, country, interests). Cold-start input for Jerry's Path:
 * buildDossier prefers these declared values over anything inferred from
 * course metadata.
 *
 * Guard: frontendSessionAuth is applied at the MOUNT point (routes/api/v2/
 * index.ts — `router.use("/onboarding-context", frontendSessionAuth, ...)`,
 * same line style as agent-path). Every handler is self-scoped to req.user.id.
 *
 *  POST /onboarding-context  {subject?, educationLevel?, curriculum?, country?, interests?: string[]} — loose validation (strings trimmed, ≤10 interests), upsert by userId
 *  GET  /onboarding-context  — the student's own context (null when never set)
 */
import { Router, type Request, type Response } from "express";
import { z } from "zod";
import validate from "express-zod-safe";
import { asyncWrapper } from "@/middleware/asyncWrapper";
import prisma from "@/config/db/prisma";

const trimmedString = z.string().trim();

// Loose on purpose: all fields optional, no enums — onboarding copy changes
// faster than backend schemas. Only structure (strings / string array ≤10) is
// enforced; express-zod-safe writes the TRIMMED parse result back to req.body.
const onboardingContextSchema = {
  body: z.object({
    subject: trimmedString.optional(),
    educationLevel: trimmedString.optional(),
    curriculum: trimmedString.optional(),
    country: trimmedString.optional(),
    interests: z.array(trimmedString).max(10).optional(),
  }),
};

type OnboardingContextBody = z.infer<typeof onboardingContextSchema.body>;

const router = Router();

router.post(
  "/",
  validate(onboardingContextSchema),
  asyncWrapper(async (req: Request, res: Response) => {
    const userId = (req as unknown as { user: { id: string } }).user.id;
    const body = req.body as OnboardingContextBody;

    // Partial update: only forward what the client actually sent. Blank
    // interest entries ("") are dropped so the stored list stays clean.
    const payload: Partial<OnboardingContextBody> = {};
    if (body.subject !== undefined) payload.subject = body.subject;
    if (body.educationLevel !== undefined) payload.educationLevel = body.educationLevel;
    if (body.curriculum !== undefined) payload.curriculum = body.curriculum;
    if (body.country !== undefined) payload.country = body.country;
    if (body.interests !== undefined) payload.interests = body.interests.filter((i) => i.length > 0);

    await prisma.userOnboardingContext.upsert({
      where: { userId },
      create: { userId, ...payload },
      update: payload,
    });

    res.status(200).json({ success: true });
  })
);

router.get(
  "/",
  asyncWrapper(async (req: Request, res: Response) => {
    const userId = (req as unknown as { user: { id: string } }).user.id;
    const context = await prisma.userOnboardingContext.findUnique({ where: { userId } });
    res.status(200).json({ success: true, context });
  })
);

export default router;
