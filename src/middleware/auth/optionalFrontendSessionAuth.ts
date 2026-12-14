import { Request, Response, NextFunction } from "express";
import frontendSessionAuth from "./frontendSessionAuth";

/**
 * Like frontendSessionAuth, but never blocks: a valid session sets req.user,
 * a missing/expired/invalid one just leaves the request anonymous. For public
 * routes that show more to signed-in (e.g. Pro) visitors.
 */
export default function optionalFrontendSessionAuth(req: Request, res: Response, next: NextFunction): void {
  if (!req.headers.authorization?.startsWith("Bearer ")) return next();
  let settled = false;
  const proceed = () => {
    if (settled) return;
    settled = true;
    next();
  };
  // Swallow the 401 frontendSessionAuth would send and continue anonymously.
  const quiet = {
    status: () => quiet,
    json: () => {
      (req as { user?: unknown }).user = undefined;
      proceed();
      return quiet;
    },
  } as unknown as Response;
  void frontendSessionAuth(req, quiet, proceed);
}
