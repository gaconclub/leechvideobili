import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import type {
  CiAiTask,
  CiApprovalStatus,
  CiAuditLog,
  CiChannelStrategy,
  CiContentItem,
  CiContentPipelineStats,
  CiDashboardOverview,
  CiMarketReport,
  CiMemoryRecord,
  CiMemoryType,
  CiModelRoutingConfig,
  CiPerformanceInsightReport,
  CiPerformanceSnapshot,
  CiPlatformId,
  CiProject,
  CiProjectStatus,
  CiProjectTask,
  CiPublishJob,
  CiPublishingStats,
  CiRecommendation,
  CiReferenceChannel,
  CiReferenceVideo,
  CiScheduledTaskConfig,
  CiSocialAccount,
  CiSystemSettings,
  CiTopicOpportunity,
  CiTopicStatus,
  CiVerificationStatus,
  CiVideoFolder,
  CiVideoFolderItem,
} from '../../src/types/channelIntelligence';

const DATA_DIR = path.join(process.cwd(), 'data');
const STORE_FILE = path.join(DATA_DIR, 'channel_intelligence_store.json');

export interface CiEncryptedSocialTokenRecord {
  accountId: string;
  ownerId: string;
  platform: CiPlatformId;
  iv: string;
  authTag: string;
  ciphertext: string;
  updatedAt: string;
}

export interface CiBackendStoreDoc {
  version: number;
  projects: CiProject[];
  projectTasks: CiProjectTask[];
  strategies: CiChannelStrategy[];
  memories: CiMemoryRecord[];
  aiTasks: CiAiTask[];
  recommendations: CiRecommendation[];
  settingsByOwner: Record<string, CiSystemSettings>;
  auditLogs: CiAuditLog[];
  marketReports: CiMarketReport[];
  referenceChannels: CiReferenceChannel[];
  topics: CiTopicOpportunity[];
  referenceVideos: CiReferenceVideo[];
  contentItems: CiContentItem[];
  socialAccounts: CiSocialAccount[];
  socialTokenVault: Record<string, CiEncryptedSocialTokenRecord>;
  publishJobs: CiPublishJob[];
  performanceSnapshots: CiPerformanceSnapshot[];
  performanceReports: CiPerformanceInsightReport[];
  videoFolders: CiVideoFolder[];
}

export function createDefaultScheduledTasks(): CiScheduledTaskConfig[] {
  return [
    {
      id: 'sched_conn_errors',
      taskType: 'check_connection_errors',
      label: 'Kiểm tra lỗi kết nối tài khoản MXH',
      intervalMinutes: 30,
      intervalLabel: 'Mỗi 30 phút',
      enabled: true,
      lastRunAt: null,
      lastStatus: 'idle',
    },
    {
      id: 'sched_processing_posts',
      taskType: 'check_processing_posts',
      label: 'Kiểm tra bài đăng đang xử lý',
      intervalMinutes: 15,
      intervalLabel: 'Mỗi 15 phút',
      enabled: true,
      lastRunAt: null,
      lastStatus: 'idle',
    },
    {
      id: 'sched_own_metrics',
      taskType: 'sync_own_channel_metrics',
      label: 'Đồng bộ số liệu kênh sở hữu',
      intervalMinutes: 1440,
      intervalLabel: 'Mỗi ngày',
      enabled: true,
      lastRunAt: null,
      lastStatus: 'idle',
    },
    {
      id: 'sched_competitor_videos',
      taskType: 'track_competitor_videos',
      label: 'Theo dõi video mới của đối thủ',
      intervalMinutes: 1440,
      intervalLabel: 'Mỗi 24 giờ',
      enabled: false,
      lastRunAt: null,
      lastStatus: 'idle',
    },
    {
      id: 'sched_trends',
      taskType: 'analyze_trends',
      label: 'Phân tích xu hướng thị trường',
      intervalMinutes: 4320,
      intervalLabel: 'Mỗi 3 ngày',
      enabled: false,
      lastRunAt: null,
      lastStatus: 'idle',
    },
    {
      id: 'sched_weekly_perf',
      taskType: 'weekly_performance_report',
      label: 'Báo cáo hiệu suất định kỳ',
      intervalMinutes: 10080,
      intervalLabel: 'Mỗi tuần',
      enabled: true,
      lastRunAt: null,
      lastStatus: 'idle',
    },
    {
      id: 'sched_monthly_strategy',
      taskType: 'monthly_strategy_review',
      label: 'Đánh giá lại chiến lược kênh',
      intervalMinutes: 43200,
      intervalLabel: 'Mỗi 30 ngày',
      enabled: false,
      lastRunAt: null,
      lastStatus: 'idle',
    },
    {
      id: 'sched_token_expiry',
      taskType: 'check_token_expiry',
      label: 'Kiểm tra token sắp hết hạn',
      intervalMinutes: 1440,
      intervalLabel: 'Hàng ngày',
      enabled: true,
      lastRunAt: null,
      lastStatus: 'idle',
    },
  ];
}

export function createDefaultModelRouting(): CiModelRoutingConfig {
  return {
    classificationModel: 'gemini-3.5-flash-lite',
    metadataSummaryModel: 'gemini-3.5-flash-lite',
    channelAnalysisModel: 'gemini-4-hydrogen',
    strategyReasoningModel: 'gemini-4-hydrogen',
    reportSynthesisModel: 'gemini-4-hydrogen',
    chairmanModel: 'gemini-4-hydrogen',
  };
}

export function createDefaultSettings(ownerId: string): CiSystemSettings {
  return {
    ownerId,
    modelRouting: createDefaultModelRouting(),
    scheduledTasks: createDefaultScheduledTasks(),
    dailyAiTaskLimit: 100,
    monthlyBudgetCapUsd: 25,
    requireApprovalForPublishing: true,
    requireApprovalForStrategy: true,
    updatedAt: new Date().toISOString(),
  };
}

function createEmptyStore(): CiBackendStoreDoc {
  return {
    version: 5,
    projects: [],
    projectTasks: [],
    strategies: [],
    memories: [],
    aiTasks: [],
    recommendations: [],
    settingsByOwner: {},
    auditLogs: [],
    marketReports: [],
    referenceChannels: [],
    topics: [],
    referenceVideos: [],
    contentItems: [],
    socialAccounts: [],
    socialTokenVault: {},
    publishJobs: [],
    performanceSnapshots: [],
    performanceReports: [],
    videoFolders: [],
  };
}

let cachedStore: CiBackendStoreDoc | null = null;

