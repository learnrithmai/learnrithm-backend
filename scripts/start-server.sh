#!/bin/bash

# Server startup script that handles port conflicts
# Usage: ./scripts/start-server.sh [port]

PORT=${1:-5002}

echo "🔍 Checking for processes using port $PORT..."

# Find and kill processes using the port
PID=$(lsof -ti :$PORT)

if [ -n "$PID" ]; then
    echo "⚠️  Found process $PID using port $PORT"
    echo "🔨 Killing process $PID..."
    kill -9 $PID
    sleep 1
    echo "✅ Process killed"
else
    echo "✅ Port $PORT is free"
fi

# Start the server
echo "🚀 Starting server on port $PORT..."
PORT=$PORT npm run dev