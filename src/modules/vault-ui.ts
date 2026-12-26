import type { FileTypeMeta, VaultDoc } from '../types/vault';
import { closeProfileModal, syncMobileNav } from './auth';
import {
  closeCloudModal,
  closeGateRecoverModal,
  deleteKvCloudFile,
  downloadKvCloudFile,
  ensureDocHydrated,
  openCloudModal,
  openGateRecoverModal,
  syncR2LargeDoc,
  syncVaultToCloud,
} from './cloud';
import { computeFileFingerprint } from './crypto';
import {
  escapeHtml,
  FOLDER_COLORS,
  formatDate,
  formatStorageBytes,
  ICONS,
  INLINE_DATAURL_MAX_BYTES,
  MAX_KV_FILE_BYTES,
  VAULT_CLOUD_KV_QUOTA_BYTES,
} from './icons';
import {
  dismissExpiryBanner,
  getPdfBlobUrl,
  getPdfThumbFromCache,
  getPdfThumbnailUrl,
  getVideoThumbFromCache,
  getVideoThumbnailUrl,
  isAudioDoc,
  isCsvDoc,
  isDocxDoc,
  isExcelDoc,
  isJsonDoc,
  isMarkdownDoc,
  isPdfDoc,
  isVideoDoc,
  mountPlayableVideo,
  readDocAsText,
  renderCsvTable,
  renderDocxViewer,
  renderExcelViewer,
  renderExpiryBanner,
  renderPdfViewer,
  renderSafeMarkdown,
  viewExpiringDocs,
} from './previews';
import {
  getActiveUserKey,
  markDocIdsDeleted,
  runtime,
  setBodyModalLock,
  showToast,
  state,
  uiHooks,
  unmarkDocIdDeleted,
} from './state';
import {
  computeStatus,
  dbDeleteDoc,
  dbPutDoc,
  formatDocSize,
  getCatColor,
  getCatIcon,
  getCatLabel,
  getCloudConfig,
  getDocMediaUrl,
  getDocSizeBytes,
  getUserFolders,
  isCloudConfigured,
  loadFileIntoForm,
  refreshCategories,
  revokeDocMediaUrls,
  saveDocs,
  saveDocsMetaCache,
  saveTrash,
  saveUserFolders,
} from './storage';
import { buildZipBlob } from './zip';

/* ================= SIDEBAR NAV & DYNAMIC FOLDERS ================= */
export function buildCategoryNav(): void {
  const list = document.getElementById('category-list');
  if (!list) return;
  list.innerHTML = runtime.CATEGORIES.map(
    (c) => `
    <div class="cs-nav-item ${state.category === c.id ? 'active' : ''}" data-cat="${c.id}" data-context-target="folder" onclick="setCategory('${c.id}')" oncontextmenu="handleFolderContextMenu(event, '${c.id}')" ondragover="event.preventDefault(); this.classList.add('cs-drop-target');" ondragleave="this.classList.remove('cs-drop-target');" ondrop="handleFolderDrop(event, '${c.id}')">
      <div class="cs-nav-left">
        <span class="cs-folder-dot" style="background:${c.color || 'var(--folder-gold)'};"></span>
        <span style="white-space:nowrap; overflow:hidden; text-overflow:ellipsis; max-width:115px;" title="${escapeHtml(c.label)}">${escapeHtml(c.label)}</span>
      </div>
      <div style="display:flex; align-items:center; gap:4px;">
        <span class="cs-nav-badge" id="count-${c.id}">0</span>
        <button class="cs-folder-opt-btn" onclick="event.stopPropagation(); openFolderOptionsModal('${c.id}')" title="Edit Folder">
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none"><circle cx="8" cy="3" r="1.5" fill="currentColor"/><circle cx="8" cy="8" r="1.5" fill="currentColor"/><circle cx="8" cy="13" r="1.5" fill="currentColor"/></svg>
        </button>
      </div>
    </div>
  `
  ).join('');
}

export function renderQuickFolders(): void {
  const container = document.getElementById('cs-quick-folders-container');
  if (!container) return;

  const counts: Record<string, number> = {};
  runtime.CATEGORIES.forEach((c) => (counts[c.id] = 0));
  if (state && state.docs) {
    state.docs.forEach((d) => {
      counts[d.category] = (counts[d.category] || 0) + 1;
    });
  }

  const cardsHtml = runtime.CATEGORIES.map(
    (c) => `
    <div class="cs-folder-card ${state.category === c.id ? 'active-folder' : ''}" data-cat="${c.id}" data-context-target="folder" onclick="setCategory('${c.id}')" oncontextmenu="handleFolderContextMenu(event, '${c.id}')" ondragover="event.preventDefault(); this.classList.add('cs-drop-target');" ondragleave="this.classList.remove('cs-drop-target');" ondrop="handleFolderDrop(event, '${c.id}')">
      <div class="cs-folder-icon" style="color:${c.color || 'var(--primary)'};">
        <svg width="15" height="15" viewBox="0 0 20 20" fill="none"><path d="M2.5 5.5C2.5 4.67 3.17 4 4 4H7.5L9.5 6H16C16.83 6 17.5 6.67 17.5 7.5V14.5C17.5 15.33 16.83 16 16 16H4C3.17 16 2.5 15.33 2.5 14.5V5.5Z" fill="${c.color ? c.color + '28' : 'var(--folder-bg)'}" stroke="currentColor" stroke-width="1.5"/></svg>
      </div>
      <span style="font-weight:500; color:var(--text); white-space:nowrap;" title="${escapeHtml(c.label)}">${escapeHtml(c.label)}</span>
      <span class="cs-folder-count-pill" id="quick-count-${c.id}">${counts[c.id] || 0}</span>
      <button class="cs-card-opt-btn" onclick="event.stopPropagation(); openFolderOptionsModal('${c.id}')" title="Edit Folder">
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none"><circle cx="8" cy="3" r="1.5" fill="currentColor"/><circle cx="8" cy="8" r="1.5" fill="currentColor"/><circle cx="8" cy="13" r="1.5" fill="currentColor"/></svg>
      </button>
    </div>
  `
  ).join('');

  const addCardHtml = `
    <div class="cs-folder-card cs-folder-card-add" onclick="openCreateFolderModal()" title="Create New Folder">
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none"><path d="M8 3V13M3 8H13" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>
      <span style="font-weight:600; white-space:nowrap;">New Folder</span>
    </div>
  `;

  container.innerHTML = cardsHtml + addCardHtml;
}

export function setCategory(id: string): void {
  state.category = id;
  state.status = '__all__';
  const navAll = document.getElementById('nav-all-files');
  if (navAll) navAll.classList.toggle('active', id === '__all__');
  document.querySelectorAll('.cs-nav-item[data-cat]').forEach((el) => {
    el.classList.toggle('active', el.getAttribute('data-cat') === id);
  });
  document.querySelectorAll('.cs-folder-card[data-cat]').forEach((el) => {
    el.classList.toggle('active-folder', el.getAttribute('data-cat') === id);
  });
  syncMobileNav();
  render();
}

export function setStatusFilter(s: string): void {
  state.status = s;
  render();
}

export function populateCategorySelect(): void {
  const sel = document.getElementById('f-category');
  if (!sel) return;
  sel.innerHTML =
    runtime.CATEGORIES.map((c) => `<option value="${c.id}">${escapeHtml(c.label)}</option>`).join('') +
    `<option value="__create_new__">+ Create New Folder...</option>`;
}

/* ================= FOLDER MODAL CONTROLS ================= */
export function openCreateFolderModal(returnToDoc = false): void {
  runtime.currentEditingFolderId = null;
  runtime.selectedFolderColor = '#3B82F6';
  runtime.returnToDocModalAfterFolder = returnToDoc;

  const idEl = document.getElementById('folder-modal-id') as HTMLInputElement | null;
  if (idEl) idEl.value = '';
  const titleEl = document.getElementById('folder-modal-title');
  if (titleEl) titleEl.textContent = 'Create New Folder';
  const subEl = document.getElementById('folder-modal-sub');
  if (subEl) subEl.textContent = 'Organize your encrypted documents into custom spaces';
  const nameEl = document.getElementById('folder-input-name') as HTMLInputElement | null;
  if (nameEl) nameEl.value = '';
  const errEl = document.getElementById('folder-modal-error');
  if (errEl) errEl.textContent = '';
  const submitBtn = document.getElementById('folder-submit-btn');
  if (submitBtn) submitBtn.textContent = 'Create Folder';
  const delBtn = document.getElementById('folder-delete-btn');
  if (delBtn) delBtn.style.display = 'none';

  renderFolderColorChips();
  updateFolderModalPreview();

  const overlay = document.getElementById('folder-overlay');
  if (overlay) overlay.classList.add('show');
  setBodyModalLock(true);

  setTimeout(() => {
    const input = document.getElementById('folder-input-name') as HTMLInputElement | null;
    if (input) input.focus();
  }, 100);
}

export function openFolderOptionsModal(folderId: string): void {
  const folder = runtime.CAT_MAP[folderId] as any;
  if (!folder) return;

  runtime.currentEditingFolderId = folderId;
  runtime.selectedFolderColor = folder.color || '#3B82F6';
  runtime.returnToDocModalAfterFolder = false;

  const idEl = document.getElementById('folder-modal-id') as HTMLInputElement | null;
  if (idEl) idEl.value = folderId;
  const titleEl = document.getElementById('folder-modal-title');
  if (titleEl) titleEl.textContent = 'Edit Folder';
  const subEl = document.getElementById('folder-modal-sub');
  if (subEl) {
    subEl.textContent = folder.custom
      ? 'Rename, recolor, or remove this custom folder'
      : 'Customize folder display name and theme color';
  }
  const nameEl = document.getElementById('folder-input-name') as HTMLInputElement | null;
  if (nameEl) nameEl.value = folder.label || '';
  const errEl = document.getElementById('folder-modal-error');
  if (errEl) errEl.textContent = '';
  const submitBtn = document.getElementById('folder-submit-btn');
  if (submitBtn) submitBtn.textContent = 'Save Changes';

  const delBtn = document.getElementById('folder-delete-btn');
  if (delBtn) {
    delBtn.style.display = 'inline-flex';
    delBtn.textContent = folder.custom ? 'Delete Folder' : 'Reset to Default';
  }

  renderFolderColorChips();
  updateFolderModalPreview();

  const overlay = document.getElementById('folder-overlay');
  if (overlay) overlay.classList.add('show');
  setBodyModalLock(true);

  setTimeout(() => {
    const input = document.getElementById('folder-input-name') as HTMLInputElement | null;
    if (input) {
      input.focus();
      input.select();
    }
  }, 100);
}

export function closeFolderModal(): void {
  const overlay = document.getElementById('folder-overlay');
  if (overlay) overlay.classList.remove('show');
  setBodyModalLock(false);
  runtime.currentEditingFolderId = null;
  if (runtime.returnToDocModalAfterFolder) {
    runtime.returnToDocModalAfterFolder = false;
  }
}

export function renderFolderColorChips(): void {
  const container = document.getElementById('folder-color-chips');
  if (!container) return;
  container.innerHTML = FOLDER_COLORS.map(
    (c) => `
    <div class="folder-color-chip ${
      c.hex.toLowerCase() === runtime.selectedFolderColor.toLowerCase() ? 'active' : ''
    }"
         style="background:${c.hex};"
         title="${c.name}"
         onclick="selectFolderColor('${c.hex}')"></div>
  `
  ).join('');
}

export function selectFolderColor(hex: string): void {
  runtime.selectedFolderColor = hex;
  renderFolderColorChips();
  updateFolderModalPreview();
}

export function updateFolderModalPreview(): void {
  const nameInput = document.getElementById('folder-input-name') as HTMLInputElement | null;
  const name = (nameInput ? nameInput.value.trim() : '') || 'New Folder';
  const previewName = document.getElementById('folder-preview-name');
  const previewIcon = document.getElementById('folder-preview-icon');
  const previewCount = document.getElementById('folder-preview-count');

  if (previewName) previewName.textContent = name;
  if (previewIcon) {
    previewIcon.style.color = runtime.selectedFolderColor;
    previewIcon.style.background = runtime.selectedFolderColor + '22';
  }
  if (previewCount && runtime.currentEditingFolderId) {
    const cnt = state.docs.filter((d) => d.category === runtime.currentEditingFolderId).length;
    previewCount.textContent = cnt + ' ' + (cnt === 1 ? 'file' : 'files');
  } else if (previewCount) {
    previewCount.textContent = '0 files';
  }
}

export async function submitFolderForm(): Promise<void> {
  const nameInput = document.getElementById('folder-input-name') as HTMLInputElement | null;
  const errEl = document.getElementById('folder-modal-error');
  const name = nameInput ? nameInput.value.trim() : '';

  if (!name) {
    if (errEl) errEl.textContent = 'Please enter a folder name.';
    if (nameInput) nameInput.focus();
    return;
  }

  let folders: any[] = getUserFolders();

  if (!runtime.currentEditingFolderId) {
    const exists = runtime.CATEGORIES.some((c) => c.label.toLowerCase() === name.toLowerCase());
    if (exists) {
      if (errEl) errEl.textContent = 'A folder with this name already exists.';
      return;
    }

    const newId = 'folder_' + Date.now().toString(36) + Math.random().toString(36).substring(2, 6);
    const newFolder = {
      id: newId,
      label: name,
      color: runtime.selectedFolderColor,
      custom: true,
      createdAt: new Date().toISOString(),
    };

    folders.push(newFolder);
    saveUserFolders(folders);
    refreshCategories();
    closeFolderModal();

    if (runtime.returnToDocModalAfterFolder) {
      populateCategorySelect();
      const fCat = document.getElementById('f-category') as HTMLSelectElement | null;
      if (fCat) fCat.value = newId;
    } else {
      setCategory(newId);
    }

    showToast(`Folder "${name}" created!`);
  } else {
    const editId = runtime.currentEditingFolderId;
    const isCustom = folders.some((f) => f.id === editId);
    if (isCustom) {
      folders = folders.map((f) =>
        f.id === editId
          ? { ...f, label: name, color: runtime.selectedFolderColor, updatedAt: new Date().toISOString() }
          : f
      );
    } else {
      const existingIdx = folders.findIndex((f) => f.id === editId);
      const updated = { id: editId, label: name, color: runtime.selectedFolderColor, custom: false };
      if (existingIdx >= 0) {
        folders[existingIdx] = updated;
      } else {
        folders.push(updated);
      }
    }

    saveUserFolders(folders);
    refreshCategories();
    render();
    closeFolderModal();
    showToast(`Folder "${name}" updated!`);
  }
}

export async function confirmDeleteFolder(): Promise<void> {
  if (!runtime.currentEditingFolderId) return;
  const folderId = runtime.currentEditingFolderId;
  const folder = runtime.CAT_MAP[folderId] as any;
  if (!folder) return;

  let folders: any[] = getUserFolders();

  if (!folder.custom) {
    folders = folders.filter((f) => f.id !== folderId);
    saveUserFolders(folders);
    refreshCategories();
    render();
    closeFolderModal();
    showToast(`"${folder.label}" reset to default.`);
    return;
  }

  const affectedDocs = state.docs.filter((d) => d.category === folderId);
  const count = affectedDocs.length;

  let msg = `Are you sure you want to delete the folder "${folder.label}"?`;
  if (count > 0) {
    msg += `\n\n${count} file(s) in this folder will be safely moved to "Personal Files".`;
  }

  if (!confirm(msg)) return;

  if (count > 0) {
    const uKey = getActiveUserKey();
    for (const d of affectedDocs) {
      d.category = 'personal';
      d.updatedAt = new Date().toISOString();
      if (uKey) d.userKey = uKey;
    }
    await saveDocs();
  }

  folders = folders.filter((f) => f.id !== folderId);
  saveUserFolders(folders);

  if (state.category === folderId) {
    state.category = '__all__';
  }

  refreshCategories();
  render();
  closeFolderModal();
  showToast(
    count > 0 ? `Folder deleted. ${count} files moved to Personal Files.` : `Folder "${folder.label}" deleted.`
  );
}

export async function deleteFolder(catId: string): Promise<void> {
  runtime.currentEditingFolderId = catId;
  await confirmDeleteFolder();
}

/* ================= VIEW MODE, INSPECTOR & STORAGE WIDGET ================= */
export function setViewMode(mode: string): void {
  runtime.currentViewMode = mode;
  localStorage.setItem('cs_view_mode_v2', mode);
  const btnTable = document.getElementById('btn-view-table');
  const btnGrid = document.getElementById('btn-view-grid');
  if (btnTable) btnTable.classList.toggle('active', mode === 'table');
  if (btnGrid) btnGrid.classList.toggle('active', mode === 'grid');
  render();
}

