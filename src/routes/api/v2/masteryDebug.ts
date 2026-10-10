/**
 * Professor Jerry mastery debug router — SELF-SCOPED to req.user.id (mirrors the
 * notificationsAdmin pattern). Exercise surface while the mobile UI is unbuilt.
 */
import { Router, type Request, type Response } from 'express';
import { asyncWrapper } from '@/middleware/asyncWrapper';
import frontendSessionAuth from '@/middleware/auth/frontendSessionAuth';
import prisma from '@/config/db/prisma';
import { getWeakConcepts, recomputeMastery, getMastery } from '@/services/mastery/conceptMasteryService';
import { generateAdaptiveAssignment } from '@/services/mastery/adaptiveEngine';
import { selectPlan } from '@/services/mastery/adaptivePlanner';
import { runForUsers } from '@/services/scheduler/dailyAssignmentGenerator';
import { runJerryReminders } from '@/services/scheduler/assignmentReminderJerry';

const router = Router();
router.use(frontendSessionAuth);

router.get('/profile', asyncWrapper(async (req: Request, res: Response) => {
  const userId = (req as any).user.id;
  const [mastery, weakConcepts] = await Promise.all([
    prisma.conceptMastery.findMany({ where: { userId }, orderBy: { updatedAt: 'desc' }, take: 50 }),
    getWeakConcepts(userId, { limit: 20 }),
  ]);
  res.status(200).json({ mastery, weakConcepts });
}));

router.get('/:conceptId', asyncWrapper(async (req: Request, res: Response) => {
  const userId = (req as any).user.id;
  const [mastery, evidence] = await Promise.all([
    getMastery(userId, req.params.conceptId),
    prisma.learningEvidence.findMany({ where: { userId, conceptId: req.params.conceptId }, orderBy: { observedAt: 'desc' }, take: 20 }),
  ]);
  res.status(200).json({ mastery, evidence });
}));

router.post('/recompute', asyncWrapper(async (req: Request, res: Response) => {
  const conceptId = String(req.body?.conceptId ?? '');
  if (!conceptId) { res.status(400).json({ success: false, error: 'conceptId required' }); return; }
  const result = await recomputeMastery((req as any).user.id, conceptId);
  res.status(200).json({ success: true, mastery: result });
}));

// Trigger an adaptive assignment for the requesting user (debug/driver). Heavy (AI),
// synchronous here for the MVP trigger; the daily generator will be a queued job later.
router.post('/generate-adaptive', asyncWrapper(async (req: Request, res: Response) => {
  const result = await generateAdaptiveAssignment((req as any).user.id);
  if (!result) {
    // Distinguish the two silent-null causes — "no history" and "LLM failed"
    // have opposite fixes and used to be one misleading message.
    const plan = await selectPlan((req as any).user.id);
    res.status(200).json({
      success: false,
      hasPlan: Boolean(plan),
      message: plan
        ? 'LLM generation failed (openAIService call or response validation) — see [adaptiveGenerator] warnings in logs; check OPENAI_API_KEY on the backend.'
        : 'No learning history yet — the planner found no candidate concept (needs ConceptMastery with enough attempts).',
    });
    return;
  }
  if (!result.created) {
    res.status(200).json({ success: true, created: false, assignmentId: result.assignmentId, message: 'Adaptive assignment already generated for today.' });
    return;
  }
  res.status(200).json({
    success: true,
    created: true,
    assignmentId: result.assignmentId,
    reason: result.plan!.reason,
    concept: result.plan!.topic,
    strategy: result.plan!.strategy,
    evidence: result.plan!.evidenceSummary,
    assignment: result.generated,
  });
}));

// Trigger a daily-generation run for just the requesting user (debug/driver).
router.post('/run-daily-for-me', asyncWrapper(async (req: Request, res: Response) => {
  const stats = await runForUsers([(req as any).user.id]);
  res.status(200).json({ success: true, stats });
}));

// Trigger a reminder run (debug/driver).
router.post('/run-reminders', asyncWrapper(async (req: Request, res: Response) => {
  const stats = await runJerryReminders();
  res.status(200).json({ success: true, stats });
}));

export default router;
