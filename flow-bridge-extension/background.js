importScripts('config.js');

const STORAGE_KEY = 'flow_bridge_settings_v1';
const STATE_KEY = 'flow_bridge_runtime_v1';
const PINNED_TAB_KEY = 'flow_bridge_pinned_tab_v1';

let isClaimingOrRunning = false;
let currentJob = null;

async function getSettings() {
  const res = await chrome.storage.local.get(STORAGE_KEY);
  const saved = res[STORAGE_KEY] || {};
  return {
    appUrl: (saved.appUrl || self.DEFAULT_FLOW_BRIDGE_CONFIG.appUrl || '').replace(/\/+$/, ''),
    token: (saved.token || self.DEFAULT_FLOW_BRIDGE_CONFIG.token || '').trim(),
    autoRun: saved.autoRun !== undefined ? Boolean(saved.autoRun) : true,
  };
}

async function saveRuntime(patch) {
  const prev = (await chrome.storage.local.get(STATE_KEY))[STATE_KEY] || {};
  const next = { ...prev, ...patch, updatedAt: Date.now() };
  await chrome.storage.local.set({ [STATE_KEY]: next });
  return next;
}

function scoreGoogleFlowUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return 0;
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return 0;
    const host = (u.hostname || '').toLowerCase();
    const path = (u.pathname || '').toLowerCase();

    if (
      host === 'flow.google' ||
      host.endsWith('.flow.google') ||
      host === 'flow.google.com' ||
      host.endsWith('.flow.google.com') ||
      host === 'video.labs.google'
    ) {
      return path.includes('/project') ? 120 : 105;
    }

    if (host === 'labs.google' || host.endsWith('.labs.google')) {
      if (path.includes('/flow') && path.includes('/project')) return 120;
      if (path.includes('/flow') || path.includes('/video-fx') || path.includes('/image-fx')) return 100;
      if (path.includes('/fx')) return 80;
      return 45;
    }
    return 0;
  } catch {
    return 0;
  }
}

async function getPinnedTab() {
  try {
    const saved = (await chrome.storage.local.get(PINNED_TAB_KEY))[PINNED_TAB_KEY];
    if (!saved || typeof saved.tabId !== 'number') return null;
    const tab = await chrome.tabs.get(saved.tabId).catch(() => null);
    if (!tab || !tab.id) {
      await chrome.storage.local.remove(PINNED_TAB_KEY);
      return null;
    }
    const url = tab.url || tab.pendingUrl || '';
    if (!url || url.startsWith('chrome://') || url.startsWith('chrome-extension://')) {
      return null;
    }
    return tab;
  } catch {
    return null;
  }
}

async function findFlowTab() {
  const pinned = await getPinnedTab();
  if (pinned && pinned.id) return pinned;

  // Query all tabs across all windows (tabs permission is granted) so redirects like
  // labs.google/fx/vi/tools/flow, labs.google/flow, flow.google, or pendingUrl are ALWAYS found.
  const allTabs = await chrome.tabs.query({}).catch(() => []);
  const scored = [];
  for (const t of allTabs) {
    if (!t || !t.id) continue;
    const url = t.url || t.pendingUrl || '';
    const score = scoreGoogleFlowUrl(url);
    if (score > 0) {
      scored.push({ tab: t, score, active: Boolean(t.active) });
    }
  }
  if (scored.length === 0) return null;
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.active !== b.active) return a.active ? -1 : 1;
    return (b.tab.id || 0) - (a.tab.id || 0);
  });
  return scored[0].tab;
}

async function ensureContentScriptReady(tabId) {
  try {
    const ping = await chrome.tabs.sendMessage(tabId, { type: 'FLOW_PING' });
    if (ping && ping.ok) return true;
  } catch {
    // not injected yet
  }
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
    await new Promise((r) => setTimeout(r, 450));
    return true;
  } catch {
    return false;
  }
}

