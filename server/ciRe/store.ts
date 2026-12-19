import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import {
  CI_RE_DEFAULT_AUDIO_MIX,
  CI_RE_DEFAULT_EDITING_POLICY,
  CI_RE_DEFAULT_OUTPUT_CONFIG,
  CI_RE_DEFAULT_POST_PROCESS,
  CI_RE_DEFAULT_SUBTITLE_STYLE,
  CI_RE_MAX_SOURCE_SEGMENT_DURATION,
  CI_RE_RESOLUTION_MAP,
  type CiReProject,
  type CiReProjectLog,
  type CiReRenderJob,
} from '../../src/types/ciRe';
import { DEFAULT_BATCH_LOCALIZATION } from '../../src/types/bilibili';

export const CI_RE_DATA_ROOT = path.resolve(process.cwd(), 'data', 'ci_re');
export const CI_RE_STORE_FILE = path.join(CI_RE_DATA_ROOT, 'store.json');
export const CI_RE_PROJECTS_ROOT = path.join(CI_RE_DATA_ROOT, 'projects');
export const CI_RE_UPLOAD_TMP_ROOT = path.join(CI_RE_DATA_ROOT, 'tmp_uploads');

export const CI_RE_PROJECT_SUBDIRS = [
  'source',
  'analysis',
  'scenes',
  'thumbnails',
  'edl',
  'timeline',
  'narration',
  'audio',
  'subtitles',
  'render_temp',
  'output',
  'logs',
] as const;

export type CiReProjectSubdir = (typeof CI_RE_PROJECT_SUBDIRS)[number];

interface CiReStoreData {
  version: number;
  projects: CiReProject[];
  jobs: CiReRenderJob[];
  logsByProject: Record<string, CiReProjectLog[]>;
}

interface CiReChunkUploadSession {
  uploadId: string;
  projectId: string;
  fileName: string;
  safeFileName: string;
  tempPath: string;
  expectedBytes: number;
  receivedBytes: number;
  createdAt: number;
}

const MAX_PROJECTS_LOGS = 250;
const UPLOAD_SESSION_TTL_MS = 2 * 60 * 60 * 1000;
const activeUploadSessions = new Map<string, CiReChunkUploadSession>();

let cachedStore: CiReStoreData | null = null;

function ensureDir(dirPath: string): void {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

export function generateCiReId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

export function sanitizeCiReFileName(raw: string): string {
  const base = path.basename(String(raw || 'video.mp4')).trim();
  const ext = path.extname(base).toLowerCase() || '.mp4';
  const safeExt = ['.mp4', '.mov', '.mkv', '.webm', '.m4v', '.avi', '.mp3', '.wav', '.m4a', '.srt', '.ass', '.jpg', '.jpeg', '.png'].includes(ext)
    ? ext
    : '.mp4';
  const stem = base
    .slice(0, base.length - path.extname(base).length)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\w\-. ]+/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 80) || 'video';
  return `${stem}${safeExt}`;
}

export function getCiReProjectDir(projectId: string, subdir?: CiReProjectSubdir): string {
  const safeId = String(projectId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeId) {
    throw new Error('Mã dự án CI-RE không hợp lệ.');
  }
  const base = path.join(CI_RE_PROJECTS_ROOT, safeId);
  return subdir ? path.join(base, subdir) : base;
}

export function ensureCiReProjectDirs(projectId: string): string {
  ensureDir(CI_RE_DATA_ROOT);
  ensureDir(CI_RE_PROJECTS_ROOT);
  const root = getCiReProjectDir(projectId);
  ensureDir(root);
  for (const sub of CI_RE_PROJECT_SUBDIRS) {
    ensureDir(path.join(root, sub));
  }
  return root;
}

