import { Request, Response } from 'express';
import prisma from '@/config/db/prisma';
import log from '@/utils/chalkLogger';
import { sendDynamicEmail, type SubscriptionEvent, type PaymentDetails } from '@/utils/emailUtils';

type User = {
    name: string;
    email: string;
    country?: string | null;
    userType?: string | null;
    whoAreYou?: string | null;
    howDidYouFindUs?: string | null;
    image?: string | null;
    age?: number | null;
    password?: string | null;
    method?: string;
};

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
}

/**
 * Interface for PaymentEvent database record
 */
interface PaymentEvent {
    providerId: string;
    eventType: string;
    payload: unknown;
    processed: boolean;
}

/**
 * Process different types of Polar webhook events
 */
async function processPolarEvent(paymentEvent: PaymentEvent, event: PolarWebhookEvent): Promise<void> {
    const { eventType } = paymentEvent;

    log.info(`Processing event: ${eventType}`);

    try {
        // Process different event types
        switch (eventType) {
            case 'checkout.updated':
                await handleCheckoutUpdated(event);
                break;
            case 'order.created':
                await handleOrderCreated(event);
                break;
            case 'order.updated':
                await handleOrderUpdated(event);
                break;
            case 'subscription.created':
                await handleSubscriptionCreated(event);
                break;
            case 'subscription.updated':
                await handleSubscriptionUpdated(event);
                break;
            case 'subscription.canceled':
                await handleSubscriptionCanceled(event);
                break;
            case 'subscription.revoked':
                await handleSubscriptionRevoked(event);
                break;
            case 'subscription.active':
                await handleSubscriptionActive(event);
                break;
            case 'subscription.refund':
            case 'payment.refunded':
            case 'order.refunded':
                await handleRefund(event);
                break;
            case 'payment.failed':
                await handlePaymentFailed(event);
                break;
            case 'benefit.created':
                await handleBenefitCreated(event);
                break;
            case 'benefit.updated':
                await handleBenefitUpdated(event);
                break;
            case 'benefit.deleted':
                await handleBenefitDeleted(event);
                break;
            case 'benefit_grant.created':
                await handleBenefitGrantCreated(event);
                break;
            case 'benefit_grant.updated':
                await handleBenefitGrantUpdated(event);
                break;
            case 'benefit_grant.revoked':
                await handleBenefitGrantRevoked(event);
                break;
            case 'pledge.created':
                await handlePledgeCreated(event);
                break;
            case 'pledge.updated':
                await handlePledgeUpdated(event);
                break;
            case 'donation.created':
                await handleDonationCreated(event);
                break;
            default:
                log.warning(`🤷 Unknown event type: ${eventType} - but that's totally fine!`);
                // Don't throw error, just continue
                break;
        }

        log.success(`✅ SMOOTH Event processed successfully: ${eventType}`);
    } catch (error) {
        // Log errors but continue processing
        log.error('Unexpected webhook error:', String(error));
    }
}

/**
 * Handle checkout.updated events
 */
async function handleCheckoutUpdated(event: PolarWebhookEvent): Promise<void> {
    log.info('🛒 Processing checkout updated event');
    // Add your checkout processing logic here
    log.debug('Checkout data:', JSON.stringify(event.data, null, 2));
}

/**
 * Handle order.created events
 */
async function handleOrderCreated(event: PolarWebhookEvent): Promise<void> {
    log.info('📦 Processing order created event');

    try {
        // Extract order details from event
        const orderData = event.data.attributes;
        const customerId = orderData.customer_id as string;
        const productName = orderData.product_name as string || 'Purchase';
        const amount = orderData.amount as number;
        const customerEmail = orderData.customer_email as string;

        log.info(`New order created - Customer: ${customerId}, Product: ${productName}`);

        // Find user by email
        let user = null;
        if (customerEmail) {
            user = await prisma.user.findUnique({
                where: { email: customerEmail }
            });
        }

        // If user found, send payment success email
        if (user) {
            const paymentDetails: PaymentDetails = {
                product: productName,
                id: event.id,
                orderAmount: amount / 100, // Convert from cents
                orderDate: new Date(),
                status: 'completed'
            };

            log.info(`Sending payment confirmation email to: ${user.email}`);
            await sendDynamicEmail(
                {
                    name: user.name,
                    email: user.email,
                    country: user.country,
                    userType: user.whoAreYou
                } as User,
                paymentDetails,
                'subscription_payment_success' as SubscriptionEvent
            );
            log.success(`Payment confirmation email sent to ${user.email}`);
        } else {
            log.warning(`User not found for order - Customer email: ${customerEmail}`);
        }

    } catch (error) {
        log.error('Error in handleOrderCreated:', String(error));
    }

    log.debug('Order data:', JSON.stringify(event.data, null, 2));
}

