// 面板：既是点扩展图标弹出的窗口（panel.html?popup=1），也是「选项」页（标签页里打开，同一个文件）。
// 这里自己不发请求、不碰钩子，检测都交给 service worker（background.js），只负责把结果讲清楚：
// 五步状态总览 → 操作按钮 → 配置 → 排查指引 → 日志。
const $ = (id) => document.getElementById(id);
const IS_POPUP = new URLSearchParams(location.search).get('popup') === '1';
const send = (msg) => chrome.runtime.sendMessage(msg);
const LBL = ['云盘页面', '页面流量', '截获令牌', '推送代理', '代理状态'];
const IC = { ok: '✓', warn: '!', fail: '✗', wait: '·' };

let report = null;                         // 最近一次 diagnose 的结果
let store = { log: [], lastPush: null, lastCapture: null };
let addrCheck = null;                      // 输入框当前地址的归一化结果
let busy = false;

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}
function fmtTime(t) {
  if (!t) return '';
  const d = new Date(t), now = new Date();
  const hm = d.toLocaleTimeString('zh-CN', { hour12: false });
  return d.toDateString() === now.toDateString() ? hm : d.toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' }) + ' ' + hm;
}
function after(ms) { return new Promise((r) => setTimeout(r, ms)); }

// 出错统一显示在总览上方，不吞掉
async function safe(label, fn) {
  try { return await fn(); } catch (e) {
    $('fatal').hidden = false;
    $('fatal').textContent = label + '失败：' + (e && e.message ? e.message : e);
  }
}
function setBusy(on) {
  busy = on;
  for (const id of ['btnTest', 'btnRepush', 'btnReload']) $(id).disabled = on;
  if (on) $('btnRepush').disabled = true;
}

async function refresh() {
  setBusy(true);
  try {
    report = await send({ type: 'diagnose' });
    if (report && report.error) throw new Error(report.error);
    $('fatal').hidden = true;
  } catch (e) {
    report = null;
    $('fatal').hidden = false;
    $('fatal').textContent = '检测失败：' + (e && e.message ? e.message : e) + '。扩展刚重载过的话，关掉这个窗口重新打开即可';
  }
  await loadStore();
  setBusy(false);
  render();
}
async function loadStore() {
  const s = await chrome.storage.local.get(['log', 'lastPush', 'lastCapture']);
  store = { log: s.log || [], lastPush: s.lastPush || null, lastCapture: s.lastCapture || null };
}

// ---------- 五步状态 ----------
// 每一步返回 { s: ok|warn|fail|wait, t: 结论, h: [建议], a: [[按钮文字, 点击回调]] }
function topStats(r) {
  const out = [];
  for (const tab of r.tabs || []) {
    const f = tab.frames.find((x) => x.top) || tab.frames[0];
    if (f) out.push(f);
  }
  return out;
}

function stagePage(r) {
  const tabs = r.tabs || [];
  const reload = async () => { await safe('刷新页面', () => send({ type: 'reload', tabIds: tabs.map((t) => t.id) })); await after(2500); refresh(); };
  if (!tabs.length) {
    return { s: 'warn', t: '没有打开云盘网页', h: ['打开 yun.139.com 并登录一次，截获和推送都会自动进行'],
      a: [['打开云盘', async () => { await safe('打开云盘', () => send({ type: 'open' })); await after(3000); refresh(); }]] };
  }
  const dead = tabs.filter((t) => !t.frames.some((f) => f.ok));
  if (dead.length) {
    return { s: dead.length < tabs.length ? 'warn' : 'fail', t: dead.length + ' 个云盘标签页里的钩子没有响应',
      h: ['这个页面是在扩展安装、更新，或在 chrome://extensions 里点过「重新加载」之前打开的，里面跑的还是旧脚本。刷新它就好'],
      a: [['刷新云盘页面', reload]] };
  }
  const broken = topStats(r).filter((f) => f.stats && (f.stats.err || ['json', 'fetch', 'xhr'].some((k) => f.stats.hooks && f.stats.hooks[k] === false)));
  if (broken.length) {
    return { s: 'fail', t: '钩子装上了，但有一部分没挂住',
      h: broken.map((f) => f.stats.err || '被页面脚本覆盖：' + ['json', 'fetch', 'xhr'].filter((k) => f.stats.hooks[k] === false).join('、')),
      a: [['重新检测', refresh]] };
  }
  const frames = tabs.reduce((n, t) => n + t.frames.length, 0);
  return { s: 'ok', t: '钩子已注入：' + tabs.length + ' 个标签页' + (frames > 1 ? '，共 ' + frames + ' 个框架' : '') };
}

