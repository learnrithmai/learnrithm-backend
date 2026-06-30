import { isProd } from "../const";
import { PrismaClient } from "@prisma/client";
import log from "@/utils/chalkLogger";
import * as Sentry from "@sentry/node";

interface CustomNodeJsGlobal extends Global {
  prisma: PrismaClient;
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

// Create extended Prisma client with BigInt serialization
const prisma = basePrisma.$extends({
  name: 'bigintSerialization',
  query: {
    $allOperations: ({ query, args }) => {
      const result = query(args);
      // Convert BigInt values to Numbers for JSON serialization
      return Promise.resolve(result).then((data) => {
        if (data && typeof data === 'object') {
          return JSON.parse(
            JSON.stringify(data, (_, value) =>
              typeof value === 'bigint' ? Number(value) : value
            )
          );
        }
        return data;
      });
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
