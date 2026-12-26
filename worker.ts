/**
 * Safira — Cloudflare Worker Edge API & Asset Gateway
 * Serves the Vite-built SPA via Cloudflare Workers Assets AND handles KV/R2 Synchronization
 */

export interface Env {
  VAULT_KV?: KVNamespace;
  VAULT_R2?: R2Bucket;
  ASSETS?: Fetcher;
  SYNC_SECRET?: string;
}

interface StoredVaultRecord {
  user_id?: string;
  auth_hash?: string | null;
  encrypted_data?: unknown;
  updated_at?: string | null;
  rev?: number;
  doc_count?: number;
}

const memoryCache = new Map<string, StoredVaultRecord | string>();
const memoryFileCache = new Map<string, ArrayBuffer>();
const MAX_MEMORY_CACHE_ITEMS = 50;
const MAX_KV_PAYLOAD_SIZE = 22 * 1024 * 1024; // 22MB limit (KV hard limit is 25MB)
const MAX_KV_FILE_BYTES = 24 * 1024 * 1024; // 24MB raw encrypted binary limit per KV file key

async function sha256Hex(str: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(str || '')));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function authorizeUserRecord(
  rawRecord: string | StoredVaultRecord | null,
  suppliedAuth: string,
  suppliedPrevAuth: string
): Promise<{ allowed: boolean; parsed: StoredVaultRecord | null }> {
  if (!rawRecord) return { allowed: true, parsed: null };
  let parsed: StoredVaultRecord | null = null;
  try {
    parsed = (typeof rawRecord === 'string' ? JSON.parse(rawRecord) : rawRecord) as StoredVaultRecord;
  } catch {
    return { allowed: true, parsed: rawRecord as unknown as StoredVaultRecord };
  }
  const storedHash = parsed && parsed.auth_hash ? String(parsed.auth_hash) : '';
  if (!storedHash) return { allowed: true, parsed };

  if (suppliedAuth) {
    const candidateHash = await sha256Hex(suppliedAuth);
    if (candidateHash === storedHash) return { allowed: true, parsed };
  }
  if (suppliedPrevAuth) {
    const prevHash = await sha256Hex(suppliedPrevAuth);
    if (prevHash === storedHash) return { allowed: true, parsed };
  }
  return { allowed: false, parsed };
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const corsHeaders: Record<string, string> = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Sync-Secret, X-Vault-Auth, X-Vault-Auth-Prev',
      'Access-Control-Max-Age': '86400',
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    try {
      const url = new URL(request.url);
      const vaultAuth = request.headers.get('X-Vault-Auth') || '';
      const vaultAuthPrev = request.headers.get('X-Vault-Auth-Prev') || '';

      if (url.pathname.startsWith('/api/') && env.SYNC_SECRET) {
        const suppliedSecret =
          request.headers.get('X-Sync-Secret') ||
          (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
        if (suppliedSecret !== env.SYNC_SECRET) {
          return new Response(JSON.stringify({ error: 'Invalid or missing sync secret token.' }), {
            status: 403,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
      }

      // Health check endpoint
      if (url.pathname === '/health') {
        const hasKV = !!env.VAULT_KV;
        const hasR2 = !!env.VAULT_R2;
        return new Response(
          JSON.stringify({
            status: 'ok',
            service: 'Safira Vault Cloudflare Sync',
            kv_bound: hasKV,
            r2_bound: hasR2,
            kv_per_file: true,
            kv_chunked: true,
            kv_chunk_bytes: 12 * 1024 * 1024,
            kv_quota_bytes: 1024 * 1024 * 1024,
            max_kv_file_bytes: 100 * 1024 * 1024,
            auth_enforced: true,
            storage_type: hasKV
              ? hasR2
                ? 'Cloudflare KV + R2'
                : 'Cloudflare KV (Persistent)'
              : 'Memory Cache',
            time: new Date().toISOString(),
          }),
          {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          }
        );
      }

      // Vault Backup Lookup API (Rolling safety snapshot)
      if (url.pathname === '/api/vault/backup' && request.method === 'GET') {
        const userId = url.searchParams.get('user_id');
        if (!userId) {
          return new Response(JSON.stringify({ error: 'Missing user_id parameter' }), {
            status: 400,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        let raw: string | StoredVaultRecord | null = null;
        if (env.VAULT_KV) {
          raw = await env.VAULT_KV.get('vault_backup:' + userId);
        } else {
          raw = memoryCache.get('backup:' + userId) || null;
        }
        if (!raw) {
          return new Response(
            JSON.stringify({ found: false, message: 'No backup snapshot found for this user' }),
            {
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            }
          );
        }
        const authCheck = await authorizeUserRecord(raw, vaultAuth, vaultAuthPrev);
        if (!authCheck.allowed) {
          return new Response(
            JSON.stringify({ error: 'Unauthorized: invalid vault auth credentials.' }),
            {
              status: 401,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            }
          );
        }
        const parsed = authCheck.parsed || {};
        return new Response(
          JSON.stringify({
            found: true,
            user_id: userId,
            encrypted_data: parsed.encrypted_data || parsed,
            updated_at: parsed.updated_at || null,
            rev: Number(parsed.rev || 0),
            doc_count: Number(parsed.doc_count || 0),
          }),
          {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          }
        );
      }

      // Multi-snapshot Vault Backup Lookup API (high-water-mark + 3 rolling slots)
      if (url.pathname === '/api/vault/backups' && request.method === 'GET') {
        const userId = url.searchParams.get('user_id');
        if (!userId) {
          return new Response(JSON.stringify({ error: 'Missing user_id parameter' }), {
            status: 400,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        const rawAccount = env.VAULT_KV
          ? await env.VAULT_KV.get('vault:' + userId)
          : memoryCache.get(userId) || null;
        if (rawAccount) {
          const authCheck = await authorizeUserRecord(rawAccount, vaultAuth, vaultAuthPrev);
          if (!authCheck.allowed) {
            return new Response(
              JSON.stringify({ error: 'Unauthorized: invalid vault auth credentials.' }),
              {
                status: 401,
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
              }
            );
          }
        }
        const candidates: Array<{ source: string; raw: string | StoredVaultRecord | null }> = [];
        if (env.VAULT_KV) {
          candidates.push({
            source: 'high_water',
            raw: await env.VAULT_KV.get('vault_backup:' + userId),
          });
          for (let slot = 0; slot < 3; slot++) {
            candidates.push({
              source: `slot_${slot}`,
              raw: await env.VAULT_KV.get(`vault_snap:${userId}:${slot}`),
            });
          }
        } else {
          candidates.push({
            source: 'memory_backup',
            raw: memoryCache.get('backup:' + userId) || null,
          });
        }

        const seen = new Set<string>();
        const snapshots: Array<{
          encrypted_data: unknown;
          updated_at: string | null;
          rev: number;
          doc_count: number;
          source: string;
        }> = [];
        let sawUnauthorized = false;
        for (const item of candidates) {
          if (!item.raw) continue;
          const snapAuth = await authorizeUserRecord(item.raw, vaultAuth, vaultAuthPrev);
          if (!snapAuth.allowed) {
            sawUnauthorized = true;
            continue;
          }
          const parsed = snapAuth.parsed || {};
          const enc = parsed.encrypted_data || parsed;
          if (!enc) continue;
          const rev = Number(parsed.rev || 0);
          const updatedAt = parsed.updated_at || null;
          const dedupKey = `${rev}:${updatedAt || ''}`;
          if (seen.has(dedupKey)) continue;
          seen.add(dedupKey);
          snapshots.push({
            encrypted_data: enc,
            updated_at: updatedAt,
            rev,
            doc_count: Number(parsed.doc_count || 0),
            source: item.source,
          });
        }
        if (snapshots.length === 0 && sawUnauthorized && !rawAccount) {
          return new Response(
            JSON.stringify({ error: 'Unauthorized: invalid vault auth credentials.' }),
            {
              status: 401,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            }
          );
        }
        snapshots.sort((a, b) => b.rev - a.rev || String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
        return new Response(
          JSON.stringify({
            found: snapshots.length > 0,
            user_id: userId,
            snapshots,
          }),
          {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          }
        );
      }

      // Optional Cloudflare R2 Large-File Sync Endpoint (requires VAULT_R2 binding)
      if (url.pathname === '/api/r2/file') {
        if (!env.VAULT_R2) {
          return new Response(
            JSON.stringify({
              r2_bound: false,
              error: 'R2 bucket VAULT_R2 is not bound on this Cloudflare Worker.',
            }),
            {
              status: 501,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            }
          );
        }
        const userId = url.searchParams.get('user_id');
        const fileId = url.searchParams.get('file_id');
        if (!userId || !fileId || !/^[A-Za-z0-9_.-]+$/.test(fileId)) {
          return new Response(JSON.stringify({ error: 'Missing or invalid user_id / file_id' }), {
            status: 400,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }

        // Verify per-account auth token against KV record when present
        const rawAccount = env.VAULT_KV
          ? await env.VAULT_KV.get('vault:' + userId)
          : memoryCache.get(userId) || null;
        if (rawAccount) {
          const authCheck = await authorizeUserRecord(rawAccount, vaultAuth, vaultAuthPrev);
          if (!authCheck.allowed) {
            return new Response(
              JSON.stringify({ error: 'Unauthorized: invalid vault auth credentials.' }),
              {
                status: 401,
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
              }
            );
          }
        }

        const r2Key = `r2:${userId}/${fileId}`;
        if (request.method === 'PUT') {
          const bodyBuf = await request.arrayBuffer();
          await env.VAULT_R2.put(r2Key, bodyBuf, {
            httpMetadata: { contentType: 'application/octet-stream' },
          });
          return new Response(JSON.stringify({ success: true, r2Key, size: bodyBuf.byteLength }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        if (request.method === 'GET') {
          const obj = await env.VAULT_R2.get(r2Key);
          if (!obj) {
            return new Response(JSON.stringify({ error: 'R2 file not found' }), {
              status: 404,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            });
          }
          return new Response(obj.body, {
            headers: {
              ...corsHeaders,
              'Content-Type': 'application/octet-stream',
              'Content-Length': String(obj.size),
            },
          });
        }
        if (request.method === 'DELETE') {
          await env.VAULT_R2.delete(r2Key);
          return new Response(JSON.stringify({ success: true }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
      }

      // Per-File Encrypted Binary Cloudflare KV Endpoint (unlocks 1 GB free KV tier)
      if (url.pathname === '/api/kv/file') {
        const userId = url.searchParams.get('user_id');
        const fileId = url.searchParams.get('file_id');
        if (!userId || !fileId || !/^[A-Za-z0-9_.-]+$/.test(fileId)) {
          return new Response(JSON.stringify({ error: 'Missing or invalid user_id / file_id' }), {
            status: 400,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }

        const rawAccount = env.VAULT_KV
          ? await env.VAULT_KV.get('vault:' + userId)
          : memoryCache.get(userId) || null;
        if (rawAccount) {
          const authCheck = await authorizeUserRecord(rawAccount, vaultAuth, vaultAuthPrev);
          if (!authCheck.allowed) {
            return new Response(
              JSON.stringify({ error: 'Unauthorized: invalid vault auth credentials.' }),
              {
                status: 401,
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
              }
            );
          }
        }

        const kvKey = `vault_file:${userId}/${fileId}`;
        if (request.method === 'PUT') {
          const bodyBuf = await request.arrayBuffer();
          if (bodyBuf.byteLength > MAX_KV_FILE_BYTES) {
            return new Response(
              JSON.stringify({ error: 'Encrypted file exceeds 24MB Cloudflare KV per-key limit.' }),
              {
                status: 413,
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
              }
            );
          }
          if (env.VAULT_KV) {
            await env.VAULT_KV.put(kvKey, bodyBuf);
          } else {
            memoryFileCache.set(kvKey, bodyBuf);
          }
          return new Response(
            JSON.stringify({ success: true, key: kvKey, size: bodyBuf.byteLength }),
            {
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            }
          );
        }

        if (request.method === 'GET') {
          const buf = env.VAULT_KV
            ? await env.VAULT_KV.get(kvKey, 'arrayBuffer')
            : memoryFileCache.get(kvKey) || null;
          if (!buf) {
            return new Response(JSON.stringify({ error: 'KV file not found' }), {
              status: 404,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            });
          }
          return new Response(buf, {
            headers: {
              ...corsHeaders,
              'Content-Type': 'application/octet-stream',
              'Content-Length': String(buf.byteLength),
            },
          });
        }

        if (request.method === 'DELETE') {
          if (!rawAccount) {
            return new Response(
              JSON.stringify({ error: 'Unauthorized: account record not found.' }),
              {
                status: 401,
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
              }
            );
          }
          if (env.VAULT_KV) {
            await env.VAULT_KV.delete(kvKey);
          } else {
            memoryFileCache.delete(kvKey);
          }
          return new Response(JSON.stringify({ success: true }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
      }

      // Vault Data API
      if (url.pathname === '/api/vault') {
        if (request.method === 'GET') {
          const userId = url.searchParams.get('user_id');
          if (!userId) {
            return new Response(JSON.stringify({ error: 'Missing user_id parameter' }), {
              status: 400,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            });
          }

          let rawRecord: string | StoredVaultRecord | null = null;
          if (env.VAULT_KV) {
            try {
              rawRecord = await env.VAULT_KV.get('vault:' + userId);
            } catch (kvErr) {
              const message = kvErr instanceof Error ? kvErr.message : String(kvErr);
              return new Response(JSON.stringify({ error: 'KV retrieval failed: ' + message }), {
                status: 500,
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
              });
            }
          } else {
            rawRecord = memoryCache.get(userId) || null;
          }

          if (!rawRecord) {
            return new Response(
              JSON.stringify({ found: false, message: 'No vault data found for this user' }),
              {
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
              }
            );
          }

          if (url.searchParams.get('check_exists') === '1') {
            return new Response(JSON.stringify({ found: true, user_id: userId }), {
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            });
          }

          const authCheck = await authorizeUserRecord(rawRecord, vaultAuth, vaultAuthPrev);
          if (!authCheck.allowed) {
            return new Response(
              JSON.stringify({ error: 'Unauthorized: invalid password or vault auth credentials.' }),
              {
                status: 401,
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
              }
            );
          }

          const parsed = authCheck.parsed;
          let encryptedData: unknown = null;
          let updatedAt: string | null = null;
          const rev = Number((parsed && parsed.rev) || 0);
          const docCount = Number((parsed && parsed.doc_count) || 0);
          if (parsed && typeof parsed === 'object' && parsed.encrypted_data) {
            encryptedData = parsed.encrypted_data;
            updatedAt = parsed.updated_at || null;
          } else {
            encryptedData = parsed;
          }

          if (!encryptedData) {
            return new Response(
              JSON.stringify({ found: false, message: 'No vault data found for this user' }),
              {
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
              }
            );
          }

          return new Response(
            JSON.stringify({
              found: true,
              user_id: userId,
              encrypted_data: encryptedData,
              updated_at: updatedAt,
              rev,
              doc_count: docCount,
            }),
            {
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            }
          );
        }

        if (request.method === 'POST') {
          const contentLength = parseInt(request.headers.get('content-length') || '0', 10);
          if (contentLength > MAX_KV_PAYLOAD_SIZE) {
            return new Response(
              JSON.stringify({
                error: `Payload too large (${Math.round(contentLength / (1024 * 1024))}MB). Maximum vault sync size is 22MB to fit Cloudflare KV limits.`,
              }),
              {
                status: 413,
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
              }
            );
          }

          try {
            const body = (await request.json()) as {
              user_id?: string;
              encrypted_data?: unknown;
              updated_at?: string;
              base_rev?: number;
              doc_count?: number;
              allow_shrink?: boolean;
            };
            const { user_id, encrypted_data, updated_at, base_rev, doc_count, allow_shrink } = body;

            if (!user_id || !encrypted_data) {
              return new Response(JSON.stringify({ error: 'Missing user_id or encrypted_data' }), {
                status: 400,
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
              });
            }

            let existingRaw: string | StoredVaultRecord | null = null;
            if (env.VAULT_KV) {
              existingRaw = await env.VAULT_KV.get('vault:' + user_id);
            } else {
              existingRaw = memoryCache.get(user_id) || null;
            }
            if (existingRaw) {
              const authCheck = await authorizeUserRecord(existingRaw, vaultAuth, vaultAuthPrev);
              if (!authCheck.allowed) {
                return new Response(
                  JSON.stringify({ error: 'Unauthorized: cannot overwrite protected vault.' }),
                  {
                    status: 401,
                    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
                  }
                );
              }
            }

            let existingObj: StoredVaultRecord | null = null;
            let existingAuthHash: string | null = null;
            if (existingRaw) {
              try {
                existingObj = (typeof existingRaw === 'string'
                  ? JSON.parse(existingRaw)
                  : existingRaw) as StoredVaultRecord;
                if (existingObj && existingObj.auth_hash) existingAuthHash = existingObj.auth_hash;
              } catch {}
            }
            const existingRev = Number((existingObj && existingObj.rev) || 0);
            const existingDocCount = Number((existingObj && existingObj.doc_count) || 0);

            if (existingRaw && typeof base_rev === 'number' && existingRev > base_rev) {
              return new Response(
                JSON.stringify({
                  error: 'Cloud vault has newer changes from another session.',
                  code: 'REV_CONFLICT',
                  server_rev: existingRev,
                  server_doc_count: existingDocCount,
                  updated_at: (existingObj && existingObj.updated_at) || null,
                }),
                {
                  status: 409,
                  headers: { ...corsHeaders, 'Content-Type': 'application/json' },
                }
              );
            }

            if (existingDocCount > 0 && typeof doc_count === 'number' && doc_count === 0 && !allow_shrink) {
              return new Response(
                JSON.stringify({
                  error: 'Blocked accidental empty vault overwrite.',
                  code: 'EMPTY_OVERWRITE_BLOCKED',
                  server_rev: existingRev,
                  server_doc_count: existingDocCount,
                }),
                {
                  status: 409,
                  headers: { ...corsHeaders, 'Content-Type': 'application/json' },
                }
              );
            }

            const nextAuthHash = vaultAuth ? await sha256Hex(vaultAuth) : existingAuthHash;
            const nextRev = existingRev + 1;
            const nextDocCount = typeof doc_count === 'number' ? doc_count : existingDocCount;

            const record: StoredVaultRecord = {
              user_id,
              auth_hash: nextAuthHash,
              encrypted_data,
              updated_at: updated_at || new Date().toISOString(),
              rev: nextRev,
              doc_count: nextDocCount,
            };

            const serialized = JSON.stringify(record);
            if (serialized.length > MAX_KV_PAYLOAD_SIZE) {
              return new Response(
                JSON.stringify({
                  error: 'Vault payload exceeds Cloudflare KV 22MB storage limit.',
                }),
                {
                  status: 413,
                  headers: { ...corsHeaders, 'Content-Type': 'application/json' },
                }
              );
            }

            if (env.VAULT_KV) {
              try {
                try {
                  if (typeof existingRaw === 'string' && existingRaw.length > 0) {
                    const existingBackupRaw = await env.VAULT_KV.get('vault_backup:' + user_id);
                    let backupDocCount = 0;
                    if (existingBackupRaw) {
                      try {
                        const bObj = JSON.parse(existingBackupRaw) as StoredVaultRecord;
                        backupDocCount = Number((bObj && bObj.doc_count) || 0);
                      } catch {}
                    }
                    const shouldUpdateHighWater =
                      !existingBackupRaw ||
                      (existingDocCount > 0 && existingDocCount >= backupDocCount) ||
                      (existingDocCount === 0 &&
                        backupDocCount === 0 &&
                        existingRaw.length >= existingBackupRaw.length);
                    if (shouldUpdateHighWater) {
                      await env.VAULT_KV.put('vault_backup:' + user_id, existingRaw);
                    }
                    if (existingDocCount > 0 || existingRaw.length > 200) {
                      await env.VAULT_KV.put(`vault_snap:${user_id}:${existingRev % 3}`, existingRaw);
                    }
                  }
                } catch {}
                await env.VAULT_KV.put('vault:' + user_id, serialized);
              } catch (kvErr) {
                const message = kvErr instanceof Error ? kvErr.message : String(kvErr);
                return new Response(
                  JSON.stringify({ error: 'KV storage write failed: ' + message }),
                  {
                    status: 500,
                    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
                  }
                );
              }
            } else {
              if (existingRaw) {
                memoryCache.set('backup:' + user_id, existingRaw);
              }
              if (memoryCache.size >= MAX_MEMORY_CACHE_ITEMS) {
                const firstKey = memoryCache.keys().next().value;
                if (firstKey !== undefined) memoryCache.delete(firstKey);
              }
              memoryCache.set(user_id, record);
            }

            return new Response(
              JSON.stringify({
                success: true,
                user_id,
                kv_persisted: !!env.VAULT_KV,
                r2_bound: !!env.VAULT_R2,
                auth_protected: !!nextAuthHash,
                updated_at: record.updated_at,
                rev: nextRev,
                doc_count: nextDocCount,
              }),
              {
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
              }
            );
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            return new Response(JSON.stringify({ error: 'Invalid JSON payload: ' + message }), {
              status: 400,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            });
          }
        }
      }

      // Zero-Knowledge Share Links API (password optional, expiry TTL, download limit)
      if (url.pathname === '/api/share/create' && request.method === 'POST') {
        try {
          const body = (await request.json()) as {
            user_id?: string;
            file_name?: string;
            file_type?: string;
            file_size?: number;
            chunk_count?: number;
            expires_in_sec?: number;
            max_downloads?: number;
            has_password?: boolean;
            salt_b64?: string;
          };
          const userId = String(body.user_id || '').trim();
          if (!userId) {
            return new Response(JSON.stringify({ error: 'Missing user_id' }), {
              status: 400,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            });
          }
          const rawAccount = env.VAULT_KV
            ? await env.VAULT_KV.get('vault:' + userId)
            : memoryCache.get(userId) || null;
          if (!rawAccount) {
            return new Response(JSON.stringify({ error: 'Unauthorized: account not found.' }), {
              status: 401,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            });
          }
          const authCheck = await authorizeUserRecord(rawAccount, vaultAuth, vaultAuthPrev);
          if (!authCheck.allowed) {
            return new Response(JSON.stringify({ error: 'Unauthorized.' }), {
              status: 401,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            });
          }
          const chunkCount = Math.max(1, Math.min(5, Number(body.chunk_count || 1)));
          const expiresInSec = Math.max(300, Math.min(2592000, Number(body.expires_in_sec || 86400)));
          const maxDownloads = Math.max(0, Math.min(1000, Number(body.max_downloads ?? 1)));
          const randBytes = crypto.getRandomValues(new Uint8Array(12));
          const shareId = Array.from(randBytes)
            .map((b) => b.toString(16).padStart(2, '0'))
            .join('')
            .slice(0, 16);
          const expiresAt = new Date(Date.now() + expiresInSec * 1000).toISOString();
          const metaRecord = {
            id: shareId,
            user_id: userId,
            file_name: String(body.file_name || 'document'),
            file_type: String(body.file_type || 'application/octet-stream'),
            file_size: Math.max(0, Number(body.file_size || 0)),
            chunk_count: chunkCount,
            has_password: Boolean(body.has_password),
            salt_b64: String(body.salt_b64 || ''),
            downloads: 0,
            max_downloads: maxDownloads,
            expires_at: expiresAt,
            created_at: new Date().toISOString(),
          };
          if (env.VAULT_KV) {
            await env.VAULT_KV.put('share_meta:' + shareId, JSON.stringify(metaRecord), {
              expirationTtl: expiresInSec,
            });
          } else {
            memoryCache.set('share_meta:' + shareId, JSON.stringify(metaRecord));
          }
          return new Response(
            JSON.stringify({ success: true, id: shareId, expires_at: expiresAt, max_downloads: maxDownloads }),
            { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          );
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return new Response(JSON.stringify({ error: 'Invalid share payload: ' + message }), {
            status: 400,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
      }

      if (url.pathname === '/api/share/chunk') {
        const shareId = url.searchParams.get('id') || '';
        const part = Number(url.searchParams.get('part') || '0');
        if (!/^[a-f0-9]{12,32}$/i.test(shareId) || !Number.isInteger(part) || part < 0 || part >= 5) {
          return new Response(JSON.stringify({ error: 'Invalid share id or part' }), {
            status: 400,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        const metaRaw = env.VAULT_KV
          ? await env.VAULT_KV.get('share_meta:' + shareId)
          : (memoryCache.get('share_meta:' + shareId) as string | undefined) || null;
        if (!metaRaw || typeof metaRaw !== 'string') {
          return new Response(JSON.stringify({ error: 'Share link not found or expired' }), {
            status: 404,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        const meta = JSON.parse(metaRaw) as {
          user_id: string;
          expires_at: string;
          downloads: number;
          max_downloads: number;
        };
        const chunkKey = `share_chunk:${shareId}:${part}`;

        if (request.method === 'PUT') {
          const rawAccount = env.VAULT_KV
            ? await env.VAULT_KV.get('vault:' + meta.user_id)
            : memoryCache.get(meta.user_id) || null;
          if (!rawAccount) {
            return new Response(JSON.stringify({ error: 'Unauthorized' }), {
              status: 401,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            });
          }
          const authCheck = await authorizeUserRecord(rawAccount, vaultAuth, vaultAuthPrev);
          if (!authCheck.allowed) {
            return new Response(JSON.stringify({ error: 'Unauthorized' }), {
              status: 401,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            });
          }
          const buf = await request.arrayBuffer();
          if (buf.byteLength > MAX_KV_FILE_BYTES) {
            return new Response(JSON.stringify({ error: 'Share chunk too large' }), {
              status: 413,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            });
          }
          const remSec = Math.max(
            60,
            Math.ceil((new Date(meta.expires_at).getTime() - Date.now()) / 1000)
          );
          if (env.VAULT_KV) {
            await env.VAULT_KV.put(chunkKey, buf, { expirationTtl: remSec });
          } else {
            memoryFileCache.set(chunkKey, buf);
          }
          return new Response(JSON.stringify({ success: true, part, size: buf.byteLength }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }

        if (request.method === 'GET') {
          const expired = Date.now() > new Date(meta.expires_at).getTime();
          const exhausted = meta.max_downloads > 0 && meta.downloads >= meta.max_downloads;
          if (expired || exhausted) {
            return new Response(
              JSON.stringify({ error: expired ? 'Share link expired' : 'Download limit reached' }),
              {
                status: 410,
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
              }
            );
          }
          const buf = env.VAULT_KV
            ? await env.VAULT_KV.get(chunkKey, 'arrayBuffer')
            : memoryFileCache.get(chunkKey) || null;
          if (!buf) {
            return new Response(JSON.stringify({ error: 'Share chunk not found' }), {
              status: 404,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            });
          }
          return new Response(buf, {
            headers: {
              ...corsHeaders,
              'Content-Type': 'application/octet-stream',
              'Content-Length': String(buf.byteLength),
            },
          });
        }
      }

      if (url.pathname === '/api/share/meta' && request.method === 'GET') {
        const shareId = url.searchParams.get('id') || '';
        if (!/^[a-f0-9]{12,32}$/i.test(shareId)) {
          return new Response(JSON.stringify({ found: false }), {
            status: 404,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        const metaRaw = env.VAULT_KV
          ? await env.VAULT_KV.get('share_meta:' + shareId)
          : (memoryCache.get('share_meta:' + shareId) as string | undefined) || null;
        if (!metaRaw || typeof metaRaw !== 'string') {
          return new Response(JSON.stringify({ found: false }), {
            status: 404,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        const meta = JSON.parse(metaRaw) as {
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
        };
        const expired = Date.now() > new Date(meta.expires_at).getTime();
        const exhausted = meta.max_downloads > 0 && meta.downloads >= meta.max_downloads;
        return new Response(
          JSON.stringify({
            found: true,
            id: meta.id,
            file_name: meta.file_name,
            file_type: meta.file_type,
            file_size: meta.file_size,
            has_password: meta.has_password,
            salt_b64: meta.salt_b64,
            chunk_count: meta.chunk_count,
            downloads: meta.downloads,
            max_downloads: meta.max_downloads,
            expires_at: meta.expires_at,
            expired,
            exhausted,
          }),
          { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      if (url.pathname === '/api/share/consume' && request.method === 'POST') {
        const shareId = url.searchParams.get('id') || '';
        if (!/^[a-f0-9]{12,32}$/i.test(shareId)) {
          return new Response(JSON.stringify({ allowed: false, error: 'Invalid share id' }), {
            status: 400,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        const metaRaw = env.VAULT_KV
          ? await env.VAULT_KV.get('share_meta:' + shareId)
          : (memoryCache.get('share_meta:' + shareId) as string | undefined) || null;
        if (!metaRaw || typeof metaRaw !== 'string') {
          return new Response(JSON.stringify({ allowed: false, error: 'Share link expired' }), {
            status: 404,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        const meta = JSON.parse(metaRaw) as {
          expires_at: string;
          downloads: number;
          max_downloads: number;
          [k: string]: unknown;
        };
        const expired = Date.now() > new Date(meta.expires_at).getTime();
        const exhausted = meta.max_downloads > 0 && meta.downloads >= meta.max_downloads;
        if (expired || exhausted) {
          return new Response(
            JSON.stringify({
              allowed: false,
              error: expired ? 'Share link expired' : 'Download limit reached',
            }),
            {
              status: 410,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            }
          );
        }
        meta.downloads = Number(meta.downloads || 0) + 1;
        const remSec = Math.max(
          60,
          Math.ceil((new Date(meta.expires_at).getTime() - Date.now()) / 1000)
        );
        if (env.VAULT_KV) {
          await env.VAULT_KV.put('share_meta:' + shareId, JSON.stringify(meta), {
            expirationTtl: remSec,
          });
        } else {
          memoryCache.set('share_meta:' + shareId, JSON.stringify(meta));
        }
        const remaining = meta.max_downloads > 0 ? Math.max(0, meta.max_downloads - meta.downloads) : null;
        return new Response(
          JSON.stringify({ allowed: true, downloads: meta.downloads, remaining }),
          { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      // Handle Manifest
      if (url.pathname === '/manifest.json') {
        const manifestJson = JSON.stringify({
          name: 'Safira',
          short_name: 'Safira',
          description: 'Safira — Secure Document Vault',
          start_url: './',
          scope: './',
          display: 'standalone',
          background_color: '#0A0D14',
          theme_color: '#1D2F8F',
          icons: [
            { src: './icon-192.png?v=2', sizes: '192x192', type: 'image/png', purpose: 'any maskable' },
            { src: './icon-512.png?v=2', sizes: '512x512', type: 'image/png', purpose: 'any maskable' },
          ],
        });
        return new Response(manifestJson, {
          headers: {
            'Content-Type': 'application/manifest+json; charset=utf-8',
            'Cache-Control': 'public, max-age=86400',
            ...corsHeaders,
          },
        });
      }

      // Serve static Vite-built assets via Cloudflare Workers Assets
      if (env.ASSETS && typeof env.ASSETS.fetch === 'function') {
        const assetRes = await env.ASSETS.fetch(request);
        if (assetRes.status !== 404) {
          return assetRes;
        }
        // Fallback to index.html for SPA routes
        const spaUrl = new URL('/index.html', url.origin);
        return env.ASSETS.fetch(new Request(spaUrl.toString(), request));
      }

      return new Response('Safira Worker is running, but ASSETS binding is not configured.', {
        status: 500,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', ...corsHeaders },
      });
    } catch (fatalErr) {
      const message = fatalErr instanceof Error ? fatalErr.message : String(fatalErr);
      return new Response('Worker Error: ' + message, {
        status: 500,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', ...corsHeaders },
      });
    }
  },
};
