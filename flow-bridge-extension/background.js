importScripts('config.js');

const STORAGE_KEY = 'flow_bridge_settings_v1';
const STATE_KEY = 'flow_bridge_runtime_v1';
const PINNED_TAB_KEY = 'flow_bridge_pinned_tab_v1';
const ACTIVE_JOB_KEY = 'flow_bridge_active_job_v2';
const WORKER_VERSION = (self.DEFAULT_FLOW_BRIDGE_CONFIG && self.DEFAULT_FLOW_BRIDGE_CONFIG.version) || '2.2.4';
const CHUNK_SIZE_BYTES = 4 * 1024 * 1024; // 4MB chunks — never hits Cloud Run 32MB limit

let isClaimingLock = false;
let pendingRestoreTab = null;
const finalizingJobIds = new Set();
const tabNetMediaMap = new Map(); // tabId -> Array<{ url, kind, mimeType, at }>
const handledDownloadIds = new Set();

function flowMainWorldSniffer() {
  if (window.__FLOW_MAIN_SNIFFER_V210__) return;
  window.__FLOW_MAIN_SNIFFER_V210__ = true;

  const posted = new Set();
  const emit = (kind, url) => {
    if (!url || typeof url !== 'string' || !url.startsWith('https://')) return;
    if (url.includes('googleusercontent.com/a/') || url.includes('favicon') || url.includes('.js') || url.includes('.css')) return;
    const key = kind + '|' + url;
    if (posted.has(key)) return;
    posted.add(key);
    if (posted.size > 400) posted.clear();
    try {
      window.postMessage({ __FLOW_BRIDGE_API_MEDIA__: true, kind, url, at: Date.now() }, '*');
    } catch {
      // ignore
    }
  };

  const classifyUrl = (keyName, val) => {
    if (typeof val !== 'string' || !val.startsWith('https://') || val.length < 24 || val.length > 4000) return null;
    const lower = val.toLowerCase();
    const k = String(keyName || '').toLowerCase();
    if (
      lower.includes('ai-sandbox-videofx') ||
      lower.includes('videofx') ||
      lower.includes('googlevideo.com/videoplayback') ||
      /\.(mp4|webm|mov)(\?|$)/i.test(lower) ||
      (k.includes('video') && (lower.includes('storage.googleapis.com') || lower.includes('googleusercontent.com') || lower.includes('fife')))
    ) {
      if (lower.includes('mime=audio')) return null;
      return 'video';
    }
    if (
      lower.includes('ai-sandbox-imagefx') ||
      lower.includes('imagefx') ||
      /\.(png|jpe?g|webp)(\?|$)/i.test(lower) ||
      ((k.includes('fife') || k.includes('image') || k.includes('thumbnail') || k.includes('serving')) &&
        (lower.includes('storage.googleapis.com') || lower.includes('lh3.googleusercontent.com')))
    ) {
      if (lower.includes('googleusercontent.com/a/')) return null;
      return 'image';
    }
    if (
      (k === 'fifeurl' || k === 'servingbaseuri' || k === 'signedurl' || k === 'downloadurl' || k === 'mediaurl') &&
      (lower.includes('storage.googleapis.com') || lower.includes('googleusercontent.com'))
    ) {
      return lower.includes('video') ? 'video' : 'image';
    }
    return null;
  };

  const scanObj = (obj, parentKey, depth) => {
    if (!obj || depth > 9) return;
    if (typeof obj === 'string') {
      const kind = classifyUrl(parentKey, obj);
      if (kind) emit(kind, obj);
      return;
    }
    if (Array.isArray(obj)) {
      for (let i = 0; i < Math.min(obj.length, 60); i += 1) {
        scanObj(obj[i], parentKey, depth + 1);
      }
      return;
    }
    if (typeof obj === 'object') {
      const keys = Object.keys(obj);
      for (let i = 0; i < Math.min(keys.length, 60); i += 1) {
        const k = keys[i];
        scanObj(obj[k], k, depth + 1);
      }
    }
  };

  const shouldInspectApiUrl = (u) => {
    const s = String(u || '').toLowerCase();
    return s.includes('googleapis.com') || s.includes('labs.google') || s.includes('flow.google');
  };

  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    const wrappedFetch = function (...args) {
      const reqUrl = typeof args[0] === 'string' ? args[0] : args[0]?.url || '';
      const p = origFetch.apply(this, args);
      if (shouldInspectApiUrl(reqUrl)) {
        p.then((res) => {
          try {
            const ct = (res.headers && res.headers.get('content-type')) || '';
            if (ct.includes('json') || ct.includes('text/plain')) {
              res.clone().text().then((txt) => {
                if (!txt || txt.length > 4_000_000) return;
                if (!txt.includes('https://')) return;
                try {
                  const cleaned = txt.replace(/^\)\]\}'\s*/, '');
                  const parsed = JSON.parse(cleaned);
                  scanObj(parsed, '', 0);
                } catch {
                  // regex fallback for non-JSON / streamed frames
                  const matches = txt.match(/https:\/\/storage\.googleapis\.com\/[^"'\\\s<>]+/g) || [];
                  for (const m of matches.slice(0, 20)) {
                    const kind = classifyUrl('url', m);
                    if (kind) emit(kind, m);
                  }
                }
              }).catch(() => {});
            }
          } catch {
            // ignore
          }
        }).catch(() => {});
      }
      return p;
    };
    try {
      const desc = Object.getOwnPropertyDescriptor(window, 'fetch');
      if (!desc || desc.writable || desc.set) {
        window.fetch = wrappedFetch;
      } else if (desc.configurable) {
        Object.defineProperty(window, 'fetch', {
          value: wrappedFetch,
          writable: true,
          configurable: true,
        });
      }
    } catch {
      // ignore getter-only window.fetch descriptors from browser/other extensions
    }
  }

  try {
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
      this.__flowBridgeUrl = String(url || '');
      return origOpen.call(this, method, url, ...rest);
    };
    XMLHttpRequest.prototype.send = function (...args) {
      if (shouldInspectApiUrl(this.__flowBridgeUrl)) {
        this.addEventListener('load', () => {
          try {
            if (typeof this.responseText !== 'string' || !this.responseText.includes('https://')) return;
            const cleaned = this.responseText.replace(/^\)\]\}'\s*/, '');
            const parsed = JSON.parse(cleaned);
            scanObj(parsed, '', 0);
          } catch {
            // ignore
          }
        });
      }
      return origSend.apply(this, args);
    };
  } catch {
    // ignore locked XHR prototypes
  }
}

