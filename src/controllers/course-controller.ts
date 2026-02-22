import { Request, Response } from "express";
import prisma from "@/config/db/prisma";
import { z } from "zod";
import { v4 as uuidv4 } from "uuid";
import { sendEmail } from "@/utils/emailUtils";

// ─── Zod Schemas ──────────────────────────────────────────

const CreateCourseSchema = z.object({
  title: z.string().min(1),
  content: z.string().min(1),
  mainTopic: z.string().min(1),
  subtopic: z.string().min(1),
  contentType: z.string().optional().default("text"),
  difficulty: z.string().optional().default("medium"),
  originalCourseName: z.string().optional(),
  selectedSubtopics: z.string().optional(),
  courseIdentifier: z.string().optional(),
  videoId: z.string().nullable().optional(),
  description: z.string().optional(),
  metadata: z.any().optional(),
});

const UpdateCourseSchema = z.object({
  title: z.string().optional(),
  content: z.string().optional(),
  contentType: z.string().optional(),
  difficulty: z.string().optional(),
  originalCourseName: z.string().optional(),
  selectedSubtopics: z.string().optional(),
  courseIdentifier: z.string().optional(),
  videoId: z.string().nullable().optional(),
});

const ShareCourseSchema = z.object({
  isPublic: z.boolean(),
});

const ProgressSchema = z.object({
  progress: z.number().min(0).max(100),
});

const SubtopicCompleteSchema = z.object({
  subtopic: z.string().min(1),
  topics: z.string().optional().default(""),
});

const CertificateClaimSchema = z.object({
  courseId: z.string().min(1),
  subtopicName: z.string().optional(),
});

// ─── Helpers ──────────────────────────────────────────────

async function executeWithRetry<T>(fn: () => Promise<T>, maxRetries = 3, delay = 100): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      const msg = error instanceof Error ? error.message : "";
      if (msg.includes("deadlock") || msg.includes("write conflict")) {
        if (attempt < maxRetries) {
          await new Promise((r) => setTimeout(r, delay * Math.pow(2, attempt - 1)));
          continue;
        }
      }
      throw error;
    }
  }
  throw lastError;
}

// ─── Handlers ─────────────────────────────────────────────

/** GET /courses — list all courses for the authenticated user */
export const listCourses = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string };
  const courses = await prisma.course.findMany({
    where: { userEmail: user.email },
    orderBy: { updatedAt: "desc" },
  });
  res.json({ success: true, courses });
};

/** POST /courses — create (or upsert) a course */
export const createCourse = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string };
  const data = CreateCourseSchema.parse(req.body);

  // Check for existing course with same mainTopic + subtopic
  const existing = await prisma.course.findFirst({
    where: { mainTopic: data.mainTopic, subtopic: data.subtopic, userEmail: user.email },
  });

  if (existing) {
    const updatedCourse = await prisma.course.update({
      where: { id: existing.id },
      data: {
        title: data.title,
        content: data.content,
        contentType: data.contentType,
        difficulty: data.difficulty,
        originalCourseName: data.originalCourseName,
        selectedSubtopics: data.selectedSubtopics,
        courseIdentifier: data.courseIdentifier,
        videoId: data.videoId ?? existing.videoId ?? null,
      },
    });
    return res.json({ success: true, course: updatedCourse, message: "Course updated successfully" });
  }

  const course = await prisma.course.create({
    data: {
      title: data.title,
      content: data.content,
      contentType: data.contentType,
      mainTopic: data.mainTopic,
      subtopic: data.subtopic,
      difficulty: data.difficulty,
      userId: user.id,
      userEmail: user.email,
      originalCourseName: data.originalCourseName,
      selectedSubtopics: data.selectedSubtopics,
      courseIdentifier: data.courseIdentifier,
      videoId: data.videoId ?? null,
      description: data.description,
      metadata: data.metadata,
    },
  });
  res.status(201).json({ success: true, course, message: "Course created successfully" });
};

