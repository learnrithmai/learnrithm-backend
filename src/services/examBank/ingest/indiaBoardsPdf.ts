/**
 * India-boards ingest helpers — fetch/extract plumbing shared by
 * indiaBoardsCbse.ts + indiaBoardsUpsc.ts (the CBSE + UPSC halves of
 * ingest/indiaBoards.ts).
 *
 * Reuses the JAMB keyed-PDF plumbing (fetchPdfCached / extractPdfText /
 * hasExoticGlyphs from ingest/jambPdf.ts): cache-first downloads under
 * .cache/exambank/ so reruns never re-fetch. Everything India-specific
 * (raw GitHub dataset JSON, cbseacademic.nic.in index pages, CSAT
 * chapter markdown) flows through fetchRawCached with the same
 * retry/cache discipline.
 */

import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import log from "@/utils/chalkLogger";
import { CACHE_DIR, extractPdfText, fetchPdfCached, hasExoticGlyphs } from "./jambPdf";

export { CACHE_DIR, extractPdfText, fetchPdfCached, hasExoticGlyphs };

const BROWSER_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
  Accept: "text/html,application/json,text/plain;q=0.9,*/*;q=0.8",
};

/**
 * Cache-first text fetch (HTML / JSON / markdown). Returns the raw body;
 * callers parse. `file` is the .cache/exambank/ basename — India files are
 * prefixed "indiaBoards-" so they never collide with the other ingesters.
 */
export async function fetchRawCached(
  url: string,
  file: string,
  headers: Record<string, string> = {}
): Promise<string> {
  await mkdir(CACHE_DIR, { recursive: true });
  const cachedPath = path.join(CACHE_DIR, file);
  try {
    const cached = await readFile(cachedPath, "utf8");
    if (cached.length > 0) return cached;
  } catch {
    // not cached
  }
  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetch(url, {
        headers: { ...BROWSER_HEADERS, ...headers },
        signal: AbortSignal.timeout(90_000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = await response.text();
      if (!body) throw new Error("empty body");
      await writeFile(cachedPath, body);
      return body;
    } catch (error) {
      lastError = error;
      if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
    }
  }
  throw new Error(`${url} failed after 3 attempts: ${(lastError as Error).message}`);
}

/** fetchRawCached + JSON.parse with a typed passthrough. */
export async function fetchJsonCached<T>(url: string, file: string): Promise<T> {
  return JSON.parse(await fetchRawCached(url, file)) as T;
}

/** Google-Drive mirror download (educationprovince mirrors of official PDFs). */
export async function fetchDrivePdfCached(driveFileId: string, file: string): Promise<Buffer> {
  return fetchPdfCached(
    `https://drive.usercontent.google.com/download?id=${driveFileId}&export=download&confirm=t`,
    file
  );
}

/**
 * Extract PDF text with one corrupt-cache repair round-trip: a truncated
 * download can still start with %PDF and only blow up inside the parser —
 * on that, the cached file is deleted and refetched once.
 */
export async function extractPdfTextRobust(url: string, file: string): Promise<string> {
  try {
    return await extractPdfText(await fetchPdfCached(url, file));
  } catch (firstError) {
    log.warn(
      "ExamBank ingest",
      `${file} unreadable (${(firstError as Error).message.slice(0, 60)}) — refetching once`
    );
    await unlink(path.join(CACHE_DIR, file)).catch(() => undefined);
    return extractPdfText(await fetchPdfCached(url, file));
  }
}
