/**
 * ZeptoMail (Zoho CPaaS) email-event webhook receiver.
 *
 * Zoho posts bounce / open / click / spam-complaint events here and we turn
 * them into suppressions (see services/email/emailSuppression.ts) so bad
 * addresses never get mailed again — the core of domain reputation.
 *
 * SECURITY (per Zoho CPaaS docs): every request carries a `producer-signature`
 * header `ts=<ms>; s=<urlencoded base64>; s-algorithm=HmacSHA256` where the
 * signature is HMAC-SHA256 over the URL-DECODED `data=<json>` form body using
 * the Agent's Authentication Key (our EMAIL_WEBHOOK_KEY). We verify that HMAC
 * (timing-safe) + a 10-minute timestamp window. Docs:
 * https://www.zoho.com/cpaas/help/webhooks.html#alink8
 */
import { Request, Response } from "express";
import crypto from "crypto";
import prisma from "@/config/db/prisma";
import { asyncWrapper } from "@/middleware/asyncWrapper";
import { suppressEmail } from "@/services/email/emailSuppression";
import logger from "@/utils/chalkLogger";

const MAX_SIGNATURE_AGE_MS = 10 * 60_000;

/** HMAC-SHA256 → base64 (the algorithm Zoho names in s-algorithm). */
function hmacBase64(value: string, key: string): string {
  return crypto.createHmac("sha256", key).update(value, "utf8").digest("base64");
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function validateProducerSignature(rawBody: string, sigHeader: string | undefined, key: string): boolean {
  if (!sigHeader) return false;
  const parts: Record<string, string> = {};
  for (const chunk of sigHeader.split(";")) {
    const [k, v] = chunk.split("=", 2);
    if (k && v !== undefined) parts[k.trim()] = v.trim();
  }
  const ts = Number(parts.ts);
  const received = parts.s;
  const algorithm = (parts["s-algorithm"] ?? "").toLowerCase();
  if (!ts || !received || !algorithm.includes("hmacsha256")) return false;
  if (Math.abs(Date.now() - ts) > MAX_SIGNATURE_AGE_MS) {
    logger.warn("ZeptoMailHook", `stale webhook signature (ts=${ts})`);
    return false;
  }
  // Zoho signs the URL-DECODED value of the form-encoded `data=<json>` body
  let decoded = rawBody;
  try {
    decoded = decodeURIComponent(rawBody.replace(/\+/g, "%20"));
  } catch {
    /* body may already be plain — fall through with raw */
  }
  const json = decoded.includes("=") ? decoded.split("=", 2)[1] : decoded;
  const constructed = hmacBase64(json, key);
  let receivedDecoded = received;
  try {
    receivedDecoded = decodeURIComponent(received);
  } catch {
    /* already decoded */
  }
  return timingSafeEqualStr(receivedDecoded, constructed);
}

/** Pull the recipient address out of the payload's known locations. */
function extractRecipient(payload: any): string {
  const candidates: string[] = [];
  const emailInfoTo = payload?.event_message?.email_info?.to?.email_address;
  if (Array.isArray(emailInfoTo)) {
    for (const t of emailInfoTo) if (typeof t?.address === "string") candidates.push(t.address);
  }
  const detailsTo = payload?.event_data?.details?.to;
  if (typeof detailsTo === "string") candidates.push(detailsTo);
  if (typeof payload?.event_data?.details?.fblFrom === "string") candidates.push(payload.event_data.details.fblFrom);
  return candidates.find((c) => c.includes("@"))?.trim().toLowerCase() ?? "";
}

function classify(payload: any): "hard" | "soft" | "complaint" | "open" | "click" | "unknown" {
  const obj = String(payload?.event_data?.details?.object ?? "").toLowerCase();
  const name = String(payload?.event_name ?? "").toLowerCase();
  if (obj.includes("hardbounce") || name.includes("hard")) return "hard";
  if (obj.includes("softbounce") || name.includes("soft")) return "soft";
  if (obj.includes("fbl_complaint") || name.includes("feedback") || name.includes("complaint") || name.includes("spam")) return "complaint";
  if (obj.includes("link_click") || name.includes("click")) return "click";
  if (obj.includes("email_open") || name.includes("open")) return "open";
  return "unknown";
}

export const zeptomailWebhookHandler = asyncWrapper(async (req: Request, res: Response): Promise<void> => {
  const key = process.env.EMAIL_WEBHOOK_KEY;
  if (!key) {
    logger.error("ZeptoMailHook", "EMAIL_WEBHOOK_KEY not configured — rejecting webhook");
    res.status(503).json({ error: "webhook not configured" });
    return;
  }

  // Accept EITHER auth style:
  //  1. custom header pair configured in Zoho's webhook form (Key: x-webhook-key)
  //  2. the automatic producer-signature HMAC from the Agent Authentication Key
  const headerAuth = (req.headers["x-webhook-key"] as string | undefined)?.trim();
  if (headerAuth && timingSafeEqualStr(headerAuth, key)) {
    logger.info("ZeptoMailHook", "authenticated via x-webhook-key header");
    return handleZeptoMailEvent(req, res);
  }

  const rawBody = Buffer.isBuffer(req.body)
    ? req.body.toString("utf8")
    : req.body && typeof req.body === "object"
      ? "data=" + encodeURIComponent(typeof req.body.data === "string" ? req.body.data : JSON.stringify(req.body.data ?? req.body))
      : String(req.body ?? "");
  if (!validateProducerSignature(rawBody, req.headers["producer-signature"] as string | undefined, key)) {
    logger.warn("ZeptoMailHook", "invalid or missing auth (neither x-webhook-key nor valid producer-signature) — rejected");
    res.status(401).json({ error: "invalid signature" });
    return;
  }
  return handleZeptoMailEvent(req, res);
});

async function handleZeptoMailEvent(req: Request, res: Response): Promise<void> {
  // Payload resolution: whichever parser won, work with it. The app's global
  // urlencoded parser may consume the request before our express.raw — then
  // req.body is already `{ data: "<json>" }`; otherwise it's a raw Buffer of
  // `data=<urlencoded json>` bytes.
  let payload: any;
  try {
    const body: any = req.body;
    if (Buffer.isBuffer(body)) {
      const raw = body.toString("utf8");
      const decoded = decodeURIComponent(raw.replace(/\+/g, "%20"));
      const json = decoded.includes("=") ? decoded.split("=", 2)[1] : decoded;
      payload = JSON.parse(json);
    } else if (body && typeof body === "object") {
      payload = typeof body.data === "string" ? JSON.parse(body.data) : body;
    } else {
      payload = JSON.parse(String(body ?? "{}"));
    }
  } catch (err) {
    logger.warn("ZeptoMailHook", `unparseable payload: ${err instanceof Error ? err.message : err}`);
    res.status(200).json({ ok: true }); // 200 so Zoho doesn't retry garbage forever
    return;
  }

  const kind = classify(payload);
  const recipient = extractRecipient(payload);
  logger.info(
    "ZeptoMailHook",
    `${kind} event${recipient ? ` for ${recipient}` : " (no recipient found)"} — ${String(payload?.event_data?.details?.reason ?? payload?.event_name ?? "")}`,
  );

  if ((kind === "hard" || kind === "soft" || kind === "complaint") && recipient) {
    let userId: string | undefined;
    try {
      const user = await prisma.user.findFirst({ where: { email: recipient }, select: { id: true } });
      userId = user?.id;
    } catch {
      /* best-effort user link */
    }
    await suppressEmail(recipient, kind, String(payload?.event_data?.details?.diagnostic_message ?? payload?.event_data?.details?.reason ?? ""), userId);
  }
  // opens/clicks are logged above for now — engagement-based frequency uses them later

  res.status(200).json({ ok: true });
}
