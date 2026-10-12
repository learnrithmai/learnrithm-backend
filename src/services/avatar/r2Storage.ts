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
  putAvatar(userId: string, buffer: Buffer, mimetype: string): Promise<string>;
}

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
    async putAvatar(userId: string, buffer: Buffer, mimetype: string): Promise<string> {
      const ext = EXT_BY_MIME[mimetype] || "jpg";
      const key = `avatars/${userId}-${Date.now()}.${ext}`;
      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: buffer,
          ContentType: mimetype,
          CacheControl: "public, max-age=31536000, immutable",
        })
      );
      return `${publicBase}/${key}`;
    },
  };
}

/** Shared instance; null until the R2 env vars are configured. */
const r2Storage = createR2Storage();
export default r2Storage;
