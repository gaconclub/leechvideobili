import fs from 'fs';
import os from 'os';
import path from 'path';
import express, { type Request, type Response } from 'express';
import { derivativeJobs, getStudioAsset, listStudioLibraryVideos } from '../derivative';
import { detectAvailableHwH264Encoder } from '../ffmpegUtils';
import { detectLocalAiStatus } from '../localAi';
import { normalizeBatchLocalizationConfig } from '../batchLocalization';
import {
  browseCiLocalDirectory,
  getCiLocalFsCapabilities,
  isAllowedLocalDiskVideoPath,
  resolveContentLocalVideoFile,
} from '../channelIntelligence/productionService';
import { getCiContentItemByIdAnyOwner, listCiContentItems, listCiReferenceChannels } from '../channelIntelligence/store';
import { analyzeChannelByUrl } from '../channelIntelligence/researchService';
import {
  CI_RE_DEFAULT_POST_PROCESS,
  CI_RE_MAX_SOURCE_SEGMENT_DURATION,
  CI_RE_RESOLUTION_MAP,
  type CiReAspectRatio,
  type CiReEdl,
  type CiReEdlSegment,
  type CiReSourceOrigin,
  type CiReSystemCapabilities,
  type CiReTimelineVersion,
} from '../../src/types/ciRe';
import { MAX_SOURCE_SEGMENT_DURATION, validateEdl } from './edlValidator';
import { checkCiReAiReadiness, optimizeTimelineWithAi } from './aiAdapter';
import {
  analyzeProjectWithAi,
  checkFfmpegCapabilities,
  generateCreativePlanAndEdl,
  probeSourceVideo,
} from './mediaService';
import {
  generateProjectNarrationScript,
  generateProjectSubtitles,
  getCiReTtsReadiness,
  synthesizeProjectNarrationTts,
  writeSubtitleFiles,
} from './audioSubtitleService';
import { cancelCiReRenderJob, runQualityControl, startCiReRenderJob } from './renderEngine';
import {
  abortCiReSourceChunkUpload,
  appendCiReLog,
  appendCiReSourceChunk,
  completeCiReSourceChunkUpload,
  createCiReProject,
  deleteCiReProject,
  duplicateCiReProject,
  ensureCiReProjectDirs,
  generateCiReId,
  getCiReJob,
  getCiReProject,
  getCiReProjectDir,
  initCiReSourceChunkUpload,
  listCiReJobs,
  listCiReLogs,
  listCiReProjects,
  sanitizeCiReFileName,
  saveCiReProjectJsonArtifact,
  updateCiReProject,
} from './store';

export interface CiReRouterDeps {
  resolveDownloadJobFile?: (jobId: string) => {
    filePath: string;
    fileName: string;
    fileSize: number;
    contentType: string;
  } | null;
}

function sendError(res: Response, status: number, code: string, message: string, details?: unknown) {
  return res.status(status).json({ error: message, code, ...(details ? { details } : {}) });
}

function isLocalLoopbackRequest(req: Request): boolean {
  if (process.env.K_SERVICE || process.env.CLOUD_RUN_JOB) return false;
  const host = String(req.hostname || '').toLowerCase();
  if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1') return false;
  const xff = String(req.headers['x-forwarded-for'] || '').trim();
  if (xff && !/^127\.0\.0\.1|::1|::ffff:127\.0\.0\.1/.test(xff)) return false;
  const remote = String(req.socket?.remoteAddress || req.ip || '');
  return (
    remote === '127.0.0.1' ||
    remote === '::1' ||
    remote === '::ffff:127.0.0.1' ||
    remote === ''
  );
}

function streamFileWithRange(req: Request, res: Response, filePath: string, downloadName?: string) {
  if (!filePath || !fs.existsSync(filePath)) {
    return sendError(res, 404, 'FILE_NOT_FOUND', 'Không tìm thấy tệp media.');
  }
  const stat = fs.statSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const mimeMap: Record<string, string> = {
    '.mp4': 'video/mp4',
    '.m4v': 'video/mp4',
    '.mov': 'video/quicktime',
    '.webm': 'video/webm',
    '.mkv': 'video/x-matroska',
    '.avi': 'video/x-msvideo',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.m4a': 'audio/mp4',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.srt': 'text/plain; charset=utf-8',
    '.ass': 'text/plain; charset=utf-8',
  };
  const contentType = mimeMap[ext] || 'application/octet-stream';

  if (downloadName) {
    res.setHeader('Content-Disposition', `attachment; filename="${sanitizeCiReFileName(downloadName)}"`);
  }

  const rangeHeader = req.headers.range;
  if (rangeHeader && !downloadName) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader).trim());
    if (match) {
      const start = match[1] ? Number(match[1]) : 0;
      const end = match[2] ? Math.min(stat.size - 1, Number(match[2])) : stat.size - 1;
      if (Number.isFinite(start) && Number.isFinite(end) && start >= 0 && start <= end && end < stat.size) {
        res.status(206);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Content-Length', String(end - start + 1));
        res.setHeader('Content-Type', contentType);
        const stream = fs.createReadStream(filePath, { start, end });
        stream.on('error', () => {
          if (!res.headersSent) res.status(500).end();
          else res.destroy();
        });
        return stream.pipe(res);
      }
    }
  }

  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Length', String(stat.size));
  res.setHeader('Accept-Ranges', 'bytes');
  const stream = fs.createReadStream(filePath);
  stream.on('error', () => {
    if (!res.headersSent) res.status(500).end();
    else res.destroy();
  });
  return stream.pipe(res);
}

function safeResolveChildPath(baseDir: string, fileName: string): string | null {
  const clean = path.basename(String(fileName || ''));
  if (!clean || clean === '.' || clean === '..') return null;
  const full = path.resolve(baseDir, clean);
  const rel = path.relative(path.resolve(baseDir), full);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return fs.existsSync(full) ? full : null;
}

