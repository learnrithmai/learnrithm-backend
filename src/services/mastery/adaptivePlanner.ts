/**
 * Professor Jerry adaptive planner (sub-project 5). Reads the learner's verified
 * ConceptMastery and picks the next concept to study + a reason/difficulty, per
 * ADAPTIVE_CONFIG. Evidence-grounded: only facts that exist in ConceptMastery.
 */
import prisma from '@/config/db/prisma';
import { getWeakConcepts } from '@/services/mastery/conceptMasteryService';
import { ADAPTIVE_CONFIG as C } from '@/services/mastery/adaptiveConfig';
import type { AdaptivePlan, AdaptiveReason, AssignmentType, Difficulty } from '@/services/mastery/adaptiveTypes';

interface MasteryRow {
  id: string; conceptId: string; subject: string; topic: string;
  mastery: number; attempts: number; correct: number; incorrect: number; recentAccuracy: number | null;
}

function summarize(m: MasteryRow): string {
  return `${m.subject} → ${m.topic}: mastery ${(Number(m.mastery) * 100).toFixed(0)}%, ${m.attempts} attempts (${m.correct} correct / ${m.incorrect} wrong), recent ${((Number(m.recentAccuracy ?? 0)) * 100).toFixed(0)}%.`;
}

export async function selectPlan(userId: string): Promise<AdaptivePlan | null> {
  // 1. Weakest concepts with enough attempts to be trustworthy.
  const weak = (await getWeakConcepts(userId, { limit: 10 }))
    .filter((m: any) => Number(m.attempts) >= C.MIN_ATTEMPTS_FOR_WEAKNESS) as MasteryRow[];

  let m: MasteryRow;
  let reason: AdaptiveReason;
  let type: AssignmentType;
  let difficulty: Difficulty;
  let evidenceSummary: string;

  if (weak.length > 0) {
    m = weak[0]; // getWeakConcepts returns ascending mastery → weakest first
    const band = C.REASON_BY_MASTERY.find((b) => Number(m.mastery) < b.max) ?? C.REASON_BY_MASTERY[0];
    reason = band.reason as AdaptiveReason;
    type = band.type as AssignmentType;
    difficulty = band.difficulty as Difficulty;
    evidenceSummary = summarize(m);
  } else {
    // Fallback: most-recent concept, diagnostic.
    const recent = (await prisma.conceptMastery.findMany({
      where: { userId }, orderBy: { updatedAt: 'desc' }, take: 1,
    })) as MasteryRow[];
    if (recent.length === 0) return null;
    m = recent[0];
    reason = 'DIAGNOSTIC';
    type = 'concept_check';
    difficulty = 'standard';
    evidenceSummary = `${m.subject} → ${m.topic}: limited history (${m.attempts} attempts). Diagnostic check.`;
  }

  return {
    userId,
    conceptId: m.conceptId,
    subject: m.subject,
    topic: m.topic,
    reason,
    assignmentType: type,
    difficulty,
    strategy: `${String(reason).toLowerCase()}-${type}`,
    sourceType: 'mastery',
    sourceIds: [m.id],
    evidenceSummary,
    promptVersion: C.PROMPT_VERSION,
  };
}
