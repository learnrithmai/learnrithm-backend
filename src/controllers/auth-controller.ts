import { getUserCountryFromRequest } from "@/utils/locationUtils";
import { isAdminSuspended, suspendedBody } from "@/utils/accountSuspension";
import prisma from "@/config/db/prisma";
import { getCookieOptions } from "@/config/security/cookieOptions";
import { asyncWrapper } from "@/middleware/asyncWrapper";
import { isPasswordMatch } from "@/utils/authUtils";
import { isBlockedEmailDomain } from "@/utils/disposableEmailDomains";
import log from "@/utils/chalkLogger";
import { randomUUID } from "crypto";
import { Prisma } from "@prisma/client";

/** Authentication method — User.method is a String in schema */
type AuthType = "normal" | "google" | "apple";
import {
  sendRegisterEmail,
  sendResetPasswordEmail,
  sendSuccessResetPasswordEmail,
  sendVerificationEmail as sendVerificationEmailUtil,
  sendSocialChannelsInvitationEmail,
  sendParentNotificationEmail,
} from "@/utils/emailUtils";
import {
  generateAccessToken,
  generateAuthTokens,
  generateResetPasswordToken,
  generateVerifyEmailToken,
  verifyToken,
} from "@/utils/tokenUtils";
import { toUserInterface } from "@/utils/userUtils";
import { createOrUpdateContact } from "@/services/brevoService";
import { convertKitService } from "@/services/convertkit.service";
import { pinoLog as logger } from "@/config/logging/pinoConfig";
import { isAccountDeleted, getDeletionInfo } from "@/middleware/auth/deletedAccountCheck";
import { dispatchRegistrationEvent } from "@/services/adTracking";
import { notifyTelegramSignup } from "@/services/telegramSignupNotifier";
import {
  ForgotPasswordBody,
  LoginBody,
  RegisterUserBody,
  ResetPasswordBody,
  ResetPasswordQuery,
  VerifyEmailQuery,
} from "@/validations/authSchema";
import { ENV } from "@/validations/envSchema";
import { TokenType } from "@/types/prisma";
import bcrypt from "bcryptjs";
import { revokeAllGrantsForUser } from "@/services/mcp/grantService";
import { Request, Response } from "express";
import { ClientUserCookieSchemaType } from "@/types/user";

// ────────────────────────────────────────────────────────────────
// REGISTER USER
// ────────────────────────────────────────────────────────────────

