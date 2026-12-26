import {
  checkAndAutoSyncOnOpen,
  checkCloudflareAccountExists,
  hydrateCloudDocsFromKv,
  hydrateCloudDocsInBackground,
  probeCloudR2Status,
  pullFromCloudflareWithMeta,
  pushToCloudflare,
  pushToSupabase,
  requestPersistentStorage,
  syncVaultToCloud,
  updateCloudStatusUI,
  uploadKvCloudFile,
} from './cloud';
import {
  base64ToBuffer,
  bufferToBase64,
  computeVaultAuthToken,
  decryptVaultPayload,
  encryptVaultPayload,
  sha256,
} from './crypto';
import {
  ICONS,
  LS_AUTOLOCK_MIN,
  LS_DEVICE_ID,
  LS_LAST_SYNC,
  LS_PASSKEY_CREDS,
  LS_REMEMBER,
  LS_SESSION,
  LS_THEME,
  LS_USERS,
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
  userKey,
} from './state';
import { checkAndOpenSharedLinkView } from './share';
import {
  buildCloudSyncPayload,
  buildKvManifestDocs,
  clearDocsMetaCache,
  dbClearAllDocs,
  dbGetAllDocs,
  dbPutDoc,
  getCloudConfig,
  getDocSizeBytes,
  isCloudConfigured,
  loadDocs,
  loadDocsMetaCache,
  saveTrash,
} from './storage';

/* ================= THEME & INIT ================= */
export async function init(): Promise<void> {
  try {
    const elIcAll = document.getElementById('ic-all');
    if (elIcAll && ICONS.all) elIcAll.innerHTML = ICONS.all;
    const elIcTheme = document.getElementById('ic-theme');
    if (elIcTheme && ICONS.theme) elIcTheme.innerHTML = ICONS.theme;
    const elIcLock = document.getElementById('ic-lock');
    if (elIcLock && ICONS.logout) elIcLock.innerHTML = ICONS.logout;
    const elIcCloseDoc = document.getElementById('ic-close-doc');
    if (elIcCloseDoc && ICONS.close) elIcCloseDoc.innerHTML = ICONS.close;
    const elIcCloseDetail = document.getElementById('ic-close-detail');
    if (elIcCloseDetail && ICONS.close) elIcCloseDetail.innerHTML = ICONS.close;

    applyTheme();

    const openedShare = await checkAndOpenSharedLinkView();
    if (openedShare) return;

    const users = getUsers();
    const rememberedKey = localStorage.getItem(LS_REMEMBER);
    const sessionKey = sessionStorage.getItem(LS_SESSION);
    const autoKey = rememberedKey || sessionKey;

    if (autoKey && users[autoKey]) {
      runtime.currentUser = users[autoKey];
      runtime.currentUser._key = autoKey;
      await enterApp();
    } else {
      showLogin();
    }
  } catch (err) {
    console.error('Init error caught:', err);
    showLogin();
  }
}

export function applyTheme(): void {
  const t = localStorage.getItem(LS_THEME) || 'dark';
  if (document.documentElement) {
    document.documentElement.setAttribute('data-theme', t);
  }
  const themeBtn = document.getElementById('theme-btn');
  if (themeBtn) {
    if (t === 'dark') {
      themeBtn.innerHTML =
        '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color:#F59E0B;"><circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/></svg>';
      themeBtn.setAttribute('title', 'Switch to Light Mode');
    } else {
      themeBtn.innerHTML =
        '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color:#64748B;"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>';
      themeBtn.setAttribute('title', 'Switch to Dark Mode');
    }
  }
  const lbl = document.getElementById('theme-label');
  if (lbl) lbl.textContent = t === 'dark' ? 'Light mode' : 'Dark mode';
}

export function toggleTheme(): void {
  const current = localStorage.getItem(LS_THEME) || 'dark';
  const next = current === 'dark' ? 'light' : 'dark';
  localStorage.setItem(LS_THEME, next);
  applyTheme();
  showToast(next === 'dark' ? '🌙 Dark Mode enabled' : '☀️ Light Mode enabled');
}

/* ================= SCREEN SWITCHING ================= */
export function hideAllGates(): void {
  ['gate-signup', 'gate-login', 'gate-reset'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.style.display = 'none';
  });
  const app = document.getElementById('app');
  if (app) app.classList.remove('ready');
}

export function showSignup(): void {
  hideAllGates();
  const gate = document.getElementById('gate-signup');
  if (gate) gate.style.display = 'flex';
  const card = document.querySelector<HTMLElement>('#gate-signup .gate-card');
  if (card) {
    card.style.animation = 'none';
    void card.offsetHeight;
    card.style.animation = '';
  }
  setTimeout(() => {
    const inp = document.getElementById('signup-name') as HTMLInputElement | null;
    if (inp) inp.focus();
  }, 100);
}

export function showLogin(): void {
  hideAllGates();
  const gate = document.getElementById('gate-login');
  if (gate) gate.style.display = 'flex';
  const card = document.querySelector<HTMLElement>('#gate-login .gate-card');
  if (card) {
    card.style.animation = 'none';
    void card.offsetHeight;
    card.style.animation = '';
  }
  refreshPasskeyLoginButton();
  setTimeout(() => {
    const inp = document.getElementById('login-name') as HTMLInputElement | null;
    if (inp) inp.focus();
  }, 100);
}

export function showReset(): void {
  hideAllGates();
  const gate = document.getElementById('gate-reset');
  if (gate) gate.style.display = 'flex';
  const card = document.querySelector<HTMLElement>('#gate-reset .gate-card');
  if (card) {
    card.style.animation = 'none';
    void card.offsetHeight;
    card.style.animation = '';
  }
  const loginNameEl = document.getElementById('login-name') as HTMLInputElement | null;
  const forgotNameEl = document.getElementById('forgot-name') as HTMLInputElement | null;
  const forgotEmailEl = document.getElementById('forgot-email') as HTMLInputElement | null;
  const forgotPass1 = document.getElementById('forgot-new-pass') as HTMLInputElement | null;
  const forgotPass2 = document.getElementById('forgot-confirm-pass') as HTMLInputElement | null;
  const forgotErr = document.getElementById('forgot-error');
  if (forgotNameEl) {
    forgotNameEl.value = loginNameEl && loginNameEl.value.trim() ? loginNameEl.value.trim() : '';
  }
  if (forgotEmailEl) forgotEmailEl.value = '';
  if (forgotPass1) forgotPass1.value = '';
  if (forgotPass2) forgotPass2.value = '';
  if (forgotErr) forgotErr.textContent = '';
  updateForgotStrength('');
  setTimeout(() => {
    if (forgotNameEl && !forgotNameEl.value) forgotNameEl.focus();
    else if (forgotPass1) forgotPass1.focus();
  }, 100);
}

