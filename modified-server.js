// modified-server.js - For debugging Railway deployment issues
// This file is a modified version of server.ts with enhanced error handling
// Run it using: node modified-server.js

const express = require('express');
const dotenv = require('dotenv');
const path = require('path');
const { MongoClient } = require('mongodb');
const fs = require('fs');

// Load environment variables
dotenv.config();

// Create Express application
const app = express();
const port = process.env.PORT || 5000;

// Trust proxy (important for Railway)
app.set('trust proxy', true);

// Basic middleware
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ limit: '1mb', extended: true }));

// Enable CORS with simple configuration
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization');
  if (req.method === 'OPTIONS') {
    res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE');
    return res.status(200).json({});
  }
  next();
});

// Basic error logging
app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    const duration = Date.now() - start;
    console.log(`${req.method} ${req.url} ${res.statusCode} - ${duration}ms`);
  });
  next();
});

// Serve static files from multiple locations - for troubleshooting
const staticPaths = [
  path.join(__dirname, 'public'),
  path.join(__dirname, 'public/static'),
  path.join(__dirname, '../public'),
  path.join(__dirname, '../public/static')
];

staticPaths.forEach(staticPath => {
  if (fs.existsSync(staticPath)) {
    console.log(`Serving static files from: ${staticPath}`);
    app.use(express.static(staticPath));
  } else {
    console.log(`Static path does not exist: ${staticPath}`);
  }
});

// Home route with diagnostic info
app.get('/', (req, res) => {
  const staticFilePath = path.join(__dirname, 'public/static/index.html');
  const alternateStaticFilePath = path.join(__dirname, '../public/static/index.html');
  
  if (fs.existsSync(staticFilePath)) {
    res.sendFile(staticFilePath);
  } else if (fs.existsSync(alternateStaticFilePath)) {
    res.sendFile(alternateStaticFilePath);
  } else {
    res.send(`
      <html>
        <head>
          <title>Learnrithm API - Diagnostic Page</title>
          <style>
            body { font-family: Arial, sans-serif; margin: 20px; line-height: 1.6; }
            .container { max-width: 800px; margin: 0 auto; }
            pre { background: #f4f4f4; padding: 10px; border-radius: 5px; }
          </style>
        </head>
        <body>
          <div class="container">
            <h1>Learnrithm API - Diagnostic Mode</h1>
            <p>This is a diagnostic page for troubleshooting Railway deployment issues.</p>
            <h2>Environment Information:</h2>
            <pre>
NODE_ENV: ${process.env.NODE_ENV || 'Not set'}
PORT: ${port}
DATABASE_URL: ${process.env.DATABASE_URL ? 'Set (hidden for security)' : 'Not set'}
ALLOWED_ORIGINS: ${process.env.ALLOWED_ORIGINS || 'Not set'}
SERVER_URL: ${process.env.SERVER_URL || 'Not set'}
            </pre>
            <p>Check the logs for more detailed diagnostic information.</p>
            <p>Contact: contact@learnrithm.com</p>
          </div>
        </body>
      </html>
    `);
  }
});

// Health check endpoint
app.get('/health', (req, res) => {
  res.json({ status: 'ok', message: 'Service is running' });
});

// API info endpoint
app.get('/api/info', (req, res) => {
  res.json({ 
    name: 'Learnrithm API',
    version: '2.0.0',
    env: process.env.NODE_ENV,
    timestamp: new Date().toISOString()
  });
});

// Function to test database connection
async function testDatabaseConnection() {
  if (!process.env.DATABASE_URL) {
    console.error('DATABASE_URL environment variable is missing');
    return false;
  }
  
  const client = new MongoClient(process.env.DATABASE_URL, {
    connectTimeoutMS: 5000,
    serverSelectionTimeoutMS: 5000
  });
  
  try {
    await client.connect();
    await client.db('admin').command({ ping: 1 });
    console.log('Successfully connected to MongoDB');
    await client.close();
    return true;
  } catch (error) {
    console.error('MongoDB connection error:', error.message);
    return false;
  }
}

// Start server with improved error handling
async function startServer() {
  try {
    // Try database connection but don't block server startup
    testDatabaseConnection()
      .then(isConnected => {
        console.log(isConnected ? 'Database connection successful!' : 'Database connection failed!');
      })
      .catch(err => {
        console.error('Error during database test:', err);
      });
    
    // Start the server
    app.listen(port, () => {
      console.log(`Server running on port ${port}`);
      console.log(`NODE_ENV: ${process.env.NODE_ENV || 'Not set'}`);
    });
  } catch (error) {
    console.error('Failed to start server:', error);
    // Don't exit the process - let it keep running
  }
}

// Start the server
startServer();