export function getFileTypeMeta(doc: VaultDoc | null | undefined): FileTypeMeta & { type: string; bg: string } {
  if (!doc) return { type: 'file', kind: 'file', label: 'FILE', cls: 'file', color: 'var(--primary)', bg: 'rgba(59, 130, 246, 0.12)' };
  const ext = (doc.fileName || doc.name || '').split('.').pop()?.toLowerCase() || '';
  const mime = (doc.fileType || '').toLowerCase();
  if (mime.startsWith('image/') || ['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg'].includes(ext)) {
    return { type: 'img', kind: 'img', label: ext.toUpperCase() || 'IMG', cls: 'img', color: '#EC4899', bg: 'rgba(236, 72, 153, 0.14)' };
  }
  if (mime.startsWith('video/') || ['mp4', 'webm', 'mov', 'm4v', 'ogg', 'ogv', '3gp', 'mkv'].includes(ext)) {
    return { type: 'video', kind: 'video', label: ext && ext.length <= 4 ? ext.toUpperCase() : 'VID', cls: 'video', color: '#06B6D4', bg: 'rgba(6, 182, 212, 0.14)' };
  }
  if (mime.startsWith('audio/') || ['mp3', 'wav', 'm4a', 'aac', 'flac', 'opus'].includes(ext)) {
    return { type: 'audio', kind: 'audio', label: ext && ext.length <= 4 ? ext.toUpperCase() : 'AUDIO', cls: 'audio', color: '#A855F7', bg: 'rgba(168, 85, 247, 0.16)' };
  }
  if (mime === 'application/pdf' || ext === 'pdf') {
    return { type: 'pdf', kind: 'pdf', label: 'PDF', cls: 'pdf', color: '#EF4444', bg: 'rgba(239, 68, 68, 0.14)' };
  }
  if (['xls', 'xlsx', 'xlsm', 'xlsb', 'ods', 'csv'].includes(ext) || mime.includes('spreadsheet') || mime.includes('ms-excel') || mime.includes('csv')) {
    return { type: 'sheet', kind: 'sheet', label: ext.toUpperCase() || 'XLS', cls: 'sheet', color: '#10B981', bg: 'rgba(16, 185, 129, 0.14)' };
  }
  if (['doc', 'docx'].includes(ext) || mime.includes('wordprocessingml') || mime === 'application/msword') {
    return { type: 'doc', kind: 'doc', label: ext ? ext.toUpperCase() : 'DOCX', cls: 'doc', color: '#2563EB', bg: 'rgba(37, 99, 235, 0.14)' };
  }
  if (['zip', 'rar', '7z', 'tar', 'gz'].includes(ext) || mime.includes('zip')) {
    return { type: 'zip', kind: 'zip', label: ext.toUpperCase() || 'ZIP', cls: 'zip', color: '#F59E0B', bg: 'rgba(245, 158, 11, 0.14)' };
  }
  if (['js', 'ts', 'html', 'css', 'json', 'md', 'markdown', 'py', 'java', 'sql', 'cpp', 'c'].includes(ext)) {
    return { type: 'code', kind: 'code', label: ext.toUpperCase() || 'CODE', cls: 'code', color: '#8B5CF6', bg: 'rgba(139, 92, 246, 0.14)' };
  }
  return { type: 'file', kind: 'file', label: ext ? ext.toUpperCase() : 'DOC', cls: 'file', color: '#3B82F6', bg: 'rgba(59, 130, 246, 0.14)' };
}

export function updateInspector(doc: VaultDoc | null): void {
  if (runtime.currentInspectorTab === 'activity') {
    renderInspectorActivity();
  }
  const box = document.getElementById('insp-preview-box');
  const title = document.getElementById('insp-title');
  const date = document.getElementById('insp-edited-date');
  const tags = document.getElementById('insp-tags');
  const type = document.getElementById('insp-type');
  const size = document.getElementById('insp-size');
  const folder = document.getElementById('insp-folder');
  const modified = document.getElementById('insp-modified');
  const expiry = document.getElementById('insp-expiry');
  const notes = document.getElementById('insp-notes');

  if (!doc) {
    runtime.lastInspectorPreviewKey = null;
    if (title) title.textContent = 'Select a document';
    if (date) date.textContent = 'No file selected';
    if (box) {
      const oldVid = box.querySelector('video');
      if (oldVid) {
        try {
          oldVid.pause();
          oldVid.removeAttribute('src');
          oldVid.load();
        } catch {}
      }
      box.innerHTML =
        '<div style="display:flex; flex-direction:column; align-items:center; gap:8px;"><svg width="44" height="44" viewBox="0 0 24 24" fill="none" style="color:var(--text-faint);"><path d="M14 2H6C4.9 2 4 2.9 4 4V20C4 21.1 4.9 22 6 22H18C19.1 22 20 21.1 20 20V8L14 2Z" stroke="currentColor" stroke-width="1.5"/><path d="M14 2V8H20" stroke="currentColor" stroke-width="1.5"/></svg><span style="font-size:12px; color:var(--text-faint);">No file selected</span></div>';
    }
    if (tags) tags.innerHTML = '';
    if (type) type.textContent = '—';
    if (size) size.textContent = '—';
    if (folder) folder.textContent = '—';
    if (modified) modified.textContent = '—';
    if (expiry) expiry.textContent = '—';
    if (notes) notes.textContent = 'No notes attached.';
    return;
  }

  const isTrashItem = state.category === '__trash__' || !!doc.trashedAt;
  const inspBtnPreview = document.getElementById('insp-btn-preview');
  if (inspBtnPreview) {
    if (isTrashItem) {
      inspBtnPreview.textContent = '↩ Restore Document';
      inspBtnPreview.onclick = () => void restoreDoc(doc.id);
    } else {
      inspBtnPreview.textContent = 'Open / Preview';
      inspBtnPreview.onclick = () => openFullscreenPreview();
    }
  }

  if (title) title.textContent = doc.name || doc.fileName || 'Untitled Document';
  if (date) date.textContent = 'Edited ' + (doc.updatedAt ? new Date(doc.updatedAt).toLocaleDateString() : 'recently');

  const fMeta = getFileTypeMeta(doc);
  const cat = runtime.CAT_MAP[doc.category] || { label: getCatLabel(doc.category), color: '#3B82F6' };

  const encEl = document.getElementById('insp-encryption');
  if (encEl) {
    const isCloudSynced = Boolean(doc.kvStored || doc.r2Key);
    const isBlobOnly = !isCloudSynced && (doc.fileBlob instanceof Blob || doc.localOnly);
    const span = encEl.querySelector('span');
    if (span) {
      span.textContent = doc.r2Key ? 'R2 Encrypted' : isBlobOnly ? 'Local Device' : 'AES-256-GCM';
    }
    encEl.style.color = isBlobOnly ? 'var(--primary)' : 'var(--ok)';
  }

  const fileUrl = getDocMediaUrl(doc);
  const pdfThumb = (doc.pdfThumbnail as string | undefined) || getPdfThumbFromCache(doc.id);
  const vidThumb = (doc.videoThumbnail as string | undefined) || getVideoThumbFromCache(doc.id);
  const previewKey = `${doc.id}:${doc.updatedAt || ''}:${fileUrl ? 1 : 0}:${pdfThumb || vidThumb ? 1 : 0}`;
  if (box && runtime.lastInspectorPreviewKey !== previewKey) {
    runtime.lastInspectorPreviewKey = previewKey;
    const oldVid = box.querySelector('video');
    if (oldVid) {
      try {
        oldVid.pause();
        oldVid.removeAttribute('src');
        oldVid.load();
      } catch {}
    }

    const isDocPdf = isPdfDoc(doc);
    const isDocVideo = isVideoDoc(doc);
    const isDocAudio = isAudioDoc(doc);

    if (fileUrl && ((doc.fileType && doc.fileType.startsWith('image/')) || fileUrl.startsWith('data:image/'))) {
      box.innerHTML =
        '<img src="' +
        fileUrl +
        '" decoding="async" style="width:100%; height:100%; object-fit:cover; border-radius:var(--radius-m);">';
    } else if (!fileUrl && doc.kvStored && doc.kvFileId && doc.fileType && doc.fileType.startsWith('image/')) {
      box.innerHTML =
        '<div style="display:flex; flex-direction:column; align-items:center; justify-content:center; gap:8px; width:100%; height:100%; color:var(--text-dim); font-size:12px;"><span>Fetching image from Cloud...</span></div>';
      void ensureDocHydrated(doc).then((h) => {
        if (h && getDocMediaUrl(h) && runtime.currentSelectedDocId === doc.id) {
          runtime.lastInspectorPreviewKey = null;
          updateInspector(h);
        }
      });
    } else if (isDocVideo) {
      box.innerHTML =
        '<div id="insp-video-mount" onclick="event.stopPropagation(); mountInspectorInlineVideo(\'' +
        doc.id +
        '\');" style="position:relative; width:100%; height:100%; display:flex; align-items:center; justify-content:center; background:#000; border-radius:var(--radius-m); cursor:pointer; overflow:hidden;">' +
        (vidThumb
          ? '<img src="' + vidThumb + '" decoding="async" style="width:100%; height:100%; object-fit:cover;">'
          : '<div style="display:flex; flex-direction:column; align-items:center; gap:6px; color:var(--text-dim); font-size:12px;"><span style="font-size:11px; font-weight:800; color:' +
            fMeta.color +
            ';">' +
            fMeta.label +
            '</span></div>') +
        '<div style="position:absolute; inset:0; display:flex; flex-direction:column; align-items:center; justify-content:center; gap:6px; background:rgba(0,0,0,0.32);">' +
        '<div style="width:46px; height:46px; border-radius:50%; background:rgba(15,23,42,0.88); border:1.5px solid rgba(255,255,255,0.45); display:flex; align-items:center; justify-content:center; color:#fff; font-size:17px; padding-left:3px;">▶</div>' +
        '<span style="font-size:11px; font-weight:600; color:#fff; text-shadow:0 1px 4px rgba(0,0,0,0.8);">Click to play preview</span>' +
        '</div>' +
        '</div>';
      if (!vidThumb) void getVideoThumbnailUrl(doc);
    } else if (isDocAudio && fileUrl) {
      box.innerHTML =
        '<div onclick="event.stopPropagation();" style="width:100%; height:100%; display:flex; flex-direction:column; align-items:center; justify-content:center; gap:10px; padding:12px; background:radial-gradient(circle at 50% 35%, rgba(168,85,247,0.18), transparent 75%);"><span style="font-size:12px; font-weight:800; color:#A855F7;">🎵 ' +
        fMeta.label +
        '</span><audio controls src="' +
        fileUrl +
        '" style="width:100%; height:36px;"></audio></div>';
    } else if (isDocPdf && pdfThumb) {
      box.innerHTML =
        '<img src="' +
        pdfThumb +
        '" decoding="async" style="width:100%; height:100%; object-fit:contain; padding:6px; background:var(--bg); border-radius:var(--radius-m);">';
    } else if (isDocxDoc(doc) || isExcelDoc(doc)) {
      const isSheet = isExcelDoc(doc);
      box.innerHTML =
        '<div onclick="event.stopPropagation(); openFullscreenPreview();" style="display:flex; flex-direction:column; align-items:center; justify-content:center; gap:9px; width:100%; height:100%; cursor:pointer; background:radial-gradient(circle at 50% 35%, ' +
        fMeta.bg +
        ', transparent 70%);"><div style="width:52px; height:52px; border-radius:14px; background:' +
        fMeta.bg +
        '; border:1.5px solid ' +
        fMeta.color +
        '40; display:flex; align-items:center; justify-content:center; color:' +
        fMeta.color +
        '; box-shadow:0 6px 18px ' +
        fMeta.color +
        '25;"><span style="font-size:12.5px; font-weight:800; font-family:\'Plus Jakarta Sans\',sans-serif; letter-spacing:0.5px;">' +
        fMeta.label +
        '</span></div><span style="font-size:11.5px; font-weight:600; color:var(--text-dim);">' +
        (isSheet ? 'Click to preview Spreadsheet' : 'Click to preview Word document') +
        '</span></div>';
    } else {
      box.innerHTML =
        '<div style="display:flex; flex-direction:column; align-items:center; justify-content:center; gap:10px; width:100%; height:100%; background:radial-gradient(circle at 50% 35%, ' +
        fMeta.bg +
        ', transparent 70%);"><div style="width:52px; height:52px; border-radius:14px; background:' +
        fMeta.bg +
        '; border:1.5px solid ' +
        fMeta.color +
        '40; display:flex; align-items:center; justify-content:center; color:' +
        fMeta.color +
        '; box-shadow:0 6px 18px ' +
        fMeta.color +
        '25;"><span style="font-size:13px; font-weight:800; font-family:\'Plus Jakarta Sans\',sans-serif; letter-spacing:0.5px;">' +
        fMeta.label +
        '</span></div><span style="font-size:12.5px; font-weight:600; color:var(--text); max-width:85%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">' +
        escapeHtml(doc.fileName || doc.name || 'Document') +
        '</span></div>';
      if (isDocPdf) {
        if (!fileUrl && doc.kvStored && doc.kvFileId) {
          void ensureDocHydrated(doc).then((h) => {
            if (h && getDocMediaUrl(h)) {
              void getPdfThumbnailUrl(h);
              if (runtime.currentSelectedDocId === doc.id) {
                runtime.lastInspectorPreviewKey = null;
                updateInspector(h);
              }
            }
          });
        } else {
          void getPdfThumbnailUrl(doc);
        }
      }
    }
  }

  if (tags) {
    const customTagPills = Array.isArray(doc.tags)
      ? doc.tags
          .map(
            (t) =>
              '<button type="button" class="cs-tag-pill" onclick="filterByTag(\'' +
              escapeHtml(t) +
              '\')">#' +
              escapeHtml(t) +
              '</button>'
          )
          .join('')
      : '';
    tags.innerHTML =
      '<span class="cs-badge-pill" style="background:' +
      cat.color +
      '18; color:' +
      cat.color +
      '; border:1px solid ' +
      cat.color +
      '33;"><span class="cs-folder-dot" style="background:' +
      cat.color +
      '; width:6px; height:6px;"></span>' +
      escapeHtml(cat.label) +
      '</span>' +
      '<span class="cs-badge-pill" style="background:' +
      fMeta.bg +
      '; color:' +
      fMeta.color +
      '; border:1px solid ' +
      fMeta.color +
      '33;">' +
      fMeta.label +
      '</span>' +
      (doc.starred
        ? '<span class="cs-badge-pill" style="background:rgba(245,158,11,0.16); color:#F59E0B; border:1px solid rgba(245,158,11,0.3);">★ Starred</span>'
        : '') +
      customTagPills;
  }

  if (type) type.textContent = fMeta.label;
  if (size) size.textContent = formatDocSize(doc);
  if (folder) folder.textContent = cat.label || '—';
  if (modified) modified.textContent = doc.updatedAt ? new Date(doc.updatedAt).toLocaleDateString() : 'Recent';
  if (expiry) expiry.textContent = doc.expiry ? new Date(doc.expiry).toLocaleDateString() : 'No Expiry';
  if (notes) notes.textContent = doc.notes || 'No description notes provided.';
  renderDocVersions(doc);
}

export function renderDocVersions(doc: VaultDoc | null): void {
  const wrap = document.getElementById('insp-versions-wrap');
  const list = document.getElementById('insp-versions-list');
  if (!wrap || !list) return;
  const versions = doc && Array.isArray(doc.versions) ? doc.versions : [];
  if (!doc || versions.length === 0) {
    wrap.style.display = 'none';
    list.innerHTML = '';
    return;
  }
  wrap.style.display = 'block';
  list.innerHTML = versions
    .map(
      (v, idx) => `
      <div class="cs-version-row">
        <div style="min-width:0;">
          <div style="font-size:12px; font-weight:600; color:var(--text); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">v${versions.length - idx} · ${escapeHtml(v.fileName || doc.name)}</div>
          <div style="font-size:11px; color:var(--text-dim);">${new Date(v.savedAt).toLocaleString()}</div>
        </div>
        <div style="display:flex; gap:4px; flex-shrink:0;">
          <button type="button" class="btn btn-ghost" style="padding:3px 7px; font-size:11px;" onclick="downloadDocVersion('${doc.id}','${v.id}')">↓</button>
          <button type="button" class="btn btn-ghost" style="padding:3px 7px; font-size:11px; color:var(--primary);" onclick="restoreDocVersion('${doc.id}','${v.id}')">Restore</button>
        </div>
      </div>`
    )
    .join('');
}

