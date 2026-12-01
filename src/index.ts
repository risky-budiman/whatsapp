import express from 'express';
import path from 'path';
import os from 'os';
import { v4 as uuidv4 } from 'uuid';
import swaggerUi from 'swagger-ui-express';
import { swaggerSpec } from './config/swagger';
import { env, validateEnv } from './config/env';
import { getDb, testDbConnection } from './config/database';
import { testRedisConnection } from './config/redis';
import { getSessionManager } from './services/SessionManager';
import { getContactSync } from './services/ContactSync';
import { logger } from './utils/logger';
import { normalizeChatJid } from './utils/phone';
import { settingsService } from './services/SettingsService';
import { initQueue } from './services/QueueService';
import { initWorker } from './workers/MessageWorker';

// Routes
import sessionRoutes from './api/routes/session.routes';
import contactRoutes from './api/routes/contact.routes';
import campaignRoutes from './api/routes/campaign.routes';
import chatRoutes, { emitChatEvent } from './api/routes/chat.routes';
import settingsRoutes from './api/routes/settings.routes';
import dashboardRoutes from './api/routes/dashboard.routes';
import authRoutes from './api/routes/auth.routes';
import userRoutes from './api/routes/user.routes';
import cookieParser from 'cookie-parser';
import { getSidFromRequest, getUserBySid, DEFAULT_ADMIN_PASSWORD } from './api/middleware/sessionAuth';
import { hashPassword, verifyPassword } from './utils/crypto';

const app = express();

// Global Error Handlers to swallow Baileys noise
process.on('unhandledRejection', (reason: any) => {
  if (reason?.message?.includes('Connection Closed')) return;
  logger.error(`Unhandled Rejection: ${reason}`);
});

process.on('uncaughtException', (err: any) => {
  if (err?.message?.includes('Connection Closed')) return;
  logger.error(`Uncaught Exception: ${err}`);
});

// Use APP_PORT to match env.ts
const PORT = env.APP_PORT || 3100;

// Middleware
app.use(express.json());
app.use(cookieParser());
app.use((req, res, next) => {
  // Never write credentials passed in the query string (?token=, ?api_key=) to the logs
  const safeUrl = req.url.replace(/([?&](?:token|api_key)=)[^&]*/gi, '$1***');
  logger.info(`🔍 [${req.method}] ${safeUrl}`);
  next();
});

// Swagger Documentation
app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerSpec));

// Public Auth Routes
app.use('/api/auth', authRoutes);

// Hybrid Authentication (Web Session OR API Key)
app.use('/api', async (req, res, next) => {
  // 1. Public auth routes (login/me/logout/profile handle their own token checks)
  if (req.path.startsWith('/auth/')) return next();

  // 2. Web session: cookie, X-Auth-Token header or ?token= (needed for EventSource/SSE)
  const sid = getSidFromRequest(req);
  if (sid) {
    try {
      const user = await getUserBySid(sid);
      if (user) {
        // Accounts still on the default password may only change it (via /api/auth/profile)
        if (user.mustChangePassword) {
          return res.status(403).json({
            success: false,
            code: 'PASSWORD_CHANGE_REQUIRED',
            message: 'Anda wajib mengganti password bawaan sebelum menggunakan dashboard.',
          });
        }
        (req as any).userId = user.id;
        (req as any).userRole = user.role;
        return next();
      }
    } catch (err: any) {
      logger.error(`🔥 DB Auth Error: ${err.message}`);
      return res.status(500).json({ success: false, message: 'Authentication service unavailable' });
    }
  }

  // 3. Fallback to API Key (Integrations)
  const apiKey = req.headers['x-api-key'] || req.query.api_key;
  if (apiKey) {
    const validKey = settingsService.getApiKey();
    if (validKey && apiKey === validKey) {
      (req as any).userId = 'api-key-system';
      (req as any).userRole = 'admin';
      (req as any).isApiKeyAuth = true;
      return next();
    }
    return res.status(403).json({ success: false, message: 'Invalid API Key' });
  }

  // 4. Fail if neither
  res.status(401).json({ success: false, message: sid ? 'Session expired or invalid' : 'Authentication required' });
});

app.use('/api/sessions', sessionRoutes);
app.use('/api/contacts', contactRoutes);
app.use('/api/campaigns', campaignRoutes);
app.use('/api/chats', chatRoutes);
app.use('/api/settings', settingsRoutes);
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/users', userRoutes);

// Global Error Handler for JSON Syntax Errors
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (err instanceof SyntaxError && 'status' in err && (err as any).status === 400 && 'body' in err) {
    return res.status(400).json({ success: false, message: 'Invalid JSON format. Check your quotes and brackets.' });
  }
  next();
});

