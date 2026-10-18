/**
 * Jerry's Path — settings + admin/debug driver (plan §3 "one route for
 * admin/debug").
 *
 * Guard: frontendSessionAuth — the same guard style as masteryDebug.ts (the
 * v2 debug surface has no separate role middleware; these endpoints are the
 * operator's exercise surface while the rollout is in shadow).
 *
 *  GET  /agent-path/settings — the SESSION student's own Path status
 *                         ({success, status: "active"|"paused"|"dismissed"|null};
 *                         null = no Path mapping yet). Powers the web settings
 *                         pause/resume toggle (web /api/agent-path proxies
 *                         here). Self-scoped — no userId in the URL.
 *  POST /agent-path/settings {status:"active"|"paused"} — set the session
 *                         student's own status. "dismissed" is deliberately
 *                         NOT settable from here (internal state only).
 *  POST /agent-path/run   {userId?, shadow?} — run one weekly pass for one
 *                         student (userId defaults to the caller, matching the
 *                         self-scoped debug convention). Explicit runs bypass
 *                         the once-per-week guard (operator intent).
 *  GET  /agent-path/:userId — the last AgentDecisionLog for that student.
 *
 * ORDER MATTERS: /settings is registered BEFORE /:userId, otherwise Express
 * matches "settings" as a userId (observed as the web settings toggle always
 * reading a 404 "No decision log for this user yet").
 */
import { Router, type Request, type Response } from 'express';
import { asyncWrapper } from '@/middleware/asyncWrapper';
import frontendSessionAuth from '@/middleware/auth/frontendSessionAuth';
import prisma from '@/config/db/prisma';
import { runWeeklyAgentPathPass } from '@/services/agentPath/scheduler';
import { getAgentPathRecord, setPathStatus } from '@/services/agentPath/pathCourse';

const router = Router();
router.use(frontendSessionAuth);

router.get('/settings', asyncWrapper(async (req: Request, res: Response) => {
  const record = await getAgentPathRecord((req as any).user.id);
  res.status(200).json({ success: true, status: record?.status ?? null });
}));

router.post('/settings', asyncWrapper(async (req: Request, res: Response) => {
  const status = req.body?.status;
  if (status !== 'active' && status !== 'paused') {
    res.status(400).json({ success: false, error: 'status must be "active" or "paused"' });
    return;
  }
  const userId = (req as any).user.id;
  // P2025-safe: check the mapping first so a student with no Path gets a
  // definite 404 instead of an unhandled Prisma update error.
  const record = await getAgentPathRecord(userId);
  if (!record) {
    res.status(404).json({ success: false, error: "No Jerry's Path yet" });
    return;
  }
  await setPathStatus(userId, status);
  res.status(200).json({ success: true, status });
}));

router.post('/run', asyncWrapper(async (req: Request, res: Response) => {
  // SECURITY: self-scoped. The body userId was removed — it let any
  // authenticated student trigger the (LLM-burning) weekly pass for ANOTHER
  // user's id. The pass runs for the authenticated user only.
  const userId = (req as any).user.id;
  const shadow = typeof req.body?.shadow === 'boolean' ? req.body.shadow : undefined;
  const stats = await runWeeklyAgentPathPass({ userIds: [userId], shadow });
  res.status(200).json({ success: true, userId, stats });
}));

router.get('/:userId', asyncWrapper(async (req: Request, res: Response) => {
  // SECURITY: self-scoped. The :userId param is ignored — it previously let
  // any authenticated student read another student's AgentDecisionLog (IDOR).
  // Self lookups use GET /settings; this param route stays for compatibility
  // with callers that pass their own id.
  const userId = (req as any).user.id;
  const log = await prisma.agentDecisionLog.findFirst({
    where: { userId },
    orderBy: { createdAt: 'desc' },
  });
  if (!log) {
    res.status(404).json({ success: false, error: 'No decision log for this user yet' });
    return;
  }
  res.status(200).json({ success: true, log });
}));

export default router;