export const registerUser = asyncWrapper(
  async (req: Request, res: Response): Promise<void | Response> => {
    try {
      const {
        email,
        name,
        image,
        password,
        country,
        referralCode,
        method,
        howDidYouFindUs,
        whoAreYou,
        age,
        birthday,
        parentsEmail,
        referringSource,
      } = req.body as RegisterUserBody;

      const normalizedEmail = email.toLowerCase();

      // Blocked-domain enforcement — AUTHORITATIVE here (the validate-signup-email
      // pre-check alone is bypassable by scripted registrations).
      if (isBlockedEmailDomain(normalizedEmail)) {
        return res.status(403).json({
          errorMsg: "Sign-ups from this email domain are not allowed.",
          code: "EMAIL_DOMAIN_BLOCKED",
        });
      }

      // Check if user exists (including archived accounts)
      const existingUser = await prisma.user.findUnique({
        where: { email: normalizedEmail },
        select: {
          id: true,
          email: true,
          name: true,
          method: true,
          archived: true,
          archivedReason: true,
          createdAt: true,
        }
      });

      if (existingUser) {
        if (isAdminSuspended(existingUser)) {
          return res.status(403).json(suspendedBody());
        }
        if (existingUser.archived) {
          // Archived account found - DO NOT ALLOW REACTIVATION
          // Privacy requirement: Account deletion must be permanent
          return res.status(410).json({
            errorMsg: "This account was permanently deleted. Account deletion cannot be undone.",
            code: "ACCOUNT_PERMANENTLY_DELETED",
            archived: true,
            suggestion: "Please register with a different email address if you wish to create a new account."
          });
        } else {
          // Active account exists
          res.status(409).json({ errorMsg: "User already exists" });
          return;
        }
      }

      let hashedPassword: string | null = null;
      if (method === "normal") {
        if (!password) {
          res
            .status(401)
            .json({ errorMsg: "Password is required for local registration" });
          return;
        }
        hashedPassword = await bcrypt.hash(password, 10);
      }

      // When the client didn't send a country (e.g. a flow that skips the
      // country picker), detect it from the request IP in the background —
      // same non-blocking pattern as the Google/Apple OAuth paths.
      const shouldDetectCountry = !country;

      const result = await prisma.$transaction(
        async (tx) => {

          const userData = {
            email: normalizedEmail,
            image,
            method: method as AuthType,
            password: method === "normal" ? hashedPassword : null,
            name,
            country: country,
            lastLogin: new Date(),
            createdAt: new Date(),
            isVerified: false, // New users need email verification
            plan: "free" as const,
            language: "english",
            archived: false, // Ensure new users are not archived
            // Schema validation will already handle null/empty values with default
            howDidYouFindUs: howDidYouFindUs || "Not specified",
            whoAreYou: whoAreYou,
            age: age,
            birthDate: birthday ? new Date(birthday) : new Date(),
            parentsEmail: parentsEmail,
          };

          const createdUser = await tx.user.create({
            data: userData,
          });

          // Handle referral code
          if (referralCode) {
            const referrer = (await tx.referralCode.findUnique({
              where: { code: referralCode },
            })) as { partnerId: string; partnerEmail: string } | null;

            if (referrer) {
              await tx.userReferred.create({
                data: {
                  userId: createdUser.id,
                  email: normalizedEmail,
                  partnerId: referrer.partnerId,
                  partnerEmail: referrer.partnerEmail,
                  refCodeUsed: referralCode,
                  referringType: "sign",
                  date: new Date(),
                },
              });
            }
          }

          // Skip the lastLogin update in transaction - it's not critical and can be done async
          const tokens = await generateAuthTokens(toUserInterface(createdUser));
          return { createdUser, tokens };
        },
        {
          maxWait: 10000, // Increase timeout to 10 seconds
          timeout: 15000, // Increase transaction timeout to 15 seconds
        }
      ) as unknown as { createdUser: any; tokens: any };

      const { createdUser, tokens } = result;

      // Background IP→country fill when the client didn't send one (see the
      // shouldDetectCountry flag above). Non-blocking by design.
      if (shouldDetectCountry) {
        getUserCountryFromRequest(req)
          .then((detectedCountry: string | null) => {
            if (detectedCountry) {
              prisma.user
                .update({ where: { id: createdUser.id }, data: { country: detectedCountry } })
                .catch((err: any) =>
                  console.warn("[register] country update failed:", err.message)
                );
            }
          })
          .catch((err: any) => console.warn("[register] country detection failed:", err.message));
      }

      // Build the client user object first, before any email sending
      const clientUser: ClientUserCookieSchemaType = {
        user: {
          id: createdUser.id,
          name: createdUser.name,
          email: createdUser.email,
          image: createdUser?.image || undefined,
          plan: createdUser?.plan || undefined,
        },
        tokens,
      };

      // IMPORTANT: Send the response FIRST, before attempting any email sending
      // This ensures the client doesn't hang waiting for emails to be sent
      // We return the same response format as login for consistency
      res.status(201).json({
        success: `User ${createdUser.email} created and logged in successfully!`,
        userData: clientUser,
      });

      // AFTER the transaction completes, update lastLogin timestamp asynchronously
      setImmediate(async () => {
        try {
          await prisma.user.update({
            where: { id: createdUser.id },
            data: { lastLogin: new Date() }
          });
        } catch (updateError) {
          console.warn('Failed to update lastLogin timestamp:', updateError);
        }
      });

      // AFTER the transaction completes, handle the email sending asynchronously
      // Use setImmediate for true asynchronous behavior
      setImmediate(async () => {
        try {
          console.log("Starting asynchronous email sending process");

          // Prepare name parts for Brevo
          const nameParts = (name || '').trim().split(/\s+/);
          const firstName = nameParts[0] || '';
          const lastName = nameParts.length > 1 ? nameParts.slice(1).join(' ') : '';

          // Sync contact to Brevo (non-blocking)
          createOrUpdateContact({
            email: normalizedEmail,
            firstName: firstName,
            lastName: lastName,
            country: country || '',
            howDidYouFindUs: howDidYouFindUs || 'Not specified',
            whoAreYou: whoAreYou || 'Not specified',
            age: age ? Number(age) : undefined,
            signupMethod: method || 'unknown'
          }).catch(error => {
            console.warn('Brevo contact sync failed:', error);
            // Don't throw - allow signup to complete even if sync fails
          });

          // Non-blocking ConvertKit newsletter subscription
          convertKitService.addSubscriberToNewsletter(normalizedEmail, firstName, 'https://learnrithm.ai/signup')
            .catch(error => {
              logger.warn('ConvertKit newsletter subscription failed:', {
                error: error instanceof Error ? error.message : String(error),
                email: normalizedEmail,
                firstName: firstName,
              });
              // Don't throw - allow signup to complete even if newsletter subscription fails
            });

          // Non-blocking ad conversion tracking for new user registration
          // (attachMetadata middleware supplies ip/userAgent on every request)
          dispatchRegistrationEvent({
            userId: createdUser.id,
            userEmail: createdUser.email,
            userIp: req.metadata?.ip,
            userAgent: req.metadata?.userAgent,
          }).catch(error => {
            logger.warn('Ad tracking registration event failed:', {
              error: error instanceof Error ? error.message : String(error),
              userId: createdUser.id,
            });
            // Don't throw - allow signup to complete even if ad tracking fails
          });

          // Non-blocking Telegram signup notification to the founder
          notifyTelegramSignup(createdUser.id).catch(() => {});

          // Prepare user object for emails
          const userObject = {
            name,
            email,
            country: country || undefined,
            userType: whoAreYou || undefined,
            howDidYouFindUs: howDidYouFindUs || undefined,
            age: age ? Number(age) : null,
          };

          console.log("Email server config:", {
            host: ENV.EMAIL_SMTP_HOST,
            port: ENV.EMAIL_SMTP_PORT,
            secure: ENV.EMAIL_SMTP_PORT === 465,
            authUser: ENV.EMAIL_SMTP_USERNAME ? "Configured" : "Not configured",
            authPass: ENV.EMAIL_SMTP_PASSWORD ? "Configured" : "Not configured",
            serverApiUrl: ENV.SERVER_API_URL
          });

          // For local registration method, send verification email
          if (method === "normal") {
            console.log("Attempting to send verification email to:", email);
            try {
              // Generate a verification token
              const verifyEmailToken = await generateVerifyEmailToken(toUserInterface(createdUser));

              // Create/update notifier for verification email
              try {
                await prisma.notifier.create({
                  data: {
                    userId: createdUser.id,
                    email: email,
                    notifyType: "email_validation",
                    notify: new Date(),
                  },
                });
                console.log("✅ Created verification notifier record");
              } catch (notifierError) {
                if (notifierError instanceof Error) {
                  console.warn("⚠️ Could not create notifier record:", notifierError.message || "Unknown error");
                }
              }

              // Send the verification email directly
              try {
                await sendVerificationEmailUtil(
                  { name, email },
                  verifyEmailToken
                );
                console.log("✅ Verification email sent successfully via direct method");
              } catch (directVerificationError) {
                console.error("❌ Failed to send verification email directly:", directVerificationError);
                if (directVerificationError instanceof Error) {
                  console.error("Error details:", directVerificationError.stack || "No stack trace available");
                }
              }
            } catch (verificationError) {
              if (verificationError instanceof Error) {
                console.error("❌ Error generating verification token:", verificationError.message);
                console.error("Stack trace:", verificationError.stack || "No stack trace available");
              }
              // Continue with other emails even if verification email fails
            }
          }

          // Send welcome email
          console.log("Attempting to send welcome email to:", email);
          try {
            await sendRegisterEmail(userObject);
            console.log("✅ Welcome email sent successfully");
          } catch (welcomeError) {
            if (welcomeError instanceof Error) {
              console.error("❌ Failed to send welcome email:", welcomeError.message);
              console.error("Error details:", welcomeError.stack || "No stack trace available");
            }
          }

          // Send parent notification email if parentsEmail exists
          if (parentsEmail) {
            console.log("Attempting to send parent notification email to:", parentsEmail);
            try {
              await sendParentNotificationEmail(userObject, parentsEmail);
              console.log("✅ Parent notification email sent successfully to", parentsEmail);
            } catch (parentEmailError) {
              if (parentEmailError instanceof Error) {
                console.error("❌ Failed to send parent notification email:", parentEmailError.message);
                console.error("Error details:", parentEmailError.stack || "No stack trace available");
              }
            }
          }

          // Send social channels email after a short delay
          console.log("Scheduling social channels email to be sent after delay");
          setTimeout(async () => {
            console.log("Attempting to send social channels email to:", email);
            try {
              await sendSocialChannelsInvitationEmail(userObject);
              console.log("✅ Social channels email sent successfully");
            } catch (socialError) {
              if (socialError instanceof Error) {
                console.error("❌ Failed to send social channels email:", socialError.message);
                console.error("Error details:", socialError.stack || "No stack trace available");
              }
            }
          }, 3000);

        } catch (error) {
          if (error instanceof Error) {
            console.error("❌ Error in asynchronous email sending process:", error.message);
            console.error("Error stack:", error.stack || "No stack trace available");
          }
        }
      });
    } catch (error) {
      console.error("Error in registerUser:", error);
      const errorMessage = error instanceof Error ? error.message : String(error);
      console.error("Registration error details:", errorMessage);

      res.status(500).json({
        errorMsg: "User creation failed",
        details: errorMessage,
      });
    }
  }
);

