import { Capacitor, CapacitorCookies, CapacitorHttp, registerPlugin } from '@capacitor/core';
import { Clipboard } from '@capacitor/clipboard';
import {
  credentialKeyOf,
  extractTargetSessionCookie,
  normalizeAndValidateServerUrl,
} from './core.js';

const SecureVault = registerPlugin('SecureVault');

const LEGACY_PROFILES_KEY = 'egg_mobile_profiles_v1';
const PROFILES_KEY = 'egg_mobile_profiles_v2';
const ACTIVE_ID_KEY = 'egg_mobile_active_id_v1';
const THEME_KEY = 'egg_mobile_theme_v1';
const LOCKED_IDS_KEY = 'egg_mobile_locked_ids_v1';

// 会话绑定 (profileId::origin) -> "gw_admin=..."
const sessionCookies = new Map();
// CSRF 令牌绑定 (profileId::origin) -> "<gw_csrf_value>"
const sessionCsrfTokens = new Map();
// 内存凭据严格绑定 (profileId::origin) -> { password, portal }
const memorySecrets = new Map();
// 单主机并发登录合并: (profileId::origin) -> Promise<object>
const inFlightLogins = new Map();
// 认证代数：每次退出/删除/换址递增，阻断在途旧登录回写会话
const authGeneration = new Map();
// 内存态锁定兜底（与 localStorage 持久化锁双保险，防止存储异常时锁失效）
const memoryLockedIds = new Set();

// 仅用于 Node 离线自动化回归测试注入模拟传输层与持久化 Keystore/Storage
let _testTransport = null;
let _testNativeOverride = null;
let _testVaultOverride = null;
let _testStorageOverride = null;

function storage() {
  if (_testStorageOverride) return _testStorageOverride;
  return typeof localStorage !== 'undefined' ? localStorage : null;
}

function vaultPlugin() {
  if (_testVaultOverride) return _testVaultOverride;
  return SecureVault;
}

function readLockedSet() {
  const s = new Set(memoryLockedIds);
  try {
    const st = storage();
    const raw = st ? st.getItem(LOCKED_IDS_KEY) : null;
    const arr = raw ? JSON.parse(raw) : [];
    if (Array.isArray(arr)) {
      for (const id of arr) s.add(String(id));
    }
  } catch {}
  return s;
}

function writeLockedSet(setObj) {
  try {
    const st = storage();
    if (st) st.setItem(LOCKED_IDS_KEY, JSON.stringify(Array.from(setObj)));
  } catch {}
}

function persistLockHost(profileId) {
  const pid = String(profileId);
  memoryLockedIds.add(pid);
  const s = readLockedSet();
  s.add(pid);
  writeLockedSet(s);
}

function persistUnlockHost(profileId) {
  const pid = String(profileId);
  memoryLockedIds.delete(pid);
  const s = readLockedSet();
  s.delete(pid);
  writeLockedSet(s);
}

export function __setTestHooks({
  transport = null,
  isNative = null,
  vault = null,
  mockStorage = null,
  clearMemoryOnly = false,
} = {}) {
  if (!clearMemoryOnly) {
    _testTransport = transport;
    _testNativeOverride = isNative;
    _testVaultOverride = vault;
    _testStorageOverride = mockStorage;
  }
  sessionCookies.clear();
  sessionCsrfTokens.clear();
  memorySecrets.clear();
  inFlightLogins.clear();
  authGeneration.clear();
  memoryLockedIds.clear();
}

function nextAuthGen(profileId) {
  const next = (authGeneration.get(profileId) || 0) + 1;
  authGeneration.set(profileId, next);
  return next;
}

function currentAuthGen(profileId) {
  return authGeneration.get(profileId) || 0;
}

export function isHostLocked(profileId) {
  return readLockedSet().has(String(profileId || ''));
}

