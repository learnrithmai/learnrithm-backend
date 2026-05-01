# Deployment Guide for Learnrithm Backend

## Prerequisites

- Node.js >= 14.16
- MongoDB instance
- Environment variables configured

## Environment Setup

1. Copy environment template:
```bash
cp .env.example .env.development.local
```

2. Configure required environment variables in `.env.development.local`:
- DATABASE_URL
- JWT_SECRET
- OPENAI_API_KEY
- EMAIL_SMTP_* variables

## Development Setup

```bash
# Install dependencies
npm install

# Generate Prisma client
npx prisma generate

# Start development server
npm run dev
```

## Production Build

```bash
# Build the application
npm run build

# Start production server
npm start
```

## Database Operations

```bash
# Push schema changes to MongoDB
npm run dev:prisma:db

# Open Prisma Studio (GUI)
npm run dev:prisma:studio

# Reset database (development only)
npm run dev:prisma:reset
```

## Testing

```bash
# Run tests
npm test

# Run tests in watch mode
npm run test:watch

# Run tests with coverage
npm run test:coverage
```

## Code Quality

```bash
# Run linting
npm run lint

# Run type checking
npm run type-check

# Format code
npm run format

# Run all quality checks
npm run lint-stages
```

## Health Check

After deployment, verify the API is running:
```bash
curl http://your-domain/api/v2/health
```

Expected response:
```json
{
  "status": "healthy",
  "timestamp": "2026-05-01T15:00:00.000Z",
  "uptime": 1234.56,
  "services": {
    "database": "connected"
  },
  "environment": "production",
  "version": "2.0.0"
}
```

## Troubleshooting

### Port Already in Use
```bash
# Use the startup script
./scripts/start-server.sh
```

### Database Connection Issues
```bash
# Check database connectivity
node check-db.ts
```

### Scheduler Issues
```bash
# Run diagnostics
./scripts/diagnose-issues.sh
```

## Monitoring

- Health endpoint: `/api/v2/health`
- Swagger docs: `/api-docs` (development only)
- Scheduler status: Check server startup logs

## Security Notes

- Never commit `.env` files
- Use strong JWT_SECRET in production
- Keep API keys secure
- Enable rate limiting in production
- Regular security audits: `npm audit`
