# MongoDB Connection Fix Guide

## Current Issue
Your MongoDB Atlas cluster `learnrithmai.9c4tk.mongodb.net` is unreachable due to DNS resolution failure.

## Immediate Solutions

### Option 1: Check and Fix MongoDB Atlas (Recommended)

1. **Log into MongoDB Atlas**
   - Go to [https://cloud.mongodb.com](https://cloud.mongodb.com)
   - Check if your cluster `learnrithmai` exists and is running

2. **Common Atlas Issues:**
   - **Cluster Paused**: Free tier clusters auto-pause after inactivity
     - Solution: Resume the cluster in Atlas dashboard
   - **Cluster Deleted**: Cluster may have been deleted
     - Solution: Create a new cluster and update connection string
   - **Wrong Hostname**: Connection string may be incorrect
     - Solution: Get latest connection string from Atlas

3. **Update Connection String:**
   ```bash
   # Get new connection string from Atlas
   # Replace DATABASE_URL in .env.development.local
   DATABASE_URL=mongodb+srv://<username>:<password>@<new-hostname>/<database>?retryWrites=true&w=majority
   ```

### Option 2: Use Local MongoDB (Quick Development Fix)

#### For macOS:
```bash
# Install MongoDB Community Edition
brew tap mongodb/brew
brew install mongodb-community

# Start MongoDB
brew services start mongodb-community

# Verify MongoDB is running
brew services list | grep mongodb
```

#### For Ubuntu/Debian:
```bash
# Import MongoDB public key
wget -qO - https://www.mongodb.org/static/pgp/server-7.0.asc | sudo apt-key add -

# Add MongoDB repository
echo "deb [ arch=amd64,arm64 ] https://repo.mongodb.org/apt/ubuntu jammy/mongodb-org/7.0 multiverse" | sudo tee /etc/apt/sources.list.d/mongodb-org-7.0.list

# Update and install
sudo apt-get update
sudo apt-get install -y mongodb-org

# Start MongoDB
sudo systemctl start mongod
sudo systemctl enable mongod
```

#### For Windows:
```powershell
# Download MongoDB from https://www.mongodb.com/try/download/community
# Install and start MongoDB as a service
```

### Option 3: Use MongoDB Atlas Free Tier (Recommended for Production)

1. **Create Free Account:**
   - Go to [https://www.mongodb.com/cloud/atlas](https://www.mongodb.com/cloud/atlas)
   - Sign up for free tier (512MB storage)

2. **Create Cluster:**
   - Click "Build a Database"
   - Choose "M0 Sandbox" (Free)
   - Select region closest to you
   - Cluster name: `learnrithm-dev`

3. **Configure Network Access:**
   - Go to "Network Access" → "Add IP Address"
   - Choose "Allow Access from Anywhere" (0.0.0.0/0) for development
   - Or add your specific IP address

4. **Create Database User:**
   - Go to "Database Access" → "Add New Database User"
   - Username: `learnrithm_user`
   - Password: (generate strong password)
   - Database User Privileges: "Read and write to any database"

5. **Get Connection String:**
   - Go to "Database" → "Connect" → "Connect your application"
   - Choose "Node.js" and version 4.1 or later
   - Copy connection string

6. **Update Environment:**
   ```bash
   # In .env.development.local
   DATABASE_URL=mongodb+srv://learnrithm_user:<password>@learnrithm-dev.xxxxx.mongodb.net/learnrithm?retryWrites=true&w=majority
   ```

## Current Configuration Status

Your current `.env.development.local` has been updated to use local MongoDB:

```bash
DATABASE_URL=mongodb://localhost:27017/learnrithm
DB_HOST=localhost
DB_NAME=learnrithm
DB_PORT=27017
```

## Troubleshooting Commands

### Test Local MongoDB:
```bash
# Check if MongoDB is running
pgrep -x mongod

# Start MongoDB if not running
brew services start mongodb-community  # macOS
sudo systemctl start mongod             # Linux

# Test connection
mongosh
```

### Test MongoDB Atlas:
```bash
# Run troubleshooting script
node scripts/fix-db-connection.js

# Test DNS resolution
nslearnrithmai.9c4tk.mongodb.net

# Test network connectivity
curl -I https://learnrithmai.9c4tk.mongodb.net
```

## Enhanced Error Handling

The backend now includes:
- ✅ Detailed database connection logging
- ✅ Graceful failure handling in development mode
- ✅ Specific error messages with solutions
- ✅ Automatic connection testing on startup
- ✅ Development mode continues without database (limited functionality)

## Next Steps

1. **Choose a solution:**
   - Fix MongoDB Atlas cluster (recommended for consistency)
   - Install local MongoDB (quick development fix)
   - Create new Atlas free tier (recommended for production)

2. **Test the connection:**
   ```bash
   node scripts/test-db-connection.js
   ```

3. **Restart the development server:**
   ```bash
   npm run dev
   ```

4. **Verify database operations:**
   - Test user registration
   - Test OAuth flows
   - Check database logs

## Monitoring

Once connected, monitor:
- Connection success logs: `✅ Database connected successfully`
- Query logs (set `DEBUG_PRISMA=true`): `Prisma Query: ...`
- Error logs: `❌ Failed to connect to database`

## Backup

Your original MongoDB Atlas connection string has been backed up in:
`.env.development.local.backup`

## Support

- MongoDB Atlas Support: https://support.mongodb.com
- MongoDB Community Forums: https://community.mongodb.com
- Project Documentation: `docs/APPLE_OAUTH_DEBUG.md`

---

**Note:** The server will continue running in development mode even without database connection, but most features will be limited.