const STORAGE_KEY = 'flow_bridge_settings_v1';
const STATE_KEY = 'flow_bridge_runtime_v1';
const PINNED_TAB_KEY = 'flow_bridge_pinned_tab_v1';
const EXPECTED_VERSION = (self.DEFAULT_FLOW_BRIDGE_CONFIG && self.DEFAULT_FLOW_BRIDGE_CONFIG.version) || '1.3.0';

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
    return parsed.hostname + parsed.pathname.slice(0, 42);
  } catch {
    return String(u).slice(0, 52);
  }
}

function isFlowUrl(u) {
  if (!u) return false;
  const s = String(u).toLowerCase();
  return s.includes('labs.google') || s.includes('flow.google') || s.includes('withgoogle.com');
}

function sendBgMessage(payload) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(payload, (res) => {
        const err = chrome.runtime.lastError;
        if (err) resolve({ ok: false, _runtimeError: err.message });
        else resolve(res || { ok: false });
      });
    } catch (e) {
      resolve({ ok: false, _runtimeError: String(e?.message || e) });
    }
  });
}

async function getActiveBrowserTab() {
  const queries = [
    { active: true, lastFocusedWindow: true },
    { active: true, currentWindow: true },
    { active: true },
  ];
  for (const q of queries) {
    try {
      const tabs = await chrome.tabs.query(q);
      const valid = (tabs || []).find((t) => t && t.id && (t.url || t.pendingUrl));
      if (valid) return valid;
    } catch {
      // try next query
    }
  }
  return null;
}

async function refreshStatus() {
  const badge = document.getElementById('connBadge');
  const box = document.getElementById('statusBox');
  const warn = document.getElementById('staleWarn');
  const res = await sendBgMessage({ type: 'POPUP_PING' });

  if (!res.workerVersion || res.workerVersion !== EXPECTED_VERSION) {
    if (warn) warn.style.display = 'block';
  } else if (warn) {
    warn.style.display = 'none';
  }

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
    box.textContent =
      (res?.runtime?.lastError) ||
      res?._runtimeError ||
      'Không kết nối được App. Kiểm tra App URL & Token.';
  }
}

document.getElementById('reloadExtBtn').addEventListener('click', () => {
  chrome.runtime.reload();
});

document.getElementById('saveBtn').addEventListener('click', async () => {
  const appUrl = document.getElementById('appUrl').value.trim().replace(/\/+$/, '');
  const token = document.getElementById('token').value.trim();
  const autoRun = document.getElementById('autoRun').checked;
  await chrome.storage.local.set({ [STORAGE_KEY]: { appUrl, token, autoRun } });
  await sendBgMessage({ type: 'POPUP_POLL_NOW' });
  refreshStatus();
});

// Direct chrome.tabs call from popup so "Mở Google Flow" ALWAYS works immediately
document.getElementById('openFlowBtn').addEventListener('click', async () => {
  const box = document.getElementById('statusBox');
  try {
    const allTabs = await chrome.tabs.query({}).catch(() => []);
    const existing = allTabs.find((t) => t && t.id && isFlowUrl(t.url || t.pendingUrl));
    if (existing && existing.id) {
      await chrome.tabs.update(existing.id, { active: true });
      if (existing.windowId) {
        await chrome.windows.update(existing.windowId, { focused: true }).catch(() => {});
      }
      box.textContent = 'Đã chuyển sang tab Google Flow (' + shortUrl(existing.url || existing.pendingUrl) + ')';
    } else {
      await chrome.tabs.create({ url: 'https://labs.google/fx/tools/flow', active: true });
      box.textContent = 'Đã mở tab Google Flow mới — hãy đăng nhập và mở 1 Dự án mới (New project).';
    }
    void sendBgMessage({ type: 'POPUP_POLL_NOW' });
    setTimeout(refreshStatus, 800);
  } catch (e) {
    box.textContent = 'Lỗi mở Google Flow: ' + String(e?.message || e);
  }
});

// Direct pin + script injection from popup ONLY for real Google Flow tabs (never localhost / App tab!)
document.getElementById('pinTabBtn').addEventListener('click', async () => {
  const box = document.getElementById('statusBox');
  try {
    const activeTab = await getActiveBrowserTab();
    const tabUrl = activeTab?.url || activeTab?.pendingUrl || '';
    if (!activeTab || !activeTab.id || !isFlowUrl(tabUrl)) {
      await chrome.storage.local.remove(PINNED_TAB_KEY);
      box.textContent =
        'KHÔNG gắn được tab "' +
        (shortUrl(tabUrl) || 'trang hiện tại') +
        '" vì đây KHÔNG phải trang Google Flow!\nHãy bấm "Mở Google Flow" hoặc chuyển sang tab labs.google/fx/tools/flow trước rồi mới bấm lại.';
      return;
    }
    await chrome.storage.local.set({ [PINNED_TAB_KEY]: { tabId: activeTab.id, url: tabUrl } });
    try {
      await chrome.scripting.executeScript({ target: { tabId: activeTab.id }, files: ['content.js'] });
    } catch {
      // already injected or host permissions
    }
    const prev = (await chrome.storage.local.get(STATE_KEY))[STATE_KEY] || {};
    await chrome.storage.local.set({
      [STATE_KEY]: { ...prev, flowTabReady: true, flowTabUrl: tabUrl, updatedAt: Date.now() },
    });
    box.textContent = 'Đã gắn tab Google Flow (' + shortUrl(tabUrl) + ') — đang kiểm tra tác vụ chờ...';
    await sendBgMessage({ type: 'POPUP_POLL_NOW' });
    setTimeout(refreshStatus, 600);
  } catch (e) {
    box.textContent = 'Lỗi gắn tab hiện tại: ' + String(e?.message || e);
  }
});

document.getElementById('runNowBtn').addEventListener('click', async () => {
  const box = document.getElementById('statusBox');
  box.textContent = 'Đang quét & đẩy tác vụ Flow đang chờ...';
  await sendBgMessage({ type: 'POPUP_POLL_NOW' });
  setTimeout(refreshStatus, 700);
});

loadPopup();
