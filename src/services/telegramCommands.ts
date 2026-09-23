// src/services/telegramCommands.ts
/**
 * Telegram Bot Commands
 *
 *   /stats             — live snapshot: signups today, users learning, live money
 *   /find <email|name> — user card (includes a LIVE RevenueCat entitlement check)
 *   /revenue [Nd]      — daily money for the last N days (default 7), live, + chart
 *   /churn             — cancelled/expired subscriptions
 *   /help              — command list
 *
 * Format rules: plain words, one fact per line, blank lines between sections,
 * no emoji spam, no streaks. Money is ALWAYS live from the payment apps.
 */

import prisma from '@/config/db/prisma';
import { sendTelegramMessage, escapeHtml } from './telegramBot';
import { aiStatsCommentary } from './telegramInsights';
import { formatAmount } from './telegramPurchaseNotifier';
import { liveRevenue, revenueCatEntitlement, LiveRevenueReport } from './telegramLiveRevenue';
import {
  signupsIn,
  totalUsers,
  activeUsersIn,
  signupBreakdown,
  recentCancellations,
  findUser,
} from './telegramAnalytics';

export interface CommandReply {
  text: string;
  /** When set, the reply is sent as a photo with `text` as caption. */
  photoUrl?: string;
}

const HELP_TEXT = [
  '<b>What I can tell you</b>',
  '',
  '<code>/stats</code> — how today is going (signups, users, money)',
  '<code>/find email@x.com</code> — everything about one user',
  '<code>/revenue 7</code> — money per day, last N days',
  '<code>/churn</code> — cancelled subscriptions',
  '<code>/help</code> — this list',
].join('\n');

/** Entry point: parse an incoming message and produce the reply. */
export async function handleTelegramCommand(rawText: string): Promise<CommandReply> {
  const text = rawText.trim();
  const [command, ...args] = text.split(/\s+/);
  const cmd = command.toLowerCase();

  switch (cmd) {
    case '/start':
    case '/help':
      return { text: HELP_TEXT };

    case '/stats':
      return { text: await buildStatsText() };

    case '/find':
      return { text: await buildFindText(args.join(' ')) };

    case '/revenue':
      return buildRevenueReply(await buildRevenue(args.length ? Number(args[0]) : 7));

    case '/churn':
      return { text: await buildChurnText() };

    default:
      return { text: `I don't know <code>${escapeHtml(command)}</code> yet.\n\n${HELP_TEXT}` };
  }
}

// ────────────────────────────────────────────────────────────────
// /stats
// ────────────────────────────────────────────────────────────────

async function buildStatsText(): Promise<string> {
  const now = new Date();
  const todayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const yesterdayStart = new Date(todayStart.getTime() - 86400000);

  const [signupsToday, signupsYesterday, dauToday, dauYesterday, total, revenueToday, topSources] =
    await Promise.all([
      signupsIn(todayStart, now),
      signupsIn(yesterdayStart, todayStart),
      activeUsersIn(todayStart, now),
      activeUsersIn(yesterdayStart, todayStart),
      totalUsers(),
      liveRevenue(todayStart, now),
      signupBreakdown('howDidYouFindUs', yesterdayStart, todayStart, 3),
    ]);

  const lines: string[] = [];
  lines.push('<b>Right now</b>');
  lines.push('');
  lines.push('<b>New signups (today, UTC)</b>');
  lines.push(`Today so far: ${signupsToday}`);
  lines.push(`Yesterday all day: ${signupsYesterday}`);
  lines.push('');
  lines.push('<b>Active users (people who actually used the app)</b>');
  lines.push(`Today so far: ${dauToday}`);
  lines.push(`Yesterday all day: ${dauYesterday}`);
  lines.push('');
  lines.push('<b>Money today</b>');
  lines.push(...revenueLines(revenueToday));
  lines.push('');
  lines.push(`Total users: ${total.toLocaleString('en-US')}`);
  if (topSources.length) {
    lines.push('');
    lines.push("<b>Yesterday's signups found us via</b>");
    lines.push(topSources.map((s) => `${escapeHtml(s.key)} (${s.count})`).join(', '));
  }
  lines.push('');
  lines.push(`Checked at ${now.toISOString().replace('T', ' ').slice(0, 16)} UTC`);

  // AI take — optional; the reply ships without it if OpenAI is unavailable.
  const ai = await aiStatsCommentary(lines.join('\n'));
  if (ai) {
    lines.push('');
    lines.push('<b>AI take</b>');
    lines.push(escapeHtml(ai));
  }

  return lines.join('\n');
}

