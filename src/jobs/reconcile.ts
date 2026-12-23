import cron from "node-cron";
import { withHeartbeat } from '@/services/monitoring/heartbeats';
import axios, { AxiosResponse } from "axios";
import prisma from "@/config/db/prisma";
import { ENV } from "@/validations/envSchema";
import log from "@/utils/chalkLogger";
import { applyUserEntitlement } from "@/utils/paymentUtils";

// Polar API types.
//
// IMPORTANT: Polar's GET /v1/subscriptions/{id} returns the subscription
// object at the TOP LEVEL of the JSON body (verified against the live API) —
// there is no `{ data: ... }` envelope. The previous `response.data.data`
// read made every successful fetch resolve to `undefined`, which the old
// updateSubscription treated as "not found" and marked 'canceled'. That
// corrupted every live Polar Subscription row (nightly 00:00 UTC job).
interface PolarSubscription {
    id: string;
    status: "incomplete" | "incomplete_expired" | "trialing" | "active" | "past_due" | "canceled" | "unpaid" | "expired" | "revoked";
    current_period_start: string;
    current_period_end: string;
    metadata?: Record<string, unknown>;
    customer_id: string;
}

/**
 * Outcome of one Polar fetch.
 *
 * Distinguishes "Polar gave us an authoritative answer" (`ok: true`) from
 * "we don't know" (`ok: false`). Only an explicit Polar status may ever
 * change a row — a 429/5xx/network failure, a 404, an unrecognized body, or
 * a non-Polar provider id must leave the database untouched.
 */
type PolarFetchResult =
    | { ok: true; subscription: PolarSubscription }
    | { ok: false; reason: string };

/**
 * Pure parser for the body of Polar's GET /v1/subscriptions/{id}.
 *
 * Real Polar returns the BARE subscription object, e.g.
 *   { id: "...</uuid>", status: "active", current_period_end: "...", ... }
 * An error body like `{ error: "..." }` (or anything without a string
 * `status`) is not a subscription and is rejected as null.
 *
 * Exported so it can be exercised directly by verification scripts/tests
 * without touching the network or the database.
 */
export function parsePolarSubscriptionResponse(payload: unknown): PolarSubscription | null {
    if (typeof payload !== "object" || payload === null) {
        return null;
    }
    const candidate = payload as Record<string, unknown>;
    // Error envelopes never carry a status; subscription objects always do.
    if (typeof candidate.status !== "string") {
        return null;
    }
    if ("error" in candidate) {
        return null;
    }
    return candidate as unknown as PolarSubscription;
}

// Polar subscription ids are UUIDs: 36 chars, hyphenated hex.
const POLAR_SUBSCRIPTION_ID_REGEX =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Lightweight provider discriminator based on id shape.
 *
 * The Subscription table is provider-agnostic: Polar ids are UUIDs (36 chars,
 * hyphenated), while Paystack subscription/plan ids look like `SUB_*`/`PLN_*`
 * and legacy Mongo ids are 24-char hex ObjectIds. Sending the latter to
 * Polar's API 422s, which the old code's generic error branch turned into a
 * bogus cancellation. Only UUID-shaped ids are reconciled against Polar.
 */
export function isPolarSubscriptionId(id: string): boolean {
    return id.length === 36 && id.includes("-") && POLAR_SUBSCRIPTION_ID_REGEX.test(id);
}

class ReconciliationService {
    private readonly polarApiKey: string;
    private readonly polarBaseUrl: string;
    private readonly axiosInstance;

    constructor() {
        this.polarApiKey = ENV.POLAR_API_KEY || ENV.POLAR_ACCESS_TOKEN || '';
        this.polarBaseUrl = ENV.POLAR_BASE_URL;

        if (!this.polarApiKey) {
            log.error("POLAR_API_KEY or POLAR_ACCESS_TOKEN is required for reconciliation service");
            return;
        }

        this.axiosInstance = axios.create({
            baseURL: this.polarBaseUrl,
            headers: {
                'Authorization': `Bearer ${this.polarApiKey}`,
                'Content-Type': 'application/json',
            },
            timeout: 30000,
        });
    }