export async function downloadDocVersion(docId: string, versionId: string): Promise<void> {
  const doc = state.docs.find((d) => d.id === docId);
  const ver = doc && Array.isArray(doc.versions) ? doc.versions.find((v) => v.id === versionId) : null;
  if (!doc || !ver) return;
  let url = ver.fileDataUrl || '';
  if (!url && ver.kvStored && ver.kvFileId && runtime.currentUser) {
    const userK = getActiveUserKey();
    if (!userK) return;
    showToast('Fetching previous version from Cloud...');
    const blob = await downloadKvCloudFile(
      getCloudConfig(),
      userK,
      ver.kvFileId,
      runtime.currentUser.passHash,
      undefined,
      ver.kvChunkCount || 1
    );
    if (blob) url = URL.createObjectURL(blob);
  }
  if (!url) {
    showToast('Previous version data is unavailable.', true);
    return;
  }
  const a = document.createElement('a');
  a.href = url;
  a.download = ver.fileName || doc.fileName || doc.name || 'version';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

export async function restoreDocVersion(docId: string, versionId: string): Promise<void> {
  const doc = state.docs.find((d) => d.id === docId);
  const ver = doc && Array.isArray(doc.versions) ? doc.versions.find((v) => v.id === versionId) : null;
  if (!doc || !ver || !runtime.currentUser) return;
  const userK = getActiveUserKey();
  if (!userK) return;
  if (!confirm(`Restore "${ver.fileName || doc.name}" from ${new Date(ver.savedAt).toLocaleString()}?`)) return;

  doc.fileName = ver.fileName || doc.fileName;
  doc.fileType = ver.fileType || doc.fileType;
  doc.fileSize = ver.fileSize || doc.fileSize;
  doc.fileHash = ver.fileHash || doc.fileHash;
  doc.fileDataUrl = ver.fileDataUrl || null;
  doc.fileBlob = null;
  doc.kvFileId = ver.kvFileId || doc.kvFileId;
  doc.kvChunkCount = ver.kvChunkCount || 1;
  doc.kvStored = Boolean(ver.kvStored && ver.kvFileId);
  doc.kvSyncedHash = undefined;
  doc.updatedAt = new Date().toISOString();
  revokeDocMediaUrls(doc.id);
  await dbPutDoc(doc);
  saveDocsMetaCache(userK, state.docs);
  runtime.lastInspectorPreviewKey = null;
  updateInspector(doc);
  render();
  showToast('Restored previous version!');
  void syncVaultToCloud(true);
}

export function updateStorageWidget(): void {
  const usedEl = document.getElementById('storage-used-text');
  const quotaLbl = document.getElementById('storage-quota-label');
  const localSubEl = document.getElementById('storage-local-sub');
  const fillEl = document.getElementById('storage-bar-fill');
  if (!usedEl && !fillEl && !localSubEl) return;

  const allItems = [...(state.docs || []), ...(state.trash || [])];
  let cloudRawBytes = 0;
  for (const d of allItems) {
    const sz = getDocSizeBytes(d);
    if ((d.kvStored || sz <= MAX_KV_FILE_BYTES) && !d.localOnly) {
      cloudRawBytes += sz;
    }
  }

  if (usedEl) usedEl.textContent = formatStorageBytes(cloudRawBytes);
  if (quotaLbl) quotaLbl.textContent = runtime.isCloudR2Available ? 'of 1 GB KV (+ R2)' : 'of 1 GB Cloud Vault';
  if (localSubEl) {
    localSubEl.textContent =
      allItems.length + ' file' + (allItems.length === 1 ? '' : 's') + ' · AES-256 Encrypted';
  }
  if (fillEl) {
    const pct = cloudRawBytes > 0 ? Math.min(100, (cloudRawBytes / VAULT_CLOUD_KV_QUOTA_BYTES) * 100) : 0;
    fillEl.style.width = pct === 0 ? '0%' : 'max(3px, ' + pct.toFixed(2) + '%)';
    fillEl.style.background = pct >= 90 ? 'var(--bad)' : pct >= 75 ? 'var(--warn)' : 'var(--primary)';
  }
}

export function getDocTypeCategory(doc: VaultDoc): string {
  const meta = getFileTypeMeta(doc);
  if (meta.type === 'img') return 'images';
  if (meta.type === 'video' || isVideoDoc(doc)) return 'videos';
  return 'documents';
}

export function setFileTypeFilter(type: string): void {
  state.fileTypeFilter = type || 'all';
  document.querySelectorAll('.cs-filter-pill[data-type]').forEach((btn) => {
    btn.classList.toggle('active', btn.getAttribute('data-type') === state.fileTypeFilter);
  });
  render();
}

export function setSortBy(sortVal: string): void {
  state.sortBy = sortVal || 'newest';
  const sel = document.getElementById('cs-sort-select') as HTMLSelectElement | null;
  if (sel && sel.value !== state.sortBy) sel.value = state.sortBy;
  render();
}

export function sortDocsList(list: VaultDoc[], sortBy: string): VaultDoc[] {
  const copy = [...list];
  const getTime = (d: VaultDoc) => {
    const t = Date.parse(d.updatedAt || d.addedAt || '');
    return Number.isFinite(t) ? t : 0;
  };
  const getName = (d: VaultDoc) => (d.name || d.fileName || d.title || '').toLowerCase();
  copy.sort((a, b) => {
    switch (sortBy) {
      case 'oldest':
        return getTime(a) - getTime(b);
      case 'name_asc':
        return getName(a).localeCompare(getName(b));
      case 'name_desc':
        return getName(b).localeCompare(getName(a));
      case 'size_desc':
        return getDocSizeBytes(b) - getDocSizeBytes(a);
      case 'size_asc':
        return getDocSizeBytes(a) - getDocSizeBytes(b);
      case 'newest':
      default:
        return getTime(b) - getTime(a);
    }
  });
  return copy;
}

/* ================= UNIFIED DOCUMENT ACTIONS & RECYCLE BIN ================= */
export function getActiveDoc(preferredId?: string | null): VaultDoc | null {
  const targetId = preferredId || runtime.currentSelectedDocId || state.detailId;
  if (targetId) {
    const d =
      state.docs.find((x) => x.id === targetId) ||
      (state.trash && state.trash.find((x) => x.id === targetId));
    if (d) return d;
  }
  if (state.category === '__trash__' && state.trash && state.trash[0]) {
    return state.trash[0];
  }
  return state.docs && state.docs[0] ? state.docs[0] : null;
}

export function updateInspectorToggleBtn(): void {
  const insp = document.getElementById('cs-right-inspector') || document.querySelector('.cs-inspector');
  const btn = document.getElementById('btn-toggle-inspector');
  if (btn && insp) {
    btn.classList.toggle('active', !insp.classList.contains('is-collapsed'));
  }
}

export function closeInspector(mobileOnly?: boolean): void {
  const insp = document.getElementById('cs-right-inspector') || document.querySelector('.cs-inspector');
  if (!insp) return;
  insp.classList.remove('show-mobile');
  const vid = insp.querySelector('video');
  if (vid) {
    try {
      vid.pause();
    } catch {}
  }
  if (!mobileOnly) {
    insp.classList.add('is-collapsed');
    runtime.currentSelectedDocId = null;
    state.detailId = null;
    document.querySelectorAll('#doc-table-body tr.selected, #doc-grid .cs-grid-card.selected').forEach((el) => {
      el.classList.remove('selected');
    });
    updateInspectorToggleBtn();
  }
}

export function openInspector(): void {
  const insp = document.getElementById('cs-right-inspector') || document.querySelector('.cs-inspector');
  if (!insp) return;
  insp.classList.remove('is-collapsed');
  updateInspectorToggleBtn();
  if (!runtime.currentSelectedDocId && state.docs && state.docs.length > 0) {
    const doc = getActiveDoc();
    if (doc) {
      runtime.currentSelectedDocId = doc.id;
      state.detailId = doc.id;
      updateInspector(doc);
    }
  }
}

export function toggleInspector(): void {
  const insp = document.getElementById('cs-right-inspector') || document.querySelector('.cs-inspector');
  if (!insp) return;
  if (insp.classList.contains('is-collapsed')) {
    openInspector();
  } else {
    closeInspector();
  }
}

export function selectDoc(docId: string): void {
  runtime.currentSelectedDocId = docId;
  state.detailId = docId;
  const insp = document.getElementById('cs-right-inspector') || document.querySelector('.cs-inspector');
  if (insp && window.innerWidth > 1100) {
    insp.classList.remove('is-collapsed');
    updateInspectorToggleBtn();
  }
  const doc = getActiveDoc(docId);
  updateInspector(doc);
  document.querySelectorAll('#doc-table-body tr').forEach((tr) => {
    tr.classList.toggle('selected', tr.getAttribute('data-id') === docId);
  });
  document.querySelectorAll('#doc-grid .cs-grid-card').forEach((c) => {
    c.classList.toggle('selected', c.getAttribute('data-id') === docId);
  });
  if (window.innerWidth <= 1100) {
    openDetail(docId);
  }
}

export function editDoc(id: string): void {
  const doc = getActiveDoc(id);
  if (!doc) {
    showToast('Select a document to edit');
    return;
  }
  closeDetailModal();
  closeInspector(true);
  openEditModal(doc);
}

export function editCurrentDoc(): void {
  editDoc(runtime.currentSelectedDocId || state.detailId || '');
}

export async function downloadDoc(id: string): Promise<void> {
  const doc = getActiveDoc(id);
  if (!doc) {
    showToast('Select a document to download');
    return;
  }
  let fileUrl = getDocMediaUrl(doc);
  if (!fileUrl && doc.kvStored && doc.kvFileId) {
    showToast('Fetching file from Cloud...');
    const hydrated = await ensureDocHydrated(doc);
    fileUrl = getDocMediaUrl(hydrated);
  }
  if (!fileUrl) {
    showToast('No attached file for this document', true);
    return;
  }
  const a = document.createElement('a');
  a.href = fileUrl;
  a.download = doc.fileName || doc.name || doc.title || 'document';
  document.body.appendChild(a);
  a.click();
  a.remove();
  showToast('Downloading ' + (doc.name || 'document'));
}

export function downloadCurrentDoc(): void {
  void downloadDoc(runtime.currentSelectedDocId || state.detailId || '');
}

export async function deleteDoc(id: string): Promise<void> {
  const doc = getActiveDoc(id);
  if (!doc) {
    showToast('Select a document to delete');
    return;
  }
  const docName = doc.name || doc.title || 'this document';
  const docId = doc.id;

  if (state.category === '__trash__') {
    if (!confirm('Permanently delete "' + docName + '"? This action cannot be undone.')) return;
    state.trash = (state.trash || []).filter((d) => d.id !== docId);
    markDocIdsDeleted([docId]);
    void deleteKvCloudFile(docId, doc.kvChunkCount || 1);
    await dbDeleteDoc(docId);
    revokeDocMediaUrls(docId);
    await saveTrash();
    if (runtime.currentSelectedDocId === docId) {
      runtime.currentSelectedDocId = state.trash[0] ? state.trash[0].id : null;
    }
    if (state.detailId === docId) state.detailId = null;
    closeDetailModal();
    closeInspector(true);
    render();
    showToast('Permanently deleted from Trash');
    const cloudCfg = getCloudConfig();
    if (isCloudConfigured(cloudCfg) && cloudCfg.autosync !== false) {
      void syncVaultToCloud(true, { allowEmpty: true });
    }
    return;
  }

  state.docs = state.docs.filter((d) => d.id !== docId);
  const delUserK = getActiveUserKey();
  if (delUserK) saveDocsMetaCache(delUserK, state.docs);
  if (!state.trash) state.trash = [];
  const trashedDoc: VaultDoc = { ...doc, trashedAt: new Date().toISOString() };
  state.trash.unshift(trashedDoc);

  await dbDeleteDoc(docId);
  await saveTrash();

  if (runtime.currentSelectedDocId === docId) {
    runtime.currentSelectedDocId = state.docs[0] ? state.docs[0].id : null;
  }
  if (state.detailId === docId) state.detailId = null;

  closeDetailModal();
  closeInspector(true);
  render();
  showToast('Moved "' + docName + '" to Trash');

  const cloudCfg = getCloudConfig();
  if (isCloudConfigured(cloudCfg) && cloudCfg.autosync !== false) {
    void syncVaultToCloud(true, { allowEmpty: true });
  }
}

export async function deleteCurrentDoc(): Promise<void> {
  await deleteDoc(runtime.currentSelectedDocId || state.detailId || '');
}

export async function restoreDoc(id: string): Promise<void> {
  if (!state.trash) return;
  const doc = state.trash.find((d) => d.id === id);
  if (!doc) return;

  state.trash = state.trash.filter((d) => d.id !== id);
  unmarkDocIdDeleted(id);
  await saveTrash();

  delete doc.trashedAt;
  doc.updatedAt = new Date().toISOString();
  const uKey = getActiveUserKey();
  if (uKey) doc.userKey = uKey;
  state.docs.unshift(doc);
  if (uKey) saveDocsMetaCache(uKey, state.docs);
  await dbPutDoc(doc);

  if (runtime.currentSelectedDocId === id) {
    runtime.currentSelectedDocId = state.trash[0] ? state.trash[0].id : null;
  }
  render();
  showToast('Restored "' + (doc.name || 'document') + '" to files!');

  const cloudCfg = getCloudConfig();
  if (isCloudConfigured(cloudCfg) && cloudCfg.autosync !== false) {
    void syncVaultToCloud(true);
  }
}

export async function purgeDoc(id: string): Promise<void> {
  await deleteDoc(id);
}

export async function emptyTrash(): Promise<void> {
  if (!state.trash || state.trash.length === 0) {
    showToast('Trash is already empty');
    return;
  }
  if (
    !confirm(
      'Permanently delete all ' + state.trash.length + ' item(s) in Trash? This cannot be undone.'
    )
  ) {
    return;
  }
  const purgedIds: string[] = [];
  for (const item of state.trash) {
    if (item && item.id) {
      purgedIds.push(item.id);
      void deleteKvCloudFile(item.id, item.kvChunkCount || 1);
      if (item.fileBlob instanceof Blob) await dbDeleteDoc(item.id);
      revokeDocMediaUrls(item.id);
    }
  }
  markDocIdsDeleted(purgedIds);
  state.trash = [];
  await saveTrash();
  runtime.currentSelectedDocId = null;
  state.detailId = null;
  render();
  showToast('Trash emptied');

  const cloudCfg = getCloudConfig();
  if (isCloudConfigured(cloudCfg) && cloudCfg.autosync !== false) {
    void syncVaultToCloud(true, { allowEmpty: true });
  }
}

export async function toggleStar(id: string, ev?: Event): Promise<void> {
  if (ev) ev.stopPropagation();
  const doc = state.docs.find((d) => d.id === id);
  if (!doc) return;
  doc.starred = !doc.starred;
  doc.updatedAt = new Date().toISOString();
  const uKey = getActiveUserKey();
  if (uKey) doc.userKey = uKey;
  await dbPutDoc(doc);
  render();
  showToast(doc.starred ? 'Added to Starred' : 'Removed from Starred');
  const cloudCfg = getCloudConfig();
  if (isCloudConfigured(cloudCfg) && cloudCfg.autosync !== false) {
    void syncVaultToCloud(true);
  }
}

export function sendCurrentDocViaQr(): void {
  const doc = getActiveDoc(runtime.currentSelectedDocId || state.detailId);
  if (!doc) {
    showToast('Select a document to send via QR');
    return;
  }
  if (typeof window.openQrSendModal === 'function') {
    (window.openQrSendModal as (id: string) => void)(doc.id);
  }
}

export function filterByStarred(): void {
  state.category = state.category === '__starred__' ? '__all__' : '__starred__';
  state.status = '__all__';
  syncMobileNav();
  render();
}

export function filterByTrash(): void {
  state.category = state.category === '__trash__' ? '__all__' : '__trash__';
  state.status = '__all__';
  render();
}

/* ================= MULTI-SELECT BULK ACTIONS & PURE-JS ZIP ================= */
export function toggleDocSelect(docId: string, ev?: Event): void {
  if (ev) ev.stopPropagation();
  if (!state.selectedIds) state.selectedIds = new Set();
  if (state.selectedIds.has(docId)) state.selectedIds.delete(docId);
  else state.selectedIds.add(docId);
  render();
}

export function toggleSelectAllVisible(forceVal?: boolean): void {
  if (!state.selectedIds) state.selectedIds = new Set();
  const visible = runtime.lastFilteredDocs || [];
  if (visible.length === 0) return;
  const allSelected =
    typeof forceVal === 'boolean' ? !forceVal : visible.every((d) => state.selectedIds.has(d.id));
  if (allSelected) {
    visible.forEach((d) => state.selectedIds.delete(d.id));
  } else {
    visible.forEach((d) => state.selectedIds.add(d.id));
  }
  render();
}

export function clearBulkSelection(): void {
  if (state.selectedIds) state.selectedIds.clear();
  render();
}

export function updateBulkBar(filtered: VaultDoc[]): void {
  const bar = document.getElementById('cs-bulk-bar');
  const countEl = document.getElementById('cs-bulk-count');
  const moveSel = document.getElementById('cs-bulk-move-select') as HTMLSelectElement | null;
  const headCb = document.getElementById('cs-table-select-all') as HTMLInputElement | null;
  const selAllBtn = document.getElementById('btn-select-all');

  const count = state.selectedIds ? state.selectedIds.size : 0;
  if (countEl) countEl.textContent = `${count} selected`;
  if (bar) bar.classList.toggle('show', count > 0);
  if (headCb) {
    headCb.checked = filtered.length > 0 && filtered.every((d) => state.selectedIds.has(d.id));
  }
  if (selAllBtn) {
    selAllBtn.textContent =
      filtered.length > 0 && filtered.every((d) => state.selectedIds.has(d.id))
        ? 'Deselect All'
        : 'Select All';
  }
  if (moveSel && moveSel.options.length <= 1) {
    moveSel.innerHTML =
      '<option value="">Move to folder...</option>' +
      runtime.CATEGORIES.map((c) => `<option value="${c.id}">${escapeHtml(c.label)}</option>`).join('');
  }
}

export async function bulkMoveSelected(targetCat: string): Promise<void> {
  if (!targetCat || !state.selectedIds || state.selectedIds.size === 0) return;
  let moved = 0;
  for (const d of state.docs) {
    if (state.selectedIds.has(d.id)) {
      d.category = targetCat;
      d.updatedAt = new Date().toISOString();
      await dbPutDoc(d);
      moved++;
    }
  }
  state.selectedIds.clear();
  render();
  showToast(`Moved ${moved} file(s) to ${getCatLabel(targetCat)}`);
  const cfg = getCloudConfig();
  if (isCloudConfigured(cfg) && cfg.autosync !== false) void syncVaultToCloud(true);
}

export async function bulkStarSelected(): Promise<void> {
  if (!state.selectedIds || state.selectedIds.size === 0) return;
  const targets = state.docs.filter((d) => state.selectedIds.has(d.id));
  const shouldStar = targets.some((d) => !d.starred);
  for (const d of targets) {
    d.starred = shouldStar;
    d.updatedAt = new Date().toISOString();
    await dbPutDoc(d);
  }
  state.selectedIds.clear();
  render();
  showToast(shouldStar ? `Starred ${targets.length} file(s)` : `Unstarred ${targets.length} file(s)`);
  const cfg = getCloudConfig();
  if (isCloudConfigured(cfg) && cfg.autosync !== false) void syncVaultToCloud(true);
}

export async function bulkDeleteSelected(): Promise<void> {
  if (!state.selectedIds || state.selectedIds.size === 0) return;
  const ids = Array.from(state.selectedIds);
  if (state.category === '__trash__') {
    if (!confirm(`Permanently delete ${ids.length} item(s) from Trash?`)) return;
    const trashedById = new Map((state.trash || []).map((d) => [d.id, d]));
    state.trash = (state.trash || []).filter((d) => !state.selectedIds.has(d.id));
    markDocIdsDeleted(ids);
    for (const id of ids) {
      const target = trashedById.get(id);
      void deleteKvCloudFile(id, (target && target.kvChunkCount) || 1);
      await dbDeleteDoc(id);
      revokeDocMediaUrls(id);
    }
    await saveTrash();
    state.selectedIds.clear();
    render();
    showToast(`Deleted ${ids.length} item(s) permanently`);
    const cfg = getCloudConfig();
    if (isCloudConfigured(cfg) && cfg.autosync !== false) void syncVaultToCloud(true, { allowEmpty: true });
    return;
  }
  if (!confirm(`Move ${ids.length} selected file(s) to Trash?`)) return;
  const movedDocs = state.docs.filter((d) => state.selectedIds.has(d.id));
  state.docs = state.docs.filter((d) => !state.selectedIds.has(d.id));
  const bulkDelK = getActiveUserKey();
  if (bulkDelK) saveDocsMetaCache(bulkDelK, state.docs);
  if (!state.trash) state.trash = [];
  for (const d of movedDocs) {
    state.trash.unshift({ ...d, trashedAt: new Date().toISOString() });
    await dbDeleteDoc(d.id);
  }
  await saveTrash();
  state.selectedIds.clear();
  render();
  showToast(`Moved ${movedDocs.length} file(s) to Trash`);
  const cfg = getCloudConfig();
  if (isCloudConfigured(cfg) && cfg.autosync !== false) {
    void syncVaultToCloud(true, { allowEmpty: true });
  }
}

export async function bulkDownloadZip(): Promise<void> {
  if (!state.selectedIds || state.selectedIds.size === 0) return;
  const targets = [...state.docs, ...(state.trash || [])].filter((d) => state.selectedIds.has(d.id));
  if (targets.length === 0) return;
  showToast('Building ZIP archive...');
  const usedNames = new Set<string>();
  const entries = [];
  for (const d of targets) {
    if (!(d.fileBlob instanceof Blob) && !getDocMediaUrl(d) && d.kvStored && d.kvFileId) {
      await ensureDocHydrated(d);
    }
    let bytes: Uint8Array | null = null;
    if (d.fileBlob instanceof Blob) {
      bytes = new Uint8Array(await d.fileBlob.arrayBuffer());
    } else {
      const url = getDocMediaUrl(d);
      if (url) {
        try {
          bytes = new Uint8Array(await (await fetch(url)).arrayBuffer());
        } catch {}
      }
    }
    if (!bytes) continue;
    let fname = d.fileName || d.name || 'document';
    if (usedNames.has(fname)) fname = d.id.slice(-4) + '_' + fname;
    usedNames.add(fname);
    entries.push({ name: fname, bytes });
  }
  if (entries.length === 0) {
    showToast('Selected items have no downloadable files', true);
    return;
  }
  const zipBlob = buildZipBlob(entries);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(zipBlob);
  a.download = `safira-vault-${new Date().toISOString().slice(0, 10)}.zip`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => {
    try {
      URL.revokeObjectURL(a.href);
    } catch {}
  }, 10000);
  showToast(`Downloaded ${entries.length} file(s) as ZIP!`);
}