async function sendHeartbeat() {
  const cfg = await getSettings();
  if (!cfg.appUrl || !cfg.token) return false;
  const tab = await findFlowTab();
  const detectedUrl = tab ? (tab.url || tab.pendingUrl || '') : '';
  const tabReady = Boolean(tab && tab.id);
  try {
    const res = await fetch(cfg.appUrl + '/api/flow-bridge/heartbeat', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Flow-Bridge-Token': cfg.token,
      },
      body: JSON.stringify({
        extensionVersion: self.DEFAULT_FLOW_BRIDGE_CONFIG.version || '1.2.0',
        activeTabUrl: detectedUrl,
        flowTabReady: tabReady,
        busyJobId: currentJob?.jobId || '',
      }),
    });
    const ok = res.ok;
    const data = ok ? await res.json().catch(() => ({})) : {};
    await saveRuntime({
      connected: ok,
      flowTabReady: tabReady,
      flowTabUrl: detectedUrl,
      pendingJobsCount: data.pendingJobsCount ?? 0,
      lastHeartbeatAt: ok ? Date.now() : null,
      lastError: ok ? '' : 'HTTP ' + res.status + ' (Kiểm tra App URL hoặc Bridge Token)',
    });
    return ok;
  } catch (err) {
    await saveRuntime({
      connected: false,
      flowTabReady: tabReady,
      flowTabUrl: detectedUrl,
      lastError: String(err?.message || 'Không kết nối được App'),
    });
    return false;
  }
}

async function uploadResultToApp(job, blob, fileName, mimeType) {
  const cfg = await getSettings();
  const arrayBuffer = await blob.arrayBuffer();
  const res = await fetch(cfg.appUrl + '/api/flow-bridge/complete', {
    method: 'POST',
    headers: {
      'Content-Type': mimeType || blob.type || (job.kind === 'image' ? 'image/png' : 'video/mp4'),
      'X-Flow-Bridge-Token': cfg.token,
      'X-Session-Id': encodeURIComponent(job.sessionId),
      'X-Task-Code': encodeURIComponent(job.taskCode),
      'X-File-Name': encodeURIComponent(fileName || (job.kind === 'image' ? job.taskCode + '.png' : job.taskCode + '.mp4')),
      'X-Mime-Type': mimeType || blob.type || '',
    },
    body: arrayBuffer,
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error('App từ chối nhận kết quả (HTTP ' + res.status + '): ' + txt.slice(0, 160));
  }
  return await res.json().catch(() => ({ ok: true }));
}

async function reportJobFailure(job, reason) {
  const cfg = await getSettings();
  try {
    await fetch(cfg.appUrl + '/api/flow-bridge/fail', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Flow-Bridge-Token': cfg.token,
      },
      body: JSON.stringify({
        sessionId: job.sessionId,
        taskCode: job.taskCode,
        error: String(reason || 'Lỗi không xác định trên Google Flow'),
      }),
    });
  } catch {
    // ignore network failure while reporting
  }
}

function dataUrlToBlob(dataUrl, fallbackMime) {
  const parts = String(dataUrl || '').split(',');
  const header = parts[0] || '';
  const b64 = parts[1] || '';
  const mimeMatch = header.match(/data:([^;]+);base64/);
  const mime = mimeMatch ? mimeMatch[1] : fallbackMime || 'application/octet-stream';
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    bytes[i] = bin.charCodeAt(i);
  }
  return new Blob([bytes], { type: mime });
}

