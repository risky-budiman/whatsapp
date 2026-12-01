import { Worker, Job } from 'bullmq';
import { MESSAGE_QUEUE_NAME } from '../services/QueueService';
import { getRedisConfig } from '../config/redis';
import { getSessionManager } from '../services/SessionManager';
import { getAntiBanEngine } from '../services/AntiBanEngine';
import { getDb } from '../config/database';
import { logger } from '../utils/logger';
import { toWhatsAppJid, jidVariants } from '../utils/phone';
import { recordOutgoingChat } from '../api/routes/chat.routes';
import { v4 as uuidv4 } from 'uuid';

let messageWorker: Worker;

/** Error that must not be retried by BullMQ (retrying would never succeed). */
class PermanentError extends Error {}

/**
 * Mark a campaign completed once nothing is left to process.
 * Called after every final outcome (sent OR permanently failed), so a campaign whose last
 * message fails no longer stays "running" forever.
 */
async function checkCampaignCompletion(campaignId: string): Promise<void> {
  const db = getDb();
  const [remaining]: any = await db.query(
    "SELECT COUNT(*) as pending FROM wa_campaign_messages WHERE campaign_id = ? AND status IN ('pending', 'queued', 'sending')",
    [campaignId]
  );
  if (Number(remaining[0].pending) === 0) {
    const [result]: any = await db.query(
      "UPDATE wa_campaigns SET status = 'completed', completed_at = NOW() WHERE id = ? AND status = 'running'",
      [campaignId]
    );
    if (result.affectedRows > 0) logger.info(`🏁 Campaign ${campaignId} MARKED AS COMPLETED`);
  }
}

/**
 * Initialize BullMQ Worker for message processing
 */
