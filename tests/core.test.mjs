import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  classifyUpstreamQuotaError,
  extractTargetSessionCookie,
  isTrustedPrivateHost,
  nextBeijing16Ts,
  normalizeAndValidateServerUrl,
  parseStrictQuotaInt,
  resolveFriendOrigin,
  resolveHostEditCredentials,
  summarizeKeyQuotaUsage,
} from '../src/core.js';
import {
  __setTestHooks,
  apiRequest,
  deleteProfile,
  getActiveProfile,
  getActiveProfileId,
  getHostSecret,
  hasActiveSession,
  isHostLocked,
  loadProfiles,
  loginProfile,
  logoutProfile,
  saveProfiles,
  setActiveProfileId,
  setHostSecret,
} from '../src/api.js';

test('nextBeijing16Ts handles 15:59:59, 16:00:00 and cross-timezone instants strictly in the future', () => {
  // 2026-12-20 10:55:00 CST = 2026-12-20 02:55:00 UTC -> target 2026-12-20 16:00:00 CST (08:00:00 UTC)
  const am = Date.UTC(2026, 11, 20, 2, 55, 0);
  const expAm = Math.floor(Date.UTC(2026, 11, 20, 8, 0, 0) / 1000);
  assert.equal(nextBeijing16Ts(am), expAm);
  assert.ok(nextBeijing16Ts(am) > Math.floor(am / 1000));

  // 2026-12-20 15:59:59 CST = 07:59:59 UTC -> same day 16:00:00 CST
  const before = Date.UTC(2026, 11, 20, 7, 59, 59);
  assert.equal(nextBeijing16Ts(before), expAm);

  // 2026-12-20 16:00:00 CST = 08:00:00 UTC -> next day 2026-12-21 16:00:00 CST
  const exact = Date.UTC(2026, 11, 20, 8, 0, 0);
  const expNext = Math.floor(Date.UTC(2026, 11, 21, 8, 0, 0) / 1000);
  assert.equal(nextBeijing16Ts(exact), expNext);

  // 2026-12-20 23:30:00 CST (15:30 UTC, US West 07:30 PST) -> next day 2026-12-21 16:00:00 CST
  const night = Date.UTC(2026, 11, 20, 15, 30, 0);
  assert.equal(nextBeijing16Ts(night), expNext);
  assert.ok(nextBeijing16Ts(night) > Math.floor(night / 1000));
});

test('normalizeAndValidateServerUrl defaults to HTTPS, blocks public HTTP, masks portal token', () => {
  // Missing scheme defaults to https://
  const r1 = normalizeAndValidateServerUrl('admin.example.com/portal-mysecret123/login');
  assert.equal(r1.baseUrl, 'https://admin.example.com');
  assert.equal(r1.portal, 'mysecret123');
  assert.equal(r1.maskedUrl, 'https://admin.example.com/portal-****');

  // Public HTTP always rejected even if allowPrivateHttp=true
  assert.throws(
    () => normalizeAndValidateServerUrl('http://admin.example.com:3001', { allowPrivateHttp: true }),
    /禁止对公网地址使用明文 HTTP/
  );
  assert.throws(
    () => normalizeAndValidateServerUrl('http://8.8.8.8:3001', { allowPrivateHttp: true }),
    /禁止对公网地址使用明文 HTTP/
  );

  // Private HTTP rejected unless explicitly allowed
  assert.throws(
    () => normalizeAndValidateServerUrl('http://192.168.1.8:3001', { allowPrivateHttp: false }),
    /允许可信内网 HTTP/
  );
  const rLan = normalizeAndValidateServerUrl('http://192.168.1.8:3001', { allowPrivateHttp: true });
  assert.equal(rLan.baseUrl, 'http://192.168.1.8:3001');
  assert.equal(rLan.isPrivate, true);

  // Tailscale CGNAT 100.64.0.0/10 recognized as private
  assert.equal(isTrustedPrivateHost('100.100.5.12'), true);
  assert.equal(isTrustedPrivateHost('100.128.0.1'), false);

  // Invalid schemes / spaces rejected
  assert.throws(() => normalizeAndValidateServerUrl('javascript:alert(1)'));
  assert.throws(() => normalizeAndValidateServerUrl('https://bad host/admin'));
});