    /**
     * Fetches subscription data from Polar API.
     *
     * Never throws: failures come back as `{ ok: false, reason }` so callers
     * can log-and-skip instead of inferring a cancellation.
     */
    private async fetchPolarSubscription(subscriptionId: string): Promise<PolarFetchResult> {
        if (!this.axiosInstance) {
            return { ok: false, reason: "axios instance not initialized (missing Polar API key)" };
        }

        try {
            const response: AxiosResponse<unknown> = await this.axiosInstance.get(
                `/v1/subscriptions/${subscriptionId}`
            );

            // Polar returns the subscription object at the TOP LEVEL — no
            // `.data` wrapper. Parse defensively so an unexpected envelope or
            // error body is treated as "unknown", never as "canceled".
            const subscription = parsePolarSubscriptionResponse(response.data);
            if (!subscription) {
                return {
                    ok: false,
                    reason: `unrecognized response body: ${JSON.stringify(response.data)?.slice(0, 200)}`,
                };
            }
            return { ok: true, subscription };
        } catch (error) {
            if (axios.isAxiosError(error)) {
                const status = error.response?.status;
                if (status === 404) {
                    return { ok: false, reason: "not found in Polar (404) — may need manual review" };
                }
                // 429 / 5xx / network errors are TRANSIENT. They say nothing
                // about the subscription's real state, so they must not
                // cancel anything.
                return {
                    ok: false,
                    reason: `Polar API error (HTTP ${status ?? "network"}${error.code ? `, code ${error.code}` : ""})`,
                };
            }
            return { ok: false, reason: `unknown error: ${String(error)}` };
        }
    }

    /**
     * Updates subscription data in the database.
     *
     * Rules (post live-API audit):
     *  - Fetch failed / no authoritative answer  -> leave the row untouched, log why.
     *  - Unrecognized Polar status               -> leave the row untouched, log why.
     *  - Explicit Polar status                   -> write it.
     *  - Terminal status (canceled/expired/revoked) AND current_period_end in
     *    the past -> also revoke the user's entitlement via
     *    applyUserEntitlement so a missed webhook can't leave isPro=true.
     *    Active-until-period-end cancels keep access until the period ends.
     */
    private async updateSubscription(
        subscriptionId: string,
        email: string | null,
        result: PolarFetchResult
    ): Promise<void> {
        try {
            if (!result.ok) {
                // Transient/unknown — never mutate on a maybe.
                log.warn(`Subscription ${subscriptionId} left untouched: ${result.reason}`);
                return;
            }

            const polarSubscription = result.subscription;

            // Map Polar status to our internal status. Only statuses Polar
            // explicitly reported are written; an unmapped status is a "we
            // don't know", not a cancellation.
            const statusMapping: Record<string, string> = {
                'trialing': 'trialing',
                'active': 'active',
                'past_due': 'past_due',
                'canceled': 'canceled',
                'unpaid': 'unpaid',
                'incomplete': 'incomplete',
                'incomplete_expired': 'canceled',
                'expired': 'canceled',
                'revoked': 'canceled',
            };

            const mappedStatus = statusMapping[polarSubscription.status];
            if (!mappedStatus) {
                log.warn(
                    `Subscription ${subscriptionId} left untouched: unrecognized Polar status '${polarSubscription.status}'`
                );
                return;
            }

            await prisma.subscription.update({
                where: { id: subscriptionId },
                data: {
                    status: mappedStatus,
                    subscriptionRenewsAt: polarSubscription.current_period_end,
                },
            });

            log.info(`Updated subscription ${subscriptionId}: status=${mappedStatus}, renews_at=${polarSubscription.current_period_end}`);

            // Entitlement repair: the webhook is the primary writer of
            // User.isPro; this is the safety net for missed webhooks. Only a
            // terminal Polar status ends access, and only once the paid
            // period has actually elapsed (grace for cancel-at-period-end).
            if (mappedStatus === 'canceled') {
                await this.revokeEntitlementIfPeriodEnded(subscriptionId, email, polarSubscription);
            }
        } catch (error) {
            log.error(`Failed to update subscription ${subscriptionId}:`, String(error));
        }
    }

    /**
     * Revokes the user's entitlement when a terminal Polar subscription's
     * current_period_end is in the past. Resolves the user from the
     * Subscription row's email (User.email is unique).
     */
    private async revokeEntitlementIfPeriodEnded(
        subscriptionId: string,
        email: string | null,
        polarSubscription: PolarSubscription
    ): Promise<void> {
        if (!email) {
            log.warn(`Terminal subscription ${subscriptionId} has no email on the row — cannot resolve user to revoke entitlement`);
            return;
        }

        const periodEnd = polarSubscription.current_period_end
            ? new Date(polarSubscription.current_period_end)
            : null;
        if (!periodEnd || Number.isNaN(periodEnd.getTime())) {
            log.warn(
                `Terminal subscription ${subscriptionId} has no usable current_period_end (${polarSubscription.current_period_end}) — leaving entitlement untouched`
            );
            return;
        }
        if (periodEnd.getTime() > Date.now()) {
            log.info(
                `Subscription ${subscriptionId} is canceled but paid through ${periodEnd.toISOString()} — keeping entitlement until period end (grace)`
            );
            return;
        }

        try {
            const user = await prisma.user.findUnique({
                where: { email },
                select: { id: true, isPro: true },
            });
            if (!user) {
                log.warn(`Terminal subscription ${subscriptionId}: no user found for email ${email}`);
                return;
            }
            if (!user.isPro) {
                return; // already revoked — nothing to repair
            }

            await applyUserEntitlement(user.id, { isPro: false, plan: 'free', status: 'canceled' });
            log.info(
                `Revoked entitlement for ${email} (subscription ${subscriptionId} ended ${periodEnd.toISOString()})`
            );
        } catch (error) {
            log.error(`Failed to revoke entitlement for ${email} (subscription ${subscriptionId}):`, String(error));
        }
    }

