// Admin routes for monitoring and management
import { Router } from 'express';
import { getHealthStatus } from '../../../controllers/health-controller';

const router = Router();

// Health check endpoint
router.get('/health', getHealthStatus);

export default router;