// Admin routes for monitoring and management
import { Router } from 'express';
import { getQueueStats, clearQueue, pauseQueue, resumeQueue } from '../../../lib/queue';
import { getHealthStatus } from '../../../controllers/health-controller';

const router = Router();

// Health check endpoint
router.get('/health', getHealthStatus);

// Queue statistics endpoint
router.get('/queue/stats', async (req, res) => {
    try {
        const stats = await getQueueStats();
        res.json(stats);
    } catch (error) {
        res.status(500).json({
            error: 'Failed to get queue stats',
            message: error instanceof Error ? error.message : 'Unknown error'
        });
    }
});

// Queue management endpoints
router.post('/queue/pause', async (req, res) => {
    try {
        await pauseQueue();
        res.json({ message: 'Queue paused successfully' });
    } catch (error) {
        res.status(500).json({
            error: 'Failed to pause queue',
            message: error instanceof Error ? error.message : 'Unknown error'
        });
    }
});

router.post('/queue/resume', async (req, res) => {
    try {
        await resumeQueue();
        res.json({ message: 'Queue resumed successfully' });
    } catch (error) {
        res.status(500).json({
            error: 'Failed to resume queue',
            message: error instanceof Error ? error.message : 'Unknown error'
        });
    }
});

router.post('/queue/clear', async (req, res) => {
    try {
        await clearQueue();
        res.json({ message: 'Queue cleared successfully' });
    } catch (error) {
        res.status(500).json({
            error: 'Failed to clear queue',
            message: error instanceof Error ? error.message : 'Unknown error'
        });
    }
});

export default router;