import { describe, it, expect, vi, beforeEach } from "vitest";

// vi.hoisted: the vi.mock factory below is hoisted above these declarations,
// so plain consts would hit the TDZ ("Cannot access 'updateMany' before
// initialization") the moment the mocked module is imported at load time.
const { updateMany, upsert, findUnique, create, findFirst } = vi.hoisted(() => ({
  updateMany: vi.fn(),
  upsert: vi.fn(),
  findUnique: vi.fn(),
  create: vi.fn(),
  findFirst: vi.fn(),
}));
vi.mock("@/config/db/prisma", () => ({
  __esModule: true,
  default: {
    userCreditBalance: { updateMany, upsert, findUnique },
    creditLedger: { create, findFirst },
  },
}));

import { getBalance, grantCredits, consumeCredits, findReservation, clawbackCredits } from "../creditService";

beforeEach(() => vi.clearAllMocks());

describe("getBalance", () => {
  it("returns 0 for a user with no balance row", async () => {
    findUnique.mockResolvedValue(null);
    expect(await getBalance("u1")).toBe(0);
  });
  it("returns the stored balance", async () => {
    findUnique.mockResolvedValue({ balance: 7 });
    expect(await getBalance("u1")).toBe(7);
  });
});

describe("grantCredits", () => {
  it("upserts the balance and appends a ledger entry with balanceAfter", async () => {
    upsert.mockResolvedValue({ balance: 10 });
    await grantCredits({ userId: "u1", amount: 10, type: "PURCHASE", reason: "rc:credits_10" });
    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { userId: "u1" },
      create: { userId: "u1", balance: 10, lastGrantedAt: expect.any(Date) },
      update: { balance: { increment: 10 } },
    }));
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      data: { userId: "u1", type: "PURCHASE", amount: 10, balanceAfter: 10, reason: "rc:credits_10" },
    }));
  });

  it("recovers from a P2002 race on the concurrent first-ever grant (updateMany+findUnique fallback), ledger row still written", async () => {
    // Two concurrent first grants: this one loses the upsert create race.
    upsert.mockRejectedValueOnce({ code: "P2002" });
    updateMany.mockResolvedValue({ count: 1 });
    findUnique.mockResolvedValue({ balance: 12 });

    await grantCredits({ userId: "u1", amount: 10, type: "PURCHASE", reason: "rc:credits_10" });

    expect(updateMany).toHaveBeenCalledWith({
      where: { userId: "u1" },
      data: { balance: { increment: 10 } },
    });
    expect(findUnique).toHaveBeenCalledWith({ where: { userId: "u1" } });
    // The PAID grant still lands in the append-only ledger with the right balanceAfter.
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      data: { userId: "u1", type: "PURCHASE", amount: 10, balanceAfter: 12, reason: "rc:credits_10" },
    }));
  });

  it("rethrows non-P2002 upsert errors (no silent grant drops for real failures)", async () => {
    upsert.mockRejectedValueOnce(new Error("mongo connection lost"));
    await expect(
      grantCredits({ userId: "u1", amount: 10, type: "PURCHASE", reason: "rc:credits_10" })
    ).rejects.toThrow("mongo connection lost");
    expect(updateMany).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });
});

describe("consumeCredits (atomic reserve)", () => {
  it("consumes atomically when balance is sufficient", async () => {
    updateMany.mockResolvedValue({ count: 1 });
    findUnique.mockResolvedValue({ balance: 3 });
    const ok = await consumeCredits({ userId: "u1", amount: 5, reason: "session:abc" });
    expect(ok).toEqual({ consumed: true, balanceAfter: 3 });
    expect(updateMany).toHaveBeenCalledWith({
      where: { userId: "u1", balance: { gte: 5 } },
      data: { balance: { decrement: 5 } },
    });
  });
  it("refuses when balance is insufficient (no partial consumption)", async () => {
    updateMany.mockResolvedValue({ count: 0 });
    const ok = await consumeCredits({ userId: "u1", amount: 5, reason: "session:abc" });
    expect(ok).toEqual({ consumed: false });
    expect(create).not.toHaveBeenCalled();
  });
});

describe("findReservation", () => {
  it("looks up the CONSUME row by session reason", async () => {
    findFirst.mockResolvedValue({ id: "l1", amount: -10, createdAt: new Date() });
    const row = await findReservation("u1", "abc");
    expect(findFirst).toHaveBeenCalledWith({ where: { userId: "u1", type: "CONSUME", reason: "session:abc" } });
    expect(row!.id).toBe("l1");
  });
});

describe("clawbackCredits (store refunds)", () => {
  it("removes up to the refunded amount when balance covers it", async () => {
    findUnique.mockResolvedValueOnce({ balance: 10 }).mockResolvedValueOnce({ balance: 0 });
    updateMany.mockResolvedValue({ count: 1 });
    const out = await clawbackCredits({ userId: "u1", amount: 10, reason: "rc-refund:credits_10" });
    expect(out).toEqual({ removed: 10, shortfall: 0 });
    expect(updateMany).toHaveBeenCalledWith({
      where: { userId: "u1", balance: { gte: 10 } },
      data: { balance: { decrement: 10 } },
    });
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ type: "ADJUST", amount: -10, balanceAfter: 0, reason: "clawback:rc-refund:credits_10" }),
    }));
  });
  it("floors at zero and records the shortfall as debt when credits were already spent", async () => {
    findUnique.mockResolvedValueOnce({ balance: 3 }).mockResolvedValueOnce({ balance: 0 });
    const out = await clawbackCredits({ userId: "u1", amount: 10, reason: "rc-refund:credits_10" });
    expect(out).toEqual({ removed: 3, shortfall: 7 });
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ amount: -3, reason: "clawback:rc-refund:credits_10" }),
    }));
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ amount: 0, reason: "shortfall:7:rc-refund:credits_10" }),
    }));
  });
});
