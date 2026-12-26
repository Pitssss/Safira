import type { VaultDoc, VaultFolder, VaultState, VaultUser } from '../types/vault';
import { DEFAULT_CATEGORIES, LS_USERS } from './icons';

export const state: VaultState = {
  category: '__all__',
  status: '__all__',
  search: '',
  docs: [],
  trash: [],
  deletedIds: [],
  selectedIds: new Set<string>(),
  fileTypeFilter: 'all',
  sortBy: 'newest',
};

export const runtime = {
  currentUser: null as VaultUser | null,
  editingId: null as string | null,
  pendingFile: null as Record<string, unknown> | null,
  currentDoc: null as VaultDoc | null,
  currentSelectedDocId: null as string | null,
  currentViewMode: (typeof localStorage !== 'undefined' ? localStorage.getItem('cs_view_mode_v2') : null) || 'grid',
  lastFilteredDocs: [] as VaultDoc[],
  lastInspectorPreviewKey: null as string | null,
  browserStorageQuotaBytes: null as number | null,
  currentEditingFolderId: null as string | null,
  selectedFolderColor: '#3B82F6',
  returnToDocModalAfterFolder: false,
  isCloudR2Available: false,
  isCloudSyncInProgress: false,
  pendingCloudSyncRequest: false,
  isVaultHydrated: false,
  isLoadingVault: false,
  vaultHasPendingLocalChanges: false,
  cloudVaultRev: null as number | null,
  cloudSyncVerified: false,
  currentCloudProvider: 'cloudflare',
  currentRecProvider: 'cloudflare',
  currentInspectorTab: 'details',
  currentPdfZoom: 1.0,
  currentDocxZoom: 1.0,
  pdfjsLoadRetryScheduled: false,
  pdfjsRetryAttempts: 0,
  deferredPrompt: null as any,
  tempAvatarData: null as string | null,
  tempAvatarColor: null as string | null,
  autoLockTimerId: null as ReturnType<typeof setTimeout> | null,
  autoLockListenersBound: false,
  CATEGORIES: [...DEFAULT_CATEGORIES] as VaultFolder[],
  CAT_MAP: Object.fromEntries(DEFAULT_CATEGORIES.map((c) => [c.id, c])) as Record<string, VaultFolder>,
};

export const uiHooks = {
  render: () => {},
  renderAll: () => {},
  refreshCategories: () => {},
  buildCategoryNav: () => {},
  populateCategorySelect: () => {},
  renderQuickFolders: () => {},
  updateCloudStatusUI: () => {},
  syncVaultToCloud: async (_isSilent?: boolean, _opts?: Record<string, unknown>): Promise<boolean> => false,
  enterApp: async (_opts?: { skipInitialPull?: boolean }) => {},
  showLogin: (_msg?: string) => {},
  updateInspector: (_doc: VaultDoc | null) => {},
  updateStorageWidget: () => {},
  lockVault: async () => {},
  refreshOpenDetail: (_id: string) => {},
};

let toastTimer: ReturnType<typeof setTimeout> | null = null;

export function showToast(msg: string, isErr = false): void {
  const t = document.getElementById('toast');
  const txt = document.getElementById('toast-text');
  if (!t || !txt) return;
  txt.textContent = msg;
  const dot = t.querySelector<HTMLElement>('.dot');
  if (dot) {
    dot.style.background = isErr ? 'var(--bad, #C9684F)' : 'var(--ok, #6FA97A)';
  }
  t.classList.add('show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    t.classList.remove('show');
  }, 2800);
}

export function renderAll(): void {
  uiHooks.render();
}

export function setBodyModalLock(locked: boolean): void {
  if (locked) {
    document.body.classList.add('modal-open');
    return;
  }
  setTimeout(() => {
    const anyOpen = document.querySelector('.overlay.show, #qr-overlay.show');
    if (!anyOpen) {
      document.body.classList.remove('modal-open');
    }
  }, 15);
}

export function userKey(name: string): string {
  return (name || '').trim().toLowerCase();
}

export function getActiveUserKey(): string | null {
  if (!runtime.currentUser) return null;
  return runtime.currentUser._key || userKey(runtime.currentUser.name);
}

export function getUsers(): Record<string, VaultUser> {
  try {
    return JSON.parse(localStorage.getItem(LS_USERS) || '{}');
  } catch {
    return {};
  }
}

export function saveUsers(users: Record<string, VaultUser>): void {
  localStorage.setItem(LS_USERS, JSON.stringify(users));
}

/* ---------------- DELETION TOMBSTONES (PREVENT RE-APPEARING & FALSE WIPES) ---------------- */
export function getDeletedDocIds(userK?: string | null): string[] {
  const k = userK || getActiveUserKey();
  if (!k) return [];
  try {
    const raw = JSON.parse(localStorage.getItem('keepsafe_deleted_ids_' + k) || '[]');
    return Array.isArray(raw) ? raw.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function saveDeletedDocIds(userK: string, ids: string[]): void {
  const unique = Array.from(new Set(ids)).slice(-500);
  state.deletedIds = unique;
  try {
    localStorage.setItem('keepsafe_deleted_ids_' + userK, JSON.stringify(unique));
  } catch {}
}

export function markDocIdsDeleted(ids: string[]): void {
  const k = getActiveUserKey();
  if (!k || !ids.length) return;
  const merged = Array.from(new Set([...getDeletedDocIds(k), ...ids]));
  saveDeletedDocIds(k, merged);
}

export function unmarkDocIdDeleted(id: string): void {
  const k = getActiveUserKey();
  if (!k || !id) return;
  const filtered = getDeletedDocIds(k).filter((x) => x !== id);
  saveDeletedDocIds(k, filtered);
}
