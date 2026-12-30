/**
 * Telegram reporting for AI usage:
 *   - daily breakdown of yesterday (UTC), sent 08:07 Africa/Lagos
 *   - /ai [today|7d|Nd] command
 *   - one line for the end-of-day digest
 *   - hourly spike alert (feature cost last hour > 5× its 7-day hourly avg and > $0.50)
 */
import cron from 'node-cron';
import { sendTelegramMessage, escapeHtml } from '@/services/telegramBot';
import { sendAlert } from '@/services/monitoring/alerts';
import { addCounters, emptyCounters, RETENTION_DAYS, utcDay, utcHour, type DailyRow, type HourlyRow, type UsageCounters } from './usageRecorder';
import { loadDailyRows, loadHourlyRows, flushAiUsage } from './usageStore';

const DAY = 86_400_000;
export const SPIKE_MULTIPLIER = 5;
export const SPIKE_MIN_USD = 0.5;

export interface FeatureSummary extends UsageCounters { feature: string; models: string[] }
export interface UsageSummary { label: string; days: number; total: UsageCounters; features: FeatureSummary[] }

export function summarize(rows: DailyRow[], label: string, days: number): UsageSummary {
  const byFeature = new Map<string, FeatureSummary>();
  let total = emptyCounters();
  for (const r of rows) {
    total = addCounters(total, r);
    const prev = byFeature.get(r.feature) ?? { feature: r.feature, models: [], ...emptyCounters() };
    const models = prev.models.includes(r.model) ? prev.models : [...prev.models, r.model];
    byFeature.set(r.feature, { feature: r.feature, models, ...addCounters(prev, r) });
  }
  const features = [...byFeature.values()].sort((a, b) => b.costUsd - a.costUsd || b.requests - a.requests);
  return { label, days, total, features };
}

export function fmtUsd(v: number): string {
  if (v === 0) return '$0';
  if (v < 0.01) return `$${v.toFixed(4)}`;
  return `$${v.toFixed(2)}`;
}

export function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

export interface Change { feature: string; costUsd: number; avgUsd: number; deltaUsd: number }

/** Top N features by absolute change of `day` cost vs the 7-day daily average before it. */
export function topChanges(day: UsageSummary, prior7: DailyRow[], n = 3): Change[] {
  const avg = new Map<string, number>();
  for (const r of prior7) avg.set(r.feature, (avg.get(r.feature) ?? 0) + r.costUsd / 7);
  const names = new Set([...avg.keys(), ...day.features.map((f) => f.feature)]);
  const cost = new Map(day.features.map((f) => [f.feature, f.costUsd]));
  return [...names]
    .map((feature) => {
      const c = cost.get(feature) ?? 0;
      const a = avg.get(feature) ?? 0;
      return { feature, costUsd: c, avgUsd: a, deltaUsd: c - a };
    })
    .filter((c) => Math.abs(c.deltaUsd) >= 0.0001)
    .sort((x, y) => Math.abs(y.deltaUsd) - Math.abs(x.deltaUsd))
    .slice(0, n);
}

