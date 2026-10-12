/**
 * Cloudflare R2 avatar storage.
 *
 * Stores profile images in the `learnrithm-uploads` R2 bucket and returns a
 * public URL — the URL (not the bytes) is what lands in Mongo `user.image`,
 * so /user/me payloads stay tiny instead of carrying a multi-MB base64 blob.
 *
 * Requires (backend env):
 *   R2_ACCOUNT_ID      Cloudflare account id (endpoint: https://<id>.r2.cloudflarestorage.com)
 *   R2_ACCESS_KEY_ID   R2 API token access key (Dashboard → R2 → Manage API tokens)
 *   R2_SECRET_ACCESS_KEY
 *   R2_BUCKET          default: learnrithm-uploads
 *   R2_PUBLIC_BASE     public base URL, e.g. https://files.learnrithm.com
 *                      (bucket → public access via custom domain or r2.dev)
 *
 * Graceful degradation: when the env is absent/unset the factory returns null
 * and callers fall back to the legacy base64 path — nothing breaks before the
 * credentials are configured.
 */
import { S3Client, PutObjectCommand } from "@aws-sdk/client-S3";

export interface R2Storage {
  putAvatar(input: {
    userId: string;
    buffer: Buffer;
    mimetype: string;
    /** Shown in the object key: avatars/<id>-<name>-<ts>.<ext> */
    name?: string | null;
    email?: string | null;
    country?: string | null;
  }): Promise<string>;
}

/** Filesystem/key-safe slug: lowercase, alphanumerics + dashes, capped. */
function slugify(value: string | null | undefined, maxLen = 40): string {
  const slug = (value || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLen)
    .replace(/-+$/g, "");
  return slug || "user";
}

/** Header-safe metadata: strip control chars/newlines (header injection),
 *  keep readable ASCII (emails, countries) as-is. */
const metaPlain = (v: string | null | undefined): string | undefined => {
  const t = v?.trim();
  return t ? t.replace(/[\r\n-]/g, "") : undefined;
};
/** Names can be unicode — percent-encode so the header stays latin-1 safe. */
const metaEncoded = (v: string | null | undefined): string | undefined => {
  const t = v?.trim();
  return t ? encodeURIComponent(t) : undefined;
};

const EXT_BY_MIME: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
};

export function createR2Storage(env: NodeJS.ProcessEnv = process.env): R2Storage | null {
  const accountId = env.R2_ACCOUNT_ID;
  const accessKeyId = env.R2_ACCESS_KEY_ID;
  const secretAccessKey = env.R2_SECRET_ACCESS_KEY;
  const bucket = env.R2_BUCKET || "learnrithm-uploads";
  const publicBase = (env.R2_PUBLIC_BASE || "").replace(/\/+$/, "");

  if (!accountId || !accessKeyId || !secretAccessKey || !publicBase) {
    return null;
  }

  const client = new S3Client({
    region: "auto",
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId, secretAccessKey },
  });

  return {
    async putAvatar(input: {
      userId: string;
      buffer: Buffer;
      mimetype: string;
      name?: string | null;
      email?: string | null;
      country?: string | null;
    }): Promise<string> {
      const ext = EXT_BY_MIME[input.mimetype] || "jpg";
      const key = `avatars/${input.userId}-${slugify(input.name)}-${Date.now()}.${ext}`;
      // Object metadata (surfaced as x-amz-meta-* headers) — who this
      // avatar belongs to, without touching Mongo.
      const Metadata: Record<string, string> = { "user-id": input.userId };
      const userName = metaEncoded(input.name);
      const userEmail = metaPlain(input.email);
      const userCountry = metaPlain(input.country);
      if (userName) Metadata["user-name"] = userName;
      if (userEmail) Metadata["user-email"] = userEmail;
      if (userCountry) Metadata["user-country"] = userCountry;

      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: input.buffer,
          ContentType: input.mimetype,
          CacheControl: "public, max-age=31536000, immutable",
          Metadata,
        })
      );
      return `${publicBase}/${key}`;
    },
  };
}

/** Shared instance; null until the R2 env vars are configured. */
const r2Storage = createR2Storage();
export default r2Storage;
