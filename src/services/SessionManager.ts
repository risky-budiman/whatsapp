import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  WASocket,
  proto,
  WAMessage,
  Browsers
} from '@whiskeysockets/baileys';
import pino from 'pino';
import { getAntiBanEngine } from './AntiBanEngine';
import { settingsService } from './SettingsService';
import { v4 as uuidv4 } from 'uuid';
import path from 'path';
import fs from 'fs';
import { EventEmitter } from 'events';
import { getDb } from '../config/database';
import { logger } from '../utils/logger';
import QRCode from 'qrcode';

const AUTH_DIR = path.join(process.cwd(), 'wa_auth');

// Fallback WhatsApp Web protocol version (used only if online lookup fails).
// WhatsApp rejects outdated versions with "405 Connection Failure" and never sends a QR,
// so the real version is always resolved from web.whatsapp.com before opening a socket.
const FALLBACK_WA_VERSION: [number, number, number] = [2, 3000, 1056616254];
const VERSION_REFRESH_MS = 6 * 60 * 60 * 1000; // re-check every 6 hours

let cachedWaVersion: [number, number, number] = FALLBACK_WA_VERSION;
let versionFetchedAt = 0;
let versionPromise: Promise<[number, number, number]> | null = null;

const isNewer = (a: number[], b: number[]) => {
  for (let i = 0; i < 3; i++) {
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
  }
  return false;
};

/**
 * Resolve the newest WhatsApp Web version (cached). Tries WA Web's sw.js first,
 * then Baileys' repo, and never returns anything older than the fallback.
 */
async function resolveWaVersion(force = false): Promise<[number, number, number]> {
  if (!force && versionFetchedAt && Date.now() - versionFetchedAt < VERSION_REFRESH_MS) {
    return cachedWaVersion;
  }
  if (versionPromise) return versionPromise;

  versionPromise = (async () => {
    const withTimeout = <T>(p: Promise<T>, ms: number) =>
      Promise.race([p, new Promise<null>((r) => setTimeout(() => r(null), ms))]);

    let best: [number, number, number] = cachedWaVersion;
    try {
      const web: any = await withTimeout(fetchLatestWaWebVersion({}), 8000);
      if (web?.isLatest && web.version && isNewer(web.version, best)) best = web.version;
    } catch (e) {}
    try {
      const bl: any = await withTimeout(fetchLatestBaileysVersion(), 8000);
      if (bl?.isLatest && bl.version && isNewer(bl.version, best)) best = bl.version;
    } catch (e) {}

    if (isNewer(best, cachedWaVersion)) {
      logger.info(`🌐 WhatsApp Web version updated: ${cachedWaVersion.join('.')} -> ${best.join('.')}`);
    }
    cachedWaVersion = best;
    versionFetchedAt = Date.now();
    return cachedWaVersion;
  })().finally(() => {
    versionPromise = null;
  });

  return versionPromise;
}

// Warm up the version cache in background at startup
resolveWaVersion().catch(() => {});

export interface SessionInfo {
  id: string;
  name: string;
  phoneNumber: string | null;
  status: string;
  dailySentCount: number;
  dailyLimit: number;
  lastSentAt: Date | null;
  qr?: string;
}

interface ActiveSession {
  client: WASocket;
  info: SessionInfo;
  contacts: Map<string, { id: string; name: string; notify?: string }>;
  chats: Map<string, any>;
  startedAt: number;
}

export interface ConnectionError {
  code: number | null;
  message: string;
  hint: string;
  at: string;
  waVersion: string;
}

const DISCONNECT_HINTS: Record<number, string> = {
  401: 'Perangkat di-logout dari HP. Klik Hubungkan lagi untuk QR baru.',
  403: 'Akses ditolak WhatsApp (nomor/IP server kemungkinan diblokir).',
  405: 'WhatsApp menolak koneksi (versi WA Web usang atau IP server ditolak).',
  408: 'Koneksi timeout. Periksa internet server ke web.whatsapp.com.',
  428: 'Koneksi ditutup oleh WhatsApp. Mencoba ulang...',
  440: 'Sesi dipakai di tempat lain (conflict).',
  500: 'Data sesi rusak. Hapus & buat ulang sesi.',
  503: 'Layanan WhatsApp sedang tidak tersedia.',
  515: 'WhatsApp meminta restart koneksi. Mencoba ulang...',
};

