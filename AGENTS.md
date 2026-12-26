# AGENTS.md

Authoritative guide for AI coding agents working in **learnrithm-backend**.
This Node.js + Express API serves the Learnrithm learning platform (courses, quizzes, AI chat, payments, notifications) and is consumed by the `learnrithm-frontend` (Next.js) and `learnrithm-mobile` (Expo) apps.

## Essential commands

```bash
npm run dev              # tsx watch, reads .env.development.local explicitly, port 8080
npm run type-check       # tsc --noEmit — ALWAYS run before committing (no bare @ts-ignore)
npm run lint             # ESLint 9 flat config, --fix --quiet
npm test                 # Vitest (globals enabled); suites in tests/{controllers,integration,...}
npm run test:watch       # watch mode
npm run build            # prisma generate → tsup (CJS output to dist/)
npm run dev:prisma:db    # prisma db push — push schema to LOCAL mongo (NOT migrations)
npm run dev:prisma:reset:force  # DESTRUCTIVE — full local DB reset
```

## Critical conventions & pitfalls

**Environment — `.env.development.local` is the real dev file.** `npm run dev` and the prisma scripts load `.env.development.local` **explicitly** (via `tsx --env-file` / `dotenv -e`), NOT `.env`. Reference `.env.example` for the full set; values are Zod-validated into `ENV` (see `src/validations/envSchema.ts`).

- Several env keys have **unsafe defaults** so the server boots with bogus values: `OPENAI_API_KEY`. When debugging auth or AI failures, verify the real value in `ENV.*`, not just `process.env`.
- `JWT_SECRET` is **required with no default** (boot fails fast without it): production gets it as a Cloudflare secret (forwarded via `FORWARD_ENV` in `cloudflare/container.ts`), dev loads `.env.development.local`, and tests inject one in `tests/setup.ts`.
- `NODE_ENV=production` changes error responses (`errorHandler.ts` strips detail). Tests asserting error shape may behave differently under prod.
- `DEBUG_PRISMA=true` enables SQL-like query logging; `MOCK_REFERRALS=true` fakes referrals in dev. Most ad-tracking/notification services silently no-op when their env keys are missing.

**The README is stale.** It claims NestJS/Socket.IO/NextAuth/Cloudinary/DeepL/Railway — none are in `package.json`. Trust `package.json`, not `readme.md`.

**Prisma + MongoDB constraints:**

- No `prisma migrate` for MongoDB — use `db push`. No migration history; schema edits can silently break existing data (the schema is full of `Json?` legacy fields).
- **Prisma schema is shared across backend, mobile, and frontend. Do NOT modify `prisma/schema.prisma` without approval** (see header comment).
- BigInt/Date serialization: `config/db/prisma.ts` wraps `$extends({ query })` to convert BigInt → Number. Don't `JSON.stringify` raw Prisma results directly (Date methods break silently). Prefer the extended client.
- `$use` middleware is NOT supported on MongoDB — only `$on('query')`.

**`server.ts` import order is load-bearing.** `dotenv.config()` runs first, then Sentry init, then all other imports that read env. Do not reorder the top of `src/server.ts`. Sentry is initialized as the 2nd thing; schedulers (8) start async after the server listens.

**Webhook routes bypass auth** and are mounted at root paths, NOT under `/api/v2`:

- `/v2/payment/polar/webhook`, `/v2/payment/paystack`, `/api/webhooks/revenuecat`.

**Auth accepts two JWT shapes via `frontendSessionAuth`** (`src/middleware/auth/frontendSessionAuth.ts`): frontend format `{ user: { id } }` and backend format `{ sub }`, both signed with the shared `JWT_SECRET`. `passport.use("jwt", jwtStrategy)` is initialized globally in `server.ts`.

**Package type is `commonjs`** (`module: Node16` / `moduleResolution: node16`, CJS output via tsup). Mixed ESM/CJS deps need dynamic `import()` — see the `generateUUID()` fallback pattern in `course-controller.ts`. Use Node 18+/20+.

## Architecture

**Layers:** `src/routes/api/v2/index.ts` → controllers (`src/controllers/`) → services (`src/services/`) → Prisma (`src/config/db/prisma.ts`). Routes are mounted under `/api/v2`; public routes (`/health`, `/auth`, `/oauth`, `/payment`) and webhooks (see above) are mounted separately.

**Adding an endpoint — reference templates:**