// Catch-all 404 handler for API
app.use('/api', (req, res) => {
  logger.warn(`🚫 [404] Route not found: ${req.method} ${req.originalUrl}`);
  res.status(404).json({ success: false, message: `Route ${req.originalUrl} not found on this server.` });
});

// Login Gate for Static Files
app.get('/login', (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.sendFile(path.join(__dirname, '../public/login.html'));
});

// Middleware to check session for the main dashboard (Client-side handled)
app.get('/', (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.sendFile(path.join(__dirname, '../public/index.html'));
});

app.use(express.static(path.join(__dirname, '../public')));

/**
 * @swagger
 * /health:
 *   get:
 *     summary: Health check
 *     responses:
 *       200:
 *         description: Server is up
 */
// Health check
app.get('/health', async (req, res) => {
  const memory = process.memoryUsage();
  const dbOk = await testDbConnection().catch(() => false);
  const redisOk = await testRedisConnection().catch(() => false);
  const sm = getSessionManager();
  const sessions = sm.getAllSessions();

  res.json({
    status: (dbOk && redisOk) ? 'ok' : 'warning',
    uptime: process.uptime(),
    memory: {
      heapUsed: Math.round(memory.heapUsed / 1024 / 1024),
      rss: Math.round(memory.rss / 1024 / 1024)
    },
    services: {
      database: dbOk ? 'online' : 'offline',
      redis: redisOk ? 'online' : 'offline'
    },
    sessions: {
      total: sessions.length,
      active: sessions.filter(s => s.status === 'active').length,
      disconnected: sessions.filter(s => s.status !== 'active').length
    },
    platform: process.platform,
    load: os.loadavg(),
    version: '1.9.5'
  });
});

/** Run a maintenance query; failures are logged but never abort the remaining steps. */
async function safeQuery(label: string, sql: string, params: any[] = []): Promise<any> {
  try {
    const [result] = await getDb().query(sql, params);
    return result;
  } catch (err: any) {
    logger.debug(`[schema] ${label} skipped: ${err.message}`);
    return null;
  }
}

async function indexExists(table: string, indexName: string): Promise<boolean> {
  const rows: any = await safeQuery(`check index ${indexName}`, `SHOW INDEX FROM ${table} WHERE Key_name = ?`, [indexName]);
  return Array.isArray(rows) && rows.length > 0;
}

/** Tables/columns the app cannot run without + default admin account. */
async function ensureCoreSchema(): Promise<void> {
  const db = getDb();
  logger.info('🧬 Verifying core database schema...');

  await safeQuery('wa_users', `CREATE TABLE IF NOT EXISTS wa_users (
    id VARCHAR(36) PRIMARY KEY,
    username VARCHAR(100) UNIQUE NOT NULL,
    password VARCHAR(255) NOT NULL,
    role ENUM('admin','staff') DEFAULT 'admin',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`);

  await safeQuery('wa_web_sessions', `CREATE TABLE IF NOT EXISTS wa_web_sessions (
    sid VARCHAR(255) PRIMARY KEY,
    user_id VARCHAR(36) NOT NULL,
    expires_at TIMESTAMP NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`);

  await safeQuery('wa_settings', `CREATE TABLE IF NOT EXISTS wa_settings (
    \`key\` VARCHAR(100) PRIMARY KEY,
    value TEXT,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  )`);

  const cols: any = await safeQuery('contacts.session_id', "SHOW COLUMNS FROM wa_contacts LIKE 'session_id'");
  if (Array.isArray(cols) && cols.length === 0) {
    logger.info('➕ Adding missing session_id to wa_contacts...');
    await safeQuery('add session_id', 'ALTER TABLE wa_contacts ADD COLUMN session_id VARCHAR(36) AFTER id');
  }

  const mcp: any = await safeQuery('users.must_change_password', "SHOW COLUMNS FROM wa_users LIKE 'must_change_password'");
  if (Array.isArray(mcp) && mcp.length === 0) {
    await safeQuery('add must_change_password', 'ALTER TABLE wa_users ADD COLUMN must_change_password TINYINT(1) NOT NULL DEFAULT 0');
  }

  try {
    const [users]: any = await db.query('SELECT id FROM wa_users LIMIT 1');
    if (users.length === 0) {
      logger.warn(`👤 Creating default admin user (admin / ${DEFAULT_ADMIN_PASSWORD}). Password WAJIB diganti saat login pertama.`);
      await db.query('INSERT INTO wa_users (id, username, password, role) VALUES (?, ?, ?, ?)', [
        uuidv4(), 'admin', hashPassword(DEFAULT_ADMIN_PASSWORD), 'admin'
      ]);
    }

    // Any account still using the default password is forced to change it
    const [all]: any = await db.query('SELECT id, username, password FROM wa_users');
    for (const u of all) {
      if (verifyPassword(DEFAULT_ADMIN_PASSWORD, u.password)) {
        await safeQuery('flag default password', 'UPDATE wa_users SET must_change_password = 1 WHERE id = ?', [u.id]);
        logger.warn(`🔐 User "${u.username}" masih memakai password bawaan: wajib diganti saat login.`);
      }
    }
  } catch (err: any) {
    logger.error(`Failed to verify default admin: ${err.message}`);
  }

  logger.info('✅ Database schema and users verified.');
}

