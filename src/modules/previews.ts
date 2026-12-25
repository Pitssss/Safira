import type { VaultDoc } from '../types/vault';
import { ensureDocHydrated } from './cloud';
import { base64ToBuffer } from './crypto';
import { escapeHtml } from './icons';
import { runtime, showToast, state, uiHooks } from './state';
import {
  computeStatus,
  dbPutDoc,
  getDocMediaUrl,
  pdfBlobUrlCache,
  videoBlobUrlCache,
} from './storage';

const pdfThumbCache = new Map<string, string>();
const pdfThumbPending = new Map<string, Promise<string | null>>();
const videoBlobPending = new Map<string, Promise<string | null>>();
const videoThumbCache = new Map<string, string>();
const videoThumbPending = new Map<string, Promise<string | null>>();

export function getVideoThumbFromCache(docId: string): string | undefined {
  return videoThumbCache.get(docId);
}

export function getPdfThumbFromCache(docId: string): string | undefined {
  return pdfThumbCache.get(docId);
}

/* ================= EXPIRY ALERTS BANNER ================= */
export function renderExpiryBanner(): void {
  const banner = document.getElementById('cs-expiry-banner');
  const textEl = document.getElementById('cs-expiry-text');
  if (!banner || !textEl) return;
  if ((state as any).expiryBannerDismissed || state.category === '__trash__') {
    banner.style.display = 'none';
    return;
  }
  const activeDocs = state.docs || [];
  let expiredCount = 0;
  let expiringCount = 0;
  for (const d of activeDocs) {
    const st = computeStatus(d);
    if (st === 'expired') expiredCount++;
    else if (st === 'expiring') expiringCount++;
  }
  if (expiredCount === 0 && expiringCount === 0) {
    banner.style.display = 'none';
    return;
  }
  const parts: string[] = [];
  if (expiredCount > 0) parts.push(`${expiredCount} expired`);
  if (expiringCount > 0) parts.push(`${expiringCount} expiring within 60 days`);
  textEl.textContent = 'Document alert: ' + parts.join(' · ');
  banner.classList.toggle('has-expired', expiredCount > 0);
  banner.style.display = 'flex';
}

export function viewExpiringDocs(): void {
  const hasExpired = (state.docs || []).some((d) => computeStatus(d) === 'expired');
  state.category = '__all__';
  state.status = hasExpired ? 'expired' : 'expiring';
  state.fileTypeFilter = 'all';
  uiHooks.render();
  showToast('Showing ' + state.status + ' documents (tap "All Files" to reset)');
}

export function dismissExpiryBanner(): void {
  (state as any).expiryBannerDismissed = true;
  const banner = document.getElementById('cs-expiry-banner');
  if (banner) banner.style.display = 'none';
}

/* ================= FILE TYPE CLASSIFICATION & TEXT RENDERERS ================= */
export function isAudioDoc(doc: VaultDoc | null | undefined): boolean {
  if (!doc) return false;
  const mime = (doc.fileType || (doc.fileBlob && doc.fileBlob.type) || '').toLowerCase();
  const fname = ((doc.fileName || '') + ' ' + (doc.name || '')).toLowerCase();
  return mime.startsWith('audio/') || /\.(mp3|wav|m4a|aac|flac|opus)(\b|$)/i.test(fname);
}

export function isMarkdownDoc(doc: VaultDoc | null | undefined): boolean {
  if (!doc) return false;
  const mime = (doc.fileType || '').toLowerCase();
  const fname = ((doc.fileName || '') + ' ' + (doc.name || '')).toLowerCase();
  return mime === 'text/markdown' || /\.(md|markdown)(\b|$)/i.test(fname);
}

export function isJsonDoc(doc: VaultDoc | null | undefined): boolean {
  if (!doc) return false;
  const mime = (doc.fileType || '').toLowerCase();
  const fname = ((doc.fileName || '') + ' ' + (doc.name || '')).toLowerCase();
  return mime === 'application/json' || /\.json(\b|$)/i.test(fname);
}

export function isCsvDoc(doc: VaultDoc | null | undefined): boolean {
  if (!doc) return false;
  const mime = (doc.fileType || '').toLowerCase();
  const fname = ((doc.fileName || '') + ' ' + (doc.name || '')).toLowerCase();
  return mime === 'text/csv' || /\.csv(\b|$)/i.test(fname);
}

