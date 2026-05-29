import { isProd } from "../const";
import { PrismaClient } from "@prisma/client";
import log from "@/utils/chalkLogger";
import { initializePrismaMonitoring } from "./prismaMiddleware";

interface CustomNodeJsGlobal extends Global {
  prisma: PrismaClient;
}

declare const global: CustomNodeJsGlobal;

const prisma =
  global.prisma ||
  new PrismaClient({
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

// Prisma error logging
prisma.$on('query', (e) => {
  if (process.env.DEBUG_PRISMA === 'true') {
    log.debug(`Prisma Query: ${e.query}`);
    log.debug(`Duration: ${e.duration}ms`);
  }
});

// Test database connection on startup
let connectionTested = false;
const testConnection = async () => {
  if (connectionTested) return;

  try {
    log.info('🔌 Testing database connection...');
    await prisma.$connect();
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

// Initialize Sentry Prisma monitoring after connection
initializePrismaMonitoring().catch((error) => {
  log.error('Failed to initialize Prisma monitoring:', error);
  // Non-fatal - continue without monitoring
});

if (!isProd) {
  global.prisma = prisma;
}

export default prisma;
