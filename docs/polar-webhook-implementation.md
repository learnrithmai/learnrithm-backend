# Polar Webhook Implementation

This document describes the Polar webhook implementation for the Learnrithm backend.

## Components

### 1. Middleware (`src/middleware/polar-webhook-middleware.ts`)

- **rawBodyParser**: Preserves raw body buffer for signature verification
- **verifyPolarSignature**: Verifies HMAC SHA256 signature using POLAR_WEBHOOK_SECRET
- **polarWebhookMiddleware**: Combined middleware stack for easy use

### 2. Controller (`src/controllers/polar-webhook-controller.ts`)

- **polarWebhookHandler**: Main webhook handler with idempotent event processing
- **getWebhookStatus**: Debug endpoint to check event processing status

### 3. Routes (`src/routes/polar-webhooks.ts`)

- `POST /webhooks/polar`: Main webhook endpoint
- `GET /webhooks/polar/status/:eventId`: Status check endpoint

### 4. Worker (`src/worker/processor.ts`)

- Background job processor using BullMQ
- Handles different Polar event types:
  - `checkout.updated`
  - `subscription.created`
  - `subscription.updated`
  - `subscription.cancelled`
  - `order.created`

### 5. Queue (`src/lib/queue.ts`)

- Redis-based BullMQ queue configuration
- Connection management and job options

## Environment Variables Required

Add these to your `.env` file:

```bash
# Polar Configuration
POLAR_ACCESS_TOKEN=sk_live_...
POLAR_WEBHOOK_SECRET=whsec_...

# Redis Configuration
REDIS_URL=redis://localhost:6379
```

## Database Schema

The following models were added to `prisma/schema.prisma`:

```prisma
model PaymentEvent {
  id          String   @id @default(auto()) @map("_id") @db.ObjectId
  providerId  String   @unique // Polar event ID for idempotency
  eventType   String   // Event type from webhook
  payload     Json     // Full webhook payload
  processed   Boolean  @default(false)
  createdAt   DateTime @default(now())
  updatedAt   DateTime @updatedAt
}

model Checkout {
  id        String   @id @map("_id") // Polar checkout ID
  userId    String   // User who initiated checkout
  status    String   // Polar checkout status
  url       String?  // Checkout URL
  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt
}
```

## How It Works

1. **Webhook Reception**: POST to `/webhooks/polar`

   - Raw body is parsed and preserved for signature verification
   - HMAC SHA256 signature is verified using webhook secret
   - Event is checked for idempotency (duplicate prevention)

2. **Event Storage**:

   - PaymentEvent record is created in database
   - Full webhook payload is stored as JSON

3. **Job Queueing**:

   - Background job is enqueued with event details
   - Returns 200 immediately to Polar

4. **Background Processing**:
   - Worker processes job asynchronously
   - Updates relevant database records
   - Marks event as processed
   - Automatic retries on failure

## Setup Steps

1. **Install dependencies** (already done):

   ```bash
   npm install bullmq
   ```

2. **Update database schema**:

   ```bash
   npx prisma db push
   npx prisma generate
   ```

3. **Configure environment variables** in `.env`

4. **Start Redis server** (if running locally):

   ```bash
   # Using Docker
   docker run -d -p 6379:6379 redis:latest
   ```

5. **Configure Polar webhook**:
   - Go to Polar dashboard → Webhooks
   - Add webhook endpoint: `https://your-domain.com/webhooks/polar`
   - Select events to listen for
   - Set webhook secret in environment

## Testing

### 1. Manual Testing with curl:

```bash
# Test webhook endpoint (will fail signature verification without valid signature)
curl -X POST https://your-domain.com/webhooks/polar \
  -H "Content-Type: application/json" \
  -H "Polar-Webhook-Signature: test-signature" \
  -d '{"id":"test","type":"checkout.updated","data":{}}'

# Check event status
curl https://your-domain.com/webhooks/polar/status/test-event-id
```

### 2. Using ngrok for local development:

```bash
# Install ngrok
npm install -g @ngrok/ngrok

# Expose local server
ngrok http 5000

# Use the ngrok URL in Polar webhook configuration
```

## Security Considerations

- Webhook signature verification prevents spoofed requests
- Idempotency prevents duplicate processing
- Raw body preservation ensures signature integrity
- Redis connection is secured and configurable

## Monitoring

- All webhook events are logged with structured logging
- Failed jobs are automatically retried (3 attempts)
- Job queue metrics available through BullMQ dashboard
- Event processing status can be checked via status endpoint

## Error Handling

- Invalid signatures return 401
- Missing webhook secret returns 500
- Duplicate events return 200 (idempotent)
- Processing errors trigger job retries
- Failed jobs are kept for debugging (last 100)

## Performance

- Webhook responses are immediate (no blocking processing)
- Background workers process jobs asynchronously
- Redis provides high-performance queue management
- Configurable concurrency (currently 5 workers)
- Job cleanup prevents memory issues
