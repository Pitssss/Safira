import type { VaultDoc } from '../types/vault';
import { getActiveUserKey, runtime } from './state';

const localAesKeyCache = new Map<string, CryptoKey>();

export async function sha256(text: string): Promise<string> {
  const buf = new TextEncoder().encode(text);
  const hash = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function bufferToBase64(buf: ArrayBuffer | Uint8Array): Promise<string> {
  return new Promise((resolve, reject) => {
    const blob = new Blob([buf as BlobPart], { type: 'application/octet-stream' });
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      const b64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
      resolve(b64);
    };
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

export async function base64ToBuffer(b64: string): Promise<Uint8Array> {
  try {
    const clean = b64.replace(/\s+/g, '');
    const bin = atob(clean);
    const len = bin.length;
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  } catch {
    const res = await fetch('data:application/octet-stream;base64,' + b64);
    const ab = await res.arrayBuffer();
    return new Uint8Array(ab);
  }
}

export async function deriveVaultKey(secret: string, salt: Uint8Array): Promise<CryptoKey> {
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'PBKDF2' },
    false,
    ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: salt as BufferSource,
      iterations: 100000,
      hash: 'SHA-256',
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function encryptVaultPayload(payloadObj: unknown, secret: string) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveVaultKey(secret, salt);
  const jsonStr = JSON.stringify(payloadObj);
  const enc = new TextEncoder().encode(jsonStr);
  const cipherBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc);
  return {
    version: 2,
    magic: 'KEEPSAFE_ENCRYPTED_VAULT',
    salt: await bufferToBase64(salt),
    iv: await bufferToBase64(iv),
    ciphertext: await bufferToBase64(cipherBuf),
    updatedAt: new Date().toISOString(),
  };
}

export async function decryptVaultPayload(
  encryptedObj: { ciphertext?: string; salt?: string; iv?: string },
  secret: string
) {
  if (!encryptedObj || !encryptedObj.ciphertext || !encryptedObj.salt || !encryptedObj.iv) {
    throw new Error('Invalid encrypted vault data format');
  }
  const salt = await base64ToBuffer(encryptedObj.salt);
  const iv = await base64ToBuffer(encryptedObj.iv);
  const cipherBytes = await base64ToBuffer(encryptedObj.ciphertext);
  const key = await deriveVaultKey(secret, salt);
  const decryptedBuf = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: iv as BufferSource },
    key,
    cipherBytes as BufferSource
  );
  const jsonStr = new TextDecoder().decode(decryptedBuf);
  return JSON.parse(jsonStr);
}

export async function computeVaultAuthToken(userKeyStr: string, passHash: string): Promise<string> {
  if (!userKeyStr || !passHash) return '';
  return sha256('safira-auth-v1:' + String(userKeyStr) + ':' + String(passHash));
}

export async function getLocalEncryptionKey(
  userKeyStr: string,
  passHash: string
): Promise<CryptoKey | null> {
  if (!passHash) return null;
  const cleanUser = String(userKeyStr || '').replace(/^__trash__/, '') || 'default';
  const cacheId = cleanUser + ':' + passHash;
  if (localAesKeyCache.has(cacheId)) return localAesKeyCache.get(cacheId)!;
  const enc = new TextEncoder();
  const km = await crypto.subtle.importKey('raw', enc.encode(passHash), 'PBKDF2', false, [
    'deriveKey',
  ]);
  const aesKey = await crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: enc.encode('safira-local-v1:' + cleanUser),
      iterations: 60000,
      hash: 'SHA-256',
    },
    km,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
  localAesKeyCache.set(cacheId, aesKey);
  return aesKey;
}