function recordNetMedia(tabId, entry) {
  if (typeof tabId !== 'number' || tabId < 0) return;
  let arr = tabNetMediaMap.get(tabId);
  if (!arr) {
    arr = [];
    tabNetMediaMap.set(tabId, arr);
  }
  const existingIdx = arr.findIndex((x) => x.url === entry.url);
  if (existingIdx >= 0) {
    arr.splice(existingIdx, 1);
  }
  arr.unshift(entry);
  if (arr.length > 80) arr.length = 80;
}

function getNetMediaForTab(tabId, kind, sinceAt, excludeUrls) {
  const arr = tabNetMediaMap.get(tabId) || [];
  const excluded = new Set(Array.isArray(excludeUrls) ? excludeUrls : []);
  return arr.filter((x) => {
    if (kind && x.kind !== kind) return false;
    if (sinceAt && x.at < sinceAt) return false;
    if (excluded.has(x.url)) return false;
    return true;
  });
}

async function getActiveJobState() {
  try {
    const res = await chrome.storage.local.get(ACTIVE_JOB_KEY);
    const active = res[ACTIVE_JOB_KEY];
    if (!active || !active.job || !active.job.jobId) return null;
    return active;
  } catch {
    return null;
  }
}

async function setActiveJobState(state) {
  await chrome.storage.local.set({ [ACTIVE_JOB_KEY]: state });
}

async function clearActiveJobState() {
  await chrome.storage.local.remove(ACTIVE_JOB_KEY);
}

async function focusTabForSubmit(tabId) {
  try {
    const settings = await getSettings();
    if (settings.silentMode) {
      // Silent Background Mode: never jump tabs or steal window focus
      return false;
    }
    const target = await chrome.tabs.get(tabId).catch(() => null);
    if (!target || !target.id) return false;
    const [activeBefore] = await chrome.tabs.query({ active: true, windowId: target.windowId }).catch(() => []);
    if (activeBefore && activeBefore.id && activeBefore.id !== tabId && !pendingRestoreTab) {
      pendingRestoreTab = { tabId: activeBefore.id, windowId: activeBefore.windowId };
    }
    if (!target.active) {
      await chrome.tabs.update(tabId, { active: true }).catch(() => {});
      await new Promise((r) => setTimeout(r, 380));
    }
    return true;
  } catch {
    return false;
  }
}

async function openOrDetachSilentFlowWindow(minimize = true) {
  const prevWin = await chrome.windows.getLastFocused().catch(() => null);
  const existing = await findFlowTab(false);

  let flowTabId = null;
  let flowWinId = null;
  let action = 'opened';

  if (existing && existing.id) {
    flowTabId = existing.id;
    const winTabs = existing.windowId
      ? await chrome.tabs.query({ windowId: existing.windowId }).catch(() => [])
      : [];

    if (winTabs.length > 1) {
      // Detach existing Google Flow tab into its own dedicated Chrome window (preserves login & open project!)
      const detachedWin = await chrome.windows.create({
        tabId: existing.id,
        focused: false,
        width: 1240,
        height: 820,
      });
      flowWinId = detachedWin?.id || null;
      action = 'detached';
    } else {
      flowWinId = existing.windowId || null;
      action = 'minimized';
    }
  } else {
    const createdWin = await chrome.windows.create({
      url: 'https://labs.google/fx/tools/flow',
      focused: false,
      width: 1240,
      height: 820,
    });
    flowWinId = createdWin?.id || null;
    flowTabId = createdWin?.tabs?.[0]?.id || null;
    action = 'created';
  }

  if (flowTabId) {
    await chrome.tabs.update(flowTabId, { autoDiscardable: false }).catch(() => {});
    const tabInfo = await chrome.tabs.get(flowTabId).catch(() => null);
    const tabUrl = tabInfo?.url || tabInfo?.pendingUrl || 'https://labs.google/fx/tools/flow';
    await chrome.storage.local.set({ [PINNED_TAB_KEY]: { tabId: flowTabId, url: tabUrl } });
    await ensureContentScriptReady(flowTabId);
  }

  if (minimize && flowWinId) {
    await chrome.windows.update(flowWinId, { state: 'minimized' }).catch(() => {});
  }

  if (prevWin && prevWin.id && prevWin.id !== flowWinId) {
    await chrome.windows.update(prevWin.id, { focused: true }).catch(() => {});
  }

  await saveRuntime({
    flowTabReady: Boolean(flowTabId),
    lastStatusText:
      action === 'detached'
        ? 'Đã tách tab Flow sang cửa sổ riêng thu nhỏ — chạy ngầm không nhảy tab.'
        : action === 'minimized'
        ? 'Đã thu nhỏ cửa sổ Google Flow riêng — đang chạy ngầm ổn định.'
        : 'Đã mở cửa sổ Google Flow riêng thu nhỏ — đang chạy ngầm.',
  });

  await sendHeartbeat();
  void pollAndExecuteNextJob();
  return { ok: true, action, tabId: flowTabId, windowId: flowWinId, workerVersion: WORKER_VERSION };
}

async function restorePreviousTabIfNeeded() {
  const prev = pendingRestoreTab;
  pendingRestoreTab = null;
  if (!prev || !prev.tabId) return;
  try {
    const stillExists = await chrome.tabs.get(prev.tabId).catch(() => null);
    if (stillExists && stillExists.id) {
      await chrome.tabs.update(prev.tabId, { active: true }).catch(() => {});
    }
  } catch {
    // ignore
  }
}

function getDefaultsSig() {
  const d = self.DEFAULT_FLOW_BRIDGE_CONFIG || {};
  const u = String(d.appUrl || '').trim().replace(/\/+$/, '');
  const t = String(d.token || '').trim();
  return u && t ? u + '|' + t : '';
}

async function getSettings() {
  const res = await chrome.storage.local.get(STORAGE_KEY);
  const saved = res[STORAGE_KEY] || {};
  const d = self.DEFAULT_FLOW_BRIDGE_CONFIG || {};
  const defUrl = String(d.appUrl || '').trim().replace(/\/+$/, '');
  const defToken = String(d.token || '').trim();
  const defaultsSig = getDefaultsSig();

  // If user installed/updated a fresh package with a new baked-in App URL or Token,
  // auto-adopt the new config.js defaults instead of staying stuck on stale storage.
  if (defaultsSig && saved.appliedDefaultsSig !== defaultsSig) {
    const next = {
      appUrl: defUrl,
      token: defToken,
      autoRun: saved.autoRun !== undefined ? Boolean(saved.autoRun) : true,
      silentMode: saved.silentMode !== undefined ? Boolean(saved.silentMode) : true,
      appliedDefaultsSig: defaultsSig,
    };
    await chrome.storage.local.set({ [STORAGE_KEY]: next }).catch(() => {});
    return next;
  }

  return {
    appUrl: (saved.appUrl || defUrl || '').trim().replace(/\/+$/, ''),
    token: (saved.token || defToken || '').trim(),
    autoRun: saved.autoRun !== undefined ? Boolean(saved.autoRun) : true,
    silentMode: saved.silentMode !== undefined ? Boolean(saved.silentMode) : true,
  };
}

