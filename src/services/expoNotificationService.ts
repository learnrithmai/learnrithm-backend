/**
 * expoNotificationService.ts
 *
 * The single, canonical Expo push sender for Learnrithm. Real HTTP delivery,
 * per-ticket push receipts, multi-device batched sends, INVALID_DEVICE pruning
 * signals, and bounded retry with backoff.
 *
 * Contract: notifications NEVER break a learning transaction. Every public
 * function returns a best-effort result and swallows provider errors into a
 * `DeliveryResult` — the caller decides what to persist/log.
 *
 * Owned exports:
 *  - validateExpoToken(token)
 *  - sendExpoNotification(token, title, body, data?)         — single-token wrapper
 *  - sendToDevices(tokens, title, body, data?)               — batched multi-device send
 *  - fetchReceipts(ticketIds)                                — best-effort receipt reconciliation
 *  - sendExpoNotificationToUsers(userIds, title, body, data?)— legacy multi-user fan-out
 *  - Legacy compat wrappers (calm Learnrithm voice, ≤1 emoji, no all-caps):
 *      sendExpoProUpgradeNotification, sendExpoSubscriptionCancellationNotification,
 *      sendExpoSubscriptionExpirationNotification, sendExpoBillingIssueNotification,
 *      sendXpNotification, sendStreakExtendedNotification
 */
import axios from 'axios';
import { NotificationStatus, NOTIFICATION_CONFIG } from '@/notifications/constants';
import type { DeliveryResult } from '@/notifications/types';
import { getActiveDevices } from '@/services/deviceService';
import { XP_ECONOMY } from '@/config/xpEconomy';

// ─── Constants ────────────────────────────────────────────────────────────────

const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';
const EXPO_RECEIPTS_URL = 'https://exp.host/--/api/v2/push/getReceipts';
const REQUEST_TIMEOUT_MS = 10_000;
const BATCH_SIZE = 100;

/**
 * Expo push tokens look like `ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]` — a
 * literal-bracketed run of ≥20 url-safe chars. We validate before any network
 * call so a malformed token never wastes a request slot in a batch.
 */
const EXPO_TOKEN_PATTERN = /^ExponentPushToken\[[A-Za-z0-9]{20,}\]$/;

// ─── Token validation ─────────────────────────────────────────────────────────

/**
 * Validate Expo token format. Tokens must be `ExponentPushToken[<20+ chars>]`.
 * Used by the registration endpoints to reject junk before it hits the DB.
 */
export function validateExpoToken(token: string): boolean {
  return typeof token === 'string' && EXPO_TOKEN_PATTERN.test(token);
}

// ─── Internal helpers ─────────────────────────────────────────────────────────

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Map a single Expo push ticket → `{ token } & DeliveryResult`.
 *
 * A ticket with `status: 'ok'` was accepted by Expo and queued for delivery —
 * surface SENT + the ticket id (used later for receipt reconciliation).
 *
 * A ticket with `status: 'error'` means THIS recipient didn't queue. Two cases:
 *  - `DeviceNotRegistered` (in `details.error` or the message) → the token is
 *    dead; flag `invalidDevice` so the caller prunes the Device row.
 *  - anything else (MessageTooBig, RateExceeded, etc.) → transient; `retryable`.
 */
function ticketToResult(
  ticket: { status?: string; id?: string; message?: string; details?: { error?: string } } | undefined,
  token: string
): { token: string } & DeliveryResult {
  if (ticket && ticket.status === 'ok') {
    return {
      token,
      success: true,
      status: NotificationStatus.SENT,
      providerTicketId: ticket.id
    };
  }

  const message = String(ticket?.message ?? 'Expo push ticket failed');
  const detailError = ticket?.details?.error;
  const isDeviceNotRegistered =
    detailError === 'DeviceNotRegistered' || message.includes('DeviceNotRegistered');

  if (isDeviceNotRegistered) {
    return {
      token,
      success: false,
      status: NotificationStatus.FAILED,
      errorMessage: message,
      invalidDevice: true
    };
  }

  return {
    token,
    success: false,
    status: NotificationStatus.FAILED,
    errorMessage: message,
    retryable: true
  };
}

