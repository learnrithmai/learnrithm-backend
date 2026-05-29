#!/bin/bash

# Sentry Integration Verification Script
# Tests all aspects of Sentry integration for the backend

echo "=========================================="
echo "Sentry Integration Verification"
echo "=========================================="
echo ""

# Colors
GREEN='\033[0;32m'
RED='\033[0;31m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

# Base URL (default to localhost:5000)
BASE_URL=${1:-"http://localhost:5000"}

echo "Testing against: $BASE_URL"
echo ""

# Function to test endpoint
test_endpoint() {
    local endpoint=$1
    local expected_status=$2
    local description=$3

    echo -n "Testing $description... "

    response=$(curl -s -w "\n%{http_code}" "$BASE_URL$endpoint")
    http_code=$(echo "$response" | tail -n1)
    body=$(echo "$response" | sed '$d')

    if [ "$http_code" -eq "$expected_status" ]; then
        echo -e "${GREEN}✓ PASS${NC} (HTTP $http_code)"
        return 0
    else
        echo -e "${RED}✗ FAIL${NC} (HTTP $http_code, expected $expected_status)"
        echo "Response: $body"
        return 1
    fi
}

# Function to test JSON response contains key
test_json_contains() {
    local endpoint=$1
    local key=$2
    local description=$3

    echo -n "Testing $description... "

    response=$(curl -s "$BASE_URL$endpoint")

    if echo "$response" | grep -q "\"$key\""; then
        echo -e "${GREEN}✓ PASS${NC}"
        return 0
    else
        echo -e "${RED}✗ FAIL${NC}"
        echo "Response: $response"
        return 1
    fi
}

echo "=========================================="
echo "1. Basic Health Checks"
echo "=========================================="

test_endpoint "/health" 200 "Basic health check"
test_endpoint "/health/sentry" 200 "Sentry diagnostics"
test_json_contains "/health/sentry" "sentry" "Sentry configuration"

echo ""
echo "=========================================="
echo "2. Sentry Integration Tests"
echo "=========================================="

test_endpoint "/health/sentry/test" 200 "Sentry comprehensive tests"
test_endpoint "/health/sentry/error" 200 "Sentry error capture"
test_endpoint "/health/sentry/transaction" 200 "Sentry transaction tracking"
test_endpoint "/health/sentry/user" 200 "Sentry user identification"
test_endpoint "/health/sentry/database" 200 "Sentry database monitoring"
test_endpoint "/health/sentry/jobs" 200 "Sentry job health monitoring"

echo ""
echo "=========================================="
echo "3. Environment Variables Check"
echo "=========================================="

check_env_var() {
    local var_name=$1
    local description=$2

    echo -n "Checking $description... "

    if [ -z "${!var_name}" ]; then
        echo -e "${YELLOW}⚠ WARNING${NC} (Not set)"
        return 1
    else
        echo -e "${GREEN}✓ SET${NC}"
        return 0
    fi
}

check_env_var "SENTRY_DSN" "Sentry DSN"
check_env_var "SENTRY_ENVIRONMENT" "Sentry Environment"
check_env_var "SENTRY_RELEASE" "Sentry Release"
check_env_var "SENTRY_TRACES_SAMPLE_RATE" "Sentry Traces Sample Rate"
check_env_var "SENTRY_PROFILES_SAMPLE_RATE" "Sentry Profiles Sample Rate"

echo ""
echo "=========================================="
echo "4. File Structure Check"
echo "=========================================="

check_file() {
    local file=$1
    local description=$2

    echo -n "Checking $description... "

    if [ -f "$file" ]; then
        echo -e "${GREEN}✓ EXISTS${NC}"
        return 0
    else
        echo -e "${RED}✗ MISSING${NC}"
        return 1
    fi
}

check_file "src/config/sentry/index.ts" "Sentry configuration"
check_file "src/lib/sentry/userContext.ts" "Sentry user context"
check_file "src/config/db/prismaMiddleware.ts" "Prisma monitoring"
check_file "src/utils/schedulerMonitoring.ts" "Scheduler monitoring"
check_file "src/utils/aiServiceMonitoring.ts" "AI service monitoring"
check_file "src/utils/sentryTestUtils.ts" "Sentry test utilities"
check_file "src/middleware/auth/sentryUserContext.ts" "Sentry middleware"
check_file "src/routes/api/v2/health/sentry.ts" "Sentry health endpoints"

echo ""
echo "=========================================="
echo "5. Package Dependencies"
echo "=========================================="

check_package() {
    local package=$1
    local description=$2

    echo -n "Checking $description... "

    if npm list "$package" > /dev/null 2>&1; then
        echo -e "${GREEN}✓ INSTALLED${NC}"
        return 0
    else
        echo -e "${RED}✗ NOT INSTALLED${NC}"
        return 1
    fi
}

check_package "@sentry/node" "Sentry Node.js SDK"
check_package "@sentry/profiling-node" "Sentry Profiling"

echo ""
echo "=========================================="
echo "Verification Complete"
echo "=========================================="
echo ""
echo "Next steps:"
echo "1. Check your Sentry dashboard for test events"
echo "2. Verify user tracking by logging in/out"
echo "3. Test error reporting by triggering API errors"
echo "4. Monitor background job performance"
echo "5. Check database query performance tracking"
echo ""
echo "For manual testing, visit:"
echo "  - $BASE_URL/health/sentry"
echo "  - $BASE_URL/health/sentry/test"
echo "  - $BASE_URL/health/sentry/error"
echo ""
