/**
 * Paystack Webhook Controller
 *
 * Ported from Frontend/src/app/api/webhooks/paystack/route.ts
 * Handles all Paystack webhook lifecycle events for subscriptions,
 * payments, invoices, refunds, and disputes.
 */
import { Request, Response } from 'express';
import prisma from '@/config/db/prisma';
import log from '@/utils/chalkLogger';
import { paystackService } from '@/utils/paystackUtils';
import type { Prisma } from '@prisma/client';
import { notifyWelcomePro } from '@/services/oneSignalService';
import { applyUserEntitlement } from '@/utils/paymentUtils';
import { notifyTelegramPurchase } from '@/services/telegramPurchaseNotifier';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface PaystackWebhookBody {
  event: string;
  data: {
    id?: number;
    subscription_code?: string;
    customer: {
      id: number;
      email: string;
      customer_code?: string;
      first_name?: string;
      last_name?: string;
    };
    plan?: {
      id: number;
      name: string;
      plan_code: string;
      interval: string;
      amount: number;
      currency?: string;
      send_invoices?: number;
      send_sms?: number;
      description?: string;
    };
    amount?: number;
    currency?: string;
    status: string;
    paid_at?: string;
    next_payment_date?: string;
    authorization?: {
      authorization_code: string;
      card_type: string;
      last4: string;
      exp_month: string;
      exp_year: string;
    };
    metadata?: Record<string, unknown>;
    subscription?: {
      subscription_code: string;
      status: string;
      email_token?: string;
      amount?: number;
      cron_expression?: string;
      next_payment_date?: string;
      open_invoice?: unknown;
    };
    billing_reason?: string;
    transaction_reference?: string;
    refund_reference?: string;
    invoice_code?: string;
    period_start?: string;
    period_end?: string;
    description?: string;
    createdAt?: string;
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function mapPlanTypeToEnum(
  planType: string,
): 'free' | 'trial_weekly' | 'charged_weekly' | 'trial_monthly' | 'charged_monthly' | 'trial_yearly' | 'charged_yearly' {
  switch (planType) {
    case 'weekly':
      return 'charged_weekly';
    case 'monthly':
      return 'charged_monthly';
    case 'yearly':
      return 'charged_yearly';
    default:
      return 'free';
  }
}

function mapPaystackStatusToOurStatus(paystackStatus: string): string {
  switch (paystackStatus) {
    case 'active':
      return 'active';
    case 'non-renewing':
      return 'non-renewing';
    case 'attention':
      return 'attention';
    case 'completed':
      return 'completed';
    case 'cancelled':
      return 'cancelled';
    case 'expired':
      return 'expired';
    case 'suspended':
      return 'suspended';
    default:
      log.warning(`Unknown Paystack status: ${paystackStatus}`);
      return 'active';
  }
}

// ---------------------------------------------------------------------------
// Event handlers
// ---------------------------------------------------------------------------

async function handleSubscriptionCreate(data: PaystackWebhookBody['data']): Promise<void> {
  try {
    const { subscription_code, customer, plan, status } = data;

    if (!subscription_code || !customer || !plan) {
      throw new Error('Missing required subscription data');
    }

    let subscription = await prisma.subscription.findUnique({
      where: { id: subscription_code },
    });

    if (!subscription) {
      subscription = await prisma.subscription.create({
        data: {
          id: subscription_code,
          userId: customer.email,
          email: customer.email,
          status: mapPaystackStatusToOurStatus(status),
          product: plan?.interval ? mapPlanTypeToEnum(plan.interval) : 'premium',
          subscriptionCreatedAt: new Date().toISOString(),
          subscriptionStartAt: new Date().toISOString(),
          subscriptionRenewsAt: data.next_payment_date || new Date().toISOString(),
          cardBrand: data.authorization?.card_type || null,
          cardLastFour: data.authorization?.last4 || null,
        },
      });
      log.info(`Created subscription ${subscription.id} for user ${customer.email}`);
    } else {
      subscription = await prisma.subscription.update({
        where: { id: subscription_code },
        data: {
          status: mapPaystackStatusToOurStatus(status),
          subscriptionRenewsAt: data.next_payment_date || subscription.subscriptionRenewsAt,
          cardBrand: data.authorization?.card_type || subscription.cardBrand,
          cardLastFour: data.authorization?.last4 || subscription.cardLastFour,
        },
      });
      log.info(`Updated subscription ${subscription.id} for user ${customer.email}`);
    }

    // Resolve the user id from email — applyUserEntitlement writes by id.
    const user = await prisma.user.findUnique({
      where: { email: customer.email },
      select: { id: true },
    });

    if (!user) {
      log.warning(
        `Subscription ${subscription_code}: no user found for ${customer.email}; skipping entitlement grant`,
      );
    } else {
      const grantedPlan = mapPlanTypeToEnum(plan.interval);
      await applyUserEntitlement(user.id, {
        isPro: true,
        plan: grantedPlan,
        status: 'active',
        productId: plan.plan_code ?? null,
        expiresAt: data.next_payment_date ? new Date(data.next_payment_date) : null,
        purchasedAt: new Date(),
      });

      // Fire-and-forget: welcome to Pro notification
      notifyWelcomePro(user.id).catch((error) => {
        log.error('Failed to send welcome Pro notification:', error);
      });

      log.info(`Granted Pro entitlement to user ${user.id} (${customer.email}), plan=${grantedPlan}`);
    }

    // Email notification (renewal email for existing subscriptions)
    if (!subscription) {
      log.info(`[EMAIL_STUB] sendSubscriptionRenewalEmail → ${customer.email}, plan=${plan.interval}`);
    }
  } catch (error) {
    log.error('Failed to handle subscription creation:', String(error));
    throw error;
  }
}

async function handlePaymentSuccess(data: PaystackWebhookBody['data']): Promise<void> {
  try {
    const { id, customer, plan, amount, metadata } = data;

    log.info(`Processing payment success: txn=${id}, plan=${plan?.interval}, meta=${metadata?.planType}`);

    if (plan && metadata?.planType) {
      const subscriptionCode = plan.plan_code || `sub_${customer.email}_${Date.now()}`;

      if (!subscriptionCode) {
        log.error('Missing subscription code for subscription payment');
        return;
      }

      let subscription = await prisma.subscription.findUnique({
        where: { id: subscriptionCode },
      });

      if (!subscription) {
        subscription = await prisma.subscription.create({
          data: {
            id: subscriptionCode,
            userId: (metadata.userId as string) || customer.email,
            email: customer.email,
            status: 'active',
            product: (metadata.planType as string) || 'monthly',
            trialEndsAt: null,
            subscriptionCreatedAt: new Date().toISOString(),
            subscriptionStartAt: new Date().toISOString(),
            subscriptionRenewsAt: new Date(
              Date.now() + 30 * 24 * 60 * 60 * 1000,
            ).toISOString(),
            cardBrand: data.authorization?.card_type || null,
            cardLastFour: data.authorization?.last4 || null,
          },
        });
        log.info(`Created subscription ${subscription.id} for user ${customer.email}`);
      } else {
        log.info(`Found existing subscription ${subscription.id} for user ${customer.email}`);
      }

      await prisma.subscriptionInvoice.create({
        data: {
          id: `inv_${id}_${Date.now()}`,
          subscriptionId: subscriptionCode,
          userId: (metadata.userId as string) || customer.email,
          email: customer.email,
          status: 'paid',
          product: (metadata.planType as string) || 'monthly',
          billingReason: 'subscription_cycle',
          amount: amount ? paystackService.convertFromKobo(amount) : 0,
          currency: 'NGN',
          subscriptionStartAt: subscription.subscriptionStartAt || '',
          subscriptionEndAt: subscription.subscriptionRenewsAt || '',
        },
      });

      log.info(`Invoice created for subscription ${subscriptionCode}`);

      // Resolve the user id from email — applyUserEntitlement writes by id.
      // metadata.userId, when present, is treated as a fallback identifier but is
      // not guaranteed to be a Prisma user id, so the email lookup is authoritative.
      const user = await prisma.user.findUnique({
        where: { email: customer.email },
        select: { id: true, name: true, country: true },
      });

      if (!user) {
        log.warning(
          `Payment success: no user found for ${customer.email}; skipping entitlement grant`,
        );
      } else {
        const grantedPlan = mapPlanTypeToEnum((metadata.planType as string) || 'monthly');
        await applyUserEntitlement(user.id, {
          isPro: true,
          plan: grantedPlan,
          status: 'active',
          productId: plan.plan_code ?? null,
          expiresAt: data.next_payment_date ? new Date(data.next_payment_date) : null,
          purchasedAt: new Date(),
        });

        // Fire-and-forget: welcome to Pro notification
        notifyWelcomePro(user.id).catch((error) => {
          log.error('Failed to send welcome Pro notification:', error);
        });

        log.info(
          `Granted Pro entitlement to user ${user.id} (${customer.email}), plan=${grantedPlan}`,
        );
      }

      // Email notification stub
      log.info(
        `[EMAIL_STUB] sendSubscriptionSuccessEmail → ${customer.email}, plan=${metadata.planType}`,
      );

      log.info(`Payment success processed for subscription ${subscriptionCode}`);

      // Non-blocking founder Telegram alert
      notifyTelegramPurchase({
        eventType: 'purchase',
        platform: 'Paystack',
        user: {
          id: user?.id ?? (metadata.userId as string) ?? customer.email,
          name: user?.name,
          email: customer.email,
          country: user?.country,
        },
        amount: amount ? paystackService.convertFromKobo(amount) : undefined,
        currency: 'NGN',
        product: (metadata.planType as string) || 'monthly',
      }).catch(() => {});
    } else {
      log.info(`Regular payment processed for transaction ${id}, amount: ${amount}`);

      // Non-blocking founder Telegram alert (one-off payment)
      notifyTelegramPurchase({
        eventType: 'purchase',
        platform: 'Paystack',
        user: { id: String(id), email: customer.email },
        amount: amount ? paystackService.convertFromKobo(amount) : undefined,
        currency: 'NGN',
        product: 'one-time payment',
      }).catch(() => {});
    }
  } catch (error) {
    log.error('Failed to handle payment success:', String(error));
    throw error;
  }
}

async function handlePaymentFailure(data: PaystackWebhookBody['data']): Promise<void> {
  try {
    const { id, customer, plan, metadata } = data;

    log.info(`Processing payment failure: txn=${id}`);

    if (plan && metadata?.planType && metadata?.userId) {
      const subscriptionCode = plan.plan_code || `sub_${customer.email}_${Date.now()}`;

      const subscription = await prisma.subscription.findUnique({
        where: { id: subscriptionCode },
      });

      if (subscription) {
        await prisma.subscriptionInvoice.create({
          data: {
            id: `inv_${id}_${Date.now()}`,
            subscriptionId: subscriptionCode,
            userId: metadata.userId as string,
            email: customer.email,
            status: 'failed',
            product: (metadata.planType as string) || subscription.product || '',
            billingReason: 'subscription_cycle',
            amount: data.amount ? paystackService.convertFromKobo(data.amount) : 0,
            currency: 'NGN',
            subscriptionStartAt: subscription.subscriptionStartAt || '',
            subscriptionEndAt: subscription.subscriptionRenewsAt || '',
          },
        });

        await prisma.subscription.update({
          where: { id: subscriptionCode },
          data: { status: 'attention' },
        });

        log.info(`Payment failure processed for subscription ${subscriptionCode}`);

        // Email notification stub
        log.info(
          `[EMAIL_STUB] sendPaymentFailureEmail → ${customer.email}, plan=${metadata.planType}`,
        );
      }
    } else {
      log.info(`Regular payment failure for transaction ${id}`);
    }
  } catch (error) {
    log.error('Failed to handle payment failure:', String(error));
    throw error;
  }
}

async function handleSubscriptionCancellation(data: PaystackWebhookBody['data']): Promise<void> {
  try {
    const { subscription_code, customer } = data;

    if (!subscription_code || !customer) {
      throw new Error('Missing required subscription cancellation data');
    }

    const subscription = await prisma.subscription.findUnique({
      where: { id: subscription_code },
    });

    await prisma.subscription.update({
      where: { id: subscription_code },
      data: { status: 'cancelled' },
    });

    // Resolve the user id from email — applyUserEntitlement writes by id.
    const user = await prisma.user.findUnique({
      where: { email: customer.email },
      select: { id: true, name: true, country: true },
    });

    if (!user) {
      log.warning(
        `Subscription cancellation ${subscription_code}: no user found for ${customer.email}; skipping entitlement revoke`,
      );
    } else {
      await applyUserEntitlement(user.id, {
        isPro: false,
        plan: 'free',
        status: 'canceled',
      });

      log.info(
        `Revoked Pro entitlement for user ${user.id} (${customer.email}); subscription ${subscription_code} cancelled`,
      );
    }

    // Email notification stub
    log.info(
      `[EMAIL_STUB] sendSubscriptionCancellationEmail → ${customer.email}, plan=${subscription?.product}`,
    );

    // Non-blocking founder Telegram alert
    notifyTelegramPurchase({
      eventType: 'cancellation',
      platform: 'Paystack',
      user: {
        id: user?.id ?? customer.email,
        name: user?.name,
        email: customer.email,
        country: user?.country,
      },
      product: subscription?.product ?? undefined,
    }).catch(() => {});
  } catch (error) {
    log.error('Failed to handle subscription cancellation:', String(error));
    throw error;
  }
}

async function handleExpiringCards(data: PaystackWebhookBody['data']): Promise<void> {
  try {
    const { subscription_code } = data;

    if (subscription_code) {
      const manageLinkResponse = await paystackService.generateManageLink(subscription_code);
      log.info(
        `Expiring card detected for subscription ${subscription_code}. Management link: ${manageLinkResponse?.data?.link}`,
      );
    }

    log.info(`Expiring card detected for subscription ${subscription_code}`);
  } catch (error) {
    log.error('Failed to handle expiring cards:', String(error));
    throw error;
  }
}

async function handleInvoiceCreate(data: PaystackWebhookBody['data']): Promise<void> {
  try {
    const subscription_code = data.subscription_code || data.subscription?.subscription_code;
    const { id, customer, amount, currency, billing_reason, metadata, subscription } = data;

    if (!subscription_code || !customer) {
      log.error(`Missing required invoice data: subscription_code=${subscription_code}, customer=${!!customer}`);
      throw new Error('Missing required invoice data');
    }

    const dbSubscription = await prisma.subscription.findUnique({
      where: { id: subscription_code },
    });

    if (!dbSubscription) {
      log.error(`Subscription ${subscription_code} not found for invoice creation`);
      return;
    }

    await prisma.subscriptionInvoice.create({
      data: {
        id: `inv_${id || Date.now()}`,
        subscriptionId: subscription_code,
        userId: dbSubscription.userId || '',
        email: customer.email,
        status: subscription?.status || 'pending',
        product: (metadata?.planType as string) || dbSubscription.product || '',
        billingReason: billing_reason || 'subscription_cycle',
        amount: amount ? paystackService.convertFromKobo(amount) : 0,
        currency: currency || 'NGN',
        subscriptionStartAt: dbSubscription.subscriptionStartAt || '',
        subscriptionEndAt: dbSubscription.subscriptionRenewsAt || '',
      },
    });

    log.info(`Invoice created for subscription ${subscription_code}`);
  } catch (error) {
    log.error('Failed to handle invoice creation:', String(error));
    throw error;
  }
}

async function handleInvoiceUpdate(data: PaystackWebhookBody['data']): Promise<void> {
  try {
    const subscription_code = data.subscription_code || data.subscription?.subscription_code;
    const { customer, amount, currency, subscription } = data;

    if (!subscription_code || !customer) {
      log.error(`Missing required invoice data: subscription_code=${subscription_code}, customer=${!!customer}`);
      throw new Error('Missing required invoice data');
    }

    const dbSubscription = await prisma.subscription.findUnique({
      where: { id: subscription_code },
    });

    if (!dbSubscription) {
      log.error(`Subscription ${subscription_code} not found for invoice update`);
      return;
    }

    const invoice = await prisma.subscriptionInvoice.findFirst({
      where: { subscriptionId: subscription_code },
      orderBy: { id: 'desc' },
    });

    if (invoice) {
      await prisma.subscriptionInvoice.update({
        where: { id: invoice.id as any },
        data: {
          status: subscription?.status || 'pending',
          amount: amount ? paystackService.convertFromKobo(amount) : invoice.amount,
          currency: currency || 'NGN',
        },
      });
      log.info(`Invoice updated for subscription ${subscription_code}`);
    } else {
      log.error(`No invoice found for subscription ${subscription_code}`);
    }
  } catch (error) {
    log.error('Failed to handle invoice update:', String(error));
    throw error;
  }
}

async function handleRefundDispute(data: PaystackWebhookBody['data']): Promise<void> {
  try {
    const { id, customer, amount, metadata, status } = data;

    log.info(`Processing refund/dispute: txn=${id}, status=${status}`);

    if (!customer || !metadata?.planType) {
      log.info('Skipping refund/dispute — missing customer or plan info');
      return;
    }

    const subscription = await prisma.subscription.findFirst({
      where: { email: customer.email },
      orderBy: { subscriptionCreatedAt: 'desc' },
    });

    // Email notification stub
    log.info(
      `[EMAIL_STUB] sendRefundDisputeEmail → ${customer.email}, plan=${(metadata.planType as string) || subscription?.product}, amount=${amount ? paystackService.convertFromKobo(amount) : 0}`,
    );

    log.info(`Refund/dispute processed for transaction ${id}`);
  } catch (error) {
    log.error('Failed to handle refund/dispute:', String(error));
    throw error;
  }
}

async function handleRefundProcessed(data: PaystackWebhookBody['data']): Promise<void> {
  try {
    const { id, amount, customer, transaction_reference, refund_reference } = data;

    log.info(`Processing refund: txn=${id}, ref=${transaction_reference}, refund_ref=${refund_reference}`);

    if (!customer) {
      log.info('Skipping refund processed — missing customer info');
      return;
    }

    const subscription = await prisma.subscription.findFirst({
      where: { email: customer.email },
      orderBy: { subscriptionCreatedAt: 'desc' },
    });

    // Email notification stub
    log.info(
      `[EMAIL_STUB] sendRefundProcessedEmail → ${customer.email}, plan=${subscription?.product}, amount=${amount ? paystackService.convertFromKobo(amount) : 0}`,
    );

    log.info(`Refund processed for transaction ${id}`);
  } catch (error) {
    log.error('Failed to handle refund processed:', String(error));
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Event dispatcher
// ---------------------------------------------------------------------------

async function processWebhookEvent(webhookData: PaystackWebhookBody): Promise<void> {
  const { event, data } = webhookData;

  try {
    // Idempotency check.
    // BUG FIX (2026-09-23): the key was just the event NAME (e.g. "charge.success"),
    // so after the first-ever charge.success every later one was skipped as
    // "already processed" — purchases silently dropped. Key on the event's
    // unique identifier instead so retries dedupe but distinct events process.
    const dedupeKey = `paystack:${event}:${String(
      (data as any)?.id ?? (data as any)?.reference ?? (data as any)?.subscription_code ?? event,
    )}`;

    const existingEvent = await prisma.webhookEvent.findUnique({
      where: { eventId: dedupeKey },
    });

    if (existingEvent && existingEvent.processed) {
      log.info(`Event ${dedupeKey} already processed, skipping`);
      return;
    }

    // Upsert the event for tracking
    await prisma.webhookEvent.upsert({
      where: { eventId: dedupeKey },
      update: {
        processed: false,
        rawPayload: webhookData as any,
        errorCount: 0,
        lastError: null,
      },
      create: {
        eventId: dedupeKey,
        eventType: event,
        rawPayload: webhookData as any,
        processed: false,
      } as any,
    });

    // Dispatch to handler
    switch (event) {
      case 'subscription.create':
        await handleSubscriptionCreate(data);
        break;

      case 'charge.success':
      case 'invoice.payment_succeeded':
        await handlePaymentSuccess(data);
        break;

      case 'invoice.payment_failed':
        await handlePaymentFailure(data);
        break;

      case 'subscription.disable':
      case 'subscription.not_renew':
        await handleSubscriptionCancellation(data);
        break;

      case 'subscription.expiring_cards':
        await handleExpiringCards(data);
        break;

      case 'invoice.create':
        await handleInvoiceCreate(data);
        break;

      case 'invoice.update':
        await handleInvoiceUpdate(data);
        break;

      case 'charge.dispute.create':
      case 'charge.dispute.update':
        await handleRefundDispute(data);
        break;

      case 'refund.processed':
        await handleRefundProcessed(data);
        break;

      default:
        log.info(`Unhandled webhook event: ${event}`);
    }

    // Mark processed
    await prisma.webhookEvent.update({
      where: { eventId: event },
      data: { processed: true, processedAt: new Date() },
    });
  } catch (error) {
    log.error(`Failed to process webhook event ${event}: ${error}`);

    // Track error on the event record
    await prisma.webhookEvent
      .update({
        where: { eventId: event },
        data: {
          errorCount: { increment: 1 },
          lastError: error instanceof Error ? error.message : String(error),
        },
      })
      .catch((e) => log.error('Failed to update webhook event error:', String(e)));

    throw error;
  }
}

// ---------------------------------------------------------------------------
// Express handler (exported)
// ---------------------------------------------------------------------------

export const paystackWebhookHandler = async (req: Request, res: Response): Promise<void> => {
  try {
    log.info('Paystack webhook received');

    const webhookData: PaystackWebhookBody = req.body;

    if (!webhookData || !webhookData.event) {
      res.status(400).json({ error: 'Invalid payload — missing event field' });
      return;
    }

    log.info(`Event: ${webhookData.event}`);

    await processWebhookEvent(webhookData);

    log.success('Paystack webhook processed');
    res.status(200).json({
      status: 'success',
      eventType: webhookData.event,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    log.error('Paystack webhook processing failed:', String(error));
    res.status(500).json({ error: 'Webhook processing failed' });
  }
};
