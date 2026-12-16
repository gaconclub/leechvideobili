import fs from 'fs';
import path from 'path';
import express, { type Request, type Response } from 'express';
import { listStudioLibraryVideos } from '../derivative';
import type {
  CiAgentId,
  CiApprovalStatus,
  CiMarketPlatformId,
  CiMemoryType,
  CiOperationMode,
  CiPlatformId,
  CiTopicStatus,
  CiVerificationStatus,
} from '../../src/types/channelIntelligence';
import {
  cancelCiAiTask,
  generateProjectStrategyWithAi,
  getAgentRosterWithHealth,
  retryCiAiTask,
  runOrchestratorTask,
} from './aiOrchestratorService';
import {
  addReferenceVideoByUrl,
  analyzeChannelByUrl,
  analyzeReferenceVideoHook,
  compareReferenceChannels,
  convertTopicToChannelProject,
  discoverTopicsWithAi,
  fetchFullChannelVideos,
  runMarketResearch,
  validateSafeSocialUrl,
} from './researchService';
import {
  abortCiLocalVideoChunkedUpload,
  analyzeDownloadedVideoAndIngest,
  appendCiLocalVideoUploadChunk,
  browseCiLocalDirectory,
  completeCiLocalVideoChunkedUpload,
  createContentItemValidated,
  generatePlatformMetadataPackageWithAi,
  generateProjectContentPlanWithAi,
  getCiLocalFsCapabilities,
  initCiLocalVideoChunkedUpload,
  isAllowedLocalDiskVideoPath,
  linkLocalDiskVideosToContent,
  reanalyzeContentItemFromVideoWithAi,
  resolveCiMediaFilePath,
  runContentPrePublishQaCheck,
  saveCiLocalMediaBuffer,
  transitionContentApproval,
  updateContentItemValidated,
} from './productionService';
import {
  buildSocialOAuthAuthorizationUrl,
  disconnectSocialAccount,
  getSocialOAuthProvidersReadiness,
  isValidSocialPlatform,
  refreshSocialAccountHealthOrToken,
} from './socialOAuthService';
import {
  attachLivePublishProgress,
  attachLivePublishProgressList,
  cancelPublishJob,
  confirmPublishJob,
  createPublishJobValidated,
  directPublishContentToAccounts,
  generatePublishScheduleAdviceWithAi,
  rewritePublishJobMetadataWithAi,
  runDueScheduledPublishJobs,
  runPublishJobPreflight,
  startPublishJobInBackground,
  updatePublishJobValidated,
} from './publishingService';
import {
  computePerformanceOverview,
  getDetailedChannelPerformance,
  recordPerformanceSnapshotValidated,
  runPerformanceLearningReportWithAi,
  syncLiveSocialPerformance,
} from './performanceService';
import {
  addCiMemory,
  approveCiStrategy,
  bulkDeleteCiPublishJobs,
  createCiProject,
  createCiProjectTask,
  createOrAppendCiVideoFolder,
  decideCiRecommendation,
  deleteCiContentItem,
  deleteCiMarketReport,
  deleteCiPerformanceSnapshot,
  deleteCiPublishJob,
  deleteCiReferenceChannel,
  deleteCiReferenceVideo,
  deleteCiTopic,
  deleteCiVideoFolder,
  getCiContentItemById,
  getCiContentItemByIdAnyOwner,
  getCiContentPipelineStats,
  getCiDashboardOverview,
  getCiMarketReportById,
  getCiProjectById,
  getCiPublishJobById,
  getCiPublishingStats,
  getCiReferenceChannelById,
  getCiReferenceVideoById,
  getCiSettings,
  getCiVideoFolderById,
  hydrateProjectsFromCloud,
  listCiAiTasks,
  listCiAuditLogs,
  listCiContentItems,
  listCiMarketReports,
  listCiMemories,
  listCiProjects,
  listCiProjectTasks,
  listCiPublishJobs,
  listCiRecommendations,
  listCiReferenceChannels,
  listCiReferenceVideos,
  listCiSocialAccounts,
  listCiStrategies,
  listCiTopics,
  listCiVideoFolders,
  runScheduledTasksTick,
  softDeleteCiProject,
  updateCiMemoryStatus,
  updateCiProject,
  updateCiProjectTask,
  updateCiReferenceChannelMeta,
  updateCiReferenceVideoMeta,
  updateCiSettings,
  updateCiSocialAccountRecord,
  updateCiTopicStatus,
  updateCiVideoFolder,
} from './store';

function resolveOwnerId(req: Request): string {
  const headerOwner = String(req.headers['x-ci-owner-id'] || '').trim();
  if (headerOwner && /^[a-zA-Z0-9_\-]{1,128}$/.test(headerOwner)) {
    return headerOwner;
  }
  return 'local_owner';
}

function sendOk<T>(
  res: Response,
  data: T,
  pagination?: { page: number; pageSize: number; total: number; totalPages: number }
) {
  return res.json({
    ok: true,
    data,
    ...(pagination ? { pagination } : {}),
  });
}

function sendErr(res: Response, status: number, code: string, message: string, details?: unknown) {
  return res.status(status).json({
    ok: false,
    error: { code, message, ...(details !== undefined ? { details } : {}) },
  });
}

export interface ChannelIntelligenceRouterDeps {
  resolveDownloadJobFile?: (jobId: string) => {
    filePath: string;
    fileName: string;
    fileSize: number;
    contentType: string;
  } | null;
}

