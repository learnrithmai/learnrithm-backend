import { describe, expect, it } from 'vitest';
import prisma from '@/config/db/prisma';

describe('Foundation schema smoke', () => {
  it('exposes the new Prisma model delegates', () => {
    expect(prisma.concept).toBeDefined();
    expect(prisma.learningEvidence).toBeDefined();
    expect(prisma.conceptMastery).toBeDefined();
    expect(prisma.assignmentQuestion).toBeDefined();
    expect(typeof prisma.concept.upsert).toBe('function');
    expect(typeof prisma.learningEvidence.upsert).toBe('function');
  });
});
