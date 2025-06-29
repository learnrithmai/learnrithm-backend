import prisma from "@/config/db/prisma";
import { asyncWrapper } from "@/middleware/asyncWrapper";
import { sendDynamicEmail } from "@/utils/emailUtils";
import { formattedPlan, logPaymentMsg } from "@/utils/paymentUtils";
import { planType } from "@prisma/client";
import { Request, Response } from "express";

export const subscriptionHandler = asyncWrapper(async (req: Request, res: Response) => {
  const { meta, data } = req.body;
  if (!meta?.event_name || !data?.attributes) {
    return res.status(400).json({ message: "Invalid webhook payload" });
  }
  const { event_name } = meta;
  const attributes = data.attributes;

  const user = await prisma.user.findFirst({
    where: { email: attributes.user_email },
  });

  if (!user) {
    return res.status(404).json({ error: "User with that email not found" });
  }

  try {
    switch (event_name) {
      case "subscription_created": {
        // Create a new subscription - use string ID as-is from Lemon Squeezy
        await prisma.subscription.create({
          data: {
            id: String(data.id), // Convert to string to handle both formats
            userId: user.id,
            email: user.email,
            cardBrand: attributes.card_brand || null,
            cardLastFour: attributes.card_last_four || null,
            status: attributes.status,
            trialEndsAt: attributes.trial_ends_at ? `${new Date(attributes.trial_ends_at)}` : null,
            product: attributes.product_name,
            subscriptionCreatedAt: `${new Date(attributes.created_at)}`,
            subscriptionStartAt: `${new Date(attributes.created_at)}`,
            subscriptionRenewsAt: attributes.renews_at ? `${new Date(attributes.renews_at)}` : `${new Date()}`,
          },
        });

        // Update the user's plan and subscription expiration date
        await prisma.user.update({
          where: { id: user.id },
          data: {
            plan: formattedPlan(attributes.product_name, attributes.status === "on_trial") as planType,
          },
        });

        // Send dynamic email for subscription creation
        await sendDynamicEmail(
          { name: user.name, email: user.email },
          {
            product: attributes.product_name,
            id: String(data.id),
            orderDate: new Date(attributes.created_at),
            orderAmount: 0, // Real Lemon Squeezy doesn't always include amount in subscription webhooks
            cardBrand: attributes.card_brand || undefined,
            cardLastFour: attributes.card_last_four || undefined,
            country: user.country || undefined, // Use user's country from DB
            status: attributes.status,
            trialEndsAt: attributes.trial_ends_at,
            subscriptionRenewsAt: attributes.renews_at,
          },
          event_name
        );

        await logPaymentMsg(
          {
            email: attributes.user_email,
            trialEndsAt: attributes.trial_ends_at,
            cardBrand: attributes.card_brand,
            cardLastFour: attributes.card_last_four,
            subscriptionStartAt: attributes.created_at,
            subscriptionRenewsAt: attributes.renews_at,
            status: attributes.status,
          },
          event_name
        );
        break;
      }

      case "subscription_updated": {
        // Update subscription record
        await prisma.subscription.update({
          where: { id: String(data.id) },
          data: {
            status: attributes.status,
            product: attributes.product_name,
            cardBrand: attributes.card_brand || null,
            cardLastFour: attributes.card_last_four || null,
            trialEndsAt: attributes.trial_ends_at ? `${new Date(attributes.trial_ends_at)}` : null,
            subscriptionRenewsAt: attributes.renews_at ? `${new Date(attributes.renews_at)}` : `${new Date()}`,
            subscriptionStartAt: `${new Date(attributes.updated_at)}`,
          },
        });

        // Update the user's plan (if needed)
        await prisma.user.update({
          where: { id: user.id },
          data: {
            plan: formattedPlan(attributes.product_name, attributes.status === "on_trial") as planType,
          },
        });

        // Send dynamic email for subscription update
        await sendDynamicEmail(
          { name: user.name, email: user.email },
          {
            product: attributes.product_name,
            id: String(data.id),
            orderDate: new Date(attributes.updated_at),
            orderAmount: 0,
            cardBrand: attributes.card_brand || undefined,
            cardLastFour: attributes.card_last_four || undefined,
            country: user.country || undefined,
            status: attributes.status,
            trialEndsAt: attributes.trial_ends_at,
            subscriptionRenewsAt: attributes.renews_at,
          },
          event_name
        );

        await logPaymentMsg(attributes, event_name);

        // Create/update notifier for subscription update
        await prisma.notifier.create({
          data: {
            userId: user.id,
            email: user.email,
            notifyType: "subscription_updated",
            notify: new Date(),
          },
        });
        break;
      }

      case "subscription_cancelled": {
        // Delete the subscription record
        await prisma.subscription.delete({
          where: { id: String(data.id) },
        });

        // Update user's plan to free
        await prisma.user.update({
          where: { id: user.id },
          data: {
            plan: "free",
          },
        });

        // Send dynamic email for subscription cancellation
        await sendDynamicEmail(
          { name: user.name, email: user.email },
          {
            product: attributes.product_name,
            id: String(data.id),
            orderDate: new Date(),
            orderAmount: 0,
            cardBrand: attributes.card_brand || undefined,
            cardLastFour: attributes.card_last_four || undefined,
            country: user.country || undefined,
            status: attributes.status,
            trialEndsAt: attributes.trial_ends_at,
            subscriptionRenewsAt: attributes.renews_at,
          },
          event_name
        );

        await logPaymentMsg(attributes, event_name);

        // Create/update notifier for cancellation
        await prisma.notifier.create({
          data: {
            userId: user.id,
            email: user.email,
            notifyType: "subscription_cancelled",
            notify: new Date(),
          },
        });
        break;
      }

      case "subscription_expired": {
        // Update subscription status to expired
        await prisma.subscription.update({
          where: { id: String(data.id) },
          data: { status: "expired" },
        });

        // Update user's plan to free
        await prisma.user.update({
          where: { id: user.id },
          data: {
            plan: "free",
          },
        });

        // Send dynamic email for subscription expiration
        await sendDynamicEmail(
          { name: user.name, email: user.email },
          {
            product: attributes.product_name,
            id: String(data.id),
            orderDate: new Date(), // using current date as expiration time
            orderAmount: 0,
            cardBrand: attributes.card_brand || undefined,
            cardLastFour: attributes.card_last_four || undefined,
            country: user.country || undefined,
            status: attributes.status,
            trialEndsAt: attributes.trial_ends_at,
            subscriptionRenewsAt: attributes.renews_at,
          },
          event_name
        );

        await logPaymentMsg(attributes, event_name);

        // Create/update notifier for expiration
        await prisma.notifier.create({
          data: {
            userId: user.id,
            email: user.email,
            notifyType: "subscription_expired",
            notify: new Date(),
          },
        });
        break;
      }

      default:
        console.warn(`Unhandled event type: ${event_name}`);
        return res.status(400).json({ message: "Unhandled event type" });
    }

    return res.status(200).json({ message: "Webhook processed successfully" });
  } catch (error) {
    console.error("Error processing webhook:", error);
    return res.status(500).json({ message: "Internal server error" });
  }
});

