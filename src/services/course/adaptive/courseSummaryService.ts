/**
 * End-of-course personalized summary (Phase 41-43, 81-84).
 *
 * Evidence-only reporting: every claim is derived from LearningEvidence /
 * ConceptMastery / QuizResults tied to the course — nothing invented. Written
 * in plain language, persisted to Course.metadata.courseReport for the app.
 */
import prisma from '@/config/db/prisma';
import { MASTERY_CONFIG } from '@/services/mastery/masteryConfig';

export interface CourseReportConceptLine {
  concept: string;
  evidence: string;
}

export interface CourseReport {
  generatedAt: string;
  courseGoal?: string;
  headline: string;
  journey: string;           // narrative summary
  learnedWell: CourseReportConceptLine[];
  improved: CourseReportConceptLine[];
  shouldReview: CourseReportConceptLine[];
  strongestArea?: string;
  biggestChallenge?: string;
  quizPerformance?: { firstScore?: number; latestScore?: number; count: number };
  recommendations: Array<{ concept: string; reviewInDays: number; reason: string }>;
  /** Human-language honesty note when evidence is thin. */
  evidenceNote?: string;
}

const REVIEW_FAST_DAYS = 3;   // weak concepts
const REVIEW_SLOW_DAYS = 7;   // improving-but-not-solid

export async function generateCourseSummary(args: {
  courseIdentifier: string;
  userEmail: string;
  userId: string;
  courseGoal?: string;
  /** Lesson titles of THIS course — used to scope evidence correctly (lesson
   *  evidence sourceIds embed topic:subtopic, not the course id). */
  lessonTitles?: string[];
}): Promise<CourseReport | null> {
  try {
    // Evidence scoped to this course. Lesson-evidence sourceIds look like
    // `lesson:<topic>:<subtopic>:<dayKey>` — they do NOT contain the course id,
    // so we scope by the course's own lesson titles (exact subtopic match)
    // with a topic-subject fallback. QuizResult.courseId is an ObjectId column —
    // only filter on it when the identifier IS an ObjectId.
    const isObjectId = /^[0-9a-f]{24}$/i.test(args.courseIdentifier);
    const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const lessonFilters = (args.lessonTitles ?? [])
      .filter((t) => t && t.length >= 3)
      .slice(0, 60)
      .map((t) => ({ sourceId: { contains: `:${t}:` } }));
    const lessonWhere = lessonFilters.length
      ? { userId: args.userId, source: 'lesson' as const, OR: lessonFilters }
      : { userId: args.userId, source: 'lesson' as const, sourceId: { contains: esc(args.courseIdentifier) } };
    const [lessonEvidence, quizResults] = await Promise.all([
      prisma.learningEvidence.findMany({ where: lessonWhere, orderBy: { observedAt: 'asc' as const } }),
      isObjectId
        ? prisma.quizResult.findMany({
            where: { userId: args.userId, completed: true, courseId: args.courseIdentifier },
            orderBy: { createdAt: 'asc' },
          })
        : Promise.resolve([]),
    ]);

    const evidence = lessonEvidence.length ? lessonEvidence : await prisma.learningEvidence.findMany({
      where: { userId: args.userId, source: 'lesson' },
      orderBy: { observedAt: 'desc' },
      take: 30,
    });

    if (evidence.length === 0 && quizResults.length === 0) {
      return {
        generatedAt: new Date().toISOString(),
        courseGoal: args.courseGoal,
        headline: 'Course completed',
        journey: 'You finished the course. Take a short quiz on any topic to start building your learning profile.',
        learnedWell: [],
        improved: [],
        shouldReview: [],
        recommendations: [],
        evidenceNote: 'No assessment evidence recorded yet — personalization improves as you take quizzes.',
      };
    }

    // Group evidence by concept via ConceptMastery (current state) and trend.
    const masteryRows = await prisma.conceptMastery.findMany({ where: { userId: args.userId } });

    // Map course concepts (from concept registry topic names seen in evidence)
    const conceptIdsInCourse = new Set<string>();
    for (const e of evidence) conceptIdsInCourse.add(e.conceptId);
    const conceptRows = await prisma.concept.findMany({
      where: { id: { in: [...conceptIdsInCourse] } },
    });
    const conceptTitle = new Map(conceptRows.map((c) => [c.id, c.title]));

    const learnedWell: CourseReportConceptLine[] = [];
    const improved: CourseReportConceptLine[] = [];
    const shouldReview: CourseReportConceptLine[] = [];
    let strongest: { title: string; mastery: number } | null = null;
    let weakest: { title: string; mastery: number } | null = null;

    for (const row of masteryRows.filter((m) => conceptIdsInCourse.has(m.conceptId))) {
      const title = conceptTitle.get(row.conceptId) ?? row.topic;
      const mastery = Number(row.mastery);
      const attempts = Number(row.attempts);
      if (attempts < 2) continue;
      const line = { concept: title, evidence: `${Math.round(mastery * 100)}% over ${attempts} questions, trend ${row.trend ?? 'stable'}` };
      if (mastery >= 0.85) learnedWell.push(line);
      else if (row.trend === 'improving') improved.push(line);
      else if (mastery < MASTERY_CONFIG.WEAKNESS_THRESHOLD) shouldReview.push(line);
      if (!strongest || mastery > strongest.mastery) strongest = { title, mastery };
      if (!weakest || mastery < weakest.mastery) weakest = { title, mastery };
    }

    const quizPerformance = quizResults.length
      ? {
          firstScore: Number(quizResults[0].score),
          latestScore: Number(quizResults[quizResults.length - 1].score),
          count: quizResults.length,
        }
      : undefined;

    const journey = buildJourney(learnedWell, improved, shouldReview, quizPerformance, strongest?.title, weakest?.title);
    const recommendations = buildRecommendations(shouldReview, improved);

    return {
      generatedAt: new Date().toISOString(),
      courseGoal: args.courseGoal,
      headline: buildHeadline(learnedWell.length, shouldReview.length, quizPerformance),
      journey,
      learnedWell: learnedWell.slice(0, 6),
      improved: improved.slice(0, 6),
      shouldReview: shouldReview.slice(0, 6),
      strongestArea: strongest && strongest.mastery >= 0.7 ? strongest.title : undefined,
      biggestChallenge: weakest && weakest.mastery < 0.6 ? weakest.title : undefined,
      quizPerformance,
      recommendations,
      evidenceNote: evidence.length < 3 ? 'Based on limited assessment evidence so far — keep quizzing to sharpen this report.' : undefined,
    };
  } catch (err) {
    console.warn('[courseSummary.generate] failed (swallowed)', { args: { courseIdentifier: args.courseIdentifier }, err });
    return null;
  }
}

