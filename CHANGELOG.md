# Changelog

All notable changes to Learnrithm Backend will be documented in this file.

## [2.6.0] - 2026-10-16

### Added
- Anam AI tutor (avatar) backend: credit ledger, session mint and settle, RevenueCat credit grants with refund clawback
- POST /ads/intent endpoint: page-aware ad-targeting sentence for the Hola banner auction
- Jerry's Path weekly agent, own-domain assignment links, and onboarding context
- Twice-weekly assignments (Wednesday and Saturday 3pm WAT) with one reminder per assignment
- 4-tier evidence ladder for the planner so Professor Jerry never starves on evidence
- Professor Jerry scheduler runs once daily at 15:00 WAT for all students
- 100-teacher rotating mailboxes for teacher-persona sends, rotation extended across assignment, graded, and reminder emails, with send pacing
- ZeptoMail webhook receiver with bounce and complaint suppression, custom x-webhook-key header auth
- R2 avatar object storage with user metadata and name encoded in the key
- Assignment reminder sender payload enrichment test coverage (BUG-024)

### Fixed
- Bug sprint covering BUG-004, 005, 007, 013, 014, 015, 018
- Planner tiers 2 to 4 now anchor evidence to named concepts instead of external ids
- Planner cold-start diagnostics rotate subjects so the same test is never picked twice
- Deterministic grader stores real feedback instead of empty arrays
- Email webhook 500 and payload parsing when the global parser pre-consumes the body
- Teacher persona now matches the rotating From header
- Lesson resolution for web-created courses with a bare topic array
- Mastery debug splits generate-adaptive failure into plan-null vs LLM-null
- RevenueCat anonymous purchases now attribute via the $email subscriber attribute
- Meta CAPI StartTrial fires alongside TikTok so trials are visible to Meta's ad algorithm
- Avatar lesson context, webhook durability, settle grace, and high-res video

### Changed
- Removed R2 import chain temporarily during a container boot crash investigation

## [2.5.0] - 2026-09-28

### Added
- Respan observability as a logging-only tracer: direct OpenAI calls plus history backfill
- Exam-bank quizzes emit QUIZ_CREATED and founder alert so they show up in analytics before submission
- Telegram founder bot: signup and purchase alerts, 23:59 daily digest, weekly report with AI take, live-provider revenue, and /stats /find /revenue /churn commands
- Monthly (1st) and yearly (Jan 1) founder reports with AI take, plus AI take on /stats
- Founder alerts on course created and quiz created
- Exam bank service, controller, and API v2 routes
- Quiz explanation videos, notification template updates, and schema changes
- Quota-free YouTube search chain: cache then yt-dlp then youtube-sr fallback
- Streak lifecycle notifications with broken-streak alerts, real wiring, and a cap of 20

### Fixed
- All three payment provider integrations repaired, audit-verified and end-to-end verified
- Streak notification system unified into one pipeline with no double-sends and ring scheduling
- Apple and Google auth error handling
- Course-detail topics and progress for web-created courses, including cross-app progress
- Dashboard course cards that showed 0 lessons and 0% for most courses
- Password rule on register plus adaptive metadata for web courses
- Share endpoint accepts computed lesson ids in the form lesson-{m}-{l} as share topicId
- Cloudflare warm-isolate container start skip, saving about 12 seconds per request
- Per-course video diversity in adaptive engine lessons
- Dashboard lesson counts, per-subtopic video diversity, and shared-course topics sourced from content JSON

## [2.4.0] - 2026-08-28

### Added
- Adaptive Course Engine for personalised learning paths via curriculum planning, mastery-aware remediation, and AI-driven lesson generation
- Adaptive mastery engine with automated assignment generation
- Comprehensive notification engine with templating, scheduling, and admin management services
- Timezone-aware streak engine with a daily evening streak sweep scheduler
- Live server-authoritative XP and leveling system, daily tasks, and leaderboard
- TikTok Events API integration and unified ad tracking dispatchers with PII sanitisation
- Cloudflare Containers CI deploy
- Backend.learnrithm.com custom domain management and SERVER_URL set via Cloudflare
- Workers observability (logs) for container diagnosis
- Container start failure surfacing in the response body for faster diagnosis

### Fixed
- Grant Pro on RevenueCat INITIAL_PURCHASE, which was previously leaving users stuck on free
- RevenueCat null entitlement_ids are normalised to [] before .includes()
- Rate limiter keys on the real client IP (cf-connecting-ip) instead of the internal gateway
- Pass BigInt rating and set createdAt on course feedback create
- Pino-pretty moved to runtime dependencies for the pino transport
- Dockerfile uses node:22-slim and npm install so the CI runner npm stays in sync
- Container env forwarded via startOptions handler env, not module env
- Type errors swept across routes, jobs, middleware, Sentry, schedulers, services, controllers, auth, token and payment utilities

### Changed
- Full migration from Koyeb to Cloudflare
- CI runner Node bumped to 22 (wrangler requirement)
- WebhookEvent rawPayload changed from composite type to Json to support arbitrary provider data

### Performance
- Subscription table indexed to fix /subscriptions/verify hang

