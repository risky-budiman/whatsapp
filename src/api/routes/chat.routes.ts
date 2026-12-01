import { Router, Request, Response } from 'express';
import { getDb } from '../../config/database';
import { getSessionManager } from '../../services/SessionManager';
import { logger } from '../../utils/logger';
import { v4 as uuidv4 } from 'uuid';
import { toWhatsAppJid, normalizeChatJid, jidVariants } from '../../utils/phone';
import { requireAdmin } from '../middleware/sessionAuth';
import { queueMessage } from '../../services/QueueService';
import { getAntiBanEngine } from '../../services/AntiBanEngine';

const router = Router();
const chatClients: Set<Response> = new Set();

// Emit chat event to all connected SSE clients
export function emitChatEvent(data: any) {
  const payload = `data: ${JSON.stringify(data)}\n\n`;
  for (const client of chatClients) {
    try {
      client.write(payload);
    } catch (err) {
      chatClients.delete(client);
    }
  }
}

/**
 * Store a message sent by this gateway in wa_chats and notify the Live Chat UI.
 * Baileys also reports our own sent message via messages.upsert; whichever writer inserts the
 * row first wins (unique message_id) and only that one emits the SSE event, so the UI never
 * shows a message twice and the API never fails with a duplicate-key error after sending.
 */
export async function recordOutgoingChat(params: {
  sessionId: string;
  jid: string;
  waMessageId: string | null;
  text: string;
  chatId?: string;
}): Promise<void> {
  const db = getDb();
  const chatId = params.chatId || uuidv4();
  const jid = normalizeChatJid(params.jid);
  const [result]: any = await db.query(
    `INSERT INTO wa_chats (id, session_id, phone_number, message_id, message_text, is_from_me, status)
     VALUES (?, ?, ?, ?, ?, 1, 'sent')
     ON DUPLICATE KEY UPDATE is_from_me = 1, session_id = VALUES(session_id), phone_number = VALUES(phone_number)`,
    [chatId, params.sessionId, jid, params.waMessageId, params.text]
  );

  // affectedRows: 1 = inserted, 2 = updated an existing row (already announced), 0 = unchanged
  if (result?.affectedRows === 1) {
    emitChatEvent({
      type: 'message',
      id: chatId,
      session_id: params.sessionId,
      phone_number: jid,
      message_text: params.text,
      is_from_me: true,
      status: 'sent',
      created_at: new Date(),
    });
  }
}

/**
 * @swagger
 * tags:
 *   name: Chats
 *   description: Real-time chat and history
 */

/**
 * @swagger
 * /api/chats/logs:
 *   get:
 *     summary: Get all message logs
 *     tags: [Chats]
 *     parameters:
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *         description: Number of records to return
 *       - in: query
 *         name: offset
 *         schema:
 *           type: integer
 *         description: Pagination offset
 *     responses:
 *       200:
 *         description: List of message logs with contact names
 */
