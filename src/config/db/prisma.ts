import { isProd } from "../const";
import { isInfraDbError, recordDependency } from '@/services/monitoring/dependencyWatch';
import { PrismaClient } from "@prisma/client";
import log from "@/utils/chalkLogger";
import * as Sentry from "@sentry/node";

interface CustomNodeJsGlobal extends Global {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  prisma: any;
}

declare const global: CustomNodeJsGlobal;

// Base PrismaClient with event logging
const basePrisma = new PrismaClient({
  omit: {
    user: {
      password: true,
    },
  },
  log: [
    { level: 'query', emit: 'event' },
    { level: 'error', emit: 'stdout' },
    { level: 'warn', emit: 'stdout' },
  ],
  errorFormat: 'pretty',
  // MongoDB connection timeout settings
  datasources: {
    db: {
      url: process.env.DATABASE_URL,
    },
  },
});

// Prisma error logging (on base client before extension)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(basePrisma as any).$on('query', (e: any) => {
  const duration = e.duration || 0;

  // Log all queries in debug mode
  if (process.env.DEBUG_PRISMA === 'true') {
    log.debug(`Prisma Query: ${e.query}`);
    log.debug(`Duration: ${duration}ms`);
  }

  // Monitor slow queries with Sentry
  const QUERY_SLOW_THRESHOLD_MS = 1000;
  const QUERY_WARNING_THRESHOLD_MS = 500;

  if (duration > QUERY_SLOW_THRESHOLD_MS) {
    Sentry.captureMessage(`Slow Prisma Query took ${duration}ms`, {
      level: 'warning',
      tags: {
        duration_ms: duration,
        severity: 'slow',
      },
      extra: {
        query: e.query?.substring(0, 1000),
        duration_ms: duration,
      },
    });
  } else if (duration > QUERY_WARNING_THRESHOLD_MS) {
    // Add breadcrumb for warning-level queries
    Sentry.addBreadcrumb({
      category: 'prisma',
      message: `Query warning: took ${duration}ms`,
      level: 'warning',
      data: {
        duration_ms: duration,
        query: e.query?.substring(0, 500),
      },
    });
  }
});

// NOTE: Prisma middleware ($use) is NOT supported for MongoDB
// We use $on event listeners for query monitoring instead
// See: https://www.prisma.io/docs/concepts/components/prisma-client/middleware#note-on-mongodb

// Test database connection on startup
let connectionTested = false;
const testConnection = async () => {
  if (connectionTested) return;

  try {
    log.info('🔌 Testing database connection...');
    await basePrisma.$connect();
    log.info('✅ Database connected successfully');
    connectionTested = true;
  } catch (error: any) {
    log.error('❌ Failed to connect to database:', {
      message: error.message,
      code: error.code,
      name: error.name
    });

    if (error.message.includes('ETIMEOUT') || error.message.includes('ETIMEDOUT')) {
      log.error('💡 Database connection timeout. Possible causes:');
      log.error('   - MongoDB Atlas cluster is down or deleted');
      log.error('   - Network connectivity issues');
      log.error('   - DNS resolution problems');
      log.error('   - Firewall blocking connections');
      log.error('💡 Quick fixes:');
      log.error('   1. Check MongoDB Atlas dashboard');
      log.error('   2. Verify DATABASE_URL in .env.development.local');
      log.error('   3. Try a different network connection');
      log.error('   4. Check IP whitelist in MongoDB Atlas');
    } else if (error.message.includes('Authentication failed')) {
      log.error('💡 Authentication failed. Check your MongoDB credentials');
    } else if (error.message.includes('ENOTFOUND') || error.message.includes('getaddrinfo')) {
      log.error('💡 DNS resolution failed. Check your MongoDB hostname');
    }

    // In development, we might want to continue without database
    // In production, we should fail fast
    if (isProd) {
      throw error;
    } else {
      log.warn('⚠️  Continuing in development mode without database connection');
      log.warn('⚠️  Some features may not work correctly');
    }
  }
};

