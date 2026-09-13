/**
 * notifications/sender.ts
 *
 * The "send + track" layer of the engine (spec Phase 10/17/23/52).
 *
 * Responsibilities:
 *  - Persist a NotificationLog row for every candidate considered (status lifecycle).
 *  - Resolve the user's active devices and push to Expo via `sendToDevices`.
 *  - Prune tokens Expo reports as invalid (DeviceNotRegistered).
 *  - Flip the log to `sent` / `failed` and store the Expo push ticket.
 *  - Record a NOTIFICATION_SENT activity event (fire-and-forget).
 *  - Periodically reconcile push receipts → `delivered` / `failed`.
 *
 * Contract: this module NEVER throws to the caller. A notification failure must
 * never break a learning transaction or stop subsequent candidates. Every public
 * function wraps its body in try/catch and returns a best-effort result.
 *
 * Owned exports: `sendCandidate`, `processReceipts`.
 */
import prisma from '@/config/db/prisma';
import type { Prisma } from '@prisma/client';
import {
  NotificationStatus,
  NOTIFICATION_CONFIG,
  ActivityEventType
} from '@/notifications/constants';
import type {
  NotificationCandidate,
  NotificationContext,
  DeliveryResult
} from '@/notifications/types';
import { sendToDevices, fetchReceipts } from '@/services/expoNotificationService';
import * as deviceService from '@/services/deviceService';
import { recordEvent } from '@/services/activityService';
import { computeIdempotencyKey, checkEligibility } from '@/services/notifications/eligibility';
import { buildNotificationContext } from '@/services/notifications/learnerProfile';
import { buildImmediateCandidate } from '@/services/notifications/candidates';
import type { TemplateVars } from '@/notifications/types';
import { NotificationReason } from '@/notifications/constants';

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Strip the `scheme://` prefix from a deep link so the client receives a clean
 * destination path (e.g. `learnrithm://course/123` → `course/123`). The mobile
 * deep-link handler re-prefixes with the app scheme; sending the bare path keeps
 * the payload stable if the scheme ever changes.
 */
function stripDeepLinkScheme(deepLink?: string): string | undefined {
  if (!deepLink) return undefined;
  const idx = deepLink.indexOf('://');
  if (idx === -1) return deepLink;
  return deepLink.slice(idx + 3);
}

// ─── sendCandidate ───────────────────────────────────────────────────────────

/**
 * Send a single candidate: persist log → load devices → push to Expo → update
 * log with the outcome → record activity. Returns `{ sent, logId }`.
 *
 * The log row is created BEFORE the send so we always have an audit trail even
 * if Expo is unreachable. Status transitions:
 *   queued ─┬─► sent      (at least one device accepted)
 *           ├─► failed    (no devices, or every device rejected)
 *           └─► failed    (exception — caught, never rethrown)
 *
 * Assumes `sendToDevices` returns one `DeliveryResult` per input token,
 * positionally aligned with `tokens[i]`. The first success's `providerTicketId`
 * is stored on the log for later receipt reconciliation.
 */
