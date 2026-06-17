# [CLAUDE.md](http://CLAUDE.md)

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Common Development Commands

### Development

- `npm run dev` - Start development server with hot reload (uses tsx watch with .env.development.local)
- `npm run build` - Build for production (runs Prisma generate, cleans dist, transpiles with tsup)
- `npm start` - Run production build from dist/server.js

### Testing

- `npm test` - Run tests with Vitest
- `npm run test:watch` - Run tests in watch mode
- `npm run test:coverage` - Run tests with coverage report
- `npm run test:openai` - Test OpenAI API key connectivity
- `npm run test:speed` - Run parallel processing speed test
- `npm run test:onesignal` - Run OneSignal integration tests (full suite)
- `npm run test:onesignal:simple` - Run simplified OneSignal tests

### Code Quality

- `npm run lint` - Run ESLint with auto-fix
- `npm run type-check` - Run TypeScript type checking
- `npm run format` - Format code with Prettier
- `npm run lint-stages` - Run lint, type-check, and format (used in CI)

### Database Operations (Development)

- `npm run dev:prisma:db` - Push schema changes to MongoDB (uses .env.development.local)
- `npm run dev:prisma:studio` - Open Prisma Studio GUI
- `npm run dev:prisma:reset` - Reset database with migrations (safe)
- `npm run dev:prisma:reset:force` - Force reset database (destructive)
- `npm run prisma:db` - Production Prisma DB push (uses default .env)

## Architecture Overview

### Tech Stack

- **Backend Framework**: Express.js with TypeScript (CommonJS modules)
- **Database**: MongoDB with Prisma ORM
- **Authentication**: JWT tokens with Passport.js, supports both frontend session tokens and backend JWTs
- **AI Services**: OpenAI API directly and via LangChain (with MongoDB-backed conversation memory), optional Respan AI gateway
- **Email**: ZeptoMail (primary) and Brevo/ConvertKit (newsletters)
- **Payments**: Polar (subscription webhooks) and Paystack
- **Message Queuing**: Google Cloud PubSub (optional)
- **Validation**: Zod schemas in `src/validations/`
- **Testing**: Vitest
- **Local Tunneling**: ngrok for webhook testing

**TypeScript Configuration**:

- Path aliases configured: `@/*`, `@controllers/*`, `@middleware/*`, `@routes/*`, `@utils/*`, `@models/*`
- All imports use these aliases (e.g., `import apiV2Routes from "@routes/api/v2"`)
- Module system: CommonJS (`"type": "commonjs"` in package.json)

### Key Architectural Patterns

#### Route Structure

- All API routes are under `src/routes/api/v2/`
- Main entry point: `src/routes/api/v2/index.ts`
- Public routes: `/auth`, `/payment` (webhooks bypass auth)
- Protected routes: Require `frontendSessionAuth` middleware
- AI rate-limited routes: `/ai`, `/chat` have additional `aiRateLimiter`

#### Authentication Pattern

The app uses a dual JWT system:

1. **Frontend Session Tokens**: Created by frontend, verified by `frontendSessionAuth` middleware

   - Payload format: `{ user: { id, email, name, ... }, iat, exp }`
   - Signed with HS256 using `JWT_SECRET`
   - Middleware extracts user ID from `payload.user.id` or `payload.sub`

2. **Backend JWT**: Standard Passport.js JWT strategy (`passportJWTAuth`)

   - Traditional JWT with `sub` claim for user ID

#### AI Services Architecture

- **Direct OpenAI**: `src/services/openai/openaiService.ts` - Direct API calls for simple use cases
- **LangChain Integration**: `src/services/langchain/`
  - `langchain-chat-service.ts` - Chat with MongoDB-backed conversation memory
  - `langchain-memory-service.ts` - Memory management with token budget
  - `langchain-token-utils.ts` - Token counting and budgeting
- **Optional AI Gateway**: Respan AI gateway (configured via `RESPAN_API_KEY` env var)
- **Model Selection**: Most AI features use `gpt-4o-mini` by default (configured in individual services)
- **Custom OpenAI Base URL**: Supports custom OpenAI endpoints via `OPENAI_BASE_URL` env var

#### Scheduled Jobs

Scheduled services use `node-cron` and are initialized in `server.ts`:

