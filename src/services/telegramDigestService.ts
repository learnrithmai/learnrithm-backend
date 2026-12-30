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

import { dailyErrorLine } from '@/services/monitoring/errorWatch';
import { withHeartbeat } from '@/services/monitoring/heartbeats';
import cron from 'node-cron';
import { aiStatsCommentary } from './telegramInsights';
import { aiUsageDigestLine, aiUsageSectionLines, initAiUsageReports } from './aiUsage/usageReport';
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

  // Reliability line — server error totals + top 3 fingerprints.
  try {
    lines.push('');
    lines.push(dailyErrorLine());
  } catch {
    /* never block the digest */
  }

  try {
    lines.push(await aiUsageDigestLine());
  } catch {
    /* never block the digest */
  }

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

  try {
    lines.push('');
    lines.push(...(await aiUsageSectionLines('weekly')));
  } catch {
    /* never block the report */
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
// Monthly report (fires the 1st at 09:03 Lagos; covers the month
// just ended — previous Lagos calendar month)
// ────────────────────────────────────────────────────────────────

function monthLabel(year: number, monthIndex: number): string {
  return new Date(Date.UTC(year, monthIndex, 1)).toLocaleDateString('en-GB', {
    timeZone: 'UTC', month: 'long', year: 'numeric',
  });
}

export async function buildMonthlyReportText(): Promise<string> {
  // Current Lagos year/month (Lagos = UTC+1).
  const shifted = new Date(Date.now() + LAGOS_OFFSET_MS);
  const y = shifted.getUTCFullYear();
  const m = shifted.getUTCMonth();
  // Previous Lagos calendar month: [1st (prev month) 00:00 Lagos, 1st (this month) 00:00 Lagos).
  const month = { start: new Date(Date.UTC(y, m - 1, 1) - LAGOS_OFFSET_MS), end: new Date(Date.UTC(y, m, 1) - LAGOS_OFFSET_MS) };
  const prev = { start: new Date(Date.UTC(y, m - 2, 1) - LAGOS_OFFSET_MS), end: month.start };

  const [
    signupsM, signupsPrev,
    activeM, activePrev,
    coursesM, quizzesM,
    total,
    revenueM,
    topCountries, topSources,
  ] = await Promise.all([
    signupsIn(month.start, month.end),
    signupsIn(prev.start, prev.end),
    activeUsersIn(month.start, month.end),
    activeUsersIn(prev.start, prev.end),
    eventCountIn(ACTIVITY_EVENT.courseCreated, month.start, month.end),
    eventCountIn(ACTIVITY_EVENT.quizCompleted, month.start, month.end),
    totalUsers(),
    liveRevenue(month.start, month.end),
    signupBreakdown('country', month.start, month.end),
    signupBreakdown('howDidYouFindUs', month.start, month.end),
  ]);

  const totalPayments =
    revenueM.paystack.paymentCount + revenueM.polar.paymentCount + revenueM.revenuecat.paymentCount;

  const lines: string[] = [];
  lines.push(`<b>Monthly report — ${monthLabel(m === 0 ? y - 1 : y, m - 1)}</b>`);
  lines.push('');
  lines.push('<b>New signups</b>');
  lines.push(`This month: ${signupsM}`);
  lines.push(`Previous month: ${signupsPrev} — ${trendPercent(signupsM, signupsPrev)}`);
  lines.push('');
  lines.push('<b>Active users (people who actually used the app)</b>');
  lines.push(`This month: ${activeM}`);
  lines.push(`Previous month: ${activePrev} — ${trendPercent(activeM, activePrev)}`);
  lines.push('');
  lines.push('<b>In the app</b>');
  lines.push(`Courses created: ${coursesM}`);
  lines.push(`Quizzes completed: ${quizzesM}`);
  lines.push('');
  lines.push('<b>Money this month</b>');
  lines.push(...revenueSection(revenueM));
  lines.push(`Payments: ${totalPayments}`);
  lines.push('');
  lines.push(await proLine());
  lines.push('');
  lines.push(`Total users: ${total.toLocaleString('en-US')}`);
  lines.push('');
  lines.push("<b>This month's signups</b>");
  lines.push(`Top countries: ${breakdownLine(topCountries)}`);
  lines.push(`How they found us: ${breakdownLine(topSources)}`);

  const ai = await aiStatsCommentary(lines.join('\n'));
  if (ai) {
    lines.push('');
    lines.push('<b>AI take</b>');
    lines.push(escapeHtml(ai));
  }

  try {
    lines.push('');
    lines.push(...(await aiUsageSectionLines('monthly')));
  } catch {
    /* never block the report */
  }

  return lines.join('\n');
}

export async function sendMonthlyReport(): Promise<{ sent: boolean }> {
  try {
    const text = await buildMonthlyReportText();
    const result = await sendTelegramMessage(text);
    console.log(`[Telegram Digest] Monthly report ${result.sent ? '✅ sent' : `❌ ${result.error}`}`);
    return result;
  } catch (error: any) {
    console.warn('[Telegram Digest] Monthly failed:', error?.message ?? error);
    return { sent: false };
  }
}

// ────────────────────────────────────────────────────────────────
// Yearly report (fires Jan 1 at 09:03 Lagos; covers the year just
// ended — previous Lagos calendar year)
// ────────────────────────────────────────────────────────────────

export async function buildYearlyReportText(): Promise<string> {
  const shifted = new Date(Date.now() + LAGOS_OFFSET_MS);
  const y = shifted.getUTCFullYear();
  const year = { start: new Date(Date.UTC(y - 1, 0, 1) - LAGOS_OFFSET_MS), end: new Date(Date.UTC(y, 0, 1) - LAGOS_OFFSET_MS) };
  const prev = { start: new Date(Date.UTC(y - 2, 0, 1) - LAGOS_OFFSET_MS), end: year.start };

  const [
    signupsYr, signupsPrev,
    activeYr, activePrev,
    coursesYr, quizzesYr,
    total,
    revenueYr,
    topCountries, topSources,
  ] = await Promise.all([
    signupsIn(year.start, year.end),
    signupsIn(prev.start, prev.end),
    activeUsersIn(year.start, year.end),
    activeUsersIn(prev.start, prev.end),
    eventCountIn(ACTIVITY_EVENT.courseCreated, year.start, year.end),
    eventCountIn(ACTIVITY_EVENT.quizCompleted, year.start, year.end),
    totalUsers(),
    liveRevenue(year.start, year.end),
    signupBreakdown('country', year.start, year.end),
    signupBreakdown('howDidYouFindUs', year.start, year.end),
  ]);

  const totalPayments =
    revenueYr.paystack.paymentCount + revenueYr.polar.paymentCount + revenueYr.revenuecat.paymentCount;

  const lines: string[] = [];
  lines.push(`<b>Yearly report — ${y - 1}</b>`);
  lines.push('');
  lines.push('<b>New signups</b>');
  lines.push(`This year: ${signupsYr}`);
  lines.push(`Previous year: ${signupsPrev} — ${trendPercent(signupsYr, signupsPrev)}`);
  lines.push('');
  lines.push('<b>Active users (people who actually used the app)</b>');
  lines.push(`This year: ${activeYr}`);
  lines.push(`Previous year: ${activePrev} — ${trendPercent(activeYr, activePrev)}`);
  lines.push('');
  lines.push('<b>In the app</b>');
  lines.push(`Courses created: ${coursesYr}`);
  lines.push(`Quizzes completed: ${quizzesYr}`);
  lines.push('');
  lines.push('<b>Money this year</b>');
  lines.push(...revenueSection(revenueYr));
  lines.push(`Payments: ${totalPayments}`);
  lines.push('');
  lines.push(await proLine());
  lines.push('');
  lines.push(`Total users: ${total.toLocaleString('en-US')}`);
  lines.push('');
  lines.push("<b>This year's signups</b>");
  lines.push(`Top countries: ${breakdownLine(topCountries)}`);
  lines.push(`How they found us: ${breakdownLine(topSources)}`);

  const ai = await aiStatsCommentary(lines.join('\n'));
  if (ai) {
    lines.push('');
    lines.push('<b>AI take</b>');
    lines.push(escapeHtml(ai));
  }

  try {
    lines.push('');
    lines.push(...(await aiUsageSectionLines('yearly')));
  } catch {
    /* never block the report */
  }

  return lines.join('\n');
}

export async function sendYearlyReport(): Promise<{ sent: boolean }> {
  try {
    const text = await buildYearlyReportText();
    const result = await sendTelegramMessage(text);
    console.log(`[Telegram Digest] Yearly report ${result.sent ? '✅ sent' : `❌ ${result.error}`}`);
    return result;
  } catch (error: any) {
    console.warn('[Telegram Digest] Yearly failed:', error?.message ?? error);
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

  // AI usage: daily per-feature breakdown (08:07 Lagos) + hourly spike check.
  initAiUsageReports();

  // Daily at 23:59 Lagos — end-of-day summary of the day just finished.
  cron.schedule('59 23 * * *', () => {
    withHeartbeat('daily-digest', () => sendDailyDigest()).catch((err) => console.warn('[Telegram Digest] Daily cron error:', err?.message ?? err));
  }, { timezone: 'Africa/Lagos' });

  cron.schedule('3 9 * * 1', () => {
    sendWeeklyReport().catch((err) => console.warn('[Telegram Digest] Weekly cron error:', err?.message ?? err));
  }, { timezone: 'Africa/Lagos' });

  // 1st of each month 09:03 Lagos — previous calendar month.
  cron.schedule('3 9 1 * *', () => {
    sendMonthlyReport().catch((err) => console.warn('[Telegram Digest] Monthly cron error:', err?.message ?? err));
  }, { timezone: 'Africa/Lagos' });

  // January 1st 09:03 Lagos — previous calendar year.
  cron.schedule('3 9 1 1 *', () => {
    sendYearlyReport().catch((err) => console.warn('[Telegram Digest] Yearly cron error:', err?.message ?? err));
  }, { timezone: 'Africa/Lagos' });

  console.log('[Telegram Digest] ✅ Registered daily (23:59) + weekly (Mon 09:03) + monthly (1st 09:03) + yearly (Jan 1 09:03) Africa/Lagos');
}
