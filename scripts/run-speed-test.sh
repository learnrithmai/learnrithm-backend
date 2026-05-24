#!/bin/bash

# Speed Test Script for Parallel Subtopic Generation
# This script runs the performance test and displays results

echo "🚀 Starting Parallel Subtopic Generation Speed Test..."
echo ""

# Check if we're in the right directory
if [ ! -f "package.json" ]; then
    echo "❌ Error: Please run this script from the project root directory"
    exit 1
fi

# Make sure the scripts directory exists
mkdir -p scripts

# Run the TypeScript speed test
echo "Running speed test..."
echo "================================"
npx tsx scripts/test-parallel-speed.ts

# Check exit code
if [ $? -eq 0 ]; then
    echo ""
    echo "✅ Speed test completed successfully!"
else
    echo ""
    echo "❌ Speed test failed. Check the error messages above."
    exit 1
fi