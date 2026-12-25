/**
 * The learning engine for partners' students.
 *
 * Every answer a student gives (to a Kito question, or to the partner's own
 * test pushed through /v1/evidence) is one row of evidence on a concept. From
 * those rows masteryModel.ts works out, per concept: whether the student has
 * learned it, how much they still remember today, and when to review it.
 *
 * Nothing here touches the app's own ConceptMastery / LearningEvidence
 * models: partner data lives in devapi_evidence and devapi_mastery, keyed by
 * partner + the partner's own student id.
 */
import crypto from 'node:crypto';
import { touchStreak } from './engagement';
import { DEV_LIMITS } from './config';
import { mergeWeakTopics } from './chat';
import { estimate as estimateMastery, type MasteryEstimate } from './masteryModel';
import { devStore, newId, type Evidence, type MasterySnapshot, type WeakTopic } from './store';

export const MASTERED = 0.8;
export const STRUGGLING = 0.5;
/** A concept counts as weak only once it has been tried at least this often. */
const WEAK_MIN_ATTEMPTS = 2;

/** Rows read per concept when rebuilding its snapshot. */
const ROWS_PER_CONCEPT = 60;

/** Stable key for a concept name, so "Photosynthesis" and " photosynthesis " are one concept. */
export function conceptKey(name: string): string {
  const base = name.trim().toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
  const slug = base.replace(/['’]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
  // Names with no Latin letters or digits would all collapse to "": key them by a hash instead.
  return slug || `c-${crypto.createHash('sha256').update(base).digest('hex').slice(0, 16)}`;
}

export interface EvidenceInput {
  concept: string;
  subject?: string | null;
  correct?: boolean | null;
  /** 0 to 1, for partial credit. */
  score?: number | null;
  difficulty?: string | null;
  /** Options on a multiple-choice question, so lucky guesses can be discounted. */
  choices?: number | null;
  at?: number;
  source: Evidence['source'];
  sourceId?: string | null;
}

function estimate(rows: Evidence[], now: number): MasteryEstimate {
  // Rows always exist here, so the model always returns an estimate.
  return estimateMastery(
    rows.map((r) => ({ score: r.score ?? (r.correct ? 1 : 0), at: r.at, difficulty: r.difficulty, choices: r.choices ?? null })),
    now,
  ) as MasteryEstimate;
}

const round = (n: number) => Math.round(n * 1000) / 1000;

function snapshotFrom(rows: Evidence[], now: number): MasterySnapshot {
  const newest = rows.reduce((a, b) => (b.at > a.at ? b : a));
  const m = estimate(rows, now);
  return {
    _id: `${newest.partnerId}:${newest.endUserId}:${newest.conceptKey}`,
    partnerId: newest.partnerId,
    endUserId: newest.endUserId,
    conceptKey: newest.conceptKey,
    concept: newest.concept,
    subject: newest.subject,
    mastery: round(m.mastery),
    confidence: round(m.confidence),
    attempts: m.attempts,
    correct: m.correct,
    incorrect: m.incorrect,
    learned: round(m.learned),
    retention: round(m.retention),
    stabilityDays: round(m.stabilityDays),
    spacedDays: m.spacedDays,
    nextReviewAt: m.nextReviewAt,
    trend: m.trend,
    lastPracticed: newest.at,
    updatedAt: now,
  };
}

/**
 * Stores evidence and rebuilds the snapshot of every concept it touched.
 * Also keeps the student's weak-topic list in step, so Kito's chat teaches
 * what the quizzes show the student is missing.
 */
export async function recordEvidence(partnerId: string, endUserId: string, inputs: EvidenceInput[], now = Date.now()): Promise<MasterySnapshot[]> {
  const { evidence, mastery } = devStore().colls;
  const touched = new Map<string, string>();
  for (const input of inputs) {
    const concept = input.concept.trim().slice(0, 120);
    if (!concept) continue;
    const key = conceptKey(concept);
    touched.set(key, concept);
    const score = typeof input.score === 'number' && Number.isFinite(input.score) ? Math.min(Math.max(input.score, 0), 1) : null;
    const row: Evidence = {
      _id: newId('ev'),
      partnerId,
      endUserId,
      conceptKey: key,
      concept,
      subject: input.subject?.trim().slice(0, 80) || null,
      correct: typeof input.correct === 'boolean' ? input.correct : score === null ? null : score >= 0.5,
      score,
      difficulty: input.difficulty?.trim().toLowerCase().slice(0, 20) || null,
      choices: typeof input.choices === 'number' && input.choices >= 2 ? Math.min(Math.floor(input.choices), 10) : null,
      weight: 1,
      source: input.source,
      sourceId: input.sourceId ?? null,
      // A partner may report an old test, but not one from the future.
      at: Math.min(input.at ?? now, now),
    };
    if (row.correct === null && row.score === null) continue;
    await evidence.insert(row);
  }

  const snapshots: MasterySnapshot[] = [];
  for (const key of touched.keys()) {
    const rows = (await evidence.find({ partnerId, endUserId, conceptKey: key }, { sort: { at: -1 }, limit: ROWS_PER_CONCEPT })) as Evidence[];
    if (!rows.length) continue;
    const snap = snapshotFrom(rows, now);
    const { _id, ...fields } = snap;
    await mastery.findAndModify({ _id }, { $set: fields }, true);
    snapshots.push(snap);
  }
  await syncWeakTopics(partnerId, endUserId, snapshots, now);
  // Answering now counts toward the streak; results imported with an older time do not.
  if (inputs.some((input) => !input.at || now - input.at < 3_600_000)) await touchStreak(partnerId, endUserId, { now });
  return snapshots;
}

/** Adds concepts the student is failing to their weak topics; drops quiz-found ones they have since mastered. */
async function syncWeakTopics(partnerId: string, endUserId: string, snapshots: MasterySnapshot[], now: number): Promise<void> {
  const store = devStore();
  const user = await store.getEndUser(partnerId, endUserId);
  const current: WeakTopic[] = user?.weakTopics ?? [];
  // Once a quiz-found weak topic has been learned it leaves the list (review dates take over from there).
  const mastered = new Set(snapshots.filter((s) => s.learned >= MASTERED).map((s) => s.conceptKey));
  let next = current.filter((w) => !(w.source === 'quiz' && mastered.has(conceptKey(w.topic))));
  const failing = snapshots.filter((s) => s.learned < STRUGGLING && s.attempts >= WEAK_MIN_ATTEMPTS).map((s) => s.concept);
  next = mergeWeakTopics(next, failing, 'quiz', now);
  if (next.length !== current.length || next.some((w, i) => w.topic !== current[i]?.topic)) {
    await store.setWeakTopics(partnerId, endUserId, next.slice(-DEV_LIMITS.maxWeakTopics), now);
  }
}

// ── Reading ─────────────────────────────────────────────────────────────────
export function recommendedDifficulty(mastery: number): 'easy' | 'medium' | 'hard' {
  return mastery < 0.35 ? 'easy' : mastery < 0.7 ? 'medium' : 'hard';
}

function nextStepFor(concepts: ConceptView[]): { concept: string; action: string; difficulty: string; reason: string } | null {
  if (!concepts.length) return null;
  const weakest = [...concepts].sort((a, b) => a.mastery - b.mastery)[0];
  // Something learned but fading comes before polishing what is already strong.
  const due = concepts.filter((c) => c.review_due && c.learned >= STRUGGLING).sort((a, b) => a.retention - b.retention)[0];
  if (weakest.learned >= STRUGGLING && due) {
    return { concept: due.concept, action: 'review', difficulty: recommendedDifficulty(due.mastery), reason: 'Learned, but due for review before it fades.' };
  }
  const m = weakest.learned;
  const [action, reason] =
    m < 0.35
      ? ['reteach', 'Not learned yet: go back to the basics with simple examples.']
      : m < 0.5
        ? ['reinforce', 'Getting there: practise with standard questions.']
        : weakest.spaced_days < 3
          ? ['practise_again_later', 'Right today: answer it correctly again on another day to make it stick.']
          : m < 0.85
            ? ['check', 'Mostly understood: confirm with a mixed check.']
            : ['challenge', 'Strong: stretch with harder problems.'];
  return { concept: weakest.concept, action, difficulty: recommendedDifficulty(weakest.mastery), reason };
}

export interface ConceptView {
  concept: string;
  subject: string | null;
  /** Learned, capped by spacing, times what is still remembered. */
  mastery: number;
  /** Probability the student has learned it (guesses and slips allowed for). */
  learned: number;
  /** Probability they still remember it today. */
  retention: number;
  confidence: number;
  attempts: number;
  correct: number;
  incorrect: number;
  accuracy_percent: number;
  /** Separate days with a correct answer; three are needed for "mastered". */
  spaced_days: number;
  next_review_at: string;
  review_due: boolean;
  trend: 'improving' | 'stable' | 'declining';
  status: 'mastered' | 'learning' | 'struggling';
  last_practiced_at: string | null;
}

// "Struggling" is about not having learned it. A learned concept that has faded is "learning" with a review due, not struggling.
const statusOf = (mastery: number, learned: number): ConceptView['status'] => (mastery >= MASTERED ? 'mastered' : learned < STRUGGLING ? 'struggling' : 'learning');

/**
 * A student's mastery, computed live from their evidence so that fading over
 * time shows without waiting for the next answer.
 */
export async function studentMastery(partnerId: string, endUserId: string) {
  const rows = (await devStore().colls.evidence.find({ partnerId, endUserId }, { sort: { at: -1 }, limit: 500 })) as Evidence[];
  const byConcept = new Map<string, Evidence[]>();
  for (const row of rows) {
    const list = byConcept.get(row.conceptKey) ?? [];
    if (list.length < ROWS_PER_CONCEPT) list.push(row);
    byConcept.set(row.conceptKey, list);
  }
  const now = Date.now();
  const concepts: ConceptView[] = [...byConcept.values()].map((list) => {
    const newest = list[0];
    const m = estimate(list, now);
    return {
      concept: newest.concept,
      subject: newest.subject,
      mastery: round(m.mastery),
      learned: round(m.learned),
      retention: round(m.retention),
      confidence: round(m.confidence),
      attempts: m.attempts,
      correct: m.correct,
      incorrect: m.incorrect,
      accuracy_percent: m.attempts ? Math.round((m.correct / m.attempts) * 100) : 0,
      spaced_days: m.spacedDays,
      next_review_at: new Date(m.nextReviewAt).toISOString(),
      review_due: m.reviewDue,
      trend: m.trend,
      status: statusOf(m.mastery, m.learned),
      last_practiced_at: new Date(newest.at).toISOString(),
    };
  });
  concepts.sort((a, b) => a.mastery - b.mastery);
  const average = concepts.length ? round(concepts.reduce((n, c) => n + c.mastery, 0) / concepts.length) : 0;
  const averageLearned = concepts.length ? concepts.reduce((n, c) => n + c.learned, 0) / concepts.length : 0;
  const answers = concepts.reduce((n, c) => n + c.attempts, 0);
  const correct = concepts.reduce((n, c) => n + c.correct, 0);
  return {
    user_id: endUserId,
    summary: {
      concepts_tracked: concepts.length,
      average_mastery: average,
      learning_state: !concepts.length ? 'new' : averageLearned < STRUGGLING ? 'struggling' : average < MASTERED ? 'learning' : 'mastering',
      mastered: concepts.filter((c) => c.status === 'mastered').length,
      struggling: concepts.filter((c) => c.status === 'struggling').length,
      improving: concepts.filter((c) => c.trend === 'improving').length,
      declining: concepts.filter((c) => c.trend === 'declining').length,
      reviews_due: concepts.filter((c) => c.review_due).length,
      answers,
      accuracy_percent: answers ? Math.round((correct / answers) * 100) : 0,
      recommended_difficulty: recommendedDifficulty(average),
      // How much to trust the numbers: grows with the amount of evidence.
      confidence: concepts.length ? round(concepts.reduce((n, c) => n + c.confidence, 0) / concepts.length) : 0,
    },
    next_step: nextStepFor(concepts),
    weak_concepts: concepts.filter((c) => c.status === 'struggling' && c.attempts >= WEAK_MIN_ATTEMPTS).map((c) => c.concept),
    strengths: concepts.filter((c) => c.status === 'mastered').map((c) => c.concept),
    // Learned concepts whose memory is predicted to have faded below 90%: best practised today.
    review_due: concepts.filter((c) => c.review_due && c.learned >= STRUGGLING).sort((a, b) => a.retention - b.retention).map((c) => c.concept),
    concepts,
  };
}

/** Across all of a partner's students: where the class is weakest. From stored snapshots. */
export async function partnerInsights(partnerId: string) {
  const snaps = (await devStore().colls.mastery.find({ partnerId }, { sort: { updatedAt: -1 }, limit: 500 })) as MasterySnapshot[];
  const students = new Set(snaps.map((s) => s.endUserId));
  const groups = new Map<string, MasterySnapshot[]>();
  for (const s of snaps) groups.set(s.conceptKey, [...(groups.get(s.conceptKey) ?? []), s]);
  const concepts = [...groups.values()].map((list) => ({
    concept: list[0].concept,
    subject: list[0].subject,
    students: list.length,
    average_mastery: round(list.reduce((n, s) => n + s.mastery, 0) / list.length),
    struggling_students: list.filter((s) => s.learned < STRUGGLING && s.attempts >= WEAK_MIN_ATTEMPTS).length,
    mastered_students: list.filter((s) => s.mastery >= MASTERED).length,
    answers: list.reduce((n, s) => n + s.attempts, 0),
  }));
  concepts.sort((a, b) => a.average_mastery - b.average_mastery);
  const perStudent = [...students].map((id) => {
    const mine = snaps.filter((s) => s.endUserId === id);
    return { user_id: id, concepts: mine.length, average_mastery: round(mine.reduce((n, s) => n + s.mastery, 0) / mine.length), struggling: mine.filter((s) => s.learned < STRUGGLING && s.attempts >= WEAK_MIN_ATTEMPTS).length };
  });
  perStudent.sort((a, b) => a.average_mastery - b.average_mastery);
  const needingHelp = perStudent.filter((s) => s.struggling > 0).slice(0, 10);
  // Names make the list readable on a dashboard; ids stay the key.
  const named = await Promise.all(
    needingHelp.map(async (s) => {
      const user = await devStore().getEndUser(partnerId, s.user_id);
      return { ...s, name: user?.name ?? null };
    }),
  );
  const now = Date.now();
  return {
    students_tracked: students.size,
    concepts_tracked: concepts.length,
    average_mastery: snaps.length ? round(snaps.reduce((n, s) => n + s.mastery, 0) / snaps.length) : 0,
    hardest_concepts: concepts.slice(0, 10),
    strongest_concepts: [...concepts].reverse().filter((c) => c.average_mastery >= 0.5).slice(0, 5),
    reviews_due: snaps.filter((s) => s.learned >= STRUGGLING && s.nextReviewAt <= now).length,
    students_needing_help: named,
    // Snapshots are as of each student's last answer; a student's own page shows live values.
    based_on: { snapshots: snaps.length, capped: snaps.length === 500 },
  };
}
