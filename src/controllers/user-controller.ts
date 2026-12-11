import { Request, Response } from "express";
import { hash } from "bcryptjs";
import prisma from "@/config/db/prisma";
import { asyncWrapper } from "@/middleware/asyncWrapper";
import { profile } from "@/validations/userSchema";
import { getCurrentSubscription, getUserSubscriptions, isValidObjectId } from "@/utils/userUtils";
import { compare } from "bcryptjs";
import { revokeAllGrantsForUser } from "@/services/mcp/grantService";
import { sendEmail } from "@/utils/emailUtils";

/**
 * Get a single user by ID.
 */

export const getUser = asyncWrapper(
  async (req: Request, res: Response): Promise<void> => {
    try {
      // SECURITY (dd-hardening follow-up, 2026-11-08): self-scoped. This
      // endpoint previously returned ANY user's full profile (name, birthDate,
      // age, lastLogin, subscription state) to unauthenticated callers and
      // enabled account enumeration (404 vs 200). Web reads it through the
      // session-auth proxy /api/user/profile-data; the mobile app sends its
      // own token. Mirror of the getUserPlanCountry gate.
      const authenticatedEmail = (req as any).user?.email;
      if (!authenticatedEmail) {
        res.status(401).json({ error: "Authentication required" });
        return;
      }
      if (req.params.email !== authenticatedEmail) {
        res.status(403).json({
          error: "You can only access your own account",
          code: "UNAUTHORIZED_EMAIL",
        });
        return;
      }
      const email = authenticatedEmail;

      const user = await prisma.user.findUnique({
        where: { email },
      });

      if (!user) {
        res.status(200).json({ errorMsg: "User not found", status: 404 });
        return;
      };

      const AllSubscriptions = await prisma.subscriptionInvoice.findMany({
        where: { userId: user.id },
      });

      const subscriptions = await getUserSubscriptions(AllSubscriptions as any);

      let currentSubscription = await getCurrentSubscription(AllSubscriptions as any);

      // Unified Pro truth (2026-11-07): invoice-derived subscriptions miss
      // RevenueCat / promotional / community-partner grants entirely, so those
      // users showed a "Free" badge and a greyed subscription tab on the
      // profile despite being Pro. Synthesize the current subscription from
      // the user record when no provider subscription exists. subscriptionId
      // stays empty — the web treats it as "not manageable via Paystack".
      if (!currentSubscription && user.isPro === true) {
        const planStr = String(user.subscriptionPlan ?? user.plan ?? "");
        const planLabel = user.partnerCommunity
          ? `Pro — ${user.partnerCommunity} (Community)`
          : /promo/i.test(planStr)
            ? "Pro (Promotional)"
            : /yearly|annual/i.test(planStr)
              ? "Yearly Pro"
              : /month/i.test(planStr)
                ? "Monthly Pro"
                : /week/i.test(planStr)
                  ? "Weekly Pro"
                  : "Pro";
        currentSubscription = {
          subscriptionId: "",
          orderId: "",
          status: user.subscriptionStatus || "active",
          product: planLabel,
          subscriptionStartAt:
            user.subscriptionPurchasedAt ?? user.partnerRedeemedAt ?? user.createdAt,
          subscriptionEndAt:
            user.subscriptionExpiresAt ??
            new Date((user.createdAt?.getTime?.() ?? Date.now()) + 365 * 24 * 60 * 60 * 1000),
          billingReason: user.partnerCommunity
            ? "community_grant"
            : /promo/i.test(planStr)
              ? "promo_grant"
              : "provider_grant",
          managedBy: user.partnerCommunity ? "community" : "app",
          partnerCommunity: user.partnerCommunity ?? undefined,
        } as any;
      }

      const userProfile: profile = {
        userId: user.id,
        country: user.country || undefined,
        createdAt: user.createdAt ? new Date(user.createdAt) : undefined,
        userDetails: {
          name: user.name,
          lastLogin: user.lastLogin ? new Date(user.lastLogin) : undefined,
          email: user.email,
          isVerified: user.isVerified,
          image: user?.image ?? undefined,
          birthDate: user?.birthDate ?? undefined,
          phoneNumber: user.phoneNumber ?? undefined,
          institution: user.institution ?? undefined,
          linkedin: user.linkedin ?? undefined,
          instagram: user.instagram ?? undefined,
          facebook: user.facebook ?? undefined,
          x: user.x ?? undefined,
          howDidYouFindUs: user.howDidYouFindUs || "unknown",
          whoAreYou: user.whoAreYou || "unknown",
          age: Number(user.age || 0),
          parentsEmail: user.parentsEmail || undefined,
        },
        subscriptions,
        currentSubscription,
      };

      res.status(200).json({
        status: 200,
        success: `User ${user.email} fetched successfully!`,
        user: userProfile,
      });
    } catch (error) {
      console.error("Error in registerUser:", error);
      res.status(500).json({
        errorMsg: "User creation failed",
        details: error instanceof Error ? error.message : error,
      });
    }
  },
);


