// 隔离世界：MAIN world 的钩子拿不到 chrome.* API，用 postMessage 桥接到这里，
// 再经 chrome.runtime.sendMessage 转给 service worker 发推送。
window.addEventListener('message', function (ev) {
  if (ev.source !== window) return;
  var d = ev.data;
  if (!d || d.type !== 'MC_TOKEN_CATCH' || typeof d.payload !== 'string') return;
  try { chrome.runtime.sendMessage({ payload: d.payload }); } catch (e) {}
});
