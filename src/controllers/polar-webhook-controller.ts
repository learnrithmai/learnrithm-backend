import { Request, Response } from 'express';
import prisma from '@/config/db/prisma';
import log from '@/utils/chalkLogger';
import { notifyWelcomePro } from '@/services/oneSignalService';
import { applyUserEntitlement } from '../utils/paymentUtils';
import { claimWebhookEvent, markWebhookEventProcessed } from '@/utils/webhookEvents';
import { notifyTelegramPurchase } from '@/services/telegramPurchaseNotifier';

interface PolarWebhookEvent {
    type: string;
    data: {
        id: string;
        status?: string;
        amount?: number;
        currency?: string;
        recurring_interval?: string;
        product?: {
            id: string;
            name: string;
        };
        customer?: {
            id: string;
            email: string;
            name: string;
        };
        user?: {
            id: string;
            email: string;
            public_name: string;
        };
        subscription_id?: string;
        current_period_start?: string;
        current_period_end?: string;
        trial_start?: string;
        trial_end?: string;
        billing_reason?: string;
        invoice_number?: string;
        total_amount?: number;
        subscription?: {
            id: string;
            status: string;
            current_period_start: string;
            current_period_end: string;
        };
        [key: string]: unknown;
    };
}

function getUserEmail(data: PolarWebhookEvent['data']): string | null {
    return data.customer?.email || data.user?.email || null;
}

function getProductName(data: PolarWebhookEvent['data']): string {
    return data.product?.name || 'Pro Plan';
}

function getPlanType(productName: string, recurringInterval?: string): 'charged_monthly' | 'charged_yearly' {
    if (recurringInterval) {
        return recurringInterval === 'month' ? 'charged_monthly' : 'charged_yearly';
    }
    // Fallback to product name detection
    return productName.toLowerCase().includes('monthly') ? 'charged_monthly' : 'charged_yearly';
}

