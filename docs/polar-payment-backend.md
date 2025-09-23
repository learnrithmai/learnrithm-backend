# 🚀 Learnrithm AI — Complete Backend Integration Guide (Polar)

This is the **complete, production-ready backend playbook** for migrating Learnrithm AI from **Lemon Squeezy → Polar**. No fluff. Everything your team needs to implement, test, and operate the new flow.

Target stack: **Next.js (TS) for frontend + light API** and **Express.js (TS) for authoritative backend**, **Prisma** for DB, **Redis + BullMQ** for background jobs.

---

## TL;DR (one line)

Next.js creates checkouts and verifies them on return for instant UX; Express owns webhooks, reconciliation, background jobs, and is the long-term source of truth.

---

## Table of contents

1. Architecture & responsibilities
2. Environment variables
3. DB schema (Prisma) + migration notes
4. Endpoints & contracts (Next.js + Express)
5. Webhook security & middleware (exact code)
6. Webhook controller (detailed) + idempotency
7. Verify-checkout endpoint (Next.js) — code
8. Checkout creation (Next.js) — code
9. Background worker (BullMQ) — code
10. Reconciliation job (daily)
11. Error handling, logging, observability
12. Testing (ngrok + sandbox) — step-by-step
13. Deployment checklist
14. Troubleshooting & common gotchas

---

## Only the Backend ExpressJS (TS) Usage:

## 1) Architecture & responsibilities

- **Next.js (App server/API routes)** => Dont Implement This for the front end rpo!!

  - Auth/session handling
  - `POST /api/checkout-session` — create Polar checkout and persist `checkoutId`
  - `GET /api/verify-checkout` — immediate verify and optimistic grant
  - Lightweight endpoints for account info

- **Express**

  - `POST /webhooks/polar` — secure webhook ingestion (raw body + HMAC verify)
  - Worker & queue (BullMQ) for processing webhook events async
  - Reconciliation services: periodic sync with Polar for drift
  - Admin endpoints, reporting, manual reconciliation

- **Shared**

  - Single Postgres DB via Prisma
  - Redis for BullMQ + session store (if using server sessions)

Why this split: Next.js stays fast for UI & SSR. Express avoids serverless limits for webhooks, long-lived DB pools, and workers.

---

## 2) Environment variables (required)

```
APP_URL=https://app.learnrithm.ai
POLAR_ACCESS_TOKEN=sk_live_...
POLAR_WEBHOOK_SECRET=whsec_...
DATABASE_URL=postgres://...
REDIS_URL=redis://...
SENTRY_DSN=...
NODE_ENV=production
```

Protect these in your secrets manager.

---

## 3) Database schema (Prisma) — full

Place in `prisma/schema.prisma`. Adjust types to fit your project.

```prisma
generator client {
  provider = "prisma-client-js"
}

datasource db {
  provider = "postgresql"
  url      = env("DATABASE_URL")
}

model User {
  id                  String   @id @default(uuid())
  email               String   @unique
  name                String?
  passwordHash        String?
  polarCustomerId     String?  // Polar's customer id
  polarSubscriptionId String?
  subscriptionStatus  String?  // active | trialing | past_due | canceled | none
  currentPeriodEnd    DateTime?
  lastCheckoutId      String?
  createdAt           DateTime @default(now())
  updatedAt           DateTime @updatedAt
}

model Checkout {
  id        String   @id
  userId    String
  product   String
  status    String
  expiresAt DateTime?
  createdAt DateTime @default(now())
  user      User     @relation(fields: [userId], references: [id])
}

model SubscriptionInvoice {
  id        String   @id
  userId    String
  amount    Int
  currency  String
  status    String
  createdAt DateTime @default(now())
  user      User     @relation(fields: [userId], references: [id])
}

model PaymentEvent {
  id          String   @id @default(uuid())
  providerId  String   @unique
  type        String
  payload     Json
  processed   Boolean  @default(false)
  createdAt   DateTime @default(now())
}
```

Run `prisma migrate dev --name polar-migration` and deploy migrations.

---

## 4) Endpoints & contracts (complete)

### Next.js (serverless/app routes) => Dont Implement This for the front end rpo!!