/**
 * POST one batch (≤100 tokens) to Expo with bounded retry.
 *
 * Retry policy: only the WHOLE-request failure modes (thrown exception, or a
 * top-level `errors[]` array) are retried — per-ticket failures are NOT retried
 * here, because the successfully-queued tickets in the same batch would be
 * duplicated on a second POST. Per-ticket retryable errors are surfaced for the
 * caller to re-queue if it wants.
 *
 * Returns one `{ token } & DeliveryResult` per input token, positionally aligned
 * to `tokens`. After retries are exhausted the failure is marked `retryable`
 * (transient nature) so an outer layer may schedule a later attempt.
 */
async function sendBatchWithRetry(
  tokens: string[],
  title: string,
  body: string,
  data?: Record<string, unknown>
): Promise<Array<{ token: string } & DeliveryResult>> {
  let lastError = '';

  for (let attempt = 0; attempt <= NOTIFICATION_CONFIG.sendRetryMax; attempt++) {
    try {
      const response = await axios.post(
        EXPO_PUSH_URL,
        {
          to: tokens,
          title,
          body,
          sound: 'default',
          data: data ?? {},
          priority: 'high',
          channelId: 'default',
          // Interactive pushes (answer buttons / inline reply): the app
          // registers the category; Expo's field for it is `categoryId`.
          ...(typeof data?.categoryIdentifier === 'string' && data.categoryIdentifier
            ? { categoryId: data.categoryIdentifier }
            : {})
        },
        { timeout: REQUEST_TIMEOUT_MS }
      );

      // Top-level errors[] ⇒ the ENTIRE request was rejected (malformed
      // payload, auth, etc.). Per Expo docs this is not per-ticket. Retryable.
      const topLevelErrors = response.data?.errors;
      if (Array.isArray(topLevelErrors) && topLevelErrors.length > 0) {
        lastError = String(topLevelErrors[0] ?? 'Expo push request rejected');
        // fall through to backoff + retry
      } else {
        // Per-ticket response. Expo returns `data: PushTicket[]` aligned to the
        // input `to` array. (Guard both array + single-object shapes.)
        const ticketsRaw = response.data?.data;
        const tickets: unknown[] = Array.isArray(ticketsRaw)
          ? ticketsRaw
          : ticketsRaw
            ? [ticketsRaw]
            : [];
        return tokens.map((tok, i) =>
          ticketToResult(tickets[i] as Parameters<typeof ticketToResult>[0], tok)
        );
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }

    if (attempt < NOTIFICATION_CONFIG.sendRetryMax) {
      await delay(NOTIFICATION_CONFIG.sendRetryBackoffMs);
    }
  }

  // All attempts exhausted → every token in this batch failed.
  return tokens.map((token) => ({
    token,
    success: false,
    status: NotificationStatus.FAILED,
    errorMessage: lastError || 'Expo push failed',
    retryable: true
  }));
}

// ─── Multi-device send ─────────────────────────────────────────────────────────

/**
 * Send a push to many devices in batches of ≤100.
 *
 * Invalid-format tokens never hit the network — they come back as a direct
 * FAILED result so the caller can prune them. Results are returned in the SAME
 * order as the input `tokens`, so callers can pair `results[i]` with whatever
 * device row produced `tokens[i]`.
 */
export async function sendToDevices(
  tokens: string[],
  title: string,
  body: string,
  data?: Record<string, unknown>
): Promise<{ results: Array<{ token: string } & DeliveryResult> }> {
  if (!Array.isArray(tokens) || tokens.length === 0) {
    return { results: [] };
  }

  // Reserve a slot per input token; fill invalid-format ones immediately.
  const results: Array<{ token: string } & DeliveryResult> = new Array(tokens.length);
  const validIndices: number[] = [];
  const validTokens: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (validateExpoToken(token)) {
      validIndices.push(i);
      validTokens.push(token);
    } else {
      results[i] = {
        token,
        success: false,
        status: NotificationStatus.FAILED,
        errorMessage: 'Invalid Expo token format'
      };
    }
  }

  if (validTokens.length === 0) {
    return { results };
  }

  // Batch in 100s (Expo's per-request cap). Each batch retries independently.
  for (let start = 0; start < validTokens.length; start += BATCH_SIZE) {
    const end = start + BATCH_SIZE;
    const batchTokens = validTokens.slice(start, end);
    const batchIndices = validIndices.slice(start, end);
    const batchResults = await sendBatchWithRetry(batchTokens, title, body, data);
    for (let j = 0; j < batchResults.length; j++) {
      results[batchIndices[j]] = batchResults[j];
    }
  }

  return { results };
}

