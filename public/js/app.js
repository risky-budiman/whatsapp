/**
 * Main Application Logic (Vanilla JS SPA)
 */

let activeView = 'dashboard';

/**
 * Escape untrusted text (WhatsApp messages, contact names, ...) before putting it in innerHTML.
 * Anyone can send a WhatsApp message to the gateway, so this text must never be treated as HTML.
 */
function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Safe JS string literal for inline handlers: onclick="fn(${jsArg(x)})" */
function jsArg(value) {
  return esc(JSON.stringify(String(value ?? '')));
}

/** Current web session token (cookie is preferred; token is the localStorage fallback) */
function getAuthToken() {
  try {
    return (typeof MEMORY_TOKEN !== 'undefined' && MEMORY_TOKEN) || localStorage.getItem('wa_token') || '';
  } catch (e) {
    return (typeof MEMORY_TOKEN !== 'undefined' && MEMORY_TOKEN) || '';
  }
}

/**
 * Custom Toast Notification System
 * type: 'success', 'error', 'info'
 */
function showToast(message, type = 'success', title = '') {
  const container = document.getElementById('toast-container');
  if (!container) return;

  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  
  const iconMap = {
    success: 'fa-circle-check',
    error: 'fa-circle-xmark',
    info: 'fa-circle-info'
  };

  const defaultTitles = {
    success: 'Berhasil',
    error: 'Gagal',
    info: 'Informasi'
  };

  toast.innerHTML = `
    <div class="toast-icon">
      <i class="fa-solid ${iconMap[type]}"></i>
    </div>
    <div class="toast-content">
      <div class="toast-title">${esc(title || defaultTitles[type])}</div>
      <div class="toast-message">${esc(message)}</div>
    </div>
  `;

  container.appendChild(toast);

  // Auto remove
  setTimeout(() => {
    toast.classList.add('hiding');
    setTimeout(() => toast.remove(), 400);
  }, 4000);
}

// Override global alert for safety (optional but helps)
// window.alert = (msg) => showToast(msg, 'info');

document.addEventListener('DOMContentLoaded', () => {
  // 1. Check Auth First
  checkAuth();

  // Initialize navigation immediately
  initNavigation();
  
  // Initial load
  loadView(activeView); 
  
  // Fetch settings first, then init stream
  syncSettings().then(() => {
    initChatStream();
  });
});



async function checkAuth() {
  try {
    const res = await wa_api.fetch('/auth/me');
    const data = res;
    if (data.user && data.user.mustChangePassword) {
      forcePasswordChange();
      return;
    }
    const isAdmin = data.user && data.user.role === 'admin';
    IS_ADMIN = isAdmin; 
    
    const navUsers = document.getElementById('nav-users');
    const navProfile = document.getElementById('nav-profile');
    const navApi = document.getElementById('nav-api');
    const navDocs = document.getElementById('nav-docs');
    const btnAddSession = document.getElementById('btn-add-session');
    const btnHardReset = document.getElementById('btn-hard-reset');
    const adminOnlyCards = document.querySelectorAll('.admin-only');
    
    if (navUsers) navUsers.style.display = isAdmin ? 'block' : 'none';
    if (navProfile) navProfile.style.display = isAdmin ? 'none' : 'block';
    if (navApi) navApi.style.display = isAdmin ? 'block' : 'none';
    if (navDocs) navDocs.style.display = isAdmin ? 'block' : 'none';
    if (btnAddSession) btnAddSession.style.display = isAdmin ? 'inline-flex' : 'none';
    if (btnHardReset) btnHardReset.style.display = isAdmin ? 'inline-flex' : 'none';
    
    // Update User Identity Display
    const profileInfo = document.getElementById('user-profile-info');
    const displayName = document.getElementById('user-display-name');
    const displayRole = document.getElementById('user-display-role');
    const userInitial = document.getElementById('user-initial');
    
    if (profileInfo && data.user) {
      profileInfo.style.display = 'block';
      displayName.innerText = data.user.username;
      displayRole.innerText = data.user.role === 'admin' ? 'Administrator' : 'Staff Member';
      userInitial.innerText = data.user.username.charAt(0).toUpperCase();
    }

    adminOnlyCards.forEach(card => {
      card.style.display = isAdmin ? 'flex' : 'none';
    });
  } catch (e) {
    console.error("Auth check failed", e);
    // If wa_api.fetch didn't already redirect, we might want to do it here
    setTimeout(() => {
       const hasToken = (typeof MEMORY_TOKEN !== 'undefined' && MEMORY_TOKEN) || localStorage.getItem('wa_token');
       if (!hasToken) {
         window.location.href = '/login';
       } else {
         console.warn("Token exists in memory/storage, but auth failed. Not redirecting to prevent loops. Check server logs.");
       }
    }, 1000);
  }
}

async function logout() {
  try {
    const token = getAuthToken();
    await fetch('/api/auth/logout', { method: 'POST', headers: token ? { 'X-Auth-Token': token } : {} });
    try { localStorage.removeItem('wa_token'); } catch (e) {}
    window.location.href = '/login';
  } catch (e) {
    window.location.href = '/login';
  }
}

async function syncSettings() {
  try {
    const res = await wa_api.settings.get();
    const apiKey = res.data.apiKey || res.data.api_key;
    
    // Sync API Key globally
    if (apiKey) {
      CURRENT_API_KEY = apiKey;
      console.log("🔐 API Key synced from server.");
      // Re-init stream with correct key if already open
      if (chatEventSource) initChatStream();
    }
  } catch (err) {
    console.warn("⚠️ Initial sync failed. Dashboard will use bypass for background fetches.");
  }
}

// ─── MODAL UTILITIES ───
function openModal(id) {
  const modal = document.getElementById(id);
  if (modal) modal.classList.add('active');
}

function closeModal(id) {
  if (id === 'modal-qr') {
    cleanupQrModal();
  }
  const modal = document.getElementById(id);
  if (modal) modal.classList.remove('active');
}

/**
 * Custom Confirmation Dialog (Returns Promise)
 */
function showConfirm(message, title = 'Konfirmasi', type = 'warning') {
  return new Promise((resolve) => {
    const modal = document.getElementById('modal-confirm');
    const titleEl = document.getElementById('confirm-title');
    const msgEl = document.getElementById('confirm-message');
    const iconEl = document.getElementById('confirm-icon');
    const btnOk = document.getElementById('btn-confirm-ok');
    const btnCancel = document.getElementById('btn-confirm-cancel');

    titleEl.innerText = title;
    msgEl.innerText = message;
    
    // Set icon & color based on type
    if (type === 'danger') {
      iconEl.innerHTML = '<i class="fa-solid fa-triangle-exclamation"></i>';
      iconEl.style.color = 'var(--danger)';
      btnOk.className = 'btn btn-danger';
    } else {
      iconEl.innerHTML = '<i class="fa-solid fa-circle-question"></i>';
      iconEl.style.color = 'var(--warning)';
      btnOk.className = 'btn btn-primary';
    }

    const handleOk = () => {
      cleanup();
      resolve(true);
    };

    const handleCancel = () => {
      cleanup();
      resolve(false);
    };

    const cleanup = () => {
      closeModal('modal-confirm');
      btnOk.removeEventListener('click', handleOk);
      btnCancel.removeEventListener('click', handleCancel);
    };

    btnOk.addEventListener('click', handleOk);
    btnCancel.addEventListener('click', handleCancel);
    
    openModal('modal-confirm');
  });
}

// ─── NAVIGATION & ROUTING ───
function initNavigation() {
  const links = document.querySelectorAll('.nav-link');
  links.forEach(link => {
    link.addEventListener('click', (e) => {
      e.preventDefault();
      const viewId = link.getAttribute('data-view');
      
      // Update active class
      links.forEach(l => l.classList.remove('active'));
      link.classList.add('active');
      
      loadView(viewId);
    });
  });
}

function loadView(viewId) {
  activeView = viewId;
  // Hide all sections
  document.querySelectorAll('.view-section').forEach(sec => sec.classList.remove('active'));
  
  // Show target section
  const target = document.getElementById(`view-${viewId}`);
  if (target) {
    target.classList.add('active');
  }

  // Load data based on view
  if (viewId === 'dashboard') renderDashboard();
  if (viewId === 'sessions') renderSessions();
  if (viewId === 'contacts') {
    contactOffset = 0;
    renderContacts();
  }
  if (viewId === 'groups') {
    groupOffset = 0;
    renderGroups();
  }
  if (viewId === 'campaigns') renderCampaigns();
  if (viewId === 'logs') {
    logOffset = 0;
    renderMessageLogs();
  }
  if (viewId === 'users') renderUsers();
  if (viewId === 'profile') renderMyProfile();
  if (viewId === 'api-settings') {
    fetchApiKey();
  }
}

async function fetchApiKey() {
  try {
    const res = await wa_api.settings.get();
    const apiKey = res.data.apiKey || '';
    const input = document.getElementById('api-key-input');
    if (input) input.value = apiKey || 'Hanya admin yang dapat melihat API Key';
    if (!apiKey) return;
    
    // Update global placeholder in tips
    const placeholder = document.querySelector('.api-key-placeholder');
    if (placeholder) placeholder.innerText = apiKey.substring(0, 4) + '...' + apiKey.substring(apiKey.length - 4);
  } catch (err) {
    console.error("Gagal mengambil API Key:", err);
  }
}

async function handleRegenerateKey() {
  const confirmed = await showConfirm('Kunci lama Anda tidak akan bisa digunakan lagi. Semua integrasi sistem alert akan terputus sampai Anda memperbarui kuncinya. Lanjutkan?', 'Regenerate API Key', 'danger');
  if (!confirmed) return;

  try {
    showToast("Sedang menggenerate kunci baru...");
    const res = await wa_api.fetch('/settings/regenerate-api-key', { method: 'POST' });
    
    // Update local variable so subsequent requests use the new key
    CURRENT_API_KEY = res.data.apiKey;
    
    // Refresh UI
    fetchApiKey();
    showToast("API Key berhasil diupdate!", "success");
  } catch (err) {
    showToast("Gagal regenerate: " + err.message, "error");
  }
}

// ─── MESSAGE LOGS MANAGEMENT ───
let logOffset = 0;
const logLimit = 50;
let cachedLogs = [];
let logSearchTimeout = null;
let selectedLogs = new Set();

function updateLogsBulkBar() {
  const bar = document.getElementById('logs-bulk-bar');
  const countSpan = document.getElementById('logs-selected-count');
  const selectAll = document.getElementById('select-all-logs');
  if (!bar || !countSpan) return;
  if (selectedLogs.size > 0) {
    bar.style.display = 'flex';
    countSpan.innerText = `${selectedLogs.size} pesan terpilih`;
  } else {
    bar.style.display = 'none';
  }
  if (selectAll && cachedLogs.length > 0) {
    selectAll.checked = cachedLogs.every(l => selectedLogs.has(l.id));
  }
}

function clearLogsSelection() {
  selectedLogs.clear();
  document.querySelectorAll('.log-checkbox').forEach(cb => cb.checked = false);
  const selectAll = document.getElementById('select-all-logs');
  if (selectAll) selectAll.checked = false;
  updateLogsBulkBar();
}

function toggleLogSelection(id, checked) {
  if (checked) {
    selectedLogs.add(id);
  } else {
    selectedLogs.delete(id);
  }
  updateLogsBulkBar();
}

function toggleSelectAllLogs(source) {
  cachedLogs.forEach(l => {
    if (source.checked) {
      selectedLogs.add(l.id);
    } else {
      selectedLogs.delete(l.id);
    }
  });
  document.querySelectorAll('.log-checkbox').forEach(cb => cb.checked = source.checked);
  updateLogsBulkBar();
}

async function deleteSelectedLogs() {
  const ids = Array.from(selectedLogs);
  if (ids.length === 0) return;
  const confirmed = await showConfirm(`Hapus ${ids.length} riwayat pesan terpilih?`, 'Hapus Riwayat Terpilih', 'danger');
  if (!confirmed) return;
  try {
    const res = await wa_api.chats.bulkDeleteLogs(ids);
    clearLogsSelection();
    renderMessageLogs();
    if (activeView === 'dashboard') renderDashboard();
    showToast(res.message || `${ids.length} riwayat pesan berhasil dihapus`, "success");
  } catch (err) {
    showToast("Gagal menghapus log: " + err.message, "error");
  }
}