export function filterByTag(tag: string): void {
  const search = document.getElementById('search-input') as HTMLInputElement | null;
  if (search) {
    search.value = '#' + tag;
    render();
  }
}

/* ================= CORE RENDER ENGINE ================= */
export function render(): void {
  updateStorageWidget();
  renderExpiryBanner();
  const btnTableMode = document.getElementById('btn-view-table');
  const btnGridMode = document.getElementById('btn-view-grid');
  if (btnTableMode) btnTableMode.classList.toggle('active', runtime.currentViewMode === 'table');
  if (btnGridMode) btnGridMode.classList.toggle('active', runtime.currentViewMode !== 'table');

  const searchInput = document.getElementById('search-input') as HTMLInputElement | null;
  const q = searchInput ? searchInput.value.trim().toLowerCase() : '';
  const isTrashView = state.category === '__trash__';
  const isStarredView = state.category === '__starred__';

  const activeList = isTrashView ? state.trash || [] : state.docs;

  const filteredRaw = activeList.filter((d) => {
    if (!isTrashView) {
      if (isStarredView) {
        if (!d.starred) return false;
      } else {
        if (state.category !== '__all__' && d.category !== state.category) return false;
        const st = computeStatus(d);
        if (state.status !== '__all__' && st !== state.status) return false;
      }
    }
    if (state.fileTypeFilter && state.fileTypeFilter !== 'all' && getDocTypeCategory(d) !== state.fileTypeFilter) {
      return false;
    }
    if (q) {
      if (q.startsWith('#')) {
        const tagQ = q.slice(1);
        const docTags = Array.isArray(d.tags) ? d.tags.map((t) => t.toLowerCase()) : [];
        if (!docTags.some((t) => t.includes(tagQ))) return false;
      } else {
        const tagStr = Array.isArray(d.tags) ? d.tags.join(' ') : '';
        const hay = (
          (d.name || '') +
          ' ' +
          (d.fileName || '') +
          ' ' +
          getCatLabel(d.category) +
          ' ' +
          (d.notes || '') +
          ' ' +
          tagStr
        ).toLowerCase();
        if (!hay.includes(q)) return false;
      }
    }
    return true;
  });

  const filtered = sortDocsList(filteredRaw, state.sortBy || 'newest');
  runtime.lastFilteredDocs = filtered;
  updateBulkBar(filtered);

  const counts: Record<string, number> = {};
  runtime.CATEGORIES.forEach((c) => (counts[c.id] = 0));
  state.docs.forEach((d) => {
    counts[d.category] = (counts[d.category] || 0) + 1;
  });

  runtime.CATEGORIES.forEach((c) => {
    const el = document.getElementById('count-' + c.id);
    if (el) el.textContent = String(counts[c.id] || 0);
    const qEl = document.getElementById('quick-count-' + c.id);
    if (qEl) qEl.textContent = String(counts[c.id] || 0);
  });

  const countAll = document.getElementById('count-all');
  if (countAll) countAll.textContent = String(state.docs.length);

  const countStarred = document.getElementById('count-starred');
  if (countStarred) countStarred.textContent = String(state.docs.filter((d) => d.starred).length);

  const countTrash = document.getElementById('count-trash');
  if (countTrash) countTrash.textContent = String(state.trash ? state.trash.length : 0);

  const filledCats = runtime.CATEGORIES.filter((c) => counts[c.id] > 0).length;
  const viewTitle = document.getElementById('view-title');
  if (viewTitle) {
    if (isTrashView) {
      viewTitle.innerHTML =
        '<span>Trash / Recycle Bin</span>' +
        (filtered.length > 0
          ? ' <button class="btn btn-ghost" onclick="emptyTrash()" style="font-size:12px; padding:3px 10px; margin-left:12px; color:var(--bad);">🗑️ Empty Trash</button>'
          : '');
    } else if (isStarredView) {
      viewTitle.textContent = 'Starred Files';
    } else if (state.category === '__all__') {
      viewTitle.textContent = 'All Files';
    } else {
      const cat = runtime.CAT_MAP[state.category];
      const catName = cat ? cat.label : state.category;
      viewTitle.innerHTML = `<span style="display:inline-flex; align-items:center; gap:8px;"><span class="cs-folder-dot" style="background:${
        (cat && cat.color) || 'var(--primary)'
      }; width:10px; height:10px;"></span>${escapeHtml(
        catName
      )}</span> <button class="btn btn-ghost" onclick="openFolderOptionsModal('${
        state.category
      }')" style="font-size:12px; padding:3px 10px; margin-left:10px; gap:6px; display:inline-flex; align-items:center;" title="Edit this folder"><svg width="12" height="12" viewBox="0 0 16 16" fill="none"><path d="M11 2L14 5L5 14H2V11L11 2Z" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg> Edit Folder</button>`;
    }
  }

  const viewSub = document.getElementById('view-sub');
  if (viewSub) {
    if (runtime.isLoadingVault && state.docs.length === 0) {
      viewSub.textContent = 'Loading vault...';
    } else {
      const countVal = filtered.length;
      viewSub.textContent =
        countVal + ' ' + (isTrashView ? 'deleted item' : 'file') + (countVal !== 1 ? 's' : '');
    }
  }

  const profileCount = document.getElementById('profile-filecount');
  if (profileCount) profileCount.textContent = String(state.docs.length);

  const fillBar = document.getElementById('fill-bar');
  if (fillBar) fillBar.style.width = Math.round((filledCats / runtime.CATEGORIES.length) * 100) + '%';

  document.querySelectorAll('.cs-nav-item').forEach((el) => el.classList.remove('active'));
  document.querySelectorAll('.cs-cat-item').forEach((el) => el.classList.remove('active'));
  document.querySelectorAll('.cs-folder-card').forEach((el) => el.classList.remove('active-folder'));
  if (isTrashView) {
    document.querySelector('.cs-nav-item[onclick*="filterByTrash"]')?.classList.add('active');
  } else if (isStarredView) {
    document.querySelector('.cs-nav-item[onclick*="filterByStarred"]')?.classList.add('active');
  } else if (state.category === '__all__') {
    document.querySelector('.cs-nav-item[onclick*="__all__"]')?.classList.add('active');
  } else {
    document.querySelector('.cs-nav-item[data-cat="' + state.category + '"]')?.classList.add('active');
    document.querySelector('.cs-folder-card[data-cat="' + state.category + '"]')?.classList.add('active-folder');
  }

  const tableContainer = document.getElementById('cs-table-container');
  const tableBody = document.getElementById('doc-table-body');
  const grid = document.getElementById('doc-grid');
  const empty = document.getElementById('empty-state');

  const canDrag =
    typeof window !== 'undefined' &&
    (!window.matchMedia || !window.matchMedia('(pointer: coarse)').matches);

  if (filtered.length === 0) {
    if (runtime.isLoadingVault && state.docs.length === 0) {
      if (tableContainer) tableContainer.style.display = 'none';
      if (empty) empty.style.display = 'none';
      if (grid) {
        grid.style.display = 'grid';
        const skelCards = Array.from({ length: 8 })
          .map(
            () =>
              '<div class="cs-skeleton-card"><div class="cs-skeleton-thumb"></div><div class="cs-skeleton-line wide"></div><div class="cs-skeleton-line short"></div></div>'
          )
          .join('');
        grid.innerHTML =
          '<div class="cs-skeleton-banner"><span class="cs-skeleton-spinner"></span><span>Unlocking & syncing your encrypted vault...</span></div>' +
          skelCards;
      }
      return;
    }
    if (tableContainer) tableContainer.style.display = 'none';
    if (grid) grid.style.display = 'none';
    if (empty) {
      empty.style.display = 'flex';
      if (isTrashView && state.fileTypeFilter === 'all' && !q) {
        empty.innerHTML =
          '<div style="width:48px; height:48px; border-radius:12px; background:var(--surface-3); display:inline-flex; align-items:center; justify-content:center; color:var(--text-faint); margin:0 auto 12px auto;"><svg width="24" height="24" viewBox="0 0 24 24" fill="none"><path d="M3 6H21M19 6V20C19 21.1 18.1 22 17 22H7C5.9 22 5 21.1 5 20V6M8 6V4C8 2.9 8.9 2 10 2H14C15.1 2 16 2.9 16 4V6" stroke="currentColor" stroke-width="1.8"/></svg></div><h3 style="margin:0 0 6px 0; font-size:16px;">Trash is empty</h3><p style="margin:0 0 16px 0; font-size:13px; color:var(--text-dim);">Deleted files will appear here and can be restored anytime.</p><button class="btn btn-primary" onclick="setCategory(\'__all__\')">Back to Files</button>';
      } else if (q) {
        empty.innerHTML =
          '<div style="width:48px; height:48px; border-radius:12px; background:var(--surface-3); display:inline-flex; align-items:center; justify-content:center; color:var(--text-faint); margin:0 auto 12px auto;"><svg width="24" height="24" viewBox="0 0 24 24" fill="none"><circle cx="11" cy="11" r="7" stroke="currentColor" stroke-width="1.8"/><path d="M16.5 16.5L21 21" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg></div><h3 style="margin:0 0 6px 0; font-size:16px;">No files match \u201C' +
          escapeHtml(q) +
          '\u201D</h3><p style="margin:0 0 16px 0; font-size:13px; color:var(--text-dim);">Your files are safe — clear the search bar to see all items.</p><button class="btn btn-primary" onclick="var si=document.getElementById(\'search-input\'); var msi=document.getElementById(\'mobile-search-input\'); if(si) si.value=\'\'; if(msi) msi.value=\'\'; render();">Clear Search</button>';
      } else if (state.fileTypeFilter && state.fileTypeFilter !== 'all') {
        empty.innerHTML =
          '<div style="width:48px; height:48px; border-radius:12px; background:var(--surface-3); display:inline-flex; align-items:center; justify-content:center; color:var(--text-faint); margin:0 auto 12px auto;"><svg width="24" height="24" viewBox="0 0 24 24" fill="none"><path d="M14 2H6C4.9 2 4 2.9 4 4V20C4 21.1 4.9 22 6 22H18C19.1 22 20 21.1 20 20V8L14 2Z" stroke="currentColor" stroke-width="1.8"/><path d="M14 2V8H20" stroke="currentColor" stroke-width="1.8"/></svg></div><h3 style="margin:0 0 6px 0; font-size:16px;">No ' +
          escapeHtml(state.fileTypeFilter) +
          ' found</h3><p style="margin:0 0 16px 0; font-size:13px; color:var(--text-dim);">No matching files in this folder for the selected filter.</p><button class="btn btn-primary" onclick="setFileTypeFilter(\'all\')">Show all types</button>';
      } else {
        empty.innerHTML =
          '<div style="width:48px; height:48px; border-radius:12px; background:var(--surface-3); display:inline-flex; align-items:center; justify-content:center; color:var(--text-faint); margin:0 auto 12px auto;"><svg width="24" height="24" viewBox="0 0 24 24" fill="none"><path d="M14 2H6C4.9 2 4 2.9 4 4V20C4 21.1 4.9 22 6 22H18C19.1 22 20 21.1 20 20V8L14 2Z" stroke="currentColor" stroke-width="1.8"/><path d="M14 2V8H20" stroke="currentColor" stroke-width="1.8"/></svg></div><h3 style="margin:0 0 6px 0; font-size:16px;">No documents found</h3><p style="margin:0 0 16px 0; font-size:13px; color:var(--text-dim);">Add your first document or drag and drop a file into the upload zone above.</p><button class="btn btn-primary" onclick="openAddModal()">+ Add Document</button>';
      }
    }
    updateInspector(null);
  } else {
    if (empty) empty.style.display = 'none';

    if (tableBody && runtime.currentViewMode === 'table') {
      tableBody.innerHTML = filtered
        .map((d) => {
          const isSelected = d.id === runtime.currentSelectedDocId;
          const isBulkChecked = state.selectedIds && state.selectedIds.has(d.id);
          const modified = isTrashView
            ? 'Deleted ' + (d.trashedAt ? new Date(String(d.trashedAt)).toLocaleDateString() : 'recently')
            : d.updatedAt
              ? new Date(d.updatedAt).toLocaleDateString()
              : 'Recent';
          const fileUrl = getDocMediaUrl(d);
          const isImg =
            fileUrl && ((d.fileType && d.fileType.startsWith('image/')) || fileUrl.startsWith('data:image/'));
          const fMeta = getFileTypeMeta(d);
          const cat = runtime.CAT_MAP[d.category] || { label: getCatLabel(d.category), color: '#3B82F6' };
          const tagsHtml =
            Array.isArray(d.tags) && d.tags.length > 0
              ? '<div class="cs-tag-row">' +
                d.tags
                  .slice(0, 3)
                  .map(
                    (t) =>
                      '<span class="cs-tag-pill" onclick="event.stopPropagation(); filterByTag(\'' +
                      escapeHtml(t) +
                      '\')">#' +
                      escapeHtml(t) +
                      '</span>'
                  )
                  .join('') +
                '</div>'
              : '';

          const isPdf = isPdfDoc(d);
          const isVid = isVideoDoc(d);
          const pdfThumb = (d.pdfThumbnail as string | undefined) || getPdfThumbFromCache(d.id);
          const vidThumb = (d.videoThumbnail as string | undefined) || getVideoThumbFromCache(d.id);
          if (isPdf && !pdfThumb) setTimeout(() => void getPdfThumbnailUrl(d), 10);
          if (isVid && !vidThumb) setTimeout(() => void getVideoThumbnailUrl(d), 15);
          const hasThumb = isImg || (isPdf && pdfThumb) || (isVid && vidThumb);
          const thumbSrc = isImg ? fileUrl : isPdf && pdfThumb ? pdfThumb : isVid && vidThumb ? vidThumb : '';

          const thumbHtml =
            '<div class="cs-file-icon-box" id="doc-thumb-' +
            d.id +
            '" style="position:relative; background:' +
            (hasThumb ? 'var(--surface-3)' : fMeta.bg) +
            '; border:1px solid ' +
            (hasThumb ? 'var(--border)' : fMeta.color + '33') +
            ';">' +
            (hasThumb
              ? '<img src="' +
                thumbSrc +
                '" decoding="async" loading="lazy" style="width:100%; height:100%; object-fit:cover; border-radius:inherit;">' +
                (isVid
                  ? '<span style="position:absolute; inset:0; display:flex; align-items:center; justify-content:center; background:rgba(0,0,0,0.28); color:#fff; font-size:10px; border-radius:inherit;">▶</span>'
                  : '')
              : '<span style="font-size:10px; font-weight:800; font-family:\'Plus Jakarta Sans\',sans-serif; color:' +
                fMeta.color +
                '; letter-spacing:0.3px;">' +
                fMeta.label +
                '</span>') +
            '</div>';

          return (
            '<' +
            'tr ' +
            (canDrag ? 'draggable="true" ondragstart="handleDocDragStart(event, \'' + d.id + '\')" ' : '') +
            'data-id="' +
            d.id +
            '" data-context-target="file" class="' +
            (isSelected ? 'selected ' : '') +
            (isBulkChecked ? 'bulk-selected' : '') +
            '" onclick="selectDoc(\'' +
            d.id +
            '\')" oncontextmenu="handleDocContextMenu(event, \'' +
            d.id +
            '\')">' +
            '<td style="text-align:center;" onclick="event.stopPropagation(); toggleDocSelect(\'' +
            d.id +
            '\', event)"><input type="checkbox" class="cs-select-cb" ' +
            (isBulkChecked ? 'checked' : '') +
            ' aria-label="Select row"></td>' +
            '<td><div class="cs-file-cell">' +
            thumbHtml +
            '<div style="min-width:0;">' +
            '<div class="cs-file-name-text" style="font-weight:600; color:var(--text); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; max-width:200px;">' +
            escapeHtml(d.name || d.fileName || 'Untitled') +
            '</div>' +
            '<div style="font-size:11.5px; color:var(--text-dim); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">' +
            extLabel(d) +
            ' · ' +
            escapeHtml(cat.label) +
            '</div>' +
            tagsHtml +
            '</div></div></td>' +
            '<td class="cs-hide-mobile"><span class="cs-badge-pill" style="background:' +
            cat.color +
            '18; color:' +
            cat.color +
            '; border:1px solid ' +
            cat.color +
            '33;"><span class="cs-folder-dot" style="background:' +
            cat.color +
            '; width:6px; height:6px;"></span>' +
            escapeHtml(cat.label) +
            '</span></td>' +
            '<td class="cs-hide-mobile"><span style="color:var(--text-dim);">' +
            modified +
            '</span></td>' +
            '<td class="cs-hide-mobile"><span style="color:var(--text-dim);">' +
            formatDocSize(d) +
            '</span></td>' +
            '<td class="cs-hide-mobile"><span style="font-size:12px; color:var(--text-dim);">' +
            (isTrashView
              ? 'In Recycle Bin'
              : d.kvStored || (!d.localOnly && getDocSizeBytes(d) <= MAX_KV_FILE_BYTES)
                ? 'Synced (KV)'
                : 'Local Vault (>100 MB)') +
            '</span></td>' +
            '<td style="text-align:right; white-space:nowrap;">' +
            (isTrashView
              ? '<button class="btn btn-ghost" onclick="event.stopPropagation(); restoreDoc(\'' +
                d.id +
                '\')" title="Restore Document" style="font-size:12px; padding:3px 9px; margin-right:6px; color:var(--primary); gap:4px;">↩ Restore</button>' +
                '<button class="icon-btn" onclick="event.stopPropagation(); purgeDoc(\'' +
                d.id +
                '\')" title="Delete permanently" style="display:inline-flex; width:28px; height:28px; color:var(--bad);"><svg width="13" height="13" viewBox="0 0 16 16" fill="none"><path d="M3 4H13M6 4V2.5C6 2.2 6.2 2 6.5 2H9.5C9.8 2 10 2.2 10 2.5V4M5 4V13.5C5 13.8 5.2 14 5.5 14H10.5C10.8 14 11 13.8 11 13.5V4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg></button>'
              : '<button class="icon-btn cs-action-desktop-only" onclick="event.stopPropagation(); toggleStar(\'' +
                d.id +
                '\', event)" title="' +
                (d.starred ? 'Starred' : 'Star') +
                '" style="display:inline-flex; width:28px; height:28px; margin-right:4px; color:' +
                (d.starred ? 'var(--folder-gold)' : 'var(--text-dim)') +
                ';"><svg width="14" height="14" viewBox="0 0 24 24" fill="' +
                (d.starred ? 'currentColor' : 'none') +
                '"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg></button>' +
                '<button class="icon-btn cs-info-btn" onclick="event.stopPropagation(); openDetail(\'' +
                d.id +
                '\')" title="Details & Info (!)" style="display:inline-flex; width:28px; height:28px; margin-right:4px;"><svg width="14" height="14" viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="6.8" stroke="currentColor" stroke-width="1.5"/><path d="M8 4.2V8.5M8 11.2V11.8" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg></button>' +
                '<button class="icon-btn cs-action-mobile-menu" onclick="event.stopPropagation(); handleDocContextMenu(event, \'' +
                d.id +
                '\')" title="More actions" style="width:28px; height:28px;"><svg width="14" height="14" viewBox="0 0 16 16" fill="none"><circle cx="8" cy="3" r="1.5" fill="currentColor"/><circle cx="8" cy="8" r="1.5" fill="currentColor"/><circle cx="8" cy="13" r="1.5" fill="currentColor"/></svg></button>' +
                '<button class="icon-btn cs-action-desktop-only" onclick="event.stopPropagation(); openFullscreenPreview(\'' +
                d.id +
                '\')" title="Preview" style="display:inline-flex; width:28px; height:28px; margin-right:4px;"><svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M1 8S4 3 8 3S15 8 15 8S12 13 8 13S1 8 1 8Z" stroke="currentColor" stroke-width="1.3"/><circle cx="8" cy="8" r="2.5" stroke="currentColor" stroke-width="1.3"/></svg></button>' +
                '<button class="icon-btn cs-action-desktop-only" onclick="event.stopPropagation(); downloadDoc(\'' +
                d.id +
                '\')" title="Download" style="display:inline-flex; width:28px; height:28px; margin-right:4px;"><svg width="13" height="13" viewBox="0 0 16 16" fill="none"><path d="M8 2V11M8 11L4.5 7.5M8 11L11.5 7.5M2 14H14" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg></button>' +
                '<button class="icon-btn cs-action-desktop-only" onclick="event.stopPropagation(); editDoc(\'' +
                d.id +
                '\')" title="Edit" style="display:inline-flex; width:28px; height:28px; margin-right:4px;"><svg width="13" height="13" viewBox="0 0 16 16" fill="none"><path d="M11 2L14 5L4.5 14.5H1.5V11.5L11 2Z" stroke="currentColor" stroke-width="1.3"/></svg></button>' +
                '<button class="icon-btn cs-action-desktop-only" onclick="event.stopPropagation(); deleteDoc(\'' +
                d.id +
                '\')" title="Move to Trash" style="display:inline-flex; width:28px; height:28px; color:var(--bad);"><svg width="13" height="13" viewBox="0 0 16 16" fill="none"><path d="M3 4H13M6 4V2.5C6 2.2 6.2 2 6.5 2H9.5C9.8 2 10 2.2 10 2.5V4M5 4V13.5C5 13.8 5.2 14 5.5 14H10.5C10.8 14 11 13.8 11 13.5V4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg></button>') +
            '</td></tr>'
          );
        })
        .join('');
    } else if (tableBody) {
      tableBody.innerHTML = '';
    }

    if (grid && runtime.currentViewMode !== 'table') {
      grid.innerHTML = filtered
        .map((d) => {
          const isSelected = d.id === runtime.currentSelectedDocId;
          const fileUrl = getDocMediaUrl(d);
          const isImg =
            fileUrl && ((d.fileType && d.fileType.startsWith('image/')) || fileUrl.startsWith('data:image/'));
          const fMeta = getFileTypeMeta(d);
          const isPdf = isPdfDoc(d);
          const isVid = isVideoDoc(d);
          const pdfThumb = (d.pdfThumbnail as string | undefined) || getPdfThumbFromCache(d.id);
          const vidThumb = (d.videoThumbnail as string | undefined) || getVideoThumbFromCache(d.id);
          if (isPdf && !pdfThumb) setTimeout(() => void getPdfThumbnailUrl(d), 10);
          if (isVid && !vidThumb) setTimeout(() => void getVideoThumbnailUrl(d), 15);

          let mediaInner = '';
          if (isImg) {
            mediaInner =
              '<img src="' + fileUrl + '" decoding="async" loading="lazy" style="width:100%; height:100%; object-fit:cover;">';
          } else if (isVid) {
            mediaInner =
              (vidThumb
                ? '<img src="' + vidThumb + '" decoding="async" loading="lazy" style="width:100%; height:100%; object-fit:cover;">'
                : '<div style="width:100%; height:100%; background:linear-gradient(135deg, rgba(17,19,23,0.95), rgba(35,39,49,0.9));"></div>') +
              '<span style="position:absolute; width:40px; height:40px; border-radius:50%; background:rgba(15,23,42,0.74); border:1px solid rgba(255,255,255,0.28); color:#fff; display:flex; align-items:center; justify-content:center; font-size:15px; padding-left:3px; box-shadow:0 4px 14px rgba(0,0,0,0.4);">▶</span>';
          } else if (isPdf && pdfThumb) {
            mediaInner =
              '<img src="' +
              pdfThumb +
              '" decoding="async" loading="lazy" style="width:100%; height:100%; object-fit:contain; padding:6px; background:var(--bg);">' +
              '<span style="position:absolute; top:8px; left:8px; background:#B91C1C; color:#FFFFFF; font-size:10px; font-weight:700; padding:2px 6px; border-radius:4px; letter-spacing:0.4px; box-shadow:0 2px 6px rgba(0,0,0,0.35);">PDF</span>';
          } else {
            mediaInner =
              '<div style="width:62%; height:78%; border-radius:7px; background:var(--surface-2); border:1px solid var(--border); display:flex; flex-direction:column; align-items:center; justify-content:center; gap:6px; padding:10px; box-shadow:0 6px 16px rgba(0,0,0,0.25);">' +
              '<span style="font-size:10.5px; font-weight:800; padding:3px 8px; border-radius:5px; background:' +
              fMeta.bg +
              '; color:' +
              fMeta.color +
              '; border:1px solid ' +
              fMeta.color +
              '40; font-family:\'Plus Jakarta Sans\',sans-serif; letter-spacing:0.4px;">' +
              fMeta.label +
              '</span>' +
              '<span style="width:72%; height:3px; border-radius:2px; background:var(--surface-3);"></span>' +
              '<span style="width:54%; height:3px; border-radius:2px; background:var(--surface-3);"></span>' +
              '</div>';
          }

          const quickActionsHtml = isTrashView
            ? '<div class="cs-grid-hover-actions">' +
              '<button class="cs-grid-action-pill" onclick="event.stopPropagation(); restoreDoc(\'' +
              d.id +
              '\')" title="Restore Document" style="width:auto; padding:0 8px; font-size:11px; font-weight:600;">↩ Restore</button>' +
              '<button class="cs-grid-action-pill" onclick="event.stopPropagation(); purgeDoc(\'' +
              d.id +
              '\')" title="Delete permanently" style="color:#FCA5A5;">✕</button>' +
              '</div>'
            : '<div class="cs-grid-check" aria-hidden="true"><svg width="12" height="12" viewBox="0 0 16 16" fill="none"><path d="M3.5 8.5L6.5 11.5L12.5 4.5" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg></div>' +
              '<div class="cs-grid-hover-actions">' +
              '<button class="cs-grid-action-pill" onclick="event.stopPropagation(); openDetail(\'' +
              d.id +
              '\')" title="Details & Info (!)"><svg width="12" height="12" viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="6.5" stroke="currentColor" stroke-width="1.5"/><path d="M8 4.5V8.5M8 11V11.6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg></button>' +
              '<button class="cs-grid-action-pill" onclick="event.stopPropagation(); toggleStar(\'' +
              d.id +
              '\', event)" title="' +
              (d.starred ? 'Starred' : 'Star') +
              '" style="color:' +
              (d.starred ? '#F59E0B' : '#F1F5F9') +
              ';"><svg width="12" height="12" viewBox="0 0 24 24" fill="' +
              (d.starred ? 'currentColor' : 'none') +
              '"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" stroke="currentColor" stroke-width="1.8"/></svg></button>' +
              '<button class="cs-grid-action-pill" onclick="event.stopPropagation(); handleDocContextMenu(event, \'' +
              d.id +
              '\')" title="More actions"><svg width="12" height="12" viewBox="0 0 16 16" fill="none"><circle cx="8" cy="3" r="1.4" fill="currentColor"/><circle cx="8" cy="8" r="1.4" fill="currentColor"/><circle cx="8" cy="13" r="1.4" fill="currentColor"/></svg></button>' +
              '</div>';

          const displayName = escapeHtml(d.name || d.fileName || 'Untitled');
          const isBulkChecked = state.selectedIds && state.selectedIds.has(d.id);
          const cardTagsHtml =
            Array.isArray(d.tags) && d.tags.length > 0
              ? '<div class="cs-tag-row">' +
                d.tags
                  .slice(0, 2)
                  .map(
                    (t) =>
                      '<span class="cs-tag-pill" onclick="event.stopPropagation(); filterByTag(\'' +
                      escapeHtml(t) +
                      '\')">#' +
                      escapeHtml(t) +
                      '</span>'
                  )
                  .join('') +
                '</div>'
              : '';

          const docExpiryState = computeStatus(d);
          const expiryChipHtml =
            !isTrashView && docExpiryState !== 'active'
              ? '<span class="cs-expiry-chip ' +
                docExpiryState +
                '">' +
                (docExpiryState === 'expired' ? 'Expired' : 'Expiring soon') +
                '</span>'
              : '';
          return (
            '<div ' +
            (canDrag ? 'draggable="true" ondragstart="handleDocDragStart(event, \'' + d.id + '\')" ' : '') +
            'class="cs-grid-card ' +
            (isSelected ? 'selected ' : '') +
            (isBulkChecked ? 'bulk-selected' : '') +
            '" data-id="' +
            d.id +
            '" data-context-target="file" onclick="selectDoc(\'' +
            d.id +
            '\')" ondblclick="openFullscreenPreview(\'' +
            d.id +
            '\')" oncontextmenu="handleDocContextMenu(event, \'' +
            d.id +
            '\')">' +
            '<div class="cs-grid-media-wrap">' +
            expiryChipHtml +
            '<div class="cs-grid-select-wrap" onclick="event.stopPropagation(); toggleDocSelect(\'' +
            d.id +
            '\', event)" title="Select"><input type="checkbox" class="cs-select-cb" ' +
            (isBulkChecked ? 'checked' : '') +
            ' aria-label="Select card"></div>' +
            '<div class="cs-grid-media" id="doc-thumb-' +
            d.id +
            '">' +
            mediaInner +
            '</div>' +
            quickActionsHtml +
            '</div>' +
            '<div class="cs-grid-footer">' +
            '<div style="min-width:0; flex:1;">' +
            '<div class="cs-grid-title" title="' +
            displayName +
            '">' +
            displayName +
            '</div>' +
            '<div class="cs-grid-size">' +
            formatDocSize(d) +
            '</div>' +
            cardTagsHtml +
            '</div>' +
            '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" style="color:var(--text-faint); flex-shrink:0;" title="Encrypted"><rect x="3" y="7" width="10" height="7" rx="1.5" stroke="currentColor" stroke-width="1.3"/><path d="M5.5 7V5C5.5 3.6 6.6 2.5 8 2.5C9.4 2.5 10.5 3.6 10.5 5V7" stroke="currentColor" stroke-width="1.3"/></svg>' +
            '</div></div>'
          );
        })
        .join('');
    } else if (grid) {
      grid.innerHTML = '';
    }

    if (runtime.currentViewMode === 'table') {
      if (tableContainer) tableContainer.style.display = 'block';
      if (grid) grid.style.display = 'none';
    } else {
      if (tableContainer) tableContainer.style.display = 'none';
      if (grid) grid.style.display = 'grid';
    }

    const inspEl = document.getElementById('cs-right-inspector');
    const isInspCollapsed = inspEl && inspEl.classList.contains('is-collapsed');
    if (!isInspCollapsed) {
      if (!runtime.currentSelectedDocId || !filtered.some((d) => d.id === runtime.currentSelectedDocId)) {
        runtime.currentSelectedDocId = filtered[0].id;
      }
      const selDoc = getActiveDoc(runtime.currentSelectedDocId);
      updateInspector(selDoc);
    }
    updateInspectorToggleBtn();
  }
}