- `initInactiveUserEmailScheduler()` - Re-engagement emails for inactive users (14+ days)
- `initSubscriptionFollowUpScheduler()` - Subscription follow-up emails
- `initParentSubscriptionReminderScheduler()` - Parent subscription reminders
- `initAssignmentReminderScheduler()` - Assignment deadline reminders
- `startReconciliationJob()` - Subscription reconciliation (`src/jobs/reconcile.ts`)

Scheduler pattern:

```typescript
export const initXScheduler = () => {
  schedule('0 9 * * *', async () => {
    // 9 AM daily
    // Process in batches
    const items = await fetchBatch();
    for (const item of items) {
      await processItem(item);
      await sleep(1000); // Rate limiting
    }
  });
};
```

#### Middleware Pipeline (in order)

1.  `trust proxy` - Enable proxy trust for deployment
2.  `helmet` - Security headers
3.  `sentryRequestContext` - Sentry request context (must be early)
4.  `sentryPerformanceTracker` - Sentry performance monitoring
5.  `swagger-ui` - API documentation at `/api-docs`
6.  `morgan` - HTTP logging (dev + file handlers)
7.  `credentials` - CORS preflight
8.  `cors` - CORS configuration
9.  `enhancedOriginEnforcement` - Bot detection and origin filtering
10. `rateLimiterMiddleware` - Global rate limiting
11. `express.json/urlencoded` - Body parsing (10mb limit for AI content)
12. `cookieParser` - Cookie parsing
13. `attachMetadata` - Request metadata (time, IP, user agent)
14. `compression` - Response compression
15. `passport.initialize()` - Passport.js setup

#### Database Pattern

- Single Prisma client instance (`src/config/db/prisma.ts`)
- In development: Reuses global instance to avoid connection pool exhaustion
- In production: Creates fresh instance per request
- Schema: `prisma/schema.prisma` (synchronized with frontend)
- All models use MongoDB ObjectId IDs

#### Validation Pattern

- Zod schemas in `src/validations/` (e.g., `userSchema.ts`, `authSchema.ts`)
- Environment validation: `ENV` object from `envSchema.ts`
- Use `express-zod-safe` for route-level validation integration

#### Error Handling

- Global error handler: `src/middleware/errorHandler.ts`
- Custom API errors: `src/utils/apiError.ts`
- Async wrapper: `src/middleware/asyncWrapper.ts` for try-catch in route handlers

#### File Handling Pattern

- Document processing service: `src/services/fileService.ts`
- Supports PDF (pdf-parse), DOCX (mammoth), and plain TXT files
- Image uploads: JPEG, JPG, PNG, GIF, WEBP (defined in `ALLOWED_IMAGE_TYPES`)
- Maximum file size: 10 MB (`MAX_DOCUMENT_SIZE`)
- Content length limit: 50,000 characters (truncates with warning)
- Returns structured `ExtractedDocument` with metadata (content, fileName, fileType, textLength, originalSize, truncated)

#### Testing Pattern

- Test framework: Vitest with globals enabled
- Test setup: `tests/setup.ts` (automatically loaded before tests)
  - Sets test environment variables (JWT_SECRET, OPENAI_API_KEY, etc.)
  - Mocks console methods to reduce test noise
  - Exports global test utilities (mockJobId, mockUserId)
- Path aliases: Configured in `vitest.config.ts` (same as tsconfig.json)
- Coverage: V8 provider with text/lcov/html reporters
- When adding tests: Mock environment variables in test files or in setup.ts

#### Production Deployment Pattern

- Server configured with `app.set("trust proxy", true)` for deployment behind proxies (Heroku, Railway, Docker/Nginx)
- Compression middleware enabled for response optimization
- Security headers configured via Helmet
- All routes under `src/routes/api/v2/` prefix

#### Sentry Integration Pattern

Sentry is integrated for error tracking and performance monitoring:

- **Initialization**: Must be first, before any other imports (top of `server.ts`)

  ```typescript
  import { initializeSentry } from './config/sentry';
  initializeSentry();
  ```

- **Middleware Pipeline**: Sentry middleware must be early in pipeline (after helmet, before body parsers)

  - `sentryRequestContext` - Request context tracking
  - `sentryPerformanceTracker` - Performance monitoring
  - `sentryErrorTracker` - Error tracking
  - `sentryUserContextMiddleware` - User context for errors
  - `trackAuthEvents` - Authentication event tracking

