/**
 * Adaptive Course Controller
 *
 * - POST /course/adaptive/remediation — build a micro-lesson for the weakest concept
 * - GET  /course/:id/report           — evidence-based end-of-course report
 * - GET  /course/adaptive/next-recommendation — CONTINUE/REVIEW/RETEACH/PRACTICE decision
 *
 * All endpoints are self-scoped to req.user (Phase 110 security).
 */
import { Request, Response } from 'express';
import { asyncWrapper } from '@/middleware/asyncWrapper';
import prisma from '@/config/db/prisma';
import { buildMicroLesson } from '@/services/course/adaptive/remediationService';
import { generateCourseSummary } from '@/services/course/adaptive/courseSummaryService';
import { getMastery } from '@/services/mastery/conceptMasteryService';
import { resolveOrCreateConcept } from '@/services/concept/conceptService';

const ADAPTIVE_STEP_CONFIG = {
  PRACTICE_MASTERY: 0.6,   // above → PRACTICE (solidify)
  REVIEW_MASTERY: 0.5,     // above → REVIEW
  RETEACH_MASTERY: 0.35,   // above → RETEACH; below → prerequisite check
} as const;

type AdaptiveAction = 'CONTINUE' | 'REVIEW' | 'RETEACH' | 'PRACTICE' | 'CHALLENGE';

export const buildRemediationHandler = asyncWrapper(async (req: Request, res: Response) => {
  const user = req.user as { id: string };
  const subject = String(req.body?.subject ?? '').trim();
  const courseIdentifier = req.body?.courseIdentifier ? String(req.body.courseIdentifier) : undefined;
  const parentLessonTitle = req.body?.parentLessonTitle ? String(req.body.parentLessonTitle) : undefined;

  if (!subject) {
    res.status(400).json({ success: false, error: 'subject is required' });
    return;
  }

  const remediation = await buildMicroLesson({ userId: user.id, subject, courseIdentifier, parentLessonTitle });
  if (!remediation) {
    res.status(200).json({ success: false, message: 'No verified weakness found yet — keep learning and quizzing.' });
    return;
  }
  res.json({ success: true, remediation });
});

export const getCourseReportHandler = asyncWrapper(async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string };
  const { id } = req.params;

  const course = await prisma.course.findUnique({ where: { id } });
  if (!course) {
    res.status(404).json({ success: false, message: 'Course not found' });
    return;
  }
  // Ownership: courses are keyed by userEmail in this schema
  if (course.userEmail !== user.email) {
    res.status(403).json({ success: false, message: 'Unauthorized' });
    return;
  }

  // Cached report wins ONLY when it carries real evidence — an empty
  // "no assessment evidence" report must never shadow later learning.
  const cached = (course.metadata as any)?.courseReport;
  const cachedHasEvidence =
    cached?.generatedAt &&
    (cached.learnedWell?.length || cached.improved?.length || cached.shouldReview?.length || cached.quizPerformance);
  if (cachedHasEvidence) {
    res.json({ success: true, report: cached, cached: true });
    return;
  }

  const courseIdentifier = course.courseIdentifier ?? course.id;
  // Lesson titles scope evidence to THIS course (sourceIds embed subtopic names).
  const lessonTitles = extractLessonTitles(course.content);
  const report = await generateCourseSummary({
    courseIdentifier,
    userEmail: user.email,
    userId: user.id,
    courseGoal: (course.metadata as any)?.courseGoal ?? undefined,
    lessonTitles,
  });
  if (!report) {
    res.status(500).json({ success: false, message: 'Could not generate course report' });
    return;
  }

  // Persist for the app + record COURSE_COMPLETED event
  try {
    await prisma.course.update({
      where: { id },
      data: { metadata: { ...(course.metadata as object), courseReport: report } as never },
    });
  } catch { /* report still returned even if persistence fails */ }

  res.json({ success: true, report, cached: false });
});