async function confirmDeleteAllLogs() {
  const confirmed = await showConfirm('Apakah Anda yakin ingin menghapus SELURUH riwayat pesan terkirim? Tindakan ini tidak dapat dibatalkan.', 'Hapus Semua Riwayat', 'danger');
  if (!confirmed) return;
  try {
    const res = await wa_api.chats.deleteAllLogs();
    clearLogsSelection();
    renderMessageLogs();
    if (activeView === 'dashboard') renderDashboard();
    showToast(res.message || "Semua riwayat pesan berhasil dihapus", "success");
  } catch (err) {
    showToast("Gagal menghapus semua log: " + err.message, "error");
  }
}

async function renderMessageLogs() {
  const tbody = document.getElementById('logs-tbody');
  tbody.innerHTML = `<tr><td colspan="8" class="text-center"><i class="fa-solid fa-circle-notch fa-spin"></i> Memuat riwayat...</td></tr>`;
  
  try {
    const searchQuery = (document.getElementById('search-logs')?.value || '').trim();
    const statusFilter = (document.getElementById('filter-log-status')?.value || 'all').trim();

    const res = await wa_api.chats.getLogs({ 
      limit: logLimit, 
      offset: logOffset,
      q: searchQuery,
      status: statusFilter
    });
    console.log('[DEBUG] Logs Response:', res);
    cachedLogs = res.data || [];
    const logs = cachedLogs;
    const total = (res.meta && typeof res.meta.total !== 'undefined') ? res.meta.total : logs.length;

    if (logs.length === 0) {
      tbody.innerHTML = `<tr><td colspan="8" class="empty-state">Belum ada riwayat pesan yang sesuai</td></tr>`;
      document.getElementById('log-pagination-info').innerText = `Menampilkan 0 dari 0 pesan`;
      document.getElementById('btn-prev-log').disabled = true;
      document.getElementById('btn-next-log').disabled = true;
      updateLogsBulkBar();
      return;
    }

    tbody.innerHTML = logs.map((l, index) => {
      const time = l.created_at ? new Date(l.created_at).toLocaleString('id-ID') : '-';
      let statusHtml = '';
      
      if (l.status === 'sent') {
        statusHtml = `<span class="status-badge sent" style="background: rgba(16, 185, 129, 0.1); color: #10b981; font-weight: 600;"><i class="fa-solid fa-check"></i> SENT</span>`;
      } else if (l.status === 'delivered') {
        statusHtml = `<span class="status-badge delivered" style="background: rgba(59, 130, 246, 0.1); color: #3b82f6; font-weight: 600;"><i class="fa-solid fa-check-double"></i> DELIVERED</span>`;
      } else if (l.status === 'read') {
        statusHtml = `<span class="status-badge read" style="background: rgba(52, 183, 241, 0.1); color: #34b7f1; font-weight: 600;"><i class="fa-solid fa-check-double"></i> READ</span>`;
      } else if (l.status === 'failed') {
        statusHtml = `<span class="status-badge failed" style="background: rgba(239, 68, 68, 0.1); color: #ef4444; font-weight: 600;" title="${esc(l.error || 'Pengiriman gagal')}"><i class="fa-solid fa-triangle-exclamation"></i> FAILED</span>`;
      } else {
        statusHtml = `<span class="status-badge received">${esc((l.status || '').toUpperCase())}</span>`;
      }

      const phone = l.target_phone ? l.target_phone.split('@')[0] : '';
      const displayTo = l.contact_name ? `${l.contact_name} (${phone})` : phone;
      const isChecked = selectedLogs.has(l.id) ? 'checked' : '';

      return `
        <tr>
          <td>${logOffset + index + 1}</td>
          <td><input type="checkbox" class="log-checkbox" value="${l.id}" ${isChecked} onchange="toggleLogSelection('${l.id}', this.checked)"></td>
          <td><strong>${esc(displayTo)}</strong></td>
          <td class="cell-message" style="max-width: 280px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; cursor: pointer;" onclick="openLogDetailModal('${l.id}')" title="Klik untuk lihat detail pesan">
            ${l.message_content ? esc(l.message_content) : '<span class="text-muted">[Kosong]</span>'}
          </td>
          <td><span class="badge secondary" style="font-size: 0.7rem; font-weight: 600;">${esc(l.session_name || 'System')}</span></td>
          <td style="font-size: 0.8rem;">${time}</td>
          <td>${statusHtml}</td>
          <td class="actions-cell">
            <div style="display: flex; gap: 6px; justify-content: flex-end;">
              <button class="btn btn-sm btn-outline" onclick="openLogDetailModal('${l.id}')" title="Lihat Detail Pesan">
                <i class="fa-solid fa-eye"></i> Detail
              </button>
              ${l.status === 'failed' ? `
              <button class="btn btn-sm btn-warning" onclick="resendLogMessage('${l.id}')" title="Kirim Ulang Pesan Ini">
                <i class="fa-solid fa-rotate"></i>
              </button>` : ''}
              <button class="btn btn-sm btn-outline" style="color: var(--danger)" onclick="deleteMessageLog('${l.id}')" title="Hapus Riwayat">
                <i class="fa-solid fa-trash"></i>
              </button>
            </div>
          </td>
        </tr>
      `;
    }).join('');

    // Update pagination UI
    const startNum = total === 0 ? 0 : logOffset + 1;
    const endNum = Math.min(logOffset + logLimit, total);
    document.getElementById('log-pagination-info').innerText = `Menampilkan ${startNum} - ${endNum} dari ${total} pesan`;
    document.getElementById('btn-prev-log').disabled = logOffset === 0;
    document.getElementById('btn-next-log').disabled = (logOffset + logLimit) >= total;

    updateLogsBulkBar();
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="8" class="empty-state text-danger">Gagal memuat log: ${esc(err.message)}</td></tr>`;
  }
}

function filterLogs() {
  clearTimeout(logSearchTimeout);
  logSearchTimeout = setTimeout(() => {
    logOffset = 0;
    renderMessageLogs();
  }, 350);
}

function openLogDetailModal(logId) {
  const log = cachedLogs.find(l => l.id === logId);
  if (!log) {
    showToast("Data log pesan tidak ditemukan", "error");
    return;
  }

  const phone = log.target_phone ? log.target_phone.split('@')[0] : '';
  const displayTo = log.contact_name ? `${log.contact_name} (${phone})` : (log.target_phone || '-');
  const time = log.created_at ? new Date(log.created_at).toLocaleString('id-ID') : '-';

  // Status HTML
  let statusHtml = '';
  if (log.status === 'sent') {
    statusHtml = `<span class="badge" style="background: rgba(16, 185, 129, 0.15); color: #10b981; font-weight: 700;"><i class="fa-solid fa-check"></i> SENT (Terkirim)</span>`;
  } else if (log.status === 'delivered') {
    statusHtml = `<span class="badge" style="background: rgba(59, 130, 246, 0.15); color: #3b82f6; font-weight: 700;"><i class="fa-solid fa-check-double"></i> DELIVERED (Diterima)</span>`;
  } else if (log.status === 'read') {
    statusHtml = `<span class="badge" style="background: rgba(52, 183, 241, 0.15); color: #34b7f1; font-weight: 700;"><i class="fa-solid fa-check-double"></i> READ (Dibaca)</span>`;
  } else if (log.status === 'failed') {
    statusHtml = `<span class="badge" style="background: rgba(239, 68, 68, 0.15); color: #ef4444; font-weight: 700;"><i class="fa-solid fa-triangle-exclamation"></i> FAILED (Gagal)</span>`;
  } else {
    statusHtml = `<span class="badge">${esc((log.status || '').toUpperCase())}</span>`;
  }

  document.getElementById('detail-log-status').innerHTML = statusHtml;
  document.getElementById('detail-log-time').innerText = time;
  document.getElementById('detail-log-receiver').innerText = displayTo;
  document.getElementById('detail-log-device').innerText = `${log.session_name || 'System'} ${log.session_id ? '(' + log.session_id + ')' : ''}`;
  document.getElementById('detail-log-message').innerText = log.message_content || '[Tidak ada isi teks]';

  // Error Info
  const errorContainer = document.getElementById('detail-log-error-container');
  const errorText = document.getElementById('detail-log-error');
  if (log.error) {
    errorText.innerText = log.error;
    errorContainer.style.display = 'block';
  } else if (log.status === 'failed') {
    errorText.innerText = 'Pesan gagal dikirimkan oleh WhatsApp. Kemungkinan nomor tidak terdaftar di WhatsApp, sesi disconnect, atau rate limit.';
    errorContainer.style.display = 'block';
  } else {
    errorContainer.style.display = 'none';
  }

  // Metadata Info
  const metaContainer = document.getElementById('detail-log-meta-container');
  const metaText = document.getElementById('detail-log-metadata');
  if (log.metadata) {
    try {
      const metaObj = typeof log.metadata === 'string' ? JSON.parse(log.metadata) : log.metadata;
      metaText.innerText = JSON.stringify(metaObj, null, 2);
      metaContainer.style.display = 'block';
    } catch (e) {
      metaText.innerText = String(log.metadata);
      metaContainer.style.display = 'block';
    }
  } else {
    metaContainer.style.display = 'none';
  }

  // Resend Button in Detail
  const btnResend = document.getElementById('btn-detail-resend');
  if (log.status === 'failed') {
    btnResend.style.display = 'inline-flex';
    btnResend.onclick = () => {
      closeModal('modal-detail-log');
      resendLogMessage(log.id);
    };
  } else {
    btnResend.style.display = 'none';
  }

  openModal('modal-detail-log');
}

async function resendLogMessage(logId) {
  try {
    let log = cachedLogs.find(l => l.id === logId);
    if (!log) {
      const res = await wa_api.chats.getLogs({ limit: logLimit, offset: logOffset });
      log = (res.data || []).find(l => l.id === logId);
    }
    
    if (!log) {
      showToast("Data pesan tidak ditemukan", "error");
      return;
    }

    const confirmed = await showConfirm(`Kirim ulang pesan ke ${log.target_phone}?`, 'Kirim Ulang Pesan');
    if (!confirmed) return;

    showToast("Mencoba kirim ulang...");
    
    await wa_api.fetch(`/chats/${log.target_phone}`, {
      method: 'POST',
      body: JSON.stringify({ 
        message: log.message_content,
        sessionId: log.session_id 
      })
    });

    showToast("Pesan berhasil dikirim ulang!", "success");
    if (activeView === 'dashboard') renderDashboard();
    if (activeView === 'logs') renderMessageLogs();
  } catch (err) {
    showToast("Gagal kirim ulang: " + err.message, "error");
  }
}

async function deleteMessageLog(id) {
  const confirmed = await showConfirm('Hapus log pesan ini dari riwayat?', 'Hapus Riwayat', 'danger');
  if (!confirmed) return;
  try {
    await wa_api.chats.deleteLog(id);
    if (activeView === 'dashboard') renderDashboard();
    if (activeView === 'logs') renderMessageLogs();
    showToast("Riwayat pesan dihapus");
  } catch (err) {
    showToast("Gagal menghapus log: " + err.message, "error");
  }
}

function changeLogPage(dir) {
  logOffset += (dir * logLimit);
  if (logOffset < 0) logOffset = 0;
  renderMessageLogs();
}

function formatUptime(seconds) {
  const d = Math.floor(seconds / (3600 * 24));
  const h = Math.floor((seconds % (3600 * 24)) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);

  const dDisplay = d > 0 ? d + "d " : "";
  const hDisplay = h > 0 ? h + "h " : "";
  const mDisplay = m > 0 ? m + "m " : "";
  const sDisplay = s > 0 ? s + "s" : "";
  return dDisplay + hDisplay + mDisplay + (d === 0 && h === 0 ? sDisplay : "");
}

// ─── DASHBOARD & STATS ───
let dashboardRefreshInterval = null;

async function renderDashboard() {
  // Clear any existing interval to avoid duplicates
  if (dashboardRefreshInterval) {
    clearInterval(dashboardRefreshInterval);
    dashboardRefreshInterval = null;
  }

  try {
    const res = await wa_api.settings.getStats();
    const stats = res.data;
    
    document.getElementById('dash-active-sessions').innerText = stats.activeSessions;
    document.getElementById('dash-total-contacts').innerText = stats.totalContacts;
    document.getElementById('dash-messages-today').innerText = stats.messagesToday;
    document.getElementById('dash-total-broadcast').innerText = stats.totalBroadcasts;

    // Fetch Health / Uptime / Memory / Services
    try {
      const healthRes = await fetch('/health').then(r => r.json());
      const uptimeEl = document.getElementById('dash-server-uptime');
      const memoryEl = document.getElementById('dash-memory-usage');
      const pulseEl = document.getElementById('server-status-pulse');
      
      const dbStatusEl = document.getElementById('dash-db-status');
      const redisStatusEl = document.getElementById('dash-redis-status');
      const platformEl = document.getElementById('dash-platform');
      
      if (uptimeEl) uptimeEl.innerText = formatUptime(healthRes.uptime);
      if (memoryEl) memoryEl.innerText = healthRes.memory.heapUsed + ' MB';
      
      if (pulseEl) {
        pulseEl.style.backgroundColor = healthRes.status === 'ok' ? 'var(--primary)' : 'var(--danger)';
      }

      if (dbStatusEl) {
        dbStatusEl.innerText = `DB: ${healthRes.services.database.toUpperCase()}`;
        dbStatusEl.className = `status-badge ${healthRes.services.database === 'online' ? 'sent' : 'failed'}`;
      }
      if (redisStatusEl) {
        redisStatusEl.innerText = `RD: ${healthRes.services.redis.toUpperCase()}`;
        redisStatusEl.className = `status-badge ${healthRes.services.redis === 'online' ? 'sent' : 'failed'}`;
      }
      if (platformEl) {
        platformEl.innerText = `OS: ${healthRes.platform.toUpperCase()}`;
      }
    } catch (e) {
      console.warn("Gagal mengambil data health:", e);
    }

    // Recent Logs (Fetch latest 6)
    const logRes = await wa_api.chats.getLogs({ limit: 6 });
    const tbody = document.getElementById('dash-recent-logs');
    
    if (!logRes.data || logRes.data.length === 0) {
      tbody.innerHTML = `<tr><td colspan="7" class="text-center text-muted" style="padding: 25px;">Belum ada aktivitas pengiriman</td></tr>`;
    } else {
      // Store in cachedLogs as well so openLogDetailModal can locate them
      const recentLogs = logRes.data;
      recentLogs.forEach(rl => {
        if (!cachedLogs.find(x => x.id === rl.id)) {
          cachedLogs.push(rl);
        }
      });

      tbody.innerHTML = recentLogs.map((l, idx) => {
        const time = l.created_at ? new Date(l.created_at).toLocaleString('id-ID', { hour: '2-digit', minute: '2-digit', second: '2-digit', day: '2-digit', month: 'short' }) : '-';
        
        let statusHtml = '';
        if (l.status === 'sent') {
          statusHtml = `<span class="status-badge sent" style="background: rgba(16, 185, 129, 0.1); color: #10b981; font-weight: 600;"><i class="fa-solid fa-check"></i> SENT</span>`;
        } else if (l.status === 'delivered') {
          statusHtml = `<span class="status-badge delivered" style="background: rgba(59, 130, 246, 0.1); color: #3b82f6; font-weight: 600;"><i class="fa-solid fa-check-double"></i> DELIVERED</span>`;
        } else if (l.status === 'read') {
          statusHtml = `<span class="status-badge read" style="background: rgba(52, 183, 241, 0.1); color: #34b7f1; font-weight: 600;"><i class="fa-solid fa-check-double"></i> READ</span>`;
        } else if (l.status === 'failed') {
          statusHtml = `<span class="status-badge failed" style="background: rgba(239, 68, 68, 0.1); color: #ef4444; font-weight: 600;" title="${esc(l.error || 'Gagal')}"><i class="fa-solid fa-triangle-exclamation"></i> FAILED</span>`;
        } else {
          statusHtml = `<span class="status-badge received">${esc((l.status || '').toUpperCase())}</span>`;
        }

        const phone = l.target_phone ? l.target_phone.split('@')[0] : '';
        const displayTo = l.contact_name ? `${l.contact_name} (${phone})` : phone;
        
        return `
          <tr>
            <td>${idx + 1}</td>
            <td><strong>${esc(displayTo)}</strong></td>
            <td class="cell-message" style="max-width: 250px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; cursor: pointer;" onclick="openLogDetailModal('${l.id}')" title="Klik untuk lihat detail pesan">
              ${l.message_content ? esc(l.message_content) : '<span class="text-muted">[Kosong]</span>'}
            </td>
            <td><span class="badge secondary" style="font-size: 0.7rem; font-weight: 600;">${esc(l.session_name || 'System')}</span></td>
            <td style="font-size: 0.8rem;">${time}</td>
            <td>${statusHtml}</td>
            <td class="actions-cell">
              <div style="display: flex; gap: 6px; justify-content: flex-end;">
                <button class="btn btn-sm btn-outline" onclick="openLogDetailModal('${l.id}')" title="Lihat Detail Pesan">
                  <i class="fa-solid fa-eye"></i> Detail
                </button>
                ${l.status === 'failed' ? `
                <button class="btn btn-sm btn-warning" onclick="resendLogMessage('${l.id}')" title="Kirim Ulang Pesan Ini">
                  <i class="fa-solid fa-rotate"></i>
                </button>` : ''}
              </div>
            </td>
          </tr>
        `;
      }).join('');
    }
  } catch (err) {
    console.error("Gagal memuat dashboard:", err);
    ['dash-active-sessions', 'dash-total-contacts', 'dash-messages-today', 'dash-total-broadcast', 'dash-server-uptime', 'dash-memory-usage'].forEach(id => {
      const el = document.getElementById(id);
      if (el && el.innerText === '...') el.innerText = 'Error'; 
    });
  } finally {
    // Always schedule a refresh if still on dashboard
    if (activeView === 'dashboard') {
      dashboardRefreshInterval = setTimeout(renderDashboard, 15000); // Auto refresh every 15s
    }
  }
}

// ─── SESSIONS MANAGEMENT ───
let qrEventSource = null;
let qrPollInterval = null;
let currentQrSessionId = null;
let selectedSessions = new Set();

function cleanupQrModal() {
  if (qrPollInterval) {
    clearInterval(qrPollInterval);
    qrPollInterval = null;
  }
  if (qrEventSource) {
    qrEventSource.close();
    qrEventSource = null;
  }
  currentQrSessionId = null;
  lastRenderedQr = null;
}

function updateSessionsBulkBar() {
  const bar = document.getElementById('sessions-bulk-bar');
  const countSpan = document.getElementById('sessions-selected-count');
  if (!bar || !countSpan) return;
  if (selectedSessions.size > 0) {
    bar.style.display = 'flex';
    countSpan.innerText = `${selectedSessions.size} sesi terpilih`;
  } else {
    bar.style.display = 'none';
  }
}

function clearSessionsSelection() {
  selectedSessions.clear();
  document.querySelectorAll('.session-checkbox').forEach(cb => cb.checked = false);
  updateSessionsBulkBar();
}

function toggleSessionSelection(id, checked) {
  if (checked) {
    selectedSessions.add(id);
  } else {
    selectedSessions.delete(id);
  }
  updateSessionsBulkBar();
}

async function deleteSelectedSessions() {
  const ids = Array.from(selectedSessions);
  if (ids.length === 0) return;
  const confirmed = await showConfirm(`Hapus ${ids.length} sesi yang dipilih? Tindakan ini akan memutuskan koneksi dan menghapus data sesi.`, 'Hapus Sesi Terpilih', 'danger');
  if (!confirmed) return;
  try {
    const res = await wa_api.sessions.bulkDelete(ids);
    clearSessionsSelection();
    renderSessions();
    if (activeView === 'dashboard') renderDashboard();
    showToast(res.message || `${ids.length} sesi berhasil dihapus`, "success");
  } catch (err) {
    showToast("Gagal menghapus sesi: " + err.message, "error");
  }
}

async function confirmDeleteAllSessions() {
  const confirmed = await showConfirm('Apakah Anda yakin ingin menghapus SELURUH sesi WhatsApp yang ada? Tindakan ini tidak dapat dibatalkan.', 'Hapus Semua Sesi', 'danger');
  if (!confirmed) return;
  try {
    const res = await wa_api.sessions.deleteAll();
    clearSessionsSelection();
    renderSessions();
    if (activeView === 'dashboard') renderDashboard();
    showToast(res.message || "Semua sesi berhasil dihapus", "success");
  } catch (err) {
    showToast("Gagal menghapus semua sesi: " + err.message, "error");
  }
}

async function renderSessions() {
  const grid = document.getElementById('sessions-grid');
  grid.innerHTML = `<div style="grid-column: 1/-1; text-align: center; padding: 40px;">
    <i class="fa-solid fa-circle-notch fa-spin fa-2x" style="color: var(--primary); margin-bottom: 10px;"></i>
    <p>Memuat perangkat...</p>
  </div>`;
  
  try {
    const res = await wa_api.sessions.list();
    const sessions = res.data;
    
    if (sessions.length === 0) {
      clearSessionsSelection();
      grid.innerHTML = `
        <div style="grid-column: 1/-1;">
          <div class="empty-state-card">
            <div class="empty-state-icon">
              <i class="fa-solid fa-mobile-screen"></i>
            </div>
            <h3>Belum Ada Perangkat</h3>
            <p>Hubungkan nomor WhatsApp Anda melalui scan QR Code untuk mulai menggunakan fitur gateway.</p>
            <button class="btn btn-primary" onclick="openModal('modal-add-session')">
              <i class="fa-solid fa-plus"></i> Tambah Perangkat Pertama
            </button>
          </div>
        </div>
      `;
      return;
    }

    grid.innerHTML = sessions.map((s) => {
      const statusText = s.status === 'qr' ? 'SCAN QR' : s.status.charAt(0).toUpperCase() + s.status.slice(1);
      const isActive = s.status === 'active';
      const isWaiting = ['qr', 'connecting'].includes(s.status);
      const isChecked = selectedSessions.has(s.id) ? 'checked' : '';
      
      return `
        <div class="session-card ${s.status}" style="position: relative;">
          ${IS_ADMIN ? `
          <input type="checkbox" class="session-checkbox card-select-checkbox" value="${s.id}" ${isChecked} onchange="toggleSessionSelection('${s.id}', this.checked)" title="Pilih sesi">
          ` : ''}
          <div class="status-indicator"></div>
          <div class="session-card-header" style="${IS_ADMIN ? 'padding-left: 24px;' : ''}">
            <div class="session-info">
              <div style="display: flex; align-items: center; gap: 10px;">
                <h3>${esc(s.name)}</h3>
                ${IS_ADMIN ? `
                <label class="switch-small" title="${s.is_enabled ? 'Matikan Sesi' : 'Aktifkan Sesi'}">
                  <input type="checkbox" ${s.is_enabled ? 'checked' : ''} onchange="toggleSession('${s.id}', this.checked)">
                  <span class="slider-small"></span>
                </label>
                ` : ''}
              </div>
              <p>${isActive && s.phone_number ? esc(s.phone_number) :(isWaiting ? 'Menunggu Scan...' : (s.is_enabled ? 'Terputus' : 'Dinonaktifkan'))}</p>
            </div>
            <span class="badge ${s.is_enabled ? s.status : 'disconnected'}">${s.is_enabled ? statusText : 'OFF'}</span>
          </div>

          <div class="session-stats">
            <div class="session-stat-item">
              <div class="session-stat-label">Terkirim Hari Ini</div>
              <div class="session-stat-value">${s.daily_sent_count}</div>
            </div>
            <div class="session-stat-item">
              <div class="session-stat-label">Limit Harian</div>
              <div class="session-stat-value">${s.daily_limit}</div>
            </div>
          </div>

          <div class="session-actions" style="display: flex; gap: 8px; flex-wrap: wrap;">
            ${isActive ? `
              ${IS_ADMIN ? `
                <button class="btn btn-warning" style="flex: 2" onclick="disconnectSession('${s.id}')" title="Putuskan Koneksi">
                  <i class="fa-solid fa-power-off"></i> Putuskan
                </button>
                <button class="btn btn-outline" style="flex: 0" onclick="clearSessionData('${s.id}')" title="Bersihkan Cache Sesi">
                  <i class="fa-solid fa-broom"></i>
                </button>
              ` : `
                <div style="flex: 1; text-align: center; color: var(--success); font-size: 0.8rem; padding: 10px; background: rgba(16, 185, 129, 0.05); border-radius: 8px;">
                  <i class="fa-solid fa-check-circle"></i> Perangkat Terhubung
                </div>
              `}
            ` : `
              ${IS_ADMIN ? `
                <button class="btn btn-primary" style="flex: 2" onclick="openQrModal('${s.id}')">
                  <i class="fa-solid fa-qrcode"></i> ${isWaiting ? 'Lihat QR' : 'Hubungkan'}
                </button>
                ${isWaiting ? `
                  <button class="btn btn-outline-warning" style="flex: 0" onclick="disconnectSession('${s.id}')" title="Batalkan Koneksi">
                    <i class="fa-solid fa-xmark"></i>
                  </button>
                ` : ''}
              ` : `
                <div style="flex: 1; text-align: center; color: var(--danger); font-size: 0.8rem; padding: 10px; background: rgba(239, 68, 68, 0.05); border-radius: 8px;">
                  <i class="fa-solid fa-triangle-exclamation"></i> Menunggu Admin
                </div>
              `}
            `}
            
            ${IS_ADMIN ? `
              <button class="btn btn-outline-secondary" style="flex: 0; padding: 0 12px;" onclick="openEditSessionModal('${s.id}')" title="Edit">
                <i class="fa-solid fa-pen-to-square"></i>
              </button>
              <button class="btn btn-danger" style="flex: 0; padding: 0 12px;" onclick="deleteSession('${s.id}')" title="Hapus">
                <i class="fa-solid fa-trash"></i>
              </button>
            ` : ''}
          </div>
        </div>
      `;
    }).join('');

    updateSessionsBulkBar();

  } catch (err) {
    grid.innerHTML = `<div style="grid-column: 1/-1; color: var(--danger); text-align: center; padding: 40px;">
      <i class="fa-solid fa-triangle-exclamation fa-2x"></i>
      <p style="margin-top: 10px;">Gagal memuat perangkat: ${esc(err.message)}</p>
    </div>`;
  }
}

async function createSession(e) {
  e.preventDefault();
  const input = document.getElementById('session-name');
  const limitInput = document.getElementById('session-limit');
  const name = input.value.trim();
  const dailyLimit = limitInput ? parseInt(limitInput.value) : 200;

  if (!name) return;
  
  const btn = e.target.querySelector('button');
  const originalText = btn.innerHTML;
  btn.innerHTML = 'Membuat...';
  btn.disabled = true;

  try {
    const res = await wa_api.sessions.create({ name, dailyLimit });
    closeModal('modal-add-session');
    input.value = '';
    renderSessions();
    openQrModal(res.data.id);
  } catch (err) {
    showToast(err.message, "error");
  } finally {
    btn.innerHTML = originalText;
    btn.disabled = false;
  }
}

async function openEditSessionModal(id) {
  try {
    const res = await wa_api.sessions.list();
    const session = res.data.find(s => s.id === id);
    if (!session) return;

    document.getElementById('edit-session-id').value = id;
    document.getElementById('edit-session-name').value = session.name;
    document.getElementById('edit-session-limit').value = session.daily_limit;
    
    openModal('modal-edit-session');
  } catch (err) {
    showToast("Gagal mengambil data sesi: " + err.message, "error");
  }
}

async function saveSessionEdit(e) {
  e.preventDefault();
  const id = document.getElementById('edit-session-id').value;
  const name = document.getElementById('edit-session-name').value;
  const dailyLimit = document.getElementById('edit-session-limit').value;

  const btn = e.target.querySelector('button');
  const originalText = btn.innerHTML;
  btn.innerHTML = 'Menyimpan...';
  btn.disabled = true;

  try {
    await wa_api.sessions.update(id, { name, dailyLimit });
    closeModal('modal-edit-session');
    showToast("Perangkat berhasil diperbarui!");
    renderSessions();
  } catch (err) {
    showToast("Gagal memperbarui perangkat: " + err.message, "error");
  } finally {
    btn.innerHTML = originalText;
    btn.disabled = false;
  }
}

let lastRenderedQr = null;

async function checkQrFallback(id, container, msg) {
  if (currentQrSessionId !== id) return;
  try {
    const res = await wa_api.fetch(`/sessions/${id}/qr-image`);
    if (currentQrSessionId !== id) return;
    if (res && res.success && res.qr) {
      if (res.qr !== lastRenderedQr) {
        lastRenderedQr = res.qr;
        const now = new Date().toLocaleTimeString();
        if (container) container.innerHTML = `
          <img src="${res.qr}" alt="QR Code" style="max-width:100%; height:auto; border-radius:10px; border:1px solid #ddd;">
          <div style="font-size: 0.7rem; color: var(--text-muted); margin-top: 10px;">
            <i class="fa-solid fa-sync fa-spin"></i> Terakhir diperbarui: ${now}
          </div>
        `;
        if (msg) msg.innerText = 'Silakan scan QR Code dengan WhatsApp Anda';
      }
    } else if (res && res.status !== 'active' && !res.qr && res.lastError) {
      const e = res.lastError;
      const at = new Date(e.at).toLocaleTimeString();
      if (msg) msg.innerHTML = `<span style="color:var(--danger-color)"><i class="fa-solid fa-triangle-exclamation"></i> Gagal terhubung (kode ${e.code ?? '-'}, ${at})</span><br><small>${esc(e.hint)}</small><br><small class="text-muted">WA Web v${esc(e.waVersion)} · ${esc(e.message)}</small>`;
    } else if (res && res.status === 'active') {
      if (container) container.innerHTML = `<div class="qr-placeholder" style="color:var(--primary-color); flex-direction:column;">
        <i class="fa-solid fa-circle-check fa-3x" style="margin-bottom:15px"></i>
        <span>Berhasil Terhubung!</span>
      </div>`;
      if (msg) msg.innerText = 'WhatsApp Berhasil Terhubung!';
      cleanupQrModal();
      renderSessions();
      setTimeout(() => closeModal('modal-qr'), 1500);
    }
  } catch (e) {
    // QR might not be ready yet, continue polling
  }
}

async function openQrModal(id) {
  cleanupQrModal();
  currentQrSessionId = id;

  const container = document.getElementById('qr-image-container');
  const msg = document.getElementById('qr-status');
  
  if (container) container.innerHTML = `<div class="qr-placeholder"><i class="fa-solid fa-circle-notch fa-spin"></i> Menyiapkan...</div>`;
  if (msg) msg.innerText = 'Menghubungkan ke WhatsApp...';
  openModal('modal-qr');

  try {
    // 1. Trigger connection on backend first so session is guaranteed in memory
    await wa_api.sessions.connect(id).catch(err => {
      console.warn("Connect request note:", err.message);
    });

    if (currentQrSessionId !== id) return;

    // 2. Start SSE stream for instant QR Code event
    const token = (typeof MEMORY_TOKEN !== 'undefined' && MEMORY_TOKEN) || localStorage.getItem('wa_token') || '';
    const tokenParam = token ? `?token=${encodeURIComponent(token)}` : '';
    qrEventSource = new EventSource(`/api/sessions/${id}/qr${tokenParam}`);

    // 3. Fast immediate check + rapid initial polling fallback
    checkQrFallback(id, container, msg);
    qrPollInterval = setInterval(() => {
      checkQrFallback(id, container, msg);
    }, 1000);
    
    qrEventSource.onmessage = (event) => {
      if (currentQrSessionId !== id) return;
      try {
        const data = JSON.parse(event.data);
        const now = new Date().toLocaleTimeString();
        
        if (data.type === 'qr') {
          if (data.qr !== lastRenderedQr) {
            lastRenderedQr = data.qr;
            if (container) container.innerHTML = `
              <img src="${data.qr}" alt="QR Code" style="max-width:100%; height:auto; border-radius:10px; border:1px solid #ddd;">
              <div style="font-size: 0.7rem; color: var(--text-muted); margin-top: 10px;">
                <i class="fa-solid fa-sync fa-spin"></i> Terakhir diperbarui: ${now}
              </div>
            `;
            if (msg) msg.innerText = 'Silakan scan QR Code dengan WhatsApp Anda';
          }
        } else if (data.type === 'connected') {
          if (container) container.innerHTML = `<div class="qr-placeholder" style="color:var(--primary-color); flex-direction:column;">
            <i class="fa-solid fa-circle-check fa-3x" style="margin-bottom:15px"></i>
            <span>Berhasil Terhubung!</span>
          </div>`;
          if (msg) msg.innerText = `Terhubung ke: ${data.phone_number || 'WhatsApp'}`;
          
          cleanupQrModal();
          renderSessions();
          setTimeout(() => closeModal('modal-qr'), 1500);
        } else if (data.type === 'sync_progress') {
          if (msg) msg.innerText = `Sinkronisasi: ${data.message}`;
          if (data.status === 'completed') {
            setTimeout(() => {
              cleanupQrModal();
              closeModal('modal-qr');
              renderContacts();
              renderGroups();
            }, 2000);
          }
        }
      } catch (e) {
        console.error("SSE parse error", e);
      }
    };

    qrEventSource.onerror = () => {
      // Fallback polling is active, so user won't get stuck
      console.warn("SSE stream issue; relying on fallback QR polling.");
    };

  } catch (err) {
    if (container) container.innerHTML = `
      <div class="qr-placeholder" style="color:var(--danger-color); flex-direction: column; gap: 10px;">
        <i class="fa-solid fa-triangle-exclamation fa-2x"></i>
        <span>${esc(err.message)}</span>
        <button class="btn btn-sm btn-primary" onclick="openQrModal(${jsArg(id)})"style="margin-top: 10px;">
          <i class="fa-solid fa-rotate-right"></i> Coba Lagi
        </button>
      </div>
    `;
    if (msg) msg.innerText = 'Gagal memulai koneksi.';
    cleanupQrModal();
  }
}

async function disconnectSession(id) {
  const confirmed = await showConfirm('Putuskan koneksi perangkat ini? Browser akan ditutup untuk menghemat memori.', 'Putuskan Koneksi');
  if (!confirmed) return;
  try {
    showToast("Memutuskan koneksi...");
    await wa_api.sessions.disconnect(id);
    showToast("Koneksi diputuskan.");
    renderSessions();
    if (activeView === 'dashboard') renderDashboard();
  } catch (err) {
    showToast("Gagal memutuskan koneksi: " + err.message, "error");
  }
}

async function deleteSession(id) {
  const confirmed = await showConfirm('Hapus sesi ini secara permanen?', 'Hapus Perangkat', 'danger');
  if (!confirmed) return;
  try {
    await wa_api.sessions.delete(id);
    renderSessions();
    if (activeView === 'dashboard') renderDashboard();
  } catch (err) {
    showToast(err.message, "error");
  }
}

async function clearSessionData(id) {
  const confirmed = await showConfirm('Hapus semua pesan dan kontak untuk perangkat ini? Tindakan ini tidak dapat dibatalkan.', 'Bersihkan Data', 'danger');
  if (!confirmed) return;
  try {
    const res = await wa_api.sessions.clearData(id);
    showToast(`Berhasil! ${res.details.chats_deleted} pesan dan ${res.details.contacts_deleted} kontak dihapus.`);
    if (activeView === 'contacts') renderContacts();
    if (activeView === 'groups') renderGroups();
    if (activeView === 'live-chat') renderLiveChat();
    if (activeView === 'dashboard') renderDashboard();
  } catch (err) {
    showToast("Gagal menghapus data: " + err.message, "error");
  }
}

async function hardResetAllData() {
  const confirmed1 = await showConfirm('Anda akan menghapus SELURUH chat, kontak, dan pemetaan nomor di database. Lanjutkan?', 'RESET DATABASE TOTAL', 'danger');
  if (!confirmed1) return;
  
  const confirmed2 = await showConfirm('KONFIRMASI TERAKHIR: Semua data pesan akan hilang selamanya. Lanjutkan?', 'KONFIRMASI AKHIR', 'danger');
  if (!confirmed2) return;

  try {
    const res = await wa_api.sessions.resetAllData();
    showToast(res.message);
    setTimeout(() => location.reload(), 1500); // Give time for toast
  } catch (err) {
    showToast("Gagal melakukan reset: " + err.message, "error");
  }
}

// ─── CONTACTS MANAGEMENT ───
let cachedContacts = [];
let cachedGroups = [];
let contactOffset = 0;
const contactLimit = 25;
let contactSearchTimeout = null;
let groupSearchTimeout = null;

let selectedContacts = new Set(); // Store contact IDs
let selectedGroups = new Set(); // Store group contact IDs

function updateContactsBulkBar() {
  const bar = document.getElementById('contacts-bulk-bar');
  const countSpan = document.getElementById('contacts-selected-count');
  const selectAll = document.getElementById('select-all-contacts');
  if (!bar || !countSpan) return;
  if (selectedContacts.size > 0) {
    bar.style.display = 'flex';
    countSpan.innerText = `${selectedContacts.size} kontak terpilih`;
  } else {
    bar.style.display = 'none';
  }
  if (selectAll && cachedContacts.length > 0) {
    selectAll.checked = cachedContacts.every(c => selectedContacts.has(c.id));
  }
}

function clearContactsSelection() {
  selectedContacts.clear();
  document.querySelectorAll('.contact-checkbox').forEach(cb => cb.checked = false);
  const selectAll = document.getElementById('select-all-contacts');
  if (selectAll) selectAll.checked = false;
  updateContactsBulkBar();
}

function toggleContactSelection(id, checked) {
  if (checked) {
    selectedContacts.add(id);
  } else {
    selectedContacts.delete(id);
  }
  updateContactsBulkBar();
}

function toggleSelectAllContacts(source) {
  cachedContacts.forEach(c => {
    if (source.checked) {
      selectedContacts.add(c.id);
    } else {
      selectedContacts.delete(c.id);
    }
  });
  document.querySelectorAll('.contact-checkbox').forEach(cb => cb.checked = source.checked);
  updateContactsBulkBar();
}

async function deleteSelectedContacts() {
  const ids = Array.from(selectedContacts);
  if (ids.length === 0) return;
  const confirmed = await showConfirm(`Hapus ${ids.length} kontak terpilih dari daftar?`, 'Hapus Kontak Terpilih', 'danger');
  if (!confirmed) return;
  try {
    const res = await wa_api.contacts.bulkDelete(ids);
    clearContactsSelection();
    renderContacts();
    showToast(res.message || `${ids.length} kontak berhasil dihapus`, "success");
  } catch (err) {
    showToast("Gagal menghapus kontak: " + err.message, "error");
  }
}

async function confirmDeleteAllContacts(type = 'personal') {
  const title = type === 'group' ? 'Hapus Semua Grup' : 'Hapus Semua Kontak';
  const label = type === 'group' ? 'semua grup WhatsApp' : 'semua kontak pribadi';
  const confirmed = await showConfirm(`Apakah Anda yakin ingin menghapus ${label}? Tindakan ini tidak dapat dibatalkan.`, title, 'danger');
  if (!confirmed) return;
  try {
    const res = await wa_api.contacts.deleteAll(type);
    if (type === 'group') {
      clearGroupsSelection();
      renderGroups();
    } else {
      clearContactsSelection();
      renderContacts();
    }
    showToast(res.message || `Semua ${type === 'group' ? 'grup' : 'kontak'} berhasil dihapus`, "success");
  } catch (err) {
    showToast("Gagal menghapus: " + err.message, "error");
  }
}

async function renderContacts() {
  const tbody = document.getElementById('contacts-tbody');
  tbody.innerHTML = `<tr><td colspan="7" class="text-center"><i class="fa-solid fa-circle-notch fa-spin"></i> Memuat data...</td></tr>`;
  
  try {
    const searchQuery = (document.getElementById('search-contacts')?.value || '').trim();

    // Menu Kontak Pribadi selalu mengambil kontak personal saja (bukan grup)
    const res = await wa_api.contacts.list({ 
      limit: contactLimit, 
      offset: contactOffset, 
      type: 'personal',
      q: searchQuery 
    });
    cachedContacts = res.data;
    const total = res.meta.total;
    
    displayContacts(cachedContacts);
    
    // Update pagination UI
    const startNum = total === 0 ? 0 : contactOffset + 1;
    const endNum = Math.min(contactOffset + contactLimit, total);
    document.getElementById('contact-pagination-info').innerText = `Menampilkan ${startNum} - ${endNum} dari ${total} kontak`;
    document.getElementById('btn-prev-contact').disabled = contactOffset === 0;
    document.getElementById('btn-next-contact').disabled = (contactOffset + contactLimit) >= total;
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="7" class="empty-state text-danger">Gagal memuat: ${esc(err.message)}</td></tr>`;
  }
}

