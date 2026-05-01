// Admin routes for monitoring and management
import { Router } from 'express';
import { healthCheck } from '../../../controllers/health-controller';

const router = Router();

// Health check endpoint
router.get('/health', healthCheck);

export default router;