function buildHeadline(strongCount: number, reviewCount: number, quiz?: { firstScore?: number; latestScore?: number; count: number }): string {
  if (quiz && quiz.firstScore != null && quiz.latestScore != null && quiz.latestScore - quiz.firstScore >= 10) {
    return `Your quiz performance improved from ${Math.round(quiz.firstScore)}% to ${Math.round(quiz.latestScore)}%.`;
  }
  if (strongCount > 0 && reviewCount === 0) return `Strong work — you've shown solid understanding across ${strongCount} area${strongCount === 1 ? '' : 's'}.`;
  if (reviewCount > 0 && strongCount === 0) return `You finished — ${reviewCount} area${reviewCount === 1 ? ' needs' : 's need'} another pass before they stick.`;
  if (strongCount > 0 && reviewCount > 0) return `You're ${strongCount} area${strongCount === 1 ? '' : 's'} strong, with ${reviewCount} to review.`;
  return 'Course completed.';
}

function buildJourney(
  learnedWell: CourseReportConceptLine[],
  improved: CourseReportConceptLine[],
  shouldReview: CourseReportConceptLine[],
  quiz: { firstScore?: number; latestScore?: number; count: number } | undefined,
  strongest?: string,
  weakest?: string
): string {
  const parts: string[] = [];
  if (learnedWell.length) {
    parts.push(`You learned ${listOf(learnedWell.map((l) => l.concept))} well${strongest ? ` — your strongest area is ${strongest}` : ''}.`);
  }
  if (improved.length) {
    parts.push(`You improved on ${listOf(improved.map((i) => i.concept))} as the course went on.`);
  }
  if (shouldReview.length) {
    const reviewNames = listOf(shouldReview.map((r) => r.concept));
    // Avoid naming the weakest concept twice when it's the only one reviewed
    const challengeTail = weakest && weakest !== shouldReview[0].concept
      ? ` — the biggest challenge was ${weakest}`
      : '';
    parts.push(`${reviewNames} ${shouldReview.length === 1 ? 'was' : 'were'} harder${challengeTail}.`);
  }
  if (quiz && quiz.firstScore != null && quiz.latestScore != null && Math.abs(quiz.latestScore - quiz.firstScore) >= 10) {
    const direction = quiz.latestScore > quiz.firstScore ? 'improved' : 'dipped';
    parts.push(`Your quiz performance ${direction} from ${Math.round(quiz.firstScore)}% to ${Math.round(quiz.latestScore)}% across ${quiz.count} quizzes.`);
  }
  if (!parts.length) parts.push('You worked through the course — take a quiz on any topic to see how well it stuck.');
  return parts.join(' ');
}

function buildRecommendations(shouldReview: CourseReportConceptLine[], improved: CourseReportConceptLine[]) {
  const out: Array<{ concept: string; reviewInDays: number; reason: string }> = [];
  for (const r of shouldReview) out.push({ concept: r.concept, reviewInDays: REVIEW_FAST_DAYS, reason: 'Still below 50% mastery — review soon with practice questions.' });
  for (const i of improved) out.push({ concept: i.concept, reviewInDays: REVIEW_SLOW_DAYS, reason: 'Improving but not yet solid — a short review will consolidate it.' });
  return out.slice(0, 6);
}

function listOf(items: string[]): string {
  if (items.length === 0) return '';
  if (items.length === 1) return items[0];
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}
