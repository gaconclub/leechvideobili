import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import type { CoordinationCenterState, CoordinationSession, CoordinationTaskRow } from '../src/types/coordinationCenter';

const DATA_DIR = path.join(process.cwd(), 'data');
const BRIDGE_CONFIG_FILE = path.join(DATA_DIR, 'flow_bridge_config.json');
const EXTENSION_EXPORT_DIR = path.join(process.cwd(), 'flow-bridge-extension');

export interface FlowBridgeConfig {
  token: string;
  createdAt: number;
  updatedAt: number;
}

export interface FlowBridgeLogEntry {
  id: string;
  at: number;
  level: 'info' | 'success' | 'error';
  message: string;
  taskCode?: string;
  sessionId?: string;
}

export interface FlowBridgeActiveLease {
  jobId: string;
  sessionId: string;
  taskCode: string;
  kind: 'image' | 'video';
  claimedAt: number;
  expiresAt: number;
  workerId: string;
}

export const FLOW_BRIDGE_LATEST_VERSION = '1.4.0';

export interface FlowBridgeStatusSnapshot {
  connected: boolean;
  status: 'online' | 'busy' | 'offline';
  token: string;
  maskedToken: string;
  lastHeartbeatAt: number | null;
  extensionVersion: string;
  latestVersion: string;
  activeTabUrl: string;
  flowTabReady: boolean;
  activeLease: FlowBridgeActiveLease | null;
  pendingJobsCount: number;
  stats: {
    completedImages: number;
    completedVideos: number;
    failedJobs: number;
  };
  recentLogs: FlowBridgeLogEntry[];
}

export interface FlowBridgeClaimedJob {
  jobId: string;
  sessionId: string;
  sessionTitle: string;
  taskCode: string;
  kind: 'image' | 'video';
  sceneIndex: number;
  sceneTitle: string;
  aspectRatio: '9:16' | '16:9' | '1:1';
  durationSec: number;
  prompt: string;
  referenceImages: Array<{
    name: string;
    role: 'keyframe' | 'character';
    mimeType: string;
    dataUrl: string;
  }>;
}

const HEARTBEAT_TTL_MS = 28_000;
const JOB_LEASE_TTL_MS = 8 * 60_000;

let bridgeConfigCache: FlowBridgeConfig | null = null;
let lastHeartbeatAt: number | null = null;
let extensionVersion = '';
let activeTabUrl = '';
let flowTabReady = false;
let activeLease: FlowBridgeActiveLease | null = null;
const bridgeStats = {
  completedImages: 0,
  completedVideos: 0,
  failedJobs: 0,
};
const bridgeLogs: FlowBridgeLogEntry[] = [];

