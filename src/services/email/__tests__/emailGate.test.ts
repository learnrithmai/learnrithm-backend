/**
 * Unit tests for the email send gate (deliverability recovery) and the
 * signed unsubscribe tokens. Pure logic — no SMTP, no DB.
 */
import { describe, it, expect, afterEach } from "vitest";
import { evaluateSend, isEssentialOnlyMode } from "../emailGate";
import { makeUnsubToken, verifyUnsubToken } from "../unsubscribeToken";

const base = { hardSuppressed: false, unsubscribed: false, essentialOnly: true };

describe("emailGate.evaluateSend — essential-only recovery mode", () => {
  it("allows essential mail", () => {
    expect(evaluateSend("essential", base).allow).toBe(true);
  });

  it("allows internal (team-inbox) mail", () => {
    expect(evaluateSend("internal", base).allow).toBe(true);
  });

  it("suppresses standard mail (Jerry/teacher pool, assignments, partner mail)", () => {
    const d = evaluateSend("standard", base);
    expect(d.allow).toBe(false);
    expect(d.reason).toContain("essential-only");
  });

  it("resumes standard mail when the switch is off", () => {
    expect(evaluateSend("standard", { ...base, essentialOnly: false }).allow).toBe(true);
  });
});

describe("emailGate.evaluateSend — suppression layers", () => {
  it("bounce/complaint suppression blocks EVERY kind — even essential", () => {
    const opts = { ...base, hardSuppressed: true };
    expect(evaluateSend("essential", opts).allow).toBe(false);
    expect(evaluateSend("standard", opts).allow).toBe(false);
  });

  it("unsubscribe blocks non-essential only (password resets still deliver)", () => {
    const opts = { ...base, unsubscribed: true };
    expect(evaluateSend("essential", opts).allow).toBe(true);
    expect(evaluateSend("standard", opts).allow).toBe(false);
    expect(evaluateSend("standard", opts).reason).toContain("unsubscribed");
  });

  it("hard suppression wins over unsubscribe", () => {
    const d = evaluateSend("essential", { ...base, hardSuppressed: true, unsubscribed: true });
    expect(d.allow).toBe(false);
    expect(d.reason).toContain("bounce/complaint");
  });
});

describe("EMAIL_ESSENTIAL_ONLY switch", () => {
  const ORIGINAL = process.env.EMAIL_ESSENTIAL_ONLY;

  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.EMAIL_ESSENTIAL_ONLY;
    else process.env.EMAIL_ESSENTIAL_ONLY = ORIGINAL;
  });

  it("defaults ON when unset", () => {
    delete process.env.EMAIL_ESSENTIAL_ONLY;
    expect(isEssentialOnlyMode()).toBe(true);
  });

  it("is OFF when set to false", () => {
    process.env.EMAIL_ESSENTIAL_ONLY = "false";
    expect(isEssentialOnlyMode()).toBe(false);
  });

  it("stays ON for any other value", () => {
    process.env.EMAIL_ESSENTIAL_ONLY = "yes";
    expect(isEssentialOnlyMode()).toBe(true);
  });
});

describe("unsubscribe tokens", () => {
  it("round-trips a valid email+token pair", () => {
    const token = makeUnsubToken("Student@Example.com ");
    expect(verifyUnsubToken("student@example.com", token)).toBe(true);
    // normalization-insensitive: same mailbox, different casing/whitespace
    expect(verifyUnsubToken("  STUDENT@example.com", token)).toBe(true);
  });

  it("rejects tampered tokens and mismatched emails", () => {
    const token = makeUnsubToken("a@b.com");
    expect(verifyUnsubToken("a@b.com", `${token}0`)).toBe(false);
    expect(verifyUnsubToken("other@b.com", token)).toBe(false);
    expect(verifyUnsubToken("a@b.com", "")).toBe(false);
  });
});
