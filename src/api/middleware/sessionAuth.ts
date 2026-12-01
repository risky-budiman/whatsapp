import { Request, Response, NextFunction } from 'express';
import { getDb } from '../../config/database';
import { logger } from '../../utils/logger';

export const WEB_SESSION_DAYS = 7;

export interface AuthUser {
  id: string;
  username: string;
  role: 'admin' | 'staff';
  /** true while the account still uses the default/initial password */
  mustChangePassword: boolean;
}

export const DEFAULT_ADMIN_PASSWORD = 'admin123';
export const MIN_PASSWORD_LENGTH = 8;

/** Validate a new password; returns an error message or null */
export function validateNewPassword(password: string): string | null {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    return `Password minimal ${MIN_PASSWORD_LENGTH} karakter`;
  }
  if (password === DEFAULT_ADMIN_PASSWORD) {
    return 'Password tidak boleh sama dengan password bawaan';
  }
  return null;
}

/**
 * Extract web session token from cookie, X-Auth-Token header, or ?token= query
 * (EventSource cannot send custom headers, so SSE streams use the query token).
 */
export function getSidFromRequest(req: Request): string | null {
  const headerToken = req.headers['x-auth-token'];
  const header = Array.isArray(headerToken) ? headerToken[0] : headerToken;
  const query = typeof req.query.token === 'string' ? req.query.token : undefined;
  const sid = req.cookies?.wa_sid || header || query;
  return sid ? String(sid) : null;
}

/**
 * Resolve a web session token to its user. Returns null when the token is unknown,
 * expired, or belongs to a user that no longer exists.
 */
export async function getUserBySid(sid: string): Promise<AuthUser | null> {
  const db = getDb();
  // u.* keeps auth working even if the must_change_password column has not been added yet
  const [rows]: any = await db.query(
    `SELECT u.*
       FROM wa_web_sessions s
       JOIN wa_users u ON u.id = s.user_id
      WHERE s.sid = ? AND s.expires_at > NOW()`,
    [sid]
  );
  if (rows.length === 0) return null;
  const u = rows[0];
  return {
    id: u.id,
    username: u.username,
    role: u.role,
    mustChangePassword: Number(u.must_change_password || 0) === 1,
  };
}

/**
 * Only allow admins (or the system API key) through.
 */
export function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if ((req as any).isApiKeyAuth || (req as any).userRole === 'admin') return next();
  res.status(403).json({ success: false, message: 'Akses ditolak: hanya admin yang dapat melakukan aksi ini' });
}

/**
 * Strict cookie/token session check (kept for routes that must never accept the API key).
 */
export async function sessionAuth(req: Request, res: Response, next: NextFunction) {
  const sid = getSidFromRequest(req);
  if (!sid) {
    return res.status(401).json({ success: false, message: 'Unauthorized: No session found' });
  }

  try {
    const user = await getUserBySid(sid);
    if (!user) {
      res.clearCookie('wa_sid');
      return res.status(401).json({ success: false, message: 'Unauthorized: Session expired' });
    }
    (req as any).userId = user.id;
    (req as any).userRole = user.role;
    next();
  } catch (err: any) {
    logger.error(`Session auth error: ${err.message}`);
    res.status(500).json({ success: false, message: 'Internal server error during authentication' });
  }
}
