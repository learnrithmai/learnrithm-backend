#!/usr/bin/env node
/**
 * Quick test of the YouTube Data API v3 search used during course generation.
 * Mirrors backend/src/services/youtube/youtubeService.ts (searchVideosForSubtopic).
 *
 * Usage:
 *   node test-youtube-api.js                                 # default query
 *   node test-youtube-api.js "photosynthesis biology explained tutorial"
 *
 * Throwaway test utility — safe to delete.
 */

const fs = require('fs');
const path = require('path');

const BACKEND_DIR = __dirname;
const ENV_FILES = ['.env', '.env.development.local', '.env.local'];

/** Read YOUTUBE_API_KEY from the first backend env file that defines it. */
function loadYouTubeKey() {
  for (const f of ENV_FILES) {
    const p = path.join(BACKEND_DIR, f);
    if (!fs.existsSync(p)) continue;
    const txt = fs.readFileSync(p, 'utf8');
    const m = txt.match(/^YOUTUBE_API_KEY\s*=\s*(.+?)\s*(?:#.*)?$/m);
    if (m) {
      let v = m[1].trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1);
      }
      return { value: v, source: f };
    }
  }
  return { value: process.env.YOUTUBE_API_KEY || '', source: 'process.env' };
}

const mask = (k) => (!k ? '(none)' : k.length <= 8 ? '***' : `${k.slice(0, 6)}…${k.slice(-4)}`);

async function main() {
  const query = process.argv.slice(2).join(' ').trim() ||
    'Photosynthesis Biology High School explained tutorial';

  const { value: API_KEY, source } = loadYouTubeKey();

  console.log('— YouTube Data API v3 /search test —');
  console.log('Query :', query);
  console.log('Key   :', mask(API_KEY), `(from ${source})`);

  if (!API_KEY) {
    console.error(`\n✗ No YOUTUBE_API_KEY found in ${ENV_FILES.join(', ')} or env. Aborting.`);
    process.exit(1);
  }

  const url = new URL('https://www.googleapis.com/youtube/v3/search');
  // Same params the backend uses (youtubeService.ts:52-60):
  Object.entries({
    part: 'snippet',
    q: query,
    type: 'video',
    maxResults: '5',
    order: 'relevance',
    videoEmbeddable: 'true',
    key: API_KEY,
  }).forEach(([k, v]) => url.searchParams.set(k, v));

  console.log('\nGET https://www.googleapis.com/youtube/v3/search?' +
    url.searchParams.toString().replace(/key=[^&]+/, 'key=***'));

  let res;
  try {
    res = await fetch(url, { method: 'GET' });
  } catch (e) {
    console.error('\n✗ Network error:', e.message);
    process.exit(1);
  }

  console.log('Status:', res.status, res.statusText);
  const body = await res.json().catch(() => ({}));

  if (!res.ok) {
    console.error('\n✗ API error response:');
    console.error(JSON.stringify(body?.error || body, null, 2));
    if (res.status === 403) console.error('\n→ Likely: API key referrer/IP restricted, or daily quota exceeded.');
    else if (res.status === 400) console.error('\n→ Likely: invalid key or malformed request.');
    else if (res.status === 404) console.error('\n→ Endpoint not found (check API base URL).');
    process.exit(1);
  }

  const items = body.items || [];
  console.log(`\n✓ Success — ${body.pageInfo?.totalResults ?? items.length} total, showing ${items.length}:`);
  items.forEach((it, i) => {
    const vid = it.id?.videoId;
    console.log(`\n  [${i + 1}] videoId : ${vid}`);
    console.log(`      title   : ${it.snippet?.title}`);
    console.log(`      channel : ${it.snippet?.channelTitle}`);
    console.log(`      embed   : https://www.youtube.com/embed/${vid}`);
  });
  console.log('\nDone.');
}

main().catch((e) => {
  console.error('Fatal:', e);
  process.exit(1);
});