export async function readDocAsText(doc: VaultDoc | null | undefined): Promise<string> {
  if (!doc) return '';
  if (doc.fileBlob instanceof Blob) return await doc.fileBlob.text();
  const url = getDocMediaUrl(doc);
  if (!url) return '';
  const commaIdx = url.indexOf(',');
  if (commaIdx >= 0) {
    const meta = url.slice(0, commaIdx);
    const payload = url.slice(commaIdx + 1);
    if (/;base64/i.test(meta)) {
      try {
        return decodeURIComponent(escape(atob(payload)));
      } catch {
        try {
          return atob(payload);
        } catch {}
      }
    }
    try {
      return decodeURIComponent(payload);
    } catch {}
  }
  try {
    return await (await fetch(url)).text();
  } catch {
    return '';
  }
}

export function renderSafeMarkdown(md: string): string {
  let html = escapeHtml(md || '');
  html = html.replace(/```([\s\S]*?)```/g, (_, code) => `<pre><code>${code}</code></pre>`);
  html = html.replace(/^### (.*)$/gm, '<h3>$1</h3>');
  html = html.replace(/^## (.*)$/gm, '<h2>$1</h2>');
  html = html.replace(/^# (.*)$/gm, '<h1>$1</h1>');
  html = html.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/`([^`]+)`/g, '<code>$1</code>');
  html = html.replace(/^\s*[-*] (.*)$/gm, '• $1');
  return html.replace(/\n/g, '<br>');
}

export function renderCsvTable(csv: string): string {
  const lines = String(csv || '')
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0)
    .slice(0, 200);
  if (lines.length === 0) {
    return '<div style="padding:20px; color:var(--text-dim);">Empty CSV file.</div>';
  }
  const rows = lines.map((line) => {
    const cells: string[] = [];
    let cur = '';
    let inQ = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        inQ = !inQ;
        continue;
      }
      if (ch === ',' && !inQ) {
        cells.push(cur.trim());
        cur = '';
        continue;
      }
      cur += ch;
    }
    cells.push(cur.trim());
    return cells;
  });
  const head = rows[0].map((c) => `<th>${escapeHtml(c)}</th>`).join('');
  const body = rows
    .slice(1)
    .map((r) => '<tr>' + r.map((c) => `<td>${escapeHtml(c)}</td>`).join('') + '</tr>')
    .join('');
  return `<div class="cs-csv-table-wrap"><table class="cs-csv-table"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
}

/* ================= DYNAMIC PDF ENGINE (THUMBNAILS & CANVAS VIEWER) ================= */
export function isPdfDoc(doc: VaultDoc | null | undefined): boolean {
  if (!doc) return false;
  const fileUrl = getDocMediaUrl(doc) || '';
  if (!fileUrl) return false;
  const mime = (doc.fileType || (doc.fileBlob && doc.fileBlob.type) || '').toLowerCase();
  const fname = ((doc.fileName || '') + ' ' + (doc.name || '') + ' ' + (doc.title || '')).toLowerCase();
  if (mime === 'application/pdf' || mime.includes('/pdf')) return true;
  if (fileUrl.startsWith('data:application/pdf')) return true;
  if (/\.pdf(\b|$)/i.test(fname)) return true;
  const commaIdx = fileUrl.indexOf(';base64,');
  if (commaIdx > 0) {
    const headB64 = fileUrl.slice(commaIdx + 8, commaIdx + 24);
    if (headB64.startsWith('JVBERi')) return true;
  }
  return false;
}

export function dataUrlToUint8Array(dataUrl: string): Uint8Array | null {
  if (!dataUrl || typeof dataUrl !== 'string') return null;
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx < 0) return null;
  const meta = dataUrl.slice(0, commaIdx);
  const payload = dataUrl.slice(commaIdx + 1);
  if (/;base64/i.test(meta)) {
    const cleanB64 = payload.replace(/\s+/g, '');
    const binStr = atob(cleanB64);
    const bytes = new Uint8Array(binStr.length);
    for (let i = 0; i < binStr.length; i++) {
      bytes[i] = binStr.charCodeAt(i);
    }
    return bytes;
  }
  const decoded = decodeURIComponent(payload);
  const bytes = new Uint8Array(decoded.length);
  for (let i = 0; i < decoded.length; i++) {
    bytes[i] = decoded.charCodeAt(i) & 0xff;
  }
  return bytes;
}

