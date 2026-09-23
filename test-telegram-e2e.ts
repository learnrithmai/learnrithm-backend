// test-telegram-e2e.ts
// E2E verification for the Telegram founder bot.
//
// 1. DB metrics (signups, engaged users, breakdowns) recomputed independently
//    (findMany + JS) and diffed against the service functions.
// 2. LIVE provider revenue (Paystack) verified against a second independent
//    API fetch with different paging. Polar/RC asserted graceful-unavailable
//    when their keys are missing locally.
// 3. Formatting rules asserted: no streaks, emoji budget, friendly plan names,
//    country + trial lines on purchase alerts.
// 4. Every message type live-sent to the founder chat.
//
// Usage: npx tsx test-telegram-e2e.ts [--no-send]

import { config } from 'dotenv';

config({ path: '.env.development.local' }); // DATABASE_URL (dev)
config({ path: '.env' }); // Telegram + payment keys

const DO_SEND = !process.argv.includes('--no-send');

let failures = 0;
let checks = 0;

function check(name: string, actual: unknown, expected: unknown): void {
  checks++;
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`${ok ? '✅' : '❌'} ${name}: got ${JSON.stringify(actual)}${ok ? '' : ` expected ${JSON.stringify(expected)}`}`);
}

function utcDay(offsetDays: number): Date {
  const now = new Date();
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  return new Date(today.getTime() + offsetDays * 86400000);
}

const emojiCount = (s: string): number => (s.match(/\p{Extended_Pictographic}/gu) || []).length;

