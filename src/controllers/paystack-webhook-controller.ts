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
import { sendPlanStartedEmail } from '@/services/email/planStartedEmail';
import { handlePaystackCreditCharge } from '@/services/developerApi/billing';
import {
  buildPaystackChargeInvoice,
  isPaystackSubscriptionPayment,
  mapPaystackPlanToName,
  toIsoDate,
} from '@/utils/webhookInvoiceUtils';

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

/**
 * Map a Paystack plan `interval` (or legacy metadata.planType) to our plan
 * enum. NOTE: Paystack's yearly plans report interval "annually" (verified
 * live on PLN_vyzugnhn5hionq5) — unmapped, ₦25,000/year buyers were being
 * stamped plan 'free' with isPro:true.
 * 'quarterly' has no enum value in `planTypeEnum` (src/types/user.ts) and no
 * live plan uses it — it falls through to 'free' WITH a warning rather than
 * being silently mismapped.
 * Exported for unit tests.
 */
export function mapPlanTypeToEnum(
  planType: string,
): 'free' | 'trial_weekly' | 'charged_weekly' | 'trial_monthly' | 'charged_monthly' | 'trial_yearly' | 'charged_yearly' {
  switch (planType) {
    case 'weekly':
      return 'charged_weekly';
    case 'monthly':
      return 'charged_monthly';
    case 'yearly':
    case 'annually': // Paystack interval string for yearly plans
      return 'charged_yearly';
    default:
      log.warning(`mapPlanTypeToEnum: unknown plan interval "${planType}" — defaulting to 'free'`);
      return 'free';
  }
}

/**
 * Resolve the Subscription-table primary key for a Paystack payment event.
 *
 * Paystack plan codes are SHARED by every subscriber of the plan, so using a
 * bare plan_code as the row id makes customer B's payment land on customer
 * A's subscription row (live proof: Subscription PLN_j4x661p8objdmpy has
 * email peter@learnrithm.com but carries invoices from
 * darasimioyetola42@gmail.com). Preference order:
 *   1. the real per-subscriber subscription_code (invoice events carry it),
 *   2. `${plan_code}:${customer_code|email}` composite — one row per
 *      (plan, customer) pair, so each subscriber gets their own row,
 *   3. deterministic synthetic `sub_${email}_${plan_code|planType}` — stable
 *      across webhook retries (the old `sub_${email}_${Date.now()}` created
 *      a duplicate row on every redelivery).
 *
 * Legacy rows keyed by the bare plan_code are left untouched (backward
 * read-compat): the composite simply misses on findUnique and a properly
 * scoped row is created.
 * Exported for unit tests.
 */
