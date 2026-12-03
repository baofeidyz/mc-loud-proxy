// service worker：收到钩子截获的令牌，POST 到代理的 /setup。
// 地址与 adminToken 在扩展面板的「配置」里设置（chrome.storage.local）。
// 推到容器里的代理时源 IP 不是回环，服务端要求 x-admin-token，所以一般要填。
//
// 这里同时是排查信息的汇总点，面板（panel.js）通过 diagnose / test / repush 消息取用：
//   log          最近 200 条事件（注入、截获、推送、配置变更），只存脱敏内容
//   lastPush     最近一次推送的结果：状态码 + 原因 + 建议
//   lastCapture  最近一次截获的元信息（来源、时间、脱敏账号）
//   lastPayload  最近一次截获的原始内容，放在 storage.session，只用于「重推」，浏览器关闭即清
//   frames       哪些云盘标签页/框架里登记过钩子（storage.session）
const DEFAULT_ADDR = 'http://127.0.0.1:8787';
const CLOUD_MATCH = ['https://yun.139.com/*'];
const CLOUD_HOME = 'https://yun.139.com/';
const MAX_LOG = 200;
const LOOPBACK_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\])$/i;
const IP_LIKE = /^(?:localhost|\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:]+\])$/i;

// 令牌等敏感配置只让扩展自己的页面和 service worker 读，content script 不给读
try { chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => {}); } catch (e) {}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  handle(msg, sender).then(
    (r) => sendResponse(r === undefined ? { ok: true } : r),
    (e) => sendResponse({ ok: false, error: String((e && e.message) || e) })
  );
  return true;
});

async function handle(msg, sender) {
  if (!msg || typeof msg !== 'object') return;
  switch (msg.type) {
    case 'register': return onRegister(msg, sender);
    case 'catch': return onCatch(msg);
    case 'diagnose': return diagnose();
    case 'test': return test();
    case 'repush': return onRepush();
    case 'clear': return onClear();
    case 'addr': return checkAddr(msg.addr);
    case 'save': return onSave(msg);
    case 'open': await chrome.tabs.create({ url: String(msg.url || CLOUD_HOME) }); return { ok: true };
    case 'reload': for (const id of msg.tabIds || []) await chrome.tabs.reload(Number(id)); return { ok: true };
    case 'options': await chrome.runtime.openOptionsPage(); return { ok: true };
  }
}

// ---------- 配置 ----------
function normalizeAddr(input) {
  const warnings = [];
  let s = String(input || '').trim() || DEFAULT_ADDR;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    // 漏写协议时替用户补上，别让一个「127.0.0.1:8787」变成解析失败
    if (IP_LIKE.test(s.replace(/[:/].*$/, '')) || IP_LIKE.test(s.replace(/:\d+(?:\/|$)/, ''))) s = 'http://' + s;
    else return { base: '', origin: '', warnings, error: '地址缺少 http:// 或 https:// 前缀' };
  }
  let u;
  try { u = new URL(s); } catch (e) { return { base: '', origin: '', warnings, error: '地址格式无法解析：' + s }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { base: '', origin: '', warnings, error: '只支持 http:// 或 https:// 地址' };
  if (u.username || u.password) return { base: '', origin: '', warnings, error: '地址里不要带用户名密码' };
  let path = u.pathname.replace(/\/+$/, '');
  if (/\/setup$/i.test(path)) { path = path.replace(/\/setup$/i, ''); warnings.push('地址末尾的「/setup」已自动去掉，推送时扩展会自己补上'); }
  if (path) warnings.push('地址带了路径「' + path + '」。一般只需要填到端口，除非代理前面有反向代理前缀');
  if (u.protocol === 'https:' && IP_LIKE.test(u.hostname)) warnings.push('本机或 IP 地址上的代理通常没有可信的 HTTPS 证书，用 http:// 即可');
  if (u.hostname === '0.0.0.0' || u.hostname === '[::]') warnings.push('0.0.0.0 / :: 只是服务端的监听地址，浏览器连不上：本机请填 127.0.0.1，其他设备填代理所在机器的 IP');
  return { base: u.origin + path, origin: u.origin, warnings, error: '', loopback: LOOPBACK_HOST.test(u.hostname) };
}

