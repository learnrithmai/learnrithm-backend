/**
 * Homework photos: accepted only as a data: URL of a real JPEG, PNG or WebP
 * (checked by the file's own bytes, not the label), at most 4 MB. Photos are
 * passed to the model for that turn and never stored.
 */
const MAX_BYTES = 4 * 1024 * 1024;

export class ImageError extends Error {}

export function checkHomeworkImage(dataUrl: string): string {
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!m) throw new ImageError("The photo must be a JPEG, PNG or WebP image.");
  const bytes = Buffer.from(m[2], "base64");
  if (bytes.length > MAX_BYTES) throw new ImageError("The photo is too large (4 MB at most).");
  const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  const png = bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const webp = bytes.subarray(0, 4).toString("latin1") === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP";
  const kind = jpeg ? "image/jpeg" : png ? "image/png" : webp ? "image/webp" : null;
  if (!kind) throw new ImageError("That file is not a photo we can read.");
  // Re-label by the real type so the model is never told something false.
  return `data:${kind};base64,${m[2]}`;
}
