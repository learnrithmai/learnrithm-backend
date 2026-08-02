import prisma from "@/config/db/prisma";
import { ENV } from "@/validations/envSchema";
import { TokenType } from "@/types/prisma";
import { Token } from "@/types/prisma";
import { addDays, addMinutes, getUnixTime } from "date-fns";
import createHttpError from "http-errors";
import jwt, { JwtPayload } from "jsonwebtoken";
import log from "@/utils/chalkLogger";

// Define a type with the minimal fields we need to work with the token functions
type User = {
  id: string;
  name?: string;
  email?: string;
  method?: string;
  lastLogin?: Date | string | null;
  image?: string | null;
  whoAreYou?: string | null;
  age?: number | null;
  birthDate?: Date | null;
  howDidYouFindUs?: string | null;
  isVerified?: boolean;
  language?: string;
  phoneNumber?: string | null;
  parentsEmail?: string | null;
  country?: string | null;
  linkedin?: string | null;
  instagram?: string | null;
  facebook?: string | null;
  x?: string | null;
  tiktok?: string | null;
  youtube?: string | null;
  institution?: string | null;
  plan?: string | null;
  privacyPolicy?: boolean;
  createdAt?: Date | string | null;
  archived?: boolean | null;
};

// Type guard to check if data is of type User
function isUser(data: Partial<User>): data is User {
  return data && typeof data === "object" && "id" in data && "email" in data;
}

/**
 * Helper: Delete any existing tokens of the specified type for the given user.
 * @param userId - User's unique identifier
 * @param type - The token type to delete (e.g., access, refresh, etc.)
 */
const deleteExistingTokens = async (
  userId: string,
  type: TokenType,
): Promise<void> => {
  const tokenModel = prisma.token;
  if (!tokenModel) {
    console.error("Token model not available in Prisma client");
    throw new Error("Token model not available");
  }
  await tokenModel.deleteMany({
    where: { userId, tokenType: type },
  });
};

/**
 * Generate token.
 * @param data - The user ID or user data for whom the token is generated.
 * @param expires - Exact expiration Date; used if expiresIn is not provided.
 * @param type - The type of the token (access, refresh, etc.)
 * @param secret - Secret key used for signing (defaults to ENV.JWT_SECRET)
 * @param expiresIn - Duration string/number overriding explicit expiration Date.
 * @returns The generated JWT token.
 */
export const generateToken = (
  data: string | User,
  expires: Date,
  type: TokenType,
  secret: string = ENV.JWT_SECRET,
  expiresIn?: string | number,
): string => {
  const payload: JwtPayload = {
    iat: getUnixTime(new Date()),
    exp: expiresIn ? undefined : getUnixTime(expires),
    type,
  };

  if (typeof data === "string") {
    payload.sub = data;
  } else if (isUser(data)) {
    payload.sub = data.id;
    payload.data = {
      id: data.id,
      email: data.email,
    };
  } else {
    throw new TypeError("Invalid data type for token generation");
  }

  const options: jwt.SignOptions = expiresIn
    ? { expiresIn: expiresIn as jwt.SignOptions["expiresIn"] }
    : {};
  return jwt.sign(payload, secret, options);
};

/**
 * Save a token.
 * This function always deletes any existing token for the user with the same token type
 * before creating a new record.
 * @param token - The token string
 * @param userId - The user's unique identifier
 * @param expires - Expiration Date of the token
 * @param type - Token type (access, refresh, etc.)
 * @param email - The user's email
 * @returns The created Token document.
 *
 *
 */
export const saveToken = async (
  token: string,
  userId: string,
  expires: Date,
  type: TokenType,
  email: string,
): Promise<Token> => {
  // Remove any previous tokens for this user and token type
  await deleteExistingTokens(userId, type);
  const normalizedEmail = email.toLowerCase();
  const tokenModel = prisma.token;
  if (!tokenModel) {
    console.error("Token model not available in Prisma client");
    throw new Error("Token model not available");
  }
  return await tokenModel.create({
    data: {
      token,
      email: normalizedEmail,
      userId,
      tokenExpires: expires,
      tokenType: type as string,
    },
  });
};

/**
 * Helper function to verify a token using JWT.
 */
const verifyTokenHelper = (
  token: string,
  secret: string,
): Promise<JwtPayload> => {
  return new Promise((resolve, reject) => {
    jwt.verify(token, secret, (err, decodedPayload) => {
      if (err) {
        return reject(
          createHttpError.Unauthorized("Token verification failed"),
        );
      }
      resolve(decodedPayload as JwtPayload);
    });
  });
};

/**
 * Verify token and return token document, or throw an error if it is not valid.
 * @param token - The JWT token to verify.
 * @param type - The expected token type.
 * @returns The corresponding Token document.
 */
export const verifyToken = async (
  token: string,
  type: TokenType,
): Promise<Token> => {
  const payload = await verifyTokenHelper(token, ENV.JWT_SECRET);
  console.log("Token payload:", payload);
  const tokenDoc = await prisma.token.findFirst({
    where: {
      token,
      tokenType: type,
      userId: payload.sub as string, // Ensure sub is a string
    },
  });
  if (!tokenDoc) {
    throw new Error("Token not found");
  }
  return tokenDoc;
};

/**
 * Generate auth tokens (access & refresh) for a user.
 * @param user - The user for whom tokens are generated.
 * @returns An object containing access and refresh tokens along with their expiration Dates.
 */
