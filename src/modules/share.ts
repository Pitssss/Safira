import type { VaultDoc } from '../types/vault';
import { ensureDocHydrated } from './cloud';
import { base64ToBuffer, bufferToBase64, computeVaultAuthToken, deriveVaultKey } from './crypto';
import { DEFAULT_CF_WORKER, escapeHtml, formatStorageBytes, KV_CHUNK_BYTES } from './icons';
import { getActiveUserKey, runtime, setBodyModalLock, showToast, state } from './state';
import { getCloudConfig, getDocMediaUrl } from './storage';

let currentShareDocId: string | null = null;
const SHARE_MAX_CHUNKS = 5;

function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function getWorkerBaseUrl(): string {
  const cfg = getCloudConfig();
  return String((cfg && (cfg.cfUrl || cfg.url)) || DEFAULT_CF_WORKER).replace(/\/+$/, '');
}

function findVaultDoc(docId?: string | null): VaultDoc | null {
  const targetId = docId || runtime.currentSelectedDocId || state.detailId || '';
  if (!targetId) return null;
  return (state.docs || []).find((d) => d.id === targetId) || null;
}

export function openShareLinkModal(docId?: string): void {
  const doc = findVaultDoc(docId);
  if (!doc) {
    showToast('Select a document to share', true);
    return;
  }
  currentShareDocId = doc.id;
  const nameEl = document.getElementById('share-link-filename');
  if (nameEl) nameEl.textContent = doc.fileName || doc.name || 'Document';
  const passEl = document.getElementById('share-link-password') as HTMLInputElement | null;
  if (passEl) passEl.value = '';
  const resWrap = document.getElementById('share-link-result-wrap');
  if (resWrap) resWrap.style.display = 'none';
  const statusEl = document.getElementById('share-link-status');
  if (statusEl) statusEl.textContent = '';
  const outEl = document.getElementById('share-link-output') as HTMLInputElement | null;
  if (outEl) outEl.value = '';

  const overlay = document.getElementById('share-link-overlay');
  if (overlay) {
    overlay.classList.add('show');
    setBodyModalLock(true);
  }
}

export function closeShareLinkModal(): void {
  document.getElementById('share-link-overlay')?.classList.remove('show');
  setBodyModalLock(false);
}

