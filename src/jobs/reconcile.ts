import cron from "node-cron";
import axios, { AxiosResponse } from "axios";
import prisma from "@/config/db/prisma";
import { ENV } from "@/validations/envSchema";
import log from "@/utils/chalkLogger";

// Polar API types
interface PolarSubscription {
    id: string;
    status: "incomplete" | "incomplete_expired" | "trialing" | "active" | "past_due" | "canceled" | "unpaid";
    current_period_start: string;
    current_period_end: string;
    metadata?: Record<string, unknown>;
    customer_id: string;
}


interface PolarSubscriptionResponse {
    data: PolarSubscription;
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
     * Fetches subscription data from Polar API
     */
    private async fetchPolarSubscription(subscriptionId: string): Promise<PolarSubscription | null> {
        try {
            if (!this.axiosInstance) {
                throw new Error("Axios instance not initialized");
            }

            const response: AxiosResponse<PolarSubscriptionResponse> = await this.axiosInstance.get(
                `/v1/subscriptions/${subscriptionId}`
            );
            return response.data.data;
        } catch (error) {
            if (axios.isAxiosError(error)) {
                if (error.response?.status === 404) {
                    log.warn(`Subscription ${subscriptionId} not found in Polar API`);
                    return null;
                }
                log.error(`Polar API error for subscription ${subscriptionId}:`, error.response?.data);
            } else {
                log.error(`Unknown error fetching subscription ${subscriptionId}:`, String(error));
            }
            return null;
        }
    }

    /**
     * Updates subscription data in the database
     */
    private async updateSubscription(
        subscriptionId: string,
        polarSubscription: PolarSubscription | null
    ): Promise<void> {
        try {
            if (!polarSubscription) {
                // If subscription not found in Polar, mark as canceled
                await prisma.subscription.update({
                    where: { id: subscriptionId },
                    data: {
                        status: 'canceled',
                    },
                });
                log.info(`Marked subscription ${subscriptionId} as canceled (not found in Polar)`);
                return;
            }

            // Map Polar status to our internal status
            const statusMapping: Record<string, string> = {
                'trialing': 'trialing',
                'active': 'active',
                'past_due': 'past_due',
                'canceled': 'canceled',
                'unpaid': 'unpaid',
                'incomplete': 'incomplete',
                'incomplete_expired': 'canceled',
            };

            const mappedStatus = statusMapping[polarSubscription.status] || 'canceled';

            await prisma.subscription.update({
                where: { id: subscriptionId },
                data: {
                    status: mappedStatus,
                    subscriptionRenewsAt: polarSubscription.current_period_end,
                },
            });

            log.info(`Updated subscription ${subscriptionId}: status=${mappedStatus}, renews_at=${polarSubscription.current_period_end}`);
        } catch (error) {
            log.error(`Failed to update subscription ${subscriptionId}:`, String(error));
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
            // Find all active subscriptions in our database
            const subscriptions = await prisma.subscription.findMany({
                where: {
                    status: {
                        in: ['active', 'trialing', 'past_due', 'unpaid'],
                    },
                },
                select: {
                    id: true,
                    status: true,
                    email: true,
                    userId: true,
                },
            });

            log.info(`Found ${subscriptions.length} active subscriptions to reconcile`);

            let successCount = 0;
            let errorCount = 0;

            // Process each subscription
            for (const subscription of subscriptions) {
                try {
                    const polarSubscription = await this.fetchPolarSubscription(String(subscription.id));
                    await this.updateSubscription(String(subscription.id), polarSubscription);
                    successCount++;

                    // Add small delay to avoid rate limiting
                    await new Promise(resolve => setTimeout(resolve, 100));
                } catch (error) {
                    log.error(`Error reconciling subscription ${subscription.id}:`, String(error));
                    errorCount++;
                }
            }

            log.info(`Reconciliation completed: ${successCount} successful, ${errorCount} errors`);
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
        await reconciliationService.runReconciliation();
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