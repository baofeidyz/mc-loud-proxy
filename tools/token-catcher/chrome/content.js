// 隔离世界：MAIN world 的钩子拿不到 chrome.* API，用 postMessage 桥接到这里，
// 再经 chrome.runtime.sendMessage 转给 service worker 发推送。
//
// 这个脚本自己也要能被「体检」：加载后主动探测 MAIN world 的钩子是否就绪并向 service worker 登记，
// 之后 service worker 发 probe 时再探测一次、把最新统计带回去（面板的「云盘页面 / 页面流量」就是这两个数）。
(function () {
  var state = null;       // 钩子最近一次上报的统计
  var registered = false; // 是否已向 service worker 登记「钩子已就绪」
  var pend = {};          // 探测 id -> 回调

  function isTop() { try { return window.top === window; } catch (e) { return false; } }
  function pageUrl() { try { return location.origin + location.pathname; } catch (e) { return ''; } }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  function toBg(msg) {
    // 扩展被重载后，旧页面里的脚本拿到的 chrome.runtime 已失效，这里会抛错或被拒绝，属预期：
    // 这种页面的表现就是「钩子没有响应」，由面板的探测暴露出来并提示刷新。
    try {
      var p = chrome.runtime.sendMessage(msg);
      if (p && p.catch) p.catch(function () {});
    } catch (e) {}
  }

  function register(stats, error) {
    if (registered) return;
    registered = true;
    toBg({ type: 'register', ok: !!stats, stats: stats || null, error: error || '', url: pageUrl(), top: isTop() });
  }

  // 向 MAIN world 要一份统计，超时返回 null（钩子不在，或页面被换掉了）
  function probe(timeout) {
    var id = Math.random().toString(36).slice(2);
    return new Promise(function (resolve) {
      var timer = setTimeout(function () { delete pend[id]; resolve(null); }, timeout);
      pend[id] = function (s) { clearTimeout(timer); delete pend[id]; resolve(s); };
      window.postMessage({ type: 'MC_PROBE', id: id }, '*');
    });
  }

  window.addEventListener('message', function (ev) {
    if (ev.source !== window) return;
    var d = ev.data;
    if (!d || typeof d !== 'object') return;
    if (d.type === 'MC_TOKEN_CATCH' && typeof d.payload === 'string') {
      toBg({ type: 'catch', payload: d.payload, url: pageUrl(), top: isTop() });
    } else if (d.type === 'MC_HOOK_STATE' && d.stats && typeof d.stats === 'object') {
      state = d.stats;
      if (d.id && pend[d.id]) { pend[d.id](d.stats); delete pend[d.id]; }
      else if (!registered) register(d.stats); // 钩子刚装好时的主动上报
    }
  });

  chrome.runtime.onMessage.addListener(function (msg, _sender, sendResponse) {
    if (!msg || msg.type !== 'probe') return;
    probe(800).then(function (s) {
      if (s) state = s;
      sendResponse({ ok: !!s, stats: s, error: s ? '' : 'MAIN world 脚本没有响应', url: pageUrl(), top: isTop() });
    });
    return true;
  });

  // 两段脚本谁先执行没有保证：钩子可能晚于我们才装好，所以带退避地探测几轮。
  (async function boot() {
    var waits = [0, 300, 1200, 3000];
    for (var i = 0; i < waits.length; i++) {
      if (i) await sleep(waits[i] - waits[i - 1]);
      if (registered) return;
      var s = await probe(400);
      if (s) { state = s; register(s); return; }
    }
    register(null, 'MAIN world 脚本没有响应探测');
  })();
})();