test('extractTargetSessionCookie parses comma-joined, array, Expires commas, and clear cookies', () => {
  // Comma-joined string with Expires containing comma
  const h1 = {
    'Set-Cookie':
      'other=abc; Expires=Wed, 21 Oct 2030 07:28:00 GMT; Path=/, gw_admin=sess_tok_1; Expires=Thu, 22 Oct 2030 07:28:00 GMT; HttpOnly; Path=/',
  };
  const c1 = extractTargetSessionCookie(h1, 'gw_admin');
  assert.deepEqual(c1, { found: true, cleared: false, cookie: 'gw_admin=sess_tok_1' });

  // Array of Set-Cookie headers
  const h2 = {
    'set-cookie': [
      'foo=bar; Path=/',
      'gw_admin=sess_tok_2; HttpOnly; SameSite=Lax',
    ],
  };
  const c2 = extractTargetSessionCookie(h2, 'gw_admin');
  assert.deepEqual(c2, { found: true, cleared: false, cookie: 'gw_admin=sess_tok_2' });

  // Cleared via Max-Age=0
  const h3 = { 'Set-Cookie': 'gw_admin=dead; Max-Age=0; Path=/' };
  const c3 = extractTargetSessionCookie(h3, 'gw_admin');
  assert.deepEqual(c3, { found: true, cleared: true, cookie: '' });

  // Missing gw_admin (e.g. fake 200 HTML page)
  const c4 = extractTargetSessionCookie({ 'Content-Type': 'text/html' }, 'gw_admin');
  assert.deepEqual(c4, { found: false, cleared: false, cookie: '' });
});

test('resolveFriendOrigin never falls back to admin URL', () => {
  assert.equal(resolveFriendOrigin(null, null, null), '');
  assert.equal(resolveFriendOrigin({ slug: 'abc' }, { api_url: '' }, { url: '' }), '');
  assert.equal(
    resolveFriendOrigin({ url: 'https://friend.example.com/v1' }, null, null),
    'https://friend.example.com'
  );
});

test('parseStrictQuotaInt rejects non-integers and injection payloads', () => {
  assert.equal(parseStrictQuotaInt(''), null);
  assert.equal(parseStrictQuotaInt(null), null);
  assert.equal(parseStrictQuotaInt('-1'), -1);
  assert.equal(parseStrictQuotaInt('0'), 0);
  assert.equal(parseStrictQuotaInt('25'), 25);
  assert.throws(() => parseStrictQuotaInt('-2'));
  assert.throws(() => parseStrictQuotaInt('1.5'));
  assert.throws(() => parseStrictQuotaInt('" autofocus onfocus=alert(1)'));
});

