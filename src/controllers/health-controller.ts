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

// ────────────────────────────────────────────────────────────────
// Deep health (outside watcher target): Mongo ping + Redis PING, each with a
// hard timeout. 503 when Mongo is down; Redis is reported but non-fatal (the
// app does not depend on it for serving requests).
// ────────────────────────────────────────────────────────────────

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

/** Minimal RESP PING over a raw socket — no Redis client dependency needed. */
export async function pingRedis(url: string, timeoutMs = 3000): Promise<void> {
  const u = new URL(url);
  const port = Number(u.port || 6379);
  const host = u.hostname;
  const { connect: netConnect } = await import('node:net');
  const { connect: tlsConnect } = await import('node:tls');
  await withTimeout(new Promise<void>((resolve, reject) => {
    const socket = u.protocol === 'rediss:'
      ? tlsConnect({ host, port, servername: host })
      : netConnect({ host, port });
    let buf = '';
    const cmd = (...parts: string[]) => `*${parts.length}\r\n${parts.map((p) => `$${Buffer.byteLength(p)}\r\n${p}\r\n`).join('')}`;
    const onReady = () => {
      const pass = decodeURIComponent(u.password || '');
      const user = decodeURIComponent(u.username || '');
      if (pass) socket.write(user ? cmd('AUTH', user, pass) : cmd('AUTH', pass));
      socket.write(cmd('PING'));
    };
    socket.once(u.protocol === 'rediss:' ? 'secureConnect' : 'connect', onReady);
    socket.on('data', (d) => {
      buf += d.toString();
      if (buf.includes('+PONG')) { socket.destroy(); resolve(); }
      else if (buf.startsWith('-') || buf.includes('\r\n-')) { socket.destroy(); reject(new Error('Redis replied with an error')); }
    });
    socket.on('error', (e) => { socket.destroy(); reject(e); });
  }), timeoutMs, 'Redis');
}

export const deepHealthCheck = async (_req: Request, res: Response): Promise<void> => {
  const started = Date.now();
  const result: Record<string, { ok: boolean; ms: number; error?: string } | 'not-configured'> = {};

  const t0 = Date.now();
  try {
    await withTimeout((prisma as any).$runCommandRaw({ ping: 1 }), 3000, 'MongoDB');
    result.database = { ok: true, ms: Date.now() - t0 };
  } catch (e) {
    result.database = { ok: false, ms: Date.now() - t0, error: e instanceof Error ? e.message.slice(0, 120) : 'error' };
  }

  if (process.env.REDIS_URL) {
    const t1 = Date.now();
    try {
      await pingRedis(process.env.REDIS_URL, 3000);
      result.redis = { ok: true, ms: Date.now() - t1 };
    } catch (e) {
      result.redis = { ok: false, ms: Date.now() - t1, error: e instanceof Error ? e.message.slice(0, 120) : 'error' };
    }
  } else {
    result.redis = 'not-configured';
  }

  const dbOk = (result.database as { ok: boolean }).ok;
  res.status(dbOk ? 200 : 503).json({ status: dbOk ? 'healthy' : 'unhealthy', ms: Date.now() - started, checks: result });
};
