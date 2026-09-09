/**
 * YouTube Service
 *
 * Integrates with YouTube Data API v3 to search for educational videos
 * based on course topics and subtopics.
 */

import axios from 'axios';
import logger from '../../utils/chalkLogger';

// YouTube Data API v3 endpoint
const YOUTUBE_API_BASE_URL = 'https://www.googleapis.com/youtube/v3';

// Get YouTube API key from environment variables
const YOUTUBE_API_KEY = process.env.YOUTUBE_API_KEY;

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
  try {
    if (!YOUTUBE_API_KEY) {
      logger.warn('[YouTubeService] YouTube API key not configured');
      return {
        videos: [],
        error: 'YouTube API key not configured',
      };
    }

    logger.info(`[YouTubeService] Searching YouTube for: "${query}"`);

    const response = await axios.get(`${YOUTUBE_API_BASE_URL}/search`, {
      params: {
        part: 'snippet',
        q: query,
        type: 'video',
        maxResults: maxResults,
        order: 'relevance',
        videoEmbeddable: 'true',
        key: YOUTUBE_API_KEY,
      },
      timeout: 10000, // 10 second timeout
    });

    const videos: YouTubeVideo[] = response.data.items.map((item: any) => ({
      videoId: item.id.videoId,
      title: item.snippet.title,
      description: item.snippet.description,
      thumbnail: item.snippet.thumbnails.default?.url || '',
      channelTitle: item.snippet.channelTitle,
    }));

    logger.info(`[YouTubeService] Found ${videos.length} videos for query: "${query}"`);

    return { videos };
  } catch (error: any) {
    logger.error(`[YouTubeService] Error searching YouTube:`, error.message);
    
    if (error.response?.status === 403) {
      return {
        videos: [],
        error: 'YouTube API quota exceeded or invalid API key',
      };
    }
    
    return {
      videos: [],
      error: error.message || 'Failed to search YouTube',
    };
  }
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