/* ================= AUTH & PASSWORD METERS ================= */
export function updateStrength(pass: string): void {
  const segs = document.querySelectorAll<HTMLElement>('#strength-bar .strength-seg');
  const label = document.getElementById('strength-label');
  let score = 0;
  if (pass.length >= 4) score++;
  if (pass.length >= 8) score++;
  if (/[A-Z]/.test(pass) && /[a-z]/.test(pass)) score++;
  if (/[^a-zA-Z0-9]/.test(pass)) score++;

  const colors = ['var(--bad)', 'var(--warn)', 'var(--brass)', 'var(--ok)'];
  const labels = ['Weak', 'Fair', 'Good', 'Strong'];
  segs.forEach((seg, i) => {
    seg.style.background = i < score ? colors[Math.min(score - 1, 3)] : 'var(--surface-3)';
  });
  if (label) {
    label.textContent = pass.length > 0 ? labels[Math.min(score - 1, 3)] || '' : '';
    label.style.color = pass.length > 0 ? colors[Math.min(score - 1, 3)] : 'var(--text-faint)';
  }
}

export function updateForgotStrength(pass: string): void {
  const segs = document.querySelectorAll<HTMLElement>('#forgot-strength-bar .strength-seg');
  const label = document.getElementById('forgot-strength-label');
  let score = 0;
  if (pass.length >= 4) score++;
  if (pass.length >= 8) score++;
  if (/[A-Z]/.test(pass) && /[a-z]/.test(pass)) score++;
  if (/[^a-zA-Z0-9]/.test(pass)) score++;

  const colors = ['var(--bad)', 'var(--warn)', 'var(--brass)', 'var(--ok)'];
  const labels = ['Weak', 'Fair', 'Good', 'Strong'];
  segs.forEach((seg, i) => {
    seg.style.background = i < score ? colors[Math.min(score - 1, 3)] : 'var(--surface-3)';
  });
  if (label) {
    label.textContent = pass.length > 0 ? labels[Math.min(score - 1, 3)] || '' : '';
    label.style.color = pass.length > 0 ? colors[Math.min(score - 1, 3)] : 'var(--text-faint)';
  }
}

export function togglePassVis(btn: HTMLElement): void {
  const input = btn.parentElement?.querySelector('input');
  if (!input) return;
  if (input.type === 'password') {
    input.type = 'text';
    btn.innerHTML =
      '<svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M1.5 8C2.6 5.3 5.1 3.5 8 3.5C10.9 3.5 13.4 5.3 14.5 8C13.4 10.7 10.9 12.5 8 12.5C5.1 12.5 2.6 10.7 1.5 8Z" stroke="currentColor" stroke-width="1.2"/><circle cx="8" cy="8" r="2" stroke="currentColor" stroke-width="1.2"/><path d="M2.5 13.5L13.5 2.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>';
  } else {
    input.type = 'password';
    btn.innerHTML =
      '<svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M1.5 8C2.6 5.3 5.1 3.5 8 3.5C10.9 3.5 13.4 5.3 14.5 8C13.4 10.7 10.9 12.5 8 12.5C5.1 12.5 2.6 10.7 1.5 8Z" stroke="currentColor" stroke-width="1.2"/><circle cx="8" cy="8" r="2" stroke="currentColor" stroke-width="1.2"/></svg>';
  }
}

export async function handleSignup(): Promise<void> {
  const name = (document.getElementById('signup-name') as HTMLInputElement).value.trim();
  const email = (document.getElementById('signup-email') as HTMLInputElement).value.trim();
  const p1 = (document.getElementById('signup-pass') as HTMLInputElement).value;
  const p2 = (document.getElementById('signup-pass-confirm') as HTMLInputElement).value;
  const err = document.getElementById('signup-error')!;
  const btn = document.getElementById('signup-btn')!;

  if (!name) {
    err.textContent = 'Please enter your name.';
    return;
  }
  if (name.length < 2) {
    err.textContent = 'Name must be at least 2 characters.';
    return;
  }
  if (p1.length < 4) {
    err.textContent = 'Password must be at least 4 characters.';
    return;
  }
  if (p1 !== p2) {
    err.textContent = 'Passwords do not match.';
    return;
  }

  const key = userKey(name);
  const users = getUsers();
  if (users[key]) {
    err.textContent = 'An account with this name already exists. Please log in.';
    return;
  }

  err.textContent = '';
  btn.classList.add('loading');

  try {
    const cfg = getCloudConfig();
    const existsInCloud = await checkCloudflareAccountExists(cfg, key);
    if (existsInCloud) {
      err.textContent = 'An account with this name already exists in Cloud! Please log in.';
      btn.classList.remove('loading');
      return;
    }
  } catch (e) {
    console.log('Pre-signup cloud check note:', e);
  }

  await new Promise((r) => setTimeout(r, 400));

  const hash = await sha256(p1);
  const docsKey = 'keepsafe_docs_' + key;

  users[key] = { name, email, passHash: hash, docsKey, createdAt: new Date().toISOString() };
  try {
    saveUsers(users);
  } catch {
    err.textContent = 'Could not save to browser. Check storage permissions.';
    btn.classList.remove('loading');
    return;
  }

  btn.classList.remove('loading');
  const dialSignupEl = document.getElementById('dial-signup');
  if (dialSignupEl) dialSignupEl.classList.add('spin');

  runtime.currentUser = users[key];
  runtime.currentUser._key = key;
  runtime.currentUser.avatar =
    runtime.currentUser.avatar || localStorage.getItem('keepsafe_avatar_' + key) || null;
  runtime.currentUser.avatarColor =
    runtime.currentUser.avatarColor || localStorage.getItem('keepsafe_avatar_color_' + key) || undefined;
  sessionStorage.setItem(LS_SESSION, key);

  await new Promise((r) => setTimeout(r, 400));
  await enterApp();
  showToast('Welcome to Safira, ' + name + '!');

  try {
    await syncVaultToCloud(true, { force: true, allowEmpty: true });
  } catch (e) {
    console.warn('Initial cloud signup sync notice:', e);
  }
}