- `POST /api/checkout-session`

  - Body: `{ planId: string, coupon?: string }`
  - Auth: server session
  - Action: create Polar checkout, persist `Checkout` row, return `{ checkoutUrl, checkoutId }`

- `GET /api/verify-checkout?checkoutId=xxx`

  - Action: call Polar checkout GET, return `{ subscriptionActive: boolean, status, subscriptionId?, currentPeriodEnd? }`

- `GET /api/me` — returns user + subscription fields from DB.

- `GET /api/manage-billing` — server returns provider-managed billing portal URL or redirect.

### Express

- `POST /webhooks/polar` — header `Polar-Webhook-Signature`, raw JSON body. Returns 200 immediately on valid signature.
- Optional admin: `POST /admin/reconcile-user` (manual reconciliation)

---

## 5) Webhook security & middleware (exact code)

This is copy-paste ready. Put it in `src/middleware/polar-webhook-middleware.ts`.

```ts
import express, { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';

export const rawBodyParser = express.raw({ type: 'application/json' });

export function verifyPolarSignature(
  req: Request,
  res: Response,
  next: NextFunction
) {
  const signature =
    req.header('Polar-Webhook-Signature') ||
    req.header('polar-webhook-signature');
  if (!signature) return res.status(401).send('Missing signature');
  const secret = process.env.POLAR_WEBHOOK_SECRET!;
  const raw = (req as any).body as Buffer;
  const expected = crypto
    .createHmac('sha256', secret)
    .update(raw)
    .digest('hex');
  try {
    if (
      !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature))
    ) {
      return res.status(401).send('Invalid signature');
    }
  } catch (e) {
    return res.status(401).send('Invalid signature comparison');
  }
  next();
}
```

Mount route in your Express app:

```ts
import express from 'express';
import polarWebhooks from './routes/polar-webhooks';
const app = express();
app.use('/webhooks', polarWebhooks);
```

Where `routes/polar-webhooks.ts` uses `rawBodyParser` and `verifyPolarSignature` for that route only.

---

## 6) Webhook controller (detailed) + idempotency

File: `src/controllers/polar-webhook-controller.ts`

Key points:

- Persist every incoming webhook into `PaymentEvent` (providerId from event.id).
- If `PaymentEvent` with same `providerId` exists, return 200 (idempotent). Do not reprocess.
- Enqueue actual processing into BullMQ worker (fast ack). Worker handles DB updates and side effects.

Controller code (simplified):

```ts
import { Request, Response } from 'express';
import prisma from '@/lib/prisma';
import { queue } from '@/lib/queue';

export async function polarWebhookHandler(req: Request, res: Response) {
  const event = req.body as any;
  const providerId = event.id || event.event_id || event.data?.id;
  if (!providerId) return res.status(400).send('missing id');

  const existing = await prisma.paymentEvent.findUnique({
    where: { providerId },
  });
  if (existing) return res.status(200).send('already processed');

  await prisma.paymentEvent.create({
    data: { providerId, type: event.type || event.event, payload: event },
  });
  // enqueue
  await queue.add('process-polar-event', { providerId });
  return res.status(200).send('ok');
}
```

Worker (below) will process `process-polar-event` jobs.

---

## 7) Worker: processing webhook events (BullMQ)

Worker responsibilities:

- Load `PaymentEvent` by `providerId`
- Parse event type
- Map data to your internal models
- Update `User`, `Checkout`, `SubscriptionInvoice` accordingly
- Set `processed=true` on `PaymentEvent`
- Emit notifications/email tasks if needed

Worker code skeleton (`src/worker/processor.ts`):

```ts
import { Worker } from 'bullmq';
import prisma from '@/lib/prisma';
import { QUEUE_NAME, connection } from '@/lib/queue';

new Worker(QUEUE_NAME, async (job) => {
  const { providerId } = job.data;
  const ev = await prisma.paymentEvent.findUnique({ where: { providerId } });
  if (!ev) return;
  if (ev.processed) return;
  const payload = ev.payload as any;
  const type = ev.type || payload.type;

  switch (type) {
    case 'subscription.created':
    case 'subscription.updated':
      await handleSubscription(payload);
      break;
    case 'order.paid':
      await handleOrderPaid(payload);
      break;
    case 'subscription.canceled':
      await handleSubscriptionCanceled(payload);
      break;
    default:
      console.log('unhandled', type);
  }
  await prisma.paymentEvent.update({
    where: { providerId },
    data: { processed: true },
  });
});
```

