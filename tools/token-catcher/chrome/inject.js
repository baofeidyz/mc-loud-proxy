// MAIN world：和页面同一 JS 上下文，才能 hook 到页面自己的 JSON.parse / fetch / XHR。
// 逻辑与 APK 版注入的钩子一致，只是 send 改成 window.postMessage 交给隔离世界的 content.js。
(function () {
  if (window.__mcHook) return;
  window.__mcHook = 1;

  var seen = {};
  function send(o) {
    try {
      var s = JSON.stringify(o);
      if (seen[s]) return;
      seen[s] = 1;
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
      if (isTok(o.token)) send({ token: o.token, account: phone(), userDomainId: o.userDomainId || '' });
      else if (isTok(o.authToken)) send({ token: o.authToken, account: phone(), userDomainId: o.userDomainId || '' });
    } catch (e) {}
    for (var k in o) {
      try { if (o[k] && typeof o[k] === 'object') scan(o[k], d + 1); } catch (e) {}
    }
  }

  var P = JSON.parse;
  JSON.parse = function (t, r) {
    var o = P.call(this, t, r);
    try { scan(o, 0); } catch (e) {}
    return o;
  };

  var F = window.fetch;
  if (F) {
    window.fetch = function () {
      try {
        var a = arguments, b = a[1];
        if (b && b.headers) {
          var h = b.headers;
          var v = h.get ? h.get('authorization') : h.authorization;
          if (v && /^Basic\s/.test(v)) send({ authorization: v });
        }
      } catch (e) {}
      return F.apply(this, a);
    };
  }

  var X = XMLHttpRequest.prototype.setRequestHeader;
  XMLHttpRequest.prototype.setRequestHeader = function (k, v) {
    try {
      if (/^authorization$/i.test(k) && /^Basic\s/.test(v)) send({ authorization: v });
    } catch (e) {}
    return X.apply(this, arguments);
  };
})();