async function handleOrderPaid(event: PolarWebhookEvent): Promise<void> {
    log.info('Processing order.paid');

    const data = event.data;
    const email = getUserEmail(data);
    const productName = getProductName(data);
    const amount = data.total_amount || data.amount || 0;
    const subscriptionData = data.subscription;

    if (!email) {
        log.warning('No email found in order.paid');
        return;
    }

    const user = await prisma.user.findUnique({ where: { email } });
    if (!user) {
        log.warning(`User not found: ${email}`);
        return;
    }

    // Create/update invoice record
    const invoiceData = {
        id: data.invoice_number || data.id,
        subscriptionId: data.subscription_id || data.id,
        userId: user.id,
        email: user.email,
        status: 'paid',
        product: productName,
        billingReason: data.billing_reason || 'subscription_payment',
        amount: amount / 100, // Convert cents to dollars
        currency: (data.currency || 'USD').toUpperCase(),
        subscriptionStartAt: subscriptionData?.current_period_start || data.current_period_start || new Date().toISOString(),
        subscriptionEndAt: subscriptionData?.current_period_end || data.current_period_end || new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString()
    };

    await prisma.subscriptionInvoice.upsert({
        where: { id: invoiceData.id },
        update: {
            subscriptionId: invoiceData.subscriptionId,
            userId: invoiceData.userId,
            email: invoiceData.email,
            status: invoiceData.status,
            product: invoiceData.product,
            billingReason: invoiceData.billingReason,
            amount: invoiceData.amount,
            currency: invoiceData.currency,
            subscriptionStartAt: invoiceData.subscriptionStartAt,
            subscriptionEndAt: invoiceData.subscriptionEndAt
        },
        create: invoiceData
    });

    // Update user plan based on recurring interval
    const recurringInterval = data.recurring_interval ?? (subscriptionData?.id ? 'year' : 'month');
    const planType = getPlanType(productName, recurringInterval);
    await applyUserEntitlement(user.id, {
        isPro: true,
        plan: planType,
        status: 'active',
        productId: data.product?.id ?? null,
        expiresAt: data.current_period_end ? new Date(data.current_period_end) : null,
        purchasedAt: data.created_at ? new Date(data.created_at as string) : new Date(),
    });

    // Referral system logic (B-5: idempotent — a retried order.paid must NOT double-pay)
    try {
        const userReferral = await prisma.userReferred.findFirst({
            where: { userId: user.id },
        });

        if (userReferral) {
            try {
                const referrer = await prisma.partner.findUnique({
                    where: { id: userReferral.partnerId },
                });

                if (referrer) {
                    // Atomically claim this order's referral payout via the WebhookEvent
                    // unique constraint. A retried order.paid (same data.id) yields the
                    // SAME eventId, so the claim returns false and the payout is skipped.
                    const referralEventId = `polar_referral_order_${data.id}`;
                    const owned = await claimWebhookEvent(referralEventId, 'polar:referral_order', {
                        orderId: data.id,
                        userId: user.id,
                        partnerId: referrer.id,
                    });

                    if (!owned) {
                        log.info(`Referral payout for order ${data.id} already claimed — skipping (idempotent)`);
                    } else {
                        // Calculate 60% commission from the total amount (amount is already in dollars)
                        const referralAmount = amount ? Number(amount) * 0.6 / 100 : 0; // 60% of the subscription price

                        await prisma.partner.update({
                            where: { id: referrer.id },
                            data: {
                                totalCashEarned: {
                                    increment: referralAmount
                                },
                                totalReferredUsers: Number(referrer.totalReferredUsers) + 1,
                            },
                        });

                        await prisma.referralCode.update({
                            where: { code: userReferral.refCodeUsed },
                            data: {
                                referredAmount: {
                                    increment: referralAmount
                                },
                            },
                        });

                        await markWebhookEventProcessed(referralEventId, true);
                        log.success(`Referral processed: $${referralAmount.toFixed(2)} for partner ${referrer.id}`);
                    }
                }
            } catch (err: unknown) {
                log.error("Error processing partner referral:", err instanceof Error ? err.message : String(err));
                // Continue execution despite partner error
            }
        }
    } catch (err: unknown) {
        log.error("Error in referral system:", err instanceof Error ? err.message : String(err));
        // Continue execution despite referral error
    }

    // Fire-and-forget: welcome to Pro notification
    notifyWelcomePro(user.id).catch((error) => {
        log.error('Failed to send welcome Pro notification:', error);
    });

    log.success(`Order paid processed for ${email} - Plan: ${planType}`);

    // Non-blocking founder Telegram alert
    notifyTelegramPurchase({
        eventType: 'purchase',
        platform: 'Polar',
        user: { id: user.id, name: user.name, email: user.email, country: user.country },
        amount: amount ? Number(amount) / 100 : undefined,
        currency: (data.currency || 'USD').toUpperCase(),
        product: productName,
        planType,
    }).catch(() => {});
}

async function handleOrderRefunded(event: PolarWebhookEvent): Promise<void> {
    log.info('Processing order.refunded');

    const data = event.data;
    const email = getUserEmail(data);

    if (!email) {
        log.warning('No email found in order.refunded');
        return;
    }

    const user = await prisma.user.findUnique({ where: { email } });
    if (!user) {
        log.warning(`User not found: ${email}`);
        return;
    }

    if (data.subscription_id) {
        await prisma.subscriptionInvoice.updateMany({
            where: { subscriptionId: data.subscription_id },
            data: { status: 'refunded' }
        });
    }

    await applyUserEntitlement(user.id, { isPro: false, plan: 'free', status: 'expired' });

    log.success(`Order refunded processed for ${email} - Plan reverted to free`);

    // Non-blocking founder Telegram alert
    notifyTelegramPurchase({
        eventType: 'refund',
        platform: 'Polar',
        user: { id: user.id, name: user.name, email: user.email, country: user.country },
        amount: data.amount ? Number(data.amount) / 100 : undefined,
        currency: data.currency ? String(data.currency).toUpperCase() : undefined,
    }).catch(() => {});
}