export async function handleLogin(): Promise<void> {
  const name = (document.getElementById('login-name') as HTMLInputElement).value.trim();
  const pass = (document.getElementById('login-pass') as HTMLInputElement).value;
  const err = document.getElementById('login-error')!;
  const btn = document.getElementById('login-btn')!;
  const remember = (document.getElementById('remember-me') as HTMLInputElement).checked;

  if (!name) {
    err.textContent = 'Please enter your name.';
    return;
  }
  if (!pass) {
    err.textContent = 'Please enter your password.';
    return;
  }

  const key = userKey(name);
  let users = getUsers();

  if (!users[key]) {
    btn.classList.add('loading');
    err.textContent = 'Verifying account in Cloud...';
    try {
      const cloudCfg = getCloudConfig();
      const hash = await sha256(pass);
      const authToken = await computeVaultAuthToken(key, hash);
      const meta = await pullFromCloudflareWithMeta(cloudCfg, key, authToken);

      if (!meta || !meta.encryptedData) {
        err.textContent = 'No account found with this name (local or cloud).';
        btn.classList.remove('loading');
        return;
      }

      const rawEncrypted = meta.encryptedData.encrypted_data || meta.encryptedData;
      let decrypted: any;
      try {
        decrypted = await decryptVaultPayload(rawEncrypted, hash);
      } catch (decErr) {
        console.warn('Password decryption failed:', decErr);
        err.textContent = 'Incorrect password for this account.';
        btn.classList.remove('loading');
        return;
      }

      const restoredUser = decrypted.user || {
        name,
        passHash: hash,
        docsKey: 'keepsafe_docs_' + key,
        createdAt: new Date().toISOString(),
      };
      restoredUser.passHash = hash;
      restoredUser._key = key;

      if (Array.isArray(restoredUser.folders)) {
        try {
          localStorage.setItem('keepsafe_folders_' + key, JSON.stringify(restoredUser.folders));
        } catch {}
      }
      if (restoredUser.avatar) {
        try {
          localStorage.setItem('keepsafe_avatar_' + key, restoredUser.avatar);
        } catch {}
      }
      if (restoredUser.avatarColor) {
        try {
          localStorage.setItem('keepsafe_avatar_color_' + key, restoredUser.avatarColor);
        } catch {}
      }

      users = getUsers();
      users[key] = restoredUser;
      saveUsers(users);

      runtime.currentUser = restoredUser;
      if (Array.isArray(decrypted.deletedIds) && decrypted.deletedIds.length > 0) {
        saveDeletedDocIds(key, decrypted.deletedIds);
      }
      if (Array.isArray(decrypted.trash) && decrypted.trash.length > 0) {
        state.trash = decrypted.trash;
        await saveTrash();
      }
      if (Array.isArray(decrypted.docs)) {
        for (const doc of decrypted.docs) {
          doc.userKey = key;
          await dbPutDoc(doc, hash);
        }
      }
      runtime.cloudVaultRev = meta.rev;
      runtime.cloudSyncVerified = true;
      localStorage.setItem(LS_LAST_SYNC, new Date(meta.updatedAt || Date.now()).toISOString());
      sessionStorage.setItem(LS_SESSION, key);
      if (remember) localStorage.setItem(LS_REMEMBER, key);

      btn.classList.remove('loading');
      err.textContent = '';
      await enterApp({ skipInitialPull: true });
      if (Array.isArray(decrypted.docs) && decrypted.docs.length > 0) {
        hydrateCloudDocsInBackground(cloudCfg, key, state.docs, hash, authToken);
      }
      showToast(`Welcome back, ${name}! Vault synced from Cloud.`);
      return;
    } catch (cloudErr: any) {
      console.error('Cloud auto-login error:', cloudErr);
      err.textContent = 'Could not connect to Cloud: ' + (cloudErr.message || cloudErr);
      btn.classList.remove('loading');
      return;
    }
  }

  err.textContent = '';
  btn.classList.add('loading');

  try {
    const hash = await sha256(pass);
    let skipInitialPull = false;
    if (hash !== users[key].passHash) {
      // Check if password was updated on another device in Cloud KV
      try {
        const cloudCfg = getCloudConfig();
        const authToken = await computeVaultAuthToken(key, hash);
        const meta = await pullFromCloudflareWithMeta(cloudCfg, key, authToken);
        if (meta && meta.encryptedData) {
          const rawEnc = meta.encryptedData.encrypted_data || meta.encryptedData;
          const dec = await decryptVaultPayload(rawEnc, hash);
          users[key] = { ...(dec.user || users[key]), passHash: hash, _key: key };
          if (Array.isArray(users[key].folders)) {
            try {
              localStorage.setItem('keepsafe_folders_' + key, JSON.stringify(users[key].folders));
            } catch {}
          }
          saveUsers(users);
          runtime.currentUser = users[key];
          if (Array.isArray(dec.deletedIds) && dec.deletedIds.length > 0) {
            saveDeletedDocIds(key, dec.deletedIds);
          }
          if (Array.isArray(dec.trash) && dec.trash.length > 0) {
            state.trash = dec.trash;
            await saveTrash();
          }
          if (Array.isArray(dec.docs)) {
            for (const doc of dec.docs) {
              doc.userKey = key;
              await dbPutDoc(doc, hash);
            }
          }
          runtime.cloudVaultRev = meta.rev;
          runtime.cloudSyncVerified = true;
          localStorage.setItem(LS_LAST_SYNC, new Date(meta.updatedAt || Date.now()).toISOString());
          skipInitialPull = true;
          setTimeout(() => {
            if (runtime.currentUser && getActiveUserKey() === key) {
              hydrateCloudDocsInBackground(cloudCfg, key, state.docs, hash, authToken);
            }
          }, 50);
        } else {
          err.textContent = 'Incorrect password.';
          btn.classList.remove('loading');
          return;
        }
      } catch {
        err.textContent = 'Incorrect password.';
        btn.classList.remove('loading');
        return;
      }
    }

    btn.classList.remove('loading');
    const dialEl = document.getElementById('dial-login');
    if (dialEl) dialEl.classList.add('spin');

    runtime.currentUser = users[key];
    runtime.currentUser._key = key;
    sessionStorage.setItem(LS_SESSION, key);

    if (remember) {
      localStorage.setItem(LS_REMEMBER, key);
    } else {
      localStorage.removeItem(LS_REMEMBER);
    }

    await enterApp({ skipInitialPull });
    showToast('Welcome back, ' + runtime.currentUser.name + '!');
  } catch (loginErr: any) {
    console.error('Login error:', loginErr);
    btn.classList.remove('loading');
    err.textContent = 'Login error: ' + (loginErr.message || 'Please refresh and try again.');
    return;
  }
}

