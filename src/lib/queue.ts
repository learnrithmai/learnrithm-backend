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
};

// Create Redis connection
export const connection = new IORedis(redisConfig);

// Queue configuration
const queueOptions = {
    connection,
    defaultJobOptions: {
        removeOnComplete: 50, // Keep last 50 completed jobs
        removeOnFail: 100,    // Keep last 100 failed jobs
        attempts: 3,          // Retry failed jobs up to 3 times
        backoff: {
            type: 'exponential',
            delay: 2000,
        },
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

export { Job, Worker };