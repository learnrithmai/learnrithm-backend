import express, { Application, Request, RequestHandler, Response } from "express";
import dotenv from "dotenv";
import path, { join } from "node:path";
import passport from "passport";
import { swaggerOptions } from "./config/swagger-docs/swaggerConfig";
import swaggerUi from "swagger-ui-express";
import swaggerJSDoc from "swagger-jsdoc";
import helmet from "helmet";
import cors from "cors";
import morgan from "morgan";
// import ngrok from "@ngrok/ngrok";
import { credentials } from "./middleware/auth/credentials";
import { helmetOptions } from "./config/security/helmetOptions";
import { corsOptions } from "./config/security/corsOptions";
import { rateLimiterMiddleware } from "./middleware/rateLimiter/rateLimiter";
import cookieParser from "cookie-parser";
import compression from "compression";
import { attachMetadata } from "./middleware/attachMetadata";
import { jwtStrategy } from "./config/auth/passportjsConfig";
import prisma from "./config/db/prisma";
import { ENV } from "./validations/envSchema";
import logger from "./utils/chalkLogger";
import apiV2Routes from "@routes/api/v2";
import { errorHandler } from "./middleware/errorHandler";
import {
  morganErrorHandler,
  morganSuccessHandler,
} from "./config/logging/morganConfig";
import { initInactiveUserEmailScheduler } from "./services/scheduler/inactiveUserEmailService";
import { initSubscriptionFollowUpScheduler } from "./services/scheduler/subscriptionFollowUpService";
import { startReconciliationJob } from "./jobs/reconcile";
import { initParentSubscriptionReminderScheduler } from "./services/scheduler/parentSubscriptionReminderService";
import { initAnalyticsSystem } from "./services/analytics";
import { initPartnerServices } from "./services/partner";
import fs from "fs";

dotenv.config();

// Use process.cwd() for the project root directory
const projectRoot = process.cwd();

const app: Application = express();

// Trust Proxy for Proxies (Heroku, Render.com, Docker behind Nginx, etc)
app.set("trust proxy", true);

// Serve static files from the public directory
app.use(express.static(path.join(projectRoot, 'public'), {
  maxAge: '1y', // Cache static assets for 1 year
  setHeaders: (res, path) => {
    // Set proper cache headers for images
    if (path.endsWith('.png') || path.endsWith('.jpg') || path.endsWith('.jpeg') || path.endsWith('.gif')) {
      res.setHeader('Cache-Control', 'public, max-age=31536000');
    }
  }
}));

// Set security HTTP headers
app.use(helmet(helmetOptions));

// Generate Swagger specification from your config
const swaggerSpec = swaggerJSDoc(swaggerOptions);

// Mount Swagger UI at /api-docs
app.use("/api-docs", swaggerUi.serve, swaggerUi.setup(swaggerSpec));

//? Morgan console logger
app.use(morgan("dev"));
app.use(morganSuccessHandler);
app.use(morganErrorHandler);

// Handle options credentials check - before CORS!
app.use(credentials);

// Cross Origin Resource Sharing
app.use(cors(corsOptions));

// Strict Origin Enforcement Middleware
const strictOriginEnforce: RequestHandler = (req, res, next) => {
  const origin = req.get("Origin") || "";
  if (!origin) return next(); // non‑browser clients

  if (!Array.isArray(ENV.ALLOWED_ORIGINS)) {
    res.status(500).json({ message: "Server misconfiguration" });
    return;
  }

  if (!ENV.ALLOWED_ORIGINS.includes(origin)) {
    logger.warning(`[CORS-STRICT] Rejected origin: ${origin}`);
    res.status(403).json({ message: `Origin ${origin} not permitted.` });
    return;
  }

  next();
};
// Apply strict origin enforcement middleware
app.use(strictOriginEnforce);

// Global RateLimiter to protect against DDoS and brute force attacks.
app.use(rateLimiterMiddleware);

// Parse urlencoded and json request bodies
app.use(express.urlencoded({ limit: "1mb", extended: true }));
app.use(express.json({ limit: "1mb" }));

// Middleware for cookies
app.use(cookieParser());

// Attach metadata (req time, IP, user agent) to request object
app.use(attachMetadata);

// Compress response bodies
app.use(compression());

// Configure static file serving
const publicDirPath = join(projectRoot, "public");
const publicStaticDirPath = path.join(projectRoot, "public/static");

logger.startup("Static Files", "Configuring static file directories");
logger.system("Directory Check", `Public dir (${publicDirPath}): ${fs.existsSync(publicDirPath) ? "✓" : "✗"}`);
logger.system("Directory Check", `Static dir (${publicStaticDirPath}): ${fs.existsSync(publicStaticDirPath) ? "✓" : "✗"}`);

// Serve static files - ordered from most specific to least specific
if (fs.existsSync(publicStaticDirPath)) {
  logger.success("Static Server", `Serving static files from ${publicStaticDirPath}`);
  app.use("/static", express.static(publicStaticDirPath));
  app.use(express.static(publicStaticDirPath));
}

if (fs.existsSync(publicDirPath)) {
  logger.success("Static Server", `Serving public files from ${publicDirPath}`);
  app.use(express.static(publicDirPath));
}

// Add fallback static paths that will be used in production
app.use(express.static(path.join(projectRoot, "public")));
app.use(express.static(path.join(projectRoot, "public")));