async function bridgeFetch(url, options) {
  const baseOpts = options || {};
  try {
    return await fetch(url, { ...baseOpts, credentials: 'include' });
  } catch (err) {
    // Fallback without credentials if an intermediate proxy rejects credentialed CORS
    try {
      return await fetch(url, { ...baseOpts, credentials: 'omit' });
    } catch {
      throw err;
    }
  }
}

async function saveRuntime(patch) {
  const prev = (await chrome.storage.local.get(STATE_KEY))[STATE_KEY] || {};
  const next = { ...prev, ...patch, workerVersion: WORKER_VERSION, updatedAt: Date.now() };
  await chrome.storage.local.set({ [STATE_KEY]: next });
  return next;
}

function scoreGoogleFlowUrl(rawUrl, rawTitle) {
  if (!rawUrl || typeof rawUrl !== 'string') return 0;
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return 0;
    const host = (u.hostname || '').toLowerCase();
    const path = (u.pathname || '').toLowerCase();
    const title = String(rawTitle || '').toLowerCase();

    if (
      host === 'flow.google' ||
      host.endsWith('.flow.google') ||
      host === 'flow.google.com' ||
      host.endsWith('.flow.google.com') ||
      host === 'video.labs.google'
    ) {
      return path.includes('/project') ? 130 : 110;
    }

    if (
      host === 'labs.google' ||
      host.endsWith('.labs.google') ||
      host === 'labs.google.com' ||
      host.endsWith('.labs.google.com')
    ) {
      if (path.includes('/flow') && path.includes('/project')) return 130;
      if (path.includes('/project')) return 120;
      if (path.includes('/flow') || path.includes('/video-fx') || path.includes('/image-fx')) return 100;
      if (path.includes('/fx')) return 80;
      return 45;
    }

    if (host.endsWith('.withgoogle.com') && (path.includes('/flow') || path.includes('/fx') || title.includes('flow'))) {
      return 70;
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
    if (scoreGoogleFlowUrl(url, tab.title) <= 0) {
      await chrome.storage.local.remove(PINNED_TAB_KEY);
      return null;
    }
    return tab;
  } catch {
    return null;
  }
}

async function injectMainWorldSniffer(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: flowMainWorldSniffer,
    });
  } catch {
    // ignore if page is not ready yet
  }
}

async function ensureContentScriptReady(tabId) {
  void injectMainWorldSniffer(tabId);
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

async function inspectTab(tabId) {
  try {
    const res = await chrome.tabs.sendMessage(tabId, { type: 'FLOW_INSPECT' });
    if (res && res.ok) return res;
  } catch {
    const ok = await ensureContentScriptReady(tabId);
    if (!ok) return null;
    try {
      const res = await chrome.tabs.sendMessage(tabId, { type: 'FLOW_INSPECT' });
      if (res && res.ok) return res;
    } catch {
      return null;
    }
  }
  return null;
}

async function findCandidateFlowTabs() {
  const seen = new Set();
  const list = [];

  const pinned = await getPinnedTab();
  if (pinned && pinned.id) {
    seen.add(pinned.id);
    list.push({ tab: pinned, score: 200, pinned: true, active: Boolean(pinned.active) });
  }

  const allTabs = await chrome.tabs.query({}).catch(() => []);
  for (const t of allTabs) {
    if (!t || !t.id || seen.has(t.id)) continue;
    const url = t.url || t.pendingUrl || '';
    const score = scoreGoogleFlowUrl(url, t.title);
    if (score > 0) {
      seen.add(t.id);
      list.push({ tab: t, score, pinned: false, active: Boolean(t.active) });
    }
  }

  list.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.active !== b.active) return a.active ? -1 : 1;
    return (b.tab.id || 0) - (a.tab.id || 0);
  });
  return list;
}

async function findFlowTab(preferPromptReady) {
  const candidates = await findCandidateFlowTabs();
  if (candidates.length === 0) return null;
  if (!preferPromptReady || candidates.length === 1) {
    return candidates[0].tab;
  }

  for (const item of candidates) {
    const info = await inspectTab(item.tab.id);
    if (info && info.hasPromptInput) {
      return item.tab;
    }
  }
  return candidates[0].tab;
}