export const generateAuthTokens = async (
  user: User,
): Promise<{
  access: { token: string; expires: Date };
  refresh: { token: string; expires: Date };
}> => {
  const accessTokenExpires = addMinutes(
    new Date(),
    ENV.JWT_ACCESS_EXPIRATION_MINUTES,
  );
  const accessToken = generateToken(
    user.id,
    accessTokenExpires,
    TokenType.access,
  );

  const refreshTokenExpires = addDays(
    new Date(),
    ENV.JWT_REFRESH_EXPIRATION_DAYS,
  );
  const refreshToken = generateToken(
    user.id,
    refreshTokenExpires,
    TokenType.refresh,
  );

  // Ensure any existing refresh tokens are removed before saving a new one.
  await saveToken(
    refreshToken,
    user.id,
    refreshTokenExpires,
    TokenType.refresh,
    user.email,
  );

  return {
    access: { token: accessToken, expires: accessTokenExpires },
    refresh: { token: refreshToken, expires: refreshTokenExpires },
  };
};

/**
 * Generate access token for a user.
 * @param user - The user for whom the token is generated.
 * @returns An object containing the access token and its expiration Date.
 */
export const generateAccessToken = async (
  user: User,
): Promise<{ token: string; expires: Date }> => {
  const accessTokenExpires = addMinutes(
    new Date(),
    ENV.JWT_ACCESS_EXPIRATION_MINUTES,
  );
  const accessToken = generateToken(
    user.id,
    accessTokenExpires,
    TokenType.access,
  );
  return { token: accessToken, expires: accessTokenExpires };
};

/**
 * Generate reset password token.
 * Ensures any existing reset password tokens are deleted before creating a new one.
 * @param user - The user requesting a password reset.
 * @returns The reset password token string.
 */
export const generateResetPasswordToken = async (
  user: User,
): Promise<string> => {
  const expires = addMinutes(
    new Date(),
    ENV.JWT_RESET_PASSWORD_EXPIRATION_MINUTES,
  );
  const resetPasswordToken = generateToken(
    user.id,
    expires,
    TokenType.password_reset,
  );

  await saveToken(
    resetPasswordToken,
    user.id,
    expires,
    TokenType.password_reset,
    user.email,
  );
  return resetPasswordToken;
};

/**
 * Generate verify email token.
 * Ensures any existing verify email tokens are deleted before creating a new one.
 * @param user - The user requesting email verification.
 * @returns The verify email token string.
 */
export const generateVerifyEmailToken = async (user: User): Promise<string> => {
  const expires = addMinutes(
    new Date(),
    ENV.JWT_VERIFY_EMAIL_EXPIRATION_MINUTES,
  );
  const verifyEmailToken = generateToken(
    user.id,
    expires,
    TokenType.email_validation,
  );

  await saveToken(
    verifyEmailToken,
    user.id,
    expires,
    TokenType.email_validation,
    user.email,
  );
  return verifyEmailToken;
};

/**
 * Generate Apple OAuth client secret from private key.
 * Apple requires a JWT client secret generated from your private key.
 * @returns The generated Apple client secret JWT.
 */
export const generateAppleClientSecret = (useServiceId: boolean = true): string => {
  const privateKey = process.env.APPLE_PRIVATE_KEY;
  const keyId = process.env.APPLE_KEY_ID;
  const teamId = process.env.APPLE_TEAM_ID;

  // Use Service ID for web-based OAuth, App ID for native iOS app authentication
  const clientId = useServiceId
    ? process.env.APPLE_SERVICE_ID?.trim()
    : process.env.APPLE_APP_ID?.trim();

  log.debug('Apple client secret generation config check:', {
    hasPrivateKey: !!privateKey,
    privateKeyLength: privateKey?.length,
    hasKeyId: !!keyId,
    hasTeamId: !!teamId,
    hasClientId: !!clientId,
    useServiceId: useServiceId,
    keyIdPrefix: keyId?.substring(0, 8) + '...',
    teamIdPrefix: teamId?.substring(0, 8) + '...',
    clientIdPrefix: clientId?.substring(0, 8) + '...'
  });

  if (!privateKey || !keyId || !teamId || !clientId) {
    log.error('❌ Missing Apple OAuth configuration:', {
      hasPrivateKey: !!privateKey,
      hasKeyId: !!keyId,
      hasTeamId: !!teamId,
      hasClientId: !!clientId,
      useServiceId: useServiceId,
      hasServiceId: !!process.env.APPLE_SERVICE_ID,
      hasAppId: !!process.env.APPLE_APP_ID
    });
    throw new Error("Missing Apple OAuth configuration");
  }

  try {
    const now = Math.floor(Date.now() / 1000);
    const expiration = now + 15777000; // Token expires in 6 months (approx 180 days)

    const payload = {
      iss: teamId,
      iat: now,
      exp: expiration,
      aud: "https://appleid.apple.com",
      sub: clientId,
    };

    const header = {
      alg: "ES256",
      kid: keyId,
    };

    log.debug('🔐 Signing Apple client secret JWT with ES256 algorithm...');
    const clientSecret = jwt.sign(payload, privateKey, { algorithm: "ES256", header });
    log.debug('✅ Apple client secret generated successfully');

    return clientSecret;
  } catch (error: any) {
    log.error('❌ Failed to generate Apple client secret:', {
      message: error.message,
      name: error.name,
      stack: error.stack
    });
    throw error;
  }
};
