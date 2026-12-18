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
  LS_CLOUD_CONFIG,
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
  saveUsers,
  setBodyModalLock,
  showToast,
  state,
  uiHooks,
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
  hydrateDocWithBytes,
  isCloudConfigured,
  loadDocs,
  reconcileWithCloudDocs,
  saveCloudConfig,
} from './storage';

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

/* --- Per-File Encrypted Cloudflare KV Engine (1 GB Free Tier) --- */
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

  const sig = doc.fileHash || `${doc.id}:${docSize}:${doc.fileName || ''}`;
  if (!prevAuthToken && doc.kvStored && doc.kvFileId === doc.id && doc.kvSyncedHash === sig) {
    return true;
  }

  const rawBytes = await docToRawBytes(doc);
  if (!rawBytes || rawBytes.byteLength === 0 || rawBytes.byteLength > MAX_KV_FILE_BYTES) {
    return false;
  }

  const encryptedBytes = await encryptBinaryForCloud(rawBytes, passHash);
  const baseUrl = String((cfg && (cfg.cfUrl || cfg.url)) || DEFAULT_CF_WORKER).replace(/\/+$/, '');
  const endpoint = `${baseUrl}/api/kv/file?user_id=${encodeURIComponent(userKeyStr)}&file_id=${encodeURIComponent(doc.id)}`;
  const headers: Record<string, string> = { 'Content-Type': 'application/octet-stream' };
  const token = String((cfg && (cfg.cfToken || cfg.key)) || '');
  if (token) headers['X-Sync-Secret'] = token;
  const authTok = explicitAuthToken || (await computeVaultAuthToken(userKeyStr, passHash));
  if (authTok) headers['X-Vault-Auth'] = authTok;
  if (prevAuthToken) headers['X-Vault-Auth-Prev'] = prevAuthToken;

  const res = await fetch(endpoint, {
    method: 'PUT',
    headers,
    body: encryptedBytes as BodyInit,
  });
  if (!res.ok) {
    return false;
  }

  doc.kvFileId = doc.id;
  doc.kvStored = true;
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
  explicitAuthToken?: string
): Promise<Uint8Array | null> {
  if (!fileId || !passHash) return null;
  const baseUrl = String((cfg && (cfg.cfUrl || cfg.url)) || DEFAULT_CF_WORKER).replace(/\/+$/, '');
  const endpoint = `${baseUrl}/api/kv/file?user_id=${encodeURIComponent(userKeyStr)}&file_id=${encodeURIComponent(fileId)}`;
  const headers: Record<string, string> = {};
  const token = String((cfg && (cfg.cfToken || cfg.key)) || '');
  if (token) headers['X-Sync-Secret'] = token;
  const authTok = explicitAuthToken || (await computeVaultAuthToken(userKeyStr, passHash));
  if (authTok) headers['X-Vault-Auth'] = authTok;

  const res = await fetch(endpoint, { method: 'GET', headers });
  if (!res.ok) return null;
  const buf = await res.arrayBuffer();
  return decryptBinaryFromCloud(buf, passHash);
}

export async function deleteKvCloudFile(fileId: string): Promise<void> {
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
    await fetch(
      `${baseUrl}/api/kv/file?user_id=${encodeURIComponent(userK)}&file_id=${encodeURIComponent(fileId)}`,
      { method: 'DELETE', headers }
    );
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

  const out: VaultDoc[] = [];
  for (const doc of cloudDocs) {
    if (!doc) continue;
    if (doc.fileDataUrl || doc.dataUrl || doc.fileBlob instanceof Blob || !doc.kvFileId) {
      out.push(doc);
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
      out.push({
        ...doc,
        fileDataUrl: localMatch.fileDataUrl || null,
        fileBlob: localMatch.fileBlob || null,
        pdfThumbnail: localMatch.pdfThumbnail || doc.pdfThumbnail,
        videoThumbnail: localMatch.videoThumbnail || doc.videoThumbnail,
        localOnly: false,
      });
      continue;
    }

    try {
      const rawBytes = await downloadKvCloudFile(
        cfg,
        userKeyStr,
        doc.kvFileId,
        passHash,
        explicitAuthToken
      );
      if (rawBytes) {
        const hydrated = await hydrateDocWithBytes(doc, rawBytes);
        out.push(hydrated);
        continue;
      }
    } catch (err) {
      console.warn('Could not hydrate KV file:', doc.id, err);
    }
    out.push(doc);
  }
  return out;
}

export async function pushToCloudflare(
  cfg: CloudConfig,
  userKeyStr: string,
  encryptedData: unknown,
  explicitAuthToken?: string,
  prevAuthToken?: string
): Promise<boolean> {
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

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 90000);

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        user_id: userKeyStr,
        encrypted_data: encryptedData,
        updated_at: new Date().toISOString(),
      }),
    });
    clearTimeout(timeoutId);

    if (!res.ok) {
      const errText = await res.text();
      let msg = errText;
      try {
        const parsed = JSON.parse(errText);
        if (parsed.error) msg = parsed.error;
      } catch {}
      throw new Error(`Cloudflare Worker Error (${res.status}): ${msg}`);
    }
    return true;
  } catch (err: any) {
    clearTimeout(timeoutId);
    if (err?.name === 'AbortError') {
      throw new Error(
        'Cloudflare Worker request timed out. The network connection is slow or the file payload is large. Please try syncing again.'
      );
    }
    throw err;
  }
}