/** GET /courses/:id — get a single course (ownership-checked) */
export const getCourse = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string };
  const { id } = req.params;

  const course = await prisma.course.findUnique({ where: { id } });
  if (!course) return res.status(404).json({ success: false, message: "Course not found" });
  if (course.userEmail !== user.email) return res.status(403).json({ success: false, message: "Unauthorized" });

  res.json({ success: true, course });
};

/** PUT /courses/:id — update a course (with deadlock retry) */
export const updateCourse = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string };
  const { id } = req.params;
  const data = UpdateCourseSchema.parse(req.body);

  // Ownership check
  const course = await prisma.course.findUnique({ where: { id } });
  if (!course) return res.status(404).json({ success: false, message: "Course not found" });
  if (course.userEmail !== user.email) return res.status(403).json({ success: false, message: "Unauthorized" });

  const updatedCourse = await executeWithRetry(() =>
    prisma.course.update({
      where: { id },
      data: { ...data, videoId: data.videoId ?? null, updatedAt: new Date() },
    })
  );
  res.json({ success: true, course: updatedCourse, message: "Course updated successfully" });
};

/** DELETE /courses/:id — delete a course */
export const deleteCourse = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string };
  const { id } = req.params;

  const course = await prisma.course.findUnique({ where: { id } });
  if (!course) return res.status(404).json({ success: false, message: "Course not found" });
  if (course.userEmail !== user.email) return res.status(403).json({ success: false, message: "Unauthorized" });

  await prisma.course.delete({ where: { id } });
  res.json({ success: true, message: "Course deleted successfully" });
};

/** POST /courses/:id/progress — update course progress */
export const updateProgress = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string };
  const { id } = req.params;
  const { progress } = ProgressSchema.parse(req.body);

  const course = await prisma.course.findUnique({ where: { id } });
  if (!course) return res.status(404).json({ success: false, message: "Course not found" });
  if (course.userEmail !== user.email) return res.status(403).json({ success: false, message: "Unauthorized" });

  const normalizedProgress = Math.max(Math.min(Math.round(progress), 100), 0);
  const isComplete = normalizedProgress >= 100;

  const updatedCourse = await prisma.course.update({
    where: { id },
    data: { progress: normalizedProgress, completed: isComplete },
  });
  res.json({ success: true, course: updatedCourse, message: isComplete ? "Course completed!" : "Progress updated" });
};

/** POST /courses/:id/share — toggle public sharing */
export const toggleShare = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string };
  const { id } = req.params;
  const { isPublic } = ShareCourseSchema.parse(req.body);

  const course = await prisma.course.findUnique({ where: { id, userEmail: user.email } });
  if (!course) return res.status(404).json({ success: false, message: "Course not found or access denied" });

  let publicId = course.publicId;
  if (isPublic && !publicId) {
    // Generate unique publicId
    for (let i = 0; i < 5; i++) {
      const candidate = uuidv4();
      const existing = await prisma.course.findFirst({ where: { publicId: candidate }, select: { id: true } });
      if (!existing) { publicId = candidate; break; }
    }
    if (!publicId) throw new Error("Failed to generate unique public ID");
  }

  const updatedCourse = await prisma.course.update({
    where: { id },
    data: {
      isPublic,
      publicId: isPublic ? publicId : null,
      sharedAt: isPublic ? new Date() : null,
    },
  });
  res.json({ success: true, course: { id: updatedCourse.id, isPublic: updatedCourse.isPublic, publicId: updatedCourse.publicId } });
};