async function loadConfig() {
  const { addr, adminToken } = await chrome.storage.local.get(['addr', 'adminToken']);
  const cfg = normalizeAddr(addr || DEFAULT_ADDR);
  cfg.raw = addr || DEFAULT_ADDR;
  cfg.adminToken = String(adminToken || '').trim();
  cfg.perm = cfg.base ? await hasPerm(cfg.origin) : false;
  return cfg;
}

// optional_host_permissions 按来源授权；match pattern 不带端口
function originPattern(origin) {
  try { const u = new URL(origin); return u.protocol + '//' + u.hostname + '/*'; } catch (e) { return origin + '/*'; }
}
function hasPerm(origin) {
  return chrome.permissions.contains({ origins: [originPattern(origin)] }).catch(() => false);
}

// 面板输入框每敲一下都会问：这个地址会被归一成什么、有没有权限
async function checkAddr(input) {
  const c = normalizeAddr(input);
  c.perm = c.base ? await hasPerm(c.origin) : false;
  c.pattern = c.base ? originPattern(c.origin) : '';
  return c;
}

async function onSave(msg) {
  const c = normalizeAddr(msg.addr);
  if (!c.base) return { ok: false, error: c.error };
  const token = String(msg.adminToken || '').trim();
  await chrome.storage.local.set({ addr: msg.addr, adminToken: token });
  await addLog('info', '配置已保存：推送到 ' + c.base + '/setup（adminToken ' + (token ? '已设置' : '留空') + '）');
  return { ok: true };
}

// ---------- 日志与状态 ----------
// 读改写串行化，避免两条日志并发时互相覆盖
let logChain = Promise.resolve();
function addLog(lv, m) {
  logChain = logChain
    .then(async () => {
      const log = (await chrome.storage.local.get('log')).log || [];
      await chrome.storage.local.set({ log: log.concat({ t: Date.now(), lv, m }).slice(-MAX_LOG) });
    })
    .catch((e) => console.warn('[TokenCatcher] 写日志失败:', e && e.message));
  return logChain;
}

// ---------- 钩子登记（哪些标签页/框架里有钩子） ----------
let regChain = Promise.resolve();
function reg(mutate) {
  regChain = regChain
    .then(async () => {
      const frames = (await chrome.storage.session.get('frames')).frames || {};
      const out = mutate(frames) || {};
      await chrome.storage.session.set({ frames: out });
    })
    .catch((e) => console.warn('[TokenCatcher] 更新钩子登记失败:', e && e.message));
  return regChain;
}
chrome.tabs.onRemoved.addListener((tabId) => { reg((f) => { delete f[tabId]; }); });

async function onRegister(msg, sender) {
  const tabId = sender.tab && sender.tab.id, frameId = sender.frameId;
  if (typeof tabId !== 'number' || typeof frameId !== 'number') return;
  if (!msg.ok) {
    await reg((f) => { (f[tabId] = f[tabId] || {})[frameId] = { t: Date.now(), url: msg.url, top: msg.top, dead: true }; });
    return addLog('warn', '页面脚本已加载，但 MAIN world 钩子没有响应' + at(msg, frameId));
  }
  await reg((f) => { (f[tabId] = f[tabId] || {})[frameId] = { t: Date.now(), url: msg.url, top: msg.top }; });
  const st = msg.stats || {};
  const broken = ['json', 'fetch', 'xhr'].filter((k) => st.hooks && st.hooks[k] === false);
  await addLog(broken.length ? 'warn' : 'info',
    (broken.length ? '钩子已注入，但这些没挂上：' + broken.join('、') + ' ' : '钩子已注入') + at(msg, frameId));
}
function at(msg, frameId) {
  return (msg.top ? '（主框架）' : '（子框架 #' + frameId + '）') + (msg.url ? ' ' + msg.url : '');
}