export class SessionManager extends EventEmitter {
  private static instance: SessionManager;
  private sessions: Map<string, ActiveSession> = new Map();
  private lastErrors: Map<string, ConnectionError> = new Map();

  getLastError(sessionId: string): ConnectionError | undefined {
    return this.lastErrors.get(sessionId);
  }

  getWaVersion(): string {
    return cachedWaVersion.join('.');
  }

  private constructor() {
    super();
    if (!fs.existsSync(AUTH_DIR)) {
      fs.mkdirSync(AUTH_DIR, { recursive: true });
    }
  }

  public static getInstance(): SessionManager {
    if (!SessionManager.instance) {
      SessionManager.instance = new SessionManager();
    }
    return SessionManager.instance;
  }

  private isSameDay(date1: Date, date2: Date): boolean {
    return (
      date1.getFullYear() === date2.getFullYear() &&
      date1.getMonth() === date2.getMonth() &&
      date1.getDate() === date2.getDate()
    );
  }

  async init(): Promise<void> {
    logger.info('📱 SessionManager initializing with Baileys (Super Lightweight WebSocket engine)...');
    const db = getDb();
    const [rows]: any = await db.query('SELECT * FROM wa_sessions WHERE status != "banned" AND is_enabled = 1');

    for (const session of rows) {
      try {
        await this.connectSession(session.id, session.name);
      } catch (err) {
        logger.error(`Failed to resume session ${session.id}: ${err}`);
      }
    }
    logger.info(`📱 SessionManager initialized with ${rows.length} session(s)`);
  }