/** GET /courses/:id/subtopics — get subtopic completions with certificates */
export const getSubtopicCompletions = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string };
  const { id } = req.params;

  const course = await prisma.course.findUnique({ where: { id } });
  if (!course) return res.status(404).json({ success: false, message: "Course not found" });
  if (course.userEmail !== user.email) return res.status(403).json({ success: false, message: "Unauthorized" });

  const [subtopicCompletions, certificates] = await Promise.all([
    prisma.subtopicCompletion.findMany({
      where: { courseId: id, userEmail: user.email, completed: true },
    }),
    prisma.certificate.findMany({
      where: { courseId: id, userId: user.id },
    }),
  ]);

  const subtopicsWithCertificates = subtopicCompletions.map((c) => {
    const cert = certificates.find((ct) => ct.subtopicName === c.subtopic);
    return { ...c, certificateUUID: cert?.certificateUUID || null };
  });

  res.json({ success: true, subtopicCompletions: subtopicsWithCertificates });
};

/** GET /courses/:id/subtopic/completions — lightweight subtopic completion list */
export const getSubtopicCompletionList = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string };
  const { id } = req.params;

  const completions = await prisma.subtopicCompletion.findMany({
    where: { courseId: id, userEmail: user.email, completed: true },
    select: { subtopic: true, completed: true, createdAt: true },
    orderBy: { createdAt: "asc" },
  });
  res.json({ success: true, completions });
};

/** POST /courses/:id/subtopic/complete — mark subtopic as complete */
export const completeSubtopic = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string; name?: string };
  const { id } = req.params;
  const { subtopic, topics } = SubtopicCompleteSchema.parse(req.body);

  // Verify course ownership
  const course = await prisma.course.findUnique({ where: { id } });
  if (!course) return res.status(404).json({ success: false, message: "Course not found" });
  if (course.userEmail !== user.email) return res.status(403).json({ success: false, message: "Unauthorized" });

  // Upsert subtopic completion
  const existing = await prisma.subtopicCompletion.findFirst({
    where: { courseId: id, subtopic, userEmail: user.email },
  });

  let completion;
  if (existing) {
    if (existing.completed) {
      return res.json({ success: true, message: "Subtopic already completed", completion: existing });
    }
    completion = await prisma.subtopicCompletion.update({
      where: { id: existing.id },
      data: { completed: true, topics },
    });
  } else {
    completion = await prisma.subtopicCompletion.create({
      data: { courseId: id, subtopic, topics, userEmail: user.email, userId: user.id, completed: true, certificateGenerated: false },
    });
  }

  // Recalculate course progress
  const selectedSubtopics = course.selectedSubtopics ? course.selectedSubtopics.split(",").filter(Boolean) : [];
  if (selectedSubtopics.length > 0) {
    const completedCount = await prisma.subtopicCompletion.count({
      where: { courseId: id, userEmail: user.email, completed: true },
    });
    const newProgress = Math.min(Math.round((completedCount / selectedSubtopics.length) * 100), 100);
    const isComplete = newProgress >= 100;
    await prisma.course.update({
      where: { id },
      data: { progress: newProgress, completed: isComplete },
    });
  }

  res.json({ success: true, message: "Subtopic completed", completion });
};

/** POST /courses/:id/complete — mark course as complete + create certificate */
export const completeCourse = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string; name?: string };
  const { id } = req.params;

  const course = await prisma.course.findUnique({ where: { id } });
  if (!course) return res.status(404).json({ success: false, message: "Course not found" });
  if (course.userEmail !== user.email) return res.status(403).json({ success: false, message: "Unauthorized" });

  // Idempotent — if already completed, return early
  if (course.completed) {
    const existingCert = await prisma.certificate.findFirst({
      where: { courseId: id, userId: user.id },
    });
    return res.json({
      success: true,
      message: "Course already completed",
      certificateId: existingCert?.id,
      verifyUrl: existingCert ? `/certificates/verify?id=${existingCert.certificateUUID || existingCert.id}` : null,
    });
  }

  // Complete course and create certificate in a transaction
  const result = await prisma.$transaction(async (tx) => {
    const updatedCourse = await tx.course.update({
      where: { id },
      data: { completed: true, progress: 100 },
    });

    const certificateUUID = `LR-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 10).toUpperCase()}`;
    const courseName = course.originalCourseName || course.mainTopic || course.title;
    const userName = user.name || user.email.split("@")[0];

    // Check if certificate already exists
    const existingCert = await tx.certificate.findFirst({
      where: { courseId: id, userId: user.id },
    });

    const certificate = existingCert || (await tx.certificate.create({
      data: {
        certificateUUID,
        userId: user.id,
        userName,
        userEmail: user.email,
        courseId: id,
        courseName,
        courseSubject: course.mainTopic || "N/A",
        subtopicName: course.mainTopic || "N/A",
        issueDate: new Date(),
        emailSent: false,
      },
    }));

    return { course: updatedCourse, certificate };
  });

  res.json({
    success: true,
    message: "Course completed successfully",
    certificateId: result.certificate.id,
    verifyUrl: `/certificates/verify?id=${result.certificate.certificateUUID || result.certificate.id}`,
  });
};

