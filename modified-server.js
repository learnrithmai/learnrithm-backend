/* eslint-disable */
// This is a modified version of the server for debugging deployment issues
const express = require('express');
const path = require('path');
const fs = require('fs');
const app = express();

// Log the startup process
console.log('[DEBUG] Starting modified server for deployment debugging');
console.log('[DEBUG] Current directory:', process.cwd());
console.log('[DEBUG] Node environment:', process.env.NODE_ENV);

// Serve static files from the correct locations
const publicPath = path.join(__dirname, 'public');
const publicStaticPath = path.join(__dirname, 'public/static');
const distPath = path.join(__dirname, 'dist');

console.log('[DEBUG] Checking paths:');
console.log(`- Public path (${publicPath}): ${fs.existsSync(publicPath) ? 'exists' : 'missing'}`);
console.log(`- Public/static path (${publicStaticPath}): ${fs.existsSync(publicStaticPath) ? 'exists' : 'missing'}`);
console.log(`- Dist path (${distPath}): ${fs.existsSync(distPath) ? 'exists' : 'missing'}`);

// Use public folder if it exists
if (fs.existsSync(publicPath)) {
  console.log('[DEBUG] Serving static files from:', publicPath);
  app.use(express.static(publicPath));
}

// Use public/static folder if it exists
if (fs.existsSync(publicStaticPath)) {
  console.log('[DEBUG] Serving static files from:', publicStaticPath);
  app.use(express.static(publicStaticPath));
}

// Create a basic status endpoint
app.get('/status', (req, res) => {
  res.json({
    status: 'online',
    timestamp: new Date().toISOString(),
    environment: process.env.NODE_ENV || 'unknown',
    paths: {
      publicExists: fs.existsSync(publicPath),
      publicStaticExists: fs.existsSync(publicStaticPath),
      distExists: fs.existsSync(distPath)
    },
    headers: req.headers
  });
});

// Default route - attempt to serve index.html or a fallback
app.get('/', (req, res) => {
  console.log('[DEBUG] Root route accessed');
  console.log('[DEBUG] Request headers:', req.headers);
  
  const indexPath = path.join(publicStaticPath, 'index.html');
  
  if (fs.existsSync(indexPath)) {
    console.log('[DEBUG] Serving index.html from:', indexPath);
    res.sendFile(indexPath);
  } else {
    console.log('[DEBUG] index.html not found, serving basic HTML');
    res.send(`
      <html>
        <head><title>Learnrithm API - Debug Mode</title></head>
        <body style="font-family: Arial, sans-serif; max-width: 800px; margin: 0 auto; padding: 20px;">
          <h1>Learnrithm API Server</h1>
          <p>The server is running in debug mode. The normal index.html file was not found.</p>
          <p>Server timestamp: ${new Date().toISOString()}</p>
          <p>Environment: ${process.env.NODE_ENV || 'unknown'}</p>
          <p>Missing file: ${indexPath}</p>
          <hr>
          <p>Check server logs for more detailed diagnostic information.</p>
        </body>
      </html>
    `);
  }
});

// Catch-all route for API paths
app.use('/api', (req, res) => {
  console.log('[DEBUG] API route accessed:', req.url);
  res.status(503).json({
    status: 'maintenance',
    message: 'API is running in debug mode. Only static routes are available.',
    path: req.url
  });
});

// Start the server
const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
  console.log(`[DEBUG] Modified debug server running on port ${PORT}`);
  console.log(`[DEBUG] Try accessing: http://localhost:${PORT}/`);
  console.log(`[DEBUG] Check status at: http://localhost:${PORT}/status`);
});
