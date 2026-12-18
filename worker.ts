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
            kv_quota_bytes: 1024 * 1024 * 1024,
            max_kv_file_bytes: 20 * 1024 * 1024,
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
            };
            const { user_id, encrypted_data, updated_at } = body;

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

            let existingAuthHash: string | null = null;
            if (existingRaw) {
              try {
                const exObj = (typeof existingRaw === 'string'
                  ? JSON.parse(existingRaw)
                  : existingRaw) as StoredVaultRecord;
                if (exObj && exObj.auth_hash) existingAuthHash = exObj.auth_hash;
              } catch {}
            }
            const nextAuthHash = vaultAuth ? await sha256Hex(vaultAuth) : existingAuthHash;

            const record: StoredVaultRecord = {
              user_id,
              auth_hash: nextAuthHash,
              encrypted_data,
              updated_at: updated_at || new Date().toISOString(),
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
                    const hasBackup = await env.VAULT_KV.get('vault_backup:' + user_id);
                    if (!hasBackup || existingRaw.length > serialized.length * 1.25) {
                      await env.VAULT_KV.put('vault_backup:' + user_id, existingRaw);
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
