/**
 * YouTube Service
 *
 * Finds educational videos for course topics and subtopics WITHOUT the
 * YouTube Data API's daily quota (search there costs a flat 100 units per
 * call — a 10,000/day project cap is ~100 searches before 429s).
 *
 * Search chain:
 *   1. In-memory TTL cache — identical queries repeat heavily across users
 *      and subtopics, so most lookups never leave the process.
 *   2. yt-dlp CLI (`ytsearch` flat-playlist extraction) — self-contained
 *      binary baked into the Docker image; no API key, no quota.
 *   3. youtube-sr (npm YouTube scraper) — fallback when yt-dlp is missing,
 *      outdated, or fails.
 *
 * The exported interface is identical to the old Data API implementation, so
 * callers (course generation, onboarding samples, adaptive lessons) are
 * unchanged.
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import { YouTube } from 'youtube-sr';
import logger from '../../utils/chalkLogger';

const execFileAsync = promisify(execFile);

interface YouTubeVideo {
  videoId: string;
  title: string;
  description: string;
  thumbnail: string;
  channelTitle: string;
}

interface YouTubeSearchResult {
  videos: YouTubeVideo[];
  error?: string;
}

// ── In-memory query cache ────────────────────────────────────────────────────
// Subtopic queries repeat across users; caching keeps scraper traffic (and
// IP rate-limit exposure) proportional to UNIQUE queries, not request volume.
const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 1 day
const CACHE_MAX_ENTRIES = 500;
const searchCache = new Map<string, { expiresAt: number; videos: YouTubeVideo[] }>();

function cacheGet(key: string): YouTubeVideo[] | null {
  const hit = searchCache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    searchCache.delete(key);
    return null;
  }
  return hit.videos;
}

function cacheSet(key: string, videos: YouTubeVideo[]): void {
  if (searchCache.size >= CACHE_MAX_ENTRIES) {
    // Map iterates in insertion order — drop the oldest entry.
    const oldest = searchCache.keys().next().value;
    if (oldest !== undefined) searchCache.delete(oldest);
  }
  searchCache.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, videos });
}

// Flat-playlist entries and scraper results don't always carry a thumbnail —
// this URL is generated from the video ID and always resolves.
function thumbnailFor(videoId: string, explicit?: string): string {
  if (explicit && explicit.startsWith('http')) return explicit;
  return `https://i.ytimg.com/vi/${videoId}/default.jpg`;
}

// ── Tier 1: yt-dlp ───────────────────────────────────────────────────────────
const YT_DLP_TIMEOUT_MS = 20000;

// Circuit breaker: one failure (timeout on a degraded network, missing binary,
// YouTube-side change) opens the circuit for the cooldown window so every
// subsequent search goes straight to youtube-sr instead of burning another
// full timeout wait — course generation walks subtopics serially, so repeated
// 20s stalls would otherwise add minutes. Any success closes it again.
const YT_DLP_COOLDOWN_MS = 10 * 60 * 1000;
let ytDlpSkipUntil = 0;

async function searchWithYtDlp(query: string, maxResults: number): Promise<YouTubeVideo[]> {
  const { stdout } = await execFileAsync(
    'yt-dlp',
    [
      `ytsearch${maxResults}:${query}`,
      '--dump-single-json',
      '--flat-playlist',
      '--quiet',
      '--no-warnings',
      '-4', // IPv4 only — avoids slow IPv6 fallback hangs
      '--retries', '1',
      '--socket-timeout', '10',
    ],
    { timeout: YT_DLP_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024 }
  );

  const data = JSON.parse(stdout);
  const entries: any[] = Array.isArray(data) ? data : (data.entries ?? []);

  return entries
    .filter((e) => e?.id && isValidYouTubeVideoId(e.id))
    .map((e) => ({
      videoId: e.id as string,
      title: (e.title ?? '') as string,
      description: (e.description ?? '') as string,
      thumbnail: thumbnailFor(e.id, e.thumbnails?.[e.thumbnails.length - 1]?.url),
      channelTitle: (e.channel ?? e.uploader ?? e.uploader_id ?? '') as string,
    }));
}

// ── Tier 2: youtube-sr ───────────────────────────────────────────────────────
async function searchWithYoutubeSr(query: string, maxResults: number): Promise<YouTubeVideo[]> {
  const results: any[] = await YouTube.search(query, { limit: maxResults, type: 'video' });

  return results
    .filter((v) => v?.id && isValidYouTubeVideoId(v.id))
    .map((v) => ({
      videoId: v.id as string,
      title: (v.title ?? '') as string,
      description: typeof v.description === 'string' ? v.description : '',
      thumbnail: thumbnailFor(v.id, v.thumbnail?.url),
      channelTitle: (v.channel?.name ?? '') as string,
    }));
}

/**
 * Search YouTube for educational videos based on a query.
 *
 * @param {string} query - Search query (e.g., "calculus derivatives explained")
 * @param {number} maxResults - Maximum number of results to return (default: 3)
 * @returns {Promise<YouTubeSearchResult>}
 */
