# Sentry Integration Guide

This document provides comprehensive information about the Sentry integration for both frontend (React Native) and backend (Express.js) applications.

## Overview

Sentry has been integrated across the entire stack to provide:
- **Crash Reporting**: Automatic capture and reporting of errors
- **Performance Monitoring**: Transaction tracking for API calls, database queries, and AI operations
- **User Context**: Automatic user identification and subscription tracking
- **Session Replay**: Frontend session replay for debugging (React Native)
- **Release Tracking**: Track errors and performance by release version

## Architecture

### Frontend (React Native/Expo)
- **SDK**: `@sentry/react-native`
- **Location**: `src/lib/sentry/index.ts`
- **Integration**: `src/app/_layout.tsx`
- **Features**: Crash reporting, performance monitoring, session replay, user context, navigation tracking

### Backend (Express.js/Node.js)
- **SDK**: `@sentry/node` + `@sentry/profiling-node`
- **Location**: `src/config/sentry/index.ts`
- **Integration**: `src/server.ts`
- **Features**: API error tracking, database monitoring, background job monitoring, AI service tracking

## Configuration

### Environment Variables

Both frontend and backend use the same environment variable pattern:

```bash
# Sentry Configuration
SENTRY_DSN=https://your-dsn@sentry.io/project-id
SENTRY_ENVIRONMENT=production|staging|development
SENTRY_RELEASE=1.0.0
SENTRY_DEBUG=true|false
SENTRY_TRACES_SAMPLE_RATE=1.0
SENTRY_PROFILES_SAMPLE_RATE=1.0
```

### Sampling Rates

- **Development**: 100% (1.0) for all monitoring
- **Production**: Adjust based on traffic volume (typically 0.1-0.3 for traces, 0.05-0.1 for profiles)

## Features

### 1. Error Tracking

#### Frontend
- Automatic crash detection
- JavaScript errors
- Native crashes
- Unhandled promise rejections
- React error boundaries

#### Backend
- API errors (4xx, 5xx)
- Database errors
- Authentication failures
- Payment processing errors
- AI service errors

### 2. Performance Monitoring

#### Frontend
- App startup time
- Screen transition performance
- API call performance
- Component render times

#### Backend
- API endpoint performance
- Database query performance
- Background job performance
- AI service call performance

### 3. User Context

#### Frontend
- Automatic user identification on login
- Subscription status tracking
- User behavior breadcrumbs
- Device context

#### Backend
- User identification from JWT tokens
- Request context (IP, user agent, etc.)
- Authentication event tracking
- Subscription change tracking

### 4. Specialized Monitoring

#### Database Monitoring (Backend)
- Slow query detection (>1 second)
- Query pattern analysis
- Connection health monitoring
- Error tracking

#### AI Service Monitoring (Backend)
- OpenAI API call tracking
- Token usage monitoring
- Rate limit tracking
- Cost tracking

#### Background Job Monitoring (Backend)
- Scheduled job performance
- Failure rate tracking
- Health status monitoring
- Execution metrics

## Testing

### Automated Testing

#### Backend
```bash
# Run comprehensive Sentry tests
npm run test:sentry

# Or use the verification script
./scripts/verify-sentry.sh

# Test against custom server
./scripts/verify-sentry.sh http://localhost:5000
```

#### Frontend
```bash
# Run the app and check Sentry dashboard
npm start

# Test error boundary by triggering errors
# Test performance by navigating screens
```

### Manual Testing

#### Health Check Endpoints

```bash
# Basic Sentry status
curl http://localhost:5000/health/sentry

# Run comprehensive tests
curl http://localhost:5000/health/sentry/test

# Test error capture
curl http://localhost:5000/health/sentry/error

# Test performance tracking
curl http://localhost:5000/health/sentry/transaction

# Test user identification
curl http://localhost:5000/health/sentry/user

# Check background jobs
curl http://localhost:5000/health/sentry/jobs

# Database health
curl http://localhost:5000/health/sentry/database
```

#### Frontend Testing

1. **Crash Reporting**: Trigger app crashes and verify Sentry captures them
2. **Performance**: Navigate screens and check performance transactions
3. **User Context**: Login and verify user identification in Sentry
4. **Session Replay**: Enable replay and check user sessions

## Dashboard Usage

### Key Views

1. **Issues**: Active errors and crashes
2. **Performance**: Transaction performance data
3. **Release**: Health by release version
4. **Users**: User-specific error sessions
5. **Sessions**: Frontend session replays

