/**
 * Raw-MongoDB persistence for AI usage (no Prisma model — same raw-command
 * approach as xp_daily / question_of_the_day).
 *
 *   ai_usage_daily   _id = <yyyy-MM-dd>|<feature>|<model>   counters, TTL 400 days
 *   ai_usage_hourly  _id = <yyyy-MM-ddTHH>|<feature>        cost/requests, TTL 8 days
 *
 * Pending in-memory deltas are $inc-upserted every 30s, so a container
 * restart loses at most one flush interval, and several instances add up.
 */
import prisma from '@/config/db/prisma';
import logger from '@/utils/chalkLogger';
import {
  aggregator, onUsageRecorded, addCounters, emptyCounters, RETENTION_DAYS,
  type DailyRow, type HourlyRow, type UsageCounters,
} from './usageRecorder';

export const AI_USAGE_COLLECTIONS = { daily: 'ai_usage_daily', hourly: 'ai_usage_hourly' } as const;
const FLUSH_MS = 30_000;
const COUNTER_KEYS: Array<keyof UsageCounters> = ['requests', 'failed', 'estimated', 'promptTokens', 'cachedPromptTokens', 'completionTokens', 'costUsd', 'latencyMs'];

type RunCommand = (cmd: Record<string, unknown>) => Promise<unknown>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const defaultRun: RunCommand = (cmd) => (prisma as any).$runCommandRaw(cmd);
let runCommand: RunCommand = defaultRun;
let indexesEnsured = false;
let timer: NodeJS.Timeout | null = null;

/** Test hook. */
export function __setAiUsageRunCommandForTests(fn: RunCommand | null): void {
  runCommand = fn ?? defaultRun;
  indexesEnsured = false;
}

async function ensureIndexes(): Promise<void> {
  if (indexesEnsured) return;
  indexesEnsured = true;
  await Promise.all(Object.values(AI_USAGE_COLLECTIONS).map((c) =>
    runCommand({ createIndexes: c, indexes: [{ key: { expiresAt: 1 }, name: 'expiresAt_ttl', expireAfterSeconds: 0 }] })
      .catch((err) => logger.warn('AiUsage', `Index ensure failed for ${c}: ${err instanceof Error ? err.message : String(err)}`)),
  ));
}

/** Persist pending deltas. Returns rows written. Never throws. */
export async function flushAiUsage(): Promise<number> {
  const batch = aggregator.drain();
  if (!batch.daily.length && !batch.hourly.length) return 0;
  try {
    await ensureIndexes();
    if (batch.daily.length) {
      await runCommand({
        update: AI_USAGE_COLLECTIONS.daily,
        updates: batch.daily.map((r) => ({
          q: { _id: `${r.day}|${r.feature}|${r.model}` },
          u: {
            $inc: Object.fromEntries(COUNTER_KEYS.map((k) => [k, r[k]])),
            $set: { day: r.day, feature: r.feature, model: r.model, expiresAt: { $date: new Date(Date.parse(r.day) + (RETENTION_DAYS + 1) * 86_400_000).toISOString() } },
          },
          upsert: true,
        })),
      });
    }
    if (batch.hourly.length) {
      await runCommand({
        update: AI_USAGE_COLLECTIONS.hourly,
        updates: batch.hourly.map((r) => ({
          q: { _id: `${r.hour}|${r.feature}` },
          u: {
            $inc: { costUsd: r.costUsd, requests: r.requests },
            $set: { hour: r.hour, feature: r.feature, expiresAt: { $date: new Date(Date.parse(`${r.hour}:00:00Z`) + 8 * 86_400_000).toISOString() } },
          },
          upsert: true,
        })),
      });
    }
    return batch.daily.length + batch.hourly.length;
  } catch (err) {
    aggregator.restore(batch);
    logger.warn('AiUsage', `Flush failed (kept in memory): ${err instanceof Error ? err.message : String(err)}`);
    return 0;
  }
}

/** Start the periodic flush lazily on the first recorded call. */
onUsageRecorded(() => {
  if (timer || process.env.VITEST) return;
  timer = setInterval(() => { void flushAiUsage(); }, FLUSH_MS);
  timer.unref?.();
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function firstBatch(res: any): any[] {
  return res?.cursor?.firstBatch ?? [];
}

function mergeDaily(rows: DailyRow[]): DailyRow[] {
  const m = new Map<string, DailyRow>();
  for (const r of rows) {
    const k = `${r.day}|${r.feature}|${r.model}`;
    const prev = m.get(k) ?? { day: r.day, feature: r.feature, model: r.model, ...emptyCounters() };
    m.set(k, { day: r.day, feature: r.feature, model: r.model, ...addCounters(prev, r) });
  }
  return [...m.values()];
}

/**
 * Daily rows for [fromDay, toDay] (inclusive, yyyy-MM-dd): persisted rows
 * plus this process's unflushed deltas. Falls back to this process's
 * in-memory view when Mongo is unreachable.
 */
export async function loadDailyRows(fromDay: string, toDay: string): Promise<DailyRow[]> {
  const pending = [...aggregator.pending.values()].filter((r) => r.day >= fromDay && r.day <= toDay);
  try {
    const res = await runCommand({ find: AI_USAGE_COLLECTIONS.daily, filter: { day: { $gte: fromDay, $lte: toDay } }, projection: { expiresAt: 0 }, limit: 60000, batchSize: 60000 });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const stored: DailyRow[] = firstBatch(res).map((d: any) => ({
      day: d.day, feature: d.feature, model: d.model,
      ...Object.fromEntries(COUNTER_KEYS.map((k) => [k, Number(d[k]) || 0])),
    } as DailyRow));
    return mergeDaily([...stored, ...pending]);
  } catch {
    return [...aggregator.local.values()].filter((r) => r.day >= fromDay && r.day <= toDay);
  }
}

/** Hourly rows for [fromHour, toHour] (yyyy-MM-ddTHH, inclusive). */
export async function loadHourlyRows(fromHour: string, toHour: string): Promise<HourlyRow[]> {
  const pending = [...aggregator.pendingHourly.values()].filter((r) => r.hour >= fromHour && r.hour <= toHour);
  try {
    const res = await runCommand({ find: AI_USAGE_COLLECTIONS.hourly, filter: { hour: { $gte: fromHour, $lte: toHour } }, projection: { expiresAt: 0 }, limit: 50000, batchSize: 50000 });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const stored: HourlyRow[] = firstBatch(res).map((d: any) => ({ hour: d.hour, feature: d.feature, costUsd: Number(d.costUsd) || 0, requests: Number(d.requests) || 0 }));
    const m = new Map<string, HourlyRow>();
    for (const r of [...stored, ...pending]) {
      const k = `${r.hour}|${r.feature}`;
      const p = m.get(k) ?? { hour: r.hour, feature: r.feature, costUsd: 0, requests: 0 };
      m.set(k, { hour: r.hour, feature: r.feature, costUsd: p.costUsd + r.costUsd, requests: p.requests + r.requests });
    }
    return [...m.values()];
  } catch {
    return [...aggregator.localHourly.values()].filter((r) => r.hour >= fromHour && r.hour <= toHour);
  }
}
