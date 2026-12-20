/**
 * Egg Relay Mobile 纯函数核心逻辑模块（零平台依赖，供前端与 Node 自动化回归测试共用）
 */

const EIGHT_HOURS_MS = 8 * 3600 * 1000;
const ONE_DAY_MS = 24 * 3600 * 1000;

/**
 * 计算下一个北京时间 16:00 的 Unix 秒级时间戳（保证严格大于当前时间）。
 * 采用 (nowMs + 8h) 读取 UTC 年月日，再以 Date.UTC(y, m, d, 8, 0, 0) 作为当日北京时间 16:00。
 */
export function nextBeijing16Ts(nowMs = Date.now()) {
  const curMs = Number(nowMs);
  const bj = new Date(curMs + EIGHT_HOURS_MS);
  let targetMs = Date.UTC(
    bj.getUTCFullYear(),
    bj.getUTCMonth(),
    bj.getUTCDate(),
    8,
    0,
    0,
    0
  );
  if (targetMs <= curMs) {
    targetMs += ONE_DAY_MS;
  }
  return Math.floor(targetMs / 1000);
}

/**
 * 判断主机名是否属于可信私网/局域网（localhost / RFC1918 / Tailscale 100.64.0.0/10 / .local / .lan）。
 */
export function isTrustedPrivateHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return false;
  if (h === 'localhost' || h === '::1') return true;
  if (h.endsWith('.local') || h.endsWith('.lan') || h.endsWith('.internal')) return true;

  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  const c = Number(m[3]);
  const d = Number(m[4]);
  if ([a, b, c, d].some((n) => n < 0 || n > 255)) return false;

  if (a === 127) return true; // 127.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 100 && b >= 64 && b <= 127) return true; // Tailscale CGNAT 100.64.0.0/10
  return false;
}

/**
 * 规范化并严格校验用户输入的管理后台地址：
 * - 缺协议时默认补 https://（绝不自动补 http://）
 * - 禁止非法 URL、非 http/https 协议、空白字符
 * - 禁止公网明文 HTTP；私网 HTTP 必须显式传入 allowPrivateHttp=true
 * - 自动提取 /portal-<token> 并生成遮蔽后的展示地址 maskedUrl
 */
