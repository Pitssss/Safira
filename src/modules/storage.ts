import type { CloudConfig, VaultDoc, VaultFolder } from '../types/vault';
import {
  computeFileFingerprint,
  decryptDocFromLocalDB,
  encryptDocForLocalDB,
  getLocalEncryptionKey,
} from './crypto';
import {
  DB_NAME,
  DB_STORE,
  DB_VERSION,
  DEFAULT_CF_WORKER,
  DEFAULT_CATEGORIES,
  ICONS,
  INLINE_DATAURL_MAX_BYTES,
  LS_CLOUD_CONFIG,
  MAX_KV_FILE_BYTES,
} from './icons';
import {
  getActiveUserKey,
  getDeletedDocIds,
  getUsers,
  runtime,
  saveDeletedDocIds,
  saveUsers,
  showToast,
  state,
  uiHooks,
  userKey,
} from './state';

let dbPromise: Promise<IDBDatabase> | null = null;

export const docBlobUrlCache = new Map<string, string>();
export const pdfBlobUrlCache = new Map<string, string>();
export const videoBlobUrlCache = new Map<string, string>();

if (typeof navigator !== 'undefined' && navigator.storage && navigator.storage.estimate) {
  navigator.storage
    .estimate()
    .then((est) => {
      if (est && est.quota) runtime.browserStorageQuotaBytes = est.quota;
    })
    .catch(() => {});
}

export function openVaultDB(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      dbPromise = null;
      reject(new Error('IndexedDB open timed out'));
    }, 6000);
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (err) {
      clearTimeout(timer);
      dbPromise = null;
      reject(err);
      return;
    }
    req.onupgradeneeded = (e) => {
      const db = (e.target as IDBOpenDBRequest).result;
      if (!db.objectStoreNames.contains(DB_STORE)) {
        const store = db.createObjectStore(DB_STORE, { keyPath: 'id' });
        store.createIndex('userKey', 'userKey', { unique: false });
      }
    };
    req.onblocked = () => {
      console.warn('IndexedDB open blocked by another tab');
    };
    req.onsuccess = () => {
      clearTimeout(timer);
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      clearTimeout(timer);
      dbPromise = null;
      console.error('IndexedDB open error:', req.error);
      reject(req.error);
    };
  });
  return dbPromise;
}

const META_CACHE_PREFIX = 'safira_meta_cache_v1_';

export function saveDocsMetaCache(userK: string, docs: VaultDoc[]): void {
  if (!userK || !Array.isArray(docs)) return;
  try {
    const slim = docs
      .filter((d) => d && d.id)
      .map((d) => ({
        id: d.id,
        userKey: d.userKey || userK,
        name: d.name,
        title: d.title,
        category: d.category,
        expiry: d.expiry,
        tags: Array.isArray(d.tags) ? d.tags : undefined,
        starred: d.starred,
        fileName: d.fileName,
        fileType: d.fileType,
        fileSize: d.fileSize,
        addedAt: d.addedAt,
        editedAt: d.editedAt,
        updatedAt: d.updatedAt,
        kvFileId: d.kvFileId,
        kvStored: d.kvStored,
        kvChunkCount: d.kvChunkCount,
        kvSyncedHash: d.kvSyncedHash,
        localOnly: d.localOnly,
      }));
    localStorage.setItem(META_CACHE_PREFIX + userK, JSON.stringify(slim));
  } catch {}
}

export function loadDocsMetaCache(userK: string): VaultDoc[] {
  if (!userK) return [];
  try {
    const raw = localStorage.getItem(META_CACHE_PREFIX + userK);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.map((d) => ({ ...d, _metaCacheStub: true } as VaultDoc & { _metaCacheStub?: boolean }))
      : [];
  } catch {
    return [];
  }
}

export function clearDocsMetaCache(userK?: string | null): void {
  try {
    if (userK) {
      localStorage.removeItem(META_CACHE_PREFIX + userK);
      return;
    }
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(META_CACHE_PREFIX)) keys.push(k);
    }
    keys.forEach((k) => localStorage.removeItem(k));
  } catch {}
}

