import { isProd } from "../../config/const";
import { ENV } from "../../validations/envSchema";
import { CorsOptions } from "cors"; // Assuming you are using the 'cors' package

/**
 * CORS configuration options.
 * @type {CorsOptions}
 * @property {function} origin - Function to determine if the origin is allowed.
 * @property {boolean} credentials - Indicates whether or not the response to the request can be exposed when the credentials flag is true.
 * @property {number} optionsSuccessStatus - Provides a status code to use for successful OPTIONS requests.
 * @example
 * import cors from 'cors';
 * import { corsOptions } from './corsOptions';
 *
 * const app = express();
 * app.use(cors(corsOptions));
 */
export const corsOptions: CorsOptions = {
  origin: function (origin, callback) {
    // Allow requests with no origin (non-browser clients)
    // Like mobile apps or curl requests / Thunder Client, Postman etc
    if (!origin) {
      console.log(`[CORS] Allowing request with no origin`);
      return callback(null, true);
    }

    try {
      if (Array.isArray(ENV.ALLOWED_ORIGINS)) {
        // Check if the origin is in our allowed list
        if (ENV.ALLOWED_ORIGINS.includes(origin)) {
          console.log(`[CORS] Allowing origin: ${origin}`);
          return callback(null, true);
        }

        // In development, be more permissive
        if (!isProd) {
          console.log(`[CORS] Development mode - allowing origin: ${origin}`);
          return callback(null, true);
        }

        console.warn(`[CORS] Origin rejected: ${origin} not in allowed list`);
        return callback(new Error(`Origin ${origin} not allowed by CORS`), false);
      } else {
        console.error("ALLOWED_ORIGINS is not an array:", ENV.ALLOWED_ORIGINS);

        // In development, default to allowing all origins if ALLOWED_ORIGINS is invalid
        if (!isProd) {
          console.warn(`[CORS] Development mode - allowing all origins due to misconfiguration`);
          return callback(null, true);
        }

        return callback(new Error("CORS configuration error"), false);
      }
    } catch (error) {
      console.error(`[CORS] Error in CORS origin handler:`, error);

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