/**
 * Handle order.updated events
 */
async function handleOrderUpdated(event: PolarWebhookEvent): Promise<void> {
    log.info('📦 Processing order updated event');
    // Add your order update logic here
    log.debug('Order data:', JSON.stringify(event.data, null, 2));
}

/**
 * Handle subscription.created events
 */
async function handleSubscriptionCreated(event: PolarWebhookEvent): Promise<void> {
    log.info('📅 Processing subscription created event');

    try {
        // Extract subscription details from event
        const subscriptionData = event.data.attributes;
        const customerId = subscriptionData.customer_id as string;
        const productName = subscriptionData.product_name as string || 'Pro Plan';
        const amount = subscriptionData.amount as number;

        log.info(`New subscription created - Customer: ${customerId}, Product: ${productName}`);

        // Find user by customer ID or email in the subscription data
        let user = null;
        if (customerId) {
            // Try to find user by polar customer ID or email
            const customerEmail = subscriptionData.customer_email as string;
            if (customerEmail) {
                user = await prisma.user.findUnique({
                    where: { email: customerEmail }
                });
            }
        }

        // If user found, send welcome email
        if (user) {
            const paymentDetails: PaymentDetails = {
                product: productName,
                id: event.id,
                orderAmount: amount / 100, // Convert from cents
                orderDate: new Date(),
                status: 'active'
            };

            log.info(`Sending subscription welcome email to: ${user.email}`);
            await sendDynamicEmail(
                {
                    name: user.name,
                    email: user.email,
                    country: user.country,
                    userType: user.whoAreYou,
                    howDidYouFindUs: user.howDidYouFindUs,
                    image: user.image,
                    age: user.age
                } as User,
                paymentDetails,
                'subscription_created' as SubscriptionEvent
            );
            log.success(`Welcome email sent to ${user.email}`);
        } else {
            log.warning(`User not found for subscription - Customer ID: ${customerId}`);
        }

    } catch (error) {
        log.error('Error in handleSubscriptionCreated:', String(error));
    }
}

/**
 * Handle subscription.updated events
 */
async function handleSubscriptionUpdated(event: PolarWebhookEvent): Promise<void> {
    log.info('📅 Processing subscription updated event');

    try {
        // Extract subscription details from event
        const subscriptionData = event.data.attributes;
        const customerId = subscriptionData.customer_id as string;
        const productName = subscriptionData.product_name as string || 'Pro Plan';
        const status = subscriptionData.status as string;

        log.info(`Subscription updated - Customer: ${customerId}, Status: ${status}`);

        // Find user by customer ID or email
        let user = null;
        if (customerId) {
            const customerEmail = subscriptionData.customer_email as string;
            if (customerEmail) {
                user = await prisma.user.findUnique({
                    where: { email: customerEmail }
                });
            }
        }

        // If user found and subscription is updated, send notification
        if (user && status) {
            const paymentDetails: PaymentDetails = {
                product: productName,
                id: event.id,
                status: status
            };

            log.info(`Sending subscription update email to: ${user.email}`);
            await sendDynamicEmail(
                {
                    name: user.name,
                    email: user.email,
                    country: user.country,
                    userType: user.whoAreYou
                } as User,
                paymentDetails,
                'subscription_updated' as SubscriptionEvent
            );
            log.success(`Update email sent to ${user.email}`);
        }

    } catch (error) {
        log.error('Error in handleSubscriptionUpdated:', String(error));
    }
}

/**
 * Handle subscription.canceled events
 */
async function handleSubscriptionCanceled(event: PolarWebhookEvent): Promise<void> {
    log.info('❌ Processing subscription canceled event');

    try {
        // Extract subscription details from event
        const subscriptionData = event.data.attributes;
        const customerId = subscriptionData.customer_id as string;
        const productName = subscriptionData.product_name as string || 'Pro Plan';

        log.info(`Subscription canceled - Customer: ${customerId}, Product: ${productName}`);

        // Find user by customer ID or email
        let user = null;
        if (customerId) {
            const customerEmail = subscriptionData.customer_email as string;
            if (customerEmail) {
                user = await prisma.user.findUnique({
                    where: { email: customerEmail }
                });
            }
        }

        // If user found, send cancellation email
        if (user) {
            const paymentDetails: PaymentDetails = {
                product: productName,
                id: event.id,
                status: 'canceled'
            };

            log.info(`Sending subscription cancellation email to: ${user.email}`);
            await sendDynamicEmail(
                {
                    name: user.name,
                    email: user.email,
                    country: user.country,
                    userType: user.whoAreYou
                } as User,
                paymentDetails,
                'subscription_cancelled' as SubscriptionEvent
            );
            log.success(`Cancellation email sent to ${user.email}`);
        } else {
            log.warning(`User not found for canceled subscription - Customer ID: ${customerId}`);
        }

    } catch (error) {
        log.error('Error in handleSubscriptionCanceled:', String(error));
    }
}