export function getPdfBlobUrl(doc: VaultDoc | null | undefined): string | null {
  if (!doc) return null;
  if (doc.fileBlob instanceof Blob) return getDocMediaUrl(doc);
  if (pdfBlobUrlCache.has(doc.id)) return pdfBlobUrlCache.get(doc.id)!;
  const fileUrl = doc.fileDataUrl || doc.dataUrl;
  if (!fileUrl) return null;
  if (fileUrl.startsWith('blob:') || fileUrl.startsWith('http')) return fileUrl;
  try {
    const bytes = dataUrlToUint8Array(fileUrl);
    if (!bytes) return null;
    const blob = new Blob([bytes as BlobPart], { type: 'application/pdf' });
    const url = URL.createObjectURL(blob);
    pdfBlobUrlCache.set(doc.id, url);
    return url;
  } catch {
    return null;
  }
}

export async function openPdfJsDocument(docOrUrl: VaultDoc | string): Promise<any> {
  if (!window.pdfjsLib) throw new Error('PDF.js not loaded');
  if (docOrUrl && typeof docOrUrl === 'object' && docOrUrl.fileBlob instanceof Blob) {
    const buf = await docOrUrl.fileBlob.arrayBuffer();
    return await window.pdfjsLib.getDocument({ data: new Uint8Array(buf) }).promise;
  }
  const fileUrl = typeof docOrUrl === 'string' ? docOrUrl : getDocMediaUrl(docOrUrl);
  if (!fileUrl) throw new Error('No PDF data');
  if (fileUrl.startsWith('data:')) {
    const bytes = dataUrlToUint8Array(fileUrl);
    if (!bytes || bytes.length === 0) throw new Error('Invalid PDF data');
    return await window.pdfjsLib.getDocument({ data: bytes }).promise;
  }
  return await window.pdfjsLib.getDocument(fileUrl).promise;
}

export async function getPdfThumbnailUrl(doc: VaultDoc): Promise<string | null> {
  if (!doc) return null;
  if (typeof doc.pdfThumbnail === 'string' && doc.pdfThumbnail) return doc.pdfThumbnail;
  if (pdfThumbCache.has(doc.id)) return pdfThumbCache.get(doc.id)!;
  if (pdfThumbPending.has(doc.id)) return pdfThumbPending.get(doc.id)!;

  const fileUrl = getDocMediaUrl(doc);
  if (!fileUrl || !isPdfDoc(doc)) return null;

  if (!window.pdfjsLib) {
    if (!runtime.pdfjsLoadRetryScheduled && runtime.pdfjsRetryAttempts < 6) {
      runtime.pdfjsLoadRetryScheduled = true;
      runtime.pdfjsRetryAttempts++;
      setTimeout(() => {
        runtime.pdfjsLoadRetryScheduled = false;
        if (window.pdfjsLib) uiHooks.render();
      }, 650);
    }
    return null;
  }

  const task = (async () => {
    try {
      const pdfDoc = await openPdfJsDocument(doc);
      const page = await pdfDoc.getPage(1);

      const viewport = page.getViewport({ scale: 0.6 });
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d')!;
      canvas.width = viewport.width;
      canvas.height = viewport.height;
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      await page.render({ canvasContext: ctx, viewport }).promise;
      const thumbDataUrl = canvas.toDataURL('image/jpeg', 0.82);

      pdfThumbCache.set(doc.id, thumbDataUrl);
      doc.pdfThumbnail = thumbDataUrl;
      if ((doc.fileSize || 0) < 2 * 1024 * 1024) {
        dbPutDoc(doc).catch(() => {});
      }

      const el = document.getElementById('doc-thumb-' + doc.id);
      if (el && el.tagName === 'DIV') {
        if (el.classList.contains('cs-grid-media')) {
          el.innerHTML =
            '<img src="' +
            thumbDataUrl +
            '" decoding="async" style="width:100%; height:100%; object-fit:contain; padding:6px; background:var(--bg);"><span style="position:absolute; top:8px; left:8px; background:#B91C1C; color:#FFFFFF; font-size:10px; font-weight:700; padding:2px 6px; border-radius:4px; letter-spacing:0.4px; box-shadow:0 2px 6px rgba(0,0,0,0.35);">PDF</span>';
        } else {
          el.innerHTML =
            '<img src="' +
            thumbDataUrl +
            '" decoding="async" style="width:100%; height:100%; object-fit:cover; border-radius:inherit;">';
          el.style.background = 'transparent';
        }
      }

      if (runtime.currentSelectedDocId === doc.id) {
        const box = document.getElementById('insp-preview-box');
        if (box && !box.querySelector('img')) {
          box.innerHTML =
            '<img src="' +
            thumbDataUrl +
            '" decoding="async" style="width:100%; height:100%; object-fit:contain; padding:6px; background:var(--bg); border-radius:var(--radius-m);">';
        }
      }

      return thumbDataUrl;
    } catch (err) {
      console.warn('PDF thumbnail generation failed for ' + (doc.name || doc.fileName) + ':', err);
      return null;
    } finally {
      pdfThumbPending.delete(doc.id);
    }
  })();

  pdfThumbPending.set(doc.id, task);
  return task;
}