// ---------- 截获与推送 ----------
let stamps = [];        // 自动推送的时间戳，用来限流
let lastFlood = 0;

async function onCatch(msg) {
  const payload = String(msg.payload || '');
  const info = describePayload(payload);
  const capture = { t: Date.now(), kind: info.kind, account: mask(info.account), url: String(msg.url || '') };
  await chrome.storage.local.set({ lastCapture: capture });
  await chrome.storage.session.set({ lastPayload: payload });
  await addLog('info', '截获令牌：' + info.kind + (info.account ? '，账号 ' + mask(info.account) : '') +
    (info.needAccount && !info.account ? '（没识别到手机号）' : '') + (msg.top ? '' : '，来自子框架'));
  await push(payload, { manual: false });
}

async function onRepush() {
  const { lastPayload } = await chrome.storage.session.get('lastPayload');
  if (!lastPayload) return { ok: false, error: '本次浏览器会话里还没有截获到令牌，没有可重推的内容' };
  return push(lastPayload, { manual: true });
}

// 负责把 {token, account} 或 {authorization} 这段 JSON 看明白，日志里只出现脱敏后的描述
function describePayload(payload) {
  let o = null;
  try { o = JSON.parse(payload); } catch (e) {}
  if (o && typeof o.token === 'string') return { kind: '登录响应 token', account: String(o.account || ''), needAccount: true };
  if (o && typeof o.authToken === 'string') return { kind: '登录响应 authToken', account: String(o.account || ''), needAccount: true };
  if (o && typeof o.authorization === 'string') {
    let account = '';
    // base64("pc:手机号:令牌") 的第二段是账号
    try { account = atob((/^Basic\s+(\S+)/i.exec(o.authorization) || [])[1] || '').split(':')[1] || ''; } catch (e) {}
    return { kind: '请求头 Authorization', account };
  }
  return { kind: '未知内容', account: '', needAccount: true };
}

function mask(account) {
  const s = String(account || '');
  return /^\d{11}$/.test(s) ? s.slice(0, 3) + '****' + s.slice(-4) : s ? s.slice(0, 2) + '****' : '';
}

async function push(payload, { manual }) {
  const cfg = await loadConfig();
  const info = describePayload(payload);
  const res = { t: Date.now(), ok: false, manual, kind: info.kind, account: mask(info.account), status: 0, title: '', hints: [] };

  if (!manual) {
    const now = Date.now();
    stamps = stamps.filter((t) => now - t < 60000).concat(now);
    if (stamps.length > 10) {
      if (now - lastFlood > 60000) { lastFlood = now; await addLog('warn', '截获过于频繁（1 分钟内超过 10 次），已开始忽略自动推送'); }
      return { ...res, title: '过于频繁，已忽略', skipped: true };
    }
  }

  if (!cfg.base) Object.assign(res, { title: '推送地址无效：' + cfg.error });
  else if (!cfg.perm) Object.assign(res, noPerm(cfg));
  else {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 8000);
    try {
      const headers = { 'content-type': 'application/json' };
      if (cfg.adminToken) headers['x-admin-token'] = cfg.adminToken;
      const r = await fetch(cfg.base + '/setup', { method: 'POST', headers, body: JSON.stringify({ text: payload }), signal: ac.signal });
      res.status = r.status;
      const text = await r.text();
      let j = null;
      try { j = JSON.parse(text); } catch (e) {}
      const msg = (j && j.error && j.error.message) || '';
      if (r.ok && j && j.ok) {
        res.ok = true;
        res.title = '已写入代理：账号 ' + (mask(j.account) || '未知') + '，令牌到期 ' + fmtExp(j.expiresAt);
      } else if (r.status === 403) Object.assign(res, forbidden(cfg, msg));
      else if (r.status === 400 && /Basic/.test(msg)) Object.assign(res, rejected(info, cfg));
      else if (r.status === 401 || r.status === 404 || r.status === 405 || r.status === 501) Object.assign(res, wrongPath(cfg, r.status));
      else if (r.status >= 500) Object.assign(res, { title: '代理内部错误 HTTP ' + r.status + (msg ? '：' + msg : ''), hints: ['看代理的运行日志（Docker 用 docker logs），确认 /setup 为什么报错'] });
      else if (!j) Object.assign(res, { title: '代理返回了 HTTP ' + r.status + '，但内容不是 JSON', hints: ['这个端口上跑的可能不是 mc-loud-proxy。' + pathHint(cfg)] });
      else Object.assign(res, { title: '代理没有确认写入：HTTP ' + r.status + (msg ? ' ' + msg : '') });
    } catch (e) {
      Object.assign(res, e && e.name === 'AbortError' ? { title: '连接代理超时（8 秒无响应）', hints: ['代理可能卡住了。看代理的运行日志，或重启代理后点「重推」'] } : netError(e, cfg));
    } finally { clearTimeout(timer); }
  }

  await chrome.storage.local.set({ lastPush: res });
  await addLog(res.ok ? 'ok' : 'error', (manual ? '手动重推：' : '推送：') + res.title);
  badge(res.ok);
  return res;
}

