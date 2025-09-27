import { Queue, Worker, Job } from 'bullmq';
import IORedis from 'ioredis';
import { ENV } from '@/validations/envSchema';
import log from '@/utils/chalkLogger';

// Redis connection configuration
const redisConfig = {
    host: ENV.REDIS_URL ? new URL(ENV.REDIS_URL).hostname : 'localhost',
    port: ENV.REDIS_URL ? parseInt(new URL(ENV.REDIS_URL).port) || 6379 : 6379,
    password: ENV.REDIS_URL ? new URL(ENV.REDIS_URL).password : undefined,
    maxRetriesPerRequest: 3,
    retryDelayOnFailover: 100,
    lazyConnect: true,
    // Production optimizations
    keepAlive: 30000,
    connectTimeout: 10000,
    commandTimeout: 5000,
    // Connection pool settings
    family: 4, // Use IPv4
};

// Create Redis connection
export const connection = new IORedis(redisConfig);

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
    log.info('Redis connected successfully for BullMQ');
});

connection.on('error', (error) => {
    log.error('Redis connection error:', error);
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