/**
 * Certificate + final-assessment endpoints.
 *
 *   GET  /course/:id/certificate/eligibility  what the learner still has to do
 *   POST /course/:id/assessment/start         AI-written final assessment
 *   POST /course/:id/assessment/submit        server-side grading
 *   POST /course/certificate/claim            issue (only when earned) + email
 *   GET  /course/certificate/verify           public check of a certificate id
 *
 * All rules live in services/certificate; these handlers only translate
 * between HTTP and those services.
 */
import { Request, Response } from "express";
import { certificateAward } from "@/services/xp/sourceAwards";
import { z } from "zod";
import prisma from "@/config/db/prisma";
import { sendEmail } from "@/utils/emailUtils";
import logger from "@/utils/chalkLogger";
import {
  CertificateNotEarnedError,
  certificateCourseName,
  certificateVerifyUrl,
  certificatePdfAttachment,
  findCertificate,
  getCertificateEligibility,
  issueCertificate,
  publicCertificateView,
  revokeCertificate,
  type CertificateCourse,
  type CertificateLearner,
} from "@/services/certificate/certificateService";
import {
  AssessmentError,
  attemptWindow,
  startAssessment,
  submitAssessment,
} from "@/services/certificate/assessmentService";

const COURSE_FIELDS = {
  id: true,
  title: true,
  mainTopic: true,
  originalCourseName: true,
  selectedSubtopics: true,
  content: true,
  userEmail: true,
} as const;

const isObjectId = (value: unknown): value is string => typeof value === "string" && /^[0-9a-fA-F]{24}$/.test(value);

/** The course (if the caller owns it) and the caller's account, or an HTTP answer. */
async function ownedCourse(
  req: Request,
  res: Response,
  courseId: unknown,
): Promise<{ course: CertificateCourse; learner: CertificateLearner } | null> {
  const user = req.user as { id: string; email: string };
  if (!isObjectId(courseId)) {
    res.status(404).json({ success: false, message: "Course not found" });
    return null;
  }
  const course = await prisma.course.findUnique({ where: { id: courseId }, select: COURSE_FIELDS });
  if (!course) {
    res.status(404).json({ success: false, message: "Course not found" });
    return null;
  }
  // Certificates are earned on your own course. A shared course has to be
  // studied from the learner's own copy.
  if (course.userEmail !== user.email) {
    res.status(403).json({
      success: false,
      code: "NOT_YOUR_COURSE",
      message: "Certificates are earned on your own courses. Create this course in your account to earn one.",
    });
    return null;
  }
  // The name printed on a certificate comes from the account, never the request.
  const account = await prisma.user.findUnique({ where: { id: user.id }, select: { id: true, email: true, name: true } });
  if (!account) {
    res.status(404).json({ success: false, message: "User not found" });
    return null;
  }
  return { course, learner: account };
}

function certificateEmail(name: string, courseName: string, certificateId: string, hasPdf = false): string {
  const url = certificateVerifyUrl(certificateId);
  const safe = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  return `<p>Hi ${safe(name)},</p><p>Congratulations! You passed the final assessment and earned your certificate for <strong>${safe(courseName)}</strong>.${hasPdf ? " Your certificate is attached as a PDF." : ""}</p><p><a href="${url}">View, download or share your certificate</a></p><p>Anyone you share that link with can confirm it is genuine.</p>`;
}

/** GET /course/:id/certificate/eligibility */
export const getCertificateEligibilityHandler = async (req: Request, res: Response) => {
  const owned = await ownedCourse(req, res, req.params.id);
  if (!owned) return;
  const [eligibility, certificate, attempts] = await Promise.all([
    getCertificateEligibility(owned.course, owned.learner),
    findCertificate(owned.course.id, owned.learner.id),
    attemptWindow(owned.course.id, owned.learner.id),
  ]);
  res.json({
    success: true,
    eligibility,
    attempts,
    certificate: certificate
      ? { id: certificate.certificateUUID, verifyUrl: `/certificates/verify?id=${encodeURIComponent(certificate.certificateUUID)}` }
      : null,
  });
};

function sendAssessmentError(res: Response, error: unknown): boolean {
  if (!(error instanceof AssessmentError)) return false;
  res.status(error.status).json({ success: false, code: error.code, message: error.message, ...error.details });
  return true;
}

/** POST /course/:id/assessment/start */
export const startAssessmentHandler = async (req: Request, res: Response) => {
  const owned = await ownedCourse(req, res, req.params.id);
  if (!owned) return;
  try {
    const assessment = await startAssessment(owned.course, owned.learner);
    res.json({ success: true, courseName: certificateCourseName(owned.course), ...assessment });
  } catch (error) {
    if (!sendAssessmentError(res, error)) throw error;
  }
};

const SubmitSchema = z.object({
  attemptToken: z.string().min(20).max(60000),
  answers: z.array(z.number().int().min(0).max(9).nullable()).max(50),
});

