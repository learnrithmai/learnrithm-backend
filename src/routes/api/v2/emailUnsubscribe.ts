/**
 * One-click unsubscribe — PUBLIC by design: authenticity comes from the HMAC
 * token in the URL (see services/email/unsubscribeToken.ts), not a session.
 *
 *   POST /api/v2/email/unsubscribe?email=&token=              — RFC 8058 one-click
 *       (the URL carried in the List-Unsubscribe-Post header; Gmail/Outlook
 *        fire this when the user clicks "Unsubscribe" in the client UI)
 *   GET  /api/v2/email/unsubscribe?email=&token=&method=link  — visible footer link
 *
 * Both mark the address unsubscribed (Notifier row, notifyType
 * 'email_unsubscribed'). That blocks NON-essential email only — password
 * resets and other security mail still deliver.
 */
import { Router, Request, Response } from "express";
import { asyncWrapper } from "@/middleware/asyncWrapper";
import { verifyUnsubToken } from "@/services/email/unsubscribeToken";
import { suppressEmail } from "@/services/email/emailSuppression";

const router = Router();

const unsubscribeHandler = asyncWrapper(async (req: Request, res: Response): Promise<void> => {
  const email = String(req.query.email ?? "").trim().toLowerCase();
  const token = String(req.query.token ?? "");

  if (!verifyUnsubToken(email, token)) {
    res.status(400).json({ success: false, message: "Invalid unsubscribe link." });
    return;
  }

  await suppressEmail(email, "unsub", "user unsubscribe (header one-click / footer link)");

  if (req.method === "POST") {
    // RFC 8058: 2xx confirms the opt-out; body content is ignored by clients.
    res.status(200).json({ success: true, message: "Unsubscribed" });
    return;
  }

  res
    .status(200)
    .type("html")
    .send(
      `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Unsubscribed — Learnrithm AI</title></head>` +
        `<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;text-align:center;padding:64px 20px;color:#374151;">` +
        `<h2 style="font-weight:600;">You're unsubscribed.</h2>` +
        `<p style="max-width:440px;margin:12px auto;line-height:1.6;"><strong>${email}</strong> will no longer receive non-essential email from Learnrithm AI.<br>Account security emails (like password resets) still work.</p>` +
        `</body></html>`,
    );
});

router.post("/unsubscribe", unsubscribeHandler);
router.get("/unsubscribe", unsubscribeHandler);

export default router;
