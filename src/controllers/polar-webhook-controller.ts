import { Request, Response } from 'express';
import prisma from '@/config/db/prisma';
import { queue, PolarJobData } from '@/lib/queue';
import log from '@/utils/chalkLogger';
import { PolarWebhookRequest } from '@/middleware/polar-webhook-middleware';

/**
 * Interface for Polar webhook event
 */
interface PolarWebhookEvent {
    id: string;
    type: string;
    data: {
        id: string;
        type: string;
        attributes: Record<string, unknown>;
        relationships?: Record<string, unknown>;
    };
    created_at: string;
    [key: string]: unknown; // Allow additional properties
}/**
 * Handle Polar webhook events with idempotent processing
 * @param req - Express request with webhook payload
 * @param res - Express response
 */
export async function polarWebhookHandler(
    req: PolarWebhookRequest,
    res: Response
): Promise<void> {
    try {
        const event = req.body as PolarWebhookEvent;

        if (!event || !event.id || !event.type) {
            log.warn('Invalid webhook payload received from Polar');
            res.status(400).json({ error: 'Invalid webhook payload' });
            return;
        }

        const providerId = event.id;
        const eventType = event.type;

        log.info(`Processing Polar webhook event: ${eventType} (${providerId})`);

        // Check if event already exists (idempotency)
        const existingEvent = await prisma.paymentEvent.findUnique({
            where: { providerId }
        });

        if (existingEvent) {
            log.info(`Event ${providerId} already processed, returning 200`);
            res.status(200).json({ message: 'Event already processed' });
            return;
        }

        // Create PaymentEvent record
        await prisma.paymentEvent.create({
            data: {
                providerId,
                eventType,
                payload: JSON.parse(JSON.stringify(event)),
                processed: false,
            }
        });

        log.info(`Created PaymentEvent record for ${providerId}`);        // Enqueue background job for processing
        const jobData: PolarJobData = {
            providerId,
            eventType
        };

        const job = await queue.add('process-polar-event', jobData, {
            jobId: providerId, // Use providerId as job ID for uniqueness
            delay: 0,
        });

        log.info(`Enqueued job ${job.id} for event ${providerId}`);

        // Return success immediately
        res.status(200).json({
            message: 'Webhook received and queued for processing',
            eventId: providerId
        });

    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error occurred';
        log.error('Error processing Polar webhook:', errorMessage);

        // Return 500 to let Polar know something went wrong and retry
        res.status(500).json({
            error: 'Internal server error processing webhook'
        });
    }
}

/**
 * Get webhook processing status (for debugging/admin)
 */
export async function getWebhookStatus(
    req: Request,
    res: Response
): Promise<void> {
    try {
        const { eventId } = req.params;

        const paymentEvent = await prisma.paymentEvent.findUnique({
            where: { providerId: eventId }
        });

        if (!paymentEvent) {
            res.status(404).json({ error: 'Event not found' });
            return;
        }

        res.json({
            eventId: paymentEvent.providerId,
            eventType: paymentEvent.eventType,
            processed: paymentEvent.processed,
            createdAt: paymentEvent.createdAt,
            updatedAt: paymentEvent.updatedAt
        });

    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error occurred';
        log.error('Error getting webhook status:', errorMessage);
        res.status(500).json({ error: 'Internal server error' });
    }
}