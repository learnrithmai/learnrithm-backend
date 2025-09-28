import { Request, Response } from 'express';
import { redisClient } from '../lib/queue';
import logger from '../utils/chalkLogger';

interface HealthStatus {
    status: 'healthy' | 'degraded' | 'unhealthy';
    timestamp: string;
    services: {
        redis: {
            connected: boolean;
            status: string;
            error?: string;
        };
        server: {
            uptime: number;
            status: string;
        };
    };
}

export const getHealthStatus = async (req: Request, res: Response): Promise<void> => {
    const timestamp = new Date().toISOString();

    try {
        // Check Redis connection
        const redisStatus = {
            connected: false,
            status: 'disconnected' as string,
            error: undefined as string | undefined
        };

        try {
            if (redisClient) {
                const redisState = redisClient.status;
                redisStatus.connected = redisState === 'ready' || redisState === 'connect';
                redisStatus.status = redisState;

                // Try to ping Redis
                if (redisStatus.connected) {
                    await redisClient.ping();
                    redisStatus.status = 'ready';
                }
            }
        } catch (error) {
            redisStatus.error = error instanceof Error ? error.message : 'Unknown error';
            redisStatus.status = 'error';
            logger.error('Health Check', `Redis health check failed: ${redisStatus.error}`);
        }

        const serverUptime = process.uptime();

        const healthStatus: HealthStatus = {
            status: redisStatus.connected ? 'healthy' : 'degraded',
            timestamp,
            services: {
                redis: redisStatus,
                server: {
                    uptime: serverUptime,
                    status: 'running'
                }
            }
        };

        // Log health status
        if (healthStatus.status === 'healthy') {
            logger.success('Health Check', 'All services healthy');
        } else {
            logger.warning('Health Check', 'System degraded - Redis issues detected');
        }

        res.status(healthStatus.status === 'healthy' ? 200 : 503).json(healthStatus);
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        logger.error('Health Check', `Health check endpoint error: ${errorMessage}`);

        res.status(500).json({
            status: 'unhealthy',
            timestamp,
            error: errorMessage,
            services: {
                redis: { connected: false, status: 'unknown', error: errorMessage },
                server: { uptime: process.uptime(), status: 'running' }
            }
        });
    }
};