export async function createShareLink(): Promise<void> {
  const doc = findVaultDoc(currentShareDocId);
  const statusEl = document.getElementById('share-link-status');
  const btn = document.getElementById('btn-create-share-link') as HTMLButtonElement | null;
  if (!doc || !runtime.currentUser) return;

  const userK = getActiveUserKey();
  if (!userK) return;

  const pass = ((document.getElementById('share-link-password') as HTMLInputElement | null)?.value || '').trim();
  const expiresInSec = Number(
    (document.getElementById('share-link-expiry') as HTMLSelectElement | null)?.value || 86400
  );
  const maxDownloads = Number(
    (document.getElementById('share-link-limit') as HTMLSelectElement | null)?.value ?? 1
  );

  if (btn) btn.disabled = true;
  if (statusEl) statusEl.textContent = 'Preparing encrypted file...';

  try {
    if (!(doc.fileBlob instanceof Blob) && !getDocMediaUrl(doc) && doc.kvStored && doc.kvFileId) {
      await ensureDocHydrated(doc);
    }

    let plainBytes: Uint8Array;
    if (doc.fileBlob instanceof Blob) {
      plainBytes = new Uint8Array(await doc.fileBlob.arrayBuffer());
    } else {
      const url = getDocMediaUrl(doc);
      if (!url) throw new Error('No file data attached to this document.');
      plainBytes = new Uint8Array(await (await fetch(url)).arrayBuffer());
    }

    const maxBytes = SHARE_MAX_CHUNKS * KV_CHUNK_BYTES;
    if (plainBytes.byteLength > maxBytes) {
      throw new Error(`Share links support files up to ${formatStorageBytes(maxBytes)}. Use QR Send for larger files.`);
    }

    const chunkCount = Math.max(1, Math.ceil(plainBytes.byteLength / KV_CHUNK_BYTES));
    const linkKeyBytes = crypto.getRandomValues(new Uint8Array(32));
    const linkKeyB64Url = toBase64Url(linkKeyBytes);
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const saltB64 = await bufferToBase64(salt);
    const secret = pass ? `${linkKeyB64Url}:${pass}` : linkKeyB64Url;
    const aesKey = await deriveVaultKey(secret, salt);

    const baseUrl = getWorkerBaseUrl();
    const cfg = getCloudConfig();
    const authTok = await computeVaultAuthToken(userK, runtime.currentUser.passHash);
    const commonHeaders: Record<string, string> = {};
    const token = String((cfg && (cfg.cfToken || cfg.key)) || '');
    if (token) commonHeaders['X-Sync-Secret'] = token;
    if (authTok) commonHeaders['X-Vault-Auth'] = authTok;

    const createRes = await fetch(`${baseUrl}/api/share/create`, {
      method: 'POST',
      headers: { ...commonHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_id: userK,
        file_name: doc.fileName || doc.name || 'document',
        file_type: doc.fileType || 'application/octet-stream',
        file_size: plainBytes.byteLength,
        chunk_count: chunkCount,
        expires_in_sec: expiresInSec,
        max_downloads: maxDownloads,
        has_password: Boolean(pass),
        salt_b64: saltB64,
      }),
    });
    if (!createRes.ok) {
      const t = await createRes.text();
      throw new Error(t || 'Failed to create share link.');
    }
    const created = (await createRes.json()) as { id: string; expires_at: string };

    for (let i = 0; i < chunkCount; i++) {
      if (statusEl) statusEl.textContent = `Uploading encrypted chunk ${i + 1} of ${chunkCount}...`;
      const start = i * KV_CHUNK_BYTES;
      const end = Math.min(plainBytes.byteLength, start + KV_CHUNK_BYTES);
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const cipherBuf = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv },
        aesKey,
        plainBytes.slice(start, end)
      );
      const packed = new Uint8Array(12 + cipherBuf.byteLength);
      packed.set(iv, 0);
      packed.set(new Uint8Array(cipherBuf), 12);

      const putRes = await fetch(
        `${baseUrl}/api/share/chunk?id=${encodeURIComponent(created.id)}&part=${i}`,
        {
          method: 'PUT',
          headers: { ...commonHeaders, 'Content-Type': 'application/octet-stream' },
          body: packed as BodyInit,
        }
      );
      if (!putRes.ok) throw new Error(`Chunk ${i + 1} upload failed.`);
    }

    const shareUrl = `${window.location.origin}/?share=${encodeURIComponent(created.id)}#${linkKeyB64Url}`;
    const outEl = document.getElementById('share-link-output') as HTMLInputElement | null;
    const resWrap = document.getElementById('share-link-result-wrap');
    const metaEl = document.getElementById('share-link-meta');
    if (outEl) outEl.value = shareUrl;
    if (resWrap) resWrap.style.display = 'block';
    if (metaEl) {
      const limitLabel = maxDownloads === 0 ? 'Unlimited downloads' : `${maxDownloads} download${maxDownloads === 1 ? '' : 's'} max`;
      const expLabel = new Date(created.expires_at).toLocaleString();
      metaEl.textContent = `${limitLabel} · Expires ${expLabel}${pass ? ' · Password required' : ''}`;
    }
    if (statusEl) statusEl.textContent = '';
    showToast('Encrypted share link created!');
  } catch (err: any) {
    if (statusEl) statusEl.textContent = err.message || 'Could not create share link.';
    showToast(err.message || 'Share link error', true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

export async function copyGeneratedShareLink(): Promise<void> {
  const outEl = document.getElementById('share-link-output') as HTMLInputElement | null;
  if (!outEl || !outEl.value) return;
  try {
    await navigator.clipboard.writeText(outEl.value);
    showToast('Share link copied!');
  } catch {
    outEl.select();
    document.execCommand('copy');
    showToast('Share link copied!');
  }
}

let activeSharedMeta: {
  id: string;
  file_name: string;
  file_type: string;
  file_size: number;
  has_password: boolean;
  salt_b64: string;
  chunk_count: number;
  downloads: number;
  max_downloads: number;
  expires_at: string;
  linkKey: string;
} | null = null;

export async function checkAndOpenSharedLinkView(): Promise<boolean> {
  const params = new URLSearchParams(window.location.search);
  const shareId = params.get('share');
  if (!shareId) return false;

  ['gate-signup', 'gate-login', 'gate-reset'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.style.display = 'none';
  });
  const app = document.getElementById('app');
  if (app) app.classList.remove('ready');
  const gate = document.getElementById('gate-share-view');
  const body = document.getElementById('share-view-body');
  if (gate) gate.style.display = 'flex';
  if (!body) return true;

  const linkKey = (window.location.hash || '').replace(/^#/, '').trim();
  if (!linkKey) {
    body.innerHTML =
      '<div style="color:var(--bad); font-weight:600;">Incomplete share link — missing decryption key fragment.</div>';
    return true;
  }

  try {
    const baseUrl = getWorkerBaseUrl();
    const res = await fetch(`${baseUrl}/api/share/meta?id=${encodeURIComponent(shareId)}`);
    if (!res.ok) {
      body.innerHTML =
        '<div style="color:var(--bad); font-weight:600;">This share link was not found or has expired.</div>';
      return true;
    }
    const meta = await res.json();
    if (!meta || !meta.found) {
      body.innerHTML =
        '<div style="color:var(--bad); font-weight:600;">This share link was not found or has expired.</div>';
      return true;
    }
    if (meta.expired || meta.exhausted) {
      body.innerHTML = `<div style="color:var(--bad); font-weight:600;">${
        meta.expired ? 'This share link has expired.' : 'This share link has reached its download limit.'
      }</div>`;
      return true;
    }

    activeSharedMeta = { ...meta, linkKey };
    const remainingText =
      meta.max_downloads > 0
        ? `${Math.max(0, meta.max_downloads - meta.downloads)} of ${meta.max_downloads} downloads remaining`
        : 'Unlimited downloads';
    body.innerHTML = `
      <div style="background:var(--surface-2); border:1px solid var(--border); border-radius:12px; padding:14px; margin-bottom:14px;">
        <div style="font-size:15px; font-weight:700; color:var(--text); word-break:break-word; margin-bottom:4px;">${escapeHtml(meta.file_name)}</div>
        <div style="font-size:12px; color:var(--text-dim);">${formatStorageBytes(meta.file_size)} · ${escapeHtml(remainingText)}</div>
        <div style="font-size:11.5px; color:var(--text-faint); margin-top:4px;">Expires ${escapeHtml(new Date(meta.expires_at).toLocaleString())}</div>
      </div>
      ${
        meta.has_password
          ? `<div class="field" style="margin-bottom:12px;"><label>Link Password</label><input type="password" id="share-view-password" placeholder="Enter password to decrypt"></div>`
          : ''
      }
      <button type="button" class="btn btn-primary btn-block" id="btn-share-download" onclick="downloadSharedLinkFile()">Decrypt & Download File</button>
      <div id="share-view-status" style="margin-top:10px; font-size:12.5px; color:var(--text-dim);"></div>
      <div id="share-view-preview" style="margin-top:12px;"></div>
    `;
  } catch (err: any) {
    body.innerHTML = `<div style="color:var(--bad);">Failed to load share info: ${escapeHtml(err.message || err)}</div>`;
  }
  return true;
}

export async function downloadSharedLinkFile(): Promise<void> {
  if (!activeSharedMeta) return;
  const meta = activeSharedMeta;
  const statusEl = document.getElementById('share-view-status');
  const btn = document.getElementById('btn-share-download') as HTMLButtonElement | null;
  const pass = ((document.getElementById('share-view-password') as HTMLInputElement | null)?.value || '').trim();

  if (meta.has_password && !pass) {
    if (statusEl) statusEl.textContent = 'Please enter the password for this link.';
    return;
  }

  if (btn) btn.disabled = true;
  if (statusEl) statusEl.textContent = 'Downloading & decrypting...';

  try {
    const baseUrl = getWorkerBaseUrl();
    const salt = await base64ToBuffer(meta.salt_b64);
    const secret = pass ? `${meta.linkKey}:${pass}` : meta.linkKey;
    const aesKey = await deriveVaultKey(secret, salt);

    const plainChunks: Uint8Array[] = [];
    for (let i = 0; i < meta.chunk_count; i++) {
      const res = await fetch(`${baseUrl}/api/share/chunk?id=${encodeURIComponent(meta.id)}&part=${i}`);
      if (!res.ok) {
        const msg = res.status === 410 ? 'This link has expired or reached its limit.' : 'Failed to fetch encrypted file.';
        throw new Error(msg);
      }
      const packed = new Uint8Array(await res.arrayBuffer());
      const iv = packed.slice(0, 12);
      const ct = packed.slice(12);
      let plainBuf: ArrayBuffer;
      try {
        plainBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, aesKey, ct);
      } catch {
        throw new Error('Incorrect password or invalid decryption key.');
      }
      plainChunks.push(new Uint8Array(plainBuf));
    }

    const consumeRes = await fetch(`${baseUrl}/api/share/consume?id=${encodeURIComponent(meta.id)}`, {
      method: 'POST',
    });
    if (!consumeRes.ok) {
      throw new Error('Download limit reached or link expired.');
    }

    const blob = new Blob(plainChunks as BlobPart[], { type: meta.file_type || 'application/octet-stream' });
    const blobUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = blobUrl;
    a.download = meta.file_name || 'document';
    document.body.appendChild(a);
    a.click();
    a.remove();

    const previewEl = document.getElementById('share-view-preview');
    if (previewEl && meta.file_type && meta.file_type.startsWith('image/')) {
      previewEl.innerHTML = `<img src="${blobUrl}" alt="${escapeHtml(meta.file_name)}" style="max-width:100%; max-height:240px; border-radius:10px; border:1px solid var(--border); display:block; margin:0 auto;">`;
    }
    if (statusEl) statusEl.textContent = '✓ Decrypted and downloaded successfully!';
  } catch (err: any) {
    if (statusEl) statusEl.textContent = err.message || 'Download failed.';
  } finally {
    if (btn) btn.disabled = false;
  }
}