export async function handleForgotPasswordReset(): Promise<void> {
  const name = ((document.getElementById('forgot-name') as HTMLInputElement | null)?.value || '').trim();
  const email = ((document.getElementById('forgot-email') as HTMLInputElement | null)?.value || '').trim();
  const p1 = (document.getElementById('forgot-new-pass') as HTMLInputElement | null)?.value || '';
  const p2 = (document.getElementById('forgot-confirm-pass') as HTMLInputElement | null)?.value || '';
  const err = document.getElementById('forgot-error')!;
  const btn = document.getElementById('forgot-btn');

  if (!name) {
    err.textContent = 'Please enter your account name.';
    return;
  }
  if (p1.length < 4) {
    err.textContent = 'New password must be at least 4 characters.';
    return;
  }
  if (p1 !== p2) {
    err.textContent = 'Passwords do not match.';
    return;
  }

  const key = userKey(name);
  const users = getUsers();
  const user = users[key];
  if (!user) {
    err.textContent =
      'No local account found for that name on this browser. Try Restore from .vault Backup or Sign Up.';
    return;
  }
  if (user.email && user.email.trim()) {
    if (email.toLowerCase() !== user.email.trim().toLowerCase()) {
      err.textContent = 'Please enter the email address registered with this account.';
      return;
    }
  }

  err.textContent = '';
  btn?.classList.add('loading');

  try {
    const oldPassHash = users[key].passHash;
    const newHash = await sha256(p1);
    const localDocs = (await dbGetAllDocs(key, oldPassHash)) || [];
    const mergedDocsMap = new Map<string, any>();
    for (const d of localDocs) {
      if (d && d.id) mergedDocsMap.set(d.id, d);
    }

    const cfg = getCloudConfig();
    const prov =
      cfg.provider ||
      (cfg.cfUrl ? 'cloudflare' : cfg.url && cfg.url.includes('supabase') ? 'supabase' : 'cloudflare');
    const trashList: any[] = (() => {
      try {
        return JSON.parse(localStorage.getItem('keepsafe_trash_' + key) || '[]');
      } catch {
        return [];
      }
    })();
    const mergedTrashMap = new Map<string, any>();
    for (const t of trashList) {
      if (t && t.id) mergedTrashMap.set(t.id, t);
    }

    // Pull & merge existing Cloud docs with oldPassHash before re-encrypting under newHash
    let prevAuth = '';
    const nextAuth = await computeVaultAuthToken(key, newHash);
    if (isCloudConfigured(cfg) && prov === 'cloudflare') {
      try {
        prevAuth = await computeVaultAuthToken(key, oldPassHash);
        const existingMeta = await pullFromCloudflareWithMeta(cfg, key, prevAuth);
        if (existingMeta && existingMeta.encryptedData) {
          const rawEnc = existingMeta.encryptedData.encrypted_data || existingMeta.encryptedData;
          const dec = await decryptVaultPayload(rawEnc, oldPassHash);
          if (Array.isArray(dec.docs) && dec.docs.length > 0) {
            const hydrated = await hydrateCloudDocsFromKv(cfg, key, dec.docs, oldPassHash, prevAuth);
            for (const cd of hydrated) {
              if (cd && cd.id && !mergedDocsMap.has(cd.id)) {
                mergedDocsMap.set(cd.id, cd);
              }
            }
          }
          if (Array.isArray(dec.trash) && dec.trash.length > 0) {
            const hydratedTrash = await hydrateCloudDocsFromKv(cfg, key, dec.trash, oldPassHash, prevAuth);
            for (const ct of hydratedTrash) {
              if (ct && ct.id && !mergedTrashMap.has(ct.id)) {
                mergedTrashMap.set(ct.id, ct);
              }
            }
          }
        }
      } catch (pullErr) {
        console.warn('Password reset cloud merge notice:', pullErr);
      }
    }

    const mergedDocs = Array.from(mergedDocsMap.values());
    const mergedTrash = Array.from(mergedTrashMap.values());

    users[key].passHash = newHash;
    users[key].updatedAt = new Date().toISOString();
    saveUsers(users);

    for (const d of mergedDocs) {
      d.userKey = key;
      await dbPutDoc(d, newHash);
    }

    try {
      if (isCloudConfigured(cfg)) {
        if (prov === 'cloudflare') {
          if (!prevAuth) prevAuth = await computeVaultAuthToken(key, oldPassHash);
          const eligibleDocs = mergedDocs.filter((d) => getDocSizeBytes(d) <= MAX_KV_FILE_BYTES);
          const eligibleTrash = mergedTrash.filter((d: any) => getDocSizeBytes(d) <= MAX_KV_FILE_BYTES);
          for (const d of [...eligibleDocs, ...eligibleTrash]) {
            await uploadKvCloudFile(cfg, key, d, newHash, nextAuth, prevAuth);
          }
          if (eligibleDocs.length > 0) {
            const manifestDocs = buildKvManifestDocs(eligibleDocs);
            const payload = {
              app: 'Keepsafe Vault',
              version: 3,
              user: users[key],
              docs: manifestDocs,
              trash: buildKvManifestDocs(eligibleTrash),
              deletedIds: getDeletedDocIds(key),
              exportedAt: new Date().toISOString(),
            };
            const encrypted = await encryptVaultPayload(payload, newHash);
            await pushToCloudflare(cfg, key, encrypted, nextAuth, prevAuth, {
              docCount: manifestDocs.length,
              allowShrink: false,
            });
            localStorage.setItem(LS_LAST_SYNC, new Date().toISOString());
          }
        } else {
          const { packedDocs, cloudTrash } = buildCloudSyncPayload(mergedDocs, mergedTrash);
          if (packedDocs.length > 0) {
            const payload = {
              app: 'Keepsafe Vault',
              version: 2,
              user: users[key],
              docs: packedDocs,
              trash: cloudTrash,
              deletedIds: getDeletedDocIds(key),
              exportedAt: new Date().toISOString(),
            };
            const encrypted = await encryptVaultPayload(payload, newHash);
            await pushToSupabase(cfg, key, encrypted);
            localStorage.setItem(LS_LAST_SYNC, new Date().toISOString());
          }
        }
      }
    } catch (syncErr) {
      console.warn('Password reset cloud re-sync notice:', syncErr);
    }

    showLogin();
    const loginName = document.getElementById('login-name') as HTMLInputElement | null;
    const loginPass = document.getElementById('login-pass') as HTMLInputElement | null;
    if (loginName) loginName.value = user.name || name;
    if (loginPass) loginPass.focus();
    showToast('Password updated! Log in with your new password.');
  } catch (e: any) {
    err.textContent = 'Could not update password: ' + (e.message || 'Please try again.');
  } finally {
    btn?.classList.remove('loading');
  }
}

export function confirmWipeBrowserVault(): void {
  if (
    confirm(
      'This will permanently delete all local accounts and documents stored in this browser. Continue?'
    )
  ) {
    void handleReset();
  }
}

export async function handleReset(): Promise<void> {
  const users = getUsers();
  Object.values(users).forEach((u) => {
    if (typeof u.docsKey === 'string') localStorage.removeItem(u.docsKey);
  });
  localStorage.removeItem(LS_USERS);
  localStorage.removeItem(LS_REMEMBER);
  sessionStorage.removeItem(LS_SESSION);
  clearDocsMetaCache();
  runtime.currentUser = null;
  runtime.isLoadingVault = false;

  await dbClearAllDocs();

  showSignup();
  showToast('Vault reset complete.');
}

export async function lockVault(): Promise<void> {
  stopAutoLockTimer();
  if (runtime.currentUser && (runtime.vaultHasPendingLocalChanges || runtime.isCloudSyncInProgress)) {
    const cfg = getCloudConfig();
    if (isCloudConfigured(cfg) && cfg.autosync !== false) {
      showToast('Syncing vault before locking...');
      try {
        await Promise.race([
          syncVaultToCloud(true),
          new Promise((r) => setTimeout(r, 6000)),
        ]);
      } catch {}
    }
  }
  const prevKey = getActiveUserKey();
  sessionStorage.removeItem(LS_SESSION);
  localStorage.removeItem(LS_REMEMBER);
  clearDocsMetaCache(prevKey);
  runtime.currentUser = null;
  runtime.isVaultHydrated = false;
  runtime.isLoadingVault = false;
  runtime.vaultHasPendingLocalChanges = false;
  runtime.cloudVaultRev = null;
  runtime.cloudSyncVerified = false;
  runtime.currentSelectedDocId = null;
  state.docs = [];
  state.trash = [];
  state.deletedIds = [];
  state.detailId = null;
  if (state && state.selectedIds) state.selectedIds.clear();
  document.getElementById('app')?.classList.remove('ready');
  const ln = document.getElementById('login-name') as HTMLInputElement | null;
  const lp = document.getElementById('login-pass') as HTMLInputElement | null;
  const le = document.getElementById('login-error');
  if (ln) ln.value = '';
  if (lp) lp.value = '';
  if (le) le.textContent = '';
  showLogin();
  showToast('Vault locked. Logged out successfully.');
}