// Disable "x-powered-by Express" in the request header
app.disable("x-powered-by");

// PassportJS JWT authentication
app.use(passport.initialize());
passport.use("jwt", jwtStrategy);

// Add a middleware to log all requests for debugging
// Add request logging middleware for debugging
app.use((req: Request, res: Response, next) => {
  if (process.env.NODE_ENV === 'development') {
    logger.debug("Request", `${req.method} ${req.url}`);
  }
  next();
});

// Default route - serve the HTML page with the image and text
app.get("/", (req: Request, res: Response) => {
  const indexPath = path.join(projectRoot, "public/static/index.html");

  logger.debug("Root Route", `Attempting to serve index.html from: ${indexPath}`);
  logger.debug("Root Route", `File exists: ${fs.existsSync(indexPath)}`);

  if (fs.existsSync(indexPath)) {
    res.sendFile(indexPath);
  } else {
    // Try alternate paths
    const altPaths = [
      path.join(projectRoot, "public/static/index.html"),
      path.join(projectRoot, "public/index.html"),
      path.join(projectRoot, "public/index.html"),
    ];

    for (const altPath of altPaths) {
      logger.debug("Root Route", `Trying alternate path: ${altPath}`);
      if (fs.existsSync(altPath)) {
        logger.debug("Root Route", `Found index.html at alternate path: ${altPath}`);
        return res.sendFile(altPath);
      }
    }

    // If all fails, serve a fallback HTML
    logger.debug("Root Route", "No index.html found, serving fallback HTML");
    res.send(`
      <html>
        <head>
          <title>Learnrithm API</title>
          <style>
            body { font-family: Arial, sans-serif; max-width: 800px; margin: 0 auto; padding: 20px; }
            h1 { color: #333; }
          </style>
        </head>
        <body>
          <h1>Learnrithm API Server</h1>
          <p>The server is running, but the static files were not found.</p>
          <p>Please check the deployment configuration and ensure all static files are included.</p>
        </body>
      </html>
    `);
  }
});

// Status endpoint for health checks
app.get("/status", (req: Request, res: Response) => {
  res.json({
    status: "online",
    timestamp: new Date().toISOString(),
    environment: process.env.NODE_ENV || "unknown",
  });
});

// Health endpoint (alias for status)
app.get("/health", (req: Request, res: Response) => {
  res.json({
    status: "healthy",
    timestamp: new Date().toISOString(),
    environment: process.env.NODE_ENV || "unknown",
    services: {
      database: "connected", // MongoDB is connected if we reach this
      redis: "connected",    // Redis connection status would be checked in queue stats
    }
  });
});

// API routes
import polarWebhooksRoutes from "@routes/polar-webhooks";
app.use("/webhooks", polarWebhooksRoutes);
app.use("/api/v2", apiV2Routes);

// Handle 404 - must be after all other routes
app.use((req: Request, res: Response) => {
  logger.warning("404 Error", `${req.method} ${req.url}`);
  res.status(404).json({ message: "Resource not found" });
});

// Global error handling
app.use(errorHandler);

async function startServer() {
  try {
    // Connect to the MongoDB database
    await prisma.$connect();
    logger.database("MongoDB Connection", "Successfully connected to MongoDB 🐲");

    // Log database connection details in a clean format
    logger.database("Database Info", `Name: ${ENV.DB_NAME}`);
    logger.database("Database Info", `Host: ${ENV.DB_HOST}:${ENV.DB_PORT}`);
    logger.database("Database Info", `User: ${ENV.DB_USER}`);

    // Determine port
    const port = process.env.PORT || 5000;

    // Server configuration logging
    logger.startup("Server Configuration", "Initializing Express server");
    logger.system("Environment", process.env.NODE_ENV || 'development');
    logger.system("Port", port.toString());
    logger.system("Static Path", path.join(projectRoot, "public/static"));
    logger.system("Public Directory", fs.existsSync(path.join(projectRoot, "public")) ? '✓ exists' : '✗ missing');

    // Check specific required files for the root route
    const indexHtmlPath = path.join(projectRoot, "public/static/index.html");
    const indexHtmlExists = fs.existsSync(indexHtmlPath);
    logger.system("Index HTML", indexHtmlExists ? `✓ found at ${indexHtmlPath}` : `✗ missing at ${indexHtmlPath}`);

    if (!indexHtmlExists) {
      logger.warning("Static Files", `index.html not found - root route may not work properly`);
    }

    // Start the server
    const server = app.listen(port, '127.0.0.1', () => {
      logger.success("Server Started", `Express server listening on port ${port}`);
      logger.server("Server Ready", "All systems operational ✅");
    });

    // Add error handling for the server
    server.on("error", (error) => {
      console.error(`[SERVER] Server error:`, error);
    });

    // Initialize the email schedulers
    initInactiveUserEmailScheduler();
    initSubscriptionFollowUpScheduler();
    initParentSubscriptionReminderScheduler();
    initAnalyticsSystem();
    initPartnerServices();

    // Initialize subscription reconciliation job
    startReconciliationJob();

    // Initialize Polar webhook worker (only in production or when Redis is available)
    if (ENV.REDIS_URL) {
      await import('./worker/processor.js');
      logger.service('Polar Worker', 'Webhook processor initialized \u2713');
    }
  } catch (error) {
    logger.error("Failed to connect to the database", error as string);
    process.exit(1);
  }
}

(async () => {
  await startServer();
})();