function changeContactPage(dir) {
  contactOffset += (dir * contactLimit);
  if (contactOffset < 0) contactOffset = 0;
  renderContacts();
}

function displayContacts(contacts) {
  const tbody = document.getElementById('contacts-tbody');
  if (contacts.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" class="empty-state">Belum ada Kontak Pribadi</td></tr>`;
    updateContactsBulkBar();
    return;
  }

  tbody.innerHTML = contacts.map((c, index) => {
    const displayName = c.name && c.name !== '' ? c.name : c.phone_number.split('@')[0];
    const tags = Array.isArray(c.tags) ? c.tags : (typeof c.tags === 'string' ? JSON.parse(c.tags || '[]') : []);
    const tagHtml = tags.map(t => `<span class="badge" style="background: rgba(59, 130, 246, 0.1); color: var(--info); font-size: 0.65rem; margin-right: 4px;">${esc(t)}</span>`).join('');
    const isChecked = selectedContacts.has(c.id) ? 'checked' : '';

    return `
      <tr>
        <td>${contactOffset + index + 1}</td>
        <td><input type="checkbox" class="contact-checkbox" value="${esc(c.phone_number)}" data-id="${esc(c.id)}" data-name="${esc(displayName)}" ${isChecked} onchange="toggleContactSelection(${jsArg(c.id)}, this.checked)"></td>
        <td><strong>${esc(displayName)}</strong></td>
        <td>${esc(c.phone_number.split('@')[0])}</td>
        <td>${tagHtml || '-'}</td>
        <td><span class="badge" style="font-size:0.7rem">${esc(c.source)}</span></td>
        <td>
          <button class="btn btn-sm btn-outline" title="Kirim Pesan" onclick="openDirectMessageModal(${jsArg(c.phone_number)})"><i class="fa-solid fa-paper-plane"></i></button>
          <button class="btn btn-sm btn-outline" title="Edit" onclick="openEditContactModal('${c.id}')"><i class="fa-solid fa-pen"></i></button>
          <button class="btn btn-sm btn-outline" title="Hapus" style="color:var(--danger)" onclick="deleteContact('${c.id}')"><i class="fa-solid fa-trash"></i></button>
        </td>
      </tr>
    `;
  }).join('');

  updateContactsBulkBar();
}

