#!/bin/bash

echo "🔍 Learnrithm Backend Diagnostic Tool"
echo "======================================"
echo ""

# Check 1: Port conflicts
echo "📌 Checking for port conflicts..."
PORTS=(3000 5000 5001 5002)
for port in "${PORTS[@]}"; do
    PID=$(lsof -ti :$port 2>/dev/null)
    if [ -n "$PID" ]; then
        PROCESS_INFO=$(ps -p $PID -o comm=,args= 2>/dev/null)
        echo "  ⚠️  Port $port is in use by PID $PID: $PROCESS_INFO"
    else
        echo "  ✅ Port $port is free"
    fi
done
echo ""

# Check 2: Environment configuration
echo "📌 Checking environment configuration..."
if [ -f ".env.development.local" ]; then
    echo "  ✅ .env.development.local exists"
    if grep -q "DATABASE_URL" .env.development.local; then
        echo "  ✅ DATABASE_URL is configured"
    else
        echo "  ❌ DATABASE_URL is missing"
    fi
    if grep -q "JWT_SECRET" .env.development.local; then
        echo "  ✅ JWT_SECRET is configured"
    else
        echo "  ⚠️  JWT_SECRET is missing"
    fi
else
    echo "  ❌ .env.development.local not found"
fi
echo ""

# Check 3: Dependencies
echo "📌 Checking dependencies..."
if [ -d "node_modules" ]; then
    echo "  ✅ node_modules exists"
    PACKAGE_COUNT=$(find node_modules -name "package.json" | wc -l)
    echo "  📦 $PACKAGE_COUNT packages installed"
else
    echo "  ❌ node_modules missing - run npm install"
fi
echo ""

# Check 4: TypeScript compilation
echo "📌 Checking TypeScript compilation..."
if command -v tsc &> /dev/null; then
    if npx tsc --noEmit 2>&1 | grep -q "error"; then
        echo "  ❌ TypeScript errors found"
        npx tsc --noEmit 2>&1 | grep "error" | head -5
    else
        echo "  ✅ No TypeScript errors"
    fi
else
    echo "  ⚠️  TypeScript compiler not found"
fi
echo ""

# Check 5: Database connectivity (requires server to be running)
echo "📌 Checking database connectivity..."
if curl -s http://localhost:5002/api/v2/health &> /dev/null; then
    echo "  ✅ Server is responding"
else
    echo "  ⚠️  Server is not responding or health endpoint missing"
fi
echo ""

# Check 6: Common issues from logs
echo "📌 Checking for common issues..."
if grep -r "url.parse" node_modules/ 2>/dev/null | head -1; then
    echo "  ⚠️  Found deprecated url.parse usage in dependencies"
fi
echo ""

echo "======================================"
echo "Diagnostic complete!"