Implement `handleSubscription`, `handleOrderPaid`, `handleSubscriptionCanceled` carefully:

- Prefer `customer.external_id` to map to `User.id`.
- If external_id missing, fallback to `customer.email` lookup.
- Use DB transactions when updating multiple tables.

---

## 8) Verify-checkout endpoint (Next.js) — exact code

Put in `app/api/payments/verify/route.ts` or `pages/api/verify-checkout.ts`.

```ts
import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/prisma';

export async function GET(req: NextRequest) {
  const checkoutId = req.nextUrl.searchParams.get('checkoutId');
  if (!checkoutId)
    return NextResponse.json({ error: 'missing' }, { status: 400 });

  // server call to Polar
  const r = await fetch(
    `${process.env.POLAR_API_BASE}/v1/checkouts/${checkoutId}`,
    {
      headers: { Authorization: `Bearer ${process.env.POLAR_ACCESS_TOKEN}` },
    }
  );
  if (!r.ok) return NextResponse.json({ status: 'error' }, { status: 502 });
  const checkout = await r.json();

  if (
    checkout.status === 'succeeded' ||
    checkout.status === 'paid' ||
    checkout.subscription
  ) {
    // immediate local-upsert for UX
    const userCheckout = await prisma.checkout.findUnique({
      where: { id: checkoutId },
    });
    if (userCheckout) {
      await prisma.user.update({
        where: { id: userCheckout.userId },
        data: {
          polarSubscriptionId: checkout.subscription?.id || undefined,
          subscriptionStatus: 'active',
          currentPeriodEnd: checkout.subscription?.current_period_end
            ? new Date(checkout.subscription.current_period_end * 1000)
            : undefined,
        },
      });
    }
    return NextResponse.json({ subscriptionActive: true });
  }
  return NextResponse.json({
    subscriptionActive: false,
    status: checkout.status,
  });
}
```

Notes: this is optimistic; the webhook will be canonical.

---

## 9) Checkout creation (Next.js) — exact code

`app/api/payments/create-checkout/route.ts` (server route)

```ts
import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/prisma';

export async function POST(req: NextRequest) {
  const body = await req.json();
  const { planId } = body;
  const session = await getServerSession(); // your auth
  if (!session?.user)
    return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });

  const payload = {
    products: [planId],
    external_customer_id: session.user.id,
    success_url: `${process.env.APP_URL}/payment/success?checkoutId={CHECKOUT_ID}`,
    cancel_url: `${process.env.APP_URL}/pricing`,
    metadata: { userId: session.user.id },
  };

  const r = await fetch(`${process.env.POLAR_API_BASE}/v1/checkouts`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.POLAR_ACCESS_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  if (!r.ok)
    return NextResponse.json({ error: 'provider error' }, { status: 502 });
  const checkout = await r.json();
  await prisma.checkout.create({
    data: {
      id: checkout.id,
      userId: session.user.id,
      product: planId,
      status: checkout.status,
      expiresAt: checkout.expires_at ? new Date(checkout.expires_at) : null,
    },
  });
  return NextResponse.json({
    checkoutUrl: checkout.url,
    checkoutId: checkout.id,
  });
}
```

---

## 10) Reconciliation job (daily)

Create a cron worker that:

- Finds users with `subscriptionStatus` not `active` but have `polarSubscriptionId`
- Calls Polar API `/v1/subscriptions/{id}` to get current state
- Reconciles DB (update `subscriptionStatus`, `currentPeriodEnd`, etc.)
- Logs mismatches for manual review

This prevents drift if webhooks missed or failed.

---

## 11) Error handling, logging, observability

- Log every failed webhook payload (store to S3 or a DB table) along with headers.
- Use Sentry for exceptions.
- Metrics: webhook receive count, webhook processing failure rate, queue length, reconciliation failures.
- Alerts: webhook failure rate > 1% for 30m, queue backlog > 100

---

## 12) Testing (step-by-step)