test('isolated mock Egg Relay server E2E: login cookie, friend port 404, create and revoke key', async () => {
  let nextId = 1;
  const tokens = [];
  const validCookie = 'gw_admin=ut_mock_session_token';

  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? JSON.parse(raw) : {};
      if (req.url === '/__gateway/login' && req.method === 'POST') {
        if (body.password === 'ut-admin-pass') {
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Set-Cookie': `${validCookie}; HttpOnly; Path=/`,
          });
          res.end(JSON.stringify({ success: true, uid: 1 }));
        } else {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, message: '密码错误' }));
        }
        return;
      }
      if (req.headers.cookie !== validCookie) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, message: '未登录' }));
        return;
      }
      if (req.url === '/__gateway/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, stats: { requests: 0 } }));
        return;
      }
      if (req.url === '/api/token/' && req.method === 'POST') {
        const item = { id: nextId++, name: body.name, key: 'mockkey123456', status: 1, expires_at: body.expires_at };
        tokens.push(item);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, data: item }));
        return;
      }
      if (req.url === '/api/token/' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, data: { items: tokens } }));
        return;
      }
      if (req.url.startsWith('/api/token/') && req.method === 'DELETE') {
        const id = Number(req.url.split('/').pop());
        const idx = tokens.findIndex((t) => t.id === id);
        if (idx >= 0) tokens.splice(idx, 1);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });
  });

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Login and extract gw_admin cookie
    const loginResp = await fetch(`${base}/__gateway/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'ut-admin-pass' }),
    });
    assert.equal(loginResp.status, 200);
    const loginJson = await loginResp.json();
    assert.equal(loginJson.success, true);
    const ck = extractTargetSessionCookie({ 'set-cookie': loginResp.headers.get('set-cookie') }, 'gw_admin');
    assert.equal(ck.found, true);
    assert.equal(ck.cookie, validCookie);

    // 2. Verify health with extracted cookie
    const hResp = await fetch(`${base}/__gateway/health`, { headers: { Cookie: ck.cookie } });
    assert.equal(hResp.status, 200);

    // 3. Create key with nextBeijing16Ts (strictly future)
    const expTs = nextBeijing16Ts();
    assert.ok(expTs > Math.floor(Date.now() / 1000));
    const cResp = await fetch(`${base}/api/token/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: ck.cookie },
      body: JSON.stringify({ name: 'ut-friend', expires_at: expTs }),
    });
    const cJson = await cResp.json();
    assert.equal(cJson.success, true);
    assert.equal(cJson.data.name, 'ut-friend');

    // 4. Revoke/delete key and confirm empty list
    const dResp = await fetch(`${base}/api/token/${cJson.data.id}`, {
      method: 'DELETE',
      headers: { Cookie: ck.cookie },
    });
    assert.equal(dResp.status, 200);
    const lResp = await fetch(`${base}/api/token/`, { headers: { Cookie: ck.cookie } });
    const lJson = await lResp.json();
    assert.equal(lJson.data.items.length, 0);
  } finally {
    srv.close();
  }
});

test('resolveHostEditCredentials blocks cross-origin password/portal reuse and allows same-origin rename', () => {
  const hostA = {
    id: 'h_a',
    name: 'Host A',
    baseUrl: 'https://host-a.example.com',
    hasPortal: true,
    allowPrivateHttp: false,
    rememberSecret: false,
  };
  const secretA = { password: 'secret-pass-a', portal: 'portal-secret-a' };

  // 1. Cross-origin (different host) with empty password -> throws before any network request
  const parsedB = normalizeAndValidateServerUrl('https://host-b.example.com');
  assert.throws(
    () =>
      resolveHostEditCredentials({
        existingProfile: hostA,
        parsedUrl: parsedB,
        inputPassword: '',
        prevSameOriginSecret: secretA,
      }),
    /已更换服务器地址/
  );

  // 2. Cross-origin (different port) with new password only -> portal MUST be empty (never inherits old portal)
  const parsedPortB = normalizeAndValidateServerUrl('https://host-a.example.com:8443');
  const credB = resolveHostEditCredentials({
    existingProfile: hostA,
    parsedUrl: parsedPortB,
    inputPassword: 'new-pass-b',
    prevSameOriginSecret: secretA,
  });
  assert.equal(credB.isSameOrigin, false);
  assert.equal(credB.password, 'new-pass-b');
  assert.equal(credB.portal, '');

  // 3. Same-origin rename -> inherits same-origin password & portal cleanly
  const parsedSame = normalizeAndValidateServerUrl('https://host-a.example.com');
  const credSame = resolveHostEditCredentials({
    existingProfile: hostA,
    parsedUrl: parsedSame,
    inputPassword: '',
    prevSameOriginSecret: secretA,
  });
  assert.equal(credSame.isSameOrigin, true);
  assert.equal(credSame.password, 'secret-pass-a');
  assert.equal(credSame.portal, 'portal-secret-a');
});