function openAddContactModal() {
  document.getElementById('contact-modal-title').innerText = 'Tambah Kontak Baru';
  document.getElementById('contact-id').value = '';
  document.getElementById('contact-name').value = '';
  document.getElementById('contact-phone').value = '';
  document.getElementById('contact-tags').value = '';
  openModal('modal-contact-form');
}

function openEditContactModal(id) {
  const c = cachedContacts.find(x => x.id === id);
  if (!c) return;

  document.getElementById('contact-modal-title').innerText = 'Edit Kontak';
  document.getElementById('contact-id').value = c.id;
  document.getElementById('contact-name').value = c.name || '';
  document.getElementById('contact-phone').value = c.phone_number.split('@')[0];
  
  const tags = Array.isArray(c.tags) ? c.tags : (typeof c.tags === 'string' ? JSON.parse(c.tags || '[]') : []);
  document.getElementById('contact-tags').value = tags.join(', ');
  
  openModal('modal-contact-form');
}

async function saveContact(e) {
  e.preventDefault();
  const id = document.getElementById('contact-id').value;
  const name = document.getElementById('contact-name').value;
  const phone = document.getElementById('contact-phone').value;
  const tagsStr = document.getElementById('contact-tags').value;
  const tags = tagsStr ? tagsStr.split(',').map(t => t.trim()) : [];

  try {
    await wa_api.fetch('/contacts', {
      method: 'POST',
      body: JSON.stringify({ phone, name, tags })
    });
    closeModal('modal-contact-form');
    renderContacts();
    showToast("Kontak berhasil disimpan!");
  } catch (err) {
    showToast("Gagal menyimpan kontak: " + err.message, "error");
  }
}