/** Dedup / index maintenance. Every step is independent (MySQL & MariaDB compatible). */
async function runBackgroundCleanup(): Promise<void> {
  // 1. Message uniqueness (needed so the same WhatsApp message is never stored twice)
  if (!(await indexExists('wa_chats', 'idx_message_id'))) {
    logger.info('🧹 Background cleanup: removing duplicate messages...');
    await safeQuery('dedup chats', `
      DELETE c1 FROM wa_chats c1
      INNER JOIN wa_chats c2 ON c1.message_id = c2.message_id AND c1.id < c2.id
    `);
    const ok = await safeQuery('unique message_id', 'ALTER TABLE wa_chats ADD UNIQUE INDEX idx_message_id (message_id)');
    if (ok) logger.info('✅ Message uniqueness enforced successfully.');
  }

  // 2. Contacts: one row per phone/JID (manual contacts have no session_id, so the
  //    composite (session_id, phone_number) index alone cannot prevent duplicates)
  if (!(await indexExists('wa_contacts', 'idx_phone_unique'))) {
    logger.info('🧹 Background cleanup: merging duplicate contacts...');
    await safeQuery('dedup contacts', `
      DELETE c1 FROM wa_contacts c1
      INNER JOIN wa_contacts c2 ON c1.phone_number = c2.phone_number
      WHERE c1.id != c2.id
        AND (
          ((c1.name IS NULL OR c1.name = '') AND c2.name IS NOT NULL AND c2.name != '')
          OR (((c1.name IS NULL OR c1.name = '') = ((c2.name IS NULL OR c2.name = ''))) AND c1.id < c2.id)
        )
    `);
    await safeQuery('unique phone', 'ALTER TABLE wa_contacts ADD UNIQUE INDEX idx_phone_unique (phone_number)');
  }

  // 3. Status enum for wa_message_logs (delivered/read acks)
  await safeQuery('logs enum', `
    ALTER TABLE wa_message_logs
    MODIFY COLUMN status ENUM('sent','failed','received','delivered','read') DEFAULT 'sent'
  `);

  // 4. Indexes used by per-session cleanup
  if (!(await indexExists('wa_chats', 'idx_session_id'))) {
    await safeQuery('chats session idx', 'ALTER TABLE wa_chats ADD INDEX idx_session_id (session_id)');
  }

  // 5. Drop expired web sessions
  await safeQuery('expired sessions', 'DELETE FROM wa_web_sessions WHERE expires_at <= NOW()');

  logger.info('✅ Background database maintenance finished.');
}

