/* Safira QR Share Receiver & Sender Module */
import { ensureDocHydrated, syncVaultToCloud } from './cloud';
import { INLINE_DATAURL_MAX_BYTES, MAX_KV_FILE_BYTES } from './icons';
import { getActiveUserKey, runtime, setBodyModalLock, showToast, state as vaultState, userKey } from './state';
import { dbPutDoc, getDocMediaUrl, saveDocs } from './storage';
import { getActiveDoc, render } from './vault-ui';

export function initQrShareModule(): void {
  // Exported handlers are attached in main.ts and returned below
}

  const LS_QR_SERVER = 'safira_qr_server_url_v1';
  const LS_QR_SESSION_ID = 'safira_qr_session_id_v1';

  let sessionId = null;
  let ws = null;
  let pc = null;
  let incomingDc: RTCDataChannel | null = null;
  let iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
  let incomingFiles = new Map(); // fileId -> { meta, chunks, receivedBytes, blob, blobUrl, row }
  let activeFileId = null;
  let wakeLock = null;
  let keepAliveCtx = null;
  let isTransferring = false;
  let pingTimer = null;
  let reconnectTimer = null;
  let modalOpen = false;
  let sessionExpired = false;
  let qrMode = 'receive'; // 'receive' | 'send'
  let lastSessionDirection = null;
  let outgoingDoc = null;
  let outgoingBlob = null;
  let outgoingDc: RTCDataChannel | null = null;
  let outgoingRelayMode = false;
  let outgoingFallbackTimer = null;
  let outgoingCancelRequested = false;
  let outgoingRelayXhr: XMLHttpRequest | null = null;
  let outgoingCancelWaiter: (() => void) | null = null;
  let outgoingFileId: string | null = null;

  function isP2pActive() {
    return Boolean(
      (incomingDc && incomingDc.readyState === 'open') ||
        (outgoingDc && outgoingDc.readyState === 'open') ||
        (pc &&
          (pc.connectionState === 'connected' ||
            pc.iceConnectionState === 'connected' ||
            pc.iceConnectionState === 'completed'))
    );
  }

  function getOrCreateSessionId(forceNew = false) {
    if (!forceNew) {
      const saved = (localStorage.getItem(LS_QR_SESSION_ID) || '').trim();
      if (saved.length >= 10 && /^[A-Za-z0-9_-]+$/.test(saved)) {
        return saved;
      }
    }
    const next = generateSessionId(14);
    try {
      localStorage.setItem(LS_QR_SESSION_ID, next);
    } catch {}
    return next;
  }

  function getDefaultServerUrl() {
    const saved = localStorage.getItem(LS_QR_SERVER);
    if (saved) return saved.replace(/\/+$/, '');
    if (
      window.location.protocol.startsWith('http') &&
      (window.location.port === '3001' || window.location.hostname.endsWith('.onrender.com'))
    ) {
      return window.location.origin;
    }
    return 'https://safira-1.onrender.com';
  }

  function generateSessionId(len = 14) {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
    const bytes = new Uint8Array(len);
    crypto.getRandomValues(bytes);
    let out = '';
    for (let i = 0; i < len; i++) {
      out += chars[bytes[i] % chars.length];
    }
    return out;
  }

  function detectDeviceName() {
    const ua = navigator.userAgent || '';
    if (/iPhone/i.test(ua)) return 'Safira iPhone';
    if (/iPad/i.test(ua)) return 'Safira iPad';
    if (/Android/i.test(ua)) return 'Safira Android';
    if (/Windows/i.test(ua)) return 'Safira Desktop (Windows)';
    if (/Mac/i.test(ua)) return 'Safira Desktop (Mac)';
    return 'Safira Browser';
  }

  function formatBytes(bytes) {
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
    return (bytes / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
  }

  function startBackgroundKeepAlive() {
    try {
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
      if (!AudioCtx || keepAliveCtx) return;
      keepAliveCtx = new AudioCtx();
      const osc = keepAliveCtx.createOscillator();
      const gain = keepAliveCtx.createGain();
      gain.gain.value = 0.0001;
      osc.connect(gain);
      gain.connect(keepAliveCtx.destination);
      osc.start();
    } catch {}
  }

  function stopBackgroundKeepAlive() {
    if (keepAliveCtx) {
      try { keepAliveCtx.close(); } catch {}
      keepAliveCtx = null;
    }
  }

  async function acquireWakeLock() {
    const w = document.getElementById('qr-wake-warn');
    if (w) w.classList.add('show');
    startBackgroundKeepAlive();
    if ('wakeLock' in navigator) {
      try {
        wakeLock = await navigator.wakeLock.request('screen');
      } catch {}
    }
  }

  async function releaseWakeLock() {
    const w = document.getElementById('qr-wake-warn');
    if (w) w.classList.remove('show');
    stopBackgroundKeepAlive();
    if (wakeLock) {
      try { await wakeLock.release(); } catch {}
      wakeLock = null;
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && isTransferring) {
      acquireWakeLock();
    }
  });

  function ensureModalMounted() {
    if (document.getElementById('qr-share-overlay')) return;
    const html = `
      <div class="overlay" id="qr-share-overlay" onclick="if(event.target===this) window.closeQrShareModal()">
        <div class="modal qr-modal">
          <div class="modal-head qr-ws-head">
            <div class="qr-ws-brand">
              <svg width="28" height="28" viewBox="0 0 128 128" fill="none" aria-hidden="true">
                <rect width="128" height="128" rx="28" fill="#1D2F8F"/>
                <path d="M102 22H41.5L17 46.5L41.5 71H64V57H47.5L37 46.5L47.5 36H102V22Z" fill="#F3EFE4"/>
                <path d="M26 106H86.5L111 81.5L86.5 57H64V71H80.5L91 81.5L80.5 92H26V106Z" fill="#8EA6FF"/>
              </svg>
              <h2 id="qr-modal-title">Receive files via QR</h2>
            </div>
            <div class="qr-ws-head-actions">
              <div class="qr-server-pill warn" id="qr-server-pill">
                <span class="qr-pill-dot" id="qr-server-pill-dot"></span>
                <span id="qr-server-pill-text">Connecting...</span>
              </div>
              <span class="qr-relay-badge" id="qr-relay-badge">Relay mode</span>
              <button type="button" class="qr-head-icon-btn" id="qr-settings-btn" onclick="window.toggleQrServerSettings()" title="Signaling server settings" aria-label="Server settings">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
                  <circle cx="12" cy="12" r="3"/>
                  <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>
                </svg>
              </button>
              <button type="button" class="qr-head-icon-btn" onclick="window.closeQrShareModal()" aria-label="Close">✕</button>
            </div>
          </div>

          <div class="qr-server-drawer" id="qr-server-drawer">
            <label for="qr-server-url" class="qr-server-drawer-label">Signaling Server</label>
            <input type="text" id="qr-server-url" placeholder="Signaling server URL (e.g. https://safira-1.onrender.com)" />
            <button type="button" class="btn btn-primary qr-server-connect-btn" onclick="window.applyQrServerUrl()">Connect</button>
          </div>

          <div class="modal-body qr-ws-body">
            <div class="qr-ws-left">
              <div class="qr-scan-card" id="qr-box-wrap">
                <div class="qr-scan-caption" id="qr-scan-caption">Scan with phone camera</div>
                <div class="qr-svg-frame" id="qr-svg-frame">
                  <span style="color:#64748B; font-size:12px;">Loading QR...</span>
                </div>
                <div class="qr-scan-status">
                  <span class="qr-dot" id="qr-status-dot"></span>
                  <span id="qr-status-text">Initializing session...</span>
                </div>
                <div class="qr-link-row">
                  <div class="qr-link-text" id="qr-share-url">—</div>
                  <button type="button" class="qr-copy-btn" onclick="window.copyQrShareUrl()">
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                      <rect x="9" y="9" width="13" height="13" rx="2" ry="2"/>
                      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>
                    </svg>
                    <span>Copy</span>
                  </button>
                </div>
                <button type="button" class="qr-refresh-btn" onclick="window.refreshQrSession()">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <polyline points="23 4 23 10 17 10"/>
                    <polyline points="1 20 1 14 7 14"/>
                    <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/>
                  </svg>
                  <span>Refresh QR</span>
                </button>
              </div>
            </div>

            <div class="qr-ws-right">
              <div class="qr-queue-head">
                <div class="qr-queue-title" id="qr-queue-title">Incoming Files <span id="qr-files-count">(0)</span></div>
                <button type="button" class="btn btn-primary qr-save-all-btn" id="qr-save-all-btn" style="display:none;" onclick="window.saveAllQrFiles()">Save All</button>
              </div>

              <div class="qr-wake-warn" id="qr-wake-warn">
                Transfer in progress — do not lock your screen or leave this tab.
              </div>

              <div class="qr-accept-banner" id="qr-accept-banner">
                <div class="qr-accept-title" id="qr-accept-prompt">Accept files from Unknown Device?</div>
                <div class="qr-accept-actions">
                  <button type="button" class="btn btn-primary" id="qr-accept-btn" onclick="window.acceptQrSender()">Accept</button>
                  <button type="button" class="btn btn-danger-text" onclick="window.declineQrSender()">Decline</button>
                </div>
              </div>

              <div class="qr-queue-empty" id="qr-queue-empty">
                <div class="qr-queue-empty-icon">
                  <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
                    <polyline points="7 10 12 15 17 10"/>
                    <line x1="12" y1="15" x2="12" y2="3"/>
                  </svg>
                </div>
                <div class="qr-queue-empty-title">Waiting for incoming files</div>
                <div class="qr-queue-empty-sub">Scan the QR code with any phone camera to send photos, videos, or documents — no app install needed.</div>
              </div>

              <div id="qr-files-section" class="qr-files-section">
                <div class="qr-files-list" id="qr-files-list"></div>
              </div>
            </div>
          </div>
        </div>
      </div>
    `;
    document.body.insertAdjacentHTML('beforeend', html);
    const serverInput = document.getElementById('qr-server-url') as HTMLInputElement | null;
    if (serverInput) {
      serverInput.value = getDefaultServerUrl();
      serverInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          applyQrServerUrl();
        }
      });
    }
    updateIncomingHeader();
  }

  function setServerPill(text, tone) {
    const pill = document.getElementById('qr-server-pill');
    const txt = document.getElementById('qr-server-pill-text');
    if (txt) txt.textContent = text;
    if (pill) {
      pill.className = 'qr-server-pill' + (tone ? ' ' + tone : '');
    }
  }

  function updateIncomingHeader() {
    const countEl = document.getElementById('qr-files-count');
    const emptyEl = document.getElementById('qr-queue-empty');
    const saveAllBtn = document.getElementById('qr-save-all-btn');
    if (qrMode === 'send') {
      if (countEl) countEl.textContent = outgoingDoc ? '(1)' : '(0)';
      if (emptyEl) emptyEl.style.display = 'none';
      if (saveAllBtn) saveAllBtn.style.display = 'none';
      return;
    }
    const total = incomingFiles.size;
    const readyCount = Array.from(incomingFiles.values()).filter((e) => e.blobUrl).length;
    if (countEl) countEl.textContent = `(${total})`;
    if (emptyEl) emptyEl.style.display = total === 0 ? 'flex' : 'none';
    if (saveAllBtn) saveAllBtn.style.display = readyCount >= 1 ? 'inline-flex' : 'none';
  }

  function setStatus(text, tone) {
    const txt = document.getElementById('qr-status-text');
    const dot = document.getElementById('qr-status-dot');
    if (txt) txt.textContent = text;
    if (dot) dot.className = 'qr-dot' + (tone ? ' ' + tone : '');
  }

  function setRelayBadge(show) {
    const b = document.getElementById('qr-relay-badge');
    if (b) b.classList.toggle('show', Boolean(show));
  }

  function stopHeartbeat() {
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function cleanupConnections() {
    isTransferring = false;
    outgoingRelayMode = false;
    if (outgoingFallbackTimer) {
      clearTimeout(outgoingFallbackTimer);
      outgoingFallbackTimer = null;
    }
    if (incomingDc) {
      try { incomingDc.close(); } catch {}
      incomingDc = null;
    }
    if (outgoingDc) {
      try { outgoingDc.close(); } catch {}
      outgoingDc = null;
    }
    stopHeartbeat();
    releaseWakeLock();
    if (pc) {
      try { pc.close(); } catch {}
      pc = null;
    }
    if (ws) {
      try { ws.onclose = null; ws.onerror = null; ws.close(); } catch {}
      ws = null;
    }
  }

  function connectReceiverWs(baseUrl, attempt = 0) {
    stopHeartbeat();
    if (!modalOpen || sessionExpired) return;
    if (ws) {
      try { ws.onclose = null; ws.onerror = null; ws.close(); } catch {}
      ws = null;
    }

    const wsUrl = baseUrl.replace(/^http/i, 'ws') + '/ws';
    try {
      ws = new WebSocket(wsUrl);
    } catch {
      setServerPill('Disconnected', 'bad');
      setStatus('Invalid server URL', 'bad');
      return;
    }

    ws.onopen = () => {
      ws.send(JSON.stringify({
        type: 'create-session',
        sessionId,
        direction: qrMode,
        deviceName: detectDeviceName(),
      }));
      pingTimer = setInterval(() => {
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'ping' }));
        }
      }, 20000);
    };

    ws.onmessage = async (event) => {
      const msg = JSON.parse(event.data);
      if (msg.type === 'pong') return;

      if (msg.type === 'session-created') {
        setServerPill('Server Connected', 'ok');
        if (!pc || pc.connectionState !== 'connected') {
          setStatus(qrMode === 'send' ? 'Waiting for phone to scan...' : 'Waiting for scan...', '');
        }
        return;
      }

      if (msg.type === 'sender-joined') {
        setStatus(`Connected: ${msg.deviceName}`, '');
        const prompt = document.getElementById('qr-accept-prompt');
        const acceptBtn = document.getElementById('qr-accept-btn');
        if (qrMode === 'send' && outgoingDoc) {
          if (prompt) prompt.textContent = `Send "${outgoingDoc.fileName || outgoingDoc.name}" to ${msg.deviceName}?`;
          if (acceptBtn) acceptBtn.textContent = 'Accept & Send';
        } else {
          if (prompt) prompt.textContent = `Accept files from ${msg.deviceName}?`;
          if (acceptBtn) acceptBtn.textContent = 'Accept';
        }
        const b = document.getElementById('qr-accept-banner');
        if (b) b.classList.add('show');
        return;
      }

      if (msg.type === 'relay-mode') {
        for (const [fid, entry] of Array.from(incomingFiles.entries())) {
          if (!entry.blob) {
            if (entry.row && entry.row.parentNode) entry.row.remove();
            incomingFiles.delete(fid);
          }
        }
        updateIncomingHeader();
        setRelayBadge(true);
        setServerPill('Server Connected', 'ok');
        setStatus('Connected (Relay mode)', 'ok');
        return;
      }

      if (msg.type === 'relay-file-ready') {
        await receiveRelayFile(baseUrl, msg);
        return;
      }

      if (msg.type === 'session-expired') {
        sessionExpired = true;
        stopHeartbeat();
        setServerPill('Session Expired', 'bad');
        setStatus('Session expired — tap Refresh QR', 'bad');
        isTransferring = false;
        releaseWakeLock();
        return;
      }

      if (msg.type === 'offer') {
        await handleOffer(msg.offer);
        return;
      }

      if (msg.type === 'answer' && pc && qrMode === 'send') {
        await pc.setRemoteDescription(new RTCSessionDescription(msg.answer));
        return;
      }

      if (msg.type === 'ice-candidate' && pc && msg.candidate) {
        try { await pc.addIceCandidate(new RTCIceCandidate(msg.candidate)); } catch {}
        return;
      }

      if (msg.type === 'file-cancel') {
        handleIncomingCancel(msg.fileId);
        return;
      }

      if (msg.type === 'sender-reconnected') {
        if (!isTransferring) {
          setStatus(isP2pActive() ? 'Connected (Direct P2P)' : 'Connected (Relay mode)', 'ok');
        }
        return;
      }

      if (msg.type === 'sender-left') {
        if (isP2pActive() || isTransferring) {
          return;
        }
        setStatus('Sender disconnected. Ready for next scan.', '');
        isTransferring = false;
        releaseWakeLock();
        const b = document.getElementById('qr-accept-banner');
        if (b) b.classList.remove('show');
      }
    };

    ws.onclose = () => {
      stopHeartbeat();
      if (!modalOpen || sessionExpired) return;
      if (attempt < 6) {
        const delay = Math.min(5000, 1200 * (attempt + 1));
        setServerPill('Reconnecting...', 'warn');
        setStatus(`Reconnecting to server (${attempt + 1}/6)...`, '');
        reconnectTimer = setTimeout(() => connectReceiverWs(baseUrl, attempt + 1), delay);
      } else {
        setServerPill('Disconnected', 'bad');
        setStatus('Connection lost — tap Refresh QR', 'bad');
      }
    };

    ws.onerror = () => {};
  }

  async function startSession(forceNew = false) {
    const existingFrameImg = document.querySelector('#qr-svg-frame img');
    if (
      !forceNew &&
      qrMode === 'receive' &&
      lastSessionDirection === 'receive' &&
      !sessionExpired &&
      ws &&
      ws.readyState === WebSocket.OPEN &&
      existingFrameImg
    ) {
      return;
    }

    cleanupConnections();
    sessionExpired = false;
    lastSessionDirection = qrMode;
    setRelayBadge(false);
    const banner = document.getElementById('qr-accept-banner');
    if (banner) banner.classList.remove('show');

    if (typeof WebSocket === 'undefined') {
      setServerPill('Unsupported', 'bad');
      setStatus('Unsupported browser', 'bad');
      return;
    }

    const baseUrl = getDefaultServerUrl();
    sessionId = getOrCreateSessionId(forceNew);
    setServerPill('Connecting...', 'warn');
    setStatus('Connecting to signaling...', '');

    const wakeHint = setTimeout(() => {
      setStatus('Waking up cloud server (up to 40s on free tier)...', '');
    }, 2200);

    let publicBase = baseUrl;
    try {
      const cfgRes = await fetch(`${baseUrl}/api/qr-config`);
      if (cfgRes.ok) {
        const cfg = await cfgRes.json();
        if (cfg.publicUrl) publicBase = cfg.publicUrl.replace(/\/+$/, '');
        if (Array.isArray(cfg.iceServers)) iceServers = cfg.iceServers;
      }
    } catch {} finally {
      clearTimeout(wakeHint);
    }

    if (!modalOpen) return;

    const shareUrl = qrMode === 'send'
      ? `${publicBase}/s/${sessionId}?mode=download`
      : `${publicBase}/s/${sessionId}`;
    const urlEl = document.getElementById('qr-share-url');
    if (urlEl) urlEl.textContent = shareUrl;

    const frame = document.getElementById('qr-svg-frame');
    if (frame) {
      frame.innerHTML = `<img src="${baseUrl}/api/qr?text=${encodeURIComponent(shareUrl)}" alt="QR Code" onerror="this.parentElement.innerHTML='<span style=\\'color:#EF4444;font-size:12px;text-align:center\\'>Server unreachable at ${baseUrl}</span>'" />`;
    }

    connectReceiverWs(baseUrl, 0);
  }

  async function resolveDocBlobForSend(doc) {
    if (!doc) return null;
    if (!(doc.fileBlob instanceof Blob) && !getDocMediaUrl(doc) && doc.kvStored && doc.kvFileId) {
      await ensureDocHydrated(doc);
    }
    if (doc.fileBlob instanceof Blob) return doc.fileBlob;
    const url = getDocMediaUrl(doc);
    if (!url) return null;
    const res = await fetch(url);
    return await res.blob();
  }

  function renderOutgoingCard() {
    const list = document.getElementById('qr-files-list');
    if (!list) return;
    list.innerHTML = '';
    if (!outgoingDoc) return;
    const fileName = outgoingDoc.fileName || outgoingDoc.name || 'document';
    const ext = fileName.split('.').pop().slice(0, 4).toUpperCase() || 'FILE';
    const sizeBytes = outgoingBlob ? outgoingBlob.size : (outgoingDoc.fileSize || 0);
    const card = document.createElement('div');
    card.className = 'qr-file-card';
    card.id = 'qr-outgoing-card';
    card.innerHTML = `
      <div class="qr-file-top">
        <div class="qr-file-thumb">${ext}</div>
        <div class="qr-file-meta">
          <div class="qr-file-header-line">
            <span class="qr-file-name"></span>
            <span class="qr-file-size">${formatBytes(sizeBytes)}</span>
          </div>
          <div class="qr-file-state-slot" id="qr-outgoing-state">
            <div class="qr-progress-wrap">
              <div class="qr-mini-bar"><div class="qr-mini-fill" id="qr-out-fill"></div></div>
              <div class="qr-progress-stats">
                <span class="qr-file-speed" id="qr-out-speed">Ready — scan QR with phone</span>
                <span class="qr-file-pct" id="qr-out-pct">0%</span>
              </div>
            </div>
          </div>
        </div>
      </div>
      <div class="qr-file-actions" id="qr-outgoing-actions" style="display:none;">
        <button type="button" class="qr-btn-cancel" id="qr-cancel-send-btn" onclick="cancelQrOutgoingTransfer()">✕ Cancel Send</button>
      </div>
    `;
    card.querySelector('.qr-file-name').textContent = fileName;
    list.appendChild(card);
  }

  async function startOutgoingTransfer() {
    if (!outgoingDoc || !outgoingBlob) return;
    const baseUrl = getDefaultServerUrl();
    outgoingRelayMode = false;
    outgoingFallbackTimer = setTimeout(() => {
      if (!outgoingDc || outgoingDc.readyState !== 'open') {
        sendOutgoingViaRelay(baseUrl);
      }
    }, 8000);

    try {
      if (pc) { try { pc.close(); } catch {} }
      pc = new RTCPeerConnection({ iceServers });
      outgoingDc = pc.createDataChannel('safira-files', { ordered: true });
      outgoingDc.binaryType = 'arraybuffer';
      outgoingDc.bufferedAmountLowThreshold = 128 * 1024;

      outgoingDc.onopen = async () => {
        if (outgoingFallbackTimer) {
          clearTimeout(outgoingFallbackTimer);
          outgoingFallbackTimer = null;
        }
        setStatus('Connected (Direct P2P) — sending...', 'ok');
        await streamOutgoingBlobP2P();
      };

      pc.oniceconnectionstatechange = () => {
        if (pc && pc.iceConnectionState === 'failed' && !outgoingRelayMode) {
          sendOutgoingViaRelay(baseUrl);
        }
      };

      pc.onicecandidate = (e) => {
        if (e.candidate && ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'ice-candidate', candidate: e.candidate }));
        }
      };

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      ws.send(JSON.stringify({ type: 'offer', offer }));
    } catch {
      await sendOutgoingViaRelay(baseUrl);
    }
  }

  function updateOutgoingProgress(sent, total, startMs) {
    const pct = total > 0 ? Math.min(100, Math.round((sent / total) * 100)) : 100;
    const sec = Math.max(0.15, (Date.now() - startMs) / 1000);
    const speedStr = formatBytes(Math.round(sent / sec)) + '/s';
    const fill = document.getElementById('qr-out-fill');
    const spd = document.getElementById('qr-out-speed');
    const pctEl = document.getElementById('qr-out-pct');
    if (fill) fill.style.width = pct + '%';
    if (spd) spd.textContent = `Sending · ${speedStr}`;
    if (pctEl) pctEl.textContent = `${pct}%`;
  }

  function handleIncomingCancel(fileId?: string) {
    const targetId = fileId || activeFileId;
    if (targetId) {
      const entry = incomingFiles.get(targetId);
      if (entry && !entry.blob) {
        entry.chunks = [];
        const slot = entry.row ? entry.row.querySelector('.qr-file-state-slot') : null;
        if (slot) {
          slot.innerHTML = '<span class="qr-error-text">✕ Cancelled by sender</span>';
        }
      }
    }
    if (!targetId || targetId === activeFileId) {
      activeFileId = null;
    }
    isTransferring = false;
    releaseWakeLock();
    setStatus('Sender cancelled transfer', '');
  }

  function waitOutgoingBuffer(targetLimit: number, stallTimeoutMs = 10000) {
    return new Promise<void>((resolve, reject) => {
      if (outgoingCancelRequested) {
        reject(new Error('TRANSFER_CANCELLED'));
        return;
      }
      if (!outgoingDc || outgoingDc.readyState !== 'open') {
        reject(new Error('P2P_STALLED'));
        return;
      }
      if (outgoingDc.bufferedAmount <= targetLimit) {
        resolve();
        return;
      }
      let settled = false;
      let lastBuffered = outgoingDc.bufferedAmount;
      let lastProgressAt = Date.now();
      let pollId: ReturnType<typeof setInterval> | null = null;

      const cleanup = () => {
        outgoingCancelWaiter = null;
        if (pollId) {
          clearInterval(pollId);
          pollId = null;
        }
        if (outgoingDc) {
          outgoingDc.removeEventListener('bufferedamountlow', onCheck);
          outgoingDc.removeEventListener('close', onFail);
          outgoingDc.removeEventListener('error', onFail);
        }
      };
      const finishResolve = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const finishReject = (code = 'P2P_STALLED') => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(code));
      };
      const onCheck = () => {
        if (outgoingCancelRequested) {
          finishReject('TRANSFER_CANCELLED');
          return;
        }
        if (!outgoingDc || outgoingDc.readyState !== 'open') {
          finishReject('P2P_STALLED');
          return;
        }
        if (outgoingDc.bufferedAmount <= targetLimit) {
          finishResolve();
          return;
        }
        if (outgoingDc.bufferedAmount < lastBuffered) {
          lastBuffered = outgoingDc.bufferedAmount;
          lastProgressAt = Date.now();
        } else if (Date.now() - lastProgressAt >= stallTimeoutMs) {
          finishReject('P2P_STALLED');
        }
      };
      const onFail = () => finishReject('P2P_STALLED');

      outgoingCancelWaiter = () => finishReject('TRANSFER_CANCELLED');
      outgoingDc.addEventListener('bufferedamountlow', onCheck);
      outgoingDc.addEventListener('close', onFail);
      outgoingDc.addEventListener('error', onFail);
      pollId = setInterval(onCheck, 100);
    });
  }

  async function streamOutgoingBlobP2P() {
    if (!outgoingDc || outgoingDc.readyState !== 'open' || !outgoingBlob) return;
    outgoingCancelRequested = false;
    isTransferring = true;
    await acquireWakeLock();
    const fileName = outgoingDoc.fileName || outgoingDoc.name || 'document';
    const mimeType = outgoingDoc.fileType || outgoingBlob.type || 'application/octet-stream';
    const total = outgoingBlob.size;
    const fileId = 'f_' + Math.random().toString(36).slice(2, 10);
    outgoingFileId = fileId;
    const actionsEl = document.getElementById('qr-outgoing-actions');
    const cancelBtn = document.getElementById('qr-cancel-send-btn') as HTMLButtonElement | null;
    if (actionsEl) actionsEl.style.display = 'flex';
    if (cancelBtn) {
      cancelBtn.disabled = false;
      cancelBtn.textContent = '✕ Cancel Send';
    }
    const CHUNK = 16 * 1024;
    const READ_BLOCK = 512 * 1024;
    const MAX_BUF = 512 * 1024;
    const startMs = Date.now();

    try {
      outgoingDc.send(JSON.stringify({ type: 'file-meta', fileId, name: fileName, mimeType, size: total }));
      let offset = 0;
      while (offset < total) {
        if (outgoingCancelRequested) throw new Error('TRANSFER_CANCELLED');
        const blockBuf = await outgoingBlob.slice(offset, Math.min(total, offset + READ_BLOCK)).arrayBuffer();
        let inner = 0;
        while (inner < blockBuf.byteLength) {
          if (outgoingCancelRequested) throw new Error('TRANSFER_CANCELLED');
          if (outgoingDc && outgoingDc.bufferedAmount > MAX_BUF) {
            await waitOutgoingBuffer(128 * 1024, 10000);
          }
          if (outgoingCancelRequested) throw new Error('TRANSFER_CANCELLED');
          if (!outgoingDc || outgoingDc.readyState !== 'open') {
            throw new Error('P2P_STALLED');
          }
          const len = Math.min(CHUNK, blockBuf.byteLength - inner);
          outgoingDc.send(new Uint8Array(blockBuf, inner, len));
          inner += len;
          offset += len;
          const actualSent = Math.max(0, offset - (outgoingDc ? outgoingDc.bufferedAmount : 0));
          updateOutgoingProgress(actualSent, total, startMs);
        }
      }
      if (outgoingCancelRequested) throw new Error('TRANSFER_CANCELLED');
      outgoingDc.send(JSON.stringify({ type: 'file-end', fileId }));
      await waitOutgoingBuffer(0, 10000);
      updateOutgoingProgress(total, total, startMs);
      const stateEl = document.getElementById('qr-outgoing-state');
      if (stateEl) stateEl.innerHTML = '<span class="qr-completed-pill">✓ Sent to Phone</span>';
      setStatus('Done — File sent to phone!', 'ok');
    } catch (err) {
      if (outgoingCancelRequested || (err && err.message === 'TRANSFER_CANCELLED')) {
        const stateEl = document.getElementById('qr-outgoing-state');
        if (stateEl) stateEl.innerHTML = '<span class="qr-error-text">✕ Cancelled</span>';
        setStatus('Transfer cancelled', '');
        return;
      }
      if (!outgoingRelayMode && outgoingBlob && outgoingBlob.size <= 100 * 1024 * 1024) {
        setStatus('P2P stalled — switching to Relay mode...', '');
        await sendOutgoingViaRelay(getDefaultServerUrl());
        return;
      }
      setStatus('Send error: ' + (err.message || 'failed'), 'bad');
    } finally {
      isTransferring = false;
      outgoingCancelRequested = false;
      outgoingFileId = null;
      outgoingCancelWaiter = null;
      const doneActionsEl = document.getElementById('qr-outgoing-actions');
      if (doneActionsEl) doneActionsEl.style.display = 'none';
      await releaseWakeLock();
    }
  }

  async function sendOutgoingViaRelay(baseUrl) {
    if (outgoingRelayMode || !outgoingBlob || outgoingCancelRequested) return;
    outgoingRelayMode = true;
    if (outgoingFallbackTimer) {
      clearTimeout(outgoingFallbackTimer);
      outgoingFallbackTimer = null;
    }
    if (pc) { try { pc.close(); } catch {} pc = null; outgoingDc = null; }
    setRelayBadge(true);
    setStatus('Sending via Relay mode...', 'ok');
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'relay-mode', reason: 'Fallback active' }));
    }

    const fileName = outgoingDoc.fileName || outgoingDoc.name || 'document';
    const mimeType = outgoingDoc.fileType || outgoingBlob.type || 'application/octet-stream';
    const startMs = Date.now();
    isTransferring = true;
    await acquireWakeLock();
    const actionsEl = document.getElementById('qr-outgoing-actions');
    const cancelBtn = document.getElementById('qr-cancel-send-btn') as HTMLButtonElement | null;
    if (actionsEl) actionsEl.style.display = 'flex';
    if (cancelBtn) {
      cancelBtn.disabled = false;
      cancelBtn.textContent = '✕ Cancel Send';
    }

    try {
      await new Promise<void>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        outgoingRelayXhr = xhr;
        xhr.open('POST', `${baseUrl}/api/relay/${encodeURIComponent(sessionId)}/upload?target=sender`);
        xhr.setRequestHeader('Content-Type', 'application/octet-stream');
        xhr.setRequestHeader('X-File-Name', encodeURIComponent(fileName));
        xhr.setRequestHeader('X-File-Type', mimeType);
        xhr.setRequestHeader('X-File-Size', String(outgoingBlob.size));
        xhr.upload.onprogress = (e) => {
          if (e.lengthComputable) updateOutgoingProgress(e.loaded, outgoingBlob.size, startMs);
        };
        xhr.onload = () => {
          if (outgoingRelayXhr === xhr) outgoingRelayXhr = null;
          if (xhr.status >= 200 && xhr.status < 300) resolve();
          else {
            let msg = 'Relay upload failed';
            try { msg = JSON.parse(xhr.responseText).error || msg; } catch {}
            reject(new Error(msg));
          }
        };
        xhr.onerror = () => {
          if (outgoingRelayXhr === xhr) outgoingRelayXhr = null;
          reject(new Error('Network error during relay upload'));
        };
        xhr.onabort = () => {
          if (outgoingRelayXhr === xhr) outgoingRelayXhr = null;
          reject(new Error('TRANSFER_CANCELLED'));
        };
        xhr.send(outgoingBlob);
      });
      const stateEl = document.getElementById('qr-outgoing-state');
      if (stateEl) stateEl.innerHTML = '<span class="qr-completed-pill">✓ Sent to Phone (Relay)</span>';
      setStatus('Done — File ready on phone!', 'ok');
    } catch (err) {
      if (outgoingCancelRequested || (err && err.message === 'TRANSFER_CANCELLED')) {
        const stateEl = document.getElementById('qr-outgoing-state');
        if (stateEl) stateEl.innerHTML = '<span class="qr-error-text">✕ Cancelled</span>';
        setStatus('Transfer cancelled', '');
      } else {
        setStatus(err.message || 'Relay upload failed', 'bad');
      }
    } finally {
      isTransferring = false;
      outgoingRelayXhr = null;
      outgoingCancelRequested = false;
      outgoingFileId = null;
      const doneActionsEl = document.getElementById('qr-outgoing-actions');
      if (doneActionsEl) doneActionsEl.style.display = 'none';
      await releaseWakeLock();
    }
  }

  async function receiveRelayFile(baseUrl, msg) {
    setRelayBadge(true);
    isTransferring = true;
    await acquireWakeLock();

    const meta = {
      fileId: msg.fileId,
      name: msg.name,
      mimeType: msg.mimeType || 'application/octet-stream',
      size: Number(msg.size || 0),
    };
    startIncomingFile(meta);
    const entry = incomingFiles.get(meta.fileId);

    try {
      const res = await fetch(`${baseUrl}${msg.downloadUrl}`);
      if (!res.ok) throw new Error('Relay download failed');
      const blob = await res.blob();
      finalizeFileEntry(entry, blob);
    } catch {
      const stateSlot = entry.row.querySelector('.qr-file-state-slot');
      if (stateSlot) stateSlot.innerHTML = '<span class="qr-error-text">Relay download failed</span>';
      setStatus('Connection lost', 'bad');
    } finally {
      isTransferring = false;
      await releaseWakeLock();
    }
  }

  async function handleOffer(offer) {
    if (pc) { try { pc.close(); } catch {} }
    pc = new RTCPeerConnection({ iceServers });

    pc.onicecandidate = (e) => {
      if (e.candidate && ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'ice-candidate', candidate: e.candidate }));
      }
    };

    pc.oniceconnectionstatechange = () => {
      if (pc && pc.iceConnectionState === 'failed') {
        setStatus('P2P failed — waiting for Relay mode...', '');
      }
    };

    pc.ondatachannel = (event) => {
      const dc = event.channel;
      dc.binaryType = 'arraybuffer';
      incomingDc = dc;

      dc.onopen = () => {
        setStatus('Connected (Direct P2P)', 'ok');
      };

      dc.onmessage = (msgEvent) => {
        if (typeof msgEvent.data === 'string') {
          const ctrl = JSON.parse(msgEvent.data);
          if (ctrl.type === 'file-meta') {
            isTransferring = true;
            acquireWakeLock();
            startIncomingFile(ctrl);
          } else if (ctrl.type === 'file-end') {
            finishIncomingFile(ctrl.fileId);
          } else if (ctrl.type === 'file-cancel') {
            handleIncomingCancel(ctrl.fileId);
          }
        } else {
          appendFileChunk(msgEvent.data);
        }
      };

      dc.onclose = () => {
        if (incomingDc === dc) incomingDc = null;
        if (isTransferring) {
          setStatus('Connection lost', 'bad');
          isTransferring = false;
          releaseWakeLock();
        }
      };
    };

    await pc.setRemoteDescription(new RTCSessionDescription(offer));
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    ws.send(JSON.stringify({ type: 'answer', answer }));
  }

  function startIncomingFile(meta) {
    activeFileId = meta.fileId;
    const list = document.getElementById('qr-files-list');
    const ext = (meta.name || '').split('.').pop().slice(0, 4).toUpperCase() || 'FILE';

    const row = document.createElement('div');
    row.className = 'qr-file-card';
    row.innerHTML = `
      <div class="qr-file-top">
        <div class="qr-file-thumb">${ext}</div>
        <div class="qr-file-meta">
          <div class="qr-file-header-line">
            <span class="qr-file-name"></span>
            <span class="qr-file-size">${formatBytes(meta.size || 0)}</span>
          </div>
          <div class="qr-file-state-slot">
            <div class="qr-progress-wrap">
              <div class="qr-mini-bar"><div class="qr-mini-fill"></div></div>
              <div class="qr-progress-stats">
                <span class="qr-file-speed">Starting...</span>
                <span class="qr-file-pct">0%</span>
              </div>
            </div>
          </div>
        </div>
      </div>
      <div class="qr-file-actions" style="display:none;"></div>
    `;
    row.querySelector('.qr-file-name').textContent = meta.name;
    if (list) list.prepend(row);

    incomingFiles.set(meta.fileId, {
      meta,
      chunks: [],
      receivedBytes: 0,
      startedAt: performance.now(),
      row,
      blob: null,
      blobUrl: null,
    });
    updateIncomingHeader();
    setStatus('Receiving files...', '');
  }

  function appendFileChunk(arrayBuffer) {
    if (!activeFileId) return;
    const entry = incomingFiles.get(activeFileId);
    if (!entry) return;
    entry.chunks.push(arrayBuffer);
    entry.receivedBytes += arrayBuffer.byteLength;

    const pct = entry.meta.size > 0
      ? Math.min(100, Math.round((entry.receivedBytes / entry.meta.size) * 100))
      : 100;
    const elapsedSec = Math.max(0.15, (performance.now() - (entry.startedAt || performance.now())) / 1000);
    const bytesPerSec = Math.round(entry.receivedBytes / elapsedSec);

    const fill = entry.row.querySelector('.qr-mini-fill');
    const speedEl = entry.row.querySelector('.qr-file-speed');
    const pctEl = entry.row.querySelector('.qr-file-pct');
    if (fill) fill.style.width = pct + '%';
    if (speedEl) speedEl.textContent = `Transferring · ${formatBytes(bytesPerSec)}/s`;
    if (pctEl) pctEl.textContent = `${pct}%`;
  }

  function finishIncomingFile(fileId) {
    const entry = incomingFiles.get(fileId);
    if (!entry) return;

    const blob = new Blob(entry.chunks, { type: entry.meta.mimeType || 'application/octet-stream' });
    entry.chunks = [];
    finalizeFileEntry(entry, blob);
    activeFileId = null;
    isTransferring = false;
    releaseWakeLock();
  }

  function triggerDownload(entry) {
    const a = document.createElement('a');
    a.href = entry.blobUrl;
    a.download = entry.meta.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  async function saveEntry(entry) {
    const fileObj = new File([entry.blob], entry.meta.name, {
      type: entry.meta.mimeType || 'application/octet-stream',
    });
    const isMobile = /iPhone|iPad|Android/i.test(navigator.userAgent || '');
    if (isMobile && navigator.share && navigator.canShare && navigator.canShare({ files: [fileObj] })) {
      try {
        await navigator.share({ files: [fileObj], title: entry.meta.name });
        return;
      } catch (err) {
        if (err && err.name === 'AbortError') return;
      }
    }
    triggerDownload(entry);
  }

  function finalizeFileEntry(entry, blob) {
    const resolvedMime = inferMimeFromName(entry.meta.name, entry.meta.mimeType || blob.type);
    entry.meta.mimeType = resolvedMime;
    entry.blob = blob.type === resolvedMime ? blob : new Blob([blob], { type: resolvedMime });
    entry.blobUrl = URL.createObjectURL(entry.blob);

    const thumb = entry.row.querySelector('.qr-file-thumb');
    if (thumb && resolvedMime.startsWith('image/')) {
      thumb.innerHTML = `<img src="${entry.blobUrl}" alt="preview" />`;
    } else if (thumb && resolvedMime.startsWith('video/')) {
      thumb.innerHTML = `<video src="${entry.blobUrl}#t=0.1" muted playsinline preload="metadata" style="width:100%;height:100%;object-fit:cover;"></video><span class="qr-video-play" aria-hidden="true">▶</span>`;
    }

    const stateSlot = entry.row.querySelector('.qr-file-state-slot');
    if (stateSlot) {
      stateSlot.innerHTML = `<span class="qr-completed-pill">✓ Completed</span>`;
    }

    const actions = entry.row.querySelector('.qr-file-actions');
    if (actions) {
      actions.style.display = 'flex';
      actions.innerHTML = '';

      const addBtn = document.createElement('button');
      addBtn.type = 'button';
      addBtn.className = 'qr-btn-vault';
      addBtn.textContent = '+ Add to Vault';
      addBtn.onclick = () => addQrEntryToVault(entry, addBtn);
      actions.appendChild(addBtn);

      const saveBtn = document.createElement('button');
      saveBtn.type = 'button';
      saveBtn.className = 'qr-btn-dl';
      saveBtn.textContent = 'Download';
      saveBtn.onclick = () => saveEntry(entry);
      actions.appendChild(saveBtn);
    }

    updateIncomingHeader();
    setStatus('Done — Transfer complete!', 'ok');
  }

  function inferMimeFromName(name, currentMime) {
    if (currentMime && currentMime !== 'application/octet-stream') return currentMime;
    const ext = (name || '').split('.').pop().toLowerCase();
    const map = {
      mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/mp4', webm: 'video/webm', ogg: 'video/ogg', ogv: 'video/ogg', '3gp': 'video/3gpp',
      png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
      pdf: 'application/pdf', mp3: 'audio/mpeg', wav: 'audio/wav', txt: 'text/plain'
    };
    return map[ext] || currentMime || 'application/octet-stream';
  }

  async function addQrEntryToVault(entry, btn) {
    if (!entry || !entry.blob) return;
    if (!runtime.currentUser) {
      showToast('Log in to your Safira account to add files to your vault', true);
      return;
    }

    btn.disabled = true;
    btn.textContent = 'Adding...';

    try {
      const resolvedMime = inferMimeFromName(entry.meta.name, entry.meta.mimeType || entry.blob.type);
      const typedBlob = entry.blob.type === resolvedMime ? entry.blob : new Blob([entry.blob], { type: resolvedMime });
      const inlineMax = INLINE_DATAURL_MAX_BYTES;
      const isLargeBlob = typedBlob.size > inlineMax;
      const isBeyondKvLimit = typedBlob.size > MAX_KV_FILE_BYTES;

      let dataUrl = null;
      if (!isLargeBlob) {
        dataUrl = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = () => reject(new Error('Failed to read file'));
          reader.readAsDataURL(typedBlob);
        });
      }

      const userK = getActiveUserKey() || userKey(runtime.currentUser!.name);
      const cat = (vaultState.category && !['__all__', '__starred__', '__trash__'].includes(vaultState.category)) ? vaultState.category : 'other';

      const newDoc = {
        id: 'd' + Date.now() + Math.random().toString(36).slice(2, 7),
        userKey: userK,
        name: entry.meta.name,
        category: cat,
        expiry: '',
        notes: 'Received via QR Share',
        fileDataUrl: dataUrl,
        fileBlob: isLargeBlob ? typedBlob : null,
        localOnly: isBeyondKvLimit,
        fileName: entry.meta.name,
        fileType: resolvedMime,
        fileSize: entry.meta.size || entry.blob.size,
        addedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        starred: false,
      };

      const ok = await dbPutDoc(newDoc);
      if (!ok) {
        console.warn('IndexedDB save failed for QR file:', newDoc.name);
        throw new Error('Browser storage is full — could not save file to vault.');
      }
      vaultState.docs.unshift(newDoc);
      runtime.vaultHasPendingLocalChanges = true;
      await saveDocs();
      render();

      if (!isBeyondKvLimit) void syncVaultToCloud(true);

      btn.textContent = '✓ Added';
      showToast(`Added "${entry.meta.name}" to your Safira files!`);
    } catch (err) {
      btn.disabled = false;
      btn.textContent = '+ Add to Vault';
      showToast('Could not add file: ' + (err.message || 'Error'), true);
    }
  }

  export const saveAllQrFiles = async function () {
    const ready = Array.from(incomingFiles.values()).filter((e) => e.blob);
    if (ready.length === 0) return;

    const isMobile = /iPhone|iPad|Android/i.test(navigator.userAgent || '');
    const fileObjs = ready.map(
      (e) => new File([e.blob], e.meta.name, { type: e.meta.mimeType || 'application/octet-stream' })
    );
    if (isMobile && navigator.share && navigator.canShare && navigator.canShare({ files: fileObjs })) {
      try {
        await navigator.share({ files: fileObjs, title: 'Safira Shared Files' });
        return;
      } catch (err) {
        if (err && err.name === 'AbortError') return;
      }
    }

    for (const entry of ready) {
      triggerDownload(entry);
    }
  };

  function configureModalModeUI() {
    const titleEl = document.getElementById('qr-modal-title');
    const capEl = document.getElementById('qr-scan-caption');
    const qTitleEl = document.getElementById('qr-queue-title');
    if (qrMode === 'send') {
      if (titleEl) titleEl.textContent = 'Send file via QR';
      if (capEl) capEl.textContent = 'Scan with phone to download';
      if (qTitleEl) qTitleEl.innerHTML = 'Outgoing File <span id="qr-files-count">(1)</span>';
      renderOutgoingCard();
    } else {
      if (titleEl) titleEl.textContent = 'Receive files via QR';
      if (capEl) capEl.textContent = 'Scan with phone camera';
      if (qTitleEl) qTitleEl.innerHTML = 'Incoming Files <span id="qr-files-count">(0)</span>';
      const list = document.getElementById('qr-files-list');
      if (list && outgoingDoc) list.innerHTML = '';
      outgoingDoc = null;
      outgoingBlob = null;
    }
    updateIncomingHeader();
  }

  export const openQrShareModal = function () {
    qrMode = 'receive';
    outgoingDoc = null;
    outgoingBlob = null;
    modalOpen = true;
    ensureModalMounted();
    configureModalModeUI();
    document.getElementById('qr-share-overlay').classList.add('show');
    setBodyModalLock(true);
    void startSession(false);
  };

  export const openQrSendModal = async function (docId) {
    const doc = getActiveDoc(docId);
    if (!doc) {
      showToast('Select a document to share via QR', true);
      return;
    }
    const blob = await resolveDocBlobForSend(doc);
    if (!blob) {
      showToast('No attached file to send', true);
      return;
    }
    qrMode = 'send';
    outgoingDoc = doc;
    outgoingBlob = blob;
    modalOpen = true;
    ensureModalMounted();
    configureModalModeUI();
    document.getElementById('qr-share-overlay').classList.add('show');
    setBodyModalLock(true);
    void startSession(false);
  };

  export const closeQrShareModal = function () {
    modalOpen = false;
    const ov = document.getElementById('qr-share-overlay');
    if (ov) ov.classList.remove('show');
    setBodyModalLock(false);
    if (!isTransferring && !isP2pActive()) {
      cleanupConnections();
    }
  };

  export const toggleQrServerSettings = function () {
    const drawer = document.getElementById('qr-server-drawer');
    const btn = document.getElementById('qr-settings-btn');
    if (!drawer) return;
    const opening = !drawer.classList.contains('show');
    drawer.classList.toggle('show', opening);
    if (btn) btn.classList.toggle('active', opening);
    if (opening) {
      const input = document.getElementById('qr-server-url');
      if (input) setTimeout(() => input.focus(), 40);
    }
  };

  export const refreshQrSession = function () {
    void startSession(true);
  };

  export const applyQrServerUrl = function () {
    const input = document.getElementById('qr-server-url') as HTMLInputElement | null;
    if (!input) return;
    const val = input.value.trim().replace(/\/+$/, '');
    if (val) {
      localStorage.setItem(LS_QR_SERVER, val);
      const drawer = document.getElementById('qr-server-drawer');
      const btn = document.getElementById('qr-settings-btn');
      if (drawer) drawer.classList.remove('show');
      if (btn) btn.classList.remove('active');
      startSession();
    }
  };

  export const acceptQrSender = function () {
    const b = document.getElementById('qr-accept-banner');
    if (b) b.classList.remove('show');
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'accept-sender', sessionId }));
      if (qrMode === 'send') {
        setStatus('Connecting to phone...', '');
        startOutgoingTransfer();
      } else {
        setStatus('Connecting (Direct P2P)...', '');
      }
    }
  };

  export const declineQrSender = function () {
    const b = document.getElementById('qr-accept-banner');
    if (b) b.classList.remove('show');
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'decline-sender', sessionId }));
      setStatus('Declined sender. Waiting for scan...', '');
    }
  };

  export const cancelQrOutgoingTransfer = function () {
    outgoingCancelRequested = true;
    const cancelBtn = document.getElementById('qr-cancel-send-btn') as HTMLButtonElement | null;
    if (cancelBtn) {
      cancelBtn.disabled = true;
      cancelBtn.textContent = 'Cancelling...';
    }
    const payload = JSON.stringify({ type: 'file-cancel', fileId: outgoingFileId });
    if (outgoingDc && outgoingDc.readyState === 'open') {
      try { outgoingDc.send(payload); } catch {}
    }
    if (ws && ws.readyState === WebSocket.OPEN) {
      try { ws.send(payload); } catch {}
    }
    if (outgoingRelayXhr) {
      try { outgoingRelayXhr.abort(); } catch {}
    }
    if (outgoingCancelWaiter) {
      outgoingCancelWaiter();
    }
  };

  export const copyQrShareUrl = async function () {
    const urlEl = document.getElementById('qr-share-url');
    if (!urlEl) return;
    try {
      await navigator.clipboard.writeText(urlEl.textContent);
      showToast('Share link copied!');
    } catch {}
  };

export function registerQrWindowHandlers(): void {
  window.saveAllQrFiles = saveAllQrFiles;
  window.openQrShareModal = openQrShareModal;
  window.openQrSendModal = openQrSendModal;
  window.closeQrShareModal = closeQrShareModal;
  window.toggleQrServerSettings = toggleQrServerSettings;
  window.refreshQrSession = refreshQrSession;
  window.applyQrServerUrl = applyQrServerUrl;
  window.acceptQrSender = acceptQrSender;
  window.declineQrSender = declineQrSender;
  window.cancelQrOutgoingTransfer = cancelQrOutgoingTransfer;
  window.copyQrShareUrl = copyQrShareUrl;
}