async function reportJobFailure(job, reason) {
  if (!job || !job.sessionId || !job.taskCode) return;
  const cfg = await getSettings();
  if (!cfg.appUrl || !cfg.token) return;
  try {
    await bridgeFetch(cfg.appUrl + '/api/flow-bridge/fail', {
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

async function claimJobFromApp(workerId, options) {
  const cfg = await getSettings();
  if (!cfg.appUrl || !cfg.token) return null;
  const res = await bridgeFetch(cfg.appUrl + '/api/flow-bridge/claim', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Flow-Bridge-Token': cfg.token,
    },
    body: JSON.stringify({
      workerId: workerId || 'chrome-ext',
      preferKind: options?.preferKind,
      allowRecoverError: options?.allowRecoverError === true,
    }),
  });
  if (!res.ok) return null;
  const data = await res.json().catch(() => ({}));
  return data?.job || null;
}

async function checkActiveJobHealth() {
  const active = await getActiveJobState();
  if (!active) return null;

  const now = Date.now();
  const maxTotalMs = active.job.kind === 'image' ? 240_000 : 450_000;
  const staleProgressMs = 110_000;

  const tab = active.tabId ? await chrome.tabs.get(active.tabId).catch(() => null) : null;
  if (!tab || !tab.id) {
    await clearActiveJobState();
    await reportJobFailure(active.job, 'Tab Google Flow đã bị đóng khi đang chờ render.');
    await saveRuntime({ activeJob: null, lastStatusText: 'Tab Flow đã đóng — đã giải phóng tác vụ ' + active.job.taskCode });
    return null;
  }

  const sinceProgress = now - (active.lastProgressAt || active.startedAt || now);
  const totalElapsed = now - (active.startedAt || now);
  if (sinceProgress > staleProgressMs || totalElapsed > maxTotalMs) {
    await clearActiveJobState();
    const reason =
      totalElapsed > maxTotalMs
        ? 'Quá thời gian chờ Google Flow render (' + Math.round(totalElapsed / 1000) + 's).'
        : 'Tab Google Flow mất tín hiệu cập nhật quá ' + Math.round(sinceProgress / 1000) + 's (có thể trang đã tải lại).';
    await reportJobFailure(active.job, reason);
    await saveRuntime({ activeJob: null, lastStatusText: 'Đã tự mở khóa tác vụ kẹt ' + active.job.taskCode + ': ' + reason });
    return null;
  }

  return active;
}

async function probeHeartbeatCandidate(appUrl, token, payload) {
  const cleanUrl = String(appUrl || '').trim().replace(/\/+$/, '');
  const cleanToken = String(token || '').trim();
  if (!cleanUrl || !cleanToken) {
    return { ok: false, status: 0, error: 'Thiếu App URL hoặc Bridge Token.' };
  }
  try {
    const res = await bridgeFetch(cleanUrl + '/api/flow-bridge/heartbeat', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Flow-Bridge-Token': cleanToken,
      },
      body: JSON.stringify(payload),
    });
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (res.status === 401) {
      return {
        ok: false,
        status: 401,
        error: 'HTTP 401 — Sai Bridge Token. Hãy copy Token mới từ App hoặc tải lại gói Extension.',
      };
    }
    if (res.status === 403 || res.redirected || ct.includes('text/html')) {
      return {
        ok: false,
        status: res.status || 403,
        error:
          'App đang yêu cầu xác thực phiên đăng nhập (Cloud Run / Proxy). Hãy mở tab App trên trình duyệt Chrome này rồi bấm "Lưu & Kết nối".',
      };
    }
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        error: 'HTTP ' + res.status + ' khi gọi ' + cleanUrl + ' (Kiểm tra App URL hoặc trạng thái server).',
      };
    }
    const data = await res.json().catch(() => null);
    if (!data || data.ok !== true) {
      return {
        ok: false,
        status: res.status,
        error: 'Phản hồi từ ' + cleanUrl + ' không đúng định dạng Flow Bridge.',
      };
    }
    return { ok: true, status: res.status, data, appUrl: cleanUrl, token: cleanToken };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error:
        'Không kết nối được ' +
        cleanUrl +
        ' (' +
        String(err?.message || 'Failed to fetch') +
        '). Kiểm tra App đang chạy & đúng cổng.',
    };
  }
}

async function sendHeartbeat() {
  const cfg = await getSettings();
  const active = await checkActiveJobHealth();
  const tab = await findFlowTab(false);
  const detectedUrl = tab ? (tab.url || tab.pendingUrl || '') : '';
  const tabReady = Boolean(tab && tab.id);
  const payload = {
    extensionVersion: WORKER_VERSION,
    activeTabUrl: detectedUrl,
    flowTabReady: tabReady,
    busyJobId: active?.job?.jobId || '',
  };

  // Build ordered candidates: current saved config -> localhost<->127.0.0.1 swap -> baked-in config.js defaults
  const candidates = [];
  const pushCand = (u, t) => {
    const cu = String(u || '').trim().replace(/\/+$/, '');
    const ct = String(t || '').trim();
    if (!cu || !ct) return;
    if (!candidates.some((c) => c.appUrl === cu && c.token === ct)) {
      candidates.push({ appUrl: cu, token: ct });
    }
  };
  pushCand(cfg.appUrl, cfg.token);
  if (/^http:\/\/127\.0\.0\.1(:\d+)?$/i.test(cfg.appUrl)) {
    pushCand(cfg.appUrl.replace('127.0.0.1', 'localhost'), cfg.token);
  } else if (/^http:\/\/localhost(:\d+)?$/i.test(cfg.appUrl)) {
    pushCand(cfg.appUrl.replace('localhost', '127.0.0.1'), cfg.token);
  }
  const d = self.DEFAULT_FLOW_BRIDGE_CONFIG || {};
  pushCand(d.appUrl, d.token);

  let finalAttempt = { ok: false, error: 'Thiếu App URL hoặc Bridge Token.' };
  for (let i = 0; i < candidates.length; i += 1) {
    const cand = candidates[i];
    const attempt = await probeHeartbeatCandidate(cand.appUrl, cand.token, payload);
    if (i === 0) finalAttempt = attempt;
    if (attempt.ok) {
      finalAttempt = attempt;
      // Auto-heal chrome.storage.local if fallback candidate succeeded!
      if (cand.appUrl !== cfg.appUrl || cand.token !== cfg.token) {
        const prevSaved = (await chrome.storage.local.get(STORAGE_KEY))[STORAGE_KEY] || {};
        await chrome.storage.local
          .set({
            [STORAGE_KEY]: {
              ...prevSaved,
              appUrl: cand.appUrl,
              token: cand.token,
              autoRun: cfg.autoRun,
              silentMode: cfg.silentMode,
              appliedDefaultsSig: getDefaultsSig(),
            },
          })
          .catch(() => {});
      }
      break;
    }
  }

  const ok = Boolean(finalAttempt.ok);
  const data = finalAttempt.data || {};
  await saveRuntime({
    connected: ok,
    flowTabReady: tabReady,
    flowTabUrl: detectedUrl,
    pendingJobsCount: data.pendingJobsCount ?? 0,
    activeJob: active
      ? {
          jobId: active.job.jobId,
          sessionId: active.job.sessionId,
          taskCode: active.job.taskCode,
          kind: active.job.kind,
          sceneIndex: active.job.sceneIndex,
          phase: active.phase || 'Đang chạy trên Flow',
          startedAt: active.startedAt,
        }
      : null,
    lastHeartbeatAt: ok ? Date.now() : null,
    lastError: ok ? '' : finalAttempt.error || 'Không kết nối được App.',
  });
  return ok;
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

async function downloadMediaBlob(mediaUrl, fallbackMime) {
  const attempts = [
    { credentials: 'include' },
    { credentials: 'omit' },
  ];
  let lastErr = 'Không tải được media từ Google Flow';
  for (const opts of attempts) {
    try {
      const res = await fetch(mediaUrl, { method: 'GET', credentials: opts.credentials });
      if (!res.ok) {
        lastErr = 'HTTP ' + res.status + ' khi tải media từ Google Flow';
        continue;
      }
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (ct.includes('text/html') || ct.includes('application/json')) {
        lastErr = 'URL media trả về ' + ct + ' thay vì ảnh/video';
        continue;
      }
      const blob = await res.blob();
      if (!blob || blob.size < 2048) {
        lastErr = 'Tệp media tải về quá nhỏ (' + (blob?.size || 0) + ' bytes)';
        continue;
      }
      const mimeType = (blob.type && !blob.type.includes('octet-stream') ? blob.type : '') || ct.split(';')[0] || fallbackMime;
      return { blob, mimeType };
    } catch (e) {
      lastErr = String(e?.message || e);
    }
  }
  throw new Error(lastErr);
}

async function uploadResultToApp(job, blob, fileName, mimeType) {
  const cfg = await getSettings();
  const resolvedMime = mimeType || blob.type || (job.kind === 'image' ? 'image/png' : 'video/mp4');
  const resolvedName = fileName || (job.kind === 'image' ? job.taskCode + '.png' : job.taskCode + '.mp4');
  const arrayBuffer = await blob.arrayBuffer();

  // Single-request upload for <= 6MB files
  if (arrayBuffer.byteLength <= 6 * 1024 * 1024) {
    const res = await bridgeFetch(cfg.appUrl + '/api/flow-bridge/complete', {
      method: 'POST',
      headers: {
        'Content-Type': resolvedMime,
        'X-Flow-Bridge-Token': cfg.token,
        'X-Session-Id': encodeURIComponent(job.sessionId),
        'X-Task-Code': encodeURIComponent(job.taskCode),
        'X-File-Name': encodeURIComponent(resolvedName),
        'X-Mime-Type': resolvedMime,
      },
      body: arrayBuffer,
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error('App từ chối nhận kết quả (HTTP ' + res.status + '): ' + txt.slice(0, 160));
    }
    return await res.json().catch(() => ({ ok: true }));
  }

  // Chunked 4MB upload for large HD MP4 videos (prevents Cloud Run 32MB 413 errors!)
  const uploadId = 'up_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
  const totalChunks = Math.ceil(arrayBuffer.byteLength / CHUNK_SIZE_BYTES);
  let lastJson = { ok: true };
  for (let i = 0; i < totalChunks; i += 1) {
    const start = i * CHUNK_SIZE_BYTES;
    const end = Math.min(arrayBuffer.byteLength, start + CHUNK_SIZE_BYTES);
    const slice = arrayBuffer.slice(start, end);
    await saveRuntime({
      lastStatusText:
        'Đang gửi ' +
        (job.kind === 'image' ? 'Ảnh' : 'Video') +
        ' [' +
        job.taskCode +
        '] về App (' +
        (i + 1) +
        '/' +
        totalChunks +
        ' phần)...',
    });
    const res = await bridgeFetch(cfg.appUrl + '/api/flow-bridge/complete', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Flow-Bridge-Token': cfg.token,
        'X-Session-Id': encodeURIComponent(job.sessionId),
        'X-Task-Code': encodeURIComponent(job.taskCode),
        'X-File-Name': encodeURIComponent(resolvedName),
        'X-Mime-Type': resolvedMime,
        'X-Upload-Id': uploadId,
        'X-Chunk-Index': String(i),
        'X-Chunk-Total': String(totalChunks),
      },
      body: slice,
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error('Lỗi gửi phần ' + (i + 1) + '/' + totalChunks + ' về App (HTTP ' + res.status + '): ' + txt.slice(0, 160));
    }
    lastJson = await res.json().catch(() => ({ ok: true }));
  }
  return lastJson;
}

async function uploadViaServerUrlFallback(job, mediaUrl, fileName, mimeType) {
  const cfg = await getSettings();
  const res = await bridgeFetch(cfg.appUrl + '/api/flow-bridge/complete-url', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Flow-Bridge-Token': cfg.token,
    },
    body: JSON.stringify({
      sessionId: job.sessionId,
      taskCode: job.taskCode,
      mediaUrl,
      fileName,
      mimeType,
    }),
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error('Server không tải trực tiếp được media (HTTP ' + res.status + '): ' + txt.slice(0, 160));
  }
  return await res.json().catch(() => ({ ok: true }));
}