export async function searchYouTubeVideos(
  query: string,
  maxResults: number = 3
): Promise<YouTubeSearchResult> {
  const trimmed = query?.trim();
  if (!trimmed) {
    return { videos: [], error: 'Empty search query' };
  }

  const cacheKey = `${maxResults}|${trimmed}`;
  const cached = cacheGet(cacheKey);
  if (cached) {
    logger.info(`[YouTubeService] Cache hit (${cached.length} videos) for: "${trimmed}"`);
    return { videos: cached };
  }

  // Tier 1: yt-dlp (skipped while the circuit breaker is open)
  if (Date.now() < ytDlpSkipUntil) {
    logger.debug('[YouTubeService] yt-dlp in cooldown — using youtube-sr directly');
  } else {
    try {
      const videos = await searchWithYtDlp(trimmed, maxResults);
      if (videos.length > 0) {
        logger.info(`[YouTubeService] yt-dlp found ${videos.length} videos for: "${trimmed}"`);
        cacheSet(cacheKey, videos);
        return { videos };
      }
      logger.warn(`[YouTubeService] yt-dlp returned no videos for: "${trimmed}"`);
    } catch (err: any) {
      // ENOENT = yt-dlp not installed on this host; anything else is a
      // timeout/parse/scrape failure. Either way, open the circuit and let
      // the fallback tier take over.
      ytDlpSkipUntil = Date.now() + YT_DLP_COOLDOWN_MS;
      logger.warn(
        `[YouTubeService] yt-dlp failed (${err?.code ?? err?.message ?? 'unknown'}), ` +
        `falling back to youtube-sr for the next ${YT_DLP_COOLDOWN_MS / 60000} minutes`
      );
    }
  }

  // Tier 2: youtube-sr
  try {
    const videos = await searchWithYoutubeSr(trimmed, maxResults);
    if (videos.length > 0) {
      logger.info(`[YouTubeService] youtube-sr found ${videos.length} videos for: "${trimmed}"`);
      cacheSet(cacheKey, videos);
      return { videos };
    }
    logger.warn(`[YouTubeService] youtube-sr returned no videos for: "${trimmed}"`);
  } catch (err: any) {
    logger.error(`[YouTubeService] youtube-sr failed: ${err?.message ?? err}`);
  }

  return { videos: [], error: 'All YouTube search backends failed' };
}

/**
 * Search for educational videos for a specific course subtopic.
 * Generates an optimized search query based on the subtopic title and course context.
 *
 * @param {string} subtopicTitle - Title of the subtopic
 * @param {string} courseTitle - Title of the course for context
 * @param {string} educationLevel - Education level (e.g., "high school", "college")
 * @returns {Promise<YouTubeSearchResult>}
 */
export async function searchVideosForSubtopic(
  subtopicTitle: string,
  courseTitle: string,
  educationLevel?: string,
  excludeVideoIds: string[] = []
): Promise<YouTubeSearchResult> {
  // Build an optimized search query. The subtopic title is the specific
  // intent — generic course titles like "math" add noise and push YouTube
  // toward one broad intro video for every subtopic, so they're dropped.
  const educationLevelSuffix = educationLevel ? ` ${educationLevel}` : '';
  const meaningfulCourseTitle =
    courseTitle && courseTitle.trim().length >= 8 ? courseTitle.trim() : '';
  const query = [
    subtopicTitle,
    meaningfulCourseTitle,
    `${educationLevelSuffix} explained tutorial`.trim(),
  ]
    .filter(Boolean)
    .join(' ');

  const result = await searchYouTubeVideos(query, 5);

  // Per-course diversity: when the top result was already assigned to a
  // sibling subtopic, prefer the best fresh video. One video CAN still be
  // legitimately best for two subtopics — but not as the DEFAULT outcome.
  const excluded = new Set(excludeVideoIds.filter(Boolean));
  if (excluded.size === 0) return { videos: result.videos.slice(0, 3) };

  const fresh = result.videos.filter((v) => !excluded.has(v.videoId));
  const pool = fresh.length > 0 ? fresh : result.videos;
  return { videos: pool.slice(0, 3), error: result.error };
}

/**
 * Get the YouTube embed URL for a video ID.
 *
 * @param {string} videoId - YouTube video ID
 * @returns {string} Embed URL
 */
export function getYouTubeEmbedUrl(videoId: string): string {
  return `https://www.youtube.com/embed/${videoId}`;
}

/**
 * Validate a YouTube video ID.
 *
 * @param {string} videoId - YouTube video ID to validate
 * @returns {boolean} True if valid, false otherwise
 */
export function isValidYouTubeVideoId(videoId: string): boolean {
  // YouTube video IDs are typically 11 characters
  const youtubeIdRegex = /^[a-zA-Z0-9_-]{11}$/;
  return youtubeIdRegex.test(videoId);
}

export default {
  searchYouTubeVideos,
  searchVideosForSubtopic,
  getYouTubeEmbedUrl,
  isValidYouTubeVideoId,
};
