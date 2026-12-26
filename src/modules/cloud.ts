import type { CloudConfig, VaultDoc } from '../types/vault';
import {
  computeVaultAuthToken,
  decryptBinaryFromCloud,
  decryptVaultPayload,
  encryptBinaryForCloud,
  encryptVaultPayload,
  sha256,
} from './crypto';
import {
  DEFAULT_CF_WORKER,
  formatStorageBytes,
  KV_CHUNK_BYTES,
  LS_CLOUD_CONFIG,
  LS_DEVICE_ID,
  LS_LAST_SYNC,
  LS_REMEMBER,
  LS_SESSION,
  MAX_KV_FILE_BYTES,
} from './icons';
import {
  getActiveUserKey,
  getDeletedDocIds,
  getUsers,
  runtime,
  saveDeletedDocIds,
  saveUsers,
  setBodyModalLock,
  showToast,
  state,
  uiHooks,
  unmarkDocIdDeleted,
  userKey,
} from './state';
import {
  buildCloudSyncPayload,
  buildKvManifestDocs,
  dbGetAllDocs,
  dbPutDoc,
  docToRawBytes,
  getCloudConfig,
  getDocSizeBytes,
  getUserFolders,
  hydrateDocWithBytes,
  isCloudConfigured,
  loadDocs,
  reconcileWithCloudDocs,
  saveCloudConfig,
  saveTrash,
} from './storage';

export interface CloudVaultMeta {
  encryptedData: any;
  rev: number;
  docCount: number;
  updatedAt: string | null;
}

export type CloudPushResult =
  | { ok: true; rev: number; conflict?: false }
  | { ok: false; conflict: true; code: string; serverRev: number };

async function fetchWithRetry(
  url: string,
  init: RequestInit = {},
  attempts = 3,
  timeoutMs = 45000
): Promise<Response> {
  let lastErr: unknown = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { ...init, signal: controller.signal });
      clearTimeout(timeoutId);
      const shouldRetry = res.status === 429 || res.status >= 500;
      if (!shouldRetry || attempt === attempts) {
        return res;
      }
      await new Promise((r) => setTimeout(r, 600 * attempt));
    } catch (err) {
      clearTimeout(timeoutId);
      lastErr = err;
      if (attempt === attempts) throw err;
      await new Promise((r) => setTimeout(r, 600 * attempt));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('Network request failed');
}

export async function probeCloudR2Status(): Promise<void> {
  try {
    const cfg = getCloudConfig();
    const baseUrl = String((cfg && (cfg.cfUrl || cfg.url)) || DEFAULT_CF_WORKER).replace(/\/+$/, '');
    const res = await fetch(`${baseUrl}/health`);
    if (res.ok) {
      const data = await res.json();
      runtime.isCloudR2Available = !!data.r2_bound;
      uiHooks.updateStorageWidget();
    }
  } catch {}
}

export async function checkCloudflareAccountExists(
  cfg: CloudConfig,
  userKeyStr: string
): Promise<boolean> {
  const baseUrl = String((cfg && (cfg.cfUrl || cfg.url)) || DEFAULT_CF_WORKER).replace(/\/+$/, '');
  const endpoint = `${baseUrl}/api/vault?user_id=${encodeURIComponent(userKeyStr)}&check_exists=1`;
  const headers: Record<string, string> = {};
  const token = String((cfg && (cfg.cfToken || cfg.key)) || '');
  if (token) headers['X-Sync-Secret'] = token;
  try {
    const res = await fetch(endpoint, { headers });
    if (!res.ok) return false;
    const data = await res.json();
    return !!(data && data.found);
  } catch {
    return false;
  }
}

export async function syncR2LargeDoc(doc: VaultDoc): Promise<boolean> {
  if (!runtime.isCloudR2Available || !runtime.currentUser || !(doc && doc.fileBlob instanceof Blob)) {
    return false;
  }
  if (doc.r2Key) return true;
  try {
    const cfg = getCloudConfig();
    const baseUrl = String((cfg && (cfg.cfUrl || cfg.url)) || DEFAULT_CF_WORKER).replace(/\/+$/, '');
    const userK = getActiveUserKey()!;
    const authToken = await computeVaultAuthToken(userK, runtime.currentUser.passHash);
    const headers: Record<string, string> = { 'Content-Type': 'application/octet-stream' };
    const token = String((cfg && (cfg.cfToken || cfg.key)) || '');
    if (token) headers['X-Sync-Secret'] = token;
    if (authToken) headers['X-Vault-Auth'] = authToken;
    const buf = await doc.fileBlob.arrayBuffer();
    const res = await fetch(
      `${baseUrl}/api/r2/file?user_id=${encodeURIComponent(userK)}&file_id=${encodeURIComponent(doc.id)}`,
      {
        method: 'PUT',
        headers,
        body: buf,
      }
    );
    if (res.ok) {
      doc.r2Key = doc.id;
      await dbPutDoc(doc);
      return true;
    }
  } catch (e) {
    console.warn('R2 large-file upload note:', e);
  }
  return false;
}

/* --- Resumable Upload Progress Queue (Pause / Resume / Retry) --- */
interface UploadTask {
  docId: string;
  name: string;
  totalBytes: number;
  uploadedBytes: number;
  chunkCount: number;
  completedChunks: Set<number>;
  status: 'uploading' | 'paused' | 'failed' | 'done';
  speedBps: number;
  error?: string;
  startedAt: number;
  activeXhr?: XMLHttpRequest | null;
  pauseRequested?: boolean;
  lastLoaded: number;
  lastTime: number;
}

const uploadTasks = new Map<string, UploadTask>();

function renderUploadQueueUI(): void {
  const host = document.getElementById('cs-upload-queue');
  if (!host) return;
  const items = Array.from(uploadTasks.values());
  if (items.length === 0) {
    host.style.display = 'none';
    host.innerHTML = '';
    return;
  }
  host.style.display = 'flex';
  host.innerHTML = items
    .map((t) => {
      const pct = t.totalBytes > 0 ? Math.min(100, Math.round((t.uploadedBytes / t.totalBytes) * 100)) : 0;
      const speedTxt =
        t.status === 'uploading' && t.speedBps > 0
          ? `${(t.speedBps / (1024 * 1024)).toFixed(1)} MB/s`
          : t.status === 'paused'
            ? 'Paused'
            : t.status === 'failed'
              ? 'Failed'
              : t.status === 'done'
                ? 'Synced'
                : 'Uploading...';
      const statusCls = t.status === 'done' ? 'ok' : t.status === 'failed' ? 'bad' : t.status === 'paused' ? 'warn' : '';
      const controls =
        t.status === 'uploading'
          ? `<button type="button" class="cs-uq-btn" onclick="pauseCloudUpload('${t.docId}')">Pause</button>`
          : t.status === 'paused'
            ? `<button type="button" class="cs-uq-btn primary" onclick="resumeCloudUpload('${t.docId}')">Resume</button>`
            : t.status === 'failed'
              ? `<button type="button" class="cs-uq-btn primary" onclick="retryCloudUpload('${t.docId}')">Retry</button>`
              : '';
      return `
        <div class="cs-uq-item ${statusCls}">
          <div class="cs-uq-top">
            <span class="cs-uq-name" title="${t.name.replace(/"/g, '&quot;')}">${t.name.replace(/</g, '&lt;')}</span>
            <span class="cs-uq-pct">${pct}%</span>
          </div>
          <div class="cs-uq-bar"><div class="cs-uq-fill" style="width:${pct}%"></div></div>
          <div class="cs-uq-foot">
            <span class="cs-uq-meta">${formatStorageBytes(t.uploadedBytes)} / ${formatStorageBytes(t.totalBytes)} · ${speedTxt}</span>
            <div class="cs-uq-actions">
              ${controls}
              <button type="button" class="cs-uq-btn" onclick="dismissCloudUpload('${t.docId}')" aria-label="Dismiss">✕</button>
            </div>
          </div>
        </div>`;
    })
    .join('');
}

function putKvChunkWithProgress(
  endpoint: string,
  headers: Record<string, string>,
  body: Uint8Array,
  onProgress: (loaded: number) => void,
  task: UploadTask | null
): Promise<{ ok: boolean; status: number; aborted: boolean }> {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    if (task) task.activeXhr = xhr;
    xhr.open('PUT', endpoint);
    Object.entries(headers).forEach(([k, v]) => xhr.setRequestHeader(k, v));
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(e.loaded);
    };
    xhr.onload = () => {
      if (task && task.activeXhr === xhr) task.activeXhr = null;
      resolve({ ok: xhr.status >= 200 && xhr.status < 300, status: xhr.status, aborted: false });
    };
    xhr.onerror = () => {
      if (task && task.activeXhr === xhr) task.activeXhr = null;
      resolve({ ok: false, status: 0, aborted: false });
    };
    xhr.onabort = () => {
      if (task && task.activeXhr === xhr) task.activeXhr = null;
      resolve({ ok: false, status: 0, aborted: true });
    };
    xhr.send(body as unknown as XMLHttpRequestBodyInit);
  });
}

export function pauseCloudUpload(docId: string): void {
  const t = uploadTasks.get(docId);
  if (!t || t.status !== 'uploading') return;
  t.pauseRequested = true;
  t.status = 'paused';
  t.speedBps = 0;
  if (t.activeXhr) {
    try {
      t.activeXhr.abort();
    } catch {}
  }
  renderUploadQueueUI();
}