/** POST /courses/fix-completion-status — fix courses with 100% progress but not marked complete */
export const fixCompletionStatus = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string };

  // Only fix user's own courses (security fix from original)
  const coursesToFix = await prisma.course.findMany({
    where: { progress: 100, completed: false, userEmail: user.email },
    select: { id: true, title: true, mainTopic: true },
  });

  const fixedCourses = [];
  for (const course of coursesToFix) {
    await prisma.course.update({ where: { id: course.id }, data: { completed: true } });

    // Create certificate if missing
    const existingCert = await prisma.certificate.findFirst({
      where: { courseId: course.id, userId: user.id },
    });
    if (!existingCert) {
      await prisma.certificate.create({
        data: {
          certificateUUID: `LR-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 10).toUpperCase()}`,
          userId: user.id,
          userName: user.email.split("@")[0],
          userEmail: user.email,
          courseId: course.id,
          courseName: course.mainTopic || course.title,
          courseSubject: course.mainTopic || "N/A",
          issueDate: new Date(),
          emailSent: false,
        },
      });
    }
    fixedCourses.push(course);
  }

  res.json({ success: true, fixedCount: fixedCourses.length, fixedCourses });
};

/** GET /courses/public/:publicId — get a public course (no auth) */
export const getPublicCourse = async (req: Request, res: Response) => {
  const { publicId } = req.params;

  const course = await prisma.course.findFirst({
    where: { publicId, isPublic: true },
    select: {
      id: true, title: true, description: true, mainTopic: true, subtopic: true,
      content: true, contentType: true, difficulty: true, selectedSubtopics: true,
      progress: true, completed: true, publicId: true, createdAt: true,
      userId: true, courseIdentifier: true, originalCourseName: true, videoId: true,
    },
  });

  if (!course) return res.status(404).json({ success: false, message: "Course not found" });

  // Get author info
  let author = null;
  if (course.userId) {
    const user = await prisma.user.findUnique({
      where: { id: course.userId },
      select: { name: true, image: true },
    });
    author = user;
  }

  res.json({ success: true, course, author });
};