1. Start Next.js + Express locally.
2. Run ngrok: `ngrok http 3001` (replace with your Express port).
3. In Polar dashboard, add webhook endpoint: `https://<ngrok>.ngrok.io/webhooks/polar` and set webhook secret.
4. Use Postman or the Polar dashboard to simulate events or run real sandbox checkout flows.
5. Test scenarios:

   - New checkout -> success: verify immediate grant + webhook `subscription.created`
   - Renewal -> `order.paid` creates invoice
   - Failed payment -> `payment.failed` or `invoice.payment_failed` flows to `past_due`
   - Cancel -> `subscription.canceled` sets `canceled` and respects `currentPeriodEnd`

6. Replay a webhook twice to verify idempotency.

Sample curl to simulate webhook (replace signature with correct HMAC):

```bash
curl -X POST https://<ngrok>.ngrok.io/webhooks/polar \
  -H "Content-Type: application/json" \
  -H "Polar-Webhook-Signature: <calculated-hmac>" \
  -d '{"id":"evt_123","type":"subscription.created","data":{"id":"sub_123","customer":{"external_id":"user-uuid"},"status":"active","current_period_end":1710000000}}'
```

---

## 13) Deployment checklist

- Deploy Express to a container host (Render / Cloud Run / Railway). Keep it warm.
- Deploy Next.js to Vercel (or your host). Next.js calls Express only for heavy tasks if you prefer.
- Configure Polar webhook to production URL and store `POLAR_WEBHOOK_SECRET`.
- Enable monitoring and alerting.

---

## 14) Troubleshooting & common gotchas

- **Signature mismatch**: ensure `express.raw` is used and the raw buffer is what you HMAC.
- **Duplicate events**: always check `PaymentEvent.providerId` for idempotency.
- **Race condition**: verify-checkout optimistic update vs webhook—webhook should reconcile later; use timestamps to choose authoritative record.
- **Serverless DB pooling**: don’t run webhook consumer on serverless without a connection pool; prefer a container.
- **Timezones**: Polar timestamps are unix seconds; convert carefully.

---

If you want, I will now generate _drop-in ready_ TypeScript files for:

- `routes/polar-webhooks.ts`
- `middleware/polar-webhook-middleware.ts`
- `controllers/polar-webhook-controller.ts`
- `app/api/payments/create-checkout/route.ts` (Next.js)
- `app/api/payments/verify/route.ts` (Next.js)
- `worker/processor.ts` (BullMQ)

Say **"generate files"** and I’ll create them with types and Prisma calls matching the schema above.

## routes/polar-webhooks.ts

**Purpose:** mounts the Polar webhook route and applies the raw-body + signature middleware so Express can securely receive Polar webhooks.

```ts
// src/routes/polar-webhooks.ts
import { Router } from 'express';
import {
  rawBodyParser,
  verifyPolarSignature,
} from '@/middleware/polar-webhook-middleware';
import { polarWebhookHandler } from '@/controllers/polar-webhook-controller';

const router = Router();

// IMPORTANT: apply rawBodyParser and verifyPolarSignature on this route only
router.post('/polar', rawBodyParser, verifyPolarSignature, polarWebhookHandler);

export default router;
```

**Mount** in `app.ts`: `app.use('/webhooks', polarWebhooks)`

**Test:** expose server with ngrok and send signed payload. Expect 200 and `PaymentEvent` row.

---

## middleware/polar-webhook-middleware.ts

**Purpose:** read raw request body (Buffer) and verify HMAC-SHA256 signature header from Polar. Must be applied only to webhook route.

```ts
// src/middleware/polar-webhook-middleware.ts
import express, { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';

export const rawBodyParser = express.raw({ type: 'application/json' });

export function verifyPolarSignature(
  req: Request,
  res: Response,
  next: NextFunction
) {
  const signature =
    req.header('Polar-Webhook-Signature') ||
    req.header('polar-webhook-signature');
  if (!signature) return res.status(401).send('Missing signature header');

  const secret = process.env.POLAR_WEBHOOK_SECRET;
  if (!secret) return res.status(500).send('Webhook secret not configured');

  const raw = (req as any).body as Buffer;
  if (!raw || !Buffer.isBuffer(raw))
    return res.status(400).send('Invalid raw body');

  const expected = crypto
    .createHmac('sha256', secret)
    .update(raw)
    .digest('hex');

  try {
    const sigBuffer = Buffer.from(signature, 'utf8');
    const expectedBuffer = Buffer.from(expected, 'utf8');
    if (
      sigBuffer.length !== expectedBuffer.length ||
      !crypto.timingSafeEqual(expectedBuffer, sigBuffer)
    ) {
      return res.status(401).send('Invalid signature');
    }
  } catch (e) {
    return res.status(401).send('Signature verification failed');
  }

  next();
}
```