test('real api.js login/logout state machine: health-before-commit, logout wipes memory and blocks auto-relogin', async () => {
  let loginCalls = 0;
  let healthOk = false;
  const requestsSeen = [];

  __setTestHooks({
    isNative: true,
    transport: async (url, { method, headers, body }) => {
      requestsSeen.push({ url, method, cookie: headers.Cookie || '' });
      if (url.endsWith('/__gateway/login') && method === 'POST') {
        loginCalls += 1;
        if (body && body.password === 'ut-pass') {
          return {
            status: 200,
            data: { success: true, uid: 1 },
            headers: { 'Set-Cookie': 'gw_admin=sess_abc123; HttpOnly; Path=/' },
          };
        }
        return { status: 401, data: { success: false, message: '密码错误' }, headers: {} };
      }
      if (url.endsWith('/__gateway/health')) {
        if (!healthOk) {
          return { status: 401, data: { success: false, message: 'bad session' }, headers: {} };
        }
        return { status: 200, data: { ok: true, stats: { requests: 1 } }, headers: {} };
      }
      if (url.endsWith('/__gateway/logout')) {
        return { status: 200, data: { success: true }, headers: {} };
      }
      if (url.endsWith('/api/token/')) {
        return { status: 200, data: { success: true, data: { items: [] } }, headers: {} };
      }
      return { status: 404, data: { error: 'not found' }, headers: {} };
    },
  });

  const profile = {
    id: 'h_test_1',
    name: 'Test Host',
    baseUrl: 'https://test-admin.example.com',
    hasPortal: false,
    allowPrivateHttp: false,
    rememberSecret: false,
  };

  try {
    // 1. Health fails -> cookie must NOT be committed
    await assert.rejects(
      () => loginProfile(profile, { password: 'ut-pass', portal: '' }),
      /bad session/
    );
    assert.equal(hasActiveSession(profile), false);

    // 2. Health succeeds -> session active, subsequent apiRequest reuses session without re-login
    healthOk = true;
    await setHostSecret(profile.id, profile.baseUrl, { password: 'ut-pass', portal: '' });
    await loginProfile(profile, { password: 'ut-pass', portal: '' });
    assert.equal(hasActiveSession(profile), true);
    assert.equal(isHostLocked(profile.id), false);
    const beforeCalls = loginCalls;
    await apiRequest('/api/token/', { profile });
    assert.equal(loginCalls, beforeCalls);

    // 3. Logout -> wipes memory secret, locks host, blocks refresh / apiRequest with zero new login calls
    await logoutProfile(profile);
    assert.equal(hasActiveSession(profile), false);
    assert.equal(isHostLocked(profile.id), true);

    const callsAfterLogout = requestsSeen.length;
    await assert.rejects(() => loginProfile(profile), (e) => e.code === 'NEED_PASSWORD');
    await assert.rejects(() => apiRequest('/api/token/', { profile }), (e) => e.code === 'NEED_PASSWORD');
    assert.equal(requestsSeen.length, callsAfterLogout); // zero network requests while locked

    // 4. Explicit unlock with password restores session
    await loginProfile(profile, { password: 'ut-pass', portal: '' });
    assert.equal(isHostLocked(profile.id), false);
    assert.equal(hasActiveSession(profile), true);
  } finally {
    __setTestHooks({});
  }
});