async function deleteContact(id) {
  const confirmed = await showConfirm('Hapus kontak ini dari daftar?', 'Hapus Kontak', 'danger');
  if (!confirmed) return;
  try {
    await wa_api.contacts.delete(id);
    selectedContacts.delete(id);
    updateContactsBulkBar();
    renderContacts();
    showToast("Kontak berhasil dihapus");
  } catch (err) {
    showToast("Gagal menghapus kontak: " + err.message, "error");
  }
}

function handleCampaignTargetChange(val) {
  const tagGroup = document.getElementById('tag-filter-group');
  tagGroup.style.display = (val === 'tags') ? 'block' : 'none';
}

function filterContacts() {
  clearTimeout(contactSearchTimeout);
  contactSearchTimeout = setTimeout(() => {
    contactOffset = 0; // Reset ke halaman pertama saat mencari atau ganti filter
    renderContacts();
  }, 350);
}

// ─── GROUPS MANAGEMENT ───
let groupOffset = 0;
const groupLimit = 25;

function updateGroupsBulkBar() {
  const bar = document.getElementById('groups-bulk-bar');
  const countSpan = document.getElementById('groups-selected-count');
  const selectAll = document.getElementById('select-all-groups');
  if (!bar || !countSpan) return;
  if (selectedGroups.size > 0) {
    bar.style.display = 'flex';
    countSpan.innerText = `${selectedGroups.size} grup terpilih`;
  } else {
    bar.style.display = 'none';
  }
  if (selectAll && cachedGroups.length > 0) {
    selectAll.checked = cachedGroups.every(g => selectedGroups.has(g.id));
  }
}

function clearGroupsSelection() {
  selectedGroups.clear();
  document.querySelectorAll('.group-checkbox').forEach(cb => cb.checked = false);
  const selectAll = document.getElementById('select-all-groups');
  if (selectAll) selectAll.checked = false;
  updateGroupsBulkBar();
}

function toggleGroupSelection(id, checked) {
  if (checked) {
    selectedGroups.add(id);
  } else {
    selectedGroups.delete(id);
  }
  updateGroupsBulkBar();
}

function toggleSelectAllGroups(source) {
  cachedGroups.forEach(g => {
    if (source.checked) {
      selectedGroups.add(g.id);
    } else {
      selectedGroups.delete(g.id);
    }
  });
  document.querySelectorAll('.group-checkbox').forEach(cb => cb.checked = source.checked);
  updateGroupsBulkBar();
}

async function deleteSelectedGroups() {
  const ids = Array.from(selectedGroups);
  if (ids.length === 0) return;
  const confirmed = await showConfirm(`Hapus ${ids.length} grup terpilih dari database?`, 'Hapus Grup Terpilih', 'danger');
  if (!confirmed) return;
  try {
    const res = await wa_api.contacts.bulkDelete(ids);
    clearGroupsSelection();
    renderGroups();
    showToast(res.message || `${ids.length} grup berhasil dihapus`, "success");
  } catch (err) {
    showToast("Gagal menghapus grup: " + err.message, "error");
  }
}

