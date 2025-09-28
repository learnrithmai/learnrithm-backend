import { Queue, Worker, Job } from 'bullmq';
import IORedis from 'ioredis';
import { ENV } from '@/validations/envSchema';
import log from '@/utils/chalkLogger';

// Redis connection configuration
const redisConfig = ENV.REDIS_URL ? {
    // Parse Upstash URL properly
    host: new URL(ENV.REDIS_URL).hostname,
    port: parseInt(new URL(ENV.REDIS_URL).port) || 6379,
    password: new URL(ENV.REDIS_URL).password,
    username: new URL(ENV.REDIS_URL).username || 'default',
    tls: ENV.REDIS_URL.startsWith('rediss://') ? {} : undefined, // Enable TLS for rediss://
    maxRetriesPerRequest: null, // REQUIRED for BullMQ
    lazyConnect: false, // Connect immediately
    // More stable connection settings for Upstash
    keepAlive: 60000, // Keep connections alive longer
    connectTimeout: 20000, // Longer timeout for initial connection
    commandTimeout: 10000,
    // Connection pool settings
    family: 4, // Use IPv4
    enableReadyCheck: true,
    // Prevent unnecessary reconnections
    retryDelayOnFailover: 500,
    enableOfflineQueue: false,
} : {
    // Local Redis fallback
    host: 'localhost',
    port: 6379,
    maxRetriesPerRequest: null,
    lazyConnect: false,
};

// Create Redis connection
export const connection = new IORedis(redisConfig);
export const redisClient = connection; // Export for health checks

// Queue configuration
const queueOptions = {
    connection,
    defaultJobOptions: {
        removeOnComplete: ENV.NODE_ENV === 'production' ? 20 : 50, // Keep fewer in production
        removeOnFail: ENV.NODE_ENV === 'production' ? 50 : 100,    // Keep fewer in production
        attempts: 5,          // Increase attempts for webhook reliability
        backoff: {
            type: 'exponential',
            delay: 2000,      // 2s, 4s, 8s, 16s, 32s
        },
        // Add job timeout for long-running webhook processing
        timeout: 30000, // 30 seconds max per job
    },
};

// Create the polar-events queue
export const queue = new Queue('polar-events', queueOptions);

// Job data interface
export interface PolarJobData {
    providerId: string;
    eventType: string;
}

// Queue health check
connection.on('connect', () => {
    log.redis('Redis Connection', 'Connected successfully for BullMQ');
});

connection.on('ready', () => {
    log.redis('Redis Ready', 'Connection ready for BullMQ operations');
});

connection.on('error', (error) => {
    log.error('Redis Error', error.message);
});

connection.on('close', () => {
    log.warning('Redis Disconnected', 'Connection closed - attempting reconnection');
});

connection.on('reconnecting', () => {
    log.redis('Redis Reconnecting', 'Attempting to restore connection');
});

// Queue management functions
export async function getQueueStats() {
    const waiting = await queue.getWaiting();
    const active = await queue.getActive();
    const completed = await queue.getCompleted();
    const failed = await queue.getFailed();

    return {
        waiting: waiting.length,
        active: active.length,
        completed: completed.length,
        failed: failed.length,
        total: waiting.length + active.length + completed.length + failed.length
    };
}

export async function clearQueue() {
    // In BullMQ v5, use drain() instead of empty()
    await queue.drain();
    await queue.clean(0, 100, 'completed');
    await queue.clean(0, 100, 'failed');
    log.info('Queue cleared');
}

export async function pauseQueue() {
    await queue.pause();
    log.info('Queue paused');
}

export async function resumeQueue() {
    await queue.resume();
    log.info('Queue resumed');
}

export { Job, Worker };