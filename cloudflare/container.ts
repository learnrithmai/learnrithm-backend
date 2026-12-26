import { Container } from "@cloudflare/containers";

/**
 * Names forwarded from the Worker env into the container's Express process.
 * Set each secret with `wrangler secret put <NAME>`; put non-secret config
 * (ALLOWED_ORIGINS, CLIENT_URL, ...) in the wrangler.jsonc `vars` block. Unset
 * names are dropped so the app's envSchema defaults/optionals still apply. Union
 * of envSchema keys (src/validations/envSchema.ts) and values read directly via
 * process.env (SENTRY_DSN, REDIS_URL, RevenueCat, analytics pixels, ...).
 */
export const FORWARD_ENV: readonly string[] = [
  // Database
  "DATABASE_URL", "DB_NAME", "DB_USER", "DB_HOST", "DB_PORT",
  // Admin API (x-admin-key) — external admin dashboard authenticates with this
  "ADMIN_API_KEY",
  // Guards /api/v2/internal/cron/* (Worker scheduled() → container). Optional:
  // without it the routes accept only the Worker's direct DO call.
  "BACKEND_INTERNAL_SECRET",
  // APNs (Live Activity remote updates): key from developer.apple.com → Keys.
  "APNS_KEY_ID", "APNS_TEAM_ID", "APNS_PRIVATE_KEY", "APNS_BUNDLE_ID", "APNS_ENV",
  // Polar one-off credit-pack product map {"10":id,"30":id,"60":id}
  "POLAR_CREDIT_PACK_PRODUCTS",
  // OpenAI / AI
  "OPENAI_API_KEY", "OPENAI_MODEL", "OPENAI_BASE_URL", "RESPAN_API_KEY",
  // Anam avatar tutor — the secrets EXIST in CF (wrangler secret put) but were
  // missing from this allowlist, so buildContainerEnv dropped them and every
  // session mint 503'd with "ANAM_API_KEY is not configured" (live 2026-11-04).
  "ANAM_API_KEY", "ANAM_TUTOR_NAME", "ANAM_TUTOR_PERSONA_ID",
  // AI Teacher: Cartesia voice (secret) + optional model/limit overrides
  "CARTESIA_API_KEY", "CARTESIA_TTS_MODEL", "CARTESIA_STT_MODEL",
  "TEACHER_FREE_FOR_ALL", "TEACHER_FREE_MINUTES", "TEACHER_PRO_MONTHLY_MINUTES", "TEACHER_MINUTES_PER_CREDIT", "TEACHER_MAX_SESSION_MINUTES",
  // Email (ZeptoMail + legacy Zoho)
  "EMAIL_SMTP_HOST", "EMAIL_SMTP_PORT", "EMAIL_SMTP_USERNAME", "EMAIL_SMTP_PASSWORD",
  "EMAIL_FROM", "EMAIL_FROM_NAME", "EMAIL_WEBHOOK_KEY",
  "ZOHO_SMTP_HOST", "ZOHO_SMTP_PORT", "ZOHO_SMTP_USERNAME", "ZOHO_SMTP_PASSWORD",
  // Brevo / ConvertKit / YouTube
  "BREVO_API_KEY", "BREVO_CONTACT_LIST_ID",
  "CONVERTKIT_API_KEY", "CONVERTKIT_FORM_ID", "CONVERTKIT_SEQUENCE_ID",
  "YOUTUBE_API_KEY",
  // OneSignal
  "ONESIGNAL_REST_API_KEY", "ONESIGNAL_APP_ID",
  // Server / CORS
  "ALLOWED_ORIGINS", "CLIENT_URL", "SERVER_URL", "SERVER_API_URL",
  "MCP_ISSUER_URL", "MCP_WEB_APP_URL",
  // Credit packs (Paystack one-offs; catalog JSON — /credits routes, 2026-12-11).
  // Without this the container sees an empty catalog and every checkout 400s.
  "NEXT_PUBLIC_CREDIT_PACKS",
  "GOOGLE_WEB_REDIRECT_URI",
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
  "X_ADS_CONSUMER_KEY", "X_ADS_CONSUMER_SECRET", "X_ADS_ACCESS_TOKEN", "X_ADS_ACCESS_TOKEN_SECRET",
  "X_PIXEL_ID", "X_PURCHASE_EVENT_ID",
  "X_REGISTRATION_EVENT_ID", "X_DOWNLOAD_EVENT_ID", "X_CUSTOM_EVENT_ID",
  "META_PIXEL_ID", "META_ACCESS_TOKEN", "META_API_VERSION",
  "META_COMPLETE_REGISTRATION_EVENT_ID", "META_PURCHASE_EVENT_ID", "META_INITIATE_CHECKOUT_EVENT_ID",
  "TIKTOK_PIXEL_ID", "TIKTOK_ACCESS_TOKEN",
  "APPSFLYER_API_TOKEN", "APPSFLYER_APP_ID",
  // Developer API (/developers): master switch, global daily cap, token prices
  // (USD per 1M), Paystack naira rate and the Polar product for credit top-ups.
  "DEVELOPER_API_ENABLED", "DEVELOPER_API_GLOBAL_DAILY_MESSAGES",
  "DEVELOPER_API_PRICE_INPUT_PER_M", "DEVELOPER_API_PRICE_OUTPUT_PER_M",
  "DEVELOPER_CREDITS_NGN_PER_USD", "DEVELOPER_CREDITS_FX_SPREAD_PCT", "DEVELOPER_CREDITS_LIVE_RATE", "DEVELOPER_RECEIPT_SELLER", "DEVELOPER_API_SHUFFLE_OPTIONS", "DEVELOPER_API_VIDEOS", "DEVELOPER_EMAIL_FROM", "DEVELOPER_BILLING_EMAIL_FROM", "DEVELOPER_CREDITS_POLAR_PRODUCT_ID",
  // Dashboard: allowed browser origins, sign-up switch, optional welcome credit
  "DEVELOPER_DASHBOARD_ORIGINS", "DEVELOPER_SIGNUP_ENABLED", "DEVELOPER_SIGNUP_TRIAL_USD", "DEVELOPER_API_PUBLIC_URL", "DEVELOPER_API_VISION_MODEL", "DEVELOPER_API_MODEL", "DEVELOPER_CREDIT_GRANTS", "DEVELOPER_ONBOARDING_CALL_URL", "DEVELOPER_FOUNDER_EMAIL", "DEVELOPER_FOUNDER_NAME",
  // Telegram founder signup notifications
  "TELEGRAM_BOT_TOKEN", "TELEGRAM_SIGNUP_CHAT_ID", "TELEGRAM_WEBHOOK_SECRET",
  // Production alerts chat (falls back to TELEGRAM_SIGNUP_CHAT_ID)
  "TELEGRAM_ALERTS_CHAT_ID",
  // Incidents API / monitor test hooks key, and the deployed commit sha
  "MONITOR_API_KEY", "GIT_SHA",
  // RevenueCat v2 secret key (sk_...) + project id — enables LIVE aggregate
  // revenue/subscription metrics from RevenueCat in Telegram reports.
  "REVENUECAT_V2_SECRET_KEY", "REVENUECAT_PROJECT_ID",
];