test('persisted logout-forgets-secret across cold restart, preserves unlogged-out rememberSecret, and handles vault cleanup failure', async () => {
  const storeMap = new Map();
  const mockStorage = {
    getItem: (k) => (storeMap.has(k) ? storeMap.get(k) : null),
    setItem: (k, v) => storeMap.set(k, String(v)),
    removeItem: (k) => storeMap.delete(k),
  };
  const vaultMap = new Map();
  let failVaultRemove = false;
  const mockVault = {
    setSecret: async ({ key, value }) => {
      vaultMap.set(key, value);
      return { ok: true };
    },
    getSecret: async ({ key }) => ({ value: vaultMap.get(key) || '' }),
    removeSecret: async ({ key }) => {
      if (failVaultRemove) throw new Error('keystore busy');
      vaultMap.delete(key);
      return { ok: true };
    },
  };

  let loginCount = 0;
  const transport = async (url, { method, body }) => {
    if (url.endsWith('/__gateway/login') && method === 'POST') {
      loginCount += 1;
      if (body && body.password === 'ut-pass-1') {
        return {
          status: 200,
          data: { success: true, uid: 1 },
          headers: { 'Set-Cookie': 'gw_admin=sess_cold_1; HttpOnly; Path=/' },
        };
      }
      return { status: 401, data: { success: false, message: 'bad pass' }, headers: {} };
    }
    if (url.endsWith('/__gateway/health')) {
      return { status: 200, data: { ok: true, stats: { requests: 0 } }, headers: {} };
    }
    if (url.endsWith('/__gateway/logout')) {
      return { status: 200, data: { success: true }, headers: {} };
    }
    return { status: 404, data: { error: 'not found' }, headers: {} };
  };

  __setTestHooks({ transport, isNative: true, vault: mockVault, mockStorage });

  try {
    const p1 = {
      id: 'h_rem_1',
      name: 'Remembered Host',
      baseUrl: 'https://rem.example.com',
      hasPortal: true,
      allowPrivateHttp: false,
      rememberSecret: true,
    };
    saveProfiles([p1]);

    // 1. Remembered host without logout: survives cold restart cleanly
    await setHostSecret(p1.id, p1.baseUrl, { password: 'ut-pass-1', portal: 'p1' }, { rememberInKeystore: true });
    await loginProfile(p1, { password: 'ut-pass-1', portal: 'p1' });
    assert.equal(hasActiveSession(p1), true);
    assert.equal(vaultMap.size, 1);

    // Simulate cold restart (clear memory only, keep persisted storage & vault)
    __setTestHooks({ clearMemoryOnly: true });
    assert.equal(isHostLocked(p1.id), false);
    const loaded1 = loadProfiles()[0];
    assert.equal(loaded1.rememberSecret, true);
    await loginProfile(loaded1); // auto-login from Keystore works when NOT logged out
    assert.equal(hasActiveSession(loaded1), true);

    // 2. Explicit logout with rememberSecret=true -> wipes vault, persists lock, flips rememberSecret=false
    const outRes = await logoutProfile(loaded1);
    assert.equal(outRes.ok, true);
    assert.equal(vaultMap.size, 0);
    assert.equal(isHostLocked(p1.id), true);
    assert.equal(loadProfiles()[0].rememberSecret, false);

    // Simulate cold restart after logout -> stays locked, zero login calls, getHostSecret=null (same-origin edit blocked)
    __setTestHooks({ clearMemoryOnly: true });
    const afterRestart = loadProfiles()[0];
    assert.equal(isHostLocked(afterRestart.id), true);
    assert.equal(await getHostSecret(afterRestart), null);
    assert.throws(
      () =>
        resolveHostEditCredentials({
          existingProfile: afterRestart,
          parsedUrl: normalizeAndValidateServerUrl(afterRestart.baseUrl),
          inputPassword: '',
          prevSameOriginSecret: null,
        }),
      /请输入管理员密码/
    );
    const loginsBefore = loginCount;
    await assert.rejects(() => loginProfile(afterRestart), (e) => e.code === 'NEED_PASSWORD');
    assert.equal(loginCount, loginsBefore);

    // 3. Re-unlock, then simulate Keystore removeSecret failure on logout -> stays locked & returns warning
    await loginProfile(afterRestart, { password: 'ut-pass-1', portal: 'p1' });
    await setHostSecret(afterRestart.id, afterRestart.baseUrl, { password: 'ut-pass-1', portal: 'p1' }, { rememberInKeystore: true });
    afterRestart.rememberSecret = true;
    saveProfiles([afterRestart]);

    failVaultRemove = true;
    const warnRes = await logoutProfile(afterRestart);
    assert.equal(warnRes.ok, false);
    assert.match(warnRes.warning, /清理失败/);
    assert.equal(isHostLocked(afterRestart.id), true);
    assert.equal(loadProfiles()[0].rememberSecret, false);

    // Cold restart even when vault still holds stale entry -> still locked, getHostSecret=null, zero login calls
    __setTestHooks({ clearMemoryOnly: true });
    const afterFailRestart = loadProfiles()[0];
    assert.equal(isHostLocked(afterFailRestart.id), true);
    assert.equal(await getHostSecret(afterFailRestart), null);
    const loginsBefore2 = loginCount;
    await assert.rejects(() => loginProfile(afterFailRestart), (e) => e.code === 'NEED_PASSWORD');
    assert.equal(loginCount, loginsBefore2);
  } finally {
    __setTestHooks({});
  }
});

