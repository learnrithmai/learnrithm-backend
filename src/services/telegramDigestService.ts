// src/services/telegramDigestService.ts
/**
 * Telegram Founder Digests
 *
 * Daily 23:59 (Africa/Lagos) summary of the day just ending + Monday 9am
 * weekly report. Formatting rules (founder feedback 2026-09-23): plain words a
 * 10-year-old understands, one fact per line, blank lines between sections,
 * no emoji spam, no streaks.
 *
 * Revenue and Pro counts are ALWAYS live from the payment providers
 * (telegramLiveRevenue.ts) — never from the database. All ranges UTC.
 */

import cron from 'node-cron';
import { aiStatsCommentary } from './telegramInsights';
import { sendTelegramMessage, escapeHtml, trendPercent, telegramConfigured } from './telegramBot';
import { formatAmount } from './telegramPurchaseNotifier';
import { liveRevenue, liveProCounts, LiveRevenueReport, ProviderRevenue } from './telegramLiveRevenue';
import {
  signupsIn,
  totalUsers,
  activeUsersIn,
  eventCountIn,
  signupBreakdown,
} from './telegramAnalytics';

const ACTIVITY_EVENT = {
  courseCreated: 'COURSE_CREATED',
  quizCompleted: 'QUIZ_COMPLETED',
} as const;

// ────────────────────────────────────────────────────────────────
// Date helpers. The daily digest is sent 23:59 Africa/Lagos and covers the
// Lagos day that is ending — so day boundaries are Lagos days (UTC+1, no DST).
// ────────────────────────────────────────────────────────────────

const LAGOS_OFFSET_MS = 60 * 60 * 1000; // UTC+1, no DST

function startOfUtcDay(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

/** 00:00 Lagos-time of the day containing `d`. */
function startOfLagosDay(d: Date): Date {
  const shifted = new Date(d.getTime() + LAGOS_OFFSET_MS);
  return new Date(
    Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()) - LAGOS_OFFSET_MS,
  );
}

function addDays(d: Date, days: number): Date {
  return new Date(d.getTime() + days * 86400000);
}

// ────────────────────────────────────────────────────────────────
// Formatting
// ────────────────────────────────────────────────────────────────

function dateLabel(d: Date): string {
  return d.toLocaleDateString('en-GB', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long' });
}

function shortDateLabel(d: Date): string {
  return d.toLocaleDateString('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short' });
}

function breakdownLine(rows: { key: string; count: number }[]): string {
  if (!rows.length) return 'no data yet';
  return rows.map((r) => `${escapeHtml(r.key)} (${r.count})`).join(', ');
}

/** Render the live per-provider revenue section. Never falls back to the DB. */
function revenueSection(report: LiveRevenueReport): string[] {
  const lines: string[] = [];

  const providerLine = (name: string, p: ProviderRevenue): void => {
    if (!p.available) {
      lines.push(`${name}: unavailable (${p.error ?? 'API error'})`);
      return;
    }
    const entries = Object.entries(p.paid).filter(([, v]) => v > 0);
    if (!entries.length && p.paymentCount === 0) {
      lines.push(`${name}: no payments`);
      return;
    }
    const amount = entries.length
      ? entries.map(([cur, v]) => formatAmount(v, cur)).join(' + ')
      : '0';
    lines.push(`${name}: ${amount} (${p.paymentCount} payment${p.paymentCount === 1 ? '' : 's'})`);
  };

  providerLine('Paystack', report.paystack);
  providerLine('Polar', report.polar);
  providerLine('RevenueCat', report.revenuecat);

  const refunds: [string, number][] = [
    ...Object.entries(report.paystack.refunded),
    ...Object.entries(report.polar.refunded),
    ...Object.entries(report.revenuecat.refunded),
  ].filter(([, v]) => v > 0);
  if (refunds.length) {
    lines.push(`Refunds: ${refunds.map(([cur, v]) => formatAmount(v, cur)).join(' + ')}`);
  }

  return lines;
}

async function proLine(): Promise<string> {
  const counts = await liveProCounts();
  const parts: string[] = [];
  if (counts.revenuecat.available) parts.push(`RevenueCat ${counts.revenuecat.count}`);
  if (counts.polar.available) parts.push(`Polar ${counts.polar.count}`);
  if (counts.paystack.available) parts.push(`Paystack ${counts.paystack.count}`);
  return parts.length
    ? `Pro subscribers right now: ${parts.join(', ')}`
    : 'Pro subscribers right now: live count unavailable';
}

