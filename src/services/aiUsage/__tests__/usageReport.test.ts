import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('@/services/telegramBot', () => ({
  sendTelegramMessage: vi.fn(async () => ({ sent: true })),
  escapeHtml: (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
}));
vi.mock('@/services/monitoring/alerts', () => ({ sendAlert: vi.fn() }));

import { summarize, formatSummary, topChanges, detectSpikes, handleAiCommand, buildDailyAiUsageText, aiUsageDigestLine, checkAiUsageSpikes, periodRange, aiUsageSectionLines, buildAiUsageReportText } from '../usageReport';
import { __setAiUsageRunCommandForTests, flushAiUsage, AI_USAGE_COLLECTIONS } from '../usageStore';
import { aggregator, emptyCounters, recordAiUsage, RETENTION_DAYS, type DailyRow } from '../usageRecorder';
import { sendAlert } from '@/services/monitoring/alerts';

const row = (day: string, feature: string, costUsd: number, extra: Partial<DailyRow> = {}): DailyRow => ({
  day, feature, model: 'deepseek-flash', ...emptyCounters(), requests: 10, promptTokens: 1000, completionTokens: 100, costUsd, ...extra,
});

/** Tiny in-memory Mongo for update/find/createIndexes. */
function fakeMongo() {
  const cols: Record<string, Map<string, Record<string, unknown>>> = {};
  const col = (n: string) => (cols[n] ??= new Map());
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const run = async (cmd: any) => {
    if (cmd.createIndexes) return {};
    if (cmd.update) {
      for (const u of cmd.updates) {
        const c = col(cmd.update);
        const doc: Record<string, unknown> = c.get(u.q._id) ?? { _id: u.q._id };
        for (const [k, v] of Object.entries(u.u.$inc)) doc[k] = ((doc[k] as number) ?? 0) + (v as number);
        Object.assign(doc, u.u.$set);
        c.set(u.q._id, doc);
      }
      return { ok: 1 };
    }
    if (cmd.find) {
      const [field, range] = Object.entries(cmd.filter)[0] as [string, { $gte: string; $lte: string }];
      return { cursor: { firstBatch: [...col(cmd.find).values()].filter((d) => (d[field] as string) >= range.$gte && (d[field] as string) <= range.$lte) } };
    }
    throw new Error('unexpected');
  };
  return { run, cols };
}

describe('report formatting', () => {
  it('sorts features by cost with % share and shows changes', () => {
    const s = summarize([row('2026-12-29', 'qotd', 0.3), row('2026-12-29', 'ai_teacher', 0.6), row('2026-12-29', 'ai_teacher', 0.1, { model: 'gpt-4o-mini' })], '2026-12-29', 1);
    expect(s.features.map((f) => f.feature)).toEqual(['ai_teacher', 'qotd']);
    expect(s.features[0].models).toEqual(['deepseek-flash', 'gpt-4o-mini']);
    const prior = Array.from({ length: 7 }, (_, i) => row(`2026-12-2${i}`, 'qotd', 0.1));
    const changes = topChanges(s, prior);
    expect(changes[0]).toMatchObject({ feature: 'ai_teacher', avgUsd: 0 });
    expect(changes[1].feature).toBe('qotd');
    expect(changes[1].avgUsd).toBeCloseTo(0.1);
    const text = formatSummary(s, { title: 'AI usage — yesterday', changes });
    expect(text).toContain('Requests: 30');
    expect(text).toContain('<code>ai_teacher</code> $0.70 · 70% · 20');
    expect(text).toContain('<code>qotd</code> $0.30 · 30% · 10');
    expect(text).toContain('(new)');
    expect(text).toContain('(+200%)');
  });
  it('handles an empty day', () => {
    expect(formatSummary(summarize([], 'x', 1), { title: 't' })).toContain('No AI calls recorded.');
  });
});

describe('spike detection', () => {
  it('flags > 5× the 7-day hourly avg and > $0.50', () => {
    const history = [{ hour: '2026-12-28T10', feature: 'qotd', costUsd: 16.8, requests: 1 }]; // 0.10/h avg
    const spikes = detectSpikes([
      { hour: '2026-12-30T10', feature: 'qotd', costUsd: 0.6, requests: 1 },
      { hour: '2026-12-30T10', feature: 'tiny', costUsd: 0.4, requests: 1 },
    ], history);
    expect(spikes.map((s) => s.feature)).toEqual(['qotd']);
    expect(detectSpikes([{ hour: 'h', feature: 'qotd', costUsd: 0.45, requests: 1 }], history)).toEqual([]);
    expect(detectSpikes([{ hour: 'h', feature: 'qotd', costUsd: 0.51, requests: 1 }], history)).toHaveLength(1);
  });
});

describe('store + /ai command', () => {
  let mongo: ReturnType<typeof fakeMongo>;
  beforeEach(() => {
    mongo = fakeMongo();
    __setAiUsageRunCommandForTests(mongo.run);
    aggregator.drain();
  });

  const now = Date.parse('2026-12-30T12:00:00Z');
  const usage = { promptTokens: 1_000_000, cachedPromptTokens: 0, completionTokens: 0, estimated: false };

  it('flushes deltas with $inc so restarts and instances add up', async () => {
    recordAiUsage({ feature: 'qotd', model: 'deepseek-flash', usage, ok: true, latencyMs: 1, at: now });
    await flushAiUsage();
    recordAiUsage({ feature: 'qotd', model: 'deepseek-flash', usage, ok: true, latencyMs: 1, at: now });
    await flushAiUsage();
    const doc = mongo.cols[AI_USAGE_COLLECTIONS.daily].get('2026-12-30|qotd|deepseek-flash')!;
    expect(doc.requests).toBe(2);
    expect(doc.costUsd).toBeCloseTo(0.3);
    expect(mongo.cols[AI_USAGE_COLLECTIONS.hourly].get('2026-12-30T12|qotd')!.requests).toBe(2);
  });

  it('keeps deltas in memory when the flush fails', async () => {
    __setAiUsageRunCommandForTests(async () => { throw new Error('down'); });
    recordAiUsage({ feature: 'qotd', model: 'deepseek-flash', usage, ok: true, latencyMs: 1, at: now });
    expect(await flushAiUsage()).toBe(0);
    expect(aggregator.pending.size).toBe(1);
  });

  it('/ai shows today, /ai 7d shows the range, yesterday report and digest line', async () => {
    recordAiUsage({ feature: 'ai_teacher', model: 'deepseek-flash', usage, ok: true, latencyMs: 1, at: now });
    recordAiUsage({ feature: 'qotd', model: 'deepseek-flash', usage, ok: true, latencyMs: 1, at: now - 86_400_000 });
    recordAiUsage({ feature: 'qotd', model: 'deepseek-flash', usage, ok: true, latencyMs: 1, at: now - 3 * 86_400_000 });

    const today = await handleAiCommand(undefined, now);
    expect(today).toContain('AI usage — today');
    expect(today).toContain('<code>ai_teacher</code> $0.15 · 100%');
    expect(today).not.toContain('qotd');

    const week = await handleAiCommand('7d', now);
    expect(week).toContain('last 7 days');
    expect(week).toContain('Requests: 3');
    expect(week).toContain('<code>qotd</code> $0.30 · 67%');

    const daily = await buildDailyAiUsageText(now);
    expect(daily).toContain('2026-12-29');
    expect(daily).toContain('<code>qotd</code> $0.15 · 100%');
    expect(daily).toContain('Biggest changes vs 7-day avg');

    expect(await aiUsageDigestLine(now)).toContain('top: ai_teacher $0.15');
  });

  it('spike check alerts once per spiking feature', async () => {
    const big = { promptTokens: 5_000_000, cachedPromptTokens: 0, completionTokens: 0, estimated: false }; // $0.75
    recordAiUsage({ feature: 'kito_screen', model: 'deepseek-flash', usage: big, ok: true, latencyMs: 1, at: now - 30 * 60_000 });
    const spikes = await checkAiUsageSpikes(now);
    expect(spikes.map((s) => s.feature)).toEqual(['kito_screen']);
    expect(sendAlert).toHaveBeenCalledTimes(1);
  });
});

describe('weekly / monthly / yearly sections', () => {
  let mongo: ReturnType<typeof fakeMongo>;
  beforeEach(() => {
    mongo = fakeMongo();
    __setAiUsageRunCommandForTests(mongo.run);
    aggregator.drain();
  });
  const usage = { promptTokens: 1_000_000, cachedPromptTokens: 500_000, completionTokens: 0, estimated: false }; // $0.0765
  const at = (iso: string) => Date.parse(iso);

  it('computes complete UTC periods', () => {
    const now = at('2027-01-01T08:00:00Z');
    expect(periodRange('weekly', now)).toMatchObject({ from: '2026-12-25', to: '2026-12-31', prevFrom: '2026-12-18', prevTo: '2026-12-24', days: 7 });
    expect(periodRange('monthly', now)).toMatchObject({ from: '2026-12-01', to: '2026-12-31', prevFrom: '2026-11-01', prevTo: '2026-11-30', days: 31, prevDays: 30 });
    expect(periodRange('yearly', now)).toMatchObject({ from: '2026-01-01', to: '2026-12-31', prevFrom: '2025-01-01', prevTo: '2025-12-31', days: 365 });
  });

  it('monthly section compares with the month before', async () => {
    recordAiUsage({ feature: 'ai_teacher', model: 'deepseek-flash', usage, ok: true, latencyMs: 1, at: at('2026-12-10T10:00:00Z') });
    recordAiUsage({ feature: 'ai_teacher', model: 'deepseek-flash', usage, ok: true, latencyMs: 1, at: at('2026-12-11T10:00:00Z') });
    recordAiUsage({ feature: 'qotd', model: 'deepseek-flash', usage, ok: true, latencyMs: 1, at: at('2026-12-12T10:00:00Z') });
    recordAiUsage({ feature: 'ai_teacher', model: 'deepseek-flash', usage, ok: true, latencyMs: 1, at: at('2026-11-12T10:00:00Z') });
    const text = (await aiUsageSectionLines('monthly', at('2027-01-01T08:00:00Z'))).join('\n');
    expect(text).toContain('Requests: 3');
    expect(text).toContain('3.00M in (1.50M cached)');
    expect(text).toContain('vs 2026-11: cost $0.08 (+200%), requests 1 (+200%)');
    expect(text).toContain('<code>ai_teacher</code> $0.15 · 67% (+100%)');
    expect(text).toContain('<code>qotd</code> $0.08 · 33% (new)');
  });

  it('yearly section works across 400-day retention and omits the comparison without prior data', async () => {
    recordAiUsage({ feature: 'qotd', model: 'deepseek-flash', usage, ok: true, latencyMs: 1, at: at('2026-02-01T10:00:00Z') });
    const text = (await aiUsageSectionLines('yearly', at('2027-01-01T08:00:00Z'))).join('\n');
    expect(text).toContain('Requests: 1');
    expect(text).not.toContain('vs 2025');
    expect(RETENTION_DAYS).toBe(400);
    const doc = mongo.cols[AI_USAGE_COLLECTIONS.daily].get('2026-02-01|qotd|deepseek-flash')!;
    expect(Date.parse((doc.expiresAt as { $date: string }).$date) - Date.parse('2026-02-01')).toBe(401 * 86_400_000);
  });

  it('/ai month and /ai year and /ai 90d', async () => {
    recordAiUsage({ feature: 'qotd', model: 'deepseek-flash', usage, ok: true, latencyMs: 1, at: at('2026-12-02T10:00:00Z') });
    const now = at('2027-01-01T08:00:00Z');
    expect(await handleAiCommand('month', now)).toContain('AI usage — last month');
    expect(await handleAiCommand('year', now)).toContain('AI usage — last year');
    expect(await handleAiCommand('90d', now)).toContain('last 90 days');
    expect(await handleAiCommand('999d', now)).toContain('last 400 days');
    expect(await buildAiUsageReportText('bogus', now)).toBeNull();
  });
});
