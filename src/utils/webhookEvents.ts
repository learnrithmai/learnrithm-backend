/**
 * WebhookEvent durability + idempotency primitives.
 *
 * Backs:
 *   - B-4 (durable RevenueCat webhook): enqueue BEFORE responding 200, then mark
 *     processed after the async handler runs; capture failures to Sentry.
 *   - B-5 (Polar referral idempotency): guard the non-idempotent payout path so
 *     a retried event can't double-pay.
 *
 * Uses the existing `WebhookEvent` model (no schema change). `rawPayload` is a
 * Prisma composite type whose generated CREATE input is deeply strict; we store
 * arbitrary provider payloads by treating the field as plain JSON (MongoDB is
 * schemaless and Prisma does not field-validate composite types at write time).
 */

import prisma from '@/config/db/prisma';
import log from '@/utils/chalkLogger';
import { Prisma } from '@prisma/client';

/** Build a rawPayload envelope. Cast to Prisma's composite create-input via `any`
 *  because the field is plain JSON at the Mongo level (the strict generated type
 *  models Polar/Paystack shapes only). */
function buildRawPayload(eventType: string, payload: unknown): any {
  return { event: eventType, data: payload ?? {} };
}

/** Idempotently record that a webhook event was received. Returns the stored row
 *  plus whether it had already been processed, so the caller can skip re-work. */
export async function enqueueWebhookEvent(
  eventId: string,
  eventType: string,
  payload: unknown,
): Promise<{ event: { eventId: string; processed: boolean }; alreadyProcessed: boolean }> {
  const rawPayload = buildRawPayload(eventType, payload);

  // upsert: create on first sight, no-op if already seen.
  const event = await prisma.webhookEvent.upsert({
    where: { eventId },
    update: {},
    create: {
      eventId,
      eventType,
      processed: false,
      errorCount: 0n,
      createdAt: new Date(),
      rawPayload,
    },
    select: { eventId: true, processed: true },
  });

  return { event, alreadyProcessed: event.processed };
}

/** Mark a webhook event as processed (success or failure). */
export async function markWebhookEventProcessed(
  eventId: string,
  ok: boolean,
  errorMessage?: string,
): Promise<void> {
  try {
    if (ok) {
      await prisma.webhookEvent.update({
        where: { eventId },
        data: { processed: true, processedAt: new Date(), lastError: null },
      });
    } else {
      await prisma.webhookEvent.update({
        where: { eventId },
        data: {
          processed: false,
          errorCount: { increment: 1 },
          lastError: errorMessage ? errorMessage.slice(0, 2000) : null,
        },
      });
    }
  } catch (err) {
    // Never let bookkeeping mask the real error.
    log.error(
      `[WebhookEvent] failed to update status for ${eventId}:`,
      err instanceof Error ? err.message : String(err),
    );
  }
}

/** Convenience: has this eventId already been fully processed? */
export async function isWebhookEventProcessed(eventId: string): Promise<boolean> {
  const row = await prisma.webhookEvent.findUnique({
    where: { eventId },
    select: { processed: true },
  });
  return row?.processed === true;
}

/** Atomically claim an event id via the unique constraint.
 *  Returns true if THIS caller created the row (and so owns the side effect),
 *  false if a row for that eventId already existed. Unlike the read-then-write
 *  `isWebhookEventProcessed` + `markWebhookEventProcessed` pair, this is race-free
 *  under concurrency — the DB unique constraint is the arbiter. Ideal for guarding
 *  non-idempotent side effects like referral payouts (B-5). */
export async function claimWebhookEvent(
  eventId: string,
  eventType: string,
  payload?: unknown,
): Promise<boolean> {
  const rawPayload = buildRawPayload(eventType, payload);
  try {
    await prisma.webhookEvent.create({
      data: {
        eventId,
        eventType,
        processed: false,
        errorCount: 0n,
        createdAt: new Date(),
        rawPayload,
      },
    });
    return true;
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      // eventId already exists — another call (or a retry) already owns it.
      return false;
    }
    throw err;
  }
}