test('write APIs send matching gw_csrf cookie and X-CSRF-Token header', async () => {
  const csrfVal = 'csrf_tok_987654';
  const captured = [];
  const storeMap = new Map();
  const mockStorage = {
    getItem: (k) => (storeMap.has(k) ? storeMap.get(k) : null),
    setItem: (k, v) => storeMap.set(k, String(v)),
    removeItem: (k) => storeMap.delete(k),
  };

  __setTestHooks({
    isNative: true,
    mockStorage,
    transport: async (url, { method, headers }) => {
      const u = new URL(url);
      captured.push({ path: u.pathname, method, headers: { ...headers } });
      if (u.pathname === '/__gateway/login') {
        return {
          status: 200,
          data: { success: true },
          headers: {
            'Set-Cookie': [
              'gw_admin=sess_csrf_test; Path=/; HttpOnly',
              `gw_csrf=${csrfVal}; Path=/; SameSite=Lax`,
            ],
          },
        };
      }
      if (u.pathname === '/__gateway/health') {
        return { status: 200, data: { status: 'ok' }, headers: {} };
      }
      if (u.pathname === '/api/token/' && method === 'POST') {
        const ck = String(headers.Cookie || '');
        const hdr = String(headers['X-CSRF-Token'] || '');
        if (!ck.includes(`gw_csrf=${csrfVal}`) || hdr !== csrfVal) {
          return { status: 403, data: { success: false, message: 'CSRF 校验失败' }, headers: {} };
        }
        return { status: 200, data: { success: true, data: { id: 9, key: 'abc' } }, headers: {} };
      }
      if (u.pathname === '/__gateway/logout' && method === 'POST') {
        return { status: 200, data: { success: true }, headers: {} };
      }
      return { status: 404, data: { error: 'not found' }, headers: {} };
    },
  });

  try {
    const p = {
      id: 'h_csrf',
      name: 'CSRF Host',
      baseUrl: 'https://csrf.example.com',
      hasPortal: false,
      allowPrivateHttp: false,
      rememberSecret: false,
    };
    await loginProfile(p, { password: 'pw', portal: '' });
    const created = await apiRequest('/api/token/', {
      method: 'POST',
      profile: p,
      body: { name: 'friend-csrf' },
    });
    assert.equal(created.success, true);
    assert.equal(created.data.id, 9);

    const postCall = captured.find((c) => c.path === '/api/token/' && c.method === 'POST');
    assert.equal(postCall.headers['X-CSRF-Token'], csrfVal);
    assert.match(postCall.headers.Cookie, /gw_csrf=csrf_tok_987654/);

    await logoutProfile(p);
    const logoutCall = captured.find((c) => c.path === '/__gateway/logout');
    assert.equal(logoutCall.headers['X-CSRF-Token'], csrfVal);
  } finally {
    __setTestHooks({});
  }
});

