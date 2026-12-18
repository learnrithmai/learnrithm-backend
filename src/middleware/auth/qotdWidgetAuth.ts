/**
 * Auth for the question-of-the-day endpoints.
 *
 * The iOS widget answers from its own process, so it cannot use the app's
 * session (short-lived access token + rotating refresh token). Instead the app
 * asks for a WIDGET TOKEN: a JWT that is only valid here.
 *
 *  - signed with a key derived from JWT_SECRET, so no other verifier in the
 *    API (frontendSessionAuth, passport) can accept it — it carries no
 *    `sub` / `user` claim either;
 *  - scope "qotd": it can read today's question and answer it, nothing else;
 *  - 30 days; the app renews it when it opens and deletes it on sign-out.
 *
 * `qotdAuth` accepts a widget token, otherwise falls through to the normal
 * session auth, so the app and notification actions keep using their session.
 */
import { createHmac } from "crypto";
import { Request, Response, NextFunction } from "express";
import jwt, { JwtPayload } from "jsonwebtoken";
import { ENV } from "@/validations/envSchema";
import prisma from "@/config/db/prisma";
import frontendSessionAuth from "@/middleware/auth/frontendSessionAuth";

export const QOTD_WIDGET_SCOPE = "qotd";
export const QOTD_WIDGET_TOKEN_DAYS = 30;
const AUDIENCE = "qotd-widget";

function widgetKey(): string {
  return createHmac("sha256", ENV.JWT_SECRET).update("qotd-widget-token:v1").digest("hex");
}

export function issueQotdWidgetToken(userId: string, now: Date = new Date()): { token: string; expiresAt: string } {
  const seconds = QOTD_WIDGET_TOKEN_DAYS * 24 * 60 * 60;
  const iat = Math.floor(now.getTime() / 1000);
  const token = jwt.sign({ wid: userId, scope: QOTD_WIDGET_SCOPE, iat, exp: iat + seconds }, widgetKey(), {
    audience: AUDIENCE,
  });
  return { token, expiresAt: new Date((iat + seconds) * 1000).toISOString() };
}

/** User id when `token` is a valid widget token, else null. */
export function verifyQotdWidgetToken(token: string): string | null {
  try {
    const payload = jwt.verify(token, widgetKey(), { audience: AUDIENCE }) as JwtPayload;
    return payload.scope === QOTD_WIDGET_SCOPE && typeof payload.wid === "string" && payload.wid ? payload.wid : null;
  } catch {
    return null;
  }
}

export const qotdAuth = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  const header = req.headers.authorization;
  const userId = header?.startsWith("Bearer ") ? verifyQotdWidgetToken(header.substring(7)) : null;
  if (!userId) {
    await frontendSessionAuth(req, res, next);
    return;
  }
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user || user.archived) {
    res.status(401).json({ error: "Authentication required" });
    return;
  }
  req.user = user as any;
  next();
};