function ensureDir(dir: string): void {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function generateSecureToken(): string {
  return `fb_${crypto.randomBytes(20).toString('hex')}`;
}

function maskToken(token: string): string {
  if (!token || token.length < 10) return '••••••••';
  return `${token.slice(0, 7)}••••••${token.slice(-4)}`;
}

export function getFlowBridgeConfig(): FlowBridgeConfig {
  if (bridgeConfigCache) return bridgeConfigCache;
  try {
    if (fs.existsSync(BRIDGE_CONFIG_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(BRIDGE_CONFIG_FILE, 'utf8'));
      if (parsed && typeof parsed.token === 'string' && parsed.token.trim().length >= 12) {
        bridgeConfigCache = {
          token: parsed.token.trim(),
          createdAt: Number(parsed.createdAt) || Date.now(),
          updatedAt: Number(parsed.updatedAt) || Date.now(),
        };
        return bridgeConfigCache;
      }
    }
  } catch {
    // regenerate below
  }
  const now = Date.now();
  bridgeConfigCache = {
    token: generateSecureToken(),
    createdAt: now,
    updatedAt: now,
  };
  ensureDir(DATA_DIR);
  fs.writeFileSync(BRIDGE_CONFIG_FILE, JSON.stringify(bridgeConfigCache, null, 2), 'utf8');
  return bridgeConfigCache;
}

export function rotateFlowBridgeToken(): FlowBridgeConfig {
  const now = Date.now();
  bridgeConfigCache = {
    token: generateSecureToken(),
    createdAt: bridgeConfigCache?.createdAt || now,
    updatedAt: now,
  };
  ensureDir(DATA_DIR);
  fs.writeFileSync(BRIDGE_CONFIG_FILE, JSON.stringify(bridgeConfigCache, null, 2), 'utf8');
  activeLease = null;
  pushBridgeLog('info', 'Đã tạo mới Bridge Token. Hãy cập nhật token trong popup Extension Chrome.');
  return bridgeConfigCache;
}

export function verifyFlowBridgeToken(provided?: string | null): boolean {
  const clean = String(provided || '').trim();
  if (!clean) return false;
  const expected = getFlowBridgeConfig().token;
  if (clean.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(clean), Buffer.from(expected));
}

export function pushBridgeLog(
  level: 'info' | 'success' | 'error',
  message: string,
  meta?: { sessionId?: string; taskCode?: string }
): void {
  bridgeLogs.unshift({
    id: `fbl_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    at: Date.now(),
    level,
    message,
    sessionId: meta?.sessionId,
    taskCode: meta?.taskCode,
  });
  if (bridgeLogs.length > 60) {
    bridgeLogs.length = 60;
  }
}

function expireStaleLease(): void {
  if (activeLease && Date.now() > activeLease.expiresAt) {
    pushBridgeLog(
      'error',
      `Tác vụ ${activeLease.taskCode} quá hạn nhận kết quả (${Math.round(JOB_LEASE_TTL_MS / 60000)} phút), đã mở khóa để nhận lại.`,
      { sessionId: activeLease.sessionId, taskCode: activeLease.taskCode }
    );
    activeLease = null;
  }
}

export function isFlowBridgeOnline(): boolean {
  return Boolean(lastHeartbeatAt && Date.now() - lastHeartbeatAt <= HEARTBEAT_TTL_MS);
}

export function recordFlowBridgeHeartbeat(params: {
  extensionVersion?: string;
  activeTabUrl?: string;
  flowTabReady?: boolean;
  busyJobId?: string;
}): void {
  expireStaleLease();
  const wasOffline = !isFlowBridgeOnline();
  lastHeartbeatAt = Date.now();
  if (params.extensionVersion) extensionVersion = String(params.extensionVersion).slice(0, 32);
  if (typeof params.activeTabUrl === 'string') activeTabUrl = params.activeTabUrl.slice(0, 300);
  flowTabReady = Boolean(params.flowTabReady);
  if (!params.busyJobId && activeLease && Date.now() - activeLease.claimedAt > 15_000) {
    // Worker reported idle after grace period -> release lease cleanly
    activeLease = null;
  }
  if (wasOffline) {
    pushBridgeLog(
      'success',
      `Chrome Extension Flow Bridge đã kết nối (${extensionVersion || 'v1.0'})${flowTabReady ? ' · Tab Google Flow sẵn sàng' : ' · Chưa mở tab labs.google/fx'}.`
    );
  }
}

export function countPendingFlowJobs(state: CoordinationCenterState): number {
  let count = 0;
  for (const sess of state.sessions) {
    if (sess.status === 'HOAN_THANH') continue;
    for (const t of sess.tasks) {
      if (t.videoSourceLock !== 'google_flow') continue;
      if (t.status !== 'CHO_NHAP_FLOW') continue;
      const depsOk = t.dependsOnTaskCodes.every((depCode) => {
        const dep = sess.tasks.find((x) => x.taskCode === depCode);
        return dep?.status === 'HOAN_THANH';
      });
      if (depsOk) count += 1;
    }
  }
  return count;
}

export function getFlowBridgeStatus(state?: CoordinationCenterState): FlowBridgeStatusSnapshot {
  expireStaleLease();
  const cfg = getFlowBridgeConfig();
  const online = isFlowBridgeOnline();
  const status: 'online' | 'busy' | 'offline' = !online
    ? 'offline'
    : activeLease
    ? 'busy'
    : 'online';

  return {
    connected: online,
    status,
    token: cfg.token,
    maskedToken: maskToken(cfg.token),
    lastHeartbeatAt,
    extensionVersion,
    latestVersion: FLOW_BRIDGE_LATEST_VERSION,
    activeTabUrl,
    flowTabReady: online ? flowTabReady : false,
    activeLease,
    pendingJobsCount: state ? countPendingFlowJobs(state) : 0,
    stats: { ...bridgeStats },
    recentLogs: bridgeLogs.slice(0, 20),
  };
}

export function claimNextFlowBridgeJob(params: {
  state: CoordinationCenterState;
  workerId?: string;
  loadArtifactDataUrl: (sessionId: string, fileName?: string) => string | undefined;
}): FlowBridgeClaimedJob | null {
  expireStaleLease();
  if (activeLease) {
    return null;
  }

  const orderedSessions = [...params.state.sessions].reverse();
  let picked: { session: CoordinationSession; task: CoordinationTaskRow; kind: 'image' | 'video' } | null = null;

  // Priority pass: find first runnable CHO_NHAP_FLOW task (IMG before VID within each session)
  for (const session of orderedSessions) {
    if (session.status === 'HOAN_THANH') continue;
    for (const task of session.tasks) {
      if (task.videoSourceLock !== 'google_flow') continue;
      if (task.status !== 'CHO_NHAP_FLOW') continue;
      const depsOk = task.dependsOnTaskCodes.every((depCode) => {
        const dep = session.tasks.find((x) => x.taskCode === depCode);
        return dep?.status === 'HOAN_THANH';
      });
      if (!depsOk) continue;
      const isImg = task.taskCode.includes('-IMG-');
      const isVid = task.taskCode.includes('-VID-');
      if (!isImg && !isVid) continue;
      picked = { session, task, kind: isImg ? 'image' : 'video' };
      break;
    }
    if (picked) break;
  }

  if (!picked) return null;

  const { session, task, kind } = picked;
  const scene =
    session.scenes.find((sc) => sc.sceneId === task.sceneId || sc.sceneIndex === task.sceneIndex) ||
    session.scenes[0];

  const referenceImages: FlowBridgeClaimedJob['referenceImages'] = [];
  if (kind === 'video') {
    const imgTask = session.tasks.find(
      (t) =>
        t.taskCode.includes('-IMG-') &&
        (t.sceneId === task.sceneId || t.sceneIndex === task.sceneIndex) &&
        t.status === 'HOAN_THANH'
    );
    const keyframeDataUrl = params.loadArtifactDataUrl(session.sessionId, imgTask?.localOutputFileName);
    if (keyframeDataUrl) {
      const mimeMatch = keyframeDataUrl.match(/^data:([^;]+);base64,/);
      referenceImages.push({
        name: `keyframe_scene_${String(scene?.sceneIndex || 1).padStart(2, '0')}.png`,
        role: 'keyframe',
        mimeType: mimeMatch?.[1] || 'image/png',
        dataUrl: keyframeDataUrl,
      });
    }
  }

  for (const ref of session.references) {
    if (ref.kind !== 'character') continue;
    const dataUrl = params.loadArtifactDataUrl(session.sessionId, ref.localFileName);
    if (!dataUrl) continue;
    const mimeMatch = dataUrl.match(/^data:([^;]+);base64,/);
    referenceImages.push({
      name: `${ref.name.replace(/[^a-zA-Z0-9._-]/g, '_') || ref.refId}.png`,
      role: 'character',
      mimeType: mimeMatch?.[1] || 'image/png',
      dataUrl,
    });
  }

  const jobId = `fbj_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const now = Date.now();
  activeLease = {
    jobId,
    sessionId: session.sessionId,
    taskCode: task.taskCode,
    kind,
    claimedAt: now,
    expiresAt: now + JOB_LEASE_TTL_MS,
    workerId: String(params.workerId || 'chrome-ext').slice(0, 64),
  };

  pushBridgeLog(
    'info',
    `Extension đã nhận tác vụ ${kind === 'image' ? 'Tạo Ảnh' : 'Tạo Video'} [${task.taskCode}] (${session.sessionId}) · ${referenceImages.length} ảnh tham chiếu.`,
    { sessionId: session.sessionId, taskCode: task.taskCode }
  );

  return {
    jobId,
    sessionId: session.sessionId,
    sessionTitle: session.title,
    taskCode: task.taskCode,
    kind,
    sceneIndex: scene?.sceneIndex || task.sceneIndex || 1,
    sceneTitle: scene?.title || task.title,
    aspectRatio: session.aspectRatio,
    durationSec: scene?.durationSec || 6,
    prompt: task.flowPrompt || scene?.videoPrompt || scene?.imagePrompt || scene?.actionDetail || task.title,
    referenceImages: referenceImages.slice(0, 4),
  };
}

export function markFlowBridgeJobDone(kind: 'image' | 'video', sessionId: string, taskCode: string, byteLength: number): void {
  if (activeLease && activeLease.sessionId === sessionId && activeLease.taskCode === taskCode) {
    activeLease = null;
  }
  if (kind === 'image') bridgeStats.completedImages += 1;
  else bridgeStats.completedVideos += 1;
  const mb = (byteLength / (1024 * 1024)).toFixed(2);
  pushBridgeLog(
    'success',
    `Đã nhận ${kind === 'image' ? 'Ảnh' : 'Video'} từ Google Flow cho [${taskCode}] (${mb} MB) — tự động chạy bước kế tiếp.`,
    { sessionId, taskCode }
  );
}

export function markFlowBridgeJobFailed(sessionId: string, taskCode: string, error: string): void {
  if (activeLease && activeLease.sessionId === sessionId && activeLease.taskCode === taskCode) {
    activeLease = null;
  }
  bridgeStats.failedJobs += 1;
  pushBridgeLog('error', `Google Flow báo lỗi tại [${taskCode}]: ${error}`, { sessionId, taskCode });
}

// ============================================================
// CHROME EXTENSION (MANIFEST V3) GENERATOR — PRE-CONFIGURED
// ============================================================

export function buildFlowBridgeExtensionFiles(appUrl: string): Record<string, string> {
  const cfg = getFlowBridgeConfig();
  const cleanUrl = String(appUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');

  const manifestJson = JSON.stringify(
    {
      manifest_version: 3,
      name: 'Google Flow Auto-Bridge (Trung Tâm Điều Phối AI)',
      version: FLOW_BRIDGE_LATEST_VERSION,
      description:
        'Cầu nối tự động tạo ảnh & video trên Google Flow (labs.google / flow.google) bằng tài khoản Chrome của bạn và gửi kết quả trực tiếp về Trung Tâm Điều Phối AI.',
      permissions: ['storage', 'alarms', 'tabs', 'scripting', 'activeTab'],
      host_permissions: [
        'https://labs.google/*',
        'https://*.labs.google/*',
        'https://labs.google.com/*',
        'https://*.labs.google.com/*',
        'https://flow.google/*',
        'https://*.flow.google/*',
        'https://flow.google.com/*',
        'https://*.flow.google.com/*',
        'https://*.withgoogle.com/*',
        'https://*.googleusercontent.com/*',
        'https://*.googleapis.com/*',
        'https://storage.googleapis.com/*',
        'http://localhost/*',
        'http://127.0.0.1/*',
        'https://*.run.app/*',
      ],
      background: {
        service_worker: 'background.js',
      },
      action: {
        default_popup: 'popup.html',
        default_title: 'Google Flow Auto-Bridge',
      },
      content_scripts: [
        {
          matches: [
            'https://labs.google/*',
            'https://*.labs.google/*',
            'https://labs.google.com/*',
            'https://*.labs.google.com/*',
            'https://flow.google/*',
            'https://*.flow.google/*',
            'https://flow.google.com/*',
            'https://*.flow.google.com/*',
            'https://*.withgoogle.com/*',
          ],
          js: ['content.js'],
          run_at: 'document_idle',
        },
      ],
    },
    null,
    2
  );

  const configJs = `// Tự động nhúng sẵn địa chỉ App & Bridge Token khi tải từ Trung Tâm Điều Phối AI
self.DEFAULT_FLOW_BRIDGE_CONFIG = {
  appUrl: ${JSON.stringify(cleanUrl)},
  token: ${JSON.stringify(cfg.token)},
  autoRun: true,
  pollIntervalSec: 5,
  version: ${JSON.stringify(FLOW_BRIDGE_LATEST_VERSION)}
};
`;

  const backgroundJs = `importScripts('config.js');

const STORAGE_KEY = 'flow_bridge_settings_v1';
const STATE_KEY = 'flow_bridge_runtime_v1';
const PINNED_TAB_KEY = 'flow_bridge_pinned_tab_v1';
const WORKER_VERSION = (self.DEFAULT_FLOW_BRIDGE_CONFIG && self.DEFAULT_FLOW_BRIDGE_CONFIG.version) || '1.3.0';

let isClaimingOrRunning = false;
let currentJob = null;
let pendingRestoreTab = null;

async function focusTabForSubmit(tabId) {
  try {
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

async function getSettings() {
  const res = await chrome.storage.local.get(STORAGE_KEY);
  const saved = res[STORAGE_KEY] || {};
  return {
    appUrl: (saved.appUrl || self.DEFAULT_FLOW_BRIDGE_CONFIG.appUrl || '').replace(/\\/+$/, ''),
    token: (saved.token || self.DEFAULT_FLOW_BRIDGE_CONFIG.token || '').trim(),
    autoRun: saved.autoRun !== undefined ? Boolean(saved.autoRun) : true,
  };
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
    // CRITICAL: Never allow localhost / App tab / non-Google-Flow URL to stay pinned as Google Flow!
    if (scoreGoogleFlowUrl(url, tab.title) <= 0) {
      await chrome.storage.local.remove(PINNED_TAB_KEY);
      return null;
    }
    return tab;
  } catch {
    return null;
  }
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

async function inspectTab(tabId) {
  try {
    const res = await chrome.tabs.sendMessage(tabId, { type: 'FLOW_INSPECT' });
    if (res && res.ok) return res;
  } catch {
    // try injecting once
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

  // Prefer whichever open Flow tab actually has a live prompt input box mounted!
  for (const item of candidates) {
    const info = await inspectTab(item.tab.id);
    if (info && info.hasPromptInput) {
      return item.tab;
    }
  }
  return candidates[0].tab;
}

async function sendHeartbeat() {
  const cfg = await getSettings();
  if (!cfg.appUrl || !cfg.token) return false;
  const tab = await findFlowTab(false);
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
        extensionVersion: WORKER_VERSION,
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

async function runJobOnTabWithRetry(tabId, job) {
  await ensureContentScriptReady(tabId);
  try {
    return await chrome.tabs.sendMessage(tabId, {
      type: 'FLOW_RUN_JOB',
      job,
    });
  } catch (err) {
    const msg = String(err?.message || err || '');
    // If clicking "New project" navigated the page and closed the message port, wait and retry once!
    await new Promise((r) => setTimeout(r, msg.includes('port closed') ? 3500 : 1200));
    await ensureContentScriptReady(tabId);
    return await chrome.tabs.sendMessage(tabId, {
      type: 'FLOW_RUN_JOB',
      job,
    });
  }
}

async function pollAndExecuteNextJob() {
  if (isClaimingOrRunning) return;
  const cfg = await getSettings();
  if (!cfg.autoRun || !cfg.appUrl || !cfg.token) return;

  const tab = await findFlowTab(true);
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

    if (tab.discarded) {
      await chrome.tabs.reload(tab.id).catch(() => {});
      await new Promise((r) => setTimeout(r, 2500));
    }

    // Briefly focus Flow tab so React/Slate/Lexical & pointer events run un-throttled;
    // content.js sends FLOW_SUBMIT_CONFIRMED right after Flow starts generating to restore previous tab.
    await focusTabForSubmit(tab.id);

    const result = await runJobOnTabWithRetry(tab.id, currentJob);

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
    // Chain seamlessly to the next queued scene!
    setTimeout(() => void pollAndExecuteNextJob(), 1500);
  } catch (err) {
    if (currentJob) {
      await reportJobFailure(currentJob, String(err?.message || err));
    }
    await saveRuntime({
      activeJob: null,
      lastStatusText: 'Lỗi thực thi: ' + String(err?.message || err),
    });
  } finally {
    await restorePreviousTabIfNeeded();
    currentJob = null;
    isClaimingOrRunning = false;
    void sendHeartbeat();
  }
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
  const saved = (await chrome.storage.local.get(PINNED_TAB_KEY))[PINNED_TAB_KEY];
  if (saved && saved.tabId === tabId) {
    await chrome.storage.local.remove(PINNED_TAB_KEY);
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
    void sendHeartbeat().then((ok) => {
      if (ok) void pollAndExecuteNextJob();
      sendResponse({ ok: true, workerVersion: WORKER_VERSION });
    });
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
    // Wait briefly so any click animations settle, then restore user's previous tab
    setTimeout(() => void restorePreviousTabIfNeeded(), 900);
    sendResponse({ ok: true });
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
        await chrome.tabs.update(existing.id, { active: true });
        if (existing.windowId) {
          await chrome.windows.update(existing.windowId, { focused: true }).catch(() => {});
        }
        await ensureContentScriptReady(existing.id);
        await sendHeartbeat();
        void pollAndExecuteNextJob();
        sendResponse({ ok: true, focused: true, tabId: existing.id, workerVersion: WORKER_VERSION });
      } else {
        const created = await chrome.tabs.create({ url: 'https://labs.google/fx/tools/flow', active: true });
        sendResponse({ ok: true, created: true, tabId: created?.id || null, workerVersion: WORKER_VERSION });
      }
    })();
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
`;

  const contentJs = `(() => {
  if (window.__FLOW_AUTO_BRIDGE_LOADED_V140__) return;
  window.__FLOW_AUTO_BRIDGE_LOADED_V140__ = true;
  window.__FLOW_AUTO_BRIDGE_LOADED_V131__ = true;
  window.__FLOW_AUTO_BRIDGE_LOADED_V13__ = true;
  window.__FLOW_AUTO_BRIDGE_LOADED__ = true;

  const LEARNED_SUBMIT_KEY = 'flow_bridge_learned_submit_v1';

  let hudEl = null;
  let hudStatusEl = null;
  let hudSubEl = null;
  let hudCaptureBtn = null;
  let hudLearnBtn = null;
  let activeJobRef = null;
  let manualResolveFn = null;
  let isLearningSubmit = false;

  function isFlowPageUrl() {
    const host = (location.hostname || '').toLowerCase();
    return (
      host === 'labs.google' ||
      host.endsWith('.labs.google') ||
      host === 'labs.google.com' ||
      host.endsWith('.labs.google.com') ||
      host === 'flow.google' ||
      host.endsWith('.flow.google') ||
      host === 'flow.google.com' ||
      host.endsWith('.flow.google.com') ||
      host.endsWith('.withgoogle.com')
    );
  }

  function queryAllDeep(selector, root = document) {
    const results = [];
    const seen = new Set();
    const visit = (node) => {
      if (!node || !node.querySelectorAll) return;
      try {
        node.querySelectorAll(selector).forEach((el) => {
          if (!seen.has(el)) {
            seen.add(el);
            results.push(el);
          }
        });
      } catch {
        // ignore invalid selector in sub-root
      }
      try {
        const all = node.querySelectorAll('*');
        for (const el of all) {
          if (el.shadowRoot) visit(el.shadowRoot);
          if (el.tagName === 'IFRAME') {
            try {
              if (el.contentDocument) visit(el.contentDocument);
            } catch {
              // cross-origin iframe
            }
          }
        }
      } catch {
        // ignore
      }
    };
    visit(root);
    return results;
  }

  function ensureHud() {
    if (hudEl && document.body && document.body.contains(hudEl)) return;
    if (!document.body) return;
    const oldHud = document.getElementById('n3on-flow-bridge-hud');
    if (oldHud) oldHud.remove();

    hudEl = document.createElement('div');
    hudEl.id = 'n3on-flow-bridge-hud';
    hudEl.style.cssText = [
      'position:fixed',
      'right:16px',
      'bottom:16px',
      'z-index:2147483647',
      'width:320px',
      'padding:12px 14px',
      'border-radius:14px',
      'background:rgba(10,14,28,0.94)',
      'color:#e2e8f0',
      'font-family:system-ui,-apple-system,sans-serif',
      'font-size:12px',
      'border:1px solid rgba(34,211,238,0.45)',
      'box-shadow:0 12px 32px rgba(0,0,0,0.45)',
      'backdrop-filter:blur(8px)',
    ].join(';');

    const title = document.createElement('div');
    title.style.cssText = 'display:flex;align-items:center;justify-content:space-between;font-weight:700;color:#22d3ee;margin-bottom:6px;';
    title.textContent = 'Flow Auto-Bridge v${FLOW_BRIDGE_LATEST_VERSION} · Đã kết nối';

    hudStatusEl = document.createElement('div');
    hudStatusEl.style.cssText = 'font-weight:600;color:#f8fafc;line-height:1.35;';
    hudStatusEl.textContent = 'Đang trực chờ lệnh từ Trung Tâm Điều Phối AI...';

    hudSubEl = document.createElement('div');
    hudSubEl.style.cssText = 'margin-top:4px;font-size:11px;color:#94a3b8;line-height:1.35;';
    hudSubEl.textContent = 'Giữ tab Google Flow này mở để tự động tạo ảnh & video.';

    hudCaptureBtn = document.createElement('button');
    hudCaptureBtn.type = 'button';
    hudCaptureBtn.textContent = 'Gửi ảnh/video mới nhất về App';
    hudCaptureBtn.style.cssText = [
      'display:none',
      'margin-top:8px',
      'width:100%',
      'padding:7px 10px',
      'border-radius:8px',
      'border:none',
      'background:#0891b2',
      'color:#fff',
      'font-weight:700',
      'font-size:11px',
      'cursor:pointer',
    ].join(';');
    hudCaptureBtn.addEventListener('click', async () => {
      if (!activeJobRef) return;
      setHud('Đang lấy tệp mới nhất trên trang...', 'Vui lòng chờ 2 giây');
      const captured = await captureLatestMedia(activeJobRef.kind, new Set());
      if (captured && manualResolveFn) {
        manualResolveFn(captured);
      } else {
        setHud('Chưa thấy ảnh/video mới trên trang Flow.', 'Hãy đợi Flow tạo xong rồi bấm lại.');
      }
    });

    hudLearnBtn = document.createElement('button');
    hudLearnBtn.type = 'button';
    hudLearnBtn.textContent = 'Ghi nhớ nút Gửi trên Flow (1 lần)';
    hudLearnBtn.style.cssText = [
      'display:none',
      'margin-top:6px',
      'width:100%',
      'padding:6px 10px',
      'border-radius:8px',
      'border:1px solid rgba(245,158,11,0.55)',
      'background:rgba(245,158,11,0.18)',
      'color:#fde68a',
      'font-weight:700',
      'font-size:11px',
      'cursor:pointer',
    ].join(';');
    hudLearnBtn.addEventListener('click', () => {
      isLearningSubmit = true;
      setHud('Hãy bấm 1 lần vào nút Gửi/Tạo trên Flow', 'Tiện ích sẽ tự ghi nhớ nút này cho mọi cảnh tiếp theo!', true);
    });

    hudEl.appendChild(title);
    hudEl.appendChild(hudStatusEl);
    hudEl.appendChild(hudSubEl);
    hudEl.appendChild(hudCaptureBtn);
    hudEl.appendChild(hudLearnBtn);
    document.body.appendChild(hudEl);
  }

  function setHud(mainText, subText, showManualBtn, showLearnBtn) {
    ensureHud();
    if (hudStatusEl) hudStatusEl.textContent = mainText;
    if (hudSubEl && subText !== undefined) hudSubEl.textContent = subText;
    if (hudCaptureBtn && showManualBtn !== undefined) {
      hudCaptureBtn.style.display = showManualBtn ? 'block' : 'none';
    }
    if (hudLearnBtn && showLearnBtn !== undefined) {
      hudLearnBtn.style.display = showLearnBtn ? 'block' : 'none';
    }
  }

  // Capture user's manual click when learning submit button
  document.addEventListener(
    'click',
    (ev) => {
      if (!isLearningSubmit) return;
      const target = ev.target?.closest ? ev.target.closest('button, [role="button"], input[type="submit"]') : null;
      if (!target || (target.closest && target.closest('#n3on-flow-bridge-hud'))) return;
      isLearningSubmit = false;
      const sig = {
        ariaLabel: (target.getAttribute('aria-label') || '').trim(),
        text: (target.textContent || '').trim().slice(0, 48),
        dataTestId: (target.getAttribute('data-testid') || '').trim(),
        type: (target.getAttribute('type') || '').trim(),
      };
      try {
        localStorage.setItem(LEARNED_SUBMIT_KEY, JSON.stringify(sig));
      } catch {
        // ignore
      }
      setHud('Đã ghi nhớ nút Gửi của Google Flow!', 'Các cảnh sau sẽ tự động bấm nút [' + (sig.ariaLabel || sig.text || 'Submit') + '].', true, false);
    },
    true
  );

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function isVisible(el) {
    if (!el) return false;
    try {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return (
        rect.width >= 16 &&
        rect.height >= 12 &&
        style.visibility !== 'hidden' &&
        style.display !== 'none' &&
        parseFloat(style.opacity || '1') > 0
      );
    } catch {
      return false;
    }
  }

  function snapshotExistingMedia() {
    const urls = new Set();
    queryAllDeep('video, video source').forEach((el) => {
      const s = el.currentSrc || el.getAttribute('src') || '';
      if (s) urls.add(s);
    });
    queryAllDeep('img').forEach((img) => {
      const s = img.currentSrc || img.src || '';
      if (s) urls.add(s);
    });
    return urls;
  }

  async function blobUrlToDataUrl(url, fallbackMime) {
    const res = await fetch(url, { credentials: 'include' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const blob = await res.blob();
    if (blob.size < 2048) throw new Error('Tệp quá nhỏ (' + blob.size + ' bytes)');
    return await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => resolve({ dataUrl: reader.result, mimeType: blob.type || fallbackMime });
      reader.onerror = () => reject(new Error('Không đọc được Blob media'));
      reader.readAsDataURL(blob);
    });
  }

  async function captureLatestMedia(kind, baselineUrls) {
    if (kind === 'video') {
      const videos = queryAllDeep('video').reverse();
      for (const v of videos) {
        const src = v.currentSrc || v.src || v.querySelector('source')?.src || '';
        if (!src || baselineUrls.has(src)) continue;
        if (src.startsWith('blob:') || src.startsWith('https://') || src.startsWith('http://')) {
          try {
            const payload = await blobUrlToDataUrl(src, 'video/mp4');
            return { ok: true, ...payload, mediaUrl: src };
          } catch {
            if (src.startsWith('https://')) {
              return { ok: true, mediaUrl: src, mimeType: 'video/mp4' };
            }
          }
        }
      }
      return null;
    }

    const imgs = queryAllDeep('img').reverse();
    for (const img of imgs) {
      const src = img.currentSrc || img.src || '';
      if (!src || baselineUrls.has(src)) continue;
      if (!img.complete || img.naturalWidth < 320 || img.naturalHeight < 320) continue;
      if (src.includes('googleusercontent.com/a/')) continue;
      try {
        const payload = await blobUrlToDataUrl(src, 'image/png');
        return { ok: true, ...payload, mediaUrl: src };
      } catch {
        try {
          const canvas = document.createElement('canvas');
          canvas.width = img.naturalWidth;
          canvas.height = img.naturalHeight;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0);
          const dataUrl = canvas.toDataURL('image/png');
          return { ok: true, dataUrl, mimeType: 'image/png' };
        } catch {
          if (src.startsWith('https://')) {
            return { ok: true, mediaUrl: src, mimeType: 'image/png' };
          }
        }
      }
    }
    return null;
  }

  function scorePromptElement(el) {
    if (!el || !isVisible(el)) return -1;
    if (el.closest && el.closest('#n3on-flow-bridge-hud')) return -1;
    if (el.disabled || el.readOnly || el.getAttribute('aria-disabled') === 'true') return -1;
    if (el.getAttribute('contenteditable') === 'false') return -1;

    const rect = el.getBoundingClientRect();
    if (rect.width < 60 || rect.height < 16) return -1;

    const hint = (
      (el.getAttribute('placeholder') || '') +
      ' ' +
      (el.getAttribute('aria-label') || '') +
      ' ' +
      (el.getAttribute('data-placeholder') || '') +
      ' ' +
      (el.getAttribute('name') || '') +
      ' ' +
      (el.id || '') +
      ' ' +
      (el.parentElement?.textContent?.slice(0, 120) || '')
    ).toLowerCase();

    // Avoid top search bars / project rename fields unless nothing else exists
    if (/search|tìm kiếm|filter|lọc|rename|đổi tên|project title|tên dự án|email|password/.test(hint)) {
      return 10;
    }

    let score = Math.min(rect.width * rect.height, 200000) / 500;
    if (el.tagName === 'TEXTAREA') score += 600;
    else if (el.hasAttribute('contenteditable') || el.getAttribute('role') === 'textbox') score += 550;
    else if (el.tagName === 'INPUT') score += 200;

    if (/prompt|generate|describe|video|image|scene|frame|tạo|mô tả|nhập|cảnh|write|type|what do you want|make|imagine|story/.test(hint)) {
      score += 1000;
    }

    // Flow's main composer is usually positioned in the lower portion of the workspace
    if (rect.top >= window.innerHeight * 0.35) {
      score += 250;
    }

    return score;
  }

  function findPromptInput() {
    const selector = [
      'textarea',
      '[contenteditable]:not([contenteditable="false"])',
      '[role="textbox"]',
      'div[data-slate-editor="true"]',
      'div[data-lexical-editor="true"]',
      '.ProseMirror',
      'input[type="text"]',
      'input:not([type])',
    ].join(', ');

    const scored = queryAllDeep(selector)
      .map((el) => ({ el, score: scorePromptElement(el) }))
      .filter((x) => x.score > 20)
      .sort((a, b) => b.score - a.score);

    return scored.length > 0 ? scored[0].el : null;
  }

  async function waitForPromptInput(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = findPromptInput();
      if (found) return found;
      await sleep(450);
    }
    return findPromptInput();
  }

  async function tryAutoEnterFlowProject() {
    const enterPatterns = [
      /^\\+?\\s*new project$/i,
      /new project/i,
      /dự án mới/i,
      /create with flow/i,
      /tạo dự án/i,
      /start creating/i,
      /open flow/i,
      /add to scene/i,
      /thêm vào cảnh/i,
    ];
    const clickables = queryAllDeep('button, a, [role="button"]').filter(
      (el) => isVisible(el) && !el.disabled && !el.closest('#n3on-flow-bridge-hud')
    );
    for (const pat of enterPatterns) {
      const hit = clickables.find((el) => {
        const txt = ((el.textContent || '') + ' ' + (el.getAttribute('aria-label') || '')).trim();
        if (txt.length > 80) return false;
        return pat.test(txt);
      });
      if (hit) {
        hit.click();
        const found = await waitForPromptInput(7500);
        if (found) return found;
      }
    }
    return null;
  }

  function getPromptValue(el) {
    if (!el) return '';
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') return String(el.value || '');
    return String(el.innerText || el.textContent || '');
  }

  function realClick(el) {
    if (!el) return;
    try {
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
    } catch {
      // ignore
    }
    const rect = el.getBoundingClientRect();
    const cx = Math.round(rect.left + rect.width / 2);
    const cy = Math.round(rect.top + rect.height / 2);
    const commonMouse = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: cx,
      clientY: cy,
      button: 0,
      buttons: 1,
    };
    const commonPointer = {
      ...commonMouse,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
    };
    try {
      el.dispatchEvent(new PointerEvent('pointerover', commonPointer));
      el.dispatchEvent(new MouseEvent('mouseover', commonMouse));
      el.dispatchEvent(new PointerEvent('pointerenter', { ...commonPointer, bubbles: false }));
      el.dispatchEvent(new PointerEvent('pointerdown', commonPointer));
      el.dispatchEvent(new MouseEvent('mousedown', commonMouse));
      if (typeof el.focus === 'function') el.focus();
      el.dispatchEvent(new PointerEvent('pointerup', { ...commonPointer, buttons: 0 }));
      el.dispatchEvent(new MouseEvent('mouseup', { ...commonMouse, buttons: 0 }));
      el.dispatchEvent(new MouseEvent('click', { ...commonMouse, buttons: 0 }));
    } catch {
      try {
        el.click();
      } catch {
        // ignore
      }
    }
  }

  function fireEnterKey(el, withCtrl) {
    if (!el) return;
    el.focus();
    const opts = {
      key: 'Enter',
      code: 'Enter',
      keyCode: 13,
      which: 13,
      ctrlKey: Boolean(withCtrl),
      metaKey: false,
      shiftKey: false,
      bubbles: true,
      cancelable: true,
      composed: true,
    };
    el.dispatchEvent(new KeyboardEvent('keydown', opts));
    el.dispatchEvent(new KeyboardEvent('keypress', opts));
    el.dispatchEvent(new KeyboardEvent('keyup', opts));
  }

  async function fillPrompt(el, text) {
    realClick(el);
    el.focus();
    await sleep(220);

    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      const prevVal = el.value;
      if (setter) setter.call(el, text);
      else el.value = text;
      // Reset React's internal value tracker so controlled onChange ALWAYS fires
      if (el._valueTracker && typeof el._valueTracker.setValue === 'function') {
        el._valueTracker.setValue(prevVal === text ? '' : prevVal);
      }
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      // Modern Slate / Lexical / TipTap / ProseMirror contenteditable editors:
      // 1) Select all existing text
      try {
        const sel = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(el);
        sel.removeAllRanges();
        sel.addRange(range);
      } catch {
        // ignore
      }
      document.execCommand('selectAll', false);
      document.execCommand('delete', false);
      await sleep(80);

      // 2) Try synthetic ClipboardEvent('paste') — Slate/Lexical/ProseMirror all handle paste cleanly!
      let pastedOk = false;
      try {
        const dt = new DataTransfer();
        dt.setData('text/plain', text);
        const pasteEvt = new ClipboardEvent('paste', {
          clipboardData: dt,
          bubbles: true,
          cancelable: true,
          composed: true,
        });
        el.dispatchEvent(pasteEvt);
        await sleep(160);
        pastedOk = getPromptValue(el).trim().length >= Math.min(10, text.trim().length);
      } catch {
        pastedOk = false;
      }

      // 3) Fallback to native execCommand('insertText')
      if (!pastedOk) {
        document.execCommand('selectAll', false);
        document.execCommand('insertText', false, text);
        await sleep(140);
      }

      // 4) Final fallback: beforeinput + textContent + input
      if (getPromptValue(el).trim().length < Math.min(10, text.trim().length)) {
        el.dispatchEvent(
          new InputEvent('beforeinput', {
            bubbles: true,
            cancelable: true,
            inputType: 'insertText',
            data: text,
          })
        );
        el.textContent = text;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      }
    }
    await sleep(420);
  }

  async function trySwitchFlowMode(kind) {
    const exactOrModePatterns =
      kind === 'image'
        ? [/^images?$/i, /create image/i, /text to image/i, /tạo ảnh/i, /hình ảnh/i]
        : [/frames to video/i, /ingredients to video/i, /text to video/i, /^videos?$/i, /tạo video/i];
    const forbidden = /add|upload|delete|remove|download|settings|close|xóa|tải|lưu|export|project|dự án/i;

    const buttons = queryAllDeep('button, [role="tab"], [role="option"], [role="radio"]').filter(
      (b) => isVisible(b) && !b.disabled && !b.closest('#n3on-flow-bridge-hud')
    );

    for (const pat of exactOrModePatterns) {
      const hit = buttons.find((b) => {
        const txt = ((b.textContent || '') + ' ' + (b.getAttribute('aria-label') || '')).trim();
        if (!txt || txt.length > 36 || forbidden.test(txt)) return false;
        return pat.test(txt);
      });
      if (hit && hit.getAttribute('aria-selected') !== 'true' && hit.getAttribute('aria-checked') !== 'true') {
        realClick(hit);
        await sleep(600);
        return true;
      }
    }
    return false;
  }

  async function tryAttachReferenceImages(refs) {
    if (!Array.isArray(refs) || refs.length === 0) return 0;
    const fileInputs = queryAllDeep('input[type="file"]').filter(
      (inp) => !inp.disabled && !inp.closest('#n3on-flow-bridge-hud')
    );
    if (fileInputs.length === 0) return 0;

    const dt = new DataTransfer();
    for (const ref of refs.slice(0, 3)) {
      try {
        const res = await fetch(ref.dataUrl);
        const blob = await res.blob();
        const file = new File([blob], ref.name || 'reference.png', { type: ref.mimeType || blob.type || 'image/png' });
        dt.items.add(file);
      } catch {
        // skip invalid ref
      }
    }
    if (dt.files.length === 0) return 0;

    const targetInput = fileInputs[0];
    targetInput.files = dt.files;
    targetInput.dispatchEvent(new Event('input', { bubbles: true }));
    targetInput.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(1800);
    return dt.files.length;
  }

  function getLearnedSubmitSignature() {
    try {
      const raw = localStorage.getItem(LEARNED_SUBMIT_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  function describeButton(b) {
    if (!b) return '';
    return (
      (b.getAttribute('aria-label') || '') +
      ' ' +
      (b.textContent || '') +
      ' ' +
      (b.getAttribute('title') || '')
    )
      .replace(/\\s+/g, ' ')
      .trim()
      .slice(0, 32);
  }

  function findSubmitCandidates(promptEl) {
    const learned = getLearnedSubmitSignature();
    const promptRect = promptEl ? promptEl.getBoundingClientRect() : null;

    // Locate composer container(s) up to 6 ancestors above promptEl (bounded height <= 420px)
    const composerNodes = new Set();
    let p = promptEl?.parentElement;
    for (let depth = 0; depth < 7 && p && p !== document.body; depth += 1) {
      const r = p.getBoundingClientRect();
      if (r.height > 0 && r.height <= 460) {
        composerNodes.add(p);
      }
      p = p.parentElement;
    }

    const forbidden =
      /new project|dự án mới|sign in|đăng nhập|upgrade|nâng cấp|cancel|hủy|close|đóng|delete|xóa|remove|download|tải xuống|upload|attach|add_photo|add_a_photo|settings|tune|cài đặt|aspect|ratio|tỷ lệ|model|veo\\s*\\d|imagen\\s*\\d|expand|collapse|more_vert|more_horiz|menu|help|feedback|share|chia sẻ|mic|voice|record|history|lịch sử|undo|redo|zoom|crop|edit|chỉnh sửa|frames to video|text to video|ingredients|scene builder|trình dựng|jump to|outputs? per prompt/i;

    const allButtons = queryAllDeep('button, [role="button"], input[type="submit"]').filter((b) => {
      if (!isVisible(b)) return false;
      if (b.disabled || b.getAttribute('aria-disabled') === 'true') return false;
      if (b.closest && b.closest('#n3on-flow-bridge-hud')) return false;
      const role = (b.getAttribute('role') || '').toLowerCase();
      if (role === 'tab' || role === 'option' || role === 'menuitem' || role === 'combobox' || role === 'radio') {
        return false;
      }
      const hasPopup = (b.getAttribute('aria-haspopup') || '').toLowerCase();
      if (hasPopup === 'listbox' || hasPopup === 'menu' || hasPopup === 'dialog' || hasPopup === 'true') {
        return false;
      }
      return true;
    });

    const scored = [];
    for (const b of allButtons) {
      const aria = (b.getAttribute('aria-label') || '').trim();
      const title = (b.getAttribute('title') || '').trim();
      const txt = (b.textContent || '').replace(/\\s+/g, ' ').trim();
      const dataTestId = (b.getAttribute('data-testid') || '').trim();
      const combined = (aria + ' ' + txt + ' ' + title + ' ' + dataTestId).trim();

      if (combined.length > 90) continue;
      if (forbidden.test(combined)) continue;

      let score = 0;

      // User-taught submit button gets absolute highest priority
      if (learned) {
        if (
          (learned.dataTestId && dataTestId === learned.dataTestId) ||
          (learned.ariaLabel && aria === learned.ariaLabel) ||
          (learned.text && txt === learned.text && txt.length > 0)
        ) {
          score += 2200;
        }
      }

      if (b.getAttribute('type') === 'submit') score += 1200;

      // Exact Material Symbols / Flow submit labels (arrow_forward, arrow_upward, send, generate)
      if (/arrow_forward|arrow_upward|arrow_right_alt|send|generate|submit|\\beast\\b|\\bnorth\\b/i.test(combined)) {
        score += 1100;
      }

      // Standalone or icon+text Create / Tạo / Gửi
      if (/^(create|tạo|gửi|run|go)$/i.test(txt) || /^(create|generate|tạo|gửi)/i.test(aria)) {
        score += 950;
      } else if (/\\b(create|tạo|gửi)\\b/i.test(combined) && txt.length <= 28) {
        score += 500;
      }

      // Check if button belongs to the same composer container as promptEl
      let inComposer = false;
      for (const node of composerNodes) {
        if (node.contains(b)) {
          inComposer = true;
          break;
        }
      }
      if (inComposer) {
        score += 550;
      }

      const br = b.getBoundingClientRect();
      if (promptRect) {
        const dy = Math.abs((br.top + br.bottom) / 2 - (promptRect.top + promptRect.bottom) / 2);
        const isRightSide = br.left >= promptRect.left + promptRect.width * 0.45;
        const isNearVertically = dy <= Math.max(180, promptRect.height + 110);
        if (isRightSide && isNearVertically) {
          score += 420;
          // Tie-breaker: further right inside composer is almost always the Send arrow button!
          score += Math.min(180, Math.round((br.right - promptRect.left) / 10));
        } else if (!inComposer && dy > 260) {
          score -= 350;
        }
      }

      // Bonus for compact icon / primary circular submit buttons inside the composer
      const hasIcon = Boolean(b.querySelector('svg, i, .google-symbols, .material-icons, .material-symbols-outlined'));
      if (inComposer && hasIcon && txt.length <= 24) {
        score += 200;
      }
      try {
        const cs = window.getComputedStyle(b);
        const bg = cs.backgroundColor || '';
        if (inComposer && bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent') {
          score += 140;
        }
      } catch {
        // ignore
      }

      if (score >= 450) {
        scored.push({ el: b, score, label: describeButton(b) || 'SubmitBtn' });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    return scored;
  }

  function countBusyIndicators() {
    let count = 0;
    queryAllDeep('[role="progressbar"], [aria-busy="true"], progress').forEach((el) => {
      if (isVisible(el) && !el.closest('#n3on-flow-bridge-hud')) count += 1;
    });
    return count;
  }

  function checkSubmissionAccepted(promptEl, initialPromptLen, initialBusyCount, initialMediaCount, clickedBtn) {
    // 1. Prompt box cleared or shrank dramatically (Google Flow clears the composer on submit!)
    const nowLen = getPromptValue(promptEl).trim().length;
    if (initialPromptLen >= 12 && nowLen <= Math.floor(initialPromptLen * 0.45)) {
      return { accepted: true, reason: 'prompt_cleared' };
    }
    // 2. Clicked submit button became disabled / removed / turned into Stop/Loading
    if (clickedBtn) {
      if (!document.contains(clickedBtn) || clickedBtn.disabled || clickedBtn.getAttribute('aria-disabled') === 'true') {
        return { accepted: true, reason: 'button_disabled' };
      }
    }
    // 3. New progress bar / spinner appeared
    if (countBusyIndicators() > initialBusyCount) {
      return { accepted: true, reason: 'progressbar_appeared' };
    }
    // 4. New image/video element already appeared
    if (snapshotExistingMedia().size > initialMediaCount) {
      return { accepted: true, reason: 'media_count_increased' };
    }
    return { accepted: false, reason: 'still_waiting' };
  }

  async function autoSubmitPrompt(promptEl, jobPrompt, baselineUrls) {
    const initialPromptLen = getPromptValue(promptEl).trim().length;
    const initialBusyCount = countBusyIndicators();
    const initialMediaCount = baselineUrls.size;
    let lastSubmitInfo = 'Chưa bấm';

    // Stage 1: Score all submit candidates and perform full human-like pointer/mouse click on #1
    const candidates1 = findSubmitCandidates(promptEl);
    if (candidates1.length > 0) {
      const top = candidates1[0];
      lastSubmitInfo = top.label;
      setHud('Đang tự động bấm nút Gửi trên Flow...', 'Nút [' + top.label + '] (score ' + top.score + ')', true, false);
      realClick(top.el);
      await sleep(1400);
      const check1 = checkSubmissionAccepted(promptEl, initialPromptLen, initialBusyCount, initialMediaCount, top.el);
      if (check1.accepted) return { confirmed: true, submitInfo: top.label + ' (' + check1.reason + ')' };
    }

    // Stage 2: Focus prompt + Enter / Ctrl+Enter / form.requestSubmit()
    setHud('Thử gửi bằng phím Enter trên Google Flow...', 'Tự động thử cách 2/4...', true, false);
    fireEnterKey(promptEl, false);
    await sleep(900);
    const check2a = checkSubmissionAccepted(promptEl, initialPromptLen, initialBusyCount, initialMediaCount, null);
    if (check2a.accepted) return { confirmed: true, submitInfo: 'Enter (' + check2a.reason + ')' };

    const form = promptEl.closest ? promptEl.closest('form') : null;
    if (form && typeof form.requestSubmit === 'function') {
      try {
        form.requestSubmit();
      } catch {
        // ignore
      }
      await sleep(900);
      const check2b = checkSubmissionAccepted(promptEl, initialPromptLen, initialBusyCount, initialMediaCount, null);
      if (check2b.accepted) return { confirmed: true, submitInfo: 'FormSubmit (' + check2b.reason + ')' };
    }

    // Stage 3: Request tab focus, re-sync prompt input event, then click top candidate + Ctrl+Enter
    setHud('Đang kích hoạt tab Flow & gửi lại lệnh...', 'Tự động thử cách 3/4...', true, false);
    await chrome.runtime.sendMessage({ type: 'FLOW_FOCUS_FOR_SUBMIT' }).catch(() => {});
    await sleep(350);
    if (getPromptValue(promptEl).trim().length < Math.min(10, jobPrompt.trim().length)) {
      await fillPrompt(promptEl, jobPrompt);
    }
    const candidates3 = findSubmitCandidates(promptEl);
    if (candidates3.length > 0) {
      const top3 = candidates3[0];
      lastSubmitInfo = top3.label;
      realClick(top3.el);
      await sleep(1200);
      const check3a = checkSubmissionAccepted(promptEl, initialPromptLen, initialBusyCount, initialMediaCount, top3.el);
      if (check3a.accepted) return { confirmed: true, submitInfo: top3.label + ' (' + check3a.reason + ')' };
    }
    fireEnterKey(promptEl, true);
    await sleep(1000);
    const check3b = checkSubmissionAccepted(promptEl, initialPromptLen, initialBusyCount, initialMediaCount, null);
    if (check3b.accepted) return { confirmed: true, submitInfo: 'Ctrl+Enter (' + check3b.reason + ')' };

    // Stage 4: Try 2nd-ranked candidate button inside the composer (if distinct from #1)
    if (candidates3.length > 1) {
      const second = candidates3[1];
      lastSubmitInfo = second.label;
      setHud('Thử nút gửi dự phòng [' + second.label + ']...', 'Tự động thử cách 4/4...', true, false);
      realClick(second.el);
      await sleep(1300);
      const check4 = checkSubmissionAccepted(promptEl, initialPromptLen, initialBusyCount, initialMediaCount, second.el);
      if (check4.accepted) return { confirmed: true, submitInfo: second.label + ' (' + check4.reason + ')' };
    }

    return { confirmed: false, submitInfo: lastSubmitInfo };
  }

  async function runFlowJobOnPage(job) {
    if (!isFlowPageUrl()) {
      return {
        ok: false,
        error:
          'Tab hiện tại (' +
          location.hostname +
          ') không phải trang Google Flow (labs.google / flow.google). Hãy mở tab Google Flow và không gắn nhầm tab App.',
      };
    }

    activeJobRef = job;
    setHud(
      'Đang chạy [' + job.taskCode + '] · ' + (job.kind === 'image' ? 'Tạo Ảnh Flow' : 'Tạo Video Veo'),
      'Phiên ' + job.sessionId + ' — Đang tìm khung nhập prompt...',
      true,
      false
    );

    let promptEl = await waitForPromptInput(3500);
    if (!promptEl) {
      setHud('[' + job.taskCode + '] Đang tự mở dự án Google Flow...', 'Tìm nút New project / Dự án mới...', true, false);
      promptEl = await tryAutoEnterFlowProject();
    }

    if (promptEl) {
      await trySwitchFlowMode(job.kind);
      promptEl = (await waitForPromptInput(1500)) || promptEl;
    }

    if (!promptEl) {
      const diagUrl = location.hostname + location.pathname.slice(0, 48);
      const editablesCount = queryAllDeep('textarea, [contenteditable], [role="textbox"], input[type="text"]').length;
      const errMsg =
        'Không tìm thấy ô nhập prompt trên tab Flow (' +
        diagUrl +
        ', inputs=' +
        editablesCount +
        '). Hãy mở sẵn 1 dự án (New project) trên Google Flow, đảm bảo thấy khung nhập mô tả ở đáy màn hình rồi bấm Chạy lại.';
      setHud('Chưa thấy ô nhập prompt [' + job.taskCode + ']', 'URL: ' + diagUrl + ' — Hãy vào trong Dự án mới trên Flow.', false, false);
      activeJobRef = null;
      return {
        ok: false,
        error: errMsg,
      };
    }

    if (job.referenceImages && job.referenceImages.length > 0) {
      setHud(
        '[' + job.taskCode + '] Đang nạp ' + job.referenceImages.length + ' ảnh tham chiếu...',
        'Đang tải ảnh khóa nhân vật / keyframe lên Flow',
        true,
        false
      );
      await tryAttachReferenceImages(job.referenceImages);
    }

    const baselineUrls = snapshotExistingMedia();

    setHud('[' + job.taskCode + '] Đang điền prompt vào Google Flow...', job.prompt.slice(0, 90) + '...', true, false);
    await fillPrompt(promptEl, job.prompt);

    const submitOutcome = await autoSubmitPrompt(promptEl, job.prompt, baselineUrls);
    if (submitOutcome.confirmed) {
      chrome.runtime.sendMessage({ type: 'FLOW_SUBMIT_CONFIRMED' }).catch(() => {});
    }

    const maxWaitMs = job.kind === 'image' ? 180_000 : 360_000;
    const startedAt = Date.now();

    const waitPromise = new Promise((resolve) => {
      manualResolveFn = resolve;
      const timer = setInterval(async () => {
        const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
        if (submitOutcome.confirmed) {
          setHud(
            '[' + job.taskCode + '] Google Flow đang render (' + elapsedSec + 's)...',
            'Đã gửi tự động [' + submitOutcome.submitInfo + ']. Sẽ tự bắt ' + (job.kind === 'image' ? 'ảnh' : 'video MP4') + ' khi xong.',
            true,
            false
          );
        } else {
          setHud(
            '[' + job.taskCode + '] Chờ Flow render (' + elapsedSec + 's)...',
            'Đã điền prompt & thử [' + submitOutcome.submitInfo + ']. Nếu Flow chưa chạy, hãy bấm nút "Ghi nhớ nút Gửi" dưới đây 1 lần rồi bấm Gửi trên Flow.',
            true,
            true
          );
        }

        const found = await captureLatestMedia(job.kind, baselineUrls);
        if (found && found.ok) {
          clearInterval(timer);
          manualResolveFn = null;
          resolve(found);
          return;
        }
        if (Date.now() - startedAt > maxWaitMs) {
          clearInterval(timer);
          manualResolveFn = null;
          resolve({
            ok: false,
            error: 'Quá thời gian chờ Google Flow render (' + Math.round(maxWaitMs / 1000) + 's).',
          });
        }
      }, 3000);
    });

    const outcome = await waitPromise;
    activeJobRef = null;
    if (outcome?.ok) {
      setHud('Đã hoàn tất [' + job.taskCode + ']!', 'Đang đẩy tệp về Trung Tâm Điều Phối AI...', false, false);
    } else {
      setHud('Tác vụ [' + job.taskCode + '] chưa hoàn tất', outcome?.error || '', false, false);
    }
    return outcome;
  }

  if (isFlowPageUrl()) {
    ensureHud();
    chrome.runtime.sendMessage({ type: 'FLOW_TAB_READY', url: location.href }).catch(() => {});
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'FLOW_PING') {
      ensureHud();
      sendResponse({ ok: true, url: location.href });
      return true;
    }
    if (msg?.type === 'FLOW_INSPECT') {
      ensureHud();
      const promptEl = findPromptInput();
      sendResponse({
        ok: true,
        url: location.href,
        title: document.title,
        hasPromptInput: Boolean(promptEl),
        promptTag: promptEl ? promptEl.tagName : '',
      });
      return true;
    }
    if (msg?.type === 'FLOW_RUN_JOB' && msg.job) {
      void runFlowJobOnPage(msg.job).then((res) => sendResponse(res));
      return true;
    }
  });
})();
`;

  const popupHtml = `<!doctype html>
<html lang="vi">
<head>
  <meta charset="utf-8" />
  <title>Google Flow Auto-Bridge</title>
  <style>
    body { width: 364px; margin: 0; padding: 14px; font-family: system-ui, -apple-system, sans-serif; background: #0a0f1e; color: #e2e8f0; font-size: 12px; }
    h1 { margin: 0 0 8px; font-size: 14px; color: #22d3ee; display: flex; justify-content: space-between; align-items: center; }
    .badge { font-size: 10px; padding: 2px 7px; border-radius: 6px; font-weight: 700; }
    .on { background: rgba(16,185,129,0.2); color: #34d399; border: 1px solid rgba(16,185,129,0.45); }
    .off { background: rgba(244,63,94,0.2); color: #fb7185; border: 1px solid rgba(244,63,94,0.45); }
    .warn { display: none; margin-bottom: 8px; padding: 8px 10px; border-radius: 8px; background: rgba(245,158,11,0.16); border: 1px solid rgba(245,158,11,0.5); color: #fde68a; font-size: 11px; line-height: 1.4; }
    .warn button { margin-top: 6px; width: 100%; background: #d97706; color: white; }
    label { display: block; margin-top: 8px; font-weight: 600; color: #94a3b8; font-size: 11px; }
    input[type="text"] { width: 100%; box-sizing: border-box; margin-top: 4px; padding: 7px 9px; border-radius: 8px; border: 1px solid #334155; background: #111827; color: #f8fafc; font-size: 11px; }
    .row { display: flex; gap: 6px; margin-top: 8px; }
    button { flex: 1; padding: 8px 10px; border-radius: 8px; border: none; font-weight: 700; font-size: 11px; cursor: pointer; }
    .primary { background: #0891b2; color: white; }
    .emerald { background: #059669; color: white; }
    .secondary { background: #1e293b; color: #e2e8f0; border: 1px solid #334155; }
    .status { margin-top: 10px; padding: 8px 10px; border-radius: 8px; background: #111827; border: 1px solid #1e293b; font-size: 11px; line-height: 1.45; white-space: pre-line; word-break: break-word; }
    .chk { display: flex; align-items: center; gap: 6px; margin-top: 10px; cursor: pointer; }
  </style>
</head>
<body>
  <h1>
    <span>Flow Auto-Bridge v${FLOW_BRIDGE_LATEST_VERSION}</span>
    <span id="connBadge" class="badge off">Đang kiểm tra</span>
  </h1>
  <div id="staleWarn" class="warn">
    <div>Phát hiện Service Worker đang giữ bản cũ. Hãy bấm nút dưới để nạp bản v${FLOW_BRIDGE_LATEST_VERSION} ngay:</div>
    <button id="reloadExtBtn" type="button">Nạp lại tiện ích v${FLOW_BRIDGE_LATEST_VERSION} ngay</button>
  </div>
  <label>Địa chỉ App (Trung Tâm Điều Phối AI)</label>
  <input id="appUrl" type="text" placeholder="http://127.0.0.1:3000 hoặc https://..." />
  <label>Bridge Token</label>
  <input id="token" type="text" placeholder="fb_..." />
  <label class="chk">
    <input id="autoRun" type="checkbox" checked />
    <span>Tự động nhận &amp; chạy tác vụ Google Flow (Ảnh + Video)</span>
  </label>
  <div class="row">
    <button id="saveBtn" class="primary">Lưu &amp; Kết nối</button>
    <button id="openFlowBtn" class="secondary">Mở Google Flow</button>
  </div>
  <div class="row">
    <button id="pinTabBtn" class="secondary">Gắn tab hiện tại làm Flow</button>
    <button id="runNowBtn" class="emerald">Chạy ngay</button>
  </div>
  <div id="statusBox" class="status">Đang kết nối tới App...</div>
  <script src="config.js"></script>
  <script src="popup.js"></script>
</body>
</html>
`;

  const popupJs = `const STORAGE_KEY = 'flow_bridge_settings_v1';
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
    box.textContent = lines.join('\\n');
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
  const appUrl = document.getElementById('appUrl').value.trim().replace(/\\/+$/, '');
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
        '" vì đây KHÔNG phải trang Google Flow!\\nHãy bấm "Mở Google Flow" hoặc chuyển sang tab labs.google/fx/tools/flow trước rồi mới bấm lại.';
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
`;

  const readmeTxt = `HƯỚNG DẪN CÀI ĐẶT GOOGLE FLOW AUTO-BRIDGE v${FLOW_BRIDGE_LATEST_VERSION} (CHROME EXTENSION)
====================================================================

Gói Extension này đã tự động cấu hình sẵn:
- App URL: ${cleanUrl}
- Bridge Token: ${cfg.token}

CÁCH CÀI / CẬP NHẬT TRONG 30 GIÂY:
1. Giải nén tệp ZIP này thành một thư mục trên máy tính (nếu đã cài bản cũ, hãy giải nén đè hoặc xóa bản cũ).
2. Mở trình duyệt Chrome đã đăng nhập tài khoản Google Flow (labs.google/fx/tools/flow).
3. Truy cập: chrome://extensions
4. Bật công tắc "Developer mode" (Chế độ dành cho nhà phát triển) ở góc trên bên phải.
5. Bấm "Load unpacked" (Tải tiện ích đã giải nén) và chọn thư mục vừa giải nén (hoặc bấm nút Tải lại ↻ nếu giải nén đè).
6. Mở tab https://labs.google/fx/tools/flow → bấm "New project" (Dự án mới) để thấy khung nhập prompt ở đáy màn hình.
7. Quay lại App → Trung Tâm Điều Phối AI → Chọn nguồn "Google Flow · Veo" và bấm Chạy!
`;

  return {
    'manifest.json': manifestJson,
    'config.js': configJs,
    'background.js': backgroundJs,
    'content.js': contentJs,
    'popup.html': popupHtml,
    'popup.js': popupJs,
    'README_CAI_DAT.txt': readmeTxt,
  };
}

export function writeFlowBridgeExtensionToWorkspace(appUrl: string): string {
  const files = buildFlowBridgeExtensionFiles(appUrl);
  ensureDir(EXTENSION_EXPORT_DIR);
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(EXTENSION_EXPORT_DIR, name), content, 'utf8');
  }
  return EXTENSION_EXPORT_DIR;
}
