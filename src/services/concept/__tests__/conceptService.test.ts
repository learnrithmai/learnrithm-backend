import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/config/db/prisma', () => {
  const mock = { concept: { upsert: vi.fn(), findUnique: vi.fn(), findMany: vi.fn() } };
  return { default: mock };
});
vi.mock('@/services/openai/openaiService', () => ({ default: { chatCompletion: vi.fn() } }));

import prisma from '@/config/db/prisma';
import openAIService from '@/services/openai/openaiService';
import { resolveOrCreateConcept, slugify, tagConcepts } from '@/services/concept/conceptService';

const mp = prisma as unknown as {
  concept: { upsert: ReturnType<typeof vi.fn>; findMany: ReturnType<typeof vi.fn> };
};
const mockAI = openAIService as unknown as { chatCompletion: ReturnType<typeof vi.fn> };

beforeEach(() => vi.clearAllMocks());

describe('slugify', () => {
  it('normalizes titles to kebab-case', () => {
    expect(slugify('Normal Distribution')).toBe('normal-distribution');
    expect(slugify("  Bayes' Theorem! ")).toBe('bayes-theorem');
  });
});

describe('resolveOrCreateConcept', () => {
  it('upserts by (subject, slug)', async () => {
    mp.concept.upsert.mockResolvedValue({ id: 'c1', subject: 'Math', topic: 'Probability', slug: 'probability', title: 'Probability' });
    const c = await resolveOrCreateConcept({ subject: 'Math', topic: 'Probability' });
    expect(c.id).toBe('c1');
    expect(mp.concept.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { subject_slug: { subject: 'Math', slug: 'probability' } },
    }));
  });
  it('derives slug from title (not topic) when title is given', async () => {
    mp.concept.upsert.mockImplementation(({ create }: any) => Promise.resolve({ id: 'c2', ...create }));
    await resolveOrCreateConcept({ subject: 'Math', topic: 'Probability', title: 'Normal Distribution' });
    const create = mp.concept.upsert.mock.calls[0][0].create;
    expect(create.slug).toBe('normal-distribution');
    expect(create.topic).toBe('Probability');
    expect(create.title).toBe('Normal Distribution');
  });
});

describe('tagConcepts', () => {
  it('parses AI JSON, resolves each concept, dedupes', async () => {
    mockAI.chatCompletion.mockResolvedValue({
      content: JSON.stringify({ concepts: [
        { subject: 'Math', topic: 'Probability', title: 'Probability' },
        { subject: 'Math', topic: 'Probability', title: 'Probability' },
        { subject: 'Math', topic: 'Probability Distributions', title: 'Normal Distribution' },
      ]}),
      model: 'gpt-4o-mini',
    });
    mp.concept.upsert.mockImplementation(({ create }: any) => Promise.resolve({ id: 'c-' + create.slug, ...create }));
    const concepts = await tagConcepts('Summarize the normal distribution in probability.');
    expect(concepts).toHaveLength(2);
    expect(mockAI.chatCompletion).toHaveBeenCalledTimes(1);
  });
  it('returns [] when the AI call fails (non-throwing)', async () => {
    mockAI.chatCompletion.mockRejectedValue(new Error('openai down'));
    await expect(tagConcepts('anything')).resolves.toEqual([]);
  });
});