/**
 * Single-token convenience wrapper around `sendToDevices`. Returns a pure
 * `DeliveryResult` (no token key) for callers that only care about one device.
 */
export async function sendExpoNotification(
  expoToken: string,
  title: string,
  body: string,
  data?: Record<string, unknown>
): Promise<DeliveryResult> {
  if (!validateExpoToken(expoToken)) {
    return {
      success: false,
      status: NotificationStatus.FAILED,
      errorMessage: 'Invalid Expo token format'
    };
  }

  const { results } = await sendToDevices([expoToken], title, body, data);
  const first = results[0];
  if (!first) {
    return {
      success: false,
      status: NotificationStatus.FAILED,
      errorMessage: 'No send result'
    };
  }
  // Return a pure DeliveryResult (the positional `token` key is intentionally
  // omitted — callers of this wrapper already passed it in).
  return {
    success: first.success,
    status: first.status,
    providerTicketId: first.providerTicketId,
    errorMessage: first.errorMessage,
    invalidDevice: first.invalidDevice,
    retryable: first.retryable
  };
}

// ─── Receipts ──────────────────────────────────────────────────────────────────

/**
 * Map an Expo push receipt → `{ ticketId } & DeliveryResult`.
 *  - 'ok'           → DELIVERED
 *  - error + DNR    → FAILED + invalidDevice (caller prunes)
 *  - error (other)  → FAILED
 *  - missing receipt→ FAILED ('No receipt')
 */
function receiptToResult(
  ticketId: string,
  receipt: { status?: string; message?: string; details?: { error?: string } } | undefined
): { ticketId: string } & DeliveryResult {
  if (!receipt) {
    return {
      ticketId,
      success: false,
      status: NotificationStatus.FAILED,
      errorMessage: 'No receipt'
    };
  }
  if (receipt.status === 'ok') {
    return { ticketId, success: true, status: NotificationStatus.DELIVERED };
  }

  const message = String(receipt.message ?? receipt.details?.error ?? 'Receipt error');
  const isDeviceNotRegistered =
    receipt.details?.error === 'DeviceNotRegistered' || message.includes('DeviceNotRegistered');

  if (isDeviceNotRegistered) {
    return {
      ticketId,
      success: false,
      status: NotificationStatus.FAILED,
      errorMessage: message,
      invalidDevice: true
    };
  }

  return {
    ticketId,
    success: false,
    status: NotificationStatus.FAILED,
    errorMessage: message
  };
}

/**
 * Fetch push receipts for a set of Expo ticket ids. Best-effort: NEVER throws.
 *
 * POSTs `{ ids: ticketIds }` to Expo's getReceipts endpoint. Returns one result
 * per input id (aligned). On any failure (network, malformed response) returns
 * `[]` so the caller's reconciliation loop simply retries next tick.
 */
export async function fetchReceipts(
  ticketIds: string[]
): Promise<Array<{ ticketId: string } & DeliveryResult>> {
  try {
    if (!Array.isArray(ticketIds) || ticketIds.length === 0) {
      return [];
    }

    const response = await axios.post(
      EXPO_RECEIPTS_URL,
      { ids: ticketIds },
      { timeout: REQUEST_TIMEOUT_MS }
    );

    // Expo returns `{ data: { [ticketId]: { status, message, details } } }`.
    const receiptMap: Record<string, unknown> =
      (response.data?.data as Record<string, unknown> | undefined) ?? {};

    return ticketIds.map((id) =>
      receiptToResult(
        id,
        receiptMap[id] as Parameters<typeof receiptToResult>[1]
      )
    );
  } catch (error) {
    // Never throw — receipt reconciliation is a background concern.
    console.warn('[expoNotificationService] fetchReceipts failed', error);
    return [];
  }
}

// ─── Legacy compat wrappers ─────────────────────────────────────────────────────
//
// These keep the old named exports alive so existing callers (revenuecat
// webhook, quiz-result-controller, course-controller) keep compiling. Copy has
// been rewritten from the old Gen-Z shouty tone to calm Learnrithm voice
// (≤1 emoji, no all-caps). Each resolves the user's active devices via
// `deviceService.getActiveDevices` (multi-device aware) and delegates to
// `sendToDevices`.

/**
 * Send to every active device for a user. Returns the legacy `{success,error?}`
 * shape. Any-success → success; otherwise the first error message.
 */
