/**
 * Jerry's Path — admin/debug driver (plan §3 "one route for admin/debug").
 *
 * Guard: frontendSessionAuth — the same guard style as masteryDebug.ts (the
 * v2 debug surface has no separate role middleware; these endpoints are the
 * operator's exercise surface while the rollout is in shadow).
 *
 *  POST /agent-path/run   {userId?, shadow?} — run one weekly pass for one
 *                         student (userId defaults to the caller, matching the
 *                         self-scoped debug convention). Explicit runs bypass
 *                         the once-per-week guard (operator intent).
 *  GET  /agent-path/:userId — the last AgentDecisionLog for that student.
 */
import { Router, type Request, type Response } from 'express';
import { asyncWrapper } from '@/middleware/asyncWrapper';
import frontendSessionAuth from '@/middleware/auth/frontendSessionAuth';
import prisma from '@/config/db/prisma';
import { runWeeklyAgentPathPass } from '@/services/agentPath/scheduler';

const router = Router();
router.use(frontendSessionAuth);

router.post('/run', asyncWrapper(async (req: Request, res: Response) => {
  const bodyUserId = typeof req.body?.userId === 'string' ? req.body.userId.trim() : '';
  const userId = bodyUserId || (req as any).user.id;
  const shadow = typeof req.body?.shadow === 'boolean' ? req.body.shadow : undefined;
  const stats = await runWeeklyAgentPathPass({ userIds: [userId], shadow });
  res.status(200).json({ success: true, userId, stats });
}));

router.get('/:userId', asyncWrapper(async (req: Request, res: Response) => {
  const log = await prisma.agentDecisionLog.findFirst({
    where: { userId: req.params.userId },
    orderBy: { createdAt: 'desc' },
  });
  if (!log) {
    res.status(404).json({ success: false, error: 'No decision log for this user yet' });
    return;
  }
  res.status(200).json({ success: true, log });
}));

export default router;
