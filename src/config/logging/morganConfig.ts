import morgan, { StreamOptions } from "morgan";
import { isProd } from "../const";
import logger from "../../utils/chalkLogger";
import { Request, Response } from "express";
import { ENV } from "@/validations/envSchema";

/**
 * Custom token to log error messages.
 */
morgan.token(
  "message",
  (req: Request, res: Response) => res.locals.errorMessage || "",
);

/**
 * Get IP format based on environment.
 * @returns {string} IP format string.
 */
const getIpFormat = (): string => (isProd ? ":remote-addr - " : "");

/**
 * Success response format string - simplified for professional logging
 */
const successResponseFormat: string = `${getIpFormat()}:method :url :status :response-time ms`;

/**
 * Error response format string - simplified for professional logging
 */
const errorResponseFormat: string = `${getIpFormat()}:method :url :status :response-time ms - :message`;

/**
 * Morgan success handler using chalkLogger.
 */
export const morganSuccessHandler = morgan(successResponseFormat, {
  skip: (req, res) => res.statusCode >= 400,
  stream: {
    write: (message: string) => {
      if (process.env.NODE_ENV === 'development') {
        logger.debug("HTTP Request", message.trim());
      }
    },
  } as StreamOptions,
});

/**
 * Morgan error handler using chalkLogger.
 */
export const morganErrorHandler = morgan(errorResponseFormat, {
  skip: (req, res) => {
    // Skip logging for successful requests in production
    if (ENV.NODE_ENV === 'production' && res.statusCode < 400) {
      return true;
    }

    // Skip logging 400/401/403/429 errors for webhook endpoints to reduce noise
    if (req.url?.includes('/webhooks/') && [400, 401, 403, 429].includes(res.statusCode)) {
      return true;
    }

    return false;
  },
  stream: {
    write: (message: string) => logger.warning("HTTP Error", message.trim()),
  } as StreamOptions,
});
