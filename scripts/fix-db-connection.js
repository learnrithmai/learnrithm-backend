#!/usr/bin/env node

/**
 * Database Connection Troubleshooting Script
 *
 * This script helps diagnose and fix common database connection issues.
 */

require('dotenv').config({ path: '.env.development.local' });

const { MongoClient } = require('mongodb');
const dns = require('dns');
const https = require('https');

console.log('🔧 Database Connection Troubleshooting Tool');
console.log('==========================================\n');

// Step 1: Check Environment Variables
console.log('Step 1: Checking Environment Variables');
console.log('---------------------------------------');

const DATABASE_URL = process.env.DATABASE_URL;

if (!DATABASE_URL) {
  console.error('❌ DATABASE_URL is not set in .env.development.local');
  process.exit(1);
}

console.log('✅ DATABASE_URL is set');
console.log('📝 Connection string:', DATABASE_URL.replace(/:[^:]+@/, ':****@'));

// Extract hostname from connection string
const match = DATABASE_URL.match(/@([^/]+)/);
if (!match) {
  console.error('❌ Invalid DATABASE_URL format');
  process.exit(1);
}

const hostname = match[1];
console.log('🔍 MongoDB Hostname:', hostname);

// Step 2: Test DNS Resolution
console.log('\nStep 2: Testing DNS Resolution');
console.log('----------------------------------');

async function testDNS() {
  return new Promise((resolve, reject) => {
    dns.lookup(hostname, (err, address, family) => {
      if (err) {
        console.error('❌ DNS Resolution Failed:', err.message);
        resolve(false);
      } else {
        console.log('✅ DNS Resolution Successful');
        console.log('   IP Address:', address);
        console.log('   IP Family:', family);
        resolve(true);
      }
    });
  });
}

// Step 3: Test Network Connectivity
console.log('\nStep 3: Testing Network Connectivity');
console.log('--------------------------------------');

async function testConnectivity() {
  return new Promise((resolve) => {
    const timeout = 10000; // 10 seconds

    const req = https.get(`https://${hostname}`, (res) => {
      console.log('✅ Network connectivity test passed');
      console.log('   Status:', res.statusCode);
      resolve(true);
    });

    req.on('error', (err) => {
      if (err.code === 'ENOTFOUND') {
        console.error('❌ Hostname not found:', hostname);
        console.error('   The MongoDB Atlas cluster may be down or deleted');
      } else if (err.code === 'ETIMEDOUT') {
        console.error('❌ Connection timeout');
        console.error('   Network connectivity issue or firewall blocking');
      } else {
        console.error('❌ Network error:', err.message);
      }
      resolve(false);
    });

    req.setTimeout(timeout, () => {
      req.destroy();
      console.error('❌ Connection timeout after', timeout / 1000, 'seconds');
      resolve(false);
    });
  });
}

// Step 4: Test MongoDB Connection
console.log('\nStep 4: Testing MongoDB Connection');
console.log('-------------------------------------');

async function testMongoConnection() {
  try {
    console.log('🔄 Connecting to MongoDB...');
    const client = new MongoClient(DATABASE_URL, {
      serverSelectionTimeoutMS: 10000,
      connectTimeoutMS: 10000,
      socketTimeoutMS: 10000,
    });

    await client.connect();
    console.log('✅ MongoDB Connection Successful!');

    // Get database info
    const db = client.db();
    const admin = client.db().admin();

    const serverInfo = await admin.serverInfo();
    console.log('📊 MongoDB Server Info:');
    console.log('   Name:', serverInfo.name);
    console.log('   Version:', serverInfo.version);
    console.log('   Host:', serverInfo.host);

    // List collections
    const collections = await db.listCollections().toArray();
    console.log('📁 Collections:', collections.length);
    collections.forEach(col => {
      console.log('   -', col.name);
    });

    await client.close();
    return true;
  } catch (error) {
    console.error('❌ MongoDB Connection Failed:', error.message);

    if (error.message.includes('Authentication failed')) {
      console.error('💡 Fix: Check your MongoDB credentials in DATABASE_URL');
      console.error('   - Username/password may be incorrect');
      console.error('   - User may not have proper permissions');
    } else if (error.message.includes('ENOTFOUND') || error.message.includes('getaddrinfo')) {
      console.error('💡 Fix: Check your MongoDB hostname');
      console.error('   - Cluster may be down or deleted');
      console.error('   - Hostname may be incorrect');
    } else if (error.message.includes('ETIMEDOUT') || error.message.includes('ETIMEOUT')) {
      console.error('💡 Fix: Check network connectivity and firewall');
      console.error('   - Try a different network');
      console.error('   - Check firewall settings');
      console.error('   - Verify IP whitelist in MongoDB Atlas');
    } else if (error.message.includes('IP is not in the whitelist')) {
      console.error('💡 Fix: Add your IP to MongoDB Atlas whitelist');
      console.error('   - Go to MongoDB Atlas → Network Access');
      console.error('   - Add your current IP address');
    }

    return false;
  }
}

// Step 5: Provide Solutions
console.log('\nStep 5: Solutions and Next Steps');
console.log('----------------------------------');

function provideSolutions() {
  console.log('🔧 Common Fixes:');
  console.log('1. Check MongoDB Atlas Dashboard:');
  console.log('   - Verify cluster is running');
  console.log('   - Check cluster status');
  console.log('   - Verify connection string');
  console.log('');
  console.log('2. Update DATABASE_URL in .env.development.local:');
  console.log('   - Get latest connection string from MongoDB Atlas');
  console.log('   - Replace existing DATABASE_URL');
  console.log('');
  console.log('3. Network Access:');
  console.log('   - Go to MongoDB Atlas → Network Access');
  console.log('   - Add your IP to whitelist (or use 0.0.0.0/0 for all IPs)');
  console.log('');
  console.log('4. User Permissions:');
  console.log('   - Go to MongoDB Atlas → Database Access');
  console.log('   - Verify user has read/write permissions');
  console.log('   - Reset password if needed');
  console.log('');
  console.log('5. Cluster Tier:');
  console.log('   - Free tier clusters may be paused');
  console.log('   - Check if cluster is in a suspended state');
  console.log('');
  console.log('6. Alternative: Use Local MongoDB:');
  console.log('   - Install MongoDB locally');
  console.log('   - Update DATABASE_URL to mongodb://localhost:27017/learnrithm');
  console.log('   - Run: brew install mongodb-community (macOS)');
}

// Main execution
async function main() {
  try {
    const dnsSuccess = await testDNS();
    if (!dnsSuccess) {
      console.log('\n❌ DNS resolution failed. Skipping further tests.');
      provideSolutions();
      return;
    }

    const connectivitySuccess = await testConnectivity();
    if (!connectivitySuccess) {
      console.log('\n❌ Network connectivity failed. Skipping MongoDB test.');
      provideSolutions();
      return;
    }

    const mongoSuccess = await testMongoConnection();
    if (mongoSuccess) {
      console.log('\n🎉 All database tests passed!');
      console.log('✅ Your database connection is working correctly.');
    } else {
      console.log('\n❌ MongoDB connection failed.');
      provideSolutions();
    }

  } catch (error) {
    console.error('\n❌ Troubleshooting script failed:', error.message);
  }
}

// Run the troubleshooting
main().catch(console.error);