// ────────────────────────────────────────────I────────────────────
// LOGIN
// ────────────────────────────────────────────────────────────────

/** Provider label for the social methods the login schema accepts. */
const SOCIAL_LOGIN_PROVIDERS: Record<string, string> = {
  google: "Google",
  facebook: "Facebook",
  apple: "Apple",
  instagram: "Instagram",
  twitter: "X (Twitter)",
};

export const login = asyncWrapper(
  async (req: Request, res: Response): Promise<void> => {
    const { email, password, method, timezone } = req.body as LoginBody;
    const normalizedIdentifier = email.toLowerCase();
    try {
      // SECURITY (dd remediation): /auth/login is the EMAIL+PASSWORD endpoint.
      // The client-asserted `method` used to switch on the stored account's
      // method and skip every credential check for google/facebook/apple/
      // instagram/twitter — so anyone who knew (or guessed) a social user's
      // email could mint that user's full auth tokens with
      // { email, method: "google" } and no password at all. Social accounts
      // authenticate exclusively through the OAuth flows (/auth/google-native,
      // /auth/google-server-code, /oauth/*), which verify the provider token.
      if (method && method !== "normal") {
        res.status(403).json({
          error: `This account uses ${SOCIAL_LOGIN_PROVIDERS[method] ?? method} sign-in. Password login is not available for it — please continue with ${
            SOCIAL_LOGIN_PROVIDERS[method] ?? method
          }.`,
          code: "PROVIDER_LOGIN_REQUIRED",
          method,
        });
        return;
      }

      // First, check if this email has been soft-deleted
      // This handles cases where user tries to log in with "deleted" email
      const deletedUserCheck = await prisma.user.findFirst({
        where: {
          email: normalizedIdentifier,
          archived: true,
        },
        select: {
          id: true,
          email: true,
          archived: true,
          archivedReason: true,
          method: true,
        }
      });

      // Suspended by an admin: say so, rather than pretend it was deleted.
      if (isAdminSuspended(deletedUserCheck)) {
        res.status(403).json(suspendedBody());
        return;
      }

      // If user account was deleted, return "not found" error
      // This maintains the illusion that the account is permanently deleted
      if (deletedUserCheck) {
        console.log('[Auth] Attempted login with deleted account:', {
          attemptedEmail: normalizedIdentifier,
          userExperience: 'Account appears permanently deleted',
          securityAction: 'Preventing deleted account access',
          legalReason: 'Data retained for forensic/legal purposes'
        });

        res.status(401).json({
          error: "Invalid email or password",
          code: "ACCOUNT_DELETED",
          suggestion: "This account was permanently deleted."
        });
        return;
      }

      // Find user by email (only active, non-deleted accounts). The stored
      // method is deliberately NOT part of this filter: past the gate above a
      // login is always email+password, and a historically-social account that
      // was later given a password backup must still be able to sign in that
      // way (password login is its only non-provider path).
      //
      // omit:false is REQUIRED here: the shared prisma client is constructed
      // with `omit: { user: { password: true } }` (config/db/prisma.ts) so API
      // responses never leak hashes. Current prisma 6.19.x ENFORCES that omit
      // on every read, which made `user.password` undefined below and 404'd
      // EVERY email+password login as "User with that email not found"
      // (live 2026-10-30 → 2026-11-04; register auto-login and OAuth masked
      // it). This query opts back in — the ONLY reader that needs the hash.
      const user = await prisma.user.findFirst({
        where: {
          email: normalizedIdentifier,
          archived: false
        },
        omit: { password: false },
      });

      if (!user) {
        res.status(404).json({ error: "User with that email not found" });
        return;
      }

      // Email + password verification — the ONLY credential path through this
      // endpoint. A social-method account with no password backup stays
      // provider-only: it gets the same 404 an unknown email gets (unchanged
      // enumeration surface), never tokens.
      if (!email || !password) {
        res.status(404).json({ error: "User with that email not found" });
        return;
      }

      if (!user.password) {
        res.status(404).json({ error: "User with that email not found" });
        return;
      }

      // Verify password match
      if (!(await isPasswordMatch(password, user.password))) {
        res.status(401).json({ error: "Invalid password" });
        return;
      }

      // Update the lastLogin timestamp to the current date and time.
      // Also persist the client's IANA timezone (if provided) so the streak
      // engine can resolve the user's local-day boundary.
      const currentLoginTime = new Date();
      const updatedUser = await prisma.user.update({
        where: { id: user.id },
        data: {
          lastLogin: currentLoginTime,
          ...(typeof timezone === "string" && timezone ? { timezone } : {}),
        },
      });

      // Generate authentication tokens
      const tokens = await generateAuthTokens(toUserInterface(updatedUser));

      const clientUser: ClientUserCookieSchemaType = {
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          image: user?.image ?? undefined,
          plan: (user?.plan ?? undefined) as ClientUserCookieSchemaType["user"]["plan"],
        },
        tokens,
      };
      res.send({
        success: `Login successful: ${user.name}!`,
        userData: clientUser,
      });
    } catch (error: unknown) {
      // Generate a correlation id so any 500 reported to the client can be traced
      // back to the matching backend log line. Reuse any id attached by upstream
      // middleware when present.
      const correlationId = (req.headers['x-correlation-id'] as string) || randomUUID();

      // Extract a stable, substringable message regardless of the thrown shape.
      const errMsg = error instanceof Error ? error.message : String(error);

      logger.error(
        {
          correlationId,
          err: error,
          email: normalizedIdentifier,
          method,
          stage: 'login',
        },
        'login failed',
      );

      // Recovery path: legacy users may have a null `howDidYouFindUs`, which some
      // downstream code rejects. Fix the record inline (once) and continue with the
      // happy path — do NOT recurse into login() (the original code did, risking
      // infinite recursion if the underlying cause persisted).
      if (errMsg.includes('howDidYouFindUs') && errMsg.includes('null')) {
        try {
          await prisma.user.update({
            where: { email: normalizedIdentifier },
            data: {
              howDidYouFindUs: 'Not specified',
              lastLogin: new Date(),
            },
          });
          // Re-fetch the now-cleaned user and complete the login inline.
          // No method filter — past the social-method gate every login here is
          // email+password, and the account may legitimately be a
          // historically-social one with a password backup.
          const recoveredUser = await prisma.user.findFirst({
            where: { email: normalizedIdentifier, archived: false },
          });
          if (!recoveredUser) {
            res.status(404).json({
              error: 'User with that email not found',
              correlationId,
            });
            return;
          }
          const tokens = await generateAuthTokens(toUserInterface(recoveredUser));
          res.send({
            success: `Login successful: ${recoveredUser.name}!`,
            userData: {
              user: {
                id: recoveredUser.id,
                name: recoveredUser.name,
                email: recoveredUser.email,
                image: recoveredUser.image ?? undefined,
                plan: recoveredUser.plan ?? undefined,
              },
              tokens,
            } as ClientUserCookieSchemaType,
          });
          return;
        } catch (recoveryError: unknown) {
          logger.error(
            {
              correlationId,
              err: recoveryError,
              email: normalizedIdentifier,
              stage: 'login.howDidYouFindUs-recovery',
            },
            'failed to repair user record',
          );
          res.status(500).json({
            error: 'An error occurred during login. Please try again later.',
            correlationId,
          });
          return;
        }
      }

      // Recovery path: if only the lastLogin write failed, proceed with login
      // without updating lastLogin.
      if (errMsg.includes('lastLogin')) {
        try {
          const user = await prisma.user.findFirst({
            where: {
              email: normalizedIdentifier,
              archived: false
            },
            select: {
              id: true,
              method: true,
              password: true,
              name: true,
              email: true,
              lastLogin: true,
              image: true,
              createdAt: true,
              plan: true,
              country: true,
              howDidYouFindUs: true,
              whoAreYou: true,
              age: true,
              birthDate: true,
              isVerified: true,
              language: true,
              phoneNumber: true,
              parentsEmail: true,
              institution: true,
              linkedin: true,
              instagram: true,
              facebook: true,
              x: true,
              archived: true,
              privacyPolicy: true,
            },
          });
          if (!user) {
            res.status(404).json({
              error: 'User with that email not found',
              correlationId,
            });
            return;
          }

          const tokens = await generateAuthTokens(toUserInterface(user));

          const clientUser: ClientUserCookieSchemaType = {
            user: {
              id: user.id,
              name: user.name,
              email: user.email,
              image: user?.image ?? undefined,
              plan: (user?.plan ?? undefined) as ClientUserCookieSchemaType["user"]["plan"],
            },
            tokens,
          };
          res.send({
            success: `Login successful: ${user.name}!`,
            userData: clientUser,
          });
          return;
        } catch (secondError: unknown) {
          logger.error(
            {
              correlationId,
              err: secondError,
              email: normalizedIdentifier,
              stage: 'login.lastLogin-fallback',
            },
            'fallback login failed',
          );
          res.status(500).json({
            error: 'An error occurred during login. Please try again later.',
            correlationId,
          });
          return;
        }
      }

      // For any other error, surface a traceable 500.
      res.status(500).json({
        error: 'An error occurred during login. Please try again later.',
        correlationId,
      });
    }
  }
);