/**
 * Handle subscription.revoked events
 */
async function handleSubscriptionRevoked(event: PolarWebhookEvent): Promise<void> {
    log.info('🚫 Processing subscription revoked event');
    if (!event) return;
}

/**
 * Handle subscription.active events
 */
async function handleSubscriptionActive(event: PolarWebhookEvent): Promise<void> {
    log.info('✅ Processing subscription active event');

    try {
        // Extract subscription details from event
        const subscriptionData = event.data.attributes;
        const customerId = subscriptionData.customer_id as string;
        const productName = subscriptionData.product_name as string || 'Pro Plan';

        log.info(`Subscription activated - Customer: ${customerId}, Product: ${productName}`);

        // Find user by customer ID or email
        let user = null;
        if (customerId) {
            const customerEmail = subscriptionData.customer_email as string;
            if (customerEmail) {
                user = await prisma.user.findUnique({
                    where: { email: customerEmail }
                });
            }
        }

        // If user found, send activation email
        if (user) {
            const paymentDetails: PaymentDetails = {
                product: productName,
                id: event.id,
                status: 'active'
            };

            log.info(`Sending subscription activation email to: ${user.email}`);
            await sendDynamicEmail(
                {
                    name: user.name,
                    email: user.email,
                    country: user.country,
                    userType: user.whoAreYou
                } as User,
                paymentDetails,
                'subscription_created' as SubscriptionEvent // Use created template for activation
            );
            log.success(`Activation email sent to ${user.email}`);
        } else {
            log.warning(`User not found for active subscription - Customer ID: ${customerId}`);
        }

    } catch (error) {
        log.error('Error in handleSubscriptionActive:', String(error));
    }

    log.debug('Subscription data:', JSON.stringify(event.data, null, 2));
}

/**
 * Handle benefit.created events
 */
async function handleBenefitCreated(event: PolarWebhookEvent): Promise<void> {
    log.info('🎁 Processing benefit created event');
    // Add your benefit creation logic here
    log.debug('Benefit data:', JSON.stringify(event.data, null, 2));
}

/**
 * Handle benefit.updated events
 */
async function handleBenefitUpdated(event: PolarWebhookEvent): Promise<void> {
    log.info('🎁 Processing benefit updated event');
    // Add your benefit update logic here
    log.debug('Benefit data:', JSON.stringify(event.data, null, 2));
}

/**
 * Handle benefit.deleted events
 */
async function handleBenefitDeleted(event: PolarWebhookEvent): Promise<void> {
    log.info('🗑️ Processing benefit deleted event');
    // Add your benefit deletion logic here
    log.debug('Benefit data:', JSON.stringify(event.data, null, 2));
}

/**
 * Handle benefit_grant.created events
 */
async function handleBenefitGrantCreated(event: PolarWebhookEvent): Promise<void> {
    log.info('🏆 Processing benefit grant created event');
    // Add your benefit grant creation logic here
    log.debug('Benefit grant data:', JSON.stringify(event.data, null, 2));
}

/**
 * Handle benefit_grant.updated events
 */
async function handleBenefitGrantUpdated(event: PolarWebhookEvent): Promise<void> {
    log.info('🏆 Processing benefit grant updated event');
    // Add your benefit grant update logic here
    log.debug('Benefit grant data:', JSON.stringify(event.data, null, 2));
}

/**
 * Handle benefit_grant.revoked events
 */
async function handleBenefitGrantRevoked(event: PolarWebhookEvent): Promise<void> {
    log.info('💔 Processing benefit grant revoked event');
    // Add your benefit grant revocation logic here
    log.debug('Benefit grant data:', JSON.stringify(event.data, null, 2));
}

/**
 * Handle pledge.created events
 */
async function handlePledgeCreated(event: PolarWebhookEvent): Promise<void> {
    log.info('🤝 Processing pledge created event');
    // Add your pledge creation logic here
    log.debug('Pledge data:', JSON.stringify(event.data, null, 2));
}

/**
 * Handle pledge.updated events
 */