// ---------- 失败原因翻译 ----------
function noPerm(cfg) {
  return {
    title: '扩展没有访问 ' + cfg.origin + ' 的权限',
    hints: ['扩展默认只能访问 127.0.0.1 和 localhost。换成其他地址后，要在「配置」里重新点一次「保存」，并在弹出的权限提示里点允许'],
  };
}

function netError(e, cfg) {
  if (!cfg.perm) return noPerm(cfg);
  const hints = [];
  if (cfg.https) hints.push('HTTPS 地址还可能是证书不被信任（自签名证书）。本机或内网的代理直接用 http://');
  if (cfg.loopback) {
    hints.push('确认代理已经启动，并且监听的就是这个端口：终端执行 curl ' + cfg.base + '/health，正常会返回一段 JSON');
    hints.push('Docker 部署时确认端口映射和这里填的一致（如 -p 127.0.0.1:8787:8787）');
  } else {
    hints.push('确认那台机器上的代理已启动，并监听 0.0.0.0 而不是 127.0.0.1（Docker 用 -p 8787:8787，前面不要加 127.0.0.1:），再检查防火墙');
  }
  return { title: '连不上代理 ' + cfg.base + '（' + ((e && e.message) || '网络错误') + '）', hints };
}

function forbidden(cfg, serverMessage) {
  // 带上代理的原话：分得清「这里填错了」和「代理自己没配 ADMIN_TOKEN」
  const hints = [
    ...(serverMessage ? ['代理返回：' + serverMessage] : []),
    '这次请求不是从代理本机的回环地址到达的。代理跑在 Docker 里（哪怕端口只映射到 127.0.0.1）或另一台机器上时都会这样，必须带 adminToken',
    cfg.adminToken
      ? '已经填了 adminToken，但和代理的 ADMIN_TOKEN 不一致。核对启动代理时设置的值（环境变量 ADMIN_TOKEN，或 config.json 的 adminToken），注意不要带首尾空格'
      : '还没有填 adminToken。把代理的 ADMIN_TOKEN 填到下面的「配置」里',
    '改完不用重新登录：点「重推上次令牌」即可',
  ];
  return { title: '代理拒绝了推送（HTTP 403：需要 adminToken）', hints };
}

function rejected(info, cfg) {
  const hints = [];
  if (info.needAccount && !info.account) {
    hints.push('代理只能用「手机号 + 令牌」拼出凭据，而这次没识别到手机号，代理配置里也没有可沿用的账号');
    hints.push('重新打开云盘登录页，输入手机号后再点登录；或者打开代理的 /setup 页手动粘贴整串 Basic');
  } else {
    hints.push('推送的内容里没有代理认得的令牌。' + pathHint(cfg));
  }
  return { title: '代理没认出推送的内容（HTTP 400：没找到合法的 Basic 令牌）', hints };
}