1. Controller: `src/controllers/course-controller.ts` — Zod schemas at the top, handlers wrapped in `asyncWrapper` (catches and forwards to `errorHandler`).
2. Route: `src/routes/api/v2/index.ts` — mount under `apiV2Routes`, apply `frontendSessionAuth` for protected routes, `aiRateLimiter` for `/ai` `/chat`.
3. Validation: add to `src/validations/<domain>Schema.ts`; use `stringNonEmpty` from `@/utils/zodUtils`, `validate(<schema>)` middleware before handlers.

**Domains** (controller ↔ route): auth/users, courses, AI/chat, quizzes + **quiz-flow** (interleaved topic↔quiz learning), payments (Polar + Paystack + RevenueCat), notifications (OneSignal + Expo), analytics, assignments, progress, gamification/streaks, course-generation.

**External integrations:** Express 5, Prisma 6 + MongoDB Atlas, Passport-JWT + custom Google/Apple OAuth controllers, OpenAI (`gpt-4o-mini` default, custom base URL supported) + LangChain, Polar/Paystack/RevenueCat payments, Sentry + pino/winston/chalk logger (the app logger is `@/utils/chalkLogger`, not plain `console`). Swagger UI at `/api-docs` (always) and `/api/v2/docs` (dev only).

**MCP connector** (`src/services/mcp/`, lets Claude/ChatGPT/Gemini read a learner's Learnrithm data with consent):
- Protocol router `src/routes/mcp/index.ts` is mounted in `server.ts` **before** `credentials`/CORS/origin filter/per-IP limiter on purpose: chatbot servers share IPs and use bearer tokens. Keep it there. It serves `/.well-known/oauth-*`, `/oauth/mcp/{authorize,token,register,revoke}` (MCP SDK handlers + `LearnrithmMcpOAuthProvider`) and stateless `POST /mcp`.
- Learner-facing endpoints live under `/api/v2/mcp` (`consent`, `grants`) with `frontendSessionAuth`. The web app's `/oauth/consent` page and Connectors page (`/dashboard/connectors`) call them through the frontend's `/api/mcp/*` proxy routes. ChatGPT identifies itself with a Client ID Metadata Document (`clientMetadataDocument.ts`, SSRF-safe fetch in `safeFetch.ts`); Claude and Gemini use dynamic client registration.
- "View on Learnrithm" links point at the web app (`MCP_WEB_APP_URL`, `app.learnrithm.com`). Lessons deep-link as `/dashboard/course/<id>?lesson=<module>-<lesson>` (0-based, the same indices as `Topic.moduleIndex`/`lessonIndex`). There's no single-quiz-result page yet, so quiz links go to `/dashboard/quiz`.
- Grants/clients are in the `McpGrant`/`McpClient` models; tokens are opaque and stored hashed. Password change/reset and account deletion call `revokeAllGrantsForUser`.
- Tools (`tools/learner.ts`, `tools/content.ts`, `tools/write.ts`, `tools/courses.ts`) are scoped to the token's user via `runTool()`. Profile data comes from `ConceptMastery` (not `UserLearningProfile`, which nothing writes), and courses are owned by `Course.userEmail`.
- Sync tools in `tools/write.ts` reuse the app's own write paths, so don't fork them:
  - `submit_quiz_answers` → `persistSoloQuizResult()` in `quiz-result-controller.ts`, the same function behind `POST /quiz/save-result`
  - `complete_topic` → `recordSubtopicCompletion()` in `course-controller.ts`
  - `check_in_streak` → `applyStreakAdvanceOnActivity()`
  - `log_study_session` adds seconds to `UserProgress.totalStudyTime` and writes a `LEARNING_SESSION_COMPLETED` activity event, which also serves as its replay marker
- Streak source of truth is `UserProgress`; `User.currentStreak`/`longestStreak` are ghost fields.
- In-chat cards (MCP Apps) live in `src/services/mcp/ui/`:
  - one `ui://learnrithm/card.html` resource with the `@modelcontextprotocol/ext-apps` browser runtime inlined (its trailing ES export is rewritten into `window.LearnrithmMcpApps`)
  - views are picked by `ok(data, view)` → `_meta["learnrithm/view"]`
  - the view script is plain JS in a string: set text with `textContent` only, never `innerHTML`
  - tests render the card in jsdom with a fake host (`tests/services/mcp/mcpCard.test.ts`)
- Course building (`tools/courses.ts`, scope `courses:create`): `create_course` checks `canGenerateCourse`, then `courseBuilds.ts` runs the app's own generation job (`startCourseGenerationJob` in `services/course/courseGenerationJobs.ts`, the pipeline `POST /ai/generate-course` uses) and, when it completes, saves the course through `saveCourseForUser()` (`services/course/courseCreationService.ts`, the same function behind `POST /course`). The result-to-course transform is `services/course/generatedCourse.ts` (`{ sections }` content, like mobile). It waits ~20 s and otherwise returns progress; `get_course_status` (and the card's `coursebuild` view, which polls it) returns the saved course with modules and lesson topicIds. Build state is in memory (single instance). One build per learner at a time; a repeat for the same topic is coalesced.
- `start_new_course` hands off to the web course builder (`/dashboard/create?course=&focus=`) for learners who want to set the course up themselves (documents, curriculum).
- Personal API key: an `McpGrant` whose `clientId` starts with `api-key:`. It has a one-year access token, no refresh token and read scopes only, with one per learner (`createApiKey`, `POST /api/v2/mcp/api-keys`).
- `GET /api/v2/quiz/results/:id` backs the web quiz result page that MCP quiz links open.
- Tests: `tests/services/mcp/` (end-to-end over supertest with an in-memory Prisma fake).