export async function pullFromCloudflare(
  cfg: CloudConfig,
  userKeyStr: string,
  explicitAuthToken?: string,
  endpointPath = '/api/vault'
): Promise<any> {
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

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 15000);

  let res: Response;
  try {
    res = await fetch(endpoint, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });
    clearTimeout(timeoutId);
  } catch (err: any) {
    clearTimeout(timeoutId);
    if (err && err.name === 'AbortError') {
      throw new Error('Cloud verification timed out after 15s.');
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
  return data.encrypted_data;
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

  if (runtime.isCloudSyncInProgress) {
    runtime.pendingCloudSyncRequest = true;
    return true;
  }
  runtime.isCloudSyncInProgress = true;

  const dot = document.getElementById('cloud-status-dot');
  if (dot) dot.className = 'cloud-status-dot syncing';

  const userK = getActiveUserKey()!;
  const allDocs = state.docs || [];
  const prov =
    cfg.provider ||
    (cfg.cfUrl ? 'cloudflare' : cfg.url && cfg.url.includes('supabase') ? 'supabase' : 'cloudflare');

  let payloadDocs: VaultDoc[] = [];
  let payloadTrash: VaultDoc[] = [];
  let localSkippedCount = 0;

  try {
    if (prov === 'cloudflare') {
      const eligibleDocs = allDocs.filter((d) => getDocSizeBytes(d) <= MAX_KV_FILE_BYTES);
      const eligibleTrash = (state.trash || []).filter(
        (d) => getDocSizeBytes(d) <= MAX_KV_FILE_BYTES
      );
      localSkippedCount = allDocs.length - eligibleDocs.length;

      for (const doc of [...eligibleDocs, ...eligibleTrash]) {
        await uploadKvCloudFile(cfg, userK, doc, runtime.currentUser.passHash);
      }

      payloadDocs = buildKvManifestDocs(eligibleDocs);
      payloadTrash = buildKvManifestDocs(eligibleTrash);

      if (eligibleDocs.length === 0 && allDocs.length > 0 && !opts.allowEmpty) {
        runtime.isCloudSyncInProgress = false;
        if (dot) dot.className = 'cloud-status-dot connected';
        if (!isSilent) {
          showToast(
            'Large >20 MB files are kept in your local vault (up to 20 MB per file syncs to Cloudflare KV, 1 GB total).'
          );
        }
        return true;
      }
    } else {
      const packed = buildCloudSyncPayload(allDocs, state.trash);
      if (packed.cloudEligibleDocs.length === 0 && allDocs.length > 0 && !opts.allowEmpty) {
        runtime.isCloudSyncInProgress = false;
        if (dot) dot.className = 'cloud-status-dot connected';
        if (!isSilent) {
          showToast('Large files are saved in your local vault.');
        }
        return true;
      }
      payloadDocs = packed.packedDocs;
      payloadTrash = packed.cloudTrash;
      localSkippedCount = allDocs.length - payloadDocs.length;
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

    const encrypted = await encryptVaultPayload(payload, runtime.currentUser.passHash);
    const serializedPayload = JSON.stringify({
      user_id: userK,
      encrypted_data: encrypted,
      updated_at: new Date().toISOString(),
    });

    if (serializedPayload.length > 20 * 1024 * 1024) {
      console.warn('Vault manifest exceeds 20MB Cloudflare limit:', serializedPayload.length);
      if (dot) dot.className = 'cloud-status-dot warn';
      if (!isSilent) {
        showToast('Cloud manifest exceeds 20MB limit.', true);
      }
      return false;
    }

    if (prov === 'cloudflare') {
      await pushToCloudflare(cfg, userK, encrypted);
    } else {
      await pushToSupabase(cfg, userK, encrypted);
    }
    runtime.vaultHasPendingLocalChanges = false;
    localStorage.setItem(LS_LAST_SYNC, new Date().toISOString());
    updateCloudStatusUI();
    if (!isSilent) {
      const extra =
        localSkippedCount > 0 ? ` (${localSkippedCount} large >20 MB file(s) kept on device)` : '';
      showToast('Cloud sync complete!' + extra);
    }
    return true;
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
    const encrypted =
      prov === 'cloudflare'
        ? await pullFromCloudflare(cfg, userK)
        : await pullFromSupabase(cfg, userK);

    if (!encrypted) {
      alert('No synced vault found in the cloud for this account.');
      btn?.classList.remove('loading');
      return;
    }
    const decrypted = await decryptVaultPayload(encrypted, runtime.currentUser.passHash);
    if (Array.isArray(decrypted.docs)) {
      const hydrated =
        prov === 'cloudflare'
          ? await hydrateCloudDocsFromKv(cfg, userK, decrypted.docs, runtime.currentUser.passHash)
          : decrypted.docs;
      await reconcileWithCloudDocs(
        userK,
        hydrated,
        false,
        Array.isArray(decrypted.deletedIds) ? decrypted.deletedIds : []
      );
      showToast('Merged ' + hydrated.length + ' cloud document(s) safely!');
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
    const encrypted = await pullFromCloudflare(cfg, userK, undefined, '/api/vault/backup');
    if (!encrypted) {
      showToast('No rolling backup snapshot found on Cloudflare KV yet.', true);
      return;
    }
    const decrypted = await decryptVaultPayload(encrypted, runtime.currentUser.passHash);
    const docs = Array.isArray(decrypted.docs) ? decrypted.docs : [];
    if (docs.length === 0) {
      showToast('Backup snapshot contains 0 documents.', true);
      return;
    }
    const hydratedDocs = await hydrateCloudDocsFromKv(
      cfg,
      userK,
      docs,
      runtime.currentUser.passHash
    );
    const beforeCount = state.docs.length;
    await reconcileWithCloudDocs(userK, hydratedDocs, false, []);
    const restoredDiff = Math.max(0, state.docs.length - beforeCount);
    showToast(
      restoredDiff > 0
        ? `Recovered ${restoredDiff} missing file(s) from Cloud Backup Snapshot!`
        : `Merged ${docs.length} snapshot file(s) — all backup items are now in your vault.`
    );
    if (runtime.vaultHasPendingLocalChanges) {
      void syncVaultToCloud(true, { force: true });
    }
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
        ? ` (${skippedCount} large >12MB local file(s) omitted — download them individually)`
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
      const hydrated =
        prov === 'cloudflare'
          ? await hydrateCloudDocsFromKv(cfg, userK, decrypted.docs, hash, authToken)
          : decrypted.docs;
      for (const doc of hydrated) {
        doc.userKey = userK;
        await dbPutDoc(doc, hash);
      }
    }

    runtime.currentUser = restoredUser;
    runtime.currentUser._key = userK;
    sessionStorage.setItem(LS_SESSION, userK);
    localStorage.setItem(LS_REMEMBER, userK);

    closeGateRecoverModal();
    await uiHooks.enterApp();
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
    const encrypted =
      prov === 'cloudflare'
        ? await pullFromCloudflare(cfg, userK)
        : await pullFromSupabase(cfg, userK);

    if (encrypted) {
      const decrypted = await decryptVaultPayload(encrypted, runtime.currentUser.passHash);
      const cloudTime = new Date(encrypted.updated_at || encrypted.updatedAt || 0).getTime();
      const localTime = new Date(localStorage.getItem(LS_LAST_SYNC) || 0).getTime();
      const localDocs = (await dbGetAllDocs(userK)) || [];
      const cloudDocs = Array.isArray(decrypted.docs) ? decrypted.docs : [];
      const cloudDocIds = new Set(cloudDocs.map((d: VaultDoc) => d.id));
      const cloudEligibleLocal = localDocs.filter(
        (d) => !d.localOnly && getDocSizeBytes(d) <= MAX_KV_FILE_BYTES
      );
      const hasMismatch =
        cloudEligibleLocal.length !== cloudDocs.length ||
        cloudEligibleLocal.some((d) => !cloudDocIds.has(d.id));

      if (cloudDocs.length === 0 && localDocs.length > 0) {
        state.docs = localDocs.sort((a, b) => (b.addedAt || '').localeCompare(a.addedAt || ''));
        runtime.isVaultHydrated = true;
        uiHooks.render();
        await syncVaultToCloud(true, { force: true });
        showToast('Restored ' + localDocs.length + ' local file(s) to Cloud!');
      } else if (
        cloudDocs.length > 0 &&
        (cloudTime > localTime || localDocs.length === 0 || hasMismatch)
      ) {
        const hydratedCloud =
          prov === 'cloudflare'
            ? await hydrateCloudDocsFromKv(cfg, userK, cloudDocs, runtime.currentUser.passHash)
            : cloudDocs;
        await reconcileWithCloudDocs(
          userK,
          hydratedCloud,
          false,
          Array.isArray(decrypted.deletedIds) ? decrypted.deletedIds : []
        );
        localStorage.setItem(LS_LAST_SYNC, new Date(cloudTime || Date.now()).toISOString());
        showToast(
          'Synced from Cloud (' + hydratedCloud.length + ' ' + (hydratedCloud.length === 1 ? 'file' : 'files') + ')'
        );
        if (runtime.vaultHasPendingLocalChanges) {
          void syncVaultToCloud(true, { force: true });
        }
      }
    } else {
      const localDocs = (await dbGetAllDocs(userK)) || [];
      if (localDocs.length > 0) {
        runtime.isVaultHydrated = true;
        await syncVaultToCloud(true, { force: true });
      }
    }
  } catch (e) {
    console.warn('Auto-sync check notice:', e);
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

// Wire hook so state.ts & storage.ts can call syncVaultToCloud cleanly
uiHooks.syncVaultToCloud = syncVaultToCloud;
uiHooks.updateCloudStatusUI = updateCloudStatusUI;
