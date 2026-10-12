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

  it("builds a storage that returns a named public avatar URL with user metadata", async () => {
    const storage = createR2Storage(FULL_ENV as unknown as NodeJS.ProcessEnv);
    expect(storage).not.toBeNull();

    const url = await storage!.putAvatar({
      userId: "user123",
      buffer: Buffer.from("x"),
      mimetype: "image/jpeg",
      name: "Peter Okafor",
      email: "peter@learnrithm.com",
      country: "Nigeria",
    });

    // key: avatars/<id>-<name-slug>-<ts>.<ext>
    expect(url).toMatch(/^https:\/\/files\.learnrithm\.com\/avatars\/user123-peter-okafor-\d+\.jpg$/);
    // the bytes actually went to R2 with the right bucket/key/content-type
    expect(sendMock).toHaveBeenCalledTimes(1);
    const command = sendMock.mock.calls[0][0];
    expect(command.input.Bucket).toBe("learnrithm-uploads");
    expect(command.input.Key).toMatch(/^avatars\/user123-peter-okafor-\d+\.jpg$/);
    expect(command.input.ContentType).toBe("image/jpeg");
    expect(command.input.CacheControl).toContain("immutable");
    // user metadata rides on the object (x-amz-meta-*)
    expect(command.input.Metadata).toMatchObject({
      "user-id": "user123",
      "user-name": encodeURIComponent("Peter Okafor"),
      "user-email": "peter@learnrithm.com",
      "user-country": "Nigeria",
    });
  });

  it("maps png/webp mimes and falls back to jpg for unknown mimes", async () => {
    const storage = createR2Storage(FULL_ENV as unknown as NodeJS.ProcessEnv)!;

    const png = await storage.putAvatar({ userId: "u", buffer: Buffer.from("x"), mimetype: "image/png" });
    expect(png).toMatch(/-user-\d+\.png$/);

    const webp = await storage.putAvatar({ userId: "u", buffer: Buffer.from("x"), mimetype: "image/webp" });
    expect(webp).toMatch(/\.webp$/);

    const unknown = await storage.putAvatar({ userId: "u", buffer: Buffer.from("x"), mimetype: "image/heic" });
    expect(unknown).toMatch(/\.jpg$/);
  });

  it("handles missing/unicode names safely in the key and metadata", async () => {
    const storage = createR2Storage(FULL_ENV as unknown as NodeJS.ProcessEnv)!;

    const noName = await storage.putAvatar({ userId: "u1", buffer: Buffer.from("x"), mimetype: "image/jpeg" });
    expect(noName).toMatch(/avatars\/u1-user-\d+\.jpg$/);

    const unicode = await storage.putAvatar({
      userId: "u2", buffer: Buffer.from("x"), mimetype: "image/jpeg",
      name: "Adéwálé Ö",
      email: "a@b.c",
    });
    expect(unicode).toMatch(/avatars\/u2-[a-z0-9-]+-\d+\.jpg$/);
    expect(decodeURIComponent(sendMock.mock.calls.at(-1)![0].input.Metadata["user-name"])).toBe("Adéwálé Ö");
  });

  it("sanitizes trailing slashes in R2_PUBLIC_BASE", async () => {
    const storage = createR2Storage({
      ...FULL_ENV,
      R2_PUBLIC_BASE: "https://files.learnrithm.com///",
    } as unknown as NodeJS.ProcessEnv)!;

    const url = await storage.putAvatar({ userId: "u", buffer: Buffer.from("x"), mimetype: "image/png" });
    expect(url).not.toMatch(/\/{2,}avatars/);
  });
});
