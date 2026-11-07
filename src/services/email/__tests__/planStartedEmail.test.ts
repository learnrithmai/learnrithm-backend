/**
 * Unit tests for the "plan started" transactional email.
 *
 * The SMTP transport module (@/utils/emailUtils) and the env schema are fully
 * mocked — no SMTP, no DB, no nodemailer instantiation. Asserts: subject
 * building (plan label + community suffix), formatted end date, no-op when
 * the transport env is missing, and never throwing when the transport rejects.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  // Mutable so each test can flip the transport-configured state.
  mockEnv: { EMAIL_SMTP_PASSWORD: "real-smtp-secret", NODE_ENV: "test" } as Record<string, string>,
  mockSendEmail: vi.fn(),
}));

vi.mock("@/validations/envSchema", () => ({ ENV: h.mockEnv }));

vi.mock("@/utils/emailUtils", () => ({
  sendEmail: h.mockSendEmail,
  createEmailTemplate: vi.fn((content: string) => `<html><body>${content}</body></html>`),
}));

vi.mock("@/utils/chalkLogger", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { sendPlanStartedEmail, default as defaultSend } from "../planStartedEmail";
import { sendEmail } from "@/utils/emailUtils";
import logger from "@/utils/chalkLogger";

const ENDS_AT = new Date("2027-11-04T12:00:00Z"); // noon UTC — same calendar day in every TZ

const baseOpts = {
  userId: "u123",
  email: "student@example.com",
  name: "Ada",
  planLabel: "yearly",
  planEndsAt: ENDS_AT,
  source: "revenuecat",
} as const;

beforeEach(() => {
  h.mockEnv.EMAIL_SMTP_PASSWORD = "real-smtp-secret";
  h.mockEnv.NODE_ENV = "test";
  h.mockSendEmail.mockReset();
  h.mockSendEmail.mockResolvedValue({ messageId: "ok" });
  vi.mocked(logger.info).mockClear();
  vi.mocked(logger.warn).mockClear();
  vi.mocked(logger.error).mockClear();
});

describe("sendPlanStartedEmail", () => {
  it("builds the subject with the plan label and the community suffix", async () => {
    await sendPlanStartedEmail({
      ...baseOpts,
      source: "community",
      communityName: "Acme Coders",
    });

    expect(h.mockSendEmail).toHaveBeenCalledTimes(1);
    const mailOptions = h.mockSendEmail.mock.calls[0]![0];
    expect(mailOptions.subject).toBe("You're on the yearly plan 🎉 via Acme Coders");
    expect(mailOptions.to).toBe("student@example.com");
  });

  it("omits the community suffix for non-community sources", async () => {
    await sendPlanStartedEmail({ ...baseOpts, source: "paystack" });

    const mailOptions = h.mockSendEmail.mock.calls[0]![0];
    expect(mailOptions.subject).toBe("You're on the yearly plan 🎉");
  });

  it("includes the formatted end date and personalizes with the name", async () => {
    await sendPlanStartedEmail(baseOpts);

    const mailOptions = h.mockSendEmail.mock.calls[0]![0];
    expect(mailOptions.html).toContain("November 4, 2027");
    expect(mailOptions.html).toContain("Hey Ada,");
    expect(mailOptions.html).toContain("yearly");
    // manage/cancel line + dashboard CTA
    expect(mailOptions.html).toContain("manage or cancel your plan anytime");
    expect(mailOptions.html).toMatch(/dashboard/);
  });

  it("falls back to a generic greeting when the name is missing", async () => {
    await sendPlanStartedEmail({ ...baseOpts, name: null });

    const mailOptions = h.mockSendEmail.mock.calls[0]![0];
    expect(mailOptions.html).toContain("Hey there,");
    expect(mailOptions.html).not.toContain("Hey null");
  });

  it("no-ops (logger.info, no send) when the transport env is missing", async () => {
    // The zod schema default sentinel = "no real transport configured".
    // tests/setup.ts runs with NODE_ENV=development (the dev-simulate
    // exemption), so simulate the production-unconfigured state here.
    const originalNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "test";
    h.mockEnv.EMAIL_SMTP_PASSWORD = "test_smtp_password";

    try {
      await sendPlanStartedEmail(baseOpts);

      expect(h.mockSendEmail).not.toHaveBeenCalled();
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("not configured"));
    } finally {
      process.env.NODE_ENV = originalNodeEnv;
    }
  });

  it("never throws when the transport rejects — logs instead", async () => {
    h.mockSendEmail.mockRejectedValue(new Error("SMTP down"));

    await expect(sendPlanStartedEmail(baseOpts)).resolves.toBeUndefined();

    expect(logger.error).toHaveBeenCalled();
    expect(vi.mocked(logger.error).mock.calls[0]![0]).toContain("Failed to send plan-started email");
  });

  it("never throws when the body build itself fails (invalid planEndsAt)", async () => {
    await expect(
      sendPlanStartedEmail({
        ...baseOpts,
        planEndsAt: new Date("not-a-date"),
      }),
    ).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalled();
  });

  it("keeps the stub's default export pointed at the same function", () => {
    expect(defaultSend).toBe(sendPlanStartedEmail);
  });
});
