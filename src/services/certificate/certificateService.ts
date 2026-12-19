/**
 * Course certificates — the ONE place a certificate is issued, checked and
 * described.
 *
 * A certificate is earned, not claimed:
 *   1. every lesson of the course is completed, and
 *   2. the learner passed the course's final assessment, which is written and
 *      graded on the server (services/certificate/assessmentService.ts).
 *
 * Only the course's owner can earn one. The certificate id is derived from
 * (course, learner) with a server secret, so it cannot be guessed and a
 * learner can never hold two certificates for the same course: the unique
 * index on certificateUUID enforces it even under concurrent requests.
 *
 * No schema changes: assessment attempts are QuizResult rows tagged
 * quizType = COURSE_ASSESSMENT_TYPE with the course id. No client-facing
 * endpoint can write that tag.
 */
import crypto from "crypto";
import prisma from "@/config/db/prisma";
import { ENV } from "@/validations/envSchema";
import { countCompletedLessons, courseLessonRefs } from "@/services/course/progressSync";

export const COURSE_ASSESSMENT_TYPE = "course_assessment";
/** Percentage needed to pass the final assessment. */
export const ASSESSMENT_PASS_MARK = 70;

export interface CertificateCourse {
  id: string;
  title: string;
  mainTopic: string;
  originalCourseName?: string | null;
  selectedSubtopics?: string | null;
  /** Course content JSON: the real lesson list is read from it. */
  content?: string | null;
  userEmail: string;
}

export interface CertificateLearner {
  id: string;
  email: string;
  name?: string | null;
}

export interface CertificateEligibility {
  eligible: boolean;
  lessonsCompleted: number;
  lessonsTotal: number;
  lessonsDone: boolean;
  assessmentPassed: boolean;
  /** Best assessment score so far (0–100), or null when never attempted. */
  bestScore: number | null;
  passMark: number;
  /** A real name is on the account (it is printed on the certificate). */
  hasName: boolean;
  /** What is still missing, in the order the learner should do it. */
  missing: Array<"lessons" | "assessment" | "name">;
}

export class CertificateNotEarnedError extends Error {
  constructor(public eligibility: CertificateEligibility) {
    super("Certificate requirements are not met");
    this.name = "CertificateNotEarnedError";
  }
}

function secretKey(purpose: string): Buffer {
  return Buffer.from(crypto.hkdfSync("sha256", ENV.JWT_SECRET, "learnrithm-certificate", purpose, 32));
}

const BASE32 = "ABCDEFGHJKMNPQRSTVWXYZ23456789"; // no I, L, O, U, 0, 1

/**
 * Stable, unguessable certificate id for one learner on one course:
 * LR-XXXXX-XXXXX-XXXXX-XXXXX (about 98 bits from an HMAC).
 */
export function certificateIdFor(courseId: string, userId: string): string {
  const digest = crypto.createHmac("sha256", secretKey("certificate-id")).update(`${courseId}:${userId}`).digest();
  let out = "";
  for (let i = 0; i < 20; i++) out += BASE32[digest[i] % BASE32.length];
  return `LR-${out.slice(0, 5)}-${out.slice(5, 10)}-${out.slice(10, 15)}-${out.slice(15, 20)}`;
}

