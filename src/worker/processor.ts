import { Worker, Job } from 'bullmq';
import { connection, PolarJobData } from '@/lib/queue';
import prisma from '@/config/db/prisma';
import log from '@/utils/chalkLogger';
import { ENV } from '@/validations/envSchema';

/**
 * Polar webhook payload interface
 */
interface PolarWebhookPayload {
    id: string;
    type: string;
    data: {
        id: string;
        type: string;
        attributes: Record<string, unknown>;
        relationships?: Record<string, unknown>;
    };
    created_at: string;
}

/**
 * Process Polar webhook events
 * This function handles the business logic for different Polar event types
 */
async function processPolarEvent(job: Job<PolarJobData>): Promise<void> {
    const { providerId, eventType } = job.data;

    log.webhook(`Processing Job ${job.id}`, `Event: ${providerId} (${eventType})`);

    try {
        // Fetch the PaymentEvent from database
        const paymentEvent = await prisma.paymentEvent.findUnique({
            where: { providerId }
        });

        if (!paymentEvent) {
            throw new Error(`PaymentEvent not found for providerId: ${providerId}`);
        }

        if (paymentEvent.processed) {
            log.info(`Event ${providerId} already processed, skipping`);
            return;
        }

        const payload = paymentEvent.payload as unknown as PolarWebhookPayload;

        // Process different event types
        switch (eventType) {
            case 'checkout.updated':
                await handleCheckoutUpdated(payload);
                break;

            case 'subscription.created':
                await handleSubscriptionCreated(payload);
                break;

            case 'subscription.updated':
                await handleSubscriptionUpdated(payload);
                break;

            case 'subscription.cancelled':
                await handleSubscriptionCancelled(payload);
                break;

            case 'order.created':
                await handleOrderCreated(payload);
                break;

            default:
                log.warn(`Unhandled event type: ${eventType}`);
                break;
        }

        // Mark event as processed
        await prisma.paymentEvent.update({
            where: { providerId },
            data: { processed: true }
        });

        log.info(`Successfully processed event ${providerId}`);

    } catch (error) {
        log.error(`Processing Error for ${providerId}`, error instanceof Error ? error.message : String(error));
        throw error; // Re-throw to trigger BullMQ retry
    }
}

/**
 * Handle checkout updated events
 */
async function handleCheckoutUpdated(payload: PolarWebhookPayload): Promise<void> {
    const checkout = payload.data;
    const checkoutId = checkout.id;
    const status = checkout.attributes.status as string;
    const url = checkout.attributes.url as string | null;

    // Update or create Checkout record
    await prisma.checkout.upsert({
        where: { id: checkoutId },
        update: {
            status,
            url,
            updatedAt: new Date()
        },
        create: {
            id: checkoutId,
            userId: '', // This should be set when checkout is created
            status,
            url,
        }
    });

    log.info(`Updated checkout ${checkoutId} with status ${status}`);
}/**
 * Handle subscription created events
 */
async function handleSubscriptionCreated(payload: PolarWebhookPayload): Promise<void> {
    const subscription = payload.data;
    const subscriptionId = subscription.id;
    const attributes = subscription.attributes;

    log.info(`Processing subscription creation: ${subscriptionId}`);

    // Here you would typically:
    // 1. Find the user associated with this subscription
    // 2. Update user's subscription status
    // 3. Create subscription record if needed

    // This is a placeholder - implement based on your specific business logic
    log.info(`Subscription ${subscriptionId} created with status ${attributes.status}`);
}

/**
 * Handle subscription updated events
 */
async function handleSubscriptionUpdated(payload: PolarWebhookPayload): Promise<void> {
    const subscription = payload.data;
    const subscriptionId = subscription.id;
    const attributes = subscription.attributes;

    log.info(`Processing subscription update: ${subscriptionId}`);

    // Update user's subscription status based on the new status
    // This is a placeholder - implement based on your specific business logic
    log.info(`Subscription ${subscriptionId} updated with status ${attributes.status}`);
}

/**
 * Handle subscription cancelled events
 */
async function handleSubscriptionCancelled(payload: PolarWebhookPayload): Promise<void> {
    const subscription = payload.data;
    const subscriptionId = subscription.id;

    log.info(`Processing subscription cancellation: ${subscriptionId}`);

    // Update user's subscription status to cancelled
    // This is a placeholder - implement based on your specific business logic
    log.info(`Subscription ${subscriptionId} cancelled`);
}

/**
 * Handle order created events (completed purchases)
 */
async function handleOrderCreated(payload: PolarWebhookPayload): Promise<void> {
    const order = payload.data;
    const orderId = order.id;
    const attributes = order.attributes;

    log.info(`Processing order creation: ${orderId}`);

    // Create invoice record for completed purchase
    // This is a placeholder - implement based on your specific business logic
    const amount = attributes.amount || 0;
    const currency = attributes.currency || 'USD';

    log.info(`Order ${orderId} created with amount ${amount} ${currency}`);
}

// Create and start the worker with enhanced configuration
const worker = new Worker('polar-events', processPolarEvent, {
    connection,
    concurrency: ENV.NODE_ENV === 'production' ? 10 : 5, // More concurrent jobs in production
});

// Worker event handlers with enhanced logging
worker.on('completed', (job) => {
    log.info(`✅ Job ${job.id} completed successfully in ${Date.now() - job.processedOn!}ms`);
});

worker.on('failed', (job, err) => {
    log.error(`❌ Job ${job?.id} failed after ${job?.attemptsMade}/${job?.opts.attempts} attempts:`, err);

    // Log additional context for debugging
    if (job?.data) {
        log.error(`Failed job data:`, JSON.stringify(job.data, null, 2));
    }
});

worker.on('error', (err) => {
    if (err && (err.message || err.stack || Object.keys(err).length > 0)) {
        log.error('🔥 Worker error:', err instanceof Error ? err.message : JSON.stringify(err));
    } else {
        log.debug('Worker Event', 'Empty worker error event (likely connection keepalive)');
    }
});

worker.on('stalled', (jobId) => {
    log.warn(`⏰ Job ${jobId} stalled`);
});

// Graceful shutdown handling
process.on('SIGTERM', async () => {
    log.info('🔄 Gracefully shutting down worker...');
    await worker.close();
    process.exit(0);
});

process.on('SIGINT', async () => {
    log.info('🔄 Gracefully shutting down worker...');
    await worker.close();
    process.exit(0);
});

log.service('Polar Webhook Worker', 'Started with enhanced monitoring \ud83d\ude80');

export default worker;