  async connectSession(sessionId: string, name: string): Promise<SessionInfo> {
    const existing = this.sessions.get(sessionId);
    if (existing) {
      // If already connected and active, return directly
      if (existing.info.status === 'active') {
        logger.info(`[${name}] Sesi sudah aktif. Mengabaikan permintaan koneksi baru.`);
        return existing.info;
      }

      // If already in 'qr' or 'connecting' state with active QR, do NOT destroy the socket!
      // Destroying the socket or wiping keys while the user is scanning causes:
      // "Tidak bisa login. Periksa kembali internet telepon lalu pindai kode qr lagi"
      // A socket stuck in 'connecting' for > 45s without QR is considered dead and recreated.
      const stuck = existing.info.status === 'connecting' && !existing.info.qr && Date.now() - existing.startedAt > 45000;
      if (!stuck && (existing.info.qr || existing.info.status === 'qr' || existing.info.status === 'connecting')) {
        logger.info(`[${name}] Sesi sudah dalam proses pairing / QR sudah siap. Mempertahankan koneksi socket aktif.`);
        return existing.info;
      }

      // If disconnected/failed, cleanup old listeners and socket
      try {
        existing.client.ev.removeAllListeners('connection.update');
        existing.client.ev.removeAllListeners('messages.upsert');
        existing.client.ev.removeAllListeners('messages.update');
        existing.client.ev.removeAllListeners('creds.update');
        existing.client.ws.close();
      } catch (e) {}
      this.sessions.delete(sessionId);
    }

    try {
      logger.info(`[DEBUG] Memulai Baileys socket untuk: ${sessionId} (${name})`);

      const sessionFolder = path.join(AUTH_DIR, `baileys_${sessionId}`);
      const credsFile = path.join(sessionFolder, 'creds.json');

      const db = getDb();
      const [rows]: any = await db.query(
        'SELECT daily_sent_count, daily_limit, phone_number, status, last_sent_at FROM wa_sessions WHERE id = ?',
        [sessionId]
      );
      const sessionDb = rows[0] || {};

      // If credentials do not exist or session is completely disconnected without saved creds, wipe to start fresh
      if (sessionDb.status !== 'active' && !fs.existsSync(credsFile)) {
        if (fs.existsSync(sessionFolder)) {
          try {
            fs.rmSync(sessionFolder, { recursive: true, force: true });
          } catch (e) {}
        }
        await db.query('UPDATE wa_sessions SET phone_number = NULL, status = "connecting" WHERE id = ?', [sessionId]);
        sessionDb.phone_number = null;
      }

      if (!fs.existsSync(sessionFolder)) {
        fs.mkdirSync(sessionFolder, { recursive: true });
      }

      const { state, saveCreds } = await useMultiFileAuthState(sessionFolder);

      const version = await resolveWaVersion();
      logger.info(`[${name}] Menggunakan WhatsApp Web versi ${version.join('.')}`);

      let dailySentCount = sessionDb.daily_sent_count || 0;
      const lastSentAt = sessionDb.last_sent_at ? new Date(sessionDb.last_sent_at) : null;
      const today = new Date();

      if (lastSentAt && !this.isSameDay(lastSentAt, today)) {
        logger.info(`[${name}] New day detected. Resetting daily_sent_count from ${dailySentCount} to 0.`);
        dailySentCount = 0;
        await db.query('UPDATE wa_sessions SET daily_sent_count = 0 WHERE id = ?', [sessionId]);
      }

      const info: SessionInfo = {
        id: sessionId,
        name,
        phoneNumber: sessionDb.phone_number || null,
        status: 'connecting',
        dailySentCount,
        dailyLimit: sessionDb.daily_limit || 200,
        lastSentAt,
      };

      const sock = makeWASocket({
        version,
        auth: state,
        logger: pino({ level: 'silent' }) as any,
        printQRInTerminal: false,
        browser: Browsers.ubuntu('Chrome'),
        syncFullHistory: false,
        generateHighQualityLinkPreview: false,
        connectTimeoutMs: 60000,
        keepAliveIntervalMs: 25000,
        defaultQueryTimeoutMs: 60000,
        markOnlineOnConnect: true,
      });

      const activeSession: ActiveSession = {
        client: sock,
        info,
        contacts: new Map(),
        chats: new Map(),
        startedAt: Date.now(),
      };

      this.sessions.set(sessionId, activeSession);

      // Save credentials whenever updated
      sock.ev.on('creds.update', saveCreds);

      // Connection update handler (QR code & status)
      sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          logger.info(`⚡ [DEBUG] Baileys QR Received for ${name}. Instant QR Code ready.`);
          info.status = 'qr';
          info.qr = qr;
          this.lastErrors.delete(sessionId);
          try {
            const qrDataUrl = await QRCode.toDataURL(qr, {
              margin: 2,
              width: 280,
              errorCorrectionLevel: 'M',
            });
            this.emit('qr.updated', { sessionId, qr: qrDataUrl });
          } catch (err) {
            logger.error(`[ERROR] Gagal generate QR: ${err}`);
          }
        }

        if (connection === 'close') {
          const statusCode = (lastDisconnect?.error as any)?.output?.statusCode;
          const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
          logger.warn(`❌ [${name}] Baileys connection closed. Reason: ${statusCode}, Reconnect: ${shouldReconnect}`);
          this.lastErrors.set(sessionId, {
            code: statusCode ?? null,
            message: (lastDisconnect?.error as any)?.message || 'Connection closed',
            hint: DISCONNECT_HINTS[statusCode] || 'Koneksi ke WhatsApp terputus. Mencoba ulang...',
            at: new Date().toISOString(),
            waVersion: version.join('.'),
          });

          // Ignore close events from a socket that has already been replaced
          if (this.sessions.get(sessionId) && this.sessions.get(sessionId) !== activeSession) return;

          info.status = 'disconnected';
          this.sessions.delete(sessionId);
          await this.updateSessionDb(sessionId, { status: 'disconnected' });
          this.emit('status.update', { sessionId, status: 'disconnected' });

          if (statusCode === DisconnectReason.loggedOut) {
            logger.warn(`[${name}] Logged out. Cleaning session files...`);
            try {
              fs.rmSync(sessionFolder, { recursive: true, force: true });
            } catch (e) {}
            await this.updateSessionDb(sessionId, { status: 'disconnected', phone_number: null });
          } else if (shouldReconnect) {
            // 405 = WhatsApp rejected our protocol version (no QR will be sent). Refresh it first.
            if (statusCode === 405) {
              logger.warn(`[${name}] 405 Connection Failure: versi WhatsApp Web usang, memperbarui versi...`);
              await resolveWaVersion(true).catch(() => {});
            }
            // Check if session is enabled in DB before auto-reconnecting
            const dbCheck = getDb();
            const [rowsCheck]: any = await dbCheck.query('SELECT status, is_enabled FROM wa_sessions WHERE id = ?', [sessionId]);
            const isEnabled = rowsCheck[0]?.is_enabled !== 0;
            if (isEnabled) {
              setTimeout(() => {
                logger.info(`🔄 [${name}] Reconnecting session automatically...`);
                this.connectSession(sessionId, name).catch(() => {});
              }, 3000);
            }
          }
        } else if (connection === 'open') {
          const userJid = sock.user?.id ? sock.user.id.split(':')[0] + '@c.us' : '';
          info.status = 'active';
          info.phoneNumber = userJid;
          info.qr = undefined;
          this.lastErrors.delete(sessionId);

          logger.info(`✅ [${name}] WhatsApp is READY! Connected as: ${userJid}`);

          try {
            await this.updateSessionDb(sessionId, { status: 'active', phone_number: userJid || 'unknown' });
          } catch (e) {
            logger.warn(`[${name}] DB update failed: ${e}`);
          }

          this.emit('connected', { sessionId, phoneNumber: userJid });
        }
      });

      // Track contacts & group names from updates
      sock.ev.on('contacts.upsert', (newContacts) => {
        for (const c of newContacts) {
          activeSession.contacts.set(c.id, {
            id: c.id,
            name: c.name || c.notify || c.verifiedName || '',
            notify: c.notify,
          });
        }
      });

      sock.ev.on('contacts.update', (updates) => {
        for (const c of updates) {
          const existingContact = activeSession.contacts.get(c.id || '') || { id: c.id || '', name: '' };
          if (c.notify) existingContact.notify = c.notify;
          if (c.name) existingContact.name = c.name;
          if (c.id) activeSession.contacts.set(c.id, existingContact);
        }
      });

      sock.ev.on('chats.upsert', (newChats) => {
        for (const ch of newChats) {
          if (ch.id) {
            activeSession.chats.set(ch.id, ch);
          }
        }
      });

      // Handle incoming and outgoing messages
      sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (!settingsService.isLiveChatEnabled()) return;

        for (const m of messages) {
          if (!m.message) continue;
          const fromMe = m.key.fromMe || false;
          const remoteJid = m.key.remoteJid;

          if (!remoteJid || remoteJid === 'status@broadcast' || remoteJid.endsWith('@newsletter')) continue;

          const text =
            m.message.conversation ||
            m.message.extendedTextMessage?.text ||
            m.message.imageMessage?.caption ||
            m.message.videoMessage?.caption ||
            (m.message.imageMessage ? '[Gambar]' : m.message.videoMessage ? '[Video]' : '[Pesan]');

          const pushName = m.pushName || 'User';
          const messageId = m.key.id || uuidv4();

          const eventData = {
            sessionId,
            phone_number: remoteJid,
            from: remoteJid,
            messageId,
            pushName,
            message_text: text,
            text,
            is_from_me: fromMe,
            created_at: new Date((Number(m.messageTimestamp) || Date.now() / 1000) * 1000),
          };

          // Emit to both listeners (index.ts listens to 'message.received', older listeners to 'message')
          this.emit('message', eventData);
          this.emit('message.received', eventData);
          logger.info(`[EVENT] WhatsApp message from ${remoteJid} (fromMe=${fromMe})`);
        }
      });

      // Message Ack / Status updates
      sock.ev.on('messages.update', async (updates: any[]) => {
        for (const update of updates) {
          const messageId = update.key?.id;
          const updateStatus = update.update?.status ?? update.status;
          if (!messageId || updateStatus === undefined) continue;

          let status = 'sent';
          if (updateStatus === proto.WebMessageInfo.Status.DELIVERY_ACK) status = 'delivered';
          if (updateStatus === proto.WebMessageInfo.Status.READ) status = 'read';
          if (updateStatus === proto.WebMessageInfo.Status.ERROR) status = 'failed';

          try {
            const db = getDb();
            await db.query('UPDATE wa_chats SET status = ? WHERE message_id = ?', [status, messageId]);
            await db.query(
              `UPDATE wa_message_logs 
               SET status = ? 
               WHERE metadata->'$.waMessageId' = ? OR metadata->'$.waMessageId' = ?`,
              [status, messageId, messageId]
            );

            this.emit('message.ack', { sessionId, messageId, status });
          } catch (e: any) {
            logger.warn(`[ACK] Error updating status: ${e.message}`);
          }
        }
      });

      return info;
    } catch (err: any) {
      logger.error(`[CRITICAL] connectSession failed: ${err.message}`);
      return { id: sessionId, name: 'Retry Required', status: 'disconnected' } as any;
    }
  }

  async createSession(name: string, dailyLimit: number = 200): Promise<SessionInfo> {
    const id = uuidv4();
    const db = getDb();
    await db.query('INSERT INTO wa_sessions (id, name, status, daily_limit) VALUES (?, ?, ?, ?)', [
      id,
      name,
      'connecting',
      dailyLimit,
    ]);
    return this.connectSession(id, name);
  }

  async disconnectSession(sessionId: string): Promise<void> {
    const active = this.sessions.get(sessionId);
    if (active) {
      try {
        try {
          await active.client.logout();
        } catch (e) {}
        active.client.ev.removeAllListeners('connection.update');
        active.client.ev.removeAllListeners('messages.upsert');
        active.client.ev.removeAllListeners('messages.update');
        active.client.ws.close();
      } catch (err: any) {}
      this.sessions.delete(sessionId);
    }

    // Clean up stored session credentials so another phone can link freshly
    const sessionDir = path.join(AUTH_DIR, `baileys_${sessionId}`);
    if (fs.existsSync(sessionDir)) {
      try {
        fs.rmSync(sessionDir, { recursive: true, force: true });
      } catch (err: any) {}
    }

    const db = getDb();
    await db.query('UPDATE wa_sessions SET status = "disconnected", phone_number = NULL WHERE id = ?', [sessionId]);
    this.emit('status.update', { sessionId, status: 'disconnected' });
    logger.info(`🔌 Sesi ${sessionId} diputuskan dan data kredensial dibersihkan untuk nomor baru.`);
  }

  async deleteSession(sessionId: string): Promise<void> {
    const active = this.sessions.get(sessionId);
    if (active) {
      try {
        try {
          await active.client.logout();
        } catch (e) {}
        active.client.ws.close();
      } catch (err: any) {}
      this.sessions.delete(sessionId);
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }

    const db = getDb();
    await db.query('DELETE FROM wa_sessions WHERE id = ?', [sessionId]);

    const sessionDir = path.join(AUTH_DIR, `baileys_${sessionId}`);
    if (fs.existsSync(sessionDir)) {
      try {
        fs.rmSync(sessionDir, { recursive: true, force: true });
      } catch (err: any) {}
    }
  }

  getSession(id: string): ActiveSession | undefined {
    return this.sessions.get(id);
  }

  getAllSessions(): SessionInfo[] {
    const today = new Date();
    return Array.from(this.sessions.values()).map((s) => {
      if (s.info.lastSentAt && !this.isSameDay(s.info.lastSentAt, today)) {
        s.info.dailySentCount = 0;
      }
      return s.info;
    });
  }

  async getAllSessionsFromDb(): Promise<any[]> {
    const db = getDb();
    const [rows]: any = await db.query('SELECT * FROM wa_sessions');
    return rows;
  }

  async updateSessionEnabledStatus(sessionId: string, enabled: boolean): Promise<void> {
    const db = getDb();
    await db.query('UPDATE wa_sessions SET is_enabled = ? WHERE id = ?', [enabled ? 1 : 0, sessionId]);

    if (!enabled) {
      await this.disconnectSession(sessionId);
    } else {
      const dbSessions = await this.getAllSessionsFromDb();
      const s = dbSessions.find((x) => x.id === sessionId);
      if (s) await this.connectSession(sessionId, s.name);
    }
  }

  private async updateSessionDb(id: string, data: any): Promise<void> {
    const db = getDb();
    const fields = Object.keys(data)
      .map((f) => `${f} = ?`)
      .join(', ');
    const values = [...Object.values(data), id];
    await db.query(`UPDATE wa_sessions SET ${fields} WHERE id = ?`, values);
  }

  async restartSession(sessionId: string): Promise<SessionInfo> {
    const active = this.sessions.get(sessionId);
    const name = active?.info?.name || 'Unknown';

    if (active) {
      try {
        active.client.ws.close();
      } catch (e) {}
      this.sessions.delete(sessionId);
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }

    return this.connectSession(sessionId, name);
  }

  /**
   * Check if a phone number is registered on WhatsApp
   */
  async checkNumberExists(sessionId: string, phone: string): Promise<{ exists: boolean; jid?: string }> {
    const active = this.sessions.get(sessionId);
    if (!active || active.info.status !== 'active') {
      return { exists: false };
    }

    try {
      const cleanDigits = phone.replace(/\D/g, '');
      const results = await active.client.onWhatsApp(cleanDigits);
      if (results && results.length > 0 && results[0].exists) {
        return { exists: true, jid: results[0].jid };
      }
      return { exists: false };
    } catch (e: any) {
      logger.warn(`[onWhatsApp] Failed to verify number ${phone}: ${e.message}`);
      // Fallback: Return true if check fails to not block legitimate deliveries
      return { exists: true };
    }
  }

  async sendMessage(
    sessionId: string, 
    to: string, 
    text: string, 
    options?: { typing?: boolean; checkExists?: boolean }
  ): Promise<any> {
    const active = this.sessions.get(sessionId);
    if (!active || active.info.status !== 'active') {
      throw new Error('Session not active');
    }

    let chatId = to;
    if (!chatId.includes('@')) {
      chatId = `${chatId}@s.whatsapp.net`;
    } else if (chatId.endsWith('@c.us')) {
      chatId = chatId.replace('@c.us', '@s.whatsapp.net');
    }

    const isGroup = chatId.endsWith('@g.us');

    // Optional onWhatsApp validation for personal chat
    if (options?.checkExists && !isGroup) {
      const cleanPhone = chatId.replace('@s.whatsapp.net', '');
      const check = await this.checkNumberExists(sessionId, cleanPhone);
      if (!check.exists) {
        throw new Error(`Nomor ${cleanPhone} tidak terdaftar di WhatsApp`);
      }
      if (check.jid) {
        chatId = check.jid;
      }
    }

    // Typing simulation (anti-ban behavior) - only if typing is enabled (defaults to true)
    if (options?.typing !== false) {
      try {
        await active.client.presenceSubscribe(chatId);
        await active.client.sendPresenceUpdate('composing', chatId);
        const typingDelay = Math.floor(Math.random() * 1200) + 800;
        await new Promise((resolve) => setTimeout(resolve, typingDelay));
        await active.client.sendPresenceUpdate('paused', chatId);
      } catch (e) {}
    }

    const result = await active.client.sendMessage(chatId, { text });

    // Update daily count and handle reset
    const today = new Date();
    if (active.info.lastSentAt && !this.isSameDay(active.info.lastSentAt, today)) {
      active.info.dailySentCount = 1;
    } else {
      active.info.dailySentCount++;
    }
    active.info.lastSentAt = today;

    const db = getDb();
    await db.query(
      `UPDATE wa_sessions 
       SET 
         daily_sent_count = IF(DATE(last_sent_at) != CURDATE(), 1, daily_sent_count + 1), 
         last_sent_at = NOW() 
       WHERE id = ?`,
      [sessionId]
    );

    return {
      id: {
        id: result?.key?.id,
        _serialized: result?.key?.id,
      },
      raw: result,
    };
  }

  getBestSession(): SessionInfo | null {
    const today = new Date();
    const activeSessions = Array.from(this.sessions.values())
      .map((s) => {
        if (s.info.lastSentAt && !this.isSameDay(s.info.lastSentAt, today)) {
          s.info.dailySentCount = 0;
        }
        return s.info;
      })
      .filter((info) => info.status === 'active' && info.dailySentCount < info.dailyLimit)
      .sort((a, b) => a.dailySentCount - b.dailySentCount);

    return activeSessions.length > 0 ? activeSessions[0] : null;
  }

  async updateSession(sessionId: string, data: { name?: string; dailyLimit?: number }): Promise<void> {
    const active = this.sessions.get(sessionId);
    if (active) {
      if (data.name) active.info.name = data.name;
      if (data.dailyLimit) active.info.dailyLimit = data.dailyLimit;
    }

    const db = getDb();
    const sets: string[] = [];
    const values: any[] = [];

    if (data.name) {
      sets.push('name = ?');
      values.push(data.name);
    }
    if (data.dailyLimit) {
      sets.push('daily_limit = ?');
      values.push(data.dailyLimit);
    }

    if (sets.length > 0) {
      values.push(sessionId);
      await db.query(`UPDATE wa_sessions SET ${sets.join(', ')} WHERE id = ?`, values);
    }
  }

  async syncSession(sessionId: string): Promise<void> {
    const active = this.sessions.get(sessionId);
    if (!active || active.info.status !== 'active') {
      logger.warn(`[SYNC] Sesi ${sessionId} tidak aktif, mengabaikan sinkronisasi.`);
      return;
    }

    const { client, info, contacts } = active;
    const name = info.name;

    try {
      logger.info(`[SYNC] [${name}] Memulai sinkronisasi kontak & grup (Baileys)...`);
      this.emit('sync.progress', { sessionId, status: 'started', message: 'Mengambil data dari WhatsApp...' });

      // Fetch groups from Baileys
      let groupsList: any[] = [];
      try {
        const participatingGroups = await client.groupFetchAllParticipating();
        groupsList = Object.values(participatingGroups || {}).map((g: any) => ({
          id: g.id, // e.g. 120363xxx@g.us
          name: g.subject || g.name || g.id,
          phone: g.id, // retain full group JID with @g.us
          isGroup: true,
          type: 'group',
          participantsCount: Array.isArray(g.participants) ? g.participants.length : 0,
        }));
        logger.info(`[SYNC] [${name}] groupFetchAllParticipating found ${groupsList.length} groups.`);
      } catch (e: any) {
        logger.warn(`[SYNC] Failed to fetch groups via groupFetchAllParticipating: ${e.message}`);
      }

      // Fallback: If groupFetchAllParticipating returned 0 or failed, inspect active.chats and contacts for any @g.us
      const knownGroupJids = new Set(groupsList.map((g) => g.id));
      for (const [chatId, chat] of (active.chats || new Map()).entries()) {
        if (chatId.endsWith('@g.us') && !knownGroupJids.has(chatId)) {
          knownGroupJids.add(chatId);
          groupsList.push({
            id: chatId,
            name: chat.name || chat.subject || `Grup ${chatId.split('@')[0]}`,
            phone: chatId,
            isGroup: true,
            type: 'group',
            participantsCount: 0,
          });
        }
      }
      for (const [contactId, c] of contacts.entries()) {
        if (contactId.endsWith('@g.us') && !knownGroupJids.has(contactId)) {
          knownGroupJids.add(contactId);
          groupsList.push({
            id: contactId,
            name: c.name || c.notify || `Grup ${contactId.split('@')[0]}`,
            phone: contactId,
            isGroup: true,
            type: 'group',
            participantsCount: 0,
          });
        }
      }

      // Convert cached personal contacts
      const contactList = Array.from(contacts.values())
        .filter((c) => !c.id.endsWith('@g.us')) // Filter out groups here since groups are fetched fresh above
        .map((c) => {
          const rawPhone = c.id.split('@')[0];
          return {
            id: c.id.endsWith('@c.us') || c.id.endsWith('@s.whatsapp.net') ? c.id.replace('@s.whatsapp.net', '@c.us') : `${rawPhone}@c.us`,
            name: c.name || c.notify || rawPhone,
            phone: rawPhone,
            isGroup: false,
            type: 'personal',
          };
        });

      const allSync = [...contactList, ...groupsList];

      this.emit('contacts.received', { sessionId, contacts: allSync });
      logger.info(`[SYNC] [${name}] Berhasil menarik ${contactList.length} kontak personal dan ${groupsList.length} grup.`);

      this.emit('sync.progress', { sessionId, status: 'completed', message: 'Sinkronisasi selesai' });
      logger.info(`✅ [SYNC] [${name}] Sinkronisasi selesai.`);
    } catch (err: any) {
      logger.error(`❌ [SYNC] [${name}] Gagal: ${err.message}`);
      this.emit('sync.progress', { sessionId, status: 'failed', message: `Gagal: ${err.message}` });
      throw err;
    }
  }

  async markAsRead(sessionId: string, chatId: string, messageIds?: string[]): Promise<void> {
    const active = this.sessions.get(sessionId);
    if (!active || active.info.status !== 'active') return;

    try {
      let resolvedChatId = chatId;
      if (!resolvedChatId.includes('@')) {
        resolvedChatId = `${resolvedChatId}@s.whatsapp.net`;
      } else if (resolvedChatId.endsWith('@c.us')) {
        resolvedChatId = resolvedChatId.replace('@c.us', '@s.whatsapp.net');
      }

      if (messageIds && messageIds.length > 0) {
        await active.client.readMessages(
          messageIds.map((id) => ({
            remoteJid: resolvedChatId,
            id,
          }))
        );
      } else {
        await active.client.sendPresenceUpdate('available');
      }
    } catch (e) {
      logger.warn(`[markAsRead] Failed: ${e}`);
    }
  }
}

export const getSessionManager = () => SessionManager.getInstance();
