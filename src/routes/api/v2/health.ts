import { Router } from 'express';
import { healthCheck } from '@/controllers/health-controller';
import sentryHealthRouter from './health/sentry';

const router = Router();

/**
 * @swagger
 * /health:
 *   get:
 *     summary: Health check endpoint
 *     tags: [Health]
 *     description: Check the health status of the API and its dependencies
 *     responses:
 *       200:
 *         description: API is healthy
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 status:
 *                   type: string
 *                 timestamp:
 *                   type: string
 *                 uptime:
 *                   type: number
 *                 services:
 *                   type: object
 *       503:
 *         description: API is unhealthy or degraded
 */
router.get('/', healthCheck);

// Mount Sentry health check routes
router.use('/sentry', sentryHealthRouter);

export default router;