export const subscriptionPaymentHandler = asyncWrapper(async (req: Request, res: Response) => {
  const { meta, data } = req.body;

  if (!meta?.event_name || !data?.attributes) {
    return res.status(400).json({ message: "Invalid webhook payload" });
  }
  const { event_name } = meta;
  const attributes = data.attributes;

  const user = await prisma.user.findFirst({
    where: { email: attributes.user_email },
  });

  const subscription = await prisma.subscription.findFirst({
    where: { id: String(attributes.subscription_id) },
  });
  if (!subscription) {
    return res.status(404).json({ error: "subscription with that id not found" });
  }

  try {
    switch (event_name) {
      case "subscription_payment_success": {
        await logPaymentMsg({ email: subscription.email }, event_name);

        if (subscription.cardBrand !== attributes.card_brand || subscription.cardLastFour !== attributes.card_last_four) {
          // Update the subscription record with the new payment details
          await prisma.subscription.update({
            where: { id: subscription.id },
            data: {
              cardBrand: attributes.card_brand,
              cardLastFour: attributes.card_last_four,
            },
          });
        }

        // Create a new invoice record for the successful payment.
        await prisma.subscriptionInvoice.create({
          data: {
            id: data.id,
            subscriptionId: subscription.id,
            userId: subscription.userId,
            email: subscription.email,
            billingReason: attributes.billing_reason,
            status: attributes.status,
            product: subscription.product,
            // Convert from cents to decimal dollars (e.g., 1250 cents -> 12.50)
            amount: attributes.total ? Number(attributes.total) / 100 : null,
            currency: attributes.currency || null,
            subscriptionStartAt: attributes.updated_at,
            subscriptionEndAt: subscription.subscriptionRenewsAt,
          },
        });

        // Send dynamic email for payment success
        await sendDynamicEmail(
          { name: subscription.email, email: subscription.email },
          {
            product: subscription.product,
            id: data.id,
            orderDate: attributes.updated_at,
            // Convert from cents to decimal for display in email
            orderAmount: attributes.total ? Number(attributes.total) / 100 : 0,
            cardBrand: subscription.cardBrand || undefined,
            cardLastFour: subscription.cardLastFour || undefined,
            country: user?.country || undefined,
            status: attributes.status,
            subscriptionRenewsAt: subscription.subscriptionRenewsAt,
          },
          event_name
        );

        // Create/update notifier for payment success
        await prisma.notifier.create({
          data: {
            userId: subscription.userId,
            email: subscription.email,
            notifyType: "subscription_payment_success",
            notify: new Date(),
          },
        });

        // Referral system logic
        try {
          const userReferral = await prisma.userReferred.findFirst({
            where: { userId: subscription.userId },
          });

          if (userReferral) {
            try {
              const referrer = await prisma.partner.findUnique({
                where: { id: userReferral.partnerId },
              });

              if (referrer) {
                // Convert from cents to decimal and calculate 60% commission
                const referralAmount = attributes.total ? Number(attributes.total) * 0.6 / 100 : 0; // 60% of the subscription price

                await prisma.partner.update({
                  where: { id: referrer.id },
                  data: {
                    totalCashEarned: {
                      increment: referralAmount
                    },
                    totalReferredUsers: referrer.totalReferredUsers + 1,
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
              }
            } catch (err: unknown) {
              console.error("Error processing partner referral:", err instanceof Error ? err.message : String(err));
              // Continue execution despite partner error
            }
          }
        } catch (err: unknown) {
          console.error("Error in referral system:", err instanceof Error ? err.message : String(err));
          // Continue execution despite referral error
        }

        break;
      }
      case "subscription_payment_failed": {
        // Update the user's subscription details on failed payment
        await prisma.user.update({
          where: { id: subscription.userId },
          data: {
            plan: "free",
          },
        });

        // Create a new invoice record for the failed payment.
        await prisma.subscriptionInvoice.create({
          data: {
            id: data.id,
            subscriptionId: subscription.id,
            userId: subscription.userId,
            email: subscription.email,
            billingReason: attributes.billing_reason,
            status: attributes.status,
            product: subscription.product,
            // Convert from cents to decimal dollars (e.g., 1250 cents -> 12.50)
            amount: attributes.total ? Number(attributes.total) / 100 : null,
            currency: attributes.currency || null,
            subscriptionStartAt: attributes.updated_at,
            subscriptionEndAt: subscription.subscriptionRenewsAt,
          },
        });

        await logPaymentMsg({ email: subscription.email }, event_name);

        // Send dynamic email for payment failure
        await sendDynamicEmail(
          { name: subscription.email, email: subscription.email },
          {
            product: subscription.product,
            id: data.id,
            orderDate: attributes.updated_at,
            orderAmount: attributes.total ? Number(attributes.total) / 100 : 0,
            cardBrand: attributes.card_brand ?? subscription.cardBrand,
            cardLastFour: attributes.card_last_four ?? subscription.cardLastFour,
            country: user?.country || undefined,
            status: attributes.status,
            subscriptionRenewsAt: subscription.subscriptionRenewsAt,
          },
          event_name
        );

        // Create/update notifier for payment failure
        await prisma.notifier.create({
          data: {
            userId: subscription.userId,
            email: subscription.email,
            notifyType: "subscription_payment_failed",
            notify: new Date(),
          },
        });
        break;
      }
      case "subscription_payment_refunded": {

        // Create a new invoice record for the refunded payment.
        await prisma.subscriptionInvoice.create({
          data: {
            id: data.id,
            subscriptionId: subscription.id,
            userId: subscription.userId,
            email: subscription.email,
            billingReason: attributes.billing_reason,
            status: attributes.status,
            product: subscription.product,
            amount: attributes.total || null,
            currency: attributes.currency || null,
            subscriptionStartAt: attributes.updated_at,
            subscriptionEndAt: subscription.subscriptionRenewsAt,
          },
        });
        await logPaymentMsg({ email: subscription.email }, event_name);

        // Send dynamic email for payment refunded
        await sendDynamicEmail(
          { name: subscription.email, email: subscription.email },
          {
            product: subscription.product,
            id: data.id,
            orderDate: attributes.updated_at,
            orderAmount: attributes.total,
            cardBrand: subscription.cardBrand || undefined,
            cardLastFour: subscription.cardLastFour || undefined,
            country: user?.country || undefined,
            status: attributes.status,
            subscriptionRenewsAt: subscription.subscriptionRenewsAt,
          },
          event_name
        );

        // Create/update notifier for payment refunded
        await prisma.notifier.create({
          data: {
            userId: subscription.userId,
            email: subscription.email,
            notifyType: "subscription_payment_refunded",
            notify: new Date(),
          },
        });
        break;
      }
      default:
        console.warn(`Unhandled event type: ${event_name}`);
        return res.status(400).json({ message: "Unhandled event type" });
    }
    return res.status(200).json({ message: "Webhook processed successfully" });
  } catch (error) {
    console.error("Error processing webhook:", error);
    return res.status(500).json({ message: "Internal server error" });
  }
});