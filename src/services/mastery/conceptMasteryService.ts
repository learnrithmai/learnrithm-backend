/**
 * ConceptMastery read/apply/recompute (Foundation §4.4). applyEvidence is the
 * incremental path (recomputes from last RECENT_WINDOW rows + the new one);
 * recomputeMastery is full reconciliation (nightly job / debug endpoint). Both
 * swallow-safe (return null on failure).
 */
import prisma from '@/config/db/prisma';
import { MASTERY_CONFIG as C } from '@/services/mastery/masteryConfig';
import { estimateMastery } from '@/services/mastery/masteryEstimator';
import type { EvidenceLike } from '@/services/mastery/masteryTypes';

const EVIDENCE_SELECT = { select: { correct: true, score: true, weight: true, difficulty: true, observedAt: true } } as const;

export async function getMastery(userId: string, conceptId: string) {
  try { return prisma.conceptMastery.findUnique({ where: { userId_conceptId: { userId, conceptId } } }); }
  catch (err) { console.warn('[conceptMastery.getMastery] failed', { userId, conceptId, err }); return null; }
}

export async function getWeakConcepts(userId: string, opts: { limit?: number; subject?: string } = {}) {
  try {
    return prisma.conceptMastery.findMany({
      where: { userId, mastery: { lt: C.WEAKNESS_THRESHOLD }, ...(opts.subject ? { subject: opts.subject } : {}) },
      orderBy: { mastery: 'asc' }, take: Math.min(opts.limit ?? 10, 50),
    });
  } catch (err) { console.warn('[conceptMastery.getWeakConcepts] failed', { userId, err }); return []; }
}

export async function applyEvidence(args: { userId: string; conceptId: string }) {
  try {
    const recent = (await prisma.learningEvidence.findMany({
      where: { userId: args.userId, conceptId: args.conceptId },
      orderBy: { observedAt: 'desc' }, take: C.RECENT_WINDOW, ...EVIDENCE_SELECT,
    })) ?? [];
    if (recent.length === 0) return null;
    const snap = estimateMastery(recent);
    const concept = await prisma.concept.findUnique({ where: { id: args.conceptId }, select: { subject: true, topic: true } });
    return upsertMastery(args.userId, args.conceptId, concept?.subject ?? 'Unknown', concept?.topic ?? 'Unknown', snap);
  } catch (err) { console.warn('[conceptMastery.applyEvidence] failed (swallowed)', { args, err }); return null; }
}

export async function recomputeMastery(userId: string, conceptId: string) {
  try {
    const evidence = await prisma.learningEvidence.findMany({ where: { userId, conceptId }, orderBy: { observedAt: 'asc' }, ...EVIDENCE_SELECT });
    if (evidence.length === 0) return null;
    const snap = estimateMastery(evidence as EvidenceLike[]);
    const concept = await prisma.concept.findUnique({ where: { id: conceptId }, select: { subject: true, topic: true } });
    return upsertMastery(userId, conceptId, concept?.subject ?? 'Unknown', concept?.topic ?? 'Unknown', snap);
  } catch (err) { console.warn('[conceptMastery.recomputeMastery] failed', { userId, conceptId, err }); return null; }
}

function upsertMastery(userId: string, conceptId: string, subject: string, topic: string, snap: any) {
  const data = {
    mastery: snap.mastery, confidence: snap.confidence, attempts: snap.attempts,
    correct: snap.correct, incorrect: snap.incorrect, recentAccuracy: snap.recentAccuracy,
    trend: snap.trend, lastPracticed: snap.lastPracticed, lastPassed: snap.lastPassed, lastFailed: snap.lastFailed,
    components: snap.components as never, subject, topic,
  };
  return prisma.conceptMastery.upsert({
    where: { userId_conceptId: { userId, conceptId } },
    update: data,
    create: { userId, conceptId, ...data },
  });
}
