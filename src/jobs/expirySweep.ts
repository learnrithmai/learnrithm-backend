/**
 * Expiry Sweep — provider-agnostic entitlement reaper.
 *
 * The webhook handlers are the primary writers of User.isPro, but webhooks get
 * missed (provider outages, endpoint downtime, dropped retries). The Polar
 * reconcile job (src/jobs/reconcile.ts) repairs Polar rows, yet most of the
 * user base pays through RevenueCat on mobile — this sweep covers everyone.
 *
 * `subscriptionExpiresAt` is set by ALL providers (RevenueCat webhooks, Polar,
 * Paystack, promo grants), which makes it a provider-agnostic expiry signal:
 * any user still marked isPro whose expiry is in the past has a stale
 * entitlement and is downgraded here.
 *
 * Exclusions:
 *   - users whose `subscriptionPlan` OR `plan` mentions 'lifetime'/'promo'
 *     (indefinite grants — they legitimately carry an old/no expiry date);
 *   - users with no `subscriptionExpiresAt` (never purchased / unknown — we
 *     do not guess).
 *
 * Registered by server.ts (see snippet at the bottom of this file) at
 * '17 4 * * *' — 04:17 UTC daily, an off-minute per repo convention so it
 * never collides with the top-of-hour/bottom-of-hour scheduler pile-up.
 */

import { withHeartbeat } from '@/services/monitoring/heartbeats';
import cron from 'node-cron';
import prisma from '@/config/db/prisma';
import log from '@/utils/chalkLogger';
import { applyUserEntitlement } from '@/utils/paymentUtils';

const EXPIRY_SWEEP_CRON = '17 4 * * *'; // 04:17 UTC daily
const MAX_REVOKES_PER_SWEEP = 200; // hard cap on entitlement writes per run
const FETCH_WINDOW = 500; // over-fetch so protected grants don't starve the batch
const PROTECTED_GRANT_MARKERS = ['lifetime', 'promo'];

// Double-register guard (dev hot-reload, multiple init calls) — same pattern
// as streakReminderService.
let registered = false;

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Register the daily expiry sweep. Called by server.ts at boot; takes no args.
 */
export function initExpirySweepScheduler(): void {
  if (registered) {
    log.info('[ExpirySweep] already registered — skipping');
    return;
  }
  registered = true;

  cron.schedule(
    EXPIRY_SWEEP_CRON,
    () => {
      withHeartbeat('expiry-sweep', () => runExpirySweep()).catch((err) => {
        log.error(
          '[ExpirySweep] sweep failed:',
          err instanceof Error ? err.message : String(err)
        );
      });
    },
    { timezone: 'UTC' }
  );

  log.info('[ExpirySweep] registered daily expiry sweep at 04:17 UTC');
}

/**
 * One sweep tick. Returns counts for observability.
 *
 * Finds users where isPro = true AND subscriptionExpiresAt < now, skips
 * lifetime/promo grants and null-expiry users, and downgrades the rest (capped
 * at MAX_REVOKES_PER_SWEEP per run) via applyUserEntitlement — the single
 * source of truth for writing entitlement columns.
 */
export async function runExpirySweep(
  now: Date = new Date()
): Promise<{ scanned: number; revoked: number; skipped: number }> {
  let revoked = 0;
  let skipped = 0;

  try {
    // Oldest expirations first so repeated runs drain the backlog fairly.
    const candidates = await prisma.user.findMany({
      where: {
        isPro: true,
        // The $lt filter also excludes null/missing subscriptionExpiresAt.
        subscriptionExpiresAt: { lt: now },
      },
      orderBy: { subscriptionExpiresAt: 'asc' },
      take: FETCH_WINDOW,
      select: {
        id: true,
        email: true,
        plan: true,
        subscriptionPlan: true,
        subscriptionExpiresAt: true,
      },
    });

    for (const user of candidates) {
      if (revoked >= MAX_REVOKES_PER_SWEEP) break;

      // Belt-and-braces: never revoke without a concrete past expiry.
      if (!user.subscriptionExpiresAt || user.subscriptionExpiresAt >= now) {
        skipped++;
        log.info(
          `[ExpirySweep] skip (expiry not before now): ${user.email ?? user.id} expiry=${user.subscriptionExpiresAt?.toISOString?.() ?? 'null'} now=${now.toISOString()}`,
        );
        continue;
      }

      // Never touch lifetime/promo grants — check both plan columns.
      if (isProtectedGrant(user.subscriptionPlan, user.plan)) {
        skipped++;
        log.info(
          `[ExpirySweep] skip (protected grant): ${user.email ?? user.id} sp=${user.subscriptionPlan ?? 'null'} plan=${user.plan ?? 'null'}`,
        );
        continue;
      }

      try {
        await applyUserEntitlement(user.id, {
          isPro: false,
          plan: 'free',
          status: 'expired',
        });
        revoked++;
      } catch (err) {
        // One user's failure must not abort the whole sweep.
        log.error(
          `[ExpirySweep] failed to revoke ${user.email ?? user.id}:`,
          err instanceof Error ? err.message : String(err)
        );
      }
    }

    log.info(
      `[ExpirySweep] scanned=${candidates.length} revoked=${revoked} skipped=${skipped} (lifetime/promo/no-expiry) cap=${MAX_REVOKES_PER_SWEEP}`
    );
    return { scanned: candidates.length, revoked, skipped };
  } catch (err) {
    log.error(
      '[ExpirySweep] sweep fatal:',
      err instanceof Error ? err.message : String(err)
    );
    return { scanned: 0, revoked, skipped };
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** True when either plan column marks the user as an indefinite grant. */
function isProtectedGrant(
  subscriptionPlan: string | null,
  plan: string | null
): boolean {
  const values = [subscriptionPlan, plan];
  return PROTECTED_GRANT_MARKERS.some((marker) =>
    values.some(
      (value) => typeof value === 'string' && value.toLowerCase().includes(marker)
    )
  );
}

/*
 * ── REGISTRATION (server.ts) ────────────────────────────────────────────────
 * server.ts is owned by another agent — do NOT wire it from here. The exact
 * change needed in src/server.ts:
 *
 *   1. import:
 *        import { initExpirySweepScheduler } from "./jobs/expirySweep";
 *
 *   2. inside initializeSchedulersAsync(), append to schedulerConfigs:
 *        {
 *          name: "Expiry Sweep",
 *          initFunction: initExpirySweepScheduler
 *        },
 */