async function finalizeJobResult(job, result, isManual) {
  if (!job || !job.jobId) {
    return { ok: false, error: 'Không xác định được tác vụ Flow đang chạy.' };
  }
  if (finalizingJobIds.has(job.jobId)) {
    return { ok: true, duplicate: true };
  }
  finalizingJobIds.add(job.jobId);

  try {
    let mimeType = result?.mimeType || (job.kind === 'image' ? 'image/png' : 'video/mp4');
    const suffix = isManual ? '_manual' : '_flow';
    let uploaded = false;

    if (result?.dataUrl) {
      const blob = dataUrlToBlob(result.dataUrl, mimeType);
      mimeType = blob.type || mimeType;
      const ext = mimeType.includes('webm')
        ? '.webm'
        : mimeType.includes('jpeg') || mimeType.includes('jpg')
        ? '.jpg'
        : mimeType.includes('webp')
        ? '.webp'
        : job.kind === 'image'
        ? '.png'
        : '.mp4';
      await uploadResultToApp(job, blob, job.taskCode + suffix + ext, mimeType);
      uploaded = true;
    } else if (result?.mediaUrl) {
      await saveRuntime({
        lastStatusText:
          'Đang tải ' + (job.kind === 'image' ? 'Ảnh' : 'Video MP4') + ' [' + job.taskCode + '] từ Google Flow về App...',
      });
      try {
        const dl = await downloadMediaBlob(result.mediaUrl, mimeType);
        mimeType = dl.mimeType || mimeType;
        const ext = mimeType.includes('webm')
          ? '.webm'
          : mimeType.includes('jpeg') || mimeType.includes('jpg')
          ? '.jpg'
          : mimeType.includes('webp')
          ? '.webp'
          : job.kind === 'image'
          ? '.png'
          : '.mp4';
        await uploadResultToApp(job, dl.blob, job.taskCode + suffix + ext, mimeType);
        uploaded = true;
      } catch (browserDlErr) {
        if (String(result.mediaUrl).startsWith('https://')) {
          const ext = job.kind === 'image' ? '.png' : '.mp4';
          await uploadViaServerUrlFallback(job, result.mediaUrl, job.taskCode + suffix + ext, mimeType);
          uploaded = true;
        } else {
          throw browserDlErr;
        }
      }
    }

    if (!uploaded) {
      throw new Error('Không có dữ liệu ảnh/video trả về từ tab Google Flow.');
    }

    await clearActiveJobState();
    await restorePreviousTabIfNeeded();
    await saveRuntime({
      activeJob: null,
      lastStatusText:
        'Đã gửi ' +
        (job.kind === 'image' ? 'Ảnh' : 'Video') +
        ' [' +
        job.taskCode +
        '] về App! Đang tự động chuyển sang bước kế tiếp...',
    });
    await sendHeartbeat();

    setTimeout(() => {
      void pollAndExecuteNextJob();
    }, 1200);

    return { ok: true };
  } catch (err) {
    const errMsg = String(err?.message || err || 'Lỗi tải/gửi kết quả về App');
    await clearActiveJobState();
    await restorePreviousTabIfNeeded();
    await reportJobFailure(job, errMsg);
    await saveRuntime({
      activeJob: null,
      lastStatusText: 'Lỗi gửi [' + job.taskCode + '] về App: ' + errMsg,
    });
    await sendHeartbeat();
    return { ok: false, error: errMsg };
  } finally {
    setTimeout(() => finalizingJobIds.delete(job.jobId), 30_000);
  }
}

