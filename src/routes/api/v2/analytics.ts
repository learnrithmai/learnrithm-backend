import { Router } from 'express';
import { generateReport, getAnalyticsStatus } from '../../../controllers/analytics-controller';
import { asyncWrapper } from '../../../middleware/asyncWrapper';
import requireAdminKey from '../../../middleware/requireAdminKey';

const router = Router();

/**
 * SECURITY (dd remediation): report generation and system status were
 * publicly triggerable ("Admin only (to be enforced with middleware)" was
 * never enforced). Both now require the server x-admin-key.
 */
router.use(requireAdminKey);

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
