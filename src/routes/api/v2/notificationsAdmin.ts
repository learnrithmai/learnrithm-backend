/**
 * backend/src/routes/api/v2/notificationsAdmin.ts
 *
 * Admin/debug inspection (spec Phase 49) + developer self-test (spec Phase 50).
 *
 * Mounted at /notifications/admin behind frontendSessionAuth by the coordinator.
 *
 * EVERY endpoint is SELF-SCOPED: it operates exclusively on `req.user.id`. The
 * self-test endpoint never accepts a target userId from the request body —
 * body.userId is ignored, only `type` is read. This is the Phase 50 security
 * invariant: a developer can only ever notify themselves.
 */
import { Router, Request, Response } from 'express';
import { asyncWrapper } from '@/middleware/asyncWrapper';
import prisma from '@/config/db/prisma';
import {
  buildDebugProfile,
  triggerSelfTest,
  isKnownNotificationType
} from '@/services/notifications/adminProfile';
import { NotificationType } from '@/services/notificationRouter';

const router = Router();

const DEFAULT_LOG_LIMIT = 20;
const MAX_LOG_LIMIT = 50;

/**
 * GET /debug-profile
 * PII-free notification debug snapshot for the authenticated user.
 */
router.get(
  '/debug-profile',
  asyncWrapper(async (req: Request, res: Response) => {
    const user = req.user as { id: string };
    const profile = await buildDebugProfile(user.id);
    res.status(200).json(profile);
  })
);

/**
 * GET /log?limit=&status=
 * Paginated own NotificationLog rows (metadata only, max 50).
 */
router.get(
  '/log',
  asyncWrapper(async (req: Request, res: Response) => {
    const user = req.user as { id: string };

    const rawLimit = Number(req.query.limit);
    const limit =
      Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.min(Math.trunc(rawLimit), MAX_LOG_LIMIT)
        : DEFAULT_LOG_LIMIT;

    const rawStatus = req.query.status;
    const status =
      typeof rawStatus === 'string' && rawStatus.trim().length > 0
        ? rawStatus.trim()
        : undefined;

    const logs = await prisma.notificationLog.findMany({
      where: {
        userId: user.id,
        ...(status ? { status } : {})
      },
      // body intentionally omitted — metadata only.
      select: {
        type: true,
        reason: true,
        status: true,
        provider: true,
        scheduledFor: true,
        sentAt: true,
        openedAt: true,
        dismissedAt: true,
        errorMessage: true,
        createdAt: true
      },
      orderBy: { createdAt: 'desc' },
      take: limit
    });

    res.status(200).json({ limit, status: status ?? null, logs });
  })
);

/**
 * POST /test  body: { type: NotificationType }
 * Send ONE test notification of the given type to the authenticated user only.
 *
 * SECURITY: only `type` is read from the body. Any `userId` field in the body
 * is deliberately ignored — the recipient is always req.user.id.
 */
router.post(
  '/test',
  asyncWrapper(async (req: Request, res: Response) => {
    const user = req.user as { id: string };
    const { type } = (req.body ?? {}) as { type?: unknown };

    if (!isKnownNotificationType(type)) {
      res.status(400).json({
        error: 'Invalid or missing "type". Must be a known NotificationType.',
        allowed: Object.values(NotificationType)
      });
      return;
    }

    // Pass req.user.id ONLY — never any userId sourced from the request body.
    const result = await triggerSelfTest(user.id, type);
    res.status(200).json(result);
  })
);

/**
 * GET /preferences
 * The authenticated user's NotificationPreference (materialized with defaults
 * if absent).
 */
router.get(
  '/preferences',
  asyncWrapper(async (req: Request, res: Response) => {
    const user = req.user as { id: string };
    const preference = await prisma.notificationPreference.upsert({
      where: { userId: user.id },
      update: {},
      create: { userId: user.id }
    });
    res.status(200).json(preference);
  })
);

export default router;