export async function dbGetAllDocs(
  userK: string,
  explicitPassHash?: string
): Promise<VaultDoc[] | null> {
  try {
    const db = await openVaultDB();
    const rawList = await new Promise<VaultDoc[]>((resolve, reject) => {
      const tx = db.transaction(DB_STORE, 'readonly');
      const store = tx.objectStore(DB_STORE);
      const index = store.index('userKey');
      const req = index.getAll(userK);
      req.onsuccess = () => resolve((req.result as VaultDoc[]) || []);
      req.onerror = () => reject(req.error);
    });
    const passHash = explicitPassHash || (runtime.currentUser && runtime.currentUser.passHash);
    const aesKey = passHash ? await getLocalEncryptionKey(userK, passHash) : null;
    const out: VaultDoc[] = [];
    const BATCH_SIZE = 6;
    for (let i = 0; i < rawList.length; i += BATCH_SIZE) {
      const batch = rawList.slice(i, i + BATCH_SIZE);
      const decrypted = await Promise.all(
        batch.map((item) => decryptDocFromLocalDB(item, userK, explicitPassHash, aesKey))
      );
      out.push(...decrypted);
    }
    return out;
  } catch (err) {
    console.warn('Falling back from IndexedDB:', err);
    return null;
  }
}

export async function dbPutDoc(doc: VaultDoc, explicitPassHash?: string): Promise<boolean> {
  try {
    const toStore = await encryptDocForLocalDB(doc, explicitPassHash);
    const db = await openVaultDB();
    return await new Promise<boolean>((resolve, reject) => {
      const tx = db.transaction(DB_STORE, 'readwrite');
      const store = tx.objectStore(DB_STORE);
      store.put(toStore);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } catch (err) {
    console.error('IndexedDB put error:', err);
    return false;
  }
}

export async function dbDeleteDoc(id: string): Promise<boolean> {
  try {
    const db = await openVaultDB();
    return await new Promise<boolean>((resolve, reject) => {
      const tx = db.transaction(DB_STORE, 'readwrite');
      const store = tx.objectStore(DB_STORE);
      store.delete(id);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } catch (err) {
    console.error('IndexedDB delete error:', err);
    return false;
  }
}

export async function dbClearAllDocs(): Promise<void> {
  try {
    const db = await openVaultDB();
    const tx = db.transaction(DB_STORE, 'readwrite');
    tx.objectStore(DB_STORE).clear();
  } catch {}
}

function docTimestamp(doc: VaultDoc): string {
  return String(doc.updatedAt || doc.editedAt || doc.addedAt || '');
}

function mergeDocVariant(primary: VaultDoc, secondary: VaultDoc): VaultDoc {
  const merged: VaultDoc = { ...secondary, ...primary };
  if (!merged.fileDataUrl && secondary.fileDataUrl) merged.fileDataUrl = secondary.fileDataUrl;
  if (!merged.dataUrl && secondary.dataUrl) merged.dataUrl = secondary.dataUrl;
  if (!(merged.fileBlob instanceof Blob) && secondary.fileBlob instanceof Blob) {
    merged.fileBlob = secondary.fileBlob;
    merged.localOnly = secondary.localOnly;
  }
  if (!merged.pdfThumbnail && secondary.pdfThumbnail) merged.pdfThumbnail = secondary.pdfThumbnail;
  if (!merged.r2Stored && secondary.r2Stored) {
    merged.r2Stored = secondary.r2Stored;
    merged.r2Size = secondary.r2Size;
  }
  if (!merged.kvFileId && secondary.kvFileId) {
    merged.kvFileId = secondary.kvFileId;
    merged.kvStored = secondary.kvStored;
    merged.kvSyncedHash = secondary.kvSyncedHash;
    merged.kvChunkCount = secondary.kvChunkCount;
  } else if (merged.kvFileId && !merged.kvChunkCount && secondary.kvChunkCount) {
    merged.kvChunkCount = secondary.kvChunkCount;
  }
  return merged;
}

/**
 * Safe Union-Merge reconciliation with Cloud Vault Docs.
 * Never deletes unsynced or >12MB local documents unless their ID is in deletedIds tombstones
 * or inside the local Recycle Bin (state.trash).
 */
export async function reconcileWithCloudDocs(
  userK: string,
  cloudDocs: VaultDoc[],
  allowEmptyWipe = false,
  cloudDeletedIds: string[] = [],
  cloudTrash: VaultDoc[] = []
): Promise<boolean> {
  if (!Array.isArray(cloudDocs)) return false;
  const localDocs = (await dbGetAllDocs(userK)) || [];
  if (cloudDocs.length === 0 && localDocs.length > 0 && !allowEmptyWipe) {
    console.warn('Cloud snapshot is empty — preserving non-empty local vault');
  }

  const combinedDeleted = Array.from(
    new Set([...getDeletedDocIds(userK), ...(Array.isArray(cloudDeletedIds) ? cloudDeletedIds : [])])
  );
  saveDeletedDocIds(userK, combinedDeleted);

  const deletedSet = new Set<string>(combinedDeleted);
  const trashSet = new Set<string>((state.trash || []).map((t) => t.id));
  const cloudDocIds = new Set<string>(cloudDocs.map((d) => d.id));
  const mergedMap = new Map<string, VaultDoc>();

  for (const local of localDocs) {
    if (!local || !local.id) continue;
    if (deletedSet.has(local.id) || trashSet.has(local.id)) {
      await dbDeleteDoc(local.id);
      continue;
    }
    const localSize = getDocSizeBytes(local);
    if (local.localOnly && localSize <= MAX_KV_FILE_BYTES) {
      local.localOnly = false;
      runtime.vaultHasPendingLocalChanges = true;
    }
    mergedMap.set(local.id, local);
    if (!cloudDocIds.has(local.id) && !local.localOnly && localSize <= MAX_KV_FILE_BYTES) {
      runtime.vaultHasPendingLocalChanges = true;
    }
  }

  for (const rawCloudDoc of cloudDocs) {
    if (!rawCloudDoc || !rawCloudDoc.id) continue;
    if (deletedSet.has(rawCloudDoc.id) || trashSet.has(rawCloudDoc.id)) continue;

    const cloudDoc: VaultDoc = { ...rawCloudDoc, userKey: userK };
    const existingLocal = mergedMap.get(cloudDoc.id);
    if (!existingLocal) {
      await dbPutDoc(cloudDoc);
      mergedMap.set(cloudDoc.id, cloudDoc);
    } else {
      const pickCloud = docTimestamp(cloudDoc) > docTimestamp(existingLocal);
      const winner = pickCloud
        ? mergeDocVariant(cloudDoc, existingLocal)
        : mergeDocVariant(existingLocal, cloudDoc);
      winner.userKey = userK;
      await dbPutDoc(winner);
      mergedMap.set(cloudDoc.id, winner);
    }
  }

  // Union-merge cloudTrash into state.trash for items not deleted and not active
  if (Array.isArray(cloudTrash) && cloudTrash.length > 0) {
    if (!state.trash) state.trash = [];
    let trashChanged = false;
    for (const t of cloudTrash) {
      if (!t || !t.id) continue;
      if (deletedSet.has(t.id) || mergedMap.has(t.id) || trashSet.has(t.id)) continue;
      state.trash.push({ ...t, userKey: '__trash__' + userK });
      trashSet.add(t.id);
      trashChanged = true;
    }
    if (trashChanged) {
      state.trash.sort((a, b) =>
        String(b.trashedAt || '').localeCompare(String(a.trashedAt || ''))
      );
      await saveTrash();
    }
  }

  state.docs = Array.from(mergedMap.values()).sort((a, b) =>
    (b.addedAt || '').localeCompare(a.addedAt || '')
  );
  saveDocsMetaCache(userK, state.docs);
  uiHooks.render();
  return true;
}

export function getCloudConfig(): CloudConfig {
  try {
    const cfg = JSON.parse(localStorage.getItem(LS_CLOUD_CONFIG) || '{}') as CloudConfig;
    const defaultUrl =
      typeof window !== 'undefined' &&
      window.location.origin &&
      window.location.origin.startsWith('http') &&
      window.location.origin.includes('workers.dev')
        ? window.location.origin
        : DEFAULT_CF_WORKER;

    const isLocalHostUrl = (val?: string) =>
      typeof val === 'string' && /^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(val.trim());
    const needsHttpsHeal =
      typeof window !== 'undefined' &&
      window.location.protocol === 'https:' &&
      (isLocalHostUrl(cfg.cfUrl) || isLocalHostUrl(cfg.url));

    if (!cfg.cfUrl || !cfg.url || needsHttpsHeal) {
      cfg.provider = 'cloudflare';
      cfg.cfUrl = defaultUrl;
      cfg.url = defaultUrl;
      if (cfg.autosync === undefined) cfg.autosync = true;
      if (cfg.syncOnOpen === undefined) cfg.syncOnOpen = true;
      try {
        localStorage.setItem(LS_CLOUD_CONFIG, JSON.stringify(cfg));
      } catch {}
    }
    return cfg;
  } catch {
    return {
      provider: 'cloudflare',
      cfUrl: DEFAULT_CF_WORKER,
      url: DEFAULT_CF_WORKER,
      autosync: true,
      syncOnOpen: true,
    };
  }
}

export function saveCloudConfig(cfg: CloudConfig): void {
  localStorage.setItem(LS_CLOUD_CONFIG, JSON.stringify(cfg));
}

export function isCloudConfigured(_cfg: CloudConfig = getCloudConfig()): boolean {
  return true;
}

export function buildCloudSyncPayload(allDocsList: VaultDoc[], trashList: VaultDoc[]) {
  const allDocs = allDocsList || [];
  const cloudEligibleDocs = allDocs.filter((d) => !(d.fileBlob instanceof Blob) && !d.localOnly);
  const cloudTrash = (trashList || []).filter((d) => !(d.fileBlob instanceof Blob) && !d.localOnly);
  const MAX_RAW_SYNC_BYTES = 18 * 1024 * 1024;
  let runningBytes = 0;
  const packedDocs: VaultDoc[] = [];
  for (const d of cloudEligibleDocs) {
    const approx =
      (d.fileDataUrl ? d.fileDataUrl.length : 0) +
      (typeof d.pdfThumbnail === 'string' ? d.pdfThumbnail.length : 0) +
      2048;
    if (packedDocs.length > 0 && runningBytes + approx > MAX_RAW_SYNC_BYTES) continue;
    runningBytes += approx;
    packedDocs.push(d);
  }
  return { packedDocs, cloudTrash, cloudEligibleDocs };
}

export function buildKvManifestDocs(docsList: VaultDoc[]): VaultDoc[] {
  return (docsList || [])
    .filter((d) => d && ((d.kvStored && d.kvFileId) || !(d.fileBlob instanceof Blob)))
    .map((d) => {
      if (d.kvStored && d.kvFileId) {
        const stripped: VaultDoc = { ...d };
        delete stripped.fileDataUrl;
        delete stripped.dataUrl;
        delete stripped.fileBlob;
        delete stripped.pdfThumbnail;
        delete stripped.videoThumbnail;
        return stripped;
      }
      return d;
    });
}

export async function docToRawBytes(doc: VaultDoc): Promise<Uint8Array | null> {
  if (!doc) return null;
  if (doc.fileBlob instanceof Blob) {
    return new Uint8Array(await doc.fileBlob.arrayBuffer());
  }
  const url = doc.fileDataUrl || doc.dataUrl;
  if (!url) return null;
  const commaIdx = url.indexOf(',');
  if (url.startsWith('data:') && commaIdx >= 0) {
    const meta = url.slice(0, commaIdx);
    const payload = url.slice(commaIdx + 1);
    if (/;base64/i.test(meta)) {
      const binStr = atob(payload.replace(/\s+/g, ''));
      const out = new Uint8Array(binStr.length);
      for (let i = 0; i < binStr.length; i++) out[i] = binStr.charCodeAt(i);
      return out;
    }
    return new TextEncoder().encode(decodeURIComponent(payload));
  }
  try {
    const res = await fetch(url);
    return new Uint8Array(await res.arrayBuffer());
  } catch {
    return null;
  }
}

export async function hydrateDocWithBytes(
  doc: VaultDoc,
  rawBytesOrBlob: Uint8Array | Blob
): Promise<VaultDoc> {
  const mime =
    doc.fileType ||
    (rawBytesOrBlob instanceof Blob && rawBytesOrBlob.type) ||
    'application/octet-stream';
  const blob =
    rawBytesOrBlob instanceof Blob
      ? rawBytesOrBlob.type === mime
        ? rawBytesOrBlob
        : new Blob([rawBytesOrBlob], { type: mime })
      : new Blob([rawBytesOrBlob as BlobPart], { type: mime });
  const out: VaultDoc = { ...doc };
  if (blob.size > INLINE_DATAURL_MAX_BYTES) {
    out.fileBlob = blob;
    out.fileDataUrl = null;
    out.localOnly = false;
  } else {
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('Failed to encode hydrated file'));
      reader.readAsDataURL(blob);
    });
    out.fileDataUrl = dataUrl;
    out.fileBlob = null;
    out.localOnly = false;
  }
  return out;
}

export function getUserFolders(): VaultFolder[] {
  if (runtime.currentUser && Array.isArray(runtime.currentUser.folders)) {
    return runtime.currentUser.folders;
  }
  const userK = getActiveUserKey();
  if (userK) {
    try {
      const local = JSON.parse(localStorage.getItem('keepsafe_folders_' + userK) || '[]');
      if (Array.isArray(local)) return local;
    } catch {}
  }
  return [];
}

export function saveUserFolders(folders: VaultFolder[]): void {
  if (!runtime.currentUser) return;
  runtime.currentUser.folders = folders;
  const userK = runtime.currentUser._key || userKey(runtime.currentUser.name);
  try {
    localStorage.setItem('keepsafe_folders_' + userK, JSON.stringify(folders));
  } catch {}
  const users = getUsers();
  if (users[userK]) {
    users[userK].folders = folders;
    saveUsers(users);
  }
  const cloudCfg = getCloudConfig();
  if (isCloudConfigured(cloudCfg) && cloudCfg.autosync !== false) {
    void uiHooks.syncVaultToCloud(true);
  }
}

export function refreshCategories(): void {
  const custom = getUserFolders();
  const base = DEFAULT_CATEGORIES.map((c) => {
    const override = custom.find((x) => x.id === c.id);
    return override ? { ...c, ...override } : { ...c };
  });
  const customOnly = custom.filter((x) => !DEFAULT_CATEGORIES.some((d) => d.id === x.id));
  runtime.CATEGORIES = [...base, ...customOnly];
  runtime.CAT_MAP = Object.fromEntries(runtime.CATEGORIES.map((c) => [c.id, c]));

  uiHooks.buildCategoryNav();
  uiHooks.populateCategorySelect();
  uiHooks.renderQuickFolders();
}

export function getCatLabel(catId: string): string {
  return (runtime.CAT_MAP[catId] && runtime.CAT_MAP[catId].label) || catId || 'General';
}

export function getCatIcon(catId: string): string {
  return (runtime.CAT_MAP[catId] && runtime.CAT_MAP[catId].icon) || ICONS.all || '';
}

export function getCatColor(catId: string): string {
  return (runtime.CAT_MAP[catId] && runtime.CAT_MAP[catId].color) || 'var(--primary)';
}

export function getDocMediaUrl(doc: VaultDoc | null | undefined): string | null {
  if (!doc) return null;
  if (doc.fileDataUrl) return doc.fileDataUrl;
  if (doc.dataUrl) return doc.dataUrl;
  if (doc.fileBlob instanceof Blob) {
    if (docBlobUrlCache.has(doc.id)) return docBlobUrlCache.get(doc.id)!;
    const url = URL.createObjectURL(doc.fileBlob);
    docBlobUrlCache.set(doc.id, url);
    return url;
  }
  return null;
}

export function revokeDocMediaUrls(docId: string): void {
  if (!docId) return;
  [docBlobUrlCache, pdfBlobUrlCache, videoBlobUrlCache].forEach((cache) => {
    if (cache && cache.has(docId)) {
      try {
        URL.revokeObjectURL(cache.get(docId)!);
      } catch {}
      cache.delete(docId);
    }
  });
}

export function loadFileIntoForm(
  file: File,
  stripExtForTitle: boolean,
  fileHash: string | null,
  onPreview: (fd: Record<string, any>) => void
): void {
  if (!file) return;
  const nameField = document.getElementById('f-name') as HTMLInputElement | null;
  if (nameField && !nameField.value) {
    nameField.value = stripExtForTitle ? file.name.replace(/\.[^/.]+$/, '') : file.name;
  }
  const mime = file.type || 'application/octet-stream';
  if (file.size > INLINE_DATAURL_MAX_BYTES) {
    if (state.fileData && state.fileData._tempPreviewUrl) {
      try {
        URL.revokeObjectURL(state.fileData._tempPreviewUrl);
      } catch {}
    }
    const previewUrl = URL.createObjectURL(file);
    state.fileData = {
      blob: file,
      dataUrl: null,
      previewUrl,
      _tempPreviewUrl: previewUrl,
      name: file.name,
      type: mime,
      size: file.size,
      fileHash: fileHash || null,
      localOnly: file.size > MAX_KV_FILE_BYTES,
    };
    onPreview(state.fileData);
    return;
  }
  const reader = new FileReader();
  reader.onload = (ev) => {
    if (state.fileData && state.fileData._tempPreviewUrl) {
      try {
        URL.revokeObjectURL(state.fileData._tempPreviewUrl);
      } catch {}
    }
    const res = ev.target?.result as string;
    state.fileData = {
      blob: null,
      dataUrl: res,
      previewUrl: res,
      name: file.name,
      type: mime,
      size: file.size,
      fileHash: fileHash || null,
      localOnly: false,
    };
    onPreview(state.fileData);
  };
  reader.readAsDataURL(file);
}

export async function saveTrash(): Promise<void> {
  if (!runtime.currentUser) return;
  const userK = getActiveUserKey()!;
  const trashKey = '__trash__' + userK;
  const lsTrash: VaultDoc[] = [];
  for (const item of state.trash || []) {
    if (item && item.fileBlob instanceof Blob) {
      await dbPutDoc({ ...item, userKey: trashKey });
    } else {
      lsTrash.push(item);
    }
  }
  try {
    localStorage.setItem('keepsafe_trash_' + userK, JSON.stringify(lsTrash));
  } catch (e) {
    console.warn('LocalStorage trash save notice:', e);
  }
}

export async function loadTrash(): Promise<VaultDoc[]> {
  if (!runtime.currentUser) return [];
  const userK = getActiveUserKey()!;
  const idbTrash = (await dbGetAllDocs('__trash__' + userK)) || [];
  let lsTrash: VaultDoc[] = [];
  try {
    lsTrash = JSON.parse(localStorage.getItem('keepsafe_trash_' + userK) || '[]');
  } catch {
    lsTrash = [];
  }
  const byId = new Map<string, VaultDoc>();
  for (const d of lsTrash) {
    if (d && d.id) byId.set(d.id, d);
  }
  for (const d of idbTrash) {
    if (d && d.id) byId.set(d.id, d);
  }
  return Array.from(byId.values()).sort((a, b) =>
    String(b.trashedAt || '').localeCompare(String(a.trashedAt || ''))
  );
}

export async function loadDocs(): Promise<void> {
  if (!runtime.currentUser) return;
  const userK = getActiveUserKey()!;
  state.deletedIds = getDeletedDocIds(userK);
  const [trashItems, idbDocs] = await Promise.all([loadTrash(), dbGetAllDocs(userK)]);
  state.trash = trashItems;

  let legacyDocs: VaultDoc[] = [];
  try {
    legacyDocs = JSON.parse(localStorage.getItem(String(runtime.currentUser.docsKey || '')) || '[]');
  } catch {
    legacyDocs = [];
  }

  let nextDocs: VaultDoc[];
  if (idbDocs !== null) {
    if (legacyDocs.length > 0) {
      for (const doc of legacyDocs) {
        if (!idbDocs.some((d) => d.id === doc.id)) {
          doc.userKey = userK;
          await dbPutDoc(doc);
          idbDocs.push(doc);
        }
      }
      try {
        if (runtime.currentUser.docsKey) localStorage.removeItem(String(runtime.currentUser.docsKey));
      } catch {}
    }
    nextDocs = idbDocs.sort((a, b) => (b.addedAt || '').localeCompare(a.addedAt || ''));
  } else {
    nextDocs = legacyDocs;
  }

  if (nextDocs.length > 0 || !runtime.isLoadingVault || !state.docs || state.docs.length === 0) {
    state.docs = nextDocs;
  }
  if (state.docs.length > 0 && !state.docs.some((d) => (d as VaultDoc & { _metaCacheStub?: boolean })._metaCacheStub)) {
    saveDocsMetaCache(userK, state.docs);
  }
}

export async function saveDocs(): Promise<boolean> {
  if (!runtime.currentUser) return false;
  runtime.vaultHasPendingLocalChanges = true;
  const userK = getActiveUserKey()!;
  try {
    for (const doc of state.docs) {
      doc.userKey = userK;
      const ok = await dbPutDoc(doc);
      if (!ok) throw new Error('IndexedDB write failed');
    }
    saveDocsMetaCache(userK, state.docs);
    return true;
  } catch {
    const hasBlobs = state.docs.some((d) => d && d.fileBlob instanceof Blob);
    if (hasBlobs) {
      showToast('Browser IndexedDB storage is full — free disk space to save large files', true);
      return false;
    }
    try {
      if (runtime.currentUser.docsKey) {
        localStorage.setItem(String(runtime.currentUser.docsKey), JSON.stringify(state.docs));
      }
      return true;
    } catch {
      showToast('Storage full — try a smaller file', true);
      return false;
    }
  }
}

export function computeStatus(doc: VaultDoc): string {
  if (!doc.expiry) return 'active';
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const exp = new Date(doc.expiry + 'T00:00:00');
  const diffDays = Math.round((exp.getTime() - today.getTime()) / 86400000);
  if (diffDays < 0) return 'expired';
  if (diffDays <= 60) return 'expiring';
  return 'active';
}

export function getDocSizeBytes(doc: VaultDoc | null | undefined): number {
  if (!doc) return 0;
  if (typeof doc.fileSize === 'number' && doc.fileSize > 0) return doc.fileSize;
  if (doc.fileBlob instanceof Blob && doc.fileBlob.size > 0) return doc.fileBlob.size;
  const fileUrl = doc.fileDataUrl || doc.dataUrl;
  if (fileUrl) return Math.round(fileUrl.length * 0.75);
  return 0;
}

export function formatDocSize(doc: VaultDoc): string {
  const bytes = getDocSizeBytes(doc);
  return bytes > 0 ? `${bytes < 1024 ? bytes + ' B' : bytes < 1048576 ? (bytes / 1024).toFixed(1) + ' KB' : bytes < 1073741824 ? (bytes / 1048576).toFixed(1) + ' MB' : (bytes / 1073741824).toFixed(2) + ' GB'}` : '—';
}

export { computeFileFingerprint };
