# Redis & BullMQ Setup Guide for Learnrithm Backend

## 🎯 Overview

This guide covers Redis and BullMQ configuration for the Polar webhook processing system in your Express.js backend.

## 📋 Current Architecture

```
Polar Webhook → Express Route → Validate Signature → Store PaymentEvent → Enqueue Job → BullMQ Worker → Process Event → Update Database
```

## 🛠️ Environment Setup

### Development (Local)

1. **Install Redis locally:**

   ```bash
   # Windows (using Chocolatey)
   choco install redis-64

   # macOS (using Homebrew)
   brew install redis

   # Ubuntu/Debian
   sudo apt install redis-server
   ```

2. **Start Redis:**

   ```bash
   # Start Redis server
   redis-server

   # Test connection
   redis-cli ping
   # Should return: PONG
   ```

3. **Environment variables in `.env.development.local`:**
   ```bash
   REDIS_URL=redis://localhost:6379
   NODE_ENV=development
   ```

### Production (Cloud Options)

#### Option A: Upstash Redis (Recommended for Serverless)

- **Pros**: Pay-per-request, fast setup, Redis 6 compatible
- **Best for**: Low to medium webhook volume
- **Setup**:
  1. Go to [upstash.com](https://upstash.com)
  2. Create a Redis database
  3. Copy the Redis URL

```bash
REDIS_URL=rediss://default:your-password@your-db.upstash.io:6379
```

#### Option B: Railway Redis (Good for consistent workloads)

```bash
REDIS_URL=redis://default:password@redis.railway.internal:6379
```

#### Option C: AWS ElastiCache / Google Cloud Memorystore

```bash
REDIS_URL=redis://your-cluster.cache.amazonaws.com:6379
```

## 🔧 Queue Configuration Explained

### Current Settings in `src/lib/queue.ts`:

```typescript
defaultJobOptions: {
    removeOnComplete: ENV.NODE_ENV === 'production' ? 20 : 50,  // Keep fewer completed jobs in prod
    removeOnFail: ENV.NODE_ENV === 'production' ? 50 : 100,     // Keep more failed jobs for debugging
    attempts: 5,          // Retry failed webhooks up to 5 times
    timeout: 30000,       // Max 30 seconds per webhook processing
    backoff: {
        type: 'exponential',
        delay: 2000,        // 2s → 4s → 8s → 16s → 32s retry delays
    },
}
```

### What This Means:

- **Webhook fails**: BullMQ retries automatically with exponential backoff
- **Memory management**: Old jobs are cleaned up automatically
- **Timeout protection**: Long-running webhook processing is killed after 30s
- **Development vs Production**: Different retention policies for debugging

## 📊 Monitoring & Queue Management

### Queue Stats API Endpoint

You can add this to your Express app for monitoring:

```typescript
// Add to your Express routes
app.get('/admin/queue/stats', async (req, res) => {
    const stats = await getQueueStats();
    res.json(stats);
});

// Response:
{
    "waiting": 5,      // Jobs waiting to be processed
    "active": 2,       // Jobs currently processing
    "completed": 150,  // Recently completed jobs
    "failed": 3,       // Recently failed jobs
    "total": 160
}
```

### Queue Management Functions

Available in your code:

```typescript
import {
  getQueueStats,
  clearQueue,
  pauseQueue,
  resumeQueue,
} from '@/lib/queue';

// Check queue health
const stats = await getQueueStats();

// Emergency: pause webhook processing
await pauseQueue();

// Resume processing
await resumeQueue();

// Clean up (use carefully!)
await clearQueue();
```

## 🚀 Worker Configuration

### Current Worker Settings (`src/worker/processor.ts`):

```typescript
concurrency: ENV.NODE_ENV === 'production' ? 10 : 5;
```

- **Development**: 5 concurrent webhook processing jobs
- **Production**: 10 concurrent webhook processing jobs

### Worker Features:

- ✅ **Automatic retries** with exponential backoff
- ✅ **Job timeout protection** (30 seconds max)
- ✅ **Graceful shutdown** on SIGTERM/SIGINT
- ✅ **Enhanced logging** with execution time tracking
- ✅ **Error context logging** for debugging

## 🔍 Debugging & Troubleshooting

### Common Issues:

1. **Redis Connection Errors**

   ```
   Error: connect ECONNREFUSED 127.0.0.1:6379
   ```

   - **Solution**: Make sure Redis is running or REDIS_URL is correct

2. **Jobs Stuck in "Active" State**

   - **Cause**: Worker crashed while processing
   - **Solution**: Restart worker, BullMQ will retry stalled jobs

3. **Memory Issues with Job Retention**
   - **Solution**: Adjust `removeOnComplete` and `removeOnFail` values lower

### Useful Redis Commands:

```bash
# Check Redis connection
redis-cli ping

# View all keys (be careful in production)
redis-cli keys "*"

# Monitor Redis operations in real-time
redis-cli monitor

# Check memory usage
redis-cli info memory
```

### BullMQ Dashboard (Optional)

Install Bull Board for a web UI:

```bash
npm install @bull-board/express @bull-board/ui
```

## 📈 Performance Recommendations

### Low Volume (< 100 webhooks/day)

```bash
REDIS_URL=redis://localhost:6379  # Local Redis is fine
```

### Medium Volume (100-10k webhooks/day)

- Use Upstash Redis or Railway Redis
- Keep default concurrency settings

### High Volume (> 10k webhooks/day)

- Use dedicated Redis instance (AWS ElastiCache)
- Increase worker concurrency: `concurrency: 20`
- Consider multiple worker instances
- Implement queue monitoring and alerting

## 🛡️ Security Considerations

1. **Redis Authentication**: Always use password in production
2. **Network Security**: Use Redis in private network/VPC
3. **SSL/TLS**: Use `rediss://` URLs for encrypted connections
4. **Firewall**: Restrict Redis port access

## 🔄 Deployment Checklist

- [ ] Redis instance configured and accessible
- [ ] `REDIS_URL` environment variable set
- [ ] Worker process starts with your Express server
- [ ] Webhook signature validation working
- [ ] Queue stats endpoint accessible (for monitoring)
- [ ] Log aggregation configured for worker logs
- [ ] Monitoring/alerting for queue backlog

## 📝 Next Steps

1. **Set up Redis** (locally for dev, cloud for production)
2. **Test webhook processing** with ngrok and Polar sandbox
3. **Monitor queue stats** during testing
4. **Configure alerting** for production deployment

## 🤝 Need Help?

- Redis connection issues: Check Redis logs and network connectivity
- BullMQ job failures: Check worker logs and job retry attempts
- Performance issues: Monitor Redis memory and queue lengths