function loadStore(): CiReStoreData {
  if (cachedStore) return cachedStore;
  ensureDir(CI_RE_DATA_ROOT);
  ensureDir(CI_RE_PROJECTS_ROOT);
  if (fs.existsSync(CI_RE_STORE_FILE)) {
    try {
      const raw = fs.readFileSync(CI_RE_STORE_FILE, 'utf8');
      const parsed = JSON.parse(raw) as Partial<CiReStoreData>;
      cachedStore = {
        version: 1,
        projects: Array.isArray(parsed.projects) ? parsed.projects : [],
        jobs: Array.isArray(parsed.jobs) ? parsed.jobs : [],
        logsByProject: parsed.logsByProject && typeof parsed.logsByProject === 'object' ? parsed.logsByProject : {},
      };
      return cachedStore;
    } catch (err) {
      console.warn('[CI-RE Store] Failed to parse store.json, starting fresh:', err);
    }
  }
  cachedStore = {
    version: 1,
    projects: [],
    jobs: [],
    logsByProject: {},
  };
  return cachedStore;
}

function persistStore(): void {
  const store = loadStore();
  ensureDir(CI_RE_DATA_ROOT);
  const tmpFile = `${CI_RE_STORE_FILE}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(store, null, 2), 'utf8');
  fs.renameSync(tmpFile, CI_RE_STORE_FILE);
}

/**
 * Mark interrupted running jobs as failed on boot so UI reflects true state after restart.
 */
export function recoverInterruptedCiReJobs(): void {
  const store = loadStore();
  let changed = false;
  const now = new Date().toISOString();
  for (const job of store.jobs) {
    if (job.status === 'running' || job.status === 'queued') {
      job.status = 'failed';
      job.errorCode = 'INTERRUPTED_BY_RESTART';
      job.errorMessage = 'Tác vụ bị gián đoạn do máy chủ khởi động lại. Bạn có thể chạy lại tác vụ.';
      job.finishedAt = now;
      changed = true;
    }
  }
  for (const project of store.projects) {
    if (
      project.status === 'analyzing' ||
      project.status === 'planning_edit' ||
      project.status === 'rendering' ||
      project.status === 'quality_checking'
    ) {
      project.status = project.edl ? 'editing' : project.analysisResult ? 'analysis_completed' : 'draft';
      project.activeRenderJobId = null;
      project.progressMessage = 'Tác vụ trước bị gián đoạn do khởi động lại máy chủ. Sẵn sàng chạy lại.';
      project.updatedAt = now;
      changed = true;
    }
  }
  if (changed) {
    persistStore();
  }
}

export function listCiReProjects(ownerId?: string): CiReProject[] {
  const store = loadStore();
  const filtered = ownerId
    ? store.projects.filter((p) => p.ownerId === ownerId || p.ownerId === 'local' || !p.ownerId)
    : store.projects;
  return [...filtered].sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
}

export function getCiReProject(projectId: string): CiReProject | null {
  const store = loadStore();
  return store.projects.find((p) => p.id === projectId) || null;
}

export function createCiReProject(input?: {
  ownerId?: string;
  name?: string;
  outputConfig?: Partial<CiReProject['outputConfig']>;
  editingPolicy?: Partial<CiReProject['editingPolicy']>;
}): CiReProject {
  const store = loadStore();
  const now = new Date().toISOString();
  const id = generateCiReId('cire');
  ensureCiReProjectDirs(id);

  const outputCfg = {
    ...CI_RE_DEFAULT_OUTPUT_CONFIG,
    ...(input?.outputConfig || {}),
  };
  const ratioMeta = CI_RE_RESOLUTION_MAP[outputCfg.aspectRatio] || CI_RE_RESOLUTION_MAP['9:16'];
  outputCfg.resolution = ratioMeta.label;

  const project: CiReProject = {
    id,
    ownerId: input?.ownerId || 'local',
    name: String(input?.name || '').trim() || `Dự án CI-RE ${new Date().toLocaleDateString('vi-VN')}`,
    status: 'draft',
    progressPct: 0,
    progressMessage: 'Sẵn sàng nạp video nguồn.',
    lastError: '',
    sourceVideo: null,
    outputConfig: outputCfg,
    editingPolicy: {
      ...CI_RE_DEFAULT_EDITING_POLICY,
      ...(input?.editingPolicy || {}),
      maxSourceSegmentDurationSeconds: CI_RE_MAX_SOURCE_SEGMENT_DURATION,
    },
    audioMixConfig: { ...CI_RE_DEFAULT_AUDIO_MIX },
    subtitleStyle: { ...CI_RE_DEFAULT_SUBTITLE_STYLE },
    postProcess: { ...CI_RE_DEFAULT_POST_PROCESS },
    localizationConfig: { ...DEFAULT_BATCH_LOCALIZATION, enabled: false },
    analysisResult: null,
    scenes: [],
    creativePlan: null,
    edl: null,
    timelineVersions: [],
    narrationSegments: [],
    subtitleCues: [],
    activeSubtitleFile: null,
    qcReport: null,
    outputFile: null,
    outputHistory: [],
    renderJobIds: [],
    activeRenderJobId: null,
    createdAt: now,
    updatedAt: now,
  };

  store.projects.unshift(project);
  store.logsByProject[id] = [];
  persistStore();
  appendCiReLog(id, 'info', 'project', `Đã tạo dự án "${project.name}".`);
  return project;
}

export function updateCiReProject(
  projectId: string,
  updater: (project: CiReProject) => CiReProject | void
): CiReProject | null {
  const store = loadStore();
  const idx = store.projects.findIndex((p) => p.id === projectId);
  if (idx < 0) return null;
  const current = store.projects[idx];
  const result = updater(current);
  const next = result ? result : current;
  // Always enforce max 8.0s policy
  next.editingPolicy.maxSourceSegmentDurationSeconds = CI_RE_MAX_SOURCE_SEGMENT_DURATION;
  const ratioMeta = CI_RE_RESOLUTION_MAP[next.outputConfig.aspectRatio];
  if (ratioMeta) {
    next.outputConfig.resolution = ratioMeta.label;
  }
  next.updatedAt = new Date().toISOString();
  store.projects[idx] = next;
  persistStore();
  return next;
}

export function duplicateCiReProject(projectId: string, newName?: string): CiReProject | null {
  const orig = getCiReProject(projectId);
  if (!orig) return null;
  const store = loadStore();
  const now = new Date().toISOString();
  const id = generateCiReId('cire');
  ensureCiReProjectDirs(id);

  // Copy thumbnails/audio/subtitles if present, keep reference to source file
  const copySubdir = (sub: CiReProjectSubdir) => {
    const srcDir = getCiReProjectDir(projectId, sub);
    const dstDir = getCiReProjectDir(id, sub);
    if (!fs.existsSync(srcDir)) return;
    for (const file of fs.readdirSync(srcDir)) {
      const s = path.join(srcDir, file);
      const d = path.join(dstDir, file);
      try {
        if (fs.statSync(s).isFile()) fs.copyFileSync(s, d);
      } catch {
        // skip
      }
    }
  };
  copySubdir('thumbnails');
  copySubdir('audio');
  copySubdir('subtitles');

  const cloned: CiReProject = JSON.parse(JSON.stringify(orig));
  cloned.id = id;
  cloned.name = String(newName || '').trim() || `${orig.name} (Bản sao)`;
  cloned.status = orig.edl ? 'editing' : orig.analysisResult ? 'analysis_completed' : 'draft';
  cloned.activeRenderJobId = null;
  cloned.renderJobIds = [];
  cloned.outputFile = null;
  cloned.outputHistory = [];
  cloned.qcReport = null;
  cloned.createdAt = now;
  cloned.updatedAt = now;

  // Remap thumbnail/audio URLs to the new projectId
  cloned.scenes = (cloned.scenes || []).map((sc) => ({
    ...sc,
    thumbnailUrl: sc.thumbnailFileName
      ? `/api/ci-re/projects/${id}/thumbnails/${encodeURIComponent(sc.thumbnailFileName)}`
      : sc.thumbnailUrl,
  }));
  cloned.narrationSegments = (cloned.narrationSegments || []).map((ns) => ({
    ...ns,
    audioUrl: ns.audioFileName
      ? `/api/ci-re/projects/${id}/audio/${encodeURIComponent(ns.audioFileName)}`
      : ns.audioUrl,
  }));
  if (cloned.edl) {
    cloned.edl.projectId = id;
    cloned.edl.segments = cloned.edl.segments.map((seg) => ({
      ...seg,
      thumbnailUrl: seg.thumbnailUrl
        ? seg.thumbnailUrl.replace(`/projects/${projectId}/`, `/projects/${id}/`)
        : seg.thumbnailUrl,
    }));
  }

  store.projects.unshift(cloned);
  store.logsByProject[id] = [];
  persistStore();
  appendCiReLog(id, 'info', 'project', `Đã nhân bản từ dự án "${orig.name}".`);
  return cloned;
}

export function deleteCiReProject(projectId: string): boolean {
  const store = loadStore();
  const idx = store.projects.findIndex((p) => p.id === projectId);
  if (idx < 0) return false;
  store.projects.splice(idx, 1);
  store.jobs = store.jobs.filter((j) => j.projectId !== projectId);
  delete store.logsByProject[projectId];
  persistStore();

  try {
    const dir = getCiReProjectDir(projectId);
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch (err) {
    console.warn('[CI-RE Store] Failed to remove project directory:', err);
  }
  return true;
}

export function saveCiReJob(job: CiReRenderJob): CiReRenderJob {
  const store = loadStore();
  const idx = store.jobs.findIndex((j) => j.jobId === job.jobId);
  if (idx >= 0) {
    store.jobs[idx] = job;
  } else {
    store.jobs.unshift(job);
  }
  // Keep latest 120 jobs
  if (store.jobs.length > 120) {
    store.jobs = store.jobs.slice(0, 120);
  }
  persistStore();
  return job;
}

export function getCiReJob(jobId: string): CiReRenderJob | null {
  const store = loadStore();
  return store.jobs.find((j) => j.jobId === jobId) || null;
}

export function listCiReJobs(projectId?: string): CiReRenderJob[] {
  const store = loadStore();
  const filtered = projectId ? store.jobs.filter((j) => j.projectId === projectId) : store.jobs;
  return [...filtered].sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime());
}

export function appendCiReLog(
  projectId: string,
  level: 'info' | 'warn' | 'error',
  stage: string,
  message: string
): CiReProjectLog {
  const store = loadStore();
  const entry: CiReProjectLog = {
    id: generateCiReId('log'),
    timestamp: new Date().toISOString(),
    level,
    stage,
    message: String(message || '').slice(0, 1500),
  };
  if (!store.logsByProject[projectId]) {
    store.logsByProject[projectId] = [];
  }
  store.logsByProject[projectId].unshift(entry);
  if (store.logsByProject[projectId].length > MAX_PROJECTS_LOGS) {
    store.logsByProject[projectId] = store.logsByProject[projectId].slice(0, MAX_PROJECTS_LOGS);
  }
  persistStore();

  // Also append JSONL line inside project logs folder
  try {
    const logDir = getCiReProjectDir(projectId, 'logs');
    ensureDir(logDir);
    fs.appendFileSync(path.join(logDir, 'pipeline.jsonl'), `${JSON.stringify(entry)}\n`, 'utf8');
  } catch {
    // non-fatal
  }
  return entry;
}

export function listCiReLogs(projectId: string, limit = 100): CiReProjectLog[] {
  const store = loadStore();
  const logs = store.logsByProject[projectId] || [];
  return logs.slice(0, Math.max(1, Math.min(250, limit)));
}

export function saveCiReProjectJsonArtifact(
  projectId: string,
  subdir: CiReProjectSubdir,
  fileName: string,
  data: unknown
): string {
  const dir = getCiReProjectDir(projectId, subdir);
  ensureDir(dir);
  const fullPath = path.join(dir, sanitizeCiReFileName(fileName));
  fs.writeFileSync(fullPath, JSON.stringify(data, null, 2), 'utf8');
  return fullPath;
}

// ---- Chunked Upload Helpers (avoids HTTP 413 behind Cloud Run proxy) ----

function cleanupExpiredUploads(): void {
  const now = Date.now();
  for (const [id, sess] of activeUploadSessions.entries()) {
    if (now - sess.createdAt > UPLOAD_SESSION_TTL_MS) {
      activeUploadSessions.delete(id);
      try {
        if (fs.existsSync(sess.tempPath)) fs.unlinkSync(sess.tempPath);
      } catch {
        // ignore
      }
    }
  }
}

export function initCiReSourceChunkUpload(params: {
  projectId: string;
  fileName: string;
  totalSizeBytes: number;
}): { uploadId: string; safeFileName: string } {
  cleanupExpiredUploads();
  ensureDir(CI_RE_UPLOAD_TMP_ROOT);
  const uploadId = generateCiReId('upl');
  const safeFileName = sanitizeCiReFileName(params.fileName);
  const tempPath = path.join(CI_RE_UPLOAD_TMP_ROOT, `${uploadId}_${safeFileName}.part`);
  fs.writeFileSync(tempPath, Buffer.alloc(0));
  activeUploadSessions.set(uploadId, {
    uploadId,
    projectId: params.projectId,
    fileName: params.fileName,
    safeFileName,
    tempPath,
    expectedBytes: Math.max(0, Number(params.totalSizeBytes || 0)),
    receivedBytes: 0,
    createdAt: Date.now(),
  });
  return { uploadId, safeFileName };
}

export function appendCiReSourceChunk(uploadId: string, chunkBuffer: Buffer): { receivedBytes: number } {
  const sess = activeUploadSessions.get(uploadId);
  if (!sess) {
    throw new Error('Phiên tải tệp lên không tồn tại hoặc đã hết hạn.');
  }
  fs.appendFileSync(sess.tempPath, chunkBuffer);
  sess.receivedBytes += chunkBuffer.length;
  return { receivedBytes: sess.receivedBytes };
}

export function completeCiReSourceChunkUpload(uploadId: string): {
  projectId: string;
  fileName: string;
  filePath: string;
  sizeBytes: number;
} {
  const sess = activeUploadSessions.get(uploadId);
  if (!sess) {
    throw new Error('Phiên tải tệp lên không tồn tại hoặc đã hết hạn.');
  }
  activeUploadSessions.delete(uploadId);

  const srcDir = getCiReProjectDir(sess.projectId, 'source');
  ensureDir(srcDir);

  let targetName = sess.safeFileName;
  let targetPath = path.join(srcDir, targetName);
  if (fs.existsSync(targetPath)) {
    const ext = path.extname(targetName);
    const stem = path.basename(targetName, ext);
    targetName = `${stem}_${Date.now().toString(36)}${ext}`;
    targetPath = path.join(srcDir, targetName);
  }

  fs.renameSync(sess.tempPath, targetPath);
  const stat = fs.statSync(targetPath);
  return {
    projectId: sess.projectId,
    fileName: targetName,
    filePath: targetPath,
    sizeBytes: stat.size,
  };
}

export function abortCiReSourceChunkUpload(uploadId: string): void {
  const sess = activeUploadSessions.get(uploadId);
  if (!sess) return;
  activeUploadSessions.delete(uploadId);
  try {
    if (fs.existsSync(sess.tempPath)) fs.unlinkSync(sess.tempPath);
  } catch {
    // ignore
  }
}

export function ensureUniqueOutputPath(projectId: string, desiredFileName: string): {
  fileName: string;
  filePath: string;
} {
  const outDir = getCiReProjectDir(projectId, 'output');
  ensureDir(outDir);
  const safe = sanitizeCiReFileName(desiredFileName);
  const ext = path.extname(safe) || '.mp4';
  const stem = path.basename(safe, ext);
  let candidate = `${stem}${ext}`;
  let full = path.join(outDir, candidate);
  let counter = 2;
  while (fs.existsSync(full)) {
    candidate = `${stem}_v${counter}${ext}`;
    full = path.join(outDir, candidate);
    counter += 1;
  }
  return { fileName: candidate, filePath: full };
}

recoverInterruptedCiReJobs();