/** POST /course/:id/assessment/submit */
export const submitAssessmentHandler = async (req: Request, res: Response) => {
  const parsed = SubmitSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ success: false, code: "INVALID_ANSWERS", message: "Answer every question before submitting." });
  }
  const owned = await ownedCourse(req, res, req.params.id);
  if (!owned) return;
  try {
    const result = await submitAssessment(owned.course, owned.learner, parsed.data.attemptToken, parsed.data.answers);

    // A pass issues the certificate at once when everything else is in place.
    let certificate: { id: string; verifyUrl: string } | null = null;
    let eligibility = await getCertificateEligibility(owned.course, owned.learner);
    if (result.passed && eligibility.eligible) {
      const issued = await issueCertificate(owned.course, owned.learner);
      certificate = {
        id: issued.certificate.certificateUUID,
        verifyUrl: `/certificates/verify?id=${encodeURIComponent(issued.certificate.certificateUUID)}`,
      };
      if (issued.created) {
        const courseName = certificateCourseName(owned.course);
        void certificatePdfAttachment(issued.certificate.certificateUUID, courseName)
          .then((attachments) => sendEmail({
            to: owned.learner.email,
            from: "Peter from Learnrithm AI <noreply@learnrithm.com>",
            subject: `Your certificate for ${courseName}`,
            html: certificateEmail(issued.certificate.userName || "there", courseName, issued.certificate.certificateUUID, attachments.length > 0),
            attachments,
          }))
          .then(() => prisma.certificate.update({ where: { id: issued.certificate.id }, data: { emailSent: true } }))
          .catch((err) => logger.warn(`[Certificate] email failed: ${err instanceof Error ? err.message : String(err)}`));
      }
      eligibility = await getCertificateEligibility(owned.course, owned.learner);
    }
    res.json({ success: true, ...result, eligibility, certificate });
  } catch (error) {
    if (!sendAssessmentError(res, error)) throw error;
  }
};

const ClaimSchema = z.object({ courseId: z.string().min(1) }).passthrough();

/** POST /course/certificate/claim — issue the certificate if it is earned, and email it. */
export const claimCertificate = async (req: Request, res: Response) => {
  const parsed = ClaimSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "courseId is required" });
  const owned = await ownedCourse(req, res, parsed.data.courseId);
  if (!owned) return;

  try {
    const { certificate, created } = await issueCertificate(owned.course, owned.learner);
    const courseName = certificate.courseName || certificateCourseName(owned.course);
    void certificatePdfAttachment(certificate.certificateUUID, courseName)
      .then((attachments) => sendEmail({
        to: owned.learner.email,
        from: "Peter from Learnrithm AI <noreply@learnrithm.com>",
        subject: `Your certificate for ${courseName}`,
        html: certificateEmail(certificate.userName || "there", courseName, certificate.certificateUUID, attachments.length > 0),
        attachments,
      }))
      .then(() => prisma.certificate.update({ where: { id: certificate.id }, data: { emailSent: true } }))
      .catch((err) => logger.warn(`[Certificate] email failed: ${err instanceof Error ? err.message : String(err)}`));

    // XP for earning the certificate — once per certificate (a resend pays nothing).
    const award = await certificateAward(owned.learner.id, certificate.certificateUUID, parsed.data.courseId);
    res.json({
      success: true,
      award: award?.awarded ? award : null,
      message: created ? "Certificate issued and sent" : "Certificate resent successfully",
      verifyUrl: `/certificates/verify?id=${encodeURIComponent(certificate.certificateUUID)}`,
      certificateId: certificate.certificateUUID,
    });
  } catch (error) {
    if (error instanceof CertificateNotEarnedError) {
      return res.status(409).json({
        success: false,
        code: "CERTIFICATE_NOT_EARNED",
        message: "Finish every lesson and pass the final assessment to earn this certificate.",
        eligibility: error.eligibility,
      });
    }
    throw error;
  }
};

/** GET /course/certificate/verify — public. Never returns an email address. */
export const verifyCertificate = async (req: Request, res: Response) => {
  const id = typeof req.query.id === "string" ? req.query.id.trim() : "";
  if (!id || id.length > 80) return res.status(400).json({ success: false, valid: false, message: "Certificate ID is required" });

  const certificate = await prisma.certificate.findFirst({
    where: isObjectId(id) ? { OR: [{ id }, { certificateUUID: id }] } : { certificateUUID: id },
  });
  if (!certificate) return res.status(404).json({ success: false, valid: false, message: "Certificate not found" });

  const view = await publicCertificateView(certificate);
  res.json({
    success: true,
    valid: true,
    certificate: {
      id: view.id,
      issueDate: view.issueDate,
      courseName: view.courseName,
      courseSubject: view.courseSubject,
      learnerName: view.learnerName,
      grade: view.grade,
      issuer: view.issuer,
      verifyUrl: view.verifyUrl,
    },
    // Older clients read these two.
    user: { name: view.learnerName },
    course: { subject: view.courseSubject, title: view.courseName },
  });
};

/** DELETE /admin/certificates/:id — revoke (admin key). */
export const revokeCertificateHandler = async (req: Request, res: Response) => {
  const result = await revokeCertificate(String(req.params.id || ""));
  if (!result.revoked) return res.status(404).json({ success: false, message: "Certificate not found" });
  logger.info(`[Certificate] revoked ${req.params.id}`);
  res.json({ success: true, message: "Certificate revoked" });
};