export async function renderPdfViewer(
  mountEl: HTMLElement | null,
  doc: VaultDoc,
  isFullscreen: boolean,
  zoomScale?: number
): Promise<void> {
  if (!mountEl || !doc) return;
  let fileUrl = getDocMediaUrl(doc);
  if (!fileUrl && doc.kvStored && doc.kvFileId) {
    mountEl.innerHTML =
      '<div style="padding:24px; color:var(--text-dim); text-align:center; font-size:13px;">Loading encrypted PDF from Cloud...</div>';
    await ensureDocHydrated(doc);
    if (!document.body.contains(mountEl)) return;
    fileUrl = getDocMediaUrl(doc);
  }
  if (!fileUrl) {
    mountEl.innerHTML =
      '<div style="padding:24px; color:var(--text-dim); text-align:center;">No PDF file data found.</div>';
    return;
  }

  const infoEl = isFullscreen ? document.getElementById('pdf-page-info') : null;
  const zoomLbl = isFullscreen ? document.getElementById('pdf-zoom-label') : null;
  const zoom = zoomScale || 1.0;
  if (zoomLbl) zoomLbl.textContent = Math.round(zoom * 100) + '%';

  const blobUrl = getPdfBlobUrl(doc);
  if (!window.pdfjsLib) {
    if (blobUrl) {
      mountEl.innerHTML = `<iframe src="${blobUrl}#toolbar=1" style="width:100%; height:100%; min-height:300px; border:none; border-radius:6px; background:#fff;"></iframe>`;
      if (infoEl) infoEl.textContent = 'Native PDF Viewer';
    } else {
      mountEl.innerHTML =
        '<div style="padding:24px; text-align:center; color:var(--text-dim);">PDF viewer library is unavailable offline. <button class="btn btn-primary" style="margin-top:10px;" onclick="downloadCurrentDoc()">Download PDF</button></div>';
    }
    return;
  }

  mountEl.innerHTML =
    '<div style="padding:24px; color:var(--text-dim); text-align:center; font-size:13px;">Rendering PDF pages...</div>';

  try {
    const pdfDoc = await openPdfJsDocument(doc);
    if (!document.body.contains(mountEl)) return;

    const total = pdfDoc.numPages || 1;
    const maxRender = isFullscreen ? Math.min(total, 25) : Math.min(total, 3);
    if (infoEl) {
      infoEl.textContent = `${total} page${total !== 1 ? 's' : ''}${
        total > maxRender ? ' (showing first ' + maxRender + ')' : ''
      }`;
    }

    const containerWidth = Math.max(260, (mountEl.clientWidth || 600) - 28);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    mountEl.innerHTML = '';

    for (let pageNum = 1; pageNum <= maxRender; pageNum++) {
      if (!document.body.contains(mountEl)) return;
      const page = await pdfDoc.getPage(pageNum);
      const baseVp = page.getViewport({ scale: 1 });
      const fitScale = Math.min(containerWidth / baseVp.width, isFullscreen ? 2.2 : 1.5);
      const cssScale = Math.max(0.4, fitScale * zoom);
      const viewport = page.getViewport({ scale: cssScale * dpr });

      const canvas = document.createElement('canvas');
      canvas.className = 'cs-pdf-page-canvas';
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      canvas.style.width = Math.floor(viewport.width / dpr) + 'px';
      canvas.style.maxWidth = '100%';
      canvas.style.height = 'auto';

      const ctx = canvas.getContext('2d')!;
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      mountEl.appendChild(canvas);
      await page.render({ canvasContext: ctx, viewport }).promise;
    }

    if (!isFullscreen && total > maxRender) {
      const note = document.createElement('div');
      note.style.cssText = 'font-size:12px; color:var(--text-dim); padding:6px 12px;';
      note.innerHTML = `Showing ${maxRender} of ${total} pages — <button type="button" class="btn btn-ghost" style="padding:3px 9px; font-size:11.5px; margin-left:6px;" onclick="openFullscreenPreview('${doc.id}')">Open Fullscreen</button>`;
      mountEl.appendChild(note);
    }
  } catch (err) {
    console.warn('PDF viewer render error:', err);
    if (blobUrl) {
      mountEl.innerHTML = `<div style="width:100%; height:100%; display:flex; flex-direction:column; align-items:center; justify-content:center; gap:12px; padding:16px; color:var(--text-dim);">
        <span>Inline canvas preview failed for this PDF.</span>
        <div style="display:flex; gap:8px;">
          <a href="${blobUrl}" target="_blank" rel="noopener" class="btn btn-primary" style="text-decoration:none;">Open PDF in New Tab</a>
          <button type="button" class="btn btn-ghost" onclick="downloadCurrentDoc()">Download</button>
        </div>
      </div>`;
    } else {
      mountEl.innerHTML =
        '<div style="padding:24px; color:var(--bad); text-align:center;">Could not render PDF preview.</div>';
    }
  }
}

