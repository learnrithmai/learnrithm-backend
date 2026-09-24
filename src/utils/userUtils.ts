import prisma from "@/config/db/prisma";
import { SubscriptionInvoice } from "@/types/prisma";
import { normalizeSubscriptionStatus } from "./paymentUtils";

type SubscriptionProfile = {
  subscriptionId: string;
  orderId: string;

  status: string;
  product: string;

  cardBrand?: string;
  cardLastFour?: string;

  subscriptionStartAt: Date;
  subscriptionEndAt: Date;

  billingReason: string;
};

// Validate MongoDB ObjectID (24 hex chars)
export function isValidObjectId(id: string): boolean {
  return /^[0-9a-fA-F]{24}$/.test(id);
}

// Validate UUID format (for Polar subscription IDs)
export function isValidUUID(id: string): boolean {
  return /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/i.test(id);
}

// Validate subscription ID (can be either ObjectId or UUID)
export function isValidSubscriptionId(id: string): boolean {
  return isValidObjectId(id) || isValidUUID(id);
}

export const getUserSubscriptions = async (subscriptions: SubscriptionInvoice[]): Promise<SubscriptionProfile[]> => {
  // Check if there are any subscriptions
  if (!subscriptions.length) return [];

  const subId = subscriptions[0].subscriptionId;
  if (!isValidSubscriptionId(subId)) {
    console.warn(`Invalid subscriptionId format: ${subId}`);
    return [];
  }
  const subscription = await prisma.subscription.findUnique({
    where: { id: subId }
  });

  if (!subscription) return [];

  return subscriptions.map((sub) => ({
    subscriptionId: sub.subscriptionId,
    orderId: sub.id,
    status: sub.status,
    product: sub.product,
    cardBrand: subscription.cardBrand ?? undefined,
    cardLastFour: subscription.cardLastFour ?? undefined,
    subscriptionStartAt: new Date(sub.subscriptionStartAt),
    subscriptionEndAt: new Date(sub.subscriptionEndAt),
    billingReason: sub.billingReason
  }));
};


export const getCurrentSubscription = async (subscriptions: SubscriptionInvoice[]): Promise<SubscriptionProfile | undefined> => {
  // Status routed through normalizeSubscriptionStatus (canonicalizes Paystack's
  // double-L 'cancelled' → 'canceled' etc.) so spelling variants can't slip past
  // the check. 'on_trial' has no writer anymore but is kept for legacy rows.
  const currentSubscription = subscriptions.find((sub) =>
    ["paid", "on_trial"].includes(normalizeSubscriptionStatus(sub.status))
  );

  // If no current subscription, return undefined
  if (!currentSubscription) return undefined;

  // Validate subscriptionId format
  const subId = currentSubscription.subscriptionId;
  if (!isValidSubscriptionId(subId)) {
    console.warn(`Invalid subscriptionId format: ${subId}`);
    return undefined;
  }
  const subscription = await prisma.subscription.findUnique({
    where: { id: subId }
  });

  if (!subscription) return undefined;

  return {
    subscriptionId: currentSubscription.subscriptionId,
    orderId: currentSubscription.id,
    status: currentSubscription.status,
    product: currentSubscription.product,
    cardBrand: subscription.cardBrand ?? "visa",
    cardLastFour: subscription.cardLastFour ?? "9999",
    subscriptionStartAt: new Date(currentSubscription.subscriptionStartAt),
    subscriptionEndAt: new Date(currentSubscription.subscriptionEndAt),
    billingReason: currentSubscription.billingReason
  };
}

/**
 * Converts a database user to the format expected by token functions
 * Ensures type compatibility for token generation functions
 * 
 * Note: The lastLogin field is updated on every successful login
 * so the database should be queried for the most up-to-date value
 * when needed for display purposes
 */
export function toUserInterface(dbUser: Record<string, unknown>): {
  id: string;
  name: string;
  email: string;
  method: string;
  lastLogin: Date | null;
  image: string | null;
  plan: string;
  whoAreYou?: string;
  age?: number;
  birthDate?: Date;
  howDidYouFindUs?: string;
  isVerified?: boolean;
  // Add other optional fields as needed
} {
  // Ensure the function can handle partial user objects by providing defaults
  return {
    id: dbUser.id as string,
    name: dbUser.name as string,
    email: dbUser.email as string,
    method: dbUser.method as string,
    lastLogin: (dbUser.lastLogin as Date | null) || null,
    image: (dbUser.image as string | null) || null,
    plan: (dbUser.plan as string) || 'free',
    // Convert null to undefined for whoAreYou to match interface requirements
    whoAreYou: dbUser.whoAreYou === null ? undefined : (dbUser.whoAreYou as string | undefined),
    age: dbUser.age === null ? undefined : (dbUser.age as number | undefined),
    birthDate: dbUser.birthDate === null ? undefined : (dbUser.birthDate as Date | undefined),
    howDidYouFindUs: (dbUser.howDidYouFindUs as string | undefined) || undefined,
    isVerified: dbUser.isVerified !== undefined ? (dbUser.isVerified as boolean) : false,
    // Other fields can be added here as needed
  };
}