import { Router, Request, Response } from 'express';
import { settingsService } from '../../services/SettingsService';
import { getDb } from '../../config/database';
import { getSessionManager } from '../../services/SessionManager';
import { requireAdmin } from '../middleware/sessionAuth';

const router = Router();

// GET /api/settings/stats
router.get('/stats', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    
    const activeSessionsCount = getSessionManager().getAllSessions().filter((s) => s.status === 'active').length;

    const [contacts]: any = await db.query("SELECT COUNT(*) as count FROM wa_contacts");
    const [messages]: any = await db.query("SELECT COUNT(*) as count FROM wa_message_logs WHERE DATE(created_at) = CURDATE()");
    const [broadcasts]: any = await db.query("SELECT COUNT(*) as count FROM wa_campaigns WHERE status = 'completed'");

    res.json({
      success: true,
      data: {
        activeSessions: activeSessionsCount,
        totalContacts: contacts[0].count,
        messagesToday: messages[0].count,
        totalBroadcasts: broadcasts[0].count
      }
    });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// GET /api/settings
router.get('/', (req: Request, res: Response) => {
  const isAdmin = (req as any).isApiKeyAuth || (req as any).userRole === 'admin';
  res.json({
    success: true,
    data: {
      liveChatEnabled: settingsService.isLiveChatEnabled(),
      // The API key grants full access, so only admins may read it
      apiKey: isAdmin ? settingsService.getApiKey() : null
    }
  });
});

// POST /api/settings/regenerate-api-key
router.post('/regenerate-api-key', requireAdmin, async (req: Request, res: Response) => {
  try {
    const newKey = await settingsService.regenerateApiKey();
    res.json({ success: true, message: 'API Key regenerated', data: { apiKey: newKey } });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// POST /api/settings
router.post('/', requireAdmin, async (req: Request, res: Response) => {
  const { liveChatEnabled } = req.body;
  if (typeof liveChatEnabled === 'boolean') {
    await settingsService.setLiveChatStatus(liveChatEnabled);
  }
  res.json({ success: true, message: 'Settings updated' });
});

export default router;