export function normalizeAndValidateServerUrl(rawUrl, { allowPrivateHttp = false } = {}) {
  let s = String(rawUrl || '').trim();
  if (!s) {
    throw new Error('请填写服务器后台地址');
  }
  if (/\s/.test(s)) {
    throw new Error('服务器地址不能包含空格');
  }
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s)) {
    s = 'https://' + s;
  }

  let u;
  try {
    u = new URL(s);
  } catch {
    throw new Error('服务器地址格式无效，请检查域名或 IP');
  }

  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new Error(`不支持的协议：${u.protocol}，仅支持 https://`);
  }
  if (!u.hostname) {
    throw new Error('服务器地址缺少主机名');
  }

  const isHttp = u.protocol === 'http:';
  const isPrivate = isTrustedPrivateHost(u.hostname);
  if (isHttp) {
    if (!isPrivate) {
      throw new Error('安全策略：禁止对公网地址使用明文 HTTP，请改用 HTTPS 或 Tailscale 内网');
    }
    if (!allowPrivateHttp) {
      throw new Error('当前为内网明文 HTTP 地址，请先勾选「允许可信内网 HTTP」确认风险');
    }
  }

  let portal = '';
  const pm = u.pathname.match(/\/portal-([^/?#]+)/i);
  if (pm && pm[1]) {
    portal = pm[1];
  }

  const origin = `${u.protocol}//${u.host}`;
  const maskedUrl = portal ? `${origin}/portal-****` : origin;
  return {
    baseUrl: origin,
    origin,
    portal,
    isHttp,
    isPrivate,
    maskedUrl,
  };
}

/**
 * 将 Android CapacitorHttp 返回的 Set-Cookie（字符串逗号拼接或字符串数组）精准拆分为独立 Cookie 条目，
 * 正确跳过 Expires=Wed, 21 Oct 2026 07:28:00 GMT 中的日期逗号，并仅提取目标会话 Cookie（默认 gw_admin）。
 */
export function extractTargetSessionCookie(headers, targetName = 'gw_admin') {
  if (!headers || typeof headers !== 'object') {
    return { found: false, cleared: false, cookie: '' };
  }

  const rawEntries = [];
  for (const [k, v] of Object.entries(headers)) {
    if (String(k).toLowerCase() !== 'set-cookie') continue;
    const chunks = Array.isArray(v) ? v : [String(v || '')];
    for (const chunk of chunks) {
      if (!chunk) continue;
      // 仅在「逗号后紧跟合法 cookie-name= 且不是 Expires 星期缩写」处拆分
      const splitParts = String(chunk).split(/,(?=\s*[A-Za-z0-9!#$%&'*+\-.^_`|~]+=)/);
      for (const part of splitParts) {
        const trimmed = part.trim();
        if (trimmed) rawEntries.push(trimmed);
      }
    }
  }

  const targetLower = String(targetName || 'gw_admin').toLowerCase();
  let result = { found: false, cleared: false, cookie: '' };

  for (const entry of rawEntries) {
    const segs = entry.split(';').map((x) => x.trim()).filter(Boolean);
    if (!segs.length) continue;
    const eqIdx = segs[0].indexOf('=');
    if (eqIdx <= 0) continue;
    const name = segs[0].slice(0, eqIdx).trim();
    const val = segs[0].slice(eqIdx + 1).trim();
    if (name.toLowerCase() !== targetLower) continue;

    let isCleared = val === '';
    for (let i = 1; i < segs.length; i++) {
      const attr = segs[i];
      const aIdx = attr.indexOf('=');
      if (aIdx <= 0) continue;
      const ak = attr.slice(0, aIdx).trim().toLowerCase();
      const av = attr.slice(aIdx + 1).trim();
      if (ak === 'max-age') {
        const n = Number(av);
        if (!Number.isNaN(n) && n <= 0) isCleared = true;
      } else if (ak === 'expires') {
        const expMs = Date.parse(av);
        if (!Number.isNaN(expMs) && expMs <= Date.now()) isCleared = true;
      }
    }

    if (isCleared) {
      result = { found: true, cleared: true, cookie: '' };
    } else {
      result = { found: true, cleared: false, cookie: `${name}=${val}` };
    }
  }

  return result;
}

/**
 * 仅从服务端显式返回的朋友入口字段解析朋友访问根地址，绝不回退到管理后台地址！
 */
export function resolveFriendOrigin(slugData, fixedData, quickData) {
  const candidates = [
    fixedData && fixedData.api_url,
    slugData && slugData.url,
    quickData && quickData.api_url,
    quickData && quickData.url,
  ];
  for (const raw of candidates) {
    const s = String(raw || '').trim();
    if (!s || !/^https?:\/\//i.test(s)) continue;
    try {
      const u = new URL(s);
      if (u.protocol === 'https:' || u.protocol === 'http:') {
        return `${u.protocol}//${u.host}`;
      }
    } catch {
      continue;
    }
  }
  return '';
}

/**
 * 严格解析配额整数输入：空/null -> null（恢复继承），整数 -1 或 >=0 -> number，其余抛错。
 */
export function parseStrictQuotaInt(raw) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (s === '') return null;
  if (!/^-?\d+$/.test(s)) {
    throw new Error('配额必须是整数（-1 表示不限，0 表示禁止，留空表示继承默认）');
  }
  const n = Number.parseInt(s, 10);
  if (!Number.isSafeInteger(n) || n < -1) {
    throw new Error('配额不能小于 -1');
  }
  return n;
}

/**
 * 凭据存储键严格绑定 (profileId, origin)，防止跨源/换址复用旧凭据。
 */
export function credentialKeyOf(profileId, origin) {
  return `${String(profileId || '')}::${String(origin || '')}`;
}

/**
 * 解析主机编辑/新建时的凭据继承规则：
 * - 仅当规范化 origin 完全相同时，才允许沿用同源旧密码与旧 portal；
 * - 只要更换了协议、主机或端口，强制要求手输新密码，且 portal 仅取新 URL 解析值（绝不回填旧 portal）。
 */
export function resolveHostEditCredentials({
  existingProfile = null,
  parsedUrl,
  inputPassword = '',
  prevSameOriginSecret = null,
}) {
  const isSameOrigin = Boolean(
    existingProfile &&
      existingProfile.baseUrl &&
      parsedUrl &&
      parsedUrl.origin === existingProfile.baseUrl
  );
  const typedPass = String(inputPassword || '');
  const typedPortal = String((parsedUrl && parsedUrl.portal) || '');

  if (!isSameOrigin) {
    if (!typedPass) {
      throw new Error('已更换服务器地址，请重新输入新服务器的管理员密码（安全策略：禁止复用旧主机凭据）');
    }
    return {
      isSameOrigin: false,
      password: typedPass,
      portal: typedPortal,
    };
  }

  const password = typedPass || String((prevSameOriginSecret && prevSameOriginSecret.password) || '');
  const portal = typedPortal || String((prevSameOriginSecret && prevSameOriginSecret.portal) || '');
  if (!password) {
    throw new Error('请输入管理员密码');
  }
  return {
    isSameOrigin: true,
    password,
    portal,
  };
}

/**
 * 汇总密钥列表的本周期已用次数，严格区分：
 * - unavailable：服务端缺少 /__gateway/quota/keys 接口（quotaOverview === null）或全部缺失合法数值；
 * - partial：仅部分 Key 命中合法非负数字（展示「已统计 N/M 把 · 合计 X 次」）；
 * - complete：全部 Key 均有合法非负数字（含真实 0 次）。
 */
export function summarizeKeyQuotaUsage(tokens, quotaOverview) {
  const list = Array.isArray(tokens) ? tokens : [];
  const total = list.length;
  if (!quotaOverview || typeof quotaOverview !== 'object') {
    return {
      mode: 'unavailable',
      totalUsed: null,
      counted: 0,
      total,
      label: '本周期用量：暂无统计',
    };
  }
  let counted = 0;
  let totalUsed = 0;
  for (const t of list) {
    if (!t || !t.key) continue;
    const fullKey = 'sk-' + String(t.key);
    const info = quotaOverview[fullKey];
    if (!info || typeof info !== 'object') continue;
    const v = info.total_used;
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
      counted += 1;
      totalUsed += v;
    }
  }
  if (total > 0 && counted === 0) {
    return {
      mode: 'unavailable',
      totalUsed: null,
      counted: 0,
      total,
      label: '本周期用量：暂无统计',
    };
  }
  if (counted < total) {
    return {
      mode: 'partial',
      totalUsed,
      counted,
      total,
      label: `已统计 ${counted}/${total} 把 · 合计 ${totalUsed} 次`,
    };
  }
  return {
    mode: 'complete',
    totalUsed,
    counted,
    total,
    label: `本周期合计已用 ${totalUsed} 次`,
  };
}

/**
 * 分类上游号池配额接口异常：
 * - NEED_PASSWORD：必须向上抛出以触发解锁提示，绝不静默吞掉；
 * - 404 / 405：老版本或未启用内置上游，返回 unsupported（静默隐藏卡片）；
 * - 其余网络/5xx 异常：返回 unavailable（不阻塞主界面发 Key，在运行情况页给出轻提示）。
 */
export function classifyUpstreamQuotaError(err) {
  if (err && err.code === 'NEED_PASSWORD') {
    return { rethrow: true, status: 'need_password', message: err.message || '需要重新登录' };
  }
  if (err && (err.status === 404 || err.status === 405)) {
    return { rethrow: false, status: 'unsupported', message: '' };
  }
  return {
    rethrow: false,
    status: 'unavailable',
    message: (err && err.message) || '上游号池暂时不可用',
  };
}


