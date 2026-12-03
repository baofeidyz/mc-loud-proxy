// MAIN world：和页面同一 JS 上下文，才能 hook 到页面自己的 JSON.parse / fetch / XHR。
// 令牌识别逻辑与 APK 版注入的钩子一致（isTok / phone / scan 原样保留），
// 只是 send 改成 window.postMessage 交给隔离世界的 content.js。
//
// 另外带一份「钩子自检」：统计各钩子看到的调用量、令牌命中数，并响应 content.js 的探测（MC_PROBE）。
// 扩展面板据此回答三个问题：钩子装上了吗、页面有流量吗、到底截没截到令牌。
// 统计只有次数，不含任何页面内容；令牌预览只取前 4 位。
(function () {
  if (window.__mcHook) return;
  window.__mcHook = 1;

  var T0 = Date.now();
  var st = {
    v: 2,          // 钩子协议版本（面板据此确认注入的是新版脚本）
    t0: T0,        // 安装时间
    jp: 0,         // JSON.parse 调用次数
    fe: 0,         // fetch 调用次数
    xh: 0,         // XMLHttpRequest open 次数
    auth: 0,       // 请求里带 Authorization: Basic 的次数（fetch + XHR）
    hit: 0,        // 发现令牌的次数（登录响应里的 token，或上面说的请求头）
    dup: 0,        // 与之前相同的令牌，被去重忽略的次数
    sent: 0,       // 实际交给扩展的次数
    lastHit: 0,    // 最近一次发现令牌的时间，0 = 从未
    lastKind: '',  // 最近一次令牌的来源：token / authToken / header-fetch / header-xhr
    pre: false,    // 接手前 JSON.parse 已经被别的脚本包过（页面 SDK、其他扩展），仅作参考
    hooks: {},     // 各钩子当前是否真的挂在自己人手上，探测时实时重算
    err: ''        // 安装钩子时的错误
  };

  var seen = {};
  function send(o, kind) {
    try {
      var s = JSON.stringify(o);
      st.hit++;
      st.lastHit = Date.now();
      st.lastKind = kind;
      // 同一个令牌在页面存活期间只交一次：否则每个带鉴权头的请求都会触发一遍推送
      if (seen[s]) { st.dup++; return; }
      seen[s] = 1;
      st.sent++;
      window.postMessage({ type: 'MC_TOKEN_CATCH', payload: s }, '*');
    } catch (e) {}
  }

  function isTok(v) {
    return typeof v === 'string' && v.length > 16 && (v.indexOf('|') > 0 || /^Basic\s/.test(v));
  }

  function phone() {
    try {
      var i = document.querySelectorAll('input');
      for (var j = 0; j < i.length; j++) {
        var v = i[j].value || '';
        if (/^1[3-9]\d{9}$/.test(v)) {
          try { localStorage.setItem('__mcPhone', v); } catch (e) {}
          return v;
        }
      }
    } catch (e) {}
    try {
      var s = localStorage.getItem('__mcPhone');
      if (s) return s;
      var t = localStorage.getItem('simplifyAccount');
      if (t && /^1[3-9]\d{9}$/.test(t)) return t;
    } catch (e) {}
    return '';
  }

  function scan(o, d) {
    if (!o || typeof o !== 'object' || d > 3) return;
    try {
      if (isTok(o.token)) send({ token: o.token, account: phone(), userDomainId: o.userDomainId || '' }, 'token');
      else if (isTok(o.authToken)) send({ token: o.authToken, account: phone(), userDomainId: o.userDomainId || '' }, 'authToken');
    } catch (e) {}
    for (var k in o) {
      try { if (o[k] && typeof o[k] === 'object') scan(o[k], d + 1); } catch (e) {}
    }
  }

  // ---- 钩子安装 ----
  // 每个钩子函数挂一个 __mc 标记，探测时据此判断「还是不是我们的」：
  // 有些站点脚本会把手里的 JSON.parse / fetch 换掉，钩子会悄悄失效，重挂后要在统计里看得出来。
  function mark(fn, key) {
    try { Object.defineProperty(fn, '__mc', { value: key }); } catch (e) {}
    return fn;
  }

  function installJson() {
    var P = JSON.parse;
    JSON.parse = mark(function (t, r) {
      var o = P.call(this, t, r);
      st.jp++;
      try { scan(o, 0); } catch (e) {}
      return o;
    }, 'json');
  }

  function installFetch() {
    var F = window.fetch;
    if (!F) return;
    window.fetch = mark(function () {
      st.fe++;
      try {
        var a = arguments, b = a[1];
        if (b && b.headers) {
          var h = b.headers;
          var v = h.get ? h.get('authorization') : h.authorization;
          if (v && /^Basic\s/.test(v)) { st.auth++; send({ authorization: v }, 'header-fetch'); }
        }
      } catch (e) {}
      return F.apply(this, a);
    }, 'fetch');
  }

  function installXhr() {
    var proto = XMLHttpRequest.prototype;
    var O = proto.open;
    var X = proto.setRequestHeader;
    proto.open = mark(function () {
      st.xh++;
      return O.apply(this, arguments);
    }, 'open');
    proto.setRequestHeader = mark(function (k, v) {
      try {
        if (/^authorization$/i.test(k) && /^Basic\s/.test(v)) { st.auth++; send({ authorization: v }, 'header-xhr'); }
      } catch (e) {}
      return X.apply(this, arguments);
    }, 'xhr');
  }

  function live() {
    st.hooks = {
      json: !!JSON.parse && JSON.parse.__mc === 'json',
      fetch: !window.fetch || window.fetch.__mc === 'fetch',
      xhr: XMLHttpRequest.prototype.setRequestHeader.__mc === 'xhr'
    };
  }

  function install() {
    try { st.pre = String(JSON.parse).indexOf('[native code]') < 0; } catch (e) {}
    try { installJson(); } catch (e) { st.err += 'JSON.parse 钩子安装失败：' + (e && e.message) + '；'; }
    try { installFetch(); } catch (e) { st.err += 'fetch 钩子安装失败：' + (e && e.message) + '；'; }
    try { installXhr(); } catch (e) { st.err += 'XMLHttpRequest 钩子安装失败：' + (e && e.message) + '；'; }
    live();
  }

  // 探测时顺带体检：有钩子被页面换掉了就重挂一次
  function repair() {
    live();
    if (!st.hooks.json) { try { installJson(); } catch (e) { st.err = 'JSON.parse 钩子被覆盖，重挂失败：' + (e && e.message); } }
    if (!st.hooks.fetch && window.fetch) { try { installFetch(); } catch (e) { st.err = 'fetch 钩子被覆盖，重挂失败：' + (e && e.message); } }
    if (!st.hooks.xhr) { try { installXhr(); } catch (e) { st.err = 'XMLHttpRequest 钩子被覆盖，重挂失败：' + (e && e.message); } }
    live();
  }

  function snapshot() {
    var s = {}, k;
    for (k in st) s[k] = st[k];
    s.phone = !!phone();
    s.now = Date.now();
    return s;
  }

  function post(id) {
    try { window.postMessage({ type: 'MC_HOOK_STATE', id: id || '', stats: snapshot() }, '*'); } catch (e) {}
  }

  window.addEventListener('message', function (ev) {
    if (ev.source !== window) return;
    var d = ev.data;
    if (!d || d.type !== 'MC_PROBE') return;
    repair();
    post(d.id);
  });

  install();
  post();
})();