export function createChannelIntelligenceRouter(
  deps?: ChannelIntelligenceRouterDeps
): express.Router {
  const router = express.Router();

  function streamMediaFileWithRange(req: Request, res: Response, filePath: string) {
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
      '.m4a': 'audio/mp4',
    };
    const contentType = mimeMap[ext] || 'video/mp4';
    const rangeHeader = req.headers.range;

    if (rangeHeader) {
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
          stream.pipe(res);
          return;
        }
      }
    }

    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Length', String(stat.size));
    res.setHeader('Content-Type', contentType);
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => {
      if (!res.headersSent) res.status(500).end();
      else res.destroy();
    });
    stream.pipe(res);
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

  // ---- Local CI Media Streaming (with Range support for HTML5 <video>) ----
  router.get('/media/:fileName', (req, res) => {
    const filePath = resolveCiMediaFilePath(req.params.fileName);
    if (!filePath) {
      return sendErr(res, 404, 'MEDIA_NOT_FOUND', 'Không tìm thấy tệp media trong thư viện CI-07.');
    }
    return streamMediaFileWithRange(req, res, filePath);
  });

  // ---- Direct Local-Disk Video Streaming for linked local files (no copy/upload) ----
  router.get('/content/:id/local-stream', (req, res) => {
    const item = getCiContentItemByIdAnyOwner(req.params.id);
    const filePath = isAllowedLocalDiskVideoPath(item?.localDiskPath);
    if (!filePath) {
      return sendErr(
        res,
        404,
        'LOCAL_MEDIA_NOT_FOUND',
        'Không tìm thấy tệp video trên máy tính cho mục nội dung này.'
      );
    }
    return streamMediaFileWithRange(req, res, filePath);
  });

  // ---- Direct Local Filesystem Browser & Linker (only active when running locally via localhost) ----
  router.get('/local-fs/capabilities', (req, res) => {
    try {
      resolveOwnerId(req);
      if (!isLocalLoopbackRequest(req)) {
        return res.json({
          ok: true,
          data: {
            available: false,
            platform: 'remote',
            defaultDir: '',
            quickDirs: [],
            drives: [],
          },
        });
      }
      return res.json({ ok: true, data: getCiLocalFsCapabilities() });
    } catch {
      return res.json({
        ok: true,
        data: {
          available: false,
          platform: 'remote',
          defaultDir: '',
          quickDirs: [],
          drives: [],
        },
      });
    }
  });

  router.get('/local-fs/browse', (req, res) => {
    try {
      resolveOwnerId(req);
      if (!isLocalLoopbackRequest(req)) {
        return sendErr(
          res,
          403,
          'LOCAL_FS_UNAVAILABLE',
          'Chỉ hỗ trợ duyệt trực tiếp thư mục máy tính khi chạy ứng dụng trên localhost.'
        );
      }
      const dir = typeof req.query.dir === 'string' ? req.query.dir : undefined;
      return res.json({ ok: true, data: browseCiLocalDirectory(dir) });
    } catch (err: any) {
      return sendErr(res, 400, 'LOCAL_FS_BROWSE_ERROR', err?.message || 'Không thể mở thư mục cục bộ.');
    }
  });

  router.post('/local-fs/link-files', async (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      if (!isLocalLoopbackRequest(req)) {
        return sendErr(
          res,
          403,
          'LOCAL_FS_UNAVAILABLE',
          'Chỉ hỗ trợ liên kết trực tiếp tệp trên máy tính khi chạy ứng dụng trên localhost.'
        );
      }
      const body = req.body || {};
      const result = await linkLocalDiskVideosToContent({
        ownerId,
        projectId: typeof body.projectId === 'string' ? body.projectId : null,
        filePaths: Array.isArray(body.filePaths) ? body.filePaths : [],
        sourceModule: body.sourceModule,
        targetPlatforms: Array.isArray(body.targetPlatforms) ? body.targetPlatforms : undefined,
      });
      return res.status(201).json({ ok: true, data: result });
    } catch (err: any) {
      return sendErr(
        res,
        400,
        'LOCAL_FS_LINK_ERROR',
        err?.message || 'Không thể liên kết danh sách video trên máy tính.'
      );
    }
  });

  // ---- CI-01: Dashboard Overview ----
  router.get('/dashboard', (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      let studioCount = 0;
      try {
        studioCount = listStudioLibraryVideos().length;
      } catch {
        studioCount = 0;
      }
      const overview = getCiDashboardOverview(ownerId, studioCount);
      return sendOk(res, overview);
    } catch (err: any) {
      return sendErr(res, 500, 'DASHBOARD_ERROR', err?.message || 'Không thể tải tổng quan hệ thống.');
    }
  });

  // ---- CI-05: Projects CRUD ----
  router.get('/projects', (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const result = listCiProjects({
        ownerId,
        status: typeof req.query.status === 'string' ? req.query.status : undefined,
        platform: typeof req.query.platform === 'string' ? req.query.platform : undefined,
        q: typeof req.query.q === 'string' ? req.query.q : undefined,
        page: Number(req.query.page) || 1,
        pageSize: Number(req.query.pageSize) || 12,
      });
      return sendOk(res, result.items, result.pagination);
    } catch (err: any) {
      return sendErr(res, 500, 'PROJECTS_LIST_ERROR', err?.message || 'Không thể tải danh sách dự án.');
    }
  });

  router.post('/projects', (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const body = req.body || {};
      const name = String(body.name || '').trim();
      if (!name) {
        return sendErr(res, 400, 'INVALID_INPUT', 'Vui lòng nhập tên dự án kênh.');
      }
      const project = createCiProject({
        ownerId,
        id: typeof body.id === 'string' && /^[a-zA-Z0-9_\-]{1,128}$/.test(body.id) ? body.id : undefined,
        name,
        description: typeof body.description === 'string' ? body.description : '',
        niche: typeof body.niche === 'string' ? body.niche : '',
        status: body.status,
        targetMarket: typeof body.targetMarket === 'string' ? body.targetMarket : 'Việt Nam',
        primaryLanguage: typeof body.primaryLanguage === 'string' ? body.primaryLanguage : 'Tiếng Việt',
        platforms: Array.isArray(body.platforms) ? body.platforms : ['youtube'],
        monthlyBudgetUsd: Number(body.monthlyBudgetUsd) || 0,
        goals: typeof body.goals === 'string' ? body.goals : '',
      });
      return res.status(201).json({ ok: true, data: project });
    } catch (err: any) {
      return sendErr(res, 500, 'PROJECT_CREATE_ERROR', err?.message || 'Không thể tạo dự án mới.');
    }
  });

  router.post('/projects/sync-cloud', (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const cloudProjects = Array.isArray(req.body?.projects) ? req.body.projects : [];
      const merged = hydrateProjectsFromCloud(ownerId, cloudProjects);
      return sendOk(res, { merged });
    } catch (err: any) {
      return sendErr(res, 500, 'PROJECT_SYNC_ERROR', err?.message || 'Không thể đồng bộ dự án.');
    }
  });

  router.get('/projects/:id', (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const project = getCiProjectById(ownerId, req.params.id);
      if (!project) {
        return sendErr(res, 404, 'PROJECT_NOT_FOUND', 'Không tìm thấy dự án kênh.');
      }
      const memories = listCiMemories(ownerId, project.id);
      const strategies = listCiStrategies(ownerId, project.id);
      const tasks = listCiProjectTasks(ownerId, project.id);
      const aiTasks = listCiAiTasks(ownerId, project.id, 20);
      const recommendations = listCiRecommendations(ownerId, project.id);
      return sendOk(res, {
        project,
        memories,
        strategies,
        tasks,
        aiTasks,
        recommendations,
      });
    } catch (err: any) {
      return sendErr(res, 500, 'PROJECT_DETAIL_ERROR', err?.message || 'Không thể tải chi tiết dự án.');
    }
  });

  router.patch('/projects/:id', (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const updated = updateCiProject(ownerId, req.params.id, req.body || {});
      if (!updated) {
        return sendErr(res, 404, 'PROJECT_NOT_FOUND', 'Không tìm thấy dự án cần cập nhật.');
      }
      return sendOk(res, updated);
    } catch (err: any) {
      return sendErr(res, 500, 'PROJECT_UPDATE_ERROR', err?.message || 'Không thể cập nhật dự án.');
    }
  });

  router.delete('/projects/:id', (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const ok = softDeleteCiProject(ownerId, req.params.id);
      if (!ok) {
        return sendErr(res, 404, 'PROJECT_NOT_FOUND', 'Không tìm thấy dự án cần xóa.');
      }
      return sendOk(res, { deleted: true, id: req.params.id });
    } catch (err: any) {
      return sendErr(res, 500, 'PROJECT_DELETE_ERROR', err?.message || 'Không thể lưu trữ dự án.');
    }
  });

  // ---- Project 4-Layer AI Memory ----
  router.get('/projects/:id/memory', (req, res) => {
    const ownerId = resolveOwnerId(req);
    const project = getCiProjectById(ownerId, req.params.id);
    if (!project) return sendErr(res, 404, 'PROJECT_NOT_FOUND', 'Không tìm thấy dự án.');
    const memoryType = typeof req.query.type === 'string' ? (req.query.type as CiMemoryType) : undefined;
    return sendOk(res, listCiMemories(ownerId, project.id, memoryType));
  });

  router.post('/projects/:id/memory', (req, res) => {
    const ownerId = resolveOwnerId(req);
    const project = getCiProjectById(ownerId, req.params.id);
    if (!project) return sendErr(res, 404, 'PROJECT_NOT_FOUND', 'Không tìm thấy dự án.');
    const body = req.body || {};
    const title = String(body.title || '').trim();
    const summary = String(body.summary || '').trim();
    if (!title || !summary) {
      return sendErr(res, 400, 'INVALID_INPUT', 'Vui lòng nhập tiêu đề và nội dung trí nhớ AI.');
    }
    const validTypes = new Set<CiMemoryType>([
      'project_memory',
      'decision_memory',
      'performance_memory',
      'reference_memory',
    ]);
    const memoryType: CiMemoryType = validTypes.has(body.memoryType)
      ? body.memoryType
      : 'project_memory';
    const record = addCiMemory({
      ownerId,
      projectId: project.id,
      memoryType,
      title,
      summary,
      source: String(body.source || 'user_manual').trim(),
      dataSourceType: body.dataSourceType || 'user_input',
      confidence: typeof body.confidence === 'number' ? body.confidence : 90,
      verifiedStatus: body.verifiedStatus || 'verified',
    });
    return res.status(201).json({ ok: true, data: record });
  });

  router.patch('/projects/:id/memory/:memoryId', (req, res) => {
    const ownerId = resolveOwnerId(req);
    const verifiedStatus = req.body?.verifiedStatus as CiVerificationStatus;
    if (!['unverified', 'verified', 'superseded'].includes(verifiedStatus)) {
      return sendErr(res, 400, 'INVALID_STATUS', 'Trạng thái xác nhận trí nhớ không hợp lệ.');
    }
    const updated = updateCiMemoryStatus(ownerId, req.params.id, req.params.memoryId, verifiedStatus);
    if (!updated) return sendErr(res, 404, 'MEMORY_NOT_FOUND', 'Không tìm thấy bản ghi trí nhớ.');
    return sendOk(res, updated);
  });

  // ---- Project Tasks ----
  router.post('/projects/:id/tasks', (req, res) => {
    const ownerId = resolveOwnerId(req);
    const project = getCiProjectById(ownerId, req.params.id);
    if (!project) return sendErr(res, 404, 'PROJECT_NOT_FOUND', 'Không tìm thấy dự án.');
    const title = String(req.body?.title || '').trim();
    if (!title) return sendErr(res, 400, 'INVALID_INPUT', 'Vui lòng nhập tên công việc.');
    const task = createCiProjectTask({
      ownerId,
      projectId: project.id,
      title,
      description: typeof req.body?.description === 'string' ? req.body.description : '',
      priority: req.body?.priority,
      dueDate: typeof req.body?.dueDate === 'string' ? req.body.dueDate : '',
    });
    return res.status(201).json({ ok: true, data: task });
  });

  router.patch('/projects/:id/tasks/:taskId', (req, res) => {
    const ownerId = resolveOwnerId(req);
    const updated = updateCiProjectTask(ownerId, req.params.id, req.params.taskId, req.body || {});
    if (!updated) return sendErr(res, 404, 'TASK_NOT_FOUND', 'Không tìm thấy công việc dự án.');
    return sendOk(res, updated);
  });

  // ---- Versioned Strategies (Mandatory Approval Gate) ----
  router.post('/strategies/generate', async (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const projectId = String(req.body?.projectId || '').trim();
      if (!projectId) {
        return sendErr(res, 400, 'INVALID_INPUT', 'Thiếu projectId để tạo chiến lược.');
      }
      const strategy = await generateProjectStrategyWithAi({
        ownerId,
        projectId,
        extraRequirements:
          typeof req.body?.extraRequirements === 'string' ? req.body.extraRequirements : undefined,
      });
      return res.status(201).json({ ok: true, data: strategy });
    } catch (err: any) {
      return sendErr(res, 500, 'STRATEGY_GEN_ERROR', err?.message || 'Không thể tạo chiến lược AI.');
    }
  });

  router.post('/strategies/:id/approve', (req, res) => {
    const ownerId = resolveOwnerId(req);
    const decision = req.body?.decision === 'rejected' ? 'rejected' : 'approved';
    const updated = approveCiStrategy(ownerId, req.params.id, decision);
    if (!updated) return sendErr(res, 404, 'STRATEGY_NOT_FOUND', 'Không tìm thấy bản chiến lược.');
    return sendOk(res, updated);
  });

  // ---- CI-11: AI Orchestrator, Agents, Tasks & Recommendations ----
  router.get('/agents', (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      return sendOk(res, getAgentRosterWithHealth(ownerId));
    } catch (err: any) {
      return sendErr(res, 500, 'AGENTS_ERROR', err?.message || 'Không thể tải danh sách AI.');
    }
  });

  router.get('/tasks', (req, res) => {
    const ownerId = resolveOwnerId(req);
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : undefined;
    const limit = Number(req.query.limit) || 50;
    return sendOk(res, listCiAiTasks(ownerId, projectId, limit));
  });

  router.post('/tasks/run', async (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const body = req.body || {};
      const task = await runOrchestratorTask({
        ownerId,
        projectId: typeof body.projectId === 'string' && body.projectId ? body.projectId : null,
        agent: body.agent as CiAgentId | undefined,
        taskType: typeof body.taskType === 'string' ? body.taskType : undefined,
        mode: (body.mode as CiOperationMode) || 'on_demand',
        instruction: String(body.instruction || ''),
        createRecommendations: body.createRecommendations !== false,
      });
      return res.status(201).json({ ok: true, data: task });
    } catch (err: any) {
      const msg = String(err?.message || 'Lỗi thực thi tác vụ AI.');
      const status = msg.includes('Vui lòng nhập') || msg.includes('quá dài') ? 400 : 500;
      return sendErr(res, status, 'AI_TASK_ERROR', msg);
    }
  });

  router.post('/tasks/:id/cancel', (req, res) => {
    const ownerId = resolveOwnerId(req);
    const cancelled = cancelCiAiTask(ownerId, req.params.id);
    if (!cancelled) return sendErr(res, 404, 'TASK_NOT_FOUND', 'Không tìm thấy tác vụ AI.');
    return sendOk(res, cancelled);
  });

  router.post('/tasks/:id/retry', async (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const retried = await retryCiAiTask(ownerId, req.params.id);
      return sendOk(res, retried);
    } catch (err: any) {
      return sendErr(res, 500, 'AI_RETRY_ERROR', err?.message || 'Không thể chạy lại tác vụ AI.');
    }
  });

  router.get('/recommendations', (req, res) => {
    const ownerId = resolveOwnerId(req);
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : undefined;
    const status = typeof req.query.status === 'string' ? (req.query.status as CiApprovalStatus) : undefined;
    return sendOk(res, listCiRecommendations(ownerId, projectId, status));
  });

  router.post('/recommendations/:id/approve', (req, res) => {
    const ownerId = resolveOwnerId(req);
    const decision = req.body?.decision === 'rejected' ? 'rejected' : 'approved';
    const updated = decideCiRecommendation(ownerId, req.params.id, decision);
    if (!updated) return sendErr(res, 404, 'REC_NOT_FOUND', 'Không tìm thấy đề xuất AI.');
    return sendOk(res, updated);
  });

  // ---- CI-12: Settings, Scheduler & Audit Logs ----
  router.get('/settings', (req, res) => {
    const ownerId = resolveOwnerId(req);
    return sendOk(res, getCiSettings(ownerId));
  });

  router.patch('/settings', (req, res) => {
    const ownerId = resolveOwnerId(req);
    const updated = updateCiSettings(ownerId, req.body || {});
    return sendOk(res, updated);
  });

  router.post('/scheduler/tick', async (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const result = runScheduledTasksTick(ownerId);
      const publishTick = await runDueScheduledPublishJobs({ ownerId });
      return sendOk(res, { ...result, publishTick });
    } catch (err: any) {
      return sendErr(
        res,
        500,
        'SCHEDULER_TICK_ERROR',
        err?.message || 'Lỗi khi chạy chu kỳ lịch tự động.'
      );
    }
  });

  router.get('/audit-logs', (req, res) => {
    const ownerId = resolveOwnerId(req);
    const limit = Number(req.query.limit) || 50;
    return sendOk(res, listCiAuditLogs(ownerId, limit));
  });

  // =========================================================================
  // PHASE 2 ROUTES: CI-02, CI-03, CI-04, CI-06
  // =========================================================================

  // ---- CI-02: Market Research ----
  router.get('/research/market', (req, res) => {
    const ownerId = resolveOwnerId(req);
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : undefined;
    return sendOk(res, listCiMarketReports(ownerId, projectId));
  });

  router.post('/research/market', async (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const body = req.body || {};
      const report = await runMarketResearch({
        ownerId,
        keyword: String(body.keyword || ''),
        niche: typeof body.niche === 'string' ? body.niche : undefined,
        market: typeof body.market === 'string' ? body.market : undefined,
        language: typeof body.language === 'string' ? body.language : undefined,
        platforms: Array.isArray(body.platforms) ? (body.platforms as CiMarketPlatformId[]) : undefined,
        projectId: typeof body.projectId === 'string' && body.projectId ? body.projectId : null,
        monthlyTargetViews: Number(body.monthlyTargetViews) || undefined,
        monthlyProductionBudgetUsd: Number(body.monthlyProductionBudgetUsd) || undefined,
      });
      return res.status(201).json({ ok: true, data: report });
    } catch (err: any) {
      const msg = String(err?.message || 'Không thể chạy nghiên cứu thị trường.');
      const status = msg.includes('Vui lòng nhập') ? 400 : 500;
      return sendErr(res, status, 'MARKET_RESEARCH_ERROR', msg);
    }
  });

  router.post('/research/market/:id/push-memory', (req, res) => {
    const ownerId = resolveOwnerId(req);
    const projectId = String(req.body?.projectId || '').trim();
    if (!projectId) return sendErr(res, 400, 'INVALID_INPUT', 'Vui lòng chọn dự án đích.');
    const project = getCiProjectById(ownerId, projectId);
    if (!project) return sendErr(res, 404, 'PROJECT_NOT_FOUND', 'Không tìm thấy dự án.');
    const report = getCiMarketReportById(ownerId, req.params.id);
    if (!report) return sendErr(res, 404, 'REPORT_NOT_FOUND', 'Không tìm thấy báo cáo thị trường.');

    const memory = addCiMemory({
      ownerId,
      projectId: project.id,
      memoryType: 'reference_memory',
      title: `Nghiên cứu thị trường: ${report.keyword} (${report.market})`,
      summary: `${report.executiveSummary} | Khoảng trống: ${report.contentGaps.slice(0, 3).join('; ')} | RPM Base ước tính: $${report.revenueEstimate.rpmBaseUsd}/1K views.`,
      source: `market_report:${report.id}`,
      dataSourceType: report.trustMeta.dataSource,
      confidence: report.trustMeta.confidenceScore,
      verifiedStatus: 'verified',
    });
    return res.status(201).json({ ok: true, data: memory });
  });

  router.delete('/research/market/:id', (req, res) => {
    const ownerId = resolveOwnerId(req);
    const ok = deleteCiMarketReport(ownerId, req.params.id);
    if (!ok) return sendErr(res, 404, 'REPORT_NOT_FOUND', 'Không tìm thấy báo cáo cần xóa.');
    return sendOk(res, { deleted: true, id: req.params.id });
  });

  // ---- CI-03 & CI-06: Channel Analyzer & Reference Channels ----
  router.get('/channels', (req, res) => {
    const ownerId = resolveOwnerId(req);
    const items = listCiReferenceChannels({
      ownerId,
      savedOnly: req.query.savedOnly === 'true',
      platform: typeof req.query.platform === 'string' ? req.query.platform : undefined,
      projectId: typeof req.query.projectId === 'string' ? req.query.projectId : undefined,
      q: typeof req.query.q === 'string' ? req.query.q : undefined,
    });
    return sendOk(res, items);
  });

  router.post('/channels/analyze', async (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const body = req.body || {};
      const channel = await analyzeChannelByUrl({
        ownerId,
        channelUrl: String(body.channelUrl || ''),
        channelNameHint: typeof body.channelNameHint === 'string' ? body.channelNameHint : undefined,
        userContextNotes: typeof body.userContextNotes === 'string' ? body.userContextNotes : undefined,
        market: typeof body.market === 'string' ? body.market : undefined,
        projectId: typeof body.projectId === 'string' && body.projectId ? body.projectId : null,
        saveToLibrary: body.saveToLibrary !== false,
        maxVideos: body.maxVideos ? Number(body.maxVideos) : 50,
        sessdata: typeof body.sessdata === 'string' ? body.sessdata : undefined,
      });
      return res.status(201).json({ ok: true, data: channel });
    } catch (err: any) {
      const msg = String(err?.message || 'Không thể phân tích kênh.');
      const isBadInput =
        msg.includes('URL') || msg.includes('giao thức') || msg.includes('nội bộ') || msg.includes('Nền tảng');
      return sendErr(res, isBadInput ? 400 : 500, 'CHANNEL_ANALYZE_ERROR', msg);
    }
  });

  router.post('/channels/:id/fetch-videos', async (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const maxVideos = req.body?.maxVideos ? Number(req.body.maxVideos) : 100;
      const updated = await fetchFullChannelVideos({
        ownerId,
        channelId: req.params.id,
        maxVideos,
        sessdata: typeof req.body?.sessdata === 'string' ? req.body.sessdata : undefined,
      });
      return sendOk(res, updated);
    } catch (err: any) {
      const msg = String(err?.message || 'Không thể quét thêm video của kênh.');
      const status = msg.includes('Không tìm thấy') ? 404 : 400;
      return sendErr(res, status, 'CHANNEL_FETCH_VIDEOS_ERROR', msg);
    }
  });

  router.post('/channels/compare', async (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const channelIds = Array.isArray(req.body?.channelIds) ? req.body.channelIds : [];
      const comparison = await compareReferenceChannels({ ownerId, channelIds });
      return sendOk(res, comparison);
    } catch (err: any) {
      const msg = String(err?.message || 'Không thể so sánh các kênh.');
      const status = msg.includes('từ 2 đến 10') || msg.includes('ít nhất 2') ? 400 : 500;
      return sendErr(res, status, 'CHANNEL_COMPARE_ERROR', msg);
    }
  });

  router.patch('/channels/:id', (req, res) => {
    const ownerId = resolveOwnerId(req);
    const updated = updateCiReferenceChannelMeta(ownerId, req.params.id, req.body || {});
    if (!updated) return sendErr(res, 404, 'CHANNEL_NOT_FOUND', 'Không tìm thấy kênh tham khảo.');
    return sendOk(res, updated);
  });

  router.post('/channels/:id/push-memory', (req, res) => {
    const ownerId = resolveOwnerId(req);
    const projectId = String(req.body?.projectId || '').trim();
    if (!projectId) return sendErr(res, 400, 'INVALID_INPUT', 'Vui lòng chọn dự án đích.');
    const project = getCiProjectById(ownerId, projectId);
    if (!project) return sendErr(res, 404, 'PROJECT_NOT_FOUND', 'Không tìm thấy dự án.');
    const ch = getCiReferenceChannelById(ownerId, req.params.id);
    if (!ch) return sendErr(res, 404, 'CHANNEL_NOT_FOUND', 'Không tìm thấy kênh tham khảo.');

    const memory = addCiMemory({
      ownerId,
      projectId: project.id,
      memoryType: 'reference_memory',
      title: `Kênh tham khảo: ${ch.channelName} (${ch.scoreBreakdown.overallScore}/100)`,
      summary: `Định vị: ${ch.analysis.positioning} | Hook chính: ${ch.analysis.hookPatterns.slice(0, 2).join('; ')} | Cơ hội vượt: ${ch.analysis.opportunitiesToOutperform.slice(0, 2).join('; ')}`,
      source: `reference_channel:${ch.id}`,
      dataSourceType: ch.trustMeta.dataSource,
      confidence: ch.trustMeta.confidenceScore,
      verifiedStatus: 'verified',
    });
    return res.status(201).json({ ok: true, data: memory });
  });

  router.delete('/channels/:id', (req, res) => {
    const ownerId = resolveOwnerId(req);
    const ok = deleteCiReferenceChannel(ownerId, req.params.id);
    if (!ok) return sendErr(res, 404, 'CHANNEL_NOT_FOUND', 'Không tìm thấy kênh tham khảo.');
    return sendOk(res, { deleted: true, id: req.params.id });
  });

  // ---- CI-04: Topic Discovery ----
  router.get('/topics', (req, res) => {
    const ownerId = resolveOwnerId(req);
    const items = listCiTopics({
      ownerId,
      status: typeof req.query.status === 'string' ? req.query.status : undefined,
      platform: typeof req.query.platform === 'string' ? req.query.platform : undefined,
      q: typeof req.query.q === 'string' ? req.query.q : undefined,
    });
    return sendOk(res, items);
  });

  router.post('/topics/discover', async (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const body = req.body || {};
      const topics = await discoverTopicsWithAi({
        ownerId,
        seedNiche: String(body.seedNiche || ''),
        market: typeof body.market === 'string' ? body.market : undefined,
        language: typeof body.language === 'string' ? body.language : undefined,
        platforms: Array.isArray(body.platforms) ? (body.platforms as CiPlatformId[]) : undefined,
        count: Number(body.count) || 5,
        projectId: typeof body.projectId === 'string' && body.projectId ? body.projectId : null,
      });
      return res.status(201).json({ ok: true, data: topics });
    } catch (err: any) {
      const msg = String(err?.message || 'Không thể khám phá ngách/chủ đề.');
      const status = msg.includes('Vui lòng nhập') ? 400 : 500;
      return sendErr(res, status, 'TOPIC_DISCOVER_ERROR', msg);
    }
  });

  router.patch('/topics/:id', (req, res) => {
    const ownerId = resolveOwnerId(req);
    const status = req.body?.status as CiTopicStatus | undefined;
    if (status && !['new', 'shortlisted', 'converted_to_project', 'rejected'].includes(status)) {
      return sendErr(res, 400, 'INVALID_STATUS', 'Trạng thái chủ đề không hợp lệ.');
    }
    const updated = updateCiTopicStatus(ownerId, req.params.id, { status });
    if (!updated) return sendErr(res, 404, 'TOPIC_NOT_FOUND', 'Không tìm thấy chủ đề.');
    return sendOk(res, updated);
  });

  router.post('/topics/:id/convert-project', (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const result = convertTopicToChannelProject(ownerId, req.params.id);
      return res.status(201).json({ ok: true, data: result });
    } catch (err: any) {
      return sendErr(res, 404, 'TOPIC_CONVERT_ERROR', err?.message || 'Không thể chuyển chủ đề thành dự án.');
    }
  });

  router.delete('/topics/:id', (req, res) => {
    const ownerId = resolveOwnerId(req);
    const ok = deleteCiTopic(ownerId, req.params.id);
    if (!ok) return sendErr(res, 404, 'TOPIC_NOT_FOUND', 'Không tìm thấy chủ đề.');
    return sendOk(res, { deleted: true, id: req.params.id });
  });

  // ---- CI-06: Reference Videos & Content Analyst Hook Breakdown ----
  router.get('/references/videos', (req, res) => {
    const ownerId = resolveOwnerId(req);
    const items = listCiReferenceVideos({
      ownerId,
      platform: typeof req.query.platform === 'string' ? req.query.platform : undefined,
      projectId: typeof req.query.projectId === 'string' ? req.query.projectId : undefined,
      q: typeof req.query.q === 'string' ? req.query.q : undefined,
    });
    return sendOk(res, items);
  });

  router.post('/references/videos', async (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const body = req.body || {};
      const video = await addReferenceVideoByUrl({
        ownerId,
        videoUrl: String(body.videoUrl || ''),
        title: typeof body.title === 'string' ? body.title : undefined,
        channelName: typeof body.channelName === 'string' ? body.channelName : undefined,
        channelId: typeof body.channelId === 'string' ? body.channelId : null,
        projectId: typeof body.projectId === 'string' && body.projectId ? body.projectId : null,
        views: typeof body.views === 'number' ? body.views : undefined,
        durationSec: typeof body.durationSec === 'number' ? body.durationSec : undefined,
        thumbnailUrl: typeof body.thumbnailUrl === 'string' ? body.thumbnailUrl : undefined,
        publishedAt: typeof body.publishedAt === 'string' ? body.publishedAt : undefined,
        tags: Array.isArray(body.tags) ? body.tags : undefined,
        notes: typeof body.notes === 'string' ? body.notes : undefined,
      });
      return res.status(201).json({ ok: true, data: video });
    } catch (err: any) {
      const msg = String(err?.message || 'Không thể lưu video tham khảo.');
      const isBadInput =
        msg.includes('URL') || msg.includes('giao thức') || msg.includes('nội bộ') || msg.includes('Nền tảng');
      return sendErr(res, isBadInput ? 400 : 500, 'REF_VIDEO_CREATE_ERROR', msg);
    }
  });

  router.post('/references/videos/:id/analyze-hook', async (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const updated = await analyzeReferenceVideoHook({
        ownerId,
        videoId: req.params.id,
        userObservationNotes:
          typeof req.body?.userObservationNotes === 'string'
            ? req.body.userObservationNotes
            : undefined,
      });
      return sendOk(res, updated);
    } catch (err: any) {
      const msg = String(err?.message || 'Không thể phân tích Hook video.');
      const status = msg.includes('Không tìm thấy') ? 404 : 500;
      return sendErr(res, status, 'VIDEO_HOOK_ANALYZE_ERROR', msg);
    }
  });

  router.patch('/references/videos/:id', (req, res) => {
    const ownerId = resolveOwnerId(req);
    const updated = updateCiReferenceVideoMeta(ownerId, req.params.id, req.body || {});
    if (!updated) return sendErr(res, 404, 'REF_VIDEO_NOT_FOUND', 'Không tìm thấy video tham khảo.');
    return sendOk(res, updated);
  });

  router.post('/references/videos/:id/push-memory', (req, res) => {
    const ownerId = resolveOwnerId(req);
    const projectId = String(req.body?.projectId || '').trim();
    if (!projectId) return sendErr(res, 400, 'INVALID_INPUT', 'Vui lòng chọn dự án đích.');
    const project = getCiProjectById(ownerId, projectId);
    if (!project) return sendErr(res, 404, 'PROJECT_NOT_FOUND', 'Không tìm thấy dự án.');
    const video = getCiReferenceVideoById(ownerId, req.params.id);
    if (!video) return sendErr(res, 404, 'REF_VIDEO_NOT_FOUND', 'Không tìm thấy video tham khảo.');

    const hookSummary = video.hookAnalysis
      ? `Hook: ${video.hookAnalysis.hookType} (${video.hookAnalysis.opening3SecMechanic}) | Góc biến thể gốc: ${video.hookAnalysis.reusableAdaptationAngles.slice(0, 2).join('; ')}`
      : video.notes || `Video mẫu từ ${video.channelName} (${video.views ?? 'N/A'} lượt xem).`;

    const memory = addCiMemory({
      ownerId,
      projectId: project.id,
      memoryType: 'reference_memory',
      title: `Video tham khảo: ${video.title.slice(0, 120)}`,
      summary: hookSummary,
      source: `reference_video:${video.id}`,
      dataSourceType: video.trustMeta.dataSource,
      confidence: video.trustMeta.confidenceScore,
      verifiedStatus: 'verified',
    });
    return res.status(201).json({ ok: true, data: memory });
  });

  router.delete('/references/videos/:id', (req, res) => {
    const ownerId = resolveOwnerId(req);
    const ok = deleteCiReferenceVideo(ownerId, req.params.id);
    if (!ok) return sendErr(res, 404, 'REF_VIDEO_NOT_FOUND', 'Không tìm thấy video tham khảo.');
    return sendOk(res, { deleted: true, id: req.params.id });
  });

  // =========================================================================
  // PHASE 3 ROUTES: CI-07 Content Library, Studio Sync, AI Plan, QA & Approval
  // =========================================================================

  router.get('/content', (req, res) => {
    const ownerId = resolveOwnerId(req);
    const items = listCiContentItems({
      ownerId,
      projectId: typeof req.query.projectId === 'string' ? req.query.projectId : undefined,
      workflowStatus:
        typeof req.query.workflowStatus === 'string' ? req.query.workflowStatus : undefined,
      approvalStatus:
        typeof req.query.approvalStatus === 'string' ? req.query.approvalStatus : undefined,
      platform: typeof req.query.platform === 'string' ? req.query.platform : undefined,
      sourceModule:
        typeof req.query.sourceModule === 'string' ? req.query.sourceModule : undefined,
      q: typeof req.query.q === 'string' ? req.query.q : undefined,
    });
    const stats = getCiContentPipelineStats(
      ownerId,
      typeof req.query.projectId === 'string' && req.query.projectId !== 'all'
        ? req.query.projectId
        : undefined
    );
    return sendOk(res, { items, stats });
  });

  router.get('/content/studio-videos', (_req, res) => {
    try {
      const studioVideos = listStudioLibraryVideos();
      return sendOk(res, studioVideos);
    } catch {
      return sendOk(res, []);
    }
  });

  router.post('/content/sync-studio', (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const projectId =
        typeof req.body?.projectId === 'string' && req.body.projectId.trim()
          ? req.body.projectId.trim()
          : null;
      if (projectId && !getCiProjectById(ownerId, projectId)) {
        return sendErr(res, 404, 'PROJECT_NOT_FOUND', 'Không tìm thấy dự án đích.');
      }

      const studioVideos = listStudioLibraryVideos();
      const existing = listCiContentItems({ ownerId });
      const existingUrls = new Set(existing.map((c) => c.mediaUrl).filter(Boolean));

      const imported = [];
      for (const sv of studioVideos) {
        if (!sv.previewUrl || existingUrls.has(sv.previewUrl)) continue;
        let aspectRatio: '9:16' | '16:9' | '1:1' = '9:16';
        const dim = String(sv.resolution || '').match(/(\d+)\s*[xX×]\s*(\d+)/);
        if (dim) {
          const w = Number(dim[1]);
          const h = Number(dim[2]);
          if (w > h) aspectRatio = '16:9';
          else if (w === h) aspectRatio = '1:1';
          else aspectRatio = '9:16';
        }
        const created = createContentItemValidated({
          ownerId,
          projectId,
          sourceModule: sv.kind === 'rendered' ? 'derivative' : 'studio',
          title: sv.title || 'Video từ Studio',
          targetPlatforms:
            aspectRatio === '9:16' ? ['youtube', 'tiktok', 'facebook'] : ['youtube', 'facebook'],
          aspectRatio,
          durationSec: sv.durationSec || null,
          mediaUrl: sv.previewUrl,
          localFileName: `${sv.title || sv.id}.mp4`,
          workflowStatus: 'ready_for_review',
          notes: `Đồng bộ tự động từ GaConPro (${sv.kind === 'rendered' ? 'Video Phái Sinh' : 'Studio'}) · Độ phân giải ${sv.resolution || 'HD'}.`,
        });
        existingUrls.add(sv.previewUrl);
        imported.push(created);
      }

      return sendOk(res, {
        importedCount: imported.length,
        totalStudioFound: studioVideos.length,
        items: imported,
      });
    } catch (err: any) {
      return sendErr(res, 500, 'STUDIO_SYNC_ERROR', err?.message || 'Không thể đồng bộ video từ Studio.');
    }
  });

  router.post('/content/generate-plan', async (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const body = req.body || {};
      const projectId = String(body.projectId || '').trim();
      if (!projectId) {
        return sendErr(res, 400, 'INVALID_INPUT', 'Vui lòng chọn dự án cần lập kế hoạch nội dung.');
      }
      const items = await generateProjectContentPlanWithAi({
        ownerId,
        projectId,
        count: body.count ? Number(body.count) : 5,
        focusTopic: typeof body.focusTopic === 'string' ? body.focusTopic : undefined,
        aspectRatio: body.aspectRatio,
        language: typeof body.language === 'string' ? body.language : undefined,
      });
      return res.status(201).json({ ok: true, data: items });
    } catch (err: any) {
      const msg = String(err?.message || 'Không thể lập kế hoạch nội dung bằng AI.');
      const status = msg.includes('Không tìm thấy') ? 404 : 500;
      return sendErr(res, status, 'CONTENT_PLAN_AI_ERROR', msg);
    }
  });

  router.post('/content', (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const body = req.body || {};
      const item = createContentItemValidated({
        ownerId,
        projectId: typeof body.projectId === 'string' && body.projectId ? body.projectId : null,
        sourceModule: body.sourceModule,
        title: String(body.title || ''),
        workingIdea: typeof body.workingIdea === 'string' ? body.workingIdea : undefined,
        contentPillar: typeof body.contentPillar === 'string' ? body.contentPillar : undefined,
        targetPlatforms: Array.isArray(body.targetPlatforms) ? body.targetPlatforms : undefined,
        aspectRatio: body.aspectRatio,
        durationSec:
          body.durationSec !== undefined && body.durationSec !== '' ? Number(body.durationSec) : null,
        language: typeof body.language === 'string' ? body.language : undefined,
        mediaUrl: typeof body.mediaUrl === 'string' ? body.mediaUrl : undefined,
        thumbnailUrl: typeof body.thumbnailUrl === 'string' ? body.thumbnailUrl : undefined,
        localFileName: typeof body.localFileName === 'string' ? body.localFileName : undefined,
        scriptHook: typeof body.scriptHook === 'string' ? body.scriptHook : undefined,
        scriptOutline: typeof body.scriptOutline === 'string' ? body.scriptOutline : undefined,
        ctaText: typeof body.ctaText === 'string' ? body.ctaText : undefined,
        workflowStatus: body.workflowStatus,
        platformCopy: body.platformCopy && typeof body.platformCopy === 'object' ? body.platformCopy : undefined,
        tags: Array.isArray(body.tags) ? body.tags : undefined,
        notes: typeof body.notes === 'string' ? body.notes : undefined,
      });
      return res.status(201).json({ ok: true, data: item });
    } catch (err: any) {
      const msg = String(err?.message || 'Không thể tạo mục nội dung.');
      return sendErr(res, 400, 'CONTENT_CREATE_ERROR', msg);
    }
  });

  // Upload a local video file from user's computer into data/ci_media for preview & direct publishing
  router.post(
    '/content/upload-local-video',
    express.raw({ type: '*/*', limit: '30mb' }),
    async (req, res) => {
      try {
        resolveOwnerId(req);
        const rawHeaderName = String(req.headers['x-file-name'] || 'local_video.mp4');
        let decodedName = 'local_video.mp4';
        try {
          decodedName = decodeURIComponent(rawHeaderName);
        } catch {
          decodedName = rawHeaderName;
        }
        const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.from([]);
        if (buf.length === 0) {
          return sendErr(res, 400, 'EMPTY_VIDEO', 'Không nhận được dữ liệu tệp video tải lên.');
        }
        const saved = await saveCiLocalMediaBuffer(buf, decodedName);
        return res.status(201).json({ ok: true, data: saved });
      } catch (err: any) {
        return sendErr(res, 400, 'UPLOAD_VIDEO_ERROR', err?.message || 'Không thể lưu tệp video cục bộ.');
      }
    }
  );

  router.post('/content/upload-local-video/init', (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const body = req.body || {};
      const fileName = String(body.fileName || 'local_video.mp4');
      const fileSize = typeof body.fileSize === 'number' ? body.fileSize : undefined;
      const session = initCiLocalVideoChunkedUpload(ownerId, fileName, fileSize);
      return res.status(201).json({ ok: true, data: session });
    } catch (err: any) {
      return sendErr(
        res,
        400,
        'UPLOAD_INIT_ERROR',
        err?.message || 'Không thể khởi tạo phiên tải lên video.'
      );
    }
  });

  router.post(
    '/content/upload-local-video/:uploadId/chunk',
    express.raw({ type: '*/*', limit: '16mb' }),
    (req, res) => {
      try {
        const ownerId = resolveOwnerId(req);
        const uploadId = String(req.params.uploadId || '').trim();
        const chunk = Buffer.isBuffer(req.body) ? req.body : Buffer.from([]);
        const status = appendCiLocalVideoUploadChunk(ownerId, uploadId, chunk);
        return res.json({ ok: true, data: status });
      } catch (err: any) {
        return sendErr(
          res,
          400,
          'UPLOAD_CHUNK_ERROR',
          err?.message || 'Không thể nhận đoạn dữ liệu video.'
        );
      }
    }
  );

  router.post('/content/upload-local-video/:uploadId/complete', async (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const uploadId = String(req.params.uploadId || '').trim();
      const saved = await completeCiLocalVideoChunkedUpload(ownerId, uploadId);
      return res.status(201).json({ ok: true, data: saved });
    } catch (err: any) {
      return sendErr(
        res,
        400,
        'UPLOAD_COMPLETE_ERROR',
        err?.message || 'Không thể hoàn tất lưu tệp video cục bộ.'
      );
    }
  });

  router.delete('/content/upload-local-video/:uploadId', (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const uploadId = String(req.params.uploadId || '').trim();
      abortCiLocalVideoChunkedUpload(ownerId, uploadId);
      return res.json({ ok: true });
    } catch {
      return res.json({ ok: true });
    }
  });

  // Automatically ingest a completed batch-download job, analyze keyframes with Gemini, and add to CI-07
  router.post('/content/ingest-download-job', async (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const body = req.body || {};
      const jobId = String(body.jobId || '').trim();
      if (!jobId) {
        return sendErr(res, 400, 'INVALID_JOB_ID', 'Thiếu mã jobId để phân tích video tải xuống.');
      }
      const jobFile = deps?.resolveDownloadJobFile ? deps.resolveDownloadJobFile(jobId) : null;
      if (!jobFile) {
        return sendErr(
          res,
          404,
          'DOWNLOAD_FILE_NOT_FOUND',
          'Không tìm thấy tệp video tải xuống trên máy chủ để đưa vào Thư viện CI-07.'
        );
      }

      const item = await analyzeDownloadedVideoAndIngest({
        ownerId,
        jobId,
        sourceFilePath: jobFile.filePath,
        originalFileName:
          typeof body.fileName === 'string' && body.fileName.trim()
            ? body.fileName.trim()
            : jobFile.fileName,
        projectId: typeof body.projectId === 'string' && body.projectId.trim() ? body.projectId.trim() : null,
        sourceUrl: typeof body.sourceUrl === 'string' ? body.sourceUrl : undefined,
        rawTitle: typeof body.rawTitle === 'string' ? body.rawTitle : undefined,
        channelName: typeof body.channelName === 'string' ? body.channelName : undefined,
        targetLanguage: typeof body.targetLanguage === 'string' ? body.targetLanguage : undefined,
        targetPlatforms: Array.isArray(body.targetPlatforms) ? body.targetPlatforms : undefined,
      });
      return res.status(201).json({ ok: true, data: item });
    } catch (err: any) {
      const msg = String(err?.message || 'Không thể phân tích và nhập video vào CI-07.');
      return sendErr(res, 500, 'INGEST_DOWNLOAD_ERROR', msg);
    }
  });

  router.get('/content/:id', (req, res) => {
    const ownerId = resolveOwnerId(req);
    const item = getCiContentItemById(ownerId, req.params.id);
    if (!item) return sendErr(res, 404, 'CONTENT_NOT_FOUND', 'Không tìm thấy nội dung.');
    return sendOk(res, item);
  });

  router.patch('/content/:id', (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const updated = updateContentItemValidated(ownerId, req.params.id, req.body || {});
      return sendOk(res, updated);
    } catch (err: any) {
      const msg = String(err?.message || 'Không thể cập nhật nội dung.');
      const status = msg.includes('Không tìm thấy') ? 404 : 400;
      return sendErr(res, status, 'CONTENT_UPDATE_ERROR', msg);
    }
  });

  router.post('/content/:id/package-metadata', async (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const body = req.body || {};
      const updated = await generatePlatformMetadataPackageWithAi({
        ownerId,
        contentId: req.params.id,
        targetLanguage: typeof body.targetLanguage === 'string' ? body.targetLanguage : undefined,
        platforms: Array.isArray(body.platforms) ? body.platforms : undefined,
      });
      return sendOk(res, updated);
    } catch (err: any) {
      const msg = String(err?.message || 'Không thể tạo gói Metadata đa nền tảng.');
      const status = msg.includes('Không tìm thấy') ? 404 : 500;
      return sendErr(res, status, 'CONTENT_METADATA_ERROR', msg);
    }
  });

  router.post('/content/:id/analyze-video', async (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const body = req.body || {};
      const updated = await reanalyzeContentItemFromVideoWithAi({
        ownerId,
        contentId: req.params.id,
        targetLanguage: typeof body.targetLanguage === 'string' ? body.targetLanguage : undefined,
        customDirection: typeof body.customDirection === 'string' ? body.customDirection : undefined,
      });
      return sendOk(res, updated);
    } catch (err: any) {
      const msg = String(err?.message || 'Không thể phân tích lại video bằng AI Muse.');
      const status = msg.includes('Không tìm thấy') ? 404 : msg.includes('đã xuất bản') ? 400 : 500;
      return sendErr(res, status, 'CONTENT_VIDEO_ANALYZE_ERROR', msg);
    }
  });

  router.post('/content/:id/qa-check', async (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const updated = await runContentPrePublishQaCheck({
        ownerId,
        contentId: req.params.id,
      });
      return sendOk(res, updated);
    } catch (err: any) {
      const msg = String(err?.message || 'Không thể chạy kiểm định QA.');
      const status = msg.includes('Không tìm thấy') ? 404 : 500;
      return sendErr(res, status, 'CONTENT_QA_ERROR', msg);
    }
  });

  router.post('/content/:id/approval', (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const action = String(req.body?.action || '').trim() as
        | 'submit_review'
        | 'approve'
        | 'reject'
        | 'reopen';
      const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined;
      const updated = transitionContentApproval({
        ownerId,
        contentId: req.params.id,
        action,
        reason,
      });
      return sendOk(res, updated);
    } catch (err: any) {
      const msg = String(err?.message || 'Không thể chuyển trạng thái phê duyệt.');
      const status = msg.includes('Không tìm thấy') ? 404 : 400;
      return sendErr(res, status, 'CONTENT_APPROVAL_ERROR', msg);
    }
  });

  // Direct publish directly from CI-07 (skips script/QA/approval gates for downloaded/ready videos)
  router.post('/content/:id/direct-publish', async (req, res) => {
    req.setTimeout(0);
    res.setTimeout(0);
    try {
      const ownerId = resolveOwnerId(req);
      const body = req.body || {};
      const result = await directPublishContentToAccounts({
        ownerId,
        contentId: req.params.id,
        socialAccountIds: Array.isArray(body.socialAccountIds) ? body.socialAccountIds : [],
        visibility: body.visibility,
        publishTitle: typeof body.publishTitle === 'string' ? body.publishTitle : undefined,
        publishDescription:
          typeof body.publishDescription === 'string' ? body.publishDescription : undefined,
        publishHashtags: Array.isArray(body.publishHashtags) ? body.publishHashtags : undefined,
        pinnedComment: typeof body.pinnedComment === 'string' ? body.pinnedComment : undefined,
        scheduledAt:
          typeof body.scheduledAt === 'string' ? body.scheduledAt : body.scheduledAt ?? null,
        scheduleMode:
          body.scheduleMode === 'platform_native' ? 'platform_native' : 'server_queue',
        executeNow: body.executeNow !== false,
      });
      return sendOk(res, result);
    } catch (err: any) {
      const msg = String(err?.message || 'Không thể đăng video trực tiếp lên nền tảng.');
      const status = msg.includes('Không tìm thấy') ? 404 : 400;
      return sendErr(res, status, 'DIRECT_PUBLISH_ERROR', msg);
    }
  });

  router.delete('/content/:id', (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const ok = deleteCiContentItem(ownerId, req.params.id);
      if (!ok) return sendErr(res, 404, 'CONTENT_NOT_FOUND', 'Không tìm thấy nội dung cần xóa.');
      return sendOk(res, { deleted: true, id: req.params.id });
    } catch (err: any) {
      return sendErr(res, 400, 'CONTENT_DELETE_ERROR', err?.message || 'Không thể xóa nội dung.');
    }
  });

  // =========================================================================
  // PHASE 4 ROUTES: CI-08 Social Accounts & CI-09 Publishing Center
  // =========================================================================

  router.get('/social-accounts/providers', (req, res) => {
    return sendOk(res, getSocialOAuthProvidersReadiness(req));
  });

  router.get('/social-accounts', (req, res) => {
    const ownerId = resolveOwnerId(req);
    const items = listCiSocialAccounts({
      ownerId,
      platform: typeof req.query.platform === 'string' ? req.query.platform : undefined,
      projectId: typeof req.query.projectId === 'string' ? req.query.projectId : undefined,
      status: typeof req.query.status === 'string' ? req.query.status : undefined,
    });
    return sendOk(res, items);
  });

  router.get('/social-accounts/oauth/:platform/url', (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const platform = String(req.params.platform || '').trim().toLowerCase();
      if (!isValidSocialPlatform(platform)) {
        return sendErr(res, 400, 'INVALID_PLATFORM', 'Nền tảng OAuth không hợp lệ (hỗ trợ youtube, tiktok, facebook).');
      }
      const projectId =
        typeof req.query.projectId === 'string' && req.query.projectId.trim()
          ? req.query.projectId.trim()
          : null;
      const result = buildSocialOAuthAuthorizationUrl({
        ownerId,
        platform,
        projectId,
        req,
        res,
      });
      return sendOk(res, result);
    } catch (err: any) {
      const msg = String(err?.message || 'Không thể khởi tạo phiên kết nối OAuth.');
      const status = msg.includes('Không tìm thấy') ? 404 : 400;
      return sendErr(res, status, 'OAUTH_INIT_ERROR', msg);
    }
  });

  router.patch('/social-accounts/:id', (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const projectId =
        typeof req.body?.projectId === 'string' && req.body.projectId.trim()
          ? req.body.projectId.trim()
          : null;
      if (projectId && !getCiProjectById(ownerId, projectId)) {
        return sendErr(res, 404, 'PROJECT_NOT_FOUND', 'Không tìm thấy dự án cần gắn tài khoản.');
      }
      const updated = updateCiSocialAccountRecord(ownerId, req.params.id, { projectId });
      if (!updated) {
        return sendErr(res, 404, 'SOCIAL_ACCOUNT_NOT_FOUND', 'Không tìm thấy tài khoản mạng xã hội.');
      }
      return sendOk(res, updated);
    } catch (err: any) {
      return sendErr(res, 400, 'SOCIAL_ACCOUNT_UPDATE_ERROR', err?.message || 'Không thể cập nhật tài khoản.');
    }
  });

  router.post('/social-accounts/:id/refresh', async (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const updated = await refreshSocialAccountHealthOrToken(ownerId, req.params.id);
      return sendOk(res, updated);
    } catch (err: any) {
      const msg = String(err?.message || 'Không thể làm mới trạng thái token.');
      const status = msg.includes('Không tìm thấy') ? 404 : 400;
      return sendErr(res, status, 'SOCIAL_ACCOUNT_REFRESH_ERROR', msg);
    }
  });

  router.delete('/social-accounts/:id', (req, res) => {
    const ownerId = resolveOwnerId(req);
    const ok = disconnectSocialAccount(ownerId, req.params.id);
    if (!ok) {
      return sendErr(res, 404, 'SOCIAL_ACCOUNT_NOT_FOUND', 'Không tìm thấy tài khoản cần ngắt kết nối.');
    }
    return sendOk(res, { disconnected: true, id: req.params.id });
  });

  // ---- CI-09: Publishing Center ----

  router.get('/publishing/jobs', (req, res) => {
    const ownerId = resolveOwnerId(req);
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : undefined;
    const rawItems = listCiPublishJobs({
      ownerId,
      projectId,
      platform: typeof req.query.platform === 'string' ? req.query.platform : undefined,
      status: typeof req.query.status === 'string' ? req.query.status : undefined,
      socialAccountId:
        typeof req.query.socialAccountId === 'string' ? req.query.socialAccountId : undefined,
      contentItemId:
        typeof req.query.contentItemId === 'string' ? req.query.contentItemId : undefined,
    });
    const items = attachLivePublishProgressList(rawItems);
    const stats = getCiPublishingStats(
      ownerId,
      projectId && projectId !== 'all' ? projectId : undefined
    );
    return sendOk(res, { items, stats });
  });

  router.get('/publishing/jobs/:id', (req, res) => {
    const ownerId = resolveOwnerId(req);
    const job = getCiPublishJobById(ownerId, req.params.id);
    if (!job) return sendErr(res, 404, 'PUBLISH_JOB_NOT_FOUND', 'Không tìm thấy lệnh đăng tải.');
    return sendOk(res, attachLivePublishProgress(job));
  });

  router.post('/publishing/jobs', async (req, res) => {
    req.setTimeout(0);
    res.setTimeout(0);
    try {
      const ownerId = resolveOwnerId(req);
      const body = req.body || {};
      let job = createPublishJobValidated({
        ownerId,
        contentItemId: String(body.contentItemId || '').trim(),
        socialAccountId: String(body.socialAccountId || '').trim(),
        visibility: body.visibility,
        publishTitle: typeof body.publishTitle === 'string' ? body.publishTitle : undefined,
        publishDescription:
          typeof body.publishDescription === 'string' ? body.publishDescription : undefined,
        publishHashtags: Array.isArray(body.publishHashtags) ? body.publishHashtags : undefined,
        pinnedComment: typeof body.pinnedComment === 'string' ? body.pinnedComment : undefined,
        scheduledAt:
          typeof body.scheduledAt === 'string' ? body.scheduledAt : body.scheduledAt ?? null,
        scheduleMode:
          body.scheduleMode === 'platform_native' ? 'platform_native' : 'server_queue',
      });
      if (body.confirmNow === true) {
        job = confirmPublishJob({
          ownerId,
          jobId: job.id,
          confirmedByUser: true,
          confirmationNote:
            typeof body.confirmationNote === 'string' && body.confirmationNote.trim()
              ? body.confirmationNote.trim()
              : job.scheduledAt
                ? 'Xác nhận lên lịch tự động đăng tải ngay khi khởi tạo lệnh.'
                : 'Xác nhận sẵn sàng đăng tải ngay khi khởi tạo lệnh.',
        });
        if (job.scheduledAt && job.scheduleMode === 'platform_native') {
          job = startPublishJobInBackground(ownerId, job.id);
        }
      }
      return res.status(201).json({ ok: true, data: job });
    } catch (err: any) {
      const msg = String(err?.message || 'Không thể tạo lệnh đăng tải.');
      const status = msg.includes('Không tìm thấy') ? 404 : 400;
      return sendErr(res, status, 'PUBLISH_JOB_CREATE_ERROR', msg);
    }
  });

  router.patch('/publishing/jobs/:id', (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const updated = updatePublishJobValidated(ownerId, req.params.id, req.body || {});
      return sendOk(res, updated);
    } catch (err: any) {
      const msg = String(err?.message || 'Không thể cập nhật lệnh đăng tải.');
      const status = msg.includes('Không tìm thấy') ? 404 : 400;
      return sendErr(res, status, 'PUBLISH_JOB_UPDATE_ERROR', msg);
    }
  });

  router.post('/publishing/jobs/:id/preflight', (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const updated = runPublishJobPreflight(ownerId, req.params.id);
      return sendOk(res, updated);
    } catch (err: any) {
      const msg = String(err?.message || 'Không thể kiểm tra điều kiện đăng tải.');
      const status = msg.includes('Không tìm thấy') ? 404 : 400;
      return sendErr(res, status, 'PUBLISH_PREFLIGHT_ERROR', msg);
    }
  });

  router.post('/publishing/jobs/:id/ai-schedule-advice', async (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const updated = await generatePublishScheduleAdviceWithAi(ownerId, req.params.id);
      return sendOk(res, updated);
    } catch (err: any) {
      const msg = String(err?.message || 'Không thể lấy tư vấn khung giờ AI.');
      const status = msg.includes('Không tìm thấy') ? 404 : 500;
      return sendErr(res, status, 'PUBLISH_AI_ADVICE_ERROR', msg);
    }
  });

  router.post('/publishing/jobs/:id/ai-rewrite', async (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const body = req.body || {};
      const updated = await rewritePublishJobMetadataWithAi({
        ownerId,
        jobId: req.params.id,
        targetLanguage: typeof body.targetLanguage === 'string' ? body.targetLanguage : undefined,
        customDirection: typeof body.customDirection === 'string' ? body.customDirection : undefined,
      });
      return sendOk(res, updated);
    } catch (err: any) {
      const msg = String(err?.message || 'Không thể dùng AI phân tích video và viết lại nội dung đăng.');
      const status = msg.includes('Không tìm thấy') ? 404 : msg.includes('đang chạy') ? 400 : 500;
      return sendErr(res, status, 'PUBLISH_AI_REWRITE_ERROR', msg);
    }
  });

  router.post('/publishing/jobs/:id/confirm', (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const updated = confirmPublishJob({
        ownerId,
        jobId: req.params.id,
        confirmedByUser: req.body?.confirmedByUser === true,
        confirmationNote:
          typeof req.body?.confirmationNote === 'string' ? req.body.confirmationNote : undefined,
      });
      return sendOk(res, updated);
    } catch (err: any) {
      const msg = String(err?.message || 'Không thể xác nhận lệnh đăng tải.');
      const status = msg.includes('Không tìm thấy') ? 404 : 400;
      return sendErr(res, status, 'PUBLISH_CONFIRM_ERROR', msg);
    }
  });

  router.post('/publishing/jobs/:id/execute', (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const started = startPublishJobInBackground(ownerId, req.params.id);
      return sendOk(res, started);
    } catch (err: any) {
      const msg = String(err?.message || 'Không thể thực thi đăng tải.');
      const status = msg.includes('Không tìm thấy') ? 404 : 400;
      return sendErr(res, status, 'PUBLISH_EXECUTE_ERROR', msg);
    }
  });

  router.post('/publishing/jobs/:id/cancel', (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const updated = cancelPublishJob(ownerId, req.params.id);
      return sendOk(res, updated);
    } catch (err: any) {
      const msg = String(err?.message || 'Không thể hủy lệnh đăng tải.');
      const status = msg.includes('Không tìm thấy') ? 404 : 400;
      return sendErr(res, status, 'PUBLISH_CANCEL_ERROR', msg);
    }
  });

  router.post('/publishing/jobs/bulk-delete', (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const body = req.body || {};
      const scope =
        body.scope === 'all' || body.scope === 'finished' || body.scope === 'selected'
          ? body.scope
          : undefined;
      const ids = Array.isArray(body.ids)
        ? body.ids.filter((x: unknown): x is string => typeof x === 'string' && x.trim().length > 0)
        : undefined;
      const result = bulkDeleteCiPublishJobs(ownerId, { ids, scope });
      return sendOk(res, {
        deletedCount: result.deletedIds.length,
        deletedIds: result.deletedIds,
        skippedPublishingCount: result.skippedPublishingCount,
      });
    } catch (err: any) {
      return sendErr(
        res,
        400,
        'PUBLISH_BULK_DELETE_ERROR',
        err?.message || 'Không thể xóa hàng đợi đăng tải.'
      );
    }
  });

  router.delete('/publishing/jobs/:id', (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const ok = deleteCiPublishJob(ownerId, req.params.id);
      if (!ok) {
        return sendErr(res, 404, 'PUBLISH_JOB_NOT_FOUND', 'Không tìm thấy lệnh đăng cần xóa.');
      }
      return sendOk(res, { deleted: true, id: req.params.id });
    } catch (err: any) {
      return sendErr(res, 400, 'PUBLISH_DELETE_ERROR', err?.message || 'Không thể xóa lệnh đăng.');
    }
  });

  // =========================================================================
  // PHASE 5 ROUTES: CI-10 Performance Center & Learning Loop
  // =========================================================================

  router.get('/performance/overview', (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const overview = computePerformanceOverview({
        ownerId,
        projectId: typeof req.query.projectId === 'string' ? req.query.projectId : undefined,
        platform: typeof req.query.platform === 'string' ? req.query.platform : undefined,
        periodDays: req.query.periodDays ? Number(req.query.periodDays) : 30,
      });
      return sendOk(res, overview);
    } catch (err: any) {
      return sendErr(
        res,
        500,
        'PERFORMANCE_OVERVIEW_ERROR',
        err?.message || 'Không thể tải dữ liệu hiệu suất.'
      );
    }
  });

  router.post('/performance/snapshots', (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const body = req.body || {};
      const snapshot = recordPerformanceSnapshotValidated({
        ownerId,
        projectId: typeof body.projectId === 'string' && body.projectId ? body.projectId : null,
        socialAccountId:
          typeof body.socialAccountId === 'string' && body.socialAccountId
            ? body.socialAccountId
            : null,
        publishJobId:
          typeof body.publishJobId === 'string' && body.publishJobId ? body.publishJobId : null,
        contentItemId:
          typeof body.contentItemId === 'string' && body.contentItemId ? body.contentItemId : null,
        platform: body.platform,
        scope: body.scope,
        externalId: typeof body.externalId === 'string' ? body.externalId : undefined,
        title: String(body.title || ''),
        snapshotDate: typeof body.snapshotDate === 'string' ? body.snapshotDate : undefined,
        views: body.views,
        watchTimeHours: body.watchTimeHours,
        avgRetentionPct: body.avgRetentionPct,
        ctrPct: body.ctrPct,
        likes: body.likes,
        comments: body.comments,
        shares: body.shares,
        subscriberDelta: body.subscriberDelta,
        actualRevenueUsd: body.actualRevenueUsd,
        notes: typeof body.notes === 'string' ? body.notes : undefined,
      });
      return res.status(201).json({ ok: true, data: snapshot });
    } catch (err: any) {
      const msg = String(err?.message || 'Không thể lưu bản ghi hiệu suất.');
      const status = msg.includes('Không tìm thấy') ? 404 : 400;
      return sendErr(res, status, 'PERFORMANCE_SNAPSHOT_ERROR', msg);
    }
  });

  router.delete('/performance/snapshots/:id', (req, res) => {
    const ownerId = resolveOwnerId(req);
    const ok = deleteCiPerformanceSnapshot(ownerId, req.params.id);
    if (!ok) {
      return sendErr(res, 404, 'SNAPSHOT_NOT_FOUND', 'Không tìm thấy bản ghi hiệu suất cần xóa.');
    }
    return sendOk(res, { deleted: true, id: req.params.id });
  });

  router.post('/performance/sync', async (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const body = req.body || {};
      const result = await syncLiveSocialPerformance({
        ownerId,
        projectId: typeof body.projectId === 'string' && body.projectId ? body.projectId : null,
        accountId: typeof body.accountId === 'string' && body.accountId ? body.accountId : null,
      });
      return sendOk(res, result);
    } catch (err: any) {
      return sendErr(
        res,
        500,
        'PERFORMANCE_SYNC_ERROR',
        err?.message || 'Không thể đồng bộ hiệu suất từ API mạng xã hội.'
      );
    }
  });

  router.post('/performance/analyze', async (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const body = req.body || {};
      const report = await runPerformanceLearningReportWithAi({
        ownerId,
        projectId: typeof body.projectId === 'string' && body.projectId ? body.projectId : null,
        platform: typeof body.platform === 'string' ? body.platform : undefined,
        periodDays: body.periodDays ? Number(body.periodDays) : 30,
        focusQuestion: typeof body.focusQuestion === 'string' ? body.focusQuestion : undefined,
      });
      return res.status(201).json({ ok: true, data: report });
    } catch (err: any) {
      const msg = String(err?.message || 'Không thể chạy phân tích Performance Analyst AI.');
      const status = msg.includes('Chưa có bản ghi')
        ? 400
        : msg.includes('Không tìm thấy')
        ? 404
        : 500;
      return sendErr(res, status, 'PERFORMANCE_ANALYZE_ERROR', msg);
    }
  });

  router.get('/performance/channel-detail', async (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const sourceType =
        req.query.sourceType === 'reference_channel' ? 'reference_channel' : 'social_account';
      const targetId = String(req.query.targetId || '').trim();
      if (!targetId) {
        return sendErr(res, 400, 'INVALID_INPUT', 'Vui lòng chọn kênh cần xem hiệu suất chi tiết.');
      }
      const detail = await getDetailedChannelPerformance({
        ownerId,
        sourceType,
        targetId,
        maxVideos: req.query.maxVideos ? Number(req.query.maxVideos) : 50,
        refresh: req.query.refresh === 'true',
      });
      return sendOk(res, detail);
    } catch (err: any) {
      const msg = String(err?.message || 'Không thể tải chi tiết hiệu suất kênh.');
      const status = msg.includes('Không tìm thấy') ? 404 : 400;
      return sendErr(res, status, 'CHANNEL_PERF_DETAIL_ERROR', msg);
    }
  });

  // =========================================================================
  // SAVED VIDEO FOLDERS (Save channel videos by folder name or project)
  // =========================================================================

  router.get('/video-folders', (req, res) => {
    const ownerId = resolveOwnerId(req);
    const items = listCiVideoFolders({
      ownerId,
      projectId: typeof req.query.projectId === 'string' ? req.query.projectId : undefined,
      q: typeof req.query.q === 'string' ? req.query.q : undefined,
    });
    return sendOk(res, items);
  });

  router.post('/video-folders', (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const body = req.body || {};
      const projectId =
        typeof body.projectId === 'string' && body.projectId.trim() ? body.projectId.trim() : null;
      if (projectId && !getCiProjectById(ownerId, projectId)) {
        return sendErr(res, 404, 'PROJECT_NOT_FOUND', 'Không tìm thấy dự án đích.');
      }

      const rawVideos = Array.isArray(body.videos) ? body.videos : [];
      if (rawVideos.length === 0) {
        return sendErr(res, 400, 'INVALID_INPUT', 'Vui lòng chọn ít nhất 1 video để lưu vào thư mục.');
      }

      const now = new Date().toISOString();
      const sanitizedVideos = [];
      for (const rv of rawVideos.slice(0, 300)) {
        if (!rv || typeof rv !== 'object' || !rv.url) continue;
        let safeUrl = '';
        let platform: CiMarketPlatformId = 'youtube';
        try {
          const checked = validateSafeSocialUrl(String(rv.url));
          safeUrl = checked.safeUrl;
          platform = checked.platform;
        } catch {
          continue;
        }
        sanitizedVideos.push({
          id: String(rv.id || `vfv_${Math.random().toString(36).slice(2, 10)}`),
          platform,
          title: String(rv.title || 'Video không tiêu đề').trim().slice(0, 260),
          author: String(rv.author || body.sourceChannelName || '').trim().slice(0, 140),
          url: safeUrl,
          thumbnailUrl:
            typeof rv.thumbnailUrl === 'string' && /^https?:\/\//i.test(rv.thumbnailUrl)
              ? rv.thumbnailUrl.slice(0, 600)
              : undefined,
          views: typeof rv.views === 'number' && Number.isFinite(rv.views) ? rv.views : undefined,
          likes: typeof rv.likes === 'number' && Number.isFinite(rv.likes) ? rv.likes : undefined,
          comments:
            typeof rv.comments === 'number' && Number.isFinite(rv.comments)
              ? rv.comments
              : undefined,
          durationSec:
            typeof rv.durationSec === 'number' && Number.isFinite(rv.durationSec)
              ? Math.round(rv.durationSec)
              : undefined,
          publishedAt: typeof rv.publishedAt === 'string' ? rv.publishedAt : undefined,
          addedAt: now,
          notes: typeof rv.notes === 'string' ? rv.notes.trim().slice(0, 400) : undefined,
        });
      }

      if (sanitizedVideos.length === 0) {
        return sendErr(
          res,
          400,
          'INVALID_VIDEOS',
          'Không có liên kết video hợp lệ (hỗ trợ YouTube, TikTok, Facebook, Bilibili).'
        );
      }

      const folder = createOrAppendCiVideoFolder({
        ownerId,
        folderId: typeof body.folderId === 'string' && body.folderId.trim() ? body.folderId.trim() : null,
        name: typeof body.name === 'string' ? body.name : undefined,
        description: typeof body.description === 'string' ? body.description : undefined,
        projectId,
        sourceChannelId:
          typeof body.sourceChannelId === 'string' && body.sourceChannelId.trim()
            ? body.sourceChannelId.trim()
            : null,
        sourceChannelName:
          typeof body.sourceChannelName === 'string' ? body.sourceChannelName : undefined,
        sourceChannelUrl:
          typeof body.sourceChannelUrl === 'string' ? body.sourceChannelUrl : undefined,
        platform: body.platform || sanitizedVideos[0].platform,
        videos: sanitizedVideos,
      });

      return res.status(201).json({ ok: true, data: folder });
    } catch (err: any) {
      const msg = String(err?.message || 'Không thể lưu danh sách video vào thư mục.');
      const status = msg.includes('Không tìm thấy') ? 404 : 400;
      return sendErr(res, status, 'VIDEO_FOLDER_SAVE_ERROR', msg);
    }
  });

  router.patch('/video-folders/:id', (req, res) => {
    try {
      const ownerId = resolveOwnerId(req);
      const body = req.body || {};
      const existing = getCiVideoFolderById(ownerId, req.params.id);
      if (!existing) {
        return sendErr(res, 404, 'VIDEO_FOLDER_NOT_FOUND', 'Không tìm thấy thư mục video.');
      }
      if (body.projectId && typeof body.projectId === 'string' && !getCiProjectById(ownerId, body.projectId)) {
        return sendErr(res, 404, 'PROJECT_NOT_FOUND', 'Không tìm thấy dự án liên kết.');
      }
      const updated = updateCiVideoFolder(ownerId, req.params.id, {
        name: typeof body.name === 'string' ? body.name : undefined,
        description: typeof body.description === 'string' ? body.description : undefined,
        projectId: body.projectId !== undefined ? (body.projectId || null) : undefined,
        removeVideoUrl: typeof body.removeVideoUrl === 'string' ? body.removeVideoUrl : undefined,
      });
      return sendOk(res, updated);
    } catch (err: any) {
      return sendErr(res, 400, 'VIDEO_FOLDER_UPDATE_ERROR', err?.message || 'Không thể cập nhật thư mục.');
    }
  });

  router.delete('/video-folders/:id', (req, res) => {
    const ownerId = resolveOwnerId(req);
    const ok = deleteCiVideoFolder(ownerId, req.params.id);
    if (!ok) {
      return sendErr(res, 404, 'VIDEO_FOLDER_NOT_FOUND', 'Không tìm thấy thư mục cần xóa.');
    }
    return sendOk(res, { deleted: true, id: req.params.id });
  });

  return router;
}
