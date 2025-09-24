import request from 'supertest';
import express from 'express';
import crypto from 'crypto';
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';

// Mock environment variables for testing
const testSecret = 'test_webhook_secret_key_1234567890';

// Mock the modules before importing the middleware and controller
vi.mock('../src/config/db/prisma', () => ({
    default: {
        paymentEvent: {
            findFirst: vi.fn(),
            findUnique: vi.fn(),
            create: vi.fn(),
            update: vi.fn(),
        },
        subscription: {
            create: vi.fn(),
            update: vi.fn(),
            findUnique: vi.fn(),
        },
        user: {
            update: vi.fn(),
            findUnique: vi.fn(),
        },
        subscriptionInvoice: {
            create: vi.fn(),
        },
    },
}));

vi.mock('../src/lib/queue', () => ({
    queue: {
        add: vi.fn().mockResolvedValue({
            id: 'mock-job-123',
        }),
    },
}));

// Mock environment validation
vi.mock('../src/validations/envSchema', () => ({
    ENV: {
        POLAR_WEBHOOK_SECRET: testSecret,
        POLAR_API_KEY: 'test_api_key',
        POLAR_BASE_URL: 'https://api.polar.sh',
        REDIS_URL: 'redis://localhost:6379',
    },
}));

// Helper function to create HMAC signature for testing
function createSignature(payload: string, secret: string): string {
    const hmac = crypto.createHmac('sha256', secret);
    hmac.update(payload, 'utf8');
    return hmac.digest('hex');
}

// Import the mocked prisma instance
import prisma from '../src/config/db/prisma';