function wrongPath(cfg, status) {
  const hints = ['推送地址只填到端口（如 http://127.0.0.1:8787），不要带 /setup、/v1 之类的路径；并确认这个端口上跑的是 mc-loud-proxy'];
  if (status === 401) hints.unshift('401 一般是地址带了 /v1 这类前缀，请求被代理的 PROXY_KEY 拦了。/setup 本身不需要 PROXY_KEY');
  return { title: '地址不对（HTTP ' + status + '）', hints };
}
function pathHint(cfg) {
  const p = normalizeAddr(cfg.raw);
  return p.warnings.length ? '当前地址：' + p.warnings.join('；') : '';
}

function fmtExp(v) {
  if (!v) return '未知';
  const d = new Date(v);
  return isNaN(d) ? String(v) : d.toLocaleString('zh-CN', { hour12: false });
}

// ---------- 角标 ----------
// 成功的 ✓ 亮 8 秒；失败的 ! 一直留着，直到下一次成功或手动清空，免得错过
function badge(ok) {
  chrome.action.setBadgeBackgroundColor({ color: ok ? '#2ecc71' : '#f0b429' });
  chrome.action.setBadgeText({ text: ok ? '✓' : '!' });
  chrome.action.setTitle({ title: ok ? 'TokenCatcher：令牌已写入代理' : 'TokenCatcher：上次推送失败，点开看原因' });
  if (ok) setTimeout(() => chrome.action.setBadgeText({ text: '' }), 8000);
}

// ---------- 面板用的检测 ----------
async function diagnose() {
  const cfg = await loadConfig();
  const [{ lastCapture, lastPush }, { lastPayload }] = await Promise.all([
    chrome.storage.local.get(['lastCapture', 'lastPush']), chrome.storage.session.get('lastPayload')]);
  const out = { cfg, lastCapture: lastCapture || null, lastPush: lastPush || null, canRepush: !!lastPayload, tabs: [], health: null };

  let tabs = [];
  try { tabs = await chrome.tabs.query({ url: CLOUD_MATCH }); } catch (e) {}
  const frames = (await chrome.storage.session.get('frames')).frames || {};
  for (const tab of tabs) {
    const ids = Object.keys(frames[tab.id] || {}).map(Number).filter((n) => !isNaN(n));
    let probed = [];
    for (const id of ids) probed.push(await probeFrame(tab.id, id));
    // 登记表里没有这个标签页（例如 service worker 的会话存储被清过）：广播一次兜底
    const live = probed.filter((p) => p.ok);
    if (!ids.length || !live.length) {
      const p = await probeFrame(tab.id);
      if (p.ok) live.push(p);
    }
    // 探测失败的框架要从登记表里摘掉，否则每次面板打开都要等它超时
    const dead = probed.map((p, i) => (p.ok ? -1 : ids[i])).filter((n) => n >= 0);
    if (dead.length) await reg((f) => { for (const d of dead) delete (f[tab.id] || {})[d]; });
    out.tabs.push({ id: tab.id, url: (tab.url || '').split('#')[0], frames: live, dead: ids.length - live.length });
  }
  out.health = await health(cfg);
  return out;
}

async function probeFrame(tabId, frameId) {
  try {
    const r = await chrome.tabs.sendMessage(tabId, { type: 'probe' }, frameId === undefined ? {} : { frameId });
    return { ok: !!r.ok, ...r, frameId };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e), frameId };
  }
}

async function request(cfg, path, init, ms) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  try {
    const t0 = Date.now();
    const r = await fetch(cfg.base + path, { ...init, signal: ac.signal });
    const text = await r.text();
    let j = null;
    try { j = JSON.parse(text); } catch (e) {}
    return { net: true, status: r.status, j, ms: Date.now() - t0 };
  } catch (e) {
    return { net: false, abort: e && e.name === 'AbortError', err: e };
  } finally { clearTimeout(timer); }
}

