export interface EvidenceLike {
  correct?: boolean | null;
  score?: number | null;
  weight?: number;
  difficulty?: string | null;
  observedAt?: Date;
}
export interface ConceptMasterySnapshot {
  mastery: number; confidence: number; attempts: number; correct: number; incorrect: number;
  recentAccuracy: number; trend: 'improving' | 'stable' | 'declining';
  lastPracticed?: Date; lastPassed?: Date; lastFailed?: Date;
  components: Record<string, number>;
}
export interface MasteryEstimator { estimate(evidence: EvidenceLike[]): ConceptMasterySnapshot; }
