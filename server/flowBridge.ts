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

export const FLOW_BRIDGE_LATEST_VERSION = '2.2.4';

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

const HEARTBEAT_TTL_MS = 75_000;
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

export const MOTION_FLOW_DIRECT_SESSION_ID = 'MOTION_TRANSFER_DIRECT';

interface PendingDirectFlowJob {
  job: FlowBridgeClaimedJob;
  claimed: boolean;
  claimedAt?: number;
  createdAt: number;
  resolve: (buf: Buffer) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

const directFlowQueue = new Map<string, PendingDirectFlowJob>();

export function countPendingDirectFlowJobs(): number {
  let c = 0;
  for (const item of directFlowQueue.values()) {
    if (!item.claimed) c += 1;
  }
  return c;
}

export function enqueueDirectFlowVideoJob(params: {
  prompt: string;
  durationSec: number;
  aspectRatio: '9:16' | '16:9' | '1:1';
  sceneIndex: number;
  referenceImages: FlowBridgeClaimedJob['referenceImages'];
}): Promise<Buffer> {
  if (!isFlowBridgeOnline()) {
    throw new Error(
      'Chrome Extension Google Flow Auto-Bridge chưa kết nối. Hãy mở trình duyệt Chrome với tab flow.google / labs.google và bật Extension.'
    );
  }
  if (!flowTabReady) {
    throw new Error(
      'Extension đã kết nối nhưng chưa thấy tab Google Flow (flow.google / labs.google). Hãy mở 1 tab Google Flow rồi thử lại.'
    );
  }
  const taskCode = `MT-VID-${params.sceneIndex}-${Date.now().toString(36)}`;
  const jobId = `fbj_mt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const clampedDur = Math.max(4, Math.min(8, Math.round(params.durationSec || 5)));

  const job: FlowBridgeClaimedJob = {
    jobId,
    sessionId: MOTION_FLOW_DIRECT_SESSION_ID,
    sessionTitle: 'Video Motion Transfer (Miễn phí qua Google Flow)',
    taskCode,
    kind: 'video',
    sceneIndex: params.sceneIndex,
    sceneTitle: `Motion Segment #${params.sceneIndex}`,
    aspectRatio: params.aspectRatio,
    durationSec: clampedDur,
    prompt: params.prompt,
    referenceImages: params.referenceImages.slice(0, 4),
  };

  return new Promise<Buffer>((resolve, reject) => {
    const timer = setTimeout(() => {
      directFlowQueue.delete(taskCode);
      if (activeLease && activeLease.sessionId === MOTION_FLOW_DIRECT_SESSION_ID && activeLease.taskCode === taskCode) {
        activeLease = null;
      }
      reject(new Error(`Google Flow quá thời gian phản hồi cho đoạn #${params.sceneIndex} (8 phút).`));
    }, 8 * 60_000);

    directFlowQueue.set(taskCode, {
      job,
      claimed: false,
      createdAt: Date.now(),
      resolve,
      reject,
      timer,
    });
    pushBridgeLog('info', `Motion Transfer đã đưa đoạn #${params.sceneIndex} [${taskCode}] vào hàng chờ Google Flow.`, {
      sessionId: MOTION_FLOW_DIRECT_SESSION_ID,
      taskCode,
    });
  });
}

export function claimPendingDirectFlowJob(workerId?: string): FlowBridgeClaimedJob | null {
  expireStaleLease();
  if (activeLease) return null;
  for (const entry of directFlowQueue.values()) {
    if (entry.claimed) continue;
    entry.claimed = true;
    entry.claimedAt = Date.now();
    activeLease = {
      jobId: entry.job.jobId,
      sessionId: MOTION_FLOW_DIRECT_SESSION_ID,
      taskCode: entry.job.taskCode,
      kind: 'video',
      claimedAt: Date.now(),
      expiresAt: Date.now() + JOB_LEASE_TTL_MS,
      workerId: String(workerId || 'chrome-ext').slice(0, 64),
    };
    pushBridgeLog('info', `Google Flow Extension đã nhận tác vụ Motion Transfer [${entry.job.taskCode}].`, {
      sessionId: MOTION_FLOW_DIRECT_SESSION_ID,
      taskCode: entry.job.taskCode,
    });
    return entry.job;
  }
  return null;
}

export function resolveDirectFlowJob(taskCode: string, buffer: Buffer): boolean {
  const entry = directFlowQueue.get(taskCode);
  if (!entry) return false;
  clearTimeout(entry.timer);
  directFlowQueue.delete(taskCode);
  markFlowBridgeJobDone('video', MOTION_FLOW_DIRECT_SESSION_ID, taskCode, buffer.byteLength);
  entry.resolve(buffer);
  return true;
}

export function rejectDirectFlowJob(taskCode: string, error: string): boolean {
  const entry = directFlowQueue.get(taskCode);
  if (!entry) return false;
  clearTimeout(entry.timer);
  directFlowQueue.delete(taskCode);
  markFlowBridgeJobFailed(MOTION_FLOW_DIRECT_SESSION_ID, taskCode, error);
  entry.reject(new Error(error || 'Google Flow gặp lỗi khi tạo đoạn video.'));
  return true;
}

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
    pendingJobsCount: (state ? countPendingFlowJobs(state) : 0) + countPendingDirectFlowJobs(),
    stats: { ...bridgeStats },
    recentLogs: bridgeLogs.slice(0, 20),
  };
}

