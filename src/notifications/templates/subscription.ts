/**
 * notifications/templates/subscription.ts
 *
 * Subscription lifecycle copy (spec Phase 7/9H/31).
 *
 * Voice: calm, honest, adult. This module exists to REPLACE the previous
 * Gen-Z all-caps copy ("🎉 WELCOME TO PRO LEVEL!", "💪 BOSS MOVE!"). No hype,
 * no "50% OFF!!!", no fear-mongering. ≤1 emoji, no all-caps, ≤1 exclamation
 * mark per message.
 *
 * Five entries, disambiguated by reason:
 *   WELCOME_PRO             — purchase / grant
 *   SUBSCRIPTION_EXPIRING   — upcoming end
 *   SUBSCRIPTION_EXPIRED    — access ended
 *   SUBSCRIPTION_BILLING    — payment issue
 *   SUBSCRIPTION_CANCELLED  — user-initiated cancel (access continues)
 */

import { NotificationReason, NotificationType } from '@/notifications/constants';
import type {
  NotificationTemplateEntry,
  RenderedMessage,
  TemplateVars
} from '@/notifications/types';

export const SUBSCRIPTION_TEMPLATES: NotificationTemplateEntry[] = [
  // ── Welcome / activation ──────────────────────────────────────────────────
  {
    id: 'subscription.welcome_pro',
    type: NotificationType.WELCOME_PRO,
    reason: NotificationReason.WELCOME_PRO,
    priority: 3,
    variants: [
      (): RenderedMessage => ({
        title: 'Pro is active',
        body: 'Pro is active. Unlimited quizzes and courses — thanks for backing your learning.'
      }),
      (): RenderedMessage => ({
        title: 'Welcome to Pro',
        body: 'Your Pro access is live — unlimited quizzes and courses, ready when you are.'
      }),
      (): RenderedMessage => ({
        title: 'Pro is unlocked',
        body: 'Pro is unlocked. Unlimited quizzes and courses are yours now.'
      }),
      (): RenderedMessage => ({
        title: 'Pro is active',
        body: 'Thanks for backing your learning. Pro is active — unlimited access, nothing held back.'
      })
    ]
  },

  // ── Expiring ──────────────────────────────────────────────────────────────
  {
    id: 'subscription.expiring',
    type: NotificationType.SUBSCRIPTION,
    reason: NotificationReason.SUBSCRIPTION_EXPIRING,
    priority: 4,
    variants: [
      (): RenderedMessage => ({
        title: 'Pro ends soon',
        body: 'Your Pro access ends soon. Rejoin anytime.'
      }),
      (): RenderedMessage => ({
        title: 'Pro ends soon',
        body: 'A quick note: your Pro subscription is ending soon.'
      }),
      (): RenderedMessage => ({
        title: 'Pro ends soon',
        body: 'Pro ends soon — your access stays active until then, no action needed.'
      }),
      (): RenderedMessage => ({
        title: 'A heads-up on Pro',
        body: 'Your Pro period is nearly up. Your courses and progress stay either way.'
      })
    ]
  },

  // ── Expired ───────────────────────────────────────────────────────────────
  {
    id: 'subscription.expired',
    type: NotificationType.SUBSCRIPTION,
    reason: NotificationReason.SUBSCRIPTION_EXPIRED,
    priority: 4,
    variants: [
      (): RenderedMessage => ({
        title: 'Pro ended',
        body: "Your Pro access has ended. Rejoin whenever you're ready."
      }),
      (): RenderedMessage => ({
        title: 'Pro ended',
        body: 'Pro ended. Your courses and progress are still saved — come back anytime.'
      }),
      (): RenderedMessage => ({
        title: 'Back on the free plan',
        body: "You're back on the free plan. Rejoin Pro whenever it fits."
      }),
      (): RenderedMessage => ({
        title: 'Pro ended',
        body: 'Pro has ended. Nothing is lost — your learning is saved for whenever you return.'
      })
    ]
  },

  // ── Billing issue ─────────────────────────────────────────────────────────
  {
    id: 'subscription.billing',
    type: NotificationType.SUBSCRIPTION,
    reason: NotificationReason.SUBSCRIPTION_BILLING,
    priority: 5,
    variants: [
      (): RenderedMessage => ({
        title: 'Payment issue',
        body: "There's a payment issue with your Pro subscription. Tap to fix it so your access continues."
      }),
      (): RenderedMessage => ({
        title: 'Payment issue',
        body: "Your Pro payment didn't go through. Tap to update your payment details."
      }),
      (): RenderedMessage => ({
        title: 'Payment issue',
        body: 'A payment on your Pro subscription failed. Fix it when you have a moment to keep your access.'
      }),
      (): RenderedMessage => ({
        title: 'Update your payment',
        body: 'We could not process your last Pro payment. Updating your details keeps your access uninterrupted.'
      })
    ]
  },

  // ── Cancelled (access continues until period end) ─────────────────────────
  {
    id: 'subscription.cancelled',
    type: NotificationType.SUBSCRIPTION,
    reason: NotificationReason.SUBSCRIPTION_CANCELLED,
    priority: 3,
    variants: [
      (): RenderedMessage => ({
        title: 'Subscription cancelled',
        body: "Your Pro subscription is cancelled. You'll keep access until the end of your billing period."
      }),
      (): RenderedMessage => ({
        title: 'Cancellation confirmed',
        body: 'Cancellation confirmed. Pro stays active until your current period ends.'
      }),
      (): RenderedMessage => ({
        title: 'Subscription cancelled',
        body: "Got it — your Pro subscription won't renew. Access continues until the period ends."
      }),
      (): RenderedMessage => ({
        title: 'Cancellation confirmed',
        body: 'Your subscription is cancelled. Pro remains active through the end of this billing period.'
      })
    ]
  }
];
