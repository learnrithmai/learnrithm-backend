/**
 * Semantic concept↔subject relevance (AI-assisted, cached).
 *
 * String matching cannot bridge "Normal Distribution" → "Statistics" (no
 * shared stems) while correctly rejecting "How To Cook" → "Statistics". One
 * cheap LLM call per (concept, subject) pair resolves it; results are cached
 * in-memory for the process lifetime (concepts recur constantly, and the
 * same pair is asked on every course generation / remediation).
 *
 * Deterministic pre-filter first: anything string-matchable never hits the LLM.
 * Swallow-safe: on AI failure returns the deterministic fallback (false for
 * no-match cases the planner must handle gracefully).
 */
import openAIService from '@/services/openai/openaiService';
import { subjectsRelated } from './learnerContextService';
import logger from '@/utils/chalkLogger';

const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6h — relevance between a concept and a subject is stable
const cache = new Map<string, { relevant: boolean; at: number }>();

const stem = (t: string) => t.replace(/ies$/, 'y').replace(/s$/, '');
const stems = (text: string) =>
  text.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 3).map(stem);

/** Fast deterministic layer — no LLM needed when strings obviously relate. */
export function lexicallyRelated(conceptText: string, subject: string): boolean {
  if (subjectsRelated(conceptText, subject)) return true;
  const subjectStems = new Set(stems(subject));
  return stems(conceptText).some((s) => subjectStems.has(s));
}

/** Full relevance: deterministic fast-path, then cached AI semantic check. */
export async function conceptRelevantToSubject(
  conceptText: string,
  subject: string,
): Promise<boolean> {
  const a = conceptText.trim(), b = subject.trim();
  if (!a || !b) return false;
  if (lexicallyRelated(a, b)) return true;

  const key = `${a.toLowerCase()}::${b.toLowerCase()}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.relevant;

  let relevant = false;
  try {
    const result = await openAIService.chatCompletion(
      [
        {
          role: 'system',
          content:
            'You judge whether a learning concept belongs to a subject domain. Answer strictly YES or NO — one word, nothing else. YES only if the concept is genuinely taught within that subject.',
        },
        {
          role: 'user',
          content: `Concept: "${a}"\nSubject domain: "${b}"\nIs this concept part of this subject's domain?`,
        },
      ],
      { feature: "concept_relevance", maxTokens: 5, temperature: 0, timeoutMs: 15000, retries: 1 },
    );
    relevant = /^\s*yes\b/i.test(result?.content ?? '');
  } catch (err) {
    logger.warn('ConceptRelevance', `AI check failed (defaulting to no-match): ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
  cache.set(key, { relevant, at: Date.now() });
  return relevant;
}

/** Batch helper — checks many concepts against one subject with one AI call. */
export async function filterRelevantConcepts(
  concepts: Array<{ subject: string; topic: string }>,
  subject: string,
): Promise<Array<{ subject: string; topic: string }>> {
  const lexical: Array<{ subject: string; topic: string }> = [];
  const semantic: Array<{ subject: string; topic: string }> = [];
  for (const c of concepts) {
    (lexicallyRelated(`${c.subject} ${c.topic}`, subject) ? lexical : semantic).push(c);
  }
  if (semantic.length === 0) return lexical;

  const uncached = semantic.filter((c) => {
    const key = `${c.subject} ${c.topic}`.toLowerCase();
    return !cache.has(key);
  });
  if (uncached.length > 0) {
    try {
      const list = uncached.map((c) => `- ${c.subject} / ${c.topic}`).join('\n');
      const result = await openAIService.chatCompletion(
        [
          {
            role: 'system',
            content:
              'You judge whether learning concepts belong to a subject domain. Reply with ONLY a JSON array of indexes (0-based) for concepts that are genuinely taught within the subject. No prose.',
          },
          {
            role: 'user',
            content: `Subject domain: "${subject}"\nConcepts:\n${list}\n\nWhich indexes belong to this subject?`,
          },
        ],
        { feature: "concept_relevance", responseFormat: 'json', maxTokens: 200, temperature: 0, timeoutMs: 20000, retries: 1 },
      );
      const parsed = JSON.parse(result?.content ?? '[]');
      // Models may return a bare array [1] or an object {"indexes":[1]} / {"relevant":[1]}
      const idxs: number[] = Array.isArray(parsed)
        ? parsed.filter((n) => typeof n === 'number')
        : Array.isArray(parsed?.indexes)
          ? parsed.indexes.filter((n: unknown) => typeof n === 'number')
          : Array.isArray(parsed?.relevant)
            ? parsed.relevant.filter((n: unknown) => typeof n === 'number')
            : [];
      const now = Date.now();
      uncached.forEach((c, i) => cache.set(`${c.subject} ${c.topic}`.toLowerCase(), { relevant: idxs.includes(i), at: now }));
    } catch (err) {
      logger.warn('ConceptRelevance', `batch check failed (keeping deterministic results only): ${err instanceof Error ? err.message : String(err)}`);
      semantic.forEach((c) => cache.set(`${c.subject} ${c.topic}`.toLowerCase(), { relevant: false, at: Date.now() }));
    }
  }
  const semanticHits = semantic.filter((c) => cache.get(`${c.subject} ${c.topic}`.toLowerCase())?.relevant);
  return [...lexical, ...semanticHits];
}