async function pollAndExecuteNextJob() {
  if (isClaimingOrRunning) return;
  const cfg = await getSettings();
  if (!cfg.autoRun || !cfg.appUrl || !cfg.token) return;

  const tab = await findFlowTab();
  if (!tab || !tab.id) {
    await saveRuntime({ flowTabReady: false, flowTabUrl: '' });
    return;
  }

  isClaimingOrRunning = true;
  try {
    const res = await fetch(cfg.appUrl + '/api/flow-bridge/claim', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Flow-Bridge-Token': cfg.token,
      },
      body: JSON.stringify({ workerId: 'chrome-ext-' + tab.id }),
    });
    if (!res.ok) return;
    const data = await res.json().catch(() => ({}));
    if (!data || !data.job) return;

    currentJob = data.job;
    await saveRuntime({
      flowTabReady: true,
      flowTabUrl: tab.url || tab.pendingUrl || '',
      activeJob: {
        jobId: currentJob.jobId,
        sessionId: currentJob.sessionId,
        taskCode: currentJob.taskCode,
        kind: currentJob.kind,
        sceneIndex: currentJob.sceneIndex,
      },
      lastStatusText: 'Đang gửi lệnh ' + currentJob.taskCode + ' sang tab Google Flow...',
    });

    // Bring Flow tab into view briefly if it's still loading or discarded so DOM mounts cleanly
    if (tab.discarded) {
      await chrome.tabs.reload(tab.id).catch(() => {});
      await new Promise((r) => setTimeout(r, 2500));
    }

    await ensureContentScriptReady(tab.id);

    let result;
    try {
      result = await chrome.tabs.sendMessage(tab.id, {
        type: 'FLOW_RUN_JOB',
        job: currentJob,
      });
    } catch {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
      await new Promise((r) => setTimeout(r, 900));
      result = await chrome.tabs.sendMessage(tab.id, {
        type: 'FLOW_RUN_JOB',
        job: currentJob,
      });
    }

    if (!result || !result.ok) {
      const reason = result?.error || 'Tab Google Flow không trả về tệp kết quả.';
      await reportJobFailure(currentJob, reason);
      await saveRuntime({ lastStatusText: 'Lỗi ' + currentJob.taskCode + ': ' + reason, activeJob: null });
      return;
    }

    let blob;
    let mimeType = result.mimeType || (currentJob.kind === 'image' ? 'image/png' : 'video/mp4');
    if (result.dataUrl) {
      blob = dataUrlToBlob(result.dataUrl, mimeType);
      mimeType = blob.type || mimeType;
    } else if (result.mediaUrl) {
      const dl = await fetch(result.mediaUrl);
      if (!dl.ok) throw new Error('Không tải được media từ URL Google Flow (HTTP ' + dl.status + ')');
      blob = await dl.blob();
      mimeType = blob.type || mimeType;
    } else {
      throw new Error('Không có dữ liệu ảnh/video trả về từ tab Google Flow.');
    }

    const ext = mimeType.includes('webm')
      ? '.webm'
      : mimeType.includes('jpeg') || mimeType.includes('jpg')
      ? '.jpg'
      : mimeType.includes('webp')
      ? '.webp'
      : currentJob.kind === 'image'
      ? '.png'
      : '.mp4';

    await uploadResultToApp(currentJob, blob, currentJob.taskCode + '_flow' + ext, mimeType);
    await saveRuntime({
      activeJob: null,
      lastStatusText: 'Hoàn tất ' + currentJob.taskCode + ' và đã gửi về App!',
    });
  } catch (err) {
    if (currentJob) {
      await reportJobFailure(currentJob, String(err?.message || err));
    }
    await saveRuntime({
      activeJob: null,
      lastStatusText: 'Lỗi thực thi: ' + String(err?.message || err),
    });
  } finally {
    currentJob = null;
    isClaimingOrRunning = false;
    void sendHeartbeat();
  }
}

function setupAlarms() {
  // Chrome MV3 enforces >= 0.5 min alarm interval cleanly without warnings
  chrome.alarms.create('flow_bridge_tick', { periodInMinutes: 0.5 });
}

chrome.runtime.onInstalled.addListener(() => {
  setupAlarms();
  void sendHeartbeat().then((ok) => {
    if (ok) void pollAndExecuteNextJob();
  });
});

chrome.runtime.onStartup.addListener(() => {
  setupAlarms();
  void sendHeartbeat().then((ok) => {
    if (ok) void pollAndExecuteNextJob();
  });
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'flow_bridge_tick') {
    void sendHeartbeat().then((ok) => {
      if (ok) void pollAndExecuteNextJob();
    });
  }
});

// Immediately detect when a Google Flow tab loads, redirects, or becomes active
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  const candidateUrl = changeInfo.url || tab?.url || tab?.pendingUrl || '';
  if (scoreGoogleFlowUrl(candidateUrl) > 0 && (changeInfo.status === 'complete' || changeInfo.url)) {
    void ensureContentScriptReady(tabId).then(() =>
      sendHeartbeat().then((ok) => {
        if (ok) void pollAndExecuteNextJob();
      })
    );
  }
});