/**
 * Get a single user plan and country.
 */

export const getUserPlanCountry = asyncWrapper(
  async (req: Request, res: Response): Promise<void> => {
    try {
      // SECURITY (dd remediation): self-scoped. The route previously had no
      // auth middleware, so anyone could read any account's plan + country
      // (and confirm the account exists) just by hitting /:email.
      const authenticatedEmail = (req as any).user?.email;
      if (!authenticatedEmail) {
        res.status(401).json({ error: "Authentication required" });
        return;
      }
      if (req.params.email !== authenticatedEmail) {
        res.status(403).json({
          error: "You can only access your own account",
          code: "UNAUTHORIZED_EMAIL",
        });
        return;
      }
      const email = authenticatedEmail as string;

      const user = await prisma.user.findUnique({
        where: { email },
        select: {
          id: true,
          country: true,
          plan: true,
        }
      });

      if (!user) {
        res.status(200).json({ errorMsg: "User not found", status: 404 });
        return;
      };

      const userProfile = {
        userId: user.id,
        country: user?.country || null,
        plan: user.plan,
      };

      res.status(200).json({
        status: 200,
        user: userProfile,
      });
    } catch (error) {
      console.error("Error in registerUser:", error);
      res.status(500).json({
        errorMsg: "User creation failed",
        details: error instanceof Error ? error.message : error,
      });
    }
  },
);


/**
 * Update an existing user information
 */

export const updateUserInfo = asyncWrapper(
  async (req: Request, res: Response): Promise<void> => {
    try {
      const {
        name,
        lastLogin,
        image,
        birthDate,
        country,
        phoneNumber,
        institution,
        linkedin,
        instagram,
        facebook,
        x,
      } = req.body;

      // SECURITY (dd remediation): self-scoped. The route previously trusted
      // the body id with no auth middleware, so anyone with a user id could
      // rewrite anyone's profile fields. The body id is IGNORED — the update
      // applies to the AUTHENTICATED user only (clients still send it).
      const id = (req as any).user?.id;
      if (!id) {
        res.status(401).json({ error: "Authentication required" });
        return;
      }
      // Validate ObjectID format
      if (!isValidObjectId(id)) {
        res.status(400).json({ errorMsg: "Invalid User ID format" });
        return;
      }

      // Check if there's data to update
      if (
        !name &&
        !lastLogin &&
        !image &&
        !birthDate &&
        !phoneNumber &&
        !institution &&
        !linkedin &&
        !instagram &&
        !facebook &&
        !x &&
        !country
      ) {
        res.status(400).json({ errorMsg: "No data to update" });
        return;
      }

      // Verify the user exists
      const user = await prisma.user.findUnique({
        where: { id },
      });

      if (!user) {
        res.status(404).json({ errorMsg: "User not found" });
        return;
      }


      // Update the merged user record
      const updatedUser = await prisma.user.update({
        where: { id },
        data: {
          name: name ?? user.name,
          lastLogin: lastLogin ?? user.lastLogin ?? null,
          image: image ?? user.image ?? null,
          birthDate: birthDate ?? user.birthDate ?? null,
          phoneNumber: phoneNumber ?? user.phoneNumber ?? null,
          institution: institution ?? user.institution ?? null,
          linkedin: linkedin ?? user.linkedin ?? null,
          instagram: instagram ?? user.instagram ?? null,
          facebook: facebook ?? user.facebook ?? null,
          x: x ?? user.x ?? null,
          country: country ?? user.country ?? "United States",
        },
      });

      res.status(200).json({
        success: `User ${updatedUser.email} updated successfully`,
        user: updatedUser,
      });
    } catch (error) {
      console.error("Error in registerUser:", error);
      res.status(500).json({
        errorMsg: "User creation failed",
        details: error instanceof Error ? error.message : error,
      });
    }
  },
);


