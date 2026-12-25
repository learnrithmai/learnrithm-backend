// Bundles public/ into one Worker (dist/worker.js) that serves the files with
// the security headers below. Run by `wrangler deploy` (see wrangler.jsonc).
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';

const TYPES = { html: 'text/html; charset=utf-8', js: 'application/javascript; charset=utf-8', css: 'text/css; charset=utf-8', svg: 'image/svg+xml; charset=utf-8' };
const API = 'https://backend.learnrithm.com';
const HEADERS = {
  'Content-Security-Policy': `default-src 'none'; script-src 'self' ${API}; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; connect-src ${API}; frame-src ${API}; img-src 'self' ${API} data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
};

const files = {};
for (const name of readdirSync('public')) {
  const type = TYPES[name.split('.').pop()];
  if (type) files[`/${name}`] = { type, body: readFileSync(`public/${name}`, 'utf8') };
}

mkdirSync('dist', { recursive: true });
writeFileSync(
  'dist/worker.js',
  `const FILES = ${JSON.stringify(files)};
const HEADERS = ${JSON.stringify(HEADERS)};
export default {
  fetch(request) {
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Method not allowed', { status: 405, headers: HEADERS });
    const path = new URL(request.url).pathname;
    // Any unknown path is the app itself (it is a single page).
    const file = FILES[path] || FILES['/index.html'];
    const cache = file === FILES['/index.html'] || path === '/app.js' || path === '/config.js' ? 'no-cache' : 'public, max-age=3600';
    return new Response(request.method === 'HEAD' ? null : file.body, { headers: { ...HEADERS, 'Content-Type': file.type, 'Cache-Control': cache } });
  },
};
`,
);
console.log(`Bundled ${Object.keys(files).length} files into dist/worker.js`);