// ────────────────────────────────────────────────────────────────
// LOGOUT
// ────────────────────────────────────────────────────────────────

export const logout = asyncWrapper(
  async (req: Request, res: Response): Promise<void> => {
    // Check for refresh token in both cookies (web) and request body (mobile/OAuth)
    const { jwt: refreshTokenFromCookie } = req.cookies;
    const { refreshToken: refreshTokenFromBody } = req.body;
    const refreshToken = refreshTokenFromCookie || refreshTokenFromBody;

    if (!refreshToken) {
      res.status(204).json({
        success: "Refresh token not found, logout success",
      });
      return;
    }

    // Access Token model through transaction    // Create the token model access
    const tokenModel = prisma.token;
    if (!tokenModel) {
      console.error("Token model not available in Prisma client");
      res.status(500).json({ error: "Internal server error - database model not found" });
      return;
    }

    const refreshTokenDoc = await tokenModel.findFirst({
      where: {
        token: refreshToken,
        tokenType: TokenType.refresh,
      },
    });

    if (!refreshTokenDoc) {
      res.status(404).json({ error: "Refresh token not found" });
      return;
    }

    await tokenModel.delete({ where: { id: refreshTokenDoc.id } });

    // Only clear cookie if the token came from cookies (not from request body)
    if (refreshTokenFromCookie) {
      res.clearCookie(
        "jwt",
        getCookieOptions(false, refreshTokenDoc.tokenExpires)
      );
    }

    res.status(204).send();
  }
);