async function deleteGroup(id) {
  const confirmed = await showConfirm('Hapus data grup ini dari daftar?', 'Hapus Grup', 'danger');
  if (!confirmed) return;
  try {
    await wa_api.contacts.delete(id);
    selectedGroups.delete(id);
    updateGroupsBulkBar();
    renderGroups();
    showToast("Grup berhasil dihapus");
  } catch (err) {
    showToast("Gagal menghapus grup: " + err.message, "error");
  }
}

async function renderGroups() {
  const tbody = document.getElementById('groups-tbody');
  tbody.innerHTML = `<tr><td colspan="8" class="text-center"><i class="fa-solid fa-circle-notch fa-spin"></i> Memuat data grup...</td></tr>`;
  
  try {
    const searchQuery = (document.getElementById('search-groups')?.value || '').trim();
    const res = await wa_api.contacts.listGroups({ 
      limit: groupLimit, 
      offset: groupOffset, 
      q: searchQuery 
    });
    cachedGroups = res.data;
    const total = res.meta.total;

    displayGroups(cachedGroups);

    // Update pagination UI
    const startNum = total === 0 ? 0 : groupOffset + 1;
    const endNum = Math.min(groupOffset + groupLimit, total);
    document.getElementById('group-pagination-info').innerText = `Menampilkan ${startNum} - ${endNum} dari ${total} grup`;
    document.getElementById('btn-prev-group').disabled = groupOffset === 0;
    document.getElementById('btn-next-group').disabled = (groupOffset + groupLimit) >= total;
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="8" class="empty-state text-danger">Gagal memuat: ${esc(err.message)}</td></tr>`;
  }
}

function changeGroupPage(dir) {
  groupOffset += (dir * groupLimit);
  if (groupOffset < 0) groupOffset = 0;
  renderGroups();
}

function displayGroups(groups) {
  const tbody = document.getElementById('groups-tbody');
  if (groups.length === 0) {
    tbody.innerHTML = `<tr><td colspan="8" class="empty-state">Belum ada Grup terdeteksi</td></tr>`;
    updateGroupsBulkBar();
    return;
  }

  tbody.innerHTML = groups.map((g, index) => {
    // Priority: Database name -> Group ID prefix
    const displayName = g.name && g.name !== '' ? g.name : g.phone_number.split('@')[0];
    const isChecked = selectedGroups.has(g.id) ? 'checked' : '';
    return `
      <tr>
        <td>${groupOffset + index + 1}</td>
        <td><input type="checkbox" class="group-checkbox" value="${esc(g.phone_number)}" data-id="${esc(g.id)}" ${isChecked} onchange="toggleGroupSelection(${jsArg(g.id)}, this.checked)"></td>
        <td><strong>${esc(displayName)}</strong></td>
        <td>${esc(g.phone_number)}</td>
        <td>
          <span class="badge" style="background: rgba(99, 102, 241, 0.12); color: var(--primary); font-size: 0.72rem; font-weight: 600;">
            <i class="fa-solid fa-users" style="margin-right: 4px;"></i> Grup
          </span>
        </td>
        <td><span class="badge active">Active</span></td>
        <td><span class="badge" style="font-size:0.7rem">${esc(g.source)}</span></td>
        <td>
          <button class="btn btn-sm btn-outline" title="Kirim Pesan ke Grup" onclick="openDirectMessageModal(${jsArg(g.phone_number)})"><i class="fa-solid fa-paper-plane"></i></button>
          <button class="btn btn-sm btn-outline" title="Hapus Grup" style="color:var(--danger)" onclick="deleteGroup('${g.id}')"><i class="fa-solid fa-trash"></i></button>
        </td>
      </tr>
    `;
  }).join('');

  updateGroupsBulkBar();
}

function filterGroups() {
  clearTimeout(groupSearchTimeout);
  groupSearchTimeout = setTimeout(() => {
    groupOffset = 0; // Reset ke halaman pertama saat mencari grup
    renderGroups();
  }, 350);
}



async function syncWhatsApp() {
  const overlay = document.getElementById('sync-overlay');
  const msg = document.getElementById('sync-progress-msg');
  
  overlay.style.display = 'flex';
  msg.innerHTML = `
    Memulai permintaan sinkronisasi ke HP...<br>
    <small style="opacity: 0.7; font-size: 0.8rem; display: block; margin-top: 10px;">
      Jika proses ini memakan waktu lebih dari 1 menit, Anda bisa 
      <a href="#" onclick="document.getElementById('sync-overlay').style.display='none'; return false;" style="color: var(--primary); text-decoration: underline;">Tutup Paksa</a>
    </small>
  `;

  try {
    await wa_api.fetch('/sessions/sync-all-contacts', { method: 'POST' });
    
    // Safety timeout: auto-close after 60 seconds if no 'completed' event received
    setTimeout(() => {
      if (overlay.style.display === 'flex') {
        overlay.style.display = 'none';
        renderContacts();
      }
    }, 60000);
    
  } catch (err) {
    overlay.style.display = 'none';
    showToast("Gagal sinkronisasi WhatsApp: " + err.message, "error");
  }
}

// ─── CAMPAIGNS MANAGEMENT ───
let selectedCampaigns = new Set();

function updateCampaignsBulkBar() {
  const bar = document.getElementById('campaigns-bulk-bar');
  const countSpan = document.getElementById('campaigns-selected-count');
  if (!bar || !countSpan) return;
  if (selectedCampaigns.size > 0) {
    bar.style.display = 'flex';
    countSpan.innerText = `${selectedCampaigns.size} campaign terpilih`;
  } else {
    bar.style.display = 'none';
  }
}

function clearCampaignsSelection() {
  selectedCampaigns.clear();
  document.querySelectorAll('.campaign-checkbox').forEach(cb => cb.checked = false);
  updateCampaignsBulkBar();
}

function toggleCampaignSelection(id, checked) {
  if (checked) {
    selectedCampaigns.add(id);
  } else {
    selectedCampaigns.delete(id);
  }
  updateCampaignsBulkBar();
}

async function deleteSelectedCampaigns() {
  const ids = Array.from(selectedCampaigns);
  if (ids.length === 0) return;
  const confirmed = await showConfirm(`Hapus ${ids.length} campaign terpilih beserta data pengirimannya?`, 'Hapus Campaign Terpilih', 'danger');
  if (!confirmed) return;
  try {
    const res = await wa_api.campaigns.bulkDelete(ids);
    clearCampaignsSelection();
    renderCampaigns();
    showToast(res.message || `${ids.length} campaign berhasil dihapus`, "success");
  } catch (err) {
    showToast("Gagal menghapus campaign: " + err.message, "error");
  }
}

async function confirmDeleteAllCampaigns() {
  const confirmed = await showConfirm('Apakah Anda yakin ingin menghapus SELURUH broadcast campaign beserta semua riwayat pesan terkait? Tindakan ini tidak dapat dibatalkan.', 'Hapus Semua Campaign', 'danger');
  if (!confirmed) return;
  try {
    const res = await wa_api.campaigns.deleteAll();
    clearCampaignsSelection();
    renderCampaigns();
    showToast(res.message || "Semua campaign berhasil dihapus", "success");
  } catch (err) {
    showToast("Gagal menghapus semua campaign: " + err.message, "error");
  }
}

async function renderCampaigns() {
  const grid = document.getElementById('campaigns-grid');
  grid.innerHTML = `<div style="grid-column: 1/-1; text-align: center; padding: 40px;">
    <i class="fa-solid fa-circle-notch fa-spin fa-2x" style="color: var(--primary)"></i>
  </div>`;
  
  try {
    const res = await wa_api.campaigns.list();
    const campaigns = res.data;
    
    if (campaigns.length === 0) {
      clearCampaignsSelection();
      grid.innerHTML = `
        <div style="grid-column: 1/-1;">
          <div class="empty-state-card">
            <div class="empty-state-icon">
              <i class="fa-solid fa-bullhorn"></i>
            </div>
            <h3>Siap Kirim Pesan Massal?</h3>
            <p>Jangkau ribuan kontak sekaligus dengan fitur broadcast yang aman dan terukur. Buat kampanye pertama Anda sekarang.</p>
            <button class="btn btn-primary" onclick="openCampaignModal()">
              <i class="fa-solid fa-plus"></i> Buat Campaign Baru
            </button>
          </div>
        </div>
      `;
      return;
    }

    grid.innerHTML = campaigns.map((c) => {
      const progress = c.total_recipients > 0 ? Math.round((c.sent_count / c.total_recipients) * 100) : 0;
      const isChecked = selectedCampaigns.has(c.id) ? 'checked' : '';
      return `
        <div class="campaign-card" style="position: relative;">
          <input type="checkbox" class="campaign-checkbox card-select-checkbox" value="${c.id}" ${isChecked} onchange="toggleCampaignSelection('${c.id}', this.checked)" title="Pilih campaign">
          <div class="campaign-card-header" style="padding-left: 24px;">
            <div class="campaign-card-title">
              <h3>${esc(c.name)}</h3>
              <span class="badge ${esc(c.status)}">${esc(c.status)}</span>
            </div>
          </div>

          <div class="campaign-progress-container">
            <div style="display: flex; justify-content: space-between; margin-bottom: 5px; font-size: 0.85rem;">
              <span class="text-muted">Progress Pengiriman</span>
              <span style="font-weight: 600; color: var(--primary);">${progress}%</span>
            </div>
            <div class="campaign-progress-bar">
              <div class="campaign-progress-fill" style="width: ${progress}%"></div>
            </div>
          </div>

          <div class="campaign-stats-grid">
            <div class="campaign-stat-item">
              <div class="campaign-stat-label">Target</div>
              <div class="campaign-stat-value">${c.total_recipients}</div>
            </div>
            <div class="campaign-stat-item">
              <div class="campaign-stat-label">Sukses</div>
              <div class="campaign-stat-value" style="color: var(--primary)">${c.sent_count}</div>
            </div>
            <div class="campaign-stat-item">
              <div class="campaign-stat-label">Gagal</div>
              <div class="campaign-stat-value" style="color: var(--danger)">${c.failed_count || 0}</div>
            </div>
          </div>

          <div class="campaign-actions">
            ${['pending', 'draft', 'paused'].includes(c.status) 
              ? `<button class="btn btn-primary" style="flex: 1" onclick="startCampaign('${c.id}')">
                  <i class="fa-solid fa-play"></i> Mulai Broadcast
                </button>` 
              : `
                <div style="flex: 1; text-align: center; color: var(--text-muted); font-size: 0.8rem; padding: 10px; background: rgba(255,255,255,0.03); border-radius: 8px;">
                  <i class="fa-solid fa-info-circle"></i> Campaign ${c.status}
                </div>
              `}
            
            ${(c.failed_count > 0) 
              ? `<button class="btn btn-outline-warning" onclick="resendCampaignFailed('${c.id}')" title="Kirim Ulang Gagal">
                  <i class="fa-solid fa-rotate-right"></i>
                </button>` 
              : ''}
            
            <button class="btn btn-outline" style="color: var(--danger); border-color: rgba(239, 68, 68, 0.2);" onclick="deleteCampaign('${c.id}')" title="Hapus Campaign">
              <i class="fa-solid fa-trash"></i>
            </button>
          </div>
        </div>
    `}).join('');

    updateCampaignsBulkBar();
  } catch (err) {
    grid.innerHTML = `<div style="grid-column: 1/-1;">
      <div class="empty-state text-danger">
        <i class="fa-solid fa-triangle-exclamation" style="background: none; -webkit-text-fill-color: var(--danger); opacity: 0.5;"></i>
        <p>Gagal memuat campaign: ${esc(err.message)}</p>
      </div>
    </div>`;
  }
}

async function deleteCampaign(id) {
  const confirmed = await showConfirm('Apakah Anda yakin ingin menghapus campaign ini beserta semua riwayat pesannya? Tindakan ini tidak dapat dibatalkan.', 'Hapus Campaign', 'danger');
  if (!confirmed) return;
  try {
    await wa_api.campaigns.delete(id);
    selectedCampaigns.delete(id);
    updateCampaignsBulkBar();
    renderCampaigns();
    showToast("Campaign berhasil dihapus!", "success");
  } catch (err) {
    showToast("Gagal menghapus campaign: " + err.message, "error");
  }
}

async function startCampaign(id) {
  const confirmed = await showConfirm('Mulai kirim broadcast ini?', 'Konfirmasi Broadcast');
  if (!confirmed) return;
  try {
    await wa_api.campaigns.start(id);
    renderCampaigns();
    showToast("Campaign dimulai!");
  } catch (err) {
    showToast(err.message, "error");
  }
}

async function resendCampaignFailed(id) {
  const confirmed = await showConfirm('Kirim ulang pesan yang gagal di campaign ini?', 'Resend Failed');
  if (!confirmed) return;
  try {
    const res = await wa_api.campaigns.resendFailed(id);
    showToast(res.message);
    renderCampaigns();
  } catch (err) {
    showToast(err.message, "error");
  }
}

let allContacts = [];

function openCampaignModal() {
  wa_api.contacts.list().then(res => {
    allContacts = res.data.filter(c => !c.is_opted_out);
    openModal('modal-add-campaign');
  }).catch(err => {
    showToast("Gagal memuat kontak: " + err.message, "error");
  });
}

async function createCampaign(e) {
  e.preventDefault();
  const name = document.getElementById('campaign-name').value;
  const message = document.getElementById('campaign-message').value;
  const targetType = document.getElementById('campaign-target').value;
  const greetings = document.getElementById('campaign-greetings').value.split(',').map(s => s.trim());
  const closers = document.getElementById('campaign-closers').value.split(',').map(s => s.trim());

  if (!name || !message) return;

  const btn = e.target.querySelector('button');
  const originalText = btn.innerHTML;
  btn.innerHTML = 'Memproses...';
  btn.disabled = true;

  try {
    let recipients = [];
    if (targetType === 'all') {
      recipients = allContacts.map(c => ({ phone: c.phone_number, name: c.name || '' }));
    } else if (targetType === 'selected') {
      const selected = document.querySelectorAll('.contact-checkbox:checked');
      recipients = Array.from(selected).map(cb => ({ phone: cb.value, name: cb.getAttribute('data-name') }));
    } else if (targetType === 'tags') {
      const tagFilter = document.getElementById('campaign-tag-filter').value.toLowerCase();
      recipients = allContacts.filter(c => {
        const tags = Array.isArray(c.tags) ? c.tags : (typeof c.tags === 'string' ? JSON.parse(c.tags || '[]') : []);
        return tags.some(t => t.toLowerCase().includes(tagFilter));
      }).map(c => ({ phone: c.phone_number, name: c.name || '' }));
    } else {
      // Groups
      const res = await wa_api.contacts.listGroups();
      recipients = res.data.map(g => ({ phone: g.phone_number, name: g.name }));
    }

    if (recipients.length === 0) {
      throw new Error("Tidak ada target ditemukan (Pastikan Anda sudah mencentang kontak atau memasukkan tag yang benar).");
    }

    const payload = {
      name,
      template: message,
      recipients,
      variationPool: {
        greetings,
        closers
      }
    };

    const res = await wa_api.campaigns.create(payload);
    
    // Auto-start campaign (Fixed reference to campaignId)
    await wa_api.campaigns.start(res.data.campaignId);
    
    closeModal('modal-add-campaign');
    document.getElementById('campaign-name').value = '';
    document.getElementById('campaign-message').value = '';
    renderCampaigns();
    showToast(`Campaign "${name}" berhasil dibuat dengan ${recipients.length} target!`);
  } catch (err) {
    showToast("Gagal: " + err.message, "error");
  } finally {
    btn.innerHTML = originalText;
    btn.disabled = false;
  }
}

// ─── MODAL UTILS ───
function openModal(id) {
  document.getElementById(id).classList.add('active');
}

function closeModal(id) {
  document.getElementById(id).classList.remove('active');
  if (id === 'modal-qr') {
    if (qrEventSource) qrEventSource.close();
    if (qrPollInterval) clearInterval(qrPollInterval);
  }
}

// ─── LIVE CHAT (CS) ───
let activeChatPhone = null;
let chatEventSource = null;

function renderLiveChat() {
  const chatBadge = document.getElementById('chat-badge');
  if (chatBadge) chatBadge.style.display = 'none';

  wa_api.chats.list().then(res => {
    const list = document.getElementById('chat-sidebar-list');
    if (res.data.length === 0) {
      list.innerHTML = `<div style="padding: 20px; text-align: center; color: var(--text-muted)">Belum ada obrolan</div>`;
      return;
    }
    
    let html = '';
    res.data.forEach(c => {
      const isSelected = activeChatPhone === c.raw_jid ? 'active' : '';
      const icon = c.is_from_me ? '<i class="fa-solid fa-check-double" style="color: var(--primary)"></i>' : '';
      
      // Clean up display name to avoid duplicates like "6098.. (6098..)"
      const cleanPhone = c.display_phone ? c.display_phone.split('@')[0] : c.raw_jid.split('@')[0];
      const displayName = (c.contact_name && c.contact_name !== cleanPhone) ? c.contact_name : cleanPhone;
      
      html += `
        <div class="chat-sidebar-item ${isSelected}" data-jid="${esc(c.raw_jid)}" onclick="openChatHistory(${jsArg(c.raw_jid)}, ${jsArg(c.contact_name || '')}, ${jsArg(c.display_phone || '')})">
          <div class="phone">${esc(displayName)}</div>
          <div class="preview">${icon} ${esc(c.message_text)}</div>
        </div>
      `;
    });
    list.innerHTML = html;
  }).catch(err => {
    console.error("Gagal load chat list", err);
  });
}

function openChatHistory(phone, nameStr, displayPhone) {
  activeChatPhone = phone;
  document.getElementById('empty-chat-area').style.display = 'none';
  document.getElementById('chat-area').style.display = 'flex';
  
  const cleanPhone = (displayPhone || phone).split('@')[0];
  const displayName = (nameStr && nameStr !== cleanPhone) ? nameStr : cleanPhone;
  document.getElementById('active-chat-phone').innerText = displayName;
  
  // Highlight active chat in sidebar
  const items = document.querySelectorAll('.chat-sidebar-item');
  items.forEach(item => {
    item.classList.remove('active');
    if (item.dataset.jid === phone) {
      item.classList.add('active');
    }
  });

  // Mark as read in backend
  wa_api.fetch(`/chats/${encodeURIComponent(phone)}/read`, { method: 'POST' }).catch(() => {});
  
  const history = document.getElementById('chat-history');
  history.innerHTML = '<div style="padding: 20px; text-align: center; color: var(--text-muted)">Memuat riwayat...</div>';

  wa_api.chats.getHistory(phone).then(res => {
    const messages = res.data;
    if (messages.length === 0) {
      history.innerHTML = '<div style="padding: 20px; text-align: center; color: var(--text-muted)">Belum ada riwayat pesan</div>';
      return;
    }

    let html = '';
    messages.forEach(msg => {
      const type = msg.is_from_me ? 'outgoing' : 'incoming';
      const time = new Date(msg.created_at).toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'});
      html += `
        <div class="chat-bubble ${type}" title="Klik kanan untuk hapus" oncontextmenu="deleteMessage(${jsArg(msg.id)}); return false;">
          ${esc(msg.message_text)}
          <div style="display: flex; justify-content: space-between; align-items: center; margin-top: 5px;">
            <span class="chat-time">${time}</span>
            <i class="fa-solid fa-trash-can" style="font-size: 0.7rem; opacity: 0; cursor: pointer;" onclick="deleteMessage(${jsArg(msg.id)})"></i>
          </div>
        </div>
      `;
    });
    history.innerHTML = html;
    history.scrollTop = history.scrollHeight;
  }).catch(err => {
    console.error("Gagal load history", err);
    history.innerHTML = '<div style="padding: 20px; text-align: center; color: var(--danger)">Gagal memuat riwayat</div>';
  });
}

async function deleteMessage(messageId) {
  if (!confirm('Hapus pesan ini dari dashboard?')) return;
  try {
    await wa_api.fetch(`/chats/message/${messageId}`, { method: 'DELETE' });
    openChatHistory(activeChatPhone); // Refresh history
  } catch (err) {
    alert("Gagal hapus pesan: " + err.message);
  }
}

async function clearChatHistory() {
  if (!activeChatPhone) return;
  if (!confirm(`Hapus seluruh riwayat chat dengan ${activeChatPhone}?`)) return;
  
  try {
    await wa_api.fetch(`/chats/history/${activeChatPhone}`, { method: 'DELETE' });
    renderLiveChat(); // Refresh sidebar
    document.getElementById('chat-history').innerHTML = '<div style="padding: 20px; text-align: center; color: var(--text-muted)">Riwayat telah dihapus</div>';
  } catch (err) {
    alert("Gagal hapus riwayat: " + err.message);
  }
}

async function sendChatReply(e) {
  e.preventDefault();
  if (!activeChatPhone) return;

  const input = document.getElementById('chat-reply-input');
  const message = input.value;
  if (!message) return;

  const btn = document.getElementById('btn-send-reply');
  btn.disabled = true;

  try {
    await wa_api.chats.sendReply(activeChatPhone, message);
    input.value = '';
  } catch (err) {
    alert("Gagal kirim pesan: " + err.message);
  } finally {
    btn.disabled = false;
  }
}

function initChatStream() {
  if (chatEventSource) chatEventSource.close();
  const streamToken = getAuthToken();
  chatEventSource = new EventSource(`/api/chats/stream/events${streamToken ? `?token=${encodeURIComponent(streamToken)}` : ''}`);
  
  chatEventSource.onmessage = (e) => {
    const data = JSON.parse(e.data);
    
    // Handle sync progress globally
    if (data.type === 'sync_progress') {
      const overlay = document.getElementById('sync-overlay');
      const msg = document.getElementById('sync-progress-msg');
      
      if (data.status === 'completed') {
        setTimeout(() => {
          if (overlay) overlay.style.display = 'none';
          renderContacts();
          renderGroups();
          renderSessions();
        }, 1500);
      }
      return;
    }

    // Handle message status updates (Checks)
    if (data.type === 'message_ack') {
      if (activeView === 'dashboard') renderDashboard();
      if (activeView === 'logs') renderMessageLogs();
      return;
    }

    // Handle QR Updates: only for the session whose QR modal is open
    // (with several sessions pairing at once, another session's QR must never replace it)
    if (data.type === 'qr') {
      if (!currentQrSessionId || data.session_id !== currentQrSessionId) return;
      if (typeof data.qr !== 'string' || !data.qr.startsWith('data:image/')) return;
      if (data.qr === lastRenderedQr) return;
      lastRenderedQr = data.qr;
      const qrContainer = document.getElementById('qr-image-container');
      const qrStatus = document.getElementById('qr-status');
      if (qrContainer) {
        qrContainer.innerHTML = `<img src="${esc(data.qr)}" alt="QR Code" style="max-width:100%; height:auto; border-radius:10px; border:1px solid #ddd;">`;
        if (qrStatus) qrStatus.innerText = 'Silakan scan QR Code dengan WhatsApp Anda';
      }
      return;
    }

    // Handle session status changes
    if (data.type === 'status') {
      if (activeView === 'sessions') renderSessions();
      if (data.status === 'active') {
        showToast(`Perangkat Berhasil Terhubung!`, 'success');
        // Close the QR modal only when it belongs to the session that just connected
        if (currentQrSessionId && data.session_id === currentQrSessionId) {
          cleanupQrModal();
          closeModal('modal-qr');
        }
      }
      return;
    }

    if (data.type !== 'message') return;

    // Notification badge for messages
    const isDashboard = activeView === 'dashboard';
    const chatTab = document.querySelector('.nav-link[data-view="live-chat"]');
    
    if (isDashboard) {
      renderDashboard(); // Auto refresh dash if on dashboard
    }
    
    if (!chatTab) return; // Exit if Live Chat is hidden
    
    const isLiveChatOn = document.getElementById('live-chat-toggle')?.checked ?? true;
    
    if (activeView !== 'live-chat' && isLiveChatOn) {
      const badge = document.getElementById('chat-badge');
      if (badge) badge.style.display = 'inline-block';
    } else if (activeView === 'live-chat') {
      renderLiveChat(); // update sidebar
    }

    // Append bubble if viewing this chat
    // Compare canonical JIDs (older rows may be stored as @s.whatsapp.net)
    const sameChat = (a, b) => String(a || '').replace('@s.whatsapp.net', '@c.us') === String(b || '').replace('@s.whatsapp.net', '@c.us');
    if (activeChatPhone && sameChat(activeChatPhone, data.phone_number)) {
      const history = document.getElementById('chat-history');
      const type = data.is_from_me ? 'outgoing' : 'incoming';
      const time = new Date(data.created_at).toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'});
      history.insertAdjacentHTML('beforeend', `
        <div class="chat-bubble ${type}">
          ${esc(data.message_text)}
          <span class="chat-time">${time}</span>
        </div>
      `);
      history.scrollTop = history.scrollHeight;
    }
  };
}

async function openDirectMessageModal(prefillPhone = '') {
  try {
    const res = await wa_api.sessions.list();
    const activeSessions = res.data.filter(s => s.status === 'active');
    const select = document.getElementById('dm-session-id');
    
    if (activeSessions.length === 0) {
      showToast("Tidak ada perangkat WhatsApp yang aktif. Hubungkan nomor terlebih dahulu.", "error");
      return;
    }

    select.innerHTML = '<option value="auto">Otomatis (Rotasi Perangkat)</option>' + activeSessions.map(s => `
      <option value="${esc(s.id)}">${esc(s.name)} (${esc(s.phone_number || 'Tanpa Nomor')})</option>
    `).join('');
    
    // Prefill phone if provided
    const phoneInput = document.getElementById('dm-target-phone');
    if (phoneInput) {
      phoneInput.value = prefillPhone ? prefillPhone.split('@')[0] : '';
    }

    openModal('modal-direct-message');
  } catch (err) {
    showToast("Gagal memuat daftar perangkat: " + err.message, "error");
  }
}

async function sendDirectMessage(e) {
  e.preventDefault();
  const sessionId = document.getElementById('dm-session-id').value;
  const phone = document.getElementById('dm-target-phone').value;
  const mode = document.getElementById('dm-mode')?.value || 'safe';
  const message = document.getElementById('dm-message').value;
  
  const btn = e.target.querySelector('button');
  const originalText = btn.innerHTML;
  btn.innerHTML = 'Mengirim...';
  btn.disabled = true;

  try {
    if (!phone || !phone.trim()) {
      throw new Error("Nomor tujuan tidak boleh kosong");
    }

    const res = await wa_api.fetch('/chats/send-message', {
      method: 'POST',
      body: JSON.stringify({ 
        phone, 
        message, 
        sessionId: sessionId || 'auto',
        mode
      })
    });
    
    closeModal('modal-direct-message');
    if (res.status === 'queued') {
      showToast(res.message || "Pesan dimasukkan ke antrean pengiriman!", "success");
    } else {
      showToast(res.message || "Pesan berhasil diproses!", "success");
    }

    if (document.getElementById('view-logs')?.classList.contains('active')) {
      renderMessageLogs();
    }
    if (document.getElementById('view-dashboard')?.classList.contains('active')) {
      renderDashboard();
    }
  } catch (err) {
    showToast("Gagal mengirim pesan: " + err.message, "error");
  } finally {
    btn.innerHTML = originalText;
    btn.disabled = false;
  }
}
let selectedUsers = new Set();
let cachedUsers = [];

function updateUsersBulkBar() {
  const bar = document.getElementById('users-bulk-bar');
  const countSpan = document.getElementById('users-selected-count');
  const selectAll = document.getElementById('select-all-users');
  if (!bar || !countSpan) return;
  if (selectedUsers.size > 0) {
    bar.style.display = 'flex';
    countSpan.innerText = `${selectedUsers.size} user terpilih`;
  } else {
    bar.style.display = 'none';
  }
  if (selectAll && cachedUsers.length > 0) {
    selectAll.checked = cachedUsers.every(u => selectedUsers.has(u.id));
  }
}

function clearUsersSelection() {
  selectedUsers.clear();
  document.querySelectorAll('.user-checkbox').forEach(cb => cb.checked = false);
  const selectAll = document.getElementById('select-all-users');
  if (selectAll) selectAll.checked = false;
  updateUsersBulkBar();
}

function toggleUserSelection(id, checked) {
  if (checked) {
    selectedUsers.add(id);
  } else {
    selectedUsers.delete(id);
  }
  updateUsersBulkBar();
}

function toggleSelectAllUsers(source) {
  cachedUsers.forEach(u => {
    if (source.checked) {
      selectedUsers.add(u.id);
    } else {
      selectedUsers.delete(u.id);
    }
  });
  document.querySelectorAll('.user-checkbox').forEach(cb => cb.checked = source.checked);
  updateUsersBulkBar();
}

async function deleteSelectedUsers() {
  const ids = Array.from(selectedUsers);
  if (ids.length === 0) return;
  const confirmed = await showConfirm(`Hapus ${ids.length} user terpilih? Sesi login mereka akan terputus.`, 'Hapus User Terpilih', 'danger');
  if (!confirmed) return;
  try {
    const res = await wa_api.users.bulkDelete(ids);
    clearUsersSelection();
    renderUsers();
    showToast(res.message || `${ids.length} user berhasil dihapus`, "success");
  } catch (err) {
    showToast("Gagal menghapus user: " + err.message, "error");
  }
}

async function confirmDeleteAllUsers() {
  const confirmed = await showConfirm('Apakah Anda yakin ingin menghapus SEMUA user tambahan (selain akun admin & akun Anda sendiri)?', 'Hapus Semua User', 'danger');
  if (!confirmed) return;
  try {
    const res = await wa_api.users.deleteAll();
    clearUsersSelection();
    renderUsers();
    showToast(res.message || "Semua user berhasil dihapus", "success");
  } catch (err) {
    showToast("Gagal menghapus semua user: " + err.message, "error");
  }
}

async function renderUsers() {
  const tbody = document.getElementById('users-tbody');
  if (!tbody) return;
  tbody.innerHTML = '<tr><td colspan="6" class="text-center">Memuat user...</td></tr>';

  try {
    const res = await wa_api.fetch('/users');
    cachedUsers = res.data || [];
    const users = cachedUsers;

    if (users.length === 0) {
      tbody.innerHTML = '<tr><td colspan="6" class="text-center">Belum ada user tambahan</td></tr>';
      updateUsersBulkBar();
      return;
    }

    tbody.innerHTML = users.map((user, index) => {
      const isChecked = selectedUsers.has(user.id) ? 'checked' : '';
      return `
        <tr>
          <td>${index + 1}</td>
          <td><input type="checkbox" class="user-checkbox" value="${user.id}" ${isChecked} onchange="toggleUserSelection('${user.id}', this.checked)"></td>
          <td><strong>${esc(user.username)}</strong></td>
          <td><span class="status-badge ${user.role === 'admin' ? 'sent' : 'received'}">${esc(user.role.toUpperCase())}</span></td>
          <td>${new Date(user.created_at).toLocaleString()}</td>
          <td>
            <div style="display: flex; gap: 8px;">
              <button class="btn btn-sm btn-primary" onclick="openEditUserModal(${jsArg(user.id)}, ${jsArg(user.username)}, ${jsArg(user.role)})">
                <i class="fa-solid fa-pen-to-square"></i>
              </button>
              <button class="btn btn-sm btn-danger" onclick="deleteUser('${user.id}')">
                <i class="fa-solid fa-trash"></i>
              </button>
            </div>
          </td>
        </tr>
      `;
    }).join('');

    updateUsersBulkBar();
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="6" class="text-center text-danger">Gagal memuat: ${esc(err.message)}</td></tr>`;
  }
}

