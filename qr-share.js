/* Safira QR Share Receiver Module — Phase 1, 2 & 3 */
(function () {
  const LS_QR_SERVER = 'safira_qr_server_url_v1';

  let sessionId = null;
  let ws = null;
  let pc = null;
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
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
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
          <div class="modal-head">
            <div>
              <h2>Receive files via QR</h2>
              <div style="font-size:12px; color:var(--text-dim); margin-top:2px;">Scan with any phone camera — no app install needed</div>
            </div>
            <button class="icon-btn" onclick="window.closeQrShareModal()" aria-label="Close">✕</button>
          </div>
          <div class="modal-body">
            <div class="qr-server-row">
              <input type="text" id="qr-server-url" placeholder="Signaling server URL (e.g. https://xxxx.ngrok-free.app)" />
              <button class="btn btn-ghost" style="min-height:48px;" onclick="window.applyQrServerUrl()">Connect</button>
            </div>

            <div class="qr-status-bar">
              <div class="qr-status-left">
                <span class="qr-dot" id="qr-status-dot"></span>
                <span id="qr-status-text">Initializing session...</span>
              </div>
              <div style="display:flex; align-items:center; gap:8px;">
                <span class="qr-relay-badge" id="qr-relay-badge">Relay mode</span>
                <button class="btn btn-ghost" style="min-height:38px; padding:6px 10px; font-size:12px;" onclick="window.refreshQrSession()">Refresh QR</button>
              </div>
            </div>

            <div class="qr-wake-warn" id="qr-wake-warn">
              Transfer in progress — do not lock your screen or leave this tab.
            </div>

            <div class="qr-accept-banner" id="qr-accept-banner">
              <div style="font-size:14px; font-weight:700;" id="qr-accept-prompt">Accept files from Unknown Device?</div>
              <div class="qr-accept-actions">
                <button class="btn btn-primary" onclick="window.acceptQrSender()">Accept</button>
                <button class="btn btn-danger-text" onclick="window.declineQrSender()">Decline</button>
              </div>
            </div>

            <div class="qr-box-wrap" id="qr-box-wrap">
              <div class="qr-svg-frame" id="qr-svg-frame">
                <span style="color:#64748B; font-size:12px;">Loading QR...</span>
              </div>
              <div class="qr-link-row">
                <div class="qr-link-text" id="qr-share-url">—</div>
                <button class="btn btn-ghost qr-btn-lg" onclick="window.copyQrShareUrl()">Copy</button>
              </div>
            </div>

            <div id="qr-files-section" style="display:none;">
              <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px; gap:8px;">
                <strong style="font-size:13px;">Incoming Files</strong>
                <button class="btn btn-primary" id="qr-save-all-btn" style="display:none; min-height:40px; padding:6px 12px; font-size:12.5px;" onclick="window.saveAllQrFiles()">Save all</button>
              </div>
              <div class="qr-files-list" id="qr-files-list"></div>
            </div>
          </div>
          <div class="modal-foot">
            <button class="btn btn-ghost qr-btn-lg" onclick="window.closeQrShareModal()">Close</button>
          </div>
        </div>
      </div>
    `;
    document.body.insertAdjacentHTML('beforeend', html);
    document.getElementById('qr-server-url').value = getDefaultServerUrl();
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
      setStatus('Invalid server URL', 'bad');
      return;
    }

    ws.onopen = () => {
      ws.send(JSON.stringify({
        type: 'create-session',
        sessionId,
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
        if (!pc || pc.connectionState !== 'connected') {
          setStatus('Waiting for sender to scan QR...', '');
        }
        return;
      }

      if (msg.type === 'sender-joined') {
        setStatus(`Sender ready: ${msg.deviceName}`, '');
        const prompt = document.getElementById('qr-accept-prompt');
        if (prompt) prompt.textContent = `Accept files from ${msg.deviceName}?`;
        const b = document.getElementById('qr-accept-banner');
        if (b) b.classList.add('show');
        return;
      }

      if (msg.type === 'relay-mode') {
        setRelayBadge(true);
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
        setStatus('Session expired — tap Refresh QR', 'bad');
        isTransferring = false;
        releaseWakeLock();
        return;
      }

      if (msg.type === 'offer') {
        await handleOffer(msg.offer);
        return;
      }

      if (msg.type === 'ice-candidate' && pc && msg.candidate) {
        try { await pc.addIceCandidate(new RTCIceCandidate(msg.candidate)); } catch {}
        return;
      }

      if (msg.type === 'sender-left') {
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
        setStatus(`Reconnecting to server (${attempt + 1}/6)...`, '');
        reconnectTimer = setTimeout(() => connectReceiverWs(baseUrl, attempt + 1), delay);
      } else {
        setStatus('Connection lost — tap Refresh QR', 'bad');
      }
    };

    ws.onerror = () => {};
  }

  async function startSession() {
    cleanupConnections();
    sessionExpired = false;
    setRelayBadge(false);
    const banner = document.getElementById('qr-accept-banner');
    if (banner) banner.classList.remove('show');

    if (typeof WebSocket === 'undefined') {
      setStatus('Unsupported browser', 'bad');
      return;
    }

    const baseUrl = getDefaultServerUrl();
    sessionId = generateSessionId(14);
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

    const shareUrl = `${publicBase}/s/${sessionId}`;
    const urlEl = document.getElementById('qr-share-url');
    if (urlEl) urlEl.textContent = shareUrl;

    const frame = document.getElementById('qr-svg-frame');
    if (frame) {
      frame.innerHTML = `<img src="${baseUrl}/api/qr?text=${encodeURIComponent(shareUrl)}" alt="QR Code" onerror="this.parentElement.innerHTML='<span style=\\'color:#EF4444;font-size:12px;text-align:center\\'>Server unreachable at ${baseUrl}</span>'" />`;
    }

    connectReceiverWs(baseUrl, 0);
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
      const sub = entry.row.querySelector('.qr-file-sub');
      if (sub) sub.textContent = 'Relay download failed';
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
          }
        } else {
          appendFileChunk(msgEvent.data);
        }
      };

      dc.onclose = () => {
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
    const section = document.getElementById('qr-files-section');
    const list = document.getElementById('qr-files-list');
    if (section) section.style.display = 'block';

    const row = document.createElement('div');
    row.className = 'qr-file-row';
    row.innerHTML = `
      <div class="qr-file-thumb">FILE</div>
      <div class="qr-file-info">
        <div class="qr-file-name"></div>
        <div class="qr-file-sub">Receiving... 0%</div>
        <div class="qr-mini-bar"><div class="qr-mini-fill"></div></div>
      </div>
      <div class="qr-file-actions"></div>
    `;
    row.querySelector('.qr-file-name').textContent = meta.name;
    if (list) list.prepend(row);

    incomingFiles.set(meta.fileId, {
      meta,
      chunks: [],
      receivedBytes: 0,
      row,
      blob: null,
      blobUrl: null,
    });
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
    const fill = entry.row.querySelector('.qr-mini-fill');
    const sub = entry.row.querySelector('.qr-file-sub');
    if (fill) fill.style.width = pct + '%';
    if (sub) sub.textContent = `${formatBytes(entry.receivedBytes)} / ${formatBytes(entry.meta.size)} (${pct}%)`;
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

    const fill = entry.row.querySelector('.qr-mini-fill');
    if (fill) fill.style.width = '100%';

    const thumb = entry.row.querySelector('.qr-file-thumb');
    if (thumb && resolvedMime.startsWith('image/')) {
      thumb.innerHTML = `<img src="${entry.blobUrl}" alt="preview" />`;
    } else if (thumb && resolvedMime.startsWith('video/')) {
      thumb.innerHTML = `<video src="${entry.blobUrl}#t=0.1" muted playsinline preload="metadata" style="width:100%;height:100%;object-fit:cover;"></video>`;
    }

    const sub = entry.row.querySelector('.qr-file-sub');
    if (sub) sub.textContent = `${formatBytes(entry.meta.size)} · Ready`;

    const actions = entry.row.querySelector('.qr-file-actions');
    if (actions) {
      actions.style.cssText = 'display:flex; gap:6px; flex-wrap:wrap; justify-content:flex-end;';

      const addBtn = document.createElement('button');
      addBtn.className = 'btn btn-ghost';
      addBtn.style.cssText = 'padding:8px 12px; font-size:12px; min-height:48px;';
      addBtn.textContent = '+ Add to Vault';
      addBtn.onclick = () => addQrEntryToVault(entry, addBtn);
      actions.appendChild(addBtn);

      const saveBtn = document.createElement('button');
      saveBtn.className = 'btn btn-primary';
      saveBtn.style.cssText = 'padding:8px 14px; font-size:12.5px; min-height:48px;';
      saveBtn.textContent = 'Save';
      saveBtn.onclick = () => saveEntry(entry);
      actions.appendChild(saveBtn);
    }

    const saveAllBtn = document.getElementById('qr-save-all-btn');
    const readyCount = Array.from(incomingFiles.values()).filter((e) => e.blobUrl).length;
    if (saveAllBtn && readyCount >= 1) {
      saveAllBtn.style.display = 'inline-flex';
    }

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
    if (typeof currentUser === 'undefined' || !currentUser || typeof state === 'undefined') {
      if (typeof showToast === 'function') showToast('Log in to your Safira account to add files to your vault', true);
      return;
    }

    btn.disabled = true;
    btn.textContent = 'Adding...';

    try {
      const resolvedMime = inferMimeFromName(entry.meta.name, entry.meta.mimeType || entry.blob.type);
      const typedBlob = entry.blob.type === resolvedMime ? entry.blob : new Blob([entry.blob], { type: resolvedMime });
      const inlineMax = typeof INLINE_DATAURL_MAX_BYTES !== 'undefined' ? INLINE_DATAURL_MAX_BYTES : 12 * 1024 * 1024;
      const isLarge = typedBlob.size > inlineMax;

      let dataUrl = null;
      if (!isLarge) {
        dataUrl = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = () => reject(new Error('Failed to read file'));
          reader.readAsDataURL(typedBlob);
        });
      }

      const userK = currentUser._key || (typeof userKey === 'function' ? userKey(currentUser.name) : currentUser.name);
      const cat = (state.category && !['__all__', '__starred__', '__trash__'].includes(state.category))
        ? state.category
        : 'other';

      const newDoc = {
        id: 'd' + Date.now() + Math.random().toString(36).slice(2, 7),
        userKey: userK,
        name: entry.meta.name,
        category: cat,
        expiry: '',
        notes: 'Received via QR Share',
        fileDataUrl: dataUrl,
        fileBlob: isLarge ? typedBlob : null,
        localOnly: isLarge,
        fileName: entry.meta.name,
        fileType: resolvedMime,
        fileSize: entry.meta.size || entry.blob.size,
        addedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        starred: false,
      };

      state.docs.unshift(newDoc);
      if (typeof vaultHasPendingLocalChanges !== 'undefined') vaultHasPendingLocalChanges = true;
      if (typeof dbPutDoc === 'function') {
        await dbPutDoc(newDoc);
      } else if (typeof saveDocs === 'function') {
        await saveDocs();
      }
      if (typeof render === 'function') render();

      if (typeof syncVaultToCloud === 'function' && !isLarge) {
        syncVaultToCloud(true);
      }

      btn.textContent = '✓ Added';
      if (typeof showToast === 'function') showToast(`Added "${entry.meta.name}" to your Safira files!`);
    } catch (err) {
      btn.disabled = false;
      btn.textContent = '+ Add to Vault';
      if (typeof showToast === 'function') showToast('Could not add file: ' + (err.message || 'Error'), true);
    }
  }

  window.saveAllQrFiles = async function () {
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

  window.openQrShareModal = function () {
    modalOpen = true;
    ensureModalMounted();
    document.getElementById('qr-share-overlay').classList.add('show');
    if (typeof setBodyModalLock === 'function') setBodyModalLock(true);
    startSession();
  };

  window.closeQrShareModal = function () {
    modalOpen = false;
    const ov = document.getElementById('qr-share-overlay');
    if (ov) ov.classList.remove('show');
    if (typeof setBodyModalLock === 'function') setBodyModalLock(false);
    cleanupConnections();
  };

  window.refreshQrSession = function () {
    startSession();
  };

  window.applyQrServerUrl = function () {
    const input = document.getElementById('qr-server-url');
    if (!input) return;
    const val = input.value.trim().replace(/\/+$/, '');
    if (val) {
      localStorage.setItem(LS_QR_SERVER, val);
      startSession();
    }
  };

  window.acceptQrSender = function () {
    const b = document.getElementById('qr-accept-banner');
    if (b) b.classList.remove('show');
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'accept-sender', sessionId }));
      setStatus('Connecting (Direct P2P)...', '');
    }
  };

  window.declineQrSender = function () {
    const b = document.getElementById('qr-accept-banner');
    if (b) b.classList.remove('show');
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'decline-sender', sessionId }));
      setStatus('Declined sender. Waiting for scan...', '');
    }
  };

  window.copyQrShareUrl = async function () {
    const urlEl = document.getElementById('qr-share-url');
    if (!urlEl) return;
    try {
      await navigator.clipboard.writeText(urlEl.textContent);
      if (typeof showToast === 'function') showToast('Share link copied!');
    } catch {}
  };
})();
