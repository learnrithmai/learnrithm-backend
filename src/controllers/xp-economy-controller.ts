/**
 * XP economy endpoints.
 *
 *   GET  /api/v2/shop            catalogue: prices, what the user can afford, purchase limits
 *   POST /api/v2/shop/purchase   { itemId, idempotencyKey? }  (or an Idempotency-Key header)
 *   GET  /api/v2/league          my cohort standings, zones, time left, last week's result
 */
import { Request, Response } from "express";
import { randomUUID } from "crypto";
import { getShop, purchaseItem, ShopError } from "@/services/xp/shop";
import { getLeagueView } from "@/services/xp/leagues";
import { doubleXpContentState, leagueLiveActivityState, pushXpLiveActivity } from "@/services/xp/xpLiveActivity";

export const getShopHandler = async (req: Request, res: Response) => {
  const user = req.user as { id: string };
  try {
    res.json({ success: true, data: await getShop(user.id) });
  } catch (err) {
    if (err instanceof ShopError) return res.status(err.status).json({ success: false, code: err.code, message: err.message });
    throw err;
  }
};

export const purchaseHandler = async (req: Request, res: Response) => {
  const user = req.user as { id: string };
  const itemId = typeof req.body?.itemId === "string" ? req.body.itemId.trim() : "";
  const header = req.headers["idempotency-key"];
  const supplied =
    typeof req.body?.idempotencyKey === "string" && req.body.idempotencyKey.trim()
      ? req.body.idempotencyKey.trim()
      : typeof header === "string" && header.trim()
        ? header.trim()
        : "";
  if (!itemId) return res.status(400).json({ success: false, code: "INVALID_ITEM", message: "itemId is required" });
  if (supplied && !/^[A-Za-z0-9_.:-]{8,128}$/.test(supplied)) {
    return res.status(400).json({ success: false, code: "INVALID_IDEMPOTENCY_KEY", message: "idempotencyKey must be 8-128 characters (letters, digits, _ . : -)" });
  }
  try {
    const result = await purchaseItem(user.id, itemId, supplied || randomUUID());
    // Double XP bought again while running: move the Live Activity's end time.
    const dx = result.effect.doubleXp as { endsAt?: string } | undefined;
    if (!result.replayed && dx?.endsAt) {
      void pushXpLiveActivity(user.id, "double_xp", doubleXpContentState(Date.parse(dx.endsAt), new Date())).catch(() => 0);
    }
    res.status(result.replayed ? 200 : 201).json({ success: true, data: result });
  } catch (err) {
    if (err instanceof ShopError) {
      return res.status(err.status).json({ success: false, code: err.code, message: err.message, ...err.extra });
    }
    throw err;
  }
};

export const getLeagueHandler = async (req: Request, res: Response) => {
  const user = req.user as { id: string };
  const now = new Date();
  const view = await getLeagueView(user.id, now);
  res.json({ success: true, data: { ...view, liveActivity: leagueLiveActivityState(view, now) } });
};