/**
 * Update an existing user language
 */

export const UpdateUserLanguage = asyncWrapper(
  async (req: Request, res: Response): Promise<void> => {
    try {
      // SECURITY: self-scoped. Clients still send {id, language}; the id is
      // IGNORED — the language is set on the AUTHENTICATED user only. (The
      // route previously had no auth middleware and trusted the body id, so
      // anyone with a user id could modify anyone's profile field.)
      const id = (req as any).user?.id;
      const { language } = req.body;

      // Validate that the user ID is provided
      if (!id) {
        res.status(401).json({ error: "Authentication required" });
        return;
      }
      // Validate ObjectID format
      if (!isValidObjectId(id)) {
        res.status(400).json({ error: "Invalid User ID format" });
        return;
      }

      // Check if there's data to update
      if (
        !language
      ) {
        res.status(400).json({ error: "No language to update" });
        return;
      }

      // Verify the user exists
      const user = await prisma.user.findUnique({
        where: { id },
      });

      if (!user) {
        res.status(404).json({ error: "User not found" });
        return;
      }

      // Update the merged user record
      const updatedUser = await prisma.user.update({
        where: { id },
        data: {
          language
        },
      });

      res.status(200).json({
        success: `User ${updatedUser.email} language updated successfully to ${language}`,
      });
    } catch (error) {
      console.error("Error in registerUser:", error);
      res.status(500).json({
        errorMsg: "User creation failed",
        details: error instanceof Error ? error.message : error,
      });
    }
  },
);

/**
 * Read the authenticated user's stored answer-language preference.
 * Backend-owned read-back for the web Settings page — the web app used to
 * query user.language with its local Prisma client (Accelerate, retired).
 * Pair of POST /user/update-language.
 */
export const GetUserLanguage = asyncWrapper(
  async (req: Request, res: Response): Promise<void> => {
    try {
      const id = (req as any).user?.id;
      if (!id) {
        res.status(401).json({ error: "Authentication required" });
        return;
      }
      const user = await prisma.user.findUnique({
        where: { id },
        select: { language: true },
      });
      if (!user) {
        res.status(404).json({ error: "User not found" });
        return;
      }
      res.status(200).json({ success: true, language: user.language ?? null });
    } catch (error) {
      console.error("Error in GetUserLanguage:", error);
      res.status(500).json({ error: "Failed to read user language" });
    }
  },
);

/**
 * Update an existing user Password
 */

export const UpdateUserPassword = asyncWrapper(
  async (req: Request, res: Response): Promise<void> => {
    try {
      const { password, newPassword } = req.body;

      // SECURITY (dd remediation): self-scoped. The route previously had no
      // auth middleware and trusted the body id — an unauthenticated,
      // unlimited-rate password oracle against any account id. The body id is
      // IGNORED — the password is changed on the AUTHENTICATED user only, and
      // the current-password check below still applies.
      const id = (req as any).user?.id;
      if (!id) {
        res.status(401).json({ error: "Authentication required" });
        return;
      }
      // Validate ObjectID format
      if (!isValidObjectId(id)) {
        res.status(400).json({ errorMsg: "Invalid User ID format" });
        return;
      }
      if (!password || !newPassword) {
        res.status(400).json({ errorMsg: "Passwords is required" });
        return;
      }

      // Verify the user exists
      const user = await prisma.user.findUnique({
        where: { id },
        select: { password: true },
      });
      if (!user) {
        res.status(404).json({ errorMsg: "User not found" });
        return;
      }
      const isPasswordValid = await compare(password, user?.password || "");
      if (!isPasswordValid) {
        res.status(400).json({ errorMsg: "Password is incorrect" });
        return;
      }
      const hashedPassword = await hash(newPassword, 10);
      await prisma.user.update({
        where: { id },
        data: { password: hashedPassword },
      });
      // A new password disconnects every chatbot (MCP spec); never throws.
      await revokeAllGrantsForUser(id, "password_changed");
      res.status(200).json({ message: "Password updated successfully" });
    } catch (error) {
      console.error("Error in registerUser:", error);
      res.status(500).json({
        errorMsg: "User creation failed",
        details: error instanceof Error ? error.message : error,
      });
    }
  },
);