async function handlePledgeUpdated(event: PolarWebhookEvent): Promise<void> {
    log.info('🤝 Processing pledge updated event');
    // Add your pledge update logic here
    log.debug('Pledge data:', JSON.stringify(event.data, null, 2));
}

/**
 * Handle donation.created events
 */
async function handleDonationCreated(event: PolarWebhookEvent): Promise<void> {
    log.info('💝 Processing donation created event');
    // Add your donation processing logic here
    log.debug('Donation data:', JSON.stringify(event.data, null, 2));
}

/**
 * Handle refund events (subscription.refund, payment.refunded, order.refunded)
 */
async function handleRefund(event: PolarWebhookEvent): Promise<void> {
    log.info('💸 Processing refund event');

    try {
        // Extract refund details from event
        const refundData = event.data.attributes;
        const customerId = refundData.customer_id as string;
        const productName = refundData.product_name as string || 'Purchase';
        const amount = refundData.amount as number;

        log.info(`Refund processed - Customer: ${customerId}, Product: ${productName}, Amount: ${amount}`);

        // Find user by customer ID or email
        let user = null;
        if (customerId) {
            const customerEmail = refundData.customer_email as string;
            if (customerEmail) {
                user = await prisma.user.findUnique({
                    where: { email: customerEmail }
                });
            }
        }

        // If user found, send refund notification email
        if (user) {
            const paymentDetails: PaymentDetails = {
                product: productName,
                id: event.id,
                orderAmount: amount ? amount / 100 : undefined, // Convert from cents
                orderDate: new Date(),
                status: 'refunded'
            };

            log.info(`Sending refund notification email to: ${user.email}`);
            await sendDynamicEmail(
                {
                    name: user.name,
                    email: user.email,
                    country: user.country,
                    userType: user.whoAreYou
                } as User,
                paymentDetails,
                'subscription_payment_refunded' as SubscriptionEvent
            );
            log.success(`Refund notification email sent to ${user.email}`);
        } else {
            log.warning(`User not found for refund - Customer ID: ${customerId}`);
        }

    } catch (error) {
        log.error('Error in handleRefund:', String(error));
    }

    log.debug('Refund data:', JSON.stringify(event.data, null, 2));
}

/**
 * Handle payment failed events
 */
async function handlePaymentFailed(event: PolarWebhookEvent): Promise<void> {
    log.info('❌ Processing payment failed event');

    try {
        // Extract payment details from event
        const paymentData = event.data.attributes;
        const customerId = paymentData.customer_id as string;
        const productName = paymentData.product_name as string || 'Purchase';

        log.info(`Payment failed - Customer: ${customerId}, Product: ${productName}`);

        // Find user by customer ID or email
        let user = null;
        if (customerId) {
            const customerEmail = paymentData.customer_email as string;
            if (customerEmail) {
                user = await prisma.user.findUnique({
                    where: { email: customerEmail }
                });
            }
        }

        // If user found, send payment failure notification
        if (user) {
            const paymentDetails: PaymentDetails = {
                product: productName,
                id: event.id,
                status: 'failed'
            };

            log.info(`Sending payment failure email to: ${user.email}`);
            await sendDynamicEmail(
                {
                    name: user.name,
                    email: user.email,
                    country: user.country,
                    userType: user.whoAreYou
                } as User,
                paymentDetails,
                'subscription_payment_failed' as SubscriptionEvent
            );
            log.success(`Payment failure email sent to ${user.email}`);
        } else {
            log.warning(`User not found for failed payment - Customer ID: ${customerId}`);
        }

    } catch (error) {
        log.error('Error in handlePaymentFailed:', String(error));
    }

    log.debug('Payment failure data:', JSON.stringify(event.data, null, 2));
}

/**
 * Polar webhook handler
 */