export async function enterApp(opts?: { skipInitialPull?: boolean }): Promise<void> {
  runtime.isVaultHydrated = false;
  runtime.vaultHasPendingLocalChanges = false;
  runtime.isLoadingVault = true;
  hideAllGates();
  uiHooks.refreshCategories();
  if (runtime.currentUser) registerCurrentDevice(runtime.currentUser);
  updateProfile();
  document.getElementById('app')?.classList.add('ready');
  updateCloudStatusUI();
  setupAutoLockTimer();
  void probeCloudR2Status();

  const activeK = getActiveUserKey();
  if (activeK && (!state.docs || state.docs.length === 0)) {
    const cachedMeta = loadDocsMetaCache(activeK);
    if (cachedMeta.length > 0) {
      state.docs = cachedMeta;
    }
  }
  ['search-input', 'mobile-search-input'].forEach((id) => {
    const inp = document.getElementById(id) as HTMLInputElement | null;
    if (inp) {
      inp.value = '';
      inp.setAttribute('readonly', '');
    }
  });
  uiHooks.render();

  try {
    await loadDocs();
    if (state.docs.length > 0) {
      runtime.isLoadingVault = false;
    }
    uiHooks.render();
    const detailOverlay = document.getElementById('detail-overlay');
    if (detailOverlay && detailOverlay.classList.contains('show') && state.detailId) {
      uiHooks.refreshOpenDetail(state.detailId);
    }
  } catch (e) {
    console.error('loadDocs warning:', e);
  }
  void requestPersistentStorage();
  if (!opts?.skipInitialPull) {
    runtime.cloudSyncVerified = false;
    try {
      await checkAndAutoSyncOnOpen();
    } catch (e) {
      console.warn('Auto-sync on open warning:', e);
    }
  }
  if (
    runtime.cloudSyncVerified &&
    state.docs.length > 0 &&
    state.docs.every((d) => (d as { _metaCacheStub?: boolean })._metaCacheStub)
  ) {
    state.docs = [];
    clearDocsMetaCache(activeK);
  }
  runtime.isLoadingVault = false;
  runtime.isVaultHydrated = true;
  uiHooks.render();
}

export function updateProfile(): void {
  if (!runtime.currentUser) return;
  const key = getActiveUserKey()!;

  if (!runtime.currentUser.avatar) {
    runtime.currentUser.avatar =
      localStorage.getItem('keepsafe_avatar_' + key) || (getUsers()[key] && getUsers()[key].avatar) || null;
  }
  if (!runtime.currentUser.avatarColor) {
    runtime.currentUser.avatarColor =
      localStorage.getItem('keepsafe_avatar_color_' + key) ||
      (getUsers()[key] && getUsers()[key].avatarColor) ||
      undefined;
  }

  const nameEl = document.getElementById('user-name-display');
  if (nameEl) nameEl.textContent = runtime.currentUser.name;

  const profileNameEl = document.getElementById('profile-name');
  if (profileNameEl) profileNameEl.textContent = runtime.currentUser.name || 'User';

  const headerProfileNameEl = document.getElementById('header-profile-name');
  if (headerProfileNameEl) headerProfileNameEl.textContent = runtime.currentUser.name || 'User';

  const initials =
    runtime.currentUser.name
      .split(' ')
      .map((p) => p[0])
      .join('')
      .slice(0, 2)
      .toUpperCase() || 'U';

  const avatarEl = document.getElementById('avatar-initials');
  if (avatarEl) {
    if (runtime.currentUser.avatar) {
      avatarEl.innerHTML =
        '<img src="' +
        runtime.currentUser.avatar +
        '" alt="Avatar" style="width:100%;height:100%;border-radius:50%;object-fit:cover;">';
      avatarEl.style.background = 'none';
    } else {
      avatarEl.innerHTML = initials;
      avatarEl.style.background =
        runtime.currentUser.avatarColor || 'linear-gradient(155deg,var(--brass-bright),var(--brass-dim))';
    }
  }

  const headerAvatar = document.getElementById('header-avatar-initials');
  if (headerAvatar) {
    if (runtime.currentUser.avatar) {
      headerAvatar.innerHTML =
        '<img src="' +
        runtime.currentUser.avatar +
        '" alt="Avatar" style="width:100%;height:100%;border-radius:50%;object-fit:cover;">';
      headerAvatar.style.background = 'none';
    } else {
      headerAvatar.innerHTML = initials;
      headerAvatar.style.background =
        runtime.currentUser.avatarColor || 'linear-gradient(155deg,var(--brass-bright),var(--brass-dim))';
    }
  }
}

/* ================= ACCOUNT & PROFILE MANAGEMENT ================= */
export function syncMobileNav(activeNav?: string): void {
  const mobAll = document.getElementById('mob-nav-all');
  const mobStarred = document.getElementById('mob-nav-starred');
  const mobProfile = document.getElementById('mob-nav-profile');
  if (!mobAll) return;

  if (activeNav === 'profile') {
    mobAll.classList.remove('active');
    mobStarred?.classList.remove('active');
    mobProfile?.classList.add('active');
    return;
  }

  mobProfile?.classList.remove('active');
  const isStarred = state.category === '__starred__';
  mobStarred?.classList.toggle('active', isStarred);
  mobAll.classList.toggle('active', !isStarred && state.category === '__all__');
}

export function openProfileModal(): void {
  if (!runtime.currentUser) return;
  const overlay = document.getElementById('profile-overlay');
  if (!overlay) return;

  runtime.tempAvatarData = runtime.currentUser.avatar || null;
  runtime.tempAvatarColor = runtime.currentUser.avatarColor || null;

  (document.getElementById('prof-input-name') as HTMLInputElement).value = runtime.currentUser.name || '';
  (document.getElementById('prof-input-email') as HTMLInputElement).value = runtime.currentUser.email || '';
  document.getElementById('modal-profile-header-name')!.textContent = runtime.currentUser.name || 'User';
  document.getElementById('prof-stat-count')!.textContent = (state.docs ? state.docs.length : 0) + ' files';
  document.getElementById('prof-error')!.textContent = '';

  const cloudEl = document.getElementById('prof-stat-cloud');
  if (cloudEl) {
    cloudEl.textContent = runtime.isCloudR2Available ? 'Cloudflare KV + R2 Online' : 'Cloudflare KV Online';
  }
  const alSel = document.getElementById('prof-autolock-select') as HTMLSelectElement | null;
  if (alSel) alSel.value = String(getAutoLockMinutes());
  refreshPasskeySettingsButton();
  renderDevicesList();

  renderModalAvatarPreview();
  overlay.classList.add('show');
  setBodyModalLock(true);
  syncMobileNav('profile');
}

export function closeProfileModal(): void {
  const overlay = document.getElementById('profile-overlay');
  if (overlay) overlay.classList.remove('show');
  setBodyModalLock(false);
  syncMobileNav();
}

export function renderModalAvatarPreview(): void {
  const preview = document.getElementById('modal-avatar-preview');
  if (!preview) return;
  const name =
    (document.getElementById('prof-input-name') as HTMLInputElement | null)?.value.trim() ||
    (runtime.currentUser ? runtime.currentUser.name : 'U');
  const initials =
    name
      .split(' ')
      .map((w) => w[0])
      .join('')
      .slice(0, 2)
      .toUpperCase() || 'U';

  if (runtime.tempAvatarData) {
    preview.innerHTML =
      '<img src="' +
      runtime.tempAvatarData +
      '" alt="Avatar" style="width:100%;height:100%;object-fit:cover;border-radius:50%;">';
  } else {
    preview.innerHTML = initials;
    preview.style.background =
      runtime.tempAvatarColor || 'linear-gradient(155deg, var(--brass-bright), var(--brass-dim))';
  }
}