export function claimNextFlowBridgeJob(params: {
  state: CoordinationCenterState;
  workerId?: string;
  preferKind?: 'image' | 'video';
  allowRecoverError?: boolean;
  loadArtifactDataUrl: (sessionId: string, fileName?: string) => string | undefined;
}): FlowBridgeClaimedJob | null {
  expireStaleLease();
  if (activeLease && !params.allowRecoverError) {
    return null;
  }

  const orderedSessions = [...params.state.sessions].reverse();
  let picked: { session: CoordinationSession; task: CoordinationTaskRow; kind: 'image' | 'video' } | null = null;

  const findCandidateInSessions = (allowedStatuses: Array<'CHO_NHAP_FLOW' | 'LOI'>) => {
    for (const session of orderedSessions) {
      if (session.status === 'HOAN_THANH') continue;
      const runnable = session.tasks.filter((task) => {
        if (task.videoSourceLock !== 'google_flow') return false;
        if (!allowedStatuses.includes(task.status as 'CHO_NHAP_FLOW' | 'LOI')) return false;
        if (!task.taskCode.includes('-IMG-') && !task.taskCode.includes('-VID-')) return false;
        return task.dependsOnTaskCodes.every((depCode) => {
          const dep = session.tasks.find((x) => x.taskCode === depCode);
          return dep?.status === 'HOAN_THANH';
        });
      });
      if (runnable.length === 0) continue;

      let chosenTask: CoordinationTaskRow | undefined;
      if (params.preferKind === 'video') {
        chosenTask = runnable.find((t) => t.taskCode.includes('-VID-'));
      } else if (params.preferKind === 'image') {
        chosenTask = runnable.find((t) => t.taskCode.includes('-IMG-'));
      }
      if (!chosenTask) {
        const readyVideo = runnable.find((t) => t.taskCode.includes('-VID-'));
        chosenTask = readyVideo || runnable[0];
      }
      return {
        session,
        task: chosenTask,
        kind: (chosenTask.taskCode.includes('-IMG-') ? 'image' : 'video') as 'image' | 'video',
      };
    }
    return null;
  };

  // Priority pass: finish ready -VID- right after its -IMG- (Scene 1 IMG -> Scene 1 VID -> Scene 2 IMG -> ...)
  picked = findCandidateInSessions(['CHO_NHAP_FLOW']);
  if (!picked && params.allowRecoverError) {
    picked = findCandidateInSessions(['LOI']);
  }

  if (!picked) return null;

  const { session, task, kind } = picked;
  const scene =
    session.scenes.find((sc) => sc.sceneId === task.sceneId || sc.sceneIndex === task.sceneIndex) ||
    session.scenes[0];

  const isConsolidatedStory = task.taskCode.includes('-VID-STORY');
  const referenceImages: FlowBridgeClaimedJob['referenceImages'] = [];
  if (kind === 'video' && !isConsolidatedStory) {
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

  const allCharRefs = session.references.filter((r) => r.kind === 'character');
  let sceneCharRefs = allCharRefs;
  if (!isConsolidatedStory && allCharRefs.length > 1 && scene) {
    if (Array.isArray(scene.selectedCharacterIds) && scene.selectedCharacterIds.length > 0) {
      const idSet = new Set(scene.selectedCharacterIds.map((id) => String(id).trim()).filter(Boolean));
      const matchedById = allCharRefs.filter(
        (r) => (r.characterId && idSet.has(String(r.characterId).trim())) || idSet.has(String(r.refId).trim())
      );
      if (matchedById.length > 0) {
        sceneCharRefs = matchedById;
      }
    } else {
      const normalizeMatch = (s: string) =>
        String(s || '')
          .normalize('NFD')
          .replace(/[\u0300-\u036f]/g, '')
          .replace(/đ/g, 'd')
          .replace(/Đ/g, 'D')
          .toLowerCase();
      const corpus = normalizeMatch(
        [scene.charactersInScene, scene.dialogue, scene.actionDetail, scene.imagePrompt, scene.videoPrompt].join(' | ')
      );
      const matchedByText = allCharRefs.filter((r, idx) => {
        const cleanName = normalizeMatch(r.name || '').trim();
        if (cleanName && cleanName.length >= 2 && corpus.includes(cleanName)) return true;
        return new RegExp(`(?:^|\\b)(?:char|character|nhan\\s*vat|nv)[_\\s#-]*${idx + 1}(?:\\b|$)`, 'i').test(corpus);
      });
      if (matchedByText.length > 0) {
        sceneCharRefs = matchedByText;
      }
    }
  }

  for (const ref of sceneCharRefs) {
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

  const rawDurationSec = Number(scene?.durationSec || 6);
  const effectiveDurationSec =
    kind === 'video' ? Math.max(4, Math.min(8, Math.round(rawDurationSec))) : rawDurationSec;

  let jobPrompt =
    task.flowPrompt || scene?.videoPrompt || scene?.imagePrompt || scene?.actionDetail || task.title;
  if (kind === 'video' && !isConsolidatedStory && jobPrompt) {
    // Google Flow default Veo 3.1 - Lite supports max 8s per clip; rescale any >8s timestamps/durations
    const matches = Array.from(jobPrompt.matchAll(/(\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds|giây)\b/gi));
    let maxTs = 0;
    for (const m of matches) {
      const v = Number(m[1]);
      if (Number.isFinite(v) && v > maxTs && v <= 30) maxTs = v;
    }
    if (maxTs > 8) {
      const scale = effectiveDurationSec / maxTs;
      jobPrompt = jobPrompt.replace(/(\d+(?:\.\d+)?)\s*(s|sec|secs|seconds|giây)\b/gi, (full, numStr, unit) => {
        const val = Number(numStr);
        if (!Number.isFinite(val) || val <= 0 || val > 30) return full;
        const scaled = Math.min(8, Number((val * scale).toFixed(1)));
        const formatted = Number.isInteger(scaled) && !numStr.includes('.') ? String(scaled) : scaled.toFixed(1);
        return `${formatted}${unit === 's' ? 's' : ` ${unit}`}`;
      });
    }
    jobPrompt = jobPrompt.replace(/\b0:(?:09|1[0-5])\b/g, `0:0${effectiveDurationSec}`);
  }

  return {
    jobId,
    sessionId: session.sessionId,
    sessionTitle: session.title,
    taskCode: task.taskCode,
    kind,
    sceneIndex: scene?.sceneIndex || task.sceneIndex || 1,
    sceneTitle: scene?.title || task.title,
    aspectRatio: session.aspectRatio,
    durationSec: effectiveDurationSec,
    prompt: jobPrompt,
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
      permissions: ['storage', 'alarms', 'tabs', 'scripting', 'activeTab', 'webRequest', 'downloads'],
      host_permissions: [
        'https://*/*',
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
        'https://*.googlevideo.com/*',
        'https://*.gvt1.com/*',
        'https://*.google.com/*',
        'https://*.gstatic.com/*',
        'http://localhost/*',
        'http://127.0.0.1/*',
        'http://*/*',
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
  silentMode: true,
  pollIntervalSec: 5,
  version: ${JSON.stringify(FLOW_BRIDGE_LATEST_VERSION)}
};
`;

  const backgroundJs = `importScripts('config.js');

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
      /\\.(mp4|webm|mov)(\\?|$)/i.test(lower) ||
      (k.includes('video') && (lower.includes('storage.googleapis.com') || lower.includes('googleusercontent.com') || lower.includes('fife')))
    ) {
      if (lower.includes('mime=audio')) return null;
      return 'video';
    }
    if (
      lower.includes('ai-sandbox-imagefx') ||
      lower.includes('imagefx') ||
      /\\.(png|jpe?g|webp)(\\?|$)/i.test(lower) ||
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
                  const cleaned = txt.replace(/^\\)\\]\\}'\\s*/, '');
                  const parsed = JSON.parse(cleaned);
                  scanObj(parsed, '', 0);
                } catch {
                  // regex fallback for non-JSON / streamed frames
                  const matches = txt.match(/https:\\/\\/storage\\.googleapis\\.com\\/[^"'\\\\\\s<>]+/g) || [];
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
            const cleaned = this.responseText.replace(/^\\)\\]\\}'\\s*/, '');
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
  const u = String(d.appUrl || '').trim().replace(/\\/+$/, '');
  const t = String(d.token || '').trim();
  return u && t ? u + '|' + t : '';
}

async function getSettings() {
  const res = await chrome.storage.local.get(STORAGE_KEY);
  const saved = res[STORAGE_KEY] || {};
  const d = self.DEFAULT_FLOW_BRIDGE_CONFIG || {};
  const defUrl = String(d.appUrl || '').trim().replace(/\\/+$/, '');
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
    appUrl: (saved.appUrl || defUrl || '').trim().replace(/\\/+$/, ''),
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
  const cleanUrl = String(appUrl || '').trim().replace(/\\/+$/, '');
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
    const cu = String(u || '').trim().replace(/\\/+$/, '');
    const ct = String(t || '').trim();
    if (!cu || !ct) return;
    if (!candidates.some((c) => c.appUrl === cu && c.token === ct)) {
      candidates.push({ appUrl: cu, token: ct });
    }
  };
  pushCand(cfg.appUrl, cfg.token);
  if (/^http:\\/\\/127\\.0\\.0\\.1(:\\d+)?$/i.test(cfg.appUrl)) {
    pushCand(cfg.appUrl.replace('127.0.0.1', 'localhost'), cfg.token);
  } else if (/^http:\\/\\/localhost(:\\d+)?$/i.test(cfg.appUrl)) {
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
          /\\.(mp4|webm|mov)(\\?|$)/i.test(lower) ||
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
        /\\.(mp4|webm|mov)(\\?|$)/i.test(lower) ||
        /\\.(mp4|webm|mov)$/i.test(fname) ||
        lower.includes('videofx');
      const isImage =
        mime.startsWith('image/') ||
        /\\.(png|jpe?g|webp)(\\?|$)/i.test(lower) ||
        /\\.(png|jpe?g|webp)$/i.test(fname) ||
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
`;

  const contentJs = `(() => {
  if (window.__FLOW_AUTO_BRIDGE_LOADED_V220__) return;
  window.__FLOW_AUTO_BRIDGE_LOADED_V220__ = true;
  window.__FLOW_AUTO_BRIDGE_LOADED_V211__ = true;
  window.__FLOW_AUTO_BRIDGE_LOADED_V210__ = true;
  window.__FLOW_AUTO_BRIDGE_LOADED_V200__ = true;
  window.__FLOW_AUTO_BRIDGE_LOADED_V141__ = true;
  window.__FLOW_AUTO_BRIDGE_LOADED_V140__ = true;
  window.__FLOW_AUTO_BRIDGE_LOADED_V131__ = true;
  window.__FLOW_AUTO_BRIDGE_LOADED_V13__ = true;
  window.__FLOW_AUTO_BRIDGE_LOADED__ = true;

  const LEARNED_SUBMIT_KEY = 'flow_bridge_learned_submit_v1';
  const HUD_POS_KEY = 'flow_bridge_hud_pos_v1';

  let hudEl = null;
  let hudBodyEl = null;
  let hudToggleBtn = null;
  let hudStatusEl = null;
  let hudSubEl = null;
  let hudCaptureBtn = null;
  let hudLearnBtn = null;
  let hudCollapsed = false;
  let activeJobRef = null;
  let activeJobRunning = false;
  let activeJobStartedAtMs = 0;
  let activeBaselineUrlsRef = new Set();
  let manualResolveFn = null;
  let isLearningSubmit = false;
  let learnedSubmitCache = null;
  const apiCapturedMedia = [];

  function normalizeMediaUrl(u) {
    if (!u || typeof u !== 'string') return '';
    try {
      if (u.startsWith('https://') || u.startsWith('http://')) {
        const parsed = new URL(u);
        if (parsed.searchParams.has('range')) {
          parsed.searchParams.delete('range');
          return parsed.toString();
        }
      }
    } catch {
      // keep raw
    }
    return u;
  }

  function recordApiCapturedMedia(kind, url, mimeType) {
    const clean = normalizeMediaUrl(url);
    if (!clean || (!clean.startsWith('https://') && !clean.startsWith('http://'))) return;
    const entry = {
      kind: kind === 'image' ? 'image' : 'video',
      url: clean,
      mimeType: mimeType || (kind === 'image' ? 'image/png' : 'video/mp4'),
      at: Date.now(),
    };
    const existingIdx = apiCapturedMedia.findIndex((x) => x.url === clean);
    if (existingIdx >= 0) apiCapturedMedia.splice(existingIdx, 1);
    apiCapturedMedia.unshift(entry);
    if (apiCapturedMedia.length > 80) apiCapturedMedia.length = 80;

    if (
      activeJobRef &&
      activeJobRunning &&
      manualResolveFn &&
      activeJobRef.kind === entry.kind &&
      !activeBaselineUrlsRef.has(clean) &&
      !activeBaselineUrlsRef.has(url) &&
      Date.now() - activeJobStartedAtMs >= 3000
    ) {
      const fn = manualResolveFn;
      manualResolveFn = null;
      fn({ ok: true, mediaUrl: clean, mimeType: entry.mimeType, source: 'api-sniffer' });
    }
  }

  window.addEventListener('message', (ev) => {
    try {
      const data = ev && ev.data;
      if (!data || data.__FLOW_BRIDGE_API_MEDIA__ !== true || typeof data.url !== 'string') return;
      recordApiCapturedMedia(data.kind, data.url, data.mimeType);
    } catch {
      // ignore
    }
  });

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

  function safeSendRuntimeMessage(payload) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(payload, (res) => {
          const err = chrome.runtime.lastError;
          if (err) resolve({ ok: false, _err: err.message });
          else resolve(res || { ok: false });
        });
      } catch (e) {
        resolve({ ok: false, _err: String(e?.message || e) });
      }
    });
  }

  async function sendRuntimeWithRetry(payload, retries = 2) {
    let last = { ok: false };
    for (let i = 0; i <= retries; i += 1) {
      last = await safeSendRuntimeMessage(payload);
      if (last && !last._err) return last;
      await sleep(700);
    }
    return last;
  }

  async function loadLearnedSubmitSignature() {
    try {
      const stored = await chrome.storage.local.get(LEARNED_SUBMIT_KEY);
      if (stored && stored[LEARNED_SUBMIT_KEY]) {
        learnedSubmitCache = stored[LEARNED_SUBMIT_KEY];
        return learnedSubmitCache;
      }
    } catch {
      // fallback to localStorage
    }
    try {
      const raw = localStorage.getItem(LEARNED_SUBMIT_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        learnedSubmitCache = parsed;
        try {
          await chrome.storage.local.set({ [LEARNED_SUBMIT_KEY]: parsed });
        } catch {
          // ignore
        }
        return parsed;
      }
    } catch {
      // ignore
    }
    return learnedSubmitCache;
  }

  async function saveLearnedSubmitSignature(sig) {
    learnedSubmitCache = sig;
    try {
      await chrome.storage.local.set({ [LEARNED_SUBMIT_KEY]: sig });
    } catch {
      // ignore
    }
    try {
      localStorage.setItem(LEARNED_SUBMIT_KEY, JSON.stringify(sig));
    } catch {
      // ignore
    }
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

  function loadHudPrefs() {
    try {
      const raw = localStorage.getItem(HUD_POS_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  function saveHudPrefs(patch) {
    try {
      const prev = loadHudPrefs() || {};
      localStorage.setItem(HUD_POS_KEY, JSON.stringify({ ...prev, ...patch }));
    } catch {
      // ignore
    }
  }

  function clampHudPosition(left, top) {
    if (!hudEl) return { left, top };
    const pad = 8;
    const w = hudEl.offsetWidth || 288;
    const h = hudEl.offsetHeight || 48;
    const maxL = Math.max(pad, window.innerWidth - w - pad);
    const maxT = Math.max(pad, window.innerHeight - h - pad);
    return {
      left: Math.min(Math.max(pad, Math.round(left)), maxL),
      top: Math.min(Math.max(pad, Math.round(top)), maxT),
    };
  }

  function applyHudPosition(left, top) {
    if (!hudEl) return;
    const pos = clampHudPosition(left, top);
    hudEl.style.left = pos.left + 'px';
    hudEl.style.top = pos.top + 'px';
    hudEl.style.right = 'auto';
    hudEl.style.bottom = 'auto';
    return pos;
  }

  function applyHudCollapsedState() {
    if (!hudEl || !hudBodyEl || !hudToggleBtn) return;
    hudBodyEl.style.display = hudCollapsed ? 'none' : 'block';
    hudEl.style.width = hudCollapsed ? 'auto' : '288px';
    hudEl.style.padding = hudCollapsed ? '7px 10px' : '10px 12px';
    hudToggleBtn.textContent = hudCollapsed ? '+' : '−';
    hudToggleBtn.title = hudCollapsed ? 'Mở rộng bảng trạng thái' : 'Thu gọn bảng trạng thái';
    if (hudEl.style.left && hudEl.style.left !== 'auto') {
      const curL = parseFloat(hudEl.style.left) || 16;
      const curT = parseFloat(hudEl.style.top) || 68;
      applyHudPosition(curL, curT);
    }
  }

  function ensureHud() {
    if (hudEl && document.body && document.body.contains(hudEl)) return;
    if (!document.body) return;
    const oldHud = document.getElementById('n3on-flow-bridge-hud');
    if (oldHud) oldHud.remove();

    const prefs = loadHudPrefs();
    hudCollapsed = Boolean(prefs && prefs.collapsed);

    hudEl = document.createElement('div');
    hudEl.id = 'n3on-flow-bridge-hud';
    hudEl.style.cssText = [
      'position:fixed',
      'top:68px',
      'right:16px',
      'z-index:2147483647',
      'width:288px',
      'padding:10px 12px',
      'border-radius:12px',
      'background:rgba(10,14,28,0.92)',
      'color:#e2e8f0',
      'font-family:system-ui,-apple-system,sans-serif',
      'font-size:12px',
      'border:1px solid rgba(34,211,238,0.45)',
      'box-shadow:0 10px 28px rgba(0,0,0,0.45)',
      'backdrop-filter:blur(8px)',
    ].join(';');

    const header = document.createElement('div');
    header.style.cssText = [
      'display:flex',
      'align-items:center',
      'justify-content:space-between',
      'gap:8px',
      'cursor:grab',
      'user-select:none',
      'touch-action:none',
    ].join(';');
    header.title = 'Kéo thả để di chuyển vị trí bất kỳ trên màn hình';

    const titleWrap = document.createElement('div');
    titleWrap.style.cssText = 'display:flex;align-items:center;gap:6px;font-weight:700;color:#22d3ee;font-size:11.5px;white-space:nowrap;';

    const grip = document.createElement('span');
    grip.textContent = '⋮⋮';
    grip.style.cssText = 'color:#64748b;font-size:13px;letter-spacing:-1px;line-height:1;';

    const titleText = document.createElement('span');
    titleText.textContent = 'Flow Bridge v${FLOW_BRIDGE_LATEST_VERSION}';

    titleWrap.appendChild(grip);
    titleWrap.appendChild(titleText);

    hudToggleBtn = document.createElement('button');
    hudToggleBtn.type = 'button';
    hudToggleBtn.textContent = '−';
    hudToggleBtn.style.cssText = [
      'width:22px',
      'height:22px',
      'border-radius:6px',
      'border:1px solid rgba(148,163,184,0.3)',
      'background:rgba(30,41,59,0.85)',
      'color:#e2e8f0',
      'font-weight:700',
      'font-size:13px',
      'line-height:1',
      'cursor:pointer',
      'display:flex',
      'align-items:center',
      'justify-content:center',
      'flex-shrink:0',
      'padding:0',
    ].join(';');
    hudToggleBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
    hudToggleBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      hudCollapsed = !hudCollapsed;
      applyHudCollapsedState();
      saveHudPrefs({ collapsed: hudCollapsed });
    });

    header.appendChild(titleWrap);
    header.appendChild(hudToggleBtn);

    let dragging = false;
    let dragOffsetX = 0;
    let dragOffsetY = 0;

    header.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      dragging = true;
      header.style.cursor = 'grabbing';
      const rect = hudEl.getBoundingClientRect();
      dragOffsetX = e.clientX - rect.left;
      dragOffsetY = e.clientY - rect.top;
      applyHudPosition(rect.left, rect.top);
      try {
        header.setPointerCapture(e.pointerId);
      } catch {
        // ignore
      }
      e.preventDefault();
    });

    header.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      applyHudPosition(e.clientX - dragOffsetX, e.clientY - dragOffsetY);
    });

    const endDrag = (e) => {
      if (!dragging) return;
      dragging = false;
      header.style.cursor = 'grab';
      try {
        header.releasePointerCapture(e.pointerId);
      } catch {
        // ignore
      }
      const rect = hudEl.getBoundingClientRect();
      saveHudPrefs({ left: Math.round(rect.left), top: Math.round(rect.top) });
    };
    header.addEventListener('pointerup', endDrag);
    header.addEventListener('pointercancel', endDrag);

    hudBodyEl = document.createElement('div');
    hudBodyEl.style.cssText = 'margin-top:6px;';

    hudStatusEl = document.createElement('div');
    hudStatusEl.style.cssText = 'font-weight:600;color:#f8fafc;line-height:1.35;font-size:11.5px;';
    hudStatusEl.textContent = 'Đang trực chờ lệnh từ Trung Tâm Điều Phối AI...';

    hudSubEl = document.createElement('div');
    hudSubEl.style.cssText = 'margin-top:4px;font-size:11px;color:#94a3b8;line-height:1.35;';
    hudSubEl.textContent = 'Kéo thanh tiêu đề ⋮⋮ để di chuyển bảng này sang vị trí bất kỳ.';

    hudCaptureBtn = document.createElement('button');
    hudCaptureBtn.type = 'button';
    hudCaptureBtn.textContent = 'Gửi video/ảnh mới nhất về App';
    hudCaptureBtn.style.cssText = [
      'display:block',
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
      let targetJob = activeJobRef;
      if (!targetJob) {
        const activeRes = await sendRuntimeWithRetry({ type: 'FLOW_GET_ACTIVE_JOB' }, 1);
        targetJob = activeRes?.active?.job || null;
      }

      const preferredKind = targetJob ? targetJob.kind : 'video';
      setHud(
        'Đang quét 4 lớp tìm ' + (preferredKind === 'image' ? 'ảnh' : 'video') + ' mới nhất...',
        'Quét API Flow, WebRequest, Performance & DOM...',
        true,
        false
      );

      let capturedKind = preferredKind;
      let captured = await captureLatestMedia(preferredKind, new Set(), [], 0, 0);
      if ((!captured || !captured.ok) && !targetJob) {
        capturedKind = 'image';
        captured = await captureLatestMedia('image', new Set(), [], 0, 0);
      }

      if (!captured || !captured.ok) {
        setHud(
          'Chưa thấy video/ảnh mới trên trang Flow.',
          'Mẹo: Bấm phát (Play) hoặc bấm nút Tải xuống (Download) trên video Flow — tiện ích v2.1 sẽ tự bắt và gửi về App ngay!',
          true,
          false
        );
        return;
      }

      if (manualResolveFn && targetJob) {
        const fn = manualResolveFn;
        manualResolveFn = null;
        fn(captured);
        return;
      }

      setHud(
        'Đang đẩy ' + (capturedKind === 'image' ? 'ảnh' : 'video MP4') + ' về App...',
        'Đang tải lên phân đoạn tốc độ cao (chống lỗi quá dung lượng)...',
        true,
        false
      );
      const res = await sendRuntimeWithRetry({
        type: 'MANUAL_CAPTURE_SUBMIT',
        job: targetJob || null,
        kind: capturedKind,
        dataUrl: captured.dataUrl,
        mediaUrl: captured.mediaUrl,
        mimeType: captured.mimeType,
      });
      if (res && res.ok) {
        setHud(
          'Đã gửi [' + (res.taskCode || targetJob?.taskCode || 'Flow') + '] về App thành công!',
          'App đã nhận tệp — đang tự động chuyển sang bước tiếp theo...',
          true,
          false
        );
      } else {
        setHud(
          'Chưa gửi được tệp về App',
          res?.error || res?._err || 'Hãy kiểm tra App có cảnh Flow đang chờ nhận hoặc bấm nút Download trên Flow.',
          true,
          false
        );
      }
    });

    hudLearnBtn = document.createElement('button');
    hudLearnBtn.type = 'button';
    hudLearnBtn.textContent = 'Ghi nhớ nút Gửi trên Flow (1 lần)';
    hudLearnBtn.style.cssText = [
      'display:block',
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
    hudLearnBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
    hudLearnBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (isLearningSubmit) {
        isLearningSubmit = false;
        hideLearnHighlight();
        refreshLearnButtonUi();
        setHud('Đã hủy chế độ chọn nút Gửi.', 'Bạn có thể bấm lại bất cứ lúc nào để dạy tiện ích nút Gửi.', true, true, true);
        return;
      }
      isLearningSubmit = true;
      refreshLearnButtonUi();
      setHud(
        'ĐANG HỌC: Hãy bấm 1 lần vào nút Gửi/Tạo trên Flow!',
        'Di chuột lên nút mũi tên / nút Gửi sẽ thấy viền vàng — bấm 1 lần để lưu vĩnh viễn (bấm ESC để hủy).',
        true,
        true,
        true
      );
    });

    const hudSilentBtn = document.createElement('button');
    hudSilentBtn.type = 'button';
    hudSilentBtn.textContent = 'Tách & thu nhỏ cửa sổ Flow chạy ngầm';
    hudSilentBtn.style.cssText = [
      'display:block',
      'margin-top:6px',
      'width:100%',
      'padding:6px 10px',
      'border-radius:8px',
      'border:1px solid rgba(99,102,241,0.55)',
      'background:rgba(99,102,241,0.18)',
      'color:#c7d2fe',
      'font-weight:700',
      'font-size:11px',
      'cursor:pointer',
    ].join(';');
    hudSilentBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
    hudSilentBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      void sendRuntimeWithRetry({ type: 'FLOW_MINIMIZE_TO_SILENT_WINDOW', minimize: true }, 1);
    });

    hudBodyEl.appendChild(hudStatusEl);
    hudBodyEl.appendChild(hudSubEl);
    hudBodyEl.appendChild(hudCaptureBtn);
    hudBodyEl.appendChild(hudLearnBtn);
    hudBodyEl.appendChild(hudSilentBtn);

    hudEl.appendChild(header);
    hudEl.appendChild(hudBodyEl);
    document.body.appendChild(hudEl);

    applyHudCollapsedState();
    refreshLearnButtonUi();
    if (prefs && typeof prefs.left === 'number' && typeof prefs.top === 'number') {
      applyHudPosition(prefs.left, prefs.top);
    }
  }

  let learnHighlightEl = null;
  let lastLearnedCaptureAt = 0;

  function ensureLearnHighlightEl() {
    if (learnHighlightEl && document.body && document.body.contains(learnHighlightEl)) return learnHighlightEl;
    if (!document.body) return null;
    const old = document.getElementById('n3on-flow-learn-highlight');
    if (old) old.remove();
    learnHighlightEl = document.createElement('div');
    learnHighlightEl.id = 'n3on-flow-learn-highlight';
    learnHighlightEl.style.cssText = [
      'position:fixed',
      'pointer-events:none',
      'z-index:2147483646',
      'border:3px solid #f59e0b',
      'background:rgba(245,158,11,0.18)',
      'border-radius:10px',
      'box-shadow:0 0 0 2px rgba(0,0,0,0.45)',
      'display:none',
      'transition:all 60ms ease-out',
    ].join(';');
    document.body.appendChild(learnHighlightEl);
    return learnHighlightEl;
  }

  function showLearnHighlightForEl(el, color) {
    const box = ensureLearnHighlightEl();
    if (!box || !el) return;
    try {
      const r = el.getBoundingClientRect();
      if (r.width < 8 || r.height < 8) {
        box.style.display = 'none';
        return;
      }
      box.style.left = Math.max(0, Math.round(r.left - 3)) + 'px';
      box.style.top = Math.max(0, Math.round(r.top - 3)) + 'px';
      box.style.width = Math.round(r.width + 6) + 'px';
      box.style.height = Math.round(r.height + 6) + 'px';
      if (color === 'emerald') {
        box.style.borderColor = '#10b981';
        box.style.background = 'rgba(16,185,129,0.22)';
      } else {
        box.style.borderColor = '#f59e0b';
        box.style.background = 'rgba(245,158,11,0.18)';
      }
      box.style.display = 'block';
    } catch {
      box.style.display = 'none';
    }
  }

  function hideLearnHighlight() {
    if (learnHighlightEl) learnHighlightEl.style.display = 'none';
  }

  function refreshLearnButtonUi() {
    if (!hudLearnBtn) return;
    hudLearnBtn.style.display = 'block';
    if (isLearningSubmit) {
      hudLearnBtn.textContent = 'ĐANG CHỌN — Bấm nút Gửi trên Flow (Bấm để hủy)';
      hudLearnBtn.style.background = 'rgba(239,68,68,0.28)';
      hudLearnBtn.style.borderColor = 'rgba(248,113,113,0.85)';
      hudLearnBtn.style.color = '#fecaca';
      return;
    }
    if (learnedSubmitCache) {
      const lbl = (
        learnedSubmitCache.displayLabel ||
        learnedSubmitCache.ariaLabel ||
        learnedSubmitCache.title ||
        learnedSubmitCache.text ||
        learnedSubmitCache.iconText ||
        'Nút đã lưu'
      ).slice(0, 20);
      hudLearnBtn.textContent = '✓ Đã nhớ nút Gửi (' + lbl + ') · Học lại';
      hudLearnBtn.style.background = 'rgba(16,185,129,0.20)';
      hudLearnBtn.style.borderColor = 'rgba(52,211,153,0.65)';
      hudLearnBtn.style.color = '#a7f3d0';
      return;
    }
    hudLearnBtn.textContent = 'Ghi nhớ nút Gửi trên Flow (1 lần)';
    hudLearnBtn.style.background = 'rgba(245,158,11,0.18)';
    hudLearnBtn.style.borderColor = 'rgba(245,158,11,0.55)';
    hudLearnBtn.style.color = '#fde68a';
  }

  function normalizeInlineText(str, maxLen) {
    const cleaned = String(str || '').replace(/\\s+/g, ' ').trim();
    return maxLen ? cleaned.slice(0, maxLen) : cleaned;
  }

  function isInsideHudPath(path, target) {
    if (Array.isArray(path)) {
      for (const n of path) {
        if (n && n.id === 'n3on-flow-bridge-hud') return true;
      }
    }
    return Boolean(target && target.closest && target.closest('#n3on-flow-bridge-hud'));
  }

  function resolveClickableFromEvent(ev) {
    const path = typeof ev.composedPath === 'function' ? ev.composedPath() : [];
    if (isInsideHudPath(path, ev.target)) return null;

    // 1. Strict pass across composedPath (works inside Shadow DOM!)
    for (const node of path) {
      if (!node || node.nodeType !== 1) continue;
      const tag = (node.tagName || '').toUpperCase();
      const role = (node.getAttribute ? node.getAttribute('role') || '' : '').toLowerCase();
      if (tag === 'BUTTON' || role === 'button' || (tag === 'INPUT' && (node.getAttribute('type') || '').toLowerCase() === 'submit')) {
        return node;
      }
    }

    // 2. Fallback: closest on ev.target
    if (ev.target && ev.target.closest) {
      const btn = ev.target.closest('button, [role="button"], input[type="submit"]');
      if (btn && !btn.closest('#n3on-flow-bridge-hud')) return btn;
    }

    // 3. Fallback for custom React clickable <div>/<span>/<a> icon buttons
    for (const node of path) {
      if (!node || node.nodeType !== 1) continue;
      const tag = (node.tagName || '').toUpperCase();
      if (tag === 'HTML' || tag === 'BODY' || tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'SVG' || tag === 'PATH') continue;
      if (node.isContentEditable) continue;
      try {
        const r = node.getBoundingClientRect();
        if (r.width < 16 || r.height < 16 || r.width > 320 || r.height > 110) continue;
        const cs = window.getComputedStyle(node);
        const hasInteractiveHint =
          cs.cursor === 'pointer' ||
          node.tabIndex >= 0 ||
          Boolean(node.getAttribute('aria-label')) ||
          Boolean(node.getAttribute('data-testid')) ||
          Boolean(node.querySelector && node.querySelector('svg, i, .google-symbols, .material-icons, .material-symbols-outlined'));
        if (hasInteractiveHint) return node;
      } catch {
        // ignore
      }
    }
    return null;
  }

  function buildShortCssSelector(el) {
    if (!el || el.nodeType !== 1) return '';
    try {
      if (el.id && /^[A-Za-z][A-Za-z0-9_-]{1,60}$/.test(el.id)) {
        return '#' + el.id;
      }
      const parts = [];
      let cur = el;
      for (let depth = 0; depth < 5 && cur && cur.nodeType === 1 && cur !== document.body; depth += 1) {
        const tag = cur.tagName.toLowerCase();
        const dtid = cur.getAttribute('data-testid');
        if (dtid && dtid.length <= 60 && !dtid.includes('"')) {
          parts.unshift(tag + '[data-testid="' + dtid + '"]');
          break;
        }
        const parent = cur.parentElement;
        if (!parent) {
          parts.unshift(tag);
          break;
        }
        const sameTagSiblings = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
        if (sameTagSiblings.length > 1) {
          const idx = sameTagSiblings.indexOf(cur) + 1;
          parts.unshift(tag + ':nth-of-type(' + idx + ')');
        } else {
          parts.unshift(tag);
        }
        cur = parent;
      }
      return parts.join(' > ');
    } catch {
      return '';
    }
  }

  function getButtonSvgSignature(el) {
    if (!el || !el.querySelector) return '';
    try {
      const paths = el.querySelectorAll('svg path, svg polygon, svg polyline');
      if (paths && paths.length > 0) {
        const dList = [];
        for (let i = 0; i < Math.min(paths.length, 3); i += 1) {
          const d = (paths[i].getAttribute('d') || paths[i].getAttribute('points') || '').replace(/\\s+/g, ' ').trim();
          if (d) dList.push(d.slice(0, 60));
        }
        if (dList.length > 0) return dList.join('|').slice(0, 140);
      }
      const svg = el.querySelector('svg');
      if (svg) {
        const cls = typeof svg.className === 'string' ? svg.className : svg.getAttribute('class') || '';
        const vb = svg.getAttribute('viewBox') || '';
        const name = svg.getAttribute('data-icon') || svg.getAttribute('aria-label') || '';
        return normalizeInlineText(name + ' ' + vb + ' ' + cls, 100);
      }
    } catch {
      // ignore
    }
    return '';
  }

  function getButtonIconText(el) {
    if (!el || !el.querySelector) return '';
    try {
      const iconEl = el.querySelector('i, .google-symbols, .material-icons, .material-symbols-outlined, .material-symbols-rounded');
      if (iconEl) return normalizeInlineText(iconEl.textContent, 32);
    } catch {
      // ignore
    }
    return '';
  }

  function buildLearnedSignature(target) {
    const ariaLabel = normalizeInlineText(target.getAttribute('aria-label'), 80);
    const title = normalizeInlineText(target.getAttribute('title'), 80);
    const text = normalizeInlineText(target.textContent, 64);
    const dataTestId = normalizeInlineText(target.getAttribute('data-testid'), 80);
    const type = normalizeInlineText(target.getAttribute('type'), 32);
    const id = normalizeInlineText(target.id, 64);
    const tagName = (target.tagName || 'BUTTON').toUpperCase();
    const svgPath = getButtonSvgSignature(target);
    const iconText = getButtonIconText(target);
    const cssSelector = buildShortCssSelector(target);

    const rect = target.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;

    let relToPrompt = null;
    try {
      const promptEl = findPromptInput();
      if (promptEl) {
        const pr = promptEl.getBoundingClientRect();
        relToPrompt = {
          dxFromRight: Math.round(cx - pr.right),
          dyFromBottom: Math.round(cy - pr.bottom),
          dxFromCenter: Math.round(cx - (pr.left + pr.width / 2)),
          dyFromCenter: Math.round(cy - (pr.top + pr.height / 2)),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        };
      }
    } catch {
      // ignore
    }

    const viewportRatio = {
      x: window.innerWidth > 0 ? Number((cx / window.innerWidth).toFixed(3)) : 0,
      y: window.innerHeight > 0 ? Number((cy / window.innerHeight).toFixed(3)) : 0,
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    };

    const displayLabel = ariaLabel || title || text || iconText || (svgPath ? 'Nút mũi tên SVG' : tagName);

    return {
      version: 2,
      tagName,
      id,
      dataTestId,
      ariaLabel,
      title,
      text,
      type,
      svgPath,
      iconText,
      cssSelector,
      relToPrompt,
      viewportRatio,
      displayLabel: displayLabel.slice(0, 32),
      savedAt: Date.now(),
    };
  }

  window.addEventListener('resize', () => {
    if (!hudEl || !hudEl.style.left || hudEl.style.left === 'auto') return;
    applyHudPosition(parseFloat(hudEl.style.left) || 16, parseFloat(hudEl.style.top) || 68);
  });

  function setHud(mainText, subText, _showManualBtn, _showLearnBtn, forceOverride) {
    ensureHud();
    if (isLearningSubmit && !forceOverride) return;
    if (hudStatusEl) hudStatusEl.textContent = mainText;
    if (hudSubEl && subText !== undefined) hudSubEl.textContent = subText;
    if (hudCaptureBtn) {
      hudCaptureBtn.style.display = 'block';
    }
    refreshLearnButtonUi();
  }

  window.addEventListener(
    'pointermove',
    (ev) => {
      if (!isLearningSubmit) return;
      const cand = resolveClickableFromEvent(ev);
      if (cand) showLearnHighlightForEl(cand, 'amber');
      else hideLearnHighlight();
    },
    true
  );

  window.addEventListener(
    'keydown',
    (ev) => {
      if (isLearningSubmit && ev.key === 'Escape') {
        isLearningSubmit = false;
        hideLearnHighlight();
        refreshLearnButtonUi();
        setHud('Đã hủy chọn nút Gửi.', 'Bấm lại "Ghi nhớ nút Gửi trên Flow" khi cần.', true, true, true);
      }
    },
    true
  );

  function captureLearnedSubmitFromEvent(ev) {
    if (!isLearningSubmit) return;
    if (Date.now() - lastLearnedCaptureAt < 400) return;
    const target = resolveClickableFromEvent(ev);
    if (!target) return;

    lastLearnedCaptureAt = Date.now();
    isLearningSubmit = false;
    const sig = buildLearnedSignature(target);
    showLearnHighlightForEl(target, 'emerald');
    setTimeout(() => hideLearnHighlight(), 1300);

    void saveLearnedSubmitSignature(sig).then(() => {
      refreshLearnButtonUi();
    });
    refreshLearnButtonUi();
    setHud(
      'Đã ghi nhớ nút Gửi [' + sig.displayLabel + ']!',
      'Đã lưu cố định (ID/SVG/vị trí). Mọi cảnh ảnh & video về sau sẽ tự động bấm đúng nút này!',
      true,
      true,
      true
    );
  }

  // Capture on pointerdown FIRST (before Google Flow disables/unmounts button on submit) + click backup
  window.addEventListener('pointerdown', captureLearnedSubmitFromEvent, true);
  window.addEventListener('click', captureLearnedSubmitFromEvent, true);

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

  function getMediaUrlFromElement(el) {
    if (!el) return '';
    if (el.tagName === 'VIDEO') {
      return el.currentSrc || el.getAttribute('src') || el.src || el.querySelector('source')?.src || '';
    }
    if (el.tagName === 'IMG') {
      return el.currentSrc || el.getAttribute('src') || el.src || '';
    }
    return '';
  }

  function isLikelyVideoResourceUrl(u) {
    if (!u || typeof u !== 'string') return false;
    if (!u.startsWith('https://') && !u.startsWith('http://')) return false;
    const lower = u.toLowerCase();
    if (lower.includes('favicon') || lower.includes('.js') || lower.includes('.css') || lower.includes('.woff')) return false;
    return (
      lower.includes('ai-sandbox-videofx') ||
      lower.includes('videofx') ||
      lower.includes('/videoplayback') ||
      lower.includes('googlevideo.com') ||
      /\\.(mp4|webm|mov)(\\?|$)/i.test(lower) ||
      (lower.includes('storage.googleapis.com') && (lower.includes('video') || lower.includes('veo')))
    );
  }

  function isLikelyImageResourceUrl(u) {
    if (!u || typeof u !== 'string') return false;
    if (!u.startsWith('https://') && !u.startsWith('http://')) return false;
    const lower = u.toLowerCase();
    if (lower.includes('googleusercontent.com/a/') || lower.includes('/avatar') || lower.includes('favicon')) return false;
    return (
      lower.includes('imagefx') ||
      lower.includes('ai-sandbox-image') ||
      (lower.includes('storage.googleapis.com') && /\\.(png|jpe?g|webp)(\\?|$)/i.test(lower)) ||
      (lower.includes('googleusercontent.com') && !lower.includes('=s32') && !lower.includes('=s48') && !lower.includes('=s64'))
    );
  }

  function snapshotExistingMedia() {
    const urls = new Set();
    queryAllDeep('video, video source').forEach((el) => {
      const s = normalizeMediaUrl(el.currentSrc || el.getAttribute('src') || el.src || '');
      if (s) urls.add(s);
    });
    queryAllDeep('img').forEach((img) => {
      const s = normalizeMediaUrl(img.currentSrc || img.getAttribute('src') || img.src || '');
      if (s) urls.add(s);
    });
    queryAllDeep('a[href]').forEach((a) => {
      const href = normalizeMediaUrl(a.getAttribute('href') || a.href || '');
      if (isLikelyVideoResourceUrl(href) || isLikelyImageResourceUrl(href)) urls.add(href);
    });
    for (const item of apiCapturedMedia) {
      if (item && item.url) urls.add(item.url);
    }
    try {
      const entries = performance.getEntriesByType('resource') || [];
      for (const e of entries) {
        const name = normalizeMediaUrl(e && e.name ? e.name : '');
        if (isLikelyVideoResourceUrl(name) || isLikelyImageResourceUrl(name)) {
          urls.add(name);
        }
      }
    } catch {
      // ignore
    }
    return urls;
  }

  function startMediaObserver(observedList) {
    const recordNode = (node) => {
      if (!node || node.nodeType !== 1) return;
      if (node.closest && node.closest('#n3on-flow-bridge-hud')) return;
      if (node.tagName === 'IMG' || node.tagName === 'VIDEO') {
        observedList.unshift(node);
      } else if (node.querySelectorAll) {
        node.querySelectorAll('img, video').forEach((child) => {
          observedList.unshift(child);
        });
      }
      if (observedList.length > 160) {
        observedList.length = 160;
      }
    };

    const observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        if (m.type === 'childList') {
          m.addedNodes.forEach(recordNode);
        } else if (m.type === 'attributes' && m.target) {
          recordNode(m.target);
        }
      }
    });

    try {
      observer.observe(document.body || document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['src', 'srcset'],
      });
    } catch {
      // ignore
    }
    return observer;
  }

  async function blobUrlToDataUrl(url, fallbackMime) {
    const res = await fetch(url);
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

  function isValidGeneratedImage(img, src) {
    if (!img || !src) return false;
    if (img.closest && img.closest('#n3on-flow-bridge-hud')) return false;
    if (src.startsWith('data:image/svg')) return false;
    if (src.includes('googleusercontent.com/a/') || src.includes('/avatar') || src.includes('favicon')) return false;
    if (!img.complete || img.naturalWidth < 240 || img.naturalHeight < 240) return false;
    return true;
  }

  function isValidGeneratedVideo(v, src) {
    if (!v || !src) return false;
    if (v.closest && v.closest('#n3on-flow-bridge-hud')) return false;
    if (!src.startsWith('blob:') && !src.startsWith('https://') && !src.startsWith('http://')) return false;
    return v.readyState >= 1 || v.videoWidth >= 120 || v.duration > 0 || src.startsWith('https://') || src.startsWith('blob:');
  }

  async function captureLatestMedia(kind, baselineUrls, observedNodes, sinceAtMs = 0, sincePerfTime = 0) {
    const base = baselineUrls instanceof Set ? baselineUrls : new Set();
    const checkedUrls = new Set();

    // LAYER 1: MAIN-world API JSON sniffer (captures Veo signed URLs directly from Google Flow API responses!)
    for (const item of apiCapturedMedia) {
      if (!item || item.kind !== kind || !item.url) continue;
      if (sinceAtMs > 0 && item.at < sinceAtMs - 1500) continue;
      const clean = normalizeMediaUrl(item.url);
      if (base.has(clean) || base.has(item.url)) continue;
      return { ok: true, mediaUrl: clean, mimeType: item.mimeType || (kind === 'video' ? 'video/mp4' : 'image/png'), source: 'api-sniffer' };
    }

    // LAYER 2: background.js chrome.webRequest network capture (bypasses MSE blob: & lazy DOM cards!)
    try {
      const netRes = await safeSendRuntimeMessage({
        type: 'FLOW_GET_NET_CAPTURED_MEDIA',
        kind,
        sinceAt: sinceAtMs > 0 ? Math.max(0, sinceAtMs - 1500) : 0,
        excludeUrls: Array.from(base),
      });
      if (netRes && netRes.ok && Array.isArray(netRes.items) && netRes.items.length > 0) {
        const newest = netRes.items[0];
        if (newest && newest.url) {
          const clean = normalizeMediaUrl(newest.url);
          if (!base.has(clean) && !base.has(newest.url)) {
            return {
              ok: true,
              mediaUrl: clean,
              mimeType: newest.mimeType || (kind === 'video' ? 'video/mp4' : 'image/png'),
              source: 'webRequest',
            };
          }
        }
      }
    } catch {
      // ignore
    }

    // LAYER 3: Performance Resource Timing API (catches GCS / Veo media fetches already completed in page)
    try {
      const perfEntries = performance.getEntriesByType('resource') || [];
      for (let i = perfEntries.length - 1; i >= 0; i -= 1) {
        const entry = perfEntries[i];
        if (!entry || !entry.name) continue;
        if (sincePerfTime > 0 && entry.startTime < sincePerfTime - 500) continue;
        const clean = normalizeMediaUrl(entry.name);
        if (base.has(clean) || base.has(entry.name)) continue;
        if (kind === 'video' && isLikelyVideoResourceUrl(clean)) {
          return { ok: true, mediaUrl: clean, mimeType: 'video/mp4', source: 'performance' };
        }
        if (kind === 'image' && isLikelyImageResourceUrl(clean)) {
          return { ok: true, mediaUrl: clean, mimeType: 'image/png', source: 'performance' };
        }
      }
    } catch {
      // ignore
    }

    // LAYER 4: DOM MutationObserver + <video> / <a download> / <img>
    if (kind === 'video') {
      // Check direct download links (<a href="https://...mp4">) first
      const links = queryAllDeep('a[href]');
      for (let i = links.length - 1; i >= 0; i -= 1) {
        const a = links[i];
        const href = normalizeMediaUrl(a.getAttribute('href') || a.href || '');
        if (!href || checkedUrls.has(href) || base.has(href)) continue;
        if (isLikelyVideoResourceUrl(href)) {
          checkedUrls.add(href);
          return { ok: true, mediaUrl: href, mimeType: 'video/mp4', source: 'dom-link' };
        }
      }

      const domVideos = queryAllDeep('video');
      const ordered = [
        ...(Array.isArray(observedNodes) ? observedNodes.filter((n) => n && n.tagName === 'VIDEO' && document.contains(n)) : []),
        ...[...domVideos].reverse(),
        ...domVideos,
      ];

      for (const v of ordered) {
        const rawSrc = getMediaUrlFromElement(v);
        const src = normalizeMediaUrl(rawSrc);
        if (!src || checkedUrls.has(src) || base.has(src) || base.has(rawSrc)) continue;
        checkedUrls.add(src);
        if (!isValidGeneratedVideo(v, src)) continue;

        if (src.startsWith('https://') || src.startsWith('http://')) {
          return { ok: true, mediaUrl: src, mimeType: 'video/mp4', source: 'dom-video' };
        }
        if (src.startsWith('blob:')) {
          try {
            const payload = await blobUrlToDataUrl(src, 'video/mp4');
            return { ok: true, ...payload, source: 'dom-blob' };
          } catch {
            // MediaSource blob: cannot be fetched directly; Layers 1-3 will catch the real CDN URL
          }
        }
      }
      return null;
    }

    // kind === 'image'
    const domImgs = queryAllDeep('img');
    const ordered = [
      ...(Array.isArray(observedNodes) ? observedNodes.filter((n) => n && n.tagName === 'IMG' && document.contains(n)) : []),
      ...[...domImgs].reverse(),
      ...domImgs,
    ];

    for (const img of ordered) {
      const rawSrc = getMediaUrlFromElement(img);
      const src = normalizeMediaUrl(rawSrc);
      if (!src || checkedUrls.has(src) || base.has(src) || base.has(rawSrc)) continue;
      checkedUrls.add(src);
      if (!isValidGeneratedImage(img, src)) continue;

      if (src.startsWith('data:image/') && src.length > 3000) {
        const mimeMatch = src.match(/^data:([^;]+);base64,/);
        return { ok: true, dataUrl: src, mimeType: mimeMatch ? mimeMatch[1] : 'image/png', source: 'dom-dataurl' };
      }

      if (src.startsWith('https://') || src.startsWith('http://')) {
        return { ok: true, mediaUrl: src, mimeType: 'image/png', source: 'dom-img' };
      }

      if (src.startsWith('blob:')) {
        try {
          const payload = await blobUrlToDataUrl(src, 'image/png');
          return { ok: true, ...payload, source: 'dom-blob' };
        } catch {
          try {
            const canvas = document.createElement('canvas');
            canvas.width = img.naturalWidth;
            canvas.height = img.naturalHeight;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(img, 0, 0);
            const dataUrl = canvas.toDataURL('image/png');
            if (dataUrl && dataUrl.length > 3000) {
              return { ok: true, dataUrl, mimeType: 'image/png', source: 'dom-canvas' };
            }
          } catch {
            // continue to next candidate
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
        realClick(hit);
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
      if (typeof el.click === 'function') {
        el.click();
      } else {
        el.dispatchEvent(new MouseEvent('click', { ...commonMouse, buttons: 0 }));
      }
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
      if (el._valueTracker && typeof el._valueTracker.setValue === 'function') {
        el._valueTracker.setValue(prevVal === text ? '' : prevVal);
      }
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      const hasEmbeddedMedia = Boolean(
        el.querySelector && el.querySelector('img, figure, [data-attachment], [data-testid*="attachment"], [data-testid*="image"]')
      );
      const curText = getPromptValue(el).trim();

      if (!hasEmbeddedMedia && curText.length > 0) {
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
      } else {
        try {
          const sel = window.getSelection();
          const range = document.createRange();
          range.selectNodeContents(el);
          range.collapse(false);
          sel.removeAllRanges();
          sel.addRange(range);
        } catch {
          // ignore
        }
      }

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

      if (!pastedOk) {
        if (!hasEmbeddedMedia) document.execCommand('selectAll', false);
        document.execCommand('insertText', false, text);
        await sleep(140);
      }

      if (getPromptValue(el).trim().length < Math.min(10, text.trim().length)) {
        el.dispatchEvent(
          new InputEvent('beforeinput', {
            bubbles: true,
            cancelable: true,
            inputType: 'insertText',
            data: text,
          })
        );
        if (hasEmbeddedMedia) {
          el.appendChild(document.createTextNode((curText ? '\\n' : '') + text));
        } else {
          el.textContent = text;
        }
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      }
    }
    await sleep(420);
  }

  async function trySwitchFlowMode(kind, hasKeyframe, hasRefs) {
    const modePatterns =
      kind === 'image'
        ? [/^images?$/i, /create image/i, /text to image/i, /tạo ảnh/i, /hình ảnh/i]
        : hasKeyframe
        ? [/frames to video/i, /ingredients to video/i, /image to video/i, /khung hình thành video/i, /text to video/i, /^videos?$/i, /tạo video/i]
        : hasRefs
        ? [/ingredients to video/i, /thành phần thành video/i, /text to video/i, /frames to video/i, /^videos?$/i, /tạo video/i]
        : [/text to video/i, /ingredients to video/i, /frames to video/i, /^videos?$/i, /tạo video/i];

    const forbidden = /add|upload|delete|remove|download|settings|close|xóa|tải|lưu|export|project|dự án|scene builder/i;

    const findMatchingControl = (selector) => {
      const els = queryAllDeep(selector).filter((b) => isVisible(b) && !b.disabled && !b.closest('#n3on-flow-bridge-hud'));
      for (const pat of modePatterns) {
        const hit = els.find((b) => {
          const txt = ((b.textContent || '') + ' ' + (b.getAttribute('aria-label') || '')).replace(/\\s+/g, ' ').trim();
          if (!txt || txt.length > 42 || forbidden.test(txt)) return false;
          return pat.test(txt);
        });
        if (hit) return hit;
      }
      return null;
    };

    // 1. Check directly visible mode tabs/buttons first
    const directHit = findMatchingControl('button:not([aria-haspopup]), [role="tab"], [role="radio"]');
    if (directHit) {
      if (directHit.getAttribute('aria-selected') !== 'true' && directHit.getAttribute('aria-checked') !== 'true') {
        realClick(directHit);
        await sleep(650);
      }
      return true;
    }

    // 2. Check mode selector dropdown / combobox (common in Google Flow composer!)
    const dropdownTriggers = queryAllDeep(
      'button[aria-haspopup="listbox"], button[aria-haspopup="menu"], button[aria-haspopup="true"], [role="combobox"]'
    ).filter((b) => isVisible(b) && !b.disabled && !b.closest('#n3on-flow-bridge-hud'));

    const modeTrigger = dropdownTriggers.find((b) => {
      const txt = ((b.textContent || '') + ' ' + (b.getAttribute('aria-label') || '')).replace(/\\s+/g, ' ').trim();
      if (!txt || txt.length > 52) return false;
      return /text to video|frames to video|ingredients|create image|text to image|^image|^video|tạo ảnh|tạo video/i.test(txt);
    });

    if (modeTrigger) {
      const currentTxt = ((modeTrigger.textContent || '') + ' ' + (modeTrigger.getAttribute('aria-label') || '')).trim();
      const alreadyMatches = modePatterns.some((pat) => pat.test(currentTxt));
      if (alreadyMatches) return true;

      realClick(modeTrigger);
      await sleep(420);
      const optionHit = findMatchingControl('[role="option"], [role="menuitem"], [role="menuitemradio"], li, button');
      if (optionHit && optionHit !== modeTrigger) {
        realClick(optionHit);
        await sleep(700);
        return true;
      }
      // Close menu cleanly if nothing matched
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await sleep(180);
    }

    return false;
  }

  function findComposerRoot(promptEl) {
    if (!promptEl) return document.body;
    let best = promptEl.parentElement || document.body;
    let cur = promptEl.parentElement;
    for (let depth = 0; depth < 8 && cur && cur !== document.body; depth += 1) {
      try {
        const r = cur.getBoundingClientRect();
        if (r.width >= 200 && r.height > 0 && r.height <= 560) {
          best = cur;
        }
        if (cur.tagName === 'FORM') {
          best = cur;
          break;
        }
      } catch {
        // ignore
      }
      cur = cur.parentElement;
    }
    return best;
  }

  function snapshotComposerAttachments(composerRoot) {
    const tokens = new Set();
    const root = composerRoot || document;
    queryAllDeep('img', root).forEach((img, idx) => {
      if (img.closest && img.closest('#n3on-flow-bridge-hud')) return;
      const src = normalizeMediaUrl(img.currentSrc || img.getAttribute('src') || img.src || '');
      if (!src || src.startsWith('data:image/svg') || src.includes('googleusercontent.com/a/') || src.includes('/avatar')) return;
      const r = img.getBoundingClientRect();
      if (r.width > 0 && r.width <= 20 && r.height <= 20 && !src.startsWith('blob:') && !src.startsWith('data:image/')) return;
      tokens.add('img:' + src + ':' + idx);
    });
    queryAllDeep('[style*="background-image"], [role="img"]', root).forEach((el, idx) => {
      if (el.closest && el.closest('#n3on-flow-bridge-hud')) return;
      const bg = (el.style && el.style.backgroundImage) || '';
      if (bg.includes('blob:') || bg.includes('data:image/')) {
        tokens.add('bg:' + bg.slice(0, 96) + ':' + idx);
      }
    });
    queryAllDeep('button, [role="button"], [data-testid], [class*="chip" i], [class*="attach" i], [class*="preview" i]', root).forEach((el, idx) => {
      if (el.closest && el.closest('#n3on-flow-bridge-hud')) return;
      const hint = (
        (el.getAttribute('aria-label') || '') +
        ' ' +
        (el.getAttribute('title') || '') +
        ' ' +
        (el.getAttribute('data-testid') || '') +
        ' ' +
        (typeof el.className === 'string' ? el.className : '')
      ).toLowerCase();
      if (
        /remove.*(image|frame|attachment|file|media|photo|ingredient)|delete.*(image|frame|attachment|file)|xóa.*ảnh|attachment-preview|image-preview|uploaded-image|frame-thumbnail|ingredient-chip|media-chip/.test(
          hint
        )
      ) {
        tokens.add('chip:' + hint.slice(0, 64) + ':' + idx);
      }
    });
    return { count: tokens.size, tokens };
  }

  function countComposerSpinners(composerRoot) {
    if (!composerRoot) return 0;
    let c = 0;
    queryAllDeep('[role="progressbar"], [aria-busy="true"], progress', composerRoot).forEach((el) => {
      if (!el.closest || !el.closest('#n3on-flow-bridge-hud')) c += 1;
    });
    return c;
  }

  function hasAttachmentIncrease(beforeSig, afterSig) {
    if (afterSig.count > beforeSig.count) return true;
    for (const t of afterSig.tokens) {
      if (!beforeSig.tokens.has(t)) return true;
    }
    return false;
  }

  async function waitForAttachmentAndSettle(composerRoot, beforeSig, timeoutMs = 2600) {
    const deadline = Date.now() + timeoutMs;
    let sawUploadActivity = false;
    while (Date.now() < deadline) {
      const afterSig = snapshotComposerAttachments(composerRoot);
      const spinners = countComposerSpinners(composerRoot);
      if (spinners > 0) sawUploadActivity = true;
      if (hasAttachmentIncrease(beforeSig, afterSig)) {
        // Wait briefly if upload spinner inside composer is still active
        const settleDeadline = Date.now() + 3500;
        while (Date.now() < settleDeadline && countComposerSpinners(composerRoot) > 0) {
          await sleep(220);
        }
        await sleep(320);
        const finalSig = snapshotComposerAttachments(composerRoot);
        let added = 0;
        for (const t of finalSig.tokens) {
          if (!beforeSig.tokens.has(t)) added += 1;
        }
        return Math.max(added, finalSig.count - beforeSig.count, 1);
      }
      await sleep(200);
    }
    return sawUploadActivity ? 1 : 0;
  }

  function getFileInputContextLabel(inp) {
    const parts = [
      inp.getAttribute('aria-label') || '',
      inp.getAttribute('title') || '',
      inp.getAttribute('name') || '',
      inp.id || '',
    ];
    let p = inp.parentElement;
    for (let i = 0; i < 3 && p && p !== document.body; i += 1) {
      parts.push((p.textContent || '').slice(0, 80));
      parts.push(p.getAttribute('aria-label') || '');
      p = p.parentElement;
    }
    return parts.join(' ').replace(/\\s+/g, ' ').trim().toLowerCase();
  }

  function findBestImageFileInputs(promptEl, composerRoot) {
    const promptRect = promptEl ? promptEl.getBoundingClientRect() : null;
    const all = queryAllDeep('input[type="file"]').filter((inp) => {
      if (inp.disabled) return false;
      if (inp.closest && inp.closest('#n3on-flow-bridge-hud')) return false;
      const accept = String(inp.getAttribute('accept') || '').toLowerCase();
      if (accept && !/image|\\*|\\.(png|jpe?g|webp|gif|bmp)/.test(accept)) return false;
      return true;
    });

    return all
      .map((inp) => {
        let score = 0;
        const inComposer = Boolean(composerRoot && composerRoot.contains && composerRoot.contains(inp));
        if (inComposer) score += 5000;
        else if (composerRoot && composerRoot.parentElement && composerRoot.parentElement.contains(inp)) score += 2000;

        const accept = String(inp.getAttribute('accept') || '').toLowerCase();
        if (accept.includes('image')) score += 600;
        if (inp.multiple) score += 350;

        const ctx = getFileInputContextLabel(inp);
        const isEndFrame = /end\\s*frame|last\\s*frame|khung\\s*(cuối|kết thúc)|outro/.test(ctx);
        const isStartFrame = /start\\s*frame|first\\s*frame|opening|khung\\s*(đầu|mở đầu)|ingredient|reference|attach|upload|tải ảnh/.test(ctx);
        if (isStartFrame) score += 900;
        if (isEndFrame) score -= 2200;

        if (promptRect) {
          try {
            const anchor = inp.parentElement || inp;
            const r = anchor.getBoundingClientRect();
            const dy = Math.abs((r.top + r.bottom) / 2 - (promptRect.top + promptRect.bottom) / 2);
            if (r.width > 0 || r.height > 0) {
              score -= Math.min(1800, Math.round(dy));
            }
          } catch {
            // ignore
          }
        }
        return { inp, score, inComposer, isEndFrame };
      })
      .sort((a, b) => b.score - a.score);
  }

  function assignFilesToInput(targetInput, fileList) {
    const dt = new DataTransfer();
    for (const f of fileList) dt.items.add(f);
    targetInput.files = dt.files;
    targetInput.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    targetInput.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
  }

  async function tryAttachReferenceImages(refs, promptEl) {
    if (!Array.isArray(refs) || refs.length === 0) {
      return { attachedCount: 0, eventAcceptedCount: 0, method: 'none' };
    }

    // Always put starting keyframe first, then character refs
    const orderedRefs = [
      ...refs.filter((r) => r && r.role === 'keyframe'),
      ...refs.filter((r) => r && r.role !== 'keyframe'),
    ].slice(0, 3);

    const files = [];
    for (const ref of orderedRefs) {
      try {
        const res = await fetch(ref.dataUrl);
        const blob = await res.blob();
        const file = new File([blob], ref.name || 'reference.png', {
          type: ref.mimeType || blob.type || 'image/png',
        });
        files.push(file);
      } catch {
        // skip invalid ref
      }
    }
    if (files.length === 0) {
      return { attachedCount: 0, eventAcceptedCount: 0, method: 'no_valid_files' };
    }

    const composerRoot = findComposerRoot(promptEl);
    let currentSig = snapshotComposerAttachments(composerRoot);
    let totalAttached = 0;
    let eventAcceptedCount = 0;

    // Strategy A: Composer-scoped or nearest image <input type="file">
    const rankedInputs = findBestImageFileInputs(promptEl, composerRoot).filter((x) => !x.isEndFrame);
    if (rankedInputs.length > 0) {
      const primary = rankedInputs[0].inp;
      if (primary.multiple || files.length === 1) {
        try {
          assignFilesToInput(primary, files);
          if (primary.files && primary.files.length > 0) eventAcceptedCount += primary.files.length;
          const added = await waitForAttachmentAndSettle(composerRoot, currentSig, 2600);
          if (added > 0) {
            totalAttached += added;
            return { attachedCount: totalAttached, eventAcceptedCount, method: 'input_multiple' };
          }
        } catch {
          // try single-file fallback below
        }
      }

      // Single-file input(s): attach keyframe (files[0]) first, then look for next input/slot
      try {
        assignFilesToInput(primary, [files[0]]);
        if (primary.files && primary.files.length > 0) eventAcceptedCount += 1;
        const added0 = await waitForAttachmentAndSettle(composerRoot, currentSig, 2600);
        if (added0 > 0) {
          totalAttached += added0;
          currentSig = snapshotComposerAttachments(composerRoot);
          for (let i = 1; i < files.length; i += 1) {
            const refreshedInputs = findBestImageFileInputs(promptEl, composerRoot).filter((x) => !x.isEndFrame);
            const nextInp =
              refreshedInputs.find((x) => x.inp !== primary)?.inp ||
              (refreshedInputs[0] ? refreshedInputs[0].inp : null);
            if (!nextInp) break;
            try {
              assignFilesToInput(nextInp, [files[i]]);
              const addedNext = await waitForAttachmentAndSettle(composerRoot, currentSig, 2000);
              if (addedNext > 0) {
                totalAttached += addedNext;
                currentSig = snapshotComposerAttachments(composerRoot);
              } else {
                break;
              }
            } catch {
              break;
            }
          }
          return { attachedCount: totalAttached, eventAcceptedCount, method: 'input_sequential' };
        }
      } catch {
        // continue to Paste strategy
      }
    }

    // Strategy B: Clipboard Paste (works on unified Flow / Gemini / ProseMirror / Lexical chat composers!)
    const pasteTargets = [promptEl, composerRoot].filter(Boolean);
    for (const target of pasteTargets) {
      const batchOptions = files.length > 1 ? [files, [files[0]]] : [files];
      for (const batch of batchOptions) {
        try {
          if (target === promptEl) {
            realClick(promptEl);
            promptEl.focus();
            try {
              const sel = window.getSelection();
              if (sel && promptEl.isContentEditable) {
                const r = document.createRange();
                r.selectNodeContents(promptEl);
                r.collapse(false);
                sel.removeAllRanges();
                sel.addRange(r);
              }
            } catch {
              // ignore
            }
            await sleep(120);
          }
          const dt = new DataTransfer();
          for (const f of batch) dt.items.add(f);
          const pasteEvt = new ClipboardEvent('paste', {
            clipboardData: dt,
            bubbles: true,
            cancelable: true,
            composed: true,
          });
          const notCancelled = target.dispatchEvent(pasteEvt);
          if (!notCancelled) eventAcceptedCount = Math.max(eventAcceptedCount, batch.length);
          const added = await waitForAttachmentAndSettle(composerRoot, currentSig, 2200);
          if (added > 0) {
            totalAttached += added;
            currentSig = snapshotComposerAttachments(composerRoot);
            // If only files[0] pasted and there are more refs, try pasting files[1..] individually
            if (batch.length === 1 && files.length > 1) {
              for (let i = 1; i < files.length; i += 1) {
                const dtOne = new DataTransfer();
                dtOne.items.add(files[i]);
                target.dispatchEvent(
                  new ClipboardEvent('paste', { clipboardData: dtOne, bubbles: true, cancelable: true, composed: true })
                );
                const addedOne = await waitForAttachmentAndSettle(composerRoot, currentSig, 1600);
                if (addedOne > 0) {
                  totalAttached += addedOne;
                  currentSig = snapshotComposerAttachments(composerRoot);
                }
              }
            }
            return { attachedCount: totalAttached, eventAcceptedCount, method: 'clipboard_paste' };
          }
        } catch {
          // try next target/batch
        }
      }
    }

    // Strategy C: Drag & Drop onto promptEl / composerRoot / dropzone
    const dropTargets = [promptEl, composerRoot].filter(Boolean);
    for (const target of dropTargets) {
      const batchOptions = files.length > 1 ? [files, [files[0]]] : [files];
      for (const batch of batchOptions) {
        try {
          const dt = new DataTransfer();
          dt.effectAllowed = 'all';
          dt.dropEffect = 'copy';
          for (const f of batch) dt.items.add(f);
          target.dispatchEvent(new DragEvent('dragenter', { dataTransfer: dt, bubbles: true, cancelable: true, composed: true }));
          target.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true, composed: true }));
          const notCancelled = target.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true, composed: true }));
          if (!notCancelled) eventAcceptedCount = Math.max(eventAcceptedCount, batch.length);
          const added = await waitForAttachmentAndSettle(composerRoot, currentSig, 2400);
          if (added > 0) {
            totalAttached += added;
            return { attachedCount: totalAttached, eventAcceptedCount, method: 'drag_drop' };
          }
        } catch {
          // continue
        }
      }
    }

    // Strategy D: Safely open popover menu buttons (aria-haspopup) inside composerRoot to mount lazy <input type="file">
    // NOTE: Only clicks menu openers (aria-haspopup), NEVER clicks <input type="file"> directly so no native OS file dialog opens!
    if (composerRoot) {
      const menuOpeners = queryAllDeep('button[aria-haspopup], [role="button"][aria-haspopup]', composerRoot).filter((b) => {
        if (!isVisible(b) || b.disabled || b.closest('#n3on-flow-bridge-hud')) return false;
        const txt = ((b.textContent || '') + ' ' + (b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '')).toLowerCase();
        return /\\badd\\b|\\+|attach|upload|frame|ingredient|media|image|photo|thêm|đính kèm|tải ảnh/.test(txt);
      });
      for (const opener of menuOpeners.slice(0, 2)) {
        try {
          realClick(opener);
          await sleep(450);
          const mountedInputs = findBestImageFileInputs(promptEl, document.body).filter((x) => !x.isEndFrame);
          if (mountedInputs.length > 0) {
            const inp = mountedInputs[0].inp;
            const batch = inp.multiple ? files : [files[0]];
            assignFilesToInput(inp, batch);
            if (inp.files && inp.files.length > 0) eventAcceptedCount += inp.files.length;
            const added = await waitForAttachmentAndSettle(composerRoot, currentSig, 2400);
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            await sleep(160);
            if (added > 0) {
              totalAttached += added;
              return { attachedCount: totalAttached, eventAcceptedCount, method: 'menu_mounted_input' };
            }
          } else {
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            await sleep(160);
          }
        } catch {
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        }
      }
    }

    return {
      attachedCount: totalAttached,
      eventAcceptedCount,
      method: eventAcceptedCount > 0 ? 'event_accepted_unverified' : 'failed',
      reason: rankedInputs.length === 0 ? 'chưa thấy input[type=file] trong khung nhập Flow' : 'Flow chưa nhận tệp đính kèm',
    };
  }

  function snapshotFlowReplyTexts() {
    const seen = new Set();
    queryAllDeep('p, div, span, li, [role="alert"], [aria-live]').forEach((el) => {
      if (!isVisible(el) || (el.closest && el.closest('#n3on-flow-bridge-hud'))) return;
      if (el.closest && el.closest('textarea, [contenteditable="true"], [role="textbox"]')) return;
      const t = normalizeInlineText(el.textContent, 360);
      if (t.length >= 24 && t.length <= 360) {
        seen.add(t);
      }
    });
    return seen;
  }

  function detectFlowAssistantRejection(baselineTexts) {
    const rejectRegex =
      /i don't see an attached|please attach the starting keyframe|only supports \\d+s videos|unable to generate|couldn't generate|can't generate|something went wrong|violates? (?:our|the) (?:policies|guidelines)|not enough credits|out of credits|insufficient credits|daily limit|quota exceeded|rate limit|switch to omni/i;
    const candidates = queryAllDeep('p, div, span, li, [role="alert"], [aria-live]');
    for (let i = candidates.length - 1; i >= 0; i -= 1) {
      const el = candidates[i];
      if (!isVisible(el) || (el.closest && el.closest('#n3on-flow-bridge-hud'))) continue;
      if (el.closest && el.closest('textarea, [contenteditable="true"], [role="textbox"]')) continue;
      // Prefer leaf/message-sized blocks rather than the entire document wrapper
      const raw = normalizeInlineText(el.textContent, 420);
      if (raw.length < 24 || raw.length > 400) continue;
      if (baselineTexts && baselineTexts.has(raw)) continue;
      if (rejectRegex.test(raw)) {
        return raw;
      }
    }
    return '';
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

  function scoreLearnedButtonMatch(el, learned, promptRect) {
    if (!el || !learned || !isVisible(el)) return 0;
    if (el.closest && el.closest('#n3on-flow-bridge-hud')) return 0;

    let score = 0;
    const id = normalizeInlineText(el.id, 64);
    const dataTestId = normalizeInlineText(el.getAttribute('data-testid'), 80);
    const aria = normalizeInlineText(el.getAttribute('aria-label'), 80);
    const title = normalizeInlineText(el.getAttribute('title'), 80);
    const txt = normalizeInlineText(el.textContent, 64);
    const svgPath = getButtonSvgSignature(el);
    const iconText = getButtonIconText(el);

    if (learned.id && id && id === learned.id) score += 5000;
    if (learned.dataTestId && dataTestId && dataTestId === learned.dataTestId) score += 5000;
    if (learned.ariaLabel && aria && aria.toLowerCase() === learned.ariaLabel.toLowerCase()) score += 4500;
    if (learned.title && title && title.toLowerCase() === learned.title.toLowerCase()) score += 4000;
    if (learned.svgPath && svgPath && svgPath === learned.svgPath) score += 4200;
    if (learned.iconText && iconText && iconText.toLowerCase() === learned.iconText.toLowerCase()) score += 3600;
    if (learned.text && txt && txt.toLowerCase() === learned.text.toLowerCase()) score += 3500;

    if (learned.tagName && el.tagName && el.tagName.toUpperCase() === learned.tagName) {
      score += 250;
    }

    try {
      const r = el.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      if (learned.relToPrompt && promptRect) {
        const dxR = Math.abs((cx - promptRect.right) - learned.relToPrompt.dxFromRight);
        const dyB = Math.abs((cy - promptRect.bottom) - learned.relToPrompt.dyFromBottom);
        if (dxR <= 45 && dyB <= 45) score += 3200;
        else if (dxR <= 95 && dyB <= 95) score += 1800;
      } else if (learned.viewportRatio && window.innerWidth > 0 && window.innerHeight > 0) {
        const dxV = Math.abs(cx / window.innerWidth - learned.viewportRatio.x);
        const dyV = Math.abs(cy / window.innerHeight - learned.viewportRatio.y);
        if (dxV <= 0.04 && dyV <= 0.05) score += 2400;
      }
    } catch {
      // ignore
    }

    return score;
  }

  function findLearnedSubmitButton(promptEl, learned, includeDisabled = false) {
    if (!learned) return null;
    const promptRect = promptEl ? promptEl.getBoundingClientRect() : null;
    const pool = new Set();

    // 1. Direct CSS selector match first
    if (learned.cssSelector) {
      try {
        queryAllDeep(learned.cssSelector).forEach((el) => pool.add(el));
      } catch {
        // ignore invalid selector
      }
    }

    // 2. All standard clickable elements + custom tag if user learned a <div>/<span>/<a>
    const baseSelector =
      learned.tagName && !['BUTTON', 'INPUT'].includes(learned.tagName)
        ? 'button, [role="button"], input[type="submit"], ' + learned.tagName.toLowerCase()
        : 'button, [role="button"], input[type="submit"]';
    queryAllDeep(baseSelector).forEach((el) => pool.add(el));

    let best = null;
    for (const el of pool) {
      if (!isVisible(el)) continue;
      if (el.closest && el.closest('#n3on-flow-bridge-hud')) continue;
      if (!includeDisabled && (el.disabled || el.getAttribute('aria-disabled') === 'true')) continue;

      let s = scoreLearnedButtonMatch(el, learned, promptRect);
      if (learned.cssSelector) {
        try {
          if (el.matches && el.matches(learned.cssSelector)) s += 3800;
        } catch {
          // ignore
        }
      }
      if (s >= 2600 && (!best || s > best.score)) {
        best = {
          el,
          score: s + 6000,
          label: 'Đã nhớ: ' + (learned.displayLabel || describeButton(el) || 'Submit'),
          isLearned: true,
        };
      }
    }
    return best;
  }

  async function waitForLearnedButtonEnabled(promptEl, learned, timeoutMs = 1500) {
    if (!learned) return null;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const enabledHit = findLearnedSubmitButton(promptEl, learned, false);
      if (enabledHit) return enabledHit;
      const disabledHit = findLearnedSubmitButton(promptEl, learned, true);
      if (!disabledHit) break; // button doesn't exist on page at all
      await sleep(150);
    }
    return findLearnedSubmitButton(promptEl, learned, false);
  }

  function findSubmitCandidates(promptEl) {
    const learned = learnedSubmitCache;
    const promptRect = promptEl ? promptEl.getBoundingClientRect() : null;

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

    const scored = [];
    const learnedHit = findLearnedSubmitButton(promptEl, learned, false);
    if (learnedHit) {
      scored.push(learnedHit);
    }

    const allButtons = queryAllDeep('button, [role="button"], input[type="submit"]').filter((b) => {
      if (learnedHit && b === learnedHit.el) return false;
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

    for (const b of allButtons) {
      const aria = normalizeInlineText(b.getAttribute('aria-label'), 80);
      const title = normalizeInlineText(b.getAttribute('title'), 80);
      const txt = normalizeInlineText(b.textContent, 64);
      const dataTestId = normalizeInlineText(b.getAttribute('data-testid'), 80);
      const combined = (aria + ' ' + txt + ' ' + title + ' ' + dataTestId).trim();

      if (combined.length > 90) continue;
      if (forbidden.test(combined)) continue;

      let score = 0;

      if (b.getAttribute('type') === 'submit') score += 1200;

      if (/arrow_forward|arrow_upward|arrow_right_alt|send|generate|submit|\\beast\\b|\\bnorth\\b/i.test(combined)) {
        score += 1100;
      }

      if (/^(create|tạo|gửi|run|go)$/i.test(txt) || /^(create|generate|tạo|gửi)/i.test(aria)) {
        score += 950;
      } else if (/\\b(create|tạo|gửi)\\b/i.test(combined) && txt.length <= 28) {
        score += 500;
      }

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
          score += Math.min(180, Math.round((br.right - promptRect.left) / 10));
        } else if (!inComposer && dy > 260) {
          score -= 350;
        }
      }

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
    const nowLen = getPromptValue(promptEl).trim().length;
    if (initialPromptLen >= 12 && nowLen <= Math.floor(initialPromptLen * 0.45)) {
      return { accepted: true, reason: 'prompt_cleared' };
    }
    if (clickedBtn) {
      if (!document.contains(clickedBtn) || clickedBtn.disabled || clickedBtn.getAttribute('aria-disabled') === 'true') {
        return { accepted: true, reason: 'button_disabled' };
      }
    }
    if (countBusyIndicators() > initialBusyCount) {
      return { accepted: true, reason: 'progressbar_appeared' };
    }
    if (snapshotExistingMedia().size > initialMediaCount) {
      return { accepted: true, reason: 'media_count_increased' };
    }
    return { accepted: false, reason: 'still_waiting' };
  }

  async function autoSubmitPrompt(promptEl, jobPrompt, baselineUrls) {
    await loadLearnedSubmitSignature();
    refreshLearnButtonUi();
    const initialPromptLen = getPromptValue(promptEl).trim().length;
    const initialBusyCount = countBusyIndicators();
    const initialMediaCount = baselineUrls.size;
    let lastSubmitInfo = 'Chưa bấm';

    // Stage 0: User-learned submit button gets absolute #1 priority (waits up to 1.5s for button to enable after fillPrompt)
    if (learnedSubmitCache) {
      const learnedBtn = await waitForLearnedButtonEnabled(promptEl, learnedSubmitCache, 1500);
      if (learnedBtn && learnedBtn.el) {
        lastSubmitInfo = learnedBtn.label;
        setHud('Đang bấm nút Gửi đã ghi nhớ...', '[' + learnedBtn.label + ']', true, true);
        showLearnHighlightForEl(learnedBtn.el, 'emerald');
        setTimeout(() => hideLearnHighlight(), 900);
        realClick(learnedBtn.el);
        await sleep(1500);
        const check0 = checkSubmissionAccepted(promptEl, initialPromptLen, initialBusyCount, initialMediaCount, learnedBtn.el);
        if (check0.accepted) return { confirmed: true, submitInfo: learnedBtn.label + ' (' + check0.reason + ')' };
      }
    }

    // Stage 1: Score all submit candidates and perform full pointer/mouse click on #1
    const candidates1 = findSubmitCandidates(promptEl);
    if (candidates1.length > 0) {
      const top = candidates1[0];
      lastSubmitInfo = top.label;
      setHud('Đang tự động bấm nút Gửi trên Flow...', 'Nút [' + top.label + '] (score ' + top.score + ')', true, true);
      realClick(top.el);
      await sleep(1400);
      const check1 = checkSubmissionAccepted(promptEl, initialPromptLen, initialBusyCount, initialMediaCount, top.el);
      if (check1.accepted) return { confirmed: true, submitInfo: top.label + ' (' + check1.reason + ')' };
    }

    // Stage 2: Focus prompt + Enter / form.requestSubmit()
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

    // Stage 3: Request tab focus, re-sync prompt input event, click #1 + Ctrl+Enter
    setHud('Đang kích hoạt tab Flow & gửi lại lệnh...', 'Tự động thử cách 3/4...', true, false);
    await safeSendRuntimeMessage({ type: 'FLOW_FOCUS_FOR_SUBMIT' });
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

    // Stage 4: Try 2nd-ranked candidate button inside the composer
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
    activeJobRunning = true;
    const observedNodes = [];
    const mediaObserver = startMediaObserver(observedNodes);

    const reportProgress = (phase, elapsedSec) => {
      void safeSendRuntimeMessage({
        type: 'FLOW_JOB_PROGRESS',
        jobId: job.jobId,
        sessionId: job.sessionId,
        taskCode: job.taskCode,
        phase,
        elapsedSec: elapsedSec || 0,
      });
    };

    try {
      setHud(
        'Đang chạy [' + job.taskCode + '] · ' + (job.kind === 'image' ? 'Tạo Ảnh Flow' : 'Tạo Video Veo'),
        'Phiên ' + job.sessionId + ' — Đang tìm khung nhập prompt...',
        true,
        false
      );
      reportProgress('Đang tìm khung nhập prompt', 0);

      let promptEl = await waitForPromptInput(3500);
      if (!promptEl) {
        setHud('[' + job.taskCode + '] Đang tự mở dự án Google Flow...', 'Tìm nút New project / Dự án mới...', true, false);
        promptEl = await tryAutoEnterFlowProject();
      }

      const hasKeyframe = Array.isArray(job.referenceImages) && job.referenceImages.some((r) => r && r.role === 'keyframe');
      const hasRefs = Array.isArray(job.referenceImages) && job.referenceImages.length > 0;
      if (promptEl) {
        reportProgress('Đang chọn chế độ ' + (job.kind === 'image' ? 'Tạo Ảnh' : 'Tạo Video'), 1);
        await trySwitchFlowMode(job.kind, hasKeyframe, hasRefs);
        promptEl = (await waitForPromptInput(1800)) || promptEl;
      }

      if (!promptEl) {
        const diagUrl = location.hostname + location.pathname.slice(0, 48);
        const editablesCount = queryAllDeep('textarea, [contenteditable], [role="textbox"], input[type="text"]').length;
        const errMsg =
          'Không tìm thấy ô nhập prompt trên tab Flow (' +
          diagUrl +
          ', inputs=' +
          editablesCount +
          '). Hãy mở sẵn 1 dự án (New project) trên Google Flow, đảm bảo thấy khung nhập mô tả rồi bấm Chạy lại.';
        setHud('Chưa thấy ô nhập prompt [' + job.taskCode + ']', 'URL: ' + diagUrl + ' — Hãy vào trong Dự án mới trên Flow.', false, false);
        return { ok: false, error: errMsg };
      }

      if (job.referenceImages && job.referenceImages.length > 0) {
        setHud(
          '[' + job.taskCode + '] Đang nạp ' + job.referenceImages.length + ' ảnh tham chiếu...',
          'Đang tải ảnh khóa nhân vật / keyframe lên Flow...',
          true,
          false
        );
        reportProgress('Đang tải ' + job.referenceImages.length + ' ảnh tham chiếu', 2);
        const attachRes = await tryAttachReferenceImages(job.referenceImages, promptEl);
        if (attachRes.attachedCount === 0 && attachRes.eventAcceptedCount === 0) {
          const errMsg =
            'Không thể đính kèm ảnh Keyframe/Nhân vật vào khung nhập Google Flow (' +
            (attachRes.reason || 'chưa thấy ô tải ảnh') +
            '). Hãy chuyển Flow sang chế độ Frames/Ingredients to Video hoặc kiểm tra khung đính kèm ảnh rồi bấm Chạy lại.';
          setHud('Lỗi đính kèm ảnh [' + job.taskCode + ']', errMsg, false, false);
          return { ok: false, error: errMsg };
        }
        promptEl = (await waitForPromptInput(1200)) || promptEl;
      }

      const baselineUrls = snapshotExistingMedia();
      const baselineReplyTexts = snapshotFlowReplyTexts();
      try {
        const existingNet = await safeSendRuntimeMessage({ type: 'FLOW_GET_NET_CAPTURED_MEDIA', kind: job.kind, sinceAt: 0 });
        if (existingNet && existingNet.ok && Array.isArray(existingNet.items)) {
          existingNet.items.forEach((it) => {
            if (it && it.url) baselineUrls.add(normalizeMediaUrl(it.url));
          });
        }
      } catch {
        // ignore
      }
      activeBaselineUrlsRef = baselineUrls;
      observedNodes.length = 0;

      setHud('[' + job.taskCode + '] Đang điền prompt vào Google Flow...', job.prompt.slice(0, 90) + '...', true, false);
      reportProgress('Đang điền prompt & bấm gửi', 3);
      await fillPrompt(promptEl, job.prompt);

      const jobStartedAtMs = Date.now();
      const jobStartPerfTime = typeof performance !== 'undefined' && performance.now ? performance.now() : 0;
      activeJobStartedAtMs = jobStartedAtMs;

      const submitOutcome = await autoSubmitPrompt(promptEl, job.prompt, baselineUrls);
      if (submitOutcome.confirmed) {
        void safeSendRuntimeMessage({ type: 'FLOW_SUBMIT_CONFIRMED' });
      }

      const maxWaitMs = job.kind === 'image' ? 210_000 : 420_000;
      const startedAt = Date.now();
      let lastPingAt = 0;

      const waitPromise = new Promise((resolve) => {
        let settled = false;
        const finish = (val) => {
          if (settled) return;
          settled = true;
          clearInterval(timer);
          manualResolveFn = null;
          resolve(val);
        };
        manualResolveFn = finish;

        const timer = setInterval(async () => {
          if (settled) return;
          const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
          if (Date.now() - lastPingAt >= 9500) {
            lastPingAt = Date.now();
            reportProgress(
              submitOutcome.confirmed
                ? 'Đang chờ Flow tạo ' + (job.kind === 'image' ? 'ảnh' : 'video')
                : 'Chờ bấm Gửi / Flow render',
              elapsedSec
            );
          }

          if (submitOutcome.confirmed) {
            setHud(
              '[' + job.taskCode + '] Google Flow đang render (' + elapsedSec + 's)...',
              'Đang theo dõi 4 lớp (API/Network/DOM). Tự gửi ' + (job.kind === 'image' ? 'ảnh' : 'video MP4') + ' về App ngay khi xong.',
              true,
              false
            );
          } else {
            setHud(
              '[' + job.taskCode + '] Chờ Flow render (' + elapsedSec + 's)...',
              'Đã điền prompt & thử [' + submitOutcome.submitInfo + ']. Nếu Flow chưa chạy, bấm "Ghi nhớ nút Gửi" 1 lần rồi bấm Gửi trên Flow.',
              true,
              true
            );
          }

          if (Date.now() - jobStartedAtMs >= 3000) {
            const found = await captureLatestMedia(job.kind, baselineUrls, observedNodes, jobStartedAtMs, jobStartPerfTime);
            if (found && found.ok) {
              finish(found);
              return;
            }
          }
          if (Date.now() - jobStartedAtMs >= 4500) {
            const rejectMsg = detectFlowAssistantRejection(baselineReplyTexts);
            if (rejectMsg) {
              finish({
                ok: false,
                error: 'Google Flow phản hồi từ chối/cảnh báo: ' + rejectMsg,
              });
              return;
            }
          }
          if (Date.now() - startedAt > maxWaitMs) {
            finish({
              ok: false,
              error: 'Quá thời gian chờ Google Flow render (' + Math.round(maxWaitMs / 1000) + 's).',
            });
          }
        }, 2500);
      });

      const outcome = await waitPromise;
      if (outcome?.ok) {
        setHud('Đã bắt được ' + (job.kind === 'image' ? 'Ảnh' : 'Video') + ' [' + job.taskCode + ']!', 'Đang tải và đẩy tệp về Trung Tâm Điều Phối AI...', true, false);
      } else {
        setHud('Tác vụ [' + job.taskCode + '] chưa hoàn tất', outcome?.error || '', true, false);
      }
      return outcome;
    } finally {
      try {
        mediaObserver.disconnect();
      } catch {
        // ignore
      }
      manualResolveFn = null;
      activeJobRunning = false;
      activeJobRef = null;
      activeJobStartedAtMs = 0;
      activeBaselineUrlsRef = new Set();
    }
  }

  async function runAndReportFlowJob(job) {
    if (activeJobRunning && activeJobRef && activeJobRef.jobId === job.jobId) return;
    try {
      const outcome = await runFlowJobOnPage(job);
      if (outcome && outcome.ok) {
        const uploadRes = await sendRuntimeWithRetry({
          type: 'FLOW_JOB_RESULT',
          job,
          result: outcome,
        });
        if (uploadRes && uploadRes.ok) {
          setHud(
            'Hoàn tất [' + job.taskCode + ']!',
            'Đã gửi về App thành công — tự động chờ lệnh kế tiếp...',
            false,
            false
          );
        } else {
          setHud(
            'Lỗi gửi [' + job.taskCode + '] về App',
            uploadRes?.error || uploadRes?._err || 'Kiểm tra kết nối tới App.',
            true,
            false
          );
        }
      } else {
        await sendRuntimeWithRetry({
          type: 'FLOW_JOB_FAILED',
          job,
          error: outcome?.error || 'Tab Google Flow không trả về tệp kết quả.',
        });
      }
    } catch (err) {
      await sendRuntimeWithRetry({
        type: 'FLOW_JOB_FAILED',
        job,
        error: String(err?.message || err || 'Lỗi không xác định trên tab Google Flow'),
      });
    }
  }

  if (isFlowPageUrl()) {
    ensureHud();
    void loadLearnedSubmitSignature().then(() => refreshLearnButtonUi());
    void sendRuntimeWithRetry({ type: 'FLOW_TAB_READY', url: location.href }, 1).then((res) => {
      if (res && res.activeJob && !activeJobRunning) {
        activeJobRef = res.activeJob;
        setHud(
          'Khôi phục theo dõi [' + res.activeJob.taskCode + ']',
          'Tác vụ đang chờ nhận ' + (res.activeJob.kind === 'image' ? 'ảnh' : 'video') + '. Khi Flow tạo xong, bấm nút dưới để gửi về App ngay.',
          true,
          false
        );
      }
    });
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'FLOW_PING') {
      ensureHud();
      sendResponse({ ok: true, url: location.href, running: activeJobRunning, jobId: activeJobRef?.jobId || '' });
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
        running: activeJobRunning,
      });
      return true;
    }
    if (msg?.type === 'FLOW_NET_MEDIA_FOUND' && msg.media && msg.media.url) {
      if (
        manualResolveFn &&
        activeJobRef &&
        (!msg.jobId || msg.jobId === activeJobRef.jobId) &&
        activeJobRef.kind === msg.media.kind
      ) {
        const fn = manualResolveFn;
        manualResolveFn = null;
        fn({
          ok: true,
          mediaUrl: normalizeMediaUrl(msg.media.url),
          mimeType: msg.media.mimeType || (msg.media.kind === 'video' ? 'video/mp4' : 'image/png'),
          source: 'webRequest-push',
        });
      }
      sendResponse({ ok: true });
      return true;
    }
    if (msg?.type === 'FLOW_START_JOB' && msg.job) {
      // Immediate ACK (<50ms) so MV3 Service Worker never drops long-lived message ports!
      sendResponse({ ok: true, accepted: true, jobId: msg.job.jobId });
      void runAndReportFlowJob(msg.job);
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
    body { width: 370px; margin: 0; padding: 14px; font-family: system-ui, -apple-system, sans-serif; background: #0a0f1e; color: #e2e8f0; font-size: 12px; }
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
    .indigo { background: #4f46e5; color: white; }
    .emerald { background: #059669; color: white; }
    .amber { background: rgba(245,158,11,0.2); color: #fde68a; border: 1px solid rgba(245,158,11,0.45); }
    .secondary { background: #1e293b; color: #e2e8f0; border: 1px solid #334155; }
    .status { margin-top: 10px; padding: 8px 10px; border-radius: 8px; background: #111827; border: 1px solid #1e293b; font-size: 11px; line-height: 1.45; white-space: pre-line; word-break: break-word; }
    .chk { display: flex; align-items: center; gap: 6px; margin-top: 8px; cursor: pointer; }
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
    <span>Tự động nhận &amp; nối dây chuyền Ảnh → Video trên Google Flow</span>
  </label>
  <label class="chk">
    <input id="silentMode" type="checkbox" checked />
    <span>Chạy ngầm không nhảy tab (giữ nguyên tab đang làm việc)</span>
  </label>
  <div class="row">
    <button id="saveBtn" class="primary">Lưu &amp; Kết nối</button>
    <button id="openFlowBtn" class="secondary">Mở Google Flow</button>
  </div>
  <div class="row">
    <button id="silentWinBtn" class="indigo">Mở / Tách cửa sổ Flow riêng (thu nhỏ)</button>
  </div>
  <div class="row">
    <button id="pinTabBtn" class="secondary">Gắn tab hiện tại làm Flow</button>
    <button id="runNowBtn" class="emerald">Chạy ngay</button>
  </div>
  <div class="row">
    <button id="resetJobBtn" class="amber">Reset tác vụ kẹt &amp; quét lại</button>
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
const EXPECTED_VERSION = (self.DEFAULT_FLOW_BRIDGE_CONFIG && self.DEFAULT_FLOW_BRIDGE_CONFIG.version) || '2.2.4';

function getDefaultsSig() {
  const d = self.DEFAULT_FLOW_BRIDGE_CONFIG || {};
  const u = String(d.appUrl || '').trim().replace(/\\/+$/, '');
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
        appUrl: String(activeUrl).trim().replace(/\\/+$/, ''),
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
  const appUrl = document.getElementById('appUrl').value.trim().replace(/\\/+$/, '');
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
        '" vì đây KHÔNG phải trang Google Flow!\\nHãy bấm "Mở Google Flow" hoặc chuyển sang tab labs.google/fx/tools/flow trước rồi mới bấm lại.';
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
`;

  const readmeTxt = `HƯỚNG DẪN CÀI ĐẶT GOOGLE FLOW AUTO-BRIDGE v${FLOW_BRIDGE_LATEST_VERSION} (CHROME EXTENSION)
====================================================================

Gói Extension này đã tự động cấu hình sẵn:
- App URL: ${cleanUrl}
- Bridge Token: ${cfg.token}

ĐIỂM NÂNG CẤP NỔI BẬT BẢN v${FLOW_BRIDGE_LATEST_VERSION}:
- Chế độ CHẠY NGẦM KHÔNG NHẢY TAB (mặc định BẬT): giữ nguyên tab bạn đang làm việc, không bao giờ tự chuyển sang tab Flow và chống Chrome ngủ nền tab Flow.
- Nút "Mở / Tách cửa sổ Flow riêng (thu nhỏ)" (có cả trong popup Extension & trên khung nổi Flow): tách tab Flow sang cửa sổ Chrome độc lập rồi thu nhỏ xuống thanh taskbar để tận dụng tín dụng Google Flow hoàn toàn ở nền.
- Ghi nhớ nút Gửi trên Flow (1 lần) với khung viền chọn trực quan + lưu theo SVG/vị trí/CSS + tự ưu tiên bấm nút đã học.
- Bắt Video Veo 4 lớp + đẩy phân đoạn 4MB + tự động nối dây chuyền Ảnh -> Video -> Ghép phim MP4.

CÁCH CÀI / CẬP NHẬT TRONG 30 GIÂY:
1. Giải nén tệp ZIP này đè lên thư mục tiện ích cũ (hoặc xóa bản cũ trong chrome://extensions).
2. Mở Chrome -> chrome://extensions -> bấm Tải lại ↻ (hoặc Load unpacked nếu cài mới).
3. Mở https://labs.google/fx/tools/flow -> vào 1 Dự án mới (New project) -> bấm "Tách & thu nhỏ cửa sổ Flow chạy ngầm".
4. Quay lại App làm việc bình thường — Extension sẽ tự chạy ngầm, tạo ảnh & video bằng tín dụng Google Flow và gửi thẳng về App!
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