export function formatSummary(s: UsageSummary, opts: { title: string; changes?: Change[]; maxRows?: number } ): string {
  const t = s.total;
  const lines: string[] = [];
  lines.push(`<b>${escapeHtml(opts.title)}</b>`);
  lines.push(escapeHtml(s.label));
  lines.push('');
  if (t.requests === 0) {
    lines.push('No AI calls recorded.');
    return lines.join('\n');
  }
  const cachePct = t.promptTokens ? Math.round((t.cachedPromptTokens / t.promptTokens) * 100) : 0;
  lines.push(`Requests: ${t.requests.toLocaleString('en-US')}${t.failed ? ` (${t.failed} failed)` : ''}`);
  lines.push(`Tokens: ${fmtTokens(t.promptTokens)} in (${fmtTokens(t.cachedPromptTokens)} cached, ${cachePct}%) / ${fmtTokens(t.completionTokens)} out`);
  lines.push(`Est. cost: ${fmtUsd(t.costUsd)}${s.days > 1 ? ` (${fmtUsd(t.costUsd / s.days)}/day)` : ''}`);
  if (t.estimated) lines.push(`<i>${t.estimated} calls had no usage from the provider — tokens estimated from text length</i>`);
  lines.push('');
  lines.push('<b>By feature</b> (cost · share · requests · tokens in/out)');
  const max = opts.maxRows ?? 15;
  const shown = s.features.slice(0, max);
  for (const f of shown) {
    const share = t.costUsd > 0 ? Math.round((f.costUsd / t.costUsd) * 100) : 0;
    lines.push(`<code>${escapeHtml(f.feature)}</code> ${fmtUsd(f.costUsd)} · ${share}% · ${f.requests} · ${fmtTokens(f.promptTokens)}/${fmtTokens(f.completionTokens)}`);
  }
  if (s.features.length > max) {
    const rest = s.features.slice(max).reduce((a, f) => a + f.costUsd, 0);
    lines.push(`…${s.features.length - max} more: ${fmtUsd(rest)}`);
  }
  if (opts.changes && opts.changes.length) {
    lines.push('');
    lines.push('<b>Biggest changes vs 7-day avg</b>');
    for (const c of opts.changes) {
      const sign = c.deltaUsd >= 0 ? '+' : '−';
      const pct = c.avgUsd > 0 ? ` (${sign}${Math.round(Math.abs(c.deltaUsd / c.avgUsd) * 100)}%)` : ' (new)';
      lines.push(`<code>${escapeHtml(c.feature)}</code> ${fmtUsd(c.costUsd)} vs ${fmtUsd(c.avgUsd)}${pct}`);
    }
  }
  return lines.join('\n');
}

// ────────────────────────────────────────────────────────────────
// Daily report
// ────────────────────────────────────────────────────────────────

export async function buildDailyAiUsageText(now = Date.now()): Promise<string> {
  await flushAiUsage();
  const yesterday = utcDay(now - DAY);
  const [rows, prior] = await Promise.all([
    loadDailyRows(yesterday, yesterday),
    loadDailyRows(utcDay(now - 8 * DAY), utcDay(now - 2 * DAY)),
  ]);
  const s = summarize(rows, `${yesterday} (UTC day)`, 1);
  return formatSummary(s, { title: 'AI usage — yesterday', changes: topChanges(s, prior) });
}

/** Sent like the founder digest (not through the muteable alert channel). */
export async function sendDailyAiUsageReport(): Promise<{ sent: boolean }> {
  try {
    const text = await buildDailyAiUsageText();
    const res = await sendTelegramMessage(text.slice(0, 4000));
    return { sent: res.sent };
  } catch (err) {
    console.warn('[AI Usage] Daily report failed:', err instanceof Error ? err.message : err);
    return { sent: false };
  }
}

// ────────────────────────────────────────────────────────────────
// /ai command
// ────────────────────────────────────────────────────────────────

export async function handleAiCommand(arg: string | undefined, now = Date.now()): Promise<string> {
  const a = (arg ?? '').trim().toLowerCase();
  if (a === 'yesterday') return buildDailyAiUsageText(now);
  if (a === 'week' || a === 'weekly') return buildPeriodAiUsageText('weekly', now);
  if (a === 'month' || a === 'monthly') return buildPeriodAiUsageText('monthly', now);
  if (a === 'year' || a === 'yearly') return buildPeriodAiUsageText('yearly', now);
  const m = a.match(/^(\d{1,3})d?$/);
  await flushAiUsage();
  if (m && Number(m[1]) > 0) {
    const days = Math.min(Number(m[1]), RETENTION_DAYS);
    const from = utcDay(now - (days - 1) * DAY);
    const to = utcDay(now);
    const s = summarize(await loadDailyRows(from, to), `${from} → ${to} (UTC, incl. today so far)`, days);
    return formatSummary(s, { title: `AI usage — last ${days} days` });
  }
  const today = utcDay(now);
  const s = summarize(await loadDailyRows(today, today), `${today} so far (UTC)`, 1);
  return formatSummary(s, { title: 'AI usage — today' });
}