export const getNextRecommendationHandler = asyncWrapper(async (req: Request, res: Response) => {
  const user = req.user as { id: string };
  const subject = String(req.query?.subject ?? req.body?.subject ?? '').trim();
  const conceptTitle = String(req.query?.concept ?? req.body?.concept ?? '').trim();

  if (!subject) {
    res.status(400).json({ success: false, error: 'subject is required' });
    return;
  }

  // Evidence for a concept may be keyed under a different subject string than
  // the caller's (quiz path keys subject=topic). Find the learner's existing
  // concept row for this title first; only create one when none exists.
  const mastery = await findExistingMastery(user.id, subject, conceptTitle || subject);

  let action: AdaptiveAction = 'CONTINUE';
  let reason = 'No assessment evidence for this concept yet — proceed with the course.';

  if (mastery && Number(mastery.attempts) >= 2) {
    const m = Number(mastery.mastery);
    if (m < ADAPTIVE_STEP_CONFIG.RETEACH_MASTERY) {
      action = 'RETEACH';
      reason = `Mastery is ${Math.round(m * 100)}% — likely a prerequisite gap. A short micro-lesson is recommended before continuing.`;
    } else if (m < ADAPTIVE_STEP_CONFIG.REVIEW_MASTERY) {
      action = 'REVIEW';
      reason = `Mastery is ${Math.round(m * 100)}% — a review pass with practice questions will help.`;
    } else if (m < ADAPTIVE_STEP_CONFIG.PRACTICE_MASTERY) {
      action = 'PRACTICE';
      reason = `Mastery is ${Math.round(m * 100)}% — solidifying with a few more practice questions.`;
    } else {
      action = 'CHALLENGE';
      reason = `Mastery is ${Math.round(m * 100)}% — ready for harder application questions.`;
    }
  }

  res.json({
    success: true,
    action,
    reason,
    mastery: mastery
      ? { mastery: Number(mastery.mastery), attempts: Number(mastery.attempts), trend: mastery.trend, confidence: Number(mastery.confidence) }
      : null,
  });
});

/** Pull lesson (subtopic) titles out of a course content JSON blob, tolerating
 *  both the adaptive shape ({mainTopic: [{subtopics: [{title}]}]}) and the
 *  older sections shape ({sections: [{subtopics: [{title}]}]}). */
export function extractLessonTitles(content: string | null | undefined): string[] {
  if (!content) return [];
  try {
    const parsed = JSON.parse(content);
    // Web app saves a BARE ARRAY of topics; mobile saves {mainTopic: [...]} or
    // {sections: [...]}. Treat the array shape as a single topic collection.
    const collections: any[] = Array.isArray(parsed) ? [parsed] : Object.values(parsed ?? {});
    const titles: string[] = [];
    for (const col of collections) {
      if (!Array.isArray(col)) continue;
      for (const topic of col) {
        for (const s of topic?.subtopics ?? []) {
          if (typeof s?.title === 'string' && s.title.trim()) titles.push(s.title.trim());
        }
      }
    }
    // legacy sections shape
    for (const s of parsed?.sections ?? []) {
      for (const sub of s?.subtopics ?? []) {
        if (typeof sub?.title === 'string' && sub.title.trim()) titles.push(sub.title.trim());
      }
    }
    return [...new Set(titles)];
  } catch {
    return [];
  }
}

/**
 * Locate the learner's existing ConceptMastery row for a concept title across
 * subject spellings ("Statistics"/"Normal Distribution" both key rows whose
 * topic is "Normal Distribution"). Returns null when the learner has none.
 */
async function findExistingMastery(userId: string, subject: string, conceptTitle: string) {
  const norm = (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const target = norm(conceptTitle);
  if (!target) return null;
  const rows = await prisma.conceptMastery.findMany({
    where: { userId },
    orderBy: { updatedAt: 'desc' },
    take: 200,
  });
  const slugMatch = (text: string) => norm(text) === target || norm(text).endsWith(` ${target}`) || norm(text).startsWith(`${target} `);
  const match = rows.find((r) => slugMatch(r.topic) || slugMatch(r.subject));
  if (match) return getMastery(userId, match.conceptId);
  // No existing row: create the concept so future evidence lands consistently.
  const concept = await resolveOrCreateConcept({ subject, topic: subject, title: conceptTitle, source: 'course' });
  return getMastery(userId, concept.id);
}
