/**
 * Learner Context Service — builds the summarized, budgeted learner context
 * consumed by course planning and lesson generation (Phase 89/90).
 *
 * Reads ONLY verified mastery (ConceptMastery built from LearningEvidence) —
 * never raw history dumps. Everything is subject-scoped: when a new course is
 * requested, we retrieve the learner's state for related subjects only.
 */
import prisma from '@/config/db/prisma';
import { MASTERY_CONFIG } from '@/services/mastery/masteryConfig';

const RECENT_ASSESSMENT_LIMIT = 10;

export interface LearnerConceptState {
  conceptId: string;
  subject: string;
  topic: string;
  title?: string;
  mastery: number;      // 0-1
  confidence: number;   // 0-1 (attempts-saturated)
  attempts: number;
  trend?: string | null;
}

export interface LearnerContext {
  userId: string;
  isNewLearner: boolean;
  /** Related-subject concept states (already filtered by relevance). */
  concepts: LearnerConceptState[];
  strengths: LearnerConceptState[];   // mastery >= STRONG threshold, confidence >= 0.5
  weaknesses: LearnerConceptState[];  // mastery < WEAK threshold, attempts >= 2 (verified)
  recentAccuracy?: number;            // 0-100 over last ~10 pieces of evidence
  quizzesTaken?: number;
  coursesCompleted?: number;
  /** Evidence-based teaching hint derived from trend + weakness profile. */
  teachingHint: string;
}