export async function resumeCloudUpload(docId: string): Promise<void> {
  const t = uploadTasks.get(docId);
  const doc = (state.docs || []).find((d) => d.id === docId);
  if (!doc || !runtime.currentUser) {
    uploadTasks.delete(docId);
    renderUploadQueueUI();
    return;
  }
  if (t) {
    t.pauseRequested = false;
    t.status = 'uploading';
    t.error = undefined;
    renderUploadQueueUI();
  }
  const cfg = getCloudConfig();
  const userK = getActiveUserKey();
  if (!userK) return;
  const ok = await uploadKvCloudFile(cfg, userK, doc, runtime.currentUser.passHash);
  if (ok) {
    await syncVaultToCloud(true, { force: true });
  }
}

export async function retryCloudUpload(docId: string): Promise<void> {
  await resumeCloudUpload(docId);
}

export function dismissCloudUpload(docId: string): void {
  const t = uploadTasks.get(docId);
  if (t && t.status === 'uploading' && t.activeXhr) {
    t.pauseRequested = true;
    try {
      t.activeXhr.abort();
    } catch {}
  }
  uploadTasks.delete(docId);
  renderUploadQueueUI();
}

/* --- Per-File Encrypted Cloudflare KV Engine (Chunked up to 100 MB in 1 GB Free Tier) --- */
export async function uploadKvCloudFile(
  cfg: CloudConfig,
  userKeyStr: string,
  doc: VaultDoc,
  passHash: string,
  explicitAuthToken?: string,
  prevAuthToken?: string
): Promise<boolean> {
  if (!doc || !doc.id || !passHash) return false;
  const docSize = getDocSizeBytes(doc);
  if (docSize > MAX_KV_FILE_BYTES) return false;

  const targetKvId = doc.kvFileId || doc.id;
  const sig = doc.fileHash || `${targetKvId}:${docSize}:${doc.fileName || ''}`;
  if (!prevAuthToken && doc.kvStored && doc.kvFileId === targetKvId && doc.kvSyncedHash === sig) {
    return true;
  }
  const hasLocalBytes = Boolean(doc.fileDataUrl || doc.dataUrl || doc.fileBlob instanceof Blob);
  if (!prevAuthToken && doc.kvStored && doc.kvFileId === targetKvId && !hasLocalBytes) {
    return true; // Cloud-backed lazy doc already resides in KV
  }

  const baseUrl = String((cfg && (cfg.cfUrl || cfg.url)) || DEFAULT_CF_WORKER).replace(/\/+$/, '');
  const headers: Record<string, string> = { 'Content-Type': 'application/octet-stream' };
  const token = String((cfg && (cfg.cfToken || cfg.key)) || '');
  if (token) headers['X-Sync-Secret'] = token;
  const authTok = explicitAuthToken || (await computeVaultAuthToken(userKeyStr, passHash));
  if (authTok) headers['X-Vault-Auth'] = authTok;
  if (prevAuthToken) headers['X-Vault-Auth-Prev'] = prevAuthToken;

  const trackInQueue = docSize >= 1024 * 1024 || uploadTasks.has(doc.id);
  let task: UploadTask | null = null;
  if (trackInQueue) {
    task = uploadTasks.get(doc.id) || {
      docId: doc.id,
      name: doc.fileName || doc.name || 'file',
      totalBytes: docSize,
      uploadedBytes: 0,
      chunkCount: Math.max(1, Math.ceil(docSize / KV_CHUNK_BYTES)),
      completedChunks: new Set<number>(),
      status: 'uploading',
      speedBps: 0,
      startedAt: Date.now(),
      lastLoaded: 0,
      lastTime: Date.now(),
    };
    task.status = 'uploading';
    task.pauseRequested = false;
    task.error = undefined;
    uploadTasks.set(doc.id, task);
    renderUploadQueueUI();
  }

  const updateProgress = (completedBytesBefore: number, chunkLoaded: number) => {
    if (!task) return;
    const now = Date.now();
    const totalLoaded = Math.min(task.totalBytes, completedBytesBefore + chunkLoaded);
    const dt = (now - task.lastTime) / 1000;
    if (dt >= 0.25) {
      const inst = (totalLoaded - task.lastLoaded) / dt;
      task.speedBps = inst > 0 ? inst : task.speedBps;
      task.lastLoaded = totalLoaded;
      task.lastTime = now;
    }
    task.uploadedBytes = totalLoaded;
    renderUploadQueueUI();
  };

  let chunkCount = 1;
  try {
    let totalBytes = 0;
    let rawAll: Uint8Array | null = null;
    if (doc.fileBlob instanceof Blob) {
      totalBytes = doc.fileBlob.size;
    } else {
      rawAll = await docToRawBytes(doc);
      totalBytes = rawAll ? rawAll.byteLength : 0;
    }
    if (totalBytes === 0 || totalBytes > MAX_KV_FILE_BYTES) {
      if (task) {
        uploadTasks.delete(doc.id);
        renderUploadQueueUI();
      }
      return false;
    }

    chunkCount = totalBytes <= KV_CHUNK_BYTES ? 1 : Math.ceil(totalBytes / KV_CHUNK_BYTES);
    if (task) {
      task.totalBytes = totalBytes;
      task.chunkCount = chunkCount;
    }

    for (let i = 0; i < chunkCount; i++) {
      if (task && task.pauseRequested) return false;
      if (task && task.completedChunks.has(i)) continue;

      const start = i * KV_CHUNK_BYTES;
      const end = Math.min(totalBytes, start + KV_CHUNK_BYTES);
      const plain =
        doc.fileBlob instanceof Blob
          ? new Uint8Array(await doc.fileBlob.slice(start, end).arrayBuffer())
          : rawAll!.slice(start, end);
      const encryptedBytes = await encryptBinaryForCloud(plain, passHash);
      const partId = chunkCount === 1 ? targetKvId : `${targetKvId}.part${i}`;
      const endpoint = `${baseUrl}/api/kv/file?user_id=${encodeURIComponent(userKeyStr)}&file_id=${encodeURIComponent(partId)}`;

      const completedBefore = start;
      const ratio = plain.byteLength / Math.max(1, encryptedBytes.byteLength);
      const res = await putKvChunkWithProgress(
        endpoint,
        headers,
        encryptedBytes,
        (loaded) => updateProgress(completedBefore, loaded * ratio),
        task
      );
      if (res.aborted || (task && task.pauseRequested)) {
        if (task) {
          task.status = 'paused';
          task.speedBps = 0;
          renderUploadQueueUI();
        }
        return false;
      }
      if (!res.ok) {
        if (task) {
          task.status = 'failed';
          task.speedBps = 0;
          task.error = `HTTP ${res.status || 'network'}`;
          renderUploadQueueUI();
        }
        return false;
      }
      if (task) {
        task.completedChunks.add(i);
        task.uploadedBytes = end;
        renderUploadQueueUI();
      }
    }
  } catch (err) {
    console.warn('KV file upload failed:', doc.id, err);
    if (task && !task.pauseRequested) {
      task.status = 'failed';
      task.speedBps = 0;
      renderUploadQueueUI();
    }
    return false;
  }

  if (task) {
    task.status = 'done';
    task.uploadedBytes = task.totalBytes;
    task.speedBps = 0;
    renderUploadQueueUI();
    setTimeout(() => {
      const cur = uploadTasks.get(doc.id);
      if (cur && cur.status === 'done') {
        uploadTasks.delete(doc.id);
        renderUploadQueueUI();
      }
    }, 3500);
  }

  doc.kvFileId = targetKvId;
  doc.kvStored = true;
  doc.kvChunkCount = chunkCount;
  doc.kvSyncedHash = sig;
  doc.localOnly = false;
  await dbPutDoc(doc, passHash);
  return true;
}

