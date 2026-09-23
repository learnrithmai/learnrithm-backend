// src/routes/webhooks/telegram.ts
/**
 * Telegram Bot Webhook
 *
 * Telegram POSTs bot messages here (registered via setWebhook with a
 * secret_token — every delivery carries it in X-Telegram-Bot-Api-Secret-Token).
 * Security model:
 *   1. Secret-token header must match TELEGRAM_WEBHOOK_SECRET (401 otherwise —
 *      same contract as verifyRevenueCatWebhook).
 *   2. Only messages from the founder chat (TELEGRAM_SIGNUP_CHAT_ID) are
 *      processed — commands expose user data, so any other chat is ignored.
 *   3. Always answer 200 (Telegram retries non-2xx aggressively).
 */

import { Router, Request, Response } from 'express';
import { handleTelegramCommand } from '@/services/telegramCommands';
import { sendTelegramMessage, founderChatId } from '@/services/telegramBot';

const router = Router();

function verifyTelegramWebhook(req: Request, res: Response, next: Function): void {
  const expected = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (!expected) {
    res.status(500).json({ error: 'TELEGRAM_WEBHOOK_SECRET not configured' });
    return;
  }
  const provided = req.headers['x-telegram-bot-api-secret-token'];
  if (provided !== expected) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  next();
}

router.post('/', verifyTelegramWebhook, async (req: Request, res: Response) => {
  // Acknowledge immediately — Telegram only needs the 200; replies go via the
  // Bot API so slow analytics never trigger Telegram's retry loop.
  res.status(200).json({ ok: true });

  try {
    const update = req.body as {
      message?: { chat?: { id?: number }; text?: string };
    };

    const msg = update.message;
    if (!msg?.text || !msg.chat?.id) return;

    // Founder-only: silently ignore every other chat.
    const founder = founderChatId();
    if (!founder || String(msg.chat.id) !== founder) {
      console.warn(`[Telegram Webhook] Ignored message from chat ${msg.chat.id}`);
      return;
    }

    const reply = await handleTelegramCommand(msg.text);
    await sendTelegramMessage(reply.text, {
      chatId: String(msg.chat.id),
      ...(reply.photoUrl ? { photoUrl: reply.photoUrl } : {}),
    });
  } catch (error: any) {
    console.warn('[Telegram Webhook] Handling failed:', error?.message ?? error);
  }
});

export default router;
