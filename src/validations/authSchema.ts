import { z } from "zod";
import { emailSchema, CountrySchema } from "@/validations";

// ────────────────────────────────────────────────────────────────
// Register User Schema
// ────────────────────────────────────────────────────────────────

export const registerUserSchema = {
  body: z.object({
    name: z.string().min(1, { message: "Name is required" }),
    email: emailSchema,
    password: z.string().optional(),
    country: CountrySchema.optional(),
    referralCode: z.string().optional(),
    image: z.string().optional(),
    method: z.enum(['normal', 'google', 'facebook', 'apple', 'instagram', 'twitter']),
    dontRememberMe: z.boolean().default(false),
    howDidYouFindUs: z.preprocess(
      (val) => {
        // Handle null, undefined, or empty string by providing a default value
        if (val === null || val === undefined || val === "") {
          return "Not specified";
        }
        return val;
      },
      z.string().min(1, { message: "Please tell us how you found us" })
    ),
    whoAreYou: z.string().optional(),
    age: z.preprocess(
      (val) => (val === '' || val === null ? undefined : Number(val)),
      z.number({
        invalid_type_error: "Age must be a number"
      }).int().min(0).max(100).optional()
    ),
    birthday: z.preprocess(
      (val) => (val === '' ? undefined : val),
      z.string().optional()
    ),
    referringSource: z.string().optional(),
    /**
     * @swagger
     * properties:
     *   parentsEmail:
     *     type: string
     *     format: email
     *     description: Required for users under 19 years of age. Parent's or guardian's email address.
     *     example: parent@example.com
    */    /**
    * Parent's email field for users under 19 years of age
    * @swagger
    * schema:
    *   parentsEmail:
    *     type: string
    *     format: email
    *     description: Required for users under 19 years of age
    */
    parentsEmail: z.string().optional(),

    /**
     * @swagger
     * properties:
     *   privacyPolicy:
     *     type: boolean
     *     description: Indicates if the user has agreed to the privacy policy. Required.
     *     example: true
     */
    privacyPolicy: z.boolean().refine(val => val === true, {
      message: "You must agree to the Privacy Policy",
    }),
  })
  /**
   * Password policy for email/password (method="normal") registrations only.
   * OAuth/social methods (google, apple, …) are passwordless — password stays
   * optional for them, mirroring the controller's own method check.
   * Rule: required, min 8 chars, at least one letter AND one number.
   */
  .superRefine((data, ctx) => {
    if (data.method !== "normal") return;

    if (!data.password) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["password"],
        message: "Password is required for email/password registration",
      });
      return;
    }

    const hasLetter = /[A-Za-z]/.test(data.password);
    const hasNumber = /\d/.test(data.password);
    if (data.password.length < 8 || !hasLetter || !hasNumber) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["password"],
        message:
          "Password must be at least 8 characters and contain both letters and numbers",
      });
    }
  }),
};

export type RegisterUserBody = z.infer<typeof registerUserSchema.body>;


// ────────────────────────────────────────────────────────────────
// Login Schema
// ────────────────────────────────────────────────────────────────

export const loginSchema = {
  body: z.object({
    email: z.string().min(1, { message: "Identifier is required" }),
    password: z.string().optional(),
    image: z.string().optional(),
    dontRememberMe: z.boolean().default(false),
    method: z.enum(['normal', 'google', 'facebook', 'apple', 'instagram', 'twitter']),
    // Client IANA timezone (e.g. "America/New_York") — used by the streak
    // engine to resolve the user's local day boundary. Optional.
    timezone: z.string().optional(),
  }),
};

export type LoginBody = z.infer<typeof loginSchema.body>;


// ────────────────────────────────────────────────────────────────
// Response User Schema
// ────────────────────────────────────────────────────────────────


export type ResponseUserSchema = {
  id: string;
  name: string;
  email: string;
  method: string;
  lastLogin: string;
  image?: string;
  tokens: {
    access: {
      token: string;
      expires: Date;
    };
    refresh: {
      token: string;
      expires: Date;
    };
  }
};

// ────────────────────────────────────────────────────────────────
// Forgot Password Schema
// ────────────────────────────────────────────────────────────────

export const forgotPasswordSchema = {
  body: z.object({
    email: emailSchema,
  }),
};

export type ForgotPasswordBody = z.infer<typeof forgotPasswordSchema.body>;

// ────────────────────────────────────────────────────────────────
// Reset Password Schema
// ────────────────────────────────────────────────────────────────

export const resetPasswordSchema = {
  query: z.object({
    token: z.string(),
  }),
  body: z.object({
    password: z
      .string()
      .min(6, { message: "Password must be at least 6 characters" }),
  }),
};

export type ResetPasswordQuery = z.infer<typeof resetPasswordSchema.query>;
export type ResetPasswordBody = z.infer<typeof resetPasswordSchema.body>;

// ────────────────────────────────────────────────────────────────
// Verify Email Schema
// ────────────────────────────────────────────────────────────────

export const verifyEmailSchema = {
  query: z.object({
    token: z.string(),
  }),
};


export type VerifyEmailQuery = z.infer<typeof verifyEmailSchema.query>;

// ────────────────────────────────────────────────────────
// Google Native Sign-In Schema
// ────────────────────────────────────────────────────────

export const googleNativeAuthSchema = {
  body: z.object({
    idToken: z.string().min(1, { message: "Google ID token is required" }),
  }),
};

export type GoogleNativeAuthBody = z.infer<typeof googleNativeAuthSchema.body>;

export const googleServerAuthCodeSchema = {
  body: z.object({
    code: z.string().min(1, { message: "Google server auth code is required" }),
  }),
};

export type GoogleServerAuthCodeBody = z.infer<typeof googleServerAuthCodeSchema.body>;

export const googleWebAuthCodeSchema = {
  body: z.object({
    code: z.string().min(1, { message: "Google authorization code is required" }),
    // Exact redirect_uri the web app used in its authorize request — Google
    // rejects exchanges that name a different one. Whitelisted in the controller.
    redirectUri: z.string().url({ message: "redirectUri must be a valid URL" }),
    // The web app calls this endpoint from its own server, so the request IP
    // here is the web server's, not the user's. It forwards the user's
    // country code (from Cloudflare's geolocation of the browser request) and
    // IP so a new Google account gets the right country, like normal signup.
    countryCode: z.string().regex(/^[A-Za-z]{2}$/).optional(),
    clientIp: z.string().max(64).optional(),
  }),
};

export type GoogleWebAuthCodeBody = z.infer<typeof googleWebAuthCodeSchema.body>;

export const linkGoogleAccountSchema = {
  body: z.object({
    idToken: z.string().min(1, { message: "Google ID token is required" }),
  }),
};

export type LinkGoogleAccountBody = z.infer<typeof linkGoogleAccountSchema.body>;

export const unlinkGoogleAccountSchema = {
  body: z.object({
    userId: z.string().min(1, { message: "User ID is required" }),
  }),
};

export type UnlinkGoogleAccountBody = z.infer<typeof unlinkGoogleAccountSchema.body>;
