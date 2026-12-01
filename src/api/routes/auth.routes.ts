import { Router, Request, Response } from 'express';
import { getDb } from '../../config/database';
import { hashPassword, verifyPassword, generateToken, needsRehash } from '../../utils/crypto';
import { logger } from '../../utils/logger';
import { getSidFromRequest, getUserBySid, WEB_SESSION_DAYS, validateNewPassword } from '../middleware/sessionAuth';

const router = Router();

/**
 * @swagger
 * /api/auth/login:
 *   post:
 *     summary: User login
 *     tags: [Auth]
 */
router.post('/login', async (req: Request, res: Response) => {
  const { username, password } = req.body;

  if (!username || !password) {
    return res.status(400).json({ success: false, message: 'Username and password required' });
  }

  try {
    const db = getDb();
    const [users]: any = await db.query('SELECT * FROM wa_users WHERE username = ?', [username]);

    if (users.length === 0) {
      return res.status(401).json({ success: false, message: 'Invalid credentials' });
    }

    const user = users[0];
    if (!verifyPassword(password, user.password)) {
      return res.status(401).json({ success: false, message: 'Invalid credentials' });
    }

    // Upgrade legacy (weak) password hashes transparently on successful login
    if (needsRehash(user.password)) {
      await db.query('UPDATE wa_users SET password = ? WHERE id = ?', [hashPassword(password), user.id]).catch(() => {});
    }

    // Create session. Expiry is computed by the DB (NOW()) and compared by the DB, so timezones never mismatch.
    const sid = generateToken();
    await db.query(
      `INSERT INTO wa_web_sessions (sid, user_id, expires_at) VALUES (?, ?, DATE_ADD(NOW(), INTERVAL ${WEB_SESSION_DAYS} DAY))`,
      [sid, user.id]
    );

    // Housekeeping: drop expired sessions
    db.query('DELETE FROM wa_web_sessions WHERE expires_at <= NOW()').catch(() => {});

    res.cookie('wa_sid', sid, {
      httpOnly: true,
      sameSite: 'lax',
      secure: req.secure,
      path: '/',
      maxAge: WEB_SESSION_DAYS * 24 * 60 * 60 * 1000,
    });

    res.json({
      success: true,
      token: sid, // Return token for localStorage fallback
      user: {
        id: user.id,
        username: user.username,
        role: user.role,
        mustChangePassword: Number(user.must_change_password || 0) === 1,
      },
    });
  } catch (err: any) {
    logger.error(`Login error: ${err.message}`);
    res.status(500).json({ success: false, message: 'Login gagal, silakan coba lagi' });
  }
});

/**
 * @swagger
 * /api/auth/me:
 *   get:
 *     summary: Get current user info
 *     tags: [Auth]
 */
router.get('/me', async (req: Request, res: Response) => {
  const sid = getSidFromRequest(req);
  if (!sid) {
    return res.status(401).json({ success: false, message: 'Not authenticated' });
  }

  try {
    const user = await getUserBySid(sid);
    if (!user) {
      return res.status(401).json({ success: false, message: 'Session expired or invalid' });
    }
    res.json({ success: true, user });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * @swagger
 * /api/auth/logout:
 *   post:
 *     summary: Logout
 *     tags: [Auth]
 */
router.post('/logout', async (req: Request, res: Response) => {
  // Revoke every token the client may be holding (cookie and header/query token can differ)
  const header = req.headers['x-auth-token'];
  const sids = new Set<string>(
    [req.cookies?.wa_sid, Array.isArray(header) ? header[0] : header, req.query.token]
      .filter((v): v is string => typeof v === 'string' && v.length > 0)
  );
  if (sids.size > 0) {
    const db = getDb();
    await db.query('DELETE FROM wa_web_sessions WHERE sid IN (?)', [Array.from(sids)]).catch(() => {});
  }
  res.clearCookie('wa_sid', { path: '/' });
  res.json({ success: true });
});

/**
 * @swagger
 * /api/auth/profile:
 *   patch:
 *     summary: Update own profile (username / password)
 *     tags: [Auth]
 */
router.patch('/profile', async (req: Request, res: Response) => {
  const { username, password } = req.body;

  const sid = getSidFromRequest(req);
  const user = sid ? await getUserBySid(sid).catch(() => null) : null;
  if (!sid || !user) {
    return res.status(401).json({ success: false, message: 'Not authenticated' });
  }

  try {
    const db = getDb();
    const updates: string[] = [];
    const values: any[] = [];

    if (user.mustChangePassword && !password) {
      return res.status(400).json({ success: false, message: 'Anda wajib mengisi password baru untuk mengganti password bawaan' });
    }

    if (username) {
      updates.push('username = ?');
      values.push(username);
    }
    if (password) {
      const pwError = validateNewPassword(password);
      if (pwError) {
        return res.status(400).json({ success: false, message: pwError });
      }
      updates.push('password = ?');
      values.push(hashPassword(password));
      updates.push('must_change_password = 0');
    }

    if (updates.length === 0) {
      return res.status(400).json({ success: false, message: 'Nothing to update' });
    }

    values.push(user.id);
    await db.query(`UPDATE wa_users SET ${updates.join(', ')} WHERE id = ?`, values);

    // Password changed: sign out every other device of this user
    if (password) {
      await db.query('DELETE FROM wa_web_sessions WHERE user_id = ? AND sid != ?', [user.id, sid]);
    }

    res.json({ success: true, message: 'Profile updated successfully' });
  } catch (err: any) {
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(400).json({ success: false, message: 'Username already exists' });
    }
    res.status(500).json({ success: false, message: err.message });
  }
});

export default router;