**Developer API** (`src/services/developerApi/`, "Learnrithm AI for Developers": other apps call the Kito tutor from their servers):
- Router `src/routes/developers/index.ts` is mounted in `server.ts` right after the MCP router, before CORS/origin filter/per-IP limiter, and sends **no CORS headers** on purpose. Keep both.
- Data lives in `devapi_*` Mongo collections reached with `prisma.$runCommandRaw` (`collections.ts`, `store.ts`), **not** in `prisma/schema.prisma`. Tests use the in-memory `Coll` (`createMemoryStore()` + `setDevStore()`).
- Two credentials (`keys.ts`): secret keys `lrn_live_…` (stored as SHA-256, refused when the request has an `Origin` header) and one-hour, one-student session tokens `lrn_sess_…` for the widget iframe. Auth is `middleware/auth/developerApiAuth.ts`.
- Chat extras (`chat.ts`): `session_id` saves the conversation (`devapi_chat_sessions`), weak topics are kept per student, and suggested/weak topics come from a `NEXT_TOPICS:` / `WEAK_TOPICS:` trailer the model appends; `splitTrailer` and `TrailerFilter` (streaming) strip it, so it must never reach the student, the logs or a saved session.
- Learning engine: `masteryModel.ts` is a pure function (knowledge tracing for `learned`, a forgetting curve for `retention`, a spacing cap, review dates); `learning.ts` stores evidence (`devapi_evidence`) and snapshots (`devapi_mastery`); `questions.ts` turns notes into concept-tagged questions and scores attempts. Options are put in a random order when a question is stored (`mixOptions`; the model writes the right answer second almost every time), except when they refer to each other by position; `DEVELOPER_API_SHUFFLE_OPTIONS=false` (set in `tests/setup.ts` and the e2e/pentest scripts) keeps the model's order. The research behind each rule, and which numbers are our own defaults, is in `docs/developer-api/learning-engine.md`; keep that table in step with the constants. The apps' own estimator in `src/services/mastery/` is separate and unchanged. `courses.ts` writes a course per student in the background (outline call, then one call per module, each through `recordAction`); the partner polls `GET /v1/courses/:id`, and a build with no progress for six minutes reads as failed because build state does not survive a restart. `scripts/developer-api-pentest.ts` attacks every endpoint (broken credentials, cross-partner access, injection, uploads, billing, accounts, flooding) on a throwaway server; run it after changing auth, routes or billing. `scripts/developer-api-e2e.ts` runs the whole flow on a real server and a throwaway Mongo.
- Model: every Developer API call uses `tutorModel()` in `config.ts`: `DEVELOPER_API_MODEL` when set, else `deepseek-flash` (the cheapest) on DeepSeek, whatever `OPENAI_MODEL` the apps run on. Pass it to any new model call.
- Every chat goes through `guard.ts` (`requireFunds` → `takeSlot` → `reserveMessage`) and `chat.ts` `settle()`, which writes the log, per-student and per-day totals and charges credits. Don't add a model call that skips them.
- Top-ups (`billing.ts`): Paystack for African partners, Polar elsewhere; the Polar branch is the first thing in `handleOrderPaid`. Crediting is idempotent on the payment reference. Paystack top-ups are credited from the app's one Paystack webhook (`/v2/payment/paystack`: `handlePaystackCreditCharge` is the first thing in `charge.success`, so a top-up is never treated as a learner's payment), with the browser callback and `reconcilePendingTopups` as backups. The naira price of a dollar is the live market rate (`fxRate.ts`: two public feeds, refreshed every six hours, ignored when out of range or older than three days) plus `DEVELOPER_CREDITS_FX_SPREAD_PCT` (2%); `DEVELOPER_CREDITS_NGN_PER_USD` fixes it by hand, and with no usable rate African partners fall back to Polar. Developers type top-ups in their own currency (`currencies.ts` maps country to currency; `topupLimitsFor`, `createLocalCheckout`): the live rate turns the amount into dollars of credit, rounded down; naira on Paystack is charged exactly as typed, everything else is charged its dollar worth (Polar charges in dollars only). The rate is never shown to the developer, on the page or the receipt. The smallest top-up is `minTopupUsdFor(provider)`: ₦100 worth on Paystack, $1 on Polar. Whenever credits land (payment, admin grant, configured grant) the owner gets a short letter from the founder (`thankForCredits` → `sendCreditsEmail`); the admin dashboard sends the same letter for grants made there. A payment's letter carries a PDF receipt (`receipts.ts`, drawn with `pdfkit`; the logo is inlined in `brandLogo.ts` because the server image has no `public/`), also served at `GET /v1/billing/receipts/:id` and the dashboard's `/billing/receipts/:id`. Receipts are made from the ledger entry of a payment only (never a gift, never another partner's) and are not tax invoices; `DEVELOPER_RECEIPT_SELLER` (lines split by `|`) sets the registered name, address and tax number shown under "From".
- `DEVELOPER_CREDIT_GRANTS` (a `wrangler.jsonc` var: `acct_id=dollars=label;…`) gives credits once per label at startup, for when the admin key is not to hand; `applyConfiguredGrants` in `billing.ts`.
- Accounts must confirm their email (link by email, `emails.ts`; tokens hashed in `devapi_email_tokens`) before creating keys, paying or setting a webhook; accounts with no `emailVerifiedAt` field predate this and count as confirmed. Password reset uses the same one-time tokens and always answers the same so it cannot reveal which emails exist.
- Credits: every model call first sets aside its worst-case cost (`holdFunds` in `guard.ts`) and gives it back after the real cost is charged, so parallel calls cannot take a balance below zero. A new model call needs a hold as well as `recordAction`.
- Webhooks (`webhooks.ts`): one https address per partner, set in the dashboard; deliveries are signed (Standard Webhooks headers), retried twice, logged in `devapi_webhook_deliveries`, and sent with `publicOnlyLookup` so a partner cannot aim them at internal addresses. Events: `course.ready`, `course.failed`, `assignment.submitted`, `exam.submitted`, `streak.milestone`, `credits.added`, `credits.low`, `credits.exhausted`, `ping`. An account receives only the events it subscribed to (`Partner.webhookEvents`; missing means all; `ping` always). The same set-up is available with a secret key at `/v1/webhook*`; the owner is emailed when a key changes the address. Emit with `emitWebhook()`; never await a partner's server on a request path.
- Explanation videos (`videos.ts`): each question, marked answer, exam review, course lesson and snap answer carries `video` (a YouTube link found with the apps' own `youtubeService`, one search per concept, cached, free) or `null`. A first search takes seconds on the server, so calls a student waits on answer at once with what is known (`videosNowAndLater`) and the rest is written onto the saved questions in the background; never required, never able to fail or slow a call much. `videos: false` on a request or `DEVELOPER_API_VIDEOS=false` (set in tests and the e2e/pentest scripts) turns it off.
- Error log (`errors.ts`, `devapi_errors`): the router's error handler gives every refusal a `request_id` (also `X-Request-Id`) and, when the request belongs to an account, keeps what was answered (never what was sent) for 30 days, at most 60 a minute per account; `GET /v1/errors` and the dashboard's Errors page read it. Model failures stay in the request log.
- Engagement (`engagement.ts`, no model calls): streaks are bumped by `touchStreak()` from chat `settle` and `recordEvidence` (never backwards, in the student's time zone); assignments give a document's questions to a list of students, one submission each, graded by `gradeAttempt(..., allowed)`; notifications are computed on read from mastery, streak, assignments and courses, and Learnrithm never contacts a partner's students itself.
- Study tools: `flashcards.ts` (decks from notes or a topic; due cards come from `studentMastery`; reviews are evidence) and snap-a-question (a photo read by `DEVELOPER_API_VISION_MODEL` when set, else `deepseek-flash` on DeepSeek, the only DeepSeek model that accepts images, else the main model; type checked by magic bytes; never stored) call the model, so they hold funds and log. `examsPlans.ts` does not: exams are timed papers from a partner's documents whose questions go out without answers until hand-in, and study plans come from the pure `buildPlan()` (spacing gaps documented in `learning-engine.md`).
- Senders: account emails and the founder's letters come from `developer@learnrithm.com` (`DEVELOPER_EMAIL_FROM`), payment emails from `billing@learnrithm.com` (`DEVELOPER_BILLING_EMAIL_FROM`); the founder's letters keep the founder's name and reply to the founder. A developer who confirms their email gets one welcome letter from the founder (`sendWelcomeEmail`) with the onboarding call link (`DEVELOPER_ONBOARDING_CALL_URL`, a NeetoCal page).
- Dashboard: a Next.js static export in its own repo, `learnrithmai/Learnrithm-Ai-Devs-Platform`, deployed as the Cloudflare Worker `learnrithm-developers` at `developers.learnrithm.com`. It talks to `/developers/dashboard/*`, which has CORS for `DEVELOPER_DASHBOARD_ORIGINS` only. Accounts (`accounts.ts`) use Argon2id; sessions are `lrn_dash_…` bearer tokens stored hashed. Self-serve accounts start on `credits` billing with no balance; caps, billing mode and `enabled` are admin-only.
- Public address: `https://api.learnrithm.com` is a separate thin Worker (`gateway/worker.mjs`, deployed by hand with `npx wrangler deploy` from `gateway/`) that forwards only `/v1`, `/dashboard`, `/widget*`, `/llms.txt`, `/demo` and `/billing` to `/developers/*` here over a service binding, and never admin or app routes. Docs, the npm client and the dashboard use that address; `backend.learnrithm.com/developers/*` still answers.
- Admin routes are `/developers/admin/*` (`x-admin-key`); `scripts/developer-partner.ts` creates a partner + key. npm client: `sdk/learnrithm/` (published as `learnrithm`). Docs: `docs/developer-api/README.md`, design in `docs/superpowers/specs/2026-12-25-developer-api-design.md`.

**Path aliases** (tsconfig + vitest): `@/`, `@controllers/`, `@middleware/`, `@routes/`, `@utils/`, `@services/`, `@config/`, `@validations/`.

## Testing

- Runner: **Vitest 3**, `globals: true`, `environment: node`, setup in `tests/setup.ts` (seeds fake env so `envSchema` parses).
- Unit tests mirror `src/` layout (`tests/controllers/`, `tests/services/`, ...). Integration tests in `tests/integration/` **mock Prisma** (`vi.mock('@/config/db/prisma')`) — no real DB needed.
- Path aliases resolve in tests. The Express `app` is exported from `src/server.ts` if you need supertest.

## Feature docs (link, don't re-read)

The **quiz-flow interleaved learning feature** is the dominant recent work — its docs are authoritative:

- Design + plan: [`docs/superpowers/specs/2026-06-24-quiz-interleaved-course-learning-flow-design.md`](docs/superpowers/specs/2026-06-24-quiz-interleaved-course-learning-flow-design.md), [`docs/superpowers/plans/2026-06-24-quiz-interleaved-course-learning-flow.md`](docs/superpowers/plans/2026-06-24-quiz-interleaved-course-learning-flow.md)
- API examples: [`docs/api/quiz-flow-api-examples.md`](docs/api/quiz-flow-api-examples.md)
- Impl summary: [`docs/implementation-summary/quiz-flow-implementation-summary.md`](docs/implementation-summary/quiz-flow-implementation-summary.md)
- Migration + deployment: [`docs/migrations/quiz-flow-migration.md`](docs/migrations/quiz-flow-migration.md), [`docs/deployments/quiz-flow-deployment-checklist.md`](docs/deployments/quiz-flow-deployment-checklist.md)

**New features follow `docs/superpowers/` convention:** design in `specs/`, executable plan in `plans/`, filenames dated `YYYY-MM-DD-<slug>.md`. See [`CONTRIBUTING.md`](CONTRIBUTING.md) for commit style (≤72-char subject, present tense, reference issues; ESLint Airbnb-base + Prettier).

Manual API testing: [`postman/README.md`](postman/README.md) (`Learnrithm-OAuth-Tests.postman_collection.json` — auth flows only; set `baseUrl` + `testEmail`/`testPassword`). No Postman coverage for quiz/course/AI/payment — use Swagger UI or the quiz-flow curl examples.

## Workspace context

This backend is one of three repos. The shared Prisma schema is kept in sync with `learnrithm-mobile/` and `learnrithm-frontend/`. When touching cross-repo concerns (auth tokens, schema, webhook payloads), verify consistency across all three. Throwaway diagnostic scripts at repo root (`test-*.js`, `check-*.js`, `fix-*.js`, `update-*.js`) are NOT part of the app — ignore them.
