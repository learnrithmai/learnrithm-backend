/* eslint-disable */
// Enhanced diagnostic script for middleware and CORS issues
const express = require('express');
const path = require('path');
const fs = require('fs');
const dotenv = require('dotenv');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const app = express();

// Load environment variables
dotenv.config();

// Log environment details
console.log('\n======= ENVIRONMENT VARIABLES =======');
console.log(`NODE_ENV: ${process.env.NODE_ENV || 'not set'}`);
console.log(`PORT: ${process.env.PORT || '5000 (default)'}`);

// Check for critical environment variables
const criticalEnvVars = ['ALLOWED_ORIGINS', 'NODE_ENV', 'PORT', 'DATABASE_URL', 'JWT_SECRET'];
const missingVars = [];

criticalEnvVars.forEach(varName => {
  if (!process.env[varName]) {
    missingVars.push(varName);
    console.error(`❌ Missing critical environment variable: ${varName}`);
  } else {
    console.log(`✓ ${varName} is set`);
    
    // Special handling for ALLOWED_ORIGINS
    if (varName === 'ALLOWED_ORIGINS') {
      try {
        let origins;
        if (typeof process.env.ALLOWED_ORIGINS === 'string') {
          // Try to parse as JSON first
          try {
            origins = JSON.parse(process.env.ALLOWED_ORIGINS);
          } catch {
            // Fallback to comma-separated format
            origins = process.env.ALLOWED_ORIGINS.split(',').map(url => url.trim());
          }
        }
        
        console.log(`  - Parsed ALLOWED_ORIGINS:`, origins);
        
        // Validate each origin is a valid URL
        if (Array.isArray(origins)) {
          origins.forEach(origin => {
            try {
              new URL(origin);
              console.log(`  - Valid origin: ${origin}`);
            } catch {
              console.error(`  - ❌ Invalid origin: ${origin}`);
            }
          });
        } else {
          console.error(`  - ❌ ALLOWED_ORIGINS is not an array:`, origins);
        }
      } catch (error) {
        console.error(`  - ❌ Error parsing ALLOWED_ORIGINS:`, error.message);
      }
    }
  }
});

// Setup basic middleware to test CORS
app.use((req, res, next) => {
  console.log(`[REQUEST] ${req.method} ${req.url}`);
  console.log(`[HEADERS] Origin: ${req.headers.origin}`);
  next();
});

// Test CORS middleware
app.use((req, res, next) => {
  const origin = req.headers.origin;
  
  if (!origin) {
    console.log(`[CORS] No origin header`);
    next();
    return;
  }
  
  // Parse ALLOWED_ORIGINS
  let allowedOrigins = [];
  try {
    if (typeof process.env.ALLOWED_ORIGINS === 'string') {
      try {
        allowedOrigins = JSON.parse(process.env.ALLOWED_ORIGINS);
      } catch {
        allowedOrigins = process.env.ALLOWED_ORIGINS.split(',').map(url => url.trim());
      }
    }
  } catch (error) {
    console.error(`[CORS] Error parsing ALLOWED_ORIGINS:`, error.message);
  }
  
  console.log(`[CORS] Request origin: ${origin}`);
  console.log(`[CORS] Allowed origins:`, allowedOrigins);
  
  if (Array.isArray(allowedOrigins) && allowedOrigins.includes(origin)) {
    console.log(`[CORS] Origin ${origin} is allowed`);
    res.header('Access-Control-Allow-Origin', origin);
    res.header('Access-Control-Allow-Credentials', 'true');
  } else {
    console.log(`[CORS] Origin ${origin} is NOT in the allowed list`);
  }
  
  // Always continue for diagnostic purposes
  next();
});

// Support OPTIONS requests
app.options('*', (req, res) => {
  console.log(`[OPTIONS] Handling preflight request`);
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
  res.status(200).end();
});