// Start Server
async function start() {
  validateEnv();
  
  const dbOk = await testDbConnection();
  const redisOk = await testRedisConnection();

  if (dbOk) {
    // Core schema, default admin and settings MUST be ready before we accept requests:
    // the API key and Live Chat flag are read on every request / incoming message.
    await ensureCoreSchema();
    await settingsService.init();

    // Heavy data cleanup runs in background to prevent startup delay
    setTimeout(() => {
      runBackgroundCleanup().catch((err) => logger.warn(`⚠️ Background cleanup note: ${err.message}`));
    }, 5000);
  }

  if (!dbOk) {
    logger.warn('⚠️  MySQL not available — run "npm run migrate" first');
  }
  if (!redisOk) {
    logger.warn('⚠️  Redis not available — queue features will not work');
  }

  // Initialize SessionManager & Events
  if (dbOk) {
    try {
      const sm = getSessionManager();

      // 1. Listen for contacts from WhatsApp
      sm.on('contacts.received', async (data: { sessionId: string; contacts: any[] }) => {
        try {
          const db = getDb();
          const contacts = data.contacts || [];
          if (contacts.length === 0) return;

          logger.info(`[SYNC] Memproses ${contacts.length} kontak...`);

          for (let i = 0; i < contacts.length; i += 100) {
            const batch = contacts.slice(i, i + 100);
            await Promise.all(batch.map(async (contact: any) => {
              const isGroup = !!contact.isGroup || String(contact.id || '').endsWith('@g.us');
              const fullId = normalizeChatJid(contact.id || contact.phone || '', isGroup);
              if (!fullId) return;

              const bareId = fullId.split('@')[0];
              const contactName = contact.name || (isGroup ? `Grup ${bareId}` : bareId);
              const tagsJson = JSON.stringify(isGroup ? ['Grup'] : ['Personal']);

              // A contact keeps the session that first discovered it: syncing another
              // device must not steal it (otherwise "clear data" of the first session misses it).
              await db.query(`
                INSERT INTO wa_contacts (id, session_id, phone_number, name, tags, source)
                VALUES (?, ?, ?, ?, ?, 'device_sync')
                ON DUPLICATE KEY UPDATE
                  session_id = COALESCE(session_id, VALUES(session_id)),
                  name = IF(VALUES(name) != VALUES(phone_number) AND VALUES(name) != '' AND VALUES(name) != SUBSTRING_INDEX(VALUES(phone_number), '@', 1), VALUES(name), name),
                  tags = IF(tags IS NULL OR tags = '[]', VALUES(tags), tags),
                  updated_at = CURRENT_TIMESTAMP
              `, [uuidv4(), data.sessionId, fullId, contactName, tagsJson]);
            }));
          }
          logger.info(`[SYNC] Berhasil memproses ${contacts.length} kontak.`);
        } catch (err) {
          logger.error(`Error syncing contacts: ${err}`);
        }
      });

      // 2. Listen for incoming AND outgoing (sent from phone / this gateway) messages
      sm.on('message.received', async (data: any) => {
        if (!settingsService.isLiveChatEnabled()) return;
        try {
          const jid: string = data.from;
          if (!jid || jid === 'status@broadcast' || jid.endsWith('@newsletter')) return;

          const db = getDb();
          const fromMe = !!data.is_from_me;
          const chatId = uuidv4();

          if (!fromMe) {
            // Auto-save/update contact name from the sender's pushName.
            // (For our own messages pushName is OUR name, so it must never name the recipient.)
            const cleanPhone = jid.split('@')[0];
            await db.query(`
              INSERT INTO wa_contacts (id, session_id, phone_number, name, source)
              VALUES (?, ?, ?, ?, 'live_chat')
              ON DUPLICATE KEY UPDATE
                name = IF(name IS NULL OR name = '' OR name = phone_number OR name = SUBSTRING_INDEX(phone_number, '@', 1), VALUES(name), name),
                updated_at = CURRENT_TIMESTAMP
            `, [uuidv4(), data.sessionId, jid, data.pushName || cleanPhone]);

            // Opt-out keywords (STOP / BERHENTI / ...)
            await getContactSync().handleIncomingMessage(jid, data.text || '').catch(() => {});
          }

          // INSERT IGNORE: the API route / worker that sent this message may already have stored it
          // (unique message_id). Only the writer that actually inserts the row notifies the UI,
          // so every message appears exactly once.
          const [result]: any = await db.query(`
            INSERT IGNORE INTO wa_chats (id, session_id, phone_number, message_id, message_text, is_from_me, status, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          `, [chatId, data.sessionId, jid, data.messageId, data.text || '[Pesan]', fromMe ? 1 : 0, fromMe ? 'sent' : 'received', data.created_at || new Date()]);

          if (!result?.affectedRows) return;

          emitChatEvent({
            type: 'message',
            id: chatId,
            session_id: data.sessionId,
            phone_number: jid,
            message_text: data.text,
            is_from_me: fromMe,
            status: fromMe ? 'sent' : 'received',
            created_at: data.created_at || new Date(),
            contact_name: fromMe ? undefined : data.pushName
          });
        } catch (err) {
          logger.error(`Error handling incoming message: ${err}`);
        }
      });

      sm.on('qr.updated', (data: { sessionId: string; qr: string }) => {
        emitChatEvent({
          type: 'qr',
          session_id: data.sessionId,
          qr: data.qr
        });
      });

      // 3. Listen for connection success / loss
      sm.on('status.update', (data: { sessionId: string; status: string }) => {
        emitChatEvent({ type: 'status', session_id: data.sessionId, status: data.status });
      });

      sm.on('connected', (data: { sessionId: string; phoneNumber: string }) => {
        emitChatEvent({
          type: 'status',
          session_id: data.sessionId,
          status: 'active',
          phoneNumber: data.phoneNumber
        });
      });

      // Cleanup ghost active sessions before init
      const db = getDb();
      await db.query("UPDATE wa_sessions SET status = 'disconnected' WHERE status = 'active'");
      
      // NOW initialize sessions
      await sm.init();
    } catch (err: any) {
      logger.warn(`⚠️  SessionManager init warning: ${err.message}`);
    }
  }

  // Initialize BullMQ & Workers
  if (redisOk) {
    try {
      initQueue();
      initWorker();
      logger.info('📦 Message Queue [wa-messages] initialized');
      logger.info('👷 Message Worker initialized');
    } catch (err: any) {
      logger.error(`Queue init failed: ${err.message}`);
    }
  }

  app.listen(PORT, () => {
    logger.info(`🚀 Server running on http://localhost:${PORT}`);
  });
}

start().catch((err) => {
  logger.error(`Critical startup error: ${err.message}`);
  process.exit(1);
});