- **Job Monitoring**: Use `monitoredJob()` wrapper for scheduled jobs

  ```typescript
  export const initXScheduler = () => {
    schedule(
      '0 9 * * *',
      monitoredJob('job-name', async () => {
        // Job logic
      })
    );
  };
  ```

#### Job Monitoring Pattern

Scheduled jobs use `monitoredJob()` wrapper from `src/utils/schedulerMonitoring.ts`:

- Wraps job execution with Sentry transaction tracking
- Records success/failure metrics and execution time
- Adds breadcrumbs and captures exceptions with job context
- Logs completion status with duration
- Use `setupJobHealthMonitoring()` to initialize health check endpoints

### Project Structure

```
src/
├── config/           # Configuration files
│   ├── auth/        # Passport.js strategies
│   ├── db/          # Database (Prisma client)
│   ├── email/       # Email templates/config
│   ├── logging/     # Morgan/Pino logging config
│   ├── openai/      # OpenAI client config
│   ├── security/    # CORS, helmet, origin filtering
│   └── swagger-docs/# API documentation
├── controllers/     # Route handlers (business logic)
├── data/           # Static data or data transformations
├── jobs/           # One-off or recurring background tasks
├── middleware/     # Express middleware
│   ├── auth/       # Authentication (frontendSessionAuth, passportJWTAuth)
│   ├── multer/     # File upload handling
│   └── rateLimiter/# Rate limiting (global, AI-specific)
├── routes/         # API route definitions
│   └── api/v2/     # v2 API endpoints
├── services/       # Business logic and external API integrations
│   ├── langchain/  # LangChain services (chat, memory, token utils)
│   ├── openai/     # Direct OpenAI service
│   ├── scheduler/  # Cron jobs (inactive users, subscriptions, assignments)
│   ├── analytics/  # Analytics and reporting
│   └── partner/    # Partner/referral system
├── types/          # TypeScript type definitions
├── utils/          # Utility functions (email, auth, token, streak)
├── validations/    # Zod schemas for request validation
└── server.ts       # Application entry point
```

### Environment Configuration

- Development: `.env.development.local` (loaded by `npm run dev` via `tsx watch --env-file`)
- Production: Environment variables set by hosting platform
- Validation: All environment variables validated via Zod schema in `src/validations/envSchema.ts`
- Example: `.env.example` (do not commit actual .env files)
- Critical: `dotenv.config()` must be called before other imports (done at top of `server.ts`)

**Important Environment Variables**:

- `ALLOWED_ORIGINS`: Array of allowed frontend URLs (supports `exp://` for Expo development)
- `JWT_SECRET`: Required for token signing (has development default)
- `OPENAI_API_KEY`: Required for AI features (has test default)
- `DATABASE_URL`: MongoDB connection string (has localhost default)
- `PORT`: Server port (defaults to 3000, dev script uses 5000)

### Important Notes

- **Prisma Schema**: The schema is synchronized with the frontend app. Do not modify without approval (see schema header comment: `// !!! DO NOT MODIFY WITHOUT APPROVAL !!!`).
- **AI Token Budgeting**: LangChain chat service automatically trims conversation history to fit within token limits.
- **Email Rate Limiting**: Scheduled email jobs send in batches (max 100 emails/minute) with randomized delays.
- **Payment Webhooks**: Polar and Paystack webhooks bypass authentication and have dedicated security middleware (`webhookSecurity.ts`, `paystackWebhookSecurity.ts`).
- **File Uploads**: Handled via Multer with configurable limits and error handling (`src/middleware/multer/`). Document text extraction is CPU-intensive, so it runs on the backend.
- **Logging**: Custom chalk logger in `src/utils/chalkLogger.ts` with color-coded log levels.
- **Local Development**: Use ngrok tunneling (`NGROK_AUTHTOKEN`) for webhook testing in development mode.
- **Environment Loading**: `dotenv.config()` is called before any other imports in `server.ts` to ensure environment variables are available.
- **Sentry Initialization Order**: `initializeSentry()` must be called immediately after `dotenv.config()` and before any other imports.
- **Job Health Monitoring**: All scheduled jobs should use `monitoredJob()` wrapper for Sentry tracking and health monitoring.
