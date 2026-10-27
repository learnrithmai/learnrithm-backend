// Admin routes for monitoring and management
import { Router } from 'express';
import { healthCheck } from '../../../controllers/health-controller';
import requireAdminKey from '../../../middleware/requireAdminKey';
import { getKitBackfillStatus, startKitBackfill } from '../../../services/kit/kitBackfill';

const router = Router();

// Health check endpoint
router.get('/health', healthCheck);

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