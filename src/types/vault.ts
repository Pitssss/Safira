export type CategoryId =
  | 'personal'
  | 'passport'
  | 'insurance'
  | 'medical'
  | 'property'
  | 'other'
  | string;

export interface VaultFolder {
  id: string;
  label: string;
  icon?: string;
  color?: string;
  isDefault?: boolean;
}

export interface VaultDeviceSession {
  id: string;
  label: string;
  os: string;
  browser: string;
  lastActiveAt: string;
  createdAt: string;
}

export interface VaultDocVersion {
  id: string;
  savedAt: string;
  fileName?: string;
  fileType?: string;
  fileSize?: number;
  fileDataUrl?: string | null;
  kvFileId?: string;
  kvChunkCount?: number;
  kvStored?: boolean;
  fileHash?: string;
}

export interface VaultUser {
  name: string;
  email?: string;
  bio?: string;
  avatar?: string | null;
  avatarColor?: string;
  passHash: string;
  passkeyId?: string;
  folders?: VaultFolder[];
  devices?: VaultDeviceSession[];
  revokedDeviceIds?: string[];
  _key?: string;
  [key: string]: unknown;
}

export interface EncryptedLocalPayload {
  v: number;
  iv: string;
  ct: string;
}

export interface VaultDoc {
  id: string;
  userKey?: string;
  name: string;
  title?: string;
  category: CategoryId;
  docNumber?: string;
  holder?: string;
  issued?: string;
  expiry?: string;
  notes?: string;
  tags?: string[];
  starred?: boolean;
  fileName?: string;
  fileType?: string;
  fileSize?: number;
  fileDataUrl?: string | null;
  dataUrl?: string | null;
  fileBlob?: Blob | null;
  fileHash?: string;
  r2Stored?: boolean;
  r2Size?: number;
  kvFileId?: string;
  kvStored?: boolean;
  kvChunkCount?: number;
  kvSyncedHash?: string;
  localOnly?: boolean;
  versions?: VaultDocVersion[];
  _encPayload?: EncryptedLocalPayload;
  addedAt: string;
  editedAt?: string;
  updatedAt?: string;
  deletedAt?: string;
  [key: string]: unknown;
}

export interface VaultState {
  category: string;
  status: string;
  search: string;
  docs: VaultDoc[];
  trash: VaultDoc[];
  deletedIds: string[];
  selectedIds: Set<string>;
  fileTypeFilter: string;
  sortBy: string;
  editingId?: string | null;
  detailId?: string | null;
  fileData?: Record<string, any> | null;
}

export interface CloudConfig {
  provider: 'cloudflare' | 'supabase' | string;
  cfUrl?: string;
  url?: string;
  workerUrl?: string;
  syncSecret?: string;
  supabaseUrl?: string;
  supabaseKey?: string;
  supabaseBucket?: string;
  autosync?: boolean;
  syncOnOpen?: boolean;
  [key: string]: unknown;
}

export interface EncryptedCloudEnvelope {
  v: number;
  alg: string;
  kdf?: string;
  salt: string;
  iv: string;
  ct: string;
}

export interface CloudSyncPayload {
  v: number;
  user: {
    name?: string;
    email?: string;
    bio?: string;
    avatar?: string | null;
    avatarColor?: string;
    folders?: VaultFolder[];
  };
  docs: VaultDoc[];
  trash: VaultDoc[];
  deletedIds: string[];
  exportedAt: string;
}

export interface FolderColorOption {
  name: string;
  hex: string;
}

export interface ZipEntry {
  name: string;
  bytes: Uint8Array;
}

export interface FileTypeMeta {
  kind: string;
  label: string;
  cls: string;
  color?: string;
}

declare global {
  interface Window {
    pdfjsLib?: {
      GlobalWorkerOptions?: { workerSrc: string };
      getDocument: (src: unknown) => { promise: Promise<any> };
    };
    QRCode?: new (el: HTMLElement, opts: Record<string, unknown>) => unknown;
    [key: string]: unknown;
  }
}