export async function sendCandidate(
  candidate: NotificationCandidate,
  ctx: NotificationContext
): Promise<{ sent: boolean; logId: string }> {
  let logId = '';

  try {
    // (a) Deterministic idem key — survives scheduler replays / double-ticks.
    const idempotencyKey = computeIdempotencyKey(candidate, ctx);

    // (b) Persist the log up-front as `queued` so a crash mid-send still leaves
    // a traceable row. The persisted `data` mirrors the Expo payload MINUS the
    // `notificationId` (the row's own `id` plays that role server-side); the
    // client-bound payload gets `notificationId` added at send time.
    const log = await prisma.notificationLog.create({
      data: {
        userId: ctx.userId,
        type: candidate.type,
        reason: candidate.reason,
        title: candidate.title,
        body: candidate.body,
        status: NotificationStatus.QUEUED,
        scheduledFor: candidate.scheduledFor ?? ctx.now,
        idempotencyKey,
        entityId: candidate.entityId ?? null,
        entityType: candidate.entityType ?? null,
        data: buildPushData(candidate)
      }
    });
    logId = log.id;

    // (c) Active devices. No devices → fail fast with a descriptive code.
    const devices = await deviceService.getActiveDevices(ctx.userId);
    if (!devices || devices.length === 0) {
      await prisma.notificationLog.update({
        where: { id: logId },
        data: {
          status: NotificationStatus.FAILED,
          errorMessage: 'no_device',
          updatedAt: new Date()
        }
      });
      return { sent: false, logId };
    }

    const tokens = devices
      .map((d) => (typeof d === 'string' ? d : d.pushToken))
      .filter((t): t is string => Boolean(t));

    if (tokens.length === 0) {
      await prisma.notificationLog.update({
        where: { id: logId },
        data: {
          status: NotificationStatus.FAILED,
          errorMessage: 'no_device',
          updatedAt: new Date()
        }
      });
      return { sent: false, logId };
    }

    // (d) Push. Data payload carries everything the client needs to route the
    // tap without an extra network round-trip. `sendToDevices` returns
    // `{ results }`, positionally aligned with `tokens`.
    const data = buildPushData(candidate, logId);
    const { results } = await sendToDevices(
      tokens,
      candidate.title,
      candidate.body,
      data
    );

    // (e) Prune tokens Expo flagged invalid. Results are positional w.r.t.
    // `tokens`; pair by index and call markDeviceInvalid on the owning device.
    await pruneInvalidDevices(results, devices);

    // (f) Aggregate outcome. Any success → `sent`; all-failed → `failed`.
    const firstSuccess = results.find((r) => r && r.success);
    const sent = Boolean(firstSuccess);

    if (sent) {
      await prisma.notificationLog.update({
        where: { id: logId },
        data: {
          status: NotificationStatus.SENT,
          provider: 'expo',
          providerTicketId: firstSuccess!.providerTicketId ?? null,
          sentAt: new Date(),
          updatedAt: new Date()
        }
      });
    } else {
      const errBits = results
        .map((r) => r?.errorMessage)
        .filter(Boolean)
        .slice(0, 3)
        .join(' | ');
      await prisma.notificationLog.update({
        where: { id: logId },
        data: {
          status: NotificationStatus.FAILED,
          provider: 'expo',
          errorMessage: errBits || 'send_failed',
          updatedAt: new Date()
        }
      });
    }

    // (g) Activity event — fire-and-forget. Never gates the return.
    recordEvent({
      userId: ctx.userId,
      eventType: ActivityEventType.NOTIFICATION_SENT,
      entityId: candidate.entityId,
      entityType: candidate.entityType,
      metadata: {
        notificationId: logId,
        type: candidate.type,
        reason: candidate.reason,
        sent
      }
    }).catch((err: unknown) =>
      console.warn('[sender] recordEvent(NOTIFICATION_SENT) failed', err)
    );

    // (h)
    return { sent, logId };
  } catch (err: unknown) {
    // NEVER throw to caller. A failed send is reported as `sent:false`; the log
    // row (if created) is marked failed so the orchestrator can retry later.
    console.warn('[sender] sendCandidate failed', err);
    if (logId) {
      await prisma.notificationLog.update({
        where: { id: logId },
        data: {
          status: NotificationStatus.FAILED,
          errorMessage:
            err instanceof Error ? `exception: ${err.message}` : 'exception',
          updatedAt: new Date()
        }
      }).catch((e: unknown) => console.warn('[sender] log mark-failed failed', e));
    }
    return { sent: false, logId };
  }
}

/**
 * entityType → the typed id key the client expects. Lets the payload carry
 * `courseId` / `quizId` / etc. even when the candidate only has a generic
 * (entityId, entityType) pair, by deriving the typed key from the type.
 */
const ENTITY_TYPE_TO_ID_KEY: Record<string, string> = {
  course: 'courseId',
  quiz: 'quizId',
  topic: 'topicId',
  result: 'resultId',
  quiz_result: 'resultId',
  topic_result: 'resultId'
};

/**
 * Stringify a metadata id value. Returns undefined for null/'' so the key is
 * omitted from the payload entirely (keeps the Expo data dict small + clean).
 */
function toStr(v: unknown): string | undefined {
  if (v === null || v === undefined) return undefined;
  const s = typeof v === 'string' ? v : String(v);
  return s.length > 0 ? s : undefined;
}

