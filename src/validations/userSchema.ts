import { z } from "zod";
import { CountrySchema } from ".";

type subscriptionProfile = {
  subscriptionId: string;
  orderId: string;
  status: string;
  product: string;
  cardBrand?: string;
  cardLastFour?: string;
  subscriptionStartAt: Date;
  subscriptionEndAt: Date;
  billingReason: string;
  // Synthesized (non-Paystack) grants only — RevenueCat/promo/community.
  // Empty subscriptionId + managedBy tells the web the plan isn't cancellable
  // through the billing portal.
  managedBy?: "community" | "app";
  partnerCommunity?: string;
}

export type profile = {
  userId: string;
  country?: string;
  createdAt?: Date;
  userDetails: {    
    name: string;
    email: string;
    isVerified: boolean;
    lastLogin?: Date;
    image?: string;
    birthDate?: Date;
    phoneNumber?: string;
    institution?: string;
    linkedin?: string;
    instagram?: string;
    facebook?: string;
    x?: string;
    howDidYouFindUs: string;
    whoAreYou: string;
    age: number;
    parentsEmail?: string; // Added parent's email field
  },
  subscriptions?: subscriptionProfile[];
  currentSubscription?: subscriptionProfile;
}

// ────────────────────────────────────────────────────────────────
// Update User Info Schema
// ────────────────────────────────────────────────────────────────
export const updateInfoSchema = {
  body: z.object({
    id: z.string().min(1, { message: "User ID is required" }),
    name: z.string().optional(),
    lastLogin: z.preprocess(
      (arg) => (arg ? new Date(arg as string) : undefined),
      z.date().optional(),
    ),
    country: CountrySchema.optional(),
    image: z.string().optional(),
    birthDate: z.preprocess(
      (arg) => (arg ? new Date(arg as string) : undefined),
      z.date().optional(),
    ),
    phoneNumber: z.string().optional(),
    institution: z.string().optional(),
    linkedin: z.string().optional(),
    instagram: z.string().optional(),
    facebook: z.string().optional(),
    x: z.string().optional(),
  }),
};

export type UpdateInfoBody = z.infer<typeof updateInfoSchema.body>;

// ────────────────────────────────────────────────────────────────
// Update User language Info Schema
// ────────────────────────────────────────────────────────────────
export const updateLanguageSchema = {
  body: z.object({
    // id is OPTIONAL and IGNORED — the route is auth'd and self-scoped to
    // req.user.id (kept in the schema because mobile still sends it).
    id: z.string().min(1).optional(),
    language: z.string().min(1, { message: "User language is required" }),
  }),
};

export type UpdateLanguageBody = z.infer<typeof updateLanguageSchema.body>;

// ────────────────────────────────────────────────────────────────
// Update Password Schema
// ────────────────────────────────────────────────────────────────

export const updatePasswordSchema = {
  body: z.object({
    id: z.string().min(1, { message: "User ID is required" }),
    password: z
      .string()
      .min(8, { message: "Password must be at least 8 characters" }),
    newPassword: z
      .string()
      .min(8, { message: "New password must be at least 8 characters" }),
  }),
};

export type UpdatePasswordBody = z.infer<typeof updatePasswordSchema.body>;


// ────────────────────────────────────────────────────────────────
// Get User Schema
// ────────────────────────────────────────────────────────────────
export const getUserSchema = {
  params: z.object({
    email: z.string({ required_error: "User Email is required" }).email(),
  }),
  // Allow additional query parameters like 'reason' for deletion requests
  query: z.object({
    reason: z.string().optional(),
  }).optional(),
};

export type GetUserParams = z.infer<typeof getUserSchema.params>;

// ────────────────────────────────────────────────────────────────
// Delete User Schema (with confirmation to prevent accidental deletion)
// ────────────────────────────────────────────────────────────────
export const deleteUserSchema = {
  params: z.object({
    email: z.string({ required_error: "User Email is required" }).email(),
  }),
  body: z.object({
    confirmationText: z.string().optional(),
    confirmationEmail: z.string().optional(),
  }).refine((data) => {
    // At least one confirmation field must be provided
    return !!(data.confirmationText || data.confirmationEmail);
  }, {
    message: "Either confirmationText or confirmationEmail is required"
  }),
  query: z.object({
    reason: z.string().optional(),
  }).optional(),
};

export type DeleteUserParams = z.infer<typeof deleteUserSchema.params>;
export type DeleteUserBody = z.infer<typeof deleteUserSchema.body>;