export async function downloadKvCloudFile(
  cfg: CloudConfig,
  userKeyStr: string,
  fileId: string,
  passHash: string,
  explicitAuthToken?: string,
  chunkCount = 1
): Promise<Blob | null> {
  if (!fileId || !passHash) return null;
  const baseUrl = String((cfg && (cfg.cfUrl || cfg.url)) || DEFAULT_CF_WORKER).replace(/\/+$/, '');
  const headers: Record<string, string> = {};
  const token = String((cfg && (cfg.cfToken || cfg.key)) || '');
  if (token) headers['X-Sync-Secret'] = token;
  const authTok = explicitAuthToken || (await computeVaultAuthToken(userKeyStr, passHash));
  if (authTok) headers['X-Vault-Auth'] = authTok;

  const totalParts = Math.max(1, Number(chunkCount) || 1);
  if (totalParts === 1) {
    const endpoint = `${baseUrl}/api/kv/file?user_id=${encodeURIComponent(userKeyStr)}&file_id=${encodeURIComponent(fileId)}`;
    const res = await fetchWithRetry(endpoint, { method: 'GET', headers }, 3, 45000);
    if (!res.ok) return null;
    const buf = await res.arrayBuffer();
    const plainBytes = await decryptBinaryFromCloud(buf, passHash);
    return new Blob([plainBytes as BlobPart]);
  }

  const parts: Array<Uint8Array | null> = new Array(totalParts).fill(null);
  let nextIdx = 0;
  let failed = false;
  const workerCount = Math.min(2, totalParts);
  const runWorker = async () => {
    while (!failed && nextIdx < totalParts) {
      const idx = nextIdx++;
      const partId = `${fileId}.part${idx}`;
      const endpoint = `${baseUrl}/api/kv/file?user_id=${encodeURIComponent(userKeyStr)}&file_id=${encodeURIComponent(partId)}`;
      try {
        const res = await fetchWithRetry(endpoint, { method: 'GET', headers }, 3, 45000);
        if (!res.ok) {
          failed = true;
          return;
        }
        const buf = await res.arrayBuffer();
        parts[idx] = await decryptBinaryFromCloud(buf, passHash);
      } catch {
        failed = true;
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  if (failed || parts.some((p) => !p)) return null;
  return new Blob(parts as BlobPart[]);
}

export async function deleteKvCloudFile(fileId: string, chunkCount = 1): Promise<void> {
  if (!fileId || !runtime.currentUser) return;
  const cfg = getCloudConfig();
  const prov =
    cfg.provider ||
    (cfg.cfUrl ? 'cloudflare' : cfg.url && cfg.url.includes('supabase') ? 'supabase' : 'cloudflare');
  if (prov !== 'cloudflare') return;

  try {
    const userK = getActiveUserKey();
    if (!userK) return;
    const baseUrl = String((cfg && (cfg.cfUrl || cfg.url)) || DEFAULT_CF_WORKER).replace(/\/+$/, '');
    const headers: Record<string, string> = {};
    const token = String((cfg && (cfg.cfToken || cfg.key)) || '');
    if (token) headers['X-Sync-Secret'] = token;
    const authTok = runtime.currentUser.passHash
      ? await computeVaultAuthToken(userK, runtime.currentUser.passHash)
      : '';
    if (authTok) headers['X-Vault-Auth'] = authTok;

    const totalParts = Math.max(1, Number(chunkCount) || 1);
    const keysToDelete: string[] = [fileId];
    if (totalParts > 1) {
      for (let i = 0; i < totalParts; i++) {
        keysToDelete.push(`${fileId}.part${i}`);
      }
    }
    for (const key of keysToDelete) {
      try {
        await fetch(
          `${baseUrl}/api/kv/file?user_id=${encodeURIComponent(userK)}&file_id=${encodeURIComponent(key)}`,
          { method: 'DELETE', headers }
        );
      } catch {}
    }
  } catch {}
}

export async function hydrateCloudDocsFromKv(
  cfg: CloudConfig,
  userKeyStr: string,
  cloudDocs: VaultDoc[],
  passHash: string,
  explicitAuthToken?: string
): Promise<VaultDoc[]> {
  if (!Array.isArray(cloudDocs) || cloudDocs.length === 0) return [];
  const localDocs = (await dbGetAllDocs(userKeyStr, passHash)) || [];
  const localMap = new Map<string, VaultDoc>(localDocs.map((d) => [d.id, d]));

  const out: VaultDoc[] = new Array(cloudDocs.length);
  const toDownload: Array<{ idx: number; doc: VaultDoc }> = [];

  for (let i = 0; i < cloudDocs.length; i++) {
    const doc = cloudDocs[i];
    if (!doc) continue;
    if (doc.fileDataUrl || doc.dataUrl || doc.fileBlob instanceof Blob || !doc.kvFileId) {
      out[i] = doc;
      continue;
    }

    const localMatch = localMap.get(doc.id);
    if (
      localMatch &&
      (localMatch.fileDataUrl || localMatch.fileBlob instanceof Blob) &&
      (!doc.kvSyncedHash ||
        localMatch.kvSyncedHash === doc.kvSyncedHash ||
        getDocSizeBytes(localMatch) === getDocSizeBytes(doc))
    ) {
      out[i] = {
        ...doc,
        fileDataUrl: localMatch.fileDataUrl || null,
        fileBlob: localMatch.fileBlob || null,
        pdfThumbnail: localMatch.pdfThumbnail || doc.pdfThumbnail,
        videoThumbnail: localMatch.videoThumbnail || doc.videoThumbnail,
        localOnly: false,
      };
      continue;
    }

    toDownload.push({ idx: i, doc });
  }

  let nextPtr = 0;
  const concurrency = Math.min(2, toDownload.length);
  const runWorker = async () => {
    while (nextPtr < toDownload.length) {
      const task = toDownload[nextPtr++];
      try {
        const blob = await downloadKvCloudFile(
          cfg,
          userKeyStr,
          task.doc.kvFileId!,
          passHash,
          explicitAuthToken,
          task.doc.kvChunkCount || 1
        );
        if (blob) {
          out[task.idx] = await hydrateDocWithBytes(task.doc, blob);
          continue;
        }
      } catch (err) {
        console.warn('Could not hydrate KV file:', task.doc.id, err);
      }
      out[task.idx] = task.doc;
    }
  };
  if (concurrency > 0) {
    await Promise.all(Array.from({ length: concurrency }, () => runWorker()));
  }
  return out.filter(Boolean);
}

const AUTO_HYDRATE_MAX_BYTES = 5 * 1024 * 1024; // Auto-hydrate <=5MB files in background; larger videos stay lazy on-demand
const docHydrationInFlight = new Map<string, Promise<VaultDoc | null>>();

export async function ensureDocHydrated(doc: VaultDoc | null | undefined): Promise<VaultDoc | null> {
  if (!doc) return null;
  if (doc.fileDataUrl || doc.dataUrl || doc.fileBlob instanceof Blob) return doc;
  if (!doc.kvStored || !doc.kvFileId || !runtime.currentUser) return doc;

  const existingTask = docHydrationInFlight.get(doc.id);
  if (existingTask) return existingTask;

  const task = (async (): Promise<VaultDoc | null> => {
    try {
      const cfg = getCloudConfig();
      const userK = getActiveUserKey() || doc.userKey;
      const passHash = runtime.currentUser?.passHash;
      if (!userK || !passHash) return doc;
      const blob = await downloadKvCloudFile(
        cfg,
        userK,
        doc.kvFileId!,
        passHash,
        undefined,
        doc.kvChunkCount || 1
      );
      if (!blob) return doc;
      const hydrated = await hydrateDocWithBytes(doc, blob);
      doc.fileDataUrl = hydrated.fileDataUrl || null;
      doc.fileBlob = hydrated.fileBlob || null;
      doc.localOnly = false;
      doc.userKey = userK;

      // Sync the live matching entry in state.docs / state.trash
      const liveMatch =
        (state.docs || []).find((d) => d.id === doc.id) ||
        (state.trash || []).find((d) => d.id === doc.id);
      if (liveMatch && liveMatch !== doc) {
        liveMatch.fileDataUrl = doc.fileDataUrl;
        liveMatch.fileBlob = doc.fileBlob;
        liveMatch.localOnly = false;
      }

      try {
        await dbPutDoc(doc, passHash);
      } catch (dbErr) {
        console.warn('IndexedDB cache write skipped after hydration:', doc.id, dbErr);
      }
      return doc;
    } catch (err) {
      console.warn('On-demand hydration failed:', doc.id, err);
      return doc;
    } finally {
      docHydrationInFlight.delete(doc.id);
    }
  })();

  docHydrationInFlight.set(doc.id, task);
  return task;
}

export function hydrateCloudDocsInBackground(
  cfg: CloudConfig,
  userKeyStr: string,
  docs: VaultDoc[],
  passHash: string,
  explicitAuthToken?: string
): void {
  if (!Array.isArray(docs) || docs.length === 0 || !passHash) return;
  const targets = docs
    .filter(
      (d) =>
        d &&
        d.kvStored &&
        d.kvFileId &&
        !d.fileDataUrl &&
        !d.dataUrl &&
        !(d.fileBlob instanceof Blob) &&
        getDocSizeBytes(d) > 0 &&
        getDocSizeBytes(d) <= AUTO_HYDRATE_MAX_BYTES
    )
    .sort((a, b) => getDocSizeBytes(a) - getDocSizeBytes(b));

  if (targets.length === 0) return;

  let nextIdx = 0;
  let completedSinceRender = 0;
  const concurrency = Math.min(2, targets.length);

  const runWorker = async () => {
    while (nextIdx < targets.length) {
      if (!runtime.currentUser || getActiveUserKey() !== userKeyStr) return;
      const doc = targets[nextIdx++];
      if (doc.fileDataUrl || doc.fileBlob instanceof Blob) continue;
      if (docHydrationInFlight.has(doc.id)) continue;

      try {
        const blob = await downloadKvCloudFile(
          cfg,
          userKeyStr,
          doc.kvFileId!,
          passHash,
          explicitAuthToken,
          doc.kvChunkCount || 1
        );
        if (!blob || !runtime.currentUser || getActiveUserKey() !== userKeyStr) continue;
        const hydrated = await hydrateDocWithBytes(doc, blob);
        const liveDoc = (state.docs || []).find((d) => d.id === doc.id) || doc;
        liveDoc.fileDataUrl = hydrated.fileDataUrl || null;
        liveDoc.fileBlob = hydrated.fileBlob || null;
        liveDoc.localOnly = false;
        liveDoc.userKey = userKeyStr;
        try {
          await dbPutDoc(liveDoc, passHash);
        } catch {}
        completedSinceRender++;
        if (completedSinceRender >= 2) {
          completedSinceRender = 0;
          uiHooks.render();
        }
      } catch (err) {
        console.warn('Background KV hydration skipped:', doc.id, err);
      }
    }
  };

  void Promise.all(Array.from({ length: concurrency }, () => runWorker())).then(() => {
    if (runtime.currentUser && getActiveUserKey() === userKeyStr && completedSinceRender > 0) {
      uiHooks.render();
    }
  });
}

export async function pushToCloudflare(
  cfg: CloudConfig,
  userKeyStr: string,
  encryptedData: unknown,
  explicitAuthToken?: string,
  prevAuthToken?: string,
  meta?: { baseRev?: number | null; docCount?: number; allowShrink?: boolean }
): Promise<CloudPushResult> {
  const baseUrl = String(cfg.cfUrl || cfg.url || DEFAULT_CF_WORKER).replace(/\/+$/, '');
  const endpoint = `${baseUrl}/api/vault`;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const token = String(cfg.cfToken || cfg.key || '');
  if (token) headers['X-Sync-Secret'] = token;
  const authTok =
    explicitAuthToken ||
    (runtime.currentUser && runtime.currentUser.passHash
      ? await computeVaultAuthToken(userKeyStr, runtime.currentUser.passHash)
      : '');
  if (authTok) headers['X-Vault-Auth'] = authTok;
  if (prevAuthToken) headers['X-Vault-Auth-Prev'] = prevAuthToken;

  const bodyObj: Record<string, unknown> = {
    user_id: userKeyStr,
    encrypted_data: encryptedData,
    updated_at: new Date().toISOString(),
  };
  if (meta) {
    if (typeof meta.baseRev === 'number') bodyObj.base_rev = meta.baseRev;
    if (typeof meta.docCount === 'number') bodyObj.doc_count = meta.docCount;
    if (meta.allowShrink) bodyObj.allow_shrink = true;
  }

  try {
    const res = await fetchWithRetry(
      endpoint,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(bodyObj),
      },
      2,
      90000
    );

    if (res.status === 409) {
      let parsed: any = {};
      try {
        parsed = await res.json();
      } catch {}
      return {
        ok: false,
        conflict: true,
        code: String(parsed.code || 'REV_CONFLICT'),
        serverRev: Number(parsed.server_rev || 0),
      };
    }

    if (!res.ok) {
      const errText = await res.text();
      let msg = errText;
      try {
        const parsed = JSON.parse(errText);
        if (parsed.error) msg = parsed.error;
      } catch {}
      throw new Error(`Cloudflare Worker Error (${res.status}): ${msg}`);
    }
    const data = await res.json().catch(() => ({}));
    return { ok: true, rev: Number((data && data.rev) || 0) };
  } catch (err: any) {
    if (err?.name === 'AbortError') {
      throw new Error(
        'Cloudflare Worker request timed out. The network connection is slow or the file payload is large. Please try syncing again.'
      );
    }
    throw err;
  }
}

export async function pullFromCloudflareWithMeta(
  cfg: CloudConfig,
  userKeyStr: string,
  explicitAuthToken?: string,
  endpointPath = '/api/vault'
): Promise<CloudVaultMeta | null> {
  const baseUrl = String((cfg && (cfg.cfUrl || cfg.url)) || DEFAULT_CF_WORKER).replace(/\/+$/, '');
  const endpoint = `${baseUrl}${endpointPath}?user_id=${encodeURIComponent(userKeyStr)}`;
  const headers: Record<string, string> = {};
  const token = String((cfg && (cfg.cfToken || cfg.key)) || '');
  if (token) headers['X-Sync-Secret'] = token;
  const authTok =
    explicitAuthToken ||
    (runtime.currentUser && runtime.currentUser.passHash
      ? await computeVaultAuthToken(userKeyStr, runtime.currentUser.passHash)
      : '');
  if (authTok) headers['X-Vault-Auth'] = authTok;

  let res: Response;
  try {
    res = await fetchWithRetry(endpoint, { method: 'GET', headers }, 2, 30000);
  } catch (err: any) {
    if (err && err.name === 'AbortError') {
      throw new Error('Cloud verification timed out after 30s.');
    }
    throw err;
  }
  if (!res.ok) {
    if (res.status === 404) return null;
    const errText = await res.text();
    let msg = errText;
    try {
      const parsed = JSON.parse(errText);
      if (parsed.error) msg = parsed.error;
    } catch {}
    throw new Error(`Cloudflare Worker Error (${res.status}): ${msg}`);
  }
  const data = await res.json();
  if (!data || !data.found) {
    return null;
  }
  return {
    encryptedData: data.encrypted_data,
    rev: Number(data.rev || 0),
    docCount: Number(data.doc_count || 0),
    updatedAt: data.updated_at || null,
  };
}

export async function pullFromCloudflare(
  cfg: CloudConfig,
  userKeyStr: string,
  explicitAuthToken?: string,
  endpointPath = '/api/vault'
): Promise<any> {
  const meta = await pullFromCloudflareWithMeta(cfg, userKeyStr, explicitAuthToken, endpointPath);
  return meta ? meta.encryptedData : null;
}

export async function testCloudflareConnection(): Promise<void> {
  const url = (document.getElementById('cfg-cf-url') as HTMLInputElement).value.trim();
  const token = (document.getElementById('cfg-cf-token') as HTMLInputElement).value.trim();
  const btn = document.getElementById('btn-test-cf');
  if (!url) {
    showToast('Please enter the Cloudflare Worker URL first', true);
    return;
  }
  btn?.classList.add('loading');
  try {
    const baseUrl = url.replace(/\/+$/, '');
    const headers: Record<string, string> = {};
    if (token) headers['X-Sync-Secret'] = token;
    const res = await fetch(`${baseUrl}/health`, { headers });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    btn?.classList.remove('loading');
    alert(
      `✅ Cloudflare Connection Successful!\n\nStatus: ${data.status}\nStorage: ${
        data.storage_type || 'Active'
      }\nService: ${data.service}`
    );
  } catch (e: any) {
    btn?.classList.remove('loading');
    alert(
      `❌ Cloudflare connection failed: ${e.message}\n\nEnsure the Cloudflare Worker is deployed and URL is correct.`
    );
  }
}

/* --- Storage Persistence Helper --- */
export async function requestPersistentStorage(): Promise<boolean> {
  if (navigator.storage && navigator.storage.persist) {
    try {
      const isPersisted = await navigator.storage.persist();
      await updatePersistenceUI(isPersisted);
      return isPersisted;
    } catch (e) {
      console.warn('Storage persist request:', e);
    }
  }
  return false;
}

export async function enableStoragePersistence(): Promise<void> {
  const granted = await requestPersistentStorage();
  if (granted) {
    showToast('Storage persistence granted! Protected against cache clearing.');
  } else {
    showToast('Storage persistence is already managed by your browser.');
  }
}

export async function updatePersistenceUI(isPersisted?: boolean): Promise<void> {
  const textEl = document.getElementById('storage-persist-text');
  const btn = document.getElementById('btn-request-persist');
  if (navigator.storage && navigator.storage.persisted) {
    if (isPersisted === undefined) isPersisted = await navigator.storage.persisted();
  }
  if (textEl && btn) {
    if (isPersisted) {
      textEl.textContent = '✅ Secured: Data is protected against automatic browser eviction.';
      (btn as HTMLElement).style.display = 'none';
    } else {
      textEl.textContent = 'Prevents the browser from automatically evicting your local cache';
      (btn as HTMLElement).style.display = 'inline-flex';
    }
  }
}

/* --- Supabase REST Client Methods --- */
export async function pushToSupabase(
  cfg: CloudConfig,
  userKeyStr: string,
  encryptedData: unknown
): Promise<boolean> {
  const baseUrl = String(cfg.url || '').replace(/\/+$/, '');
  const endpoint = `${baseUrl}/rest/v1/keepsafe_vault`;
  const key = String(cfg.key || '');
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates',
    },
    body: JSON.stringify([
      {
        user_id: userKeyStr,
        encrypted_data: JSON.stringify(encryptedData),
        updated_at: new Date().toISOString(),
      },
    ]),
  });
  if (!res.ok) {
    const errText = await res.text();
    if (res.status === 404 || errText.includes('does not exist')) {
      throw new Error('SQL table not yet created in Supabase. Follow SQL guide below.');
    }
    throw new Error(`Supabase Error (${res.status}): ${errText}`);
  }
  return true;
}