/**
 * Build the data payload sent to Expo (and persisted on the log). Mirrored on
 * the client by the centralized deep-link handler — `destination` is the bare
 * path (scheme stripped) so the handler can prefix the active app scheme.
 *
 * `notificationId` is included ONLY for the client-bound payload (the row's own
 * `id` stands in for it on the server-persisted copy). All values are strings,
 * keeping the payload JSON-safe for Prisma's `Json?` column.
 *
 * Typed entity ids (spec Phase 17/52): explicit `metadata.courseId` etc. win;
 * otherwise the typed key is derived from `entityType` + `entityId` (e.g.
 * entityType 'course' → `courseId = entityId`). The generic `entityId` /
 * `entityType` are always echoed for routing + debugging.
 */
function buildPushData(
  candidate: NotificationCandidate,
  notificationId?: string
): Record<string, string> {
  const data: Record<string, string> = {
    type: candidate.type,
    reason: candidate.reason
  };
  if (notificationId) data.notificationId = notificationId;
  const dest = stripDeepLinkScheme(candidate.deepLink);
  if (dest) data.destination = dest;
  // templateId lives in the data Json (no dedicated column); used for novelty
  // rotation analytics + surfaced to the client.
  if (candidate.templateId) data.templateId = candidate.templateId;

  const meta = candidate.metadata ?? {};
  const typedIds: Record<string, string | undefined> = {
    courseId: toStr(meta.courseId),
    quizId: toStr(meta.quizId),
    topicId: toStr(meta.topicId),
    resultId: toStr(meta.resultId)
  };
  const fallbackKey = candidate.entityType
    ? ENTITY_TYPE_TO_ID_KEY[candidate.entityType]
    : undefined;
  if (fallbackKey && !typedIds[fallbackKey] && candidate.entityId) {
    typedIds[fallbackKey] = candidate.entityId;
  }
  for (const [key, value] of Object.entries(typedIds)) {
    if (value) data[key] = value;
  }

  if (candidate.entityId) data.entityId = candidate.entityId;
  if (candidate.entityType) data.entityType = candidate.entityType;
  return data;
}

/**
 * For every result flagged `invalidDevice`, mark the corresponding device row
 * invalid so it's excluded from future sends. Results are positional w.r.t. the
 * tokens array, which is itself positional w.r.t. `devices`. Best-effort: any
 * failure here is logged and swallowed — it must not mask the send outcome.
 */
async function pruneInvalidDevices(
  results: DeliveryResult[],
  devices: Array<{ id: string; pushToken: string } | string>
): Promise<void> {
  for (let i = 0; i < results.length; i++) {
    const result = results[i];
    if (!result || !result.invalidDevice) continue;

    const device = devices[i];
    const deviceId = typeof device === 'string' ? null : device?.id;
    if (!deviceId) continue;

    try {
      // Promise.resolve guards against a non-thenable return (defensive — a
      // crash here must NEVER fail the parent send). Awaits undefined safely.
      await Promise.resolve(
        deviceService.markDeviceInvalid(deviceId, 'expo_invalid')
      );
    } catch (err: unknown) {
      console.warn('[sender] markDeviceInvalid failed', deviceId, err);
    }
  }
}

// ─── sendImmediateNotification ────────────────────────────────────────────────

/**
 * Send an event-driven notification through the FULL engine pipeline —
 * preferences, category opt-outs, quiet hours, dedup logging, multi-device
 * delivery — instead of the raw push router.
 *
 * This is the entry point for immediate lifecycle moments (a streak extended
 * the instant the learner finishes today's session, a milestone the moment
 * it's reached). Routing them here rather than calling the Expo router
 * directly means:
 *   - the copy comes from the same templates as scheduled notifications
 *     (one voice, tiered milestone copy actually gets used),
 *   - quiet hours and per-category opt-outs are respected,
 *   - a NotificationLog row with the standard idempotency key is written, so
 *     the next engine tick's dedup suppresses a duplicate scheduled send
 *     (previously: milestone moments double-fired — once immediately with
 *     generic copy, again from the scheduler minutes later).
 *
 * Never throws. Returns `{ sent }` plus a `skippedReason` when preflight
 * suppressed the send (e.g. 'quiet_hours', 'category_disabled', 'no_device').
 */
