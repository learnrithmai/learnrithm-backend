/* eslint-disable */
// Deployment diagnostic and logging tool
// This script will help diagnose issues with the server in production

const http = require('http');
const fs = require('fs');
const path = require('path');

// Create a simple diagnostic server
const server = http.createServer((req, res) => {
  console.log(`[DIAGNOSTIC] Request received: ${req.method} ${req.url}`);
  console.log(`[DIAGNOSTIC] Headers:`, req.headers);
  
  // Log environment info
  console.log(`[DIAGNOSTIC] NODE_ENV: ${process.env.NODE_ENV}`);
  console.log(`[DIAGNOSTIC] PORT: ${process.env.PORT}`);
  
  // Check if static files exist
  const staticPath = path.join(__dirname, 'public/static');
  const indexPath = path.join(staticPath, 'index.html');
  
  console.log(`[DIAGNOSTIC] Checking if index.html exists at: ${indexPath}`);
  const indexExists = fs.existsSync(indexPath);
  console.log(`[DIAGNOSTIC] index.html exists: ${indexExists}`);
  
  // Check if dist directory exists and has files
  const distPath = path.join(__dirname, 'dist');
  console.log(`[DIAGNOSTIC] Checking if dist directory exists at: ${distPath}`);
  const distExists = fs.existsSync(distPath);
  console.log(`[DIAGNOSTIC] dist directory exists: ${distExists}`);
  
  if (distExists) {
    const distFiles = fs.readdirSync(distPath);
    console.log(`[DIAGNOSTIC] Files in dist directory:`, distFiles);
  }
  
  // Return a simple diagnostic response
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(`
    <html>
      <head><title>Learnrithm API Diagnostic</title></head>
      <body style="font-family: Arial, sans-serif; max-width: 800px; margin: 0 auto; padding: 20px;">
        <h1>Learnrithm API Diagnostic</h1>
        <p>The diagnostic server is running correctly. If you're seeing this page, basic HTTP is working.</p>
        <h2>Environment</h2>
        <ul>
          <li>NODE_ENV: ${process.env.NODE_ENV || 'not set'}</li>
          <li>PORT: ${process.env.PORT || '3000 (default)'}</li>
        </ul>
        <h2>Static Files</h2>
        <ul>
          <li>index.html exists: ${indexExists}</li>
          <li>dist directory exists: ${distExists}</li>
        </ul>
        <hr>
        <p>This is a diagnostic page. The actual API should be running on a different port or path.</p>
      </body>
    </html>
  `);
});

const PORT = process.env.DIAGNOSTIC_PORT || 3030;
server.listen(PORT, () => {
  console.log(`[DIAGNOSTIC] Diagnostic server listening on port ${PORT}`);
  console.log(`[DIAGNOSTIC] Visit http://localhost:${PORT} to view diagnostic information`);
});
