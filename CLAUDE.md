# CLAUDE.md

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

### Code Quality
- `npm run lint` - Run ESLint with auto-fix
- `npm run type-check` - Run TypeScript type checking
- `npm run format` - Format code with Prettier
- `npm run lint-stages` - Run lint, type-check, and format (used in CI)

### Database Operations (Development)
- `npm run dev:prisma:db` - Push schema changes to MongoDB
- `npm run dev:prisma:studio` - Open Prisma Studio GUI
- `npm run dev:prisma:reset` - Reset database with migrations (safe)
- `npm run dev:prisma:reset:force` - Force reset database (destructive)

## Architecture Overview

### Tech Stack
- **Backend Framework**: Express.js with TypeScript
- **Database**: MongoDB with Prisma ORM
- **Authentication**: JWT tokens with Passport.js, supports both frontend session tokens and backend JWTs
- **AI Services**: OpenAI API directly and via LangChain (with MongoDB-backed conversation memory)
- **Email**: ZeptoMail (primary) and Brevo/ConvertKit (newsletters)
- **Payments**: Polar (subscription webhooks) and Paystack
- **Validation**: Zod schemas in `src/validations/`
- **Testing**: Vitest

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
- **Respan AI Gateway**: Optional gateway (configured via `RESPAN_API_KEY`)
- **Model Selection**: Most AI features use `gpt-4o-mini` by default (configured in individual services)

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
  schedule('0 9 * * *', async () => { // 9 AM daily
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
1. `helmet` - Security headers
2. `morgan` - HTTP logging
3. `credentials` - CORS preflight
4. `cors` - CORS configuration
5. `enhancedOriginEnforcement` - Bot detection and origin filtering
6. `rateLimiterMiddleware` - Global rate limiting
7. `cookieParser` - Cookie parsing
8. `attachMetadata` - Request metadata (time, IP, user agent)
9. `compression` - Response compression
10. `passport.initialize()` - Passport.js setup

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
- Development: `.env.development.local` (loaded by `npm run dev`)
- Production: Environment variables set by hosting platform
- Required vars defined in `src/validations/envSchema.ts`
- Example: `.env.example` (do not commit actual .env files)

### Important Notes

- **Prisma Schema**: The schema is synchronized with the frontend app. Do not modify without approval (see schema header comment).
- **AI Token Budgeting**: LangChain chat service automatically trims conversation history to fit within token limits.
- **Email Rate Limiting**: Scheduled email jobs send in batches (max 100 emails/minute) with randomized delays.
- **Payment Webhooks**: Polar and Paystack webhooks bypass authentication and have dedicated security middleware (`webhookSecurity.ts`, `paystackWebhookSecurity.ts`).
- **File Uploads**: Handled via Multer with configurable limits and error handling (`src/middleware/multer/`).
- **Logging**: Custom chalk logger in `src/utils/chalkLogger.ts` with color-coded log levels.
