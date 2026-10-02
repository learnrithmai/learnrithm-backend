import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/config/db/prisma", () => ({ __esModule: true, default: { course: { findFirst: vi.fn() } } }));
vi.mock("@/services/avatar/creditService", () => ({
  getBalance: vi.fn(),
  consumeCredits: vi.fn(),
  grantCredits: vi.fn(),
  hasLedgerEntry: vi.fn(),
  findReservation: vi.fn(),
}));
vi.mock("@/services/avatar/anamService", () => ({
  buildTutorSystemPrompt: vi.fn(() => "PROMPT"),
  TUTOR_INITIAL_MESSAGE: vi.fn(() => "HELLO"),
  mintTutorSessionToken: vi.fn(),
  AnamError: class extends Error {},
}));
vi.mock("@/services/avatar/lessonResolver", () => ({ findLessonForAvatar: vi.fn() }));
vi.mock("@/services/course/adaptive/learnerContextService", () => ({ buildLearnerContext: vi.fn() }));

import { getBalance, consumeCredits, grantCredits, findReservation, hasLedgerEntry } from "@/services/avatar/creditService";
import { mintTutorSessionToken } from "@/services/avatar/anamService";
import { findLessonForAvatar } from "@/services/avatar/lessonResolver";
import prisma from "@/config/db/prisma";
import { getCreditsHandler, startTutorSessionHandler, settleTutorSessionHandler } from "../avatar-controller";

const res = () => {
  const r: any = { statusCode: 0, body: {} };
  r.status = vi.fn((c: number) => { r.statusCode = c; return r; });
  r.json = vi.fn((b: any) => { r.body = b; return r; });
  return r;
};
const reqWith = (user: any, body: any) => ({ user, body } as any);

beforeEach(() => vi.clearAllMocks());

describe("getCreditsHandler", () => {
  it("returns the balance", async () => {
    (getBalance as any).mockResolvedValue(12);
    const r = res();
    await getCreditsHandler(reqWith({ id: "u1", email: "e@x.com" }, {}), r);
    expect(r.body).toEqual({ success: true, balance: 12 });
  });
});

