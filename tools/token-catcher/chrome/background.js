// service worker：收到钩子截获的令牌，POST 到代理的 /setup。
// 地址与 adminToken 在扩展「选项」里配置（chrome.storage.local）。
// 推到容器里的代理时源 IP 不是回环，服务端要求 x-admin-token，所以一般要填。
const DEFAULT_ADDR = 'http://127.0.0.1:8787';

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || typeof msg.payload !== 'string') return;
  push(msg.payload);
});

async function push(payload) {
  const { addr = DEFAULT_ADDR, adminToken = '' } = await chrome.storage.local.get(['addr', 'adminToken']);
  const base = addr.replace(/\/+$/, '');
  let ok = false, detail = '';
  try {
    const headers = { 'content-type': 'application/json' };
    if (adminToken) headers['x-admin-token'] = adminToken;
    const res = await fetch(base + '/setup', {
      method: 'POST',
      headers,
      body: JSON.stringify({ text: payload }),
    });
    const j = await res.json().catch(() => ({}));
    if (res.ok && j.ok) {
      ok = true;
      detail = '账号 ' + (j.account || '?') + ' 已写入代理';
    } else {
      detail = 'HTTP ' + res.status + ' ' + (j.error?.message || '');
    }
  } catch (e) {
    detail = e.message;
  }
  badge(ok, detail);
}

function badge(ok, detail) {
  chrome.action.setBadgeBackgroundColor({ color: ok ? '#2ecc71' : '#f0b429' });
  chrome.action.setBadgeText({ text: ok ? '✓' : '!' });
  chrome.storage.local.set({ lastStatus: (ok ? '✓ ' : '✗ ') + detail + '  ' + new Date().toLocaleTimeString() });
  if (!ok) console.warn('[TokenCatcher] 推送失败:', detail);
  setTimeout(() => chrome.action.setBadgeText({ text: '' }), ok ? 8000 : 30000);
}