// ────────────────────────────────────────────────────────────────
// Daily digest
// ────────────────────────────────────────────────────────────────

export async function buildDailyDigestText(): Promise<string> {
  // The Lagos day that is ending right now (digest fires 23:59 Lagos).
  const now = new Date();
  const todayStart = startOfLagosDay(now);
  const yesterdayStart = addDays(todayStart, -1);

  const [
    signupsToday, signupsYesterday,
    activeToday, wau, mau,
    coursesToday, quizzesToday,
    total,
    revenueToday,
    topCountries, topSources,
  ] = await Promise.all([
    signupsIn(todayStart, now),
    signupsIn(yesterdayStart, todayStart),
    activeUsersIn(todayStart, now),
    activeUsersIn(addDays(todayStart, -6), now),
    activeUsersIn(addDays(todayStart, -29), now),
    eventCountIn(ACTIVITY_EVENT.courseCreated, todayStart, now),
    eventCountIn(ACTIVITY_EVENT.quizCompleted, todayStart, now),
    totalUsers(),
    liveRevenue(todayStart, now),
    signupBreakdown('country', todayStart, now),
    signupBreakdown('howDidYouFindUs', todayStart, now),
  ]);

  const lines: string[] = [];
  lines.push(`<b>Daily report — ${dateLabel(todayStart)}</b>`);
  lines.push('');
  lines.push('<b>New signups today</b>');
  lines.push(`Today: ${signupsToday}`);
  lines.push(`Yesterday (all day): ${signupsYesterday}`);
  lines.push('');
  lines.push('<b>Active users (people who actually used the app)</b>');
  lines.push(`Today: ${activeToday}`);
  lines.push(`Last 7 days: ${wau}`);
  lines.push(`Last 30 days: ${mau}`);
  lines.push('');
  lines.push('<b>In the app today</b>');
  lines.push(`Courses created: ${coursesToday}`);
  lines.push(`Quizzes completed: ${quizzesToday}`);
  lines.push('');
  lines.push('<b>Money today</b>');
  lines.push(...revenueSection(revenueToday));
  lines.push('');
  lines.push(await proLine());
  lines.push('');
  lines.push(`Total users: ${total.toLocaleString('en-US')}`);
  lines.push('');
  lines.push("<b>Today's signups</b>");
  lines.push(`Top countries: ${breakdownLine(topCountries)}`);
  lines.push(`How they found us: ${breakdownLine(topSources)}`);

  // AI take — optional; the digest ships without it if OpenAI is unavailable.
  const ai = await aiStatsCommentary(lines.join('\n'));
  if (ai) {
    lines.push('');
    lines.push('<b>AI take</b>');
    lines.push(escapeHtml(ai));
  }

  return lines.join('\n');
}

export async function sendDailyDigest(): Promise<{ sent: boolean }> {
  try {
    const text = await buildDailyDigestText();
    const result = await sendTelegramMessage(text);
    console.log(`[Telegram Digest] Daily digest ${result.sent ? '✅ sent' : `❌ ${result.error}`}`);
    return result;
  } catch (error: any) {
    console.warn('[Telegram Digest] Daily failed:', error?.message ?? error);
    return { sent: false };
  }
}

// ────────────────────────────────────────────────────────────────
// Weekly report (last 7 complete UTC days vs the 7 before)
// ────────────────────────────────────────────────────────────────

