/* eslint-disable */
// Deployment diagnostic and logging tool (CommonJS version)
// This script will help diagnose issues with the server in production

const http = require('http');
const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');

// Load environment variables
dotenv.config();

// Create a simple diagnostic server
const server = http.createServer((req, res) => {
  console.log(`[DIAGNOSTIC] Request received: ${req.method} ${req.url} from ${req.headers['x-forwarded-for'] || req.socket.remoteAddress}`);
  console.log(`[DIAGNOSTIC] Headers:`, JSON.stringify(req.headers, null, 2));
  
  // Log environment info
  console.log(`[DIAGNOSTIC] NODE_ENV: ${process.env.NODE_ENV}`);
  console.log(`[DIAGNOSTIC] PORT: ${process.env.PORT}`);
  
  // Check static files directory structure
  const rootDir = __dirname;
  const publicStaticPath = path.join(rootDir, 'public/static');
  const distPath = path.join(rootDir, 'dist');
  const publicPath = path.join(rootDir, 'public');
  
  console.log(`[DIAGNOSTIC] Root directory: ${rootDir}`);
  
  // Check public directory
  let publicExists = false;
  let publicFiles;
  try {
    publicExists = fs.existsSync(publicPath);
    if (publicExists) {
      publicFiles = fs.readdirSync(publicPath);
    }
  } catch (error) {
    console.error(`[DIAGNOSTIC] Error checking public directory: ${error.message}`);
  }
  
  // Check public/static directory
  let staticExists = false;
  let staticFiles;
  try {
    staticExists = fs.existsSync(publicStaticPath);
    if (staticExists) {
      staticFiles = fs.readdirSync(publicStaticPath);
    }
  } catch (error) {
    console.error(`[DIAGNOSTIC] Error checking public/static directory: ${error.message}`);
  }
  
  // Check dist directory
  let distExists = false;
  let distFiles;
  try {
    distExists = fs.existsSync(distPath);
    if (distExists) {
      distFiles = fs.readdirSync(distPath);
    }
  } catch (error) {
    console.error(`[DIAGNOSTIC] Error checking dist directory: ${error.message}`);
  }
  
  // Specifically check for server.js in dist
  const serverJsExists = distExists && fs.existsSync(path.join(distPath, 'server.js'));
  
  // Check index.html
  const indexHtmlExists = staticExists && fs.existsSync(path.join(publicStaticPath, 'index.html'));
  
  // Return a simple diagnostic response
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(`
    <html>
      <head>
        <title>Learnrithm API Diagnostic</title>
        <style>
          body { font-family: Arial, sans-serif; max-width: 800px; margin: 0 auto; padding: 20px; line-height: 1.6; }
          h1 { color: #333; border-bottom: 1px solid #eee; padding-bottom: 10px; }
          h2 { color: #555; margin-top: 20px; }
          pre { background: #f5f5f5; padding: 10px; border-radius: 5px; overflow-x: auto; }
          .error { color: #e74c3c; }
          .success { color: #2ecc71; }
          .warning { color: #f39c12; }
          table { border-collapse: collapse; width: 100%; }
          th, td { border: 1px solid #ddd; padding: 8px; text-align: left; }
          th { background-color: #f2f2f2; }
        </style>
      </head>
      <body>
        <h1>Learnrithm API Diagnostic</h1>
        <p>The diagnostic server is running correctly. If you're seeing this page, basic HTTP is working.</p>
        
        <h2>Environment</h2>
        <ul>
          <li>NODE_ENV: ${process.env.NODE_ENV || 'not set'}</li>
          <li>PORT: ${process.env.PORT || '3000 (default)'}</li>
          <li>Current Directory: ${rootDir}</li>
        </ul>
        
        <h2>File System Status</h2>
        <table>
          <tr>
            <th>Directory/File</th>
            <th>Status</th>
            <th>Contents</th>
          </tr>
          <tr>
            <td>public/ directory</td>
            <td class="${publicExists ? 'success' : 'error'}">${publicExists ? 'Exists ✓' : 'Missing ✗'}</td>
            <td>${publicExists ? publicFiles.join(', ') : 'N/A'}</td>
          </tr>
          <tr>
            <td>public/static/ directory</td>
            <td class="${staticExists ? 'success' : 'error'}">${staticExists ? 'Exists ✓' : 'Missing ✗'}</td>
            <td>${staticExists ? staticFiles.join(', ') : 'N/A'}</td>
          </tr>
          <tr>
            <td>dist/ directory</td>
            <td class="${distExists ? 'success' : 'error'}">${distExists ? 'Exists ✓' : 'Missing ✗'}</td>
            <td>${distExists ? distFiles.join(', ') : 'N/A'}</td>
          </tr>
          <tr>
            <td>dist/server.js</td>
            <td class="${serverJsExists ? 'success' : 'error'}">${serverJsExists ? 'Exists ✓' : 'Missing ✗'}</td>
            <td>${serverJsExists ? 'Main server executable' : 'Missing main server file'}</td>
          </tr>
          <tr>
            <td>public/static/index.html</td>
            <td class="${indexHtmlExists ? 'success' : 'error'}">${indexHtmlExists ? 'Exists ✓' : 'Missing ✗'}</td>
            <td>${indexHtmlExists ? 'Root page exists' : 'Root page missing'}</td>
          </tr>
        </table>
        
        <h2>Request Headers</h2>
        <pre>${JSON.stringify(req.headers, null, 2)}</pre>
        
        <h2>Recommendations</h2>
        <ul>
          ${!distExists ? '<li class="error">The dist/ directory is missing. Run <code>npm run build</code> before deploying.</li>' : ''}
          ${!serverJsExists ? '<li class="error">The compiled server.js is missing. Make sure the build process completed successfully.</li>' : ''}
          ${!staticExists ? '<li class="error">The public/static directory is missing. This is needed to serve static files.</li>' : ''}
          ${!indexHtmlExists ? '<li class="error">The index.html file is missing. This is needed for the root route.</li>' : ''}
          ${process.env.NODE_ENV !== 'production' ? '<li class="warning">NODE_ENV is not set to "production" which may affect performance.</li>' : ''}
        </ul>
        
        <hr>
        <p>If you're experiencing deployment issues:</p>
        <ol>
          <li>Ensure all static files are properly included in your build process</li>
          <li>Check that the port specified in your deployment platform matches the one your app listens on</li>
          <li>Verify that all environment variables are correctly set in your deployment environment</li>
          <li>If using a proxy or load balancer, ensure it's correctly configured to forward requests to your app</li>
        </ol>
      </body>
    </html>
  `);
});

const PORT = process.env.DIAGNOSTIC_PORT || process.env.PORT || 3030;
server.listen(PORT, () => {
  console.log(`[DIAGNOSTIC] Diagnostic server listening on port ${PORT}`);
  console.log(`[DIAGNOSTIC] Visit http://localhost:${PORT} to view diagnostic information`);
});
