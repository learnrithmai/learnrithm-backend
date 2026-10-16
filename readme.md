<img src="./public/Learnrithm.png" alt="Learnrithm Logo" width="50" height="50">

# Learnrithm Backend

A production-ready, TypeScript-first backend powering Learnrithm: AI-generated course & quiz content, PDF ingestion/processing, real-time features, and integrations for email, payments and storage.

---

## Quick summary / What's in this repo
- TypeScript Node backend (Express) with Prisma (MongoDB) ORM.
- AI integrations: OpenAI + LangChain; Respan instrumentation available.
- PDF/text ingestion and processing (mammoth, pdf-parse, PDF extraction helpers).
- Exam-bank ingestion scripts (ingest for many exam sources).
- Real-time features and automation (cron jobs, socket support, background scripts).
- Cloudflare Worker support (wrangler), Dockerfile, and CI-ready tooling.
- Tests and E2E helpers using Vitest and many ad-hoc test scripts.

Notable root files & folders:
- src/ — application source (server, services, routes, etc.)
- prisma/ — Prisma schema & migrations
- cloudflare/ — Cloudflare worker code / config
- scripts/ — utility scripts
- tests/ & many test-*.ts/js files (E2E/payment/telegram/youtube/pdf tests)
- CHANGELOG.md, CONTRIBUTING.md, AGENTS.md, ENDPOINT_TEST_REPORT.md
- .env.example — full list of environment variables
- package.json — scripts and dependencies (version: 2.0.0)

(There are more files in the repo — see the GitHub UI: https://github.com/learnrithmai/learnrithm-backend)

---

## Features
- AI-powered quiz & course generation using OpenAI + LangChain.
- PDF ingestion & extraction pipelines for lesson content.
- Exam-bank ingestion scripts for multiple countries/sets (regents, jamb, india, etc).
- Sentry / telemetry instrumentation support.
- Email sending (Brevo/Zeptomail/Nodemailer) and notifications (OneSignal, Telegram hooks).
- Payment/webhook integrations (Paystack, Polar, RevenueCat).
- Cloud storage support: AWS S3 / Azure / Cloudinary.
- Dev tooling: tsx dev server, tsup build, prisma generate/push, vitest tests.

---

## Tech stack
- Language & runtime: Node.js (>=14.16), TypeScript
- Frameworks/libraries: express, zod, express-zod-safe, langchain, openai, prisma
- DB: MongoDB (configured through Prisma; see .env.example DATABASE_URL)
- Testing: vitest, supertest
- CI/infra tools: Docker, wrangler (Cloudflare), GitHub Actions (CI hinted), Railway used historically
- Observability: Sentry, pino/winston logging
- Others: multer, pdf-parse, mammoth, axios, bcryptjs, passport-jwt

---

## Quickstart (development)
1. Clone
   git clone https://github.com/learnrithmai/learnrithm-backend.git
   cd learnrithm-backend

2. Install
   npm install

3. Copy environment
   cp .env.example .env.development.local
   Edit .env.development.local and fill required values:
   - DATABASE_URL (mongodb://...)
   - OPENAI_API_KEY
   - JWT_SECRET
   - Any third-party keys you need for local flows (emails, storage, etc.)

   Note: many dev scripts use .env.development.local. Production uses .env.

4. Generate Prisma client and push schema (if you have DB access)
   npx prisma generate
   dotenv -e .env.development.local -- prisma db push

5. Run dev server
   npm run dev
   (The dev script runs tsx watch with .env.development.local)

6. Build (production)
   npm run build
   npm start

---

## Important npm scripts
- npm run dev — local dev (tsx watch, uses .env.development.local)
- npm run build — prisma generate + tsup build
- npm start — start built server (node dist/server.js)
- npm run test — run vitest
- prisma helpers:
  - npm run dev:prisma:db — prisma db push for development env
  - npm run dev:prisma:studio — open Prisma Studio
- cf:deploy / cf:dev / cf:tail — Cloudflare wrangler commands
- ingest:* — exam bank ingestion scripts (regents, jamb, india-*, enem, etc.)
- test:pdf / test:openai — various quick test scripts for PDF / OpenAI checks

See package.json for full script list.

---

## Configuration & env
See .env.example (root). Key variables:
- DATABASE_URL — MongoDB connection string used by Prisma
- OPENAI_API_KEY / OPENAI_MODEL — AI model config
- JWT_SECRET & expiration settings
- STORAGE / S3 / AZURE keys
- EMAIL_SMTP_* or BREVO_API_KEY
- TELEGRAM_BOT_TOKEN / WEBHOOK secrets
- SENTRY_DSN

Many optional services are supported; the app checks for service keys at runtime — unset any you don't use.

---

## API docs
Swagger is available when the server is running (swagger-jsdoc + swagger-ui-express). Common location:
http://localhost:<PORT>/api-docs
(PORT defaults to value in your .env — .env.example uses 3000)

---

## Database & Prisma notes
- Repo includes Prisma client dependency and a prisma folder.
- Prisma is configured for MongoDB (see .env.example DATABASE_URL).
- Before running: npx prisma generate; use prisma db push or migrate commands as needed.

---

## Deployment
- Docker: a Dockerfile is provided at repo root. Build and run for containerized deployment.
- Cloudflare Workers: wrangler config present; use npm run cf:deploy for Workers.
- CI/CD & hosting: repository includes production-focused build scripts; deployment to platforms such as Railway or container registries is supported.

---

## Tests
- Unit & integration tests with Vitest: npm run test
- Additional E2E scripts exist (test-telegram-e2e.ts, test-payments-e2e.ts, etc.) used for manual E2E/testing flows.
- There is an ENDPOINT_TEST_REPORT.md documenting endpoint checks.

---

## Security & best-practices
- Keep secrets out of the repo — use environment variables and secret managers.
- Use HTTPS in production.
- Rotate keys and treat OpenAI/Anam/Payment keys as sensitive.
- Use rate limiting and input validation (app includes rate-limiter-flexible and zod-based validation patterns).

---

## Contributing & guidance
- See CONTRIBUTING.md for contributor workflow and standards.
- AGENTS.md contains docs about any automated agents or AI workflows.
- CHANGELOG.md contains the project changelog — consult it for recent release notes.

---

## What's new / release pointer
- Current package.json version: 2.0.0.
- Recent/important areas added in this codebase:
  - TypeScript-first refactor/build (tsup, tsx dev)
  - LangChain/OpenAI-based content generation & Respan instrumentation
  - Many ingestion scripts for exam banks and exam sources
  - Cloudflare worker support and wrangler configs
  - Extensive test & E2E scripts for payments, Telegram, PDF extraction
  - See CHANGELOG.md for the full detailed commit/release history

---

## Troubleshooting
- If prisma client errors: run npx prisma generate and confirm DATABASE_URL.
- If OpenAI calls fail: validate OPENAI_API_KEY and OPENAI_BASE_URL if using a proxy.
- If environment issues in dev: confirm you have .env.development.local (dev scripts reference it).

---

## License
MIT — see LICENSE file.
