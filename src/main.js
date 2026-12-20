import { Clipboard } from '@capacitor/clipboard';
import {
  apiRequest,
  clearHostSession,
  copyText,
  deleteProfile,
  getActiveProfile,
  getHostSecret,
  hasActiveSession,
  isHostLocked,
  isNativeApp,
  loadProfiles,
  loadTheme,
  loginProfile,
  logoutProfile,
  migrateLegacyPlaintextStorage,
  saveProfiles,
  saveTheme,
  setActiveProfileId,
  setHostSecret,
} from './api.js';
import {
  classifyUpstreamQuotaError,
  nextBeijing16Ts,
  normalizeAndValidateServerUrl,
  parseStrictQuotaInt,
  resolveFriendOrigin,
  resolveHostEditCredentials,
  summarizeKeyQuotaUsage,
} from './core.js';

const state = {
  tab: 'keys', // 'keys' | 'status' | 'hosts'
  sessionEpoch: 0,
  loading: false,
  error: '',
  needUnlock: false,
  tokens: [],
  quotaOverview: null,
  knownModels: [],
  friendBaseUrl: '',
  health: null,
  upstreamQuotas: null,
  upstreamQuotasStatus: 'idle', // 'idle' | 'ok' | 'unsupported' | 'unavailable'
  upstreamQuotasError: '',
  logs: [],
  logStats: null,
  logsError: '',
  logsOnlyError: false,
  logsRequestSeq: 0,
  capabilities: {
    modelsSwitch: true,
    adminToggle: true,
  },
};

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function pasteClipboardText() {
  try {
    if (isNativeApp()) {
      const res = await Clipboard.read();
      return String((res && res.value) || '').trim();
    }
    if (navigator.clipboard && navigator.clipboard.readText) {
      return String((await navigator.clipboard.readText()) || '').trim();
    }
  } catch {
    // 剪贴板不可读时静默提示用户手动长按粘贴
  }
  return '';
}

function isSameSession(profileId, epoch) {
  const cur = getActiveProfile();
  return Boolean(cur && cur.id === profileId && state.sessionEpoch === epoch);
}

function resetHostScopedState() {
  state.sessionEpoch += 1;
  state.loading = false;
  state.error = '';
  state.needUnlock = false;
  state.tokens = [];
  state.quotaOverview = null;
  state.knownModels = [];
  state.friendBaseUrl = '';
  state.health = null;
  state.upstreamQuotas = null;
  state.upstreamQuotasStatus = 'idle';
  state.upstreamQuotasError = '';
  state.logs = [];
  state.logStats = null;
  state.logsError = '';
  state.logsRequestSeq += 1;
  state.capabilities = { modelsSwitch: true, adminToggle: true };
}

let toastTimer = null;
function showToast(msg) {
  const el = document.getElementById('toast-root');
  if (!el) return;
  el.textContent = String(msg || '');
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 2600);
}

function closeModal() {
  const root = document.getElementById('modal-root');
  if (root) root.innerHTML = '';
}

function openModal(title, bodyHtml, onMount) {
  const root = document.getElementById('modal-root');
  root.innerHTML = `
    <div class="modal-mask" id="modal-mask">
      <div class="modal-sheet">
        <div class="modal-head">
          <div class="modal-title">${esc(title)}</div>
          <button class="btn sm" id="modal-close-btn">关闭</button>
        </div>
        <div id="modal-body">${bodyHtml}</div>
      </div>
    </div>
  `;
  document.getElementById('modal-close-btn').onclick = closeModal;
  document.getElementById('modal-mask').onclick = (e) => {
    if (e.target.id === 'modal-mask') closeModal();
  };
  if (typeof onMount === 'function') onMount(document.getElementById('modal-body'));
}

function openConfirmModal(title, desc, confirmLabel, onConfirm, { danger = true } = {}) {
  openModal(
    title,
    `
    <div class="muted" style="font-size:13px;margin-bottom:16px;line-height:1.6">${esc(desc)}</div>
    <div class="grid-2">
      <button class="btn" id="cfm-cancel">取消</button>
      <button class="btn ${danger ? 'danger' : 'primary'}" id="cfm-ok">${esc(confirmLabel)}</button>
    </div>
    `,
    (el) => {
      el.querySelector('#cfm-cancel').onclick = closeModal;
      el.querySelector('#cfm-ok').onclick = async () => {
        const b = el.querySelector('#cfm-ok');
        b.disabled = true;
        try {
          await onConfirm();
        } finally {
          b.disabled = false;
        }
      };
    }
  );
}