export async function buildWeeklyReportText(): Promise<string> {
  // Last 7 COMPLETE Lagos days (fires Monday 09:03 Lagos → Mon prev through Sun).
  const todayStart = startOfLagosDay(new Date());
  const week = { start: addDays(todayStart, -7), end: todayStart };
  const prevWeek = { start: addDays(todayStart, -14), end: addDays(todayStart, -7) };

  const [
    signupsW, signupsPrevW,
    wau, wauPrev, mau,
    coursesW, quizzesW,
    total,
    revenueW, revenuePrevW,
    topCountries, topSources,
  ] = await Promise.all([
    signupsIn(week.start, week.end),
    signupsIn(prevWeek.start, prevWeek.end),
    activeUsersIn(week.start, week.end),
    activeUsersIn(prevWeek.start, prevWeek.end),
    activeUsersIn(addDays(week.start, -30), week.end),
    eventCountIn(ACTIVITY_EVENT.courseCreated, week.start, week.end),
    eventCountIn(ACTIVITY_EVENT.quizCompleted, week.start, week.end),
    totalUsers(),
    liveRevenue(week.start, week.end),
    liveRevenue(prevWeek.start, prevWeek.end),
    signupBreakdown('country', week.start, week.end),
    signupBreakdown('howDidYouFindUs', week.start, week.end),
  ]);

  const totalPaymentsW =
    revenueW.paystack.paymentCount + revenueW.polar.paymentCount + revenueW.revenuecat.paymentCount;

  const lines: string[] = [];
  lines.push(`<b>Weekly report — ${shortDateLabel(week.start)} to ${shortDateLabel(addDays(week.end, -1))}</b>`);
  lines.push('');
  lines.push('<b>New signups</b>');
  lines.push(`This week: ${signupsW}`);
  lines.push(`Last week: ${signupsPrevW} — ${trendPercent(signupsW, signupsPrevW)}`);
  lines.push('');
  lines.push('<b>Active users (people who actually used the app)</b>');
  lines.push(`This week: ${wau}`);
  lines.push(`Last week: ${wauPrev} — ${trendPercent(wau, wauPrev)}`);
  lines.push(`Last 30 days: ${mau}`);
  lines.push('');
  lines.push('<b>In the app</b>');
  lines.push(`Courses created: ${coursesW}`);
  lines.push(`Quizzes completed: ${quizzesW}`);
  lines.push('');
  lines.push('<b>Money this week</b>');
  lines.push(...revenueSection(revenueW));
  lines.push(`Payments this week: ${totalPaymentsW}`);
  lines.push('');
  lines.push('<b>Money last week</b>');
  lines.push(...revenueSection(revenuePrevW));
  lines.push('');
  lines.push(await proLine());
  lines.push('');
  lines.push(`Total users: ${total.toLocaleString('en-US')}`);
  lines.push('');
  lines.push(`<b>This week's signups</b>`);
  lines.push(`Top countries: ${breakdownLine(topCountries)}`);
  lines.push(`How they found us: ${breakdownLine(topSources)}`);

  // AI take — optional; the report ships without it if OpenAI is unavailable.
  const ai = await aiStatsCommentary(lines.join('\n'));
  if (ai) {
    lines.push('');
    lines.push('<b>AI take</b>');
    lines.push(escapeHtml(ai));
  }

  return lines.join('\n');
}

export async function sendWeeklyReport(): Promise<{ sent: boolean }> {
  try {
    const text = await buildWeeklyReportText();
    const result = await sendTelegramMessage(text);
    console.log(`[Telegram Digest] Weekly report ${result.sent ? '✅ sent' : `❌ ${result.error}`}`);
    return result;
  } catch (error: any) {
    console.warn('[Telegram Digest] Weekly failed:', error?.message ?? error);
    return { sent: false };
  }
}

// ────────────────────────────────────────────────────────────────
// Scheduler registration (09:03 Africa/Lagos; UTC+1, no DST)
// ────────────────────────────────────────────────────────────────

let registered = false;

export function initTelegramDigestScheduler(): void {
  if (registered) return;
  registered = true;

  if (!telegramConfigured()) {
    console.log('[Telegram Digest] Not configured — skipping scheduler registration');
    return;
  }

  // Daily at 23:59 Lagos — end-of-day summary of the day just finished.
  cron.schedule('59 23 * * *', () => {
    sendDailyDigest().catch((err) => console.warn('[Telegram Digest] Daily cron error:', err?.message ?? err));
  }, { timezone: 'Africa/Lagos' });

  cron.schedule('3 9 * * 1', () => {
    sendWeeklyReport().catch((err) => console.warn('[Telegram Digest] Weekly cron error:', err?.message ?? err));
  }, { timezone: 'Africa/Lagos' });

  console.log('[Telegram Digest] ✅ Registered daily (23:59) + weekly (Mon 09:03) Africa/Lagos');
}