### Filters

- **Environment**: Filter by production/staging/development
- **Release**: Filter by app version
- **User**: View specific user sessions
- **Transaction**: View specific performance data

### Alerts

Configure alerts for:
- New error types
- High error rates
- Performance degradation
- Crash rate spikes

## Troubleshooting

### Common Issues

#### 1. No Events Appearing in Sentry

**Check**:
- DSN is correctly configured
- Network connectivity to Sentry servers
- Environment variables are loaded
- SDK initialization is successful

**Solution**:
```bash
# Check Sentry logs
# Backend: Look for "[Sentry]" prefix in logs
# Frontend: Check device logs for Sentry output
```

#### 2. Missing User Context

**Check**:
- User identification is called after authentication
- JWT tokens contain user ID
- Middleware order is correct

**Solution**:
```typescript
// Verify user context middleware is after auth
app.use(passport.initialize());
app.use(sentryUserContextMiddleware);
```

#### 3. Performance Data Not Showing

**Check**:
- `tracesSampleRate` is > 0
- Performance monitoring is enabled
- Transactions are being created

**Solution**:
```bash
# Verify sample rates
curl http://localhost:5000/health/sentry
```

#### 4. Database Queries Not Tracked

**Check**:
- Prisma middleware is initialized
- Database connection is successful
- Monitoring is enabled

**Solution**:
```bash
# Test database monitoring
curl http://localhost:5000/health/sentry/database
```

### Debug Mode

Enable debug mode for detailed Sentry logs:

```bash
# Backend
SENTRY_DEBUG=true npm run dev

# Frontend
SENTRY_DEBUG=true npm start
```

## Best Practices

### 1. Error Handling

```typescript
// Good: Wrap in try-catch and report to Sentry
try {
  await riskyOperation();
} catch (error) {
  Sentry.captureException(error, {
    tags: { operation: 'riskyOperation' },
    extra: { context: 'additional context' }
  });
  throw error;
}
```

### 2. User Identification

```typescript
// Identify user immediately after authentication
identifyUser({
  id: user.id,
  email: user.email,
  subscriptionStatus: user.isPro ? 'pro' : 'free'
});
```

### 3. Performance Tracking

```typescript
// Use transactions for complex operations
const transaction = Sentry.startTransaction({
  op: 'operation',
  name: 'Complex Operation'
});

try {
  await performOperation();
  transaction.setStatus('ok');
} catch (error) {
  transaction.setStatus('internal_error');
  throw error;
} finally {
  transaction.finish();
}
```

### 4. Breadcrumbs

```typescript
// Add breadcrumbs for user actions
Sentry.addBreadcrumb({
  category: 'user',
  message: 'Completed purchase',
  level: 'info',
  data: { itemId: 123, amount: 99.99 }
});
```

## Maintenance

### Regular Tasks

1. **Review Issues**: Check Sentry dashboard weekly
2. **Address Crashes**: Prioritize high-impact errors
3. **Monitor Performance**: Watch for degradation
4. **Update SDK**: Keep Sentry packages updated
5. **Sample Rates**: Adjust based on traffic

### Release Tracking

Tag releases to track errors by version:

```bash
# Backend
SENTRY_RELEASE=1.0.0 npm run build

# Frontend
SENTRY_RELEASE=1.0.0 eas build --platform ios
```

## Security Considerations

1. **Sensitive Data**: Sentry automatically scrubs passwords, tokens, and PII
2. **Request Headers**: Authorization headers are removed before sending
3. **User Data**: Emails and user IDs are sent for context
4. **Access Control**: Sentry project access is restricted

## Cost Management

1. **Sample Rates**: Reduce for high-traffic applications
2. **Event Filtering**: Filter out noise and health checks
3. **Breadcrumb Limits**: Configure reasonable limits
4. **Session Replay**: Enable for subset of users

## Support and Documentation

- **Sentry Docs**: https://docs.sentry.io/
- **React Native**: https://docs.sentry.io/platforms/react-native/
- **Node.js**: https://docs.sentry.io/platforms/node/

## Future Enhancements

- [ ] Add custom metrics dashboards
- [ ] Implement alert integrations (Slack, email)
- [ ] Add performance budgets
- [ ] Expand session replay coverage
- [ ] Implement error rate budgets
- [ ] Add custom transaction naming
- [ ] Expand monitoring to additional services

---

**Last Updated**: 2025-05-29
**Version**: 1.0.0
**Maintained By**: Development Team