describe("startTutorSessionHandler", () => {
  const user = { id: "u1", email: "e@x.com" };
  const body = { courseId: "c1", lessonId: "lesson-0-0" };

  it("rejects with 404 when the lesson cannot be resolved", async () => {
    (prisma.course.findFirst as any).mockResolvedValue({ id: "c1", content: "{}", metadata: {} });
    (findLessonForAvatar as any).mockReturnValue(null);
    const r = res();
    await startTutorSessionHandler(reqWith(user, body), r);
    expect(r.statusCode).toBe(404);
  });

  it("rejects with 402 when balance is zero — works identically for free and Pro users", async () => {
    (prisma.course.findFirst as any).mockResolvedValue({ id: "c1", content: "{}", metadata: {} });
    (findLessonForAvatar as any).mockReturnValue({ id: "lesson-0-0", title: "T", content: "C" });
    (getBalance as any).mockResolvedValue(0);
    const r = res();
    await startTutorSessionHandler(reqWith(user, body), r);
    expect(r.statusCode).toBe(402);
    expect(r.body.error).toMatch(/credits/i);
  });

  it("mints with reserved = min(balance, 10) and returns token + reservation", async () => {
    (prisma.course.findFirst as any).mockResolvedValue({ id: "c1", content: "{}", metadata: {} });
    (findLessonForAvatar as any).mockReturnValue({ id: "lesson-0-0", title: "T", content: "C" });
    (getBalance as any).mockResolvedValue(4);
    (consumeCredits as any).mockResolvedValue({ consumed: true, balanceAfter: 0 });
    (mintTutorSessionToken as any).mockResolvedValue("jwt-xyz");
    const r = res();
    await startTutorSessionHandler(reqWith(user, body), r);
    expect(consumeCredits).toHaveBeenCalledWith(expect.objectContaining({ amount: 4 }));
    expect(mintTutorSessionToken).toHaveBeenCalledWith(expect.objectContaining({ reservedCredits: 4 }));
    expect(r.body).toMatchObject({ success: true, sessionToken: "jwt-xyz", reservedCredits: 4 });
    expect(r.body.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(r.body.sessionStartedAt).toBeTypeOf("number");
  });

  it("refunds the reservation if the Anam mint fails", async () => {
    (prisma.course.findFirst as any).mockResolvedValue({ id: "c1", content: "{}", metadata: {} });
    (findLessonForAvatar as any).mockReturnValue({ id: "lesson-0-0", title: "T", content: "C" });
    (getBalance as any).mockResolvedValue(4);
    (consumeCredits as any).mockResolvedValue({ consumed: true, balanceAfter: 0 });
    (mintTutorSessionToken as any).mockRejectedValue(new Error("Anam session-token failed (429)"));
    const r = res();
    await startTutorSessionHandler(reqWith(user, body), r);
    expect(r.statusCode).toBe(502);
    expect(grantCredits).toHaveBeenCalledWith(expect.objectContaining({ amount: 4, type: "ADJUST", reason: expect.stringContaining("refund") }));
  });
});

describe("settleTutorSessionHandler", () => {
  const user = { id: "u1", email: "e@x.com" };

  it("refunds unused minutes from the RESERVATION row's server timestamp, clamped", async () => {
    // reservation minted 3.6 min ago for 10 credits → billable = 3.6min − 30s
    // grace ≈ 3.1 min → used 4 → refund 6
    // (3.5 min would sit exactly ON the grace boundary — 180.0s billable — and flake)
    (findReservation as any).mockResolvedValue({
      id: "l1", amount: -10, createdAt: new Date(Date.now() - 3.6 * 60 * 1000), reason: "session:s1",
    });
    (hasLedgerEntry as any).mockResolvedValue(false);
    const r = res();
    await settleTutorSessionHandler(reqWith(user, { sessionId: "s1" }), r);
    expect(grantCredits).toHaveBeenCalledWith(expect.objectContaining({ amount: 6, type: "ADJUST", reason: "refund:s1" }));
    expect(r.body).toMatchObject({ success: true, refunded: 6, minutesUsed: 4 });
  });

  it("charges nothing for sessions that end within the 30s connection grace (crashes/quick bail-outs)", async () => {
    // 10s elapsed → inside grace → full refund. A failed connect must never
    // cost the user a credit (live incident 2026-10-02: 3.4s = 1 credit).
    (findReservation as any).mockResolvedValue({
      id: "l1", amount: -10, createdAt: new Date(Date.now() - 10 * 1000), reason: "session:s3",
    });
    (hasLedgerEntry as any).mockResolvedValue(false);
    const r = res();
    await settleTutorSessionHandler(reqWith(user, { sessionId: "s3" }), r);
    expect(grantCredits).toHaveBeenCalledWith(expect.objectContaining({ amount: 10, type: "ADJUST", reason: "refund:s3" }));
    expect(r.body).toMatchObject({ success: true, refunded: 10, minutesUsed: 0 });
  });

  it("404s for an unknown sessionId — no refunds without a real reservation", async () => {
    (findReservation as any).mockResolvedValue(null);
    const r = res();
    await settleTutorSessionHandler(reqWith(user, { sessionId: "nope" }), r);
    expect(r.statusCode).toBe(404);
    expect(grantCredits).not.toHaveBeenCalled();
  });

  it("is idempotent — a replayed settle never refunds twice", async () => {
    (findReservation as any).mockResolvedValue({
      id: "l1", amount: -10, createdAt: new Date(Date.now() - 3.5 * 60 * 1000), reason: "session:s1",
    });
    (hasLedgerEntry as any).mockResolvedValue(true);
    const r = res();
    await settleTutorSessionHandler(reqWith(user, { sessionId: "s1" }), r);
    expect(grantCredits).not.toHaveBeenCalled();
    expect(r.body).toMatchObject({ success: true, refunded: 0, alreadySettled: true });
  });

  it("refunds 0 when the reservation was fully used (or exceeded)", async () => {
    (findReservation as any).mockResolvedValue({
      id: "l1", amount: -3, createdAt: new Date(Date.now() - 30 * 60 * 1000), reason: "session:s2",
    });
    (hasLedgerEntry as any).mockResolvedValue(false);
    const r = res();
    await settleTutorSessionHandler(reqWith(user, { sessionId: "s2" }), r);
    expect(grantCredits).not.toHaveBeenCalled();
    expect(r.body).toMatchObject({ success: true, refunded: 0, minutesUsed: 3 });
  });

  it("rejects a malformed sessionId with 400", async () => {
    const r = res();
    await settleTutorSessionHandler(reqWith(user, { sessionId: "'; DROP TABLE" }), r);
    expect(r.statusCode).toBe(400);
  });
});