function isPathInsideDir(filePath: string, dirPath: string): boolean {
  if (!filePath || !dirPath) return false;
  const resolvedFile = path.resolve(filePath);
  const resolvedDir = path.resolve(dirPath);
  const rel = path.relative(resolvedDir, resolvedFile);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function isVolatileTempSourcePath(filePath: string): boolean {
  const resolved = path.resolve(filePath);
  if (isPathInsideDir(resolved, os.tmpdir())) return true;
  const normalized = resolved.replace(/\\/g, '/').toLowerCase();
  return normalized.includes('/bili-downloads/');
}

async function copySourceIntoProjectDir(
  projectId: string,
  sourceFilePath: string,
  displayName: string
): Promise<{ filePath: string; fileName: string }> {
  ensureCiReProjectDirs(projectId);
  const srcDir = getCiReProjectDir(projectId, 'source');
  if (isPathInsideDir(sourceFilePath, srcDir)) {
    return {
      filePath: path.resolve(sourceFilePath),
      fileName: displayName || path.basename(sourceFilePath),
    };
  }
  const safeBase = sanitizeCiReFileName(displayName || path.basename(sourceFilePath));
  let targetName = safeBase;
  let targetPath = path.join(srcDir, targetName);
  if (fs.existsSync(targetPath)) {
    const ext = path.extname(targetName);
    const stem = path.basename(targetName, ext);
    targetName = `${stem}_${Date.now().toString(36)}${ext}`;
    targetPath = path.join(srcDir, targetName);
  }
  const partPath = `${targetPath}.part`;
  try {
    await fs.promises.copyFile(sourceFilePath, partPath);
    fs.renameSync(partPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
  return {
    filePath: targetPath,
    fileName: displayName || targetName,
  };
}

function removeOwnedSourceFileIfExists(projectId: string, filePath?: string | null): void {
  if (!filePath) return;
  try {
    const srcDir = getCiReProjectDir(projectId, 'source');
    if (isPathInsideDir(filePath, srcDir) && fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // ignore cleanup error
  }
}

export function createCiReRouter(deps?: CiReRouterDeps): express.Router {
  const router = express.Router();

  // ---- System Capabilities & Real Readiness Status ----
  router.get('/status', async (req, res) => {
    try {
      const [ff, hwEncoder, aiProviders, ttsProviders, localAi] = await Promise.all([
        checkFfmpegCapabilities(),
        detectAvailableHwH264Encoder().catch(() => null),
        checkCiReAiReadiness(),
        getCiReTtsReadiness(),
        detectLocalAiStatus(undefined, false).catch(() => ({ fasterWhisperInstalled: false })),
      ]);

      const localFsCaps = getCiLocalFsCapabilities();
      const capabilities: CiReSystemCapabilities = {
        ffmpegAvailable: ff.ffmpegAvailable,
        ffprobeAvailable: ff.ffprobeAvailable,
        hwEncoder: hwEncoder || null,
        whisperAvailable: Boolean((localAi as any).fasterWhisperInstalled),
        localFsAvailable: Boolean(localFsCaps.available && isLocalLoopbackRequest(req)),
        aiProviders,
        ttsProviders,
      };
      return res.json({
        maxSourceSegmentDurationSeconds: CI_RE_MAX_SOURCE_SEGMENT_DURATION,
        capabilities,
      });
    } catch (err: any) {
      return sendError(res, 500, 'STATUS_ERROR', String(err?.message || 'Lỗi kiểm tra trạng thái hệ thống CI-RE.'));
    }
  });

  // ---- Available Sources from GaConPro (Studio + CI-07 Content Library) ----
  router.get('/sources/available', (req, res) => {
    try {
      const studioVideos = listStudioLibraryVideos().map((v) => ({
        origin: 'studio' as CiReSourceOrigin,
        refId: v.localAssetId || v.jobId || v.id,
        title: v.title,
        fileName: `${v.title}.mp4`,
        durationSec: v.durationSec || 0,
        resolution: v.resolution || '',
        previewUrl: v.previewUrl,
        kind: v.kind,
      }));

      const ciItemsRaw = listCiContentItems({ ownerId: 'local' }) || [];
      const ciVideos = ciItemsRaw
        .filter((it) => it.localFileName || it.localDiskPath || it.mediaUrl)
        .slice(0, 80)
        .map((it) => ({
          origin: 'ci_content' as CiReSourceOrigin,
          refId: it.id,
          title: it.title,
          fileName: it.localFileName || (it.localDiskPath ? path.basename(it.localDiskPath) : `${it.title}.mp4`),
          durationSec: it.durationSec || 0,
          resolution: it.aspectRatio || '',
          previewUrl: it.mediaUrl || '',
          kind: 'ci_content',
        }));

      return res.json({
        studioVideos,
        ciVideos,
        localFsAvailable: Boolean(getCiLocalFsCapabilities().available && isLocalLoopbackRequest(req)),
      });
    } catch (err: any) {
      return sendError(res, 500, 'SOURCE_LIST_ERROR', String(err?.message || 'Không tải được danh sách video nguồn.'));
    }
  });

  // ---- Channel Lookup (reuses CI-03 Channel Analyzer without altering CI-03 workflow) ----
  router.get('/channels/saved', (req, res) => {
    try {
      const q = typeof req.query.q === 'string' ? req.query.q.trim() : undefined;
      const items = listCiReferenceChannels({ ownerId: 'local', q }).slice(0, 30);
      return res.json({
        channels: items.map((ch) => ({
          id: ch.id,
          channelName: ch.channelName,
          channelUrl: ch.channelUrl,
          platform: ch.platform,
          avatarUrl: ch.avatarUrl || '',
          subscriberCount: ch.subscriberCount ?? null,
          videos: (ch.sampledVideos || []).map((v) => ({
            id: v.id,
            title: v.title,
            url: v.url,
            thumbnailUrl: v.thumbnailUrl || '',
            durationSec: v.durationSec || 0,
            views: v.views || 0,
            publishedAt: v.publishedAt || '',
            platform: ch.platform,
            author: ch.channelName,
          })),
        })),
      });
    } catch (err: any) {
      return sendError(res, 500, 'CHANNEL_LIST_ERROR', String(err?.message || 'Không tải được danh sách kênh đã quét.'));
    }
  });

  router.post('/channels/lookup', async (req, res) => {
    try {
      const rawQuery = String(req.body?.query || '').trim();
      const maxVideos = Math.max(10, Math.min(100, Number(req.body?.maxVideos) || 50));
      const sessdata = typeof req.body?.sessdata === 'string' ? req.body.sessdata : undefined;
      if (!rawQuery) {
        return sendError(res, 400, 'EMPTY_QUERY', 'Vui lòng nhập link kênh hoặc tên kênh.');
      }
      if (!/^https?:\/\//i.test(rawQuery)) {
        // Non-URL: return matching saved channels from CI-03 so client can also merge live /api/search results
        const matched = listCiReferenceChannels({ ownerId: 'local', q: rawQuery }).slice(0, 10);
        return res.json({
          mode: 'name_match',
          savedChannels: matched.map((ch) => ({
            id: ch.id,
            channelName: ch.channelName,
            channelUrl: ch.channelUrl,
            platform: ch.platform,
            avatarUrl: ch.avatarUrl || '',
            subscriberCount: ch.subscriberCount ?? null,
            videos: (ch.sampledVideos || []).map((v) => ({
              id: v.id,
              title: v.title,
              url: v.url,
              thumbnailUrl: v.thumbnailUrl || '',
              durationSec: v.durationSec || 0,
              views: v.views || 0,
              publishedAt: v.publishedAt || '',
              platform: ch.platform,
              author: ch.channelName,
            })),
          })),
          channel: null,
          videos: [],
        });
      }

      const analyzed = await analyzeChannelByUrl({
        ownerId: 'local',
        channelUrl: rawQuery,
        saveToLibrary: false,
        maxVideos,
        sessdata,
      });

      return res.json({
        mode: 'url_scan',
        channel: {
          id: analyzed.id,
          channelName: analyzed.channelName,
          channelUrl: analyzed.channelUrl,
          platform: analyzed.platform,
          avatarUrl: analyzed.avatarUrl || '',
          subscriberCount: analyzed.subscriberCount ?? null,
        },
        videos: (analyzed.sampledVideos || []).map((v) => ({
          id: v.id,
          title: v.title,
          url: v.url,
          thumbnailUrl: v.thumbnailUrl || '',
          durationSec: v.durationSec || 0,
          views: v.views || 0,
          publishedAt: v.publishedAt || '',
          platform: analyzed.platform,
          author: analyzed.channelName,
        })),
        savedChannels: [],
      });
    } catch (err: any) {
      return sendError(res, 400, 'CHANNEL_LOOKUP_ERROR', String(err?.message || 'Không quét được danh sách video từ kênh này.'));
    }
  });

  // ---- Localhost-only Directory Browser ----
  router.get('/local-fs/browse', (req, res) => {
    if (!isLocalLoopbackRequest(req)) {
      return sendError(res, 403, 'LOCAL_ONLY', 'Duyệt thư mục trực tiếp chỉ khả dụng khi chạy localhost.');
    }
    try {
      const rawDir = typeof req.query.dir === 'string' ? req.query.dir : undefined;
      return res.json(browseCiLocalDirectory(rawDir));
    } catch (err: any) {
      return sendError(res, 400, 'BROWSE_ERROR', String(err?.message || 'Không đọc được thư mục.'));
    }
  });

  // ---- Projects CRUD ----
  router.get('/projects', (_req, res) => {
    return res.json({ projects: listCiReProjects() });
  });

  router.post('/projects', (req, res) => {
    try {
      const body = req.body || {};
      const project = createCiReProject({
        ownerId: 'local',
        name: typeof body.name === 'string' ? body.name : undefined,
        outputConfig: body.outputConfig && typeof body.outputConfig === 'object' ? body.outputConfig : undefined,
        editingPolicy: body.editingPolicy && typeof body.editingPolicy === 'object' ? body.editingPolicy : undefined,
      });
      return res.status(201).json({ project });
    } catch (err: any) {
      return sendError(res, 400, 'PROJECT_CREATE_ERROR', String(err?.message || 'Không tạo được dự án CI-RE.'));
    }
  });

  router.get('/projects/:projectId', (req, res) => {
    const project = getCiReProject(req.params.projectId);
    if (!project) return sendError(res, 404, 'PROJECT_NOT_FOUND', 'Không tìm thấy dự án CI-RE.');
    return res.json({ project });
  });

  router.patch('/projects/:projectId', (req, res) => {
    const body = req.body || {};
    const project = updateCiReProject(req.params.projectId, (p) => {
      if (typeof body.name === 'string' && body.name.trim()) p.name = body.name.trim().slice(0, 140);
      if (body.outputConfig && typeof body.outputConfig === 'object') {
        p.outputConfig = { ...p.outputConfig, ...body.outputConfig };
        if (p.outputConfig.durationPreset === 'custom') {
          const custom = Number(p.outputConfig.customDurationSeconds);
          if (!Number.isFinite(custom) || custom <= 0) {
            p.outputConfig.customDurationSeconds = 60;
          }
        }
        const ratio = p.outputConfig.aspectRatio as CiReAspectRatio;
        if (CI_RE_RESOLUTION_MAP[ratio]) {
          p.outputConfig.resolution = CI_RE_RESOLUTION_MAP[ratio].label;
        }
      }
      if (body.editingPolicy && typeof body.editingPolicy === 'object') {
        p.editingPolicy = {
          ...p.editingPolicy,
          ...body.editingPolicy,
          // Never allow overriding hard 8.0s policy
          maxSourceSegmentDurationSeconds: CI_RE_MAX_SOURCE_SEGMENT_DURATION,
        };
      }
      if (body.audioMixConfig && typeof body.audioMixConfig === 'object') {
        p.audioMixConfig = { ...p.audioMixConfig, ...body.audioMixConfig };
      }
      if (body.subtitleStyle && typeof body.subtitleStyle === 'object') {
        p.subtitleStyle = { ...p.subtitleStyle, ...body.subtitleStyle };
      }
      if (body.postProcess && typeof body.postProcess === 'object') {
        const merged = {
          ...CI_RE_DEFAULT_POST_PROCESS,
          ...(p.postProcess || {}),
          ...body.postProcess,
        };
        merged.zoomPercent = Math.max(50, Math.min(150, Math.round(Number(merged.zoomPercent) || 100)));
        merged.speed = Math.max(0.5, Math.min(2.0, Number(Number(merged.speed || 1).toFixed(2))));
        merged.customLogoScalePercent = Math.max(5, Math.min(40, Math.round(Number(merged.customLogoScalePercent) || 15)));
        merged.customLogoOpacity = Math.max(0.2, Math.min(1.0, Number(Number(merged.customLogoOpacity ?? 0.85).toFixed(2))));
        merged.customLogoMargin = Math.max(0, Math.min(120, Math.round(Number(merged.customLogoMargin) || 24)));
        if (typeof merged.customLogoDataUrl === 'string' && merged.customLogoDataUrl.length > 4_000_000) {
          throw new Error('Ảnh logo vượt quá dung lượng cho phép (~3MB).');
        }
        p.postProcess = merged;
      }
      if (body.localizationConfig && typeof body.localizationConfig === 'object') {
        p.localizationConfig = normalizeBatchLocalizationConfig(body.localizationConfig);
      }
    });
    if (!project) return sendError(res, 404, 'PROJECT_NOT_FOUND', 'Không tìm thấy dự án CI-RE.');
    return res.json({ project });
  });

  router.post('/projects/:projectId/duplicate', (req, res) => {
    const cloned = duplicateCiReProject(req.params.projectId, req.body?.name);
    if (!cloned) return sendError(res, 404, 'PROJECT_NOT_FOUND', 'Không tìm thấy dự án CI-RE.');
    return res.status(201).json({ project: cloned });
  });

  router.delete('/projects/:projectId', (req, res) => {
    const ok = deleteCiReProject(req.params.projectId);
    if (!ok) return sendError(res, 404, 'PROJECT_NOT_FOUND', 'Không tìm thấy dự án CI-RE.');
    return res.json({ ok: true });
  });

  // ---- Source Video Assign / 4 MiB Chunked Upload / Delete / Stream ----
  async function attachValidatedSource(
    projectId: string,
    origin: CiReSourceOrigin,
    filePath: string,
    displayName: string,
    refId?: string
  ) {
    const existingProject = getCiReProject(projectId);
    const prevOwnedPath = existingProject?.sourceVideo?.filePath || null;

    let effectivePath = filePath;
    let effectiveDisplayName = displayName || path.basename(filePath);
    let copiedToProject = false;

    if (origin === 'download_job' || isVolatileTempSourcePath(filePath)) {
      const copied = await copySourceIntoProjectDir(projectId, filePath, effectiveDisplayName);
      effectivePath = copied.filePath;
      effectiveDisplayName = copied.fileName;
      copiedToProject = true;
    }

    const metadata = await probeSourceVideo(effectivePath);
    if (!metadata.readable) {
      if (copiedToProject && effectivePath !== filePath) {
        removeOwnedSourceFileIfExists(projectId, effectivePath);
      }
      throw new Error(metadata.probeError || 'Tệp video nguồn bị lỗi hoặc không đọc được bằng FFprobe.');
    }
    const stat = fs.statSync(effectivePath);
    const updated = updateCiReProject(projectId, (p) => {
      p.sourceVideo = {
        id: generateCiReId('src'),
        origin,
        refId,
        fileName: effectiveDisplayName,
        filePath: effectivePath,
        previewUrl: `/api/ci-re/projects/${projectId}/source/stream`,
        sizeBytes: stat.size,
        metadata,
        validated: true,
        addedAt: new Date().toISOString(),
      };
      // Reset stale downstream artifacts when source changes
      p.analysisResult = null;
      p.scenes = [];
      p.creativePlan = null;
      p.edl = null;
      p.narrationSegments = [];
      p.subtitleCues = [];
      p.activeSubtitleFile = null;
      p.qcReport = null;
      p.status = 'waiting_for_analysis';
      p.progressPct = 0;
      p.progressMessage = `Đã nạp nguồn "${effectiveDisplayName}" (${metadata.durationSec.toFixed(1)}s, ${metadata.width}x${metadata.height}).`;
      p.lastError = '';
    });
    if (prevOwnedPath && path.resolve(prevOwnedPath) !== path.resolve(effectivePath)) {
      removeOwnedSourceFileIfExists(projectId, prevOwnedPath);
    }
    appendCiReLog(
      projectId,
      'info',
      'source',
      `Đã gắn video nguồn (${origin}${copiedToProject ? ', đã lưu bản sao' : ''}): ${effectiveDisplayName} — ${metadata.durationSec.toFixed(1)}s, ${metadata.width}x${metadata.height}, audio=${metadata.audioMissing ? 'none' : metadata.audioCodec}.`
    );
    return updated;
  }

  async function tryRecoverMissingSourceFile(projectId: string): Promise<string | null> {
    const project = getCiReProject(projectId);
    const src = project?.sourceVideo;
    if (!src) return null;
    if (src.filePath && fs.existsSync(src.filePath)) {
      return src.filePath;
    }
    if (src.origin === 'download_job' && src.refId && deps?.resolveDownloadJobFile) {
      const recovered = deps.resolveDownloadJobFile(String(src.refId));
      if (recovered?.filePath && fs.existsSync(recovered.filePath)) {
        const copied = await copySourceIntoProjectDir(
          projectId,
          recovered.filePath,
          src.fileName || recovered.fileName
        );
        const stat = fs.statSync(copied.filePath);
        updateCiReProject(projectId, (p) => {
          if (!p.sourceVideo) return;
          p.sourceVideo.filePath = copied.filePath;
          p.sourceVideo.sizeBytes = stat.size;
        });
        appendCiReLog(
          projectId,
          'info',
          'source',
          `Đã tự động khôi phục và lưu bản sao bền vững cho video nguồn từ Tải hàng loạt: ${copied.fileName}.`
        );
        return copied.filePath;
      }
    }
    return null;
  }

  router.post('/projects/:projectId/source/assign', async (req, res) => {
    try {
      const project = getCiReProject(req.params.projectId);
      if (!project) return sendError(res, 404, 'PROJECT_NOT_FOUND', 'Không tìm thấy dự án CI-RE.');
      const { origin, refId, localDiskPath } = req.body || {};

      let resolvedPath: string | null = null;
      let displayName = '';

      if (origin === 'studio' && refId) {
        const asset = getStudioAsset(String(refId));
        if (asset && fs.existsSync(asset.filePath)) {
          resolvedPath = asset.filePath;
          displayName = asset.fileName;
        } else {
          const job = derivativeJobs.get(String(refId));
          if (job?.outputPath && fs.existsSync(job.outputPath)) {
            resolvedPath = job.outputPath;
            displayName = job.fileName || path.basename(job.outputPath);
          }
        }
      } else if (origin === 'ci_content' && refId) {
        const item = getCiContentItemByIdAnyOwner(String(refId));
        if (item) {
          const localFilePath = resolveContentLocalVideoFile(item.mediaUrl, item.localDiskPath);
          if (localFilePath && fs.existsSync(localFilePath)) {
            resolvedPath = localFilePath;
            displayName = item.localFileName || path.basename(localFilePath);
          }
        }
      } else if (origin === 'download_job' && refId && deps?.resolveDownloadJobFile) {
        const found = deps.resolveDownloadJobFile(String(refId));
        if (found?.filePath && fs.existsSync(found.filePath)) {
          resolvedPath = found.filePath;
          displayName = found.fileName;
        }
      } else if (origin === 'local_disk' && localDiskPath) {
        if (!isLocalLoopbackRequest(req)) {
          return sendError(res, 403, 'LOCAL_ONLY', 'Liên kết đường dẫn ổ đĩa trực tiếp chỉ khả dụng trên localhost.');
        }
        const allowed = isAllowedLocalDiskVideoPath(localDiskPath);
        if (allowed && fs.existsSync(allowed)) {
          resolvedPath = allowed;
          displayName = path.basename(allowed);
        }
      }

      if (!resolvedPath) {
        return sendError(res, 404, 'SOURCE_FILE_NOT_FOUND', 'Không tìm thấy tệp video nguồn hợp lệ.');
      }

      const updated = await attachValidatedSource(
        project.id,
        origin as CiReSourceOrigin,
        resolvedPath,
        displayName,
        refId ? String(refId) : undefined
      );
      return res.json({ project: updated });
    } catch (err: any) {
      return sendError(res, 400, 'SOURCE_ASSIGN_ERROR', String(err?.message || 'Lỗi gắn video nguồn.'));
    }
  });

  router.post('/projects/:projectId/source/upload-init', (req, res) => {
    try {
      const project = getCiReProject(req.params.projectId);
      if (!project) return sendError(res, 404, 'PROJECT_NOT_FOUND', 'Không tìm thấy dự án CI-RE.');
      const { fileName, totalSizeBytes } = req.body || {};
      if (!fileName) return sendError(res, 400, 'MISSING_FILENAME', 'Thiếu tên tệp video.');
      const ext = path.extname(String(fileName)).toLowerCase();
      if (!['.mp4', '.mov', '.mkv', '.webm', '.m4v', '.avi'].includes(ext)) {
        return sendError(res, 400, 'UNSUPPORTED_FORMAT', `Định dạng "${ext || 'unknown'}" không được hỗ trợ. Chỉ chấp nhận MP4, MOV, MKV, WebM, M4V, AVI.`);
      }
      const sess = initCiReSourceChunkUpload({
        projectId: project.id,
        fileName: String(fileName),
        totalSizeBytes: Number(totalSizeBytes || 0),
      });
      return res.json(sess);
    } catch (err: any) {
      return sendError(res, 400, 'UPLOAD_INIT_ERROR', String(err?.message || 'Không khởi tạo được phiên tải lên.'));
    }
  });

  router.post(
    '/projects/:projectId/source/upload/:uploadId/chunk',
    express.raw({ type: 'application/octet-stream', limit: '16mb' }),
    (req, res) => {
      try {
        const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body || '');
        if (!buf.length) return sendError(res, 400, 'EMPTY_CHUNK', 'Chunk dữ liệu rỗng.');
        const out = appendCiReSourceChunk(req.params.uploadId, buf);
        return res.json(out);
      } catch (err: any) {
        return sendError(res, 400, 'UPLOAD_CHUNK_ERROR', String(err?.message || 'Lỗi ghi chunk video.'));
      }
    }
  );

  router.post('/projects/:projectId/source/upload/:uploadId/complete', async (req, res) => {
    try {
      const done = completeCiReSourceChunkUpload(req.params.uploadId);
      const updated = await attachValidatedSource(done.projectId, 'upload', done.filePath, done.fileName);
      return res.json({ project: updated });
    } catch (err: any) {
      abortCiReSourceChunkUpload(req.params.uploadId);
      return sendError(res, 400, 'UPLOAD_COMPLETE_ERROR', String(err?.message || 'Không hoàn tất được tải lên video nguồn.'));
    }
  });

  router.delete('/projects/:projectId/source', (req, res) => {
    const prevProject = getCiReProject(req.params.projectId);
    const prevOwnedPath = prevProject?.sourceVideo?.filePath || null;
    const project = updateCiReProject(req.params.projectId, (p) => {
      p.sourceVideo = null;
      p.analysisResult = null;
      p.scenes = [];
      p.creativePlan = null;
      p.edl = null;
      p.status = 'draft';
      p.progressMessage = 'Đã gỡ video nguồn.';
    });
    if (!project) return sendError(res, 404, 'PROJECT_NOT_FOUND', 'Không tìm thấy dự án CI-RE.');
    removeOwnedSourceFileIfExists(project.id, prevOwnedPath);
    return res.json({ project });
  });

  router.get('/projects/:projectId/source/stream', async (req, res) => {
    const project = getCiReProject(req.params.projectId);
    if (!project?.sourceVideo?.filePath) {
      return sendError(res, 404, 'SOURCE_NOT_FOUND', 'Dự án chưa có video nguồn.');
    }
    let activePath: string | null = project.sourceVideo.filePath;
    if (!fs.existsSync(activePath)) {
      activePath = await tryRecoverMissingSourceFile(project.id).catch(() => null);
    }
    if (!activePath || !fs.existsSync(activePath)) {
      return sendError(
        res,
        404,
        'SOURCE_FILE_EXPIRED',
        'Tệp video nguồn gốc không còn trên máy chủ. Vui lòng tải lại hoặc chọn lại tệp video.'
      );
    }
    return streamFileWithRange(req, res, activePath);
  });

  // ---- Media Analysis & Scene Library ----
  router.post('/projects/:projectId/analyze', async (req, res) => {
    const project = getCiReProject(req.params.projectId);
    if (!project) return sendError(res, 404, 'PROJECT_NOT_FOUND', 'Không tìm thấy dự án CI-RE.');
    if (!project.sourceVideo?.filePath) {
      return sendError(res, 400, 'SOURCE_MISSING', 'Hãy chọn hoặc tải lên video nguồn trước khi phân tích.');
    }
    let activePath: string | null = project.sourceVideo.filePath;
    if (!fs.existsSync(activePath)) {
      activePath = await tryRecoverMissingSourceFile(project.id).catch(() => null);
    }
    if (!activePath || !fs.existsSync(activePath)) {
      return sendError(
        res,
        404,
        'SOURCE_FILE_EXPIRED',
        'Tệp video nguồn tạm không còn trên máy chủ (đã bị dọn sau khi lưu hoặc hết hạn phiên cũ). Hãy bấm Tải tệp hoặc tải lại video từ Tải hàng loạt.'
      );
    }
    try {
      const updated = await analyzeProjectWithAi(project.id);
      return res.json({ project: updated });
    } catch (err: any) {
      return sendError(res, 500, 'ANALYSIS_FAILED', String(err?.message || 'Phân tích video thất bại.'));
    }
  });

  router.get('/projects/:projectId/scenes', (req, res) => {
    const project = getCiReProject(req.params.projectId);
    if (!project) return sendError(res, 404, 'PROJECT_NOT_FOUND', 'Không tìm thấy dự án CI-RE.');
    return res.json({ scenes: project.scenes, analysisResult: project.analysisResult });
  });

  router.patch('/projects/:projectId/scenes/:sceneId', (req, res) => {
    const body = req.body || {};
    const project = updateCiReProject(req.params.projectId, (p) => {
      const sc = p.scenes.find((s) => s.sceneId === req.params.sceneId);
      if (!sc) return;
      if (['selected', 'available', 'excluded'].includes(body.status)) {
        sc.status = body.status;
      }
      if (typeof body.userPinned === 'boolean') {
        sc.userPinned = body.userPinned;
        sc.candidates = sc.candidates.map((c) => ({ ...c, pinned: body.userPinned }));
      }
      if (typeof body.description === 'string') sc.description = body.description;
      if (body.candidateId && typeof body.candidateAction === 'string') {
        const cand = sc.candidates.find((c) => c.candidateId === body.candidateId);
        if (cand) {
          if (body.candidateAction === 'pin') cand.pinned = !cand.pinned;
          if (body.candidateAction === 'exclude') cand.excludedByUser = !cand.excludedByUser;
        }
      }
    });
    if (!project) return sendError(res, 404, 'PROJECT_NOT_FOUND', 'Không tìm thấy dự án CI-RE.');
    return res.json({ project });
  });

  router.get('/projects/:projectId/thumbnails/:fileName', (req, res) => {
    try {
      const thumbDir = getCiReProjectDir(req.params.projectId, 'thumbnails');
      const full = safeResolveChildPath(thumbDir, req.params.fileName);
      if (!full) return sendError(res, 404, 'THUMB_NOT_FOUND', 'Không tìm thấy ảnh thumbnail.');
      return streamFileWithRange(req, res, full);
    } catch {
      return sendError(res, 404, 'THUMB_NOT_FOUND', 'Không tìm thấy ảnh thumbnail.');
    }
  });

  // ---- Creative Plan & EDL (HARD 8.0s BACKEND ENFORCEMENT) ----
  router.post('/projects/:projectId/creative-plan', async (req, res) => {
    try {
      const body = req.body || {};
      const updated = await generateCreativePlanAndEdl(req.params.projectId, {
        editMode: body.editMode,
        customPrompt: body.customPrompt,
        targetDurationSeconds: body.targetDurationSeconds ? Number(body.targetDurationSeconds) : undefined,
      });
      return res.json({ project: updated });
    } catch (err: any) {
      return sendError(res, 400, 'CREATIVE_PLAN_ERROR', String(err?.message || 'Không tạo được kế hoạch biên tập.'));
    }
  });

  router.get('/projects/:projectId/edl', (req, res) => {
    const project = getCiReProject(req.params.projectId);
    if (!project) return sendError(res, 404, 'PROJECT_NOT_FOUND', 'Không tìm thấy dự án CI-RE.');
    return res.json({ edl: project.edl, maxSourceSegmentDurationSeconds: MAX_SOURCE_SEGMENT_DURATION });
  });

  const handleSaveEdl = (req: Request, res: Response) => {
    const project = getCiReProject(req.params.projectId);
    if (!project) return sendError(res, 404, 'PROJECT_NOT_FOUND', 'Không tìm thấy dự án CI-RE.');

    const incoming = req.body?.edl || req.body;
    if (!incoming || !Array.isArray(incoming.segments)) {
      return sendError(res, 400, 'INVALID_EDL_PAYLOAD', 'Payload EDL không hợp lệ.');
    }

    const draftEdl: CiReEdl = {
      version: (project.edl?.version || 0) + 1,
      projectId: project.id,
      sourceVideoId: project.sourceVideo?.id || incoming.sourceVideoId || '',
      targetDurationSeconds: Number(incoming.targetDurationSeconds || project.edl?.targetDurationSeconds || 60),
      actualDurationSeconds: 0,
      aspectRatio: (incoming.aspectRatio || project.outputConfig.aspectRatio) as CiReAspectRatio,
      maxSourceSegmentDurationSeconds: MAX_SOURCE_SEGMENT_DURATION,
      segments: incoming.segments as CiReEdlSegment[],
      validationStatus: 'valid',
      validationErrors: [],
      updatedAt: new Date().toISOString(),
      updatedBy: 'user',
    };

    const validation = validateEdl(draftEdl, project.sourceVideo?.metadata?.durationSec);
    if (!validation.valid) {
      return sendError(
        res,
        422,
        validation.errors.find((e) => e.severity === 'error')?.code || 'EDL_VALIDATION_FAILED',
        validation.errors.find((e) => e.severity === 'error')?.message || 'EDL không hợp lệ.',
        { errors: validation.errors }
      );
    }

    saveCiReProjectJsonArtifact(project.id, 'edl', `edl_v${draftEdl.version}.json`, validation.normalizedEdl);

    const label = String(req.body?.versionLabel || `Chỉnh sửa thủ công v${draftEdl.version}`);
    const updated = updateCiReProject(project.id, (p) => {
      p.edl = validation.normalizedEdl;
      if (p.outputConfig.aspectRatio !== validation.normalizedEdl.aspectRatio) {
        p.outputConfig.aspectRatio = validation.normalizedEdl.aspectRatio;
      }
      const ver: CiReTimelineVersion = {
        versionId: generateCiReId('ver'),
        versionNumber: p.timelineVersions.length + 1,
        label,
        actor: 'user',
        edl: JSON.parse(JSON.stringify(validation.normalizedEdl)),
        narrationSegments: JSON.parse(JSON.stringify(p.narrationSegments || [])),
        subtitleCues: JSON.parse(JSON.stringify(p.subtitleCues || [])),
        createdAt: new Date().toISOString(),
      };
      p.timelineVersions = [ver, ...(p.timelineVersions || [])].slice(0, 20);
      p.status = 'editing';
    });

    appendCiReLog(
      project.id,
      'info',
      'edl',
      `Đã lưu EDL v${draftEdl.version} (${validation.normalizedEdl.segments.length} đoạn, ${validation.normalizedEdl.actualDurationSeconds.toFixed(1)}s).`
    );
    return res.json({ project: updated, edl: validation.normalizedEdl, warnings: validation.errors });
  };

  router.post('/projects/:projectId/edl', handleSaveEdl);
  router.patch('/projects/:projectId/edl', handleSaveEdl);

  // ---- Timeline Versions & AI Optimize Proposal ----
  router.get('/projects/:projectId/timeline', (req, res) => {
    const project = getCiReProject(req.params.projectId);
    if (!project) return sendError(res, 404, 'PROJECT_NOT_FOUND', 'Không tìm thấy dự án CI-RE.');
    return res.json({
      edl: project.edl,
      versions: project.timelineVersions,
      narrationSegments: project.narrationSegments,
      subtitleCues: project.subtitleCues,
    });
  });

  router.post('/projects/:projectId/timeline/restore/:versionId', (req, res) => {
    const project = getCiReProject(req.params.projectId);
    if (!project) return sendError(res, 404, 'PROJECT_NOT_FOUND', 'Không tìm thấy dự án CI-RE.');
    const ver = project.timelineVersions.find((v) => v.versionId === req.params.versionId);
    if (!ver) return sendError(res, 404, 'VERSION_NOT_FOUND', 'Không tìm thấy phiên bản timeline.');
    const updated = updateCiReProject(project.id, (p) => {
      p.edl = JSON.parse(JSON.stringify(ver.edl));
      p.narrationSegments = JSON.parse(JSON.stringify(ver.narrationSegments || []));
      p.subtitleCues = JSON.parse(JSON.stringify(ver.subtitleCues || []));
      p.progressMessage = `Đã khôi phục phiên bản "${ver.label}".`;
    });
    return res.json({ project: updated });
  });

  router.post('/projects/:projectId/timeline/ai-optimize', async (req, res) => {
    try {
      const project = getCiReProject(req.params.projectId);
      if (!project || !project.edl) {
        return sendError(res, 400, 'EDL_MISSING', 'Chưa có timeline để AI đề xuất tối ưu.');
      }
      const advice = await optimizeTimelineWithAi({
        editMode: project.editingPolicy.editMode,
        targetDurationSeconds: project.edl.targetDurationSeconds,
        edl: project.edl,
        scenes: project.scenes,
        instruction: String(req.body?.instruction || ''),
      });
      return res.json({ advice: advice.data, providerUsed: advice.providerUsed, modelUsed: advice.modelUsed });
    } catch (err: any) {
      return sendError(res, 500, 'AI_OPTIMIZE_ERROR', String(err?.message || 'Không thể lấy gợi ý tối ưu AI.'));
    }
  });

  // ---- Narration & TTS ----
  router.post('/projects/:projectId/narration/script', async (req, res) => {
    try {
      const updated = await generateProjectNarrationScript(req.params.projectId);
      return res.json({ project: updated });
    } catch (err: any) {
      return sendError(res, 400, 'NARRATION_SCRIPT_ERROR', String(err?.message || 'Lỗi tạo kịch bản lời bình.'));
    }
  });

  router.patch('/projects/:projectId/narration', (req, res) => {
    const segs = req.body?.narrationSegments;
    if (!Array.isArray(segs)) return sendError(res, 400, 'INVALID_PAYLOAD', 'Danh sách lời bình không hợp lệ.');
    const updated = updateCiReProject(req.params.projectId, (p) => {
      p.narrationSegments = segs;
    });
    if (!updated) return sendError(res, 404, 'PROJECT_NOT_FOUND', 'Không tìm thấy dự án CI-RE.');
    return res.json({ project: updated });
  });

  router.post('/projects/:projectId/narration/tts', async (req, res) => {
    try {
      const updated = await synthesizeProjectNarrationTts(req.params.projectId);
      return res.json({ project: updated });
    } catch (err: any) {
      return sendError(res, 400, 'TTS_ERROR', String(err?.message || 'Lỗi tạo giọng đọc TTS.'));
    }
  });

  router.get('/projects/:projectId/audio/:fileName', (req, res) => {
    try {
      const dir = getCiReProjectDir(req.params.projectId, 'audio');
      const full = safeResolveChildPath(dir, req.params.fileName);
      if (!full) return sendError(res, 404, 'AUDIO_NOT_FOUND', 'Không tìm thấy tệp âm thanh.');
      return streamFileWithRange(req, res, full);
    } catch {
      return sendError(res, 404, 'AUDIO_NOT_FOUND', 'Không tìm thấy tệp âm thanh.');
    }
  });

  // ---- Subtitles ----
  router.post('/projects/:projectId/subtitles/generate', async (req, res) => {
    try {
      const sourceType = ['narration', 'transcript', 'manual'].includes(req.body?.sourceType)
        ? req.body.sourceType
        : 'narration';
      const translateTo = typeof req.body?.translateTo === 'string' ? req.body.translateTo.trim() : undefined;
      const updated = await generateProjectSubtitles(req.params.projectId, sourceType, translateTo || undefined);
      return res.json({ project: updated });
    } catch (err: any) {
      return sendError(res, 400, 'SUBTITLE_ERROR', String(err?.message || 'Lỗi tạo phụ đề.'));
    }
  });

  router.patch('/projects/:projectId/subtitles', (req, res) => {
    const project = getCiReProject(req.params.projectId);
    if (!project) return sendError(res, 404, 'PROJECT_NOT_FOUND', 'Không tìm thấy dự án CI-RE.');
    const cues = Array.isArray(req.body?.subtitleCues) ? req.body.subtitleCues : project.subtitleCues;
    const style = req.body?.subtitleStyle ? { ...project.subtitleStyle, ...req.body.subtitleStyle } : project.subtitleStyle;
    const written = writeSubtitleFiles(project.id, cues, style, project.outputConfig.resolution);
    const updated = updateCiReProject(project.id, (p) => {
      p.subtitleCues = cues;
      p.subtitleStyle = style;
      p.activeSubtitleFile = written.active;
    });
    return res.json({ project: updated });
  });

  router.get('/projects/:projectId/subtitles/:format(srt|ass)', (req, res) => {
    try {
      const dir = getCiReProjectDir(req.params.projectId, 'subtitles');
      const full = safeResolveChildPath(dir, `subtitles.${req.params.format}`);
      if (!full) return sendError(res, 404, 'SUB_NOT_FOUND', 'Chưa có tệp phụ đề.');
      return streamFileWithRange(req, res, full, `ci_re_subtitles.${req.params.format}`);
    } catch {
      return sendError(res, 404, 'SUB_NOT_FOUND', 'Chưa có tệp phụ đề.');
    }
  });

  // ---- Render, Jobs, Cancel, QC & Output ----
  router.post('/projects/:projectId/render', (req, res) => {
    try {
      const job = startCiReRenderJob(req.params.projectId);
      return res.status(202).json({ job });
    } catch (err: any) {
      return sendError(res, 422, 'RENDER_REJECTED', String(err?.message || 'Không thể khởi chạy render.'));
    }
  });

  router.get('/projects/:projectId/render-jobs', (req, res) => {
    return res.json({ jobs: listCiReJobs(req.params.projectId) });
  });

  router.get('/render-jobs/:jobId', (req, res) => {
    const job = getCiReJob(req.params.jobId);
    if (!job) return sendError(res, 404, 'JOB_NOT_FOUND', 'Không tìm thấy render job.');
    return res.json({ job });
  });

  router.post('/render-jobs/:jobId/cancel', (req, res) => {
    const job = cancelCiReRenderJob(req.params.jobId);
    if (!job) return sendError(res, 404, 'JOB_NOT_FOUND', 'Không tìm thấy render job.');
    return res.json({ job });
  });

  router.post('/projects/:projectId/qc', async (req, res) => {
    try {
      const report = await runQualityControl(req.params.projectId, req.body?.fileName);
      const project = getCiReProject(req.params.projectId);
      return res.json({ report, project });
    } catch (err: any) {
      return sendError(res, 400, 'QC_ERROR', String(err?.message || 'Không chạy được QC.'));
    }
  });

  router.get('/projects/:projectId/output/:fileName/stream', (req, res) => {
    try {
      const dir = getCiReProjectDir(req.params.projectId, 'output');
      const full = safeResolveChildPath(dir, req.params.fileName);
      if (!full) return sendError(res, 404, 'OUTPUT_NOT_FOUND', 'Không tìm thấy video đầu ra.');
      return streamFileWithRange(req, res, full);
    } catch {
      return sendError(res, 404, 'OUTPUT_NOT_FOUND', 'Không tìm thấy video đầu ra.');
    }
  });

  router.get('/projects/:projectId/output/:fileName/download', (req, res) => {
    try {
      const dir = getCiReProjectDir(req.params.projectId, 'output');
      const full = safeResolveChildPath(dir, req.params.fileName);
      if (!full) return sendError(res, 404, 'OUTPUT_NOT_FOUND', 'Không tìm thấy video đầu ra.');
      return streamFileWithRange(req, res, full, req.params.fileName);
    } catch {
      return sendError(res, 404, 'OUTPUT_NOT_FOUND', 'Không tìm thấy video đầu ra.');
    }
  });

  router.get('/outputs', (_req, res) => {
    try {
      const projects = listCiReProjects();
      const items: Array<{
        projectId: string;
        projectName: string;
        fileName: string;
        resolution: string;
        durationSec: number;
        sizeBytes: number;
        createdAt: string;
        streamUrl: string;
        downloadUrl: string;
        isActiveOutput: boolean;
      }> = [];

      for (const proj of projects) {
        let outDir = '';
        try {
          outDir = getCiReProjectDir(proj.id, 'output');
        } catch {
          continue;
        }
        const metaByFile = new Map((proj.outputHistory || []).map((o) => [o.fileName, o]));
        if (proj.outputFile?.fileName) {
          metaByFile.set(proj.outputFile.fileName, proj.outputFile);
        }

        const diskFiles = new Set<string>();
        if (fs.existsSync(outDir)) {
          for (const entry of fs.readdirSync(outDir, { withFileTypes: true })) {
            if (!entry.isFile()) continue;
            if (!/\.(mp4|mov|mkv|webm)$/i.test(entry.name)) continue;
            diskFiles.add(entry.name);
          }
        }

        for (const fileName of diskFiles) {
          const full = safeResolveChildPath(outDir, fileName);
          if (!full || !fs.existsSync(full)) continue;
          let stat: fs.Stats | null = null;
          try {
            stat = fs.statSync(full);
          } catch {
            continue;
          }
          if (!stat || stat.size <= 0) continue;
          const meta = metaByFile.get(fileName);
          items.push({
            projectId: proj.id,
            projectName: proj.name || proj.id,
            fileName,
            resolution: meta?.resolution || '',
            durationSec: Number(meta?.durationSec || 0),
            sizeBytes: Number(stat.size || meta?.sizeBytes || 0),
            createdAt: meta?.createdAt || stat.mtime.toISOString(),
            streamUrl: `/api/ci-re/projects/${encodeURIComponent(proj.id)}/output/${encodeURIComponent(fileName)}/stream`,
            downloadUrl: `/api/ci-re/projects/${encodeURIComponent(proj.id)}/output/${encodeURIComponent(fileName)}/download`,
            isActiveOutput: proj.outputFile?.fileName === fileName,
          });
        }
      }

      items.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
      return res.json({ outputs: items });
    } catch (err: any) {
      return sendError(res, 500, 'LIST_OUTPUTS_ERROR', String(err?.message || 'Không liệt kê được video đầu ra.'));
    }
  });

  router.delete('/projects/:projectId/output/:fileName', (req, res) => {
    try {
      const { projectId, fileName } = req.params;
      const proj = getCiReProject(projectId);
      if (!proj) return sendError(res, 404, 'PROJECT_NOT_FOUND', 'Không tìm thấy dự án CI-RE.');

      const outDir = getCiReProjectDir(projectId, 'output');
      const full = safeResolveChildPath(outDir, fileName);
      if (full && fs.existsSync(full)) {
        fs.unlinkSync(full);
      }

      const updated = updateCiReProject(projectId, (p) => {
        p.outputHistory = (p.outputHistory || []).filter((o) => o.fileName !== fileName);
        if (p.outputFile?.fileName === fileName) {
          const nextValid = p.outputHistory.find((o) => {
            try {
              const cand = safeResolveChildPath(outDir, o.fileName);
              return Boolean(cand && fs.existsSync(cand));
            } catch {
              return false;
            }
          });
          p.outputFile = nextValid || null;
          if (!p.outputFile) p.qcReport = null;
        }
      });

      appendCiReLog(projectId, 'info', 'render', `Đã xóa video đầu ra: ${fileName}`);
      return res.json({ ok: true, project: updated });
    } catch (err: any) {
      return sendError(res, 400, 'DELETE_OUTPUT_ERROR', String(err?.message || 'Không xóa được video đầu ra.'));
    }
  });

  router.get('/projects/:projectId/logs', (req, res) => {
    ensureCiReProjectDirs(req.params.projectId);
    const limit = Math.min(250, Math.max(10, Number(req.query.limit || 100)));
    return res.json({ logs: listCiReLogs(req.params.projectId, limit) });
  });

  return router;
}
