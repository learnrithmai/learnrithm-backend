/**
 * A short YouTube video to go with an answer: one per question (shown when a
 * student gets it wrong), one per course lesson, one for a snapped question.
 *
 * It uses the same search the Learnrithm apps use (`youtubeService`: yt-dlp,
 * then a scraper, cached; no API key and no daily quota). A video is a
 * bonus, never a requirement: no result, a slow search or a failure all end
 * as `video: null`, and nothing here can fail or noticeably slow the call it
 * is attached to. Searching costs no credits.
 *
 * Ideas repeat across questions, so the search is per idea ("concept"), not
 * per question: six questions on three ideas are three searches.
 *
 * DEVELOPER_API_VIDEOS=false turns it off for the whole service; a request
 * can also send `videos: false`.
 */
import { searchYouTubeVideos } from '@/services/youtube/youtubeService';
import logger from '@/utils/chalkLogger';

export interface VideoRef {
  id: string;
  title: string;
  channel: string;
  url: string;
  embed_url: string;
  thumbnail: string;
}

type Found = { videoId: string; title?: string; channelTitle?: string; thumbnail?: string };
type Searcher = (query: string) => Promise<Found | null>;

const defaultSearcher: Searcher = async (query) => (await searchYouTubeVideos(query, 1)).videos[0] ?? null;
let searcher: Searcher = defaultSearcher;

// Ideas come back again and again (the same syllabus, many students): remember what was found, including "nothing".
const cache = new Map<string, VideoRef | null>();
const CACHE_MAX = 2000;

export function videosEnabled(): boolean {
  return process.env.DEVELOPER_API_VIDEOS !== 'false';
}

export function videoRef(found: Found): VideoRef | null {
  // An id is 11 characters from a fixed alphabet. Anything else does not go into a URL.
  if (!/^[A-Za-z0-9_-]{11}$/.test(found.videoId ?? '')) return null;
  return {
    id: found.videoId,
    title: String(found.title ?? '').slice(0, 200),
    channel: String(found.channelTitle ?? '').slice(0, 120),
    url: `https://www.youtube.com/watch?v=${found.videoId}`,
    // The privacy-friendlier player: no cookies until the student presses play.
    embed_url: `https://www.youtube-nocookie.com/embed/${found.videoId}`,
    thumbnail: `https://i.ytimg.com/vi/${found.videoId}/hqdefault.jpg`,
  };
}

export function videoQuery(concept: string, context?: { topic?: string | null; level?: string | null }): string {
  const clean = (value: string | null | undefined, max: number) => String(value ?? '').replace(/[^\p{L}\p{N}\s:,'()+\-=/%.]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
  const idea = clean(concept, 90);
  const topic = clean(context?.topic, 60);
  return [idea, topic && !idea.toLowerCase().includes(topic.toLowerCase()) ? topic : '', clean(context?.level, 20), 'explained'].filter(Boolean).join(' ');
}

async function lookUp(query: string, deadline: number): Promise<VideoRef | null> {
  const key = query.toLowerCase();
  if (cache.has(key)) return cache.get(key) ?? null;
  const left = deadline - Date.now();
  if (left <= 0) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const found = await Promise.race([searcher(query), new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), left)))]);
    // Out of time is not "nothing exists": only a real answer is remembered.
    if (Date.now() >= deadline && !found) return null;
    const ref = found ? videoRef(found) : null;
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
    cache.set(key, ref);
    return ref;
  } catch (error) {
    logger.warn(`[DeveloperApi] video search failed: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Finds a video for each idea, a few searches at a time, within a time budget. Ideas it did not get to (or that
 * have no good video) are simply missing from the result.
 */
export async function videosFor(concepts: string[], context: { topic?: string | null; level?: string | null } = {}, budgetMs = 6000): Promise<Map<string, VideoRef>> {
  const out = new Map<string, VideoRef>();
  if (!videosEnabled()) return out;
  const unique = [...new Set(concepts.map((c) => c.trim()).filter(Boolean))].slice(0, 12);
  const deadline = Date.now() + budgetMs;
  let next = 0;
  const worker = async () => {
    while (next < unique.length && Date.now() < deadline) {
      const concept = unique[next++];
      const ref = await lookUp(videoQuery(concept, context), deadline);
      if (ref) out.set(concept, ref);
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, unique.length) }, worker));
  return out;
}

/** One video for one idea. */
export async function videoFor(concept: string | null | undefined, context: { topic?: string | null; level?: string | null } = {}, budgetMs = 4000): Promise<VideoRef | null> {
  if (!concept?.trim()) return null;
  return (await videosFor([concept], context, budgetMs)).get(concept.trim()) ?? null;
}

/** Test hooks. */
export function setVideoSearcher(next: Searcher | null): void {
  searcher = next ?? defaultSearcher;
  cache.clear();
}
