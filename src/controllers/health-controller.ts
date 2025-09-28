import { Request, Response } from 'express';
import { pinoLog } from '../config/logging/pinoConfig';

/**
 * Get health status of the application
 */
export const getHealthStatus = async (req: Request, res: Response): Promise<void> => {
    try {
        const healthData = {
            status: 'healthy',
            timestamp: new Date().toISOString(),
            uptime: process.uptime(),
            version: process.env.npm_package_version || '1.0.0',
            environment: process.env.NODE_ENV || 'development',
            memory: {
                used: Math.round(process.memoryUsage().heapUsed / 1024 / 1024 * 100) / 100,
                total: Math.round(process.memoryUsage().heapTotal / 1024 / 1024 * 100) / 100,
                external: Math.round(process.memoryUsage().external / 1024 / 1024 * 100) / 100
            },
            system: {
                platform: process.platform,
                arch: process.arch,
                nodeVersion: process.version,
                pid: process.pid
            }
        };

        pinoLog.debug('Health check requested', { healthData });
        res.status(200).json(healthData);
    } catch (error) {
        pinoLog.error('Health check failed:', String(error));
        res.status(500).json({
            status: 'unhealthy',
            timestamp: new Date().toISOString(),
            error: 'Health check failed'
        });
    }
};