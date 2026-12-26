import type { FolderColorOption, VaultFolder } from '../types/vault';

export const LS_USERS = 'keepsafe_users_v2';
export const LS_THEME = 'keepsafe_theme_v1';
export const LS_SESSION = 'keepsafe_session_v2';
export const LS_REMEMBER = 'keepsafe_remember_v1';
export const LS_CLOUD_CONFIG = 'keepsafe_cloud_config_v2';
export const LS_LAST_SYNC = 'keepsafe_last_sync_v2';
export const LS_AUTOLOCK_MIN = 'safira_autolock_min_v1';
export const LS_PASSKEY_CREDS = 'safira_passkey_v1';
export const LS_DEVICE_ID = 'safira_device_id_v1';
export const DEFAULT_CF_WORKER = 'https://safira.gbrielsales11.workers.dev';
export const DB_NAME = 'KeepsafeVaultDB_v1';
export const DB_VERSION = 1;
export const DB_STORE = 'documents';
export const INLINE_DATAURL_MAX_BYTES = 12 * 1024 * 1024;
export const KV_CHUNK_BYTES = 12 * 1024 * 1024;
export const MAX_KV_FILE_BYTES = 100 * 1024 * 1024;
export const VAULT_CLOUD_KV_QUOTA_BYTES = 1024 * 1024 * 1024;

export const ICONS: Record<string, string> = {
  all: '<svg viewBox="0 0 16 16" fill="none"><path d="M2 4.5C2 3.67 2.67 3 3.5 3H6.5L8 4.5H12.5C13.33 4.5 14 5.17 14 6V11.5C14 12.33 13.33 13 12.5 13H3.5C2.67 13 2 12.33 2 11.5V4.5Z" stroke="currentColor" stroke-width="1.3"/></svg>',
  passport: '<svg viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="6" stroke="currentColor" stroke-width="1.2"/><path d="M8 2C9.5 3.8 9.5 12.2 8 14M8 2C6.5 3.8 6.5 12.2 8 14M2.3 6H13.7M2.3 10H13.7" stroke="currentColor" stroke-width="1"/></svg>',
  license: '<svg viewBox="0 0 16 16" fill="none"><rect x="1.5" y="3.5" width="13" height="9" rx="1.4" stroke="currentColor" stroke-width="1.2"/><circle cx="5" cy="8" r="1.4" stroke="currentColor" stroke-width="1"/><path d="M9 6.5H12.5M9 8H12.5M9 9.5H11" stroke="currentColor" stroke-width="1" stroke-linecap="round"/></svg>',
  birth: '<svg viewBox="0 0 16 16" fill="none"><path d="M3 2H10L13 5V14H3V2Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/><path d="M10 2V5H13" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/><path d="M5.5 8.5H10.5M5.5 10.5H10.5" stroke="currentColor" stroke-width="1" stroke-linecap="round"/></svg>',
  insurance: '<svg viewBox="0 0 16 16" fill="none"><path d="M8 1.5L13.5 3.5V7.5C13.5 11 11 13.5 8 14.5C5 13.5 2.5 11 2.5 7.5V3.5L8 1.5Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>',
  medical: '<svg viewBox="0 0 16 16" fill="none"><rect x="2" y="2" width="12" height="12" rx="2" stroke="currentColor" stroke-width="1.2"/><path d="M8 5V11M5 8H11" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>',
  property: '<svg viewBox="0 0 16 16" fill="none"><path d="M2 7.5L8 2L14 7.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/><path d="M3.5 6.5V13.5H12.5V6.5" stroke="currentColor" stroke-width="1.2"/><rect x="6.7" y="9" width="2.6" height="4.5" stroke="currentColor" stroke-width="1"/></svg>',
  other: '<svg viewBox="0 0 16 16" fill="none"><path d="M3 2H9L13 6V14H3V2Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/><path d="M9 2V6H13" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>',
  pdf: '<svg viewBox="0 0 16 16" fill="none"><path d="M3 2H9L13 6V14H3V2Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/><path d="M9 2V6H13" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>',
  img: '<svg viewBox="0 0 16 16" fill="none"><rect x="2" y="2.5" width="12" height="11" rx="1.4" stroke="currentColor" stroke-width="1.2"/><circle cx="6" cy="6.5" r="1.3" stroke="currentColor" stroke-width="1"/><path d="M3 12L6.5 8.5L9 11L11.5 8L13.5 10.5" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round"/></svg>',
  theme: '<svg viewBox="0 0 16 16" fill="none"><path d="M8 1.5V3M8 13V14.5M14.5 8H13M3 8H1.5M12.5 3.5L11.4 4.6M4.6 11.4L3.5 12.5M12.5 12.5L11.4 11.4M4.6 4.6L3.5 3.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/><circle cx="8" cy="8" r="3" stroke="currentColor" stroke-width="1.2"/></svg>',
  lock: '<svg viewBox="0 0 16 16" fill="none"><rect x="3" y="7" width="10" height="7" rx="1.4" stroke="currentColor" stroke-width="1.2"/><path d="M5 7V5C5 3.3 6.3 2 8 2C9.7 2 11 3.3 11 5V7" stroke="currentColor" stroke-width="1.2"/></svg>',
  close: '<svg width="14" height="14" viewBox="0 0 14 14" fill="none"><path d="M2 2L12 12M12 2L2 12" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>',
  logout: '<svg viewBox="0 0 16 16" fill="none"><path d="M6 2H3.5C2.67 2 2 2.67 2 3.5V12.5C2 13.33 2.67 14 3.5 14H6" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/><path d="M11 11L14 8L11 5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/><path d="M6 8H14" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>',
};

export const DEFAULT_CATEGORIES: VaultFolder[] = [
  { id: 'personal', label: 'Personal Files', icon: ICONS.all, color: '#3B82F6', isDefault: true },
  { id: 'passport', label: 'Passports & IDs', icon: ICONS.passport, color: '#8B5CF6', isDefault: true },
  { id: 'insurance', label: 'Insurance & Bills', icon: ICONS.insurance, color: '#10B981', isDefault: true },
  { id: 'medical', label: 'Medical Records', icon: ICONS.medical, color: '#EF4444', isDefault: true },
  { id: 'property', label: 'Property & Legal', icon: ICONS.property, color: '#F59E0B', isDefault: true },
  { id: 'other', label: 'Uncategorized', icon: ICONS.other, color: '#6B7280', isDefault: true },
];

export const FOLDER_COLORS: FolderColorOption[] = [
  { name: 'Blue', hex: '#3B82F6' },
  { name: 'Violet', hex: '#8B5CF6' },
  { name: 'Emerald', hex: '#10B981' },
  { name: 'Amber', hex: '#F59E0B' },
  { name: 'Crimson', hex: '#EF4444' },
  { name: 'Rose', hex: '#EC4899' },
  { name: 'Cyan', hex: '#06B6D4' },
  { name: 'Slate', hex: '#64748B' },
];

export function escapeHtml(s: unknown): string {
  return (s ?? '')
    .toString()
    .replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m] || m));
}

export function formatStorageBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  return (bytes / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
}

export function formatDate(iso?: string): string {
  if (!iso) return '—';
  const [y, m, d] = iso.split('-');
  if (!y || !m || !d) return iso;
  return `${d}/${m}/${y}`;
}
