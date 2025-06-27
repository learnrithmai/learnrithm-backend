import axios from "axios";
import { isDev } from "@/config/const";
import { errorNotification } from "@/config/logging/notifier";
import log from "@/utils/chalkLogger";
import { Response, Request, NextFunction } from "express";
import { AxiosErrorDetails, CustomError } from "@/types/errors";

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

  // Send error response and end the request-response cycle
  res.status(statusCode).send(message);
};
