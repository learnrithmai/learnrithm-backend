/**
 * Professor Jerry adaptive planner (sub-project 5). Reads the learner's verified
 * ConceptMastery and picks the next concept to study + a reason/difficulty, per
 * ADAPTIVE_CONFIG. Evidence-grounded: only facts that exist in the DB.
 *
 * 2026-10-10: 4-tier evidence ladder — the engine must NEVER starve:
 *   1. Mastery      — weakest verified ConceptMastery (or most-recent diagnostic)
 *   2. Quiz history — most recent QuizResult (prefer a weak one) → quiz_retry
 *   3. Course       — most recently accessed UserCourse → course_review
 *   4. Cold start   — country-matched exam-bank track → EXAM_PREPARATION diagnostic
 * Only a user whose record itself is missing yields null.
 */
import prisma from '@/config/db/prisma';
import { getWeakConcepts } from '@/services/mastery/conceptMasteryService';
import { resolveOrCreateConcept } from '@/services/concept/conceptService';
import { ADAPTIVE_CONFIG as C } from '@/services/mastery/adaptiveConfig';
import type { AdaptivePlan, AdaptiveReason, AssignmentType, Difficulty } from '@/services/mastery/adaptiveTypes';

interface MasteryRow {
  id: string; conceptId: string; subject: string; topic: string;
  mastery: number; attempts: number; correct: number; incorrect: number; recentAccuracy: number | null;
}

function summarize(m: MasteryRow): string {
  return `${m.subject} → ${m.topic}: mastery ${(Number(m.mastery) * 100).toFixed(0)}%, ${m.attempts} attempts (${m.correct} correct / ${m.incorrect} wrong), recent ${((Number(m.recentAccuracy ?? 0)) * 100).toFixed(0)}%.`;
}

/** Fill the mechanical plan fields from the evidence the tier gathered. */
function finishPlan(input: {
  userId: string;
  conceptId: string;
  subject: string;
  topic: string;
  reason: AdaptiveReason;
  assignmentType: AssignmentType;
  difficulty: Difficulty;
  sourceType: AdaptivePlan['sourceType'];
  sourceIds: string[];
  evidenceSummary: string;
}): AdaptivePlan {
  return {
    ...input,
    strategy: `${input.reason.toLowerCase()}-${input.assignmentType}`,
    promptVersion: C.PROMPT_VERSION,
  };
}

/** Tier 1 — verified ConceptMastery: weakest concept → remediation bands,
 *  else most-recent concept as a diagnostic. Null when the user has no rows. */
async function selectPlanFromMastery(userId: string): Promise<AdaptivePlan | null> {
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

  return finishPlan({
    userId, conceptId: m.conceptId, subject: m.subject, topic: m.topic,
    reason, assignmentType: type, difficulty,
    sourceType: 'mastery', sourceIds: [m.id], evidenceSummary,
  });
}

/** Tier 2 — historical quiz evidence: prefer the most recent weak result
 *  (<60%), else the most recent quiz of any score. Null without quiz history. */
async function selectPlanFromQuizHistory(userId: string): Promise<AdaptivePlan | null> {
  const recent = await prisma.quizResult.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
    take: 10,
    select: { id: true, topic: true, subtopics: true, accuracy: true, createdAt: true },
  });
  if (recent.length === 0) return null;

  const weak = recent.find((r) => Number(r.accuracy) < 0.6) ?? recent[0];
  const acc = Number(weak.accuracy);
  const failed = Boolean(weak.accuracy !== null && acc < 0.5);
  const missed = (weak.subtopics ?? []).slice(0, 3).join(', ');

  return finishPlan({
    userId,
    // Anchor evidence to a NAMED concept so graded attempts land on real
    // mastery rows ("IELTS (Academic)"), never on 'Unknown'.
    conceptId: (await resolveOrCreateConcept({ subject: weak.topic, topic: weak.subtopics?.[0] ?? weak.topic, source: 'quiz' })).id,
    subject: weak.topic,
    topic: weak.subtopics?.[0] ?? weak.topic,
    reason: failed ? 'RECENT_FAILURE' : 'QUIZ_PATTERN',
    assignmentType: failed ? 'quiz_retry' : 'concept_check',
    difficulty: 'standard',
    sourceType: 'quiz_history',
    sourceIds: [weak.id],
    evidenceSummary:
      `Quiz history: "${weak.topic}" on ${new Date(weak.createdAt).toISOString().slice(0, 10)} — ` +
      `${(acc * 100).toFixed(0)}% accuracy${missed ? `, missed areas: ${missed}` : ''}. ` +
      (failed
        ? 'Build the assignment around the missed areas; re-test the same skills.'
        : 'Solidify these topics with fresh practice at a similar level.'),
  });
}

/** Tier 3 — course context: the most recently accessed enrolled course,
 *  even with zero attempts. Null without any enrollment. */