export function fileIconFor(doc: VaultDoc): string {
  if (doc.fileType && doc.fileType.startsWith('image/')) return ICONS.img;
  return ICONS.pdf;
}

export function extLabel(doc: VaultDoc): string {
  if (!doc.fileType) return getCatLabel(doc.category);
  if (doc.fileType.startsWith('image/')) return doc.fileType.split('/')[1].toUpperCase();
  if (doc.fileType === 'application/pdf') return 'PDF';
  return (doc.fileName || '').split('.').pop()?.toUpperCase() || 'FILE';
}

export function statusBadge(st: string): string {
  if (st === 'active') return '<span class="badge ok">Active</span>';
  if (st === 'expiring') return '<span class="badge warn">Expiring</span>';
  return '<span class="badge bad">Expired</span>';
}

export function cardHtml(d: VaultDoc): string {
  const st = computeStatus(d);
  return `
  <div class="card" onclick="openDetail('${d.id}')">
    <div class="card-top">
      <div class="file-ic">${fileIconFor(d)}</div>
      ${statusBadge(st)}
    </div>
    <div class="card-name">${escapeHtml(d.name || d.title || 'Untitled Document')}</div>
    <div class="card-meta">
      <span class="tag">${extLabel(d)}</span>
      <span class="tag cat">${getCatLabel(d.category)}</span>
    </div>
  </div>`;
}