export function handleAvatarUpload(event: Event): void {
  const input = event.target as HTMLInputElement;
  const file = input.files && input.files[0];
  if (!file) return;

  if (!file.type.startsWith('image/')) {
    showToast('Please select an image file', true);
    return;
  }

  const reader = new FileReader();
  reader.onload = (e) => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      const maxDim = 200;
      let width = img.width;
      let height = img.height;

      if (width > height) {
        if (width > maxDim) {
          height = Math.round((height * maxDim) / width);
          width = maxDim;
        }
      } else {
        if (height > maxDim) {
          width = Math.round((width * maxDim) / height);
          height = maxDim;
        }
      }

      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(img, 0, 0, width, height);
      runtime.tempAvatarData = canvas.toDataURL('image/jpeg', 0.85);
      renderModalAvatarPreview();
      showToast('Picture loaded! Click Save to apply.');
    };
    img.src = String(e.target?.result || '');
  };
  reader.readAsDataURL(file);
}

export function removeAvatarPicture(): void {
  runtime.tempAvatarData = null;
  renderModalAvatarPreview();
  showToast('Picture removed. Avatar set to initials.');
}

export function setAvatarColor(color: string): void {
  runtime.tempAvatarColor = color;
  runtime.tempAvatarData = null;
  renderModalAvatarPreview();
}

export async function saveProfileChanges(): Promise<void> {
  if (!runtime.currentUser) return;
  const newName = (document.getElementById('prof-input-name') as HTMLInputElement).value.trim();
  const newEmail = (document.getElementById('prof-input-email') as HTMLInputElement).value.trim();
  const errEl = document.getElementById('prof-error')!;
  const btn = document.getElementById('btn-save-profile')!;

  if (!newName || newName.length < 2) {
    errEl.textContent = 'Name must be at least 2 characters.';
    return;
  }
  errEl.textContent = '';
  btn.classList.add('loading');

  const oldKey = getActiveUserKey()!;
  const newKey = userKey(newName);
  const users = getUsers();
  const cloudCfg = getCloudConfig();

  if (newKey !== oldKey) {
    if (users[newKey]) {
      errEl.textContent = 'That account name is already taken.';
      btn.classList.remove('loading');
      return;
    }
    try {
      const takenInCloud = await checkCloudflareAccountExists(cloudCfg, newKey);
      if (takenInCloud) {
        errEl.textContent = 'That account name is already taken.';
        btn.classList.remove('loading');
        return;
      }
    } catch {}
  }

  runtime.currentUser.name = newName;
  runtime.currentUser.email = newEmail;
  runtime.currentUser.avatar = runtime.tempAvatarData || null;
  runtime.currentUser.avatarColor = runtime.tempAvatarColor || undefined;
  runtime.currentUser._key = newKey;

  if (runtime.currentUser.avatar) {
    localStorage.setItem('keepsafe_avatar_' + newKey, runtime.currentUser.avatar);
    if (newKey !== oldKey) localStorage.removeItem('keepsafe_avatar_' + oldKey);
  } else {
    localStorage.removeItem('keepsafe_avatar_' + oldKey);
    localStorage.removeItem('keepsafe_avatar_' + newKey);
  }

  if (runtime.currentUser.avatarColor) {
    localStorage.setItem('keepsafe_avatar_color_' + newKey, runtime.currentUser.avatarColor);
    if (newKey !== oldKey) localStorage.removeItem('keepsafe_avatar_color_' + oldKey);
  }

  if (newKey !== oldKey) {
    // Migrate local IndexedDB docs, trash, folders, tombstones, and remember-me key
    const oldDocs = (await dbGetAllDocs(oldKey, runtime.currentUser.passHash)) || [];
    for (const doc of oldDocs) {
      doc.userKey = newKey;
      doc.kvStored = false;
      doc.kvSyncedHash = undefined;
      doc.kvChunkCount = undefined;
      await dbPutDoc(doc, runtime.currentUser.passHash);
    }
    state.docs = (state.docs || []).map((doc) => ({
      ...doc,
      userKey: newKey,
      kvStored: false,
      kvSyncedHash: undefined,
      kvChunkCount: undefined,
    }));

    const oldTrashIdb = (await dbGetAllDocs('__trash__' + oldKey, runtime.currentUser.passHash)) || [];
    for (const t of oldTrashIdb) {
      await dbPutDoc({ ...t, userKey: '__trash__' + newKey }, runtime.currentUser.passHash);
    }
    try {
      const oldTrashLs = localStorage.getItem('keepsafe_trash_' + oldKey);
      if (oldTrashLs) {
        localStorage.setItem('keepsafe_trash_' + newKey, oldTrashLs);
        localStorage.removeItem('keepsafe_trash_' + oldKey);
      }
      const oldFolders = localStorage.getItem('keepsafe_folders_' + oldKey);
      if (oldFolders) {
        localStorage.setItem('keepsafe_folders_' + newKey, oldFolders);
        localStorage.removeItem('keepsafe_folders_' + oldKey);
      }
      const oldDeleted = localStorage.getItem('keepsafe_deleted_ids_' + oldKey);
      if (oldDeleted) {
        localStorage.setItem('keepsafe_deleted_ids_' + newKey, oldDeleted);
        localStorage.removeItem('keepsafe_deleted_ids_' + oldKey);
      }
    } catch {}
    if (localStorage.getItem(LS_REMEMBER) === oldKey) {
      localStorage.setItem(LS_REMEMBER, newKey);
    }
    delete users[oldKey];
    runtime.cloudVaultRev = 0;
    runtime.cloudSyncVerified = true;
    runtime.vaultHasPendingLocalChanges = true;
  }

  users[newKey] = runtime.currentUser;
  saveUsers(users);
  sessionStorage.setItem(LS_SESSION, newKey);

  updateProfile();
  closeProfileModal();
  btn.classList.remove('loading');
  showToast('Profile updated!');

  if (isCloudConfigured(cloudCfg) && (cloudCfg.autosync !== false || newKey !== oldKey)) {
    void syncVaultToCloud(true, { force: newKey !== oldKey });
  }
}

/* ================= AUTO-LOCK TIMER & BIOMETRIC PASSKEY UNLOCK ================= */
export function getAutoLockMinutes(): number {
  const raw = Number(localStorage.getItem(LS_AUTOLOCK_MIN) || '0');
  return [0, 5, 15, 30].includes(raw) ? raw : 0;
}

export function saveAutoLockSetting(mins: number | string): void {
  const val = Number(mins || 0);
  localStorage.setItem(LS_AUTOLOCK_MIN, String(val));
  setupAutoLockTimer();
  showToast(val > 0 ? `Auto-lock set to ${val} minute(s)` : 'Auto-lock disabled');
}