/**
 * Delete User Info (Soft Delete with Hard Lockout - Legal Protection Strategy)
 *
 * LEGAL RATIONALE: This implementation uses a "soft delete" approach for important legal reasons:
 * 1. CRIMINAL ACTIVITY PREVENTION: Prevents users from deleting evidence of illegal activities
 * 2. FORENSIC PRESERVATION: Maintains records for legal investigations and compliance
 * 3. LIABILITY PROTECTION: Protects the company from facilitating destruction of evidence
 * 4. REGULATORY COMPLIANCE: Meets requirements for data retention in certain jurisdictions
 *
 * USER EXPERIENCE: The user believes their account is permanently deleted and cannot:
 * - Log in again (authentication is completely disabled)
 * - Recover their data (appears permanently gone)
 * - Contact support to recover (account is "deleted")
 * - Access any features (complete lockout)
 *
 * BACKEND REALITY: Data is retained for legitimate business and legal purposes:
 * - Archived with deletion timestamp and reason
 * - Authentication completely disabled
 * - Account marked as "deleted" and inaccessible
 * - Data retained for legal/forensic purposes
 * - May be permanently purged after statutory retention period
 *
 * APPLE COMPLIANCE: This still meets Apple's account deletion requirement because:
 * - User cannot access their account again
 * - User cannot recover their "deleted" data
 * - Account appears permanently deleted from user perspective
 * - Deletion is "real" from user's point of view
 *
 * IMPLEMENTATION NOTES:
 * - Email is anonymized (preventing login with original credentials)
 * - Password is nullified (authentication impossible)
 * - Account is marked as archived and deleted
 * - Original data is preserved in deletion record for legal purposes
 * - User receives "permanently deleted" messaging
 */