**Notes:** use `express.raw` **only** on this route. If Polar uses base64 signature, decode accordingly.

---

## controllers/polar-webhook-controller.ts

**Purpose:** ingest webhook payload, persist `PaymentEvent` (idempotency), enqueue processing job or call processor directly.

```ts
// src/controllers/polar-webhook-controller.ts
import { Request, Response } from 'express';
import prisma from '@/lib/prisma'; // Prisma client
import { queue } from '@/lib/queue'; // optional - if removed call processor directly

export async function polarWebhookHandler(req: Request, res: Response) {
  const event = req.body as any;
  const providerId = event?.id || event?.event_id || event?.data?.id;
  if (!providerId) return res.status(400).send('missing event id');

  try {
    const existing = await prisma.paymentEvent.findUnique({
      where: { providerId },
    });
    if (existing) return res.status(200).send('already processed');

    await prisma.paymentEvent.create({
      data: {
        providerId,
        type: event.type || event.event || 'unknown',
        payload: event,
      },
    });

    if (queue) {
      await queue.add('process-polar-event', { providerId });
    } else {
      // If no queue, call processor asynchronously (non-blocking)
      import('@/worker/processor')
        .then((m) => m.processPolarEvent(providerId))
        .catch((err) => console.error('proc err', err));
    }

    return res.status(200).json({ received: true });
  } catch (err) {
    console.error('polarWebhookHandler error', err);
    return res.status(500).send('internal error');
  }
}
```

**Test:** send signed webhook; expect `paymentEvent` row and job enqueued or processor invoked.

---

## worker/processor.ts (callable processor)

**Purpose:** idempotent function that materializes changes from `PaymentEvent` into DB. Call from worker or directly if no queue.

```ts
// src/worker/processor.ts
import prisma from '@/lib/prisma';

export async function processPolarEvent(providerId: string) {
  const ev = await prisma.paymentEvent.findUnique({ where: { providerId } });
  if (!ev) throw new Error('PaymentEvent not found');
  if (ev.processed) return;

  const payload = ev.payload as any;
  const type = ev.type || payload.type;

  if (type === 'subscription.created' || type === 'subscription.updated') {
    const sub = payload.data ?? payload;
    const customerExternalId = sub.customer?.external_id;
    const userId =
      customerExternalId ??
      (sub.customer?.email ? await findUserByEmail(sub.customer.email) : null);
    if (userId) {
      await prisma.user.update({
        where: { id: userId },
        data: {
          polarSubscriptionId: sub.id,
          subscriptionStatus: sub.status,
          currentPeriodEnd: sub.current_period_end
            ? new Date(sub.current_period_end * 1000)
            : null,
        },
      });
    } else {
      console.warn('No user found for subscription event', sub);
    }
  } else if (type === 'order.paid' || type === 'invoice.payment_succeeded') {
    const order = payload.data ?? payload;
    const userId =
      order.customer?.external_id ??
      (order.customer?.email
        ? await findUserByEmail(order.customer.email)
        : null);
    if (userId) {
      await prisma.subscriptionInvoice.create({
        data: {
          id: order.id,
          userId,
          amount: Math.round(order.amount ?? order.total ?? 0),
          currency: order.currency ?? 'USD',
          status: 'paid',
        },
      });
    }
  } else if (type === 'subscription.canceled') {
    const sub = payload.data ?? payload;
    await prisma.user.updateMany({
      where: { polarSubscriptionId: sub.id },
      data: { subscriptionStatus: 'canceled' },
    });
  } else {
    console.log('Unhandled event type in processor:', type);
  }

  await prisma.paymentEvent.update({
    where: { providerId },
    data: { processed: true },
  });
}

async function findUserByEmail(email: string) {
  const u = await prisma.user.findUnique({ where: { email } });
  return u?.id ?? null;
}
```

**Notes:** wrap multi-table updates in transactions for safety.

---