// GET /api/chats/logs — List all message logs
router.get('/logs', async (req: Request, res: Response) => {
  try {
    const db = getDb();

    const limit = parseInt((req.query.limit as string) || '50', 10);
    const offset = parseInt((req.query.offset as string) || '0', 10);
    const q = ((req.query.q as string) || '').trim();
    const status = ((req.query.status as string) || 'all').trim();

    const conditions: string[] = [];
    const params: any[] = [];

    if (status && status !== 'all') {
      conditions.push('l.status = ?');
      params.push(status);
    }

    if (q) {
      conditions.push('(l.target_phone LIKE ? OR l.message_content LIKE ? OR s.name LIKE ?)');
      params.push(`%${q}%`, `%${q}%`, `%${q}%`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const [rows]: any = await db.query(
      `SELECT 
         l.id, 
         l.target_phone, 
         l.message_content, 
         l.status, 
         l.error,
         l.metadata,
         l.created_at, 
         l.session_id, 
         s.name as session_name,
         (SELECT wc.name FROM wa_contacts wc WHERE wc.phone_number = l.target_phone OR wc.phone_number = CONCAT(l.target_phone, '@c.us') OR wc.phone_number = CONCAT(l.target_phone, '@g.us') LIMIT 1) as contact_name
       FROM wa_message_logs l
       LEFT JOIN wa_sessions s ON l.session_id = s.id
       ${whereClause}
       ORDER BY l.created_at DESC 
       LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );

    const countSql = `SELECT COUNT(*) as count FROM wa_message_logs l LEFT JOIN wa_sessions s ON l.session_id = s.id ${whereClause}`;
    const [totalRows]: any = await db.query(countSql, params);
    const total = Number(totalRows[0]?.count || 0);

    res.json({
      success: true,
      data: rows || [],
      meta: {
        total,
        limit,
        offset
      }
    });
  } catch (err: any) {
    logger.error(`GET /chats/logs error: ${err.message}`);
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * @swagger
 * /api/chats:
 *   get:
 *     summary: Get recent conversations
 *     tags: [Chats]
 *     responses:
 *       200:
 *         description: List of latest conversations
 */
// GET /api/chats — Get recent conversations
router.get('/', async (_req: Request, res: Response) => {
  try {
    const db = getDb();
    const [rows] = await db.query(`
      WITH RankedChats AS (
        SELECT 
          c.phone_number as raw_jid,
          REPLACE(REPLACE(REPLACE(c.phone_number, '@s.whatsapp.net', ''), '@c.us', ''), '@lid', '') as clean_phone,
          c.message_text, 
          c.created_at, 
          c.is_from_me, 
          c.status,
          ROW_NUMBER() OVER (PARTITION BY REPLACE(REPLACE(REPLACE(c.phone_number, '@s.whatsapp.net', ''), '@c.us', ''), '@lid', '') ORDER BY c.created_at DESC) as rn
        FROM wa_chats c
      )
      SELECT 
        COALESCE(wjm.phone_number, r.clean_phone) as display_phone,
        r.raw_jid,
        r.message_text, 
        r.created_at, 
        r.is_from_me, 
        r.status, 
        (SELECT wc.name FROM wa_contacts wc
          WHERE wc.phone_number IN (r.raw_jid, r.clean_phone, CONCAT(r.clean_phone, '@c.us'))
            AND wc.name IS NOT NULL AND wc.name != ''
          LIMIT 1) as contact_name
      FROM RankedChats r
      LEFT JOIN wa_jid_mappings wjm ON wjm.jid = r.raw_jid
      WHERE r.rn = 1
      ORDER BY r.created_at DESC
      LIMIT 100
    `);
    res.json({ success: true, data: rows });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * @swagger
 * /api/chats/send-message:
 *   get:
 *     summary: Send message via GET (for external alerts)
 *     tags: [Chats]
 *     parameters:
 *       - in: query
 *         name: phone
 *         required: true
 *         schema:
 *           type: string
 *         description: Target phone number
 *       - in: query
 *         name: message
 *         required: true
 *         schema:
 *           type: string
 *         description: Message content
 *       - in: query
 *         name: api_key
 *         required: true
 *         schema:
 *           type: string
 *         description: Your API Key
 *       - in: query
 *         name: sessionId
 *         schema:
 *           type: string
 *         description: Specific session ID (optional)
 *     responses:
 *       200:
 *         description: Message sent successfully
 *   post:
 *     summary: Send message via POST (Supports multiple numbers)
 *     tags: [Chats]
 *     parameters:
 *       - in: query
 *         name: api_key
 *         schema:
 *           type: string
 *         description: Your API Key (Optional if logged in or using x-api-key header)
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - message
 *             properties:
 *               phone:
 *                 type: string
 *                 description: Target phone number (e.g. "0812...", "+62812...") or multiple numbers separated by comma
 *               phones:
 *                 type: array
 *                 items:
 *                   type: string
 *                 description: Array of target phone numbers
 *               message:
 *                 type: string
 *                 description: Message text
 *               sessionId:
 *                 type: string
 *                 description: Session ID (Optional, defaults to best active session/Rotation)
 *               mode:
 *                 type: string
 *                 enum: [safe, fast]
 *                 default: safe
 *                 description: "'safe' uses human-like typing simulation and anti-ban delay (recommended). 'fast' delivers immediately with minimal delay."
 *               delay:
 *                 type: integer
 *                 description: Custom delay in seconds between numbers (Optional, default 5-15s for safe mode, 1s for fast mode)
 *     responses:
 *       200:
 *         description: Message(s) processed
 */
// GET /api/chats/send-message — Simplified endpoint for external alerts/monitoring
router.get('/send-message', async (req: Request, res: Response) => {
  try {
    const { phone, message, sessionId } = req.query;

    if (!phone || !message) {
      return res.status(400).json({ success: false, message: 'Missing phone or message query parameters' });
    }

    const db = getDb();
    let finalSessionId = sessionId as string;
    const sm = getSessionManager();

    // If no sessionId, pick the best active session (least load)
    if (!finalSessionId || finalSessionId === 'auto' || finalSessionId === 'string') {
      finalSessionId = sm.getBestSession()?.id as string;
      if (!finalSessionId) {
        return res.status(400).json({ success: false, message: 'No active WhatsApp session found' });
      }
    }

    const session = sm.getSession(finalSessionId);
    if (!session || session.info.status !== 'active') {
      return res.status(400).json({ success: false, message: 'Session not found or not initialized' });
    }

    const targetJid = toWhatsAppJid(phone as string);
    const result = await sm.sendMessage(finalSessionId, targetJid, message as string, { checkExists: true });
    const waMessageId = result?.id?._serialized || result?.id?.id || null;

    // The message is already delivered: bookkeeping errors must not turn this into a failure
    try {
      await recordOutgoingChat({ sessionId: finalSessionId, jid: targetJid, waMessageId, text: message as string });
      await db.query(`
        INSERT INTO wa_message_logs (id, session_id, target_phone, message_content, direction, status, metadata)
        VALUES (?, ?, ?, ?, 'outgoing', 'sent', ?)
      `, [uuidv4(), finalSessionId, targetJid, message, JSON.stringify({ waMessageId })]);
    } catch (logErr: any) {
      logger.error(`[GET_SEND_ERROR] Database log error: ${logErr.message}`);
    }

    res.json({
      success: true,
      message: 'Message sent successfully via GET',
      data: { waMessageId, sessionId: finalSessionId }
    });
  } catch (err: any) {
    logger.error(`GET /send-message error: ${err.message}`);
    res.status(500).json({ success: false, message: err.message });
  }
});

// POST /api/chats/send-message — Send message via POST (Supports multiple numbers with queue & anti-ban protection)
router.post('/send-message', async (req: Request, res: Response) => {
  try {
    const { 
      phone, 
      phones, 
      message, 
      sessionId, 
      queue: forceQueue,
      mode: requestedMode,
      delay: customDelaySec
    } = req.body;

    // Determine mode: 'safe' (default) vs 'fast'
    const mode: 'safe' | 'fast' = requestedMode === 'fast' ? 'fast' : 'safe';

    let rawPhones: string[] = [];
    if (phones && Array.isArray(phones)) {
      rawPhones = phones;
    } else if (phone && typeof phone === 'string') {
      rawPhones = phone.split(',').map(p => p.trim()).filter(p => p);
    }

    // Sanitize and filter valid numbers
    const targetPhones: string[] = rawPhones
      .map(p => {
        const trimmed = String(p).trim();
        // If it's a group, keep as is
        if (trimmed.includes('@g.us') || (trimmed.includes('-') && !trimmed.includes('@'))) {
          return trimmed;
        }
        // Normalize digits (e.g. 0812... -> 62812...)
        return toWhatsAppJid(trimmed);
      })
      .filter(p => p.length > 0);

    if (targetPhones.length === 0 || !message) {
      return res.status(400).json({ 
        success: false, 
        message: 'Missing valid phone/phones array or message in body' 
      });
    }

    const sm = getSessionManager();
    const db = getDb();
    let finalSessionId = sessionId as string;

    // Check if queue should be used:
    // When sending in 'safe' mode with > 1 number OR forceQueue is set to true, use queue
    const shouldQueue = (targetPhones.length > 1 && mode === 'safe') || forceQueue === true;

    if (shouldQueue) {
      let queuedViaRedis = false;
      const queueJobIds: string[] = [];

      try {
        for (const p of targetPhones) {
          const msgId = uuidv4();
          await queueMessage({
            messageId: msgId,
            sessionId: finalSessionId || undefined,
            targetPhone: p,
            messageContent: message,
            mode
          });
          queueJobIds.push(msgId);
        }
        queuedViaRedis = true;
      } catch (queueErr: any) {
        logger.warn(`[SEND_MESSAGE] Redis queue not available, falling back to throttled direct sending: ${queueErr.message}`);
        queuedViaRedis = false;
      }

      if (queuedViaRedis) {
        logger.info(`📦 Enqueued ${targetPhones.length} messages into Anti-Ban Queue safely (${mode} mode)`);
        return res.json({
          success: true,
          status: 'queued',
          message: `Berhasil memasukkan ${targetPhones.length} nomor ke dalam antrean pengiriman anti-ban (Mode: ${mode})`,
          data: {
            total: targetPhones.length,
            mode,
            queued: true,
            jobIds: queueJobIds
          }
        });
      }
    }

    // Direct Sending (Single message, Fast mode, OR Redis Queue Offline Fallback)
    if (!finalSessionId || finalSessionId === 'auto' || finalSessionId === 'string') {
      finalSessionId = sm.getBestSession()?.id as string;
      if (!finalSessionId) {
        return res.status(400).json({ success: false, message: 'No active WhatsApp session found' });
      }
    }

    const session = sm.getSession(finalSessionId);
    if (!session || session.info.status !== 'active') {
      return res.status(400).json({ success: false, message: 'Session not found or not initialized' });
    }

    const antiBan = getAntiBanEngine();
    const results = [];
    const isFast = mode === 'fast';

    for (let i = 0; i < targetPhones.length; i++) {
      const p = targetPhones[i];
      try {
        // Send message with typing simulation according to mode
        const result = await sm.sendMessage(finalSessionId, p, message, {
          typing: !isFast,
          checkExists: true
        });
        const waMessageId = result?.id?._serialized || result?.id?.id || null;

        // Already sent: a DB problem must not be reported as a failed delivery
        try {
          await recordOutgoingChat({ sessionId: finalSessionId, jid: p, waMessageId, text: message });
          await db.query(`
            INSERT INTO wa_message_logs (id, session_id, target_phone, message_content, direction, status, metadata)
            VALUES (?, ?, ?, ?, 'outgoing', 'sent', ?)
          `, [uuidv4(), finalSessionId, p, message, JSON.stringify({ waMessageId, mode })]);
        } catch (logErr: any) {
          logger.error(`[SEND_MESSAGE] Database log error: ${logErr.message}`);
        }

        results.push({ phone: p, success: true, messageId: waMessageId });

        // Apply delay between multiple numbers
        if (targetPhones.length > 1 && i < targetPhones.length - 1) {
          if (typeof customDelaySec === 'number' && customDelaySec >= 0) {
            await new Promise(r => setTimeout(r, customDelaySec * 1000));
          } else if (isFast) {
            // Fast mode: 1-2s delay
            await antiBan.applyJitter(1, 2);
          } else {
            // Safe mode: anti-ban jitter
            await antiBan.applyJitter();
          }
        }
      } catch (err: any) {
        logger.error(`[SEND_MESSAGE_FAIL] To ${p}: ${err.message}`);
        // Log failure to message logs
        try {
          await db.query(`
            INSERT INTO wa_message_logs (id, session_id, target_phone, message_content, direction, status, error, metadata)
            VALUES (?, ?, ?, ?, 'outgoing', 'failed', ?, ?)
          `, [uuidv4(), finalSessionId, p, message, err.message, JSON.stringify({ mode })]);
        } catch (dbErr) {}

        results.push({ phone: p, success: false, error: err.message });
      }
    }

    const successfulCount = results.filter(r => r.success).length;
    const failedCount = results.filter(r => !r.success).length;

    res.json({
      success: successfulCount > 0,
      message: `Selesai mengirim ke ${targetPhones.length} nomor (${successfulCount} berhasil, ${failedCount} gagal)`,
      data: { 
        sessionId: finalSessionId, 
        mode,
        total: targetPhones.length,
        successful: successfulCount,
        failed: failedCount,
        results 
      }
    });
  } catch (err: any) {
    logger.error(`POST /send-message error: ${err.message}`);
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * @swagger
 * /api/chats/{phone}:
 *   get:
 *     summary: Get chat history for a specific phone/JID
 *     tags: [Chats]
 *     parameters:
 *       - in: path
 *         name: phone
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: List of messages
 */
// GET /api/chats/:phone — Get chat history
router.get('/:phone', async (req: Request, res: Response) => {
  try {
    const phone = req.params.phone as string;
    const db = getDb();
    
    // Match every stored spelling of this chat (raw, @s.whatsapp.net, @c.us), exactly.
    // (A prefix LIKE would also return other numbers that merely start with the same digits.)
    const variants = jidVariants(phone);

    // Latest 200 messages, returned oldest-first
    const [rows] = await db.query(`
      SELECT * FROM (
        SELECT c.*, COALESCE(wjm.phone_number, REPLACE(REPLACE(REPLACE(c.phone_number, '@s.whatsapp.net', ''), '@c.us', ''), '@lid', '')) as display_phone
        FROM wa_chats c
        LEFT JOIN wa_jid_mappings wjm ON wjm.jid = c.phone_number
        WHERE c.phone_number IN (?)
        ORDER BY c.created_at DESC
        LIMIT 200
      ) t ORDER BY t.created_at ASC
    `, [variants]);
    res.json({ success: true, data: rows });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message });
  }
});



/**
 * @swagger
 * /api/chats/{phone}:
 *   post:
 *     summary: Send a manual reply
 *     tags: [Chats]
 *     parameters:
 *       - in: path
 *         name: phone
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - message
 *             properties:
 *               message:
 *                 type: string
 *               sessionId:
 *                 type: string
 *                 description: ID perangkat (Opsional). Jika dikosongkan, sistem akan otomatis memilih perangkat dengan beban pengiriman terendah (Rotation).
 *     responses:
 *       200:
 *         description: Pesan berhasil dikirim (Sent/Queued)
 */
// POST /api/chats/:phone — Send manual reply
router.post('/:phone', async (req: Request, res: Response) => {
  const phone = req.params.phone as string;
  const { message, sessionId } = req.body;

  if (!message || typeof message !== 'string' || !message.trim()) {
    return res.status(400).json({ success: false, message: 'Pesan tidak boleh kosong' });
  }

  try {
    const sm = getSessionManager();
    const finalSessionId = (sessionId && sessionId !== 'auto' && sessionId !== 'string') ? sessionId : sm.getBestSession()?.id;

    if (!finalSessionId) {
      return res.status(400).json({ 
        success: false, 
        message: 'Tidak ada perangkat aktif yang tersedia' 
      });
    }

    const session = sm.getSession(finalSessionId);
    if (!session || session.info.status !== 'active') {
      return res.status(400).json({ 
        success: false, 
        message: 'Perangkat tidak ditemukan atau tidak aktif' 
      });
    }

    const targetJid = toWhatsAppJid(phone);
    const result = await sm.sendMessage(finalSessionId, targetJid, message);
    const waMessageId = result?.id?._serialized || result?.id?.id || null;
    
    if (result) {
      const db = getDb();

      // Already sent: bookkeeping errors are logged, never reported as a failed send
      try {
        // 1. Simpan ke wa_chats (Live Chat) + emit SSE
        await recordOutgoingChat({ sessionId: finalSessionId, jid: targetJid, waMessageId, text: message });
        // 2. Simpan ke wa_message_logs (Riwayat)
        await db.query(`
          INSERT INTO wa_message_logs (id, session_id, target_phone, message_content, direction, status, metadata)
          VALUES (?, ?, ?, ?, 'outgoing', 'sent', ?)
        `, [uuidv4(), finalSessionId, targetJid, message, JSON.stringify({ waMessageId })]);
      } catch (logErr: any) {
        logger.error(`[LOG_ERROR] Gagal simpan riwayat pesan: ${logErr.message}`);
      }

      res.json({ success: true, message: 'Message sent', messageId: waMessageId });
    } else {
      res.status(500).json({ success: false, message: 'Failed to send' });
    }
  } catch (err: any) {
    logger.error(`[CHAT_ERROR] POST /api/chats/${phone}: ${err.message || err}`, { stack: err.stack });
    res.status(500).json({ 
      success: false, 
      message: err.message || 'Internal Server Error',
      error_details: {
        name: err.name,
        message: err.message,
        stack: process.env.NODE_ENV === 'development' ? err.stack : undefined
      }
    });
  }
});

// POST /api/chats/:phone/read — Mark as read
router.post('/:phone/read', async (req: Request, res: Response) => {
  try {
    const phone = req.params.phone as string;
    const db = getDb();
    const variants = jidVariants(phone);
    const [rows]: any = await db.query(`
      SELECT message_id, session_id, phone_number FROM wa_chats
      WHERE phone_number IN (?) AND is_from_me = false AND status = 'received' AND message_id IS NOT NULL
      ORDER BY created_at DESC LIMIT 50
    `, [variants]);

    if (rows && rows.length > 0) {
      const sm = getSessionManager();
      // Read receipts must be sent by the device that received the messages
      const bySession = new Map<string, string[]>();
      for (const r of rows) {
        const key = r.session_id || '';
        if (!bySession.has(key)) bySession.set(key, []);
        bySession.get(key)!.push(r.message_id);
      }
      for (const [sessionId, messageIds] of bySession) {
        const live = sessionId ? sm.getSession(sessionId) : undefined;
        if (!live || live.info.status !== 'active') continue;
        await sm.markAsRead(sessionId, normalizeChatJid(phone), messageIds);
        await db.query(`UPDATE wa_chats SET status = 'read' WHERE message_id IN (?)`, [messageIds]);
      }
    }
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// DELETE /api/chats/message/:id — Delete a single message
router.delete('/message/:id', async (req: Request, res: Response) => {
  try {
    const id = req.params.id;
    const db = getDb();
    await db.query('DELETE FROM wa_chats WHERE id = ?', [id]);
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// POST /api/chats/logs/bulk-delete — Delete selected message logs by IDs
router.post('/logs/bulk-delete', async (req: Request, res: Response) => {
  try {
    const { ids } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ success: false, message: 'Array of ids is required' });
    }
    const db = getDb();
    const placeholders = ids.map(() => '?').join(',');
    await db.query(`DELETE FROM wa_message_logs WHERE id IN (${placeholders})`, ids);
    res.json({ success: true, message: `${ids.length} riwayat pesan berhasil dihapus` });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// DELETE /api/chats/logs/all — Delete all message logs
router.delete('/logs/all', requireAdmin, async(req: Request, res: Response) => {
  try {
    const db = getDb();
    await db.query('DELETE FROM wa_message_logs');
    res.json({ success: true, message: 'Semua riwayat pesan berhasil dihapus' });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// DELETE /api/chats/log/:id — Delete a message log entry
router.delete('/log/:id', async (req: Request, res: Response) => {
  try {
    const id = req.params.id;
    const db = getDb();
    await db.query('DELETE FROM wa_message_logs WHERE id = ?', [id]);
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// DELETE /api/chats/history/:phone — Clear entire history for a contact
router.delete('/history/:phone', async (req: Request, res: Response) => {
  try {
    const phone = req.params.phone as string;
    const db = getDb();
    await db.query('DELETE FROM wa_chats WHERE phone_number IN (?)', [jidVariants(phone)]);
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * @swagger
 * /api/chats/stream/events:
 *   get:
 *     summary: Real-time event stream via SSE
 *     tags: [Chats]
 *     responses:
 *       200:
 *         description: SSE stream for new messages and sync updates
 */
// GET /api/chats/stream — SSE for real-time updates and sync notifications
router.get('/stream/events', (req: Request, res: Response) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive'
  });

  // Messages, QR codes and session status reach the client via emitChatEvent() (one copy each).
  const onSync = (data: any) => {
    res.write(`data: ${JSON.stringify({ type: 'sync_progress', ...data })}\n\n`);
  };

  const onAck = (data: any) => {
    res.write(`data: ${JSON.stringify({ type: 'message_ack', ...data })}\n\n`);
  };

  const sm = getSessionManager();
  sm.on('sync.progress', onSync);
  sm.on('message.ack', onAck);
  chatClients.add(res);

  const heartbeat = setInterval(() => res.write(': ping\n\n'), 25000);

  req.on('close', () => {
    clearInterval(heartbeat);
    sm.removeListener('sync.progress', onSync);
    sm.removeListener('message.ack', onAck);
    chatClients.delete(res);
  });
});

export default router;