export function changePdfPreviewZoom(docId: string, delta: number): void {
  const doc =
    state.docs.find((x) => x.id === docId) ||
    (state.trash && state.trash.find((x) => x.id === docId)) ||
    null;
  const mountEl = document.getElementById('lightbox-pdf-mount');
  if (!doc || !mountEl) return;
  runtime.currentPdfZoom = Math.max(0.5, Math.min(2.5, Number((runtime.currentPdfZoom + delta).toFixed(2))));
  void renderPdfViewer(mountEl, doc, true, runtime.currentPdfZoom);
}

/* ================= UNIVERSAL VIDEO BLOB PLAYER & THUMBNAIL ENGINE ================= */
export function isVideoDoc(doc: VaultDoc | null | undefined): boolean {
  if (!doc) return false;
  const fileUrl = getDocMediaUrl(doc) || '';
  const mime = (doc.fileType || (doc.fileBlob && doc.fileBlob.type) || '').toLowerCase();
  const fname = ((doc.fileName || '') + ' ' + (doc.name || '') + ' ' + (doc.title || '')).toLowerCase();
  if (mime.startsWith('video/') || fileUrl.startsWith('data:video/')) return true;
  if (/\.(mp4|webm|mov|m4v|ogg|ogv|3gp|mkv)(\b|$)/i.test(fname)) return true;
  const commaIdx = fileUrl.indexOf(';base64,');
  if (commaIdx > 0) {
    const headB64 = fileUrl.slice(commaIdx + 8, commaIdx + 40);
    if (headB64.startsWith('GkXf')) return true;
    try {
      const bin = atob(headB64.slice(0, 24));
      if (bin.indexOf('ftyp') === 4) return true;
    } catch {}
  }
  return false;
}

export function getVideoMimeType(doc: VaultDoc | null | undefined): string {
  const mime = ((doc && doc.fileType) || '').toLowerCase();
  if (mime.startsWith('video/') && mime !== 'video/quicktime') return mime;
  const fname = ((doc && (doc.fileName || doc.name || doc.title)) || '').toLowerCase();
  if (fname.endsWith('.webm')) return 'video/webm';
  if (fname.endsWith('.ogg') || fname.endsWith('.ogv')) return 'video/ogg';
  if (fname.endsWith('.3gp')) return 'video/3gpp';
  return 'video/mp4';
}