async function selectPlanFromCourseContext(userId: string): Promise<AdaptivePlan | null> {
  const uc = await prisma.userCourse.findFirst({
    where: { userId },
    orderBy: { lastAccessed: 'desc' },
    take: 1,
  });
  if (!uc) return null;
  const course = await prisma.course.findUnique({
    where: { id: uc.courseId },
    select: { id: true, title: true, mainTopic: true, difficulty: true },
  });
  if (!course) return null;

  const pct = Number(uc.progress);
  const pctLabel = pct <= 1 ? Math.round(pct * 100) : Math.round(pct);
  const courseDifficulty = (['foundation', 'standard', 'intermediate', 'advanced', 'challenge'] as const).includes(
    (course.difficulty ?? '') as Difficulty,
  )
    ? (course.difficulty as Difficulty)
    : 'standard';
  const when = uc.lastAccessed ? ` on ${new Date(uc.lastAccessed).toISOString().slice(0, 10)}` : '';

  return finishPlan({
    userId,
    conceptId: (await resolveOrCreateConcept({ subject: course.mainTopic || course.title, topic: course.mainTopic || course.title, source: 'course' })).id,
    subject: course.mainTopic || course.title,
    topic: course.mainTopic || course.title,
    reason: 'COURSE_PROGRESS',
    assignmentType: 'course_review',
    difficulty: courseDifficulty,
    sourceType: 'course',
    sourceIds: [course.id],
    evidenceSummary:
      `Enrolled in "${course.title}" — ${pctLabel}% complete${when}. ` +
      'No verified attempt history yet for this topic; build a practice set that reviews what the course covers so far and checks understanding.',
  });
}

/** Tier 4 — cold start: no mastery, no quizzes, no courses. Ground the plan in
 *  the student's country via the exam-bank catalogue (region match → global →
 *  any active exam). The signup wizard has NO exam-target field, so country is
 *  the only signal — and the bank's subject list keeps it real, not invented. */
async function selectPlanColdStart(userId: string): Promise<AdaptivePlan | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, country: true },
  });
  if (!user) return null;

  const country = user.country ?? '';
  const cc = country.toUpperCase().slice(0, 2);
  const exam = await prisma.examBankExam.findFirst({
    where: {
      isActive: true,
      ...(country
        ? { OR: [{ region: country }, ...(cc ? [{ region: cc }] : []), { region: 'global' }] }
        : {}),
    },
    orderBy: { createdAt: 'desc' },
    select: { id: true, name: true, category: true, region: true, subjects: true },
  });

  // Rotate the subject so an inactive cold-start student never gets the same
  // diagnostic twice: skip subjects already sent (their past diagnostic
  // assignments record the subject in courseName), else continue down the list.
  const pastColdStarts = await prisma.assignment.findMany({
    where: { userId, sourceType: 'diagnostic' },
    orderBy: { createdAt: 'desc' },
    take: 25,
    select: { courseName: true },
  });
  const usedSubjects = new Set(pastColdStarts.map((a) => a.courseName?.toLowerCase()).filter(Boolean));

  const subjects = (exam && Array.isArray(exam.subjects) ? exam.subjects : []) as Array<{ name?: string }>;
  const names = subjects.map((s) => s?.name).filter((n): n is string => Boolean(n));
  let subjectName = names.find((n) => !usedSubjects.has(n.toLowerCase())) ?? names[pastColdStarts.length % Math.max(names.length, 1)] ?? 'General Mathematics';

  return finishPlan({
    userId,
    conceptId: (await resolveOrCreateConcept({ subject: exam?.name ?? subjectName, topic: subjectName, source: 'quiz' })).id,
    subject: exam?.name ?? subjectName,
    topic: subjectName,
    reason: 'EXAM_PREPARATION',
    assignmentType: 'exam_prep',
    difficulty: 'foundation',
    sourceType: 'diagnostic',
    sourceIds: exam ? [exam.id] : [],
    evidenceSummary:
      `New student${country ? ` from ${country}` : ''} with no learning history yet. ` +
      (exam
        ? `Region exam track: ${exam.name} (${exam.category}, region ${exam.region ?? 'n/a'}). `
        : '') +
      `Generate a friendly DIAGNOSTIC on ${subjectName} at foundation level — mix of easy and medium questions to find their starting point. Do NOT assume prior knowledge beyond secondary-school basics.`,
  });
}

export async function selectPlan(userId: string): Promise<AdaptivePlan | null> {
  // Tier 1 — mastery evidence (strongest).
  const mastery = await selectPlanFromMastery(userId);
  if (mastery) return mastery;
  // Tier 2 — historical quiz evidence.
  const quiz = await selectPlanFromQuizHistory(userId);
  if (quiz) return quiz;
  // Tier 3 — course enrollment context.
  const course = await selectPlanFromCourseContext(userId);
  if (course) return course;
  // Tier 4 — cold-start diagnostic. Null only if the user record is gone.
  return selectPlanColdStart(userId);
}
