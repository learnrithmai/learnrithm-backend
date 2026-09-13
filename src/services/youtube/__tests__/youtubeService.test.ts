/**
 * Tests for the quota-free YouTube search chain:
 *   cache → yt-dlp → youtube-sr → error result
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const execFileMock = vi.fn();
const srSearchMock = vi.fn();

vi.mock('child_process', () => ({
  execFile: (...args: unknown[]) => {
    // Node's promisify appends the callback as the final argument.
    const cb = args[args.length - 1] as (err: Error | null, res?: { stdout: string }) => void;
    try {
      const result = execFileMock(...args.slice(0, -1));
      cb(null, result);
    } catch (err) {
      cb(err as Error);
    }
  },
}));

vi.mock('youtube-sr', () => ({
  YouTube: {
    search: (...args: unknown[]) => srSearchMock(...args),
  },
}));

// The service keeps a module-level cache — re-import it fresh per test so
// cache hits from a previous case can't leak into the next one.
async function freshService() {
  vi.resetModules();
  return import('../youtubeService.js');
}

const YTDLP_SINGLE_JSON = JSON.stringify({
  entries: [
    {
      id: 'dQw4w9WgXcQ',
      title: 'Derivatives explained',
      description: 'Calculus basics',
      channel: 'Excellence Academy',
      thumbnails: [{ url: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg' }],
    },
    { id: 'short', title: 'invalid id gets filtered' }, // not 11 chars
    { id: 'abcdefghijk', title: 'No channel field', uploader_id: '@somechannel' },
  ],
});

beforeEach(() => {
  execFileMock.mockReset();
  srSearchMock.mockReset();
});

describe('searchYouTubeVideos', () => {
  it('uses yt-dlp first and maps fields correctly', async () => {
    execFileMock.mockReturnValue({ stdout: YTDLP_SINGLE_JSON });
    const { searchYouTubeVideos } = await freshService();

    const { videos, error } = await searchYouTubeVideos('derivatives tutorial', 3);

    expect(error).toBeUndefined();
    expect(execFileMock).toHaveBeenCalledTimes(1);
    expect(srSearchMock).not.toHaveBeenCalled();
    // Invalid 10-char id filtered out
    expect(videos).toHaveLength(2);
    expect(videos[0]).toEqual({
      videoId: 'dQw4w9WgXcQ',
      title: 'Derivatives explained',
      description: 'Calculus basics',
      thumbnail: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
      channelTitle: 'Excellence Academy',
    });
    // Missing channel falls back to uploader_id; missing thumbnail synthesized
    expect(videos[1].channelTitle).toBe('@somechannel');
    expect(videos[1].thumbnail).toBe('https://i.ytimg.com/vi/abcdefghijk/default.jpg');
  });

  it('searches ytsearch{N}:query with flat-playlist flags', async () => {
    execFileMock.mockReturnValue({ stdout: YTDLP_SINGLE_JSON });
    const { searchYouTubeVideos } = await freshService();

    await searchYouTubeVideos('photosynthesis', 5);

    const [cmd, args] = execFileMock.mock.calls[0];
    expect(cmd).toBe('yt-dlp');
    expect(args).toContain('ytsearch5:photosynthesis');
    expect(args).toContain('--flat-playlist');
    expect(args).toContain('--dump-single-json');
  });

  it('serves repeat queries from cache without re-invoking yt-dlp', async () => {
    execFileMock.mockReturnValue({ stdout: YTDLP_SINGLE_JSON });
    const { searchYouTubeVideos } = await freshService();

    const first = await searchYouTubeVideos('repeat me', 3);
    const second = await searchYouTubeVideos('repeat me', 3);

    expect(execFileMock).toHaveBeenCalledTimes(1);
    expect(second.videos).toEqual(first.videos);
  });

  it('falls back to youtube-sr when yt-dlp is not installed (ENOENT)', async () => {
    const err = new Error('spawn yt-dlp ENOENT') as Error & { code: string };
    err.code = 'ENOENT';
    execFileMock.mockImplementation(() => {
      throw err;
    });
    srSearchMock.mockResolvedValue([
      {
        id: 'LkcbabVODx4',
        title: 'Differentiation | Derivatives',
        description: null,
        channel: { name: 'Excellence Academy' },
        thumbnail: { url: 'https://i.ytimg.com/vi/LkcbabVODx4/hqdefault.jpg' },
      },
    ]);
    const { searchYouTubeVideos } = await freshService();

    const { videos, error } = await searchYouTubeVideos('derivatives', 3);

    expect(error).toBeUndefined();
    expect(srSearchMock).toHaveBeenCalledTimes(1);
    expect(videos[0]).toEqual({
      videoId: 'LkcbabVODx4',
      title: 'Differentiation | Derivatives',
      description: '', // null description coerced to empty string
      thumbnail: 'https://i.ytimg.com/vi/LkcbabVODx4/hqdefault.jpg',
      channelTitle: 'Excellence Academy',
    });
  });

  it('opens the circuit after a yt-dlp failure so later searches skip straight to youtube-sr', async () => {
    const err = new Error('spawn yt-dlp ENOENT') as Error & { code: string };
    err.code = 'ENOENT';
    execFileMock.mockImplementation(() => {
      throw err;
    });
    srSearchMock.mockResolvedValue([
      { id: 'abcdefghijk', title: 'video', channel: { name: 'ch' }, thumbnail: {} },
    ]);
    const { searchYouTubeVideos } = await freshService();

    await searchYouTubeVideos('first query', 3); // fails yt-dlp, opens circuit
    await searchYouTubeVideos('second query', 3); // different cache key

    // Only ONE yt-dlp attempt across both searches — the circuit stayed open.
    expect(execFileMock).toHaveBeenCalledTimes(1);
    expect(srSearchMock).toHaveBeenCalledTimes(2);
  });

  it('closes the circuit after the cooldown window expires', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-13T12:00:00Z'));
    try {
      const err = new Error('timeout') as Error & { code: string };
      err.code = 'ETIMEDOUT';
      execFileMock.mockImplementation(() => {
        throw err;
      });
      srSearchMock.mockResolvedValue([{ id: 'abcdefghijk', title: 'video' }]);
      const { searchYouTubeVideos } = await freshService();

      await searchYouTubeVideos('query a', 3); // trips the breaker
      execFileMock.mockClear();

      vi.setSystemTime(new Date('2026-09-13T12:05:00Z')); // still cooling down
      await searchYouTubeVideos('query b', 3);
      expect(execFileMock).not.toHaveBeenCalled();

      vi.setSystemTime(new Date('2026-09-13T12:11:00Z')); // cooldown elapsed
      await searchYouTubeVideos('query c', 3);
      expect(execFileMock).toHaveBeenCalledTimes(1); // retried yt-dlp
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns an error result when every backend fails', async () => {
    execFileMock.mockImplementation(() => {
      throw new Error('timeout');
    });
    srSearchMock.mockRejectedValue(new Error('scraper broke'));
    const { searchYouTubeVideos } = await freshService();

    const { videos, error } = await searchYouTubeVideos('anything', 3);

    expect(videos).toEqual([]);
    expect(error).toBe('All YouTube search backends failed');
  });

  it('rejects empty queries without invoking any backend', async () => {
    const { searchYouTubeVideos } = await freshService();

    const { videos, error } = await searchYouTubeVideos('   ', 3);

    expect(videos).toEqual([]);
    expect(error).toBe('Empty search query');
    expect(execFileMock).not.toHaveBeenCalled();
    expect(srSearchMock).not.toHaveBeenCalled();
  });
});