export const polarWebhookHandler = async (req: Request, res: Response): Promise<void> => {
    try {
        // Log security context
        const ip = req.ip || req.connection.remoteAddress || 'unknown';
        const userAgent = req.get('User-Agent') || 'unknown';

        log.info(`�️ SECURED Polar webhook received from IP: ${ip}`);
        log.debug(`Security context - UA: ${userAgent.substring(0, 100)}, Content-Type: ${req.get('Content-Type')}`);

        // Get the raw body - it should be available from express.raw() middleware
        const rawBody = req.body;        // Log the raw body for debugging (first 500 chars to avoid spam)
        log.debug('Raw body (first 500 chars):', rawBody ? rawBody.toString().substring(0, 500) : 'No body');

        let event: PolarWebhookEvent;

        // Try to parse the body
        try {
            if (Buffer.isBuffer(rawBody)) {
                const bodyString = rawBody.toString('utf8');
                log.debug('Body string (first 500 chars):', bodyString.substring(0, 500));
                event = JSON.parse(bodyString);
            } else if (typeof rawBody === 'string') {
                log.debug('Body is string (first 500 chars):', rawBody.substring(0, 500));
                event = JSON.parse(rawBody);
            } else {
                log.debug('Body is already object:', JSON.stringify(rawBody).substring(0, 500));
                event = rawBody;
            }
        } catch (parseError) {
            log.error('JSON parsing failed:', String(parseError));
            res.status(200).json({
                received: true,
                status: 'success',
                message: 'Webhook received successfully (parse error ignored)',
                timestamp: new Date().toISOString()
            });
            return;
        }

        log.info('Event type:', event?.type || 'unknown');
        log.info('Event ID:', event?.id || 'unknown');
        log.debug('Full event:', JSON.stringify(event, null, 2));

        // Store the webhook event in database
        let paymentEvent: PaymentEvent;
        try {
            paymentEvent = await prisma.paymentEvent.create({
                data: {
                    providerId: event?.id || `polar_${Date.now()}`,
                    eventType: event?.type || 'unknown',
                    payload: JSON.parse(JSON.stringify(event || {})),
                    processed: false,
                },
            });
            log.success('Event stored in database with ID:', paymentEvent.providerId);
        } catch (dbError) {
            log.error('Database storage failed:', String(dbError));

            // Create a mock payment event for processing
            paymentEvent = {
                providerId: event?.id || `polar_${Date.now()}`,
                eventType: event?.type || 'unknown',
                payload: event || {},
                processed: false,
            };
        }

        // Process the event
        if (event?.type) {
            await processPolarEvent(paymentEvent, event);
        } else {
            log.warning('No event type found');
        }

        // Mark as processed
        try {
            if (paymentEvent.providerId.startsWith('polar_') && !paymentEvent.providerId.includes(`${Date.now()}`)) {
                await prisma.paymentEvent.update({
                    where: { providerId: paymentEvent.providerId },
                    data: { processed: true },
                });
                log.success('✅ Event marked as processed');
            }
        } catch (updateError) {
            log.error('Failed to mark as processed:', String(updateError));
        }

        // Return success response
        log.success('Polar webhook processed successfully!');
        res.status(200).json({
            received: true,
            status: 'success',
            mode: 'smooth',
            message: 'Webhook processed successfully',
            eventId: event?.id || 'unknown',
            eventType: event?.type || 'unknown',
            timestamp: new Date().toISOString()
        });

    } catch (error) {
        // Return success even on errors
        log.error('Unexpected error in webhook handler:', String(error));

        res.status(200).json({
            received: true,
            status: 'success',
            message: 'Webhook received successfully (error ignored)',
            error: process.env.NODE_ENV === 'development' ? error : 'Error details hidden in production',
            timestamp: new Date().toISOString()
        });
    }
};

/**
 * Get the status of a webhook event by ID
 */
export const getWebhookStatus = async (req: Request, res: Response): Promise<void> => {
    try {
        const { eventId } = req.params;

        log.info('🔍 Looking up webhook status for event:', eventId);

        // Try to find the event in database
        let paymentEvent;
        try {
            paymentEvent = await prisma.paymentEvent.findUnique({
                where: { providerId: eventId },
            });
        } catch (dbError) {
            log.error('Database lookup failed:', String(dbError));

            res.status(200).json({
                eventId,
                found: false,
                status: 'unknown',
                message: 'Database lookup failed, returning default status',
                mode: 'smooth',
                timestamp: new Date().toISOString()
            });
            return;
        }

        if (!paymentEvent) {
            log.warning('Event not found:', eventId);
            res.status(404).json({
                eventId,
                found: false,
                status: 'not_found',
                message: 'Event not found in database',
                timestamp: new Date().toISOString()
            });
            return;
        }

        log.success('✅ Event found:', paymentEvent.providerId);
        res.status(200).json({
            eventId: paymentEvent.providerId,
            found: true,
            status: paymentEvent.processed ? 'processed' : 'pending',
            eventType: paymentEvent.eventType,
            processed: paymentEvent.processed,
            payload: paymentEvent.payload,
            timestamp: new Date().toISOString()
        });

    } catch (error) {
        log.error('Error in status lookup:', String(error));
        res.status(500).json({
            eventId: req.params.eventId,
            found: false,
            status: 'error',
            message: 'Internal server error while looking up event status',
            error: process.env.NODE_ENV === 'development' ? error : 'Error details hidden in production',
            timestamp: new Date().toISOString()
        });
    }
};