async function createUser(e) {
  e.preventDefault();
  const username = document.getElementById('user-username').value;
  const password = document.getElementById('user-password').value;
  const role = document.getElementById('user-role').value;

  try {
    await wa_api.fetch('/users', {
      method: 'POST',
      body: JSON.stringify({ username, password, role })
    });

    showToast("User berhasil dibuat!", "success");
    closeModal('modal-add-user');
    renderUsers();
    
    // Clear inputs
    document.getElementById('user-username').value = '';
    document.getElementById('user-password').value = '';
  } catch (err) {
    showToast("Gagal membuat user: " + err.message, "error");
  }
}

async function deleteUser(id) {
  const confirmed = await showConfirm("Apakah Anda yakin ingin menghapus user ini? Sesi login mereka juga akan terputus.", "Hapus User", "danger");
  if (!confirmed) return;

  try {
    await wa_api.fetch(`/users/${id}`, { method: 'DELETE' });
    selectedUsers.delete(id);
    updateUsersBulkBar();
    showToast("User berhasil dihapus!", "success");
    renderUsers();
  } catch (err) {
    showToast("Gagal menghapus user: " + err.message, "error");
  }
}

function openEditUserModal(id, username, role) {
  document.getElementById('edit-user-id').value = id;
  document.getElementById('edit-user-username').value = username;
  document.getElementById('edit-user-role').value = role;
  document.getElementById('edit-user-password').value = ''; // Reset password field
  openModal('modal-edit-user');
}

