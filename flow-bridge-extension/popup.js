const STORAGE_KEY = 'flow_bridge_settings_v1';

async function loadPopup() {
  const saved = (await chrome.storage.local.get(STORAGE_KEY))[STORAGE_KEY] || {};
  const defaults = self.DEFAULT_FLOW_BRIDGE_CONFIG || {};
  document.getElementById('appUrl').value = saved.appUrl || defaults.appUrl || '';
  document.getElementById('token').value = saved.token || defaults.token || '';
  document.getElementById('autoRun').checked = saved.autoRun !== undefined ? Boolean(saved.autoRun) : true;
  refreshStatus();
}

function shortUrl(u) {
  if (!u) return '';
  try {
    const parsed = new URL(u);
    return parsed.hostname + parsed.pathname.slice(0, 38);
  } catch {
    return String(u).slice(0, 48);
  }
}

function refreshStatus() {
  chrome.runtime.sendMessage({ type: 'POPUP_PING' }, (res) => {
    const badge = document.getElementById('connBadge');
    const box = document.getElementById('statusBox');
    if (res && res.ok) {
      badge.textContent = 'Trực tuyến';
      badge.className = 'badge on';
      const rt = res.runtime || {};
      const tabLine = rt.flowTabReady
        ? 'Tab Google Flow: ĐÃ MỞ & SẴN SÀNG' + (rt.flowTabUrl ? ' (' + shortUrl(rt.flowTabUrl) + ')' : '')
        : 'Tab Google Flow: Chưa thấy tab Flow — bấm "Mở Google Flow" hoặc chuyển sang tab Flow rồi bấm "Gắn tab hiện tại làm Flow"';
      const lines = [
        tabLine,
        'Tác vụ Flow đang chờ: ' + (rt.pendingJobsCount ?? 0),
        rt.activeJob ? 'Đang xử lý: ' + rt.activeJob.taskCode + ' (' + rt.activeJob.kind + ')' : '',
        rt.lastStatusText ? 'Trạng thái: ' + rt.lastStatusText : '',
      ].filter(Boolean);
      box.textContent = lines.join('\n');
    } else {
      badge.textContent = 'Ngoại tuyến';
      badge.className = 'badge off';
      box.textContent = (res?.runtime?.lastError) || 'Không kết nối được App. Kiểm tra App URL & Token.';
    }
  });
}

document.getElementById('saveBtn').addEventListener('click', async () => {
  const appUrl = document.getElementById('appUrl').value.trim().replace(/\/+$/, '');
  const token = document.getElementById('token').value.trim();
  const autoRun = document.getElementById('autoRun').checked;
  await chrome.storage.local.set({ [STORAGE_KEY]: { appUrl, token, autoRun } });
  chrome.runtime.sendMessage({ type: 'POPUP_POLL_NOW' }, () => refreshStatus());
});

document.getElementById('openFlowBtn').addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'POPUP_OPEN_OR_FOCUS_FLOW' }, () => {
    setTimeout(refreshStatus, 800);
  });
});

document.getElementById('pinTabBtn').addEventListener('click', () => {
  const box = document.getElementById('statusBox');
  chrome.runtime.sendMessage({ type: 'POPUP_PIN_ACTIVE_TAB' }, (res) => {
    if (res && res.ok) {
      box.textContent = 'Đã gắn tab hiện tại làm Google Flow (' + shortUrl(res.url) + ') — đang kiểm tra tác vụ chờ...';
      setTimeout(refreshStatus, 600);
    } else {
      box.textContent = res?.error || 'Không thể gắn tab hiện tại.';
    }
  });
});

document.getElementById('runNowBtn').addEventListener('click', () => {
  const box = document.getElementById('statusBox');
  box.textContent = 'Đang quét & đẩy tác vụ Flow đang chờ...';
  chrome.runtime.sendMessage({ type: 'POPUP_POLL_NOW' }, () => {
    setTimeout(refreshStatus, 700);
  });
});

loadPopup();
