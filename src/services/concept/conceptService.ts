/**
 * Concept registry service (Foundation §4.1). Concepts are shared educational
 * entities keyed by (subject, slug). slug is derived from `title` (default = topic).
 */
import prisma from '@/config/db/prisma';
import openAIService from '@/services/openai/openaiService';

export function slugify(title: string): string {
  return String(title ?? '')
    .trim()
    .toLowerCase()
    .replace(/['']/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export interface ResolveConceptInput {
  subject: string;
  topic: string;
  title?: string;
  parentId?: string;
  source?: string;
}

export async function resolveOrCreateConcept(input: ResolveConceptInput) {
  const subject = input.subject.trim();
  const title = (input.title ?? input.topic).trim();
  const slug = slugify(title);
  return prisma.concept.upsert({
    where: { subject_slug: { subject, slug } },
    update: { topic: input.topic.trim(), title },
    create: {
      subject, topic: input.topic.trim(), slug, title,
      parentId: input.parentId, source: input.source ?? 'manual',
    },
  });
}

interface TaggedConcept { subject: string; topic: string; title?: string }

/** AI concept extraction. NON-THROWING: returns [] on any failure. */
export async function tagConcepts(text: string): Promise<TaggedConcept[]> {
  try {
    const result = await openAIService.chatCompletion(
      [
        { role: 'system', content: 'You extract educational concepts. Return ONLY JSON: {"concepts":[{"subject":string,"topic":string,"title":string}]}. 1-5 concepts. No prose.' },
        { role: 'user', content: `Extract concepts from: ${text.slice(0, 4000)}` },
      ],
      { feature: "concept", responseFormat: 'json', maxTokens: 800, temperature: 0.2 }
    );
    const parsed = JSON.parse(result.content) as { concepts?: TaggedConcept[] };
    const list = Array.isArray(parsed.concepts) ? parsed.concepts : [];
    const seen = new Set<string>();
    const out: TaggedConcept[] = [];
    for (const c of list) {
      if (!c?.subject || !c?.topic) continue;
      const key = `${c.subject}::${slugify(c.title ?? c.topic)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(c);
    }
    return out;
  } catch (err) {
    console.warn('[conceptService.tagConcepts] failed (swallowed)', { err });
    return [];
  }
}
