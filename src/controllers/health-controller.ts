import { Request, Response } from 'express';
import prisma from '@/config/db/prisma';
import logger from '@/utils/chalkLogger';

/**
 * Health Check Controller
 * Provides system health and status information
 */

export const healthCheck = async (req: Request, res: Response): Promise<void> => {
  try {
    // Check database connection
    const dbStatus = await checkDatabaseHealth();
    
    const healthStatus = {
      status: dbStatus ? 'healthy' : 'degraded',
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      services: {
        database: dbStatus ? 'connected' : 'disconnected',
      },
      environment: process.env.NODE_ENV || 'unknown',
      version: process.env.npm_package_version || '2.0.0',
    };

    const statusCode = dbStatus ? 200 : 503;
    res.status(statusCode).json(healthStatus);
  } catch (error) {
    logger.error('Health check failed:', error as Error);
    res.status(503).json({
      status: 'unhealthy',
      timestamp: new Date().toISOString(),
      error: 'Health check failed',
    });
  }
};

async function checkDatabaseHealth(): Promise<boolean> {
  try {
    // Use a simple query to check database connection
    await prisma.$connect();
    return true;
  } catch (_error) {
    return false;
  } finally {
    // Don't disconnect as we want to keep the connection pool active
  }
}
