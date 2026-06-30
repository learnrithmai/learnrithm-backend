# Quiz Flow Deployment Checklist

This checklist provides a comprehensive guide for deploying the quiz flow feature to production environments. Use this document to ensure a smooth, safe, and verifiable deployment process.

## Table of Contents
- [Pre-Deployment Steps](#pre-deployment-steps)
- [Deployment Process](#deployment-process)
- [Verification Steps](#verification-steps)
- [Smoke Tests](#smoke-tests)
- [Post-Deployment Monitoring](#post-deployment-monitoring)
- [Rollback Plan](#rollback-plan)
- [Success Criteria](#success-criteria)

---

## Pre-Deployment Steps

### 1. Code Review & Quality Assurance
- [ ] All pull requests have been reviewed and approved by at least one team lead
- [ ] Code passes all linting checks (`npm run lint`)
- [ ] Code passes all type checks (`npm run type-check`)
- [ ] Unit tests pass with 100% success rate (`npm run test:unit`)
- [ ] Integration tests pass (`npm run test:integration`)
- [ ] No critical security vulnerabilities identified (`npm audit`)
- [ ] Code coverage meets minimum requirements (≥80%)

### 2. Database & Migration Preparation
- [ ] Database migrations reviewed and tested in staging
- [ ] Backup of production database created before migration
- [ ] Migration scripts tested on database backup副本
- [ ] Rollback migration scripts prepared and tested
- [ ] Index performance impact analyzed
- [ ] Data integrity checks planned

### 3. Environment Configuration
- [ ] Production environment variables updated (`.env.production`)
- [ ] Quiz-related API keys configured and validated
- [ ] Database connection strings verified
- [ ] Redis/cache configuration confirmed
- [ ] External service integrations tested (OpenAI, PDF processing)
- [ ] Rate limiting configurations reviewed
- [ ] CORS settings verified for frontend domains

### 4. Performance & Load Testing
- [ ] Load testing completed with projected traffic volumes
- [ ] API response times meet SLA requirements (<200ms p95)
- [ ] Database query performance optimized
- [ ] Memory usage within acceptable limits
- [ ] CDN configuration verified for static assets
- [ ] File upload/download performance tested

### 5. Documentation & Communication
- [ ] API documentation updated (Swagger/OpenAPI)
- [ ] Change log documented with version number
- [ ] Runbook updated with new procedures
- [ ] Stakeholders notified of deployment window
- [ ] Customer support team briefed on new features
- [ ] Monitoring dashboards configured and tested

### 6. Security & Compliance
- [ ] Authentication flow tested end-to-end
- [ ] Authorization checks verified for all quiz endpoints
- [ ] Input validation and sanitization confirmed
- [ ] SQL injection prevention validated
- [ ] XSS prevention measures confirmed
- [ ] File upload security verified
- [ ] API rate limits configured
- [ ] PII data handling reviewed

### 7. Feature Flags & Configuration
- [ ] Feature flag system configured for gradual rollout
- [ ] A/B testing framework prepared if needed
- [ ] Quiz functionality can be disabled quickly if issues arise
- [ ] Configuration changes documented and reversible

---

## Deployment Process

### Phase 1: Preparation (30 minutes before deployment)

**Time: T-30 minutes**

1. **Final Health Check**
   - [ ] Verify staging environment is stable
   - [ ] Check production environment baseline metrics
   - [ ] Confirm all team members are available
   - [ ] Announce deployment start in communication channels

2. **Pre-Deployment Backups**
   ```bash
   # Database backup
   pg_dump $DATABASE_URL > backups/quiz-deploy-$(date +%Y%m%d-%H%M%S).sql

   # Config backup
   cp .env.production backups/.env.production.backup-$(date +%Y%m%d-%H%M%S)
   ```

3. **Asset Preparation**
   - [ ] Build production assets (`npm run build`)
   - [ ] Verify build artifacts
   - [ ] Pre-warm CDN caches if applicable

### Phase 2: Deployment Execution (Deployment window)

**Time: T-0 to T+15 minutes**

1. **Database Migrations**
   ```bash
   # Run migrations
   npx prisma migrate deploy

   # Verify migration success
   npx prisma migrate status
   ```

   [ ] Migrations completed successfully
   [ ] Migration log reviewed for errors
   [ ] Database integrity checks passed

2. **Application Deployment**
   ```bash
   # Deploy application code
   # (Use your deployment mechanism: CI/CD, Docker, etc.)
   npm run deploy:production
   ```

   [ ] Application deployed to all servers
   [ ] Health checks passing on all instances
   [ ] No error spikes in deployment logs

3. **Configuration Updates**
   [ ] Environment variables applied
   [ ] Feature flags set to desired state
   [ ] Cache warming initiated

### Phase 3: Stabilization (T+15 to T+30 minutes)

**Time: T+15 to T+30 minutes**

1. **Service Verification**
   - [ ] All application instances healthy
   - [ ] Database connections stable
   - [ ] Redis/cache connections verified
   - [ ] External services responsive

2. **Log Monitoring**
   - [ ] Error logs reviewed for anomalies
   - [ ] Warning logs investigated
   - [ ] Performance logs baseline established

---

## Verification Steps

### 1. Health Endpoint Verification
```bash
curl https://api.learnrithm.com/health
```
- [ ] Returns 200 status code
- [ ] Response contains all service health indicators
- [ ] Database connectivity confirmed
- [ ] External service checks pass

### 2. Database Verification
```sql
-- Check quiz-related tables exist and have data
SELECT COUNT(*) FROM "Quiz";
SELECT COUNT(*) FROM "Question";
SELECT COUNT(*) FROM "QuizAttempt";

-- Verify indexes are created
SELECT indexname FROM pg_indexes WHERE tablename IN ('Quiz', 'Question', 'QuizAttempt');
```
- [ ] All tables accessible
- [ ] Data integrity verified
- [ ] Indexes created correctly
- [ ] Foreign key constraints valid

### 3. API Endpoint Verification

**Quiz Endpoints**
```bash
# List quizzes
curl -X GET https://api.learnrithm.com/api/v1/quizzes \
  -H "Authorization: Bearer $TEST_TOKEN"

# Get quiz details
curl -X GET https://api.learnrithm.com/api/v1/quizzes/$QUIZ_ID \
  -H "Authorization: Bearer $TEST_TOKEN"

# Start quiz attempt
curl -X POST https://api.learnrithm.com/api/v1/quizzes/$QUIZ_ID/attempts \
  -H "Authorization: Bearer $TEST_TOKEN"
```

- [ ] GET /api/v1/quizzes returns 200
- [ ] GET /api/v1/quizzes/:id returns 200
- [ ] POST /api/v1/quizzes/:id/attempts returns 201
- [ ] Response times under 200ms (p95)
- [ ] Proper error handling for invalid requests

**Question Processing Endpoints**
```bash
# Submit answer
curl -X POST https://api.learnrithm.com/api/v1/quiz-attempts/$ATTEMPT_ID/submit \
  -H "Authorization: Bearer $TEST_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"answers": [...]}'
```

- [ ] Answer submission processes correctly
- [ ] Scoring logic accurate
- [ ] Results calculated properly

### 4. File Upload Verification
```bash
# Test PDF upload
curl -X POST https://api.learnrithm.com/api/v1/quizzes/generate \
  -H "Authorization: Bearer $TEST_TOKEN" \
  -F "file=@test-document.pdf"
```
- [ ] PDF upload succeeds
- [ ] File processing completes
- [ ] Quiz generation works end-to-end
- [ ] Error handling for invalid files

### 5. Authentication & Authorization
- [ ] Unauthenticated requests properly rejected (401)
- [ ] Unauthorized requests properly rejected (403)
- [ ] Rate limiting enforced
- [ ] Token refresh working correctly

### 6. Integration Verification
- [ ] OpenAI API integration functional
- [ ] PDF processing pipeline working
- [ ] Email notifications sending (if configured)
- [ ] Analytics events tracked

---

## Smoke Tests

### Critical Path Smoke Tests (Must Pass)

#### Test 1: Complete Quiz Flow
```bash
#!/bin/bash
# Complete end-to-end quiz flow test

# 1. User authentication
TOKEN=$(curl -s -X POST https://api.learnrithm.com/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"test@example.com","password":"testpass"}' \
  | jq -r '.token')

echo "Auth: $([ -n "$TOKEN" ] && echo "PASS" || echo "FAIL")"

# 2. List available quizzes
QUIZES=$(curl -s -X GET https://api.learnrithm.com/api/v1/quizzes \
  -H "Authorization: Bearer $TOKEN")

QUIZ_ID=$(echo $QUIZES | jq -r '.[0].id')
echo "List Quizzes: $([ -n "$QUIZ_ID" ] && echo "PASS" || echo "FAIL")"

# 3. Get quiz details
QUIZ_DETAILS=$(curl -s -X GET \
  "https://api.learnrithm.com/api/v1/quizzes/$QUIZ_ID" \
  -H "Authorization: Bearer $TOKEN")

QUESTION_COUNT=$(echo $QUIZ_DETAILS | jq '.questions | length')
echo "Quiz Details: $([ $QUESTION_COUNT -gt 0 ] && echo "PASS" || echo "FAIL")"

# 4. Start quiz attempt
ATTEMPT=$(curl -s -X POST \
  "https://api.learnrithm.com/api/v1/quizzes/$QUIZ_ID/attempts" \
  -H "Authorization: Bearer $TOKEN")

ATTEMPT_ID=$(echo $ATTEMPT | jq -r '.id')
echo "Start Attempt: $([ -n "$ATTEMPT_ID" ] && echo "PASS" || echo "FAIL")"

# 5. Submit answers (sample)
RESULT=$(curl -s -X POST \
  "https://api.learnrithm.com/api/v1/quiz-attempts/$ATTEMPT_ID/submit" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"answers":[{"questionId":"q1","selectedOption":"A"}]}')

SCORE=$(echo $RESULT | jq -r '.score')
echo "Submit Answers: $([ -n "$SCORE" ] && echo "PASS" || echo "FAIL")"

# 6. View results
RESULTS=$(curl -s -X GET \
  "https://api.learnrithm.com/api/v1/quiz-attempts/$ATTEMPT_ID" \
  -H "Authorization: Bearer $TOKEN")

echo "View Results: $([ -n "$RESULTS" ] && echo "PASS" || echo "FAIL")"

echo "=== SMOKE TEST COMPLETE ==="
```

- [ ] Authentication successful
- [ ] Quiz listing works
- [ ] Quiz details retrieved
- [ ] Quiz attempt created
- [ ] Answers submitted
- [ ] Results calculated and returned

#### Test 2: PDF to Quiz Generation
```bash
# Test PDF upload and quiz generation
curl -X POST https://api.learnrithm.com/api/v1/quizzes/generate \
  -H "Authorization: Bearer $TOKEN" \
  -F "file=@sample-document.pdf" \
  -F "questionCount=10"
```

- [ ] PDF upload accepted
- [ ] Processing initiated
- [ ] Quiz generated successfully
- [ ] Questions relevant to content
- [ ] Processing time acceptable (<30 seconds)

#### Test 3: Error Handling
```bash
# Test invalid requests return proper errors
curl -X GET https://api.learnrithm.com/api/v1/quizzes/invalid-id
# Expect: 404 Not Found

curl -X POST https://api.learnrithm.com/api/v1/quizzes/quiz-id/attempts
# Expect: 401 Unauthorized
```

- [ ] 404 errors for invalid resources
- [ ] 401 errors for missing auth
- [ ] 400 errors for invalid input
- [ ] 500 errors logged and tracked

#### Test 4: Performance Thresholds
```bash
# Test response times
for i in {1..10}; do
  curl -w "@curl-format.txt" -o /dev/null -s \
    -X GET https://api.learnrithm.com/api/v1/quizzes \
    -H "Authorization: Bearer $TOKEN"
done
```

- [ ] p50 response time < 100ms
- [ ] p95 response time < 200ms
- [ ] p99 response time < 500ms
- [ ] No timeouts

---

## Post-Deployment Monitoring

### Immediate Monitoring (First 1 Hour)

**Time: T+30 to T+90 minutes**

#### Metrics to Watch

**Application Metrics**
- [ ] Request rate stable/increasing as expected
- [ ] Error rate < 0.1% (baseline)
- [ ] Response times within SLA (p95 < 200ms)
- [ ] CPU utilization < 70%
- [ ] Memory utilization < 80%
- [ ] No memory leaks detected

**Database Metrics**
- [ ] Connection pool utilization healthy (<80%)
- [ ] Query performance stable
- [ ] No long-running queries (>1s)
- [ ] Transaction throughput normal
- [ ] Lock contention minimal
- [ ] Replication lag acceptable (if applicable)

**Business Metrics**
- [ ] Quiz creation rate tracking expected
- [ ] Quiz completion rate stable
- [ ] User engagement normal
- [ ] No abnormal patterns in user behavior

### Short-Term Monitoring (First 24 Hours)

**Time: T+90 minutes to T+24 hours**

- [ ] Hourly error rate reviews
- [ ] Performance trend analysis
- [ ] Database query optimization review
- [ ] User feedback collection
- [ ] Support ticket volume monitoring
- [ ] API usage quota monitoring

### Long-Term Monitoring (First Week)

**Time: T+24 hours to T+7 days**

**Weekly Reports**
- [ ] Performance trends analysis
- [ ] Error pattern analysis
- [ ] User satisfaction metrics
- [ ] Feature adoption rates
- [ ] Cost analysis (infrastructure, API calls)
- [ ] Security incident review

### Alerts & Escalation

**Critical Alerts (Immediate Action Required)**
- Error rate > 1% for 5 minutes
- Response time p95 > 500ms for 5 minutes
- Database connection failures
- Service unavailable (503)
- Security anomalies detected

**Warning Alerts (Monitor Closely)**
- Error rate > 0.5% for 15 minutes
- Response time p95 > 300ms for 15 minutes
- Memory usage > 85%
- Unusual traffic patterns
- API rate limit breaches

**Monitoring Tools Setup**
```yaml
# Example Prometheus alert rules
groups:
  - name: quiz_flow_alerts
    rules:
      - alert: HighErrorRate
        expr: rate(http_requests_total{status=~"5.."}[5m]) > 0.01
        for: 5m
        annotations:
          summary: "High error rate on quiz endpoints"

      - alert: SlowResponseTime
        expr: histogram_quantile(0.95, rate(http_request_duration_seconds_bucket[5m])) > 0.5
        for: 5m
        annotations:
          summary: "95th percentile response time too slow"
```

---

## Rollback Plan

### Rollback Triggers

**Immediate Rollback (Deploy -5 minutes)**
- [ ] Error rate > 5% for 2 minutes
- [ ] Complete service outage
- [ ] Data corruption detected
- [ ] Security breach identified
- [ ] Critical functionality broken

**Considered Rollback (Deploy +15 minutes)**
- [ ] Error rate > 1% sustained for 15 minutes
- [ ] Performance degradation > 50%
- [ ] User complaints > 10x normal
- [ ] Unknown errors increasing

### Rollback Procedure

**Phase 1: Immediate Actions (0-5 minutes)**

1. **Disable New Feature**
   ```bash
   # Toggle feature flag
   curl -X POST https://api.learnrithm.com/admin/features/quiz-flow \
     -H "Authorization: Bearer $ADMIN_TOKEN" \
     -d '{"enabled": false}'
   ```
   - [ ] Feature flag disabled
   - [ ] Traffic redirected to stable version

2. **Scale Previous Version**
   ```bash
   # Scale up previous stable version
   kubectl scale deployment learnrithm-backend-stable --replicas=10
   ```
   - [ ] Previous version scaled to handle traffic
   - [ ] Health checks passing

**Phase 2: Database Rollback (5-15 minutes)**

1. **Rollback Migrations**
   ```bash
   # Rollback to previous migration
   npx prisma migrate resolve --rolled-back <migration-name>
   ```

2. **Restore Database (if needed)**
   ```bash
   # Restore from backup
   psql $DATABASE_URL < backups/quiz-deploy-YYYYMMDD-HHMMSS.sql
   ```

   - [ ] Migrations rolled back successfully
   - [ ] Database integrity verified
   - [ ] Data restored from backup if needed

**Phase 3: Code Rollback (15-30 minutes)**

```bash
# Revert to previous commit
git revert <deployment-commit>

# Redeploy previous version
npm run deploy:production
```

- [ ] Code reverted to previous stable version
- [ ] Application deployed
- [ ] Health checks passing

**Phase 4: Verification (30-45 minutes)**

- [ ] All smoke tests passing
- [ ] Error rates back to baseline
- [ ] Performance metrics normal
- [ ] User traffic stable
- [ ] No data integrity issues

### Post-Rollback Actions

1. **Incident Response**
   - [ ] Incident report created
   - [ ] Root cause analysis initiated
   - [ ] Stakeholders notified
   - [ ] Customer communication prepared

2. **Learning & Improvement**
   - [ ] Post-mortem scheduled within 48 hours
   - [ ] Action items tracked
   - [ ] Test cases updated to prevent recurrence
   - [ ] Deployment process refined

### Rollback Validation Checklist

- [ ] Service fully operational
- [ ] All endpoints responding normally
- [ ] Database queries performing well
- [ ] No cascading failures
- [ ] Monitoring alerts resolved
- [ ] User-reported issues resolved

---

## Success Criteria

### Deployment Success Criteria

**Technical Metrics**
- [ ] Zero data loss during deployment
- [ ] Zero security incidents
- [ ] Deployment downtime < 5 minutes
- [ ] Error rate < 0.1% in first hour
- [ ] Performance within 10% of baseline
- [ ] All smoke tests passing
- [ ] Rollback successfully tested (in staging)

**Business Metrics**
- [ ] Quiz creation rate meets or exceeds forecast
- [ ] User satisfaction score > 4.0/5.0
- [ ] Support ticket volume < 2x baseline
- [ ] Feature adoption rate > 20% in first week
- [ ] No critical user-reported bugs

**Operational Metrics**
- [ ] Deployment completed within planned window
- [ ] No unexpected costs incurred
- [ ] Monitoring and alerting fully functional
- [ ] Documentation complete and accurate
- [ ] Team confident in deployment stability

### Acceptance Criteria

**Functionality**
- [ ] Users can create quizzes from PDFs
- [ ] Questions generated are relevant and accurate
- [ ] Quiz taking flow works end-to-end
- [ ] Results calculated correctly
- [ ] Performance acceptable under load

**Quality**
- [ ] Code coverage > 80%
- [ ] Zero critical security vulnerabilities
- [ ] API documentation complete
- [ ] Error handling comprehensive
- [ ] Logging sufficient for debugging

**Reliability**
- [ ] 99.9% uptime maintained
- [ ] Mean time to recovery (MTTR) < 5 minutes
- [ ] Graceful degradation under load
- [ ] No single points of failure

### 30-Day Success Markers

**Week 1**
- [ ] Error rate remains < 0.5%
- [ ] User adoption growing steadily
- [ ] Performance stable under increasing load
- [ ] No critical bugs reported

**Week 2-4**
- [ ] Feature adoption rate > 40%
- [ ] User retention rate maintained
- [ ] Support requests normalized
- [ ] System performance optimized
- [ ] Cost per transaction within budget

### Go/No-Go Decision Matrix

| Criteria | Weight | Score | Weighted Score | Pass/Fail |
|----------|--------|-------|----------------|-----------|
| Technical Tests Pass | 25% | X | X | Must Pass |
| Performance Benchmarks | 20% | X | X | Must Pass |
| Security Review | 15% | X | X | Must Pass |
| Feature Completeness | 15% | X | X | Must Pass |
| Documentation Quality | 10% | X | X | Flexible |
| Team Readiness | 10% | X | X | Flexible |
| Stakeholder Approval | 5% | X | X | Flexible |

**Go Decision Required:**
- All "Must Pass" criteria met
- Total weighted score > 80%

**No-Go Triggers:**
- Any "Must Pass" criteria failed
- Security vulnerabilities identified
- Critical bugs unresolved
- Insufficient testing coverage
- Team unavailable for deployment

---

## Appendix

### A. Contact Information

**Primary Contacts**
- Deployment Lead: [Name] - [Phone] - [Email]
- Database Admin: [Name] - [Phone] - [Email]
- DevOps Engineer: [Name] - [Phone] - [Email]
- Product Owner: [Name] - [Phone] - [Email]

**Escalation Chain**
1. Deployment Lead
2. Engineering Manager
3. CTO

### B. Useful Commands

```bash
# Health check
curl https://api.learnrithm.com/health

# Check deployment status
kubectl get deployments -l app=learnrithm-backend

# View recent logs
kubectl logs -f deployment/learnrithm-backend --tail=100

# Database connection test
psql $DATABASE_URL -c "SELECT 1"

# Migration status
npx prisma migrate status

# Run smoke tests
npm run test:smoke

# Performance test
npm run test:performance
```

### C. Dashboard Links

- Application Monitoring: [URL]
- Database Metrics: [URL]
- Error Tracking: [URL]
- API Analytics: [URL]
- Cost Monitoring: [URL]
- Status Page: [URL]

### D. Related Documentation

- [API Documentation](/docs/api/quiz-flow-api.md)
- [Architecture Overview](/docs/architecture/quiz-flow-architecture.md)
- [Database Schema](/docs/database/quiz-schema.md)
- [Runbook](/docs/operations/quiz-flow-runbook.md)
- [Troubleshooting Guide](/docs/operations/troubleshooting.md)

---

**Document Version:** 1.0
**Last Updated:** 2024-06-24
**Next Review:** 2024-07-24
**Maintained By:** DevOps Team