function stageTraffic(r) {
  const f = topStats(r)[0];
  if (!f || !f.stats) return { s: 'wait', t: '等云盘页面就绪' };
  const s = f.stats, total = s.jp + s.fe + s.xh;
  if (!total) {
    return { s: 'warn', t: '钩子装好了，但页面还没有任何数据活动',
      h: ['页面可能还没加载完，或没加载出来（网络问题、被要求验证码）。等几秒后点「重新检测」'], a: [['重新检测', refresh]] };
  }
  const d = { s: 'ok', t: 'JSON.parse ' + s.jp + ' 次 · fetch ' + s.fe + ' 次 · XHR ' + s.xh + ' 次，其中 ' + s.auth + ' 次带 Basic 鉴权头' };
  if (!store.lastCapture && !s.hit) {
    d.h = ['钩子在正常工作，只是还没碰到令牌。令牌只在登录那一刻出现：云盘如果已经是登录状态，先退出再重新登录一次'];
  }
  if (s.pre) d.h = (d.h || []).concat('页面上有别的脚本也包过 JSON.parse（站点 SDK 或其他扩展），暂不影响识别');
  return d;
}

function stageCapture() {
  const c = store.lastCapture;
  if (!c) return { s: 'wait', t: '尚未截获令牌' };
  const d = { s: 'ok', t: fmtTime(c.t) + ' 截获：' + c.kind + (c.account ? '，账号 ' + c.account : '') };
  if (!c.account && /登录响应/.test(c.kind)) {
    d.s = 'warn';
    d.t += '（没识别到手机号）';
    d.h = ['代理要用「手机号 + 令牌」拼凭据，代理配置里没有历史账号时，这次推送会被拒。在登录页输入手机号之后再点登录'];
  }
  return d;
}

function stagePush(r) {
  const c = store.lastCapture, p = store.lastPush;
  if (!p) return { s: 'wait', t: c ? '推送中…' : '还没有推送过' };
  const d = { s: 'ok', t: fmtTime(p.t) + ' ' + p.title };
  if (c && p.t < c.t) return { s: 'wait', t: '推送中…' };
  if (p.ok) return d;
  d.s = p.skipped ? 'warn' : 'fail';
  d.t = fmtTime(p.t) + (p.manual ? ' 手动重推：' : ' 推送失败：') + p.title;
  d.h = (p.hints || []).slice();
  if (!p.manual && r && r.canRepush) d.h.push('修好之后点「重推上次令牌」，不用重新登录');
  return d;
}

function stageProxy(r) {
  const h = r && r.health;
  if (!h) return { s: 'wait', t: '检测中…' };
  const d = { s: h.ok ? 'ok' : 'fail', t: h.title, h: (h.hints || []).slice() };
  if (h.ok && !h.info.authorizationConfigured && store.lastPush && store.lastPush.ok) {
    d.s = 'warn';
    d.h.unshift('上次推送是成功的，但代理里现在没有令牌：可能换过数据卷或清过配置，需要重新推一次');
  }
  return d;
}

function render() {
  const list = $('stages');
  list.textContent = '';
  const defs = report
    ? [stagePage(report), stageTraffic(report), stageCapture(), stagePush(report), stageProxy(report)]
    : LBL.map((lb) => ({ s: 'wait', t: '检测中…' }));
  defs.forEach((d, i) => {
    const li = el('li', 'stage ' + d.s);
    li.append(el('span', 'ic', IC[d.s]), el('span', 'lb', LBL[i]));
    const tx = el('div', 'tx');
    tx.append(el('div', d.s === 'fail' ? 'title-bad' : d.s === 'warn' ? 'title-warn' : '', d.t));
    if (d.h && d.h.length) { const ul = el('ul'); d.h.forEach((h) => ul.append(el('li', '', h))); tx.append(ul); }
    if (d.a && d.a.length) {
      const row = el('div', 'row');
      d.a.forEach(([label, fn]) => { const b = el('button', 'link', label); b.onclick = () => safe(label, fn); row.append(b); });
      tx.append(row);
    }
    li.append(tx);
    list.append(li);
  });

  const can = !!(report && report.canRepush);
  $('btnRepush').textContent = can ? '重推上次令牌' : '重推上次令牌（暂无可重推的内容）';
  $('btnRepush').disabled = busy || !can;

  const log = $('log');
  log.textContent = '';
  if (!store.log.length) log.append(el('li', 'empty', '暂无记录'));
  store.log.slice(-200).forEach((e) => {
    const li = el('li', e.lv);
    li.append(el('time', '', fmtTime(e.t)), document.createTextNode(e.m));
    log.append(li);
  });
  $('logCount').textContent = store.log.length ? '（' + store.log.length + ' 条）' : '';
  log.scrollTop = log.scrollHeight;
}