async function dispatchJobStartToTab(tabId, job) {
  await ensureContentScriptReady(tabId);
  try {
    const ack = await chrome.tabs.sendMessage(tabId, { type: 'FLOW_START_JOB', job });
    if (ack && ack.ok) return ack;
    throw new Error(ack?.error || 'Content script không xác nhận nhận tác vụ');
  } catch (err) {
    const msg = String(err?.message || err || '');
    await new Promise((r) => setTimeout(r, msg.includes('port closed') ? 2800 : 1200));
    await ensureContentScriptReady(tabId);
    const ack2 = await chrome.tabs.sendMessage(tabId, { type: 'FLOW_START_JOB', job });
    if (ack2 && ack2.ok) return ack2;
    throw new Error(ack2?.error || msg || 'Không gửi được tác vụ sang tab Google Flow');
  }
}

async function pollAndExecuteNextJob() {
  if (isClaimingLock) return;
  const cfg = await getSettings();
  if (!cfg.autoRun || !cfg.appUrl || !cfg.token) return;

  const existingActive = await checkActiveJobHealth();
  if (existingActive) return;

  const tab = await findFlowTab(true);
  if (!tab || !tab.id) {
    await saveRuntime({ flowTabReady: false, flowTabUrl: '' });
    return;
  }

  isClaimingLock = true;
  let claimedJob = null;
  try {
    claimedJob = await claimJobFromApp('chrome-ext-' + tab.id, {});
    if (!claimedJob) return;

    const now = Date.now();
    const baselineNetUrls = (tabNetMediaMap.get(tab.id) || []).map((x) => x.url).slice(0, 60);

    await setActiveJobState({
      job: claimedJob,
      tabId: tab.id,
      startedAt: now,
      lastProgressAt: now,
      baselineNetUrls,
      phase: 'Đang gửi lệnh sang Google Flow',
    });

    await saveRuntime({
      flowTabReady: true,
      flowTabUrl: tab.url || tab.pendingUrl || '',
      activeJob: {
        jobId: claimedJob.jobId,
        sessionId: claimedJob.sessionId,
        taskCode: claimedJob.taskCode,
        kind: claimedJob.kind,
        sceneIndex: claimedJob.sceneIndex,
        phase: 'Đang gửi lệnh sang Google Flow',
        startedAt: now,
      },
      lastStatusText: 'Đang gửi lệnh ' + claimedJob.taskCode + ' (' + (claimedJob.kind === 'image' ? 'Ảnh' : 'Video') + ') sang Google Flow...',
    });

    // Keep the background/minimized Flow tab awake so Chrome never discards it mid-render
    await chrome.tabs.update(tab.id, { autoDiscardable: false }).catch(() => {});

    if (tab.discarded) {
      await chrome.tabs.reload(tab.id).catch(() => {});
      await new Promise((r) => setTimeout(r, 2500));
    }

    if (!cfg.silentMode) {
      await focusTabForSubmit(tab.id);
    }
    await dispatchJobStartToTab(tab.id, claimedJob);
    void sendHeartbeat();
  } catch (err) {
    const errMsg = String(err?.message || err || 'Lỗi gửi lệnh sang Google Flow');
    if (claimedJob) {
      await clearActiveJobState();
      await reportJobFailure(claimedJob, errMsg);
    }
    await restorePreviousTabIfNeeded();
    await saveRuntime({
      activeJob: null,
      lastStatusText: 'Lỗi khởi chạy tác vụ: ' + errMsg,
    });
    void sendHeartbeat();
  } finally {
    isClaimingLock = false;
  }
}

// ============================================================
// LAYER 1: CHROME NETWORK INTERCEPTOR (CATCHES REAL MP4 STREAMS!)
// ============================================================
if (chrome.webRequest && chrome.webRequest.onHeadersReceived) {
  chrome.webRequest.onHeadersReceived.addListener(
    (details) => {
      try {
        if (!details || details.tabId < 0 || !details.url || !details.url.startsWith('https://')) return;
        if (details.statusCode && details.statusCode >= 400) return;

        const headers = details.responseHeaders || [];
        let contentType = '';
        let contentLength = 0;
        for (const h of headers) {
          const n = String(h.name || '').toLowerCase();
          if (n === 'content-type') contentType = String(h.value || '').toLowerCase();
          else if (n === 'content-length') contentLength = Number.parseInt(String(h.value || '0'), 10) || 0;
        }

        const url = details.url;
        const lower = url.toLowerCase();
        if (contentType.includes('text/html') || contentType.includes('application/json') || contentType.includes('javascript')) return;
        if (lower.includes('mime=audio')) return;

        let detectedKind = null;
        let resolvedMime = contentType.split(';')[0] || '';

        if (
          contentType.startsWith('video/') ||
          /\.(mp4|webm|mov)(\?|$)/i.test(lower) ||
          lower.includes('ai-sandbox-videofx') ||
          lower.includes('videofx') ||
          lower.includes('googlevideo.com/videoplayback')
        ) {
          if (contentLength > 0 && contentLength < 35_000) return;
          detectedKind = 'video';
          if (!resolvedMime || !resolvedMime.startsWith('video/')) resolvedMime = 'video/mp4';
        } else if (
          contentType.startsWith('image/') &&
          !contentType.includes('svg') &&
          !contentType.includes('icon') &&
          !lower.includes('googleusercontent.com/a/') &&
          !lower.includes('favicon') &&
          (contentLength === 0 || contentLength >= 45_000) &&
          (lower.includes('storage.googleapis.com') || lower.includes('googleusercontent.com') || lower.includes('imagefx'))
        ) {
          detectedKind = 'image';
        }

        if (!detectedKind) return;

        // Strip range query parameter if present so full MP4 is downloaded
        let cleanUrl = url;
        try {
          const parsed = new URL(url);
          if (parsed.searchParams.has('range')) {
            parsed.searchParams.delete('range');
            cleanUrl = parsed.toString();
          }
        } catch {
          // keep original
        }

        const entry = { url: cleanUrl, kind: detectedKind, mimeType: resolvedMime, at: Date.now() };
        recordNetMedia(details.tabId, entry);

        // If this tab has an active Flow job of matching kind, notify content.js & auto-finalize!
        void getActiveJobState().then((active) => {
          if (!active || !active.job || active.tabId !== details.tabId) return;
          if (active.job.kind !== detectedKind) return;
          if (Date.now() - (active.startedAt || 0) < 3500) return;
          const baseline = new Set(active.baselineNetUrls || []);
          if (baseline.has(cleanUrl) || baseline.has(url)) return;

          // Notify content.js immediately
          chrome.tabs.sendMessage(details.tabId, {
            type: 'FLOW_NET_MEDIA_FOUND',
            jobId: active.job.jobId,
            media: entry,
          }).catch(() => {});

          // Direct background auto-finalize safeguard for videos (in case DOM uses MSE/lazy player!)
          if (detectedKind === 'video' && !finalizingJobIds.has(active.job.jobId)) {
            const jobSnapshot = active.job;
            setTimeout(() => {
              void getActiveJobState().then((stillActive) => {
                if (stillActive && stillActive.job && stillActive.job.jobId === jobSnapshot.jobId) {
                  void finalizeJobResult(jobSnapshot, { mediaUrl: cleanUrl, mimeType: resolvedMime }, false);
                }
              });
            }, 2200);
          }
        });
      } catch {
        // ignore observer errors
      }
    },
    { urls: ['https://*/*'] },
    ['responseHeaders']
  );
}