export async function encryptDocForLocalDB(
  doc: VaultDoc,
  explicitPassHash?: string
): Promise<VaultDoc> {
  if (!doc || typeof doc !== 'object') return doc;
  const passHash = explicitPassHash || (runtime.currentUser && runtime.currentUser.passHash);
  const uKey = doc.userKey || getActiveUserKey();
  if (!passHash || !uKey || !window.crypto || !crypto.subtle) return doc;
  if (doc.fileBlob instanceof Blob) return doc; // Keep native binary Blobs unencoded for zero-copy streaming
  if (doc._encPayload && !doc.fileDataUrl && !doc.dataUrl) {
    return doc; // Never overwrite an intact encrypted payload with null if decryption previously failed
  }

  try {
    const aesKey = await getLocalEncryptionKey(uKey, passHash);
    if (!aesKey) return doc;
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const secretObj = {
      fileDataUrl: doc.fileDataUrl || doc.dataUrl || null,
      notes: doc.notes || '',
    };
    const encoded = new TextEncoder().encode(JSON.stringify(secretObj));
    const cipherBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, encoded);
    const clone: VaultDoc = { ...doc };
    delete clone.fileDataUrl;
    delete clone.dataUrl;
    clone.notes = '';
    clone._encPayload = {
      v: 1,
      iv: await bufferToBase64(iv),
      ct: await bufferToBase64(cipherBuf),
    };
    return clone;
  } catch (err) {
    console.warn('Local doc encryption fallback:', err);
    return doc;
  }
}

export async function decryptDocFromLocalDB(
  rec: VaultDoc,
  userK?: string,
  explicitPassHash?: string,
  prederivedKey?: CryptoKey | null
): Promise<VaultDoc> {
  if (!rec || !rec._encPayload) return rec;
  const passHash = explicitPassHash || (runtime.currentUser && runtime.currentUser.passHash);
  const uKey = userK || rec.userKey || getActiveUserKey();
  if (!prederivedKey && (!passHash || !uKey)) return rec;
  try {
    const aesKey = prederivedKey || (await getLocalEncryptionKey(uKey!, passHash!));
    if (!aesKey) return rec;
    const iv = await base64ToBuffer(rec._encPayload.iv);
    const ct = await base64ToBuffer(rec._encPayload.ct);
    const plainBuf = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: iv as BufferSource },
      aesKey,
      ct as BufferSource
    );
    const parsed = JSON.parse(new TextDecoder().decode(plainBuf));
    const out: VaultDoc = { ...rec };
    delete out._encPayload;
    out.fileDataUrl = parsed.fileDataUrl || null;
    out.notes = parsed.notes || '';
    return out;
  } catch {
    console.warn('Could not decrypt local record:', rec.id);
    return rec;
  }
}

export async function computeFileFingerprint(file: File | null): Promise<string | null> {
  if (!file) return null;
  if (file.size <= 25 * 1024 * 1024 && window.crypto && crypto.subtle) {
    try {
      const buf = await file.arrayBuffer();
      const digest = await crypto.subtle.digest('SHA-256', buf);
      return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
    } catch {}
  }
  return `${file.name}|${file.size}|${file.lastModified || 0}`;
}

const SFV3_MAGIC = [0x53, 0x46, 0x56, 0x33]; // 'SFV3'

export async function encryptBinaryForCloud(
  plainBytes: Uint8Array,
  secret: string
): Promise<Uint8Array> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveVaultKey(secret, salt);
  const cipherBuf = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    plainBytes as BufferSource
  );
  const ct = new Uint8Array(cipherBuf);
  const out = new Uint8Array(4 + 16 + 12 + ct.byteLength);
  out.set(SFV3_MAGIC, 0);
  out.set(salt, 4);
  out.set(iv, 20);
  out.set(ct, 32);
  return out;
}

export async function decryptBinaryFromCloud(
  packed: ArrayBuffer | Uint8Array,
  secret: string
): Promise<Uint8Array> {
  const bytes = packed instanceof Uint8Array ? packed : new Uint8Array(packed);
  if (
    bytes.byteLength < 33 ||
    bytes[0] !== SFV3_MAGIC[0] ||
    bytes[1] !== SFV3_MAGIC[1] ||
    bytes[2] !== SFV3_MAGIC[2] ||
    bytes[3] !== SFV3_MAGIC[3]
  ) {
    throw new Error('Invalid encrypted binary payload header');
  }
  const salt = bytes.slice(4, 20);
  const iv = bytes.slice(20, 32);
  const ct = bytes.slice(32);
  const key = await deriveVaultKey(secret, salt);
  const plainBuf = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: iv as BufferSource },
    key,
    ct as BufferSource
  );
  return new Uint8Array(plainBuf);
}
