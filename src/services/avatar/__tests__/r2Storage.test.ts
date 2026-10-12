/**
 * R2 avatar storage tests — key/URL shape, mime mapping, and the graceful
 * null when the env is not configured (legacy base64 fallback then applies).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const sendMock = vi.hoisted(() => vi.fn());

vi.mock("@aws-sdk/client-S3", () => ({
  S3Client: vi.fn().mockImplementation(() => ({ send: sendMock })),
  PutObjectCommand: vi.fn().mockImplementation((input: unknown) => ({ input })),
}));

import { createR2Storage } from "../r2Storage";

const FULL_ENV = {
  R2_ACCOUNT_ID: "acct123",
  R2_ACCESS_KEY_ID: "key",
  R2_SECRET_ACCESS_KEY: "secret",
  R2_BUCKET: "learnrithm-uploads",
  R2_PUBLIC_BASE: "https://files.learnrithm.com",
};

describe("createR2Storage", () => {
  beforeEach(() => {
    sendMock.mockResolvedValue({});
  });

  it("returns null when the env is not configured (legacy base64 fallback)", () => {
    expect(createR2Storage({} as unknown as NodeJS.ProcessEnv)).toBeNull();
    expect(createR2Storage({ R2_ACCOUNT_ID: "a" } as unknown as NodeJS.ProcessEnv)).toBeNull();
  });

  it("builds a storage that returns a public avatar URL with the right key and mime", async () => {
    const storage = createR2Storage(FULL_ENV as unknown as NodeJS.ProcessEnv);
    expect(storage).not.toBeNull();

    const url = await storage!.putAvatar("user123", Buffer.from("x"), "image/jpeg");

    expect(url).toMatch(/^https:\/\/files\.learnrithm\.com\/avatars\/user123-\d+\.jpg$/);
    // the bytes actually went to R2 with the right bucket/key/content-type
    expect(sendMock).toHaveBeenCalledTimes(1);
    const command = sendMock.mock.calls[0][0];
    expect(command.input.Bucket).toBe("learnrithm-uploads");
    expect(command.input.Key).toMatch(/^avatars\/user123-\d+\.jpg$/);
    expect(command.input.ContentType).toBe("image/jpeg");
    expect(command.input.CacheControl).toContain("immutable");
  });

  it("maps png/webp mimes and falls back to jpg for unknown mimes", async () => {
    const storage = createR2Storage(FULL_ENV as unknown as NodeJS.ProcessEnv)!;

    const png = await storage.putAvatar("u", Buffer.from("x"), "image/png");
    expect(png).toMatch(/\.png$/);

    const webp = await storage.putAvatar("u", Buffer.from("x"), "image/webp");
    expect(webp).toMatch(/\.webp$/);

    const unknown = await storage.putAvatar("u", Buffer.from("x"), "image/heic");
    expect(unknown).toMatch(/\.jpg$/);
  });

  it("sanitizes trailing slashes in R2_PUBLIC_BASE", async () => {
    const storage = createR2Storage({
      ...FULL_ENV,
      R2_PUBLIC_BASE: "https://files.learnrithm.com///",
    } as unknown as NodeJS.ProcessEnv)!;

    const url = await storage.putAvatar("u", Buffer.from("x"), "image/png");
    expect(url).not.toMatch(/\/{2,}avatars/);
  });
});