function revenueLines(report: LiveRevenueReport): string[] {
  const lines: string[] = [];
  const provider = (name: string, p: typeof report.paystack): void => {
    if (!p.available) {
      lines.push(`${name}: unavailable (${p.error ?? 'API error'})`);
      return;
    }
    const entries = Object.entries(p.paid).filter(([, v]) => v > 0);
    if (!entries.length && p.paymentCount === 0) {
      lines.push(`${name}: no payments yet`);
      return;
    }
    const amount = entries.length ? entries.map(([cur, v]) => formatAmount(v, cur)).join(' + ') : '0';
    lines.push(`${name}: ${amount} (${p.paymentCount} payment${p.paymentCount === 1 ? '' : 's'})`);
  };
  provider('Paystack', report.paystack);
  provider('Polar', report.polar);
  provider('RevenueCat', report.revenuecat);
  return lines;
}

// ────────────────────────────────────────────────────────────────
// /find
// ────────────────────────────────────────────────────────────────

async function buildFindText(query: string): Promise<string> {
  if (!query) return 'Tell me who to look for, like:\n<code>/find email@x.com</code>';

  const user = await findUser(query);
  if (!user) {
    return `I could not find anyone matching <code>${escapeHtml(query)}</code>`;
  }

  const fmt = (d: Date | null) =>
    d ? new Date(d).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : '—';

  const lines: string[] = [];
  lines.push(`<b>${escapeHtml(user.name || 'No name')}</b>`);
  lines.push(`<code>${escapeHtml(user.email)}</code>`);
  lines.push('');
  lines.push(`Signed up: ${fmt(user.createdAt)}`);
  lines.push(`Signed up via: ${escapeHtml(user.method)}`);
  lines.push(`Country: ${user.country && user.country !== 'Unknown' ? escapeHtml(user.country) : 'not known'}`);
  if (user.howDidYouFindUs) lines.push(`Found us via: ${escapeHtml(user.howDidYouFindUs)}`);
  lines.push(`Last login: ${fmt(user.lastLogin)}`);
  lines.push('');
  lines.push('<b>Subscription</b>');
  lines.push(`In our records: ${user.isPro ? 'PRO' : 'free'}`);
  if (user.subscriptionStatus) lines.push(`Status: ${escapeHtml(user.subscriptionStatus)}`);
  if (user.subscriptionExpiresAt) lines.push(`Expires: ${fmt(user.subscriptionExpiresAt)}`);

  // Live RevenueCat check — the app records say one thing, the store says the truth.
  const rcUser = await prisma.user.findUnique({
    where: { id: user.id },
    select: { revenuecatUserId: true },
  });
  if (rcUser?.revenuecatUserId) {
    const live = await revenueCatEntitlement(rcUser.revenuecatUserId);
    if (live.available) {
      lines.push(`RevenueCat (checked live): ${live.pro ? 'PRO' : 'not pro'}${live.expiresAt ? ` — expires ${fmt(new Date(live.expiresAt))}` : ''}`);
    }
  }

  return lines.join('\n');
}

// ────────────────────────────────────────────────────────────────
// /revenue [days]
// ────────────────────────────────────────────────────────────────