function formatExpiry(t) {
  if (!t || !t.expires_at) return '永久有效';
  const d = new Date(Number(t.expires_at) * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  const actMap = {
    delete: '到期删',
    disable: '到期停',
    rotate_key: '到期换密',
    renew_quota: '到期刷额',
  };
  const act = actMap[t.expire_action] || t.expire_action || '';
  return `${d.getMonth() + 1}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())} ${act}`;
}

function displayHostUrl(profile) {
  if (!profile) return '';
  return profile.hasPortal ? `${profile.baseUrl}/portal-****` : profile.baseUrl;
}

async function optionalGet(path, profile) {
  try {
    return await apiRequest(path, { profile });
  } catch (err) {
    // 仅旧版缺接口 (404/405) 视为可选降级；超时/网络/401 必须向上暴露
    if (err && (err.status === 404 || err.status === 405)) {
      return null;
    }
    throw err;
  }
}

async function refreshData({ manual = false } = {}) {
  const active = getActiveProfile();
  if (!active) {
    resetHostScopedState();
    state.tab = 'hosts';
    render();
    return;
  }
  const epoch = state.sessionEpoch;
  if (isHostLocked(active.id)) {
    state.loading = false;
    state.error = '';
    state.needUnlock = true;
    render();
    return;
  }
  state.loading = true;
  state.error = '';
  state.needUnlock = false;
  render();

  try {
    // 已有有效会话时直接复用，仅无会话时单路合并登录并核验身份
    if (!hasActiveSession(active)) {
      await loginProfile(active);
      if (!isSameSession(active.id, epoch)) return;
    }

    let upQuotaStatus = 'idle';
    let upQuotaErr = '';
    const fetchUpstreamQuotas = async () => {
      try {
        const res = await apiRequest('/upstream/stats/quotas', { profile: active });
        if (res && Array.isArray(res.models)) {
          upQuotaStatus = 'ok';
          return res;
        }
        upQuotaStatus = 'unsupported';
        return null;
      } catch (err) {
        const cls = classifyUpstreamQuotaError(err);
        if (cls.rethrow) throw err;
        upQuotaStatus = cls.status;
        upQuotaErr = cls.message;
        return null;
      }
    };

    const [tokRes, quotaKeysRes, modelRes, slugRes, fixedRes, quickRes, healthRes, upQuotaRes] = await Promise.all([
      apiRequest('/api/token/', { profile: active }),
      optionalGet('/__gateway/quota/keys', active),
      optionalGet('/__gateway/known-models', active),
      optionalGet('/__gateway/slug', active),
      optionalGet('/__gateway/fixed-domain', active),
      optionalGet('/__gateway/quick-url', active),
      apiRequest('/__gateway/health', { profile: active }),
      fetchUpstreamQuotas(),
    ]);

    if (!isSameSession(active.id, epoch)) return;

    state.tokens =
      tokRes && tokRes.data && Array.isArray(tokRes.data.items)
        ? tokRes.data.items
        : Array.isArray(tokRes && tokRes.data)
          ? tokRes.data
          : [];
    if (quotaKeysRes && Array.isArray(quotaKeysRes.keys)) {
      const qMap = {};
      for (const qk of quotaKeysRes.keys) {
        if (qk && qk.key) qMap[String(qk.key)] = qk;
      }
      state.quotaOverview = qMap;
    } else {
      state.quotaOverview = null;
    }
    state.knownModels = Array.isArray(modelRes && modelRes.models) ? modelRes.models : [];
    state.friendBaseUrl = resolveFriendOrigin(slugRes, fixedRes, quickRes);
    state.health = healthRes;
    state.upstreamQuotas = upQuotaRes;
    state.upstreamQuotasStatus = upQuotaStatus;
    state.upstreamQuotasError = upQuotaErr;
    if (manual) {
      showToast('已刷新最新数据');
    }
  } catch (err) {
    if (!isSameSession(active.id, epoch)) return;
    if (err && err.code === 'NEED_PASSWORD') {
      state.needUnlock = true;
      state.error = '';
    } else {
      state.error = err.message || String(err);
    }
  } finally {
    if (isSameSession(active.id, epoch)) {
      state.loading = false;
      render();
    }
  }
}

async function loadLogs() {
  const active = getActiveProfile();
  if (!active) return;
  const epoch = state.sessionEpoch;
  const reqSeq = ++state.logsRequestSeq;
  const onlyErrSnap = Boolean(state.logsOnlyError);
  // 切换筛选或重新拉取时立刻清空旧统计与旧列表，避免新旧筛选错位展示
  state.logsError = '';
  state.logs = [];
  state.logStats = null;
  render();
  try {
    const qs = onlyErrSnap ? '?limit=60&only_error=1' : '?limit=60';
    const d = await apiRequest(`/__gateway/logs${qs}`, { profile: active });
    if (
      !isSameSession(active.id, epoch) ||
      state.logsRequestSeq !== reqSeq ||
      Boolean(state.logsOnlyError) !== onlyErrSnap
    ) {
      return;
    }
    state.logs = Array.isArray(d && d.logs)
      ? d.logs
      : Array.isArray(d && d.items)
        ? d.items
        : [];
    state.logStats = d && d.stats && typeof d.stats === 'object' ? d.stats : null;
    render();
  } catch (err) {
    if (
      !isSameSession(active.id, epoch) ||
      state.logsRequestSeq !== reqSeq ||
      Boolean(state.logsOnlyError) !== onlyErrSnap
    ) {
      return;
    }
    state.logs = [];
    state.logStats = null;
    if (err && err.code === 'NEED_PASSWORD') {
      state.needUnlock = true;
      state.logsError = '';
    } else {
      state.logsError = err.message || String(err);
    }
    render();
  }
}

function openUnlockModal(profile) {
  openModal(
    `输入密码进入 · ${profile.name}`,
    `
    <div class="tip-box">
      将连接到：<span class="mono">${esc(displayHostUrl(profile))}</span>
    </div>
    <div class="field">
      <label>管理员密码</label>
      <input class="input" id="ul-pass" type="password" placeholder="粘贴或输入你的后台管理员密码" />
    </div>
    ${
      profile.hasPortal
        ? `<div class="field">
            <label>暗号口令（网址里 /portal- 后面的那一串）</label>
            <input class="input" id="ul-portal" type="password" placeholder="只填 portal- 后面的部分" />
          </div>`
        : ''
    }
    ${
      isNativeApp()
        ? `<label class="check-row" style="margin-bottom:14px">
            <div>
              <div style="font-weight:700;font-size:13px">记住密码（下次打开免输）</div>
              <div class="muted">由手机安全芯片加密保存；点“退出登录”会自动清空</div>
            </div>
            <input type="checkbox" id="ul-rem" ${profile.rememberSecret ? 'checked' : ''} />
          </label>`
        : '<div class="muted" style="margin-bottom:12px">浏览器预览模式下仅临时记住，不会保存密码。</div>'
    }
    <button class="btn primary block" id="ul-submit">验证并进入</button>
    `,
    (el) => {
      el.querySelector('#ul-submit').onclick = async () => {
        const btn = el.querySelector('#ul-submit');
        const password = el.querySelector('#ul-pass').value;
        const portalInput = el.querySelector('#ul-portal');
        const portal = portalInput ? portalInput.value.trim() : '';
        const remEl = el.querySelector('#ul-rem');
        const remember = Boolean(remEl && remEl.checked && isNativeApp());
        if (!password) {
          showToast('请先输入管理员密码');
          return;
        }
        btn.disabled = true;
        btn.textContent = '正在验证...';
        try {
          await loginProfile(profile, { password, portal });
          await setHostSecret(
            profile.id,
            profile.baseUrl,
            { password, portal },
            { rememberInKeystore: remember }
          );
          const list = loadProfiles();
          const idx = list.findIndex((x) => x.id === profile.id);
          if (idx >= 0) {
            list[idx].rememberSecret = remember;
            saveProfiles(list);
          }
          closeModal();
          showToast('已进入后台');
          await refreshData();
        } catch (err) {
          showToast('密码或连接有误：' + (err.message || err));
          btn.disabled = false;
          btn.textContent = '验证并进入';
        }
      };
    }
  );
}

function openCopyKeyModal(token) {
  const fullKey = 'sk-' + token.key;
  const origin = state.friendBaseUrl;
  const hasFriendEntry = Boolean(origin);
  const apiUrl = hasFriendEntry ? `${origin}/v1` : '';
  const myUrl = hasFriendEntry ? `${origin}/my` : '';
  const fullMsg = hasFriendEntry
    ? [`API 地址：${apiUrl}`, `API Key：${fullKey}`, `自助查额度：${myUrl}`].join('\n')
    : '';

  openModal(
    `发给朋友 · ${token.name}`,
    `
    ${
      hasFriendEntry
        ? `<div class="field">
            <label>完整话术预览（直接粘贴到微信 / QQ / 酒馆）</label>
            <div class="key-secret mono" style="white-space:pre-wrap;font-size:12px">${esc(fullMsg)}</div>
          </div>
          <div class="row" style="flex-direction:column;gap:8px">
            <button class="btn primary block" id="cp-full">📋 一键复制完整话术（地址 + Key + 查额度）</button>
            <button class="btn block" id="cp-key">🔑 仅复制 API Key (sk-...)</button>
            <button class="btn block" id="cp-url">🌐 仅复制 /v1 接口地址</button>
          </div>`
        : `<div class="card" style="background:var(--warn-soft);border-color:transparent;margin-bottom:12px">
            <div style="font-weight:700;font-size:13px;color:var(--warn)">尚未配置朋友公网入口</div>
            <div class="muted" style="margin-top:4px">为防止误泄管理后台地址，未检测到固定域名或临时隧道时已禁止生成分享话术，仅可复制 API Key。</div>
          </div>
          <button class="btn primary block" id="cp-key">🔑 仅复制 API Key (sk-...)</button>`
    }
    `,
    (el) => {
      const fBtn = el.querySelector('#cp-full');
      if (fBtn) {
        fBtn.onclick = async () => {
          await copyText(fullMsg);
          showToast('已复制完整话术，快去微信粘贴吧！');
          closeModal();
        };
      }
      el.querySelector('#cp-key').onclick = async () => {
        await copyText(fullKey);
        showToast('已复制 API Key');
        closeModal();
      };
      const uBtn = el.querySelector('#cp-url');
      if (uBtn) {
        uBtn.onclick = async () => {
          await copyText(apiUrl);
          showToast('已复制 /v1 接口地址');
          closeModal();
        };
      }
    }
  );
}

function openCreateKeyModal() {
  const active = getActiveProfile();
  if (!active) return;
  const epoch = state.sessionEpoch;
  const models = state.knownModels || [];
  let selectedTtl = 'forever';

  openModal(
    '给朋友发新 Key',
    `
    <div class="field">
      <label>① 给谁用？（填朋友昵称就行）</label>
      <input class="input" id="ck-name" placeholder="例如：小明 / 群友A / 自己酒馆" />
    </div>
    <div class="field">
      <label>② 这把 Key 用多久？</label>
      <div class="pill-row" id="ck-ttl-pills">
        <button type="button" class="pill-btn active" data-ttl="forever">永久有效</button>
        <button type="button" class="pill-btn" data-ttl="bj16">到今天 16:00</button>
        <button type="button" class="pill-btn" data-ttl="86400">1 天</button>
        <button type="button" class="pill-btn" data-ttl="604800">7 天</button>
        <button type="button" class="pill-btn" data-ttl="2592000">30 天</button>
      </div>
    </div>
    <details class="help-fold" style="margin-bottom:14px">
      <summary>⚙️ 更多设置（备注 / 限制模型 / 超管，一般不用动 ▾）</summary>
      <div style="margin-top:10px">
        <div class="field">
          <label>用途备注（可选）</label>
          <input class="input" id="ck-purpose" placeholder="例如：酒馆专用 / 每天25次" />
        </div>
        <div class="field">
          <label>到期后怎么处理</label>
          <select class="select" id="ck-action">
            <option value="delete">到期自动删除（推荐）</option>
            <option value="disable">到期先禁用（保留记录）</option>
            <option value="rotate_key">到期自动换新 Key</option>
          </select>
        </div>
        <div class="field">
          <label>能用哪些模型</label>
          <select class="select" id="ck-mmode" ${state.capabilities.modelsSwitch ? '' : 'disabled'}>
            <option value="all">全部模型都能用（默认）</option>
            <option value="whitelist">只给用下面勾选的模型…</option>
          </select>
        </div>
        <div id="ck-wl-box" class="hidden" style="margin-bottom:12px">
          ${
            models.length
              ? models
                  .map(
                    (m) => `
              <label class="check-row">
                <span class="mono" style="font-size:12px">${esc(m)}</span>
                <input type="checkbox" class="ck-wl-item" value="${esc(m)}" />
              </label>`
                  )
                  .join('')
              : '<div class="muted">暂未获取到模型列表，建好后可在「选模型」里勾选</div>'
          }
        </div>
        ${
          state.capabilities.adminToggle
            ? `<label class="check-row" style="margin-bottom:0">
                <div>
                  <div style="font-weight:700;font-size:13px">我自己用（不限次数 / 超管）</div>
                  <div class="muted">无视限额与限流，仅给自己使用，千万别发给别人</div>
                </div>
                <input type="checkbox" id="ck-admin" />
              </label>`
            : ''
        }
      </div>
    </details>
    <button class="btn primary block" id="ck-submit">✨ 生成并复制给朋友</button>
    `,
    (el) => {
      const pills = el.querySelectorAll('#ck-ttl-pills .pill-btn');
      pills.forEach((p) => {
        p.onclick = () => {
          selectedTtl = p.dataset.ttl;
          pills.forEach((x) => x.classList.toggle('active', x === p));
        };
      });
      const mmode = el.querySelector('#ck-mmode');
      const wlBox = el.querySelector('#ck-wl-box');
      mmode.onchange = () => {
        wlBox.classList.toggle('hidden', mmode.value !== 'whitelist');
      };
      el.querySelector('#ck-submit').onclick = async () => {
        if (!isSameSession(active.id, epoch)) {
          closeModal();
          showToast('已切换服务器，本次操作已取消');
          return;
        }
        const btn = el.querySelector('#ck-submit');
        btn.disabled = true;
        btn.textContent = '正在生成...';
        try {
          const adminEl = el.querySelector('#ck-admin');
          const isAdmin = Boolean(adminEl && adminEl.checked);
          const name = el.querySelector('#ck-name').value.trim() || (isAdmin ? 'admin' : 'friend');
          const purpose = el.querySelector('#ck-purpose').value.trim();
          const ttlVal = selectedTtl;
          let ttl_seconds = null;
          let expires_at = null;
          if (ttlVal === 'bj16') {
            expires_at = nextBeijing16Ts();
            if (expires_at <= Math.floor(Date.now() / 1000)) {
              throw new Error('计算到期时间异常，请重试');
            }
          } else if (ttlVal !== 'forever') {
            ttl_seconds = Number(ttlVal);
          }
          const allowed = Array.from(el.querySelectorAll('.ck-wl-item:checked')).map((i) => i.value);
          const created = await apiRequest('/api/token/', {
            method: 'POST',
            profile: active,
            body: {
              name,
              purpose,
              ttl_seconds,
              expires_at,
              expire_action: el.querySelector('#ck-action').value,
              model_mode: mmode.value,
              allowed_models: allowed,
              is_admin: isAdmin,
              unlimited_quota: true,
              remain_quota: 500000,
              expired_time: -1,
            },
          });
          if (!isSameSession(active.id, epoch)) return;
          closeModal();
          await refreshData();
          showToast('生成好啦：' + name);
          if (created && created.data && created.data.key) {
            openCopyKeyModal(created.data);
          }
        } catch (err) {
          showToast('生成失败：' + (err.message || err));
          btn.disabled = false;
          btn.textContent = '✨ 生成并复制给朋友';
        }
      };
    }
  );
}

async function openModelsModal(token) {
  const active = getActiveProfile();
  if (!active) return;
  const epoch = state.sessionEpoch;
  if (!state.capabilities.modelsSwitch) {
    showToast('当前服务端版本不支持单密钥模型白名单开关');
    return;
  }
  const models = state.knownModels || [];
  const curMode = token.model_mode === 'whitelist' ? 'whitelist' : 'all';
  const curAllowed = new Set(Array.isArray(token.allowed_models) ? token.allowed_models : []);

  openModal(
    `模型白名单 · ${token.name}`,
    `
    <div class="field">
      <label>允许该密钥在酒馆看到并调用的模型</label>
      <select class="select" id="mm-mode">
        <option value="all" ${curMode === 'all' ? 'selected' : ''}>全模型放开（默认）</option>
        <option value="whitelist" ${curMode === 'whitelist' ? 'selected' : ''}>仅限下方勾选的模型</option>
      </select>
    </div>
    <div id="mm-list" class="${curMode === 'whitelist' ? '' : 'hidden'}" style="margin-bottom:12px">
      ${
        models.length
          ? models
              .map(
                (m) => `
          <label class="check-row">
            <span class="mono" style="font-size:12px">${esc(m)}</span>
            <input type="checkbox" class="mm-item" value="${esc(m)}" ${curAllowed.has(m) ? 'checked' : ''} />
          </label>`
              )
              .join('')
          : '<div class="muted">当前未检测到上游模型列表</div>'
      }
    </div>
    <button class="btn primary block" id="mm-save">保存模型开关</button>
    `,
    (el) => {
      const modeSel = el.querySelector('#mm-mode');
      const listEl = el.querySelector('#mm-list');
      modeSel.onchange = () => listEl.classList.toggle('hidden', modeSel.value !== 'whitelist');
      el.querySelector('#mm-save').onclick = async () => {
        if (!isSameSession(active.id, epoch)) {
          closeModal();
          return;
        }
        try {
          const allowed = Array.from(el.querySelectorAll('.mm-item:checked')).map((i) => i.value);
          await apiRequest(`/api/token/${encodeURIComponent(token.id)}/models`, {
            method: 'POST',
            profile: active,
            body: { model_mode: modeSel.value, allowed_models: allowed },
          });
          if (!isSameSession(active.id, epoch)) return;
          closeModal();
          await refreshData();
          showToast('模型白名单已生效');
        } catch (err) {
          if (err && (err.status === 404 || err.status === 405)) {
            state.capabilities.modelsSwitch = false;
            showToast('该服务端版本暂不支持模型白名单开关');
            closeModal();
            render();
            return;
          }
          showToast('保存失败：' + (err.message || err));
        }
      };
    }
  );
}

async function openQuotaModal(token) {
  const active = getActiveProfile();
  if (!active) return;
  const epoch = state.sessionEpoch;
  const fullKey = 'sk-' + token.key;

  openModal(`配额与刷新 · ${token.name}`, '<div class="muted">加载配额中...</div>');
  try {
    const q = await apiRequest(`/__gateway/quota?key=${encodeURIComponent(fullKey)}`, { profile: active });
    if (!isSameSession(active.id, epoch)) {
      closeModal();
      return;
    }
    const rows = Array.isArray(q.rows) ? q.rows : [];
    const rf = q.refresh || {};
    const rfDesc =
      rf.effective_mode === 'never'
        ? '不自动刷新'
        : rf.effective_mode === 'interval'
          ? `每 ${Math.max(1, Math.round((rf.effective_interval_seconds || 86400) / 3600))} 小时重置`
          : `每天 ${rf.effective_daily_time || '16:00'} 自动重置`;

    openModal(
      `调整可用次数 · ${token.name}`,
      `
      <div class="stat-box" style="margin-bottom:12px">
        <div class="row-between">
          <span class="muted">次数刷新时间</span>
          <span class="tag primary">${esc(rfDesc)}</span>
        </div>
        <div class="row" style="margin-top:10px">
          <input class="input" id="q-def-in" type="number" min="-1" placeholder="留空=跟随默认，-1=不限" />
          <button class="btn primary sm" id="q-def-save" style="white-space:nowrap">改默认</button>
          <button class="btn danger sm" id="q-reset-all" style="white-space:nowrap">清零</button>
        </div>
      </div>
      <div class="muted" style="margin-bottom:8px">单独给某个模型改次数（留空=跟上面一样，填 -1=不限，填 0=禁止）：</div>
      <div id="q-rows">
        ${rows
          .map((r, idx) => {
            const used = Number(r.used ?? 0);
            const limit = Number(r.quota ?? 0);
            const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;
            const barHtml =
              limit > 0
                ? `<div class="q-bar"><div class="q-bar-fill ${pct >= 80 ? 'warn' : ''}" style="width:${pct}%"></div></div>`
                : '';
            return `
          <div class="quota-row" data-idx="${idx}">
            <div style="min-width:0;flex:1">
              <div class="mono" style="font-size:12px;font-weight:700;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(r.model)}</div>
              <div class="muted">已用 ${esc(used)} / 上限 ${limit === -1 ? '不限' : esc(limit)} · 剩 ${r.remaining === -1 ? '不限' : esc(r.remaining ?? 0)}</div>
              ${barHtml}
            </div>
            <input class="quota-input" type="number" min="-1" />
            <button class="btn sm primary q-row-save">存</button>
          </div>`;
          })
          .join('')}
      </div>
      `,
      (el) => {
        // 严格通过 DOM .value 赋值，绝不把数值拼接进 HTML 属性
        const defInput = el.querySelector('#q-def-in');
        const defVal = q.default;
        if (typeof defVal === 'number' && Number.isSafeInteger(defVal)) {
          defInput.value = String(defVal);
        }

        el.querySelectorAll('.quota-row').forEach((rowEl) => {
          const r = rows[Number(rowEl.dataset.idx)];
          const inp = rowEl.querySelector('.quota-input');
          // 仅展示个性化 custom 值；继承值放 placeholder，避免误保存覆盖继承
          const customVal = r && typeof r.custom === 'number' && Number.isSafeInteger(r.custom) ? r.custom : null;
          if (customVal !== null) {
            inp.value = String(customVal);
          } else {
            inp.value = '';
            inp.placeholder = r && r.quota === -1 ? '继承(不限)' : `继承(${r ? r.quota ?? '-' : '-'})`;
          }

          rowEl.querySelector('.q-row-save').onclick = async () => {
            if (!isSameSession(active.id, epoch)) {
              closeModal();
              return;
            }
            try {
              const parsed = parseStrictQuotaInt(inp.value);
              await apiRequest('/__gateway/quota/model', {
                method: 'POST',
                profile: active,
                body: { key: fullKey, model: r.model, n: parsed },
              });
              if (!isSameSession(active.id, epoch)) return;
              showToast(`已保存 ${r.model} 配额`);
              openQuotaModal(token);
            } catch (err) {
              showToast('保存失败：' + (err.message || err));
            }
          };
        });

        el.querySelector('#q-def-save').onclick = async () => {
          if (!isSameSession(active.id, epoch)) {
            closeModal();
            return;
          }
          try {
            const parsed = parseStrictQuotaInt(defInput.value);
            await apiRequest('/__gateway/quota/default', {
              method: 'POST',
              profile: active,
              body: { key: fullKey, n: parsed },
            });
            if (!isSameSession(active.id, epoch)) return;
            showToast('默认上限已更新');
            openQuotaModal(token);
          } catch (err) {
            showToast('保存失败：' + (err.message || err));
          }
        };

        el.querySelector('#q-reset-all').onclick = () => {
          openConfirmModal(
            `确认清零配额 · ${token.name}`,
            '将清零该密钥本周期全部模型的已用次数，并立刻刷新其配额周期。确认继续？',
            '确认清零',
            async () => {
              if (!isSameSession(active.id, epoch)) {
                closeModal();
                return;
              }
              try {
                await apiRequest('/__gateway/quota/reset', {
                  method: 'POST',
                  profile: active,
                  body: { key: fullKey },
                });
                if (!isSameSession(active.id, epoch)) return;
                showToast('已清零该密钥全部已用次数');
                openQuotaModal(token);
              } catch (err) {
                showToast('清零失败：' + (err.message || err));
              }
            }
          );
        };
      }
    );
  } catch (err) {
    closeModal();
    showToast('读取配额失败：' + (err.message || err));
  }
}

function openMoreModal(token) {
  const active = getActiveProfile();
  if (!active) return;
  const epoch = state.sessionEpoch;

  openModal(
    `操作 · ${token.name}`,
    `
    <div class="row" style="flex-direction:column;gap:8px">
      <button class="btn block" id="op-toggle">${token.status === 1 ? '⏸️ 禁用此密钥' : '▶️ 重新启用此密钥'}</button>
      <button class="btn block" id="op-search">${token.allow_web_search !== false ? '🔍 禁止联网搜索' : '🔍 允许联网搜索'}</button>
      <button class="btn block" id="op-rotate">🔄 换新密钥（旧 Key 立刻失效）</button>
      ${
        state.capabilities.adminToggle
          ? `<button class="btn block" id="op-admin">${token.is_admin ? '⭐ 取消超管全额' : '⭐ 设为超管全额（需加固版）'}</button>`
          : '<div class="muted" style="text-align:center;padding:4px 0">当前服务端不支持超管全额开关</div>'
      }
      <button class="btn danger block" id="op-del">🗑️ 永久删除此密钥</button>
    </div>
    `,
    (el) => {
      el.querySelector('#op-toggle').onclick = async () => {
        if (!isSameSession(active.id, epoch)) return closeModal();
        try {
          await apiRequest(`/api/token/${encodeURIComponent(token.id)}/toggle`, {
            method: 'POST',
            profile: active,
          });
          if (!isSameSession(active.id, epoch)) return;
          closeModal();
          await refreshData();
          showToast('状态已切换');
        } catch (err) {
          showToast(err.message || String(err));
        }
      };

      el.querySelector('#op-search').onclick = async () => {
        if (!isSameSession(active.id, epoch)) return closeModal();
        try {
          await apiRequest(`/api/token/${encodeURIComponent(token.id)}/toggle-search`, {
            method: 'POST',
            profile: active,
          });
          if (!isSameSession(active.id, epoch)) return;
          closeModal();
          await refreshData();
          showToast('联网搜索权限已切换');
        } catch (err) {
          showToast(err.message || String(err));
        }
      };

      el.querySelector('#op-rotate').onclick = () => {
        openConfirmModal(
          `确认换新密钥 · ${token.name}`,
          '换新后旧的 sk- 密钥会立刻作废，朋友必须更换新密钥才能继续使用。确认换新？',
          '确认换新',
          async () => {
            if (!isSameSession(active.id, epoch)) return closeModal();
            try {
              const r = await apiRequest(`/api/token/${encodeURIComponent(token.id)}/rotate`, {
                method: 'POST',
                profile: active,
                body: { reset_timer: true, reset_quota: true },
              });
              if (!isSameSession(active.id, epoch)) return;
              closeModal();
              await refreshData();
              showToast('已换新密钥');
              if (r && r.data && r.data.key) openCopyKeyModal(r.data);
            } catch (err) {
              showToast(err.message || String(err));
            }
          }
        );
      };

      const admBtn = el.querySelector('#op-admin');
      if (admBtn) {
        admBtn.onclick = () => {
          const turningOn = !token.is_admin;
          openConfirmModal(
            turningOn ? `设为超管全额 · ${token.name}` : `取消超管全额 · ${token.name}`,
            turningOn
              ? '开启「超管全额」后该密钥将无视全部配额上限、限流与白名单，直接吃满底层号池，请仅给自己使用！'
              : '取消后该密钥将恢复普通限额与白名单控制。确认继续？',
            turningOn ? '确认开启超管' : '确认取消',
            async () => {
              if (!isSameSession(active.id, epoch)) return closeModal();
              try {
                await apiRequest(`/api/token/${encodeURIComponent(token.id)}/toggle-admin`, {
                  method: 'POST',
                  profile: active,
                });
                if (!isSameSession(active.id, epoch)) return;
                closeModal();
                await refreshData();
                showToast('超管全额状态已更新');
              } catch (err) {
                if (err && (err.status === 404 || err.status === 405)) {
                  state.capabilities.adminToggle = false;
                  showToast('该服务端版本不支持超管全额开关');
                  closeModal();
                  render();
                  return;
                }
                showToast('操作失败：' + (err.message || err));
              }
            },
            { danger: turningOn }
          );
        };
      }

      el.querySelector('#op-del').onclick = () => {
        openConfirmModal(
          `确认永久删除 · ${token.name}`,
          '删除后该密钥与关联配额立即失效且无法恢复，确认删除？',
          '永久删除',
          async () => {
            if (!isSameSession(active.id, epoch)) return closeModal();
            try {
              await apiRequest(`/api/token/${encodeURIComponent(token.id)}`, {
                method: 'DELETE',
                profile: active,
              });
              if (!isSameSession(active.id, epoch)) return;
              closeModal();
              await refreshData();
              showToast('已删除密钥：' + token.name);
            } catch (err) {
              showToast(err.message || String(err));
            }
          }
        );
      };
    }
  );
}

const HOST_PRESETS = {
  cloud: {
    title: '连接云服务器 / 域名后台',
    defaultName: '我的云服务器',
    placeholder: 'https://你的管理域名',
    tip: '☁️ 把你在浏览器打开的 HTTPS 后台网址直接粘进来就行，下面的“家里 Wi-Fi 内网连接”不用勾选。',
    allowHttp: false,
  },
  lan: {
    title: '连接家里电脑（同一 Wi-Fi）',
    defaultName: '家里电脑',
    placeholder: 'http://192.168.1.5:3001',
    tip: '🏠 手机和电脑连同一个 Wi-Fi，填电脑的局域网 IP + :3001（已自动帮你勾好“家里 Wi-Fi 内网连接”）。',
    allowHttp: true,
  },
  portal: {
    title: '连接带暗号入口（/portal-xxx）',
    defaultName: '我的加密后台',
    placeholder: 'https://你的域名/portal-xxxxxx',
    tip: '🔐 把完整的 https://域名/portal-xxx 整段粘进来就行，App 会自动把暗号拆出来加密保存。',
    allowHttp: false,
  },
};

function openHostModal(existing = null, presetKey = null) {
  const preset = !existing && presetKey && HOST_PRESETS[presetKey] ? HOST_PRESETS[presetKey] : null;
  const initAllowHttp = existing ? Boolean(existing.allowPrivateHttp) : Boolean(preset && preset.allowHttp);
  const modalTitle = existing
    ? `修改服务器 · ${existing.name}`
    : preset
      ? preset.title
      : '添加 Egg Relay 服务器';

  openModal(
    modalTitle,
    `
    ${preset ? `<div class="tip-box">${esc(preset.tip)}</div>` : ''}
    <div class="field">
      <label>① 起个名字（方便自己认）</label>
      <input class="input" id="h-name" placeholder="例如：我的 AWS / 家里电脑" value="${esc(existing ? existing.name : preset ? preset.defaultName : '')}" />
    </div>
    <div class="field">
      <label>② 后台网址</label>
      <div class="input-group">
        <input class="input" id="h-url" placeholder="${esc(preset ? preset.placeholder : '例如 https://你的管理域名')}" value="${esc(existing ? existing.baseUrl : '')}" />
        <button type="button" class="btn sm" id="h-paste-url">📋 粘贴</button>
      </div>
      <div class="muted">直接从微信 / 备忘录复制后台链接，点右边「粘贴」就行</div>
    </div>
    <div class="field">
      <label>③ 管理员密码${existing ? '（不改密码请留空）' : ''}</label>
      <div class="input-group">
        <input class="input" id="h-pass" type="password" placeholder="输入或粘贴后台管理员密码" />
        <button type="button" class="btn sm" id="h-paste-pass">📋 粘贴</button>
      </div>
    </div>
    <details class="help-fold">
      <summary>❓ 后台网址和密码去哪找？（方案 A / 桌面版通用 ▾）</summary>
      <div class="help-fold-body">
        <div>• <b>管理员密码在哪找</b>：<br/>
          - <b>桌面整合版（方案 B）</b>：在软件向导/管理页里看，或用记事本打开程序文件夹里的 <span class="mono">gateway/cache/.admin_password</span>。<br/>
          - <b>DIY 版 / 服务器（方案 A）</b>：打开 <span class="mono">gateway/cache/.admin_password</span>，或看你在 <span class="mono">.env</span> 里填的 <span class="mono">GATEWAY_ADMIN_PASSWORD</span>（首次启动日志也会显示）。
        </div>
        <div style="margin-top:6px">• <b>CF 固定域名怎么配管理网址（点 5 下）</b>：<br/>
          1. 打开 Cloudflare 隧道页面，点最下面 <b>+ 添加路由</b> → 选 <b>已发布的应用程序</b><br/>
          2. <b>子域名</b>：填 <span class="mono">admin</span>（最省事，不用改配置）；如果想自己起随机名字，填完后在 <span class="mono">.env</span> 加一行 <span class="mono">GATEWAY_ADMIN_SLUG=你起的名字</span> 并重启<br/>
          3. <b>域</b>：选你自己的域名<br/>
          4. <b>Service URL</b>：填 <span class="mono">http://127.0.0.1:3001</span>（前面一定要带 <span class="mono">http://</span>！）<br/>
          5. 点蓝色 <b>添加路由</b> 保存，然后回来填 <span class="mono">https://前缀.你的域名</span>（别填给朋友用的域名）
        </div>
        <div style="margin-top:6px">• <b>零域名临时隧道（Quick Tunnel）</b>：把电脑端显示的完整 <span class="mono">https://xxx.trycloudflare.com/portal-xxxxxx</span> 整段粘贴进来就行。</div>
        <div style="margin-top:6px">• <b>家里电脑 / Tailscale 内网</b>：填 <span class="mono">http://电脑IP:3001</span>（如 <span class="mono">http://192.168.1.5:3001</span>）并勾上「家里 Wi-Fi 内网连接」；若连不上，检查电脑网关是否监听 <span class="mono">0.0.0.0</span> 且防火墙放行了 3001 端口。</div>
      </div>
    </details>
    ${
      isNativeApp()
        ? `<label class="check-row" style="margin-bottom:8px">
            <div>
              <div style="font-weight:700;font-size:13px">记住密码（下次打开免输入）</div>
              <div class="muted">手机安全芯片加密保存；点“退出登录”会自动清空</div>
            </div>
            <input type="checkbox" id="h-rem" ${existing && existing.rememberSecret ? 'checked' : ''} />
          </label>`
        : '<div class="muted" style="margin-bottom:10px">当前为浏览器预览模式：密码仅临时记住，不会保存。</div>'
    }
    <label class="check-row" style="margin-bottom:14px">
      <div>
        <div style="font-weight:700;font-size:13px">家里 Wi-Fi 内网连接（允许 http://）</div>
        <div class="muted">只有连家里电脑 <span class="mono">192.168.x.x</span> 时才开；公网域名必须用 https://</div>
      </div>
      <input type="checkbox" id="h-allow-http" ${initAllowHttp ? 'checked' : ''} />
    </label>
    <div id="h-err" class="hidden" style="background:var(--danger-soft);color:var(--danger);border-radius:12px;padding:10px 12px;font-size:12px;line-height:1.55;margin-bottom:12px"></div>
    <button class="btn primary block" id="h-save">连接并保存</button>
    `,
    (el) => {
      const urlInp = el.querySelector('#h-url');
      const passInp = el.querySelector('#h-pass');
      const allowHttpEl = el.querySelector('#h-allow-http');
      const remEl = el.querySelector('#h-rem');
      const errBox = el.querySelector('#h-err');
      const showFormErr = (msg) => {
        if (!errBox) return showToast(msg);
        errBox.textContent = msg;
        errBox.classList.remove('hidden');
      };
      const clearFormErr = () => {
        if (errBox) errBox.classList.add('hidden');
      };
      let lastWasCrossOrigin = false;

      el.querySelector('#h-paste-url').onclick = async () => {
        const t = await pasteClipboardText();
        if (!t) {
          showToast('剪贴板为空，请长按输入框手动粘贴');
          return;
        }
        urlInp.value = t;
        urlInp.dispatchEvent(new Event('input'));
        showToast('已粘贴网址');
      };

      el.querySelector('#h-paste-pass').onclick = async () => {
        const t = await pasteClipboardText();
        if (!t) {
          showToast('剪贴板为空，请长按输入框手动粘贴');
          return;
        }
        passInp.value = t;
        showToast('已粘贴密码');
      };

      // 编辑模式下若修改为不同 origin，自动重置允许 HTTP 与记住密码开关，防止沿用旧主机高权限设置
      if (existing) {
        urlInp.addEventListener('input', () => {
          const v = urlInp.value.trim();
          let same = false;
          try {
            const p = normalizeAndValidateServerUrl(v, { allowPrivateHttp: true });
            same = p.origin === existing.baseUrl;
          } catch {
            same = false;
          }
          if (!same && !lastWasCrossOrigin) {
            allowHttpEl.checked = false;
            if (remEl) remEl.checked = false;
            lastWasCrossOrigin = true;
          } else if (same) {
            lastWasCrossOrigin = false;
          }
        });
      }

      el.querySelector('#h-save').onclick = async () => {
        clearFormErr();
        const btn = el.querySelector('#h-save');
        const name = el.querySelector('#h-name').value.trim() || 'Egg Relay';
        const rawUrl = urlInp.value.trim();
        const inputPass = passInp.value;
        const allowPrivateHttp = allowHttpEl.checked;
        const rememberSecret = Boolean(remEl && remEl.checked && isNativeApp());

        let parsed;
        try {
          parsed = normalizeAndValidateServerUrl(rawUrl, { allowPrivateHttp });
        } catch (err) {
          showFormErr(err.message || String(err));
          return;
        }

        const prevSameOriginSecret =
          existing && !isHostLocked(existing.id) && parsed.origin === existing.baseUrl
            ? await getHostSecret(existing, existing.baseUrl)
            : null;

        let resolvedCreds;
        try {
          resolvedCreds = resolveHostEditCredentials({
            existingProfile: existing,
            parsedUrl: parsed,
            inputPassword: inputPass,
            prevSameOriginSecret,
          });
        } catch (err) {
          showFormErr(err.message || String(err));
          return;
        }

        const executeSave = async () => {
          const profile = {
            id: existing ? existing.id : 'h_' + Date.now().toString(36),
            name,
            baseUrl: parsed.baseUrl,
            hasPortal: Boolean(resolvedCreds.portal),
            allowPrivateHttp: Boolean(parsed.isHttp && allowPrivateHttp),
            rememberSecret,
          };

          btn.disabled = true;
          btn.textContent = '正在核验管理身份...';
          try {
            // 先验证新目标登录态（失败时不破坏原有主机配置与旧凭据）
            await loginProfile(profile, {
              password: resolvedCreds.password,
              portal: resolvedCreds.portal,
            });
            // 验证通过后，若换了 origin 则清理旧 (profileId, oldOrigin) 会话与凭据绑定
            if (existing && !resolvedCreds.isSameOrigin) {
              await clearHostSession(existing.id, {
                origin: existing.baseUrl,
                wipeMemorySecret: true,
                wipeKeystoreSecret: true,
              });
            }
            await setHostSecret(
              profile.id,
              profile.baseUrl,
              { password: resolvedCreds.password, portal: resolvedCreds.portal },
              { rememberInKeystore: rememberSecret }
            );

            const list = loadProfiles();
            const idx = list.findIndex((x) => x.id === profile.id);
            if (idx >= 0) list[idx] = profile;
            else list.push(profile);
            saveProfiles(list);
            setActiveProfileId(profile.id);
            resetHostScopedState();
            closeModal();
            state.tab = 'keys';
            showToast('身份核验通过！已连接 ' + name);
            await refreshData();
          } catch (err) {
            showFormErr('连接失败：' + (err.message || err));
            btn.disabled = false;
            btn.textContent = '连接并保存';
          }
        };

        if (existing && !resolvedCreds.isSameOrigin) {
          openConfirmModal(
            '确认更换服务器地址',
            `主机「${existing.name}」地址将从 ${existing.baseUrl} 变更为 ${parsed.baseUrl}。旧地址的会话与加密凭据将在新地址验证成功后彻底清理。确认继续？`,
            '确认更换并验证',
            executeSave,
            { danger: false }
          );
        } else {
          await executeSave();
        }
      };
    }
  );
}

function renderKeysView() {
  const active = getActiveProfile();
  if (state.needUnlock && active) {
    return `
      <div class="card">
        <div class="card-title">🔒 需要输入密码</div>
        <div class="muted" style="margin-bottom:12px">
          为了保护你的账号安全，请先输入管理员密码进入 <b style="color:var(--text)">${esc(active.name)}</b>。
        </div>
        <button class="btn primary block" id="btn-unlock-now">🔓 输入密码进入</button>
      </div>
    `;
  }
  if (state.error) {
    return `
      <div class="card">
        <div class="card-title" style="color:var(--danger)">连不上服务器</div>
        <div class="muted" style="margin-bottom:8px">${esc(state.error)}</div>
        <div class="muted" style="margin-bottom:12px">排查建议：检查后台网址有没有多空格；如果连家里电脑，确认手机和电脑在同一个 Wi-Fi 且电脑已启动 Egg Relay。</div>
        <div class="row">
          <button class="btn primary sm" id="btn-retry">重新连接</button>
          <button class="btn sm" id="btn-go-hosts">修改服务器</button>
        </div>
      </div>
    `;
  }
  if (state.loading && !state.tokens.length) {
    return `<div class="card"><div class="muted">正在拉取好友 Key 列表...</div></div>`;
  }
  const quotaSummary = summarizeKeyQuotaUsage(state.tokens, state.quotaOverview);
  const cards = state.tokens
    .map((t) => {
      const fullKey = 'sk-' + t.key;
      const masked = fullKey.slice(0, 11) + '...' + fullKey.slice(-6);
      const wlCnt = Array.isArray(t.allowed_models) ? t.allowed_models.length : 0;
      const modelTag =
        t.model_mode === 'whitelist'
          ? `<span class="tag warn">限 ${wlCnt} 个模型</span>`
          : `<span class="tag">全模型</span>`;
      const qInfo = state.quotaOverview ? state.quotaOverview[fullKey] || null : null;
      const rawUsed = qInfo ? qInfo.total_used : null;
      const hasValidUsed = typeof rawUsed === 'number' && Number.isFinite(rawUsed) && rawUsed >= 0;
      const defQuota = qInfo && typeof qInfo.default === 'number' ? qInfo.default : null;
      const usageTag = hasValidUsed
        ? `<span class="tag primary">本周期已用 ${esc(rawUsed)} 次${t.is_admin ? '' : defQuota === -1 ? ' · 不限' : defQuota !== null ? ` · 默限 ${esc(defQuota)}` : ''}</span>`
        : '';
      return `
        <div class="card key-card">
          <div class="row-between">
            <div class="row wrap" style="min-width:0">
              <span style="font-weight:800;font-size:15px">${esc(t.name)}</span>
              ${t.is_admin ? '<span class="tag ok">超管</span>' : ''}
              <span class="tag ${t.status === 1 ? 'ok' : 'err'}">${t.status === 1 ? '可用' : '已停用'}</span>
              ${modelTag}
              ${usageTag}
            </div>
          </div>
          ${t.purpose ? `<div class="muted">备注：${esc(t.purpose)}</div>` : ''}
          <div class="key-secret mono">${esc(masked)} · ${esc(formatExpiry(t))}</div>
          <div class="key-actions">
            <button class="btn sm primary js-copy" data-id="${esc(t.id)}">发给朋友</button>
            <button class="btn sm js-quota" data-id="${esc(t.id)}">查/改额度</button>
            <button class="btn sm js-models" data-id="${esc(t.id)}" ${state.capabilities.modelsSwitch ? '' : 'disabled'}>选模型</button>
            <button class="btn sm js-more" data-id="${esc(t.id)}">⋯</button>
          </div>
        </div>
      `;
    })
    .join('');

  const summaryBar = state.tokens.length
    ? `<div class="summary-strip">
         <div class="muted">共 <b style="color:var(--text)">${state.tokens.length}</b> 把 Key</div>
         <div class="muted">${
           quotaSummary.mode === 'complete'
             ? `本周期合计已用 <b style="color:var(--primary)">${esc(quotaSummary.totalUsed)}</b> 次`
             : quotaSummary.mode === 'partial'
               ? `已统计 ${esc(quotaSummary.counted)}/${esc(quotaSummary.total)} 把 · 合计 <b style="color:var(--primary)">${esc(quotaSummary.totalUsed)}</b> 次`
               : esc(quotaSummary.label)
         }</div>
       </div>`
    : '';

  return (
    (summaryBar + cards) ||
    `<div class="card"><div class="card-title">还没有发过 Key</div><div class="muted">点右下角「+ 发新 Key」，填个朋友名字就能一键生成并复制发给对方啦。</div></div>`
  );
}

function formatTokNum(n) {
  const v = Number(n || 0);
  if (!Number.isFinite(v) || v <= 0) return '0';
  if (v >= 1000000) return (v / 1000000).toFixed(2) + 'M';
  if (v >= 10000) return (v / 1000).toFixed(1) + 'K';
  return v.toLocaleString();
}

function formatTokCn(n) {
  const v = Number(n || 0);
  if (!Number.isFinite(v) || v <= 0) return '0';
  if (v >= 100000000) return (v / 100000000).toFixed(2).replace(/\.?0+$/, '') + ' 亿';
  if (v >= 10000) return Math.round(v / 10000).toLocaleString() + ' 万';
  return v.toLocaleString();
}

function formatResetDur(sec) {
  const s = Math.max(0, Math.floor(Number(sec || 0)));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h} 小时 ${m} 分钟`;
  return `${m} 分钟`;
}

function renderUpstreamPoolCard() {
  if (state.upstreamQuotasStatus === 'unavailable') {
    return `
      <div class="card">
        <div class="row-between" style="margin-bottom:4px">
          <div class="card-title" style="margin:0">🔋 上游号池模型额度总量</div>
          <span class="tag warn">暂时不可用</span>
        </div>
        <div class="muted">${esc(state.upstreamQuotasError || '上游反代暂时无法响应')}（不影响发 Key 与配额管理）</div>
      </div>
    `;
  }
  const uq = state.upstreamQuotas;
  if (!uq || !Array.isArray(uq.models)) return '';
  const tiers = uq.tier_counts && typeof uq.tier_counts === 'object'
    ? Object.entries(uq.tier_counts).map(([k, v]) => `${k}: ${v}`).join(' · ')
    : '';
  const rowsHtml = uq.models
    .map((m) => {
      const remCalls = Number(m.remaining_calls || 0);
      const totCalls = Number(m.total_calls || 0);
      const usedCalls = Number(m.used_calls || 0);
      const callPct = totCalls > 0 ? Math.min(100, Math.round((remCalls / totCalls) * 100)) : 0;
      const hasTok = Boolean(m.has_token_limit && m.total_tokens);
      const remTok = Number(m.remaining_tokens || 0);
      const totTok = Number(m.total_tokens || 0);
      const usedTok = Number(m.used_tokens || 0);
      const tokPct = hasTok && totTok > 0 ? Math.min(100, Math.round((remTok / totTok) * 100)) : 0;
      const avail = Number(m.available_accounts || 0);
      const elig = Number(m.eligible_accounts || 0);
      const ok = avail > 0 && remCalls > 0;
      return `
        <div class="pool-model-row">
          <div class="row-between">
            <span class="mono" style="font-size:12px;font-weight:800">${esc(m.model)}</span>
            <span class="tag ${ok ? 'ok' : 'err'}">${ok ? `可用 ${avail}/${elig}` : '已用尽'}</span>
          </div>
          <div>
            <div class="row-between muted">
              <span>调用次数</span>
              <span><b style="color:var(--text)">${esc(remCalls)}</b> / ${esc(totCalls)} 次（已用 ${esc(usedCalls)}）</span>
            </div>
            <div class="q-bar"><div class="q-bar-fill ${callPct <= 20 ? 'warn' : ''}" style="width:${callPct}%"></div></div>
          </div>
          ${
            hasTok
              ? `<div>
                  <div class="row-between muted">
                    <span>Token 额度</span>
                    <span><b style="color:var(--ok)">${esc(formatTokCn(remTok))}</b> / ${esc(formatTokCn(totTok))}（已用 ${esc(formatTokCn(usedTok))}）</span>
                  </div>
                  <div class="q-bar"><div class="q-bar-fill ${tokPct <= 20 ? 'warn' : 'tok'}" style="width:${tokPct}%"></div></div>
                </div>`
              : ''
          }
        </div>
      `;
    })
    .join('');

  return `
    <div class="card">
      <div class="row-between" style="margin-bottom:8px">
        <div class="card-title" style="margin:0">🔋 上游号池模型额度总量</div>
        ${tiers ? `<span class="tag primary">${esc(tiers)}</span>` : ''}
      </div>
      <div class="grid-2" style="margin-bottom:10px">
        <div class="stat-box">
          <div class="muted">已启用账号</div>
          <div class="stat-num" style="font-size:18px">${esc(uq.enabled_accounts ?? 0)} / ${esc(uq.total_accounts ?? 0)}</div>
        </div>
        <div class="stat-box">
          <div class="muted">距离下次重置</div>
          <div class="stat-num" style="font-size:16px">${esc(formatResetDur(uq.quota_reset_in_seconds))}</div>
        </div>
      </div>
      <div style="display:flex;flex-direction:column;gap:8px">${rowsHtml}</div>
    </div>
  `;
}

function renderStatusView() {
  const h = state.health || {};
  const stats = h.stats || {};
  const ls = state.logStats || {};
  const origin = state.friendBaseUrl;
  const apiUrl = origin ? `${origin}/v1` : '未配置朋友公网入口（安全策略：不回退管理地址）';
  const myUrl = origin ? `${origin}/my` : '';

  const logsHtml = state.logsError
    ? `<div class="muted" style="color:var(--danger)">日志加载失败：${esc(state.logsError)}</div>`
    : state.logs.length
      ? state.logs
          .map((l) => {
            const pt = Number(l.prompt_tokens || 0);
            const ct = Number(l.completion_tokens || 0);
            const tt = Number(l.total_tokens || pt + ct || 0);
            const tokLine =
              tt > 0
                ? `<div class="muted">🪙 总 ${esc(tt.toLocaleString())} tok（输入 ${esc(pt.toLocaleString())} / 输出 ${esc(ct.toLocaleString())}）</div>`
                : '';
            return `
        <div class="log-item">
          <div class="row-between">
            <span class="mono" style="font-size:12px;font-weight:700">${esc(l.model || '-')}</span>
            <span class="tag ${Number(l.status) === 200 ? 'ok' : 'err'}">HTTP ${esc(l.status || '-')}</span>
          </div>
          <div class="muted">${esc(l.key_name || l.key_id || 'unknown')} · ${Math.round(Number(l.duration_ms || 0))}ms ${l.error_type ? '· ' + esc(l.error_type) : ''}</div>
          ${tokLine}
        </div>`;
          })
          .join('')
      : '<div class="muted">暂无日志，可点击「刷新日志」拉取</div>';

  return `
    ${renderUpstreamPoolCard()}
    <div class="card">
      <div class="card-title">服务状态</div>
      <div class="grid-2">
        <div class="stat-box">
          <div class="muted">已配置密钥</div>
          <div class="stat-num">${state.tokens.length}</div>
        </div>
        <div class="stat-box">
          <div class="muted">累计有效请求</div>
          <div class="stat-num">${esc(stats.requests ?? 0)}</div>
        </div>
      </div>
    </div>
    <div class="card">
      <div class="row-between" style="margin-bottom:8px">
        <div class="card-title" style="margin:0">Token 消耗统计</div>
        <span class="muted">${state.logsOnlyError ? '全部失败记录统计' : '全部筛选记录统计'}</span>
      </div>
      ${
        state.logsError
          ? `<div class="muted" style="color:var(--danger)">统计暂不可用（日志加载失败）</div>`
          : state.logStats
            ? `<div style="display:grid;grid-template-columns:repeat(3,1fr);gap:8px">
                <div class="stat-box">
                  <div class="muted">输入 Token</div>
                  <div class="stat-num" style="font-size:18px">${esc(formatTokNum(ls.prompt_tokens))}</div>
                </div>
                <div class="stat-box">
                  <div class="muted">输出 Token</div>
                  <div class="stat-num" style="font-size:18px">${esc(formatTokNum(ls.completion_tokens))}</div>
                </div>
                <div class="stat-box">
                  <div class="muted">总 Token</div>
                  <div class="stat-num" style="font-size:18px">${esc(formatTokNum(ls.total_tokens))}</div>
                </div>
              </div>`
            : `<div class="muted">暂无统计，点击下方「刷新日志」拉取</div>`
      }
    </div>
    <div class="card">
      <div class="card-title">朋友访问地址</div>
      <div class="key-secret mono" style="margin-bottom:8px">${esc(apiUrl)}</div>
      <div class="row">
        ${origin ? '<button class="btn sm primary" id="st-cp-v1">复制 /v1 地址</button>' : ''}
        ${myUrl ? '<button class="btn sm" id="st-cp-my">复制 /my 查额度页</button>' : ''}
      </div>
    </div>
    <div class="card">
      <div class="row-between" style="margin-bottom:10px">
        <div class="card-title" style="margin:0">最近 60 条调用日志</div>
        <div class="row">
          <label class="row muted" style="gap:4px">
            <input type="checkbox" id="log-err-only" ${state.logsOnlyError ? 'checked' : ''} /> 仅失败
          </label>
          <button class="btn sm" id="btn-load-logs">刷新日志</button>
        </div>
      </div>
      <div style="display:flex;flex-direction:column;gap:8px">${logsHtml}</div>
    </div>
  `;
}

function renderHostsView() {
  const list = loadProfiles();
  const active = getActiveProfile();
  const cards = list
    .map((p) => {
      const isCur = active && active.id === p.id;
      return `
        <div class="card">
          <div class="row-between" style="margin-bottom:6px">
            <div class="row wrap">
              <span style="font-weight:800;font-size:15px">${esc(p.name)}</span>
              ${isCur ? '<span class="tag ok">正在使用</span>' : ''}
              ${p.rememberSecret ? '<span class="tag primary">已安全记住密码</span>' : '<span class="tag">每次需输密码</span>'}
            </div>
          </div>
          <div class="muted mono" style="word-break:break-all;margin-bottom:10px">${esc(displayHostUrl(p))}</div>
          <div class="row wrap">
            ${isCur ? '' : `<button class="btn sm primary js-use-host" data-id="${esc(p.id)}">切换到这台</button>`}
            ${isCur ? `<button class="btn sm js-logout-host" data-id="${esc(p.id)}">退出登录</button>` : ''}
            <button class="btn sm js-edit-host" data-id="${esc(p.id)}">修改</button>
            <button class="btn sm danger js-del-host" data-id="${esc(p.id)}">删除</button>
          </div>
        </div>
      `;
    })
    .join('');

  if (!list.length) {
    return `
      <div class="card hero-card">
        <div class="card-title">👋 欢迎使用 Egg Relay 手机发 Key 助手</div>
        <div class="muted">只需要 1 分钟连上你的后台，以后就能随时在手机上给朋友发 Key、改次数、看报错啦！</div>
        <div class="step-list">
          <div class="step-item"><span class="step-num">1</span><span>在下面选一下你的 Egg Relay 装在哪</span></div>
          <div class="step-item"><span class="step-num">2</span><span>粘贴后台网址和管理员密码，点「连接并保存」</span></div>
          <div class="step-item"><span class="step-num">3</span><span>连上后点「+ 发新 Key」就能一键复制发给朋友</span></div>
        </div>
      </div>

      <div class="card">
        <div class="card-title" style="margin-bottom:10px">👇 第一步：你的 Egg Relay 装在哪？</div>
        <div class="scene-grid">
          <button class="scene-btn js-add-preset" data-preset="cloud">
            <div class="scene-ico">☁️</div>
            <div>
              <div class="scene-title">云服务器 / 域名后台（推荐）</div>
              <div class="scene-desc">装在 AWS / VPS 上，有 https:// 管理域名，手机 4G/5G 随时连</div>
            </div>
          </button>
          <button class="scene-btn js-add-preset" data-preset="lan">
            <div class="scene-ico">🏠</div>
            <div>
              <div class="scene-title">家里电脑（同一 Wi-Fi）</div>
              <div class="scene-desc">装在自己电脑上，手机连家里同一个 Wi-Fi，填 192.168.x.x:3001</div>
            </div>
          </button>
          <button class="scene-btn js-add-preset" data-preset="portal">
            <div class="scene-ico">🔐</div>
            <div>
              <div class="scene-title">带暗号链接（/portal-xxx）</div>
              <div class="scene-desc">你的后台网址后面带 /portal-一串字符，选这个直接整段粘贴</div>
            </div>
          </button>
        </div>
      </div>
      <details class="help-fold">
        <summary>📖 新手喂饭攻略：网址和密码去哪找？（点我查看 ▾）</summary>
        <div class="help-fold-body">
          <div><b>① 管理员密码在哪找？</b><br/>
            • <b>桌面整合版</b>：在软件向导里查看，或用记事本打开程序目录下的 <span class="mono">gateway/cache/.admin_password</span>。<br/>
            • <b>DIY 版 / 服务器</b>：看 <span class="mono">gateway/cache/.admin_password</span> 文件或 <span class="mono">.env</span> 里的 <span class="mono">GATEWAY_ADMIN_PASSWORD</span>。
          </div>
          <div style="margin-top:6px"><b>② 用 CF 固定域名怎么配管理网址？（点 5 下）</b><br/>
            1. 打开 Cloudflare 隧道页面，点最下面 <b>+ 添加路由</b> → 选 <b>已发布的应用程序</b><br/>
            2. <b>子域名</b>：填 <span class="mono">admin</span>（最省事，不用改配置）；想自己起随机名字就在 <span class="mono">.env</span> 加一行 <span class="mono">GATEWAY_ADMIN_SLUG=名字</span> 并重启<br/>
            3. <b>域</b>：选你自己的域名<br/>
            4. <b>Service URL</b>：填 <span class="mono">http://127.0.0.1:3001</span>（一定要带 <span class="mono">http://</span>！）<br/>
            5. 点蓝色 <b>添加路由</b> 保存，然后回来选「☁️ 云服务器 / 域名后台」填 <span class="mono">https://前缀.你的域名</span>！
          </div>
          <div style="margin-top:6px"><b>③ 没域名（用临时隧道 Quick Tunnel）怎么连？</b><br/>
            直接选上面第 3 张卡片「🔐 带暗号链接」，把电脑端给出的 <span class="mono">https://xxx.trycloudflare.com/portal-xxxxxx</span> 整段粘进去就行！
          </div>
        </div>
      </details>
    `;
  }

  return `
    <div class="card">
      <div class="row-between" style="margin-bottom:8px">
        <div class="card-title" style="margin:0">我的服务器</div>
        <button class="btn sm primary" id="btn-add-host">+ 添加新服务器</button>
      </div>
      <div class="muted">支持同时管理多台 Egg Relay（云服务器、家里电脑都可以随时切换）。</div>
    </div>
    ${cards}
  `;
}

function render() {
  const active = getActiveProfile();
  const theme = loadTheme();
  const bodyHtml =
    state.tab === 'keys'
      ? renderKeysView()
      : state.tab === 'status'
        ? renderStatusView()
        : renderHostsView();

  document.getElementById('app').innerHTML = `
    <div class="app-shell">
      <header class="topbar">
        <div class="brand">
          <img class="brand-logo" src="./app-icon.png" alt="" style="object-fit:cover;padding:0" />
          <div style="min-width:0">
            <div class="brand-title">${esc(active ? active.name : 'Egg Relay 手机助手')}</div>
            <div class="brand-sub">${esc(active ? displayHostUrl(active) : '连上后台就能在手机发 Key 啦')}</div>
          </div>
        </div>
        <div class="topbar-actions">
          <button class="btn sm" id="btn-theme">${theme === 'dark' ? '☀️' : '🌙'}</button>
          ${active ? `<button class="btn sm" id="btn-refresh" ${state.loading ? 'disabled' : ''}><span class="spin-icon ${state.loading ? 'spinning' : ''}">↻</span></button>` : ''}
        </div>
      </header>

      <main class="content">${bodyHtml}</main>

      ${state.tab === 'keys' && active && !state.error && !state.needUnlock ? '<button class="fab" id="btn-fab-create">+ 发新 Key</button>' : ''}

      <nav class="bottom-nav">
        <button class="nav-item ${state.tab === 'keys' ? 'active' : ''}" data-tab="keys">
          <span class="nav-icon">🔑</span>
          <span>发 Key</span>
        </button>
        <button class="nav-item ${state.tab === 'status' ? 'active' : ''}" data-tab="status">
          <span class="nav-icon">📊</span>
          <span>运行情况</span>
        </button>
        <button class="nav-item ${state.tab === 'hosts' ? 'active' : ''}" data-tab="hosts">
          <span class="nav-icon">🖥️</span>
          <span>服务器</span>
        </button>
      </nav>
    </div>
  `;

  document.getElementById('btn-theme').onclick = () => {
    saveTheme(loadTheme() === 'dark' ? 'light' : 'dark');
    render();
  };
  const rBtn = document.getElementById('btn-refresh');
  if (rBtn) {
    rBtn.onclick = async () => {
      await refreshData({ manual: true });
      if (state.tab === 'status' && getActiveProfile() && !state.needUnlock) {
        await loadLogs();
      }
    };
  }

  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.onclick = () => {
      state.tab = btn.dataset.tab;
      render();
      if (state.tab === 'status' && getActiveProfile() && !state.needUnlock) loadLogs();
    };
  });

  const unlockBtn = document.getElementById('btn-unlock-now');
  if (unlockBtn && active) unlockBtn.onclick = () => openUnlockModal(active);

  const fab = document.getElementById('btn-fab-create');
  if (fab) fab.onclick = openCreateKeyModal;
  const retry = document.getElementById('btn-retry');
  if (retry) retry.onclick = refreshData;
  const goHosts = document.getElementById('btn-go-hosts');
  if (goHosts) goHosts.onclick = () => { state.tab = 'hosts'; render(); };

  const byId = new Map(state.tokens.map((t) => [String(t.id), t]));
  document.querySelectorAll('.js-copy').forEach((b) => {
    b.onclick = () => openCopyKeyModal(byId.get(b.dataset.id));
  });
  document.querySelectorAll('.js-quota').forEach((b) => {
    b.onclick = () => openQuotaModal(byId.get(b.dataset.id));
  });
  document.querySelectorAll('.js-models').forEach((b) => {
    b.onclick = () => openModelsModal(byId.get(b.dataset.id));
  });
  document.querySelectorAll('.js-more').forEach((b) => {
    b.onclick = () => openMoreModal(byId.get(b.dataset.id));
  });

  const cpV1 = document.getElementById('st-cp-v1');
  if (cpV1) cpV1.onclick = async () => { await copyText(state.friendBaseUrl + '/v1'); showToast('已复制 /v1 地址'); };
  const cpMy = document.getElementById('st-cp-my');
  if (cpMy) cpMy.onclick = async () => { await copyText(state.friendBaseUrl + '/my'); showToast('已复制 /my 查额度地址'); };
  const loadLogBtn = document.getElementById('btn-load-logs');
  if (loadLogBtn) loadLogBtn.onclick = loadLogs;
  const errOnly = document.getElementById('log-err-only');
  if (errOnly) errOnly.onchange = () => { state.logsOnlyError = errOnly.checked; loadLogs(); };

  const addHost = document.getElementById('btn-add-host');
  if (addHost) addHost.onclick = () => openHostModal(null);
  document.querySelectorAll('.js-add-preset').forEach((b) => {
    b.onclick = () => openHostModal(null, b.dataset.preset);
  });

  const profiles = loadProfiles();
  document.querySelectorAll('.js-use-host').forEach((b) => {
    b.onclick = () => {
      setActiveProfileId(b.dataset.id);
      resetHostScopedState();
      state.tab = 'keys';
      refreshData();
    };
  });
  document.querySelectorAll('.js-logout-host').forEach((b) => {
    b.onclick = async () => {
      const target = profiles.find((x) => x.id === b.dataset.id);
      if (!target) return;
      const res = await logoutProfile(target);
      resetHostScopedState();
      state.needUnlock = true;
      showToast(res && res.warning ? res.warning : '已退出登录并清除本机凭据');
      render();
    };
  });
  document.querySelectorAll('.js-edit-host').forEach((b) => {
    b.onclick = () => openHostModal(profiles.find((x) => x.id === b.dataset.id));
  });
  document.querySelectorAll('.js-del-host').forEach((b) => {
    b.onclick = () => {
      const target = profiles.find((x) => x.id === b.dataset.id);
      if (!target) return;
      openConfirmModal(
        `删除主机 · ${target.name}`,
        '将从本机移除该主机配置并彻底清除对应的加密凭据与会话。确认删除？',
        '确认删除',
        async () => {
          const res = await deleteProfile(target, {
            onResetActiveState: resetHostScopedState,
          });
          closeModal();
          if (!res.ok) {
            if (res.deletingActive) {
              state.needUnlock = true;
            }
            showToast(res.warning);
            render();
            return;
          }
          showToast('已删除服务器并清除本机凭据');
          if (res.deletingActive) {
            if (res.nextActive) {
              await refreshData();
            } else {
              state.tab = 'hosts';
              render();
            }
          } else {
            render();
          }
        }
      );
    };
  });
}

migrateLegacyPlaintextStorage();
saveTheme(loadTheme());
if (getActiveProfile()) {
  refreshData();
} else {
  state.tab = 'hosts';
  render();
}