export function isNativeApp() {
  if (typeof _testNativeOverride === 'boolean') return _testNativeOverride;
  return Capacitor.isNativePlatform();
}

function safeVaultKey(profileId, origin) {
  return 'cred_' + encodeURIComponent(credentialKeyOf(profileId, origin));
}

export function migrateLegacyPlaintextStorage() {
  try {
    const rawOld = localStorage.getItem(LEGACY_PROFILES_KEY);
    if (!rawOld) return;
    const oldList = JSON.parse(rawOld);
    const curList = loadProfiles();
    if (Array.isArray(oldList) && curList.length === 0) {
      const migrated = [];
      for (const item of oldList) {
        if (!item || !item.url) continue;
        try {
          const parsed = normalizeAndValidateServerUrl(item.url, { allowPrivateHttp: true });
          migrated.push({
            id: String(item.id || 'h_' + Date.now().toString(36)),
            name: String(item.name || 'Egg Relay'),
            baseUrl: parsed.baseUrl,
            hasPortal: Boolean(parsed.portal),
            allowPrivateHttp: Boolean(parsed.isHttp && parsed.isPrivate),
            rememberSecret: false,
          });
        } catch {
          // 跳过非法旧条目
        }
      }
      if (migrated.length) saveProfiles(migrated);
    }
    localStorage.removeItem(LEGACY_PROFILES_KEY);
  } catch {
    try {
      localStorage.removeItem(LEGACY_PROFILES_KEY);
    } catch {}
  }
}