interface DayMoney {
  dayLabel: string;
  lines: string[]; // per-provider exact amounts for that day
  usdEquiv: number;
}

function buildRevenueReply(days: DayMoney[]): CommandReply {
  const tableLines = days.map((d) => `${d.dayLabel}\n${d.lines.map((l) => `  ${l}`).join('\n')}`);
  const photoUrl = buildQuickChartUrl(days);

  const totalUsd = days.reduce((s, d) => s + d.usdEquiv, 0);
  const text = [
    `<b>Money, last ${days.length} days</b>`,
    '',
    ...tableLines,
    '',
    `All of it together: roughly $${Math.round(totalUsd).toLocaleString('en-US')} (naira converted at ₦900 to $1, for the chart only)`,
  ].join('\n');

  return { text, photoUrl };
}

async function buildRevenue(numDays: number): Promise<DayMoney[]> {
  const days = Math.max(1, Math.min(30, Number.isFinite(numDays) ? numDays : 7));
  const now = new Date();
  const todayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

  const out: DayMoney[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const start = new Date(todayStart.getTime() - i * 86400000);
    const end = new Date(start.getTime() + 86400000);
    const report = await liveRevenue(start, end);

    const lines: string[] = [];
    for (const [name, p] of [
      ['Paystack', report.paystack],
      ['Polar', report.polar],
      ['RevenueCat', report.revenuecat],
    ] as const) {
      if (!p.available) {
        lines.push(`${name}: unavailable`);
        continue;
      }
      const entries = Object.entries(p.paid).filter(([, v]) => v > 0);
      lines.push(entries.length ? `${name}: ${entries.map(([cur, v]) => formatAmount(v, cur)).join(' + ')}` : `${name}: 0`);
    }

    let usdEquiv = 0;
    for (const p of [report.paystack, report.polar, report.revenuecat]) {
      for (const [cur, v] of Object.entries(p.paid)) usdEquiv += cur === 'NGN' ? v / 900 : v;
    }

    out.push({
      dayLabel: start.toLocaleDateString('en-GB', { timeZone: 'UTC', day: '2-digit', month: 'short' }),
      lines,
      usdEquiv: Math.round(usdEquiv * 100) / 100,
    });
  }
  return out;
}

/** quickchart.io renders a chart image from a URL — no account, no auth. */
function buildQuickChartUrl(days: DayMoney[]): string {
  const chart = {
    type: 'bar',
    data: {
      labels: days.map((d) => d.dayLabel),
      datasets: [{ label: 'Revenue (approx USD)', data: days.map((d) => d.usdEquiv), backgroundColor: '#7c5cff' }],
    },
    options: { plugins: { title: { display: true, text: 'Daily revenue (approx USD)' } } },
  };
  return `https://quickchart.io/chart?w=560&h=260&c=${encodeURIComponent(JSON.stringify(chart))}`;
}

// ────────────────────────────────────────────────────────────────
// /churn
// ────────────────────────────────────────────────────────────────

async function buildChurnText(): Promise<string> {
  const cancels = await recentCancellations(10);
  if (!cancels.length) return 'No cancelled or expired subscriptions. Everyone is staying.';

  const lines: string[] = [];
  lines.push('<b>Cancelled or expired subscriptions</b>');
  lines.push('(up to 10, newest first)');
  lines.push('');
  for (const c of cancels) {
    const who = c.userName
      ? `${escapeHtml(c.userName)} — <code>${escapeHtml(c.email ?? 'no email')}</code>`
      : `<code>${escapeHtml(c.email ?? 'no email')}</code>`;
    lines.push(`• ${who}`);
    lines.push(`  ${escapeHtml(c.status ?? 'unknown')}${c.product ? ` · ${escapeHtml(c.product)}` : ''}`);
  }
  lines.push('');
  lines.push('(We do not record the exact cancel date — this is the current state.)');
  return lines.join('\n');
}