export function resetAutoLockCountdown(): void {
  if (runtime.autoLockTimerId) {
    clearTimeout(runtime.autoLockTimerId);
    runtime.autoLockTimerId = null;
  }
  const mins = getAutoLockMinutes();
  if (!runtime.currentUser || mins <= 0) return;
  runtime.autoLockTimerId = setTimeout(() => {
    if (runtime.currentUser) {
      lockVault();
      showToast('Vault locked after ' + mins + ' minute(s) of inactivity');
    }
  }, mins * 60 * 1000);
}

export function setupAutoLockTimer(): void {
  if (!runtime.autoLockListenersBound) {
    runtime.autoLockListenersBound = true;
    ['mousemove', 'keydown', 'touchstart', 'click'].forEach((ev) => {
      window.addEventListener(ev, resetAutoLockCountdown, { passive: true });
    });
  }
  resetAutoLockCountdown();
}

export function stopAutoLockTimer(): void {
  if (runtime.autoLockTimerId) {
    clearTimeout(runtime.autoLockTimerId);
    runtime.autoLockTimerId = null;
  }
}

export function getStoredPasskeyMap(): Record<string, any> {
  try {
    return JSON.parse(localStorage.getItem(LS_PASSKEY_CREDS) || '{}');
  } catch {
    return {};
  }
}

export function refreshPasskeyLoginButton(): void {
  const btn = document.getElementById('btn-passkey-login');
  if (!btn) return;
  const creds = getStoredPasskeyMap();
  const hasAny = !!window.PublicKeyCredential && Object.keys(creds).length > 0;
  btn.style.display = hasAny ? 'inline-flex' : 'none';
}

export function refreshPasskeySettingsButton(): void {
  const btn = document.getElementById('btn-passkey-toggle') as HTMLButtonElement | null;
  if (!btn || !runtime.currentUser) return;
  if (!window.PublicKeyCredential) {
    btn.textContent = 'Unsupported';
    btn.disabled = true;
    return;
  }
  const key = getActiveUserKey()!;
  const creds = getStoredPasskeyMap();
  btn.disabled = false;
  btn.textContent = creds[key] ? 'Remove Passkey' : 'Enable Passkey';
}

export async function togglePasskeyEnrollment(): Promise<void> {
  if (!runtime.currentUser || !window.PublicKeyCredential) {
    showToast('Passkeys require HTTPS and a supported browser', true);
    return;
  }
  const key = getActiveUserKey()!;
  const creds = getStoredPasskeyMap();
  if (creds[key]) {
    delete creds[key];
    localStorage.setItem(LS_PASSKEY_CREDS, JSON.stringify(creds));
    refreshPasskeySettingsButton();
    refreshPasskeyLoginButton();
    showToast('Passkey removed from this device');
    return;
  }
  try {
    const challenge = crypto.getRandomValues(new Uint8Array(32));
    const userIdBytes = new TextEncoder().encode(key).slice(0, 32);
    const cred = (await navigator.credentials.create({
      publicKey: {
        challenge,
        rp: { name: 'Safira Vault', id: window.location.hostname || 'localhost' },
        user: { id: userIdBytes, name: runtime.currentUser.name, displayName: runtime.currentUser.name },
        pubKeyCredParams: [
          { type: 'public-key', alg: -7 },
          { type: 'public-key', alg: -257 },
        ],
        authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required' },
        timeout: 60000,
      },
    })) as PublicKeyCredential | null;
    if (!cred) throw new Error('Passkey creation cancelled');
    creds[key] = {
      credId: await bufferToBase64(cred.rawId),
      userKey: key,
      name: runtime.currentUser.name,
      createdAt: new Date().toISOString(),
    };
    localStorage.setItem(LS_PASSKEY_CREDS, JSON.stringify(creds));
    refreshPasskeySettingsButton();
    refreshPasskeyLoginButton();
    showToast('Biometric / Passkey unlock enabled on this device!');
  } catch (err: any) {
    showToast('Could not set up Passkey: ' + (err.message || 'Cancelled'), true);
  }
}

export async function unlockWithPasskey(): Promise<void> {
  if (!window.PublicKeyCredential) {
    showToast('Passkeys are not supported in this browser', true);
    return;
  }
  const creds = getStoredPasskeyMap();
  const typedName = ((document.getElementById('login-name') as HTMLInputElement | null)?.value || '').trim();
  const targetEntry =
    typedName && creds[userKey(typedName)]
      ? creds[userKey(typedName)]
      : creds[Object.keys(creds)[0]];
  if (!targetEntry) {
    showToast('No enrolled Passkey found — log in with password first', true);
    return;
  }
  const users = getUsers();
  const userObj = users[targetEntry.userKey];
  if (!userObj) {
    showToast('Local vault account missing — log in with password to restore from Cloud', true);
    return;
  }
  try {
    const rawIdBuf = await base64ToBuffer(targetEntry.credId);
    const assertion = await navigator.credentials.get({
      publicKey: {
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        allowCredentials: [{ type: 'public-key', id: rawIdBuf as BufferSource }],
        userVerification: 'required',
        timeout: 60000,
      },
    });
    if (!assertion) throw new Error('Verification cancelled');
    runtime.currentUser = userObj;
    runtime.currentUser._key = targetEntry.userKey;
    sessionStorage.setItem(LS_SESSION, targetEntry.userKey);
    if ((document.getElementById('remember-me') as HTMLInputElement | null)?.checked) {
      localStorage.setItem(LS_REMEMBER, targetEntry.userKey);
    }
    await enterApp();
    showToast('Unlocked via Passkey — welcome back, ' + userObj.name + '!');
  } catch {
    const errEl = document.getElementById('login-error');
    if (errEl) errEl.textContent = 'Passkey verification failed or cancelled.';
  }
}

/* ================= PWA & PLATFORM BRIDGE ================= */
export function setupPwaListeners(): void {
  window.addEventListener('beforeinstallprompt', (e) => {
    const installBtn = document.getElementById('pwa-install-btn');
    const sidebarInstall = document.getElementById('sidebar-install-item');
    if (!installBtn && !sidebarInstall) return;
    e.preventDefault();
    runtime.deferredPrompt = e;
    const isStandalone =
      window.matchMedia('(display-mode: standalone)').matches || (window.navigator as any).standalone;
    const isElectron = (window as any).electronAPI && (window as any).electronAPI.isElectron;
    if (!isStandalone && !isElectron) {
      if (installBtn) installBtn.style.display = 'inline-flex';
      if (sidebarInstall) sidebarInstall.style.display = 'flex';
    }
  });

  window.addEventListener('appinstalled', () => {
    runtime.deferredPrompt = null;
    const installBtn = document.getElementById('pwa-install-btn');
    if (installBtn) installBtn.style.display = 'none';
    const sidebarInstall = document.getElementById('sidebar-install-item');
    if (sidebarInstall) sidebarInstall.style.display = 'none';
    showToast('Safira installed!');
  });
}