async function sendToUserDevices(
  userId: string,
  title: string,
  body: string,
  data?: Record<string, unknown>
): Promise<{ success: boolean; error?: string }> {
  try {
    if (!userId || typeof userId !== 'string') {
      return { success: false, error: 'No userId provided' };
    }

    const devices = await getActiveDevices(userId);
    const tokens = (devices ?? [])
      .map((d) => (typeof d === 'string' ? d : d?.pushToken))
      .filter((t): t is string => Boolean(t));

    if (tokens.length === 0) {
      return { success: false, error: 'No active devices for user' };
    }

    const { results } = await sendToDevices(tokens, title, body, data);
    const firstOk = results.find((r) => r && r.success);
    if (firstOk) {
      return { success: true };
    }
    const firstErr = results.find((r) => r && r.errorMessage)?.errorMessage;
    return { success: false, error: firstErr ?? 'Send failed' };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

/**
 * Pro upgrade activated — calm confirmation (no confetti spam).
 */
export async function sendExpoProUpgradeNotification(
  userId: string
): Promise<{ success: boolean; error?: string }> {
  return sendToUserDevices(
    userId,
    'Pro is active',
    'Unlimited quizzes and courses. Thanks for backing your learning.',
    { type: 'welcome_pro' }
  );
}

/**
 * Subscription cancelled — acknowledge remaining access, leave the door open.
 */
export async function sendExpoSubscriptionCancellationNotification(
  userId: string,
  expirationDate?: Date
): Promise<{ success: boolean; error?: string }> {
  // Only format the date when we actually have one; otherwise phrase without it.
  const expiry = expirationDate ? new Date(expirationDate) : null;
  const isValidDate = expiry && !Number.isNaN(expiry.getTime());
  const body = isValidDate
    ? `You'll keep Pro access until ${expiry!.toLocaleDateString()}. We'd welcome you back anytime.`
    : "Your Pro subscription was cancelled. We'd welcome you back anytime.";

  return sendToUserDevices(userId, 'Pro subscription cancelled', body, {
    type: 'subscription_cancelled',
    expirationDate: isValidDate ? expiry!.toISOString() : undefined
  });
}

/**
 * Subscription expired — neutral acknowledgement + a soft return nudge.
 */
export async function sendExpoSubscriptionExpirationNotification(
  userId: string
): Promise<{ success: boolean; error?: string }> {
  return sendToUserDevices(
    userId,
    'Pro has expired',
    'Your Pro access ended. Renew anytime to pick up where you left off.',
    { type: 'subscription_expired' }
  );
}

/**
 * Billing issue — clear, actionable, not alarmist.
 */
export async function sendExpoBillingIssueNotification(
  userId: string
): Promise<{ success: boolean; error?: string }> {
  return sendToUserDevices(
    userId,
    'Payment issue with Pro',
    "There's a payment issue with your Pro subscription. Tap to fix it so your access continues.",
    { type: 'billing_issue' }
  );
}

/**
 * XP / level-up push. Fires server-side after a quiz grants XP. Caller MUST
 * invoke non-blocking (`.catch(log)`) — push delivery never gates the API.
 *
 * Data payload uses `type: 'xp_earned' | 'level_up'` so the client routes to
 * the right UI (toast vs. level-up celebration).
 */
export async function sendXpNotification(
  userId: string,
  payload: { xpEarned: number; leveledUp: boolean; newLevel: number }
): Promise<{ success: boolean; error?: string }> {
  // Guard: a null/empty userId would query devices with an invalid key. Bail.
  if (!userId || typeof userId !== 'string') {
    return { success: false, error: 'No userId provided' };
  }
  // Clamp: negative XP/level produce nonsensical copy ("+0 XP", "Level -3").
  const xpEarned = Math.max(0, Math.floor(payload?.xpEarned ?? 0));
  const newLevel = Math.max(1, Math.floor(payload?.newLevel ?? 1));
  const leveledUp = Boolean(payload?.leveledUp);

  const title = leveledUp ? `Level ${newLevel} reached` : `+${xpEarned} XP earned`;
  const body = leveledUp
    ? `You leveled up to Level ${newLevel}. Keep going.`
    : `Nice work — you earned ${xpEarned} XP.`;

  return sendToUserDevices(userId, title, body, {
    type: leveledUp ? 'level_up' : 'xp_earned',
    xpEarned,
    newLevel
  });
}

/**
 * Streak-extended / milestone push.
 *
 * Routed through `notificationRouter` (Expo-only) so preference + token checks
 * happen in one place. `notificationRouter` imports from this module, so it is
 * loaded lazily inside the function to avoid a circular top-level import.
 */
export async function sendStreakExtendedNotification(
  userId: string,
  payload: {
    newStreak: number;
    previousStreak: number;
    isMilestone: boolean;
    broke?: boolean;
  }
): Promise<{ success: boolean; error?: string }> {
  try {
    if (!userId || typeof userId !== 'string') {
      return { success: false, error: 'No userId provided' };
    }
    // Clamp: negative/NaN streak values produce nonsensical copy.
    const newStreak = Math.max(0, Math.floor(payload?.newStreak ?? 0));
    const previousStreak = Math.max(0, Math.floor(payload?.previousStreak ?? 0));
    // Push milestones follow the notification ladder (3/7/14/30/50/100/365,
    // then every 100) — independent of the streak engine's reward ladder.
    const { isStreakMilestone: isPushMilestone } = await import('@/notifications/constants.js');
    void payload?.isMilestone;
    const isMilestone = newStreak > 0 && isPushMilestone(newStreak);

    // Lazy import — sender imports this module (sendToDevices), so a static
    // top-level import would form a cycle. Loaded at call time only.
    const { sendImmediateNotification } = await import(
      './notifications/sender.js'
    );
    const { NotificationReason } = await import('@/notifications/constants.js');

    // Streak BROKE — notify with the restore-window message (previously
    // breaks were completely silent; the learner found out from the
    // dashboard with no chance to restore inside the 48h window).
    if (payload?.broke) {
      const result = await sendImmediateNotification(
        NotificationReason.STREAK_BROKEN,
        userId,
        { streak: previousStreak },
        { entityType: 'streak' }
      );
      return { success: result.sent, error: result.skippedReason };
    }

    // Idempotent same-day call → no advance → don't spam a notification.
    if (newStreak <= previousStreak) {
      return { success: false, error: 'Streak did not advance' };
    }

    // Milestones that pay coins are announced by the XP economy push
    // ("{n}-day streak. {coins} coins added") — one push, not two.
    if (isMilestone && (XP_ECONOMY.streakMilestoneCoins[newStreak] ?? 0) > 0) {
      return { success: false, error: 'Announced by the coin milestone push' };
    }

    // Full engine pipeline: template copy, preferences, category opt-outs,
    // quiet hours, dedup logging, multi-device delivery. (Previously this
    // hardcoded off-voice copy, mislabeled plain extensions as
    // STREAK_MILESTONE, bypassed prefs/quiet-hours, and wrote no log row —
    // so the scheduler's dedup couldn't see it and double-fired.)
    // "Streak saved" only closes the loop on an at-risk nudge sent today —
    // otherwise every first lesson of the day would ping the learner.
    if (!isMilestone) {
      const { wasStreakNudgedToday } = await import('./scheduler/streakReminderService.js');
      if (!(await wasStreakNudgedToday(userId))) {
        return { success: false, error: 'No at-risk nudge today' };
      }
    }
    const reason = isMilestone
      ? NotificationReason.STREAK_MILESTONE
      : NotificationReason.STREAK_EXTENDED;
    const result = await sendImmediateNotification(
      reason,
      userId,
      { streak: newStreak },
      { entityType: 'streak' }
    );
    return { success: result.sent, error: result.skippedReason };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

/**
 * Fan a push out to many users (one title/body for all). Iterates
 * `getActiveDevices` per user. Empty input is a no-op (success) — a class with
 * zero recipients is not a failure.
 */
export async function sendExpoNotificationToUsers(
  userIds: string[],
  title: string,
  body: string,
  data?: Record<string, unknown>
): Promise<{ success: boolean; sent: number; failed: number }> {
  if (!Array.isArray(userIds) || userIds.length === 0) {
    return { success: true, sent: 0, failed: 0 };
  }

  const settled = await Promise.allSettled(
    userIds.map((userId) => sendToUserDevices(userId, title, body, data))
  );

  let sent = 0;
  let failed = 0;
  for (const r of settled) {
    if (r.status === 'fulfilled' && r.value.success) {
      sent++;
    } else {
      failed++;
    }
  }

  return { success: sent > 0, sent, failed };
}
