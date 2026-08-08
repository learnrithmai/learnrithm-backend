import { Container } from "@cloudflare/containers";
import { env } from "cloudflare:workers";

/**
 * Every name listed here is read from the Worker env and forwarded into the
 * container's Express process. Set each secret with `wrangler secret put <NAME>`;
 * put non-secret config (ALLOWED_ORIGINS, CLIENT_URL, ...) in the wrangler.jsonc
 * `vars` block. Unset names are dropped so the app's envSchema defaults/optionals
 * still apply. This is the union of envSchema keys (src/validations/envSchema.ts)
 * and values read directly via process.env (SENTRY_DSN, REDIS_URL, RevenueCat,
 * analytics pixels, ...). Keep Worker secret/vars names matching these strings.
 */
const FORWARD_ENV: readonly string[] = [
  // Database
  "DATABASE_URL", "DB_NAME", "DB_USER", "DB_HOST", "DB_PORT",
  // OpenAI / AI
  "OPENAI_API_KEY", "OPENAI_MODEL", "OPENAI_BASE_URL", "RESPAN_API_KEY",
  // Email (ZeptoMail + legacy Zoho)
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
];

/**
 * Build the env block passed to the Express process. NODE_ENV/PORT are static;
 * everything in FORWARD_ENV is forwarded from Worker vars/secrets. Computed per
 * instance from the module-scoped `env` (populated in request context when the
 * Container Durable Object is constructed).
 */
function buildContainerEnv(): Record<string, string> {
  const workerEnv = env as unknown as Record<string, string | undefined>;
  const out: Record<string, string> = {
    NODE_ENV: "production",
    PORT: "8080",
  };
  for (const name of FORWARD_ENV) {
    const value = workerEnv[name];
    if (value !== undefined && value !== "") out[name] = value;
  }
  return out;
}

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
 * process (see developers.cloudflare.com/containers/examples/env-vars-and-secrets).
 * The `envVars` property below forwards them from Worker vars/secrets via
 * buildContainerEnv().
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
   * Env passed to the Express process, computed from Worker vars/secrets. Must be
   * a property (the base class declares it as one), so it's an initializer rather
   * than a getter.
   */
  envVars = buildContainerEnv();
}
