/**
 * Who may use the AI Teacher, and for how long. Everything is decided and
 * counted on the server; the browser only ever learns how many seconds it has.
 *
 * Order minutes are spent in: free taster (once per account) → Pro monthly
 * minutes → tutor credits (the same credits as Olivia, at TEACHER_MINUTES_PER_CREDIT
 * teacher minutes per credit, because the teacher costs a fraction of the avatar).
 * The numbers are env-tunable and await the founder's sign-off.
 */
import { consumeCredits, getBalance, hasLedgerEntry } from "@/services/avatar/creditService";
import { getUnifiedSubscriptionStatus, type SafeUser } from "@/utils/paymentUtils";
import { addUsage, getUsage, type TeacherBilling, type TeacherUsageDoc } from "./teacherStore";

const num = (name: string, fallback: number) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v >= 0 ? v : fallback;
};

/**
 * While the AI Teacher is free for everyone (the founder's call, for now), nobody is
 * blocked and nothing is charged; classes are still timed and capped per session.
 * Set TEACHER_FREE_FOR_ALL=false to switch the allowance below back on.
 */
export const teacherFreeForAll = () => process.env.TEACHER_FREE_FOR_ALL !== "false";

export const teacherLimits = () => ({
  freeForAll: teacherFreeForAll(),
  freeMinutes: num("TEACHER_FREE_MINUTES", 10),
  proMonthlyMinutes: num("TEACHER_PRO_MONTHLY_MINUTES", 120),
  minutesPerCredit: Math.max(1, num("TEACHER_MINUTES_PER_CREDIT", 3)),
  maxSessionMinutes: Math.max(1, num("TEACHER_MAX_SESSION_MINUTES", 30)),
  /** The first seconds of a class are never billed (mic checks, a wrong tap). */
  graceSeconds: num("TEACHER_GRACE_SECONDS", 20),
});

export interface TeacherAllowance {
  /** True while the teacher is free for everyone: no minutes to show, nothing charged. */
  free?: boolean;
  isPro: boolean;
  freeSecondsLeft: number;
  proSecondsLeft: number;
  credits: number;
  creditSeconds: number;
  totalSeconds: number;
}

export const monthKey = (ms: number) => new Date(ms).toISOString().slice(0, 7);

export function computeAllowance(
  usage: TeacherUsageDoc,
  isPro: boolean,
  credits: number,
  nowMs: number,
): TeacherAllowance {
  const l = teacherLimits();
  const freeSecondsLeft = Math.max(0, l.freeMinutes * 60 - usage.freeUsedSeconds);
  const proUsed = usage.proMonth === monthKey(nowMs) ? usage.proUsedSeconds : 0;
  const proSecondsLeft = isPro ? Math.max(0, l.proMonthlyMinutes * 60 - proUsed) : 0;
  const creditSeconds = Math.max(0, Math.floor(credits)) * l.minutesPerCredit * 60;
  return {
    isPro,
    freeSecondsLeft,
    proSecondsLeft,
    credits,
    creditSeconds,
    totalSeconds: freeSecondsLeft + proSecondsLeft + creditSeconds,
  };
}

export async function getAllowance(user: SafeUser, nowMs = Date.now()): Promise<TeacherAllowance> {
  if (teacherFreeForAll()) return freeAllowance();
  const [usage, sub, credits] = await Promise.all([
    getUsage(user.id),
    getUnifiedSubscriptionStatus(user).catch(() => ({ isPro: false })),
    getBalance(user.id),
  ]);
  return computeAllowance(usage, Boolean(sub.isPro), credits, nowMs);
}

/** Enough for any one class; the per-session cap still applies. */
export function freeAllowance(): TeacherAllowance {
  const seconds = Math.max(teacherLimits().maxSessionMinutes, 60) * 60;
  return { free: true, isPro: false, freeSecondsLeft: seconds, proSecondsLeft: 0, credits: 0, creditSeconds: 0, totalSeconds: seconds };
}

/** Seconds actually billable: from start to the last sign of life (+ a short tail), capped, minus grace. */
export function billableSeconds(s: { startedAtMs: number; lastSeenAtMs: number; capSeconds: number }, endedAtMs: number): number {
  const l = teacherLimits();
  const lastAlive = Math.min(endedAtMs, s.lastSeenAtMs + 45_000);
  const raw = Math.max(0, Math.round((lastAlive - s.startedAtMs) / 1000));
  const capped = Math.min(raw, s.capSeconds);
  return capped <= l.graceSeconds ? 0 : capped;
}

/** Split used seconds over free → Pro → credits. Pure; `charge` applies it. */
export function splitUsage(usedSeconds: number, a: TeacherAllowance): Omit<TeacherBilling, "usedSeconds"> & { creditSeconds: number } {
  const l = teacherLimits();
  let left = usedSeconds;
  const freeSeconds = Math.min(left, a.freeSecondsLeft);
  left -= freeSeconds;
  const proSeconds = Math.min(left, a.proSecondsLeft);
  left -= proSeconds;
  const creditSeconds = left;
  const creditsCharged = creditSeconds > 0 ? Math.ceil(creditSeconds / (l.minutesPerCredit * 60)) : 0;
  return { freeSeconds, proSeconds, creditSeconds, creditsCharged: Math.min(creditsCharged, Math.floor(a.credits)) };
}

/** Charge a closed session. Idempotent for credits via the ledger reason `teacher:<sessionId>`. */
export async function charge(
  user: SafeUser,
  sessionId: string,
  usedSeconds: number,
  nowMs = Date.now(),
): Promise<TeacherBilling> {
  if (teacherFreeForAll()) return { usedSeconds, freeSeconds: 0, proSeconds: 0, creditsCharged: 0 };
  const allowance = await getAllowance(user, nowMs);
  const split = splitUsage(usedSeconds, allowance);
  if (split.freeSeconds || split.proSeconds) {
    await addUsage(user.id, { freeSeconds: split.freeSeconds, proSeconds: split.proSeconds, month: monthKey(nowMs) });
  }
  let creditsCharged = 0;
  if (split.creditsCharged > 0) {
    const reason = `teacher:${sessionId}`;
    if (!(await hasLedgerEntry(user.id, "CONSUME", reason))) {
      const res = await consumeCredits({ userId: user.id, amount: split.creditsCharged, reason });
      creditsCharged = res.consumed ? split.creditsCharged : 0;
    }
  }
  return { usedSeconds, freeSeconds: split.freeSeconds, proSeconds: split.proSeconds, creditsCharged };
}
