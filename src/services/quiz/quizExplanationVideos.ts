/**
 * quizExplanationVideos — attach a YouTube explanation video to each
 * generated quiz question.
 *
 * Product behavior: when a learner FAILS a question, the app plays a short
 * educational video under it (the client gates display on wrong answers;
 * videos are attached to every question at generation time so the client
 * always has one ready).
 *
 * Search: one YouTube Data API query per question, built from the quiz
 * topic + the question text. Results are cached per query (in-module Map —
 * identical questions across users in the same process are free) and the
 * per-question work is pool-limited (3 concurrent searches) so a 25-question
 * comprehensive quiz doesn't fire 25 simultaneous requests.
 *
 * Fault-tolerance: no API key, quota errors, search failures, or a blown
 * time budget all degrade to "no video on that question" — quiz generation
 * NEVER fails or slows down materially because of this.
 */
import { searchYouTubeVideos } from '@/services/youtube/youtubeService';
import logger from '@/utils/chalkLogger';

export interface VideoBackedQuestion {
  question: string;
  explanationVideo?: string;
}

interface AttachOptions {
  /** Quiz topic / course title for search context. */
  topic?: string;
  /** e.g. "high school" — appended to the search query. */
  educationLevel?: string;
  /** Max concurrent YouTube searches (default 3). */
  concurrency?: number;
  /** Overall soft budget in ms before remaining questions are skipped. */
  budgetMs?: number;
}

// query → videoId (or null = "searched, nothing good") — process-lifetime cache.
const queryCache = new Map<string, string | null>();
const CACHE_MAX = 300;

function cacheSet(query: string, videoId: string | null): void {
  if (queryCache.size >= CACHE_MAX) {
    // Drop the oldest entries (Map preserves insertion order).
    const drop = queryCache.size - CACHE_MAX + 1;
    let i = 0;
    for (const key of queryCache.keys()) {
      queryCache.delete(key);
      if (++i >= drop) break;
    }
  }
  queryCache.set(query, videoId);
}

/** Build the search query: question intent first, topic/level for context. */
function buildQuery(q: VideoBackedQuestion, opts: AttachOptions): string {
  const questionCore = (q.question || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const parts = [
    questionCore,
    opts.topic && opts.topic.length >= 4 ? opts.topic : '',
    opts.educationLevel || '',
    'explained',
  ].filter(Boolean);
  return parts.join(' ');
}

async function findVideoId(query: string): Promise<string | null> {
  if (queryCache.has(query)) return queryCache.get(query) ?? null;
  const result = await searchYouTubeVideos(query, 1);
  const videoId = result.videos[0]?.videoId ?? null;
  cacheSet(query, videoId);
  return videoId;
}

/**
 * Best-effort: returns the SAME array (mutated in place with
 * `explanationVideo` where a video was found). Never throws.
 */
export async function attachExplanationVideos<Q extends VideoBackedQuestion>(
  questions: Q[],
  opts: AttachOptions = {},
): Promise<Q[]> {
  if (!Array.isArray(questions) || questions.length === 0) return questions;

  const concurrency = Math.max(1, opts.concurrency ?? 3);
  // Budget scales with question count (a 25-question comprehensive quiz with
  // slow searches needs more room than a 5-question topic quiz), capped so a
  // pathological search can never stall quiz generation for long.
  const budgetMs = opts.budgetMs ?? Math.min(30_000, 6_000 + questions.length * 600);
  const deadline = Date.now() + budgetMs;
  let cursor = 0;

  const worker = async (): Promise<void> => {
    while (cursor < questions.length) {
      if (Date.now() > deadline) return; // budget blown → leave the rest bare
      const q = questions[cursor++];
      try {
        const videoId = await findVideoId(buildQuery(q, opts));
        if (videoId) q.explanationVideo = videoId;
      } catch {
        /* best-effort — question stays video-less */
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(concurrency, questions.length) }, () => worker())
  );

  // Observability: every failure mode (missing key, quota, blown budget) is
  // silently degradable by design — make "no videos at all" visible in logs
  // so it's diagnosable instead of mysterious.
  const attached = questions.reduce((n, q) => n + (q.explanationVideo ? 1 : 0), 0);
  if (attached === 0) {
    logger.warn(
      `[quizExplanationVideos] 0/${questions.length} videos attached — check YOUTUBE_API_KEY / quota / budget`
    );
  } else if (attached < questions.length) {
    logger.info(`[quizExplanationVideos] attached ${attached}/${questions.length} videos`);
  }
  return questions;
}
