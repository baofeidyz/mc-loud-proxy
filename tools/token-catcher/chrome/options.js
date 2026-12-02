const $ = (id) => document.getElementById(id);

chrome.storage.local.get(['addr', 'adminToken', 'lastStatus']).then(({ addr, adminToken, lastStatus }) => {
  $('addr').value = addr || 'http://127.0.0.1:8787';
  $('adminToken').value = adminToken || '';
  if (lastStatus) {
    $('st').textContent = '上次推送：' + lastStatus;
    $('st').className = lastStatus.startsWith('✓') ? 'ok' : 'bad';
  }
});

$('save').onclick = async () => {
  await chrome.storage.local.set({
    addr: $('addr').value.trim() || 'http://127.0.0.1:8787',
    adminToken: $('adminToken').value.trim(),
  });
  $('st').textContent = '已保存';
  $('st').className = 'ok';
};
