import { Request, Response } from 'express';
import prisma from '@/config/db/prisma';
import log from '@/utils/chalkLogger';
import { notifyWelcomePro } from '@/services/oneSignalService';
import { applyUserEntitlement } from '../utils/paymentUtils';
import { claimWebhookEvent, markWebhookEventProcessed } from '@/utils/webhookEvents';
import { notifyTelegramPurchase } from '@/services/telegramPurchaseNotifier';
import { sendPlanStartedEmail } from '@/services/email/planStartedEmail';
import { grantCredits, hasLedgerEntry } from '@/services/avatar/creditService';
import { handlePolarCreditOrder } from '@/services/developerApi/billing';
import { buildPolarOrderInvoice } from '@/utils/webhookInvoiceUtils';

interface PolarWebhookEvent {
    type: string;
    data: {
        id: string;
        status?: string;
        amount?: number;
        currency?: string;
        // Polar v1 payloads use camelCase (`createdAt`); some older/raw
        // payloads still send snake_case (`created_at`). getPurchasedAt
        // accepts either.
        createdAt?: string;
        created_at?: string;
        recurring_interval?: string;
        product?: {
            id: string;
            name: string;
            recurring_interval?: string | null;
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

/**
 * Purchase timestamp: Polar v1 sends `createdAt` (camelCase); older payloads
 * send `created_at`. Previously only the snake_case key was read, so every
 * row silently fell back to `now` at webhook-processing time.
 */
function getPurchasedAt(data: PolarWebhookEvent['data']): Date {
    const raw = data.createdAt ?? data.created_at;
    if (typeof raw === 'string' && raw) {
        const parsed = new Date(raw);
        if (!Number.isNaN(parsed.getTime())) {
            return parsed;
        }
    }
    return new Date();
}

type PolarPlan =
    | 'charged_weekly' | 'charged_monthly' | 'charged_yearly'
    | 'trial_weekly' | 'trial_monthly' | 'trial_yearly';

/**
 * Plan from the billing interval. Weekly is its own plan: before, anything
 * that wasn't 'month' became yearly, so a weekly subscriber was granted a
 * year. A subscription in its free trial is recorded as trial_* (still Pro).
 */
export function getPlanType(productName: string, recurringInterval?: string | null, status?: string | null): PolarPlan {
    const name = (productName || '').toLowerCase();
    const interval = (recurringInterval || '').toLowerCase();
    const period: 'weekly' | 'monthly' | 'yearly' =
        interval === 'week' || (!interval && name.includes('week'))
            ? 'weekly'
            : interval === 'month' || (!interval && name.includes('month'))
                ? 'monthly'
                : 'yearly';
    return `${status === 'trialing' ? 'trial' : 'charged'}_${period}` as PolarPlan;
}

async function handleOrderPaid(event: PolarWebhookEvent): Promise<void> {
    log.info('Processing order.paid');

    const data = event.data;
    // Developer API credit top-ups belong to a partner account, not a learner:
    // credit the partner's balance (idempotent per order) and stop, so they
    // never grant subscription entitlements or referral commissions.
    if (await handlePolarCreditOrder(data as unknown as Record<string, unknown>)) return;
    const email = getUserEmail(data);
    const productName = getProductName(data);
    // Commission/alert base: NET amount (`amount`, tax-exclusive) falling back
    // to gross `total_amount`. Commissions and founder alerts previously used
    // the tax-inclusive total (order -0027: amount 2250 + tax 450 = total
    // 2700), overstating payouts by ~20%. The dashboard INVOICE
    // (buildPolarOrderInvoice) intentionally keeps the gross charged amount —
    // it reports revenue actually collected, not commission base.
    const amount = data.amount || data.total_amount || 0;

    if (!email) {
        log.warning('No email found in order.paid');
        return;
    }

    const user = await prisma.user.findUnique({ where: { email } });

    // INVOICE FIRST, for every paid order (one-time AND subscription, known
    // user AND unknown payer). Previously this early-returned when no User row
    // matched the payer email, which silently dropped 10 paid orders worth
    // $839.11 (adriana@adripagency.com $660 etc.) from the dashboard. The
    // builder enforces cents→dollars, uppercase currency, initial/renewal
    // billing reasons and ISO period dates; its deterministic id makes
    // Polar retries idempotent (upsert instead of duplicate).
    const invoice = buildPolarOrderInvoice(data, user ? { id: user.id, email: user.email } : null);
    if (invoice) {
        // `id` is the upsert key — it must NOT appear in the update payload
        // (Prisma rejects unknown/immutable args → validation error → 500).
        const { id: invoiceId, ...invoiceUpdate } = invoice as unknown as Record<string, unknown>;
        try {
            await prisma.subscriptionInvoice.upsert({
                where: { id: invoiceId as any },
                update: invoiceUpdate as any,
                create: invoice as any,
            });
        } catch (invoiceError) {
            // Revenue-record failure must not 500 the webhook and trigger a
            // Polar retry that re-runs entitlement side effects.
            log.error(`Invoice upsert failed for ${invoiceId}:`, invoiceError);
        }
        log.info(
            `Invoice ${invoice.id} upserted for ${invoice.email} — $${invoice.amount} ${invoice.currency} (${invoice.billingReason})`,
        );
    } else {
        log.warning(`order.paid: could not build invoice for ${email} (missing attribution fields)`);
    }

    if (!user) {
        // No User row for this payer — the invoice above still records the
        // revenue, but there is no account to grant entitlements to.
        log.warning(`User not found: ${email} — invoice recorded, entitlements skipped`);
        notifyTelegramPurchase({
            eventType: 'purchase',
            platform: 'Polar',
            user: { id: '', email },
            amount: amount ? Number(amount) / 100 : undefined,
            currency: (data.currency || 'USD').toUpperCase(),
            product: productName,
        }).catch(() => {});
        return;
    }

    // CREDIT PACKS (Polar one-off purchases, 2026-11-08) — the international
    // rail for tutor credits. Checkouts created with purpose 'credit_pack'
    // carry metadata { userId, credits } and must:
    //   - credit the tutor ledger ONCE per order (hasLedgerEntry guard makes
    //     Polar webhook retries idempotent), and
    //   - NEVER grant subscription entitlements (a $4.99 credit pack must not
    //     make anyone Pro), never fire the plan-start email, and never pay
    //     partner referral commissions (partners are compensated on
    //     subscriptions, not packs).
    const orderMetadata = (data.metadata ?? {}) as Record<string, unknown>;
    if (orderMetadata.purpose === 'credit_pack') {
        const credits = Number(orderMetadata.credits);
        const packUserId = String(orderMetadata.userId ?? '');
        if (!credits || !packUserId) {
            log.error(`credit_pack order ${data.id}: missing/invalid metadata (credits=${orderMetadata.credits}, userId=${packUserId}) — order NOT credited, needs a manual ledger grant`);
            return;
        }
        const ledgerReason = `polar:${data.id}`;
        if (await hasLedgerEntry(packUserId, 'PURCHASE', ledgerReason)) {
            log.info(`credit_pack order ${data.id} already credited — retry ignored (idempotent)`);
            return;
        }
        await grantCredits({ userId: packUserId, amount: credits, type: 'PURCHASE', reason: ledgerReason });
        log.info(`credit_pack order ${data.id}: +${credits} credits → user ${packUserId}`);
        notifyTelegramPurchase({
            eventType: 'purchase',
            platform: 'Polar',
            user: { id: packUserId, email },
            amount: amount ? Number(amount) / 100 : undefined,
            currency: (data.currency || 'USD').toUpperCase(),
            product: `${credits} tutor credits`,
        }).catch(() => {});
        return;
    }

    // Update user plan based on recurring interval
    const subscriptionData = data.subscription;
    const recurringInterval =
        data.recurring_interval ?? data.product?.recurring_interval ?? undefined;
    const planType = getPlanType(productName, recurringInterval);
    await applyUserEntitlement(user.id, {
        isPro: true,
        plan: planType,
        status: 'active',
        productId: data.product?.id ?? null,
        expiresAt: data.current_period_end || data.subscription?.current_period_end ? new Date(data.current_period_end || data.subscription?.current_period_end!) : null,
        purchasedAt: getPurchasedAt(data),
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
                        // Calculate 60% commission from the NET amount (cents → dollars;
                        // tax-exclusive base — see the `amount` derivation above)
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

    // "Plan started" transactional email — fire-and-forget, first PAID order
    // only: the invoice builder marks recurring cycle charges billingReason
    // 'renewal' and a $0/missing-price order reports amount 0, so both are
    // skipped (renewals intentionally don't email — one confirmation per plan
    // start, not per billing cycle). Entitlement-only re-grants from
    // subscription.updated/created are intentionally NOT hooked here: this
    // handler is the money-moved source of truth for a Polar purchase.
    const polarEndsAt = data.current_period_end || data.subscription?.current_period_end;
    const polarEndsDate = polarEndsAt
        ? new Date(polarEndsAt)
        : invoice
          ? new Date(invoice.subscriptionEndAt)
          : null;
    if (
        invoice &&
        invoice.billingReason === 'initial' &&
        invoice.amount > 0 &&
        polarEndsDate &&
        !Number.isNaN(polarEndsDate.getTime())
    ) {
        sendPlanStartedEmail({
            userId: user.id,
            email: user.email,
            name: user.name ?? null,
            planLabel: planType.endsWith('yearly') ? 'yearly' : planType.endsWith('weekly') ? 'weekly' : 'monthly',
            planEndsAt: polarEndsDate,
            source: 'polar',
        }).catch(() => {});
    }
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
    }

    // Mark matching invoices refunded — by subscription (recurring orders)
    // AND by invoice id / order id (one-time orders carry no subscription_id,
    // so the subscriptionId-only update used to leave them looking "paid").
    if (data.subscription_id) {
        await prisma.subscriptionInvoice.updateMany({
            where: { subscriptionId: data.subscription_id },
            data: { status: 'refunded' }
        });
    }
    const refundInvoiceId = (data.invoice_number || data.id) as string | undefined;
    if (refundInvoiceId) {
        await prisma.subscriptionInvoice.updateMany({
            where: { id: { equals: refundInvoiceId as any } },
            data: { status: 'refunded' }
        }).catch(() => {}); // best-effort — Json-typed id may not match
    }

    if (!user) {
        return;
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

    // Update user plan based on recurring interval (trialing → trial_*)
    const planType = getPlanType(productName, data.recurring_interval ?? data.product?.recurring_interval, data.status);
    await applyUserEntitlement(user.id, {
        isPro: true,
        plan: planType,
        status: 'active',
        productId: data.product?.id ?? null,
        expiresAt: data.current_period_end || data.subscription?.current_period_end ? new Date(data.current_period_end || data.subscription?.current_period_end!) : null,
        purchasedAt: getPurchasedAt(data),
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
                    // Atomically claim this subscription's referral count via the
                    // WebhookEvent unique constraint — the same pattern the order
                    // payout uses. Polar retries subscription.created with the SAME
                    // data.id, which previously double-incremented
                    // totalReferredUsers on every retry.
                    const referralEventId = `polar_referral_subcreated_${data.id}`;
                    const owned = await claimWebhookEvent(referralEventId, 'polar:referral_subcreated', {
                        subscriptionId: data.id,
                        userId: user.id,
                        partnerId: referrer.id,
                    });

                    if (!owned) {
                        log.info(`Referral count for subscription ${data.id} already claimed — skipping (idempotent)`);
                    } else {
                        // For subscription creation, we might not have the amount directly
                        // We can either set a default amount or skip until first payment
                        // Let's increment the referred users count for now
                        await prisma.partner.update({
                            where: { id: referrer.id },
                            data: {
                                totalReferredUsers: Number(referrer.totalReferredUsers) + 1,
                            },
                        });

                        await markWebhookEventProcessed(referralEventId, true);
                        log.success(`Referral user count updated for partner ${referrer.id}`);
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
    if (status === 'active' || status === 'trialing') {
        const planType = getPlanType(productName, data.recurring_interval ?? data.product?.recurring_interval, status);
        await applyUserEntitlement(user.id, {
            isPro: true,
            plan: planType,
            status: 'active',
            productId: data.product?.id ?? null,
            expiresAt: data.current_period_end || data.subscription?.current_period_end ? new Date(data.current_period_end || data.subscription?.current_period_end!) : null,
            purchasedAt: getPurchasedAt(data),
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

    // Only overwrite the expiry when Polar actually sent one. The previous
    // `|| new Date().toISOString()` fallback destroyed the real remaining
    // access window on every cancel without a period end (live row 8cb6731f
    // ended up with renewsAt === createdAt). The column is nullable, so an
    // absent period end writes null instead of a fabricated date.
    const canceledUpdate: { status: string; subscriptionRenewsAt?: string } = { status: 'canceled' };
    if (data.current_period_end) {
        canceledUpdate.subscriptionRenewsAt = data.current_period_end;
    }

    // Use upsert to handle case where subscription might not exist yet
    await prisma.subscription.upsert({
        where: { id: data.id },
        update: canceledUpdate,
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
            subscriptionRenewsAt: data.current_period_end || null
        }
    });

    // A cancel only stops the NEXT renewal: the customer has paid until the
    // current period end, so keep Pro until then. The expiry sweep (and
    // Polar's subscription.revoked at period end) removes it afterwards.
    // An absent/invalid/past period end cannot be proven to still be owed,
    // so those downgrade now (same rule as handleSubscriptionRevoked).
    const periodEndMs = data.current_period_end ? new Date(data.current_period_end).getTime() : NaN;
    const stillPaid = Number.isFinite(periodEndMs) && periodEndMs > Date.now();

    if (stillPaid) {
        await applyUserEntitlement(user.id, {
            isPro: true,
            plan: user.plan && user.plan !== 'free'
                ? user.plan
                : getPlanType(getProductName(data), data.recurring_interval ?? data.product?.recurring_interval, 'active'),
            status: 'canceled',
            productId: data.product?.id ?? user.subscriptionPlan ?? null,
            expiresAt: new Date(periodEndMs),
            purchasedAt: user.subscriptionPurchasedAt ?? null,
        });
        log.success(`Subscription canceled for ${email} - Pro kept until ${data.current_period_end}`);
    } else {
        await applyUserEntitlement(user.id, { isPro: false, plan: 'free', status: 'canceled' });
        log.success(`Subscription canceled for ${email} - Plan reverted to free`);
    }

    // Non-blocking founder Telegram alert
    notifyTelegramPurchase({
        eventType: 'cancellation',
        platform: 'Polar',
        user: { id: user.id, name: user.name, email: user.email, country: user.country },
        product: getProductName(data),
    }).catch(() => {});
}

/**
 * subscription.cycled — a billing period renewed successfully (the co-firing
 * order.paid carries the payment and grants entitlement). Pure renewal
 * CONFIRMATION: flip the row back to 'active' and push the renewal date out.
 * Deliberately does NOT re-grant entitlements or re-send welcome-Pro
 * notifications — order.paid owns that. 11 live occurrences were previously
 * dropped as "not processed".
 */
async function handleSubscriptionCycled(event: PolarWebhookEvent): Promise<void> {
    log.info('Processing subscription.cycled');

    const data = event.data;
    const email = getUserEmail(data);

    if (!email) {
        log.warning('No email found in subscription.cycled');
        return;
    }

    const user = await prisma.user.findUnique({ where: { email } });
    if (!user) {
        log.warning(`User not found: ${email}`);
        return;
    }

    // Only write the dates Polar actually sent — never fabricate them (the
    // cancel handler's `|| now()` overwrite destroyed real expiry data).
    const cycledUpdate: { status: string; subscriptionRenewsAt?: string; subscriptionStartAt?: string } = {
        status: 'active',
    };
    if (data.current_period_end) {
        cycledUpdate.subscriptionRenewsAt = data.current_period_end;
    }
    if (data.current_period_start) {
        cycledUpdate.subscriptionStartAt = data.current_period_start;
    }

    // Upsert: the row can lag behind (e.g. subscription.created never
    // processed). Idempotent — a retried cycled event writes the same values.
    await prisma.subscription.upsert({
        where: { id: data.id },
        update: cycledUpdate,
        create: {
            id: data.id,
            userId: user.id,
            email: user.email,
            cardBrand: null,
            cardLastFour: null,
            status: 'active',
            product: getProductName(data),
            trialEndsAt: data.trial_end || null,
            subscriptionCreatedAt: new Date().toISOString(),
            subscriptionStartAt: data.current_period_start || new Date().toISOString(),
            subscriptionRenewsAt: data.current_period_end || null,
        },
    });

    log.success(`Subscription cycled for ${email} — renews at ${data.current_period_end || 'unknown'}`);
}

/**
 * subscription.revoked — access revoked (chargeback, refund or provider
 * termination). Co-fires with subscription.canceled, so everything here must
 * be idempotent: the subscription upsert and applyUserEntitlement with the
 * same values are both naturally idempotent. Entitlement is only downgraded
 * once the paid period has actually ENDED — a revoke issued mid-period keeps
 * access until current_period_end, matching how Polar treats revocation.
 */
async function handleSubscriptionRevoked(event: PolarWebhookEvent): Promise<void> {
    log.info('Processing subscription.revoked');

    const data = event.data;
    const email = getUserEmail(data);

    if (!email) {
        log.warning('No email found in subscription.revoked');
        return;
    }

    const user = await prisma.user.findUnique({ where: { email } });
    if (!user) {
        log.warning(`User not found: ${email}`);
        return;
    }

    const revokedUpdate: { status: string; subscriptionRenewsAt?: string } = { status: 'revoked' };
    if (data.current_period_end) {
        revokedUpdate.subscriptionRenewsAt = data.current_period_end;
    }

    await prisma.subscription.upsert({
        where: { id: data.id },
        update: revokedUpdate,
        create: {
            id: data.id,
            userId: user.id,
            email: user.email,
            cardBrand: null,
            cardLastFour: null,
            status: 'revoked',
            product: getProductName(data),
            trialEndsAt: data.trial_end || null,
            subscriptionCreatedAt: new Date().toISOString(),
            subscriptionStartAt: data.current_period_start || new Date().toISOString(),
            subscriptionRenewsAt: data.current_period_end || null,
        },
    });

    // Revoke entitlement only when the paid period is over (or unknown) —
    // an absent/invalid period end cannot be proven to still be owed.
    const periodEndMs = data.current_period_end ? new Date(data.current_period_end).getTime() : NaN;
    const periodEnded = !Number.isFinite(periodEndMs) || periodEndMs <= Date.now();

    if (periodEnded) {
        // EntitlementUpdate.status has no 'revoked' member — 'canceled' is the
        // closest supported downgrade state (the Subscription ROW above keeps
        // the exact 'revoked' status for reporting).
        await applyUserEntitlement(user.id, { isPro: false, plan: 'free', status: 'canceled' });
        log.success(`Subscription revoked for ${email} — entitlement removed`);
    } else {
        log.info(`Subscription revoked for ${email} — access kept until ${data.current_period_end}`);
    }

    // No Telegram alert: subscription.canceled co-fires with this event and
    // already notifies the founder (avoids duplicate pings).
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
            case 'subscription.cycled':
                await handleSubscriptionCycled(event);
                break;
            case 'subscription.revoked':
                await handleSubscriptionRevoked(event);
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