/* ================= ADD / EDIT MODAL ================= */
export function openAddModal(): void {
  state.editingId = null;
  document.getElementById('doc-modal-title')!.textContent = 'Add Document';
  (document.getElementById('f-name') as HTMLInputElement).value = '';
  (document.getElementById('f-category') as HTMLSelectElement).value =
    state.category !== '__all__' ? state.category : 'other';
  (document.getElementById('f-expiry') as HTMLInputElement).value = '';
  const fTagsEl = document.getElementById('f-tags') as HTMLInputElement | null;
  if (fTagsEl) fTagsEl.value = '';
  (document.getElementById('f-notes') as HTMLTextAreaElement).value = '';
  state.fileData = null;
  resetFilePreview();
  document.getElementById('doc-overlay')!.classList.add('show');
  setBodyModalLock(true);
  setTimeout(() => (document.getElementById('f-name') as HTMLInputElement).focus(), 50);
}

export function openEditModal(doc: VaultDoc): void {
  state.editingId = doc.id;
  document.getElementById('doc-modal-title')!.textContent = 'Edit Document';
  (document.getElementById('f-name') as HTMLInputElement).value = doc.name;
  (document.getElementById('f-category') as HTMLSelectElement).value = doc.category;
  (document.getElementById('f-expiry') as HTMLInputElement).value = doc.expiry || '';
  const fTagsEl = document.getElementById('f-tags') as HTMLInputElement | null;
  if (fTagsEl) fTagsEl.value = Array.isArray(doc.tags) ? doc.tags.join(', ') : '';
  (document.getElementById('f-notes') as HTMLTextAreaElement).value = doc.notes || '';
  const existingUrl = getDocMediaUrl(doc);
  if (existingUrl) {
    state.fileData = {
      blob: doc.fileBlob || null,
      dataUrl: doc.fileDataUrl || null,
      previewUrl: existingUrl,
      name: doc.fileName || doc.name,
      type: doc.fileType || (doc.fileBlob && doc.fileBlob.type) || 'application/octet-stream',
      size: doc.fileSize || (doc.fileBlob ? doc.fileBlob.size : null),
      localOnly: !!doc.localOnly,
    };
    showFilePreview(state.fileData);
  } else {
    state.fileData = null;
    resetFilePreview();
  }
  document.getElementById('doc-overlay')!.classList.add('show');
  setBodyModalLock(true);
}

export function closeDocModal(): void {
  if (state.fileData && state.fileData._tempPreviewUrl) {
    try {
      URL.revokeObjectURL(state.fileData._tempPreviewUrl);
    } catch {}
  }
  document.getElementById('doc-overlay')?.classList.remove('show');
  setBodyModalLock(false);
}

export function resetFilePreview(): void {
  const previewBox = document.getElementById('file-preview-box');
  const dropZone = document.getElementById('file-drop-zone');
  const fileEl = document.getElementById('f-file') as HTMLInputElement | null;
  if (previewBox) previewBox.style.display = 'none';
  if (dropZone) dropZone.style.display = 'block';
  if (fileEl) fileEl.value = '';
}

export function showFilePreview(fd: Record<string, any>): void {
  document.getElementById('file-drop-zone')!.style.display = 'none';
  const box = document.getElementById('file-preview-box')!;
  box.style.display = 'flex';
  const isImg = fd.type && String(fd.type).startsWith('image/');
  const thumbUrl = fd.previewUrl || fd.dataUrl;
  const sizeBadge = fd.size ? ' (' + formatStorageBytes(fd.size) + ')' : '';
  box.innerHTML = `${isImg && thumbUrl ? `<img src="${thumbUrl}">` : `<div class="fp-ic">${ICONS.pdf}</div>`}
    <span class="fp-name">${escapeHtml(fd.name + sizeBadge)}</span>
    <span class="fp-remove" onclick="removeFile()">Remove</span>`;
}

export function removeFile(): void {
  if (state.fileData && state.fileData._tempPreviewUrl) {
    try {
      URL.revokeObjectURL(state.fileData._tempPreviewUrl);
    } catch {}
  }
  state.fileData = null;
  resetFilePreview();
}

export function parseTagInput(raw: string): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of String(raw).split(',')) {
    const clean = part.trim().replace(/^#+/, '').toLowerCase().slice(0, 28);
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out.slice(0, 10);
}

export function findDuplicateDoc(file: File, fingerprint: string | null): VaultDoc | null {
  const list = state.docs || [];
  return (
    list.find(
      (d) =>
        (fingerprint && d.fileHash && d.fileHash === fingerprint) ||
        ((d.fileName || d.name) === file.name && getDocSizeBytes(d) === file.size)
    ) || null
  );
}

export async function batchImportFiles(fileList: FileList | File[]): Promise<void> {
  const files = Array.from(fileList || []);
  if (files.length === 0) return;
  const userK = getActiveUserKey()!;
  const activeCat = !['__all__', '__starred__', '__trash__'].includes(state.category)
    ? state.category
    : 'other';
  let added = 0;
  let skippedDup = 0;
  let needsCloudSync = false;

  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    showToast(`Encrypting & adding ${i + 1} of ${files.length}: ${file.name}`);
    const fp = await computeFileFingerprint(file);
    const dup = findDuplicateDoc(file, fp);
    if (dup) {
      if (!confirm(`"${file.name}" looks like a duplicate of "${dup.name}". Add anyway?`)) {
        skippedDup++;
        continue;
      }
    }
    const mime = file.type || 'application/octet-stream';
    const isLargeBlob = file.size > INLINE_DATAURL_MAX_BYTES;
    const isBeyondKvLimit = file.size > MAX_KV_FILE_BYTES;
    let dataUrl: string | null = null;
    if (!isLargeBlob) {
      dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = (ev) => resolve(String(ev.target?.result || ''));
        reader.onerror = () => reject(new Error('Read error'));
        reader.readAsDataURL(file);
      });
    }
    if (!isBeyondKvLimit || runtime.isCloudR2Available) needsCloudSync = true;

    const newDoc: VaultDoc = {
      id: 'd' + Date.now() + Math.random().toString(36).slice(2, 7),
      userKey: userK,
      name: file.name,
      category: activeCat,
      expiry: '',
      tags: [],
      notes: '',
      fileDataUrl: dataUrl,
      fileBlob: isLargeBlob ? file : null,
      localOnly: isBeyondKvLimit,
      fileHash: fp || undefined,
      fileName: file.name,
      fileType: mime,
      fileSize: file.size,
      addedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      starred: false,
    };
    const ok = await dbPutDoc(newDoc);
    if (!ok) {
      showToast(`Could not save "${file.name}" — browser storage may be full.`, true);
      continue;
    }
    state.docs.unshift(newDoc);
    if (isBeyondKvLimit && runtime.isCloudR2Available) {
      syncR2LargeDoc(newDoc).catch(() => {});
    }
    added++;
  }

  runtime.vaultHasPendingLocalChanges = true;
  if (added > 0) {
    state.status = '__all__';
    runtime.currentSelectedDocId = state.docs[0] ? state.docs[0].id : null;
    saveDocsMetaCache(userK, state.docs);
  }
  closeDocModal();
  render();
  showToast(`Added ${added} file(s)${skippedDup ? ` (${skippedDup} duplicate skipped)` : ''}!`);
  const cfg = getCloudConfig();
  if (needsCloudSync && isCloudConfigured(cfg) && cfg.autosync !== false) {
    void syncVaultToCloud(true);
  }
}

export async function handleFileSelect(e: Event): Promise<void> {
  const input = e.target as HTMLInputElement;
  const files = input.files ? Array.from(input.files) : [];
  if (files.length === 0) return;
  if (files.length > 1) {
    await batchImportFiles(files);
    input.value = '';
    return;
  }
  const file = files[0];
  const fp = await computeFileFingerprint(file);
  const dup = findDuplicateDoc(file, fp);
  if (dup && !state.editingId) {
    if (!confirm(`"${file.name}" matches an existing file ("${dup.name}"). Upload duplicate anyway?`)) {
      input.value = '';
      return;
    }
  }
  loadFileIntoForm(file, false, fp, showFilePreview);
}

export async function saveDocument(): Promise<void> {
  const nameEl = document.getElementById('f-name') as HTMLInputElement;
  const name = nameEl.value.trim();
  if (!name) {
    showToast('Give the document a name', true);
    nameEl.focus();
    return;
  }
  const category = (document.getElementById('f-category') as HTMLSelectElement).value;
  const expiry = (document.getElementById('f-expiry') as HTMLInputElement).value;
  const tags = parseTagInput((document.getElementById('f-tags') as HTMLInputElement | null)?.value || '');
  const notes = (document.getElementById('f-notes') as HTMLTextAreaElement).value.trim();
  const userK = getActiveUserKey()!;

  let targetDoc: VaultDoc | null = null;
  if (state.editingId) {
    targetDoc = state.docs.find((d) => d.id === state.editingId) || null;
    if (targetDoc) {
      targetDoc.name = name;
      targetDoc.category = category;
      targetDoc.expiry = expiry;
      targetDoc.tags = tags;
      targetDoc.notes = notes;
      targetDoc.userKey = userK;
      targetDoc.updatedAt = new Date().toISOString();
      if (state.fileData) {
        // Snapshot previous version before replacing file
        if (targetDoc.fileDataUrl || targetDoc.fileBlob instanceof Blob || targetDoc.kvStored) {
          const prevVersions = Array.isArray(targetDoc.versions) ? [...targetDoc.versions] : [];
          prevVersions.unshift({
            id: 'v_' + Date.now() + Math.random().toString(36).slice(2, 5),
            savedAt: targetDoc.updatedAt || targetDoc.addedAt,
            fileName: targetDoc.fileName,
            fileType: targetDoc.fileType,
            fileSize: getDocSizeBytes(targetDoc),
            fileDataUrl:
              targetDoc.fileDataUrl && targetDoc.fileDataUrl.length <= 2 * 1024 * 1024
                ? targetDoc.fileDataUrl
                : null,
            kvFileId: targetDoc.kvStored ? targetDoc.kvFileId || targetDoc.id : undefined,
            kvChunkCount: targetDoc.kvChunkCount,
            kvStored: targetDoc.kvStored,
            fileHash: targetDoc.fileHash,
          });
          targetDoc.versions = prevVersions.slice(0, 5);
        }
        const hadKvVersion = Boolean(targetDoc.kvStored);
        revokeDocMediaUrls(targetDoc.id);
        targetDoc.fileDataUrl = state.fileData.dataUrl || null;
        targetDoc.fileBlob = state.fileData.blob || null;
        targetDoc.localOnly = !!state.fileData.localOnly;
        targetDoc.kvFileId = hadKvVersion ? targetDoc.id + '_' + Date.now().toString(36) : undefined;
        targetDoc.kvSyncedHash = undefined;
        targetDoc.kvStored = false;
        targetDoc.kvChunkCount = undefined;
        targetDoc.fileHash = state.fileData.fileHash || targetDoc.fileHash || undefined;
        targetDoc.pdfThumbnail = state.fileData.pdfThumbnail || null;
        targetDoc.fileName = state.fileData.name;
        targetDoc.fileType = state.fileData.type;
        targetDoc.fileSize = state.fileData.size;
      }
    }
  } else {
    targetDoc = {
      id: 'd' + Date.now() + Math.random().toString(36).slice(2, 7),
      userKey: userK,
      name,
      category,
      expiry,
      tags,
      notes,
      fileDataUrl: state.fileData ? state.fileData.dataUrl || null : null,
      fileBlob: state.fileData ? state.fileData.blob || null : null,
      localOnly: state.fileData ? !!state.fileData.localOnly : false,
      fileHash: state.fileData ? state.fileData.fileHash || undefined : undefined,
      pdfThumbnail: state.fileData ? state.fileData.pdfThumbnail || null : null,
      fileName: state.fileData ? state.fileData.name : undefined,
      fileType: state.fileData ? state.fileData.type : undefined,
      fileSize: state.fileData ? state.fileData.size : undefined,
      addedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      starred: false,
    };
    state.docs.unshift(targetDoc);
  }

  state.category = '__all__';
  state.status = '__all__';
  const searchInput = document.getElementById('search-input') as HTMLInputElement | null;
  if (searchInput) searchInput.value = '';

  runtime.currentSelectedDocId = targetDoc ? targetDoc.id : null;

  closeDocModal();
  state.fileData = null;
  render();
  showToast(state.editingId ? 'Document updated!' : 'Document saved successfully!');

  runtime.vaultHasPendingLocalChanges = true;
  saveDocsMetaCache(userK, state.docs);
  if (targetDoc) {
    unmarkDocIdDeleted(targetDoc.id);
    const putOk = await dbPutDoc(targetDoc);
    if (!putOk) await saveDocs();
    if (targetDoc.fileBlob instanceof Blob && runtime.isCloudR2Available) {
      syncR2LargeDoc(targetDoc).catch(() => {});
    }
  } else {
    await saveDocs();
  }

  const cloudCfg = getCloudConfig();
  if (
    isCloudConfigured(cloudCfg) &&
    cloudCfg.autosync !== false &&
    (!targetDoc || !targetDoc.localOnly || runtime.isCloudR2Available)
  ) {
    void syncVaultToCloud(true);
  }
}

