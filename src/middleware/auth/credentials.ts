import { ENV } from "@/validations/envSchema";
import { Request, Response, NextFunction } from "express";
import { isProd } from "@/config/const";

/**
 * Middleware to handle credentials for CORS requests.
 * Adds the "Access-Control-Allow-Credentials" header if the request origin is allowed.
 *
 * @param {Request} req - The Express request object.
 * @param {Response} res - The Express response object.
 * @param {NextFunction} next - The next middleware function.
 * @example
 * import express from 'express';
 * import { credentials } from './credentials';
 *
 * const app = express();
 * app.use(credentials);
 */
export const credentials = (
  req: Request,
  res: Response,
  next: NextFunction,
): void => {
  try {
    const origin = req.headers.origin as string;

    // If there's no origin, just proceed
    if (!origin) {
      return next();
    }

    // Check if ENV.ALLOWED_ORIGINS is properly set
    if (!Array.isArray(ENV.ALLOWED_ORIGINS)) {
      console.error(
        "[CREDENTIALS] ALLOWED_ORIGINS is not properly configured:",
        ENV.ALLOWED_ORIGINS,
      );

      // In development, still set credentials header
      if (!isProd) {
        res.header("Access-Control-Allow-Credentials", "true");
      }

      return next();
    }

    // Check if origin is allowed
    if (ENV.ALLOWED_ORIGINS.includes(origin)) {
      res.header("Access-Control-Allow-Credentials", "true");
    } else if (!isProd) {
      // In development, allow all origins
      res.header("Access-Control-Allow-Credentials", "true");
      console.log(
        `[CREDENTIALS] Development mode - setting credentials for origin: ${origin}`,
      );
    } else {
      console.warn(`[CREDENTIALS] Origin not allowed for credentials: ${origin}`);
    }
  } catch (error) {
    console.error("[CREDENTIALS] Error in credentials middleware:", error);
  }

  next();
};