// ============================================================
// LAYER 4: AUTOMATIC DOWNLOAD INTERCEPTOR (1-CLICK FLOW DOWNLOAD -> APP)
// ============================================================
if (chrome.downloads && chrome.downloads.onCreated) {
  chrome.downloads.onCreated.addListener((item) => {
    try {
      if (!item || !item.id || handledDownloadIds.has(item.id)) return;
      const dlUrl = item.finalUrl || item.url || '';
      if (!dlUrl.startsWith('https://')) return;
      const lower = dlUrl.toLowerCase();
      const fname = String(item.filename || '').toLowerCase();
      const mime = String(item.mime || '').toLowerCase();
      const isGoogleOrigin =
        lower.includes('storage.googleapis.com') ||
        lower.includes('googleusercontent.com') ||
        lower.includes('googlevideo.com') ||
        lower.includes('labs.google') ||
        lower.includes('flow.google');
      if (!isGoogleOrigin) return;

      const isVideo =
        mime.startsWith('video/') ||
        /\.(mp4|webm|mov)(\?|$)/i.test(lower) ||
        /\.(mp4|webm|mov)$/i.test(fname) ||
        lower.includes('videofx');
      const isImage =
        mime.startsWith('image/') ||
        /\.(png|jpe?g|webp)(\?|$)/i.test(lower) ||
        /\.(png|jpe?g|webp)$/i.test(fname) ||
        lower.includes('imagefx');
      if (!isVideo && !isImage) return;

      handledDownloadIds.add(item.id);
      const dlKind = isVideo ? 'video' : 'image';
      void (async () => {
        const active = await getActiveJobState();
        let targetJob = active && active.job && active.job.kind === dlKind ? active.job : null;
        if (!targetJob) {
          targetJob = await claimJobFromApp('chrome-ext-dl', { preferKind: dlKind, allowRecoverError: true });
        }
        if (!targetJob) return;
        await finalizeJobResult(
          targetJob,
          { mediaUrl: dlUrl, mimeType: mime || (dlKind === 'video' ? 'video/mp4' : 'image/png') },
          true
        );
      })();
    } catch {
      // ignore
    }
  });
}

function setupAlarms() {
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

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  const candidateUrl = changeInfo.url || tab?.url || tab?.pendingUrl || '';
  if (scoreGoogleFlowUrl(candidateUrl, tab?.title) > 0 && (changeInfo.status === 'complete' || changeInfo.url)) {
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
  tabNetMediaMap.delete(tabId);
  const saved = (await chrome.storage.local.get(PINNED_TAB_KEY))[PINNED_TAB_KEY];
  if (saved && saved.tabId === tabId) {
    await chrome.storage.local.remove(PINNED_TAB_KEY);
  }
  const active = await getActiveJobState();
  if (active && active.tabId === tabId) {
    await clearActiveJobState();
    await reportJobFailure(active.job, 'Tab Google Flow đã bị đóng trong khi chạy.');
    await saveRuntime({ activeJob: null, lastStatusText: 'Tab Flow đã đóng — đã hủy tác vụ ' + active.job.taskCode });
  }
  void sendHeartbeat();
});