export function derivePaystackSubscriptionId(data: {
  subscription_code?: string | null;
  subscription?: { subscription_code?: string | null } | null;
  plan?: { plan_code?: string | null } | null;
  customer?: { email?: string | null; customer_code?: string | null } | null;
  metadata?: Record<string, unknown> | null;
}): string {
  const realCode = data.subscription_code || data.subscription?.subscription_code;
  if (realCode) return realCode;

  const customerKey = data.customer?.customer_code || data.customer?.email;
  if (data.plan?.plan_code && customerKey) {
    return `${data.plan.plan_code}:${customerKey}`;
  }

  const planKey =
    data.plan?.plan_code ||
    (typeof data.metadata?.planType === 'string' ? data.metadata.planType : null) ||
    'unknown';
  return `sub_${data.customer?.email || 'unknown'}_${planKey}`;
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

    log.info(`Processing payment success: txn=${id}, plan=${plan?.interval}, meta=${JSON.stringify(metadata)?.slice(0, 120)}`);

    // Resolve the user id from email — applyUserEntitlement writes by id.
    // metadata.userId, when present, is treated as a fallback identifier but is
    // not guaranteed to be a Prisma user id, so the email lookup is
    // authoritative (fixes invoices stamped with another user's id).
    const user = customer?.email
      ? await prisma.user.findUnique({
          where: { email: customer.email },
          select: { id: true, name: true, country: true, email: true },
        })
      : null;

    if (isPaystackSubscriptionPayment(data)) {
      // Subscription payment — the money-moving event for BOTH checkout-
      // initiated charges AND subscription-cron renewals. The old gate
      // (`plan && metadata?.planType`) missed every cron renewal because
      // those payloads carry `metadata.invoice_action` instead of
      // `planType` — all 59 card/direct-debit recurring charges
      // (NGN 219,832.12) produced no invoice.
      //
      // Per-customer row scoping: plan codes are shared by every subscriber,
      // so a bare plan_code as the Subscription id made customer B's payment
      // land on customer A's row. `derivePaystackSubscriptionId` prefers the
      // real subscription_code, else a `${plan_code}:${customer}` composite,
      // else a retry-stable synthetic (no Date.now()).
      const subscriptionCode = derivePaystackSubscriptionId(data);

      // The transaction's OWN currency — never a hardcoded NGN (live account
      // transacts NGN and USD, e.g. USD plans PLN_fy2fwmvqy3z0ffl et al.).
      const currency = (data.currency || plan?.currency || 'NGN').toUpperCase();
      const productName = mapPaystackPlanToName(plan?.interval, plan?.name, currency);

      let subscription = await prisma.subscription.findUnique({
        where: { id: subscriptionCode },
      });

      const paidAtIso = toIsoDate(data.paid_at || data.createdAt, new Date()) || new Date().toISOString();

      if (!subscription) {
        subscription = await prisma.subscription.create({
          data: {
            id: subscriptionCode,
            userId: user?.id || (metadata?.userId as string) || customer?.email || '',
            email: customer?.email || '',
            status: 'active',
            product: productName,
            trialEndsAt: null,
            subscriptionCreatedAt: paidAtIso,
            subscriptionStartAt: paidAtIso,
            subscriptionRenewsAt:
              toIsoDate(data.next_payment_date) ||
              new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
            cardBrand: data.authorization?.card_type?.trim() || null,
            cardLastFour: data.authorization?.last4 || null,
          },
        });
        log.info(`Created subscription ${subscription.id} for user ${customer?.email}`);
      } else {
        // Existing row for THIS customer (subscription_code or composite
        // match) — refresh status/renews-at/card instead of piggybacking on
        // a shared plan row.
        subscription = await prisma.subscription.update({
          where: { id: subscriptionCode },
          data: {
            status: 'active',
            subscriptionRenewsAt:
              toIsoDate(data.next_payment_date) || subscription.subscriptionRenewsAt,
            cardBrand: data.authorization?.card_type?.trim() || subscription.cardBrand,
            cardLastFour: data.authorization?.last4 || subscription.cardLastFour,
          },
        });
        log.info(`Updated subscription ${subscription.id} for user ${customer?.email}`);
      }

      // Paid invoice — deterministic id `inv_<txn id>` (was
      // `inv_<txn>_<Date.now()>`, so every retry duplicated the row),
      // minor-unit conversion via the transaction's own currency
      // (inside the builder), uppercase currency, ISO period dates.
      const invoice = buildPaystackChargeInvoice(
        data,
        user ? { id: user.id, email: user.email } : null,
      );
      if (invoice) {
        // Scope the invoice to the same per-customer subscription key used
        // for the Subscription row — the builder's plan_code fallback is
        // shared by all subscribers of the plan.
        invoice.subscriptionId = subscriptionCode;
        // `id` is the upsert key — it must NOT appear in the update payload
        // (Prisma rejects it → validation error → 500 → Paystack retry loop).
        const { id: payedInvoiceId, ...payedInvoiceUpdate } = invoice as unknown as Record<string, unknown>;
        await prisma.subscriptionInvoice.upsert({
          where: { id: payedInvoiceId as any },
          update: payedInvoiceUpdate as any,
          create: invoice as any,
        });
        log.info(
          `Invoice ${invoice.id} upserted for ${invoice.email} — ${invoice.amount} ${invoice.currency} (${invoice.billingReason})`,
        );
      }

      if (!user) {
        log.warning(
          `Payment success: no user found for ${customer?.email}; skipping entitlement grant`,
        );
      } else {
        // SERVER TRUTH: derive the granted plan from plan.interval — the
        // client-supplied metadata.planType is trusted ONLY when no plan
        // object exists (one-time payments). When both are present and
        // disagree, the server plan wins (trust-the-client fix).
        const clientPlanType =
          typeof metadata?.planType === 'string' ? (metadata.planType as string) : null;
        let grantedPlan: ReturnType<typeof mapPlanTypeToEnum>;
        if (plan?.interval) {
          grantedPlan = mapPlanTypeToEnum(plan.interval);
          if (clientPlanType && mapPlanTypeToEnum(clientPlanType) !== grantedPlan) {
            log.warning(
              `Plan mismatch for txn ${id}: metadata.planType="${clientPlanType}" vs server plan.interval="${plan.interval}" — using server (${grantedPlan})`,
            );
          }
        } else {
          grantedPlan = mapPlanTypeToEnum(clientPlanType || 'monthly');
        }
        await applyUserEntitlement(user.id, {
          isPro: true,
          plan: grantedPlan,
          status: 'active',
          productId: plan?.plan_code ?? null,
          expiresAt: data.next_payment_date ? new Date(data.next_payment_date) : null,
          purchasedAt: new Date(),
        });

        // Fire-and-forget: welcome to Pro notification
        notifyWelcomePro(user.id).catch((error) => {
          log.error('Failed to send welcome Pro notification:', error);
        });

        log.info(
          `Granted Pro entitlement to user ${user.id} (${customer?.email}), plan=${grantedPlan}`,
        );

        // "Plan started" transactional email — fire-and-forget, first PAID
        // charge of a plan only. Renewals intentionally don't email: mirror
        // buildPaystackChargeInvoice's renewal detection (subscription-cron
        // charges carry metadata.invoice_action; any charge tied to an
        // existing subscription_code is also a cycle). An unknown interval
        // (grantedPlan 'free') would mislabel the plan, so it is skipped too.
        const isPaystackRenewal =
          Boolean(data.metadata && 'invoice_action' in data.metadata) ||
          Boolean(data.subscription_code || data.subscription?.subscription_code);
        const paystackEndsAt = data.next_payment_date
          ? new Date(data.next_payment_date)
          : invoice
            ? new Date(invoice.subscriptionEndAt)
            : null;
        if (
          grantedPlan !== 'free' &&
          !isPaystackRenewal &&
          paystackEndsAt &&
          !Number.isNaN(paystackEndsAt.getTime())
        ) {
          sendPlanStartedEmail({
            userId: user.id,
            email: user.email,
            name: user.name ?? null,
            planLabel:
              grantedPlan === 'charged_yearly'
                ? 'yearly'
                : grantedPlan === 'charged_weekly'
                  ? 'weekly'
                  : 'monthly',
            planEndsAt: paystackEndsAt,
            source: 'paystack',
          }).catch(() => {});
        }
      }

      // Email notification stub
      log.info(
        `[EMAIL_STUB] sendSubscriptionSuccessEmail → ${customer?.email}, plan=${plan?.interval || metadata?.planType}`,
      );

      log.info(`Payment success processed for subscription ${subscriptionCode}`);

      // Non-blocking founder Telegram alert
      notifyTelegramPurchase({
        eventType: 'purchase',
        platform: 'Paystack',
        user: {
          id: user?.id ?? (metadata?.userId as string) ?? customer?.email ?? '',
          name: user?.name,
          email: customer?.email,
          country: user?.country,
        },
        amount: amount ? paystackService.convertFromMinorUnits(amount, currency) : undefined,
        currency,
        product: productName,
      }).catch(() => {});
    } else {
      log.info(`Regular payment processed for transaction ${id}, amount: ${amount}`);

      // Non-blocking founder Telegram alert (one-off payment)
      notifyTelegramPurchase({
        eventType: 'purchase',
        platform: 'Paystack',
        user: { id: String(id), email: customer?.email ?? '' },
        amount: amount
          ? paystackService.convertFromMinorUnits(amount, (data.currency || 'NGN').toUpperCase())
          : undefined,
        currency: (data.currency || 'NGN').toUpperCase(),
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

    if (isPaystackSubscriptionPayment(data)) {
      // Same per-customer scoping as handlePaymentSuccess (plan codes are
      // shared across subscribers; synthetic ids must be retry-stable).
      const subscriptionCode = derivePaystackSubscriptionId(data);
      const currency = (data.currency || 'NGN').toUpperCase();

      const subscription = await prisma.subscription.findUnique({
        where: { id: subscriptionCode },
      });

      if (subscription) {
        // Deterministic id — retries upsert instead of duplicating the
        // failed-charge record.
        await prisma.subscriptionInvoice.upsert({
          where: { id: `inv_failed_${id}` as any },
          update: { status: 'failed' } as any,
          create: {
            id: `inv_failed_${id}`,
            subscriptionId: subscriptionCode,
            userId: subscription.userId || (metadata?.userId as string) || '',
            email: customer?.email || subscription.email || '',
            status: 'failed',
            product: subscription.product || (metadata?.planType as string) || '',
            billingReason: 'renewal',
            amount: data.amount ? paystackService.convertFromMinorUnits(data.amount, currency) : 0,
            currency,
            subscriptionStartAt: subscription.subscriptionStartAt || '',
            subscriptionEndAt: subscription.subscriptionRenewsAt || '',
          } as any,
        });

        await prisma.subscription.update({
          where: { id: subscriptionCode },
          data: { status: 'attention' },
        });

        log.info(`Payment failure processed for subscription ${subscriptionCode}`);

        // Email notification stub
        log.info(
          `[EMAIL_STUB] sendPaymentFailureEmail → ${customer?.email}, plan=${plan?.interval || metadata?.planType}`,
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

    // P2025 fix: the update previously ran unconditionally, so a missing
    // Subscription row threw before the entitlement revoke below EVER ran
    // (live: subscription.not_renew/disable events stuck processed=false
    // with errorCount=1). Update only when the row exists and ALWAYS
    // proceed to user resolution + revoke.
    if (subscription) {
      await prisma.subscription.update({
        where: { id: subscription_code },
        data: { status: 'cancelled' },
      });
      log.info(`Subscription ${subscription_code} marked cancelled`);
    } else {
      log.warning(
        `Subscription ${subscription_code} not found for cancellation — proceeding with entitlement revoke anyway`,
      );
    }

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

    // Cross-event dedupe: charge.success and invoice.create both describe
    // the SAME renewal but carry distinct Paystack ids (txn id vs invoice
    // id), so id-determinism alone cannot stop a double row when
    // invoice.create is delivered after the charge (redelivery / out-of-
    // order). Skip when a PAID invoice for this subscription already
    // covers this period (its start is at/after this period_start — the
    // charge for the period always lands at/after the period begins).
    const periodStartIso = toIsoDate(data.period_start);
    if (periodStartIso) {
      const alreadyPaid = await prisma.subscriptionInvoice.findFirst({
        where: {
          subscriptionId: subscription_code,
          status: 'paid',
          subscriptionStartAt: { gte: periodStartIso },
        },
      });
      if (alreadyPaid) {
        log.info(
          `Paid invoice ${alreadyPaid.id} already covers period starting ${periodStartIso} for ${subscription_code} — skipping invoice.create`,
        );
        return;
      }
    }

    // PENDING invoice row (Paystack creates the invoice before charging).
    // The paid invoice is written from charge.success — the single source of
    // truth for money movement — so this must never mark itself paid from
    // `subscription.status` (that is the SUBSCRIPTION state like
    // "attention", not the payment state; the old code stored it as the
    // invoice status).
    // Deterministic id per payment: prefer the invoice's own data.id so
    // retries upsert the same row (fallback: the subscription-scoped
    // pending key, reused across cycles).
    const invoiceId = id ? `inv_${id}` : `inv_pending_${subscription_code}`;

    await prisma.subscriptionInvoice.upsert({
      where: { id: invoiceId as any },
      update: { status: 'pending' } as any,
      create: {
        id: invoiceId,
        subscriptionId: subscription_code,
        userId: dbSubscription.userId || '',
        email: customer.email,
        status: 'pending',
        product: (metadata?.planType as string) || dbSubscription.product || '',
        billingReason: billing_reason || 'subscription_cycle',
        amount: amount
          ? paystackService.convertFromMinorUnits(amount, (currency || 'NGN').toUpperCase())
          : 0,
        currency: (currency || 'NGN').toUpperCase(),
        subscriptionStartAt: toIsoDate(data.period_start) || dbSubscription.subscriptionStartAt || '',
        subscriptionEndAt: toIsoDate(data.period_end) || dbSubscription.subscriptionRenewsAt || '',
      } as any,
    });

    log.info(`Pending invoice ${invoiceId} tracked for subscription ${subscription_code}`);
  } catch (error) {
    log.error('Failed to handle invoice creation:', String(error));
    throw error;
  }
}

async function handleInvoiceUpdate(data: PaystackWebhookBody['data']): Promise<void> {
  try {
    const subscription_code = data.subscription_code || data.subscription?.subscription_code;
    const { customer, amount, currency, status } = data;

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

    // Order by period start (ISO strings sort chronologically) — invoice ids
    // are `inv_<numeric Paystack id>` strings whose LEXICOGRAPHIC order is
    // wrong (inv_45 > inv_123), which could reconcile the wrong cycle's row
    // now that pending rows are per-invoice instead of one reused row.
    const pendingInvoice = await prisma.subscriptionInvoice.findFirst({
      where: { subscriptionId: subscription_code, status: 'pending' },
      orderBy: { subscriptionStartAt: 'desc' },
    });

    if (!pendingInvoice) {
      log.info(`No pending invoice for subscription ${subscription_code} — nothing to update`);
      return;
    }

    // charge.success is the authoritative writer of PAID invoices
    // (`inv_<txn id>`). Marking this pending row paid too would double-count
    // the same charge in the dashboard, so only promote it when NO paid
    // invoice exists for the subscription (backstop for a lost
    // charge.success delivery).
    if (status === 'paid') {
      const paidExists = await prisma.subscriptionInvoice.findFirst({
        where: { subscriptionId: subscription_code, status: 'paid' },
      });
      if (!paidExists) {
        await prisma.subscriptionInvoice.update({
          where: { id: pendingInvoice.id as any },
          data: {
            status: 'paid',
            amount: amount
              ? paystackService.convertFromMinorUnits(amount, (currency || 'NGN').toUpperCase())
              : pendingInvoice.amount,
            currency: (currency || 'NGN').toUpperCase(),
            subscriptionStartAt: toIsoDate(data.period_start) || pendingInvoice.subscriptionStartAt,
            subscriptionEndAt: toIsoDate(data.period_end) || pendingInvoice.subscriptionEndAt,
          } as any,
        });
        log.info(`Pending invoice promoted to paid for subscription ${subscription_code} (charge.success backstop)`);
        return;
      }
      // A paid invoice already exists (charge.success wrote it) — drop the
      // pending row to failed-less limbo by keeping it pending; it will be
      // reused next cycle.
      log.info(`Paid invoice already exists for ${subscription_code} — leaving pending row untouched`);
      return;
    }

    await prisma.subscriptionInvoice.update({
      where: { id: pendingInvoice.id as any },
      data: {
        amount: amount
          ? paystackService.convertFromMinorUnits(amount, (currency || 'NGN').toUpperCase())
          : pendingInvoice.amount,
        currency: (currency || 'NGN').toUpperCase(),
        subscriptionStartAt: toIsoDate(data.period_start) || pendingInvoice.subscriptionStartAt,
        subscriptionEndAt: toIsoDate(data.period_end) || pendingInvoice.subscriptionEndAt,
      } as any,
    });
    log.info(`Invoice updated for subscription ${subscription_code}`);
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
      `[EMAIL_STUB] sendRefundDisputeEmail → ${customer.email}, plan=${(metadata.planType as string) || subscription?.product}, amount=${amount ? paystackService.convertFromMinorUnits(amount, (data.currency || 'NGN').toUpperCase()) : 0}`,
    );

    log.info(`Refund/dispute processed for transaction ${id}`);
  } catch (error) {
    log.error('Failed to handle refund/dispute:', String(error));
    throw error;
  }
}

/**
 * refund.processed — the money moved BACK. For subscription payments
 * (plan/subscription reference present): mark the matching paid/failed
 * invoices 'refunded' and revoke the Pro entitlement. One-time-payment
 * refunds only log (no subscription entitlement to revoke).
 */
async function handleRefundProcessed(data: PaystackWebhookBody['data']): Promise<void> {
  try {
    const { id, amount, currency, customer, transaction_reference, refund_reference } = data;

    log.info(`Processing refund: txn=${id}, ref=${transaction_reference}, refund_ref=${refund_reference}`);

    if (!customer?.email) {
      log.info('Skipping refund processed — missing customer info');
      return;
    }

    const isSubscriptionPayment = isPaystackSubscriptionPayment(data);

    if (isSubscriptionPayment) {
      // Invoice ids are deterministic per payment (`inv_<txn id>` from
      // charge.success, `inv_failed_<txn id>` from invoice.payment_failed).
      // The refund payload's own id / transaction_reference are the other
      // candidate keys Paystack may report for the refunded charge.
      const invoiceIds = [
        `inv_${id}`,
        `inv_failed_${id}`,
        ...(transaction_reference ? [`inv_${transaction_reference}`] : []),
      ];
      // SubscriptionInvoice.id is Json — the `in` filter is rejected on Json
      // ids (PrismaClientValidationError), so update per-id instead.
      let marked = 0;
      for (const invoiceId of invoiceIds) {
        // Json-typed id: scalar shorthand is rejected by updateMany — the
        // explicit { equals } form is required.
        const r = await prisma.subscriptionInvoice.updateMany({
          where: { id: { equals: invoiceId } } as any,
          data: { status: 'refunded' },
        });
        marked += r.count;
      }
      log.info(
        `Marked ${marked} invoice(s) refunded for transaction ${id} (${customer.email})`,
      );
    }

    // Resolve the user id from email — applyUserEntitlement writes by id.
    const user = await prisma.user.findUnique({
      where: { email: customer.email },
      select: { id: true, name: true, country: true },
    });

    if (!user) {
      log.warning(
        `Refund processed: no user found for ${customer.email}; skipping entitlement revoke`,
      );
    } else if (isSubscriptionPayment) {
      await applyUserEntitlement(user.id, {
        isPro: false,
        plan: 'free',
        // EntitlementUpdate.status's union predates refund handling; the
        // underlying User.subscriptionStatus column is a dynamic string.
        status: 'refunded' as any,
      });
      log.info(`Revoked Pro entitlement for user ${user.id} (${customer.email}) — refund`);
    }

    // Email notification stub
    log.info(
      `[EMAIL_STUB] sendRefundProcessedEmail → ${customer.email}, amount=${amount ? paystackService.convertFromMinorUnits(amount, (currency || 'NGN').toUpperCase()) : 0}`,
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

  // Idempotency check.
  // BUG FIX (2026-09-23): the key was just the event NAME (e.g. "charge.success"),
  // so after the first-ever charge.success every later one was skipped as
  // "already processed" — purchases silently dropped. Key on the event's
  // unique identifier instead so retries dedupe but distinct events process.
  // (Declared OUTSIDE the try so the catch block can update the same row —
  // the success path previously updated `where: { eventId: event }`, which
  // never matched and made every webhook 500 + retry forever.)
  const dedupeKey = `paystack:${event}:${String(
    (data as any)?.id ?? (data as any)?.reference ?? (data as any)?.subscription_code ?? event,
  )}`;

  try {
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
        // WebhookEvent has NO schema defaults for these — runtime validation
        // error (Argument createdAt is missing) if omitted, which 500s every
        // delivery and sends Paystack into a retry loop.
        createdAt: new Date(),
        errorCount: 0n,
      } as any,
    });

    // Dispatch to handler
    switch (event) {
      case 'subscription.create':
        await handleSubscriptionCreate(data);
        break;

      case 'charge.success':
        // NOTE: 'invoice.payment_succeeded' is a Stripe-ism — Paystack has
        // no such event, and routing it here double-created subscriptions/
        // invoices alongside charge.success for the same payment. Removed;
        // unknown events now fall to default and are logged.
        // Developer API credit top-ups belong to a partner account, not a learner:
        // credit the partner's balance (idempotent per reference) and stop.
        if (await handlePaystackCreditCharge(data as unknown as { reference?: unknown; metadata?: unknown })) break;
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

    // Mark processed — keyed on the DEDUPE KEY. This previously updated
    // `where: { eventId: event }` (the bare event NAME, e.g. "charge.success"),
    // which never matched the upserted row → P2025 on every webhook → the
    // caller returned 500 → Paystack retried forever, and since processed
    // never flipped to true the same charge could be re-handled and
    // duplicated.
    await prisma.webhookEvent.update({
      where: { eventId: dedupeKey },
      data: { processed: true, processedAt: new Date() },
    });
  } catch (error) {
    log.error(`Failed to process webhook event ${event}: ${error}`);

    // Track error on the event record (same dedupe-key fix)
    await prisma.webhookEvent
      .update({
        where: { eventId: dedupeKey },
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