/** The lesson titles of a course (from its content; else its selected subtopics). */
export function courseLessons(course: Pick<CertificateCourse, "selectedSubtopics" | "content">): string[] {
  const refs = courseLessonRefs(course.content, course.selectedSubtopics);
  if (refs.length > 0) return refs.map((ref) => ref.title);
  return (course.selectedSubtopics ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * A name fit to print on a certificate: at least two letters, and not an
 * email address or its local part standing in for a name.
 */
export function printableName(name: string | null | undefined, email: string): string | null {
  const clean = (name ?? "").replace(/\s+/g, " ").trim();
  if (clean.length < 2 || clean.length > 80) return null;
  if (clean.includes("@")) return null;
  if (!/\p{L}.*\p{L}/u.test(clean)) return null;
  if (clean.toLowerCase() === email.split("@")[0].toLowerCase()) return null;
  return clean;
}

const SMALL_WORDS = new Set(["a", "an", "and", "as", "at", "but", "by", "for", "in", "of", "on", "or", "the", "to", "vs", "with"]);

/**
 * A course name as it should be printed. Learners often type the topic in
 * lower case ("photosynthesis"); a name with no capital letter at all is
 * given title case. Anything the learner capitalised themselves is kept.
 */
export function presentCourseName(name: string): string {
  const clean = (name || "").replace(/\s+/g, " ").trim();
  if (!clean || clean !== clean.toLowerCase()) return clean;
  return clean
    .split(" ")
    .map((word, i) => (i > 0 && SMALL_WORDS.has(word) ? word : word.charAt(0).toUpperCase() + word.slice(1)))
    .join(" ");
}

export function certificateCourseName(course: CertificateCourse): string {
  return presentCourseName(course.originalCourseName || course.mainTopic || course.title || "Course");
}

export async function getCertificateEligibility(
  course: CertificateCourse,
  learner: CertificateLearner,
): Promise<CertificateEligibility> {
  const lessons = courseLessons(course);
  const [completions, attempts] = await Promise.all([
    prisma.subtopicCompletion.findMany({
      where: { courseId: course.id, userEmail: learner.email, completed: true },
      select: { subtopic: true },
    }),
    prisma.quizResult.findMany({
      where: { userId: learner.id, courseId: course.id, quizType: COURSE_ASSESSMENT_TYPE, completed: true },
      select: { accuracy: true },
    }),
  ]);

  // The course's real lessons come from its content. A completion row marks
  // a lesson done by its title or the web viewer's older synthetic id, so a
  // lesson recorded twice (or under both forms) still counts once.
  const refs = courseLessonRefs(course.content, course.selectedSubtopics);
  const completedKeys = completions.map((c) => c.subtopic);
  let lessonsTotal: number;
  let lessonsCompleted: number;
  if (refs.length > 0) {
    lessonsTotal = refs.length;
    lessonsCompleted = countCompletedLessons(refs, completedKeys);
  } else {
    // Unreadable content: fall back to the selected-subtopic count.
    lessonsTotal = lessons.length;
    const distinct = new Set(completedKeys.map((k) => k.trim().toLowerCase())).size;
    lessonsCompleted = lessonsTotal ? Math.min(distinct, lessonsTotal) : distinct;
  }
  // A course with no lessons cannot be finished: lesson completion is what a
  // completion (and its XP) or a certificate stands for. Before this a
  // lesson-less course posted by a client counted as done at once (+150 XP).
  const lessonsDone = lessonsTotal > 0 && lessonsCompleted >= lessonsTotal;

  const bestScore = attempts.length ? Math.max(...attempts.map((a) => a.accuracy)) : null;
  const assessmentPassed = bestScore !== null && bestScore >= ASSESSMENT_PASS_MARK;
  const hasName = printableName(learner.name, learner.email) !== null;

  const missing: CertificateEligibility["missing"] = [];
  if (!lessonsDone) missing.push("lessons");
  if (!assessmentPassed) missing.push("assessment");
  if (!hasName) missing.push("name");

  return {
    eligible: missing.length === 0,
    lessonsCompleted,
    lessonsTotal,
    lessonsDone,
    assessmentPassed,
    bestScore: bestScore === null ? null : Math.round(bestScore),
    passMark: ASSESSMENT_PASS_MARK,
    hasName,
    missing,
  };
}

/** The learner's certificate for this course, if one was ever issued. */
export async function findCertificate(courseId: string, userId: string) {
  return prisma.certificate.findFirst({
    where: { OR: [{ certificateUUID: certificateIdFor(courseId, userId) }, { courseId, userId }] },
    orderBy: { issueDate: "asc" },
  });
}

/**
 * Issue the certificate if it is earned; return the existing one if already
 * issued. Throws CertificateNotEarnedError otherwise. Safe to call twice at
 * once: the second create hits the unique id and returns the first row.
 */
export async function issueCertificate(course: CertificateCourse, learner: CertificateLearner) {
  const existing = await findCertificate(course.id, learner.id);
  if (existing) return { certificate: existing, created: false };

  const eligibility = await getCertificateEligibility(course, learner);
  if (!eligibility.eligible) throw new CertificateNotEarnedError(eligibility);

  const certificateUUID = certificateIdFor(course.id, learner.id);
  try {
    const certificate = await prisma.certificate.create({
      data: {
        certificateUUID,
        userId: learner.id,
        userName: printableName(learner.name, learner.email) as string,
        userEmail: learner.email,
        courseId: course.id,
        courseName: certificateCourseName(course),
        courseSubject: course.mainTopic || "N/A",
        subtopicName: null,
        issueDate: new Date(),
        emailSent: false,
      },
    });
    return { certificate, created: true };
  } catch (error) {
    // Lost a race with a parallel request: the other one's row is the certificate.
    const raced = await prisma.certificate.findUnique({ where: { certificateUUID } });
    if (raced) return { certificate: raced, created: false };
    throw error;
  }
}

/** Where a certificate is verified: the web app, which serves the page publicly. */
export function certificateVerifyUrl(certificateId: string): string {
  const base = (process.env.CERTIFICATE_WEB_URL || ENV.MCP_WEB_APP_URL || "https://app.learnrithm.com").replace(/\/+$/, "");
  return `${base}/certificates/verify?id=${encodeURIComponent(certificateId)}`;
}

/**
 * The certificate PDF (rendered by the web app's public generate-pdf route),
 * as an email attachment. Empty when it can't be fetched: the email still
 * carries the view/download link, so a PDF hiccup never blocks the email.
 */
export async function certificatePdfAttachment(
  certificateId: string,
  courseName: string,
): Promise<Array<{ filename: string; content: Buffer; contentType: string }>> {
  const base = certificateVerifyUrl(certificateId).replace(/\/certificates\/verify.*$/, "");
  try {
    const res = await fetch(`${base}/api/certificates/generate-pdf?id=${encodeURIComponent(certificateId)}`, {
      signal: AbortSignal.timeout(20000),
    });
    const type = res.headers.get("content-type") || "";
    if (!res.ok || !type.includes("pdf")) return [];
    const content = Buffer.from(await res.arrayBuffer());
    if (content.length < 500) return [];
    const safe = courseName.replace(/[^\w\- ]+/g, "").trim().replace(/\s+/g, "-").slice(0, 60) || "course";
    return [{ filename: `Learnrithm-certificate-${safe}.pdf`, content, contentType: "application/pdf" }];
  } catch {
    return [];
  }
}

/**
 * What anyone holding a certificate id may see. Never the learner's email
 * address or any internal id.
 */
export async function publicCertificateView(certificate: {
  id: string;
  certificateUUID: string;
  userId: string;
  userName: string | null;
  courseId: string;
  courseName: string;
  courseSubject: string;
  issueDate: Date;
}) {
  let learnerName = (certificate.userName ?? "").trim();
  if (!learnerName || learnerName.includes("@")) {
    learnerName = "Learnrithm learner";
    try {
      const user = await prisma.user.findUnique({ where: { id: certificate.userId }, select: { name: true, email: true } });
      learnerName = (user && printableName(user.name, user.email)) || learnerName;
    } catch {
      // Legacy rows can hold an id that is not an ObjectId: keep the fallback.
    }
  }

  // The grade is the best passing assessment score; older certificates
  // (issued before assessments existed) have none.
  let grade: number | null = null;
  try {
    const attempts = await prisma.quizResult.findMany({
      where: { userId: certificate.userId, courseId: certificate.courseId, quizType: COURSE_ASSESSMENT_TYPE, completed: true },
      select: { accuracy: true },
    });
    const best = attempts.length ? Math.max(...attempts.map((a) => a.accuracy)) : null;
    grade = best !== null && best >= ASSESSMENT_PASS_MARK ? Math.round(best) : null;
  } catch {
    grade = null;
  }

  return {
    id: certificate.certificateUUID || certificate.id,
    learnerName,
    courseName: presentCourseName(certificate.courseName),
    courseSubject: certificate.courseSubject,
    issueDate: certificate.issueDate,
    grade,
    issuer: "Learnrithm AI",
    verifyUrl: certificateVerifyUrl(certificate.certificateUUID || certificate.id),
  };
}

/**
 * Revoke a certificate: it stops verifying at once. The passing assessment
 * results are removed too, so it cannot simply be claimed again; the learner
 * has to pass a new assessment.
 */
export async function revokeCertificate(certificateId: string): Promise<{ revoked: boolean; courseId?: string; userId?: string }> {
  const isObjectId = /^[0-9a-fA-F]{24}$/.test(certificateId);
  const certificate = await prisma.certificate.findFirst({
    where: isObjectId ? { OR: [{ id: certificateId }, { certificateUUID: certificateId }] } : { certificateUUID: certificateId },
  });
  if (!certificate) return { revoked: false };

  await prisma.certificate.deleteMany({ where: { courseId: certificate.courseId, userId: certificate.userId } });
  if (/^[0-9a-fA-F]{24}$/.test(certificate.courseId)) {
    await prisma.quizResult.deleteMany({
      where: { userId: certificate.userId, courseId: certificate.courseId, quizType: COURSE_ASSESSMENT_TYPE },
    });
  }
  return { revoked: true, courseId: certificate.courseId, userId: certificate.userId };
}