/* ================= DETAIL MODAL & FULLSCREEN LIGHTBOX ================= */
export function openDetail(id: string): void {
  const doc = getActiveDoc(id);
  if (!doc) return;
  state.detailId = id;
  const st = computeStatus(doc);
  const docName = doc.name || doc.title || 'Untitled Document';
  document.getElementById('detail-title')!.textContent = docName;
  document.getElementById('detail-category')!.textContent = getCatLabel(doc.category);
  document.getElementById('detail-status')!.innerHTML = statusBadge(st);
  document.getElementById('detail-expiry')!.textContent = doc.expiry ? formatDate(doc.expiry) : 'No expiry';

  const rawAdded = doc.addedAt || (doc.createdAt as string) || new Date().toISOString();
  document.getElementById('detail-added')!.textContent = formatDate(rawAdded.slice(0, 10));

  const notesWrap = document.getElementById('detail-notes-wrap')!;
  if (doc.notes) {
    notesWrap.style.display = 'block';
    document.getElementById('detail-notes')!.textContent = doc.notes;
  } else {
    notesWrap.style.display = 'none';
  }

  const fileBox = document.getElementById('detail-file')!;
  const dlBtn = document.getElementById('detail-download');
  const viewBtn = document.getElementById('detail-view');
  const fileUrl = getDocMediaUrl(doc);

  if (fileUrl) {
    if (dlBtn) dlBtn.style.display = 'inline-flex';
    if (viewBtn) viewBtn.style.display = 'inline-flex';

    const isImg = (doc.fileType && doc.fileType.startsWith('image/')) || fileUrl.startsWith('data:image/');
    const isPdf = isPdfDoc(doc);
    const isDocx = isDocxDoc(doc);
    const isExcel = isExcelDoc(doc);
    const isVideo = isVideoDoc(doc);
    const isAudio = isAudioDoc(doc);

    if (isImg) {
      fileBox.innerHTML = `
        <div style="position:relative; width:100%; display:flex; flex-direction:column; align-items:center; padding:8px 0;">
          <img src="${fileUrl}" alt="${escapeHtml(docName)}" style="max-width:100%; max-height:260px; object-fit:contain; border-radius:8px; cursor:zoom-in; box-shadow:0 4px 14px rgba(0,0,0,0.3);" onclick="openFullscreenPreview()" title="Click to view fullscreen">
          <div style="margin-top:8px; display:flex; gap:8px;">
            <button class="btn btn-ghost" style="font-size:12px; padding:4px 10px;" onclick="openFullscreenPreview()">🔍 View Full Image</button>
          </div>
        </div>`;
    } else if (isPdf) {
      fileBox.innerHTML = `
        <div style="width:100%; display:flex; flex-direction:column; padding:4px 0;">
          <div id="detail-pdf-mount" class="cs-pdf-pages-wrap" style="width:100%; height:320px; justify-content:center; color:var(--text-dim); font-size:13px;">Loading PDF preview...</div>
          <div style="display:flex; justify-content:space-between; align-items:center; margin-top:8px; gap:8px; flex-wrap:wrap;">
            <span style="font-size:12px; color:var(--text-faint);">📄 PDF Document Preview</span>
            <button class="btn btn-ghost" style="font-size:12px; padding:4px 10px;" onclick="openFullscreenPreview()">⛶ Fullscreen PDF</button>
          </div>
        </div>`;
      void renderPdfViewer(document.getElementById('detail-pdf-mount'), doc, false);
    } else if (isDocx) {
      fileBox.innerHTML = `
        <div style="width:100%; display:flex; flex-direction:column; padding:4px 0;">
          <div id="detail-docx-mount" class="cs-docx-viewport" style="width:100%; height:320px;">Loading Word document...</div>
          <div style="display:flex; justify-content:space-between; align-items:center; margin-top:8px; gap:8px; flex-wrap:wrap;">
            <span style="font-size:12px; color:var(--text-faint);">📄 Word Document Preview</span>
            <button class="btn btn-ghost" style="font-size:12px; padding:4px 10px;" onclick="openFullscreenPreview()">⛶ Fullscreen Word</button>
          </div>
        </div>`;
      void renderDocxViewer(document.getElementById('detail-docx-mount'), doc, false);
    } else if (isExcel) {
      fileBox.innerHTML = `
        <div style="width:100%; display:flex; flex-direction:column; padding:4px 0;">
          <div id="detail-excel-mount" class="cs-excel-host" style="width:100%; height:320px;">Loading Excel spreadsheet...</div>
          <div style="display:flex; justify-content:space-between; align-items:center; margin-top:8px; gap:8px; flex-wrap:wrap;">
            <span style="font-size:12px; color:var(--text-faint);">📊 Excel Spreadsheet Preview</span>
            <button class="btn btn-ghost" style="font-size:12px; padding:4px 10px;" onclick="openFullscreenPreview()">⛶ Fullscreen Sheet</button>
          </div>
        </div>`;
      void renderExcelViewer(document.getElementById('detail-excel-mount'), doc, false);
    } else if (isVideo) {
      fileBox.innerHTML = `
        <div style="width:100%; display:flex; flex-direction:column; align-items:center; padding:4px 0;">
          <div id="detail-video-mount" style="width:100%; min-height:180px; display:flex; align-items:center; justify-content:center; background:#000; border-radius:8px; color:var(--text-dim); font-size:13px;">Loading video preview...</div>
          <div style="margin-top:8px; display:flex; gap:8px;">
            <button class="btn btn-ghost" style="font-size:12px; padding:4px 10px;" onclick="openFullscreenPreview()">⛶ Fullscreen Video</button>
          </div>
        </div>`;
      void mountPlayableVideo(document.getElementById('detail-video-mount'), doc, false);
    } else if (isAudio) {
      fileBox.innerHTML = `
        <div style="width:100%; padding:14px; display:flex; flex-direction:column; gap:10px; align-items:center;">
          <div style="font-weight:600; font-size:13.5px; color:var(--text);">🎵 ${escapeHtml(doc.fileName || docName)}</div>
          <audio controls src="${fileUrl}" style="width:100%;"></audio>
        </div>`;
    } else {
      fileBox.innerHTML = `
        <div style="width:100%; display:flex; align-items:center; gap:12px; padding:12px; background:var(--surface-3); border-radius:8px;">
          <div class="fp-ic" style="width:48px;height:48px;border-radius:8px;">${ICONS.pdf}</div>
          <div style="flex:1; overflow:hidden;">
            <div style="font-weight:500; font-size:13px; color:var(--text); text-overflow:ellipsis; overflow:hidden; white-space:nowrap;">${escapeHtml(doc.fileName || docName)}</div>
            <div style="font-size:12px; color:var(--text-dim);">${escapeHtml(doc.fileType || 'Document File')}</div>
          </div>
          <button class="btn btn-ghost" style="font-size:12px; padding:4px 10px;" onclick="openFullscreenPreview()">Open</button>
        </div>`;
    }
  } else if (doc.kvStored && doc.kvFileId) {
    if (dlBtn) dlBtn.style.display = 'inline-flex';
    if (viewBtn) viewBtn.style.display = 'none';
    fileBox.innerHTML = `<div style="padding:18px; text-align:center; color:var(--text-dim); font-size:13px;">Fetching encrypted file from Cloud...</div>`;
    void ensureDocHydrated(doc).then((hydrated) => {
      if (state.detailId !== id) return;
      if (hydrated && getDocMediaUrl(hydrated)) {
        openDetail(id);
      } else {
        const box = document.getElementById('detail-file');
        if (box) {
          box.innerHTML = `<div style="padding:18px; text-align:center; color:var(--bad); font-size:13px;">Could not download file from Cloud right now. Check your connection and try again.</div>`;
        }
      }
    });
  } else {
    if (dlBtn) dlBtn.style.display = 'none';
    if (viewBtn) viewBtn.style.display = 'none';
    fileBox.innerHTML = `<div class="fp-ic" style="width:52px;height:52px;border-radius:10px;">${getCatIcon(doc.category)}</div>`;
  }
  document.getElementById('detail-overlay')!.classList.add('show');
  setBodyModalLock(true);
}

export function closeDetailModal(): void {
  const fileBox = document.getElementById('detail-file');
  if (fileBox) {
    const vid = fileBox.querySelector('video');
    if (vid) {
      try {
        vid.pause();
        vid.removeAttribute('src');
        vid.load();
      } catch {}
    }
  }
  document.getElementById('detail-overlay')?.classList.remove('show');
  setBodyModalLock(false);
}

export function openFullscreenPreview(id?: string): void {
  const doc = getActiveDoc(id);
  if (!doc) {
    showToast('Select a document to preview');
    return;
  }
  state.detailId = doc.id;
  runtime.currentSelectedDocId = doc.id;
  const fileUrl = getDocMediaUrl(doc);

  const docName = escapeHtml(doc.name || doc.title || 'Document');
  const titleEl = document.getElementById('lightbox-title');
  if (titleEl) titleEl.textContent = doc.name || doc.title || 'Document Preview';

  const isImg = fileUrl && ((doc.fileType && doc.fileType.startsWith('image/')) || fileUrl.startsWith('data:image/'));
  const isPdf = isPdfDoc(doc);
  const isDocx = isDocxDoc(doc);
  const isExcel = isExcelDoc(doc);
  const isVideo = isVideoDoc(doc);
  const isAudio = isAudioDoc(doc);
  const isMd = isMarkdownDoc(doc);
  const isJson = isJsonDoc(doc);
  const isCsv = isCsvDoc(doc);
  const isText =
    fileUrl &&
    ((doc.fileType && doc.fileType.startsWith('text/')) ||
      fileUrl.startsWith('data:text/') ||
      /\.(txt|log|env|ini|xml|yaml|yml|js|ts|css|html)$/i.test(doc.fileName || doc.name || ''));

  const bodyEl = document.getElementById('lightbox-body');
  const iconEl = document.getElementById('lightbox-icon');

  if (bodyEl) {
    if (!fileUrl && doc.kvStored && doc.kvFileId) {
      if (iconEl) iconEl.innerHTML = ICONS.all || '📄';
      bodyEl.innerHTML =
        '<div style="padding:28px; text-align:center; color:var(--text-dim); font-size:14px;">Fetching encrypted file from Cloud...</div>';
      const lbLoad = document.getElementById('preview-lightbox');
      if (lbLoad) {
        lbLoad.classList.add('show');
        lbLoad.style.display = 'flex';
      }
      setBodyModalLock(true);
      void ensureDocHydrated(doc).then((h) => {
        if (state.detailId !== doc.id) return;
        if (h && getDocMediaUrl(h)) {
          openFullscreenPreview(doc.id);
        } else if (bodyEl) {
          bodyEl.innerHTML =
            '<div style="padding:24px; text-align:center; color:var(--bad);">Could not download file from Cloud right now. Check your connection and try again.</div>';
        }
      });
      return;
    }
    if (isImg) {
      if (iconEl) iconEl.innerHTML = ICONS.img || '🖼️';
      bodyEl.innerHTML =
        '<img src="' +
        fileUrl +
        '" alt="' +
        docName +
        '" style="max-width:100%; max-height:100%; object-fit:contain; border-radius:8px; box-shadow:0 8px 30px rgba(0,0,0,0.6);">';
    } else if (isPdf) {
      if (iconEl) iconEl.innerHTML = ICONS.pdf || '📄';
      const pdfBlobUrl = getPdfBlobUrl(doc);
      bodyEl.innerHTML = `
        <div style="width:100%; height:100%; display:flex; flex-direction:column; background:#141821; border-radius:8px; overflow:hidden; border:1px solid var(--border);">
          <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; padding:8px 14px; background:var(--surface-2); border-bottom:1px solid var(--border); flex-shrink:0; flex-wrap:wrap;">
            <span id="pdf-page-info" style="font-size:12.5px; color:var(--text-dim); font-weight:500;">Loading PDF...</span>
            <div style="display:flex; align-items:center; gap:6px;">
              <button type="button" class="btn btn-ghost" onclick="changePdfPreviewZoom('${doc.id}', -0.25)" style="padding:4px 10px; font-size:12px;" title="Zoom out">−</button>
              <span id="pdf-zoom-label" style="font-size:12px; min-width:44px; text-align:center; color:var(--text); font-weight:600;">100%</span>
              <button type="button" class="btn btn-ghost" onclick="changePdfPreviewZoom('${doc.id}', 0.25)" style="padding:4px 10px; font-size:12px;" title="Zoom in">+</button>
              ${pdfBlobUrl ? `<a href="${pdfBlobUrl}" target="_blank" rel="noopener" class="btn btn-ghost" style="padding:4px 10px; font-size:12px; text-decoration:none;">↗ Open Tab</a>` : ''}
            </div>
          </div>
          <div id="lightbox-pdf-mount" class="cs-pdf-pages-wrap" style="flex:1; min-height:0; border-radius:0;">Loading PDF preview...</div>
        </div>
      `;
      runtime.currentPdfZoom = 1.0;
      void renderPdfViewer(document.getElementById('lightbox-pdf-mount'), doc, true, runtime.currentPdfZoom);
    } else if (isDocx) {
      if (iconEl) iconEl.innerHTML = ICONS.pdf || '📄';
      bodyEl.innerHTML = `
        <div style="width:100%; height:100%; display:flex; flex-direction:column; border-radius:8px; overflow:hidden; border:1px solid var(--border); background:var(--surface);">
          <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; padding:8px 14px; background:var(--surface-2); border-bottom:1px solid var(--border); flex-shrink:0; flex-wrap:wrap;">
            <span id="docx-page-info" style="font-size:12.5px; color:var(--text-dim); font-weight:500;">Loading Word document...</span>
            <div style="display:flex; align-items:center; gap:6px;">
              <button type="button" class="btn btn-ghost" onclick="changeDocxPreviewZoom('${doc.id}', -0.25)" style="padding:4px 10px; font-size:12px;" title="Zoom out">−</button>
              <span id="docx-zoom-label" style="font-size:12px; min-width:44px; text-align:center; color:var(--text); font-weight:600;">100%</span>
              <button type="button" class="btn btn-ghost" onclick="changeDocxPreviewZoom('${doc.id}', 0.25)" style="padding:4px 10px; font-size:12px;" title="Zoom in">+</button>
            </div>
          </div>
          <div id="lightbox-docx-mount" class="cs-docx-viewport" style="flex:1; min-height:0; border-radius:0;">Loading Word document...</div>
        </div>
      `;
      runtime.currentDocxZoom = 1.0;
      void renderDocxViewer(document.getElementById('lightbox-docx-mount'), doc, true, runtime.currentDocxZoom);
    } else if (isExcel) {
      if (iconEl) iconEl.innerHTML = '📊';
      bodyEl.innerHTML = `
        <div style="width:100%; height:100%; display:flex; flex-direction:column; border-radius:8px; overflow:hidden; border:1px solid var(--border); background:var(--surface);">
          <div style="display:flex; align-items:center; justify-content:space-between; gap:10px; padding:8px 14px; background:var(--surface-2); border-bottom:1px solid var(--border); flex-shrink:0; flex-wrap:wrap;">
            <div id="excel-sheet-tabs" class="cs-excel-tabs"></div>
            <span id="excel-sheet-info" style="font-size:12px; color:var(--text-dim); font-weight:500; white-space:nowrap;">Loading sheet...</span>
          </div>
          <div id="lightbox-excel-mount" class="cs-excel-host" style="flex:1; min-height:0;">Loading Excel spreadsheet...</div>
        </div>
      `;
      void renderExcelViewer(document.getElementById('lightbox-excel-mount'), doc, true);
    } else if (isVideo) {
      if (iconEl) iconEl.innerHTML = '🎬';
      bodyEl.innerHTML =
        '<div id="lightbox-video-mount" style="width:100%; height:100%; display:flex; align-items:center; justify-content:center; color:var(--text-dim); font-size:14px;">Preparing video player...</div>';
      void mountPlayableVideo(document.getElementById('lightbox-video-mount'), doc, true);
    } else if (isAudio && fileUrl) {
      if (iconEl) iconEl.innerHTML = '🎵';
      bodyEl.innerHTML = `<div class="cs-audio-card"><div style="font-size:44px;">🎵</div><div style="font-weight:700; font-size:16px; word-break:break-word;">${escapeHtml(
        doc.fileName || doc.name
      )}</div><div style="font-size:12.5px; color:var(--text-dim);">${formatDocSize(
        doc
      )}</div><audio controls autoplay src="${fileUrl}" style="width:100%;"></audio></div>`;
    } else if (isMd || isJson || isCsv || isText) {
      if (iconEl) iconEl.innerHTML = '📝';
      bodyEl.innerHTML =
        '<div id="lightbox-rich-text-mount" style="width:100%; height:100%; display:flex; align-items:center; justify-content:center; color:var(--text-dim);">Loading preview...</div>';
      void readDocAsText(doc).then((txt) => {
        const mount = document.getElementById('lightbox-rich-text-mount');
        if (!mount) return;
        if (isMd) {
          mount.innerHTML = `<div class="cs-md-preview">${renderSafeMarkdown(txt)}</div>`;
        } else if (isCsv) {
          mount.innerHTML = renderCsvTable(txt);
        } else if (isJson) {
          let pretty = txt;
          try {
            pretty = JSON.stringify(JSON.parse(txt), null, 2);
          } catch {}
          mount.innerHTML = `<pre style="width:100%; height:100%; margin:0; padding:24px; background:var(--surface-2); color:var(--text); border-radius:8px; overflow:auto; font-family:monospace; font-size:13.5px; line-height:1.55; white-space:pre-wrap; text-align:left;">${escapeHtml(
            pretty
          )}</pre>`;
        } else {
          mount.innerHTML = `<pre style="width:100%; height:100%; margin:0; padding:24px; background:var(--surface-2); color:var(--text); border-radius:8px; overflow:auto; font-family:monospace; font-size:14px; line-height:1.6; white-space:pre-wrap; text-align:left;">${escapeHtml(
            txt
          )}</pre>`;
        }
      });
    } else if (fileUrl) {
      if (iconEl) iconEl.innerHTML = ICONS.pdf || '📁';
      bodyEl.innerHTML =
        '<div style="text-align:center; color:var(--text); padding:30px;"><div style="font-size:52px; margin-bottom:14px;">📁</div><p style="font-size:16px; margin-bottom:16px;">Attached File: <strong>' +
        escapeHtml(doc.fileName || doc.name) +
        '</strong></p><button class="btn btn-primary" onclick="downloadCurrentDoc()">⬇ Download File</button></div>';
    } else {
      if (iconEl) iconEl.innerHTML = '📄';
      bodyEl.innerHTML =
        '<div style="max-width:520px; width:90%; background:var(--surface); border-radius:var(--radius-m); padding:26px; border:1px solid var(--border); box-shadow:var(--shadow-lift); text-align:left;">' +
        '<h2 style="margin:0 0 12px 0; font-size:20px; color:var(--text);">' +
        docName +
        '</h2>' +
        '<div style="margin-bottom:8px; font-size:13.5px; color:var(--text-dim);"><strong style="color:var(--text);">Category:</strong> ' +
        getCatLabel(doc.category) +
        '</div>' +
        '<div style="margin-bottom:8px; font-size:13.5px; color:var(--text-dim);"><strong style="color:var(--text);">Expiry:</strong> ' +
        (doc.expiry || 'No expiry date set') +
        '</div>' +
        (doc.notes
          ? '<div style="margin-top:14px; padding:12px; background:var(--surface-2); border-radius:8px; font-size:13px; color:var(--text); line-height:1.5;">' +
            escapeHtml(doc.notes) +
            '</div>'
          : '') +
        '<div style="margin-top:22px; display:flex; gap:10px;"><button class="btn btn-primary" onclick="closeFullscreenPreview(); editDoc(\'' +
        doc.id +
        '\')">Edit Document</button><button class="btn btn-ghost" onclick="closeFullscreenPreview()">Close</button></div>' +
        '</div>';
    }
  }

  const lb = document.getElementById('preview-lightbox');
  if (lb) {
    lb.classList.add('show');
    lb.style.display = 'flex';
    setBodyModalLock(true);
  }
}

export function closeFullscreenPreview(): void {
  const lb = document.getElementById('preview-lightbox');
  if (lb) {
    const bodyEl = document.getElementById('lightbox-body');
    if (bodyEl) {
      const vid = bodyEl.querySelector('video');
      if (vid) {
        try {
          vid.pause();
          vid.removeAttribute('src');
          vid.load();
        } catch {}
      }
      bodyEl.innerHTML = '';
    }
    lb.classList.remove('show');
    lb.style.display = '';
    setBodyModalLock(false);
  }
}

