import { Router } from 'express';
import { generateReport, getAnalyticsStatus } from '../../../controllers/analytics-controller';
import { asyncWrapper } from '../../../middleware/asyncWrapper';

const router = Router();

/**
 * @route POST /api/v2/analytics/report
 * @description Manually trigger an analytics report
 * @access Admin only (to be enforced with middleware)
 */
router.post('/report', asyncWrapper(generateReport));

/**
 * @route GET /api/v2/analytics/status
 * @description Get analytics system status
 * @access Admin only (to be enforced with middleware)
 */
router.get('/status', asyncWrapper(getAnalyticsStatus));

export default router;
