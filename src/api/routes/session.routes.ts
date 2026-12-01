import { Router, Request, Response } from 'express';
import { getSessionManager } from '../../services/SessionManager';
import * as QRCode from 'qrcode';
import { logger } from '../../utils/logger';
import { getDb } from '../../config/database';
import { requireAdmin } from '../middleware/sessionAuth';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: Sessions
 *   description: WhatsApp session management
 */

/**
 * @swagger
 * /api/sessions:
 *   get:
 *     summary: List all sessions
 *     tags: [Sessions]
 *     responses:
 *       200:
 *         description: List of all sessions with live status
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       id:
 *                         type: string
 *                       name:
 *                         type: string
 *                       phone_number:
 *                         type: string
 *                       status:
 *                         type: string
 *                       daily_sent_count:
 *                         type: integer
 *                       daily_limit:
 *                         type: integer
 */
// GET /api/sessions — List all sessions
router.get('/', async (_req: Request, res: Response) => {
  try {
    const sm = getSessionManager();
    const dbSessions = await sm.getAllSessionsFromDb();
    const liveSessions = sm.getAllSessions();

    // Merge live status into DB records
    const merged = dbSessions.map((dbRow: any) => {
      const live = liveSessions.find((s) => s.id === dbRow.id);
      const currentStatus = live?.status || dbRow.status;
      const isActive = currentStatus === 'active';
      return {
        id: dbRow.id,
        name: dbRow.name,
        // Only provide phone_number if session is truly active
        phone_number: isActive ? (live?.phoneNumber || dbRow.phone_number) : null,
        status: currentStatus,
        is_enabled: dbRow.is_enabled === 1,
        daily_sent_count: live?.dailySentCount ?? dbRow.daily_sent_count,
        daily_limit: dbRow.daily_limit,
        last_sent_at: dbRow.last_sent_at,
        last_connected_at: dbRow.last_connected_at,
        created_at: dbRow.created_at,
      };
    });

    res.json({ success: true, data: merged });
  } catch (err: any) {
    logger.error(`GET /sessions error: ${err.message}`);
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * @swagger
 * /api/sessions:
 *   post:
 *     summary: Create a new session
 *     tags: [Sessions]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - name
 *             properties:
 *               name:
 *                 type: string
 *                 example: "Nomor Utama"
 *     responses:
 *       200:
 *         description: Session created successfully
 *       400:
 *         description: Name is required
 */
// POST /api/sessions — Create new session
router.post('/', async (req: Request, res: Response) => {
  try {
    const { name, dailyLimit } = req.body;
    if (!name) {
      res.status(400).json({ success: false, message: 'name is required' });
      return;
    }

    const sm = getSessionManager();
    const session = await sm.createSession(name, dailyLimit ? parseInt(dailyLimit as any) : 200);

    res.json({
      success: true,
      data: session,
      message: `Session "${name}" created with limit ${dailyLimit || 200}.`,
    });
  } catch (err: any) {
    logger.error(`POST /sessions error: ${err.message}`);
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * @swagger
 * /api/sessions/{id}/qr:
 *   get:
 *     summary: Get QR Code via SSE stream
 *     tags: [Sessions]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: SSE stream for QR updates
 */
// GET /api/sessions/:id/qr — QR Code via SSE (Server-Sent Events)
router.get('/:id/qr', async (req: Request, res: Response) => {
  try {
    const id = req.params.id as string;
    const sm = getSessionManager();
    let session = sm.getSession(id);

    if (!session) {
      // Check if session exists in DB
      const dbSessions = await sm.getAllSessionsFromDb();
      const sessionData = dbSessions.find(s => s.id === id);
      if (!sessionData) {
        res.status(404).json({ success: false, message: 'Session not found' });
        return;
      }
      if (Number(sessionData.is_enabled) === 0) {
        res.status(409).json({ success: false, message: 'Sesi sedang dinonaktifkan. Aktifkan dulu sebelum menghubungkan.' });
        return;
      }
      // Auto connect session into memory
      await sm.connectSession(id, sessionData.name).catch(() => {});
      session = sm.getSession(id);
    }

    // If already connected, no QR needed
    if (session && session.info.status === 'active') {
      res.json({
        success: true,
        status: 'connected',
        phone_number: session.info.phoneNumber,
        message: 'Already connected, no QR needed',
      });
      return;
    }

    // SSE stream for QR updates - disable buffering for Nginx/proxies
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    // Send immediate initial status or QR if available
    if (session?.info?.qr) {
      const qrDataUrl = session.info.qr.startsWith('data:image/')
        ? session.info.qr
        : await QRCode.toDataURL(session.info.qr, { margin: 2 }).catch(() => null);

      if (qrDataUrl) {
        res.write(`data: ${JSON.stringify({ type: 'qr', qr: qrDataUrl })}\n\n`);
      }
    } else {
      res.write(`data: ${JSON.stringify({ type: 'waiting', status: session?.info?.status || 'connecting' })}\n\n`);
    }

    const onQr = async (data: { sessionId: string; qr: string }) => {
      if (data.sessionId === id) {
        try {
          // data.qr is already a Data URL from SessionManager, send directly
          res.write(`data: ${JSON.stringify({ type: 'qr', qr: data.qr })}\n\n`);
        } catch (e) {
          logger.error(`QR stream error: ${e}`);
        }
      }
    };

    const onConnected = (data: { sessionId: string; phoneNumber: string }) => {
      if (data.sessionId === id) {
        res.write(`data: ${JSON.stringify({ type: 'connected', phone_number: data.phoneNumber })}\n\n`);
        cleanup();
        res.end();
      }
    };

    const onSyncProgress = (data: any) => {
      if (data.sessionId === id) {
        res.write(`data: ${JSON.stringify({ type: 'sync_progress', ...data })}\n\n`);
      }
    };

    sm.on('qr.updated', onQr);
    sm.on('connected', onConnected);
    sm.on('sync.progress', onSyncProgress);

    // Heartbeat keeps proxies from closing an idle stream
    const heartbeat = setInterval(() => res.write(': ping\n\n'), 25000);

    const cleanup = () => {
      clearInterval(heartbeat);
      sm.removeListener('qr.updated', onQr);
      sm.removeListener('connected', onConnected);
      sm.removeListener('sync.progress', onSyncProgress);
    };

    req.on('close', cleanup);
  } catch (err: any) {
    logger.error(`GET /sessions/:id/qr error: ${err.message}`);
    res.status(500).json({ success: false, message: err.message });
  }
});

// GET /api/sessions/:id/qr-image — Simple QR image (for dashboard)
router.get('/:id/qr-image', async (req: Request, res: Response) => {
  try {
    const id = req.params.id as string;
    const sm = getSessionManager();
    let session = sm.getSession(id);

    if (!session) {
      const dbSessions = await sm.getAllSessionsFromDb();
      const sessionData = dbSessions.find(s => s.id === id);
      if (!sessionData) {
        res.status(404).json({ success: false, message: 'Session not found in database', status: 'disconnected' });
        return;
      }
      if (Number(sessionData.is_enabled) === 0) {
        res.json({ success: true, qr: null, status: 'disabled', lastError: null, waVersion: sm.getWaVersion() });
        return;
      }
      await sm.connectSession(id, sessionData.name).catch(() => {});
      session = sm.getSession(id);
    }

    if (!session || !session.info.qr) {
      // Not an error: QR is still being generated. Include the last connection failure (if any)
      // so the dashboard can show WHY no QR has appeared yet.
      res.json({
        success: true,
        qr: null,
        status: session ? session.info.status : 'disconnected',
        lastError: sm.getLastError(id) || null,
        waVersion: sm.getWaVersion(),
      });
      return;
    }

    const qrDataUrl = session.info.qr.startsWith('data:image/')
      ? session.info.qr
      : await QRCode.toDataURL(session.info.qr, { width: 300, margin: 2 }).catch(() => null);

    if (!qrDataUrl) {
      res.status(500).json({ success: false, message: 'Failed to format QR image' });
      return;
    }

    res.json({ success: true, qr: qrDataUrl, status: session.info.status });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * @swagger
 * /api/sessions/{id}/status:
 *   get:
 *     summary: Get session status
 *     tags: [Sessions]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Session status data
 */
// GET /api/sessions/:id/status — Session status
router.get('/:id/status', async (req: Request, res: Response) => {
  try {
    const id = req.params.id as string;
    const sm = getSessionManager();
    const session = sm.getSession(id);

    if (!session) {
      // Check DB
      const db = getDb();
      const [rows] = await db.query('SELECT * FROM wa_sessions WHERE id = ?', [id]);
      const dbRow = (rows as any[])[0];
      if (dbRow) {
        res.json({ success: true, data: { ...dbRow, live: false } });
        return;
      }
      res.status(404).json({ success: false, message: 'Session not found' });
      return;
    }

    res.json({
      success: true,
      data: {
        ...session.info,
        live: true,
      },
    });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * @swagger
 * /api/sessions/{id}:
 *   patch:
 *     summary: Update a session
 *     tags: [Sessions]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name:
 *                 type: string
 *               dailyLimit:
 *                 type: number
 *     responses:
 *       200:
 *         description: Session updated successfully
 */
// PATCH /api/sessions/:id — Update session
router.patch('/:id', async (req: Request, res: Response) => {
  try {
    const id = req.params.id as string;
    const { name, dailyLimit } = req.body;
    const sm = getSessionManager();
    
    await sm.updateSession(id, { name, dailyLimit: dailyLimit ? parseInt(dailyLimit as any) : undefined });
    res.json({ success: true, message: 'Session updated successfully' });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * @swagger
 * /api/sessions/{id}:
 *   delete:
 *     summary: Delete a session
 *     tags: [Sessions]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Session deleted
 */
// POST /api/sessions/bulk-delete — Delete multiple sessions
router.post('/bulk-delete', requireAdmin, async(req: Request, res: Response) => {
  try {
    const { ids } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ success: false, message: 'Array of ids is required' });
    }
    const sm = getSessionManager();
    for (const id of ids) {
      try {
        await sm.deleteSession(id);
      } catch (e: any) {
        logger.error(`Error deleting session ${id}: ${e.message}`);
      }
    }
    res.json({ success: true, message: `${ids.length} sesi berhasil dihapus` });
  } catch (err: any) {
    logger.error(`POST /sessions/bulk-delete error: ${err.message}`);
    res.status(500).json({ success: false, message: err.message });
  }
});

// DELETE /api/sessions/all — Delete all sessions
router.delete('/all', requireAdmin, async(req: Request, res: Response) => {
  try {
    const sm = getSessionManager();
    const sessions = await sm.getAllSessionsFromDb();
    for (const s of sessions) {
      try {
        await sm.deleteSession(s.id);
      } catch (e: any) {
        logger.error(`Error deleting session ${s.id}: ${e.message}`);
      }
    }
    res.json({ success: true, message: 'Semua sesi berhasil dihapus' });
  } catch (err: any) {
    logger.error(`DELETE /sessions/all error: ${err.message}`);
    res.status(500).json({ success: false, message: err.message });
  }
});

// DELETE /api/sessions/:id — Delete session
router.delete('/:id', requireAdmin, async(req: Request, res: Response) => {
  try {
    const id = req.params.id as string;
    const sm = getSessionManager();
    await sm.deleteSession(id);
    res.json({ success: true, message: 'Session deleted' });
  } catch (err: any) {
    logger.error(`DELETE /sessions/:id error: ${err.message}`);
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * @swagger
 * /api/sessions/{id}/connect:
 *   post:
 *     summary: Start connection for existing session
 *     tags: [Sessions]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Connection process started
 */
// POST /api/sessions/:id/connect — Start/Re-start connection for existing session
router.post('/:id/connect', async (req: Request, res: Response) => {
  try {
    const id = req.params.id as string;
    const sm = getSessionManager();
    
    // Check if session exists in DB first
    const dbSessions = await sm.getAllSessionsFromDb();
    const sessionData = dbSessions.find(s => s.id === id);
    
    if (!sessionData) {
      res.status(404).json({ success: false, message: 'Session not found in database' });
      return;
    }

    if (Number(sessionData.is_enabled) === 0) {
      res.status(409).json({ success: false, message: 'Sesi sedang dinonaktifkan. Aktifkan dulu sebelum menghubungkan.' });
      return;
    }

    logger.info(`🔄 [RE-CONNECT] User manually triggered reconnection for session: ${id}`);
    await sm.connectSession(id, sessionData.name);
    res.json({ success: true, message: 'Re-connection started' });
  } catch (err: any) {
    logger.error(`POST /sessions/:id/connect error: ${err.message}`);
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * @swagger
 * /api/sessions/{id}/restart:
 *   post:
 *     summary: Restart session
 *     tags: [Sessions]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Session restart triggered
 */
// POST /api/sessions/:id/restart — Restart session
router.post('/:id/restart', async (req: Request, res: Response) => {
  try {
    const id = req.params.id as string;
    const sm = getSessionManager();
    const session = await sm.restartSession(id);

    if (!session) {
      res.status(404).json({ success: false, message: 'Session not found' });
      return;
    }

    res.json({ success: true, data: session, message: 'Session restarting...' });
  } catch (err: any) {
    logger.error(`POST /sessions/:id/restart error: ${err.message}`);
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * @swagger
 * /api/sessions/{id}/disconnect:
 *   post:
 *     summary: Disconnect session (Shut down browser)
 *     tags: [Sessions]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Session disconnected
 */
// POST /api/sessions/:id/disconnect — Disconnect session
router.post('/:id/disconnect', async (req: Request, res: Response) => {
  try {
    const id = req.params.id as string;
    const sm = getSessionManager();
    await sm.disconnectSession(id);
    res.json({ success: true, message: 'Session disconnected' });
  } catch (err: any) {
    logger.error(`POST /sessions/:id/disconnect error: ${err.message}`);
    res.status(500).json({ success: false, message: err.message });
  }
});

// POST /api/sessions/:id/toggle — Enable/Disable session
router.post('/:id/toggle', async (req: Request, res: Response) => {
  try {
    const id = req.params.id as string;
    const raw = req.body?.enabled;
    if (raw === undefined || raw === null) {
      return res.status(400).json({ success: false, message: 'Field "enabled" wajib diisi (true/false)' });
    }
    const enabled = raw === true || raw === 1 || raw === '1' || String(raw).toLowerCase() === 'true';
    const sm = getSessionManager();

    await sm.updateSessionEnabledStatus(id, enabled);
    res.json({ success: true, message: `Session ${enabled ? 'enabled' : 'disabled'}` });
  } catch (err: any) {
    logger.error(`POST /sessions/:id/toggle error: ${err.message}`);
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * @swagger
 * /api/sessions/{id}/sync:
 *   post:
 *     summary: Trigger contact sync for a specific session
 *     tags: [Sessions]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Sync triggered
 */
// POST /api/sessions/:id/sync — Trigger contact sync for a specific session
router.post('/:id/sync', async (req: Request, res: Response) => {
  try {
    const id = req.params.id as string;
    const sm = getSessionManager();
    const session = sm.getSession(id);

    if (!session || session.info.status !== 'active') {
      return res.status(400).json({ success: false, message: 'Sesi WhatsApp tidak aktif atau tidak ditemukan.' });
    }

    logger.info(`🔄 Manual Sync Triggered for session: ${id}`);
    
    // Trigger sync in background
    sm.syncSession(id).catch(err => {
      logger.error(`Error manually syncing session ${id}: ${err.message}`);
    });

    res.json({ success: true, message: 'Sinkronisasi sedang diproses di latar belakang.' });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * @swagger
 * /api/sessions/sync-all-contacts:
 *   post:
 *     summary: Trigger contact sync from all active sessions
 *     tags: [Sessions]
 *     responses:
 *       200:
 *         description: Sync triggered
 */
// POST /api/sessions/sync-all-contacts — Trigger contact sync from all active sessions without restarting
router.post('/sync-all-contacts', async (req: Request, res: Response) => {
  try {
    const sm = getSessionManager();
    const allSessions = sm.getAllSessions().filter(s => s.status === 'active');
    
    if (allSessions.length === 0) {
      return res.status(400).json({ success: false, message: 'Tidak ada sesi WhatsApp yang aktif untuk ditarik datanya.' });
    }

    logger.info(`🔄 Manual Sync Triggered. Menarik data kontak langsung dari ${allSessions.length} sesi aktif...`);

    // Fetch contacts from active clients without restarting!
    for (const session of allSessions) {
      sm.syncSession(session.id).catch(err => 
        logger.error(`Error pulling contacts/history for session ${session.id}: ${err}`)
      );
    }
    
    res.json({ success: true, message: 'Sinkronisasi berhasil ditarik tanpa restart.' });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * @swagger
 * /api/sessions/{id}/clear-data:
 *   post:
 *     summary: Clear chats and contacts for a specific session
 *     tags: [Sessions]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Data cleared successfully
 */
// POST /api/sessions/:id/clear-data — Clear chats and contacts for a specific session (Chunked for performance)
router.post('/:id/clear-data', requireAdmin, async(req: Request, res: Response) => {
  try {
    const id = req.params.id as string;
    const db = getDb();

    logger.info(`🧹 Starting chunked cleanup for session: ${id}`);

    let totalChatsDeleted = 0;
    let totalContactsDeleted = 0;
    
    // Chunked delete for chats
    let affectedChats = 1;
    while (affectedChats > 0) {
      const [res]: any = await db.query('DELETE FROM wa_chats WHERE session_id = ? LIMIT 2000', [id]);
      affectedChats = res.affectedRows;
      totalChatsDeleted += affectedChats;
      if (affectedChats > 0) await new Promise(r => setTimeout(r, 100)); // Small pause
    }
    
    // Chunked delete for contacts
    let affectedContacts = 1;
    while (affectedContacts > 0) {
      const [res]: any = await db.query('DELETE FROM wa_contacts WHERE session_id = ? LIMIT 2000', [id]);
      affectedContacts = res.affectedRows;
      totalContactsDeleted += affectedContacts;
      if (affectedContacts > 0) await new Promise(r => setTimeout(r, 100)); // Small pause
    }
    
    res.json({ 
      success: true, 
      message: 'Data cleared successfully in chunks',
      details: {
        chats_deleted: totalChatsDeleted,
        contacts_deleted: totalContactsDeleted
      }
    });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// POST /api/sessions/reset-all-data — Nuclear option to clear everything except sessions
router.post('/reset-all-data', requireAdmin, async(_req: Request, res: Response) => {
  try {
    logger.warn('🚨 NUCLEAR RESET INITIATED: Clearing all chats, contacts, and mappings...');

    // Session variables (FOREIGN_KEY_CHECKS) are per connection: use a single dedicated one
    const conn = await getDb().getConnection();
    try {
      await conn.query('SET FOREIGN_KEY_CHECKS = 0');
      await conn.query('TRUNCATE TABLE wa_chats');
      await conn.query('TRUNCATE TABLE wa_contacts');
      await conn.query('TRUNCATE TABLE wa_jid_mappings').catch(() => {});
    } finally {
      await conn.query('SET FOREIGN_KEY_CHECKS = 1').catch(() => {});
      conn.release();
    }

    res.json({ success: true, message: 'All data has been wiped. Refresh to start fresh sync.' });
  } catch (err: any) {
    logger.error(`POST /sessions/reset-all-data error: ${err.message}`);
    res.status(500).json({ success: false, message: err.message });
  }
});

export default router;