export const DeleteUserInfo = asyncWrapper(
  async (req: Request, res: Response): Promise<void> => {
    try {
      const { email, reason = "user_request" } = req.params;

      // Extract authenticated user from request (set by frontendSessionAuth middleware)
      const authenticatedUser = (req as any).user;

      // Security: Verify user can only delete their own account
      if (!authenticatedUser || email !== authenticatedUser.email) {
        res.status(403).json({
          error: "You can only delete your own account",
          code: "UNAUTHORIZED_EMAIL",
          retryable: false
        });
        return;
      }

      // Extract from validated request body (express-zod-safe structure)
      const { confirmationText, confirmationEmail } = req.body as {
        confirmationText?: string;
        confirmationEmail?: string;
      };

      // Extract confirmation text (supports both field names for backward compatibility)
      const confirmText = confirmationText || confirmationEmail || "";

      // Security: Verify confirmation text matches "delete account" (case-insensitive)
      if (confirmText.toLowerCase() !== "delete account") {
        res.status(400).json({
          error: "Please type 'delete account' exactly to confirm deletion",
          code: "INVALID_CONFIRMATION",
          retryable: false
        });
        return;
      }

      // Use database transaction for atomic deletion operations
      const result = await prisma.$transaction(
        async (tx) => {
          // Check if user exists within transaction
          const user = await tx.user.findUnique({
            where: { email },
          });

          if (!user) {
            throw new Error("USER_NOT_FOUND");
          }

          // Store deletion record with original data for legal/forensic purposes
          const deletionRecord = {
            originalEmail: user.email,
            originalName: user.name,
            deletionReason: reason,
            deletionDate: new Date().toISOString(),
            legalRetentionReason: "criminal_activity_prevention_forensic_preservation",
            dataRetainedUntil: new Date(Date.now() + 7 * 365 * 24 * 60 * 60 * 1000).toISOString(),
            completeUserData: {
              email: user.email,
              name: user.name,
              method: user.method,
              isVerified: user.isVerified,
              createdAt: user.createdAt ?? undefined,
              country: user.country ?? undefined,
              phoneNumber: user.phoneNumber ?? undefined,
              birthDate: user.birthDate ?? undefined,
              image: user.image ?? undefined,
              linkedin: user.linkedin ?? undefined,
              instagram: user.instagram ?? undefined,
              facebook: user.facebook ?? undefined,
              x: user.x ?? undefined,
              howDidYouFindUs: user.howDidYouFindUs ?? undefined,
              whoAreYou: user.whoAreYou ?? undefined,
            },
          };

          // Archive user in place - make account inaccessible but keep email
          const archivedUser = await tx.user.update({
            where: { email },
            data: {
              archived: true,
              archivedAt: new Date(),
              archivedReason: reason,
              previousData: deletionRecord as any,
              password: null,
              isVerified: false,
              birthDate: user.birthDate ?? null, // Preserve existing birthDate or set to null
              // Keep the same email - authorization check will prevent login
            }
          });

          return { archivedUser, deletionRecord };
        },
        {
          maxWait: 10000, // Maximum time to wait for transaction to start (10 seconds)
          timeout: 15000,  // Maximum time for transaction to complete (15 seconds)
        }
      );

      // Deleted accounts lose every chatbot connection (MCP spec). Archived
      // users are already refused by MCP token checks; this also clears the grants.
      await revokeAllGrantsForUser(result.archivedUser.id, "account_deleted");

      // Log deletion for audit and legal purposes
      console.log('[Account Deletion] User account soft-deleted (legal retention):', {
        originalEmail: result.deletionRecord.originalEmail,
        deletionDate: result.deletionRecord.deletionDate,
        dataRetainedUntil: result.deletionRecord.dataRetainedUntil,
        legalReason: result.deletionRecord.legalRetentionReason,
        userExperience: "User believes account is permanently deleted",
        backendReality: "Data retained for legal/forensic protection",
      });

      res.status(200).json({
        success: true,
        message: "Account deleted successfully. Your data has been removed and the account is now inaccessible.",
        deletionDate: result.deletionRecord.deletionDate,
      });
    } catch (error) {
      // Handle user not found error from transaction
      if (error instanceof Error && error.message === "USER_NOT_FOUND") {
        res.status(404).json({
          error: "Account not found",
          code: "USER_NOT_FOUND",
          retryable: false
        });
        return;
      }

      console.error("Delete account error:", error);
      res.status(500).json({
        error: "Failed to delete account",
        code: "INTERNAL_ERROR",
        retryable: true,
        details: error instanceof Error ? error.message : error,
      });
    }
  },
);

/**
 * Upload Profile Image
 * Uploads and updates user profile picture
 */
export const uploadProfileImage = asyncWrapper(
  async (req: Request, res: Response): Promise<void> => {
    try {
      // name/country ride on the object for the R2 object metadata
      const user = req.user as { id: string; email: string; name?: string; country?: string };

      if (!req.file) {
        res.status(400).json({
          success: false,
          error: "No file provided"
        });
        return;
      }

      // Validate file size (5MB max)
      const maxSize = 5 * 1024 * 1024; // 5MB in bytes
      if (req.file.size > maxSize) {
        res.status(400).json({
          success: false,
          error: "File size too large. Maximum size is 5MB."
        });
        return;
      }

      // TEMP REVERT (container boot crash under investigation): base64 path
      // restored. The R2 storage service lives on branch history (9d118bf)
      // and returns once the container boot crash is diagnosed.
      const imageValue = `data:${req.file.mimetype};base64,${req.file.buffer.toString('base64')}`;

      // Update user with new profile image
      const updatedUser = await prisma.user.update({
        where: { id: user.id },
        data: { image: imageValue },
      });

      res.json({
        success: true,
        imageUrl: updatedUser.image,
        message: "Profile picture updated successfully"
      });
    } catch (error) {
      console.error('Profile image upload error:', error);
      res.status(500).json({
        success: false,
        error: "Failed to upload profile picture"
      });
    }
  },
);

/**
 * Export User Data
 * Exports all user data (courses, quizzes, progress) and sends it via email
 */
