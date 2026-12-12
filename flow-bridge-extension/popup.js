const STORAGE_KEY = 'flow_bridge_settings_v1';
const STATE_KEY = 'flow_bridge_runtime_v1';
const PINNED_TAB_KEY = 'flow_bridge_pinned_tab_v1';
const EXPECTED_VERSION = (self.DEFAULT_FLOW_BRIDGE_CONFIG && self.DEFAULT_FLOW_BRIDGE_CONFIG.version) || '2.2.4';

function getDefaultsSig() {
  const d = self.DEFAULT_FLOW_BRIDGE_CONFIG || {};
  const u = String(d.appUrl || '').trim().replace(/\/+$/, '');
  const t = String(d.token || '').trim();
  return u && t ? u + '|' + t : '';
}

async function loadPopup() {
  const saved = (await chrome.storage.local.get(STORAGE_KEY))[STORAGE_KEY] || {};
  const defaults = self.DEFAULT_FLOW_BRIDGE_CONFIG || {};
  const defaultsSig = getDefaultsSig();
  const shouldAdoptDefaults = Boolean(defaultsSig && saved.appliedDefaultsSig !== defaultsSig);
  const activeUrl = shouldAdoptDefaults ? (defaults.appUrl || '') : (saved.appUrl || defaults.appUrl || '');
  const activeToken = shouldAdoptDefaults ? (defaults.token || '') : (saved.token || defaults.token || '');
  const autoRun = saved.autoRun !== undefined ? Boolean(saved.autoRun) : true;
  const silentMode = saved.silentMode !== undefined ? Boolean(saved.silentMode) : true;
  if (shouldAdoptDefaults) {
    await chrome.storage.local.set({
      [STORAGE_KEY]: {
        appUrl: String(activeUrl).trim().replace(/\/+$/, ''),
        token: String(activeToken).trim(),
        autoRun,
        silentMode,
        appliedDefaultsSig: defaultsSig,
      },
    }).catch(() => {});
  }
  document.getElementById('appUrl').value = activeUrl;
  document.getElementById('token').value = activeToken;
  document.getElementById('autoRun').checked = autoRun;
  document.getElementById('silentMode').checked = silentMode;
  refreshStatus();
}

async function persistSettingsFromUi() {
  const appUrl = document.getElementById('appUrl').value.trim().replace(/\/+$/, '');
  const token = document.getElementById('token').value.trim();
  const autoRun = document.getElementById('autoRun').checked;
  const silentMode = document.getElementById('silentMode').checked;
  const appliedDefaultsSig = getDefaultsSig();
  await chrome.storage.local.set({ [STORAGE_KEY]: { appUrl, token, autoRun, silentMode, appliedDefaultsSig } });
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
    const silentOn = document.getElementById('silentMode').checked;
    const tabLine = rt.flowTabReady
      ? 'Tab Google Flow: ĐÃ MỞ & SẴN SÀNG' + (rt.flowTabUrl ? ' (' + shortUrl(rt.flowTabUrl) + ')' : '')
      : 'Tab Google Flow: Chưa thấy tab Flow — bấm "Mở / Tách cửa sổ Flow riêng (thu nhỏ)" hoặc "Mở Google Flow"';
    const activeLine = rt.activeJob
      ? 'Đang xử lý: ' +
        rt.activeJob.taskCode +
        ' (' +
        (rt.activeJob.kind === 'image' ? 'Ảnh' : 'Video') +
        ')' +
        (rt.activeJob.startedAt ? ' · ' + Math.max(0, Math.round((Date.now() - rt.activeJob.startedAt) / 1000)) + 's' : '')
      : '';
    const lines = [
      tabLine,
      'Chế độ chạy ngầm: ' + (silentOn ? 'BẬT (không nhảy tab)' : 'TẮT (tự chuyển tab khi gửi)'),
      'Tác vụ Flow đang chờ: ' + (rt.pendingJobsCount ?? 0),
      activeLine,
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

document.getElementById('autoRun').addEventListener('change', async () => {
  await persistSettingsFromUi();
  refreshStatus();
});

document.getElementById('silentMode').addEventListener('change', async () => {
  await persistSettingsFromUi();
  refreshStatus();
});

document.getElementById('saveBtn').addEventListener('click', async () => {
  await persistSettingsFromUi();
  await sendBgMessage({ type: 'POPUP_POLL_NOW' });
  refreshStatus();
});

document.getElementById('openFlowBtn').addEventListener('click', async () => {
  const box = document.getElementById('statusBox');
  try {
    const res = await sendBgMessage({ type: 'POPUP_OPEN_OR_FOCUS_FLOW' });
    box.textContent = res?.ok
      ? res.created
        ? 'Đã mở tab Google Flow mới — hãy vào 1 Dự án mới (New project), sau đó bấm "Tách cửa sổ Flow riêng (thu nhỏ)".'
        : 'Đã mở/hiển thị cửa sổ Google Flow.'
      : 'Lỗi mở Google Flow: ' + (res?.error || res?._runtimeError || 'Không xác định');
    setTimeout(refreshStatus, 700);
  } catch (e) {
    box.textContent = 'Lỗi mở Google Flow: ' + String(e?.message || e);
  }
});

document.getElementById('silentWinBtn').addEventListener('click', async () => {
  const box = document.getElementById('statusBox');
  box.textContent = 'Đang tách/mở cửa sổ Google Flow riêng ở chế độ thu nhỏ chạy ngầm...';
  const res = await sendBgMessage({ type: 'POPUP_OPEN_SILENT_FLOW_WINDOW', minimize: true });
  if (res && res.ok) {
    box.textContent =
      res.action === 'detached'
        ? 'Đã tách tab Flow sang cửa sổ Chrome riêng và thu nhỏ xuống taskbar! Bạn làm việc bình thường — tiện ích tự chạy ngầm không nhảy tab.'
        : res.action === 'minimized'
        ? 'Đã thu nhỏ cửa sổ Google Flow riêng xuống taskbar — đang chạy ngầm!'
        : 'Đã mở cửa sổ Google Flow riêng thu nhỏ! (Nếu lần đầu chưa vào dự án, bấm "Mở Google Flow" để chọn 1 New project rồi bấm thu nhỏ lại).';
  } else {
    box.textContent = 'Không mở được cửa sổ Flow ngầm: ' + (res?.error || res?._runtimeError || 'Vui lòng thử lại.');
  }
  setTimeout(refreshStatus, 800);
});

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
    await chrome.tabs.update(activeTab.id, { autoDiscardable: false }).catch(() => {});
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
  box.textContent = 'Đang quét & đẩy tác vụ Flow đang chờ (chạy ngầm)...';
  await sendBgMessage({ type: 'POPUP_POLL_NOW' });
  setTimeout(refreshStatus, 700);
});

document.getElementById('resetJobBtn').addEventListener('click', async () => {
  const box = document.getElementById('statusBox');
  box.textContent = 'Đang xóa tác vụ kẹt & mở khóa hàng đợi Flow...';
  await sendBgMessage({ type: 'POPUP_RESET_STUCK_JOB' });
  setTimeout(refreshStatus, 900);
});

loadPopup();
