// Admin routes for monitoring and management
import { Router } from 'express';
import { healthCheck } from '../../../controllers/health-controller';
import { ENV } from '../../../validations/envSchema';
import { getKitBackfillStatus, startKitBackfill } from '../../../services/kit/kitBackfill';

const router = Router();

// Health check endpoint
router.get('/health', healthCheck);

/**
 * Guard: server-to-server key (JWT_SECRET), NOT public. The notification
 * admin routes historically shipped without any guard — do not copy that.
 */
function requireAdminKey(req: Request, res: Response, next: () => void): void {
  const key = (req.headers['x-admin-key'] as string | undefined) ?? '';
  if (!ENV.JWT_SECRET || key !== ENV.JWT_SECRET) {
    res.status(403).json({ success: false, error: 'Forbidden' });
    return;
  }
  next();
}

/**
 * One-shot Mongo→Kit subscriber backfill, run server-side.
 * @route POST /api/v2/admin/backfill-kit/start
 * @header x-admin-key — server secret
 */
router.post('/backfill-kit/start', requireAdminKey, (req, res) => {
  res.status(200).json({ success: true, status: startKitBackfill() });
});

/**
 * Progress of the Mongo→Kit backfill.
 * @route GET /api/v2/admin/backfill-kit/status
 * @header x-admin-key — server secret
 */
router.get('/backfill-kit/status', requireAdminKey, (req, res) => {
  res.status(200).json({ success: true, status: getKitBackfillStatus() });
});

export default router;