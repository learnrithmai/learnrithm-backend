/**
 * Course Bookmark Controller — BUG-035
 *
 * Per-user, server-side course bookmarks (they follow the user across
 * devices). Backed by the `CourseBookmark` model (userId + courseId,
 * @@unique([userId, courseId])). NOTE: the model has no Prisma relation to
 * Course (plain ObjectId columns), so the list endpoint joins manually.
 *
 * Endpoints (all mounted under /course, bearer auth via frontendSessionAuth):
 *   PUT    /course/:id/bookmark      → adds (idempotent upsert)  { bookmarked: true }
 *   DELETE /course/:id/bookmark      → removes (idempotent)      { bookmarked: false }
 *   GET    /course/bookmarks         → my bookmarked courses (SMALL payload)
 *   GET    /course/:id/bookmark      → { bookmarked } for one course
 *
 * Responses follow the course-controller conventions:
 *   { success, ... } / 404 { success: false, message: "Course not found" }
 *   / 403 { success: false, message: "Unauthorized" }
 */

import { Request, Response } from "express";
import prisma from "@/config/db/prisma";

interface AuthedUser {
  id: string;
  email: string;
}

/** Small course projection for the bookmarks list — deliberately excludes the
 *  `content` blob and `metadata` (the two potentially huge fields). */
const BOOKMARKED_COURSE_SELECT = {
  id: true,
  title: true,
  description: true,
  mainTopic: true,
  subtopic: true,
  contentType: true,
  difficulty: true,
  progress: true,
  completed: true,
  videoId: true,
  createdAt: true,
  updatedAt: true,
} as const;

/**
 * PUT /course/:id/bookmark — bookmark a course.
 * Idempotent: upserting on the (userId, courseId) unique pair never duplicates.
 */
export const addCourseBookmark = async (req: Request, res: Response): Promise<unknown> => {
  const user = req.user as AuthedUser;
  const { id } = req.params;

  const course = await prisma.course.findUnique({ where: { id } });
  if (!course) return res.status(404).json({ success: false, message: "Course not found" });
  if (course.userEmail !== user.email)
    return res.status(403).json({ success: false, message: "Unauthorized" });

  await prisma.courseBookmark.upsert({
    where: { userId_courseId: { userId: user.id, courseId: id } },
    update: {}, // nothing to change — already bookmarked
    create: { userId: user.id, courseId: id },
  });

  res.json({ success: true, bookmarked: true, message: "Course bookmarked" });
};

/**
 * DELETE /course/:id/bookmark — remove a bookmark.
 * Idempotent: deleteMany is a no-op when the pair is absent.
 */
export const removeCourseBookmark = async (req: Request, res: Response): Promise<unknown> => {
  const user = req.user as AuthedUser;
  const { id } = req.params;

  const row = await prisma.course.findUnique({ where: { id }, select: { userEmail: true } });
  if (!row) {
    res.status(404).json({ success: false, message: "Course not found" });
    return;
  }
  if (row.userEmail !== user.email) {
    res.status(403).json({ success: false, message: "Unauthorized" });
    return;
  }

  await prisma.courseBookmark.deleteMany({ where: { userId: user.id, courseId: id } });

  res.json({ success: true, bookmarked: false, message: "Bookmark removed" });
};

/**
 * GET /course/:id/bookmark — bookmark status for a single course.
 */
export const getCourseBookmarkStatus = async (req: Request, res: Response): Promise<unknown> => {
  const user = req.user as AuthedUser;
  const { id } = req.params;

  const row = await prisma.course.findUnique({ where: { id }, select: { userEmail: true } });
  if (!row) {
    res.status(404).json({ success: false, message: "Course not found" });
    return;
  }
  if (row.userEmail !== user.email) {
    res.status(403).json({ success: false, message: "Unauthorized" });
    return;
  }

  const bookmark = await prisma.courseBookmark.findUnique({
    where: { userId_courseId: { userId: user.id, courseId: id } },
    select: { id: true },
  });

  res.json({ success: true, bookmarked: !!bookmark });
};

/**
 * GET /course/bookmarks — the user's bookmarked courses, newest bookmark first.
 * Manual join (no Prisma relation between CourseBookmark and Course); payload
 * is the small projection above — no content blobs.
 */
export const listCourseBookmarks = async (req: Request, res: Response): Promise<unknown> => {
  const user = req.user as AuthedUser;

  const bookmarks = await prisma.courseBookmark.findMany({
    where: { userId: user.id },
    orderBy: { createdAt: "desc" },
    select: { courseId: true, createdAt: true },
  });

  const courseIds = bookmarks.map((b) => b.courseId);
  const courses =
    courseIds.length > 0
      ? await prisma.course.findMany({
          where: { id: { in: courseIds } },
          select: BOOKMARKED_COURSE_SELECT,
        })
      : [];
  const courseById = new Map(courses.map((c) => [c.id, c]));

  // A bookmark whose course row was deleted (courses are hard-deleted) is
  // dropped from the list rather than rendered as a ghost.
  const items = bookmarks.flatMap((b) => {
    const course = courseById.get(b.courseId);
    return course ? [{ bookmarkedAt: b.createdAt, course }] : [];
  });

  return res.json({ success: true, bookmarks: items, count: items.length });
};