## [2.3.0] - 2026-07-30

### Added
- Entitlement unification: unified read-side enforcement (B-2 and B-3), durable RevenueCat webhook (B-4), Polar idempotency (B-5), atomic counts (B-9)
- POST /course/roadmap endpoint for AI topic-structure in the post-signup plan
- AI-generated value-moment onboarding question with a bank fallback plus tighter rate limits
- Curated sample-question bank and public GET /quiz/onboarding-sample (RC-1)
- Request deduplication and coalescing middleware
- applyUserEntitlement helper for unified subscription writes
- AGENTS.md and removal of stale .claude/ config

### Fixed
- Grant and revoke isPro on Polar subscription events (B-1)
- Grant and revoke isPro on Paystack subscription events (B-1)
- Polar recurring_interval precedence and verify notifyWelcomePro(userId) (review I-1 and I-2)
- Sentry error-tracking middleware no longer throws on unserializable payloads
- Prisma Date instances preserved in BigInt serialisation extension
- Prisma curate repaired, stripped defaults and relations restored
- Numeric field coercion and dynamic import hoisting in services
- BigInt fields coerced with Number() and create payloads tightened in controllers
- Assignment relationships fetched manually to work around Prisma schema limitations
- Simple topic controller derives topics directly from course content instead of a separate table

### Changed
- Onboarding YouTube query now targets each question's correct-answer concept
- Prisma enum imports replaced with string-union types
- Function inputs narrowed to safe subset types
- Post-registration tasks moved to asynchronous background operations, DB transaction timeouts increased
- Google OAuth migrated to ID token verification, deprecated authorisation code flow endpoints removed

### Performance
- frontendSessionAuth caches user lookup with a 30-second TTL

## [2.2.0] - 2026-06-30

### Added
- Interleaved quiz learning flow: backend services, controllers, migrations, and test suites
- Documentation for quiz flow testing and analytics tracking for notification permissions
- Intelligent notification permission triggering after the user's first action, plus updated quiz result creation timestamps
- Expo notification service and router with vitest support
- Upload controller field renamed to 'document', detailed error handling, and PDF testing scripts

### Fixed
- Course creation userId field temporarily commented out to resolve schema mismatch
- CommonJS and ESM compatibility issue in fileService PDF parsing
- AppsFlyer S2S integration moved to API v3, OpenAI error handling improved, course persistence logic refined
- Chat conversation query optimisation

### Changed
- Prisma schema updated via introspection
- Email, auth, and Sentry configurations streamlined
- Deprecated scripts, tests, and documentation removed

## [2.1.0] - 2026-05-30

### Added
- Sentry integration and supporting utilities
- OneSignal service and test notification endpoint with unauthenticated support for testing
- Postman collection for authentication tests
- Google OAuth health check endpoint and Apple OAuth dual ID support
- Comprehensive debugging guides and automation tools
- Location utilities
- Pricing module
- Content generation in the course creation pipeline

### Fixed
- Apple OAuth configuration, redirect URI handling, and diagnostics
- Google and Apple sign-in flows
- Scheduler initialisation and job monitoring
- Sentry v10 API compatibility and MongoDB middleware issues
- Database connection error handling
- Production environment defaults
- ESLint errors and type safety improvements
- Quiz generation issues
- Chat issues

### Changed
- geoip-lite upgraded from v1.4.10 to v2.0.2
- Test mocks restructured

## [2.0.0] - 2026-05-01

### Added
- Standardized scheduler utilities for background task management
- Development and diagnostic utility scripts
- Health check endpoint and controller with monitoring
- OpenAI custom base URL configuration support
- Comprehensive deployment documentation
- Build and task queue fix documentation

### Fixed
- Removed unused expo dependency (reduced package count by 313)
- Resolved 17 moderate security vulnerabilities
- Fixed parent subscription reminder scheduler memory leak
- Resolved TypeScript compilation errors
- Fixed UUID import conflicts
- Corrected OAuth controller type issues
- Fixed OpenAI streaming async iterator types
- Resolved SMTP configuration property references
- Fixed OAuth route validation schemas
- Improved rate limiter configuration

### Changed
- Implemented parallel scheduler initialization to prevent blocking
- Enhanced server startup reliability and error handling
- Improved scheduler health monitoring and status reporting
- Updated TypeScript configuration for compatibility
- Enhanced development workflow with automated port management
- Improved error handling and logging throughout the application

### Security
- Eliminated PostCSS XSS vulnerability
- Fixed UUID buffer bounds check vulnerability
- Added comprehensive security overrides for dependencies
- Improved API security with proper validation schemas
- Enhanced rate limiting configuration

### Performance
- Reduced dependency tree by 20% (1567 → 1252 packages)
- Improved build performance with cleaner dependency management
- Enhanced server startup speed with parallel initialization
- Optimized scheduler execution and resource management

### Documentation
- Added comprehensive CLAUDE.md with project guidance
- Created deployment guide with setup instructions
- Documented all fixes and improvements
- Added troubleshooting guides and best practices

## [1.0.0] - Previous Release

Initial release with core functionality.