// ────────────────────────────────────────────────────────────────
// Weekly / monthly / yearly (complete UTC periods)
// ────────────────────────────────────────────────────────────────

export type ReportPeriod = 'weekly' | 'monthly' | 'yearly';
export interface PeriodRange { from: string; to: string; prevFrom: string; prevTo: string; days: number; prevDays: number; label: string; prevLabel: string }

const isoDay = (y: number, m: number, d: number) => new Date(Date.UTC(y, m, d)).toISOString().slice(0, 10);
const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / DAY) + 1;

/** The period just ended: last 7 complete days, previous calendar month, previous calendar year. */
export function periodRange(period: ReportPeriod, now = Date.now()): PeriodRange {
  const d = new Date(now);
  const y = d.getUTCFullYear();
  const mo = d.getUTCMonth();
  let from: string, to: string, prevFrom: string, prevTo: string, label: string, prevLabel: string;
  if (period === 'weekly') {
    to = utcDay(now - DAY); from = utcDay(now - 7 * DAY);
    prevTo = utcDay(now - 8 * DAY); prevFrom = utcDay(now - 14 * DAY);
    label = `${from} → ${to}`; prevLabel = 'week before';
  } else if (period === 'monthly') {
    from = isoDay(y, mo - 1, 1); to = isoDay(y, mo, 0);
    prevFrom = isoDay(y, mo - 2, 1); prevTo = isoDay(y, mo - 1, 0);
    label = from.slice(0, 7); prevLabel = prevFrom.slice(0, 7);
  } else {
    from = isoDay(y - 1, 0, 1); to = isoDay(y - 1, 11, 31);
    prevFrom = isoDay(y - 2, 0, 1); prevTo = isoDay(y - 2, 11, 31);
    label = String(y - 1); prevLabel = String(y - 2);
  }
  return { from, to, prevFrom, prevTo, days: daysBetween(from, to), prevDays: daysBetween(prevFrom, prevTo), label, prevLabel };
}

function pctChange(cur: number, prev: number): string {
  if (prev <= 0) return cur > 0 ? 'new' : 'flat';
  const p = Math.round(((cur - prev) / prev) * 100);
  return `${p >= 0 ? '+' : '−'}${Math.abs(p)}%`;
}

/** Lines for the digest's AI usage section (same period as the report). */
export async function aiUsageSectionLines(period: ReportPeriod, now = Date.now(), maxRows = 5): Promise<string[]> {
  await flushAiUsage();
  const r = periodRange(period, now);
  const [rows, prevRows] = await Promise.all([loadDailyRows(r.from, r.to), loadDailyRows(r.prevFrom, r.prevTo)]);
  const s = summarize(rows, r.label, r.days);
  const p = summarize(prevRows, r.prevLabel, r.prevDays);
  const t = s.total;
  const lines = ['<b>AI usage</b> (UTC days)'];
  if (!t.requests) {
    lines.push('No AI calls recorded.');
    return lines;
  }
  lines.push(`Requests: ${t.requests.toLocaleString('en-US')}${t.failed ? ` (${t.failed} failed)` : ''}`);
  lines.push(`Tokens: ${fmtTokens(t.promptTokens)} in (${fmtTokens(t.cachedPromptTokens)} cached) / ${fmtTokens(t.completionTokens)} out`);
  lines.push(`Est. cost: ${fmtUsd(t.costUsd)} (${fmtUsd(t.costUsd / s.days)}/day)`);
  if (p.total.requests) {
    lines.push(`vs ${escapeHtml(r.prevLabel)}: cost ${fmtUsd(p.total.costUsd)} (${pctChange(t.costUsd, p.total.costUsd)}), requests ${p.total.requests.toLocaleString('en-US')} (${pctChange(t.requests, p.total.requests)})`);
  }
  const prevByFeature = new Map(p.features.map((f) => [f.feature, f.costUsd]));
  for (const f of s.features.slice(0, maxRows)) {
    const share = t.costUsd > 0 ? Math.round((f.costUsd / t.costUsd) * 100) : 0;
    const prev = prevByFeature.get(f.feature);
    const change = p.total.requests ? ` (${pctChange(f.costUsd, prev ?? 0)})` : '';
    lines.push(`<code>${escapeHtml(f.feature)}</code> ${fmtUsd(f.costUsd)} · ${share}%${change}`);
  }
  if (s.features.length > maxRows) lines.push(`…${s.features.length - maxRows} more features`);
  return lines;
}

