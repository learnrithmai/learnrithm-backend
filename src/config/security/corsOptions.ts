import { isProd } from "../../config/const";
import { ENV } from "../../validations/envSchema";
import { CorsOptions } from "cors";
import logger from "../../utils/chalkLogger";

/**
 * CORS configuration options with professional logging
 * @type {CorsOptions}
 */
export const corsOptions: CorsOptions = {
  origin: function (origin, callback) {
    // Allow requests with no origin (non-browser clients)
    // Like mobile apps or curl requests / Thunder Client, Postman etc
    if (!origin) {
      // Only log in debug mode to reduce noise
      if (process.env.NODE_ENV === 'development') {
        logger.debug("CORS", "Allowing request with no origin");
      }
      return callback(null, true);
    }

    try {
      if (Array.isArray(ENV.ALLOWED_ORIGINS)) {
        // Check if the origin is in our allowed list
        if (ENV.ALLOWED_ORIGINS.includes(origin)) {
          logger.debug("CORS", `Allowing origin: ${origin}`);
          return callback(null, true);
        }

        // In development, be more permissive
        if (!isProd) {
          logger.debug("CORS", `Development mode - allowing origin: ${origin}`);
          return callback(null, true);
        }

        logger.warning("CORS Rejected", `Origin ${origin} not in allowed list`);
        return callback(new Error(`Origin ${origin} not allowed by CORS`), false);
      } else {
        logger.error("CORS Configuration", "ALLOWED_ORIGINS is not an array");

        // In development, default to allowing all origins if ALLOWED_ORIGINS is invalid
        if (!isProd) {
          logger.warning("CORS", "Development mode - allowing all origins due to misconfiguration");
          return callback(null, true);
        }

        return callback(new Error("CORS configuration error"), false);
      }
    } catch (error) {
      logger.error("CORS Error", error instanceof Error ? error.message : "Unknown CORS error");

      // In development, allow the request to proceed despite errors
      if (!isProd) {
        return callback(null, true);
      }

      return callback(new Error("CORS error"), false);
    }
  },
  credentials: true, // this allows the session cookie to be sent back and forth
  optionsSuccessStatus: 200, // some legacy browsers (IE11, various SmartTVs) choke on 204
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept', 'Origin'],
};
