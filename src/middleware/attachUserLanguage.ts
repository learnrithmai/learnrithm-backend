/**
 * attachUserLanguage — fill `req.body.language` from the user's stored
 * profile language.
 *
 * BUG A1: the Settings "language" preference has always been persisted to
 * `user.language` (POST /user/update-language), but nothing ever fed it into
 * AI generation — so selecting French changed nothing. openaiService's prompt
 * constants already interpolate `Language: ${language || "English"}` for
 * topics / subtopic content / quizzes; they just never received the stored
 * value. This middleware supplies that default at the route layer so every
 * platform (web proxies and the mobile app both hit these routes) honors the
 * stored preference.
 *
 * Rules:
 *  - An explicit client-provided `language` always wins.
 *  - Missing/empty body language is filled from the profile (5-min TTL cache
 *    so we don't add a DB read to every AI request).
 *  - English (or unset) stores as "no override" — nothing injected.
 *  - 2-letter codes are normalized to English names so prompts read
 *    "respond in French", not "respond in fr".
 *  - Never blocks the request: on any DB error the request proceeds as if
 *    the user had no stored language.
 */

import type { Request, Response, NextFunction, RequestHandler } from "express";
import prisma from "@/config/db/prisma";
import logger from "@/utils/chalkLogger";

/** Language-code → English display name (covers every value the web dropdown
 *  and the mobile switcher can store). */
const CODE_TO_NAME: Record<string, string> = {
  en: "English",
  fr: "French",
  es: "Spanish",
  de: "German",
  zh: "Chinese",
  ja: "Japanese",
  hi: "Hindi",
  ar: "Arabic",
  pt: "Portuguese",
  ru: "Russian",
};

/**
 * Normalize a stored language value into the display name prompts should use.
 * Returns undefined when there is nothing to inject (empty, English, or the
 * default state).
 */
export function normalizeStoredLanguage(
  raw: string | null | undefined,
): string | undefined {
  if (!raw) return undefined;
  const value = raw.trim();
  if (!value) return undefined;
  const lower = value.toLowerCase();
  if (lower === "english" || lower === "en") return undefined;
  return CODE_TO_NAME[lower] ?? value;
}

const CACHE_TTL_MS = 5 * 60 * 1000;
const languageCache = new Map<
  string,
  { value: string | undefined; at: number }
>();

/** Test helper: drop the per-user cache. */
export function __resetUserLanguageCacheForTests(): void {
  languageCache.clear();
}

async function getStoredLanguage(
  userId: string,
): Promise<string | undefined> {
  const hit = languageCache.get(userId);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;

  let value: string | undefined;
  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { language: true },
    });
    value = normalizeStoredLanguage(user?.language);
  } catch (error) {
    logger.warn(
      "attachUserLanguage",
      `Failed to read stored language for ${userId}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    value = undefined;
  }
  languageCache.set(userId, { value, at: Date.now() });
  return value;
}

/**
 * Express middleware: fills `req.body.language` from the stored profile
 * language when the client did not send one. Safe on any route; a no-op
 * without a JSON body.
 */
export const attachUserLanguage = (): RequestHandler => {
  return (req: Request, res: Response, next: NextFunction): void => {
    void (async () => {
      try {
        const body = req.body as Record<string, unknown> | undefined;
        const alreadySet =
          !!body &&
          typeof body === "object" &&
          body.language !== undefined &&
          body.language !== null &&
          body.language !== "";

        const userId = (req.user as { id?: string } | undefined)?.id;
        if (!alreadySet && userId) {
          const stored = await getStoredLanguage(userId);
          if (stored) {
            if (body && typeof body === "object") {
              body.language = stored;
            } else {
              req.body = { language: stored };
            }
          }
        }
      } catch (error) {
        // Absolute contract: never block the AI request on this.
        logger.warn(
          "attachUserLanguage",
          `Unexpected failure: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      } finally {
        next();
      }
    })();
  };
};