async function health(cfg) {
  const res = { ok: false, title: '', hints: [], status: 0, info: null };
  if (!cfg.base) return { ...res, title: '推送地址无效：' + cfg.error };
  if (!cfg.perm) return { ...res, ...noPerm(cfg) };
  const r = await request(cfg, '/health', { method: 'GET' }, 5000);
  if (!r.net) return { ...res, ...(r.abort ? { title: '连接代理超时（5 秒无响应）', hints: ['代理可能卡住了，看它的运行日志或重启它'] } : netError(r.err, cfg)) };
  res.status = r.status;
  if (r.status === 200 && r.j && r.j.service === 'mcloud-ai-proxy') {
    res.ok = true;
    res.info = r.j;
    res.title = 'mc-loud-proxy 可达（' + r.ms + ' ms）' + (r.j.authorizationConfigured ? '，已配置令牌，到期 ' + fmtExp(r.j.tokenExpiresAt) : '，尚未配置令牌');
  } else if (r.j && r.j.service && r.j.service !== 'mcloud-ai-proxy') {
    res.title = '这个地址上跑的不是 mc-loud-proxy（/health 返回 service=' + r.j.service + '）';
    res.hints = ['推送地址填错了端口，或者填成了别的服务。' + pathHint(cfg)];
  } else {
    res.title = '这个地址上没有 mc-loud-proxy 的 /health（HTTP ' + r.status + '，返回的不是预期内容）';
    res.hints = ['可能是端口不对、地址带了多余路径，或者这个端口上是别的服务。' + pathHint(cfg)];
  }
  return res;
}

// 「测试连接」的第二步：用一条空内容 POST /setup，看代理认不认当前的 adminToken。
// 空内容在服务端只会得到 400「没找到合法的 Basic 令牌」，不会改动任何配置。
async function authProbe(cfg) {
  const headers = { 'content-type': 'application/json' };
  if (cfg.adminToken) headers['x-admin-token'] = cfg.adminToken;
  const r = await request(cfg, '/setup', { method: 'POST', headers, body: JSON.stringify({ text: '' }) }, 8000);
  if (!r.net) return { ok: false, title: '探测 /setup 失败', hints: [r.abort ? '代理 8 秒内没有响应' : String((r.err && r.err.message) || '网络错误')] };
  if (r.status === 403) return { ok: false, title: '代理不认当前的 adminToken（HTTP 403）', hints: forbidden(cfg, (r.j && r.j.error && r.j.error.message) || '').hints.slice(1) };
  if (r.status === 400) return { ok: true, title: cfg.adminToken ? '代理接受了当前的 adminToken' : '代理接受来自这里的推送（未带 adminToken）' };
  return { ok: false, title: '探测 /setup 得到意料之外的 HTTP ' + r.status, hints: ['正常应答是 400（空内容）或 403（adminToken 不对）。确认这个端口上跑的是最新版 mc-loud-proxy'] };
}

async function test() {
  const cfg = await loadConfig();
  const healthRes = await health(cfg);
  const auth = healthRes.ok ? await authProbe(cfg) : null;
  await addLog(healthRes.ok && (!auth || auth.ok) ? 'ok' : 'warn',
    '测试连接：' + healthRes.title + (auth ? '；' + auth.title : ''));
  return { health: healthRes, auth };
}

async function onClear() {
  stamps = [];
  await chrome.storage.local.remove(['log', 'lastPush', 'lastCapture', 'lastStatus']);
  await chrome.storage.session.remove('lastPayload');
  await chrome.action.setBadgeText({ text: '' });
  await chrome.action.setTitle({ title: 'TokenCatcher — 点击查看状态与排查' });
  await addLog('info', '已清空日志与状态');
  return { ok: true };
}

// ---------- 生命周期：给日志留下时间线 ----------
chrome.runtime.onInstalled.addListener(({ reason }) => {
  const what = { install: '扩展已安装', update: '扩展已更新' }[reason] || '扩展已更新';
  addLog('info', what + '（v' + chrome.runtime.getManifest().version + '）。此前已经打开的云盘标签页需要刷新，钩子才会在里面重新生效');
});
chrome.runtime.onStartup.addListener(() => { addLog('info', '浏览器启动'); });