async function main() {
  const { default: prisma } = await import('./src/config/db/prisma');
  const analytics = await import('./src/services/telegramAnalytics');
  const { buildDailyDigestText, buildWeeklyReportText } = await import('./src/services/telegramDigestService');
  const { handleTelegramCommand } = await import('./src/services/telegramCommands');
  const { notifyTelegramPurchase, formatPurchaseMessage } = await import('./src/services/telegramPurchaseNotifier');
  const { sendTelegramMessage, friendlyPlanName } = await import('./src/services/telegramBot');
  const live = await import('./src/services/telegramLiveRevenue');

  // ── Independent DB recomputation (findMany + JS) ──
  const usersIn = async (start: Date, end: Date) =>
    (await prisma.user.findMany({ where: { createdAt: { gte: start, lt: end } }, select: { id: true } })).length;

  const distinctActiveJs = async (start: Date, end: Date) => {
    const events = await prisma.userActivityEvent.findMany({
      where: { occurredAt: { gte: start, lt: end } },
      select: { userId: true },
    });
    return new Set(events.map((e) => e.userId)).size;
  };

  const W = { start: utcDay(-7), end: utcDay(0) };
  const Y = { start: utcDay(-1), end: utcDay(0) };
  // Lagos day (UTC+1) currently ending — the daily digest window.
  const LAGOS = 60 * 60 * 1000;
  const lagosShifted = new Date(Date.now() + LAGOS);
  const lagosTodayStart = new Date(
    Date.UTC(lagosShifted.getUTCFullYear(), lagosShifted.getUTCMonth(), lagosShifted.getUTCDate()) - LAGOS,
  );
  const TODAY = { start: lagosTodayStart, end: new Date() };

  console.log('\n── 1. DB metric cross-checks ──');
  check('signupsIn(yesterday)', await analytics.signupsIn(Y.start, Y.end), await usersIn(Y.start, Y.end));
  check('signupsIn(week)', await analytics.signupsIn(W.start, W.end), await usersIn(W.start, W.end));
  check('activeUsersIn(week)', await analytics.activeUsersIn(W.start, W.end), await distinctActiveJs(W.start, W.end));

  const weekUsers = await prisma.user.findMany({ where: { createdAt: { gte: W.start, lt: W.end } }, select: { country: true } });
  const jsCountry = new Map<string, number>();
  for (const u of weekUsers) {
    if (!u.country || u.country === 'Unknown' || u.country === '') continue;
    jsCountry.set(u.country, (jsCountry.get(u.country) || 0) + 1);
  }
  // Same deterministic tiebreak as the service (alphabetical on equal counts).
  const jsTop3 = [...jsCountry.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 3)
    .map(([key, count]) => ({ key, count }));
  check('signupBreakdown(country, week, top3)', await analytics.signupBreakdown('country', W.start, W.end, 3), jsTop3);

  console.log('\n── 2. LIVE provider revenue ──');
  // Paystack: verify against a second independent fetch (raw HTTP, different pageSize).
  if (process.env.PAYSTACK_SECRET_KEY) {
    const svc = await live.paystackRevenue(Y.start, Y.end);
    check('paystack live: available', svc.available, true);

    const from = Y.start.toISOString().slice(0, 10);
    const to = Y.end.toISOString().slice(0, 10);
    let page = 1;
    const totals: Record<string, number> = {};
    let count = 0;
    for (;;) {
      const res = await fetch(
        `https://api.paystack.co/transaction?perPage=50&page=${page}&from=${from}&to=${to}&status=success`,
        { headers: { Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}` } },
      );
      const json: any = await res.json();
      const txns: any[] = json?.data ?? [];
      for (const t of txns) {
        const ts = new Date(t.paid_at ?? t.created_at).getTime();
        if (ts < Y.start.getTime() || ts >= Y.end.getTime()) continue;
        const cur = String(t.currency || 'NGN').toUpperCase();
        totals[cur] = (totals[cur] || 0) + (Number(t.amount) || 0) / 100;
        count++;
      }
      const pageCount = json?.meta?.pagecount;
      if (!pageCount || page >= pageCount || !txns.length) break;
      page++;
    }
    const round = (o: Record<string, number>) => Object.fromEntries(Object.entries(o).map(([c, v]) => [c, Math.round(v * 100) / 100]));
    check('paystack live: sums match independent fetch', round(svc.paid), round(totals));
    check('paystack live: counts match', svc.paymentCount, count);
  } else {
    console.log('ℹ️ PAYSTACK_SECRET_KEY not set locally — skipping live check');
  }

  // Polar: without a key locally → graceful unavailable, never DB numbers.
  if (!process.env.POLAR_API_KEY && !process.env.POLAR_ACCESS_TOKEN) {
    const polar = await live.polarRevenue(Y.start, Y.end);
    check('polar: graceful unavailable without key', polar.available, false);
  }
  // RevenueCat: cross-check the service (uses /charts/revenue, net of refunds)
  // against the independent /metrics/revenue endpoint (gross). Chart ≤ gross,
  // and both zero together when there is no revenue.
  if (process.env.REVENUECAT_V2_SECRET_KEY && process.env.REVENUECAT_PROJECT_ID) {
    const rc = await live.revenueCatRevenue(W.start, W.end);
    check('revenuecat live: available', rc.available, true);

    const res = await fetch(
      `https://api.revenuecat.com/v2/projects/${process.env.REVENUECAT_PROJECT_ID}/metrics/revenue` +
        `?start_date=${W.start.toISOString().slice(0, 10)}&end_date=${new Date(W.end.getTime() - 1).toISOString().slice(0, 10)}`,
      { headers: { Authorization: `Bearer ${process.env.REVENUECAT_V2_SECRET_KEY}` } },
    );
    const metric: any = await res.json();
    const gross = Number(metric?.value ?? 0);
    const chart = rc.paid['USD'] || 0;
    check('revenuecat live: chart(net) ≤ gross metric', chart <= gross + 0.01, true);
    check('revenuecat live: both zero together', gross === 0 ? chart === 0 : true, true);

    const rcPro = await live.revenueCatActiveSubscriptions();
    check('revenuecat live: pro count available', rcPro.available, true);
    const proRes = await fetch(
      `https://api.revenuecat.com/v2/projects/${process.env.REVENUECAT_PROJECT_ID}/charts/actives` +
        `?start_date=${new Date().toISOString().slice(0, 10)}&end_date=${new Date().toISOString().slice(0, 10)}`,
      { headers: { Authorization: `Bearer ${process.env.REVENUECAT_V2_SECRET_KEY}` } },
    );
    const proJson: any = await proRes.json();
    const lastVal = proJson?.values?.length ? Number(proJson.values[proJson.values.length - 1].value ?? 0) : 0;
    check('revenuecat live: pro count matches independent fetch', rcPro.count, lastVal);
  } else {
    const rc = await live.revenueCatRevenue(Y.start, Y.end);
    check('revenuecat: graceful unavailable without v2 key', rc.available, false);
  }

  console.log('\n── 3. Formatting rules ──');
  check('friendlyPlanName(weekly product)', friendlyPlanName('learnrithm_pro_weekly_099'), 'Weekly plan');
  check('friendlyPlanName(monthly planType)', friendlyPlanName(null, 'charged_monthly'), 'Monthly plan');
  check('friendlyPlanName(yearly product)', friendlyPlanName('rc_annual_4999'), 'Yearly plan');
  check('friendlyPlanName(garbage → clean fallback)', friendlyPlanName('learnrithm_pro') !== 'learnrithm pro', true);

  const daily = await buildDailyDigestText();
  check('daily: no streaks', /streak/i.test(daily), false);
  check('daily: emoji budget (≤3)', emojiCount(daily) <= 3, true);
  // Digest covers the Lagos day currently ending.
  const expectedSignupsToday = await usersIn(TODAY.start, TODAY.end);
  check('daily: embeds verified signups (Lagos day)', daily.includes(`Today: ${expectedSignupsToday}`), true);
  check('daily: no live-wording in header', daily.includes('asked live'), false);
  const paystackCfg = await live.paystackRevenue(TODAY.start, TODAY.end);
  if (!paystackCfg.available) {
    check('daily: paystack unavailable shown honestly', daily.includes('Paystack: unavailable'), true);
  }

  const weekly = await buildWeeklyReportText();
  check('weekly: no streaks', /streak/i.test(weekly), false);
  check('weekly: emoji budget (≤3)', emojiCount(weekly) <= 3, true);
  // Weekly window = last 7 complete Lagos days.
  const lagosWeek = { start: new Date(lagosTodayStart.getTime() - 7 * 86400000), end: lagosTodayStart };
  const expectedSignupsW = await usersIn(lagosWeek.start, lagosWeek.end);
  check('weekly: embeds verified signups (Lagos week)', weekly.includes(`This week: ${expectedSignupsW}`), true);

  // Monthly + yearly builders: verified signups for the previous Lagos month/year.
  const { buildMonthlyReportText, buildYearlyReportText } = await import('./src/services/telegramDigestService');
  const monthly = await buildMonthlyReportText();
  check('monthly: no streaks', /streak/i.test(monthly), false);
  const lagosShifted2 = new Date(Date.now() + LAGOS);
  const mm = lagosShifted2.getUTCMonth();
  const yy = lagosShifted2.getUTCFullYear();
  const monthWindow = {
    start: new Date(Date.UTC(yy, mm - 1, 1) - LAGOS),
    end: new Date(Date.UTC(yy, mm, 1) - LAGOS),
  };
  check('monthly: embeds verified signups (Lagos month)', monthly.includes(`This month: ${await usersIn(monthWindow.start, monthWindow.end)}`), true);
  check('monthly: AI take well-formed or absent', !monthly.includes('AI take') || monthly.includes('<b>AI take</b>'), true);

  const yearly = await buildYearlyReportText();
  check('yearly: no streaks', /streak/i.test(yearly), false);
  const yearWindow = {
    start: new Date(Date.UTC(yy - 1, 0, 1) - LAGOS),
    end: new Date(Date.UTC(yy, 0, 1) - LAGOS),
  };
  check('yearly: embeds verified signups (Lagos year)', yearly.includes(`This year: ${await usersIn(yearWindow.start, yearWindow.end)}`), true);

  const stats = await handleTelegramCommand('/stats');
  check('/stats: no streaks', /streak/i.test(stats.text), false);
  check('/stats: has money section', stats.text.includes('Money today'), true);

  const rev7 = await handleTelegramCommand('/revenue 7');
  // en-GB short months can be 4 letters ("Sept"), so accept 3–4.
  check('/revenue: 7 day blocks', (rev7.text.match(/^\d{1,2} \w{3,4}$/gm) || []).length, 7);
  check('/revenue: chart attached', rev7.photoUrl?.startsWith('https://quickchart.io') ?? false, true);

  const findReply = await handleTelegramCommand('/find e2e-telegram-test-2@learnrithm.ai');
  check('/find: user card', findReply.text.includes('e2e-telegram-test-2@learnrithm.ai'), true);
  check('/find: no emoji spam', emojiCount(findReply.text) <= 2, true);

  const churn = await handleTelegramCommand('/churn');
  check('/churn: responds', churn.text.length > 0, true);
  const help = await handleTelegramCommand('/help');
  check('/help: lists commands', help.text.includes('/stats') && help.text.includes('/find'), true);

  // Purchase-alert formatting: country + trial + friendly plan + live pro line
  const trialCard = await formatPurchaseMessage({
    eventType: 'trial_start',
    platform: 'RevenueCat',
    user: { id: 't1', name: 'Ada Test', email: 'ada@example.com', country: null },
    product: 'learnrithm_pro_weekly_trial',
    countryCode: 'NG',
  });
  check('trial card: country shown from store', trialCard.includes('Country: NG'), true);
  check('trial card: friendly plan', trialCard.includes('Weekly plan'), true);
  check('trial card: says free trial', trialCard.includes('free trial'), true);
  check('trial card: emoji budget (≤3)', emojiCount(trialCard) <= 3, true);

  const convCard = await formatPurchaseMessage({
    eventType: 'trial_conversion',
    platform: 'RevenueCat',
    user: { id: 't2', name: 'Bo Test', email: 'bo@example.com', country: 'Ghana' },
    amount: 9.99,
    currency: 'USD',
    product: 'learnrithm_pro_monthly_099',
  });
  check('conversion card: plain-words trial line', convCard.includes('was on a free trial and just paid'), true);
  check('conversion card: friendly plan', convCard.includes('Monthly plan'), true);
  check('conversion card: amount', convCard.includes('$9.99'), true);

  console.log('\n── 4. Live sends ──');
  if (DO_SEND) {
    const r: boolean[] = [];
    r.push((await sendTelegramMessage('🧪 <b>E2E round 2</b> — new readable format. Messages follow.')).sent);
    r.push((await sendTelegramMessage(daily)).sent);
    r.push((await sendTelegramMessage(weekly)).sent);
    r.push((await sendTelegramMessage(stats.text)).sent);
    r.push((await sendTelegramMessage(findReply.text)).sent);
    r.push((await sendTelegramMessage(rev7.text, { photoUrl: rev7.photoUrl })).sent);
    r.push((await sendTelegramMessage(churn.text)).sent);
    r.push((await sendTelegramMessage(trialCard)).sent);
    r.push((await sendTelegramMessage(convCard)).sent);
    r.push((await notifyTelegramPurchase({
      eventType: 'purchase', platform: 'Polar',
      user: { id: 't3', name: 'Cara Test', email: 'cara@example.com', country: 'Kenya' },
      amount: 49, currency: 'USD', product: 'Learnrithm Pro Yearly', planType: 'charged_yearly',
    })).sent);
    check('live: all 10 messages delivered', r.every(Boolean), true);
  } else {
    console.log('── Live sends skipped (--no-send) ──');
  }

  console.log(`\n${failures === 0 ? '🎉 ALL CHECKS PASSED' : '💥 FAILURES'}: ${checks - failures}/${checks} passed${DO_SEND ? ' (live messages sent)' : ''}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('E2E FAILED:', e);
  process.exit(1);
});