export async function sendImmediateNotification(
  reason: NotificationReason,
  userId: string,
  extraVars: Partial<TemplateVars> = {},
  opts: { entityId?: string; entityType?: string } = {}
): Promise<{ sent: boolean; logId?: string; skippedReason?: string }> {
  try {
    const ctx = await buildNotificationContext(userId);
    if (!ctx) return { sent: false, skippedReason: 'no_context_or_device' };

    const candidate = buildImmediateCandidate(reason, ctx, extraVars, {
      entityId: opts.entityId,
      entityType: opts.entityType
    });
    if (!candidate) return { sent: false, skippedReason: 'no_template' };

    const decision = checkEligibility(candidate, ctx);
    if (!decision.eligible) {
      return { sent: false, skippedReason: decision.reason };
    }

    const result = await sendCandidate(candidate, ctx);
    return { sent: result.sent, logId: result.logId || undefined };
  } catch (err: unknown) {
    console.warn('[sender] sendImmediateNotification failed', reason, userId, err);
    return { sent: false, skippedReason: 'exception' };
  }
}

// ─── processReceipts ─────────────────────────────────────────────────────────

/**
 * Reconcile Expo push receipts for recently-sent notifications.
 *
 * Pulls `sent` logs whose push ticket is within the last 10 minutes and not yet
 * delivered, batches `fetchReceipts`, then flips each row to `delivered` (ok) or
 * `failed` (error) with the receipt body attached for forensics.
 *
 * `fetchReceipts(ticketIds)` returns `Array<{ ticketId } & DeliveryResult>` with
 * the Expo receipt status already mapped to NotificationStatus.DELIVERED / FAILED.
 *
 * Best-effort: never throws. Returns the number of logs processed.
 */
export async function processReceipts(): Promise<number> {
  try {
    const since = new Date(Date.now() - 10 * 60 * 1000);

    const logs = await prisma.notificationLog.findMany({
      where: {
        status: NotificationStatus.SENT,
        providerTicketId: { not: null },
        sentAt: { gte: since },
        deliveredAt: null
      },
      select: { id: true, providerTicketId: true },
      take: NOTIFICATION_CONFIG.receiptBatchSize
    });

    if (logs.length === 0) return 0;

    const ticketById = new Map<string, string>();
    for (const log of logs) {
      if (log.providerTicketId) ticketById.set(log.providerTicketId, log.id);
    }
    const ticketIds = Array.from(ticketById.keys());
    if (ticketIds.length === 0) return 0;

    // fetchReceipts returns one `{ ticketId } & DeliveryResult` per input id;
    // the Expo receipt status is already normalized to DELIVERED / FAILED.
    // Index by ticket id for O(1) lookup against the pending logs.
    const receipts = await fetchReceipts(ticketIds);
    const receiptByTicket = new Map<string, DeliveryResult>();
    for (const r of receipts) receiptByTicket.set(r.ticketId, r);

    let processed = 0;
    for (const [ticketId, logId] of ticketById) {
      const receipt = receiptByTicket.get(ticketId);
      if (!receipt) continue; // Expo hasn't issued a receipt yet — try next tick.

      const delivered = receipt.status === NotificationStatus.DELIVERED;
      await prisma.notificationLog.update({
        where: { id: logId },
        data: delivered
          ? {
              status: NotificationStatus.DELIVERED,
              deliveredAt: new Date(),
              providerReceipt: receipt as unknown as Prisma.InputJsonValue,
              updatedAt: new Date()
            }
          : {
              status: NotificationStatus.FAILED,
              errorMessage: receipt.errorMessage ?? 'receipt_error',
              providerReceipt: receipt as unknown as Prisma.InputJsonValue,
              updatedAt: new Date()
            }
      }).catch((err: unknown) =>
        console.warn('[sender] receipt log update failed', logId, err)
      );
      processed++;
    }

    return processed;
  } catch (err: unknown) {
    console.warn('[sender] processReceipts failed', err);
    return 0;
  }
}