export async function getPlayableVideoUrl(doc: VaultDoc): Promise<string | null> {
  if (!doc) return null;
  if (doc.fileBlob instanceof Blob) return getDocMediaUrl(doc);
  if (videoBlobUrlCache.has(doc.id)) return videoBlobUrlCache.get(doc.id)!;
  if (videoBlobPending.has(doc.id)) return videoBlobPending.get(doc.id)!;
  const fileUrl = getDocMediaUrl(doc);
  if (!fileUrl) return null;
  if (fileUrl.startsWith('blob:') || fileUrl.startsWith('http')) return fileUrl;

  const targetMime = getVideoMimeType(doc);
  const task = (async () => {
    try {
      const res = await fetch(fileUrl);
      const buf = await res.arrayBuffer();
      const blob = new Blob([buf], { type: targetMime });
      const blobUrl = URL.createObjectURL(blob);
      videoBlobUrlCache.set(doc.id, blobUrl);
      return blobUrl;
    } catch {
      try {
        const commaIdx = fileUrl.indexOf(',');
        const b64 = commaIdx >= 0 ? fileUrl.slice(commaIdx + 1) : fileUrl;
        const buf = await base64ToBuffer(b64);
        const blob = new Blob([buf as BlobPart], { type: targetMime });
        const blobUrl = URL.createObjectURL(blob);
        videoBlobUrlCache.set(doc.id, blobUrl);
        return blobUrl;
      } catch (e2) {
        console.warn('Video blob conversion fallback to raw URL:', e2);
        return fileUrl;
      }
    } finally {
      videoBlobPending.delete(doc.id);
    }
  })();

  videoBlobPending.set(doc.id, task);
  return task;
}

export function mountInspectorInlineVideo(docId: string): void {
  const doc =
    state.docs.find((x) => x.id === docId) ||
    (state.trash && state.trash.find((x) => x.id === docId)) ||
    null;
  const mountEl = document.getElementById('insp-video-mount');
  if (!doc || !mountEl) return;
  mountEl.onclick = (e) => e.stopPropagation();
  mountEl.innerHTML =
    '<span style="color:var(--text-dim); font-size:12px;">Starting playback...</span>';
  void mountPlayableVideo(mountEl, doc, false, true, true);
}

export async function mountPlayableVideo(
  mountEl: HTMLElement | null,
  doc: VaultDoc,
  isFullscreen: boolean,
  isInspector = false,
  autoStart = false
): Promise<void> {
  if (!mountEl || !doc) return;
  if (isFullscreen) {
    const detVid = document.querySelector<HTMLVideoElement>('#detail-file video');
    if (detVid) {
      try {
        detVid.pause();
        detVid.removeAttribute('src');
        detVid.load();
      } catch {}
    }
    const inspVid = document.querySelector<HTMLVideoElement>('#insp-preview-box video');
    if (inspVid) {
      try {
        inspVid.pause();
        inspVid.removeAttribute('src');
        inspVid.load();
      } catch {}
    }
    runtime.lastInspectorPreviewKey = null;
  }
  if (!getDocMediaUrl(doc) && doc.kvStored && doc.kvFileId) {
    mountEl.innerHTML =
      '<div style="padding:20px; text-align:center; color:var(--text-dim); font-size:13px;">Loading encrypted video from Cloud...</div>';
    await ensureDocHydrated(doc);
    if (!mountEl.isConnected) return;
  }
  const playUrl = await getPlayableVideoUrl(doc);
  if (!mountEl.isConnected) return;
  if (!playUrl) {
    mountEl.innerHTML =
      '<div style="padding:20px; text-align:center; color:var(--bad);">Unable to load video data.</div>';
    return;
  }
  mountEl.innerHTML = '';
  const vid = document.createElement('video');
  vid.controls = true;
  vid.playsInline = true;
  vid.preload = isFullscreen || autoStart ? 'auto' : 'metadata';
  const poster =
    (typeof doc.videoThumbnail === 'string' && doc.videoThumbnail) || videoThumbCache.get(doc.id);
  if (poster) vid.poster = poster;
  if (isFullscreen || autoStart) vid.autoplay = true;
  vid.style.cssText = isFullscreen
    ? 'max-width:100%; max-height:100%; width:100%; height:100%; object-fit:contain; border-radius:6px; background:#000; outline:none; transform:translateZ(0);'
    : isInspector
      ? 'width:100%; height:100%; object-fit:contain; border-radius:var(--radius-m); background:#000; outline:none; transform:translateZ(0);'
      : 'width:100%; max-height:260px; border-radius:8px; background:#000; outline:none; transform:translateZ(0);';

  vid.src = playUrl;

  vid.onerror = () => {
    mountEl.innerHTML =
      '<div style="text-align:center; padding:24px; color:var(--text);"><div style="font-size:38px; margin-bottom:10px;">🎬</div><p style="margin:0 0 14px 0; font-size:14px; color:var(--text-dim);">This video codec cannot be decoded inline by your browser.</p><button class="btn btn-primary" onclick="downloadDoc(\'' +
      doc.id +
      '\')">⬇ Download Video</button></div>';
  };

  mountEl.appendChild(vid);
  if (isFullscreen || autoStart) {
    vid.play().catch(() => {});
  }
}

