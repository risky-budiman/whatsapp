import crypto from 'crypto';

const ITERATIONS = 210000;
const LEGACY_ITERATIONS = 1000;

/**
 * Hash password using PBKDF2 (Native Node.js).
 * Format: pbkdf2$<iterations>$<salt>$<hash>
 */
export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.pbkdf2Sync(password, salt, ITERATIONS, 64, 'sha512').toString('hex');
  return `pbkdf2$${ITERATIONS}$${salt}$${hash}`;
}

/**
 * Verify password against stored hash. Supports the new format and the legacy
 * "salt:hash" format (1000 iterations) so existing accounts keep working.
 */
export function verifyPassword(password: string, storedHash: string): boolean {
  if (!storedHash) return false;

  let iterations: number;
  let salt: string;
  let originalHash: string;

  if (storedHash.startsWith('pbkdf2$')) {
    const [, iter, s, h] = storedHash.split('$');
    iterations = parseInt(iter, 10);
    salt = s;
    originalHash = h;
  } else {
    [salt, originalHash] = storedHash.split(':');
    iterations = LEGACY_ITERATIONS;
  }

  if (!salt || !originalHash || !iterations) return false;

  const hash = crypto.pbkdf2Sync(password, salt, iterations, 64, 'sha512');
  const expected = Buffer.from(originalHash, 'hex');
  return expected.length === hash.length && crypto.timingSafeEqual(hash, expected);
}

/**
 * True when the stored hash uses the old weak format and should be re-hashed.
 */
export function needsRehash(storedHash: string): boolean {
  return !storedHash.startsWith(`pbkdf2$${ITERATIONS}$`);
}

/**
 * Generate random session token
 */
export function generateToken(): string {
  return crypto.randomBytes(32).toString('hex');
}