/** GET /courses/share/:publicId — get shared course with topics */
export const getSharedCourse = async (req: Request, res: Response) => {
  const { publicId } = req.params;
  const topicId = req.query.topicId as string | undefined;

  const course = await prisma.course.findFirst({ where: { publicId, isPublic: true } });
  if (!course) return res.status(404).json({ success: false, message: "Course not found or not public" });

  // Get all related topics by courseIdentifier
  let topics: Array<{ id: string; title: string; mainTopic: string | null; subtopic: string | null }> = [];
  if (course.courseIdentifier) {
    topics = await prisma.course.findMany({
      where: { courseIdentifier: course.courseIdentifier, userEmail: course.userEmail },
      select: { id: true, title: true, mainTopic: true, subtopic: true },
      orderBy: { createdAt: "asc" },
    });
  }

  // Determine current topic
  let currentTopic = course;
  if (topicId) {
    const found = await prisma.course.findUnique({ where: { id: topicId } });
    if (found && found.courseIdentifier === course.courseIdentifier) {
      currentTopic = found;
    }
  }

  // Increment view count (fire-and-forget)
  prisma.course.update({ where: { id: currentTopic.id }, data: { viewCount: { increment: 1 } } }).catch(() => {});

  const appUrl = process.env.NEXT_PUBLIC_APP_URL || process.env.APP_URL || "https://learnrithm.com";

  res.json({
    success: true,
    course: {
      id: currentTopic.id,
      title: currentTopic.title,
      mainTopic: currentTopic.mainTopic,
      subtopic: currentTopic.subtopic,
      content: currentTopic.content,
      contentType: currentTopic.contentType,
      difficulty: currentTopic.difficulty,
      videoId: currentTopic.videoId,
    },
    topics: topics.map((t) => ({
      id: t.id,
      title: t.title,
      mainTopic: t.mainTopic,
      subtopic: t.subtopic,
      isCurrent: t.id === currentTopic.id,
    })),
    shareUrl: `${appUrl}/course/share/${publicId}`,
    originalCourseName: course.originalCourseName || course.mainTopic,
  });
};

/** GET /stats/user-courses — course + quiz stats */
export const getCourseStats = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string };

  const [totalCourses, completedCourses, quizResults] = await Promise.all([
    prisma.course.count({ where: { userEmail: user.email } }),
    prisma.course.count({ where: { userEmail: user.email, completed: true } }),
    prisma.quizResult.findMany({
      where: { userEmail: user.email },
      select: { score: true, totalQuestions: true },
    }),
  ]);

  const totalQuizzes = quizResults.length;
  const totalQuestions = quizResults.reduce((s, q) => s + (q.totalQuestions || 0), 0);
  const correctAnswers = quizResults.reduce((s, q) => s + (q.score || 0), 0);
  const averageScore = totalQuizzes > 0 && totalQuestions > 0 ? Math.round((correctAnswers / totalQuestions) * 100) : 0;

  res.json({
    success: true,
    stats: {
      totalCourses,
      completedCourses,
      incompleteCourses: totalCourses - completedCourses,
      totalQuizzes,
      totalQuestions,
      correctAnswers,
      averageScore,
    },
  });
};

/** POST /certificates/claim — claim (generate + email) a course certificate */
export const claimCertificate = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string; name?: string };
  const { courseId, subtopicName } = CertificateClaimSchema.parse(req.body);

  const course = await prisma.course.findUnique({
    where: { id: courseId },
    select: { id: true, title: true, mainTopic: true, originalCourseName: true, isPublic: true, publicId: true, userEmail: true },
  });
  if (!course) return res.status(404).json({ success: false, message: "Course not found" });

  // Allow if public OR owned by user
  if ((!course.isPublic || !course.publicId) && course.userEmail !== user.email) {
    return res.status(403).json({ success: false, message: "Certificate not available for this course" });
  }

  const dbUser = await prisma.user.findUnique({
    where: { email: user.email },
    select: { id: true, email: true, name: true },
  });
  if (!dbUser) return res.status(404).json({ success: false, message: "User not found" });

  // Check for existing certificate
  const existing = await prisma.certificate.findFirst({
    where: { courseId: course.id, userId: dbUser.id },
  });

  if (existing) {
    // Resend email for existing certificate
    const courseName = course.originalCourseName || course.mainTopic || course.title;
    void sendEmail({
      to: dbUser.email,
      from: "Peter from Learnrithm AI <noreply@learnrithm.com>",
      subject: `Your certificate for ${courseName}`,
      html: `<p>Hi ${dbUser.name || dbUser.email.split("@")[0]},</p><p>Your certificate for <strong>${courseName}</strong> is ready. Visit <a href="https://learnrithm.com/certificates/verify?id=${existing.certificateUUID || existing.id}">this link</a> to view and download it.</p>`,
    }).catch(() => {});

    const verifyId = existing.certificateUUID || existing.id;
    return res.json({
      success: true,
      message: "Certificate resent successfully",
      verifyUrl: `/certificates/verify?id=${verifyId}`,
      certificateId: existing.id,
    });
  }

  // Create new certificate
  const certificateUUID = `LR-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 10).toUpperCase()}`;
  const courseName = course.originalCourseName || course.mainTopic || course.title;
  const userName = user.name || user.email.split("@")[0];

  const certificate = await prisma.certificate.create({
    data: {
      certificateUUID,
      userId: dbUser.id,
      userName,
      userEmail: dbUser.email,
      courseId: course.id,
      courseName,
      courseSubject: course.mainTopic || "N/A",
      subtopicName: subtopicName || course.mainTopic || "N/A",
      issueDate: new Date(),
      emailSent: false,
    },
  });

  // Send email (fire-and-forget)
  sendEmail({
    to: dbUser.email,
    from: "Peter from Learnrithm AI <noreply@learnrithm.com>",
    subject: `Your certificate for ${courseName}`,
    html: `<p>Hi ${userName},</p><p>Congratulations! Your certificate for <strong>${courseName}</strong> is ready. Visit <a href="https://learnrithm.com/certificates/verify?id=${certificateUUID}">this link</a> to view and download it.</p>`,
  })
    .then(() => prisma.certificate.update({ where: { id: certificate.id }, data: { emailSent: true } }).catch(() => {}))
    .catch(() => {});

  res.json({
    success: true,
    message: "Certificate generated and sent",
    verifyUrl: `/certificates/verify?id=${certificateUUID}`,
    certificateId: certificate.id,
  });
};