export async function getVideoThumbnailUrl(doc: VaultDoc): Promise<string | null> {
  if (!doc || !isVideoDoc(doc)) return null;
  if (typeof doc.videoThumbnail === 'string' && doc.videoThumbnail) return doc.videoThumbnail;
  if (videoThumbCache.has(doc.id)) return videoThumbCache.get(doc.id)!;
  if (videoThumbPending.has(doc.id)) return videoThumbPending.get(doc.id)!;

  const task = (async () => {
    try {
      const playUrl = await getPlayableVideoUrl(doc);
      if (!playUrl) return null;

      const thumbDataUrl = await new Promise<string | null>((resolve) => {
        const v = document.createElement('video');
        v.muted = true;
        v.playsInline = true;
        v.preload = 'metadata';
        let done = false;
        const finish = (val: string | null) => {
          if (done) return;
          done = true;
          try {
            v.pause();
            v.removeAttribute('src');
            v.load();
          } catch {}
          resolve(val);
        };
        const timeout = setTimeout(() => finish(null), 5000);

        const capture = () => {
          clearTimeout(timeout);
          try {
            const w = v.videoWidth || 320;
            const h = v.videoHeight || 180;
            const scale = Math.min(1, 280 / Math.max(w, h));
            const canvas = document.createElement('canvas');
            canvas.width = Math.max(1, Math.round(w * scale));
            canvas.height = Math.max(1, Math.round(h * scale));
            const ctx = canvas.getContext('2d')!;
            ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
            finish(canvas.toDataURL('image/jpeg', 0.72));
          } catch {
            finish(null);
          }
        };

        v.onloadeddata = () => {
          try {
            v.currentTime = Math.min(0.4, v.duration && isFinite(v.duration) ? v.duration * 0.1 : 0.1);
          } catch {
            capture();
          }
        };
        v.onseeked = capture;
        v.onerror = () => {
          clearTimeout(timeout);
          finish(null);
        };
        v.src = playUrl;
      });

      if (!thumbDataUrl) return null;
      videoThumbCache.set(doc.id, thumbDataUrl);
      doc.videoThumbnail = thumbDataUrl;
      if ((doc.fileSize || 0) < 2 * 1024 * 1024) {
        dbPutDoc(doc).catch(() => {});
      }

      const el = document.getElementById('doc-thumb-' + doc.id);
      if (el && el.tagName === 'DIV') {
        if (el.classList.contains('cs-grid-media')) {
          el.innerHTML =
            '<img src="' +
            thumbDataUrl +
            '" decoding="async" style="width:100%; height:100%; object-fit:cover;"><span style="position:absolute; width:40px; height:40px; border-radius:50%; background:rgba(15,23,42,0.74); border:1px solid rgba(255,255,255,0.28); color:#fff; display:flex; align-items:center; justify-content:center; font-size:15px; padding-left:3px; box-shadow:0 4px 14px rgba(0,0,0,0.4);">▶</span>';
        } else {
          el.innerHTML =
            '<img src="' +
            thumbDataUrl +
            '" decoding="async" style="width:100%; height:100%; object-fit:cover; border-radius:inherit;"><span style="position:absolute; inset:0; display:flex; align-items:center; justify-content:center; background:rgba(0,0,0,0.28); color:#fff; font-size:10px; border-radius:inherit;">▶</span>';
          el.style.background = 'transparent';
        }
      }

      if (runtime.currentSelectedDocId === doc.id) {
        const mount = document.getElementById('insp-video-mount');
        if (mount && !mount.querySelector('video') && !mount.querySelector('img')) {
          const img = document.createElement('img');
          img.src = thumbDataUrl;
          img.decoding = 'async';
          img.style.cssText = 'width:100%; height:100%; object-fit:cover;';
          mount.prepend(img);
        }
      }

      return thumbDataUrl;
    } catch (err) {
      console.warn('Video thumbnail generation failed:', err);
      return null;
    } finally {
      videoThumbPending.delete(doc.id);
    }
  })();

  videoThumbPending.set(doc.id, task);
  return task;
}
