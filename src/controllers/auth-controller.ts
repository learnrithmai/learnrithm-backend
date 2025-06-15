import prisma from "@/config/db/prisma";
import { getCookieOptions } from "@/config/security/cookieOptions";
import { asyncWrapper } from "@/middleware/asyncWrapper";
import { isPasswordMatch } from "@/utils/authUtils";
import log from "@/utils/chalkLogger";
import { Prisma } from "@prisma/client";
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
import {
  ForgotPasswordBody,
  LoginBody,
  RegisterUserBody,
  ResetPasswordBody,
  ResetPasswordQuery,
  VerifyEmailQuery,
} from "@/validations/authSchema";
import { ENV } from "@/validations/envSchema";
import { AuthType } from "@prisma/client";
import { TokenType } from "@/types/prisma";
import axios from "axios";
import bcrypt from "bcryptjs";
import { Request, Response } from "express";

// ────────────────────────────────────────────────────────────────
// REGISTER USER
// ────────────────────────────────────────────────────────────────

export const registerUser = asyncWrapper(
  async (req: Request, res: Response): Promise<void | Response> => {
    try {
      console.log('Registration request body:', JSON.stringify(req.body, null, 2));        const {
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
      } = req.body as RegisterUserBody;// Validate required fields.
      const missingFields = [];
      if (!email) missingFields.push('email');
      if (!name) missingFields.push('name');
      if (!method) missingFields.push('method');      // For howDidYouFindUs, we'll allow it to be processed by the schema validation
      // which will set a default value if it's empty or null
      
      console.log('howDidYouFindUs value type:', typeof howDidYouFindUs, 'value:', howDidYouFindUs);
      
      // Validate parent's email for users under 19
      if (age && Number(age) < 19) {
        if (!parentsEmail) {
          return res.status(400).json({
            errorMsg: "Parent's email is required for users under 19 years of age",
            field: "parentsEmail"
          });
        }
        
        // Basic email format validation
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(parentsEmail)) {
          return res.status(400).json({
            errorMsg: "Please provide a valid parent's email address",
            field: "parentsEmail"
          });
        }
      }
      
      if (missingFields.length > 0) {
        console.log('Registration missing fields:', missingFields);
        res
          .status(400)
          .json({ 
            errorMsg: "All required fields must be provided", 
            missingFields 
          });
        return;
      }

      const normalizedEmail = email.toLowerCase();

      // Check if user exists.
      const existingUser = await prisma.user.findUnique({
        where: { email: normalizedEmail },
      });
      if (existingUser) {
        res.status(409).json({ errorMsg: "User already exists" });
        return;
      }      // For normal sign-ups, require and hash a password.
      let hashedPassword: string | null = null;
      if (method === "normal" as AuthType) {
        if (!password) {
          res
            .status(401)
            .json({ errorMsg: "Password is required for normal registration" });
          return;
        }
        hashedPassword = await bcrypt.hash(password, 10);
      }      // Use a transaction for atomic operations.
      const result = await prisma.$transaction(async (tx) => {        // Create the new user.        // Check if age is under 19 and enforce parentsEmail requirement
        if (age && Number(age) < 19 && !parentsEmail) {
          throw new Error("Parent's email is required for users under 19 years of age");
        }        // Create the user with optional fields
        const userData: any = {
          email: normalizedEmail,
          image,
          method,
          password: method === "normal" as AuthType ? hashedPassword : null,
          name,
          country: country,            
          lastLogin: new Date(),
          plan: "free",
          language: "english",
          // Schema validation will already handle null/empty values with default
          howDidYouFindUs: howDidYouFindUs || "Not specified",
          whoAreYou: whoAreYou || undefined,
          age: age ? Number(age) : null,
          birthDate: birthday ? new Date(birthday) : new Date()
        };
        
        // Add parentsEmail only if it's provided
        if (parentsEmail) {
          userData.parentsEmail = parentsEmail;
        }
        
        const createdUser = await tx.user.create({
          data: userData
        });

        // Generate authentication tokens.
        const tokens = await generateAuthTokens(toUserInterface(createdUser));        if (referralCode) {
          // Access the referralCode and userReferredBy models with type assertion
          const referrerModel = (tx as any).referralCode;
          if (!referrerModel) {
            console.error("referralCode model not available in Prisma client");
          } else {
            const referrer = await referrerModel.findUnique({
              where: { code: referralCode },
            });
            
            if (referrer) {
              const userReferredByModel = (tx as any).userReferredBy;
              if (!userReferredByModel) {
                console.error("userReferredBy model not available in Prisma client");
              } else {
                await userReferredByModel.create({
              data: {
                userId: createdUser.id,
                referredUserId: referrer.userId,
                email: normalizedEmail,
                referredUserEmail: referrer.email,
                date: new Date(),
                refCodeUsed: referralCode,
                referringType: "sign",
                referringSource: "signup",
              },            });
              }
            }
          }
        }
        return { createdUser, tokens };
      });      const { createdUser, tokens } = result;      // Schedule emails to be sent asynchronously after response is sent
      // This prevents the registration process from hanging
      // We'll use a non-blocking approach to send all emails
      
      // Create a function to send emails asynchronously after the response is sent
      const sendEmailsAsynchronously = async () => {
        try {
          console.log("Starting asynchronous email sending process");
          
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
            host: ENV.ZOHO_SMTP_HOST,
            port: ENV.ZOHO_SMTP_PORT,
            secure: ENV.ZOHO_SMTP_PORT === 465,
            authUser: ENV.ZOHO_SMTP_USERNAME ? "Configured" : "Not configured",
            authPass: ENV.ZOHO_SMTP_PASSWORD ? "Configured" : "Not configured",
            serverApiUrl: ENV.SERVER_API_URL
          });
            // For normal registration method, send verification email
          if (method === "normal" as AuthType) {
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
              } catch (notifierError: any) {
                console.warn("⚠️ Could not create notifier record:", notifierError?.message || "Unknown error");
              }
              
              // Send the verification email directly
              try {
                await sendVerificationEmailUtil(
                  { name, email },
                  verifyEmailToken
                );
                console.log("✅ Verification email sent successfully via direct method");
              } catch (directVerificationError: any) {
                console.error("❌ Failed to send verification email directly:", directVerificationError);
                console.error("Error details:", directVerificationError?.stack || "No stack trace available");
              }
            } catch (verificationError: any) {
              console.error("❌ Error generating verification token:", verificationError?.message);
              console.error("Stack trace:", verificationError?.stack || "No stack trace available");
              // Continue with other emails even if verification email fails
            }
          }
          
          // Send welcome email
          console.log("Attempting to send welcome email to:", email);
          try {
            await sendRegisterEmail(userObject);
            console.log("✅ Welcome email sent successfully");
          } catch (welcomeError: any) {
            console.error("❌ Failed to send welcome email:", welcomeError?.message);
            console.error("Error details:", welcomeError?.stack || "No stack trace available");
          }
          
          // Send parent notification email if parentsEmail exists
          if (parentsEmail) {
            console.log("Attempting to send parent notification email to:", parentsEmail);
            try {
              await sendParentNotificationEmail(userObject, parentsEmail);
              console.log("✅ Parent notification email sent successfully to", parentsEmail);
            } catch (parentEmailError: any) {
              console.error("❌ Failed to send parent notification email:", parentEmailError?.message);
              console.error("Error details:", parentEmailError?.stack || "No stack trace available");
            }
          }
          
          // Send social channels email after a short delay
          console.log("Scheduling social channels email to be sent after delay");
          setTimeout(async () => {
            console.log("Attempting to send social channels email to:", email);
            try {
              await sendSocialChannelsInvitationEmail(userObject);
              console.log("✅ Social channels email sent successfully");
            } catch (socialError: any) {
              console.error("❌ Failed to send social channels email:", socialError?.message);
              console.error("Error details:", socialError?.stack || "No stack trace available");
            }
          }, 3000);
          
        } catch (error: any) {
          console.error("❌ Error in asynchronous email sending process:", error?.message);
          console.error("Error stack:", error?.stack || "No stack trace available");
        }
      };
      
      // Start the asynchronous email sending process without blocking the response
      // Using process.nextTick ensures this runs in the next event loop iteration after the response is sent
      process.nextTick(sendEmailsAsynchronously);
      
      // Build the client user object.
      const clientUser = {
        id: createdUser.id,
        name: createdUser.name,
        email: createdUser.email,
        method: createdUser.method,
        lastLogin: createdUser?.lastLogin
          ? new Date(createdUser.lastLogin).toISOString()
          : null,
        image: createdUser.image,        plan: createdUser.plan,
        country: createdUser.country,
        howDidYouFindUs: createdUser.howDidYouFindUs,
        whoAreYou: createdUser.whoAreYou || undefined,
        age: createdUser.age || null,
        birthDate: createdUser.birthDate ? createdUser.birthDate.toISOString() : null,
        tokens,
      };

      res.status(201).json({
        success: `User ${createdUser.email} created successfully!`,
        user: clientUser,
      });    } catch (error) {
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

// ────────────────────────────────────────────────────────────────
// LOGIN
// ────────────────────────────────────────────────────────────────

export const login = asyncWrapper(
  async (req: Request, res: Response): Promise<void> => {    const { email, password, image, method } = req.body as LoginBody;    const normalizedIdentifier = email.toLowerCase();    
      try {
      // Find user by email
      const user = await prisma.user.findUnique({
        where: { email: normalizedIdentifier, method: method as AuthType, archived: false },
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
          birthDate: true
        },
      });

    if (!user) {
      res.status(404).json({ error: "User with that email not found" });
      return;
    }

    if (user?.method === 'normal' as AuthType) {
      if (!email || !password || !user.password) {
        res.status(404).json({ error: "User with that email not found" });
        return;
      }

      // Verify password match
      if (!(await isPasswordMatch(password, user.password))) {
        res.status(401).json({ error: "Invalid password" });
        return;
      }    } else if (user?.method === 'google' as AuthType) {
      if (!email) {
        res.status(404).json({ error: "User with that email not found" });
        return;
      }
      if (image) {
        await prisma.user.update({ where: { email }, data: { image } });
      }
    }
      // Update the lastLogin timestamp to the current date and time
    const currentLoginTime = new Date();
    await prisma.user.update({
      where: { id: user.id },
      data: { lastLogin: currentLoginTime }
    });
    
    // Generate authentication tokens
    const tokens = await generateAuthTokens(toUserInterface({
      ...user,
      lastLogin: currentLoginTime // Use the updated login time for token generation
    }));
    
    const clientUser = {
      id: user.id,
      name: user.name,
      email: user.email,
      method: user.method,
      lastLogin: currentLoginTime.toISOString(), // Use the current login time
      image: user.image,
      plan: user.plan,
      country: user.country,      howDidYouFindUs: user.howDidYouFindUs || null,
      whoAreYou: user.whoAreYou,
      age: user.age || null,
      birthDate: user.birthDate?.toISOString() || null,
      tokens,
    };    res.send({
      success: `Login successful: ${user.name}!`,
      user: clientUser,
    });    } catch (error) {
      console.error("Error in login:", error);
      
      // Check if this is the specific Prisma error for null howDidYouFindUs
      if (error instanceof Prisma.PrismaClientKnownRequestError && 
          error.message.includes('howDidYouFindUs') && 
          error.message.includes('null')) {
        
        // Fix the user record with the null howDidYouFindUs value
        try {
          await prisma.user.update({
            where: { email: normalizedIdentifier },
            data: { 
              howDidYouFindUs: "Not specified",
              // Also update lastLogin while fixing the record
              lastLogin: new Date()
            }
          });
            // Try the login again
          return login(req, res, () => {});
        } catch (updateError) {
          console.error("Error fixing user record:", updateError);
          res.status(500).json({
            error: "An error occurred during login. Please try again later."
          });
        }
      } else if (error instanceof Prisma.PrismaClientKnownRequestError && 
                error.message.includes('lastLogin')) {
        // If there's an issue updating lastLogin, log it but still allow login
        console.error("Error updating lastLogin, but continuing with login process:", error);
        
        // Proceed with login without the lastLogin update
        try {          const user = await prisma.user.findUnique({
            where: { email: normalizedIdentifier, method: method as AuthType, archived: false },
            select: {
              id: true, method: true, password: true, name: true, email: true,
              lastLogin: true, image: true, createdAt: true, plan: true, country: true,
              howDidYouFindUs: true, whoAreYou: true, age: true, birthDate: true
            },
          });
            if (!user) {
            res.status(404).json({ error: "User with that email not found" });
            return;
          }
          
          const tokens = await generateAuthTokens(toUserInterface(user));
          
          const clientUser = {
            id: user.id,
            name: user.name,
            email: user.email,
            method: user.method,
            lastLogin: user?.lastLogin ? new Date(user.lastLogin).toISOString() : null,
            image: user.image,
            plan: user.plan,
            country: user.country,
            howDidYouFindUs: user.howDidYouFindUs || null,
            whoAreYou: user.whoAreYou,
            age: user.age || null,
            birthDate: user.birthDate?.toISOString() || null,
            tokens,
          };
            res.send({
            success: `Login successful: ${user.name}!`,
            user: clientUser,
          });
          return;
        } catch (secondError) {
          console.error("Error in fallback login process:", secondError);          res.status(500).json({
            error: "An error occurred during login. Please try again later."
          });
          return;
        }
      } else {
        // For other errors, return a generic message
        res.status(500).json({
          error: "An error occurred during login. Please try again later."
        });
      }
    }
  }
);