/** GET /certificates/verify — public certificate verification */
export const verifyCertificate = async (req: Request, res: Response) => {
  const id = req.query.id as string;
  if (!id) return res.status(400).json({ success: false, message: "Certificate ID is required" });

  const isValidObjectId = /^[0-9a-fA-F]{24}$/.test(id);

  const certificate = isValidObjectId
    ? await prisma.certificate.findFirst({ where: { OR: [{ id }, { certificateUUID: id }] } })
    : await prisma.certificate.findFirst({ where: { certificateUUID: id } });

  if (!certificate) return res.status(404).json({ success: false, message: "Certificate not found" });

  // Backfill userName/userEmail if missing
  let userName = certificate.userName;
  let userEmail = certificate.userEmail;
  if (!userName || !userEmail) {
    const user = await prisma.user.findUnique({
      where: { id: certificate.userId },
      select: { name: true, email: true },
    });
    if (user) {
      userName = userName || user.name;
      userEmail = userEmail || user.email;
      prisma.certificate.update({
        where: { id: certificate.id },
        data: { userName, userEmail },
      }).catch(() => {});
    }
  }

  res.json({
    success: true,
    certificate: {
      id: certificate.certificateUUID || certificate.id,
      issueDate: certificate.issueDate,
      courseName: certificate.courseName,
      courseSubject: certificate.courseSubject,
      subtopicName: certificate.subtopicName,
    },
    user: { name: userName || "Student", email: userEmail || "Not available" },
    course: { subject: certificate.courseSubject, title: certificate.courseName },
  });
};

/** POST /feedback — submit feedback */
export const submitFeedback = async (req: Request, res: Response) => {
  const user = req.user as { id: string; email: string; name?: string };
  // Accept both Frontend naming (source/comment/sourceId) and legacy naming (type/message/page)
  const source = req.body.source || req.body.type;
  const comment = req.body.comment || req.body.message;
  const sourceId = req.body.sourceId || req.body.page || null;
  const rating = req.body.rating;

  if (!source || !comment) {
    return res.status(400).json({ success: false, error: "Source and comment are required" });
  }

  const feedback = await prisma.feedback.create({
    data: {
      source,
      comment,
      sourceId,
      rating: rating || 3,
      userId: user.id,
      email: user.email,
    },
  });

  res.json({ success: true, feedback });
};
