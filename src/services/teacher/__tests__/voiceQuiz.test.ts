import { describe, it, expect, vi, beforeEach } from "vitest";

const { getAllowance, mintCartesiaToken } = vi.hoisted(() => ({ getAllowance: vi.fn(), mintCartesiaToken: vi.fn() }));
vi.mock("@/services/teacher/access", async (orig) => ({ ...(await orig<object>()), getAllowance }));
vi.mock("@/services/teacher/cartesia", async (orig) => ({ ...(await orig<object>()), mintCartesiaToken }));

import { teacherVoiceHandler, VOICE_QUIZ_TOKEN_SECONDS } from "@/controllers/teacher-controller";

function fakeRes() {
  const res = { statusCode: 200, body: undefined as unknown, status(c: number) { res.statusCode = c; return res; }, json(b: unknown) { res.body = b; return res; } };
  return res;
}
const call = async (user: object) => {
  const res = fakeRes();
  await teacherVoiceHandler({ user } as never, res as never);
  return res;
};

beforeEach(() => {
  getAllowance.mockReset();
  mintCartesiaToken.mockReset();
});

describe("POST /teacher/voice (quiz voice)", () => {
  it("gives the student's country voice and a 30-minute token", async () => {
    getAllowance.mockResolvedValue({ free: true, totalSeconds: 1800 });
    mintCartesiaToken.mockResolvedValue({ token: "tok", expiresAtMs: 123 });
    const res = await call({ id: "u1", country: "DE", language: "de" });
    expect(res.statusCode).toBe(200);
    expect(mintCartesiaToken).toHaveBeenCalledWith(VOICE_QUIZ_TOKEN_SECONDS);
    const body = res.body as { voice: { language: string; ttsModel: string }; cartesia: { token: string } };
    expect(body.voice.language).toBe("de");
    expect(body.voice.ttsModel).toBeTruthy();
    expect(body.cartesia.token).toBe("tok");
  });

  it("refuses when the teacher is metered and the student has no minutes", async () => {
    getAllowance.mockResolvedValue({ free: false, totalSeconds: 0 });
    const res = await call({ id: "u1" });
    expect(res.statusCode).toBe(402);
    expect(mintCartesiaToken).not.toHaveBeenCalled();
  });

  it("says the voice is unavailable when Cartesia fails, without leaking details", async () => {
    getAllowance.mockResolvedValue({ free: true, totalSeconds: 1800 });
    mintCartesiaToken.mockRejectedValue(new Error("boom secret"));
    const res = await call({ id: "u1" });
    expect(res.statusCode).toBe(502);
    expect(JSON.stringify(res.body)).not.toContain("secret");
  });
});
