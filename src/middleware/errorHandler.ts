import axios from "axios";
import { isDev } from "@/config/const";
import { errorNotification } from "@/config/logging/notifier";
import log from "@/utils/chalkLogger";
import { Response, Request, NextFunction } from "express";
import { AxiosErrorDetails, CustomError } from "@/types/errors";
import { ZodError } from "zod";

/** A request body that failed its zod schema: 400 with the fields at fault. */
export function zodErrorBody(err: ZodError) {
  return {
    success: false,
    error: "Invalid request",
    code: "VALIDATION_ERROR",
    details: err.issues.slice(0, 20).map((i) => ({ path: i.path.join("."), message: i.message })),
  };
}

export const isZodError = (err: unknown): err is ZodError =>
  err instanceof ZodError || (err as { name?: string } | null)?.name === "ZodError";

/**
 * Error handling middleware for Express.
 *
 * @param {CustomError} err - The error object.
 * @param {Request} req - The Express request object.
 * @param {Response} res - The Express response object.
 * @param {NextFunction} next - The Express next middleware function.
 * @returns {void}
 * @example
 * import express from 'express';
 * import { errorHandler } from './middleware/errorHandler';
 *
 * const app = express();
 *
 * app.use(errorHandler);
 */
export const errorHandler = (
  err: CustomError,
  req: Request,
  res: Response,
  next: NextFunction,
): void => {
  // If headers have already been sent, delegate to Express's default error handler
  if (res.headersSent) {
    console.error('[ERROR_HANDLER] Headers already sent, delegating to default handler');
    return next(err);
  }

  // Schema.parse(req.body) throws a ZodError: that is the client's mistake.
  if (isZodError(err)) {
    res.locals.errorMessage = "validation error";
    res.status(400).json(zodErrorBody(err));
    return;
  }

  // Use the status property of the error, or default to 500
  const statusCode = err.status || Number(err?.response?.status) || 500;
  let axiosErrors: AxiosErrorDetails = {};
  log.error("Error", "🧨");
  console.error('[ERROR_HANDLER] Error stack:', err.stack);

  // Check if this is an Axios error
  if (axios.isAxiosError(err)) {
    // Log additional details from the Axios error
    const axiosErrorDetails: AxiosErrorDetails = {
      url: err.config?.url,
      method: err.config?.method,
      statusCode: err.response?.status,
      statusText: err.response?.statusText,
      data: err.response?.data,
    };
    console.error("[ERROR_HANDLER] Axios Error Details:", axiosErrorDetails);
    axiosErrors = axiosErrorDetails;
  }

  if (isDev) errorNotification(err, req);
  
  // Only send the error message to the client in development environment
  const message = isDev
    ? axiosErrors || err.message
    : statusCode >= 500
      ? "Internal Server Error"
      : "An error occurred";

  // save the error message in res.locals to be used in the error logging middleware (morgan)
  res.locals.errorMessage = err.message;
  // Short, sanitized message for the Telegram alert (responseWatcher reads it).
  try {
    res.locals.alertErrorObj = err;
    res.locals.alertError = `${err?.name && err.name !== 'Error' ? `${err.name}: ` : ''}${err?.message ?? ''}`;
  } catch {
    /* never throw */
  }

  // Send error response and end the request-response cycle. The request id
  // (X-Request-Id header, set by responseWatcher) lets support match a
  // user's report to the incident record.
  const requestId = (req as any).requestId as string | undefined;
  if (requestId) console.error(`[ERROR_HANDLER] requestId=${requestId}`);
  res.status(statusCode).send(message);
};