function loadStore(): CiBackendStoreDoc {
  if (cachedStore) return cachedStore;
  try {
    if (fs.existsSync(STORE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
      cachedStore = {
        version: 5,
        projects: Array.isArray(parsed?.projects) ? parsed.projects : [],
        projectTasks: Array.isArray(parsed?.projectTasks) ? parsed.projectTasks : [],
        strategies: Array.isArray(parsed?.strategies) ? parsed.strategies : [],
        memories: Array.isArray(parsed?.memories) ? parsed.memories : [],
        aiTasks: Array.isArray(parsed?.aiTasks) ? parsed.aiTasks : [],
        recommendations: Array.isArray(parsed?.recommendations) ? parsed.recommendations : [],
        settingsByOwner:
          parsed?.settingsByOwner && typeof parsed.settingsByOwner === 'object'
            ? parsed.settingsByOwner
            : {},
        auditLogs: Array.isArray(parsed?.auditLogs) ? parsed.auditLogs : [],
        marketReports: Array.isArray(parsed?.marketReports) ? parsed.marketReports : [],
        referenceChannels: Array.isArray(parsed?.referenceChannels) ? parsed.referenceChannels : [],
        topics: Array.isArray(parsed?.topics) ? parsed.topics : [],
        referenceVideos: Array.isArray(parsed?.referenceVideos) ? parsed.referenceVideos : [],
        contentItems: Array.isArray(parsed?.contentItems) ? parsed.contentItems : [],
        socialAccounts: Array.isArray(parsed?.socialAccounts) ? parsed.socialAccounts : [],
        socialTokenVault:
          parsed?.socialTokenVault && typeof parsed.socialTokenVault === 'object'
            ? parsed.socialTokenVault
            : {},
        publishJobs: Array.isArray(parsed?.publishJobs) ? parsed.publishJobs : [],
        performanceSnapshots: Array.isArray(parsed?.performanceSnapshots)
          ? parsed.performanceSnapshots
          : [],
        performanceReports: Array.isArray(parsed?.performanceReports)
          ? parsed.performanceReports
          : [],
        videoFolders: Array.isArray(parsed?.videoFolders) ? parsed.videoFolders : [],
      };
      return cachedStore;
    }
  } catch (err) {
    console.error('[ChannelIntelligence Store] Failed to read store file, initializing clean store:', err);
  }
  cachedStore = createEmptyStore();
  return cachedStore;
}

function saveStore(store: CiBackendStoreDoc): void {
  cachedStore = store;
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    const tmpPath = `${STORE_FILE}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(store, null, 2), 'utf8');
    fs.renameSync(tmpPath, STORE_FILE);
  } catch (err) {
    console.error('[ChannelIntelligence Store] Failed to persist store:', err);
  }
}

export function generateCiId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

export function appendCiAuditLog(params: {
  ownerId: string;
  action: string;
  targetType: string;
  targetId: string;
  summary: string;
}): CiAuditLog {
  const store = loadStore();
  const entry: CiAuditLog = {
    id: generateCiId('audit'),
    ownerId: params.ownerId,
    action: params.action,
    targetType: params.targetType,
    targetId: params.targetId,
    summary: params.summary,
    createdAt: new Date().toISOString(),
  };
  store.auditLogs.unshift(entry);
  if (store.auditLogs.length > 500) {
    store.auditLogs = store.auditLogs.slice(0, 500);
  }
  saveStore(store);
  return entry;
}

export function listCiAuditLogs(ownerId: string, limit = 50): CiAuditLog[] {
  const store = loadStore();
  return store.auditLogs
    .filter((l) => l.ownerId === ownerId)
    .slice(0, Math.max(1, Math.min(200, limit)));
}

// ---- Settings ----
export function getCiSettings(ownerId: string): CiSystemSettings {
  const store = loadStore();
  if (!store.settingsByOwner[ownerId]) {
    store.settingsByOwner[ownerId] = createDefaultSettings(ownerId);
    saveStore(store);
  }
  return store.settingsByOwner[ownerId];
}

export function updateCiSettings(
  ownerId: string,
  patch: Partial<CiSystemSettings>
): CiSystemSettings {
  const store = loadStore();
  const current = store.settingsByOwner[ownerId] || createDefaultSettings(ownerId);
  const next: CiSystemSettings = {
    ...current,
    modelRouting: {
      ...current.modelRouting,
      ...(patch.modelRouting || {}),
    },
    scheduledTasks: Array.isArray(patch.scheduledTasks)
      ? patch.scheduledTasks
      : current.scheduledTasks,
    dailyAiTaskLimit:
      typeof patch.dailyAiTaskLimit === 'number'
        ? Math.max(1, Math.min(10000, Math.round(patch.dailyAiTaskLimit)))
        : current.dailyAiTaskLimit,
    monthlyBudgetCapUsd:
      typeof patch.monthlyBudgetCapUsd === 'number'
        ? Math.max(0, Math.min(1000000, patch.monthlyBudgetCapUsd))
        : current.monthlyBudgetCapUsd,
    requireApprovalForPublishing:
      typeof patch.requireApprovalForPublishing === 'boolean'
        ? patch.requireApprovalForPublishing
        : current.requireApprovalForPublishing,
    requireApprovalForStrategy:
      typeof patch.requireApprovalForStrategy === 'boolean'
        ? patch.requireApprovalForStrategy
        : current.requireApprovalForStrategy,
    ownerId,
    updatedAt: new Date().toISOString(),
  };
  store.settingsByOwner[ownerId] = next;
  saveStore(store);
  appendCiAuditLog({
    ownerId,
    action: 'SETTINGS_UPDATED',
    targetType: 'settings',
    targetId: 'default',
    summary: `Cập nhật cấu hình Trung tâm chỉ huy sáng tạo AI (model Chủ tịch: ${next.modelRouting.chairmanModel}, hạn mức ngày: ${next.dailyAiTaskLimit}).`,
  });
  return next;
}

// ---- Projects ----
export function listCiProjects(params: {
  ownerId: string;
  status?: string;
  platform?: string;
  q?: string;
  page?: number;
  pageSize?: number;
}) {
  const store = loadStore();
  let items = store.projects.filter(
    (p) => p.ownerId === params.ownerId && !p.deletedAt
  );
  if (params.status && params.status !== 'all') {
    items = items.filter((p) => p.status === params.status);
  }
  if (params.platform && params.platform !== 'all') {
    items = items.filter((p) => p.platforms.includes(params.platform as CiPlatformId));
  }
  if (params.q?.trim()) {
    const q = params.q.trim().toLowerCase();
    items = items.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.niche.toLowerCase().includes(q) ||
        p.description.toLowerCase().includes(q) ||
        p.targetMarket.toLowerCase().includes(q)
    );
  }
  items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const total = items.length;
  const pageSize = Math.max(1, Math.min(50, params.pageSize || 12));
  const page = Math.max(1, params.page || 1);
  const start = (page - 1) * pageSize;
  return {
    items: items.slice(start, start + pageSize),
    pagination: {
      page,
      pageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    },
  };
}

export function getCiProjectById(ownerId: string, projectId: string): CiProject | null {
  const store = loadStore();
  return (
    store.projects.find(
      (p) => p.id === projectId && p.ownerId === ownerId && !p.deletedAt
    ) || null
  );
}

export function createCiProject(params: {
  ownerId: string;
  id?: string;
  name: string;
  description?: string;
  niche?: string;
  status?: CiProjectStatus;
  targetMarket?: string;
  primaryLanguage?: string;
  platforms?: CiPlatformId[];
  monthlyBudgetUsd?: number;
  goals?: string;
}): CiProject {
  const store = loadStore();
  const now = new Date().toISOString();
  const validPlatforms = (params.platforms || ['youtube']).filter(
    (p): p is CiPlatformId => p === 'youtube' || p === 'tiktok' || p === 'facebook'
  );
  const project: CiProject = {
    id: params.id || generateCiId('proj'),
    ownerId: params.ownerId,
    name: params.name.trim().slice(0, 160),
    description: (params.description || '').trim().slice(0, 2000),
    niche: (params.niche || '').trim().slice(0, 200),
    status: params.status || 'planning',
    targetMarket: (params.targetMarket || 'Việt Nam').trim().slice(0, 100),
    primaryLanguage: (params.primaryLanguage || 'Tiếng Việt').trim().slice(0, 40),
    platforms: validPlatforms.length > 0 ? Array.from(new Set(validPlatforms)) : ['youtube'],
    monthlyBudgetUsd: Math.max(0, Number(params.monthlyBudgetUsd) || 0),
    goals: (params.goals || '').trim().slice(0, 1500),
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  };
  store.projects.unshift(project);

  // Seed initial project_memory record from user-provided goals/niche (real user input, never fake data)
  if (project.niche || project.goals) {
    store.memories.unshift({
      id: generateCiId('mem'),
      projectId: project.id,
      ownerId: params.ownerId,
      memoryType: 'project_memory',
      title: `Mục tiêu & định hướng khởi tạo: ${project.name}`,
      summary: [
        project.niche ? `Ngách: ${project.niche}.` : '',
        `Thị trường: ${project.targetMarket} (${project.primaryLanguage}).`,
        `Nền tảng: ${project.platforms.join(', ')}.`,
        project.goals ? `Mục tiêu: ${project.goals}` : '',
      ]
        .filter(Boolean)
        .join(' '),
      source: 'user_project_setup',
      dataSourceType: 'user_input',
      confidence: 100,
      version: 1,
      verifiedStatus: 'verified',
      createdAt: now,
      updatedAt: now,
    });
  }

  saveStore(store);
  appendCiAuditLog({
    ownerId: params.ownerId,
    action: 'PROJECT_CREATED',
    targetType: 'project',
    targetId: project.id,
    summary: `Tạo dự án kênh "${project.name}" (${project.platforms.join(', ')}).`,
  });
  return project;
}

export function updateCiProject(
  ownerId: string,
  projectId: string,
  patch: Partial<CiProject>
): CiProject | null {
  const store = loadStore();
  const idx = store.projects.findIndex(
    (p) => p.id === projectId && p.ownerId === ownerId && !p.deletedAt
  );
  if (idx === -1) return null;
  const cur = store.projects[idx];
  const nextPlatforms = Array.isArray(patch.platforms)
    ? Array.from(
        new Set(
          patch.platforms.filter(
            (p): p is CiPlatformId => p === 'youtube' || p === 'tiktok' || p === 'facebook'
          )
        )
      )
    : cur.platforms;

  const updated: CiProject = {
    ...cur,
    name: typeof patch.name === 'string' && patch.name.trim() ? patch.name.trim().slice(0, 160) : cur.name,
    description: typeof patch.description === 'string' ? patch.description.trim().slice(0, 2000) : cur.description,
    niche: typeof patch.niche === 'string' ? patch.niche.trim().slice(0, 200) : cur.niche,
    status: patch.status || cur.status,
    targetMarket:
      typeof patch.targetMarket === 'string' && patch.targetMarket.trim()
        ? patch.targetMarket.trim().slice(0, 100)
        : cur.targetMarket,
    primaryLanguage:
      typeof patch.primaryLanguage === 'string' && patch.primaryLanguage.trim()
        ? patch.primaryLanguage.trim().slice(0, 40)
        : cur.primaryLanguage,
    platforms: nextPlatforms.length > 0 ? nextPlatforms : cur.platforms,
    monthlyBudgetUsd:
      typeof patch.monthlyBudgetUsd === 'number'
        ? Math.max(0, patch.monthlyBudgetUsd)
        : cur.monthlyBudgetUsd,
    goals: typeof patch.goals === 'string' ? patch.goals.trim().slice(0, 1500) : cur.goals,
    updatedAt: new Date().toISOString(),
  };
  store.projects[idx] = updated;
  saveStore(store);
  appendCiAuditLog({
    ownerId,
    action: 'PROJECT_UPDATED',
    targetType: 'project',
    targetId: updated.id,
    summary: `Cập nhật dự án "${updated.name}" (trạng thái: ${updated.status}).`,
  });
  return updated;
}

export function softDeleteCiProject(ownerId: string, projectId: string): boolean {
  const store = loadStore();
  const idx = store.projects.findIndex(
    (p) => p.id === projectId && p.ownerId === ownerId && !p.deletedAt
  );
  if (idx === -1) return false;
  const now = new Date().toISOString();
  store.projects[idx] = {
    ...store.projects[idx],
    status: 'archived',
    deletedAt: now,
    updatedAt: now,
  };
  saveStore(store);
  appendCiAuditLog({
    ownerId,
    action: 'PROJECT_ARCHIVED',
    targetType: 'project',
    targetId: projectId,
    summary: `Xóa mềm (lưu trữ) dự án "${store.projects[idx].name}".`,
  });
  return true;
}

// ---- 4-Layer AI Memory ----
export function listCiMemories(
  ownerId: string,
  projectId: string,
  memoryType?: CiMemoryType
): CiMemoryRecord[] {
  const store = loadStore();
  return store.memories
    .filter(
      (m) =>
        m.ownerId === ownerId &&
        m.projectId === projectId &&
        (!memoryType || m.memoryType === memoryType)
    )
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function addCiMemory(params: {
  ownerId: string;
  projectId: string;
  memoryType: CiMemoryType;
  title: string;
  summary: string;
  source: string;
  dataSourceType: CiMemoryRecord['dataSourceType'];
  confidence: number;
  verifiedStatus?: CiVerificationStatus;
}): CiMemoryRecord {
  const store = loadStore();
  const now = new Date().toISOString();
  const record: CiMemoryRecord = {
    id: generateCiId('mem'),
    projectId: params.projectId,
    ownerId: params.ownerId,
    memoryType: params.memoryType,
    title: params.title.trim().slice(0, 200),
    summary: params.summary.trim().slice(0, 3000),
    source: params.source.trim().slice(0, 200),
    dataSourceType: params.dataSourceType,
    confidence: Math.max(0, Math.min(100, Math.round(params.confidence))),
    version: 1,
    verifiedStatus: params.verifiedStatus || 'unverified',
    createdAt: now,
    updatedAt: now,
  };
  store.memories.unshift(record);
  saveStore(store);
  return record;
}

export function updateCiMemoryStatus(
  ownerId: string,
  projectId: string,
  memoryId: string,
  verifiedStatus: CiVerificationStatus
): CiMemoryRecord | null {
  const store = loadStore();
  const idx = store.memories.findIndex(
    (m) => m.id === memoryId && m.projectId === projectId && m.ownerId === ownerId
  );
  if (idx === -1) return null;
  store.memories[idx] = {
    ...store.memories[idx],
    verifiedStatus,
    updatedAt: new Date().toISOString(),
  };
  saveStore(store);
  appendCiAuditLog({
    ownerId,
    action: 'MEMORY_STATUS_UPDATED',
    targetType: 'ai_memory',
    targetId: memoryId,
    summary: `Cập nhật trạng thái trí nhớ "${store.memories[idx].title}" → ${verifiedStatus}.`,
  });
  return store.memories[idx];
}

// ---- Project Tasks ----
export function listCiProjectTasks(ownerId: string, projectId: string): CiProjectTask[] {
  const store = loadStore();
  return store.projectTasks
    .filter((t) => t.ownerId === ownerId && t.projectId === projectId)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function createCiProjectTask(params: {
  ownerId: string;
  projectId: string;
  title: string;
  description?: string;
  priority?: 'low' | 'medium' | 'high';
  dueDate?: string;
}): CiProjectTask {
  const store = loadStore();
  const now = new Date().toISOString();
  const task: CiProjectTask = {
    id: generateCiId('ptask'),
    projectId: params.projectId,
    ownerId: params.ownerId,
    title: params.title.trim().slice(0, 200),
    description: (params.description || '').trim().slice(0, 1500),
    status: 'todo',
    priority: params.priority || 'medium',
    dueDate: params.dueDate || '',
    createdAt: now,
    updatedAt: now,
  };
  store.projectTasks.unshift(task);
  saveStore(store);
  return task;
}

export function updateCiProjectTask(
  ownerId: string,
  projectId: string,
  taskId: string,
  patch: Partial<CiProjectTask>
): CiProjectTask | null {
  const store = loadStore();
  const idx = store.projectTasks.findIndex(
    (t) => t.id === taskId && t.projectId === projectId && t.ownerId === ownerId
  );
  if (idx === -1) return null;
  store.projectTasks[idx] = {
    ...store.projectTasks[idx],
    title: typeof patch.title === 'string' ? patch.title.trim().slice(0, 200) : store.projectTasks[idx].title,
    description:
      typeof patch.description === 'string'
        ? patch.description.trim().slice(0, 1500)
        : store.projectTasks[idx].description,
    status: patch.status || store.projectTasks[idx].status,
    priority: patch.priority || store.projectTasks[idx].priority,
    dueDate: typeof patch.dueDate === 'string' ? patch.dueDate : store.projectTasks[idx].dueDate,
    updatedAt: new Date().toISOString(),
  };
  saveStore(store);
  return store.projectTasks[idx];
}

// ---- Versioned Channel Strategies ----
export function listCiStrategies(ownerId: string, projectId: string): CiChannelStrategy[] {
  const store = loadStore();
  return store.strategies
    .filter((s) => s.ownerId === ownerId && s.projectId === projectId)
    .sort((a, b) => b.version - a.version);
}

export function saveCiStrategyDraft(
  strategy: Omit<CiChannelStrategy, 'id' | 'version' | 'createdAt' | 'updatedAt' | 'approvalStatus' | 'approvedAt' | 'approvedBy'>
): CiChannelStrategy {
  const store = loadStore();
  const existing = store.strategies.filter(
    (s) => s.ownerId === strategy.ownerId && s.projectId === strategy.projectId
  );
  const nextVersion = existing.reduce((max, s) => Math.max(max, s.version), 0) + 1;
  const now = new Date().toISOString();
  const created: CiChannelStrategy = {
    ...strategy,
    id: generateCiId('strat'),
    version: nextVersion,
    approvalStatus: 'pending_approval',
    approvedAt: null,
    approvedBy: null,
    createdAt: now,
    updatedAt: now,
  };
  store.strategies.unshift(created);
  saveStore(store);
  appendCiAuditLog({
    ownerId: strategy.ownerId,
    action: 'STRATEGY_DRAFT_CREATED',
    targetType: 'strategy',
    targetId: created.id,
    summary: `Tạo bản nháp chiến lược v${nextVersion} "${created.title}" (đang chờ duyệt).`,
  });
  return created;
}

export function approveCiStrategy(
  ownerId: string,
  strategyId: string,
  decision: 'approved' | 'rejected'
): CiChannelStrategy | null {
  const store = loadStore();
  const idx = store.strategies.findIndex(
    (s) => s.id === strategyId && s.ownerId === ownerId
  );
  if (idx === -1) return null;
  const current = store.strategies[idx];
  if (current.approvalStatus === 'approved') {
    // Terminal protection: approved strategies cannot be silently modified
    return current;
  }
  const now = new Date().toISOString();
  const updated: CiChannelStrategy = {
    ...current,
    approvalStatus: decision,
    approvedAt: decision === 'approved' ? now : null,
    approvedBy: decision === 'approved' ? ownerId : null,
    updatedAt: now,
  };
  store.strategies[idx] = updated;

  // Record decision_memory automatically when approved
  if (decision === 'approved') {
    store.memories.unshift({
      id: generateCiId('mem'),
      projectId: updated.projectId,
      ownerId,
      memoryType: 'decision_memory',
      title: `Chiến lược v${updated.version} đã phê duyệt: ${updated.title}`,
      summary: `Định vị: ${updated.positioning}. Trụ cột: ${updated.contentPillars.join(', ')}. Lịch đăng: ${updated.postingSchedule}.`,
      source: `strategy_approval:${updated.id}`,
      dataSourceType: 'user_input',
      confidence: 100,
      version: updated.version,
      verifiedStatus: 'verified',
      createdAt: now,
      updatedAt: now,
    });
  }

  saveStore(store);
  appendCiAuditLog({
    ownerId,
    action: decision === 'approved' ? 'STRATEGY_APPROVED' : 'STRATEGY_REJECTED',
    targetType: 'strategy',
    targetId: updated.id,
    summary: `${decision === 'approved' ? 'Phê duyệt' : 'Từ chối'} chiến lược v${updated.version} "${updated.title}".`,
  });
  return updated;
}

// ---- AI Tasks ----
export function listCiAiTasks(ownerId: string, projectId?: string, limit = 50): CiAiTask[] {
  const store = loadStore();
  return store.aiTasks
    .filter((t) => t.ownerId === ownerId && (!projectId || t.projectId === projectId))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, Math.max(1, Math.min(200, limit)));
}

export function getCiAiTaskById(ownerId: string, taskId: string): CiAiTask | null {
  const store = loadStore();
  return store.aiTasks.find((t) => t.id === taskId && t.ownerId === ownerId) || null;
}

export function upsertCiAiTask(task: CiAiTask): CiAiTask {
  const store = loadStore();
  const idx = store.aiTasks.findIndex((t) => t.id === task.id);
  if (idx === -1) {
    store.aiTasks.unshift(task);
    if (store.aiTasks.length > 300) {
      store.aiTasks = store.aiTasks.slice(0, 300);
    }
  } else {
    store.aiTasks[idx] = task;
  }
  saveStore(store);
  return task;
}

// ---- Recommendations ----
export function listCiRecommendations(
  ownerId: string,
  projectId?: string,
  status?: CiApprovalStatus
): CiRecommendation[] {
  const store = loadStore();
  return store.recommendations
    .filter(
      (r) =>
        r.ownerId === ownerId &&
        (!projectId || r.projectId === projectId) &&
        (!status || r.approvalStatus === status)
    )
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function createCiRecommendation(
  rec: Omit<CiRecommendation, 'id' | 'createdAt' | 'updatedAt' | 'approvalStatus' | 'approvedAt'>
): CiRecommendation {
  const store = loadStore();
  const now = new Date().toISOString();
  const created: CiRecommendation = {
    ...rec,
    id: generateCiId('rec'),
    approvalStatus: 'pending_approval',
    approvedAt: null,
    createdAt: now,
    updatedAt: now,
  };
  store.recommendations.unshift(created);
  saveStore(store);
  return created;
}

export function decideCiRecommendation(
  ownerId: string,
  recId: string,
  decision: 'approved' | 'rejected'
): CiRecommendation | null {
  const store = loadStore();
  const idx = store.recommendations.findIndex(
    (r) => r.id === recId && r.ownerId === ownerId
  );
  if (idx === -1) return null;
  const now = new Date().toISOString();
  const updated: CiRecommendation = {
    ...store.recommendations[idx],
    approvalStatus: decision,
    approvedAt: decision === 'approved' ? now : null,
    updatedAt: now,
  };
  store.recommendations[idx] = updated;

  if (decision === 'approved' && updated.projectId) {
    store.memories.unshift({
      id: generateCiId('mem'),
      projectId: updated.projectId,
      ownerId,
      memoryType: 'decision_memory',
      title: `Đề xuất AI đã duyệt: ${updated.title}`,
      summary: `${updated.reason} | Thử nghiệm: ${updated.experimentMethod} | Đo lường: ${updated.measurementMetric}`,
      source: `recommendation:${updated.id}`,
      dataSourceType: 'user_input',
      confidence: 100,
      version: 1,
      verifiedStatus: 'verified',
      createdAt: now,
      updatedAt: now,
    });
  }

  saveStore(store);
  appendCiAuditLog({
    ownerId,
    action: decision === 'approved' ? 'RECOMMENDATION_APPROVED' : 'RECOMMENDATION_REJECTED',
    targetType: 'recommendation',
    targetId: updated.id,
    summary: `${decision === 'approved' ? 'Phê duyệt' : 'Từ chối'} đề xuất AI "${updated.title}".`,
  });
  return updated;
}

// ---- Dashboard Overview (Real DB Counts Only — Zero Fake Numbers) ----
export function getCiDashboardOverview(ownerId: string, studioLibraryVideoCount = 0): CiDashboardOverview {
  const store = loadStore();
  const activeProjects = store.projects.filter(
    (p) => p.ownerId === ownerId && !p.deletedAt
  );
  const ownerTasks = store.aiTasks.filter((t) => t.ownerId === ownerId);
  const pendingRecs = store.recommendations.filter(
    (r) => r.ownerId === ownerId && r.approvalStatus === 'pending_approval'
  );
  const pendingStrategies = store.strategies.filter(
    (s) => s.ownerId === ownerId && s.approvalStatus === 'pending_approval'
  );
  const runningTasks = ownerTasks.filter((t) => t.status === 'RUNNING' || t.status === 'PENDING');
  const ownerContent = store.contentItems.filter(
    (c) => c.ownerId === ownerId && c.workflowStatus !== 'archived'
  );
  const ownerAccounts = store.socialAccounts.filter((a) => a.ownerId === ownerId);
  const ownerJobs = store.publishJobs.filter((j) => j.ownerId === ownerId);

  const connectedChannels = ownerAccounts.filter(
    (a) => a.status === 'connected' || a.status === 'expiring_soon'
  ).length;
  const pendingApprovalVideos =
    ownerContent.filter(
      (c) => c.approvalStatus === 'pending_approval' || c.workflowStatus === 'ready_for_review'
    ).length +
    ownerJobs.filter((j) => j.status === 'awaiting_confirmation').length;
  const publishedVideos = Math.max(
    ownerContent.filter((c) => c.workflowStatus === 'published').length,
    ownerJobs.filter((j) => j.status === 'published').length
  );
  const connectionAlerts =
    ownerAccounts.filter(
      (a) =>
        a.status === 'expiring_soon' ||
        a.status === 'expired' ||
        a.status === 'revoked' ||
        a.status === 'error'
    ).length + ownerJobs.filter((j) => j.status === 'failed').length;
  const libraryVideos = Math.max(ownerContent.length, studioLibraryVideoCount);

  const recentActivities = ownerTasks.slice(0, 8).map((t) => ({
    id: t.id,
    message: t.summary ? `[${t.agent}] ${t.summary.slice(0, 140)}` : `[${t.agent}] ${t.promptSummary.slice(0, 120)}`,
    status: t.status,
    timestamp: t.updatedAt,
    agent: t.agent,
  }));

  return {
    systemStatus: connectionAlerts > 0 ? 'degraded' : 'online',
    counts: {
      projects: activeProjects.length,
      connectedChannels,
      libraryVideos,
      publishedVideos,
      pendingApprovalVideos,
      pendingStrategyRecommendations: pendingRecs.length + pendingStrategies.length,
      connectionAlerts,
      activeAiTasks: runningTasks.length,
    },
    recentActivities,
    recentProjects: activeProjects
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, 5),
  };
}

// ---- Cloud Hydration Helper (Sync Firestore -> Backend Store without overwriting newer local changes) ----
export function hydrateProjectsFromCloud(ownerId: string, cloudProjects: CiProject[]): number {
  const store = loadStore();
  let merged = 0;
  for (const cp of cloudProjects) {
    if (!cp?.id || cp.ownerId !== ownerId) continue;
    const idx = store.projects.findIndex((p) => p.id === cp.id && p.ownerId === ownerId);
    if (idx === -1) {
      store.projects.push(cp);
      merged += 1;
    } else if (cp.updatedAt > store.projects[idx].updatedAt) {
      store.projects[idx] = cp;
      merged += 1;
    }
  }
  if (merged > 0) saveStore(store);
  return merged;
}

// ---- Scheduler Tick (Durable Hybrid Operation) ----
export function runScheduledTasksTick(ownerId: string): {
  checkedCount: number;
  triggeredTasks: string[];
  checkedAt: string;
} {
  const store = loadStore();
  const settings = store.settingsByOwner[ownerId] || createDefaultSettings(ownerId);
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const triggeredTasks: string[] = [];

  // Evaluate real social account token expiration state
  let expiringCount = 0;
  let expiredCount = 0;
  const expiringThresholdMs = 48 * 60 * 60 * 1000;
  store.socialAccounts = store.socialAccounts.map((acc) => {
    if (acc.ownerId !== ownerId || acc.status === 'revoked') return acc;
    if (acc.tokenExpiresAt) {
      const expMs = Date.parse(acc.tokenExpiresAt);
      if (Number.isFinite(expMs)) {
        if (expMs <= now) {
          expiredCount += 1;
          return {
            ...acc,
            status: 'expired',
            lastCheckedAt: nowIso,
            lastError: acc.lastError || 'Token OAuth đã hết hạn. Vui lòng làm mới hoặc kết nối lại.',
            updatedAt: nowIso,
          };
        }
        if (expMs - now <= expiringThresholdMs) {
          expiringCount += 1;
          return {
            ...acc,
            status: 'expiring_soon',
            lastCheckedAt: nowIso,
            updatedAt: nowIso,
          };
        }
      }
    }
    return acc;
  });

  const failedJobCount = store.publishJobs.filter(
    (j) => j.ownerId === ownerId && j.status === 'failed'
  ).length;
  const scheduledJobCount = store.publishJobs.filter(
    (j) => j.ownerId === ownerId && j.status === 'scheduled'
  ).length;
  const ownerSnapshotCount = store.performanceSnapshots.filter(
    (s) => s.ownerId === ownerId
  ).length;
  const latestPerfReport = store.performanceReports
    .filter((r) => r.ownerId === ownerId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];

  settings.scheduledTasks = settings.scheduledTasks.map((sched) => {
    if (!sched.enabled) return sched;
    const lastMs = sched.lastRunAt ? Date.parse(sched.lastRunAt) : 0;
    const dueMs = sched.intervalMinutes * 60 * 1000;
    if (!lastMs || now - lastMs >= dueMs) {
      triggeredTasks.push(sched.taskType);
      let message = 'Đã kiểm tra đúng lịch (không có dữ liệu mới cần gọi API dư thừa).';
      if (sched.taskType === 'check_token_expiry' || sched.taskType === 'check_connection_errors') {
        message =
          expiredCount > 0 || expiringCount > 0
            ? `Phát hiện ${expiredCount} tài khoản hết hạn, ${expiringCount} tài khoản sắp hết hạn.`
            : 'Tất cả tài khoản MXH đã kết nối đều ổn định.';
      } else if (sched.taskType === 'check_processing_posts') {
        message = `Đang theo dõi ${scheduledJobCount} bài đã lên lịch, ${failedJobCount} bài lỗi cần xử lý.`;
      } else if (sched.taskType === 'sync_own_channel_metrics') {
        message = `Đang lưu trữ ${ownerSnapshotCount} bản ghi hiệu suất thực tế. Dùng nút Đồng bộ API trong CI-10 để kéo số liệu mới nhất.`;
      } else if (sched.taskType === 'weekly_performance_report') {
        message = latestPerfReport
          ? `Báo cáo học hỏi gần nhất tạo ngày ${latestPerfReport.createdAt.slice(0, 10)} (${ownerSnapshotCount} bản ghi hiệu suất).`
          : `Chưa có báo cáo hiệu suất AI định kỳ (${ownerSnapshotCount} bản ghi hiệu suất hiện có).`;
      }
      return {
        ...sched,
        lastRunAt: nowIso,
        lastStatus: expiredCount > 0 || failedJobCount > 0 ? 'error' : 'ok',
        lastMessage: message,
      };
    }
    return sched;
  });

  store.settingsByOwner[ownerId] = {
    ...settings,
    updatedAt: nowIso,
  };
  saveStore(store);

  if (triggeredTasks.length > 0) {
    appendCiAuditLog({
      ownerId,
      action: 'SCHEDULER_TICK',
      targetType: 'scheduler',
      targetId: ownerId,
      summary: `Bộ lập lịch tự động đã chạy ${triggeredTasks.length} tác vụ đến hạn: ${triggeredTasks.join(', ')}.`,
    });
  }

  return {
    checkedCount: settings.scheduledTasks.filter((s) => s.enabled).length,
    triggeredTasks,
    checkedAt: nowIso,
  };
}

// =========================================================================
// PHASE 2 STORAGE: Market Research, Reference Channels, Topics, Ref Videos
// =========================================================================

// ---- CI-02: Market Reports ----
export function listCiMarketReports(ownerId: string, projectId?: string): CiMarketReport[] {
  const store = loadStore();
  return store.marketReports
    .filter((r) => r.ownerId === ownerId && (!projectId || r.projectId === projectId))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function getCiMarketReportById(ownerId: string, reportId: string): CiMarketReport | null {
  const store = loadStore();
  return store.marketReports.find((r) => r.id === reportId && r.ownerId === ownerId) || null;
}

export function saveCiMarketReport(report: CiMarketReport): CiMarketReport {
  const store = loadStore();
  const idx = store.marketReports.findIndex(
    (r) => r.id === report.id && r.ownerId === report.ownerId
  );
  if (idx === -1) {
    store.marketReports.unshift(report);
  } else {
    store.marketReports[idx] = report;
  }
  saveStore(store);
  return report;
}

export function deleteCiMarketReport(ownerId: string, reportId: string): boolean {
  const store = loadStore();
  const prevLen = store.marketReports.length;
  store.marketReports = store.marketReports.filter(
    (r) => !(r.id === reportId && r.ownerId === ownerId)
  );
  if (store.marketReports.length === prevLen) return false;
  saveStore(store);
  return true;
}

// ---- CI-03 & CI-06: Reference Channels ----
export function listCiReferenceChannels(params: {
  ownerId: string;
  savedOnly?: boolean;
  platform?: string;
  projectId?: string;
  q?: string;
}): CiReferenceChannel[] {
  const store = loadStore();
  const q = (params.q || '').trim().toLowerCase();
  return store.referenceChannels
    .filter((ch) => {
      if (ch.ownerId !== params.ownerId) return false;
      if (params.savedOnly && !ch.savedToLibrary) return false;
      if (params.platform && params.platform !== 'all' && ch.platform !== params.platform) return false;
      if (params.projectId && ch.projectId !== params.projectId) return false;
      if (q) {
        const hay = `${ch.channelName} ${ch.handle} ${ch.channelUrl} ${ch.tags.join(' ')} ${ch.notes}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    })
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function getCiReferenceChannelById(
  ownerId: string,
  channelId: string
): CiReferenceChannel | null {
  const store = loadStore();
  return store.referenceChannels.find((c) => c.id === channelId && c.ownerId === ownerId) || null;
}