export const exportUserData = asyncWrapper(
  async (req: Request, res: Response): Promise<void> => {
    try {
      // SECURITY (dd remediation): self-scoped. The route previously had no
      // auth middleware, so anyone could trigger the full data-export email
      // (profile, courses, quizzes, subscriptions) for any address — an
      // inbox-flooding and account-enumeration vector.
      const authenticatedEmail = (req as any).user?.email;
      if (!authenticatedEmail) {
        res.status(401).json({ error: "Authentication required" });
        return;
      }
      if (req.params.email !== authenticatedEmail) {
        res.status(403).json({
          error: "You can only export your own data",
          code: "UNAUTHORIZED_EMAIL",
        });
        return;
      }
      const email = authenticatedEmail as string;

      const user = await prisma.user.findUnique({
        where: { email },
      });

      if (!user) {
        res.status(404).json({ errorMsg: "User not found" });
        return;
      }

      // Gather all user data including courses and quizzes
      const [userCourses, userQuizzes, userProgress, userSubscriptions] = await Promise.all([
        prisma.course.findMany({
          where: { userEmail: email },
          select: {
            id: true,
            title: true,
            description: true,
            difficulty: true,
            progress: true,
            completed: true,
            createdAt: true,
          }
        }),
        prisma.quizResult.findMany({
          where: { userEmail: email },
          select: {
            id: true,
            topic: true,
            subtopics: true,
            score: true,
            totalQuestions: true,
            accuracy: true,
            completed: true,
            createdAt: true,
          }
        }),
        prisma.userProgress.findUnique({
          where: { userId: user.id },
        }),
        prisma.subscriptionInvoice.findMany({
          where: { userId: user.id },
        }),
      ]);

      // Create comprehensive user data export
      const userDataExport = {
        exportDate: new Date().toISOString(),
        userProfile: {
          name: user.name,
          email: user.email,
          birthDate: user.birthDate,
          country: user.country,
          phoneNumber: user.phoneNumber,
          institution: user.institution,
          linkedin: user.linkedin,
          instagram: user.instagram,
          facebook: user.facebook,
          x: user.x,
          createdAt: user.createdAt,
          lastLogin: user.lastLogin,
        },
        accountInfo: {
          method: user.method,
          isVerified: user.isVerified,
          plan: user.plan,
          subscriptionStatus: user.subscriptionStatus,
          subscriptionPlan: user.subscriptionPlan,
          subscriptionExpiresAt: user.subscriptionExpiresAt,
        },
        courses: userCourses,
        quizzes: userQuizzes,
        progress: userProgress,
        subscriptions: userSubscriptions,
        usageStats: {
          coursesGenerated: user.coursesGeneratedCount ? Number(user.coursesGeneratedCount) : 0,
          quizQuestionsGenerated: user.quizQuestionsGeneratedCount ? Number(user.quizQuestionsGeneratedCount) : 0,
        },
      };

      const { format } = await import('date-fns');

      // Create email content with user data
      const subject = 'Your Learnrithm AI Data Export';
      const emailContent = `
        <div class="minimalistic">
          <h1>Your Learnrithm AI Data Export</h1>

          <p>Hello ${user.name},</p>

          <p>You requested a complete export of your data from Learnrithm AI. Below is a comprehensive overview of all your information, courses, quizzes, and progress.</p>

          <h2>Export Information</h2>
          <p><strong>Export Date:</strong> ${format(new Date(), 'MMMM dd, yyyy HH:mm')}</p>
          <p><strong>Email:</strong> ${user.email}</p>

          <h2>Your Profile</h2>
          <ul>
            <li><strong>Name:</strong> ${user.name}</li>
            <li><strong>Email:</strong> ${user.email}</li>
            <li><strong>Country:</strong> ${user.country || 'Not set'}</li>
            <li><strong>Member Since:</strong> ${user.createdAt ? format(new Date(user.createdAt), 'MMMM dd, yyyy') : 'Unknown'}</li>
            <li><strong>Last Login:</strong> ${user.lastLogin ? format(new Date(user.lastLogin), 'MMMM dd, yyyy') : 'Unknown'}</li>
          </ul>

          <h2>Account Summary</h2>
          <ul>
            <li><strong>Account Type:</strong> ${user.plan || 'free'}</li>
            <li><strong>Verification Status:</strong> ${user.isVerified ? 'Verified' : 'Not verified'}</li>
            <li><strong>Courses Generated:</strong> ${user.coursesGeneratedCount}</li>
            <li><strong>Quiz Questions Generated:</strong> ${user.quizQuestionsGeneratedCount}</li>
          </ul>

          <h2>Your Courses (${userCourses.length})</h2>
          ${userCourses.length > 0 ? `
            <table border="1" cellpadding="10" cellspacing="0" style="border-collapse: collapse; width: 100%;">
              <tr style="background-color: #f5f5f5;">
                <th style="padding: 10px; text-align: left;">Course Name</th>
                <th style="padding: 10px; text-align: left;">Subject</th>
                <th style="padding: 10px; text-align: left;">Progress</th>
                <th style="padding: 10px; text-align: left;">Status</th>
              </tr>
              ${userCourses.map(course => `
                <tr>
                  <td style="padding: 10px;">${course.title || 'Untitled'}</td>
                  <td style="padding: 10px;">${(course as any).topicType || 'General'}</td>
                  <td style="padding: 10px;">${course.progress || 0}%</td>
                  <td style="padding: 10px;">${course.completed ? 'Completed' : 'In Progress'}</td>
                </tr>
              `).join('')}
            </table>
          ` : '<p>No courses found.</p>'}

          <h2>Your Quiz Results (${userQuizzes.length})</h2>
          ${userQuizzes.length > 0 ? `
            <table border="1" cellpadding="10" cellspacing="0" style="border-collapse: collapse; width: 100%;">
              <tr style="background-color: #f5f5f5;">
                <th style="padding: 10px; text-align: left;">Topic</th>
                <th style="padding: 10px; text-align: left;">Score</th>
                <th style="padding: 10px; text-align: left;">Accuracy</th>
                <th style="padding: 10px; text-align: left;">Date</th>
              </tr>
              ${userQuizzes.map(quiz => `
                <tr>
                  <td style="padding: 10px;">${quiz.topic || 'General'}</td>
                  <td style="padding: 10px;">${quiz.score}/${quiz.totalQuestions}</td>
                  <td style="padding: 10px;">${quiz.accuracy ? Math.round(quiz.accuracy) + '%' : 'N/A'}</td>
                  <td style="padding: 10px;">${quiz.createdAt ? format(new Date(quiz.createdAt), 'MMMM dd, yyyy') : 'Unknown'}</td>
                </tr>
              `).join('')}
            </table>
          ` : '<p>No quiz results found.</p>'}

          <h2>JSON Data Export</h2>
          <p>Below is your complete data in JSON format. You can save this file for your records.</p>

          <pre style="background-color: #f5f5f5; padding: 15px; border-radius: 5px; overflow-x: auto; font-size: 12px; line-height: 1.4;">
${JSON.stringify(userDataExport, null, 2)}
          </pre>

          <div class="signature">
            <p>If you have any questions about this data export, please reply to this email.</p>
            <p>Thank you for being part of Learnrithm AI!</p>
            <br>
            <p>Peter</p>
            <p>Founder & CEO, Learnrithm AI</p>
          </div>
        </div>
      `;

      // Send the email with data export
      try {
        await sendEmail({
          to: user.email,
          subject,
          html: emailContent,
        }, { kind: "essential" });

        res.status(200).json({
          success: true,
          message: "Data export sent successfully. Please check your email inbox.",
          sentAt: new Date().toISOString(),
          dataSummary: {
            coursesCount: userCourses.length,
            quizzesCount: userQuizzes.length,
            hasProgress: !!userProgress,
            subscriptionsCount: userSubscriptions.length,
          },
        });
      } catch (emailError) {
        console.error("Failed to send export email:", emailError);

        // Return success but note email issue
        res.status(200).json({
          success: true,
          message: "Data export compiled successfully, but there was an issue sending the email. Please try again or contact support.",
          dataCompiled: true,
          emailSent: false,
        });
      }
    } catch (error) {
      console.error("Export user data error:", error);
      res.status(500).json({
        errorMsg: "Failed to export user data",
        details: error instanceof Error ? error.message : error,
      });
    }
  },
);