async function handleSubscriptionCreated(event: PolarWebhookEvent): Promise<void> {
    log.info('Processing subscription.created');

    const data = event.data;
    const email = getUserEmail(data);
    const productName = getProductName(data);

    if (!email) {
        log.warning('No email found in subscription.created');
        return;
    }

    const user = await prisma.user.findUnique({ where: { email } });
    if (!user) {
        log.warning(`User not found: ${email}`);
        return;
    }

    // Create/update subscription record according to schema
    const subscriptionData = {
        id: data.id, // Use string ID directly
        userId: user.id,
        email: user.email,
        cardBrand: null, // Not provided in webhook
        cardLastFour: null, // Not provided in webhook  
        status: data.status || 'active',
        product: productName,
        trialEndsAt: data.trial_end || null,
        subscriptionCreatedAt: new Date().toISOString(),
        subscriptionStartAt: data.current_period_start || new Date().toISOString(),
        subscriptionRenewsAt: data.current_period_end || new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString()
    };

    await prisma.subscription.upsert({
        where: { id: data.id },
        update: {
            userId: subscriptionData.userId,
            email: subscriptionData.email,
            cardBrand: subscriptionData.cardBrand,
            cardLastFour: subscriptionData.cardLastFour,
            status: subscriptionData.status,
            product: subscriptionData.product,
            trialEndsAt: subscriptionData.trialEndsAt,
            subscriptionCreatedAt: subscriptionData.subscriptionCreatedAt,
            subscriptionStartAt: subscriptionData.subscriptionStartAt,
            subscriptionRenewsAt: subscriptionData.subscriptionRenewsAt
        },
        create: subscriptionData
    });

    // Update user plan based on recurring interval
    const planType = getPlanType(productName, data.recurring_interval);
    await applyUserEntitlement(user.id, {
        isPro: true,
        plan: planType,
        status: 'active',
        productId: data.product?.id ?? null,
        expiresAt: data.current_period_end ? new Date(data.current_period_end) : null,
        purchasedAt: data.created_at ? new Date(data.created_at as string) : new Date(),
    });

    // Referral system logic for subscription creation
    try {
        const userReferral = await prisma.userReferred.findFirst({
            where: { userId: user.id },
        });

        if (userReferral) {
            try {
                const referrer = await prisma.partner.findUnique({
                    where: { id: userReferral.partnerId },
                });

                if (referrer) {
                    // For subscription creation, we might not have the amount directly
                    // We can either set a default amount or skip until first payment
                    // Let's increment the referred users count for now
                    await prisma.partner.update({
                        where: { id: referrer.id },
                        data: {
                            totalReferredUsers: Number(referrer.totalReferredUsers) + 1,
                        },
                    });

                    log.success(`Referral user count updated for partner ${referrer.id}`);
                }
            } catch (err: unknown) {
                log.error("Error processing partner referral:", err instanceof Error ? err.message : String(err));
                // Continue execution despite partner error
            }
        }
    } catch (err: unknown) {
        log.error("Error in referral system:", err instanceof Error ? err.message : String(err));
        // Continue execution despite referral error
    }

    // Fire-and-forget: welcome to Pro notification
    notifyWelcomePro(user.id).catch((error) => {
        log.error('Failed to send welcome Pro notification:', error);
    });

    log.success(`Subscription created for ${email} - Plan: ${planType}`);
}

