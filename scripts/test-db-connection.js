// Database Connection Test Script
const { MongoClient } = require('mongodb');

require('dotenv').config({ path: '.env.development.local' });

const DATABASE_URL = process.env.DATABASE_URL;

console.log('🔍 Testing Database Connection...');
console.log('DATABASE_URL:', DATABASE_URL ? DATABASE_URL.replace(/:[^:]+@/, ':****@') : 'NOT SET');

async function testConnection() {
  try {
    console.log('🔄 Connecting to MongoDB...');

    const client = new MongoClient(DATABASE_URL);

    await client.connect();
    console.log('✅ Successfully connected to MongoDB!');

    // Get database info
    const db = client.db();
    const admin = client.db().admin();

    const serverInfo = await admin.serverInfo();
    console.log('📊 Server Info:', {
      name: serverInfo.name,
      version: serverInfo.version,
      host: serverInfo.host
    });

    // Test database operations
    const collections = await db.listCollections().toArray();
    console.log('📁 Collections:', collections.map(c => c.name));

    await client.close();
    console.log('✅ Connection test completed successfully!');

  } catch (error) {
    console.error('❌ Database connection failed:', error.message);
    console.error('Error details:', {
      name: error.name,
      code: error.code,
      message: error.message
    });

    if (error.message.includes('Authentication failed')) {
      console.error('💡 Fix: Check your MongoDB credentials in DATABASE_URL');
    } else if (error.message.includes('ENOTFOUND') || error.message.includes('getaddrinfo')) {
      console.error('💡 Fix: Check your MongoDB host in DATABASE_URL');
    } else if (error.message.includes('ECONNREFUSED')) {
      console.error('💡 Fix: Check if MongoDB server is running and accessible');
    } else if (error.message.includes('timed out')) {
      console.error('💡 Fix: Check your network connection and firewall settings');
    }

    process.exit(1);
  }
}

testConnection();