export function saveCiReferenceChannel(channel: CiReferenceChannel): CiReferenceChannel {
  const store = loadStore();
  const idx = store.referenceChannels.findIndex(
    (c) => c.id === channel.id && c.ownerId === channel.ownerId
  );
  if (idx === -1) {
    store.referenceChannels.unshift(channel);
  } else {
    store.referenceChannels[idx] = channel;
  }
  saveStore(store);
  return channel;
}

export function updateCiReferenceChannelMeta(
  ownerId: string,
  channelId: string,
  patch: Partial<Pick<CiReferenceChannel, 'savedToLibrary' | 'tags' | 'notes' | 'projectId'>>
): CiReferenceChannel | null {
  const store = loadStore();
  const idx = store.referenceChannels.findIndex(
    (c) => c.id === channelId && c.ownerId === ownerId
  );
  if (idx === -1) return null;
  const cur = store.referenceChannels[idx];
  const updated: CiReferenceChannel = {
    ...cur,
    savedToLibrary:
      typeof patch.savedToLibrary === 'boolean' ? patch.savedToLibrary : cur.savedToLibrary,
    tags: Array.isArray(patch.tags)
      ? patch.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 20)
      : cur.tags,
    notes: typeof patch.notes === 'string' ? patch.notes.slice(0, 2000) : cur.notes,
    projectId: patch.projectId !== undefined ? patch.projectId : cur.projectId,
    updatedAt: new Date().toISOString(),
  };
  store.referenceChannels[idx] = updated;
  saveStore(store);
  return updated;
}