// ────────────────────────────────────────────────────────────────
// REFRESH TOKENS
// ────────────────────────────────────────────────────────────────

export const refreshTokens = asyncWrapper(
  async (req: Request, res: Response): Promise<void> => {
    log.info("Refreshing token: creating new access token if expired...");
    // Mobile clients have no cookie jar — accept the refresh token from the
    // body too (same pattern as logout above). Without this, EVERY mobile
    // refresh 401s ("Refresh token not found"), which the client used to
    // treat as a definitive logout → BUG-007's random logouts.
    const { jwt: refreshTokenFromCookie } = req.cookies;
    const { refreshToken: refreshTokenFromBody } = req.body ?? {};
    const refreshToken = refreshTokenFromCookie || refreshTokenFromBody;
    if (!refreshToken) {
      res.status(401).json({ error: "Refresh token not found" });
      return;
    }
    let refreshTokenDoc;
    try {
      refreshTokenDoc = await verifyToken(refreshToken, TokenType.refresh);
      const user = await prisma.user.findFirst({
        where: { id: refreshTokenDoc.userId, method: "normal" as AuthType },
      });
      if (!user) {
        res.status(404).json({ error: "User with that email not found" });
        return;
      }
      // A suspended or deleted account must not get a new access token.
      if (user.archived) {
        res.clearCookie("jwt");
        if (isAdminSuspended(user)) {
          res.status(403).json(suspendedBody());
        } else {
          res.status(401).json({ error: "Your session has expired. Please sign in again." });
        }
        return;
      }
      // Assume generateAccessToken returns an object with 'token' (string) and 'expiresAt' (number in seconds)
      const { token: newAccessToken, expires } =
        await generateAccessToken(toUserInterface(user));

      res.status(200).json({
        success: "Access token regenerated",
        tokens: {
          access: {
            token: newAccessToken,
            expires: expires,
          },
          refresh: {
            token: refreshToken,
            expires: refreshTokenDoc.tokenExpires,
          },
        },
      });
    } catch (error) {
      // Token record missing from the DB (rotated away by a second login,
      // or cleaned up): a DEFINITIVE auth failure, not a transient one.
      // Returning 500 here made clients preserve a dead session forever —
      // the user was stuck with no recovery path except manual logout.
      if ((error as Error)?.message === "Token not found") {
        res.clearCookie("jwt");
        res
          .status(401)
          .json({ error: "Your session has expired. Please sign in again." });
        return;
      }
      // verifyToken maps EVERY JWT failure (expired, malformed, bad
      // signature) to an http-errors 401, not jwt's TokenExpiredError, so
      // those fell through to the 500 below. A dead refresh token is a
      // definitive auth failure: answer 401 so clients sign the user out.
      const status = (error as { status?: number; statusCode?: number })?.status
        ?? (error as { statusCode?: number })?.statusCode;
      if (status === 401) {
        res.clearCookie("jwt");
        res
          .status(401)
          .json({ error: "Your session has expired. Please sign in again." });
        return;
      }
      if ((error as Error)?.name === "TokenExpiredError") {
        res.clearCookie("jwt"); if (refreshTokenDoc) {
          // Create the token model access if not already created
          const tokenModel = prisma.token;
          if (!tokenModel) {
            console.error("Token model not available in Prisma client");
            return;
          }
          await tokenModel.delete({ where: { id: refreshTokenDoc.id } });
        }
        res
          .status(401)
          .json({ error: "Refresh token expired. Please log in again." });
        return;
      }
      res
        .status(500)
        .json({ error: "An error occurred while refreshing tokens." });
    }
  }
);

