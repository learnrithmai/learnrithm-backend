import { MASTERY_CONFIG as C } from '@/services/mastery/masteryConfig';
import type { ConceptMasterySnapshot, EvidenceLike, MasteryEstimator } from '@/services/mastery/masteryTypes';

const scoreOf = (e: EvidenceLike): number => e.score ?? (e.correct ? 1 : 0);
const ageDays = (d: Date): number => (Date.now() - d.getTime()) / 86_400_000;
function recencyDecay(ageDaysN: number): number { return Math.max(0.1, 1 - ageDaysN / C.DECAY_DAYS); }
function difficultyFactor(d?: string | null): number { return d ? (C.DIFFICULTY_FACTOR[d] ?? 1.0) : 1.0; }

function weightedAvg(evidence: EvidenceLike[]): number {
  if (evidence.length === 0) return 0;
  let num = 0, den = 0;
  for (const e of evidence) {
    const w = (e.weight ?? 1) * difficultyFactor(e.difficulty) * recencyDecay(ageDays(e.observedAt ?? new Date()));
    num += scoreOf(e) * w; den += w;
  }
  return den > 0 ? num / den : 0;
}
function trailingWeakCount(evidence: EvidenceLike[]): number {
  let n = 0;
  for (let i = evidence.length - 1; i >= 0; i--) { if (scoreOf(evidence[i]) < 0.5) n++; else break; }
  return n;
}

export const ruleBasedEstimator: MasteryEstimator = {
  estimate(input: EvidenceLike[]): ConceptMasterySnapshot {
    const evidence = [...input].sort((a, b) => (a.observedAt?.getTime() ?? 0) - (b.observedAt?.getTime() ?? 0));
    const attempts = evidence.length;
    if (attempts === 0) return { mastery: 0, confidence: 0, attempts: 0, correct: 0, incorrect: 0, recentAccuracy: 0, trend: 'stable', components: {} };
    const correct = evidence.filter((e) => scoreOf(e) >= 0.5).length;
    const incorrect = attempts - correct;
    const recentScore = weightedAvg(evidence.slice(-C.RECENT_WINDOW));
    const historicalScore = weightedAvg(evidence);
    const confidence = Math.min(1, attempts / C.CONFIDENCE_SATURATION_AT);
    const repeatedError = trailingWeakCount(evidence) >= C.REPEATED_ERROR_THRESHOLD ? C.REPEATED_ERROR_PENALTY : 0;
    const recencyFactor = recencyDecay(ageDays(evidence[attempts - 1].observedAt ?? new Date()));
    const recencyDampen = C.RECENCY_DAMPEN_LOW + C.RECENCY_DAMPEN_HIGH * recencyFactor;
    const raw = C.WEIGHTS.RECENT * recentScore + C.WEIGHTS.HISTORICAL * historicalScore;
    const mastery = Math.max(0, Math.min(1, (raw - repeatedError) * recencyDampen));
    let trend: ConceptMasterySnapshot['trend'] = 'stable';
    if (attempts >= C.MIN_ATTEMPTS_FOR_TREND) {
      const head = evidence.slice(0, Math.max(1, attempts - C.TREND_RECENT));
      const tail = evidence.slice(-C.TREND_RECENT);
      const delta = weightedAvg(tail) - weightedAvg(head);
      if (delta > 0.1) trend = 'improving'; else if (delta < -0.1) trend = 'declining';
    }
    return {
      mastery, confidence, attempts, correct, incorrect, recentAccuracy: recentScore, trend,
      lastPracticed: evidence[attempts - 1].observedAt,
      lastPassed: [...evidence].reverse().find((e) => scoreOf(e) >= 0.5)?.observedAt,
      lastFailed: [...evidence].reverse().find((e) => scoreOf(e) < 0.5)?.observedAt,
      components: { recentScore, historicalScore, confidence, repeatedError, recencyFactor },
    };
  },
};

export function estimateMastery(evidence: EvidenceLike[]): ConceptMasterySnapshot { return ruleBasedEstimator.estimate(evidence); }
