/* eslint-disable @typescript-eslint/no-empty-object-type */
/* eslint-disable @typescript-eslint/no-namespace */

import { z } from "zod";
import {
  preprocessUrl,
  handleZodError,
  stringNonEmpty,
} from "@/utils/zodUtils";

// -------- Number Schema ---------
const numberSchema = z.coerce
  .number()
  .int({ message: "Must be an integer number." })
  .positive({ message: "Must be a positive number." });

// -------- ENV Schema ---------
export const envSchema = z.object({
  // Database configuration
  DATABASE_URL: z.string().default("mongodb://localhost:27017/learnrithm"), // Temporarily made optional with default
  DB_NAME: z.string().default("learnrithm"),
  DB_USER: z.string().default("admin"),
  DB_HOST: z.string().default("localhost"),
  DB_PORT: z.preprocess(
    (x) => (x ? Number(x) : undefined),
    numberSchema.min(1).max(65536).default(27017), // MongoDB default port
  ),

  // OpenAI configuration
  OPENAI_API_KEY: z.string().default("sk-test-key"), // Temporarily made optional with default
  OPENAI_MODEL: z.string().optional(),
  OPENAI_REASONING_EFFORT: z.enum(["minimal", "low", "medium", "high"]).optional(), // gpt-5 reasoning depth (billed as output tokens); default "minimal"
  OPENAI_GLM_THINKING: z.enum(["disabled", "enabled"]).optional(), // Zhipu GLM thinking mode (default "disabled": 3x cheaper, 2.5x faster; enabled = better multi-step derivations)
  EMAIL_WEBHOOK_KEY: z.string().optional(), // ZeptoMail webhook Authentication Key (producer-signature HMAC)
  OPENAI_BASE_URL: z.string().optional(), // Optional custom OpenAI base URL
  CARTESIA_API_KEY: z.string().optional(), // AI Teacher voice (Cloudflare secret); read via process.env in services/teacher/cartesia.ts
  RESPAN_API_KEY: z.string().optional(), // Respan LLM tracing key (logging-only; NOT the gateway)

  // Brevo configuration
  BREVO_API_KEY: z.string().optional().describe('Brevo API key for email marketing integration'),
  BREVO_CONTACT_LIST_ID: z.string().optional().describe('Brevo contact list ID for new user signups'),

  // ConvertKit configuration
  CONVERTKIT_API_KEY: z.string().optional().describe('ConvertKit API key for newsletter integration'),
  CONVERTKIT_FORM_ID: z.string().optional().describe('ConvertKit form ID for newsletter subscription'),
  CONVERTKIT_SEQUENCE_ID: z.string().optional().describe('ConvertKit sequence ID for automated email sequences'),

  // YouTube API configuration
  YOUTUBE_API_KEY: z.string().optional().describe('YouTube Data API v3 key for searching educational videos'),

  // OneSignal configuration
  ONESIGNAL_REST_API_KEY: z.string().optional().describe('OneSignal REST API key for sending push notifications'),
  ONESIGNAL_APP_ID: z.string().optional().describe('OneSignal App ID for push notifications'),

  // Environment
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  ALLOWED_ORIGINS: z.preprocess((val) => {
    if (typeof val === "string") {
      try {
        return JSON.parse(val); // Convert the string to an array
      } catch {
        return val.split(",").map((url) => url.trim()); // Fallback: split by commas
      }
    }
    return val;
  }, z.array(z.string()).refine((urls) => {
    // Custom validation to allow standard URLs and Expo's exp:// scheme
    const urlPattern = /^(https?:\/\/|exp:\/\/|http:\/\/localhost:\d+|https:\/\/localhost:\d+|[a-zA-Z0-9.-]+:\d+)/;
    return urls.every(url => urlPattern.test(url));
  }, {
    message: "ALLOWED_ORIGINS must be valid URLs (http://, https://, exp://) or localhost with port",
  })),
  CLIENT_URL: z.string().url().default("http://localhost:19006"),

  // MCP connector (services/mcp). MCP_ISSUER_URL is the public origin chatbots
  // reach the backend on (OAuth issuer; /mcp is served under it) — falls back
  // to SERVER_URL. MCP_WEB_APP_URL is the web app (app.learnrithm.com — the
  // bare learnrithm.com is the marketing site): it hosts the OAuth consent
  // page (/oauth/consent) and the "View on Learnrithm" links.
  MCP_ISSUER_URL: z.string().url().optional(),
  MCP_WEB_APP_URL: z.string().url().default("https://app.learnrithm.com"),

  // Server URLs (transformed using the PORT value from process.env)
  SERVER_URL: z.string().default("http://localhost:8080").transform((url): string =>
    preprocessUrl(
      url,
      Number.parseInt(process.env?.PORT as unknown as string) || 8080,
    ),
  ),
  SERVER_API_URL: z.string().default("http://localhost:8080/api/v2")
    .transform((url): string =>
      preprocessUrl(
        url,
        Number.parseInt(process.env?.PORT as unknown as string) || 8080,
      ),
    )
    .refine((value) => value.includes("api"), {
      message: "SERVER_API_URL must include 'api'.",
    }),
  PORT: z.preprocess(
    (x) => (x ? Number(x) : undefined),
    numberSchema.min(1).max(65536).default(3000),
  ),

  // JWT Configuration
  // SECURITY (dd remediation): REQUIRED — no default. A known-plaintext
  // fallback here meant a deployment that missed JWT_SECRET would boot and
  // verify (and mint!) tokens under a public literal. Production supplies it
  // as a Cloudflare secret (see `wrangler secret list` / FORWARD_ENV in
  // cloudflare/container.ts, which forwards it into the container); dev loads
  // it from .env.development.local; the test suite injects one in
  // tests/setup.ts. Boot now fails fast if it is missing or empty.
  JWT_SECRET: z.string().min(1),

  // SECURITY (dd remediation): JWT_SECRET used to do triple duty — backend
  // session-JWT signing key, frontend session-HMAC key AND the x-admin-key
  // value. These two optional vars split those roles so one leaked secret no
  // longer unlocks everything.
  //
  // ADMIN_API_KEY: dedicated key for the x-admin-key server-to-server routes
  // (requireAdminKey: /admin/*, analytics, notification admin). REQUIRED IN
  // PRODUCTION — requireAdminKey has NO JWT_SECRET fallback there, so a
  // deployment that only sets JWT_SECRET fails admin calls (fail-closed)
  // until this is provisioned as a Cloudflare secret. Dev/test deployments
  // keep falling back to JWT_SECRET so nothing breaks before provisioning.
  ADMIN_API_KEY: z.string().min(1).optional(),

  // FRONTEND_HMAC_KEY: the secret the web frontend signs session JWTs with
  // (frontendSessionAuth verifies them). Optional — JWT_SECRET remains the
  // fallback so the frontend contract cannot break at deploy time. Set this
  // (plus the matching web-app env) only when you actually want to rotate
  // the frontend session HMAC off JWT_SECRET; rotating it requires a
  // coordinated backend + web-app deploy.
  FRONTEND_HMAC_KEY: z.string().min(1).optional(),
  JWT_ACCESS_EXPIRATION_MINUTES: z.preprocess(
    (x) => (x ? Number(x) : undefined),
    numberSchema.min(1).default(30),
  ),
  JWT_REFRESH_EXPIRATION_DAYS: z.preprocess(
    (x) => (x ? Number(x) : undefined),
    numberSchema.min(1).default(30),
  ),
  JWT_RESET_PASSWORD_EXPIRATION_MINUTES: z.preprocess(
    (x) => (x ? Number(x) : undefined),
    numberSchema.min(1).default(10),
  ),
  JWT_VERIFY_EMAIL_EXPIRATION_MINUTES: z.preprocess(
    (x) => (x ? Number(x) : undefined),
    numberSchema.min(1).default(10),
  ),  // SMTP Configuration (ZeptoMail)
  EMAIL_SMTP_HOST: stringNonEmpty().default("smtp.zeptomail.com"),
  EMAIL_SMTP_PORT: z.preprocess(
    (x) => (x ? Number(x) : undefined),
    numberSchema.min(1).max(65536).default(587),
  ),
  EMAIL_SMTP_USERNAME: stringNonEmpty().default("emailapikey"),
  EMAIL_SMTP_PASSWORD: z.string().default("test_smtp_password"),

  // Legacy SMTP Configuration (Zoho - kept for backward compatibility)
  ZOHO_SMTP_HOST: stringNonEmpty().default("smtp.zoho.com").optional(),
  ZOHO_SMTP_PORT: z.preprocess(
    (x) => (x ? Number(x) : undefined),
    numberSchema.min(1).max(65536).default(587),
  ).optional(),
  ZOHO_SMTP_USERNAME: stringNonEmpty().optional(),
  ZOHO_SMTP_PASSWORD: stringNonEmpty().optional(),

  // Polar Payment Keys
  POLAR_ACCESS_TOKEN: stringNonEmpty().optional(),
  POLAR_WEBHOOK_SECRET: stringNonEmpty().optional(),
  POLAR_API_KEY: stringNonEmpty().optional(),
  POLAR_BASE_URL: z.string().url().default("https://api.polar.sh"),

  PAYSTACK_SECRET_KEY: stringNonEmpty().optional(),

  // Cookies Options Configurations
  COOKIE_MAX_AGE: z.preprocess(
    (x) => (x ? Number(x) : undefined),
    numberSchema.min(1).default(3600000),
  ),
  COOKIE_MAX_AGE_REMEMBER_ME: z.preprocess(
    (x) => (x ? Number(x) : undefined),
    numberSchema.min(1).default(2592000000),
  ),

  // Local NGROK used
  NGROK_AUTHTOKEN: z.string().optional(),

  // Apple OAuth Configuration
  APPLE_APP_ID: z.string().optional().describe('Apple App ID (Bundle ID) for native iOS apps'),
  APPLE_SERVICE_ID: z.string().optional().describe('Apple Service ID for web-based authentication'),
  APPLE_TEAM_ID: z.string().optional().describe('Apple Team ID from Apple Developer account'),
  APPLE_KEY_ID: z.string().optional().describe('Apple Key ID from Apple Developer account'),
  APPLE_PRIVATE_KEY: z.string().optional().describe('Apple Private Key for OAuth'),
  APPLE_REDIRECT_URI: z.string().url().optional().describe('Apple OAuth redirect URI'),

  // Google Sign-In Configuration (Native)
  GOOGLE_CLIENT_ID: z.string().optional().describe('Google Client ID for Android apps'),
  GOOGLE_IOS_CLIENT_ID: z.string().optional().describe('Google Client ID for iOS apps'),
  GOOGLE_WEB_CLIENT_ID: z.string().optional().describe('Google Client ID for web/testing'),

  // Legacy Google OAuth Configuration (Web-based - being deprecated)
  GOOGLE_CLIENT_SECRET: z.string().optional().describe('Google OAuth Client Secret (deprecated)'),
  GOOGLE_REDIRECT_URI: z.string().url().optional().describe('Google OAuth Redirect URI (deprecated)'),

  // Production alerting (Telegram). Falls back to TELEGRAM_SIGNUP_CHAT_ID.
  TELEGRAM_ALERTS_CHAT_ID: z.string().optional().describe('Telegram chat for production alerts'),
  MONITOR_API_KEY: z.string().min(16).optional().describe('Key (x-monitor-key) for the incidents API + monitor test hooks'),
  GIT_SHA: z.string().optional().describe('Deployed commit (set by the deploy workflow)'),
});

// Infer ENV type from the schema
type Env = z.infer<typeof envSchema>;

declare global {
  namespace NodeJS {
    interface ProcessEnv extends Env { }
  }
}

export let ENV: Env;
try {
  ENV = envSchema.parse(process.env);
} catch (error) {
  handleZodError(error);
}