export function loadProfiles() {
  try {
    const st = storage();
    const raw = st ? st.getItem(PROFILES_KEY) : null;
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

export function saveProfiles(list) {
  const st = storage();
  if (!st) return;
  const sanitized = (list || []).map((p) => ({
    id: String(p.id),
    name: String(p.name || 'Egg Relay'),
    baseUrl: String(p.baseUrl || ''),
    hasPortal: Boolean(p.hasPortal),
    allowPrivateHttp: Boolean(p.allowPrivateHttp),
    rememberSecret: Boolean(p.rememberSecret),
  }));
  st.setItem(PROFILES_KEY, JSON.stringify(sanitized));
}

export function getActiveProfileId() {
  const st = storage();
  return st ? st.getItem(ACTIVE_ID_KEY) || '' : '';
}

export function setActiveProfileId(id) {
  const st = storage();
  if (st) st.setItem(ACTIVE_ID_KEY, id || '');
}

export function getActiveProfile() {
  const list = loadProfiles();
  const id = getActiveProfileId();
  return list.find((p) => p.id === id) || list[0] || null;
}

export function loadTheme() {
  return localStorage.getItem(THEME_KEY) || 'dark';
}

export function saveTheme(theme) {
  localStorage.setItem(THEME_KEY, theme);
  document.documentElement.setAttribute('data-theme', theme);
}

/**
 * 凭据严格按 (profileId, origin) 存储，绝不跨源复用。
 */
export async function setHostSecret(
  profileId,
  origin,
  { password = '', portal = '' },
  { rememberInKeystore = false } = {}
) {
  const ckey = credentialKeyOf(profileId, origin);
  const clean = { password: String(password || ''), portal: String(portal || '') };
  memorySecrets.set(ckey, clean);
  if (isNativeApp()) {
    const vkey = safeVaultKey(profileId, origin);
    const vp = vaultPlugin();
    if (rememberInKeystore && clean.password) {
      await vp.setSecret({ key: vkey, value: JSON.stringify(clean) });
    } else {
      await vp.removeSecret({ key: vkey }).catch(() => {});
    }
  }
}

export async function getHostSecret(profile, originOverride = null) {
  if (!profile) return null;
  // 显式退出锁定状态下，严禁读取任何残留内存或 Keystore 凭据（含同源编辑）
  if (isHostLocked(profile.id)) return null;
  const origin = String(originOverride || profile.baseUrl || '');
  if (!origin) return null;
  const ckey = credentialKeyOf(profile.id, origin);
  const mem = memorySecrets.get(ckey);
  if (mem && mem.password) return mem;

  if (profile.rememberSecret && isNativeApp()) {
    try {
      const res = await vaultPlugin().getSecret({ key: safeVaultKey(profile.id, origin) });
      if (res && res.value) {
        const parsed = JSON.parse(res.value);
        if (parsed && parsed.password) {
          const clean = {
            password: String(parsed.password),
            portal: String(parsed.portal || ''),
          };
          memorySecrets.set(ckey, clean);
          return clean;
        }
      }
    } catch {
      return null;
    }
  }
  return null;
}

async function clearNativeCookiesForOrigin(origin) {
  if (!isNativeApp() || _testTransport) return;
  try {
    if (origin) {
      await CapacitorCookies.clearCookies({ url: origin });
    }
    // 防御同域异端口在全局 CookieManager 中的串台
    await CapacitorCookies.clearAllCookies();
  } catch {}
}

export async function clearHostSession(
  profileId,
  { origin = null, wipeMemorySecret = true, wipeKeystoreSecret = false } = {}
) {
  nextAuthGen(profileId);
  const prefix = origin ? credentialKeyOf(profileId, origin) : `${profileId}::`;
  const match = (k) => (origin ? k === prefix : k.startsWith(prefix));

  for (const k of Array.from(sessionCookies.keys())) {
    if (match(k)) sessionCookies.delete(k);
  }
  for (const k of Array.from(sessionCsrfTokens.keys())) {
    if (match(k)) sessionCsrfTokens.delete(k);
  }
  for (const k of Array.from(inFlightLogins.keys())) {
    if (match(k)) inFlightLogins.delete(k);
  }
  if (wipeMemorySecret) {
    for (const k of Array.from(memorySecrets.keys())) {
      if (match(k)) memorySecrets.delete(k);
    }
  }
  let vaultCleanupError = null;
  if (wipeKeystoreSecret && isNativeApp()) {
    const vp = vaultPlugin();
    if (origin) {
      try {
        await vp.removeSecret({ key: safeVaultKey(profileId, origin) });
      } catch (err) {
        vaultCleanupError = err;
      }
    }
    try {
      await vp.removeSecret({ key: `cred_${profileId}` });
    } catch {}
  }
  await clearNativeCookiesForOrigin(origin);
  return { vaultCleanupError };
}

export function hasActiveSession(profile) {
  if (!profile || isHostLocked(profile.id)) return false;
  const skey = credentialKeyOf(profile.id, profile.baseUrl);
  if (isNativeApp()) {
    return Boolean(sessionCookies.get(skey));
  }
  return Boolean(memorySecrets.get(skey));
}

export async function copyText(text) {
  try {
    if (isNativeApp() && !_testTransport) {
      await Clipboard.write({ string: String(text || '') });
      return true;
    }
  } catch {}
  try {
    await navigator.clipboard.writeText(String(text || ''));
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = String(text || '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    return true;
  }
}

export async function rawRequest(url, { method = 'GET', headers = {}, body = null, timeoutMs = 15000 } = {}) {
  if (_testTransport) {
    return _testTransport(url, { method, headers, body, timeoutMs });
  }
  if (isNativeApp()) {
    const reqHeaders = { ...headers };
    const opts = {
      url,
      method,
      headers: reqHeaders,
      connectTimeout: 10000,
      readTimeout: timeoutMs,
      disableRedirects: true,
    };
    if (body !== null && body !== undefined) {
      opts.data = body;
      if (!reqHeaders['Content-Type'] && !reqHeaders['content-type']) {
        reqHeaders['Content-Type'] = 'application/json';
      }
    }
    const res = await CapacitorHttp.request(opts);
    return {
      status: Number(res.status || 0),
      data: res.data,
      headers: res.headers || {},
    };
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const init = {
      method,
      headers: { ...headers },
      credentials: 'include',
      redirect: 'manual',
      signal: ctrl.signal,
    };
    if (body !== null && body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = typeof body === 'string' ? body : JSON.stringify(body);
    }
    const resp = await fetch(url, init);
    if (resp.type === 'opaqueredirect' || (resp.status >= 300 && resp.status < 400)) {
      throw new Error('管理请求被重定向，已按安全策略拦截（请检查是否填错了入口地址）');
    }
    let data = null;
    const ct = (resp.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('application/json')) {
      data = await resp.json().catch(() => null);
    } else {
      data = await resp.text().catch(() => '');
    }
    return { status: resp.status, data, headers: {} };
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new Error('请求超时，请检查网络或服务器状态');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function assertValidJsonObject(res, contextLabel) {
  if (res.status >= 300 && res.status < 400) {
    throw new Error(`${contextLabel}被重定向 (HTTP ${res.status})，已拦截`);
  }
  if (res.status < 200 || res.status >= 300) {
    const msg =
      (res.data && typeof res.data === 'object' && (res.data.message || (res.data.error && res.data.error.message))) ||
      `${contextLabel}失败 (HTTP ${res.status})`;
    const e = new Error(msg);
    e.status = res.status;
    throw e;
  }
  if (!res.data || typeof res.data !== 'object') {
    throw new Error(`${contextLabel}返回非 JSON 响应，请确认连接的是 Egg Relay 管理入口`);
  }
  if (res.data.success === false) {
    const msg = res.data.message || (res.data.error && res.data.error.message) || `${contextLabel}返回失败`;
    const e = new Error(msg);
    e.status = res.status;
    throw e;
  }
  return res.data;
}

/**
 * 执行登录并用受保护只读接口 /__gateway/health 核验真实身份；
 * 仅在 health 核验通过且未在途退出（authGeneration 未变）时才提交会话 Cookie。
 */
export async function loginProfile(profile, explicitSecret = null) {
  const checked = normalizeAndValidateServerUrl(profile.baseUrl, {
    allowPrivateHttp: Boolean(profile.allowPrivateHttp),
  });
  const skey = credentialKeyOf(profile.id, checked.origin);

  // 若用户已显式退出登录（持久化锁定），未提供新输入凭据时绝对禁止静默自动复登
  if (!explicitSecret && isHostLocked(profile.id)) {
    const e = new Error('已退出登录，请点击解锁重新输入密码');
    e.code = 'NEED_PASSWORD';
    throw e;
  }

  if (!explicitSecret && inFlightLogins.has(skey)) {
    return inFlightLogins.get(skey);
  }

  const startGen = currentAuthGen(profile.id);

  const task = (async () => {
    const secret = explicitSecret || (await getHostSecret(profile, checked.origin));
    if (!secret || !secret.password) {
      const e = new Error('需要输入管理员密码以解锁当前主机');
      e.code = 'NEED_PASSWORD';
      throw e;
    }

    const payload = { password: secret.password };
    if (secret.portal) payload.portal = secret.portal;

    const res = await rawRequest(`${checked.baseUrl}/__gateway/login`, {
      method: 'POST',
      body: payload,
    });
    if (res.status === 404) {
      throw new Error(
        '找不到管理后台 (404)：请确认没填成给朋友用的域名；如果你在 Cloudflare 起了自定义前缀（不是 admin），请在服务器配置加上 GATEWAY_ADMIN_SLUG=你的前缀 后重启，或直接改用 admin 前缀。'
      );
    }
    const data = assertValidJsonObject(res, '登录');
    if (data.success !== true) {
      throw new Error(data.message || '登录未返回 success=true，已拒绝');
    }

    let candidateCookie = '';
    let candidateCsrf = '';
    if (isNativeApp()) {
      const ck = extractTargetSessionCookie(res.headers, 'gw_admin');
      if (!ck.found || ck.cleared || !ck.cookie) {
        throw new Error('登录响应缺少有效 gw_admin 会话 Cookie，请确认服务器版本与入口配置');
      }
      candidateCookie = ck.cookie;
      const csrf = extractTargetSessionCookie(res.headers, 'gw_csrf');
      if (csrf.found && !csrf.cleared && csrf.cookie) {
        const eqIdx = csrf.cookie.indexOf('=');
        candidateCsrf = eqIdx >= 0 ? csrf.cookie.slice(eqIdx + 1).trim() : '';
      }
    }

    // 先用候选 Cookie 核验受保护只读接口，核验成功前绝不写入 sessionCookies
    const hHeaders = candidateCookie ? { Cookie: candidateCookie } : {};
    const hRes = await rawRequest(`${checked.baseUrl}/__gateway/health`, {
      method: 'GET',
      headers: hHeaders,
    });
    assertValidJsonObject(hRes, '身份核验');

    // 核验期间若用户点击了退出登录或删除主机，禁止在途登录回写会话
    if (currentAuthGen(profile.id) !== startGen) {
      const e = new Error('登录期间已退出或切换主机，会话已作废');
      e.code = 'NEED_PASSWORD';
      throw e;
    }

    if (candidateCookie) {
      sessionCookies.set(skey, candidateCookie);
    }
    if (candidateCsrf) {
      sessionCsrfTokens.set(skey, candidateCsrf);
    } else {
      sessionCsrfTokens.delete(skey);
    }
    persistUnlockHost(profile.id);
    return data;
  })();

  if (!explicitSecret) {
    inFlightLogins.set(skey, task);
  }
  try {
    return await task;
  } finally {
    if (inFlightLogins.get(skey) === task) {
      inFlightLogins.delete(skey);
    }
  }
}

/**
 * 显式退出即忘记：
 * 1. 先持久化锁定并将该主机 rememberSecret 置为 false 落盘；
 * 2. 清理内存密码、会话 Cookie、Keystore 凭据与原生 CookieManager；
 * 3. 若 Keystore 清理失败，保持持久化锁定并返回 warning 提示用户。
 */
export async function logoutProfile(profile) {
  if (!profile) return { ok: true, warning: '' };
  persistLockHost(profile.id);

  // 先持久化关闭 rememberSecret，避免任何重启或异常导致自动恢复
  const list = loadProfiles();
  const idx = list.findIndex((x) => x.id === profile.id);
  if (idx >= 0) {
    list[idx].rememberSecret = false;
    saveProfiles(list);
  }
  profile.rememberSecret = false;

  const checkedOrigin = String(profile.baseUrl || '');
  const skey = credentialKeyOf(profile.id, checkedOrigin);
  const ck = sessionCookies.get(skey);
  const csrf = sessionCsrfTokens.get(skey);

  const { vaultCleanupError } = await clearHostSession(profile.id, {
    origin: checkedOrigin || null,
    wipeMemorySecret: true,
    wipeKeystoreSecret: true,
  });

  if (checkedOrigin && ck) {
    const logoutHeaders = {
      Cookie: csrf ? `${ck}; gw_csrf=${csrf}` : ck,
    };
    if (csrf) logoutHeaders['X-CSRF-Token'] = csrf;
    await rawRequest(`${checkedOrigin}/__gateway/logout`, {
      method: 'POST',
      headers: logoutHeaders,
    }).catch(() => {});
  }

  if (vaultCleanupError) {
    return {
      ok: false,
      warning: '已锁定当前主机，但本机 Keystore 凭据清理失败，请勿依赖自动清除并建议删除该主机重试',
    };
  }
  return { ok: true, warning: '' };
}

/**
 * 原子删除主机并处理活动主机切换与状态隔离：
 * 1. 删除前先捕获当前有效活动主机，避免 saveProfiles 后回退误判；
 * 2. 若删除的是当前活动主机，清理前立即调用 onResetActiveState() 推进代次并清空旧数据，阻断在途迟到响应；
 * 3. 先持久化锁定并清理会话与 Keystore；若 Keystore 清理失败，保留列表入口便于重试并返回明确告警；
 * 4. 清理成功后持久化剩余列表及新的活动主机 ID（或空字符串）；删除非活动主机时绝不干扰当前数据。
 */
export async function deleteProfile(target, { onResetActiveState = null } = {}) {
  if (!target || !target.id) {
    return { ok: true, deletingActive: false, nextActive: getActiveProfile(), warning: '' };
  }
  const prevActive = getActiveProfile();
  const deletingActive = Boolean(prevActive && prevActive.id === target.id);

  // 先锁定并关闭 rememberSecret，防止清理失败或中断时残留自动登录
  persistLockHost(target.id);
  const beforeList = loadProfiles();
  const curIdx = beforeList.findIndex((x) => x.id === target.id);
  if (curIdx >= 0 && beforeList[curIdx].rememberSecret) {
    beforeList[curIdx].rememberSecret = false;
    saveProfiles(beforeList);
  }

  if (deletingActive && typeof onResetActiveState === 'function') {
    onResetActiveState();
  }

  const { vaultCleanupError } = await clearHostSession(target.id, {
    origin: target.baseUrl || null,
    wipeMemorySecret: true,
    wipeKeystoreSecret: true,
  });

  if (vaultCleanupError) {
    return {
      ok: false,
      deletingActive,
      nextActive: deletingActive ? null : prevActive,
      warning: '本机加密凭据清理失败，已锁定该服务器并保留在列表中，请重试删除',
    };
  }

  const next = loadProfiles().filter((x) => x.id !== target.id);
  saveProfiles(next);

  if (deletingActive) {
    const nextActive = next[0] || null;
    setActiveProfileId(nextActive ? nextActive.id : '');
    return { ok: true, deletingActive: true, nextActive, warning: '' };
  }

  if (prevActive && getActiveProfileId() !== prevActive.id) {
    setActiveProfileId(prevActive.id);
  }
  return { ok: true, deletingActive: false, nextActive: prevActive, warning: '' };
}

export async function apiRequest(
  path,
  { method = 'GET', body = null, profile = null, retryAuth = true } = {}
) {
  const p = profile || getActiveProfile();
  if (!p) throw new Error('尚未添加 Egg Relay 服务器');
  if (isHostLocked(p.id)) {
    const e = new Error('已退出登录，请先解锁当前主机');
    e.code = 'NEED_PASSWORD';
    throw e;
  }

  const checked = normalizeAndValidateServerUrl(p.baseUrl, {
    allowPrivateHttp: Boolean(p.allowPrivateHttp),
  });
  const skey = credentialKeyOf(p.id, checked.origin);

  if (isNativeApp() && !sessionCookies.get(skey)) {
    await loginProfile(p);
  }

  const sendOnce = async () => {
    const headers = {};
    const ck = sessionCookies.get(skey);
    const csrf = sessionCsrfTokens.get(skey);
    if (ck) {
      headers['Cookie'] = csrf ? `${ck}; gw_csrf=${csrf}` : ck;
    }
    const upperMethod = String(method || 'GET').toUpperCase();
    if (csrf && upperMethod !== 'GET' && upperMethod !== 'HEAD' && upperMethod !== 'OPTIONS') {
      headers['X-CSRF-Token'] = csrf;
    }
    return rawRequest(`${checked.baseUrl}${path}`, { method, headers, body });
  };

  let res = await sendOnce();

  if (res.status === 401 && retryAuth && !isHostLocked(p.id)) {
    sessionCookies.delete(skey);
    sessionCsrfTokens.delete(skey);
    await loginProfile(p);
    res = await sendOnce();
  }

  return assertValidJsonObject(res, `接口 ${path}`);
}
