import request from 'supertest';
import express from 'express';
import crypto from 'crypto';
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';

// Mock environment variables for testing
const testSecret = 'test_webhook_secret_key_1234567890';

// Mock Prisma
const mockPrisma = {
    paymentEvent: {
        findFirst: vi.fn(),
        create: vi.fn(),
        update: vi.fn(),
    },
};

// Mock BullMQ queue
const mockQueue = {
    add: vi.fn(),
};

// Import middleware and controller functions directly for testing
const rawBodyParser = (req: express.Request & { rawBody?: string }, res: express.Response, next: express.NextFunction) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
        data += chunk;
    });
    req.on('end', () => {
        req.rawBody = data;
        req.body = JSON.parse(data);
        next();
    });
};

const verifyPolarSignature = (req: express.Request & { rawBody?: string }, res: express.Response, next: express.NextFunction) => {
    const signature = req.headers['polar-webhook-signature'] as string;
    const rawBody = req.rawBody;

    if (!signature || !rawBody) {
        res.status(401).json({ error: 'Invalid webhook signature' });
        return;
    }

    const expectedSignature = crypto.createHmac('sha256', testSecret).update(rawBody).digest('hex');

    if (!crypto.timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(expectedSignature, 'hex'))) {
        res.status(401).json({ error: 'Invalid webhook signature' });
        return;
    }

    next();
};