export async function pullFromSupabase(cfg: CloudConfig, userKeyStr: string): Promise<any> {
  const baseUrl = String(cfg.url || '').replace(/\/+$/, '');
  const endpoint = `${baseUrl}/rest/v1/keepsafe_vault?user_id=eq.${encodeURIComponent(
    userKeyStr
  )}&select=*`;
  const key = String(cfg.key || '');
  const res = await fetch(endpoint, {
    method: 'GET',
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
    },
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Supabase Error (${res.status}): ${errText}`);
  }
  const rows = await res.json();
  if (!rows || rows.length === 0) {
    return null;
  }
  return JSON.parse(rows[0].encrypted_data);
}

/* --- UI Modal Handlers --- */
export function switchCloudProvider(prov: string): void {
  runtime.currentCloudProvider = prov;
  document.getElementById('prov-btn-cf')?.classList.toggle('active', prov === 'cloudflare');
  document.getElementById('prov-btn-sb')?.classList.toggle('active', prov === 'supabase');
  const secCf = document.getElementById('provider-section-cf');
  const secSb = document.getElementById('provider-section-sb');
  if (secCf) secCf.style.display = prov === 'cloudflare' ? 'block' : 'none';
  if (secSb) secSb.style.display = prov === 'supabase' ? 'block' : 'none';
  const cfGuide = document.getElementById('setup-guide-cf') as HTMLDetailsElement | null;
  const sbGuide = document.getElementById('setup-guide-sb') as HTMLDetailsElement | null;
  if (cfGuide) cfGuide.style.display = prov === 'cloudflare' ? 'block' : 'none';
  if (sbGuide) sbGuide.style.display = prov === 'supabase' ? 'block' : 'none';
  if (prov === 'cloudflare' && cfGuide) cfGuide.open = true;
}

export function switchRecProvider(prov: string): void {
  runtime.currentRecProvider = prov;
  document.getElementById('rec-prov-cf')?.classList.toggle('active', prov === 'cloudflare');
  document.getElementById('rec-prov-sb')?.classList.toggle('active', prov === 'supabase');
  const fCf = document.getElementById('rec-fields-cf');
  const fSb = document.getElementById('rec-fields-sb');
  if (fCf) fCf.style.display = prov === 'cloudflare' ? 'block' : 'none';
  if (fSb) fSb.style.display = prov === 'supabase' ? 'block' : 'none';
}

export function copyWorkerCode(): void {
  const snippet = `// Deploy worker.ts from the Safira repository via: npx wrangler deploy\n// Repo endpoints: /health, /api/vault, /api/vault/backup, /api/r2/file`;
  navigator.clipboard
    .writeText(snippet)
    .then(() => {
      showToast('Worker deploy snippet copied to clipboard!');
    })
    .catch(() => {
      showToast('Failed to copy to clipboard', true);
    });
}

export function openCloudModal(e?: Event): void {
  if (e && e.preventDefault) e.preventDefault();
  if (e && e.stopPropagation) e.stopPropagation();

  const overlay = document.getElementById('cloud-overlay');
  if (overlay) {
    overlay.style.display = 'flex';
    overlay.classList.add('show');
    setBodyModalLock(true);
  }

  try {
    const cfg = getCloudConfig() || ({} as CloudConfig);
    const prov =
      cfg.provider ||
      (cfg.cfUrl ? 'cloudflare' : cfg.url && cfg.url.includes('supabase') ? 'supabase' : 'cloudflare');
    switchCloudProvider(prov);

    const cfUrlEl = document.getElementById('cfg-cf-url') as HTMLInputElement | null;
    if (cfUrlEl) cfUrlEl.value = String(cfg.cfUrl || (prov === 'cloudflare' ? cfg.url : '') || '');

    const cfTokEl = document.getElementById('cfg-cf-token') as HTMLInputElement | null;
    if (cfTokEl) cfTokEl.value = String(cfg.cfToken || '');

    const clUrlEl = document.getElementById('cfg-cloud-url') as HTMLInputElement | null;
    if (clUrlEl) clUrlEl.value = String(cfg.url || '');

    const clKeyEl = document.getElementById('cfg-cloud-key') as HTMLInputElement | null;
    if (clKeyEl) clKeyEl.value = String(cfg.key || '');

    const autoSyncEl = document.getElementById('cfg-cloud-autosync') as HTMLInputElement | null;
    if (autoSyncEl) autoSyncEl.checked = cfg.autosync !== false;

    const reopenSyncEl = document.getElementById('cfg-cloud-reopen-sync') as HTMLInputElement | null;
    if (reopenSyncEl) reopenSyncEl.checked = cfg.syncOnOpen !== false;

    updateCloudStatusUI();
    void updatePersistenceUI();
  } catch (err) {
    console.warn('Notice in openCloudModal:', err);
  }
}

export function closeCloudModal(e?: Event): void {
  if (e && e.preventDefault) e.preventDefault();
  const overlay = document.getElementById('cloud-overlay');
  if (overlay) {
    overlay.style.display = 'none';
    overlay.classList.remove('show');
    setBodyModalLock(false);
  }
}

export function openGateRecoverModal(e?: Event): void {
  if (e && e.preventDefault) e.preventDefault();
  if (e && e.stopPropagation) e.stopPropagation();
  const errF = document.getElementById('rec-file-error');
  if (errF) errF.textContent = '';
  const errC = document.getElementById('rec-cloud-error');
  if (errC) errC.textContent = '';
  const overlay = document.getElementById('gate-recover-overlay');
  if (overlay) {
    overlay.style.display = 'flex';
    overlay.classList.add('show');
    setBodyModalLock(true);
  }
}

export function closeGateRecoverModal(e?: Event): void {
  if (e && e.preventDefault) e.preventDefault();
  const overlay = document.getElementById('gate-recover-overlay');
  if (overlay) {
    overlay.style.display = 'none';
    overlay.classList.remove('show');
    setBodyModalLock(false);
  }
}

export function switchCloudTab(tab: string): void {
  const isSync = tab === 'sync';
  document.getElementById('tab-btn-sync')?.classList.toggle('active', isSync);
  document.getElementById('tab-btn-file')?.classList.toggle('active', !isSync);
  const tSync = document.getElementById('cloud-tab-sync');
  const tFile = document.getElementById('cloud-tab-file');
  if (tSync) tSync.style.display = isSync ? 'block' : 'none';
  if (tFile) tFile.style.display = !isSync ? 'block' : 'none';
}

export function switchRecTab(tab: string): void {
  const isFile = tab === 'file';
  document.getElementById('tab-btn-rec-file')?.classList.toggle('active', isFile);
  document.getElementById('tab-btn-rec-cloud')?.classList.toggle('active', !isFile);
  const rFile = document.getElementById('rec-tab-file');
  const rCloud = document.getElementById('rec-tab-cloud');
  if (rFile) rFile.style.display = isFile ? 'block' : 'none';
  if (rCloud) rCloud.style.display = !isFile ? 'block' : 'none';
}

export function copySqlCode(): void {
  const code = document.getElementById('supabase-sql-code')?.textContent || '';
  navigator.clipboard
    .writeText(code)
    .then(() => {
      showToast('SQL script copied to clipboard!');
    })
    .catch(() => {
      showToast('Failed to copy', true);
    });
}

export function updateCloudStatusUI(): void {
  const cfg = getCloudConfig();
  const configured = isCloudConfigured(cfg);
  const prov =
    cfg.provider ||
    (cfg.cfUrl ? 'cloudflare' : cfg.url && cfg.url.includes('supabase') ? 'supabase' : 'cloudflare');
  const badge = document.getElementById('cloud-status-badge');
  const dot = document.getElementById('cloud-status-dot');
  const desc = document.getElementById('cloud-status-desc');
  const lastSyncTimeEl = document.getElementById('cloud-last-sync-time');
  const lastSync = localStorage.getItem(LS_LAST_SYNC);

  if (lastSyncTimeEl) {
    lastSyncTimeEl.textContent = lastSync
      ? `Last sync: ${new Date(lastSync).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
      : 'Last sync: Never';
  }

  if (!configured) {
    if (badge) {
      badge.className = 'status-indicator-badge';
      badge.textContent = '○ Disconnected';
    }
    if (dot) dot.className = 'cloud-status-dot disconnected';
    if (desc) {
      desc.textContent =
        'Connect to Cloudflare Worker or Supabase to automatically keep your documents backed up in the cloud.';
    }
  } else {
    const provName = prov === 'cloudflare' ? 'Cloudflare Workers' : 'Supabase';
    const host =
      prov === 'cloudflare'
        ? String(cfg.cfUrl || cfg.url || '')
            .replace(/^https?:\/\//, '')
            .split('/')[0]
        : String(cfg.url || '')
            .replace(/^https?:\/\//, '')
            .split('.')[0] + '.supabase.co';
    if (badge) {
      badge.className = 'status-indicator-badge ok';
      badge.textContent = `● Connected to ${provName}`;
    }
    if (dot) dot.className = 'cloud-status-dot connected';
    if (desc) {
      desc.textContent = `Linked to ${host} (Auto-sync: ${
        cfg.autosync !== false ? 'ON' : 'OFF'
      }, On Open: ${cfg.syncOnOpen !== false ? 'ON' : 'OFF'})`;
    }
  }
}

function mergeUserFoldersFromCloud(cloudFolders: any): boolean {
  if (!Array.isArray(cloudFolders) || cloudFolders.length === 0 || !runtime.currentUser) return false;
  const localFolders = getUserFolders();
  const map = new Map<string, any>();
  for (const f of localFolders) {
    if (f && f.id) map.set(f.id, f);
  }
  let changed = false;
  for (const cf of cloudFolders) {
    if (cf && cf.id && !map.has(cf.id)) {
      map.set(cf.id, cf);
      changed = true;
    }
  }
  if (changed) {
    const merged = Array.from(map.values());
    runtime.currentUser.folders = merged;
    const userK = getActiveUserKey();
    if (userK) {
      try {
        localStorage.setItem('keepsafe_folders_' + userK, JSON.stringify(merged));
      } catch {}
      const users = getUsers();
      if (users[userK]) {
        users[userK].folders = merged;
        saveUsers(users);
      }
    }
    uiHooks.refreshCategories();
  }
  return changed;
}

export async function syncVaultToCloud(
  isSilent = false,
  opts: Record<string, unknown> = {}
): Promise<boolean> {
  if (!runtime.currentUser) return false;
  const cfg = getCloudConfig();
  if (!isCloudConfigured(cfg)) return false;

  if (!opts.force && !runtime.isVaultHydrated) {
    console.warn('Skipped cloud sync before vault hydration finished');
    return false;
  }
  if (isSilent && (!state.docs || state.docs.length === 0) && !opts.allowEmpty) {
    console.warn('Blocked silent empty-vault cloud overwrite');
    return false;
  }

  const prov =
    cfg.provider ||
    (cfg.cfUrl ? 'cloudflare' : cfg.url && cfg.url.includes('supabase') ? 'supabase' : 'cloudflare');

  // Pre-push verification guard: never overwrite cloud blind when initial sync failed
  if (prov === 'cloudflare' && !runtime.cloudSyncVerified && !opts.force) {
    await checkAndAutoSyncOnOpen();
    if (!runtime.cloudSyncVerified) {
      runtime.vaultHasPendingLocalChanges = true;
      const warnDot = document.getElementById('cloud-status-dot');
      if (warnDot) warnDot.className = 'cloud-status-dot warn';
      if (!isSilent) {
        showToast('Could not verify Cloud state yet — changes are safe locally and will retry when online.', true);
      }
      return false;
    }
  }

  if (runtime.isCloudSyncInProgress) {
    runtime.pendingCloudSyncRequest = true;
    return true;
  }
  runtime.isCloudSyncInProgress = true;

  const dot = document.getElementById('cloud-status-dot');
  if (dot) dot.className = 'cloud-status-dot syncing';

  const userK = getActiveUserKey()!;

  try {
    let localSkippedCount = 0;
    let failedUploads = 0;

    const buildAndEncrypt = async () => {
      const currentDocs = state.docs || [];
      const currentTrash = state.trash || [];
      let payloadDocs: VaultDoc[] = [];
      let payloadTrash: VaultDoc[] = [];
      failedUploads = 0;

      if (prov === 'cloudflare') {
        const eligibleDocs = currentDocs.filter((d) => getDocSizeBytes(d) <= MAX_KV_FILE_BYTES);
        const eligibleTrash = currentTrash.filter((d) => getDocSizeBytes(d) <= MAX_KV_FILE_BYTES);
        localSkippedCount = currentDocs.length - eligibleDocs.length;

        for (const doc of [...eligibleDocs, ...eligibleTrash]) {
          if (doc.localOnly && getDocSizeBytes(doc) <= MAX_KV_FILE_BYTES) {
            doc.localOnly = false;
          }
          const ok = await uploadKvCloudFile(cfg, userK, doc, runtime.currentUser!.passHash);
          if (!ok && getDocSizeBytes(doc) > 0 && (doc.fileBlob instanceof Blob || doc.fileDataUrl || doc.dataUrl)) {
            failedUploads++;
          }
        }

        payloadDocs = buildKvManifestDocs(eligibleDocs);
        payloadTrash = buildKvManifestDocs(eligibleTrash);
      } else {
        const packed = buildCloudSyncPayload(currentDocs, currentTrash);
        payloadDocs = packed.packedDocs;
        payloadTrash = packed.cloudTrash;
        localSkippedCount = currentDocs.length - payloadDocs.length;
      }

      const payload = {
        app: 'Keepsafe Vault',
        version: prov === 'cloudflare' ? 3 : 2,
        user: runtime.currentUser,
        docs: payloadDocs,
        trash: payloadTrash,
        deletedIds: getDeletedDocIds(userK),
        exportedAt: new Date().toISOString(),
      };
      const encrypted = await encryptVaultPayload(payload, runtime.currentUser!.passHash);
      const serializedPayload = JSON.stringify({
        user_id: userK,
        encrypted_data: encrypted,
        updated_at: new Date().toISOString(),
      });
      return { payloadDocs, encrypted, serializedPayload };
    };

    let built = await buildAndEncrypt();

    if (prov === 'cloudflare' && built.payloadDocs.length === 0 && (state.docs || []).length > 0 && !opts.allowEmpty) {
      if (failedUploads > 0) {
        runtime.vaultHasPendingLocalChanges = true;
        if (dot) dot.className = 'cloud-status-dot warn';
        if (!isSilent) {
          showToast('Some files could not upload to Cloud yet — they are saved locally and will retry automatically.', true);
        }
        return false;
      }
      if (dot) dot.className = 'cloud-status-dot connected';
      if (!isSilent) {
        showToast('Large >100 MB files are kept in your local vault (up to 100 MB per file syncs to Cloudflare KV, 1 GB total).');
      }
      return true;
    }

    if (prov !== 'cloudflare' && built.payloadDocs.length === 0 && (state.docs || []).length > 0 && !opts.allowEmpty) {
      if (dot) dot.className = 'cloud-status-dot connected';
      if (!isSilent) {
        showToast('Large files are saved in your local vault.');
      }
      return true;
    }

    if (built.serializedPayload.length > 20 * 1024 * 1024) {
      console.warn('Vault manifest exceeds 20MB Cloudflare limit:', built.serializedPayload.length);
      if (dot) dot.className = 'cloud-status-dot warn';
      if (!isSilent) {
        showToast('Cloud manifest exceeds 20MB limit.', true);
      }
      return false;
    }

    if (prov === 'cloudflare') {
      let pushRes = await pushToCloudflare(cfg, userK, built.encrypted, undefined, undefined, {
        baseRev: runtime.cloudVaultRev,
        docCount: built.payloadDocs.length,
        allowShrink: Boolean(opts.allowEmpty),
      });

      // Handle 409 conflict with 1 automatic pull -> union merge -> retry
      if (!pushRes.ok && pushRes.conflict) {
        const latestMeta = await pullFromCloudflareWithMeta(cfg, userK);
        if (latestMeta) {
          runtime.cloudVaultRev = latestMeta.rev;
          runtime.cloudSyncVerified = true;
          const dec = await decryptVaultPayload(latestMeta.encryptedData, runtime.currentUser.passHash);
          if (dec.user && dec.user.folders) mergeUserFoldersFromCloud(dec.user.folders);
          const cloudDocs = Array.isArray(dec.docs) ? dec.docs : [];
          const cloudTrash = Array.isArray(dec.trash) ? dec.trash : [];
          const hydrated = await hydrateCloudDocsFromKv(cfg, userK, cloudDocs, runtime.currentUser.passHash);
          await reconcileWithCloudDocs(
            userK,
            hydrated,
            false,
            Array.isArray(dec.deletedIds) ? dec.deletedIds : [],
            cloudTrash
          );
          built = await buildAndEncrypt();
          pushRes = await pushToCloudflare(cfg, userK, built.encrypted, undefined, undefined, {
            baseRev: runtime.cloudVaultRev,
            docCount: built.payloadDocs.length,
            allowShrink: Boolean(opts.allowEmpty),
          });
        }
      }

      if (!pushRes.ok) {
        throw new Error('Could not resolve Cloud revision conflict. Please try syncing again.');
      }
      runtime.cloudVaultRev = pushRes.rev;
      runtime.cloudSyncVerified = true;
    } else {
      await pushToSupabase(cfg, userK, built.encrypted);
    }

    runtime.vaultHasPendingLocalChanges = failedUploads > 0;
    localStorage.setItem(LS_LAST_SYNC, new Date().toISOString());
    updateCloudStatusUI();
    uiHooks.updateStorageWidget();
    if (!isSilent) {
      if (failedUploads > 0) {
        showToast('Some files could not upload to Cloud yet — they are saved locally and will retry automatically.', true);
      } else {
        const extra =
          localSkippedCount > 0 ? ` (${localSkippedCount} large >100 MB file(s) kept on device)` : '';
        showToast('Cloud sync complete!' + extra);
      }
    }
    return failedUploads === 0;
  } catch (err: any) {
    console.error('Cloud Sync failed:', err);
    if (dot) dot.className = 'cloud-status-dot disconnected';
    if (!isSilent) showToast('Cloud Sync error: ' + err.message, true);
    return false;
  } finally {
    runtime.isCloudSyncInProgress = false;
    if (runtime.pendingCloudSyncRequest) {
      runtime.pendingCloudSyncRequest = false;
      setTimeout(() => void syncVaultToCloud(true), 1500);
    }
  }
}

export async function saveCloudSettingsAndSync(): Promise<void> {
  const prov = runtime.currentCloudProvider;
  const newCfg: CloudConfig = { provider: prov };

  if (prov === 'cloudflare') {
    const cfUrl = (document.getElementById('cfg-cf-url') as HTMLInputElement).value.trim();
    const cfToken = (document.getElementById('cfg-cf-token') as HTMLInputElement).value.trim();
    if (!cfUrl) {
      showToast('Please enter the Cloudflare Worker URL', true);
      return;
    }
    newCfg.cfUrl = cfUrl;
    newCfg.url = cfUrl;
    newCfg.cfToken = cfToken;
  } else {
    const url = (document.getElementById('cfg-cloud-url') as HTMLInputElement).value.trim();
    const key = (document.getElementById('cfg-cloud-key') as HTMLInputElement).value.trim();
    if (!url || !key) {
      showToast('Please enter Supabase URL and Public Anon Key', true);
      return;
    }
    newCfg.url = url;
    newCfg.key = key;
  }

  newCfg.autosync = (document.getElementById('cfg-cloud-autosync') as HTMLInputElement).checked;
  newCfg.syncOnOpen = (document.getElementById('cfg-cloud-reopen-sync') as HTMLInputElement).checked;

  const btn = document.getElementById('btn-save-cloud-cfg');
  btn?.classList.add('loading');
  saveCloudConfig(newCfg);

  const ok = await syncVaultToCloud(false);
  btn?.classList.remove('loading');
  if (ok) {
    updateCloudStatusUI();
  }
}

export function disconnectCloud(): void {
  if (confirm('Disconnect Cloud connection? Your local data will remain intact.')) {
    localStorage.removeItem(LS_CLOUD_CONFIG);
    localStorage.removeItem(LS_LAST_SYNC);
    updateCloudStatusUI();
    showToast('Cloud connection removed');
  }
}

export async function pullFromCloudManual(): Promise<void> {
  if (!runtime.currentUser) return;
  const cfg = getCloudConfig();
  if (!isCloudConfigured(cfg)) {
    showToast('Please save Cloudflare Worker or Supabase URL first', true);
    return;
  }
  const btn = document.getElementById('btn-pull-cloud');
  btn?.classList.add('loading');

  const userK = getActiveUserKey()!;
  try {
    const prov =
      cfg.provider ||
      (cfg.cfUrl ? 'cloudflare' : cfg.url && cfg.url.includes('supabase') ? 'supabase' : 'cloudflare');
    const meta =
      prov === 'cloudflare'
        ? await pullFromCloudflareWithMeta(cfg, userK)
        : null;
    const encrypted =
      prov === 'cloudflare'
        ? meta ? meta.encryptedData : null
        : await pullFromSupabase(cfg, userK);

    if (!encrypted) {
      alert('No synced vault found in the cloud for this account.');
      btn?.classList.remove('loading');
      return;
    }
    if (meta) {
      runtime.cloudVaultRev = meta.rev;
      runtime.cloudSyncVerified = true;
    }
    const decrypted = await decryptVaultPayload(encrypted, runtime.currentUser.passHash);
    if (decrypted.user && decrypted.user.folders) mergeUserFoldersFromCloud(decrypted.user.folders);
    if (Array.isArray(decrypted.docs)) {
      await reconcileWithCloudDocs(
        userK,
        decrypted.docs,
        false,
        Array.isArray(decrypted.deletedIds) ? decrypted.deletedIds : [],
        Array.isArray(decrypted.trash) ? decrypted.trash : []
      );
      showToast('Synced ' + decrypted.docs.length + ' cloud document(s)!');
      if (prov === 'cloudflare') {
        hydrateCloudDocsInBackground(cfg, userK, state.docs, runtime.currentUser.passHash);
      }
      if (runtime.vaultHasPendingLocalChanges) {
        void syncVaultToCloud(true, { force: true });
      }
    }
  } catch (e: any) {
    alert('Failed to pull from cloud: ' + e.message);
  } finally {
    btn?.classList.remove('loading');
  }
}

export async function recoverCloudBackupSnapshot(): Promise<void> {
  if (!runtime.currentUser) return;
  const cfg = getCloudConfig();
  const btn = document.getElementById('btn-recover-backup');
  btn?.classList.add('loading');
  const userK = getActiveUserKey()!;
  try {
    const baseUrl = String((cfg && (cfg.cfUrl || cfg.url)) || DEFAULT_CF_WORKER).replace(/\/+$/, '');
    const headers: Record<string, string> = {};
    const token = String((cfg && (cfg.cfToken || cfg.key)) || '');
    if (token) headers['X-Sync-Secret'] = token;
    const authTok = runtime.currentUser.passHash
      ? await computeVaultAuthToken(userK, runtime.currentUser.passHash)
      : '';
    if (authTok) headers['X-Vault-Auth'] = authTok;

    let encryptedList: any[] = [];
    const multiRes = await fetchWithRetry(
      `${baseUrl}/api/vault/backups?user_id=${encodeURIComponent(userK)}`,
      { method: 'GET', headers },
      2,
      30000
    );
    if (multiRes.ok) {
      const data = await multiRes.json();
      if (data && Array.isArray(data.snapshots)) {
        encryptedList = data.snapshots.map((s: any) => s.encrypted_data).filter(Boolean);
      }
    } else if (multiRes.status === 404) {
      const single = await pullFromCloudflare(cfg, userK, undefined, '/api/vault/backup');
      if (single) encryptedList = [single];
    } else {
      throw new Error(`HTTP ${multiRes.status}`);
    }

    if (encryptedList.length === 0) {
      showToast('No rolling backup snapshot found on Cloudflare KV yet.', true);
      return;
    }

    const unionMap = new Map<string, VaultDoc>();
    for (const enc of encryptedList) {
      try {
        const decrypted = await decryptVaultPayload(enc, runtime.currentUser.passHash);
        if (decrypted.user && decrypted.user.folders) mergeUserFoldersFromCloud(decrypted.user.folders);
        const snapDocs = Array.isArray(decrypted.docs) ? decrypted.docs : [];
        for (const d of snapDocs) {
          if (!d || !d.id) continue;
          const prev = unionMap.get(d.id);
          if (!prev || String(d.updatedAt || d.addedAt || '') > String(prev.updatedAt || prev.addedAt || '')) {
            unionMap.set(d.id, d);
          }
        }
      } catch (snapErr) {
        console.warn('Skipped undecryptable backup snapshot:', snapErr);
      }
    }

    const unionDocs = Array.from(unionMap.values());
    if (unionDocs.length === 0) {
      showToast('Backup snapshot(s) contain 0 documents.', true);
      return;
    }

    for (const d of unionDocs) {
      unmarkDocIdDeleted(d.id);
    }
    const beforeCount = state.docs.length;
    await reconcileWithCloudDocs(userK, unionDocs, false, []);
    const restoredDiff = Math.max(0, state.docs.length - beforeCount);
    showToast(
      restoredDiff > 0
        ? `Recovered ${restoredDiff} missing file(s) from Cloud Backup Snapshots!`
        : `Merged ${unionDocs.length} snapshot file(s) — all backup items are now in your vault.`
    );
    hydrateCloudDocsInBackground(cfg, userK, state.docs, runtime.currentUser.passHash);
    void syncVaultToCloud(true, { force: true });
  } catch (err: any) {
    showToast('Backup snapshot recovery failed: ' + err.message, true);
  } finally {
    btn?.classList.remove('loading');
  }
}

export async function exportVaultBackupFile(): Promise<void> {
  if (!runtime.currentUser) return;
  const userK = getActiveUserKey()!;
  const allDocs = state.docs || [];
  const docs = allDocs.filter((d) => !(d.fileBlob instanceof Blob) && !d.localOnly);
  const skippedCount = allDocs.length - docs.length;
  const payload = {
    app: 'Keepsafe Vault',
    version: 2,
    user: runtime.currentUser,
    docs,
    exportedAt: new Date().toISOString(),
  };

  try {
    const encrypted = await encryptVaultPayload(payload, runtime.currentUser.passHash);
    const blob = new Blob([JSON.stringify(encrypted, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    const dateStr = new Date().toISOString().slice(0, 10);
    a.href = URL.createObjectURL(blob);
    a.download = `keepsafe-vault-${userK}-${dateStr}.vault`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    const note =
      skippedCount > 0
        ? ` (${skippedCount} large Blob-only file(s) omitted — download them individually)`
        : '';
    showToast('Backup file downloaded!' + note);
  } catch (err: any) {
    showToast('Export failed: ' + err.message, true);
  }
}

export async function executeModalFileRestore(): Promise<void> {
  const fileInput = document.getElementById('modal-restore-file') as HTMLInputElement;
  const passInput = document.getElementById('modal-restore-pass') as HTMLInputElement;
  const btn = document.getElementById('modal-restore-btn');

  if (!fileInput.files || fileInput.files.length === 0) {
    showToast('Please select a .vault backup file', true);
    return;
  }
  if (!passInput.value) {
    showToast('Please enter your vault password', true);
    return;
  }

  btn?.classList.add('loading');
  try {
    const file = fileInput.files[0];
    const text = await file.text();
    const encrypted = JSON.parse(text);
    const hash = await sha256(passInput.value);
    const decrypted = await decryptVaultPayload(encrypted, hash);

    const userK = getActiveUserKey()!;
    if (Array.isArray(decrypted.docs)) {
      for (const doc of decrypted.docs) {
        doc.userKey = userK;
        await dbPutDoc(doc);
      }
      await loadDocs();
      uiHooks.render();
      closeCloudModal();
      showToast(`Success! Restored ${decrypted.docs.length} documents from backup file.`);
    }
  } catch (err: any) {
    alert('Incorrect password or corrupted backup file: ' + err.message);
  } finally {
    btn?.classList.remove('loading');
  }
}

export async function executeFileRecovery(): Promise<void> {
  const fileInput = document.getElementById('rec-file-input') as HTMLInputElement;
  const passInput = document.getElementById('rec-file-pass') as HTMLInputElement;
  const errEl = document.getElementById('rec-file-error')!;
  const btn = document.getElementById('rec-file-btn');

  if (!fileInput.files || fileInput.files.length === 0) {
    errEl.textContent = 'Please select a .vault backup file first.';
    return;
  }
  if (!passInput.value) {
    errEl.textContent = 'Please enter your vault password.';
    return;
  }

  errEl.textContent = '';
  btn?.classList.add('loading');

  try {
    const file = fileInput.files[0];
    const text = await file.text();
    const encrypted = JSON.parse(text);
    const hash = await sha256(passInput.value);
    const decrypted = await decryptVaultPayload(encrypted, hash);

    if (!decrypted.user) {
      throw new Error('No account data in backup file.');
    }

    const restoredUser = decrypted.user;
    const userK = restoredUser._key || userKey(restoredUser.name);

    const users = getUsers();
    users[userK] = restoredUser;
    saveUsers(users);

    if (Array.isArray(decrypted.docs)) {
      for (const doc of decrypted.docs) {
        doc.userKey = userK;
        await dbPutDoc(doc);
      }
    }

    runtime.currentUser = restoredUser;
    runtime.currentUser._key = userK;
    sessionStorage.setItem(LS_SESSION, userK);
    localStorage.setItem(LS_REMEMBER, userK);

    closeGateRecoverModal();
    await uiHooks.enterApp();
    showToast(`Welcome back! Restored ${decrypted.docs ? decrypted.docs.length : 0} files.`);
  } catch {
    errEl.textContent = 'Incorrect password or invalid backup file.';
  } finally {
    btn?.classList.remove('loading');
  }
}

export async function executeCloudRecovery(): Promise<void> {
  const prov = runtime.currentRecProvider;
  const userName = (document.getElementById('rec-cloud-user') as HTMLInputElement).value.trim();
  const pass = (document.getElementById('rec-cloud-pass') as HTMLInputElement).value;
  const errEl = document.getElementById('rec-cloud-error')!;
  const btn = document.getElementById('rec-cloud-btn');

  const cfg: CloudConfig = { provider: prov, autosync: true, syncOnOpen: true };

  if (prov === 'cloudflare') {
    const cfUrl = (document.getElementById('rec-cf-url') as HTMLInputElement).value.trim();
    const cfToken = (document.getElementById('rec-cf-token') as HTMLInputElement).value.trim();
    if (!cfUrl || !userName || !pass) {
      errEl.textContent = 'Please complete Worker URL, Username, and Password.';
      return;
    }
    cfg.cfUrl = cfUrl;
    cfg.url = cfUrl;
    cfg.cfToken = cfToken;
  } else {
    const url = (document.getElementById('rec-cloud-url') as HTMLInputElement).value.trim();
    const key = (document.getElementById('rec-cloud-key') as HTMLInputElement).value.trim();
    if (!url || !key || !userName || !pass) {
      errEl.textContent = 'Please complete Supabase URL, Key, Username, and Password.';
      return;
    }
    cfg.url = url;
    cfg.key = key;
  }

  errEl.textContent = '';
  btn?.classList.add('loading');

  try {
    const userK = userKey(userName);
    const hash = await sha256(pass);
    const authToken = await computeVaultAuthToken(userK, hash);
    const encrypted =
      prov === 'cloudflare'
        ? await pullFromCloudflare(cfg, userK, authToken)
        : await pullFromSupabase(cfg, userK);

    if (!encrypted) {
      throw new Error(
        `No saved vault found in ${prov === 'cloudflare' ? 'Cloudflare' : 'Supabase'} for this user.`
      );
    }

    const decrypted = await decryptVaultPayload(encrypted, hash);
    const restoredUser = decrypted.user || {
      name: userName,
      passHash: hash,
      docsKey: 'keepsafe_docs_' + userK,
      createdAt: new Date().toISOString(),
    };

    const users = getUsers();
    users[userK] = restoredUser;
    saveUsers(users);
    saveCloudConfig(cfg);

    if (Array.isArray(decrypted.docs)) {
      for (const doc of decrypted.docs) {
        doc.userKey = userK;
        await dbPutDoc(doc, hash);
      }
    }

    runtime.currentUser = restoredUser;
    runtime.currentUser._key = userK;
    sessionStorage.setItem(LS_SESSION, userK);
    localStorage.setItem(LS_REMEMBER, userK);

    closeGateRecoverModal();
    await uiHooks.enterApp({ skipInitialPull: prov === 'cloudflare' });
    if (prov === 'cloudflare' && Array.isArray(decrypted.docs) && decrypted.docs.length > 0) {
      hydrateCloudDocsInBackground(cfg, userK, state.docs, hash, authToken);
    }
    showToast(`Connected to Cloud! Restored ${decrypted.docs ? decrypted.docs.length : 0} files.`);
  } catch (err: any) {
    errEl.textContent = err.message || 'Invalid credentials or connection error.';
  } finally {
    btn?.classList.remove('loading');
  }
}

export async function checkAndAutoSyncOnOpen(): Promise<void> {
  if (!runtime.currentUser) return;
  const cfg = getCloudConfig();
  if (!isCloudConfigured(cfg) || cfg.syncOnOpen === false) return;

  const userK = getActiveUserKey()!;
  const dot = document.getElementById('cloud-status-dot');
  if (dot) dot.className = 'cloud-status-dot syncing';

  try {
    const prov =
      cfg.provider ||
      (cfg.cfUrl ? 'cloudflare' : cfg.url && cfg.url.includes('supabase') ? 'supabase' : 'cloudflare');
    const meta =
      prov === 'cloudflare'
        ? await pullFromCloudflareWithMeta(cfg, userK)
        : null;
    const encrypted =
      prov === 'cloudflare'
        ? meta ? meta.encryptedData : null
        : await pullFromSupabase(cfg, userK);

    if (encrypted) {
      if (meta) {
        runtime.cloudVaultRev = meta.rev;
        runtime.cloudSyncVerified = true;
      }
      const decrypted = await decryptVaultPayload(encrypted, runtime.currentUser.passHash);
      if (decrypted.user) {
        // Merge device registry & enforce remote device revocation
        const revokedIds = Array.isArray(decrypted.user.revokedDeviceIds)
          ? (decrypted.user.revokedDeviceIds as string[])
          : [];
        const localDevId = localStorage.getItem(LS_DEVICE_ID) || '';
        if (localDevId && revokedIds.includes(localDevId)) {
          showToast('This device was signed out remotely.', true);
          await uiHooks.lockVault();
          return;
        }
        if (revokedIds.length > 0) {
          const mergedRevoked = Array.from(
            new Set([...(runtime.currentUser.revokedDeviceIds || []), ...revokedIds])
          );
          runtime.currentUser.revokedDeviceIds = mergedRevoked;
        }
        if (Array.isArray(decrypted.user.devices)) {
          const devMap = new Map<string, any>();
          for (const d of runtime.currentUser.devices || []) {
            if (d && d.id) devMap.set(d.id, d);
          }
          for (const d of decrypted.user.devices) {
            if (!d || !d.id) continue;
            if ((runtime.currentUser.revokedDeviceIds || []).includes(d.id)) continue;
            const prev = devMap.get(d.id);
            if (!prev || String(d.lastActiveAt || '') >= String(prev.lastActiveAt || '')) {
              devMap.set(d.id, d);
            }
          }
          runtime.currentUser.devices = Array.from(devMap.values()).slice(0, 15);
          const uAll = getUsers();
          if (uAll[userK]) {
            uAll[userK].devices = runtime.currentUser.devices;
            uAll[userK].revokedDeviceIds = runtime.currentUser.revokedDeviceIds;
            saveUsers(uAll);
          }
        }
        if (decrypted.user.folders) mergeUserFoldersFromCloud(decrypted.user.folders);
        if (decrypted.user.avatar && !runtime.currentUser.avatar) {
          runtime.currentUser.avatar = decrypted.user.avatar;
          try {
            localStorage.setItem('keepsafe_avatar_' + userK, decrypted.user.avatar);
          } catch {}
        }
        if (decrypted.user.avatarColor && !runtime.currentUser.avatarColor) {
          runtime.currentUser.avatarColor = decrypted.user.avatarColor;
          try {
            localStorage.setItem('keepsafe_avatar_color_' + userK, decrypted.user.avatarColor);
          } catch {}
        }
      }

      const localDocs = (await dbGetAllDocs(userK)) || [];
      const cloudDocs = Array.isArray(decrypted.docs) ? decrypted.docs : [];
      const cloudTrash = Array.isArray(decrypted.trash) ? decrypted.trash : [];
      const cloudDeletedIds = Array.isArray(decrypted.deletedIds) ? decrypted.deletedIds : [];
      const cloudTime = new Date(
        (meta && meta.updatedAt) || encrypted.updated_at || encrypted.updatedAt || 0
      ).getTime();

      if (cloudDocs.length === 0 && localDocs.length > 0) {
        state.docs = localDocs.sort((a, b) => (b.addedAt || '').localeCompare(a.addedAt || ''));
        runtime.isVaultHydrated = true;
        uiHooks.render();
        await syncVaultToCloud(true, { force: true });
        showToast('Restored ' + localDocs.length + ' local file(s) to Cloud!');
      } else if (cloudDocs.length > 0 || cloudTrash.length > 0) {
        await reconcileWithCloudDocs(
          userK,
          cloudDocs,
          false,
          cloudDeletedIds,
          cloudTrash
        );
        localStorage.setItem(LS_LAST_SYNC, new Date(cloudTime || Date.now()).toISOString());
        if (cloudDocs.length > 0) {
          showToast(
            'Synced from Cloud (' + cloudDocs.length + ' ' + (cloudDocs.length === 1 ? 'file' : 'files') + ')'
          );
        }
        if (prov === 'cloudflare') {
          hydrateCloudDocsInBackground(cfg, userK, state.docs, runtime.currentUser.passHash);
        }
        if (runtime.vaultHasPendingLocalChanges) {
          void syncVaultToCloud(true, { force: true });
        }
      } else if (cloudDeletedIds.length > 0) {
        const combined = Array.from(new Set([...getDeletedDocIds(userK), ...cloudDeletedIds]));
        saveDeletedDocIds(userK, combined);
      }
    } else {
      if (prov === 'cloudflare') {
        runtime.cloudVaultRev = 0;
        runtime.cloudSyncVerified = true;
      }
      const localDocs = (await dbGetAllDocs(userK)) || [];
      if (localDocs.length > 0) {
        runtime.isVaultHydrated = true;
        await syncVaultToCloud(true, { force: true });
      }
    }
  } catch (e) {
    if (
      (cfg.provider || (cfg.cfUrl ? 'cloudflare' : 'supabase')) === 'cloudflare'
    ) {
      runtime.cloudSyncVerified = false;
    }
    console.warn('Auto-sync check notice:', e);
    if (!state.docs || state.docs.length === 0) {
      showToast('Could not reach Cloud right now — will retry automatically.', true);
    }
  } finally {
    updateCloudStatusUI();
  }
}

document.addEventListener('visibilitychange', () => {
  if (
    document.visibilityState === 'hidden' &&
    runtime.currentUser &&
    runtime.isVaultHydrated &&
    runtime.vaultHasPendingLocalChanges &&
    state.docs &&
    state.docs.length > 0
  ) {
    const cfg = getCloudConfig();
    if (isCloudConfigured(cfg) && cfg.autosync !== false) {
      void syncVaultToCloud(true);
    }
  }
});

window.addEventListener('beforeunload', (e) => {
  if (runtime.currentUser && (runtime.isCloudSyncInProgress || runtime.vaultHasPendingLocalChanges)) {
    e.preventDefault();
    e.returnValue = '';
  }
});

window.addEventListener('online', () => {
  if (runtime.currentUser) {
    void checkAndAutoSyncOnOpen().then(() => {
      if (runtime.vaultHasPendingLocalChanges && runtime.cloudSyncVerified) {
        void syncVaultToCloud(true);
      }
    });
  }
});

// Wire hook so state.ts & storage.ts can call syncVaultToCloud cleanly
uiHooks.syncVaultToCloud = syncVaultToCloud;
uiHooks.updateCloudStatusUI = updateCloudStatusUI;