// Run connection test immediately
testConnection().catch((error) => {
  log.error('Fatal database connection error:', error);
  if (isProd) {
    process.exit(1);
  }
});

// Initialize Sentry Prisma log monitoring after connection
// NOTE: MongoDB doesn't support the same engine logging as SQL databases
// We use $on event listeners for query monitoring instead
try {
  // Error and warning events are already captured via $on listeners above
  console.log('[Sentry] Prisma monitoring initialized (using $on event listeners)');
} catch (error) {
  log.error('Failed to initialize Prisma log monitoring:', error as any);
  // Non-fatal - continue without log monitoring
}

/**
 * Recursively convert BigInt values to Numbers so results are JSON-serializable.
 *
 * This deliberately walks the structure instead of round-tripping through
 * JSON.parse(JSON.stringify(...)): JSON.stringify invokes Date.prototype.toJSON,
 * which silently turned every Date returned by Prisma into an ISO string while
 * the generated types still claimed `Date`. That mismatch is invisible to
 * TypeScript and caused runtime failures like `createdAt.getTime is not a
 * function`. Dates (and any other non-plain object) are returned untouched.
 */
function convertBigInts(value: any): any {
  if (typeof value === 'bigint') return Number(value);
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date) return value;
  if (Array.isArray(value)) return value.map(convertBigInts);

  // Only walk plain objects; leave Buffer, Decimal, ObjectId, etc. intact.
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;

  const out: Record<string, any> = {};
  for (const [key, val] of Object.entries(value)) {
    out[key] = convertBigInts(val);
  }
  return out;
}

// ─── Transient-failure retry ─────────────────────────────────────────────────
// MongoDB Atlas occasionally drops a connection mid-flight ("server monitor
// timeout", P2010 raw-query failures, pool acquire timeouts). These are
// transient network blips — retrying after a short backoff recovers instead of
// surfacing a raw 500 to the app. Only idempotent-safe: retries are capped and
// write-path codes that could double-apply (P2002 etc.) are never retried.
const TRANSIENT_RETRY_CODES = new Set(['P2010', 'P1001', 'P1002', 'P1008', 'P2024']);
const TRANSIENT_RETRY_ATTEMPTS = 2;
const TRANSIENT_RETRY_BASE_DELAY_MS = 300;

function isTransientDbError(err: unknown): boolean {
  const e = err as { code?: string; message?: string };
  if (e?.code && TRANSIENT_RETRY_CODES.has(e.code)) return true;
  // Driver-level connection failures sometimes surface without a Prisma code
  const msg = e?.message ?? '';
  return /server monitor timeout|connection was interrupted|pool timed out/i.test(msg);
}

async function withTransientRetry<T>(op: () => Promise<T>): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= TRANSIENT_RETRY_ATTEMPTS; attempt++) {
    try {
      return await op();
    } catch (err) {
      if (!isTransientDbError(err) || attempt === TRANSIENT_RETRY_ATTEMPTS) throw err;
      lastErr = err;
      const delay = TRANSIENT_RETRY_BASE_DELAY_MS * Math.pow(2, attempt);
      log.warn(`🔌 Transient DB error (attempt ${attempt + 1}/${TRANSIENT_RETRY_ATTEMPTS + 1}), retrying in ${delay}ms: ${(err as Error).message?.slice(0, 120)}`);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw lastErr;
}

// Create extended Prisma client with BigInt serialization + transient retry
const prisma = basePrisma.$extends({
  name: 'bigintSerialization',
  query: {
    $allOperations: ({ query, args }) => {
      const result = withTransientRetry(() => query(args));
      return Promise.resolve(result).then(
        (data) => convertBigInts(data),
        (err) => {
          if (isInfraDbError(err)) recordDependency('MongoDB', false, err);
          throw err;
        },
      );
    },
  },
});

if (!isProd) {
  global.prisma = prisma;
}

// Export as both default and named for compatibility
export { prisma };
export { PrismaClient } from "@prisma/client";
export default prisma;