export function viewCurrentDoc(): void {
  openFullscreenPreview();
}

/* ================= CUSTOM CONTEXT MENU & INSPECTOR TABS ================= */
export function hideContextMenu(): void {
  const menu = document.getElementById('cs-context-menu');
  if (menu) {
    menu.style.display = 'none';
    menu.innerHTML = '';
  }
}

export function positionContextMenu(menu: HTMLElement, clientX: number, clientY: number): void {
  menu.style.display = 'flex';
  const menuRect = menu.getBoundingClientRect();
  const winW = window.innerWidth;
  const winH = window.innerHeight;

  let x = clientX;
  let y = clientY;

  if (x + menuRect.width > winW - 10) x = Math.max(10, winW - menuRect.width - 10);
  if (y + menuRect.height > winH - 10) y = Math.max(10, winH - menuRect.height - 10);

  menu.style.left = x + 'px';
  menu.style.top = y + 'px';
}

export function handleDocContextMenu(e: MouseEvent, docId: string): void {
  e.preventDefault();
  e.stopPropagation();
  const doc = getActiveDoc(docId);
  if (!doc) return;
  selectDoc(docId);

  const menu = document.getElementById('cs-context-menu');
  if (!menu) return;
  const isTrash = state.category === '__trash__' || doc.status === 'trashed' || !!doc.trashedAt;

  if (isTrash) {
    menu.innerHTML = `
      <button class="cs-context-item" onclick="hideContextMenu(); restoreDoc('${doc.id}')">
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none"><path d="M2 7V2M2 2H7M2 2L8.5 8.5C10.5 10.5 13.5 10.5 15 9" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>
        Restore Document
      </button>
      <div class="cs-context-divider"></div>
      <button class="cs-context-item danger" onclick="hideContextMenu(); purgeDoc('${doc.id}')">
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none"><path d="M3 4H13M6 4V2.5C6 2.2 6.2 2 6.5 2H9.5C9.8 2 10 2.2 10 2.5V4M5 4V13.5C5 13.8 5.2 14 5.5 14H10.5C10.8 14 11 13.8 11 13.5V4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>
        Delete Permanently
      </button>
    `;
  } else {
    menu.innerHTML = `
      <button class="cs-context-item" onclick="hideContextMenu(); openFullscreenPreview('${doc.id}')">
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none"><path d="M1 8S4 3 8 3S15 8 15 8S12 13 8 13S1 8 1 8Z" stroke="currentColor" stroke-width="1.4"/><circle cx="8" cy="8" r="2.5" stroke="currentColor" stroke-width="1.4"/></svg>
        View / Preview
      </button>
      <button class="cs-context-item" onclick="hideContextMenu(); downloadDoc('${doc.id}')">
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none"><path d="M8 2V11M8 11L4.5 7.5M8 11L11.5 7.5M2 14H14" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>
        Download
      </button>
      <button class="cs-context-item" onclick="hideContextMenu(); if(typeof openShareLinkModal==='function') openShareLinkModal('${doc.id}')">
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none"><circle cx="12" cy="3.5" r="2" stroke="currentColor" stroke-width="1.3"/><circle cx="4" cy="8" r="2" stroke="currentColor" stroke-width="1.3"/><circle cx="12" cy="12.5" r="2" stroke="currentColor" stroke-width="1.3"/><path d="M5.8 7L10.2 4.5M5.8 9L10.2 11.5" stroke="currentColor" stroke-width="1.3"/></svg>
        Create Share Link
      </button>
      <button class="cs-context-item" onclick="hideContextMenu(); if(typeof openQrSendModal==='function') openQrSendModal('${doc.id}')">
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none"><rect x="2" y="2" width="4.5" height="4.5" rx="0.8" stroke="currentColor" stroke-width="1.3"/><rect x="9.5" y="2" width="4.5" height="4.5" rx="0.8" stroke="currentColor" stroke-width="1.3"/><rect x="2" y="9.5" width="4.5" height="4.5" rx="0.8" stroke="currentColor" stroke-width="1.3"/><path d="M9.5 9.5H11.5V11.5H9.5V9.5ZM12 12H14V14H12V12Z" fill="currentColor"/></svg>
        Send via QR
      </button>
      <button class="cs-context-item" onclick="hideContextMenu(); editDoc('${doc.id}')">
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none"><path d="M11 2L14 5L4.5 14.5H1.5V11.5L11 2Z" stroke="currentColor" stroke-width="1.4"/></svg>
        Edit
      </button>
      <div class="cs-context-divider"></div>
      <button class="cs-context-item" onclick="hideContextMenu(); openDetail('${doc.id}')">
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="7" stroke="currentColor" stroke-width="1.4"/><path d="M8 5V8.5M8 11.5V12" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
        Details & Info
      </button>
      <button class="cs-context-item danger" onclick="hideContextMenu(); deleteDoc('${doc.id}')">
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none"><path d="M3 4H13M6 4V2.5C6 2.2 6.2 2 6.5 2H9.5C9.8 2 10 2.2 10 2.5V4M5 4V13.5C5 13.8 5.2 14 5.5 14H10.5C10.8 14 11 13.8 11 13.5V4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>
        Move to Trash
      </button>
    `;
  }
  positionContextMenu(menu, e.clientX, e.clientY);
}

export function handleFolderContextMenu(e: MouseEvent, catId: string): void {
  e.preventDefault();
  e.stopPropagation();

  const cat = runtime.CATEGORIES.find((c) => c.id === catId) as any;
  if (!cat) return;

  const menu = document.getElementById('cs-context-menu');
  if (!menu) return;

  const isTrash = catId === '__trash__';
  const isDefault = !!cat.isDefault || ['personal', 'passport', 'insurance', 'medical', 'property', 'other'].includes(catId);

  let itemsHtml = `
    <button class="cs-context-item" onclick="hideContextMenu(); setCategory('${catId}')">
      <svg width="15" height="15" viewBox="0 0 20 20" fill="none"><path d="M2.5 5.5C2.5 4.67 3.17 4 4 4H7.5L9.5 6H16C16.83 6 17.5 6.67 17.5 7.5V14.5C17.5 15.33 16.83 16 16 16H4C3.17 16 2.5 15.33 2.5 14.5V5.5Z" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>
      Open Folder
    </button>
  `;

  if (!isTrash) {
    itemsHtml += `
      <button class="cs-context-item" onclick="hideContextMenu(); openFolderOptionsModal('${catId}')">
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none"><path d="M11 2L14 5L4.5 14.5H1.5V11.5L11 2Z" stroke="currentColor" stroke-width="1.4"/></svg>
        Edit Folder
      </button>
    `;
    if (!isDefault) {
      itemsHtml += `
        <div class="cs-context-divider"></div>
        <button class="cs-context-item danger" onclick="hideContextMenu(); deleteFolder('${catId}')">
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none"><path d="M3 4H13M6 4V2.5C6 2.2 6.2 2 6.5 2H9.5C9.8 2 10 2.2 10 2.5V4M5 4V13.5C5 13.8 5.2 14 5.5 14H10.5C10.8 14 11 13.8 11 13.5V4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>
          Delete Folder
        </button>
      `;
    }
  }

  menu.innerHTML = itemsHtml;
  positionContextMenu(menu, e.clientX, e.clientY);
}

export function switchInspectorTab(tab: string): void {
  runtime.currentInspectorTab = tab;
  const btnDetails = document.getElementById('tab-insp-details');
  const btnActivity = document.getElementById('tab-insp-activity');
  const contentDetails = document.getElementById('inspector-content');
  const contentActivity = document.getElementById('insp-activity-content');

  if (btnDetails) btnDetails.classList.toggle('active', tab === 'details');
  if (btnActivity) btnActivity.classList.toggle('active', tab === 'activity');

  if (tab === 'details') {
    if (contentDetails) contentDetails.style.display = 'block';
    if (contentActivity) contentActivity.style.display = 'none';
  } else {
    if (contentDetails) contentDetails.style.display = 'none';
    if (contentActivity) contentActivity.style.display = 'flex';
    renderInspectorActivity();
  }
}

export function renderInspectorActivity(): void {
  const list = document.getElementById('insp-activity-list');
  if (!list) return;

  const doc = getActiveDoc(runtime.currentSelectedDocId);
  if (!doc) {
    list.innerHTML =
      '<div style="font-size:12.5px; color:var(--text-dim); text-align:center; padding:24px 8px;">Select a document to view its activity audit log.</div>';
    return;
  }

  const addedTime =
    doc.addedAt || doc.createdAt
      ? new Date(String(doc.addedAt || doc.createdAt)).toLocaleString()
      : 'Initial sync';
  const updatedTime = doc.updatedAt ? new Date(doc.updatedAt).toLocaleString() : 'Recently';
  const isTrash = state.category === '__trash__' || !!doc.trashedAt;

  const activities = [
    {
      title: 'Zero-Knowledge Encrypted',
      desc: 'Client-side AES-GCM 256-bit encryption verified',
      time: addedTime,
      icon: '🔒',
    },
    {
      title: isTrash ? 'Moved to Trash' : 'File Saved in Vault',
      desc: isTrash
        ? 'Document marked for deletion'
        : 'Document stored securely in local vault and KV sync',
      time: updatedTime,
      icon: isTrash ? '🗑️' : '📁',
    },
  ];

  if (doc.starred) {
    activities.unshift({
      title: 'Starred Document',
      desc: 'Added to quick access favorites',
      time: 'Active',
      icon: '★',
    });
  }

  list.innerHTML = activities
    .map(
      (act) => `
    <div style="display:flex; gap:10px; padding:10px 12px; background:var(--surface-2); border:1px solid var(--border); border-radius:var(--radius-s);">
      <div style="font-size:16px; line-height:1; padding-top:2px;">${act.icon}</div>
      <div style="flex:1; min-width:0;">
        <div style="font-size:12.5px; font-weight:600; color:var(--text); margin-bottom:2px;">${act.title}</div>
        <div style="font-size:11.5px; color:var(--text-dim); line-height:1.4; margin-bottom:4px;">${act.desc}</div>
        <div style="font-size:10.5px; color:var(--text-faint);">${act.time}</div>
      </div>
    </div>
  `
    )
    .join('');
}

export function handleDroppedFile(file: File): void {
  if (!file) return;
  loadFileIntoForm(file, true, null, showFilePreview);
}

export function handleDocDragStart(ev: DragEvent, docId: string): void {
  const tgt = ev.target as HTMLElement | null;
  if (tgt && tgt.closest('button, input, a, select, textarea')) {
    ev.preventDefault();
    return;
  }
  if (!ev.dataTransfer) return;
  const ids =
    state.selectedIds && state.selectedIds.has(docId) && state.selectedIds.size > 1
      ? Array.from(state.selectedIds)
      : [docId];
  ev.dataTransfer.setData('application/x-safira-doc-ids', JSON.stringify(ids));
  ev.dataTransfer.setData('text/plain', docId);
  ev.dataTransfer.effectAllowed = 'move';
}

export async function handleFolderDrop(ev: DragEvent, targetCatId: string): Promise<void> {
  ev.preventDefault();
  ev.stopPropagation();
  const el = ev.currentTarget as HTMLElement | null;
  if (el) el.classList.remove('cs-drop-target');
  if (!ev.dataTransfer) return;
  const raw = ev.dataTransfer.getData('application/x-safira-doc-ids');
  let ids: string[] = [];
  if (raw) {
    try {
      ids = JSON.parse(raw);
    } catch {}
  }
  if (!Array.isArray(ids) || ids.length === 0) return;

  if (targetCatId === '__trash__') {
    if (!confirm(`Move ${ids.length} file${ids.length === 1 ? '' : 's'} to Trash?`)) return;
    for (const id of ids) {
      await deleteDoc(id);
    }
    return;
  }

  const userK = getActiveUserKey();
  if (!userK) return;
  let moved = 0;
  for (const id of ids) {
    const doc = state.docs.find((d) => d.id === id);
    if (!doc || doc.category === targetCatId) continue;
    doc.category = targetCatId;
    doc.updatedAt = new Date().toISOString();
    await dbPutDoc(doc);
    moved++;
  }
  if (moved > 0) {
    saveDocsMetaCache(userK, state.docs);
    render();
    showToast(`Moved ${moved} file${moved === 1 ? '' : 's'} to ${getCatLabel(targetCatId)}`);
    const cfg = getCloudConfig();
    if (isCloudConfigured(cfg) && cfg.autosync !== false) void syncVaultToCloud(true);
  }
}

export function attachVaultUIListeners(): void {
  const kbdPill = document.getElementById('search-kbd-pill');
  if (kbdPill) {
    const isMac = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '');
    kbdPill.textContent = isMac ? '⌘K' : 'Ctrl K';
  }
  const trashNav = document.getElementById('nav-trash');
  if (trashNav) {
    trashNav.addEventListener('dragover', (e) => {
      e.preventDefault();
      trashNav.classList.add('cs-drop-target');
    });
    trashNav.addEventListener('dragleave', () => trashNav.classList.remove('cs-drop-target'));
    trashNav.addEventListener('drop', (e) => void handleFolderDrop(e as DragEvent, '__trash__'));
  }
  const fCat = document.getElementById('f-category') as HTMLSelectElement | null;
  if (fCat) {
    fCat.addEventListener('change', function () {
      if (this.value === '__create_new__') {
        openCreateFolderModal(true);
        this.value =
          state.category !== '__all__' && state.category !== '__starred__' && state.category !== '__trash__'
            ? state.category
            : runtime.CATEGORIES[0]
              ? runtime.CATEGORIES[0].id
              : 'personal';
      }
    });
  }

  const topBtn = document.getElementById('top-cloud-btn');
  if (topBtn) {
    topBtn.addEventListener('click', openCloudModal);
    topBtn.style.cursor = 'pointer';
  }
  const sideItem = document.getElementById('sidebar-cloud-item');
  if (sideItem) {
    sideItem.addEventListener('click', openCloudModal);
    sideItem.setAttribute('role', 'button');
    sideItem.setAttribute('tabindex', '0');
    sideItem.style.cursor = 'pointer';
    sideItem.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        openCloudModal(ev);
      }
    });
  }
  document.querySelectorAll('.recover-trigger-btn').forEach((btn) => {
    btn.addEventListener('click', openGateRecoverModal);
    (btn as HTMLElement).style.cursor = 'pointer';
  });

  const dropzone = document.getElementById('cs-main-dropzone');
  if (dropzone) {
    ['dragenter', 'dragover'].forEach((n) => {
      dropzone.addEventListener(n, (e) => {
        e.preventDefault();
        dropzone.classList.add('dragover');
      });
    });
    ['dragleave', 'drop'].forEach((n) => {
      dropzone.addEventListener(n, (e) => {
        e.preventDefault();
        dropzone.classList.remove('dragover');
      });
    });
    dropzone.addEventListener('drop', async (e) => {
      e.preventDefault();
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
        if (e.dataTransfer.files.length > 1) {
          await batchImportFiles(e.dataTransfer.files);
        } else {
          const singleFile = e.dataTransfer.files[0];
          const fp = await computeFileFingerprint(singleFile);
          const dup = findDuplicateDoc(singleFile, fp);
          if (dup && !confirm(`"${singleFile.name}" matches existing "${dup.name}". Upload anyway?`)) return;
          openAddModal();
          loadFileIntoForm(singleFile, true, fp, showFilePreview);
        }
      }
    });
  }

  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      const search = document.getElementById('search-input') as HTMLInputElement | null;
      if (search) {
        search.removeAttribute('readonly');
        search.focus();
        search.select();
      }
    }
    if (e.key === 'Escape') {
      hideContextMenu();
      closeProfileModal();
      closeDocModal();
      closeDetailModal();
      closeCloudModal();
      closeGateRecoverModal();
      closeFolderModal();
      closeFullscreenPreview();
    }
  });

  document.addEventListener('click', (e) => {
    const target = e.target as HTMLElement | null;
    if (target && target.classList && target.classList.contains('overlay')) {
      if (target.id === 'profile-overlay') closeProfileModal();
      else if (target.id === 'doc-overlay') closeDocModal();
      else if (target.id === 'detail-overlay') closeDetailModal();
      else if (target.id === 'cloud-overlay') closeCloudModal();
      else if (target.id === 'gate-recover-overlay') closeGateRecoverModal();
      else if (target.id === 'folder-overlay') closeFolderModal();
      else if (target.id === 'preview-lightbox') closeFullscreenPreview();
    }
    const menu = document.getElementById('cs-context-menu');
    if (menu && menu.style.display !== 'none' && target && !menu.contains(target)) {
      hideContextMenu();
    }
  });

  document.addEventListener('contextmenu', (e) => {
    const target = e.target as HTMLElement | null;
    if (!target || !target.closest('[data-context-target]')) {
      hideContextMenu();
    }
  });

  window.addEventListener('resize', hideContextMenu);
  window.addEventListener('scroll', hideContextMenu, true);
}

// Register UI hooks so state.ts / storage.ts / previews.ts trigger live updates cleanly
uiHooks.render = render;
uiHooks.renderAll = render;
uiHooks.refreshCategories = refreshCategories;
uiHooks.buildCategoryNav = buildCategoryNav;
uiHooks.populateCategorySelect = populateCategorySelect;
uiHooks.renderQuickFolders = renderQuickFolders;
uiHooks.updateInspector = updateInspector;
uiHooks.updateStorageWidget = updateStorageWidget;
uiHooks.refreshOpenDetail = openDetail;

export { dismissExpiryBanner, viewExpiringDocs };