    /**
     * Runs the reconciliation process
     */
    async runReconciliation(): Promise<void> {
        if (!this.polarApiKey) {
            log.error("Skipping reconciliation: Polar API key not configured");
            return;
        }

        log.info("Starting subscription reconciliation with Polar API");

        try {
            // Find all potentially-active subscriptions in our database.
            // NOTE: no provider filter exists at the DB level (ids are stored
            // in a provider-agnostic Json column), so non-Polar rows are
            // filtered by id shape below before any HTTP call is made.
            const subscriptions = await prisma.subscription.findMany({
                where: {
                    status: {
                        in: ['active', 'trialing', 'past_due', 'unpaid'],
                    },
                },
                select: {
                    id: true,
                    email: true,
                },
            });

            log.info(`Found ${subscriptions.length} active subscriptions to reconcile`);

            let reconciledCount = 0;
            let untouchedCount = 0;
            let nonPolarCount = 0;
            let errorCount = 0;
            const nonPolarSamples: string[] = [];

            // Process each subscription
            for (const subscription of subscriptions) {
                const subscriptionId = String(subscription.id);

                // Provider discrimination: only Polar UUIDs are meaningful to
                // the Polar API. Paystack `PLN_*`/`SUB_*` (and Mongo ObjectId)
                // rows 422 at Polar and are skipped entirely.
                if (!isPolarSubscriptionId(subscriptionId)) {
                    nonPolarCount++;
                    if (nonPolarSamples.length < 5) {
                        nonPolarSamples.push(subscriptionId);
                    }
                    continue;
                }

                try {
                    const result = await this.fetchPolarSubscription(subscriptionId);
                    await this.updateSubscription(subscriptionId, subscription.email ?? null, result);
                    if (result.ok) {
                        reconciledCount++;
                    } else {
                        untouchedCount++;
                    }

                    // Add small delay to avoid rate limiting
                    await new Promise(resolve => setTimeout(resolve, 100));
                } catch (error) {
                    log.error(`Error reconciling subscription ${subscriptionId}:`, String(error));
                    errorCount++;
                }
            }

            if (nonPolarCount > 0) {
                log.info(
                    `Skipped ${nonPolarCount} non-Polar subscription(s) — Paystack/legacy ids are not valid Polar resources ` +
                    `(samples: ${nonPolarSamples.join(', ')})`
                );
            }

            log.info(
                `Reconciliation completed: ${reconciledCount} reconciled, ` +
                `${untouchedCount} left untouched (transient/unknown), ` +
                `${nonPolarCount} non-Polar skipped, ${errorCount} errors`
            );
        } catch (error) {
            log.error("Error during subscription reconciliation:", String(error));
        }
    }
}

// Initialize the reconciliation service
const reconciliationService = new ReconciliationService();

/**
 * Schedule reconciliation job to run daily at midnight
 * Cron format: '0 0 * * *' = At 00:00 (midnight) every day
 */
export const startReconciliationJob = (): void => {
    if (!ENV.POLAR_API_KEY && !ENV.POLAR_ACCESS_TOKEN) {
        log.warn("Polar API key not configured - reconciliation job disabled");
        return;
    }

    // Schedule for midnight every day
    cron.schedule('0 0 * * *', async () => {
        log.info("Starting scheduled subscription reconciliation");
        await withHeartbeat('reconcile', () => reconciliationService.runReconciliation());
    }, {
        timezone: "UTC"
    });

    log.info("Subscription reconciliation job scheduled to run daily at midnight UTC");
};

/**
 * Manual trigger for reconciliation (for testing or manual runs)
 */
export const triggerReconciliation = async (): Promise<void> => {
    return reconciliationService.runReconciliation();
};

// Export the service for potential direct usage
export { ReconciliationService };