export function deleteCiReferenceChannel(ownerId: string, channelId: string): boolean {
  const store = loadStore();
  const prevLen = store.referenceChannels.length;
  store.referenceChannels = store.referenceChannels.filter(
    (c) => !(c.id === channelId && c.ownerId === ownerId)
  );
  if (store.referenceChannels.length === prevLen) return false;
  saveStore(store);
  return true;
}

// ---- CI-04: Topic Opportunities ----
export function listCiTopics(params: {
  ownerId: string;
  status?: string;
  platform?: string;
  q?: string;
}): CiTopicOpportunity[] {
  const store = loadStore();
  const q = (params.q || '').trim().toLowerCase();
  return store.topics
    .filter((t) => {
      if (t.ownerId !== params.ownerId) return false;
      if (params.status && params.status !== 'all' && t.status !== params.status) return false;
      if (
        params.platform &&
        params.platform !== 'all' &&
        !t.platforms.includes(params.platform as CiPlatformId)
      ) {
        return false;
      }
      if (q) {
        const hay = `${t.title} ${t.niche} ${t.market} ${t.monetizationAngle}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    })
    .sort((a, b) => b.scoreBreakdown.opportunityScore - a.scoreBreakdown.opportunityScore);
}

export function getCiTopicById(ownerId: string, topicId: string): CiTopicOpportunity | null {
  const store = loadStore();
  return store.topics.find((t) => t.id === topicId && t.ownerId === ownerId) || null;
}

export function saveCiTopicsBatch(topics: CiTopicOpportunity[]): CiTopicOpportunity[] {
  const store = loadStore();
  for (const t of topics) {
    const idx = store.topics.findIndex((x) => x.id === t.id && x.ownerId === t.ownerId);
    if (idx === -1) store.topics.unshift(t);
    else store.topics[idx] = t;
  }
  saveStore(store);
  return topics;
}

export function updateCiTopicStatus(
  ownerId: string,
  topicId: string,
  patch: { status?: CiTopicStatus; convertedProjectId?: string | null }
): CiTopicOpportunity | null {
  const store = loadStore();
  const idx = store.topics.findIndex((t) => t.id === topicId && t.ownerId === ownerId);
  if (idx === -1) return null;
  const cur = store.topics[idx];
  const updated: CiTopicOpportunity = {
    ...cur,
    status: patch.status || cur.status,
    convertedProjectId:
      patch.convertedProjectId !== undefined ? patch.convertedProjectId : cur.convertedProjectId,
    updatedAt: new Date().toISOString(),
  };
  store.topics[idx] = updated;
  saveStore(store);
  return updated;
}

export function deleteCiTopic(ownerId: string, topicId: string): boolean {
  const store = loadStore();
  const prevLen = store.topics.length;
  store.topics = store.topics.filter((t) => !(t.id === topicId && t.ownerId === ownerId));
  if (store.topics.length === prevLen) return false;
  saveStore(store);
  return true;
}

// ---- CI-06: Reference Videos ----
export function listCiReferenceVideos(params: {
  ownerId: string;
  platform?: string;
  projectId?: string;
  q?: string;
}): CiReferenceVideo[] {
  const store = loadStore();
  const q = (params.q || '').trim().toLowerCase();
  return store.referenceVideos
    .filter((v) => {
      if (v.ownerId !== params.ownerId) return false;
      if (params.platform && params.platform !== 'all' && v.platform !== params.platform) return false;
      if (params.projectId && v.projectId !== params.projectId) return false;
      if (q) {
        const hay = `${v.title} ${v.channelName} ${v.tags.join(' ')} ${v.notes}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    })
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function getCiReferenceVideoById(
  ownerId: string,
  videoId: string
): CiReferenceVideo | null {
  const store = loadStore();
  return store.referenceVideos.find((v) => v.id === videoId && v.ownerId === ownerId) || null;
}

export function saveCiReferenceVideo(video: CiReferenceVideo): CiReferenceVideo {
  const store = loadStore();
  const idx = store.referenceVideos.findIndex(
    (v) => v.id === video.id && v.ownerId === video.ownerId
  );
  if (idx === -1) {
    store.referenceVideos.unshift(video);
  } else {
    store.referenceVideos[idx] = video;
  }
  saveStore(store);
  return video;
}

export function updateCiReferenceVideoMeta(
  ownerId: string,
  videoId: string,
  patch: Partial<Pick<CiReferenceVideo, 'tags' | 'notes' | 'projectId' | 'hookAnalysis'>>
): CiReferenceVideo | null {
  const store = loadStore();
  const idx = store.referenceVideos.findIndex((v) => v.id === videoId && v.ownerId === ownerId);
  if (idx === -1) return null;
  const cur = store.referenceVideos[idx];
  const updated: CiReferenceVideo = {
    ...cur,
    tags: Array.isArray(patch.tags)
      ? patch.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 20)
      : cur.tags,
    notes: typeof patch.notes === 'string' ? patch.notes.slice(0, 2000) : cur.notes,
    projectId: patch.projectId !== undefined ? patch.projectId : cur.projectId,
    hookAnalysis: patch.hookAnalysis !== undefined ? patch.hookAnalysis : cur.hookAnalysis,
    updatedAt: new Date().toISOString(),
  };
  store.referenceVideos[idx] = updated;
  saveStore(store);
  return updated;
}

export function deleteCiReferenceVideo(ownerId: string, videoId: string): boolean {
  const store = loadStore();
  const prevLen = store.referenceVideos.length;
  store.referenceVideos = store.referenceVideos.filter(
    (v) => !(v.id === videoId && v.ownerId === ownerId)
  );
  if (store.referenceVideos.length === prevLen) return false;
  saveStore(store);
  return true;
}

// =========================================================================
// PHASE 3: CI-07 Content Library Store CRUD & Pipeline Stats
// =========================================================================

export function listCiContentItems(params: {
  ownerId: string;
  projectId?: string;
  workflowStatus?: string;
  approvalStatus?: string;
  platform?: string;
  sourceModule?: string;
  q?: string;
}): CiContentItem[] {
  const store = loadStore();
  const q = (params.q || '').trim().toLowerCase();
  return store.contentItems
    .filter((item) => {
      if (item.ownerId !== params.ownerId) return false;
      if (params.projectId && params.projectId !== 'all') {
        if (params.projectId === 'unassigned') {
          if (item.projectId) return false;
        } else if (item.projectId !== params.projectId) {
          return false;
        }
      }
      if (
        params.workflowStatus &&
        params.workflowStatus !== 'all' &&
        item.workflowStatus !== params.workflowStatus
      ) {
        return false;
      }
      if (
        params.approvalStatus &&
        params.approvalStatus !== 'all' &&
        item.approvalStatus !== params.approvalStatus
      ) {
        return false;
      }
      if (
        params.platform &&
        params.platform !== 'all' &&
        !item.targetPlatforms.includes(params.platform as CiPlatformId)
      ) {
        return false;
      }
      if (
        params.sourceModule &&
        params.sourceModule !== 'all' &&
        item.sourceModule !== params.sourceModule
      ) {
        return false;
      }
      if (q) {
        const hay = `${item.title} ${item.contentPillar} ${item.workingIdea} ${item.scriptHook} ${item.localFileName} ${item.tags.join(' ')} ${item.notes}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    })
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function getCiContentPipelineStats(
  ownerId: string,
  projectId?: string
): CiContentPipelineStats {
  const store = loadStore();
  const items = store.contentItems.filter((c) => {
    if (c.ownerId !== ownerId || c.workflowStatus === 'archived') return false;
    if (projectId && projectId !== 'all' && c.projectId !== projectId) return false;
    return true;
  });
  return {
    total: items.length,
    idea: items.filter((c) => c.workflowStatus === 'idea' || c.workflowStatus === 'scripting').length,
    inProduction: items.filter((c) => c.workflowStatus === 'in_production').length,
    pendingApproval: items.filter(
      (c) => c.approvalStatus === 'pending_approval' || c.workflowStatus === 'ready_for_review'
    ).length,
    approved: items.filter(
      (c) => c.workflowStatus === 'approved' || c.workflowStatus === 'scheduled'
    ).length,
    published: items.filter((c) => c.workflowStatus === 'published').length,
  };
}

export function getCiContentItemById(ownerId: string, contentId: string): CiContentItem | null {
  const store = loadStore();
  return store.contentItems.find((c) => c.id === contentId && c.ownerId === ownerId) || null;
}

export function getCiContentItemByIdAnyOwner(contentId: string): CiContentItem | null {
  const store = loadStore();
  return store.contentItems.find((c) => c.id === contentId) || null;
}

export function saveCiContentItem(item: CiContentItem): CiContentItem {
  const store = loadStore();
  const idx = store.contentItems.findIndex(
    (c) => c.id === item.id && c.ownerId === item.ownerId
  );
  if (idx === -1) {
    store.contentItems.unshift(item);
  } else {
    store.contentItems[idx] = item;
  }
  saveStore(store);
  return item;
}

export function updateCiContentItemRecord(
  ownerId: string,
  contentId: string,
  patch: Partial<CiContentItem>
): CiContentItem | null {
  const store = loadStore();
  const idx = store.contentItems.findIndex((c) => c.id === contentId && c.ownerId === ownerId);
  if (idx === -1) return null;
  const cur = store.contentItems[idx];
  const updated: CiContentItem = {
    ...cur,
    projectId: patch.projectId !== undefined ? patch.projectId : cur.projectId,
    title:
      typeof patch.title === 'string' && patch.title.trim()
        ? patch.title.trim().slice(0, 300)
        : cur.title,
    workingIdea:
      typeof patch.workingIdea === 'string'
        ? patch.workingIdea.trim().slice(0, 2000)
        : cur.workingIdea,
    contentPillar:
      typeof patch.contentPillar === 'string'
        ? patch.contentPillar.trim().slice(0, 120)
        : cur.contentPillar,
    targetPlatforms: Array.isArray(patch.targetPlatforms)
      ? patch.targetPlatforms
      : cur.targetPlatforms,
    aspectRatio: patch.aspectRatio || cur.aspectRatio,
    durationSec: patch.durationSec !== undefined ? patch.durationSec : cur.durationSec,
    language:
      typeof patch.language === 'string' && patch.language.trim()
        ? patch.language.trim().slice(0, 60)
        : cur.language,
    mediaUrl: patch.mediaUrl !== undefined ? patch.mediaUrl : cur.mediaUrl,
    thumbnailUrl: patch.thumbnailUrl !== undefined ? patch.thumbnailUrl : cur.thumbnailUrl,
    localFileName: patch.localFileName !== undefined ? patch.localFileName : cur.localFileName,
    localDiskPath: patch.localDiskPath !== undefined ? patch.localDiskPath : cur.localDiskPath,
    scriptHook:
      typeof patch.scriptHook === 'string'
        ? patch.scriptHook.trim().slice(0, 600)
        : cur.scriptHook,
    scriptOutline:
      typeof patch.scriptOutline === 'string'
        ? patch.scriptOutline.trim().slice(0, 6000)
        : cur.scriptOutline,
    ctaText:
      typeof patch.ctaText === 'string' ? patch.ctaText.trim().slice(0, 400) : cur.ctaText,
    platformCopy: patch.platformCopy !== undefined ? patch.platformCopy : cur.platformCopy,
    qaReport: patch.qaReport !== undefined ? patch.qaReport : cur.qaReport,
    workflowStatus: patch.workflowStatus || cur.workflowStatus,
    approvalStatus: patch.approvalStatus || cur.approvalStatus,
    approvedAt: patch.approvedAt !== undefined ? patch.approvedAt : cur.approvedAt,
    rejectionReason:
      typeof patch.rejectionReason === 'string'
        ? patch.rejectionReason.trim().slice(0, 600)
        : cur.rejectionReason,
    tags: Array.isArray(patch.tags)
      ? patch.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 20)
      : cur.tags,
    notes:
      typeof patch.notes === 'string' ? patch.notes.trim().slice(0, 2000) : cur.notes,
    updatedAt: new Date().toISOString(),
  };
  store.contentItems[idx] = updated;
  saveStore(store);
  return updated;
}

export function deleteCiContentItem(ownerId: string, contentId: string): boolean {
  const store = loadStore();
  const existing = store.contentItems.find((c) => c.id === contentId && c.ownerId === ownerId);
  if (!existing) return false;
  if (existing.workflowStatus === 'published') {
    throw new Error('Không thể xóa nội dung đã xuất bản để bảo toàn lịch sử kênh.');
  }
  store.contentItems = store.contentItems.filter(
    (c) => !(c.id === contentId && c.ownerId === ownerId)
  );
  saveStore(store);
  return true;
}

// =========================================================================
// PHASE 4: CI-08 Social Accounts (Safe Metadata + Encrypted Token Vault)
// & CI-09 Publishing Center Jobs
// =========================================================================

export function listCiSocialAccounts(params: {
  ownerId: string;
  platform?: string;
  projectId?: string;
  status?: string;
}): CiSocialAccount[] {
  const store = loadStore();
  return store.socialAccounts
    .filter((acc) => {
      if (acc.ownerId !== params.ownerId) return false;
      if (params.platform && params.platform !== 'all' && acc.platform !== params.platform) {
        return false;
      }
      if (params.projectId && params.projectId !== 'all') {
        if (params.projectId === 'unassigned') {
          if (acc.projectId) return false;
        } else if (acc.projectId !== params.projectId) {
          return false;
        }
      }
      if (params.status && params.status !== 'all' && acc.status !== params.status) {
        return false;
      }
      return true;
    })
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function getCiSocialAccountById(
  ownerId: string,
  accountId: string
): CiSocialAccount | null {
  const store = loadStore();
  return store.socialAccounts.find((a) => a.id === accountId && a.ownerId === ownerId) || null;
}

export function findCiSocialAccountByExternalId(
  ownerId: string,
  platform: CiPlatformId,
  externalAccountId: string
): CiSocialAccount | null {
  const store = loadStore();
  return (
    store.socialAccounts.find(
      (a) =>
        a.ownerId === ownerId &&
        a.platform === platform &&
        a.externalAccountId === externalAccountId
    ) || null
  );
}

function reconcilePublishJobsWithSocialAccounts(store: CiBackendStoreDoc, ownerId: string): boolean {
  const ownerAccounts = store.socialAccounts.filter((a) => a.ownerId === ownerId);
  const byId = new Map<string, CiSocialAccount>();
  for (const acc of ownerAccounts) {
    byId.set(acc.id, acc);
  }

  let changed = false;
  const nowIso = new Date().toISOString();

  for (let i = 0; i < store.publishJobs.length; i += 1) {
    const job = store.publishJobs[i];
    if (job.ownerId !== ownerId) continue;
    const isMutableStatus =
      job.status === 'draft' ||
      job.status === 'awaiting_confirmation' ||
      job.status === 'scheduled' ||
      job.status === 'failed';
    if (!isMutableStatus) continue;

    const currentAcc = byId.get(job.socialAccountId);
    if (currentAcc) {
      if (job.socialAccountName !== currentAcc.displayName) {
        store.publishJobs[i] = {
          ...job,
          socialAccountName: currentAcc.displayName,
          updatedAt: nowIso,
        };
        changed = true;
      }
      continue;
    }

    // Account ID was deleted/reconnected — rebind to the active account on the same platform
    const samePlatform = ownerAccounts.filter(
      (a) =>
        a.platform === job.platform &&
        a.status !== 'revoked' &&
        a.status !== 'expired'
    );
    if (samePlatform.length === 0) continue;

    const replacement =
      (job.projectId ? samePlatform.find((a) => a.projectId === job.projectId) : null) ||
      samePlatform.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];

    if (replacement) {
      store.publishJobs[i] = {
        ...job,
        socialAccountId: replacement.id,
        socialAccountName: replacement.displayName,
        updatedAt: nowIso,
      };
      changed = true;
    }
  }

  return changed;
}

export function saveCiSocialAccount(account: CiSocialAccount): CiSocialAccount {
  const store = loadStore();
  const idx = store.socialAccounts.findIndex(
    (a) => a.id === account.id && a.ownerId === account.ownerId
  );
  if (idx === -1) {
    store.socialAccounts.unshift(account);
  } else {
    store.socialAccounts[idx] = account;
  }
  reconcilePublishJobsWithSocialAccounts(store, account.ownerId);
  saveStore(store);
  return account;
}

export function updateCiSocialAccountRecord(
  ownerId: string,
  accountId: string,
  patch: Partial<CiSocialAccount>
): CiSocialAccount | null {
  const store = loadStore();
  const idx = store.socialAccounts.findIndex((a) => a.id === accountId && a.ownerId === ownerId);
  if (idx === -1) return null;
  const cur = store.socialAccounts[idx];
  const updated: CiSocialAccount = {
    ...cur,
    projectId: patch.projectId !== undefined ? patch.projectId : cur.projectId,
    displayName:
      typeof patch.displayName === 'string' && patch.displayName.trim()
        ? patch.displayName.trim().slice(0, 200)
        : cur.displayName,
    handle: typeof patch.handle === 'string' ? patch.handle.trim().slice(0, 200) : cur.handle,
    avatarUrl: typeof patch.avatarUrl === 'string' ? patch.avatarUrl.slice(0, 500) : cur.avatarUrl,
    followerCount: patch.followerCount !== undefined ? patch.followerCount : cur.followerCount,
    scopes: Array.isArray(patch.scopes) ? patch.scopes.slice(0, 20) : cur.scopes,
    status: patch.status || cur.status,
    tokenExpiresAt: patch.tokenExpiresAt !== undefined ? patch.tokenExpiresAt : cur.tokenExpiresAt,
    hasRefreshToken:
      typeof patch.hasRefreshToken === 'boolean' ? patch.hasRefreshToken : cur.hasRefreshToken,
    lastCheckedAt: patch.lastCheckedAt !== undefined ? patch.lastCheckedAt : cur.lastCheckedAt,
    lastError: typeof patch.lastError === 'string' ? patch.lastError.slice(0, 500) : cur.lastError,
    updatedAt: new Date().toISOString(),
  };
  store.socialAccounts[idx] = updated;
  reconcilePublishJobsWithSocialAccounts(store, ownerId);
  saveStore(store);
  return updated;
}

export function deleteCiSocialAccount(ownerId: string, accountId: string): boolean {
  const store = loadStore();
  const existing = store.socialAccounts.find((a) => a.id === accountId && a.ownerId === ownerId);
  if (!existing) return false;
  store.socialAccounts = store.socialAccounts.filter(
    (a) => !(a.id === accountId && a.ownerId === ownerId)
  );
  delete store.socialTokenVault[accountId];
  saveStore(store);
  return true;
}

export function saveCiSocialTokenEncrypted(record: CiEncryptedSocialTokenRecord): void {
  const store = loadStore();
  store.socialTokenVault[record.accountId] = record;
  saveStore(store);
}

export function getCiSocialTokenEncrypted(
  ownerId: string,
  accountId: string
): CiEncryptedSocialTokenRecord | null {
  const store = loadStore();
  const rec = store.socialTokenVault[accountId];
  if (!rec || rec.ownerId !== ownerId) return null;
  return rec;
}

export function deleteCiSocialTokenEncrypted(ownerId: string, accountId: string): void {
  const store = loadStore();
  const rec = store.socialTokenVault[accountId];
  if (rec && rec.ownerId === ownerId) {
    delete store.socialTokenVault[accountId];
    saveStore(store);
  }
}

// ---- CI-09: Publishing Jobs ----

export function listCiPublishJobs(params: {
  ownerId: string;
  projectId?: string;
  platform?: string;
  status?: string;
  socialAccountId?: string;
  contentItemId?: string;
}): CiPublishJob[] {
  const store = loadStore();
  if (reconcilePublishJobsWithSocialAccounts(store, params.ownerId)) {
    saveStore(store);
  }
  return store.publishJobs
    .filter((job) => {
      if (job.ownerId !== params.ownerId) return false;
      if (params.projectId && params.projectId !== 'all' && job.projectId !== params.projectId) {
        return false;
      }
      if (params.platform && params.platform !== 'all' && job.platform !== params.platform) {
        return false;
      }
      if (params.status && params.status !== 'all' && job.status !== params.status) {
        return false;
      }
      if (params.socialAccountId && job.socialAccountId !== params.socialAccountId) {
        return false;
      }
      if (params.contentItemId && job.contentItemId !== params.contentItemId) {
        return false;
      }
      return true;
    })
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function getCiPublishingStats(ownerId: string, projectId?: string): CiPublishingStats {
  const store = loadStore();
  const jobs = store.publishJobs.filter((j) => {
    if (j.ownerId !== ownerId) return false;
    if (projectId && projectId !== 'all' && j.projectId !== projectId) return false;
    return true;
  });
  return {
    total: jobs.length,
    awaitingConfirmation: jobs.filter(
      (j) => j.status === 'awaiting_confirmation' || j.status === 'draft'
    ).length,
    scheduled: jobs.filter((j) => j.status === 'scheduled').length,
    publishing: jobs.filter((j) => j.status === 'publishing').length,
    published: jobs.filter((j) => j.status === 'published').length,
    failed: jobs.filter((j) => j.status === 'failed').length,
  };
}

export function getCiPublishJobById(ownerId: string, jobId: string): CiPublishJob | null {
  const store = loadStore();
  if (reconcilePublishJobsWithSocialAccounts(store, ownerId)) {
    saveStore(store);
  }
  return store.publishJobs.find((j) => j.id === jobId && j.ownerId === ownerId) || null;
}

export function saveCiPublishJob(job: CiPublishJob): CiPublishJob {
  const store = loadStore();
  const idx = store.publishJobs.findIndex((j) => j.id === job.id && j.ownerId === job.ownerId);
  if (idx === -1) {
    store.publishJobs.unshift(job);
  } else {
    store.publishJobs[idx] = job;
  }
  saveStore(store);
  return job;
}

export function deleteCiPublishJob(ownerId: string, jobId: string): boolean {
  const store = loadStore();
  const existing = store.publishJobs.find((j) => j.id === jobId && j.ownerId === ownerId);
  if (!existing) return false;
  if (existing.status === 'publishing') {
    throw new Error('Lệnh đăng này đang trong quá trình tải video lên. Vui lòng đợi hoàn tất trước khi xóa.');
  }
  store.publishJobs = store.publishJobs.filter((j) => !(j.id === jobId && j.ownerId === ownerId));
  saveStore(store);
  return true;
}

export function bulkDeleteCiPublishJobs(
  ownerId: string,
  options: { ids?: string[]; scope?: 'selected' | 'all' | 'finished' }
): { deletedIds: string[]; skippedPublishingCount: number } {
  const store = loadStore();
  const idSet = Array.isArray(options.ids) ? new Set(options.ids.filter(Boolean)) : null;
  const scope = options.scope || (idSet && idSet.size > 0 ? 'selected' : 'finished');

  const deletedIds: string[] = [];
  let skippedPublishingCount = 0;

  store.publishJobs = store.publishJobs.filter((job) => {
    if (job.ownerId !== ownerId) return true;
    const matches =
      scope === 'all'
        ? true
        : scope === 'finished'
        ? job.status === 'published' || job.status === 'failed' || job.status === 'cancelled'
        : Boolean(idSet?.has(job.id));
    if (!matches) return true;
    if (job.status === 'publishing') {
      skippedPublishingCount += 1;
      return true;
    }
    deletedIds.push(job.id);
    return false;
  });

  if (deletedIds.length > 0) {
    saveStore(store);
  }
  return { deletedIds, skippedPublishingCount };
}

export function listAllDueScheduledPublishJobs(
  nowMs = Date.now(),
  ownerId?: string
): CiPublishJob[] {
  const store = loadStore();
  return store.publishJobs
    .filter((job) => {
      if (ownerId && job.ownerId !== ownerId) return false;
      if (job.status !== 'scheduled' || !job.confirmedByUser) return false;
      if (!job.scheduledAt) return false;
      const dueMs = Date.parse(job.scheduledAt);
      if (!Number.isFinite(dueMs)) return false;
      return dueMs <= nowMs;
    })
    .sort((a, b) => Date.parse(a.scheduledAt || '') - Date.parse(b.scheduledAt || ''));
}

export function recoverStalePublishingJobs(staleThresholdMs = 15 * 60 * 1000): number {
  const store = loadStore();
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  let recovered = 0;
  store.publishJobs = store.publishJobs.map((job): CiPublishJob => {
    if (job.status !== 'publishing') return job;
    const updatedMs = Date.parse(job.updatedAt);
    if (Number.isFinite(updatedMs) && now - updatedMs < staleThresholdMs) {
      return job;
    }
    recovered += 1;
    const nextStatus: CiPublishJob['status'] =
      job.confirmedByUser && job.scheduledAt ? 'scheduled' : 'failed';
    return {
      ...job,
      status: nextStatus,
      lastError:
        nextStatus === 'failed'
          ? 'Tác vụ đăng tải bị gián đoạn quá lâu hoặc máy chủ khởi động lại.'
          : '',
      publishLogs: [
        {
          id: generateCiId('plog'),
          timestamp: nowIso,
          level: 'warn' as const,
          event: 'STALE_JOB_RECOVERED',
          message:
            nextStatus === 'scheduled'
              ? 'Phát hiện tác vụ đang gửi dở khi khởi động lại — tự động đưa lại vào hàng đợi hẹn giờ.'
              : 'Phát hiện tác vụ bị treo quá 15 phút — đã đánh dấu Thất bại để thử lại.',
        },
        ...job.publishLogs,
      ].slice(0, 40),
      updatedAt: nowIso,
    };
  });
  if (recovered > 0) saveStore(store);
  return recovered;
}

// =========================================================================
// PHASE 5 STORAGE: CI-10 Performance Snapshots & Insight Reports
// =========================================================================

export function listCiPerformanceSnapshots(params: {
  ownerId: string;
  projectId?: string;
  platform?: string;
  scope?: string;
}): CiPerformanceSnapshot[] {
  const store = loadStore();
  return store.performanceSnapshots
    .filter((s) => {
      if (s.ownerId !== params.ownerId) return false;
      if (params.projectId && params.projectId !== 'all' && s.projectId !== params.projectId) {
        return false;
      }
      if (params.platform && params.platform !== 'all' && s.platform !== params.platform) {
        return false;
      }
      if (params.scope && params.scope !== 'all' && s.scope !== params.scope) {
        return false;
      }
      return true;
    })
    .sort((a, b) => {
      const dateCmp = b.snapshotDate.localeCompare(a.snapshotDate);
      return dateCmp !== 0 ? dateCmp : b.updatedAt.localeCompare(a.updatedAt);
    });
}

export function getCiPerformanceSnapshotById(
  ownerId: string,
  snapshotId: string
): CiPerformanceSnapshot | null {
  const store = loadStore();
  return (
    store.performanceSnapshots.find((s) => s.id === snapshotId && s.ownerId === ownerId) || null
  );
}

export function saveCiPerformanceSnapshot(
  snapshot: CiPerformanceSnapshot
): CiPerformanceSnapshot {
  const store = loadStore();
  const idx = store.performanceSnapshots.findIndex(
    (s) => s.id === snapshot.id && s.ownerId === snapshot.ownerId
  );
  if (idx === -1) {
    store.performanceSnapshots.unshift(snapshot);
    if (store.performanceSnapshots.length > 5000) {
      store.performanceSnapshots = store.performanceSnapshots.slice(0, 5000);
    }
  } else {
    store.performanceSnapshots[idx] = snapshot;
  }
  saveStore(store);
  return snapshot;
}

export function findCiPerformanceSnapshotForDailySync(params: {
  ownerId: string;
  platform: CiPlatformId;
  scope: 'channel' | 'video';
  externalId: string;
  snapshotDate: string;
}): CiPerformanceSnapshot | null {
  const store = loadStore();
  return (
    store.performanceSnapshots.find(
      (s) =>
        s.ownerId === params.ownerId &&
        s.platform === params.platform &&
        s.scope === params.scope &&
        s.externalId === params.externalId &&
        s.snapshotDate === params.snapshotDate &&
        s.dataSource === 'official_api'
    ) || null
  );
}

export function deleteCiPerformanceSnapshot(ownerId: string, snapshotId: string): boolean {
  const store = loadStore();
  const prevLen = store.performanceSnapshots.length;
  store.performanceSnapshots = store.performanceSnapshots.filter(
    (s) => !(s.id === snapshotId && s.ownerId === ownerId)
  );
  if (store.performanceSnapshots.length === prevLen) return false;
  saveStore(store);
  return true;
}

export function listCiPerformanceReports(params: {
  ownerId: string;
  projectId?: string;
  limit?: number;
}): CiPerformanceInsightReport[] {
  const store = loadStore();
  const max = Math.max(1, Math.min(50, params.limit || 20));
  return store.performanceReports
    .filter((r) => {
      if (r.ownerId !== params.ownerId) return false;
      if (params.projectId && params.projectId !== 'all' && r.projectId !== params.projectId) {
        return false;
      }
      return true;
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, max);
}

export function saveCiPerformanceReport(
  report: CiPerformanceInsightReport
): CiPerformanceInsightReport {
  const store = loadStore();
  store.performanceReports.unshift(report);
  if (store.performanceReports.length > 200) {
    store.performanceReports = store.performanceReports.slice(0, 200);
  }
  saveStore(store);
  return report;
}

// =========================================================================
// SAVED VIDEO FOLDERS (Channel Videos Saved by Folder Name or Project)
// =========================================================================

export function listCiVideoFolders(params: {
  ownerId: string;
  projectId?: string;
  q?: string;
}): CiVideoFolder[] {
  const store = loadStore();
  const q = (params.q || '').trim().toLowerCase();
  return store.videoFolders
    .filter((f) => {
      if (f.ownerId !== params.ownerId) return false;
      if (params.projectId && params.projectId !== 'all' && f.projectId !== params.projectId) {
        return false;
      }
      if (q) {
        const hay = `${f.name} ${f.description} ${f.sourceChannelName}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    })
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function getCiVideoFolderById(ownerId: string, folderId: string): CiVideoFolder | null {
  const store = loadStore();
  return store.videoFolders.find((f) => f.id === folderId && f.ownerId === ownerId) || null;
}

function dedupeFolderVideos(existing: CiVideoFolderItem[], incoming: CiVideoFolderItem[]): CiVideoFolderItem[] {
  const map = new Map<string, CiVideoFolderItem>();
  for (const item of existing) {
    const key = (item.url || item.id).trim().toLowerCase();
    if (key) map.set(key, item);
  }
  for (const item of incoming) {
    const key = (item.url || item.id).trim().toLowerCase();
    if (!key) continue;
    if (!map.has(key)) {
      map.set(key, item);
    } else {
      const prev = map.get(key)!;
      map.set(key, {
        ...prev,
        views: typeof item.views === 'number' ? item.views : prev.views,
        likes: typeof item.likes === 'number' ? item.likes : prev.likes,
        comments: typeof item.comments === 'number' ? item.comments : prev.comments,
        thumbnailUrl: item.thumbnailUrl || prev.thumbnailUrl,
        durationSec: item.durationSec ?? prev.durationSec,
      });
    }
  }
  return Array.from(map.values()).slice(0, 500);
}

export function createOrAppendCiVideoFolder(params: {
  ownerId: string;
  folderId?: string | null;
  name?: string;
  description?: string;
  projectId?: string | null;
  sourceChannelId?: string | null;
  sourceChannelName?: string;
  sourceChannelUrl?: string;
  platform?: CiPlatformId | 'bilibili' | 'mixed';
  videos: CiVideoFolderItem[];
}): CiVideoFolder {
  const store = loadStore();
  const now = new Date().toISOString();

  if (params.folderId) {
    const idx = store.videoFolders.findIndex(
      (f) => f.id === params.folderId && f.ownerId === params.ownerId
    );
    if (idx === -1) {
      throw new Error('Không tìm thấy thư mục video đã chọn.');
    }
    const cur = store.videoFolders[idx];
    const mergedVideos = dedupeFolderVideos(cur.videos, params.videos);
    const updated: CiVideoFolder = {
      ...cur,
      projectId: params.projectId !== undefined ? params.projectId : cur.projectId,
      description:
        typeof params.description === 'string' && params.description.trim()
          ? params.description.trim().slice(0, 500)
          : cur.description,
      videos: mergedVideos,
      updatedAt: now,
    };
    store.videoFolders[idx] = updated;
    saveStore(store);
    return updated;
  }

  const name = String(params.name || '').trim().slice(0, 140);
  if (!name) {
    throw new Error('Vui lòng nhập tên thư mục lưu danh sách video.');
  }

  // If a folder with the exact same name & project already exists, merge into it cleanly
  const sameIdx = store.videoFolders.findIndex(
    (f) =>
      f.ownerId === params.ownerId &&
      f.name.toLowerCase() === name.toLowerCase() &&
      (f.projectId || null) === (params.projectId || null)
  );
  if (sameIdx !== -1) {
    const cur = store.videoFolders[sameIdx];
    const updated: CiVideoFolder = {
      ...cur,
      description:
        typeof params.description === 'string' && params.description.trim()
          ? params.description.trim().slice(0, 500)
          : cur.description,
      videos: dedupeFolderVideos(cur.videos, params.videos),
      updatedAt: now,
    };
    store.videoFolders[sameIdx] = updated;
    saveStore(store);
    return updated;
  }

  const created: CiVideoFolder = {
    id: generateCiId('vfold'),
    ownerId: params.ownerId,
    name,
    description: String(params.description || '').trim().slice(0, 500),
    projectId: params.projectId || null,
    sourceChannelId: params.sourceChannelId || null,
    sourceChannelName: String(params.sourceChannelName || '').trim().slice(0, 160),
    sourceChannelUrl: String(params.sourceChannelUrl || '').trim().slice(0, 500),
    platform: params.platform || 'youtube',
    videos: dedupeFolderVideos([], params.videos),
    createdAt: now,
    updatedAt: now,
  };
  store.videoFolders.unshift(created);
  saveStore(store);
  return created;
}

export function updateCiVideoFolder(
  ownerId: string,
  folderId: string,
  patch: Partial<{
    name: string;
    description: string;
    projectId: string | null;
    removeVideoUrl: string;
  }>
): CiVideoFolder | null {
  const store = loadStore();
  const idx = store.videoFolders.findIndex((f) => f.id === folderId && f.ownerId === ownerId);
  if (idx === -1) return null;
  const cur = store.videoFolders[idx];
  const nextVideos = patch.removeVideoUrl
    ? cur.videos.filter(
        (v) => v.url.trim().toLowerCase() !== patch.removeVideoUrl!.trim().toLowerCase()
      )
    : cur.videos;
  const updated: CiVideoFolder = {
    ...cur,
    name:
      typeof patch.name === 'string' && patch.name.trim()
        ? patch.name.trim().slice(0, 140)
        : cur.name,
    description:
      typeof patch.description === 'string'
        ? patch.description.trim().slice(0, 500)
        : cur.description,
    projectId: patch.projectId !== undefined ? patch.projectId : cur.projectId,
    videos: nextVideos,
    updatedAt: new Date().toISOString(),
  };
  store.videoFolders[idx] = updated;
  saveStore(store);
  return updated;
}

export function deleteCiVideoFolder(ownerId: string, folderId: string): boolean {
  const store = loadStore();
  const prevLen = store.videoFolders.length;
  store.videoFolders = store.videoFolders.filter(
    (f) => !(f.id === folderId && f.ownerId === ownerId)
  );
  if (store.videoFolders.length === prevLen) return false;
  saveStore(store);
  return true;
}




