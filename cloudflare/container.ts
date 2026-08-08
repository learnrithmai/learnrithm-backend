import { Container } from "@cloudflare/containers";
import { env } from "cloudflare:workers";

/**
 * Cloudflare Container that runs the Express backend image (./Dockerfile).
 *
 * The Worker in `cloudflare/worker.ts` fronts all HTTP traffic and proxies it
 * here. We run a SINGLE instance (wrangler.jsonc: max_instances 1, addressed as
 * "singleton") on purpose — the backend boots ~8 in-process node-cron schedulers
 * in server.ts (inactive-user emails, subscription follow-ups, parent reminders,
 * assignment reminders, streak reminders, analytics, partner, reconcile). One
 * instance = each scheduled job runs exactly once; multiple replicas would
 * duplicate every email/job.
 *
 * SECRETS: Cloudflare does NOT auto-pass Worker secrets into the container
 * process. The documented pattern (developers.cloudflare.com/containers/
 * examples/env-vars-and-secrets) is: set each value as a Worker secret with
 * `wrangler secret put <NAME>` (or as plaintext in the wrangler.jsonc `vars`
 * block for non-secret config), then forward it here via envVars. The getter
 * below reads the module-scoped `env`, which exposes BOTH `vars` and secrets.
 * Names you leave unset are dropped (the app's envSchema has defaults/optionals
 * for many). Keep SECRET_NAMES in sync with src/validations/envSchema.ts and any
 * value read via process.env directly.
 */
export class BackendContainer extends Container {
  /** Port the Express app listens on (server.ts: process.env.PORT || 8080). */
  defaultPort = 8080;

  /**
   * Public health route the platform probes to detect readiness. /api/v2/health
   * is a public route (no auth) and requests with no Origin header are allowed
   * past `enhancedOriginEnforcement` (src/config/security/originFiltering.ts).
   */
  pingEndpoint = "/api/v2/health";

  /**
   * Inactivity timeout (platform default is "10m"). The 5-minute Cron Trigger in
   * worker.ts pings this container, resetting the timer, so it effectively stays
   * always-on and the in-process node-cron jobs fire on schedule.
   */
  sleepAfter = "30m";

  /** MongoDB, OpenAI, Polar, ZeptoMail, Sentry, etc. all need outbound access. */
  enableInternet = true;

  /**
   * How long to wait for port 8080 during start (platform default is 20s). The
   * Express app awaits prisma.$connect() BEFORE app.listen() (server.ts:212), so
   * the port won't open until MongoDB is reachable. Bumped to 60s to absorb a
   * legitimately slow cold-start DB connect. NOTE: if Atlas blocks Cloudflare's
   * egress IP, the connect fails outright (~30s) and no timeout will save you —
   * allowlist Atlas Network Access for Cloudflare (see deploy notes).
   */
  portReadyTimeoutMS = 60000;

  /**
   * Env passed to the Express process. NODE_ENV/PORT are static; everything in
   * SECRET_NAMES is forwarded from Worker `vars`/secrets. Implemented as a getter
   * so unset optional values are dropped instead of forwarded as "undefined".
   */
  get envVars(): Record<string, string> {
    const forwarded: Record<string, string> = {
      NODE_ENV: "production",
      PORT: "8080",
    };
    const workerEnv = env as unknown as Record<string, string | undefined>;
    for (const name of SECRET_NAMES) {
      const value = workerEnv[name];
      if (value !== undefined && value !== "") forwarded[name] = value;
    }
    return forwarded;
  }
}

/**
 * Names forwarded from Worker env (set each secret with
 * `wrangler secret put <NAME>`; put non-secret config in wrangler.jsonc `vars`).
 * Union of envSchema keys (src/validations/envSchema.ts) and values read directly
 * via process.env (SENTRY_DSN, REDIS_URL, RevenueCat, analytics pixels, ...).
 * The Worker secret/vars names must match these strings exactly.
 */
const SECRET_NAMES = [
  // Database
  "DATABASE_URL", "DB_NAME", "DB_USER", "DB_HOST", "DB_PORT",
  // OpenAI / AI
  "OPENAI_API_KEY", "OPENAI_MODEL", "OPENAI_BASE_URL", "RESPAN_API_KEY",
  // Email (ZeptoMail + legacy)
  "EMAIL_SMTP_HOST", "EMAIL_SMTP_PORT", "EMAIL_SMTP_USERNAME", "EMAIL_SMTP_PASSWORD",
  "EMAIL_FROM", "EMAIL_FROM_NAME",
  "ZOHO_SMTP_HOST", "ZOHO_SMTP_PORT", "ZOHO_SMTP_USERNAME", "ZOHO_SMTP_PASSWORD",
  // Brevo / ConvertKit / YouTube
  "BREVO_API_KEY", "BREVO_CONTACT_LIST_ID",
  "CONVERTKIT_API_KEY", "CONVERTKIT_FORM_ID", "CONVERTKIT_SEQUENCE_ID",
  "YOUTUBE_API_KEY",
  // OneSignal
  "ONESIGNAL_REST_API_KEY", "ONESIGNAL_APP_ID",
  // Server / CORS
  "ALLOWED_ORIGINS", "CLIENT_URL", "SERVER_URL", "SERVER_API_URL",
  // JWT
  "JWT_SECRET", "JWT_ACCESS_EXPIRATION_MINUTES", "JWT_REFRESH_EXPIRATION_DAYS",
  "JWT_RESET_PASSWORD_EXPIRATION_MINUTES", "JWT_VERIFY_EMAIL_EXPIRATION_MINUTES",
  // Cookies
  "COOKIE_MAX_AGE", "COOKIE_MAX_AGE_REMEMBER_ME",
  // Payments
  "POLAR_ACCESS_TOKEN", "POLAR_WEBHOOK_SECRET", "POLAR_API_KEY", "POLAR_BASE_URL",
  "PAYSTACK_PUBLIC_KEY", "PAYSTACK_SECRET_KEY",
  "REVENUECAT_WEBHOOK_AUTH_HEADER", "REVENUECAT_API_KEY",
  // Apple / Google OAuth
  "APPLE_APP_ID", "APPLE_SERVICE_ID", "APPLE_TEAM_ID", "APPLE_KEY_ID",
  "APPLE_PRIVATE_KEY", "APPLE_REDIRECT_URI",
  "GOOGLE_CLIENT_ID", "GOOGLE_IOS_CLIENT_ID", "GOOGLE_WEB_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET", "GOOGLE_REDIRECT_URI",
  // Infra / observability
  "REDIS_URL", "SENTRY_DSN", "NGROK_AUTHTOKEN",
  // Analytics pixels
  "X_PIXEL_ID", "X_ADS_ACCESS_TOKEN", "X_PURCHASE_EVENT_ID",
  "X_REGISTRATION_EVENT_ID", "X_DOWNLOAD_EVENT_ID", "X_CUSTOM_EVENT_ID",
  "META_PIXEL_ID", "META_ACCESS_TOKEN", "META_API_VERSION",
  "META_COMPLETE_REGISTRATION_EVENT_ID", "META_PURCHASE_EVENT_ID", "META_INITIATE_CHECKOUT_EVENT_ID",
  "TIKTOK_PIXEL_ID", "TIKTOK_ACCESS_TOKEN",
  "APPSFLYER_API_TOKEN", "APPSFLYER_APP_ID",
] as const;
