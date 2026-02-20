/**
 * Auth Support Controller
 *
 * Pre-auth validation endpoints (public, no auth required):
 * - POST /auth/validate-signup-email — check email format, disposable, uniqueness
 * - GET|POST /auth/validate-referral — validate referral code
 * - POST /auth/check-auth-method — check how a user signed up
 */

import { Request, Response } from "express";
import prisma from "@/config/db/prisma";

// ─── Disposable Email Domains ──────────────────────────────

const disposableEmailDomains = [
  "mailinator.com", "tempmail.com", "10minutemail.com", "guerrillamail.com",
  "sharklasers.com", "grr.la", "getairmail.com", "yopmail.com", "dispostable.com",
  "tempmail.net", "temp-mail.org", "fakeinbox.com", "mailnesia.com", "tempmailaddress.com",
  "getnada.com", "wegwerfmail.de", "trashmail.com", "emailondeck.com", "eelmail.com",
  "temp-mail.io", "mailinator.net", "mailinator.org", "guerrillamailblock.com", "burnermail.io",
];

const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// ─── Validate Signup Email ──────────────────────────────────

export const validateSignupEmail = async (req: Request, res: Response) => {
  const { email } = req.body;

  const result = {
    isValid: false,
    isAvailable: false,
    isDisposable: false,
    message: "",
    details: {} as Record<string, unknown>,
  };

  // Step 1: Format check
  if (!emailRegex.test(email)) {
    result.message = "Invalid email format";
    return res.json(result);
  }
  result.isValid = true;
  result.details = { formatValid: true };

  // Step 2: Disposable domain check
  const emailDomain = email.split("@")[1].toLowerCase();
  result.isDisposable = disposableEmailDomains.includes(emailDomain);

  if (result.isDisposable) {
    result.message = "Please use a non-disposable email address";
    result.details = { ...result.details, domainType: "disposable" };
    return res.json(result);
  }
  result.details = { ...result.details, domainType: "standard" };

  // Step 3: Uniqueness check
  const existingUser = await prisma.user.findUnique({
    where: { email: email.toLowerCase() },
    select: { id: true },
  });

  result.isAvailable = !existingUser;
  if (!result.isAvailable) {
    result.message = "Email already registered";
    return res.json(result);
  }

  result.message = "Email is available";
  result.isAvailable = true;
  res.json(result);
};

// ─── Validate Referral Code ─────────────────────────────────

async function processReferralValidation(referralCode: string, source: string, res: Response) {
  if (!referralCode || referralCode.trim() === "") {
    return res.json({
      isValid: false,
      message: "Referral code is required",
      referrerInfo: null,
      source,
    });
  }

  // Look up the referral code in the database
  const referralCodeRecord = await prisma.referralCode.findFirst({
    where: {
      code: referralCode.trim(),
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
    },
  });

  if (!referralCodeRecord) {
    // Dev-mode fallback
    if (process.env.NODE_ENV === "development" && process.env.MOCK_REFERRALS === "true") {
      const mockValidCodes = ["DEV123", "TEST456", "FRIEND789", "LEARN2023"];
      if (mockValidCodes.includes(referralCode.trim().toUpperCase())) {
        return res.json({
          isValid: true,
          message: "Valid referral code (Development Mode)",
          referrerInfo: { name: "Development Partner", occupation: "Learnrithm Tester", image: null },
          source,
        });
      }
    }
    return res.json({
      isValid: false,
      message: "Invalid referral code",
      referrerInfo: null,
      source,
    });
  }

  // Look up the partner
  const partnerInfo = await prisma.partner.findUnique({
    where: { id: referralCodeRecord.partnerId },
    select: {
      id: true, name: true, email: true, occupation: true,
      image: true, bio: true, location: true, website: true, verified: true,
    },
  });

  if (!partnerInfo) {
    return res.json({
      isValid: true,
      message: "Referral code is valid but partner details unavailable",
      referrerInfo: { name: "Unknown Partner", occupation: "Learnrithm Partner", avatar: null },
      source,
    });
  }

  res.json({
    isValid: true,
    message: "Valid referral code",
    referrerInfo: {
      name: partnerInfo.name,
      email: partnerInfo.email,
      occupation: partnerInfo.occupation || "Learnrithm Partner",
      image: partnerInfo.image,
      bio: partnerInfo.bio,
      location: partnerInfo.location,
      verified: partnerInfo.verified,
    },
    source,
  });
}

export const validateReferralGet = async (req: Request, res: Response) => {
  const referralCode = (req.query.refcode as string) || "";
  const source = (req.query.source as string) || "direct";
  return processReferralValidation(referralCode, source, res);
};

export const validateReferralPost = async (req: Request, res: Response) => {
  const { referralCode = "", source = "web_signup" } = req.body;
  return processReferralValidation(referralCode, source, res);
};

// ─── Check Auth Method ──────────────────────────────────────

export const checkAuthMethod = async (req: Request, res: Response) => {
  const { email } = req.body;

  if (!email) {
    return res.status(400).json({ error: "Email is required" });
  }

  const user = await prisma.user.findUnique({
    where: { email },
    select: { id: true, method: true, isVerified: true },
  });

  if (!user) {
    return res.json({ exists: false, method: null });
  }

  res.json({ exists: true, method: user.method, isVerified: user.isVerified });
};