// ────────────────────────────────────────────────────────────────
// LOGOUT
// ────────────────────────────────────────────────────────────────

export const logout = asyncWrapper(
  async (req: Request, res: Response): Promise<void> => {
    const { jwt: refreshToken } = req.cookies;

    if (!refreshToken) {
      res.status(204).json({
        success: "Refresh token not found in cookies, logout success",
      });
      return;
    }

    // Access Token model through transaction    // Create the token model access
    let tokenModel = (prisma as any).token;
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
    }    await tokenModel.delete({ where: { id: refreshTokenDoc.id } });
    res.clearCookie(
      "jwt",
      getCookieOptions(false, refreshTokenDoc.tokenExpires)
    );
    res.status(204).send();
  }
);

// ────────────────────────────────────────────────────────────────
// REFRESH TOKENS
// ────────────────────────────────────────────────────────────────

export const refreshTokens = asyncWrapper(
  async (req: Request, res: Response): Promise<void> => {
    log.info("Refreshing token: creating new access token if expired...");
    const { jwt: refreshToken } = req.cookies;
    if (!refreshToken) {
      res.status(401).json({ error: "Refresh token not found" });
      return;
    }
    let refreshTokenDoc;
    try {
      refreshTokenDoc = await verifyToken(refreshToken, TokenType.refresh);
      const user = await prisma.user.findUnique({
        where: { id: refreshTokenDoc.userId, method: "normal" as AuthType },
      });
      if (!user) {
        res.status(404).json({ error: "User with that email not found" });
        return;
      }      // Assume generateAccessToken returns an object with 'token' (string) and 'expiresAt' (number in seconds)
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
      if ((error as Error)?.name === "TokenExpiredError") {
        res.clearCookie("jwt");        if (refreshTokenDoc) {
          // Create the token model access if not already created
          let tokenModel = (prisma as any).token;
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
        where: { email: normalizedEmail, method: "local" },
      });

      if (!user) {
        res.status(404).json({ error: "User with that email not found" });
        return;      }

      // Generate reset token and send email using the merged user model
      const resetPasswordToken = await generateResetPasswordToken(toUserInterface(user));
      await sendResetPasswordEmail(user, resetPasswordToken);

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
      where: { id: resetTokenDoc.userId, method: "normal" as AuthType },
    });
    if (!user) {
      res.status(404).json({ error: "No user found with that token" });
      return;
    }

    const hashedPassword = await bcrypt.hash(newPassword, 8);    // Update password in the merged User model
    await prisma.user.update({
      where: { id: user.id },
      data: { password: hashedPassword },
    });
    
    // Create the token model access
    let tokenModel = (prisma as any).token;
    if (!tokenModel) {
      console.error("Token model not available in Prisma client");
      res.status(500).json({ error: "Internal server error - database model not found" });
      return;
    }
    
    await tokenModel.deleteMany({
      where: {
        userId: user.id,
        tokenType: TokenType.password_reset,
      },
    });

    await sendSuccessResetPasswordEmail(user);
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
      const user = await prisma.user.findUnique({
        where: { email, method: "normal" as AuthType },
      });

      if (!user) {
        res.status(404).json({ error: "User with that email not found" });
        return;
      }

      const verifyEmailToken = await generateVerifyEmailToken(toUserInterface(user));

      await sendVerificationEmailUtil(user, verifyEmailToken);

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

    const user = await prisma.user.findUnique({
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
    let tokenModel = (prisma as any).token;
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