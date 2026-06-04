import axios from "axios";
import bcrypt from "bcryptjs";
import { createHash } from "node:crypto";

/**
 * Compare plain text password with hashed password
 * @param {string} plainPassword
 * @param {string} hashedPassword
 * @returns {Promise<boolean>}
 */
export const isPasswordMatch = async (
  plainPassword: string,
  hashedPassword: string,
): Promise<boolean> => {
  return bcrypt.compare(plainPassword, hashedPassword);
};

export const isPasswordCompromised = async (
  password: string,
): Promise<boolean> => {
  const hashValue = createHash('sha1').update(password).digest('hex').toUpperCase();
  const prefix = hashValue.slice(0, 5);
  const suffix = hashValue.slice(5);

  const response = await axios.get(
    `https://api.pwnedpasswords.com/range/${prefix}`,
  );
  const hashes = response.data.split("\r\n");

  for (const hash of hashes) {
    const [hashSuffix] = hash.split(":");
    if (hashSuffix === suffix) {
      return true;
    }
  }

  return false;
};

export const isEmailTemporay = async (email: string): Promise<boolean> => {
  const domain = email.split("@")[1];
  const response = await axios.get(
    `https://disposable.debounce.io/?domain=${domain}`,
  );
  return response.data.disposable;
};

export const isEmailTemporayII = async (email: string): Promise<boolean> => {
  const response = await axios.get(
    `https://block-temp-email.vercel.app/api/${email}`,
  );
  return response.data.blocked;
};

/**
 * Generate a unique username
 * @param {string} firstName
 * @param {string} lastName
 * @returns {string}
 * @example
 * const username = generateUsername("John", "Doe");
 * // john.doe.a1b2c3
 */
export const generateUsername = (firstName: string, lastName: string) => {
  const hash = createHash("md5")
    .update(`${firstName}${lastName}${Date.now()}`)
    .digest("hex")
    .slice(0, 6);
  return `${firstName.toLowerCase()}.${lastName.toLowerCase()}.${hash}`;
};