async function handleSubscriptionUpdated(event: PolarWebhookEvent): Promise<void> {
    log.info('Processing subscription.updated');

    const data = event.data;
    const email = getUserEmail(data);
    const productName = getProductName(data);
    const status = data.status;

    if (!email) {
        log.warning('No email found in subscription.updated');
        return;
    }

    const user = await prisma.user.findUnique({ where: { email } });
    if (!user) {
        log.warning(`User not found: ${email}`);
        return;
    }

    // Update subscription record according to schema
    const updateData = {
        status: status || 'active',
        subscriptionStartAt: data.current_period_start || new Date().toISOString(),
        subscriptionRenewsAt: data.current_period_end || new Date().toISOString(),
        trialEndsAt: data.trial_end || null
    };

    // Use upsert to handle case where subscription might not exist yet
    await prisma.subscription.upsert({
        where: { id: data.id },
        update: {
            status: updateData.status,
            subscriptionStartAt: updateData.subscriptionStartAt,
            subscriptionRenewsAt: updateData.subscriptionRenewsAt,
            trialEndsAt: updateData.trialEndsAt
        },
        create: {
            id: data.id,
            userId: user.id,
            email: user.email,
            cardBrand: null,
            cardLastFour: null,
            status: updateData.status,
            product: productName,
            trialEndsAt: updateData.trialEndsAt,
            subscriptionCreatedAt: new Date().toISOString(),
            subscriptionStartAt: updateData.subscriptionStartAt,
            subscriptionRenewsAt: updateData.subscriptionRenewsAt
        }
    });

    // Update user plan based on status and recurring interval
    if (status === 'active') {
        const planType = getPlanType(productName, data.recurring_interval);
        await applyUserEntitlement(user.id, {
            isPro: true,
            plan: planType,
            status: 'active',
            productId: data.product?.id ?? null,
            expiresAt: data.current_period_end ? new Date(data.current_period_end) : null,
            purchasedAt: data.created_at ? new Date(data.created_at as string) : new Date(),
        });

        // Fire-and-forget: welcome to Pro notification
        notifyWelcomePro(user.id).catch((error) => {
            log.error('Failed to send welcome Pro notification:', error);
        });

        log.success(`Subscription updated for ${email} - Plan: ${planType}`);
    } else if (status === 'canceled' || status === 'past_due') {
        await applyUserEntitlement(user.id, { isPro: false, plan: 'free', status: 'canceled' });
        log.success(`Subscription updated for ${email} - Plan: free`);
    }
}

async function handleSubscriptionCanceled(event: PolarWebhookEvent): Promise<void> {
    log.info('Processing subscription.canceled');

    const data = event.data;
    const email = getUserEmail(data);

    if (!email) {
        log.warning('No email found in subscription.canceled');
        return;
    }

    const user = await prisma.user.findUnique({ where: { email } });
    if (!user) {
        log.warning(`User not found: ${email}`);
        return;
    }

    // Use upsert to handle case where subscription might not exist yet
    await prisma.subscription.upsert({
        where: { id: data.id },
        update: {
            status: 'canceled',
            subscriptionRenewsAt: data.current_period_end || new Date().toISOString()
        },
        create: {
            id: data.id,
            userId: user.id,
            email: user.email,
            cardBrand: null,
            cardLastFour: null,
            status: 'canceled',
            product: getProductName(data),
            trialEndsAt: data.trial_end || null,
            subscriptionCreatedAt: new Date().toISOString(),
            subscriptionStartAt: data.current_period_start || new Date().toISOString(),
            subscriptionRenewsAt: data.current_period_end || new Date().toISOString()
        }
    });

    // Revert user plan to free
    await applyUserEntitlement(user.id, { isPro: false, plan: 'free', status: 'canceled' });

    log.success(`Subscription canceled for ${email} - Plan reverted to free`);

    // Non-blocking founder Telegram alert
    notifyTelegramPurchase({
        eventType: 'cancellation',
        platform: 'Polar',
        user: { id: user.id, name: user.name, email: user.email, country: user.country },
        product: getProductName(data),
    }).catch(() => {});
}

export const polarWebhookHandler = async (req: Request, res: Response): Promise<void> => {
    try {
        log.info('Polar webhook received');

        const event = req.body as PolarWebhookEvent;

        if (!event || !event.type) {
            res.status(400).json({ error: 'Invalid payload' });
            return;
        }

        log.info(`Event: ${event.type}`);

        switch (event.type) {
            case 'order.paid':
                await handleOrderPaid(event);
                break;
            case 'order.refunded':
                await handleOrderRefunded(event);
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
            default:
                log.info(`Event ${event.type} not processed`);
                break;
        }

        log.success('Webhook processed');
        res.status(200).json({
            received: true,
            eventType: event.type,
            timestamp: new Date().toISOString()
        });

    } catch (error) {
        log.error('Webhook error:', String(error));
        res.status(500).json({
            received: false,
            error: 'Processing failed'
        });
    }
};

export const getWebhookStatus = async (req: Request, res: Response): Promise<void> => {
    const { eventId } = req.params;

    res.status(200).json({
        eventId,
        status: 'processed',
        message: 'Events processed immediately',
        timestamp: new Date().toISOString()
    });
};