export async function buildPeriodAiUsageText(period: ReportPeriod, now = Date.now()): Promise<string> {
  const r = periodRange(period, now);
  const title = { weekly: 'AI usage — last week', monthly: 'AI usage — last month', yearly: 'AI usage — last year' }[period];
  const lines = await aiUsageSectionLines(period, now, 15);
  return [`<b>${title}</b>`, `${r.label} (${r.from} → ${r.to})`, '', ...lines.slice(1)].join('\n');
}

/** Build (and optionally send) a report on demand — used by the monitor test endpoint. */
export async function buildAiUsageReportText(period: string, now = Date.now()): Promise<string | null> {
  switch (period) {
    case 'today': return handleAiCommand(undefined, now);
    case 'daily': return buildDailyAiUsageText(now);
    case 'weekly': case 'monthly': case 'yearly': return buildPeriodAiUsageText(period, now);
    default: return null;
  }
}

/** One line for the end-of-day digest. */
export async function aiUsageDigestLine(now = Date.now()): Promise<string> {
  const today = utcDay(now);
  const s = summarize(await loadDailyRows(today, today), today, 1);
  if (!s.total.requests) return 'AI usage today: no calls recorded';
  const top = s.features[0];
  return `AI usage today (UTC): ${s.total.requests.toLocaleString('en-US')} calls, ${fmtTokens(s.total.promptTokens + s.total.completionTokens)} tokens, ${fmtUsd(s.total.costUsd)} — top: ${escapeHtml(top.feature)} ${fmtUsd(top.costUsd)}`;
}

// ────────────────────────────────────────────────────────────────
// Spike alert
// ────────────────────────────────────────────────────────────────

export interface Spike { feature: string; lastHourUsd: number; avgHourlyUsd: number }

/** `lastHour` = the hour being judged; `history` = the 7 days of hours before it. */
export function detectSpikes(lastHour: HourlyRow[], history: HourlyRow[]): Spike[] {
  const hist = new Map<string, number>();
  for (const r of history) hist.set(r.feature, (hist.get(r.feature) ?? 0) + r.costUsd);
  return lastHour
    .map((r) => ({ feature: r.feature, lastHourUsd: r.costUsd, avgHourlyUsd: (hist.get(r.feature) ?? 0) / (7 * 24) }))
    .filter((s) => s.lastHourUsd > SPIKE_MIN_USD && s.lastHourUsd > SPIKE_MULTIPLIER * s.avgHourlyUsd)
    .sort((a, b) => b.lastHourUsd - a.lastHourUsd);
}

export async function checkAiUsageSpikes(now = Date.now()): Promise<Spike[]> {
  await flushAiUsage();
  const lastHour = utcHour(now - 3_600_000);
  const rows = await loadHourlyRows(utcHour(now - 3_600_000 * (7 * 24 + 1)), lastHour);
  const spikes = detectSpikes(rows.filter((r) => r.hour === lastHour), rows.filter((r) => r.hour < lastHour));
  for (const s of spikes) {
    sendAlert(`<b>AI cost spike</b>\n<code>${escapeHtml(s.feature)}</code> spent ${fmtUsd(s.lastHourUsd)} in the last hour (${lastHour}:00 UTC) vs ${fmtUsd(s.avgHourlyUsd)}/h 7-day avg.\nCheck /ai for details.`);
  }
  return spikes;
}

export function initAiUsageReports(): void {
  cron.schedule('7 8 * * *', () => { void sendDailyAiUsageReport(); }, { timezone: 'Africa/Lagos' });
  cron.schedule('5 * * * *', () => { void checkAiUsageSpikes().catch(() => undefined); });
  console.log('[AI Usage] ✅ Registered daily report (08:07 Africa/Lagos) + hourly spike check');
}