export async function triggerPwaInstall(): Promise<void> {
  if (runtime.deferredPrompt) {
    runtime.deferredPrompt.prompt();
    const { outcome } = await runtime.deferredPrompt.userChoice;
    if (outcome === 'accepted') {
      showToast('App installed successfully!');
    }
    runtime.deferredPrompt = null;
    const installBtn = document.getElementById('pwa-install-btn');
    if (installBtn) installBtn.style.display = 'none';
    const sidebarInstall = document.getElementById('sidebar-install-item');
    if (sidebarInstall) sidebarInstall.style.display = 'none';
  } else {
    alert(
      'To install on your device:\n\n• Android Chrome: Tap the three dots (⋮) and choose "Install app" or "Add to Home screen".\n• iPhone / iPad Safari: Tap the Share button and choose "Add to Home Screen".\n• Windows Edge/Chrome: Click the Install icon in the address bar.'
    );
  }
}

export function checkPlatform(): void {
  if ((window as any).electronAPI && (window as any).electronAPI.isElectron) {
    document.body.classList.add('is-desktop-app');
    const brand = document.querySelector('.brand-name');
    if (brand && !brand.querySelector('.platform-pill')) {
      const pill = document.createElement('span');
      pill.className = 'platform-pill';
      pill.textContent = 'DESKTOP';
      brand.appendChild(pill);
    }
  }
}

export function registerServiceWorker(): void {
  if ('serviceWorker' in navigator && window.location.protocol.startsWith('http')) {
    window.addEventListener('load', () => {
      navigator.serviceWorker
        .register('./sw.js?v=16')
        .then((reg) => {
          reg.update().catch(() => {});
        })
        .catch(() => {});
    });
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!sessionStorage.getItem('safira_sw_v16_reloaded')) {
        sessionStorage.setItem('safira_sw_v16_reloaded', '1');
        window.location.reload();
      }
    });
  }
}

/* ================= LOGGED-IN DEVICES & SESSION MANAGEMENT ================= */
export function getOrCreateDeviceId(): string {
  try {
    let id = localStorage.getItem(LS_DEVICE_ID);
    if (!id) {
      const rand = crypto.getRandomValues(new Uint8Array(8));
      id = 'dev_' + Array.from(rand).map((b) => b.toString(16).padStart(2, '0')).join('');
      localStorage.setItem(LS_DEVICE_ID, id);
    }
    return id;
  } catch {
    return 'dev_session';
  }
}

export function getCurrentDeviceInfo(): { os: string; browser: string; label: string } {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent || '' : '';
  const os = /iPhone/i.test(ua)
    ? 'iPhone'
    : /iPad/i.test(ua)
      ? 'iPad'
      : /Android/i.test(ua)
        ? 'Android'
        : /Mac OS X/i.test(ua)
          ? 'macOS'
          : /Windows/i.test(ua)
            ? 'Windows'
            : /Linux/i.test(ua)
              ? 'Linux'
              : 'Device';
  const browser = /Edg\//i.test(ua)
    ? 'Edge'
    : /Chrome\//i.test(ua) && !/Edg\//i.test(ua)
      ? 'Chrome'
      : /Firefox\//i.test(ua)
        ? 'Firefox'
        : /Safari\//i.test(ua) && !/Chrome\//i.test(ua)
          ? 'Safari'
          : 'Browser';
  return { os, browser, label: `${os} · ${browser}` };
}

export function registerCurrentDevice(user: any): void {
  if (!user) return;
  const devId = getOrCreateDeviceId();
  const info = getCurrentDeviceInfo();
  const now = new Date().toISOString();
  const list = Array.isArray(user.devices) ? [...user.devices] : [];
  const idx = list.findIndex((d: any) => d && d.id === devId);
  if (idx >= 0) {
    list[idx] = { ...list[idx], ...info, lastActiveAt: now };
  } else {
    list.unshift({ id: devId, ...info, createdAt: now, lastActiveAt: now });
  }
  user.devices = list.slice(0, 15);
  const key = user._key || userKey(user.name);
  const users = getUsers();
  if (users[key]) {
    users[key].devices = user.devices;
    saveUsers(users);
  }
}

export function renderDevicesList(): void {
  const host = document.getElementById('prof-devices-list');
  if (!host || !runtime.currentUser) return;
  const currentId = getOrCreateDeviceId();
  const devices = Array.isArray(runtime.currentUser.devices) ? runtime.currentUser.devices : [];
  if (devices.length === 0) {
    host.innerHTML = '<div style="font-size:12px; color:var(--text-dim);">No active devices recorded yet.</div>';
    return;
  }
  host.innerHTML = devices
    .map((d) => {
      const isCurrent = d.id === currentId;
      const lastStr = d.lastActiveAt ? new Date(d.lastActiveAt).toLocaleString() : 'Active';
      return `
        <div class="cs-device-row">
          <div style="min-width:0;">
            <div style="font-size:12.5px; font-weight:600; color:var(--text);">${d.label || 'Device'}${
              isCurrent ? ' <span class="cs-device-this">This device</span>' : ''
            }</div>
            <div style="font-size:11px; color:var(--text-dim);">${lastStr}</div>
          </div>
          ${
            isCurrent
              ? ''
              : `<button type="button" class="btn btn-ghost" style="padding:3px 8px; font-size:11px; color:var(--bad);" onclick="revokeDevice('${d.id}')">Sign out</button>`
          }
        </div>`;
    })
    .join('');
}

export function revokeDevice(deviceId: string): void {
  if (!runtime.currentUser || !deviceId) return;
  const revoked = Array.isArray(runtime.currentUser.revokedDeviceIds)
    ? [...runtime.currentUser.revokedDeviceIds]
    : [];
  if (!revoked.includes(deviceId)) revoked.push(deviceId);
  runtime.currentUser.revokedDeviceIds = revoked.slice(-50);
  runtime.currentUser.devices = (runtime.currentUser.devices || []).filter((d) => d.id !== deviceId);
  const key = getActiveUserKey();
  if (key) {
    const users = getUsers();
    if (users[key]) {
      users[key].devices = runtime.currentUser.devices;
      users[key].revokedDeviceIds = runtime.currentUser.revokedDeviceIds;
      saveUsers(users);
    }
  }
  renderDevicesList();
  showToast('Device signed out (takes effect on its next sync).');
  void syncVaultToCloud(true);
}

export function revokeOtherDevices(): void {
  if (!runtime.currentUser) return;
  const currentId = getOrCreateDeviceId();
  const others = (runtime.currentUser.devices || []).filter((d) => d.id !== currentId);
  if (others.length === 0) {
    showToast('No other logged-in devices found.');
    return;
  }
  const revoked = Array.isArray(runtime.currentUser.revokedDeviceIds)
    ? [...runtime.currentUser.revokedDeviceIds]
    : [];
  for (const d of others) {
    if (d.id && !revoked.includes(d.id)) revoked.push(d.id);
  }
  runtime.currentUser.revokedDeviceIds = revoked.slice(-50);
  runtime.currentUser.devices = (runtime.currentUser.devices || []).filter((d) => d.id === currentId);
  const key = getActiveUserKey();
  if (key) {
    const users = getUsers();
    if (users[key]) {
      users[key].devices = runtime.currentUser.devices;
      users[key].revokedDeviceIds = runtime.currentUser.revokedDeviceIds;
      saveUsers(users);
    }
  }
  renderDevicesList();
  showToast(`Signed out ${others.length} other device${others.length === 1 ? '' : 's'}.`);
  void syncVaultToCloud(true);
}

uiHooks.enterApp = enterApp;
uiHooks.showLogin = showLogin;
uiHooks.lockVault = lockVault;