async function updateUser(e) {
  e.preventDefault();
  const id = document.getElementById('edit-user-id').value;
  const username = document.getElementById('edit-user-username').value;
  const password = document.getElementById('edit-user-password').value;
  const role = document.getElementById('edit-user-role').value;

  const data = { username, role };
  if (password) data.password = password;

  try {
    await wa_api.fetch(`/users/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data)
    });

    showToast("User berhasil diupdate!", "success");
    closeModal('modal-edit-user');
    renderUsers();
  } catch (err) {
    showToast("Gagal mengupdate user: " + err.message, "error");
  }
}

let PASSWORD_CHANGE_REQUIRED = false;

/**
 * The account still uses the default password: the server blocks every API call until it is
 * changed, so lock the dashboard on the profile page.
 */
function forcePasswordChange() {
  const first = !PASSWORD_CHANGE_REQUIRED;
  PASSWORD_CHANGE_REQUIRED = true;

  document.querySelectorAll('.nav-link').forEach((l) => {
    const isProfile = l.getAttribute('data-view') === 'profile';
    l.style.display = isProfile ? 'block' : 'none';
    l.classList.toggle('active', isProfile);
  });
  const pw = document.getElementById('my-password');
  if (pw) {
    pw.required = true;
    pw.minLength = 8;
    pw.placeholder = 'Password baru (minimal 8 karakter)';
  }
  if (activeView !== 'profile') loadView('profile');
  if (first) {
    showToast('Demi keamanan, ganti password bawaan sebelum menggunakan dashboard.', 'error', 'Wajib Ganti Password');
  }
}

async function renderMyProfile() {
  try {
    const token = getAuthToken();
    const res = await fetch('/api/auth/me', { headers: token ? { 'X-Auth-Token': token } : {} }).then(r => r.json());
    if (res.success) {
      document.getElementById('my-username').value = res.user.username;
    }
  } catch (e) {
    console.error("Gagal memuat profil:", e);
  }
}

async function updateMyProfile(e) {
  e.preventDefault();
  const username = document.getElementById('my-username').value;
  const password = document.getElementById('my-password').value;

  const data = { username };
  if (password) data.password = password;

  try {
    const token = getAuthToken();
    const res = await fetch('/api/auth/profile', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...(token ? { 'X-Auth-Token': token } : {}) },
      body: JSON.stringify(data)
    }).then(r => r.json());

    if (res.success) {
      showToast("Profil berhasil diperbarui!", "success");
      document.getElementById('my-password').value = '';
      if (PASSWORD_CHANGE_REQUIRED && password) {
        PASSWORD_CHANGE_REQUIRED = false;
        setTimeout(() => window.location.reload(), 800);
      }
    } else {
      showToast("Gagal update profil: " + res.message, "error");
    }
  } catch (err) {
    showToast("Gagal update profil: " + err.message, "error");
  }
}

async function toggleSession(id, enabled) {
  try {
    await wa_api.fetch(`/sessions/${id}/toggle`, {
      method: 'POST',
      body: JSON.stringify({ enabled })
    });
    showToast(`Sesi ${enabled ? 'diaktifkan' : 'dimatikan'}`, "success");
    renderSessions();
  } catch (err) {
    showToast("Gagal mengubah status sesi: " + err.message, "error");
    renderSessions();
  }
}