/** True when the two subject strings plausibly refer to the same domain. */
export function subjectsRelated(a: string, b: string): boolean {
  const norm = (s: string) => s.trim().toLowerCase();
  const na = norm(a), nb = norm(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const tokens = (s: string) => s.split(/[^a-z0-9]+/).filter((t) => t.length > 3);
  const tokensA = tokens(na), tokensB = tokens(nb);
  // exact token overlap ("statistics course" vs "statistics")
  if (tokensA.some((t) => tokensB.includes(t))) return true;
  // shared stem ("math" vs "mathematics", "calc" vs "calculus")
  return tokensA.some((ta) => tokensB.some((tb) => ta.startsWith(tb) || tb.startsWith(ta)));
}

/**
 * Build the summarized learner context for a new course request.
 * Swallow-safe: any DB failure degrades to "new learner" (generic course).
 */
export async function buildLearnerContext(args: {
  userId: string;
  courseSubject: string;
  /** Explicit focus areas from the request — treated as relevance signals so
   *  evidence keyed under a topic name (quiz path) still matches a course
   *  requested under its subject name ("Basic Probability" quiz → "Statistics"
   *  course with focus "probability"). */
  focusAreas?: string[];
}): Promise<LearnerContext> {
  const base: LearnerContext = {
    userId: args.userId,
    isNewLearner: true,
    concepts: [],
    strengths: [],
    weaknesses: [],
    teachingHint: 'No teaching history yet — use a balanced, structured introduction.',
  };
  if (!args.userId || args.userId === 'anonymous') return base;

  try {
    const user = await prisma.user.findUnique({ where: { id: args.userId }, select: { email: true } });
    const [mastery, quizCount, completedCourses, recentEvidence] = await Promise.all([
      prisma.conceptMastery.findMany({
        where: { userId: args.userId },
        orderBy: { updatedAt: 'desc' },
        take: 200,
      }),
      prisma.quizResult.count({ where: { userId: args.userId, completed: true } }),
      prisma.course.count({ where: { userEmail: user?.email, completed: true } }),
      prisma.learningEvidence.findMany({
        where: { userId: args.userId },
        orderBy: { observedAt: 'desc' },
        take: RECENT_ASSESSMENT_LIMIT,
        select: { score: true, correct: true },
      }),
    ]);

    // Subject scoping: only concept states related to the requested subject.
    // An unrelated weakness (e.g. "Cooking" during a Statistics course) must
    // never influence this course's planning (Phase 91: no irrelevant history).
    // Focus areas widen the match (quiz-keyed topics like "Basic Probability"
    // are relevant to a Statistics course focused on probability), compared as
    // stems so "distributions" matches "Understanding Normal Distribution".
    const stem = (t: string) => t.replace(/ies$/, 'y').replace(/s$/, '');
    const focusStems = new Set(
      (args.focusAreas ?? [])
        .flatMap((f) => f.toLowerCase().split(/[^a-z0-9]+/))
        .filter((t) => t.length > 3)
        .map(stem),
    );
    const sharesStem = (text: string) =>
      text.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 3).some((t) => focusStems.has(stem(t)));
    const isRelevant = (m: { subject: string; topic: string }) =>
      subjectsRelated(m.subject, args.courseSubject) ||
      sharesStem(m.subject) || sharesStem(m.topic);
    const related = mastery.filter(isRelevant);

    const concepts: LearnerConceptState[] = related.map((m) => ({
      conceptId: m.conceptId,
      subject: m.subject,
      topic: m.topic,
      mastery: Number(m.mastery),
      confidence: Number(m.confidence),
      attempts: Number(m.attempts),
      trend: m.trend,
    }));

    const strengths = concepts
      .filter((c) => c.mastery >= 0.85 && c.confidence >= 0.5)
      .sort((a, b) => b.mastery - a.mastery)
      .slice(0, 8);
    const weaknesses = concepts
      .filter((c) => c.mastery < MASTERY_CONFIG.WEAKNESS_THRESHOLD && c.attempts >= 2)
      .sort((a, b) => a.mastery - b.mastery)
      .slice(0, 8);

    const scored = recentEvidence
      .map((e) => (e.score != null ? Number(e.score) : e.correct == null ? null : e.correct ? 1 : 0))
      .filter((s): s is number => s != null);
    const recentAccuracy = scored.length ? (scored.reduce((a, b) => a + b, 0) / scored.length) * 100 : undefined;

    const isNewLearner = concepts.length === 0 && (quizCount ?? 0) === 0;

    return {
      userId: args.userId,
      isNewLearner,
      concepts,
      strengths,
      weaknesses,
      recentAccuracy,
      quizzesTaken: quizCount,
      coursesCompleted: Number(completedCourses ?? 0),
      teachingHint: deriveTeachingHint(weaknesses, strengths, recentAccuracy),
    };
  } catch (err) {
    console.warn('[learnerContext.build] failed (swallowed, degrading to generic)', { userId: args.userId, err });
    return base;
  }
}

function deriveTeachingHint(
  weaknesses: LearnerConceptState[],
  strengths: LearnerConceptState[],
  recentAccuracy?: number
): string {
  if (weaknesses.length === 0 && (recentAccuracy == null || recentAccuracy >= 80)) {
    return 'No recorded weaknesses in related areas — maintain standard pacing and depth.';
  }
  const parts: string[] = [];
  const weakTitles = weaknesses.slice(0, 3).map((w) => w.topic);
  if (weakTitles.length) {
    parts.push(`Slow down on ${weakTitles.join(', ')}: simpler vocabulary, step-by-step worked examples, and extra practice.`);
  }
  if (recentAccuracy != null && recentAccuracy < 60) {
    parts.push('Overall recent accuracy is low — favour shorter explanations with more worked examples over dense theory.');
  }
  if (parts.length === 0) {
    parts.push('Mixed performance — balance explanation with practice.');
  }
  return parts.join(' ');
}

/** Human-readable one-liners for prompt embedding (Phase 90 context budget). */
export function describeStrength(s: LearnerConceptState): string {
  return `${s.topic} (strong: ${Math.round(s.mastery * 100)}% over ${s.attempts} questions)`;
}
export function describeWeakness(w: LearnerConceptState): string {
  return `${w.topic} (weak: ${Math.round(w.mastery * 100)}% over ${w.attempts} questions)`;
}