/**
 * Build the env block for the Express process from a Worker env object. NODE_ENV/
 * PORT are static; everything in FORWARD_ENV is forwarded if set. Takes the env
 * explicitly (the Worker handler `env`) rather than the module-scoped
 * `cloudflare:workers` env — the handler env is reliably populated for every
 * start, which matters because the module-scoped env is not guaranteed during a
 * Container's property-initializer at cold start.
 */
export function buildContainerEnv(envArg: Record<string, unknown>): Record<string, string> {
  const src = envArg as Record<string, string | undefined>;
  const out: Record<string, string> = {
    NODE_ENV: "production",
    PORT: "8080",
  };
  for (const name of FORWARD_ENV) {
    const value = src[name];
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
 * in server.ts. One instance = each scheduled job runs exactly once; multiple
 * replicas would duplicate every email/job.
 *
 * SECRETS: Cloudflare does NOT auto-pass Worker secrets into the container
 * process. The Worker forwards them per-start via
 * `startAndWaitForPorts({ startOptions: { envVars: buildContainerEnv(env) } })`.
 */
/** Cold start: server.ts awaits the Mongo connect before it listens. */
const COLD_START_PORT_TIMEOUT_MS = 60000;

export class BackendContainer extends Container {
  defaultPort = 8080;
  pingEndpoint = "/api/v2/health";
  sleepAfter = "30m";
  enableInternet = true;
  envVars = { NODE_ENV: "production", PORT: "8080" } as Record<string, string>;

  constructor(ctx: DurableObjectState, env: Record<string, unknown>) {
    super(ctx as never, env as never);
    // Vars + secrets for the container process. Set here (not passed by the
    // Worker on every request) so ANY start path, including the SDK's own
    // auto-start, boots the container with the full environment.
    this.envVars = buildContainerEnv(env);
  }

  /**
   * Proxy to the container, starting it only when it is NOT running.
   *
   * The Worker used to call startAndWaitForPorts() before proxying, guarded
   * by a per-isolate latch. That call re-runs the port wait and
   * blockConcurrencyWhile(onStart) even when the container is up, costing
   * ~10-12s, and Cloudflare creates fresh Worker isolates all the time, so a
   * large share of ordinary requests paid it (seen in prod 2026-11-24: the
   * same trivial 401 took 0.5s or 11s depending on the isolate; the web
   * app's 15s proxy timeout turned many of these into 504s).
   *
   * This object is the single Durable Object instance, so the check here is
   * authoritative: a running container is proxied to at once, and only a
   * real cold start takes the slow path with the long port timeout.
   */
  override async fetch(request: Request): Promise<Response> {
    if (!this.ctx.container?.running) {
      await this.startAndWaitForPorts({
        cancellationOptions: { portReadyTimeoutMS: COLD_START_PORT_TIMEOUT_MS },
        startOptions: { envVars: this.envVars },
      });
    }
    return super.fetch(request);
  }
}