// ---------- 操作 ----------
$('btnReload').onclick = () => safe('重新检测', refresh);
$('btnOptions').onclick = () => safe('打开选项页', () => send({ type: 'options' }));
// 按钮的结果就地显示在按钮下方：状态总览在上方（选项页里可能已滚出视野），不能只更新那里
function showAction(cls, text) {
  $('actionMsg').hidden = false;
  $('actionMsg').className = 'msg ' + cls;
  $('actionMsg').textContent = text;
}
const withHints = (title, hints) => title + (hints && hints.length ? '\n' + hints.join('\n') : '');

$('btnTest').onclick = async () => {
  await setBusy(true);
  showAction('info', '测试中…');
  const r = await safe('测试连接', () => send({ type: 'test' }));
  if (!r || !r.health) showAction('bad', '✗ 测试没有拿到结果' + (r && r.error ? '：' + r.error : ''));
  else if (!r.health.ok) showAction('bad', '✗ ' + withHints(r.health.title, r.health.hints));
  else if (r.auth && !r.auth.ok) showAction('bad', '✗ ' + withHints(r.auth.title, r.auth.hints));
  else showAction('ok', '✓ ' + r.health.title + (r.auth ? '；' + r.auth.title : ''));
  await refresh();
};
$('btnRepush').onclick = async () => {
  await setBusy(true);
  showAction('info', '推送中…');
  const r = await safe('重推', () => send({ type: 'repush' }));
  if (!r) showAction('bad', '✗ 重推没有拿到结果');
  else if (r.error) showAction('bad', '✗ ' + r.error);
  else showAction(r.ok ? 'ok' : 'bad', (r.ok ? '✓ ' : '✗ ') + withHints(r.title, r.hints));
  await refresh();
};
$('btnClear').onclick = async () => {
  await safe('清空', () => send({ type: 'clear' }));
  await refresh();
  $('secLog').open = true;
};
$('btnShow').onclick = () => {
  const show = $('adminToken').type === 'password';
  $('adminToken').type = show ? 'text' : 'password';
  $('btnShow').textContent = show ? '隐藏' : '显示';
};