## worker/worker.ts (BullMQ example) — optional

**Purpose:** show how to wire a BullMQ worker if you keep Redis. If you've removed Redis, ignore.

```ts
// src/worker/worker.ts
import { Worker } from 'bullmq';
import { processPolarEvent } from './processor';
import { connection } from '@/lib/queue';

const worker = new Worker(
  'default',
  async (job) => {
    const { providerId } = job.data;
    await processPolarEvent(providerId);
  },
  { connection }
);

worker.on('failed', (job, err) => {
  console.error('Job failed', job?.id, err);
});
```

---

## app/api/payments/create-checkout/route.ts (Next.js) — doc

**Purpose:** Next.js server route to create a Polar checkout and persist it. Frontend will call this to start checkout flow.

```ts
// app/api/payments/create-checkout/route.ts
import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/prisma';

export async function POST(req: NextRequest) {
  const body = await req.json();
  const { planId } = body;
  const session = await getServerSession(); // replace with your auth retrieval
  if (!session?.user)
    return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });

  const payload = {
    products: [planId],
    external_customer_id: session.user.id,
    success_url: `${process.env.APP_URL}/payment/success?checkoutId={CHECKOUT_ID}`,
    cancel_url: `${process.env.APP_URL}/pricing`,
    metadata: { userId: session.user.id },
  };

  const r = await fetch(`${process.env.POLAR_API_BASE}/v1/checkouts`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.POLAR_ACCESS_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  if (!r.ok)
    return NextResponse.json({ error: 'provider error' }, { status: 502 });
  const checkout = await r.json();

  await prisma.checkout.create({
    data: {
      id: checkout.id,
      userId: session.user.id,
      product: planId,
      status: checkout.status,
      expiresAt: checkout.expires_at ? new Date(checkout.expires_at) : null,
    },
  });

  return NextResponse.json({
    checkoutUrl: checkout.url,
    checkoutId: checkout.id,
  });
}
```

**Notes:** use `external_customer_id` and `metadata.userId` to map webhooks to users.

---

## app/api/payments/verify/route.ts (Next.js) — doc

**Purpose:** verify checkout after Polar redirects user back to `/payment/success` for immediate UX.

```ts
// app/api/payments/verify/route.ts
import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/prisma';

export async function GET(req: NextRequest) {
  const checkoutId = req.nextUrl.searchParams.get('checkoutId');
  if (!checkoutId)
    return NextResponse.json({ error: 'missing' }, { status: 400 });

  const r = await fetch(
    `${process.env.POLAR_API_BASE}/v1/checkouts/${checkoutId}`,
    { headers: { Authorization: `Bearer ${process.env.POLAR_ACCESS_TOKEN}` } }
  );
  if (!r.ok) return NextResponse.json({ status: 'error' }, { status: 502 });
  const checkout = await r.json();

  if (checkout.status === 'succeeded' || checkout.subscription) {
    const userCheckout = await prisma.checkout.findUnique({
      where: { id: checkoutId },
    });
    if (userCheckout) {
      await prisma.user.update({
        where: { id: userCheckout.userId },
        data: {
          polarSubscriptionId: checkout.subscription?.id || undefined,
          subscriptionStatus: 'active',
          currentPeriodEnd: checkout.subscription?.current_period_end
            ? new Date(checkout.subscription.current_period_end * 1000)
            : undefined,
        },
      });
    }
    return NextResponse.json({ subscriptionActive: true });
  }

  return NextResponse.json({
    subscriptionActive: false,
    status: checkout.status,
  });
}
```

**Notes:** optimistic. Webhook is canonical.

---

## ENV keys used

- `POLAR_WEBHOOK_SECRET`
- `POLAR_ACCESS_TOKEN`
- `POLAR_API_BASE` (e.g. `https://api.polar.com`)
- `APP_URL`
- `DATABASE_URL`

---

## Practical pointers

- If you removed Redis/BullMQ: replace `queue.add(...)` with `processPolarEvent(providerId)` calls but call them asynchronously:

```ts
processPolarEvent(providerId).catch((err) => {
  console.error('processor failed', err);
  // optionally flag event for manual retry
});
```

- Keep `PaymentEvent` persistent — it’s your audit trail and idempotency source.
- Test signature verification locally with ngrok using exact raw payload.