setInterval(() => {
  void sendHeartbeat().then((ok) => {
    if (ok) void pollAndExecuteNextJob();
  });
}, 5000);

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'FLOW_TAB_READY') {
    if (sender?.tab?.id) void injectMainWorldSniffer(sender.tab.id);
    void sendHeartbeat().then(async (ok) => {
      const active = await getActiveJobState();
      if (ok && !active) void pollAndExecuteNextJob();
      sendResponse({ ok: true, workerVersion: WORKER_VERSION, activeJob: active?.job || null });
    });
    return true;
  }

  if (msg?.type === 'FLOW_GET_ACTIVE_JOB') {
    void getActiveJobState().then((active) => {
      sendResponse({ ok: true, active });
    });
    return true;
  }

  if (msg?.type === 'FLOW_GET_NET_CAPTURED_MEDIA') {
    const tabId = sender?.tab?.id;
    const items = typeof tabId === 'number'
      ? getNetMediaForTab(tabId, msg.kind, msg.sinceAt || 0, msg.excludeUrls || [])
      : [];
    sendResponse({ ok: true, items });
    return true;
  }

  if (msg?.type === 'FLOW_FOCUS_FOR_SUBMIT') {
    const tabId = sender?.tab?.id;
    void (tabId ? focusTabForSubmit(tabId) : Promise.resolve(false)).then((ok) => {
      sendResponse({ ok });
    });
    return true;
  }

  if (msg?.type === 'FLOW_SUBMIT_CONFIRMED') {
    setTimeout(() => void restorePreviousTabIfNeeded(), 900);
    sendResponse({ ok: true });
    return true;
  }

  if (msg?.type === 'FLOW_JOB_PROGRESS') {
    (async () => {
      const active = await getActiveJobState();
      if (active && active.job && (!msg.jobId || active.job.jobId === msg.jobId)) {
        active.lastProgressAt = Date.now();
        if (msg.phase) active.phase = String(msg.phase).slice(0, 120);
        await setActiveJobState(active);
        await saveRuntime({
          lastStatusText:
            '[' + active.job.taskCode + '] ' + (active.phase || 'Đang chờ Flow render') + (msg.elapsedSec ? ' (' + msg.elapsedSec + 's)' : ''),
        });
        void sendHeartbeat();
      }
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg?.type === 'FLOW_JOB_RESULT') {
    (async () => {
      const active = await getActiveJobState();
      const targetJob = msg.job || active?.job;
      const outcome = await finalizeJobResult(targetJob, msg.result, false);
      sendResponse(outcome);
    })();
    return true;
  }

  if (msg?.type === 'FLOW_JOB_FAILED') {
    (async () => {
      const active = await getActiveJobState();
      const targetJob = msg.job || active?.job;
      await clearActiveJobState();
      await restorePreviousTabIfNeeded();
      if (targetJob) {
        await reportJobFailure(targetJob, msg.error || 'Tác vụ trên Google Flow thất bại.');
      }
      await saveRuntime({
        activeJob: null,
        lastStatusText: 'Lỗi ' + (targetJob?.taskCode || '') + ': ' + String(msg.error || 'Không rõ lỗi'),
      });
      await sendHeartbeat();
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg?.type === 'MANUAL_CAPTURE_SUBMIT') {
    (async () => {
      try {
        const active = await getActiveJobState();
        let targetJob = msg.job || active?.job;
        if (!targetJob) {
          targetJob = await claimJobFromApp('chrome-ext-manual', {
            preferKind: msg.kind === 'image' ? 'image' : 'video',
            allowRecoverError: true,
          });
        }
        if (!targetJob) {
          sendResponse({ ok: false, error: 'Hiện không có tác vụ Flow nào đang chờ nhận trên App.' });
          return;
        }
        const outcome = await finalizeJobResult(
          targetJob,
          { dataUrl: msg.dataUrl, mediaUrl: msg.mediaUrl, mimeType: msg.mimeType },
          true
        );
        sendResponse({ ...outcome, taskCode: targetJob.taskCode });
      } catch (e) {
        sendResponse({ ok: false, error: String(e?.message || e) });
      }
    })();
    return true;
  }

  if (msg?.type === 'POPUP_RESET_STUCK_JOB') {
    (async () => {
      const active = await getActiveJobState();
      await clearActiveJobState();
      await restorePreviousTabIfNeeded();
      isClaimingLock = false;
      if (active?.job) {
        await reportJobFailure(active.job, 'Người dùng đã bấm Reset tác vụ kẹt trên tiện ích.');
      }
      await saveRuntime({
        activeJob: null,
        lastStatusText: 'Đã reset trạng thái kẹt — đang quét lại tác vụ chờ...',
      });
      const ok = await sendHeartbeat();
      if (ok) setTimeout(() => void pollAndExecuteNextJob(), 600);
      sendResponse({ ok: true, workerVersion: WORKER_VERSION });
    })();
    return true;
  }

  if (msg?.type === 'POPUP_PING') {
    void sendHeartbeat().then(async (ok) => {
      const runtime = (await chrome.storage.local.get(STATE_KEY))[STATE_KEY] || {};
      const pinned = await getPinnedTab();
      const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
      sendResponse({
        ok,
        workerVersion: WORKER_VERSION,
        runtime,
        pinnedTabId: pinned?.id || null,
        currentTabUrl: activeTab?.url || activeTab?.pendingUrl || '',
        currentTabId: activeTab?.id || null,
      });
    });
    return true;
  }

  if (msg?.type === 'POPUP_POLL_NOW') {
    void sendHeartbeat()
      .then((ok) => (ok ? pollAndExecuteNextJob() : undefined))
      .then(() => sendResponse({ ok: true, workerVersion: WORKER_VERSION }));
    return true;
  }

  if (msg?.type === 'POPUP_OPEN_OR_FOCUS_FLOW') {
    (async () => {
      const existing = await findFlowTab(false);
      if (existing && existing.id) {
        await chrome.tabs.update(existing.id, { active: true, autoDiscardable: false }).catch(() => {});
        if (existing.windowId) {
          await chrome.windows.update(existing.windowId, { focused: true, state: 'normal' }).catch(() => {});
        }
        await ensureContentScriptReady(existing.id);
        await sendHeartbeat();
        void pollAndExecuteNextJob();
        sendResponse({ ok: true, focused: true, tabId: existing.id, workerVersion: WORKER_VERSION });
      } else {
        const created = await chrome.tabs.create({ url: 'https://labs.google/fx/tools/flow', active: true });
        if (created?.id) await chrome.tabs.update(created.id, { autoDiscardable: false }).catch(() => {});
        sendResponse({ ok: true, created: true, tabId: created?.id || null, workerVersion: WORKER_VERSION });
      }
    })();
    return true;
  }

  if (msg?.type === 'POPUP_OPEN_SILENT_FLOW_WINDOW' || msg?.type === 'FLOW_MINIMIZE_TO_SILENT_WINDOW') {
    void openOrDetachSilentFlowWindow(msg.minimize !== false)
      .then((res) => sendResponse(res))
      .catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
    return true;
  }

  if (msg?.type === 'POPUP_PIN_ACTIVE_TAB') {
    (async () => {
      try {
        const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        const tabUrl = activeTab?.url || activeTab?.pendingUrl || '';
        if (!activeTab || !activeTab.id || scoreGoogleFlowUrl(tabUrl, activeTab.title) <= 0) {
          sendResponse({
            ok: false,
            error:
              'Tab hiện tại (' +
              (tabUrl || 'không xác định') +
              ') KHÔNG phải trang Google Flow! Hãy chuyển sang tab labs.google/fx/tools/flow trước rồi bấm lại.',
          });
          return;
        }
        await chrome.storage.local.set({ [PINNED_TAB_KEY]: { tabId: activeTab.id, url: tabUrl } });
        await ensureContentScriptReady(activeTab.id);
        await sendHeartbeat();
        void pollAndExecuteNextJob();
        sendResponse({ ok: true, tabId: activeTab.id, url: tabUrl, workerVersion: WORKER_VERSION });
      } catch (e) {
        sendResponse({ ok: false, error: String(e?.message || e) });
      }
    })();
    return true;
  }
});