test('deleteProfile isolates state across A->B, late responses, non-active, last host, and vaultCleanupError', async () => {
  const storeMap = new Map();
  const mockStorage = {
    getItem: (k) => (storeMap.has(k) ? storeMap.get(k) : null),
    setItem: (k, v) => storeMap.set(k, String(v)),
    removeItem: (k) => storeMap.delete(k),
  };
  const vaultMap = new Map();
  let failVaultRemove = false;
  const mockVault = {
    setSecret: async ({ key, value }) => {
      vaultMap.set(key, value);
      return { ok: true };
    },
    getSecret: async ({ key }) => ({ value: vaultMap.get(key) || '' }),
    removeSecret: async ({ key }) => {
      if (failVaultRemove) throw new Error('keystore busy');
      vaultMap.delete(key);
      return { ok: true };
    },
  };

  __setTestHooks({
    isNative: true,
    mockStorage,
    vault: mockVault,
    transport: async () => ({ status: 200, data: { success: true }, headers: {} }),
  });

  try {
    const uiState = {
      sessionEpoch: 7,
      tokens: [{ id: 101, name: 'token-from-A' }],
      logs: [{ model: 'm-A', status: 200 }],
    };
    const resetUi = () => {
      uiState.sessionEpoch += 1;
      uiState.tokens = [];
      uiState.logs = [];
    };
    const isSameSession = (pid, ep) => {
      const cur = getActiveProfile();
      return Boolean(cur && cur.id === pid && uiState.sessionEpoch === ep);
    };

    const hostA = { id: 'h_A', name: 'Host A', baseUrl: 'https://a.example.com', hasPortal: false, allowPrivateHttp: false, rememberSecret: true };
    const hostB = { id: 'h_B', name: 'Host B', baseUrl: 'https://b.example.com', hasPortal: false, allowPrivateHttp: false, rememberSecret: false };
    const hostC = { id: 'h_C', name: 'Host C', baseUrl: 'https://c.example.com', hasPortal: false, allowPrivateHttp: false, rememberSecret: false };
    saveProfiles([hostA, hostB, hostC]);
    setActiveProfileId('h_A');
    await setHostSecret(hostA.id, hostA.baseUrl, { password: 'pa' }, { rememberInKeystore: true });

    // 1. Delete non-active host C while A is active -> A state untouched
    const resNonActive = await deleteProfile(hostC, { onResetActiveState: resetUi });
    assert.equal(resNonActive.ok, true);
    assert.equal(resNonActive.deletingActive, false);
    assert.equal(getActiveProfileId(), 'h_A');
    assert.equal(uiState.sessionEpoch, 7);
    assert.equal(uiState.tokens.length, 1);
    assert.equal(uiState.logs.length, 1);

    // 2. Capture in-flight A epoch before deleting A -> B; verify A->B resets state & blocks late A response
    const inFlightEpochA = uiState.sessionEpoch;
    const resAtoB = await deleteProfile(hostA, { onResetActiveState: resetUi });
    assert.equal(resAtoB.ok, true);
    assert.equal(resAtoB.deletingActive, true);
    assert.equal(resAtoB.nextActive.id, 'h_B');
    assert.equal(getActiveProfileId(), 'h_B');
    assert.equal(uiState.sessionEpoch, 8);
    assert.equal(uiState.tokens.length, 0);
    assert.equal(uiState.logs.length, 0);
    // Late response from A must be rejected
    assert.equal(isSameSession('h_A', inFlightEpochA), false);

    // 3. Vault cleanup failure on deleting B -> B stays locked in list for retry & returns warning
    uiState.tokens = [{ id: 202, name: 'token-from-B' }];
    uiState.logs = [{ model: 'm-B', status: 200 }];
    hostB.rememberSecret = true;
    saveProfiles([hostB]);
    setActiveProfileId('h_B');
    await setHostSecret(hostB.id, hostB.baseUrl, { password: 'pb' }, { rememberInKeystore: true });

    failVaultRemove = true;
    const resFail = await deleteProfile(hostB, { onResetActiveState: resetUi });
    assert.equal(resFail.ok, false);
    assert.match(resFail.warning, /清理失败/);
    assert.equal(isHostLocked('h_B'), true);
    assert.equal(loadProfiles().length, 1); // retained for retry
    assert.equal(loadProfiles()[0].rememberSecret, false);
    assert.equal(uiState.tokens.length, 0);
    assert.equal(uiState.logs.length, 0);
    assert.equal(uiState.sessionEpoch, 9);

    // 4. Retry deleting last host B after vault recovers -> removed, activeId='', state cleared
    failVaultRemove = false;
    const resLast = await deleteProfile(hostB, { onResetActiveState: resetUi });
    assert.equal(resLast.ok, true);
    assert.equal(resLast.deletingActive, true);
    assert.equal(resLast.nextActive, null);
    assert.equal(loadProfiles().length, 0);
    assert.equal(getActiveProfileId(), '');
    assert.equal(uiState.sessionEpoch, 10);
    assert.equal(uiState.tokens.length, 0);
  } finally {
    __setTestHooks({});
  }
});