// 复制出来的诊断信息已脱敏：没有完整令牌，adminToken 只说有没有
$('btnCopy').onclick = async () => {
  const r = report || {};
  const cfg = r.cfg || {};
  const L = [];
  L.push('TokenCatcher v' + chrome.runtime.getManifest().version + ' · ' + navigator.userAgent.replace(/^.*?(Chrome\/[\d.]+).*$/, '$1'));
  L.push('推送地址: ' + (cfg.base ? cfg.base + '/setup' : '无效（' + cfg.error + '）') + ' · adminToken ' + (cfg.adminToken ? '已设置（' + cfg.adminToken.length + ' 位）' : '未设置') + ' · 主机权限 ' + (cfg.perm ? '有' : '无'));
  if (cfg.warnings && cfg.warnings.length) L.push('地址提示: ' + cfg.warnings.join('；'));
  const tabs = r.tabs || [];
  if (!tabs.length) L.push('云盘页面: 未打开');
  tabs.forEach((t) => {
    if (!t.frames.length) { L.push('云盘页面: ' + t.url + ' 钩子无响应'); return; }
    t.frames.forEach((f) => {
      const s = f.stats || {};
      L.push('云盘页面: ' + t.url + (f.top ? ' [主框架]' : ' [子框架]') +
        ' JSON.parse ' + s.jp + ' fetch ' + s.fe + ' XHR ' + s.xh + ' Basic头 ' + s.auth + ' 命中 ' + s.hit + ' 去重 ' + s.dup + ' 已发 ' + s.sent +
        ' 钩子 ' + JSON.stringify(s.hooks || null) + (s.err ? ' 错误 ' + s.err : '') + ' 手机号 ' + (s.phone ? '有' : '无'));
    });
  });
  const tails = (hints) => (hints || []).map((h) => '\n  - ' + h).join('');
  const when = (t) => new Date(t).toLocaleString('zh-CN', { hour12: false });
  if (r.health) L.push('代理: ' + r.health.title + tails(r.health.hints));
  if (store.lastCapture) L.push('最近截获: ' + when(store.lastCapture.t) + ' ' + store.lastCapture.kind + ' 账号 ' + (store.lastCapture.account || '无'));
  if (store.lastPush) L.push('最近推送: ' + when(store.lastPush.t) + ' ' + (store.lastPush.ok ? '成功' : '失败') + ' ' + store.lastPush.title + tails(store.lastPush.hints));
  L.push('--- 日志 ---');
  store.log.forEach((e) => L.push(new Date(e.t).toLocaleString('zh-CN', { hour12: false }) + ' [' + e.lv + '] ' + e.m));
  try {
    await navigator.clipboard.writeText(L.join('\n'));
    flash($('saveMsg'), 'ok', '诊断信息已复制');
  } catch (e) { flash($('saveMsg'), 'bad', '复制失败：' + e.message); }
};

// ---------- 配置 ----------
function flash(node, cls, text) {
  node.textContent = text;
  node.className = 'msg ' + cls;
}
async function checkAddr() {
  const a = $('addr').value;
  addrCheck = await send({ type: 'addr', addr: a });
  if (addrCheck.error) return flash($('addrMsg'), 'bad', addrCheck.error);
  // 提示再多也把最终的推送目标写出来，免得用户猜「/setup 到底加没加」
  const lines = addrCheck.warnings.slice();
  if (!addrCheck.perm) lines.push('扩展还没有访问 ' + addrCheck.origin + ' 的权限，点「保存」时会申请');
  lines.push('推送目标：' + addrCheck.base + '/setup');
  flash($('addrMsg'), lines.length > 1 ? 'warn' : 'ok', lines.join('\n'));
}
$('addr').addEventListener('input', () => safe('检查地址', checkAddr));

$('btnSave').onclick = async () => {
  if (!addrCheck || addrCheck.error) { await safe('检查地址', checkAddr); if (!addrCheck || addrCheck.error) return; }
  // 权限申请必须由点击直接触发：这里不 await 别的东西，直接调 request
  if (!addrCheck.perm) {
    const granted = await chrome.permissions.request({ origins: [addrCheck.pattern] });
    if (!granted) return flash($('saveMsg'), 'bad', '没有拿到访问 ' + addrCheck.origin + ' 的权限，推送会失败。重新点「保存」并允许');
  }
  const r = await safe('保存', () => send({ type: 'save', addr: $('addr').value.trim(), adminToken: $('adminToken').value }));
  if (!r || r.ok === false) return;
  const failedBefore = store.lastPush && !store.lastPush.ok;
  $('actionMsg').hidden = true;                    // 配置变了，之前的测试/推送结果不再作数
  flash($('saveMsg'), 'ok', failedBefore && report && report.canRepush ? '已保存。上次推送失败过，点「重推上次令牌」' : '已保存');
  await checkAddr();
  await refresh();
};

// 日志、推送结果变化时（比如面板开着的时候页面截到了令牌）实时刷新
chrome.storage.onChanged.addListener((ch, area) => {
  if (area !== 'local' || !(ch.log || ch.lastPush || ch.lastCapture)) return;
  safe('刷新', async () => { await loadStore(); render(); });
});

(async function init() {
  document.body.classList.toggle('popup', IS_POPUP);
  $('btnOptions').hidden = !IS_POPUP;
  $('ver').textContent = 'v' + chrome.runtime.getManifest().version;
  const { addr, adminToken } = await chrome.storage.local.get(['addr', 'adminToken']);
  $('addr').value = addr || '';
  $('adminToken').value = adminToken || '';
  await loadStore();
  render();
  await safe('检查地址', checkAddr);
  await refresh();
})();