// Now import the actual implementations after mocking dependencies
const { rawBodyParser, verifyPolarSignature } = await import('../src/middleware/polar-webhook-middleware');
const { polarWebhookHandler } = await import('../src/controllers/polar-webhook-controller');// Test Express app setup
const createTestApp = () => {
    const app = express();

    // Use raw body parser
    app.use('/webhooks/polar', rawBodyParser);

    // Store raw body for signature verification (mimics the middleware)
    app.use('/webhooks/polar', (req: express.Request & { rawBody?: Buffer }, _res: express.Response, next: express.NextFunction) => {
        if (Buffer.isBuffer(req.body)) {
            req.rawBody = req.body;
            // Parse JSON for easier handling in controllers
            try {
                req.body = JSON.parse(req.body.toString());
            } catch (error) {
                console.error('Failed to parse webhook JSON body:', error);
            }
        }
        next();
    });

    // Apply signature verification and handler
    app.use('/webhooks/polar', verifyPolarSignature, polarWebhookHandler);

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

    afterEach(() => {
        vi.clearAllMocks();
    }); describe('Webhook Signature Verification', () => {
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

            vi.mocked(prisma.paymentEvent.findUnique).mockResolvedValue(null);
            vi.mocked(prisma.paymentEvent.create).mockResolvedValue({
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
                .set('Polar-Webhook-Signature', validSignature)
                .set('Content-Type', 'application/json')
                .send(payload);

            expect(response.status).toBe(200);
            expect(response.body).toEqual({
                message: 'Webhook received and queued for processing',
                eventId: 'evt_test_123'
            });
        });

        it('should reject invalid signature', async () => {
            const payload = JSON.stringify({
                id: 'evt_test_123',
                type: 'subscription.created'
            });

            // Create a valid hex string but with wrong content (64 chars for SHA256)
            const invalidSignature = 'a'.repeat(64); // 64 character hex string but wrong content

            const response = await request(app)
                .post('/webhooks/polar')
                .set('Polar-Webhook-Signature', invalidSignature)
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
                error: 'Missing webhook signature'
            });
        });

        it('should reject signature with wrong secret', async () => {
            const payload = JSON.stringify({
                id: 'evt_test_123',
                type: 'subscription.created'
            });

            const wrongSecretSignature = createSignature(payload, 'wrong_secret');

            const response = await request(app)
                .post('/webhooks/polar')
                .set('Polar-Webhook-Signature', wrongSecretSignature)
                .set('Content-Type', 'application/json')
                .send(payload);

            expect(response.status).toBe(401);
            expect(response.body).toEqual({
                error: 'Invalid webhook signature'
            });
        });
    });

    describe('Event Idempotency', () => {
        it('should process new event', async () => {
            const payload = JSON.stringify({
                id: 'evt_new_123',
                type: 'subscription.created',
                data: {
                    id: 'sub_123',
                    status: 'active',
                    customer_id: 'cus_123'
                }
            });

            const validSignature = createSignature(payload, testSecret);

            // Mock: event doesn't exist yet
            vi.mocked(prisma.paymentEvent.findUnique).mockResolvedValue(null);
            vi.mocked(prisma.paymentEvent.create).mockResolvedValue({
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
                .set('Polar-Webhook-Signature', validSignature)
                .set('Content-Type', 'application/json')
                .send(payload);

            expect(response.status).toBe(200);
            expect(prisma.paymentEvent.create).toHaveBeenCalledWith({
                data: {
                    providerId: 'evt_new_123',
                    eventType: 'subscription.created',
                    payload: {
                        id: 'evt_new_123',
                        type: 'subscription.created',
                        data: {
                            id: 'sub_123',
                            status: 'active',
                            customer_id: 'cus_123'
                        }
                    },
                    processed: false,
                }
            });
        });

        it('should be idempotent for duplicate events', async () => {
            const payload = JSON.stringify({
                id: 'evt_duplicate_123',
                type: 'subscription.created',
                data: {
                    id: 'sub_123',
                    status: 'active',
                    customer_id: 'cus_123'
                }
            });

            const validSignature = createSignature(payload, testSecret);

            // Mock: event already exists
            vi.mocked(prisma.paymentEvent.findUnique).mockResolvedValue({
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
                .set('Polar-Webhook-Signature', validSignature)
                .set('Content-Type', 'application/json')
                .send(payload);

            expect(response.status).toBe(200);
            expect(response.body).toEqual({
                message: 'Event already processed'
            });

            // Should not create a new event
            expect(prisma.paymentEvent.create).not.toHaveBeenCalled();
        });
    });

    describe('Event Processing', () => {
        it('should handle subscription.created event', async () => {
            const payload = JSON.stringify({
                id: 'evt_sub_created_123',
                type: 'subscription.created',
                data: {
                    id: 'sub_123',
                    status: 'active',
                    customer_id: 'cus_123',
                    current_period_start: '2023-01-01T00:00:00Z',
                    current_period_end: '2023-02-01T00:00:00Z',
                    metadata: {
                        user_id: 'user_123'
                    }
                }
            });

            const validSignature = createSignature(payload, testSecret);

            vi.mocked(prisma.paymentEvent.findUnique).mockResolvedValue(null);
            vi.mocked(prisma.paymentEvent.create).mockResolvedValue({
                id: 'payment_evt_sub_created_123',
                providerId: 'evt_sub_created_123',
                eventType: 'subscription.created',
                payload: payload,
                processed: false,
                createdAt: new Date(),
                updatedAt: new Date(),
            });

            const response = await request(app)
                .post('/webhooks/polar')
                .set('Polar-Webhook-Signature', validSignature)
                .set('Content-Type', 'application/json')
                .send(payload);

            expect(response.status).toBe(200);
            expect(prisma.paymentEvent.create).toHaveBeenCalledWith({
                data: {
                    providerId: 'evt_sub_created_123',
                    eventType: 'subscription.created',
                    payload: {
                        id: 'evt_sub_created_123',
                        type: 'subscription.created',
                        data: {
                            id: 'sub_123',
                            status: 'active',
                            customer_id: 'cus_123',
                            current_period_start: '2023-01-01T00:00:00Z',
                            current_period_end: '2023-02-01T00:00:00Z',
                            metadata: {
                                user_id: 'user_123'
                            }
                        }
                    },
                    processed: false,
                }
            });
        });

        it('should handle checkout.updated event', async () => {
            const payload = JSON.stringify({
                id: 'evt_checkout_updated_123',
                type: 'checkout.updated',
                data: {
                    id: 'checkout_123',
                    status: 'confirmed',
                    total_amount: 2999,
                    currency: 'USD',
                    customer_id: 'cus_123',
                    metadata: {
                        user_id: 'user_123'
                    }
                }
            });

            const validSignature = createSignature(payload, testSecret);

            vi.mocked(prisma.paymentEvent.findUnique).mockResolvedValue(null);
            vi.mocked(prisma.paymentEvent.create).mockResolvedValue({
                id: 'payment_evt_checkout_updated_123',
                providerId: 'evt_checkout_updated_123',
                eventType: 'checkout.updated',
                payload: payload,
                processed: false,
                createdAt: new Date(),
                updatedAt: new Date(),
            });

            const response = await request(app)
                .post('/webhooks/polar')
                .set('Polar-Webhook-Signature', validSignature)
                .set('Content-Type', 'application/json')
                .send(payload);

            expect(response.status).toBe(200);
            expect(prisma.paymentEvent.create).toHaveBeenCalledWith({
                data: {
                    providerId: 'evt_checkout_updated_123',
                    eventType: 'checkout.updated',
                    payload: {
                        id: 'evt_checkout_updated_123',
                        type: 'checkout.updated',
                        data: {
                            id: 'checkout_123',
                            status: 'confirmed',
                            total_amount: 2999,
                            currency: 'USD',
                            customer_id: 'cus_123',
                            metadata: {
                                user_id: 'user_123'
                            }
                        }
                    },
                    processed: false,
                }
            });
        });

        it('should handle order.paid event', async () => {
            const payload = JSON.stringify({
                id: 'evt_order_paid_123',
                type: 'order.paid',
                data: {
                    id: 'order_123',
                    status: 'paid',
                    total_amount: 2999,
                    currency: 'USD',
                    customer_id: 'cus_123',
                    subscription_id: 'sub_123',
                    metadata: {
                        user_id: 'user_123'
                    }
                }
            });

            const validSignature = createSignature(payload, testSecret);

            vi.mocked(prisma.paymentEvent.findUnique).mockResolvedValue(null);
            vi.mocked(prisma.paymentEvent.create).mockResolvedValue({
                id: 'payment_evt_order_paid_123',
                providerId: 'evt_order_paid_123',
                eventType: 'order.paid',
                payload: payload,
                processed: false,
                createdAt: new Date(),
                updatedAt: new Date(),
            });

            const response = await request(app)
                .post('/webhooks/polar')
                .set('Polar-Webhook-Signature', validSignature)
                .set('Content-Type', 'application/json')
                .send(payload);

            expect(response.status).toBe(200);
            expect(prisma.paymentEvent.create).toHaveBeenCalledWith({
                data: {
                    providerId: 'evt_order_paid_123',
                    eventType: 'order.paid',
                    payload: {
                        id: 'evt_order_paid_123',
                        type: 'order.paid',
                        data: {
                            id: 'order_123',
                            status: 'paid',
                            total_amount: 2999,
                            currency: 'USD',
                            customer_id: 'cus_123',
                            subscription_id: 'sub_123',
                            metadata: {
                                user_id: 'user_123'
                            }
                        }
                    },
                    processed: false,
                }
            });
        });
    });

    describe('Error Handling', () => {
        const createSignature = (payload: string, secret: string): string => {
            return crypto.createHmac('sha256', secret).update(payload).digest('hex');
        };

        it('should handle malformed JSON payload', async () => {
            const malformedPayload = '{"id": "evt_123", "type": "subscription.created", invalid}';
            const validSignature = createSignature(malformedPayload, testSecret);

            const response = await request(app)
                .post('/webhooks/polar')
                .set('Polar-Webhook-Signature', validSignature)
                .set('Content-Type', 'application/json')
                .send(malformedPayload);

            expect(response.status).toBe(400);
        });

        it('should handle database error gracefully', async () => {
            const payload = JSON.stringify({
                id: 'evt_db_error_123',
                type: 'subscription.created',
                data: {
                    id: 'sub_123',
                    status: 'active'
                }
            });

            const validSignature = createSignature(payload, testSecret);

            // Mock database error
            vi.mocked(prisma.paymentEvent.findUnique).mockRejectedValue(new Error('Database connection failed'));

            const response = await request(app)
                .post('/webhooks/polar')
                .set('Polar-Webhook-Signature', validSignature)
                .set('Content-Type', 'application/json')
                .send(payload);

            expect(response.status).toBe(500);
        });

        it('should handle missing event ID', async () => {
            const payload = JSON.stringify({
                type: 'subscription.created',
                data: {
                    id: 'sub_123',
                    status: 'active'
                }
            });

            const validSignature = createSignature(payload, testSecret);

            const response = await request(app)
                .post('/webhooks/polar')
                .set('Polar-Webhook-Signature', validSignature)
                .set('Content-Type', 'application/json')
                .send(payload);

            expect(response.status).toBe(400);
            expect(response.body).toEqual({
                error: 'Invalid webhook payload'
            });
        });

        it('should handle missing event type', async () => {
            const payload = JSON.stringify({
                id: 'evt_123',
                data: {
                    id: 'sub_123',
                    status: 'active'
                }
            });

            const validSignature = createSignature(payload, testSecret);

            const response = await request(app)
                .post('/webhooks/polar')
                .set('Polar-Webhook-Signature', validSignature)
                .set('Content-Type', 'application/json')
                .send(payload);

            expect(response.status).toBe(400);
            expect(response.body).toEqual({
                error: 'Invalid webhook payload'
            });
        });
    });

    describe('Raw Body Preservation', () => {
        it('should preserve raw body for signature verification', async () => {
            const payload = JSON.stringify({
                id: 'evt_raw_body_123',
                type: 'subscription.created',
                data: { id: 'sub_123' }
            });

            const validSignature = createSignature(payload, testSecret);

            vi.mocked(prisma.paymentEvent.findUnique).mockResolvedValue(null);
            vi.mocked(prisma.paymentEvent.create).mockResolvedValue({
                id: 'payment_evt_raw_body_123',
                providerId: 'evt_raw_body_123',
                eventType: 'subscription.created',
                payload: payload,
                processed: false,
                createdAt: new Date(),
                updatedAt: new Date(),
            });

            const response = await request(app)
                .post('/webhooks/polar')
                .set('Polar-Webhook-Signature', validSignature)
                .set('Content-Type', 'application/json')
                .send(payload);

            expect(response.status).toBe(200);
            // The test passing means the raw body was correctly preserved and used for signature verification
        });

        it('should fail signature verification with modified body', async () => {
            const originalPayload = JSON.stringify({
                id: 'evt_modified_123',
                type: 'subscription.created'
            });

            // Create signature for original payload
            const signatureForOriginal = createSignature(originalPayload, testSecret);

            // Send different payload but with signature for original
            const modifiedPayload = JSON.stringify({
                id: 'evt_modified_456', // Different ID
                type: 'subscription.created'
            });

            const response = await request(app)
                .post('/webhooks/polar')
                .set('Polar-Webhook-Signature', signatureForOriginal)
                .set('Content-Type', 'application/json')
                .send(modifiedPayload);

            expect(response.status).toBe(401);
            expect(response.body).toEqual({
                error: 'Invalid webhook signature'
            });
        });
    });
});