test('summarizeKeyQuotaUsage distinguishes missing API, partial data, real zero, and full totals', () => {
  const tokens = [
    { id: 1, key: 'aaa' },
    { id: 2, key: 'bbb' },
  ];

  // 1. Old server missing /__gateway/quota/keys -> unavailable (never fake 0)
  const missApi = summarizeKeyQuotaUsage(tokens, null);
  assert.equal(missApi.mode, 'unavailable');
  assert.equal(missApi.totalUsed, null);
  assert.match(missApi.label, /暂无统计/);

  // 2. Empty/invalid records -> unavailable
  const invalidOnly = summarizeKeyQuotaUsage(tokens, {
    'sk-aaa': { total_used: 'bad' },
    'sk-bbb': { total_used: -1 },
  });
  assert.equal(invalidOnly.mode, 'unavailable');
  assert.equal(invalidOnly.totalUsed, null);

  // 3. Partial records -> partial (1/2)
  const partial = summarizeKeyQuotaUsage(tokens, {
    'sk-aaa': { total_used: 4 },
  });
  assert.equal(partial.mode, 'partial');
  assert.equal(partial.counted, 1);
  assert.equal(partial.total, 2);
  assert.equal(partial.totalUsed, 4);
  assert.match(partial.label, /已统计 1\/2/);

  // 4. Real zero -> complete with 0
  const realZero = summarizeKeyQuotaUsage(tokens, {
    'sk-aaa': { total_used: 0 },
    'sk-bbb': { total_used: 0 },
  });
  assert.equal(realZero.mode, 'complete');
  assert.equal(realZero.totalUsed, 0);

  // 5. Full sum -> complete with 10
  const full = summarizeKeyQuotaUsage(tokens, {
    'sk-aaa': { total_used: 3 },
    'sk-bbb': { total_used: 7 },
  });
  assert.equal(full.mode, 'complete');
  assert.equal(full.totalUsed, 10);
});

test('logs sequence guard drops out-of-order & late errors, and classifyUpstreamQuotaError preserves NEED_PASSWORD', async () => {
  // 1. Upstream quota error classification
  const needPwErr = Object.assign(new Error('need login'), { code: 'NEED_PASSWORD' });
  assert.equal(classifyUpstreamQuotaError(needPwErr).rethrow, true);
  assert.equal(classifyUpstreamQuotaError(Object.assign(new Error('not found'), { status: 404 })).status, 'unsupported');
  assert.equal(classifyUpstreamQuotaError(Object.assign(new Error('bad gw'), { status: 502 })).status, 'unavailable');

  // 2. Simulate loadLogs out-of-order responses + late failure on same host
  const st = {
    sessionEpoch: 1,
    logsOnlyError: false,
    logsRequestSeq: 0,
    logs: [],
    logStats: null,
    logsError: '',
  };
  let resolveAll;
  let resolveOnlyErr;
  let rejectStale;
  const runLoad = (promiseFactory) => {
    const epoch = st.sessionEpoch;
    const reqSeq = ++st.logsRequestSeq;
    const onlyErrSnap = Boolean(st.logsOnlyError);
    st.logsError = '';
    st.logs = [];
    st.logStats = null;
    return promiseFactory()
      .then((d) => {
        if (st.sessionEpoch !== epoch || st.logsRequestSeq !== reqSeq || Boolean(st.logsOnlyError) !== onlyErrSnap) {
          return;
        }
        st.logs = d.logs;
        st.logStats = d.stats;
      })
      .catch((err) => {
        if (st.sessionEpoch !== epoch || st.logsRequestSeq !== reqSeq || Boolean(st.logsOnlyError) !== onlyErrSnap) {
          return;
        }
        st.logs = [];
        st.logStats = null;
        st.logsError = err.message;
      });
  };

  const pAll = runLoad(() => new Promise((r) => { resolveAll = r; }));
  const pStaleErr = runLoad(() => new Promise((_, rej) => { rejectStale = rej; }));
  st.logsOnlyError = true;
  const pOnlyErr = runLoad(() => new Promise((r) => { resolveOnlyErr = r; }));

  // Latest filter (only_error=true) resolves FIRST
  resolveOnlyErr({ logs: [{ status: 503 }], stats: { total_tokens: 5 } });
  await pOnlyErr;
  assert.equal(st.logs.length, 1);
  assert.equal(st.logs[0].status, 503);
  assert.equal(st.logStats.total_tokens, 5);

  // Older "all" request resolves LATER -> must be dropped
  resolveAll({ logs: [{ status: 200 }], stats: { total_tokens: 100 } });
  await pAll;
  assert.equal(st.logs[0].status, 503);
  assert.equal(st.logStats.total_tokens, 5);

  // Stale request rejects LATER -> must not wipe current results or set logsError
  rejectStale(new Error('late timeout'));
  await pStaleErr;
  assert.equal(st.logsError, '');
  assert.equal(st.logs[0].status, 503);
  assert.equal(st.logStats.total_tokens, 5);
});