// Check static files
const publicPath = path.join(__dirname, 'public');
const publicStaticPath = path.join(__dirname, 'public/static');
const distPath = path.join(__dirname, 'dist');

console.log('\n======= FILE SYSTEM CHECK =======');
console.log(`Public dir: ${fs.existsSync(publicPath) ? '✓ exists' : '❌ missing'}`);
console.log(`Public/static dir: ${fs.existsSync(publicStaticPath) ? '✓ exists' : '❌ missing'}`);
console.log(`Dist dir: ${fs.existsSync(distPath) ? '✓ exists' : '❌ missing'}`);

// Serve static files if they exist
if (fs.existsSync(publicPath)) {
  app.use(express.static(publicPath));
  console.log(`[STATIC] Serving from ${publicPath}`);
}

if (fs.existsSync(publicStaticPath)) {
  app.use(express.static(publicStaticPath));
  console.log(`[STATIC] Serving from ${publicStaticPath}`);
}

// Test endpoints
app.get('/api/test', (req, res) => {
  console.log(`[API] Test endpoint accessed`);
  res.json({
    message: 'API test endpoint is working',
    timestamp: new Date().toISOString()
  });
});

app.get('/middleware-test', (req, res) => {
  console.log(`[MIDDLEWARE] Test endpoint accessed`);
  res.json({
    message: 'Middleware test endpoint is working',
    headers: req.headers,
    timestamp: new Date().toISOString()
  });
});

// Root route
app.get('/', (req, res) => {
  console.log(`[ROOT] Root route accessed`);
  
  const indexPath = path.join(publicStaticPath, 'index.html');
  if (fs.existsSync(indexPath)) {
    console.log(`[ROOT] Serving index.html from ${indexPath}`);
    res.sendFile(indexPath);
  } else {
    console.log(`[ROOT] index.html not found at ${indexPath}`);
    res.send(`
      <html>
        <head>
          <title>Middleware Diagnostic Tool</title>
          <style>
            body { font-family: Arial, sans-serif; max-width: 800px; margin: 20px auto; line-height: 1.6; }
            h1 { border-bottom: 1px solid #ddd; padding-bottom: 10px; }
            code { background: #f5f5f5; padding: 2px 5px; border-radius: 3px; }
            .warning { color: #e74c3c; }
            .success { color: #2ecc71; }
          </style>
        </head>
        <body>
          <h1>Middleware Diagnostic Tool</h1>
          <p>This diagnostic tool is running correctly.</p>
          
          <h2>Environment</h2>
          <ul>
            <li>NODE_ENV: ${process.env.NODE_ENV || 'not set'}</li>
            <li>PORT: ${process.env.PORT || '5000 (default)'}</li>
            <li>ALLOWED_ORIGINS: ${process.env.ALLOWED_ORIGINS || 'not set'}</li>
          </ul>
          
          <h2>Missing Environment Variables</h2>
          ${missingVars.length > 0 
            ? `<p class="warning">The following critical environment variables are missing: ${missingVars.join(', ')}</p>` 
            : `<p class="success">All critical environment variables are set.</p>`}
          
          <h2>Test Endpoints</h2>
          <ul>
            <li><a href="/api/test">API Test</a> - Test if API endpoints are working</li>
            <li><a href="/middleware-test">Middleware Test</a> - View request headers and middleware effects</li>
          </ul>
          
          <h2>Next Steps</h2>
          <p>Check the server logs for detailed middleware and CORS information.</p>
          <p>Try making requests with different origins to test CORS configuration.</p>
        </body>
      </html>
    `);
  }
});

// Start the server
const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
  console.log(`\n======= SERVER STARTED =======`);
  console.log(`Middleware diagnostic server running on port ${PORT}`);
  console.log(`Try accessing: http://localhost:${PORT}/`);
  console.log(`Check the API test endpoint: http://localhost:${PORT}/api/test`);
  console.log(`Check the middleware test: http://localhost:${PORT}/middleware-test`);
});