export function initWorker(): void {
  const redisConfig = getRedisConfig();

  // Worker processes 1 job at a time per Node process (concurrency: 1)
  // This is crucial for Anti-Ban to ensure delays and typing are linear
  messageWorker = new Worker(
    MESSAGE_QUEUE_NAME,
    async (job: Job) => {
      const { messageId, campaignId, sessionId: requestedSessionId, targetPhone, messageContent, mode = 'safe' } = job.data;
      const db = getDb();
      const sm = getSessionManager();
      const antiBan = getAntiBanEngine();

      const maxAttempts = job.opts.attempts || 1;
      const isFinalAttempt = job.attemptsMade + 1 >= maxAttempts;

      logger.info(`⚙️ Worker processing message ${messageId} for ${targetPhone} (Mode: ${mode}, attempt ${job.attemptsMade + 1}/${maxAttempts})`);

      // ── Campaign guards (before anything is sent) ──
      if (campaignId) {
        const [campRows]: any = await db.query('SELECT status FROM wa_campaigns WHERE id = ?', [campaignId]);
        const campaign = campRows[0];

        if (!campaign) {
          logger.warn(`⏭️ Campaign ${campaignId} sudah dihapus, pesan ${messageId} dilewati.`);
          return;
        }
        if (campaign.status === 'paused') {
          // Put the message back so "Resume" queues it again
          await db.query(
            "UPDATE wa_campaign_messages SET status = 'pending' WHERE id = ? AND status IN ('queued', 'sending')",
            [messageId]
          );
          logger.info(`⏸️ Campaign ${campaignId} dijeda, pesan ${messageId} dikembalikan ke antrean tunda.`);
          return;
        }

        const [msgRows]: any = await db.query('SELECT status FROM wa_campaign_messages WHERE id = ?', [messageId]);
        if (!msgRows[0] || msgRows[0].status === 'sent') {
          return; // deleted or already sent (never send twice)
        }
      }

      let sent = false;
      let sessionId: string | null = null;
      let sessionName = 'WhatsApp';

      try {
        // Opt-out check
        if (campaignId) {
          const [optRows]: any = await db.query(
            'SELECT 1 FROM wa_contacts WHERE phone_number IN (?) AND is_opted_out = 1 LIMIT 1',
            [jidVariants(targetPhone)]
          );
          if (optRows.length > 0) throw new PermanentError('Kontak sudah berhenti berlangganan (opt-out)');

          await db.query("UPDATE wa_campaign_messages SET status = 'sending' WHERE id = ?", [messageId]);
        }

        // 1. Pick session (specific requested session OR best active session with rotation)
        if (requestedSessionId && requestedSessionId !== 'auto' && requestedSessionId !== 'string') {
          const requested = sm.getSession(requestedSessionId);
          if (requested && requested.info.status === 'active') {
            sessionId = requested.info.id;
            sessionName = requested.info.name;
          }
        }
        if (!sessionId) {
          const best = sm.getBestSession();
          if (best) {
            sessionId = best.id;
            sessionName = best.name;
          }
        }
        if (!sessionId) {
          throw new Error('No active sessions available or daily limits reached');
        }

        // 2. Rest logic (batch limit reached), only in safe mode
        if (mode === 'safe') {
          await antiBan.checkAndApplyRest();
        }

        // 3. Send (typing simulation + onWhatsApp validation)
        const jid = toWhatsAppJid(targetPhone);
        const result: any = await sm.sendMessage(sessionId, jid, messageContent, {
          typing: mode !== 'fast',
          checkExists: true,
        });
        sent = true;
        const waMessageId = result?.id?._serialized || result?.id?.id || null;

        // 4. Bookkeeping. The message is already delivered, so errors here are logged and
        //    NEVER re-thrown (a BullMQ retry would send the message a second time).
        try {
          if (campaignId) {
            await db.query(
              "UPDATE wa_campaign_messages SET status = 'sent', sent_at = NOW(), session_id = ?, error_message = NULL WHERE id = ?",
              [sessionId, messageId]
            );
            await db.query('UPDATE wa_campaigns SET sent_count = sent_count + 1 WHERE id = ?', [campaignId]);
            await checkCampaignCompletion(campaignId);
          }

          await recordOutgoingChat({ sessionId, jid, waMessageId, text: messageContent, chatId: messageId || uuidv4() });

          await db.query(
            "INSERT INTO wa_message_logs (id, session_id, campaign_id, target_phone, message_content, direction, status, metadata) VALUES (UUID(), ?, ?, ?, ?, 'outgoing', 'sent', ?)",
            [sessionId, campaignId || null, jid, messageContent, JSON.stringify({ waMessageId, mode })]
          );
        } catch (dbErr: any) {
          logger.error(`⚠️ Message ${messageId} sent, but DB bookkeeping failed: ${dbErr.message}`);
        }

        logger.info(`✅ Sent message ${messageId} via ${sessionName}`);
      } catch (err: any) {
        if (sent) throw err; // unreachable in practice (bookkeeping is guarded), kept for safety

        const permanent = err instanceof PermanentError;
        const final = permanent || isFinalAttempt;
        logger.error(`❌ Failed to send message ${messageId} (${final ? 'final' : 'will retry'}): ${err.message}`);

        if (campaignId) {
          if (final) {
            // Count a failure once, only when no retry is left
            await db.query(
              "UPDATE wa_campaign_messages SET status = 'failed', error_message = ?, retry_count = retry_count + 1 WHERE id = ?",
              [err.message, messageId]
            );
            await db.query('UPDATE wa_campaigns SET failed_count = failed_count + 1 WHERE id = ?', [campaignId]);
            await checkCampaignCompletion(campaignId);
          } else {
            // Still owned by BullMQ (retry pending): keep it out of "failed" so it is not re-queued twice
            await db.query(
              "UPDATE wa_campaign_messages SET status = 'queued', error_message = ?, retry_count = retry_count + 1 WHERE id = ?",
              [err.message, messageId]
            );
          }
        } else if (final) {
          await db.query(
            "INSERT INTO wa_message_logs (id, session_id, target_phone, message_content, direction, status, error, metadata) VALUES (UUID(), ?, ?, ?, 'outgoing', 'failed', ?, ?)",
            [sessionId, targetPhone, messageContent, err.message, JSON.stringify({ mode })]
          ).catch(() => {});
        }

        if (permanent) return; // do not let BullMQ retry
        throw err; // trigger BullMQ retry backoff
      }

      // 5. Jitter delay BEFORE processing the next message in queue
      if (mode === 'safe') {
        await antiBan.applyJitter();
      } else {
        // Fast mode: minimal 1-2s delay between messages to not flood socket
        await antiBan.applyJitter(1, 2);
      }
    },
    {
      connection: redisConfig,
      concurrency: 1, // DO NOT change to >1 to maintain anti-ban linearity
    }
  );

  messageWorker.on('error', (err) => {
    logger.error(`❌ Worker Error: ${err.message}`);
  });

  logger.info('👷 Message Worker initialized');
}

/**
 * Gracefully close the worker
 */
export async function closeWorker(): Promise<void> {
  if (messageWorker) {
    await messageWorker.close();
    logger.info('👷 Message Worker closed');
  }
}