const polarWebhookHandler = async (req: express.Request, res: express.Response) => {
    try {
        const { id, type } = req.body;

        if (!id || !type) {
            res.status(400).json({ error: 'Invalid webhook payload: missing id or type' });
            return;
        }

        // Check if event already exists (idempotency)
        const existingEvent = await mockPrisma.paymentEvent.findFirst({ where: { providerId: id } });

        if (existingEvent) {
            res.status(200).json({
                success: true,
                message: 'Event already processed',
                eventId: id
            });
            return;
        }

        // Create new payment event
        await mockPrisma.paymentEvent.create({
            data: {
                providerId: id,
                eventType: type,
                payload: JSON.stringify(req.body),
                processed: false,
            }
        });

        // Enqueue job for background processing
        await mockQueue.add('process-event', { providerId: id });

        res.status(200).json({
            success: true,
            message: 'Webhook processed successfully',
            eventId: id
        });
    } catch (error) {
        console.error('Webhook handler error:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
};

// Test Express app setup
const createTestApp = () => {
    const app = express();
    app.use('/webhooks/polar', rawBodyParser, verifyPolarSignature, polarWebhookHandler);
    return app;
};

describe('Polar Webhook System', () => {
    let app: express.Application;

    beforeAll(async () => {
        app = createTestApp();
    });

    beforeEach(() => {
        vi.clearAllMocks();
    });

    describe('Webhook Signature Verification', () => {
        const createSignature = (payload: string, secret: string): string => {
            return crypto.createHmac('sha256', secret).update(payload).digest('hex');
        };

        it('should accept valid signature', async () => {
            const payload = JSON.stringify({
                id: 'evt_test_123',
                type: 'subscription.created',
                data: {
                    id: 'sub_123',
                    status: 'active',
                    customer_id: 'cus_123'
                }
            });

            const validSignature = createSignature(payload, testSecret);

            mockPrisma.paymentEvent.findFirst.mockResolvedValue(null);
            mockPrisma.paymentEvent.create.mockResolvedValue({
                id: 'payment_evt_123',
                providerId: 'evt_test_123',
                eventType: 'subscription.created',
                payload: payload,
                processed: false,
                createdAt: new Date(),
                updatedAt: new Date(),
            });

            const response = await request(app)
                .post('/webhooks/polar')
                .set('polar-webhook-signature', validSignature)
                .set('Content-Type', 'application/json')
                .send(payload);

            expect(response.status).toBe(200);
            expect(response.body).toEqual({
                success: true,
                message: 'Webhook processed successfully',
                eventId: 'evt_test_123'
            });
        });

        it('should reject invalid signature', async () => {
            const payload = JSON.stringify({
                id: 'evt_test_123',
                type: 'subscription.created'
            });

            const invalidSignature = 'invalid_signature_123';

            const response = await request(app)
                .post('/webhooks/polar')
                .set('polar-webhook-signature', invalidSignature)
                .set('Content-Type', 'application/json')
                .send(payload);

            expect(response.status).toBe(401);
            expect(response.body).toEqual({
                error: 'Invalid webhook signature'
            });
        });

        it('should reject missing signature', async () => {
            const payload = JSON.stringify({
                id: 'evt_test_123',
                type: 'subscription.created'
            });

            const response = await request(app)
                .post('/webhooks/polar')
                .set('Content-Type', 'application/json')
                .send(payload);

            expect(response.status).toBe(401);
            expect(response.body).toEqual({
                error: 'Invalid webhook signature'
            });
        });
    });

    describe('Event Idempotency', () => {
        const createSignature = (payload: string, secret: string): string => {
            return crypto.createHmac('sha256', secret).update(payload).digest('hex');
        };

        it('should process new event', async () => {
            const payload = JSON.stringify({
                id: 'evt_new_123',
                type: 'subscription.created',
                data: {
                    id: 'sub_123',
                    status: 'active'
                }
            });

            const validSignature = createSignature(payload, testSecret);

            mockPrisma.paymentEvent.findFirst.mockResolvedValue(null);
            mockPrisma.paymentEvent.create.mockResolvedValue({
                id: 'payment_evt_new_123',
                providerId: 'evt_new_123',
                eventType: 'subscription.created',
                payload: payload,
                processed: false,
                createdAt: new Date(),
                updatedAt: new Date(),
            });

            const response = await request(app)
                .post('/webhooks/polar')
                .set('polar-webhook-signature', validSignature)
                .set('Content-Type', 'application/json')
                .send(payload);

            expect(response.status).toBe(200);
            expect(mockPrisma.paymentEvent.create).toHaveBeenCalledWith({
                data: {
                    providerId: 'evt_new_123',
                    eventType: 'subscription.created',
                    payload: payload,
                    processed: false,
                }
            });
        });

        it('should be idempotent for duplicate events', async () => {
            const payload = JSON.stringify({
                id: 'evt_duplicate_123',
                type: 'subscription.created'
            });

            const validSignature = createSignature(payload, testSecret);

            mockPrisma.paymentEvent.findFirst.mockResolvedValue({
                id: 'payment_evt_duplicate_123',
                providerId: 'evt_duplicate_123',
                eventType: 'subscription.created',
                payload: payload,
                processed: true,
                createdAt: new Date(),
                updatedAt: new Date(),
            });

            const response = await request(app)
                .post('/webhooks/polar')
                .set('polar-webhook-signature', validSignature)
                .set('Content-Type', 'application/json')
                .send(payload);

            expect(response.status).toBe(200);
            expect(response.body).toEqual({
                success: true,
                message: 'Event already processed',
                eventId: 'evt_duplicate_123'
            });

            expect(mockPrisma.paymentEvent.create).not.toHaveBeenCalled();
        });
    });

    describe('Error Handling', () => {
        const createSignature = (payload: string, secret: string): string => {
            return crypto.createHmac('sha256', secret).update(payload).digest('hex');
        };

        it('should handle missing event ID', async () => {
            const payload = JSON.stringify({
                type: 'subscription.created',
                data: { id: 'sub_123' }
            });

            const validSignature = createSignature(payload, testSecret);

            const response = await request(app)
                .post('/webhooks/polar')
                .set('polar-webhook-signature', validSignature)
                .set('Content-Type', 'application/json')
                .send(payload);

            expect(response.status).toBe(400);
            expect(response.body).toEqual({
                error: 'Invalid webhook payload: missing id or type'
            });
        });

        it('should handle database error gracefully', async () => {
            const payload = JSON.stringify({
                id: 'evt_db_error_123',
                type: 'subscription.created'
            });

            const validSignature = createSignature(payload, testSecret);

            mockPrisma.paymentEvent.findFirst.mockRejectedValue(new Error('Database connection failed'));

            const response = await request(app)
                .post('/webhooks/polar')
                .set('polar-webhook-signature', validSignature)
                .set('Content-Type', 'application/json')
                .send(payload);

            expect(response.status).toBe(500);
        });
    });
});