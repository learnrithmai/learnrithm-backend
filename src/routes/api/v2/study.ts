/**
 * Guided study sessions + exam mode. Mounted behind frontendSessionAuth at
 * /api/v2/study (see services/study/*).
 *
 *  POST   /study/sessions/plan          { minutes: 10|25|45, goal: { type: 'exam'|'course'|'topic', examId?, courseId?, topic? } }
 *         → { sessionId, title, topic, minutes, goal, passMark, startedAt,
 *             xp: { pass, perCorrect, minimumMinutes, dailyCap, sessionsPerDay },
 *             learn: { kind, summary, sections?: [{ title, body, keyPoints[] }], keyPoints? … },
 *             practise: { questions: [{ …, optionNotes?, source? }] }, prove: { questions } }
 *  POST   /study/sessions/:id/complete  { learnDone, practiseScore, proveAnswers, minutesFocused?, gaveUp }
 *         → { learnt[], proveScore, passed, xp, streakDays, minutesFocused (measured by the server),
 *             fullCompletion, timing, xpDetail, streakCounted, readiness?, nextSession,
 *             review: [{ …, explanation, correctExplanation, whyYoursIsWrong }] }
 *  POST   /study/exams                  { subject, examDate: 'yyyy-MM-dd', courseId? } → exam (plan, topics, readiness, readinessStatus, evidence)
 *  GET    /study/exams                  → { exams: [...] } upcoming, nearest first
 *  DELETE /study/exams/:id
 *  GET    /study/today                  → { exam: { subject, daysLeft, readiness, readinessStatus } | null, session: { minutes, title, done } | null }
 */
import { Router, Request, Response } from "express";
import { z } from "zod";
import { asyncWrapper } from "@/middleware/asyncWrapper";
import { getUserInfo } from "@/utils/requestUtils";
import { aiRateLimiter } from "@/middleware/rateLimiter/aiRateLimiter";
import { planStudySession, completeStudySession } from "@/services/study/studySessions";
import { StudyError, createExam, listExams, removeExam, getStudyToday } from "@/services/study/studyExams";

const planSchema = z.object({
  minutes: z.coerce.number().refine((m) => m === 10 || m === 25 || m === 45),
  goal: z.object({
    type: z.enum(["exam", "course", "topic"]),
    examId: z.string().trim().min(1).max(64).optional(),
    courseId: z.string().trim().regex(/^[0-9a-fA-F]{24}$/).optional(),
    topic: z.string().trim().max(120).optional(),
  }),
});

const completeSchema = z.object({
  learnDone: z.boolean().optional(),
  practiseScore: z.number().min(0).max(100).nullable().optional(),
  proveAnswers: z.array(z.number().int().min(0).max(3).nullable()).max(10).optional(),
  minutesFocused: z.number().min(0).max(600).optional(),
  gaveUp: z.boolean().optional(),
});

const examSchema = z.object({
  subject: z.string().trim().min(1).max(80),
  examDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  courseId: z.string().trim().regex(/^[0-9a-fA-F]{24}$/).nullable().optional(),
});

const ID_RE = /^[0-9a-fA-F-]{8,64}$/;

function handle(fn: (req: Request, res: Response, userId: string) => Promise<void>) {
  return asyncWrapper(async (req: Request, res: Response) => {
    const { id } = getUserInfo(req);
    if (!id || id === "anonymous") {
      res.status(401).json({ success: false, code: "UNAUTHORIZED", error: "Unauthorized" });
      return;
    }
    res.set("Cache-Control", "private, no-store");
    try {
      await fn(req, res, id);
    } catch (err) {
      if (err instanceof StudyError) {
        res.status(err.status).json({ success: false, code: err.code, error: err.message });
        return;
      }
      throw err;
    }
  });
}

const invalid = (res: Response, error: string) => {
  res.status(400).json({ success: false, code: "INVALID_BODY", error });
};

const router = Router();

router.post(
  "/sessions/plan",
  aiRateLimiter, // the only route here that can call the question generator
  handle(async (req, res, userId) => {
    const parsed = planSchema.safeParse(req.body ?? {});
    if (!parsed.success) return invalid(res, "minutes (10, 25 or 45) and goal.type are required");
    res.json(await planStudySession(userId, parsed.data as { minutes: number; goal: z.infer<typeof planSchema>["goal"] }));
  })
);

router.post(
  "/sessions/:id/complete",
  handle(async (req, res, userId) => {
    const id = String(req.params.id ?? "");
    const parsed = completeSchema.safeParse(req.body ?? {});
    if (!ID_RE.test(id) || !parsed.success) return invalid(res, "Invalid session completion");
    res.json(await completeStudySession(userId, id, parsed.data));
  })
);

router.post(
  "/exams",
  handle(async (req, res, userId) => {
    const parsed = examSchema.safeParse(req.body ?? {});
    if (!parsed.success) return invalid(res, "subject and examDate (yyyy-MM-dd) are required");
    res.status(201).json(await createExam(userId, parsed.data));
  })
);

router.get(
  "/exams",
  handle(async (_req, res, userId) => {
    res.json({ exams: await listExams(userId) });
  })
);

router.delete(
  "/exams/:id",
  handle(async (req, res, userId) => {
    const id = String(req.params.id ?? "");
    if (!ID_RE.test(id)) return invalid(res, "Invalid exam id");
    const removed = await removeExam(userId, id);
    if (!removed) {
      res.status(404).json({ success: false, code: "NOT_FOUND", error: "Exam not found" });
      return;
    }
    res.json({ success: true });
  })
);

router.get(
  "/today",
  handle(async (_req, res, userId) => {
    res.json(await getStudyToday(userId, new Date(), { generate: true }));
  })
);

export default router;