// ────────────────────────────────────────────────────────────────
// FORGOT PASSWORD
// ────────────────────────────────────────────────────────────────

export const forgotPassword = asyncWrapper(
  async (req: Request, res: Response): Promise<void> => {
    try {
      const { email } = req.body as ForgotPasswordBody;

      if (!email) {
        res.status(400).json({ error: "User information is missing" });
        return;
      }

      const normalizedEmail = email.toLowerCase();

      const user = await prisma.user.findUnique({
        where: { email: normalizedEmail },
      });

      if (!user) {
        res.status(404).json({ error: "User with that email not found" });
        return;
      }

      // Generate reset token and send email using the merged user model
      const resetPasswordToken = await generateResetPasswordToken(toUserInterface(user));
      await sendResetPasswordEmail(user as any, resetPasswordToken);

      res
        .status(200)
        .json({ message: "Check your email for further instructions" });
    } catch (error) {
      console.error("Error in forgotPassword:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  }
);

// ────────────────────────────────────────────────────────────────
// RESET PASSWORD
// ────────────────────────────────────────────────────────────────

export const resetPassword = asyncWrapper(
  async (req: Request, res: Response): Promise<void> => {
    const { password: newPassword } = req.body as ResetPasswordBody;
    const { token: resetToken } = req.query as ResetPasswordQuery;

    const resetTokenDoc = await verifyToken(
      resetToken,
      TokenType.password_reset
    );
    if (!resetTokenDoc) {
      res.status(404).json({
        error:
          "The password reset token you provided is either invalid or has expired. Please request a new one.",
      });
      return;
    }

    const user = await prisma.user.findUnique({
      where: { id: resetTokenDoc.userId },
    });

    if (!user) {
      res.status(404).json({ error: "No user found with that token" });
      return;
    }

    const hashedPassword = await bcrypt.hash(newPassword, 8);
    await prisma.user.update({
      where: { id: user.id },
      data: { password: hashedPassword },
    })

    // A reset password disconnects every chatbot (MCP spec); never throws.
    await revokeAllGrantsForUser(user.id, "password_changed");

    await prisma.token.deleteMany({
      where: {
        userId: user.id,
        tokenType: TokenType.password_reset,
      },
    });

    await sendSuccessResetPasswordEmail(user as any);
    res
      .status(200)
      .json({ message: "Your password has been changed successfully" });
  }
);

// ────────────────────────────────────────────────────────────────
// SEND VERIFICATION EMAIL
// ────────────────────────────────────────────────────────────────

export const sendVerificationEmail = asyncWrapper(
  async (req: Request, res: Response): Promise<void> => {
    try {
      // Ensure that the request body is parsed JSON
      const { email } = req.body;

      if (!email) {
        res.status(400).json({ error: "User information is missing" });
        return;
      }

      // Look for the user with 'normal' authtype
      const user = await prisma.user.findFirst({
        where: { email, method: "normal" as AuthType },
      });

      if (!user) {
        res.status(404).json({ error: "User with that email not found" });
        return;
      }

      const verifyEmailToken = await generateVerifyEmailToken(toUserInterface(user));

      await sendVerificationEmailUtil(user as any, verifyEmailToken);

      // Create/update notifier for verification email update
      await prisma.notifier.create({
        data: {
          userId: user.id,
          email: email,
          notifyType: "email_validation",
          notify: new Date(),
        },
      });
      res
        .status(200)
        .json({ message: "Check your email for further instructions" });
    } catch (error) {
      console.error("Error sending verification email:", error);
      res.status(500).json({ error: "Internal Server Error" });
    }
  }
);

// ────────────────────────────────────────────────────────────────
// VERIFY EMAIL
// ────────────────────────────────────────────────────────────────

export const verifyEmail = asyncWrapper(
  async (req: Request, res: Response): Promise<void> => {
    const { token: verifyEmailToken } = req.query as VerifyEmailQuery;

    const verifyEmailTokenDoc = await verifyToken(
      verifyEmailToken,
      TokenType.email_validation
    );
    if (!verifyEmailTokenDoc) {
      res.status(404).json({
        error:
          "The verification email token you provided is either invalid or has expired. Please request a new one.",
      });
      return;
    }

    const user = await prisma.user.findFirst({
      where: { id: verifyEmailTokenDoc.userId, method: "normal" as AuthType },
    });
    if (!user) {
      res.status(404).json({ error: "No user found with that token" });
      return;
    }

    // Update the merged user model directly
    await prisma.user.update({
      where: { id: user.id },
      data: { isVerified: true },
    });    // Delete any existing email verification tokens
    // Create the token model access
    const tokenModel = prisma.token;
    if (!tokenModel) {
      console.error("Token model not available in Prisma client");
      res.status(500).json({ error: "Internal server error - database model not found" });
      return;
    }

    await tokenModel.deleteMany({
      where: { userId: user.id, tokenType: TokenType.email_validation },
    });
    // Create/update notifier for verification email update
    await prisma.notifier.deleteMany({
      where: {
        userId: user.id,
        notifyType: "email_validation",
      },
    });
    res.status(204).send();
  }
);