chrome.tabs.onActivated.addListener(() => {
  void sendHeartbeat();
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const saved = (await chrome.storage.local.get(PINNED_TAB_KEY))[PINNED_TAB_KEY];
  if (saved && saved.tabId === tabId) {
    await chrome.storage.local.remove(PINNED_TAB_KEY);
  }
  void sendHeartbeat();
});

// Fast in-memory tick while service worker is warm
setInterval(() => {
  void sendHeartbeat().then((ok) => {
    if (ok) void pollAndExecuteNextJob();
  });
}, 5000);

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'FLOW_TAB_READY') {
    void sendHeartbeat().then((ok) => {
      if (ok) void pollAndExecuteNextJob();
      sendResponse({ ok: true });
    });
    return true;
  }
  if (msg?.type === 'POPUP_PING') {
    void sendHeartbeat().then(async (ok) => {
      const runtime = (await chrome.storage.local.get(STATE_KEY))[STATE_KEY] || {};
      const pinned = await getPinnedTab();
      const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
      sendResponse({
        ok,
        runtime,
        pinnedTabId: pinned?.id || null,
        currentTabUrl: activeTab?.url || '',
        currentTabId: activeTab?.id || null,
      });
    });
    return true;
  }
  if (msg?.type === 'POPUP_POLL_NOW') {
    void sendHeartbeat()
      .then((ok) => (ok ? pollAndExecuteNextJob() : undefined))
      .then(() => sendResponse({ ok: true }));
    return true;
  }
  if (msg?.type === 'POPUP_OPEN_OR_FOCUS_FLOW') {
    (async () => {
      const existing = await findFlowTab();
      if (existing && existing.id) {
        await chrome.tabs.update(existing.id, { active: true });
        if (existing.windowId) {
          await chrome.windows.update(existing.windowId, { focused: true }).catch(() => {});
        }
        await ensureContentScriptReady(existing.id);
        await sendHeartbeat();
        void pollAndExecuteNextJob();
        sendResponse({ ok: true, focused: true, tabId: existing.id });
      } else {
        const created = await chrome.tabs.create({ url: 'https://labs.google/fx/tools/flow', active: true });
        sendResponse({ ok: true, created: true, tabId: created?.id || null });
      }
    })();
    return true;
  }
  if (msg?.type === 'POPUP_PIN_ACTIVE_TAB') {
    (async () => {
      try {
        const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!activeTab || !activeTab.id || !activeTab.url || activeTab.url.startsWith('chrome://')) {
          sendResponse({ ok: false, error: 'Tab hiện tại không hợp lệ (hãy chuyển sang tab Google Flow trước).' });
          return;
        }
        await chrome.storage.local.set({ [PINNED_TAB_KEY]: { tabId: activeTab.id, url: activeTab.url } });
        await ensureContentScriptReady(activeTab.id);
        await sendHeartbeat();
        void pollAndExecuteNextJob();
        sendResponse({ ok: true, tabId: activeTab.id, url: activeTab.url });
      } catch (e) {
        sendResponse({ ok: false, error: String(e?.message || e) });
      }
    })();
    return true;
  }
  if (msg?.type === 'MANUAL_CAPTURE_SUBMIT') {
    (async () => {
      try {
        if (!currentJob) {
          sendResponse({ ok: false, error: 'Hiện không có tác vụ Flow nào đang chờ nhận.' });
          return;
        }
        const blob = msg.dataUrl
          ? dataUrlToBlob(msg.dataUrl, msg.mimeType)
          : await (await fetch(msg.mediaUrl)).blob();
        const ext = currentJob.kind === 'image' ? '.png' : '.mp4';
        await uploadResultToApp(currentJob, blob, currentJob.taskCode + '_manual' + ext, blob.type);
        currentJob = null;
        isClaimingOrRunning = false;
        await saveRuntime({ activeJob: null, lastStatusText: 'Đã gửi tệp thủ công về App!' });
        sendResponse({ ok: true });
      } catch (e) {
        sendResponse({ ok: false, error: String(e?.message || e) });
      }
    })();
    return true;
  }
});
