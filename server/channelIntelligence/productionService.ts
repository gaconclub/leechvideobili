import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { Type } from '@google/genai';
import { chatWithMuse2ApiSparkFailover } from '../muse2api';
import {
  callLocalOllamaChat,
  detectLocalAiStatus,
  transcribeAudioWithLocalWhisper,
} from '../localAi';
import type {
  CiAspectRatio,
  CiContentItem,
  CiContentQaCheckItem,
  CiContentQaReport,
  CiContentSourceModule,
  CiContentWorkflowStatus,
  CiMemoryRecord,
  CiPlatformCopyVariant,
  CiPlatformId,
  CiProject,
} from '../../src/types/channelIntelligence';
import { callGeminiStructuredJson, parseLooseJsonObject } from './aiOrchestratorService';
import { buildProjectContextBlock, SPECIALIST_AGENT_PROMPTS } from './prompts';
import {
  addCiMemory,
  appendCiAuditLog,
  generateCiId,
  getCiContentItemById,
  getCiProjectById,
  listCiMemories,
  listCiStrategies,
  saveCiContentItem,
  updateCiContentItemRecord,
} from './store';

const execFileAsync = promisify(execFile);
const CI_MEDIA_DIR = path.resolve(process.cwd(), 'data', 'ci_media');
const ingestedDownloadJobMap = new Map<string, string>();

const VALID_PLATFORMS = new Set<CiPlatformId>(['youtube', 'tiktok', 'facebook']);
const VALID_SOURCE_MODULES = new Set<CiContentSourceModule>([
  'ai_plan',
  'studio',
  'derivative',
  'video_to_video',
  'batch_download',
  'manual',
]);
const VALID_WORKFLOW_STATUSES = new Set<CiContentWorkflowStatus>([
  'idea',
  'scripting',
  'in_production',
  'ready_for_review',
  'approved',
  'scheduled',
  'published',
  'archived',
]);
const VALID_ASPECT_RATIOS = new Set<CiAspectRatio>(['9:16', '16:9', '1:1', '4:5']);

function isPrivateOrBlockedHostname(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host === '::' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal'
  ) {
    return true;
  }
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (
      a === 10 ||
      a === 127 ||
      a === 0 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return true;
    }
  }
  if (host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80')) {
    return true;
  }
  return false;
}

export function validateSafeMediaUrl(rawUrl: unknown, fieldLabel = 'Đường dẫn media'): string {
  const value = String(rawUrl ?? '').trim();
  if (!value) return '';
  if (value.length > 1000) {
    throw new Error(`${fieldLabel} vượt quá 1000 ký tự.`);
  }
  // Allow same-origin internal GaConPro preview API paths (e.g. /api/derivative/... or /api/studio/...)
  if (value.startsWith('/api/')) {
    if (value.includes('..') || /[\r\n\0]/.test(value)) {
      throw new Error(`${fieldLabel} không hợp lệ.`);
    }
    return value;
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${fieldLabel} không đúng định dạng URL hợp lệ (hoặc đường dẫn /api/...).`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`${fieldLabel} chỉ chấp nhận giao thức https://, http:// hoặc đường dẫn /api/...`);
  }
  if (isPrivateOrBlockedHostname(parsed.hostname)) {
    throw new Error(`${fieldLabel} không được phép trỏ tới địa chỉ nội bộ hoặc localhost.`);
  }
  return parsed.toString();
}

export function sanitizeLocalFileName(rawName: unknown): string {
  const raw = String(rawName ?? '').trim();
  if (!raw) return '';
  const base = path.basename(raw.replace(/\\/g, '/'));
  const cleaned = base.replace(/[^a-zA-Z0-9._\-\u00C0-\u024F\u1E00-\u1EFF ()]/g, '_').trim();
  return cleaned.slice(0, 240);
}

function normalizePlatforms(input: unknown, fallback: CiPlatformId[] = ['youtube', 'tiktok']): CiPlatformId[] {
  if (!Array.isArray(input)) return fallback;
  const list = input
    .map((p) => String(p).trim().toLowerCase() as CiPlatformId)
    .filter((p) => VALID_PLATFORMS.has(p));
  return list.length > 0 ? Array.from(new Set(list)) : fallback;
}

// =========================================================================
// 1. Validated CRUD for CI-07 Content Library
// =========================================================================

export function createContentItemValidated(params: {
  ownerId: string;
  projectId?: string | null;
  sourceModule?: CiContentSourceModule;
  title: string;
  workingIdea?: string;
  contentPillar?: string;
  targetPlatforms?: CiPlatformId[];
  aspectRatio?: CiAspectRatio;
  durationSec?: number | null;
  language?: string;
  mediaUrl?: string;
  thumbnailUrl?: string;
  localFileName?: string;
  localDiskPath?: string;
  scriptHook?: string;
  scriptOutline?: string;
  ctaText?: string;
  workflowStatus?: CiContentWorkflowStatus;
  platformCopy?: Partial<Record<CiPlatformId, CiPlatformCopyVariant>>;
  tags?: string[];
  notes?: string;
}): CiContentItem {
  const title = String(params.title || '').trim();
  if (!title) {
    throw new Error('Vui lòng nhập tiêu đề nội dung.');
  }

  let projectId: string | null = null;
  if (params.projectId && String(params.projectId).trim()) {
    const project = getCiProjectById(params.ownerId, String(params.projectId).trim());
    if (!project) {
      throw new Error('Không tìm thấy dự án đích thuộc quyền sở hữu của bạn.');
    }
    projectId = project.id;
  }

  const sourceModule: CiContentSourceModule = VALID_SOURCE_MODULES.has(
    params.sourceModule as CiContentSourceModule
  )
    ? (params.sourceModule as CiContentSourceModule)
    : 'manual';

  const aspectRatio: CiAspectRatio = VALID_ASPECT_RATIOS.has(params.aspectRatio as CiAspectRatio)
    ? (params.aspectRatio as CiAspectRatio)
    : '9:16';

  const mediaUrl = validateSafeMediaUrl(params.mediaUrl, 'Đường dẫn video');
  const thumbnailUrl = validateSafeMediaUrl(params.thumbnailUrl, 'Đường dẫn ảnh bìa');
  const localFileName = sanitizeLocalFileName(params.localFileName);
  const localDiskPath = isAllowedLocalDiskVideoPath(params.localDiskPath) || undefined;

  const allowAutoApprove =
    (sourceModule === 'batch_download' && Boolean(mediaUrl || localFileName || localDiskPath)) ||
    (params.workflowStatus === 'approved' && Boolean(mediaUrl || localFileName || localDiskPath));

  const workflowStatus: CiContentWorkflowStatus = allowAutoApprove
    ? 'approved'
    : params.workflowStatus &&
      VALID_WORKFLOW_STATUSES.has(params.workflowStatus) &&
      params.workflowStatus !== 'approved' &&
      params.workflowStatus !== 'published'
    ? params.workflowStatus
    : 'idea';

  const targetPlatforms = normalizePlatforms(params.targetPlatforms);
  const durationSec =
    params.durationSec !== undefined && params.durationSec !== null && Number.isFinite(Number(params.durationSec))
      ? Math.max(1, Math.min(43200, Math.round(Number(params.durationSec))))
      : null;

  const now = new Date().toISOString();
  const item: CiContentItem = {
    id: generateCiId('cnt'),
    ownerId: params.ownerId,
    projectId,
    sourceModule,
    title: title.slice(0, 300),
    workingIdea: String(params.workingIdea || '').trim().slice(0, 2000),
    contentPillar: String(params.contentPillar || '').trim().slice(0, 120),
    targetPlatforms,
    aspectRatio,
    durationSec,
    language: String(params.language || 'Tiếng Việt').trim().slice(0, 60),
    mediaUrl,
    thumbnailUrl,
    localFileName,
    ...(localDiskPath ? { localDiskPath } : {}),
    scriptHook: String(params.scriptHook || '').trim().slice(0, 600),
    scriptOutline: String(params.scriptOutline || '').trim().slice(0, 6000),
    ctaText: String(params.ctaText || '').trim().slice(0, 400),
    platformCopy: params.platformCopy || {},
    qaReport: null,
    workflowStatus,
    approvalStatus:
      workflowStatus === 'approved'
        ? 'approved'
        : workflowStatus === 'ready_for_review'
        ? 'pending_approval'
        : 'draft',
    approvedAt: workflowStatus === 'approved' ? now : null,
    rejectionReason: '',
    tags: Array.isArray(params.tags)
      ? params.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 20)
      : [],
    notes: String(params.notes || '').trim().slice(0, 2000),
    trustMeta: {
      dataSource:
        sourceModule === 'ai_plan'
          ? 'estimated'
          : sourceModule === 'batch_download'
          ? 'public_metadata'
          : 'user_input',
      confidenceScore: sourceModule === 'ai_plan' ? 75 : 95,
      dataCompleteness: mediaUrl || localFileName ? 90 : 55,
      sampleSize: 1,
      analysisPeriod:
        sourceModule === 'batch_download'
          ? 'Phân tích trực tiếp từ video tải xuống'
          : 'Khởi tạo trong thư viện nội dung',
      limitations: [
        sourceModule === 'ai_plan'
          ? 'Kế hoạch nội dung do AI đề xuất từ chiến lược dự án; cần người dùng rà soát trước khi sản xuất.'
          : sourceModule === 'batch_download'
          ? 'Tiêu đề, mô tả và hashtag do AI phân tích từ video đã tải về; có thể chỉnh sửa và đăng trực tiếp.'
          : 'Bản ghi nội dung do người dùng khởi tạo hoặc đồng bộ từ Studio.',
      ],
    },
    createdAt: now,
    updatedAt: now,
  };

  saveCiContentItem(item);
  appendCiAuditLog({
    ownerId: params.ownerId,
    action: 'CONTENT_ITEM_CREATED',
    targetType: 'content_item',
    targetId: item.id,
    summary: `Thêm nội dung "${item.title}" (${item.sourceModule}, ${item.aspectRatio}) vào Thư viện CI-07.`,
  });
  return item;
}

export function updateContentItemValidated(
  ownerId: string,
  contentId: string,
  body: Record<string, unknown>
): CiContentItem {
  const existing = getCiContentItemById(ownerId, contentId);
  if (!existing) {
    throw new Error('Không tìm thấy nội dung trong thư viện.');
  }
  if (existing.workflowStatus === 'published') {
    throw new Error('Nội dung đã xuất bản không thể chỉnh sửa trực tiếp để bảo toàn lịch sử.');
  }

  let projectId: string | null | undefined = undefined;
  if (body.projectId !== undefined) {
    if (body.projectId === null || body.projectId === '') {
      projectId = null;
    } else {
      const p = getCiProjectById(ownerId, String(body.projectId));
      if (!p) throw new Error('Dự án đích không hợp lệ.');
      projectId = p.id;
    }
  }

  const mediaUrl =
    body.mediaUrl !== undefined ? validateSafeMediaUrl(body.mediaUrl, 'Đường dẫn video') : undefined;
  const thumbnailUrl =
    body.thumbnailUrl !== undefined
      ? validateSafeMediaUrl(body.thumbnailUrl, 'Đường dẫn ảnh bìa')
      : undefined;
  const localFileName =
    body.localFileName !== undefined ? sanitizeLocalFileName(body.localFileName) : undefined;

  let platformCopy: Partial<Record<CiPlatformId, CiPlatformCopyVariant>> | undefined = undefined;
  if (body.platformCopy && typeof body.platformCopy === 'object') {
    const cleanCopy: Partial<Record<CiPlatformId, CiPlatformCopyVariant>> = {
      ...existing.platformCopy,
    };
    for (const p of ['youtube', 'tiktok', 'facebook'] as CiPlatformId[]) {
      const raw = (body.platformCopy as Record<string, any>)[p];
      if (raw && typeof raw === 'object') {
        cleanCopy[p] = {
          title: String(raw.title || '').trim().slice(0, 200),
          description: String(raw.description || '').trim().slice(0, 5000),
          hashtags: Array.isArray(raw.hashtags)
            ? raw.hashtags
                .map((h: any) => String(h).trim().replace(/^#+/, '#'))
                .filter(Boolean)
                .slice(0, 20)
            : [],
          pinnedComment: String(raw.pinnedComment || '').trim().slice(0, 800),
          thumbnailConcept: String(raw.thumbnailConcept || '').trim().slice(0, 600),
        };
      }
    }
    platformCopy = cleanCopy;
  }

  const workflowStatus =
    typeof body.workflowStatus === 'string' &&
    VALID_WORKFLOW_STATUSES.has(body.workflowStatus as CiContentWorkflowStatus) &&
    body.workflowStatus !== 'approved' &&
    body.workflowStatus !== 'published'
      ? (body.workflowStatus as CiContentWorkflowStatus)
      : undefined;

  const updated = updateCiContentItemRecord(ownerId, contentId, {
    projectId,
    title: typeof body.title === 'string' ? body.title : undefined,
    workingIdea: typeof body.workingIdea === 'string' ? body.workingIdea : undefined,
    contentPillar: typeof body.contentPillar === 'string' ? body.contentPillar : undefined,
    targetPlatforms: Array.isArray(body.targetPlatforms)
      ? normalizePlatforms(body.targetPlatforms)
      : undefined,
    aspectRatio:
      typeof body.aspectRatio === 'string' &&
      VALID_ASPECT_RATIOS.has(body.aspectRatio as CiAspectRatio)
        ? (body.aspectRatio as CiAspectRatio)
        : undefined,
    durationSec:
      body.durationSec !== undefined
        ? body.durationSec === null || body.durationSec === ''
          ? null
          : Math.max(1, Math.min(43200, Math.round(Number(body.durationSec))))
        : undefined,
    language: typeof body.language === 'string' ? body.language : undefined,
    mediaUrl,
    thumbnailUrl,
    localFileName,
    scriptHook: typeof body.scriptHook === 'string' ? body.scriptHook : undefined,
    scriptOutline: typeof body.scriptOutline === 'string' ? body.scriptOutline : undefined,
    ctaText: typeof body.ctaText === 'string' ? body.ctaText : undefined,
    platformCopy,
    workflowStatus,
    tags: Array.isArray(body.tags) ? body.tags.map((t) => String(t)) : undefined,
    notes: typeof body.notes === 'string' ? body.notes : undefined,
  });

  if (!updated) {
    throw new Error('Không thể cập nhật nội dung.');
  }
  return updated;
}

// =========================================================================
// 2. AI Production Batch Planner (Reads Project Strategy & 4-Layer Memory)
// =========================================================================

export async function generateProjectContentPlanWithAi(params: {
  ownerId: string;
  projectId: string;
  count?: number;
  focusTopic?: string;
  aspectRatio?: CiAspectRatio;
  language?: string;
}): Promise<CiContentItem[]> {
  const project = getCiProjectById(params.ownerId, params.projectId);
  if (!project) {
    throw new Error('Không tìm thấy dự án để lập kế hoạch sản xuất.');
  }

  const count = Math.max(2, Math.min(8, Number(params.count) || 5));
  const aspectRatio: CiAspectRatio = VALID_ASPECT_RATIOS.has(params.aspectRatio as CiAspectRatio)
    ? (params.aspectRatio as CiAspectRatio)
    : '9:16';
  const language = String(params.language || project.primaryLanguage || 'Tiếng Việt').trim();
  const focusTopic = String(params.focusTopic || '').trim();

  const memories = listCiMemories(params.ownerId, project.id);
  const strategies = listCiStrategies(params.ownerId, project.id);
  const approvedStrategy =
    strategies.find((s) => s.approvalStatus === 'approved') || strategies[0] || null;

  const strategyBlock = approvedStrategy
    ? [
        `CHIẾN LƯỢC KÊNH (${approvedStrategy.approvalStatus === 'approved' ? 'ĐÃ DUYỆT' : 'NHÁP'} v${approvedStrategy.version}):`,
        `- Định vị: ${approvedStrategy.positioning}`,
        `- Trụ cột nội dung: ${approvedStrategy.contentPillars.join(' | ')}`,
        `- Lịch đăng: ${approvedStrategy.postingSchedule}`,
      ].join('\n')
    : 'Chưa có chiến lược chính thức — lập kế hoạch bám sát mục tiêu & ngách của dự án.';

  const prompt = [
    buildProjectContextBlock(project, memories),
    '',
    strategyBlock,
    '',
    `YÊU CẦU: Hãy lập kế hoạch sản xuất chính xác ${count} tập video gốc (100% nguyên bản, không sao chép) bằng ngôn ngữ "${language}".`,
    `- Tỷ lệ khung hình chính: ${aspectRatio}`,
    `- Nền tảng mục tiêu: ${project.platforms.join(', ')}`,
    focusTopic ? `- Trọng tâm đợt này: ${focusTopic}` : '',
    '',
    'Với mỗi tập video, hãy cung cấp:',
    '- title: Tiêu đề sản xuất hấp dẫn, rõ giá trị',
    '- contentPillar: Thuộc trụ cột nội dung nào',
    '- workingIdea: Góc tiếp cận độc đáo và giá trị cho người xem',
    '- scriptHook: Câu mở đầu 3 giây giữ chân người xem (cụ thể, đọc lên được ngay)',
    '- scriptOutline: Dàn ý 3–5 cảnh rõ nhịp dựng (0-3s Hook -> Thân bài -> Twist/Proof -> Kết)',
    '- ctaText: Lời kêu gọi tương tác tự nhiên',
    '- estimatedDurationSec: Thời lượng đề xuất (giây)',
    '- tags: 3–5 từ khóa phân loại nội bộ',
  ]
    .filter(Boolean)
    .join('\n');

  const responseSchema = {
    type: Type.OBJECT,
    properties: {
      episodes: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            title: { type: Type.STRING },
            contentPillar: { type: Type.STRING },
            workingIdea: { type: Type.STRING },
            scriptHook: { type: Type.STRING },
            scriptOutline: { type: Type.STRING },
            ctaText: { type: Type.STRING },
            estimatedDurationSec: { type: Type.NUMBER },
            tags: { type: Type.ARRAY, items: { type: Type.STRING } },
          },
          required: [
            'title',
            'contentPillar',
            'workingIdea',
            'scriptHook',
            'scriptOutline',
            'ctaText',
            'estimatedDurationSec',
            'tags',
          ],
        },
      },
    },
    required: ['episodes'],
  };

  const aiRes = await callGeminiStructuredJson<{
    episodes: Array<{
      title: string;
      contentPillar: string;
      workingIdea: string;
      scriptHook: string;
      scriptOutline: string;
      ctaText: string;
      estimatedDurationSec: number;
      tags: string[];
    }>;
  }>({
    ownerId: params.ownerId,
    agent: 'STRATEGY_PLANNER',
    systemInstruction: SPECIALIST_AGENT_PROMPTS.STRATEGY_PLANNER,
    prompt,
    responseSchema,
    label: `CI-07 Batch Plan: ${project.name}`,
  });

  const episodes = Array.isArray(aiRes.data?.episodes) ? aiRes.data.episodes.slice(0, count) : [];
  if (episodes.length === 0) {
    throw new Error('AI không trả về danh sách tập video hợp lệ. Vui lòng thử lại.');
  }

  const now = new Date().toISOString();
  const createdItems: CiContentItem[] = [];

  for (const ep of episodes) {
    const item: CiContentItem = {
      id: generateCiId('cnt'),
      ownerId: params.ownerId,
      projectId: project.id,
      sourceModule: 'ai_plan',
      title: String(ep.title || 'Tập video mới').trim().slice(0, 300),
      workingIdea: String(ep.workingIdea || '').trim().slice(0, 2000),
      contentPillar: String(ep.contentPillar || '').trim().slice(0, 120),
      targetPlatforms: project.platforms.length > 0 ? project.platforms : ['youtube', 'tiktok'],
      aspectRatio,
      durationSec: Math.max(15, Math.min(3600, Math.round(Number(ep.estimatedDurationSec) || 60))),
      language,
      mediaUrl: '',
      thumbnailUrl: '',
      localFileName: '',
      scriptHook: String(ep.scriptHook || '').trim().slice(0, 600),
      scriptOutline: String(ep.scriptOutline || '').trim().slice(0, 6000),
      ctaText: String(ep.ctaText || '').trim().slice(0, 400),
      platformCopy: {},
      qaReport: null,
      workflowStatus: 'scripting',
      approvalStatus: 'draft',
      approvedAt: null,
      rejectionReason: '',
      tags: Array.isArray(ep.tags)
        ? ep.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 12)
        : [],
      notes: focusTopic ? `Đợt lập kế hoạch: ${focusTopic}` : 'Kế hoạch tự động theo chiến lược kênh',
      trustMeta: {
        dataSource: 'estimated',
        confidenceScore: approvedStrategy ? 82 : 72,
        dataCompleteness: 75,
        sampleSize: Math.max(1, memories.length),
        analysisPeriod: 'Kế hoạch sản xuất AI theo chiến lược dự án',
        limitations: [
          `Sinh bởi ${aiRes.modelUsed} dựa trên hồ sơ dự án & ${memories.length} mục trí nhớ AI; người dùng cần rà soát trước khi quay/dựng.`,
        ],
      },
      createdAt: now,
      updatedAt: now,
    };
    saveCiContentItem(item);
    createdItems.push(item);
  }

  appendCiAuditLog({
    ownerId: params.ownerId,
    action: 'CONTENT_PLAN_GENERATED',
    targetType: 'project',
    targetId: project.id,
    summary: `Lập kế hoạch ${createdItems.length} tập video bằng ${aiRes.modelUsed} cho dự án "${project.name}".`,
  });

  return createdItems;
}

// =========================================================================
// 3. Multi-Platform Metadata Packager (YouTube / TikTok / Facebook)
// =========================================================================

export async function generatePlatformMetadataPackageWithAi(params: {
  ownerId: string;
  contentId: string;
  targetLanguage?: string;
  platforms?: CiPlatformId[];
}): Promise<CiContentItem> {
  const item = getCiContentItemById(params.ownerId, params.contentId);
  if (!item) {
    throw new Error('Không tìm thấy video trong thư viện nội dung.');
  }
  const project = item.projectId ? getCiProjectById(params.ownerId, item.projectId) : null;
  const memories = project ? listCiMemories(params.ownerId, project.id) : [];
  const language = String(params.targetLanguage || item.language || project?.primaryLanguage || 'Tiếng Việt').trim();
  const platforms =
    Array.isArray(params.platforms) && params.platforms.length > 0
      ? normalizePlatforms(params.platforms)
      : item.targetPlatforms.length > 0
      ? item.targetPlatforms
      : (['youtube', 'tiktok', 'facebook'] as CiPlatformId[]);

  const localVideoPath = resolveContentLocalVideoFile(item.mediaUrl, item.localDiskPath);
  const analysis = await generateVideoMetadataWithAiMuse({
    ownerId: params.ownerId,
    project,
    memories,
    filePath: localVideoPath,
    durationSec: item.durationSec,
    aspectRatio: item.aspectRatio,
    rawTitle: item.title,
    existingIdea: [item.workingIdea, item.scriptOutline, item.notes].filter(Boolean).join('\n'),
    targetLanguage: language,
    targetPlatforms: platforms,
    labelPrefix: 'CI-07 Packaging',
  });

  if (!analysis.aiAnalyzed) {
    throw new Error(
      analysis.errorDetail ||
        'AI Muse hiện không khả dụng để đóng gói Metadata. Vui lòng kiểm tra kết nối Muse2API trong Cài đặt.'
    );
  }

  const nextCopy: Partial<Record<CiPlatformId, CiPlatformCopyVariant>> = {
    ...item.platformCopy,
  };
  for (const p of platforms) {
    if (analysis.metadata.platformCopy[p]) {
      nextCopy[p] = analysis.metadata.platformCopy[p];
    }
  }

  const looksRawOrFallback = isMetadataRawOrFallback(item.title, item.notes, item.tags, language);
  const updated = updateCiContentItemRecord(params.ownerId, item.id, {
    language,
    ...(looksRawOrFallback
      ? {
          title: analysis.metadata.title,
          notes: analysis.metadata.description,
          tags: analysis.metadata.hashtags,
          scriptOutline: analysis.metadata.scriptOutline || analysis.metadata.description,
        }
      : {}),
    scriptHook:
      looksRawOrFallback || !item.scriptHook
        ? analysis.metadata.hook
        : item.scriptHook,
    ctaText:
      looksRawOrFallback || !item.ctaText
        ? analysis.metadata.cta
        : item.ctaText,
    platformCopy: nextCopy,
    trustMeta: {
      ...item.trustMeta,
      dataSource: localVideoPath ? 'public_metadata' : 'estimated',
      confidenceScore: Math.max(
        item.trustMeta.confidenceScore || 75,
        analysis.framesCount > 0 ? 90 : analysis.hasTranscript ? 86 : 82
      ),
      analysisPeriod: localVideoPath
        ? 'Phân tích AI Muse trực tiếp từ video & ngữ cảnh dự án'
        : 'Đóng gói Metadata AI Muse theo nội dung CI-07',
      limitations: [
        `Đóng gói bởi ${analysis.modelLabel}${analysis.framesCount > 0 ? ` · ${analysis.framesCount} khung hình video` : ''}${analysis.hasTranscript ? ' · có nhận dạng thoại' : ''}.`,
      ],
    },
  });

  if (!updated) throw new Error('Không thể lưu gói metadata.');

  appendCiAuditLog({
    ownerId: params.ownerId,
    action: 'CONTENT_METADATA_PACKAGED',
    targetType: 'content_item',
    targetId: item.id,
    summary: `Tạo gói Metadata đa nền tảng (${platforms.join(', ')}) bằng ${analysis.modelLabel} cho "${updated.title}".`,
  });

  return updated;
}

// =========================================================================
// 4. Pre-Publish Technical + AI Policy QA Check
// =========================================================================

export async function runContentPrePublishQaCheck(params: {
  ownerId: string;
  contentId: string;
}): Promise<CiContentItem> {
  const item = getCiContentItemById(params.ownerId, params.contentId);
  if (!item) {
    throw new Error('Không tìm thấy nội dung để kiểm định.');
  }

  const deterministicChecks: CiContentQaCheckItem[] = [];

  if (item.mediaUrl || item.localFileName) {
    deterministicChecks.push({
      criterion: 'Tệp video / Liên kết đầu ra',
      category: 'technical',
      status: 'pass',
      note: item.localFileName
        ? `Đã gắn tệp xuất: ${item.localFileName}`
        : `Đã gắn liên kết media hợp lệ.`,
    });
  } else {
    deterministicChecks.push({
      criterion: 'Tệp video / Liên kết đầu ra',
      category: 'technical',
      status: 'warn',
      note: 'Chưa gắn tên tệp xuất từ Studio hoặc liên kết video — vẫn đang ở giai đoạn tiền kỳ.',
    });
  }

  const hasShortPlatform =
    item.targetPlatforms.includes('tiktok') || item.targetPlatforms.includes('facebook');
  if (hasShortPlatform && item.aspectRatio === '16:9') {
    deterministicChecks.push({
      criterion: 'Tỷ lệ khung hình đa nền tảng',
      category: 'technical',
      status: 'warn',
      note: 'Khung hình ngang 16:9 phù hợp YouTube dài nhưng sẽ giảm hiển thị trên TikTok / Facebook Reels (khuyến nghị thêm bản dọc 9:16).',
    });
  } else {
    deterministicChecks.push({
      criterion: 'Tỷ lệ khung hình đa nền tảng',
      category: 'technical',
      status: 'pass',
      note: `Tỷ lệ ${item.aspectRatio} phù hợp nhóm nền tảng mục tiêu (${item.targetPlatforms.join(', ')}).`,
    });
  }

  if (item.aspectRatio === '9:16' && item.durationSec && item.durationSec > 180) {
    deterministicChecks.push({
      criterion: 'Thời lượng video dọc',
      category: 'technical',
      status: 'warn',
      note: `Thời lượng ${item.durationSec}s vượt 3 phút — cân nhắc cắt gọn hoặc kiểm tra giới hạn Shorts/Reels.`,
    });
  } else if (item.durationSec) {
    deterministicChecks.push({
      criterion: 'Thời lượng mục tiêu',
      category: 'technical',
      status: 'pass',
      note: `Thời lượng dự kiến ${item.durationSec} giây nằm trong vùng tối ưu.`,
    });
  }

  const missingCopyPlatforms = item.targetPlatforms.filter(
    (p) => !item.platformCopy[p] || !item.platformCopy[p]?.title?.trim()
  );
  if (missingCopyPlatforms.length === 0) {
    deterministicChecks.push({
      criterion: 'Bộ Metadata theo từng nền tảng',
      category: 'metadata',
      status: 'pass',
      note: `Đã đủ tiêu đề, mô tả và hashtag cho ${item.targetPlatforms.join(', ')}.`,
    });
  } else {
    deterministicChecks.push({
      criterion: 'Bộ Metadata theo từng nền tảng',
      category: 'metadata',
      status: 'fail',
      note: `Thiếu gói tiêu đề/mô tả riêng cho: ${missingCopyPlatforms.join(', ')}. Hãy bấm "AI Tạo trọn gói Metadata".`,
    });
  }

  if (item.scriptHook.trim().length >= 12) {
    deterministicChecks.push({
      criterion: 'Hook giữ chân 3 giây đầu',
      category: 'retention',
      status: 'pass',
      note: 'Đã chuẩn bị câu Hook mở đầu cụ thể.',
    });
  } else {
    deterministicChecks.push({
      criterion: 'Hook giữ chân 3 giây đầu',
      category: 'retention',
      status: 'warn',
      note: 'Chưa có câu Hook 3 giây rõ ràng — dễ bị trượt lượt xem ngay giây đầu.',
    });
  }

  const copySummary = item.targetPlatforms
    .map((p) => {
      const c = item.platformCopy[p];
      return c
        ? `[${p.toUpperCase()}] Title: ${c.title} | Tags: ${c.hashtags.join(' ')}`
        : `[${p.toUpperCase()}] (Chưa có metadata)`;
    })
    .join('\n');

  const prompt = [
    'Hãy kiểm định chất lượng nội dung và rủi ro chính sách nền tảng (YouTube, TikTok, Facebook) bằng tiếng Việt cho video dưới đây:',
    `- Tiêu đề: ${item.title}`,
    `- Nguồn tạo: ${item.sourceModule} | Khung hình: ${item.aspectRatio} | Ngôn ngữ: ${item.language}`,
    `- Hook 3 giây: ${item.scriptHook || '(chưa có)'}`,
    `- Dàn ý kịch bản: ${(item.scriptOutline || item.workingIdea || '(chưa có)').slice(0, 1800)}`,
    `- Metadata các nền tảng:\n${copySummary}`,
    '',
    'Hãy kiểm tra 3 điểm then chốt:',
    '1. Rủi ro vi phạm chính sách / nội dung tái sử dụng (Reused Content) / tuyên bố gây hiểu nhầm -> đặt policyStatus là đúng 1 trong 3 giá trị: "pass", "warn", hoặc "fail".',
    '2. Sức mạnh Hook mở đầu và nhịp giữ chân -> đặt retentionStatus là đúng 1 trong 3 giá trị: "pass", "warn", hoặc "fail".',
    '3. Mức độ sẵn sàng để đưa vào hàng đợi phê duyệt đăng tải -> chấm điểm aiQualityScore là số nguyên trên thang 0 đến 100 (ví dụ: 82, 88, 92 — KHÔNG dùng thang 10).',
  ].join('\n');

  const responseSchema = {
    type: Type.OBJECT,
    properties: {
      policyStatus: { type: Type.STRING, enum: ['pass', 'warn', 'fail'] },
      policyNote: { type: Type.STRING },
      retentionStatus: { type: Type.STRING, enum: ['pass', 'warn', 'fail'] },
      retentionNote: { type: Type.STRING },
      policyWarnings: { type: Type.ARRAY, items: { type: Type.STRING } },
      improvementTips: { type: Type.ARRAY, items: { type: Type.STRING } },
      aiQualityScore: { type: Type.NUMBER },
    },
    required: [
      'policyStatus',
      'policyNote',
      'retentionStatus',
      'retentionNote',
      'policyWarnings',
      'improvementTips',
      'aiQualityScore',
    ],
  };

  const aiRes = await callGeminiStructuredJson<{
    policyStatus: string;
    policyNote: string;
    retentionStatus: string;
    retentionNote: string;
    policyWarnings: string[];
    improvementTips: string[];
    aiQualityScore: number;
  }>({
    ownerId: params.ownerId,
    agent: 'PUBLISHING_MANAGER',
    systemInstruction: SPECIALIST_AGENT_PROMPTS.PUBLISHING_MANAGER,
    prompt,
    responseSchema,
    label: `CI-07 QA Check: ${item.title.slice(0, 36)}`,
  });

  const normStatus = (s: string): 'pass' | 'warn' | 'fail' => {
    const v = String(s || '').trim().toLowerCase();
    if (v === 'pass' || v === 'passed' || v === 'ok' || v === 'đạt') return 'pass';
    if (v === 'fail' || v === 'failed' || v === 'không đạt') return 'fail';
    return 'warn';
  };

  deterministicChecks.push(
    {
      criterion: 'Tuân thủ chính sách & Nguyên bản (AI)',
      category: 'policy',
      status: normStatus(aiRes.data.policyStatus),
      note: String(aiRes.data.policyNote || 'Đã kiểm tra rủi ro chính sách.'),
    },
    {
      criterion: 'Chất lượng Hook & Giữ chân (AI)',
      category: 'retention',
      status: normStatus(aiRes.data.retentionStatus),
      note: String(aiRes.data.retentionNote || 'Đã đánh giá sức hút mở đầu.'),
    }
  );
  const aiPolicyWarnings = Array.isArray(aiRes.data.policyWarnings)
    ? aiRes.data.policyWarnings.map((w) => String(w).trim()).filter(Boolean).slice(0, 8)
    : [];
  const aiTips = Array.isArray(aiRes.data.improvementTips)
    ? aiRes.data.improvementTips.map((t) => String(t).trim()).filter(Boolean).slice(0, 6)
    : [];
  const rawScore = Number(aiRes.data.aiQualityScore);
  const scaledScore =
    Number.isFinite(rawScore) && rawScore > 0
      ? rawScore <= 10
        ? rawScore * 10
        : rawScore
      : 75;
  const aiQualityScore = Math.max(0, Math.min(100, Math.round(scaledScore)));

  const failCount = deterministicChecks.filter((c) => c.status === 'fail').length;
  const warnCount = deterministicChecks.filter((c) => c.status === 'warn').length;
  const computedScore = Math.max(
    10,
    Math.min(100, Math.round(aiQualityScore - failCount * 22 - warnCount * 6))
  );

  const qaReport: CiContentQaReport = {
    overallReady: failCount === 0 && computedScore >= 65,
    readinessScore: computedScore,
    checks: deterministicChecks,
    policyWarnings: aiPolicyWarnings,
    improvementTips: aiTips,
    checkedAt: new Date().toISOString(),
    modelUsed: aiRes.modelUsed,
  };

  const updated = updateCiContentItemRecord(params.ownerId, item.id, { qaReport });
  if (!updated) throw new Error('Không thể lưu báo cáo kiểm định QA.');

  appendCiAuditLog({
    ownerId: params.ownerId,
    action: 'CONTENT_QA_CHECKED',
    targetType: 'content_item',
    targetId: item.id,
    summary: `Kiểm định QA "${item.title}": ${qaReport.readinessScore}/100 (${qaReport.overallReady ? 'Đạt chuẩn' : 'Cần bổ sung'}).`,
  });

  return updated;
}

// =========================================================================
// 5. Mandatory Content Approval Gate (Audit Log + Decision Memory)
// =========================================================================

export function transitionContentApproval(params: {
  ownerId: string;
  contentId: string;
  action: 'submit_review' | 'approve' | 'reject' | 'reopen';
  reason?: string;
}): CiContentItem {
  const item = getCiContentItemById(params.ownerId, params.contentId);
  if (!item) {
    throw new Error('Không tìm thấy nội dung trong thư viện.');
  }
  if (item.workflowStatus === 'published') {
    throw new Error('Nội dung đã xuất bản không thể thay đổi trạng thái phê duyệt.');
  }

  const now = new Date().toISOString();
  const reason = String(params.reason || '').trim().slice(0, 600);
  let patch: Partial<CiContentItem> = {};
  let auditAction = '';
  let auditSummary = '';

  switch (params.action) {
    case 'submit_review':
      patch = {
        workflowStatus: 'ready_for_review',
        approvalStatus: 'pending_approval',
        rejectionReason: '',
      };
      auditAction = 'CONTENT_SUBMITTED_FOR_REVIEW';
      auditSummary = `Gửi nội dung "${item.title}" vào hàng đợi phê duyệt trước khi đăng tải.`;
      break;
    case 'approve':
      patch = {
        workflowStatus: 'approved',
        approvalStatus: 'approved',
        approvedAt: now,
        rejectionReason: '',
      };
      auditAction = 'CONTENT_APPROVED';
      auditSummary = `Phê duyệt nội dung "${item.title}" sẵn sàng đưa sang Trung tâm Đăng tải (CI-09).`;
      break;
    case 'reject':
      patch = {
        workflowStatus: 'in_production',
        approvalStatus: 'rejected',
        approvedAt: null,
        rejectionReason: reason || 'Cần chỉnh sửa lại theo yêu cầu người duyệt.',
      };
      auditAction = 'CONTENT_REJECTED';
      auditSummary = `Yêu cầu chỉnh sửa nội dung "${item.title}": ${patch.rejectionReason}`;
      break;
    case 'reopen':
      patch = {
        workflowStatus: 'in_production',
        approvalStatus: 'draft',
        approvedAt: null,
        rejectionReason: '',
      };
      auditAction = 'CONTENT_REOPENED';
      auditSummary = `Mở lại chỉnh sửa nội dung "${item.title}" (chuyển về Đang sản xuất).`;
      break;
    default:
      throw new Error('Hành động phê duyệt không hợp lệ.');
  }

  const updated = updateCiContentItemRecord(params.ownerId, item.id, patch);
  if (!updated) throw new Error('Không thể cập nhật trạng thái phê duyệt.');

  appendCiAuditLog({
    ownerId: params.ownerId,
    action: auditAction,
    targetType: 'content_item',
    targetId: item.id,
    summary: auditSummary,
  });

  if (params.action === 'approve' && updated.projectId) {
    addCiMemory({
      ownerId: params.ownerId,
      projectId: updated.projectId,
      memoryType: 'decision_memory',
      title: `Đã duyệt nội dung: ${updated.title.slice(0, 120)}`,
      summary: `Phê duyệt tập "${updated.title}" (${updated.aspectRatio}, ${updated.targetPlatforms.join('/')})${updated.qaReport ? ` · Điểm QA ${updated.qaReport.readinessScore}/100` : ''}.`,
      source: `content_approval:${updated.id}`,
      dataSourceType: 'user_input',
      confidence: 100,
      verifiedStatus: 'verified',
    });
  }

  return updated;
}

// =========================================================================
// 6. Local CI Media Persistence & Multimodal Video Analysis Ingest
// =========================================================================

function ensureCiMediaDir(): void {
  fs.mkdirSync(CI_MEDIA_DIR, { recursive: true });
}

export function resolveCiMediaFilePath(rawFileName: string): string | null {
  const safeName = path.basename(String(rawFileName || '').trim());
  if (!safeName || safeName.includes('..') || /[\r\n\0/\\]/.test(safeName)) {
    return null;
  }
  const resolved = path.resolve(CI_MEDIA_DIR, safeName);
  if (resolved !== CI_MEDIA_DIR && !resolved.startsWith(CI_MEDIA_DIR + path.sep)) {
    return null;
  }
  try {
    const stat = fs.statSync(resolved);
    return stat.isFile() && stat.size > 0 ? resolved : null;
  } catch {
    return null;
  }
}

export async function probeCiVideoMetadata(filePath: string): Promise<{
  durationSec: number | null;
  width: number | null;
  height: number | null;
  aspectRatio: CiAspectRatio;
}> {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v',
        'error',
        '-select_streams',
        'v:0',
        '-show_entries',
        'stream=width,height',
        '-show_entries',
        'format=duration',
        '-of',
        'json',
        filePath,
      ],
      { timeout: 15_000 }
    );
    const parsed = JSON.parse(stdout || '{}');
    const stream = Array.isArray(parsed.streams) ? parsed.streams[0] : undefined;
    const width = Number.isFinite(Number(stream?.width)) ? Number(stream.width) : null;
    const height = Number.isFinite(Number(stream?.height)) ? Number(stream.height) : null;
    const durRaw = Number(parsed?.format?.duration);
    const durationSec = Number.isFinite(durRaw) && durRaw > 0 ? Math.round(durRaw) : null;

    let aspectRatio: CiAspectRatio = '9:16';
    if (width && height) {
      const ratio = width / height;
      if (ratio >= 1.25) aspectRatio = '16:9';
      else if (ratio >= 0.9 && ratio <= 1.12) aspectRatio = '1:1';
      else if (ratio > 0.72 && ratio < 0.9) aspectRatio = '4:5';
      else aspectRatio = '9:16';
    }
    return { durationSec, width, height, aspectRatio };
  } catch {
    return { durationSec: null, width: null, height: null, aspectRatio: '9:16' };
  }
}

function buildSafeStoredMediaName(originalName: string): {
  storedFileName: string;
  localFileName: string;
} {
  const cleanedDisplay = sanitizeLocalFileName(originalName) || 'video.mp4';
  const ext = path.extname(cleanedDisplay).toLowerCase() || '.mp4';
  const allowedExts = new Set(['.mp4', '.mkv', '.webm', '.mov', '.avi', '.m4v', '.mp3', '.m4a']);
  const safeExt = allowedExts.has(ext) ? ext : '.mp4';
  const baseSlug = path
    .basename(cleanedDisplay, path.extname(cleanedDisplay))
    .replace(/[^a-zA-Z0-9_\-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60);
  const uniquePrefix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const storedFileName = `ci_${uniquePrefix}_${baseSlug || 'media'}${safeExt}`;
  return { storedFileName, localFileName: cleanedDisplay };
}

export async function saveCiLocalMediaBuffer(
  buffer: Buffer,
  originalName: string
): Promise<{
  storedFileName: string;
  mediaUrl: string;
  localFileName: string;
  durationSec: number | null;
  aspectRatio: CiAspectRatio;
  fileSize: number;
}> {
  if (!buffer || buffer.length === 0) {
    throw new Error('Tệp video tải lên rỗng.');
  }
  ensureCiMediaDir();
  const { storedFileName, localFileName } = buildSafeStoredMediaName(originalName);
  const destPath = path.resolve(CI_MEDIA_DIR, storedFileName);
  fs.writeFileSync(destPath, buffer);
  const meta = await probeCiVideoMetadata(destPath);
  return {
    storedFileName,
    mediaUrl: `/api/v1/channel-intelligence/media/${encodeURIComponent(storedFileName)}`,
    localFileName,
    durationSec: meta.durationSec,
    aspectRatio: meta.aspectRatio,
    fileSize: buffer.length,
  };
}

interface CiLocalChunkUploadSession {
  uploadId: string;
  ownerId: string;
  storedFileName: string;
  localFileName: string;
  destPath: string;
  receivedBytes: number;
  createdAt: number;
  updatedAt: number;
}

const ciChunkUploadSessions = new Map<string, CiLocalChunkUploadSession>();
const CI_CHUNK_MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB max per local video

function cleanupExpiredCiChunkUploads() {
  const cutoff = Date.now() - 30 * 60 * 1000;
  for (const [id, sess] of ciChunkUploadSessions.entries()) {
    if (sess.updatedAt < cutoff) {
      ciChunkUploadSessions.delete(id);
      try {
        if (fs.existsSync(sess.destPath)) fs.unlinkSync(sess.destPath);
      } catch {
        // ignore cleanup errors
      }
    }
  }
}

export function initCiLocalVideoChunkedUpload(
  ownerId: string,
  originalName: string,
  declaredFileSize?: number
): { uploadId: string; storedFileName: string; localFileName: string } {
  cleanupExpiredCiChunkUploads();
  if (
    typeof declaredFileSize === 'number' &&
    Number.isFinite(declaredFileSize) &&
    declaredFileSize > CI_CHUNK_MAX_FILE_BYTES
  ) {
    throw new Error('Dung lượng video vượt quá giới hạn tối đa 2 GB mỗi tệp.');
  }
  ensureCiMediaDir();
  const { storedFileName, localFileName } = buildSafeStoredMediaName(originalName);
  const destPath = path.resolve(CI_MEDIA_DIR, storedFileName);
  fs.writeFileSync(destPath, Buffer.alloc(0));
  const uploadId = generateCiId('ciup');
  const now = Date.now();
  ciChunkUploadSessions.set(uploadId, {
    uploadId,
    ownerId,
    storedFileName,
    localFileName,
    destPath,
    receivedBytes: 0,
    createdAt: now,
    updatedAt: now,
  });
  return { uploadId, storedFileName, localFileName };
}

export function appendCiLocalVideoUploadChunk(
  ownerId: string,
  uploadId: string,
  chunk: Buffer
): { receivedBytes: number } {
  const sess = ciChunkUploadSessions.get(uploadId);
  if (!sess || sess.ownerId !== ownerId) {
    throw new Error('Phiên tải lên không tồn tại hoặc đã hết hạn. Vui lòng thử tải lại.');
  }
  if (!chunk || chunk.byteLength === 0) {
    throw new Error('Đoạn dữ liệu tải lên bị rỗng.');
  }
  if (sess.receivedBytes + chunk.byteLength > CI_CHUNK_MAX_FILE_BYTES) {
    ciChunkUploadSessions.delete(uploadId);
    try {
      if (fs.existsSync(sess.destPath)) fs.unlinkSync(sess.destPath);
    } catch {
      // ignore
    }
    throw new Error('Dung lượng video vượt quá giới hạn tối đa 2 GB mỗi tệp.');
  }
  fs.appendFileSync(sess.destPath, chunk);
  sess.receivedBytes += chunk.byteLength;
  sess.updatedAt = Date.now();
  return { receivedBytes: sess.receivedBytes };
}

export async function completeCiLocalVideoChunkedUpload(
  ownerId: string,
  uploadId: string
): Promise<{
  storedFileName: string;
  mediaUrl: string;
  localFileName: string;
  durationSec: number | null;
  aspectRatio: CiAspectRatio;
  fileSize: number;
}> {
  const sess = ciChunkUploadSessions.get(uploadId);
  if (!sess || sess.ownerId !== ownerId) {
    throw new Error('Phiên tải lên không tồn tại hoặc đã hết hạn.');
  }
  ciChunkUploadSessions.delete(uploadId);
  if (!fs.existsSync(sess.destPath) || sess.receivedBytes <= 0) {
    try {
      if (fs.existsSync(sess.destPath)) fs.unlinkSync(sess.destPath);
    } catch {
      // ignore
    }
    throw new Error('Tệp video tải lên bị rỗng hoặc chưa hoàn chỉnh.');
  }
  const meta = await probeCiVideoMetadata(sess.destPath);
  return {
    storedFileName: sess.storedFileName,
    mediaUrl: `/api/v1/channel-intelligence/media/${encodeURIComponent(sess.storedFileName)}`,
    localFileName: sess.localFileName,
    durationSec: meta.durationSec,
    aspectRatio: meta.aspectRatio,
    fileSize: sess.receivedBytes,
  };
}

export function abortCiLocalVideoChunkedUpload(ownerId: string, uploadId: string): void {
  const sess = ciChunkUploadSessions.get(uploadId);
  if (!sess || sess.ownerId !== ownerId) return;
  ciChunkUploadSessions.delete(uploadId);
  try {
    if (fs.existsSync(sess.destPath)) fs.unlinkSync(sess.destPath);
  } catch {
    // ignore
  }
}

export async function copyLocalFileToCiMedia(
  sourceFilePath: string,
  originalName: string
): Promise<{
  storedFileName: string;
  destPath: string;
  mediaUrl: string;
  localFileName: string;
  durationSec: number | null;
  aspectRatio: CiAspectRatio;
  fileSize: number;
}> {
  if (!sourceFilePath || !fs.existsSync(sourceFilePath)) {
    throw new Error('Không tìm thấy tệp video đã tải về trên máy chủ.');
  }
  ensureCiMediaDir();
  const { storedFileName, localFileName } = buildSafeStoredMediaName(originalName);
  const destPath = path.resolve(CI_MEDIA_DIR, storedFileName);
  fs.copyFileSync(sourceFilePath, destPath);
  const stat = fs.statSync(destPath);
  const meta = await probeCiVideoMetadata(destPath);
  return {
    storedFileName,
    destPath,
    mediaUrl: `/api/v1/channel-intelligence/media/${encodeURIComponent(storedFileName)}`,
    localFileName,
    durationSec: meta.durationSec,
    aspectRatio: meta.aspectRatio,
    fileSize: stat.size,
  };
}

const ALLOWED_LOCAL_DISK_MEDIA_EXTS = new Set([
  '.mp4',
  '.mkv',
  '.webm',
  '.mov',
  '.avi',
  '.m4v',
  '.mp3',
  '.m4a',
]);

export function isAllowedLocalDiskVideoPath(rawPath: unknown): string | null {
  const raw = String(rawPath ?? '').trim();
  if (!raw || /[\r\n\0]/.test(raw)) return null;
  const resolved = path.resolve(raw);
  const ext = path.extname(resolved).toLowerCase();
  if (!ALLOWED_LOCAL_DISK_MEDIA_EXTS.has(ext)) return null;
  try {
    const stat = fs.statSync(resolved);
    return stat.isFile() && stat.size > 0 ? resolved : null;
  } catch {
    return null;
  }
}

export function getCiLocalFsCapabilities() {
  const home = os.homedir();
  const candidates = [
    { label: 'BiliBatch_Downloads', dir: path.join(home, 'Downloads', 'BiliBatch_Downloads') },
    { label: 'Downloads', dir: path.join(home, 'Downloads') },
    { label: 'Videos', dir: path.join(home, 'Videos') },
    { label: 'Desktop', dir: path.join(home, 'Desktop') },
    { label: 'Thư mục App', dir: process.cwd() },
  ];
  const quickDirs = candidates.filter((c) => {
    try {
      return fs.existsSync(c.dir) && fs.statSync(c.dir).isDirectory();
    } catch {
      return false;
    }
  });
  const drives: Array<{ label: string; dir: string }> = [];
  if (process.platform === 'win32') {
    for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
      const root = `${letter}:\\`;
      try {
        if (fs.existsSync(root)) drives.push({ label: `Ổ ${letter}:`, dir: root });
      } catch {
        // ignore unready drives
      }
    }
  } else {
    drives.push({ label: 'Root (/)', dir: '/' });
  }
  const defaultDir =
    quickDirs[0]?.dir || drives[0]?.dir || home || process.cwd();
  return {
    available: true,
    platform: process.platform,
    defaultDir,
    quickDirs,
    drives,
  };
}

export function browseCiLocalDirectory(rawDir?: string): {
  currentDir: string;
  parentDir: string | null;
  directories: Array<{ name: string; fullPath: string }>;
  files: Array<{
    name: string;
    fullPath: string;
    sizeBytes: number;
    modifiedAt: string;
    ext: string;
  }>;
} {
  const caps = getCiLocalFsCapabilities();
  const requested = String(rawDir || '').trim() || caps.defaultDir;
  const resolvedDir = path.resolve(requested);
  if (!fs.existsSync(resolvedDir) || !fs.statSync(resolvedDir).isDirectory()) {
    throw new Error(`Không tìm thấy thư mục: ${resolvedDir}`);
  }
  const parentResolved = path.dirname(resolvedDir);
  const parentDir = parentResolved && parentResolved !== resolvedDir ? parentResolved : null;

  const entries = fs.readdirSync(resolvedDir, { withFileTypes: true });
  const directories: Array<{ name: string; fullPath: string }> = [];
  const files: Array<{
    name: string;
    fullPath: string;
    sizeBytes: number;
    modifiedAt: string;
    ext: string;
  }> = [];

  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === '$RECYCLE.BIN' || entry.name === 'System Volume Information') {
      continue;
    }
    const fullPath = path.join(resolvedDir, entry.name);
    try {
      if (entry.isDirectory()) {
        directories.push({ name: entry.name, fullPath });
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (ALLOWED_LOCAL_DISK_MEDIA_EXTS.has(ext)) {
          const st = fs.statSync(fullPath);
          if (st.size > 0) {
            files.push({
              name: entry.name,
              fullPath,
              sizeBytes: st.size,
              modifiedAt: st.mtime.toISOString(),
              ext,
            });
          }
        }
      }
    } catch {
      // ignore unreadable entry
    }
  }

  directories.sort((a, b) => a.name.localeCompare(b.name));
  files.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));

  return {
    currentDir: resolvedDir,
    parentDir,
    directories: directories.slice(0, 200),
    files: files.slice(0, 400),
  };
}

export async function linkLocalDiskVideosToContent(params: {
  ownerId: string;
  projectId?: string | null;
  filePaths: string[];
  sourceModule?: CiContentSourceModule;
  targetPlatforms?: CiPlatformId[];
}): Promise<{ items: CiContentItem[]; errors: string[] }> {
  const pathsList = Array.isArray(params.filePaths) ? params.filePaths : [];
  if (pathsList.length === 0) {
    throw new Error('Vui lòng chọn ít nhất 1 tệp video trên máy tính.');
  }
  const project =
    params.projectId && String(params.projectId).trim()
      ? getCiProjectById(params.ownerId, String(params.projectId).trim())
      : null;
  const language = project?.primaryLanguage || 'Tiếng Việt';
  const platforms = normalizePlatforms(
    params.targetPlatforms,
    project?.platforms?.length ? project.platforms : ['youtube', 'tiktok']
  );
  const sourceModule: CiContentSourceModule = VALID_SOURCE_MODULES.has(
    params.sourceModule as CiContentSourceModule
  )
    ? (params.sourceModule as CiContentSourceModule)
    : 'manual';

  const createdItems: CiContentItem[] = [];
  const errors: string[] = [];

  for (let i = 0; i < pathsList.length; i++) {
    const rawPath = pathsList[i];
    const validPath = isAllowedLocalDiskVideoPath(rawPath);
    if (!validPath) {
      errors.push(`${path.basename(String(rawPath || '')) || rawPath}: Tệp không tồn tại hoặc không phải video hợp lệ.`);
      continue;
    }
    try {
      const baseName = path.basename(validPath);
      const cleanTitle =
        baseName
          .replace(/\.[^/.]+$/, '')
          .replace(/[_]+/g, ' ')
          .trim() || baseName;
      const meta = await probeCiVideoMetadata(validPath);
      const created = createContentItemValidated({
        ownerId: params.ownerId,
        projectId: project ? project.id : null,
        sourceModule,
        title: cleanTitle,
        aspectRatio: meta.aspectRatio,
        durationSec: meta.durationSec,
        language,
        targetPlatforms: platforms,
        mediaUrl: '/api/v1/channel-intelligence/media/pending',
        localFileName: baseName,
        localDiskPath: validPath,
        workflowStatus: 'approved',
      });
      const streamUrl = `/api/v1/channel-intelligence/content/${encodeURIComponent(created.id)}/local-stream`;
      const updated = updateCiContentItemRecord(params.ownerId, created.id, {
        mediaUrl: streamUrl,
      });
      createdItems.push(updated || { ...created, mediaUrl: streamUrl });
    } catch (err: any) {
      errors.push(`${path.basename(validPath)}: ${err?.message || 'Lỗi liên kết tệp'}`);
    }
  }

  return { items: createdItems, errors };
}

export function resolveContentLocalVideoFile(
  mediaUrl: string,
  localDiskPath?: string
): string | null {
  const direct = isAllowedLocalDiskVideoPath(localDiskPath);
  if (direct) return direct;

  const raw = String(mediaUrl || '').trim();
  if (!raw) return null;

  const allowedRoots = [
    path.resolve(process.cwd(), 'data'),
    path.resolve(process.cwd(), 'tmp'),
    path.resolve(process.cwd(), 'public', 'uploads'),
  ];

  let candidateRel = '';
  if (raw.startsWith('/api/v1/channel-intelligence/media/')) {
    const safeName = path.basename(
      decodeURIComponent(raw.replace('/api/v1/channel-intelligence/media/', ''))
    );
    candidateRel = path.join('data', 'ci_media', safeName);
  } else if (raw.startsWith('/api/derivative/file/')) {
    candidateRel = path.join(
      'data',
      'derivative',
      decodeURIComponent(raw.replace('/api/derivative/file/', ''))
    );
  } else if (raw.startsWith('/api/studio/file/')) {
    candidateRel = path.join(
      'data',
      'studio',
      decodeURIComponent(raw.replace('/api/studio/file/', ''))
    );
  } else if (raw.startsWith('/uploads/')) {
    candidateRel = path.join(
      'public',
      'uploads',
      decodeURIComponent(raw.replace('/uploads/', ''))
    );
  } else if (!/^https?:\/\//i.test(raw) && !raw.startsWith('/api/')) {
    candidateRel = raw.replace(/^\/+/, '');
  } else {
    return null;
  }

  const resolved = path.resolve(process.cwd(), candidateRel);
  const insideAllowed = allowedRoots.some(
    (root) => resolved === root || resolved.startsWith(root + path.sep)
  );
  if (!insideAllowed) return null;

  try {
    const stat = fs.statSync(resolved);
    return stat.isFile() && stat.size > 0 ? resolved : null;
  } catch {
    return null;
  }
}

export async function extractVideoKeyframes(
  filePath: string,
  durationSec: number | null
): Promise<Array<{ base64: string; mimeType: 'image/jpeg' }>> {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.mp3' || ext === '.m4a') {
    return [];
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-frames-'));
  const frames: Array<{ base64: string; mimeType: 'image/jpeg' }> = [];
  try {
    const dur = durationSec && durationSec > 0 ? durationSec : 20;
    const fractions = dur >= 12 ? [0.08, 0.34, 0.62, 0.86] : [0.15, 0.5, 0.82];
    for (let i = 0; i < fractions.length; i += 1) {
      const ts = Math.max(0.2, Math.round(dur * fractions[i] * 10) / 10);
      const outPath = path.join(tmpDir, `frame_${i}.jpg`);
      try {
        await execFileAsync(
          'ffmpeg',
          [
            '-y',
            '-ss',
            String(ts),
            '-i',
            filePath,
            '-frames:v',
            '1',
            '-vf',
            'scale=512:-2',
            '-q:v',
            '6',
            outPath,
          ],
          { timeout: 12_000 }
        );
        if (fs.existsSync(outPath)) {
          const bytes = fs.readFileSync(outPath);
          if (bytes.length > 0) {
            frames.push({ base64: bytes.toString('base64'), mimeType: 'image/jpeg' });
          }
        }
      } catch {
        // Skip individual frame extraction errors cleanly
      }
    }
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
  return frames;
}

export async function extractVideoSpeechTranscript(params: {
  filePath: string;
  durationSec: number | null;
  hintText?: string;
}): Promise<string> {
  try {
    const localStatus = await detectLocalAiStatus(undefined, false).catch(() => null);
    if (!localStatus?.fasterWhisperInstalled) return '';

    const ext = path.extname(params.filePath).toLowerCase();
    if (!['.mp4', '.mkv', '.webm', '.mov', '.avi', '.m4v', '.mp3', '.m4a'].includes(ext)) {
      return '';
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-asr-'));
    const wavPath = path.join(tmpDir, 'speech_16k.wav');
    try {
      const clipSec = Math.min(75, Math.max(15, params.durationSec || 60));
      await execFileAsync(
        'ffmpeg',
        [
          '-y',
          '-i',
          params.filePath,
          '-vn',
          '-t',
          String(clipSec),
          '-af',
          'highpass=f=90,lowpass=f=7600,dynaudnorm=f=150:g=13',
          '-ac',
          '1',
          '-ar',
          '16000',
          '-c:a',
          'pcm_s16le',
          wavPath,
        ],
        { timeout: 18_000 }
      );
      if (!fs.existsSync(wavPath) || fs.statSync(wavPath).size < 2000) {
        return '';
      }

      const hintIsChinese = /[\u4e00-\u9fff]/.test(params.hintText || '');
      const res = await Promise.race([
        transcribeAudioWithLocalWhisper({
          audioPath: wavPath,
          model: 'small',
          workDir: tmpDir,
          durationSec: clipSec,
          hintLanguage: hintIsChinese ? 'zh' : 'auto',
        }).catch(() => null),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 28_000)),
      ]);

      if (!res?.segments?.length) return '';
      const text = res.segments
        .map((s) => s.text)
        .filter(Boolean)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      return text.slice(0, 1400);
    } finally {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup
      }
    }
  } catch {
    return '';
  }
}

const BANNED_HASHTAGS = new Set([
  '#reup',
  '#reupload',
  '#copy',
  '#copied',
  '#clone',
  '#spam',
]);

export function sanitizePublicHashtags(
  input: unknown,
  fallbackTags: string[] = []
): string[] {
  const arr = Array.isArray(input) ? input : [];
  const cleaned = arr
    .map((t) => String(t || '').trim())
    .filter(Boolean)
    .map((t) => (t.startsWith('#') ? t : `#${t.replace(/\s+/g, '')}`))
    .filter((t) => t.length > 1 && !BANNED_HASHTAGS.has(t.toLowerCase()));
  if (cleaned.length > 0) {
    return Array.from(new Set(cleaned)).slice(0, 12);
  }
  return fallbackTags.filter((t) => !BANNED_HASHTAGS.has(t.toLowerCase())).slice(0, 10);
}

export function sanitizePublicDescription(raw: unknown): string {
  const lines = String(raw || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(
      (l) =>
        l &&
        !/^nguồn\s+tham\s+khảo\s*:/i.test(l) &&
        !/^thời\s+lượng\s*:/i.test(l) &&
        !/agent\s*0\d/i.test(l)
    );
  return lines.join('\n').trim().slice(0, 4500);
}

export function isMetadataRawOrFallback(
  title: string,
  description: string,
  hashtags: string[],
  targetLanguage = 'Tiếng Việt'
): boolean {
  const t = String(title || '').trim();
  const d = String(description || '').trim();
  const tagsLower = (hashtags || []).map((h) => h.toLowerCase());
  if (tagsLower.includes('#reup') || tagsLower.includes('#reupload')) return true;
  if (/^nguồn\s+tham\s+khảo\s*:/im.test(d) || /^thời\s+lượng\s*:/im.test(d)) return true;
  const wantsVietnamese = /việt|viet/i.test(targetLanguage);
  if (wantsVietnamese && /[\u4e00-\u9fff]{3,}/.test(t)) return true;
  if (!d || d === t) return true;
  return false;
}

export interface GeneratedVideoMetadataBundle {
  title: string;
  description: string;
  hashtags: string[];
  hook: string;
  scriptOutline: string;
  cta: string;
  platformCopy: Partial<Record<CiPlatformId, CiPlatformCopyVariant>>;
}

function buildCleanFallbackVideoMetadata(params: {
  rawTitle: string;
  existingIdea?: string;
  project?: CiProject | null;
  targetLanguage: string;
  targetPlatforms: CiPlatformId[];
}): GeneratedVideoMetadataBundle {
  const cleanedTitle =
    String(params.rawTitle || 'Video mới')
      .replace(/^\[[^\]]+\]\s*/g, '')
      .replace(/\(\d+\)\s*$/g, '')
      .trim()
      .slice(0, 110) || 'Video mới';

  const nicheSlug = params.project?.niche
    ? `#${params.project.niche
        .replace(/[^a-zA-Z0-9\u00C0-\u024F\u1E00-\u1EFF]+/g, '')
        .slice(0, 24)}`
    : '';
  const hashtags = sanitizePublicHashtags(
    [nicheSlug, '#chiaSe', '#cuocSong', '#cauChuyenHay', '#shorts'].filter(Boolean)
  );

  const isVi = /việt|viet/i.test(params.targetLanguage || 'Tiếng Việt');
  const description = sanitizePublicDescription(params.existingIdea) ||
    (isVi
      ? `${cleanedTitle}\n\nTheo dõi kênh để đón xem thêm nhiều nội dung giá trị và để lại bình luận cảm nhận của bạn bên dưới.`
      : `${cleanedTitle}\n\nFollow and share your thoughts in the comments below.`);
  const cta = isVi
    ? 'Bạn nghĩ sao về câu chuyện này? Hãy để lại bình luận bên dưới nhé!'
    : 'What do you think? Share your thoughts in the comments!';
  const hook = cleanedTitle.slice(0, 120);

  const platformCopy: Partial<Record<CiPlatformId, CiPlatformCopyVariant>> = {};
  for (const p of params.targetPlatforms) {
    platformCopy[p] = {
      title: cleanedTitle,
      description,
      hashtags,
      pinnedComment: cta,
      thumbnailConcept: `Khung hình biểu cảm rõ nét chủ đề: ${cleanedTitle.slice(0, 75)}`,
    };
  }
  return {
    title: cleanedTitle,
    description,
    hashtags,
    hook,
    scriptOutline: description,
    cta,
    platformCopy,
  };
}

export async function generateVideoMetadataWithAiMuse(params: {
  ownerId: string;
  project?: CiProject | null;
  memories?: CiMemoryRecord[];
  filePath?: string | null;
  durationSec?: number | null;
  aspectRatio: CiAspectRatio;
  rawTitle: string;
  existingIdea?: string;
  channelName?: string;
  sourceUrl?: string;
  targetLanguage: string;
  targetPlatforms: CiPlatformId[];
  customDirection?: string;
  labelPrefix?: string;
}): Promise<{
  aiAnalyzed: boolean;
  metadata: GeneratedVideoMetadataBundle;
  modelLabel: string;
  framesCount: number;
  hasTranscript: boolean;
  transcriptExcerpt: string;
  errorDetail?: string;
}> {
  const language = String(params.targetLanguage || params.project?.primaryLanguage || 'Tiếng Việt').trim();
  const memories = params.memories || [];
  const strategies = params.project ? listCiStrategies(params.ownerId, params.project.id) : [];
  const activeStrategy =
    strategies.find((s) => s.approvalStatus === 'approved') || strategies[0] || null;

  let keyframes: Array<{ base64: string; mimeType: 'image/jpeg' }> = [];
  let transcriptExcerpt = '';
  if (params.filePath && fs.existsSync(params.filePath)) {
    const [framesRes, transcriptRes] = await Promise.all([
      extractVideoKeyframes(params.filePath, params.durationSec ?? null),
      extractVideoSpeechTranscript({
        filePath: params.filePath,
        durationSec: params.durationSec ?? null,
        hintText: `${params.rawTitle} ${params.existingIdea || ''}`,
      }),
    ]);
    keyframes = framesRes;
    transcriptExcerpt = transcriptRes;
  }

  const fallbackMeta = buildCleanFallbackVideoMetadata({
    rawTitle: params.rawTitle,
    existingIdea: params.existingIdea,
    project: params.project,
    targetLanguage: language,
    targetPlatforms: params.targetPlatforms,
  });

  const frameAttachments = keyframes
    .slice(0, 3)
    .map((f) => `data:${f.mimeType};base64,${f.base64}`);

  const projectContext = params.project
    ? buildProjectContextBlock(params.project, memories)
    : '';
  const strategyLines = activeStrategy
    ? [
        `Định vị chiến lược kênh: ${activeStrategy.positioning}`,
        activeStrategy.contentPillars.length > 0
          ? `Trụ cột nội dung: ${activeStrategy.contentPillars.slice(0, 4).join(' | ')}`
          : '',
      ]
        .filter(Boolean)
        .join('\n')
    : '';

  const buildPromptText = (withImages: boolean) =>
    [
      `Bạn là chuyên gia biên tập nội dung & tối ưu SEO video đa nền tảng (${language}).`,
      withImages && frameAttachments.length > 0
        ? `Hãy quan sát kỹ ${frameAttachments.length} khung hình trích xuất từ đầu, giữa và cuối video kết hợp thông tin bên dưới để hiểu trọn vẹn nội dung thực tế.`
        : 'Hãy phân tích toàn bộ thông tin nội dung, lời thoại (nếu có) và bối cảnh dự án dưới đây để viết lại trọn bộ tiêu đề, mô tả và hashtag chuyên nghiệp.',
      '',
      '=== DỮ LIỆU VIDEO ĐẦU VÀO ===',
      `- Tiêu đề gốc / tên tệp: ${params.rawTitle}`,
      params.existingIdea ? `- Mô tả / ghi chú hiện có: ${params.existingIdea.slice(0, 1200)}` : '',
      transcriptExcerpt ? `- Lời thoại trích xuất từ video (ASR): "${transcriptExcerpt}"` : '',
      params.channelName ? `- Kênh tham khảo: ${params.channelName}` : '',
      params.sourceUrl ? `- URL tham khảo: ${params.sourceUrl}` : '',
      `- Khung hình: ${params.aspectRatio} | Thời lượng: ${params.durationSec ? `${params.durationSec} giây` : 'Chưa xác định'}`,
      `- Nền tảng mục tiêu: ${params.targetPlatforms.join(', ')}`,
      `- Ngôn ngữ đầu ra BẮT BUỘC: ${language}`,
      params.customDirection ? `- Yêu cầu biên tập thêm của người dùng: ${params.customDirection}` : '',
      projectContext ? `\n${projectContext}` : '',
      strategyLines ? `\n${strategyLines}` : '',
      '',
      '=== QUY TẮC CHẤT LƯỢNG BẮT BUỘC ===',
      `1. Dịch sạch và chuyển ngữ tự nhiên 100% tiêu đề/mô tả sang "${language}". TUYỆT ĐỐI KHÔNG để nguyên tiêu đề tiếng Trung/nước ngoài hoặc số tập thừa như "(34)".`,
      '2. Mô tả phải là văn phong tự nhiên dành cho NGƯỜI XEM (tóm tắt hấp dẫn diễn biến/thông điệp chính + câu hỏi tương tác). TUYỆT ĐỐI KHÔNG chèn dòng máy móc như "Nguồn tham khảo:", "Thời lượng:", "AGENT 08".',
      '3. TUYỆT ĐỐI CẤM dùng các hashtag rác hoặc vi phạm chính sách như #reup, #reupload, #copy.',
      '4. Tối ưu chuẩn từng nền tảng: YouTube (tiêu đề SEO <= 90 ký tự, mô tả có cấu trúc + từ khóa), TikTok (ngắn gọn bắt tai <= 120 ký tự), Facebook (gần gũi dễ chia sẻ).',
      '5. CHỈ trả về DUY NHẤT 1 đối tượng JSON thuần túy hợp lệ (không markdown, không văn bản ngoài JSON) theo mẫu:',
      '{',
      '  "title": "Tiêu đề chính hấp dẫn, tự nhiên bằng ngôn ngữ đích (<= 100 ký tự)",',
      '  "description": "Mô tả hoàn chỉnh thân thiện người xem (2 đoạn ngắn gọn, súc tích, không boilerplate)",',
      '  "hashtags": ["#hashtag1", "#hashtag2", "... (6-10 hashtag đúng ngách, cấm #reup)"],',
      '  "hook": "Câu mở đầu 3 giây đầu gây tò mò mạnh",',
      '  "scriptOutline": "Tóm tắt nội dung video theo 3 phần (Mở đầu - Diễn biến chính - Kết/Bài học)",',
      '  "cta": "Lời kêu gọi bình luận / theo dõi tự nhiên",',
      '  "youtube": { "title": "...", "description": "...", "hashtags": ["#..."], "pinnedComment": "...", "thumbnailConcept": "..." },',
      '  "tiktok": { "title": "...", "description": "...", "hashtags": ["#..."], "pinnedComment": "...", "thumbnailConcept": "..." },',
      '  "facebook": { "title": "...", "description": "...", "hashtags": ["#..."], "pinnedComment": "...", "thumbnailConcept": "..." }',
      '}',
    ]
      .filter(Boolean)
      .join('\n');

  const normalizeAiPayload = (rawText: string): GeneratedVideoMetadataBundle => {
    const parsed = parseLooseJsonObject<{
      title?: string;
      description?: string;
      hashtags?: string[];
      hook?: string;
      scriptOutline?: string;
      cta?: string;
      youtube?: CiPlatformCopyVariant;
      tiktok?: CiPlatformCopyVariant;
      facebook?: CiPlatformCopyVariant;
    }>(rawText);

    const mainTitle = String(parsed.title || '').trim().slice(0, 180) || fallbackMeta.title;
    const mainDesc = sanitizePublicDescription(parsed.description) || fallbackMeta.description;
    const mainTags = sanitizePublicHashtags(parsed.hashtags, fallbackMeta.hashtags);
    const mainCta = String(parsed.cta || '').trim().slice(0, 400) || fallbackMeta.cta;
    const mainHook = String(parsed.hook || '').trim().slice(0, 400) || mainTitle;
    const mainOutline =
      sanitizePublicDescription(parsed.scriptOutline) || mainDesc;

    const cleanVar = (v: CiPlatformCopyVariant | undefined, maxTitle: number): CiPlatformCopyVariant => ({
      title: (String(v?.title || mainTitle).trim() || mainTitle).slice(0, maxTitle),
      description: sanitizePublicDescription(v?.description) || mainDesc,
      hashtags: sanitizePublicHashtags(v?.hashtags, mainTags),
      pinnedComment: String(v?.pinnedComment || mainCta).trim().slice(0, 600),
      thumbnailConcept:
        String(v?.thumbnailConcept || '').trim().slice(0, 500) ||
        `Khung hình cảm xúc rõ nét: ${mainTitle.slice(0, 70)}`,
    });

    return {
      title: mainTitle,
      description: mainDesc,
      hashtags: mainTags,
      hook: mainHook,
      scriptOutline: mainOutline,
      cta: mainCta,
      platformCopy: {
        youtube: cleanVar(parsed.youtube, 100),
        tiktok: cleanVar(parsed.tiktok, 150),
        facebook: cleanVar(parsed.facebook, 220),
      },
    };
  };

  const label = `${params.labelPrefix || 'CI-07 Video Content Analysis'}: ${params.rawTitle.slice(0, 32)}`;
  const systemPrompt =
    'Bạn là chuyên gia biên tập video & SEO đa nền tảng. BẮT BUỘC chỉ trả về đúng 1 đối tượng JSON thuần túy hợp lệ, không kèm văn bản giải thích.';

  // Stage 1: AI Muse with keyframes + transcript
  try {
    console.log(
      `[${params.labelPrefix || 'CI-07 Video Content Analysis'}] Điều phối trực tiếp qua AI Muse (muse-spark, frames=${frameAttachments.length}, transcript=${transcriptExcerpt.length} chars)...`
    );
    const museRes = await chatWithMuse2ApiSparkFailover(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: buildPromptText(true) },
      ],
      {
        timeoutSec: 120,
        label,
        attachments: frameAttachments.length > 0 ? frameAttachments : undefined,
      }
    );
    return {
      aiAnalyzed: true,
      metadata: normalizeAiPayload(museRes.text),
      modelLabel: `muse-spark (AI Muse${museRes.accountLabel ? ` · ${museRes.accountLabel}` : ''})`,
      framesCount: frameAttachments.length,
      hasTranscript: Boolean(transcriptExcerpt),
      transcriptExcerpt,
    };
  } catch (errWithAttachments: any) {
    const firstErrMsg = String(errWithAttachments?.message || errWithAttachments || '');
    console.warn(
      `[CI Video Analysis] AI Muse (with attachments=${frameAttachments.length}) lỗi: ${firstErrMsg.slice(0, 180)}`
    );

    // Stage 2: If attachments caused the failure, retry AI Muse with transcript + context only (no attachments)
    if (frameAttachments.length > 0) {
      try {
        const museTextRes = await chatWithMuse2ApiSparkFailover(
          [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: buildPromptText(false) },
          ],
          {
            timeoutSec: 90,
            label: `${label} (text-retry)`,
          }
        );
        return {
          aiAnalyzed: true,
          metadata: normalizeAiPayload(museTextRes.text),
          modelLabel: `muse-spark (AI Muse${museTextRes.accountLabel ? ` · ${museTextRes.accountLabel}` : ''})`,
          framesCount: 0,
          hasTranscript: Boolean(transcriptExcerpt),
          transcriptExcerpt,
        };
      } catch (errTextOnly: any) {
        console.warn(
          `[CI Video Analysis] AI Muse text-retry cũng lỗi: ${String(errTextOnly?.message || errTextOnly).slice(0, 180)}`
        );
      }
    }

    // Stage 3: Local Ollama fallback if available (never Gemini)
    try {
      const localStatus = await detectLocalAiStatus(undefined, false);
      if (localStatus.ollamaReachable && localStatus.ollamaModels.length > 0) {
        const ollamaRes = await callLocalOllamaChat({
          systemPrompt,
          userPrompt: buildPromptText(true),
          jsonMode: true,
          imagesBase64: keyframes.slice(0, 3).map((k) => k.base64),
          timeoutMs: 90_000,
        });
        return {
          aiAnalyzed: true,
          metadata: normalizeAiPayload(ollamaRes.text),
          modelLabel: `Ollama (${ollamaRes.model})`,
          framesCount: keyframes.length,
          hasTranscript: Boolean(transcriptExcerpt),
          transcriptExcerpt,
        };
      }
    } catch (ollamaErr: any) {
      console.warn(
        `[CI Video Analysis] Ollama fallback lỗi: ${String(ollamaErr?.message || ollamaErr).slice(0, 160)}`
      );
    }

    return {
      aiAnalyzed: false,
      metadata: fallbackMeta,
      modelLabel: 'fallback',
      framesCount: keyframes.length,
      hasTranscript: Boolean(transcriptExcerpt),
      transcriptExcerpt,
      errorDetail: firstErrMsg,
    };
  }
}

export async function analyzeDownloadedVideoAndIngest(params: {
  ownerId: string;
  jobId: string;
  sourceFilePath: string;
  originalFileName: string;
  projectId?: string | null;
  sourceUrl?: string;
  rawTitle?: string;
  channelName?: string;
  targetLanguage?: string;
  targetPlatforms?: CiPlatformId[];
}): Promise<CiContentItem> {
  const dedupeKey = `${params.ownerId}:${params.jobId}`;
  const existingId = ingestedDownloadJobMap.get(dedupeKey);
  if (existingId) {
    const existingItem = getCiContentItemById(params.ownerId, existingId);
    if (existingItem) {
      return existingItem;
    }
  }

  let validProjectId: string | null = null;
  let project: CiProject | null = null;
  let memories: CiMemoryRecord[] = [];
  if (params.projectId && String(params.projectId).trim()) {
    const proj = getCiProjectById(params.ownerId, String(params.projectId).trim());
    if (proj) {
      validProjectId = proj.id;
      project = proj;
      memories = listCiMemories(params.ownerId, proj.id);
    }
  }

  // Persist downloaded file to data/ci_media immediately before download temp cleanup runs
  const savedMedia = await copyLocalFileToCiMedia(
    params.sourceFilePath,
    params.originalFileName || `batch_${params.jobId.slice(0, 8)}.mp4`
  );

  const targetPlatforms = normalizePlatforms(
    params.targetPlatforms,
    savedMedia.aspectRatio === '16:9' ? ['youtube', 'facebook'] : ['youtube', 'tiktok', 'facebook']
  );
  const language =
    String(params.targetLanguage || project?.primaryLanguage || 'Tiếng Việt').trim() ||
    'Tiếng Việt';
  const rawTitle = String(params.rawTitle || savedMedia.localFileName || 'Video mới tải về').trim();
  const channelName = String(params.channelName || '').trim();

  const analysis = await generateVideoMetadataWithAiMuse({
    ownerId: params.ownerId,
    project,
    memories,
    filePath: savedMedia.destPath,
    durationSec: savedMedia.durationSec,
    aspectRatio: savedMedia.aspectRatio,
    rawTitle,
    channelName,
    sourceUrl: params.sourceUrl,
    targetLanguage: language,
    targetPlatforms,
    labelPrefix: 'CI-07 Video Content Analysis',
  });

  const generated = analysis.metadata;

  const created = createContentItemValidated({
    ownerId: params.ownerId,
    projectId: validProjectId,
    sourceModule: 'batch_download',
    title: generated.title,
    workingIdea: [
      params.sourceUrl
        ? `Tải xuống từ ${channelName || 'kênh tham khảo'}: ${params.sourceUrl}`
        : `Tải xuống hàng loạt (${savedMedia.localFileName})`,
      analysis.transcriptExcerpt ? `Lời thoại gốc: ${analysis.transcriptExcerpt.slice(0, 400)}` : '',
    ]
      .filter(Boolean)
      .join('\n'),
    contentPillar: project?.niche || channelName || 'Tải xuống Hàng loạt',
    targetPlatforms,
    aspectRatio: savedMedia.aspectRatio,
    durationSec: savedMedia.durationSec,
    language,
    mediaUrl: savedMedia.mediaUrl,
    localFileName: savedMedia.localFileName,
    scriptHook: generated.hook,
    scriptOutline: generated.scriptOutline || generated.description,
    ctaText: generated.cta,
    workflowStatus: 'approved',
    platformCopy: generated.platformCopy,
    tags: generated.hashtags,
    notes: generated.description,
  });

  if (!analysis.aiAnalyzed) {
    updateCiContentItemRecord(params.ownerId, created.id, {
      trustMeta: {
        ...created.trustMeta,
        dataSource: 'user_input',
        confidenceScore: 45,
        analysisPeriod: 'Chưa phân tích sâu bằng AI (dùng thông tin thô)',
        limitations: [
          `Chưa phân tích được bằng AI Muse (${analysis.errorDetail || 'Muse2API chưa phản hồi'}). Hãy bấm "AI Phân tích Video & Viết Tiêu đề/Mô tả" trong CI-07 hoặc CI-09.`,
        ],
      },
    });
  } else {
    updateCiContentItemRecord(params.ownerId, created.id, {
      trustMeta: {
        ...created.trustMeta,
        dataSource: 'public_metadata',
        confidenceScore: analysis.hasTranscript ? 93 : analysis.framesCount > 0 ? 87 : 78,
        analysisPeriod: 'Phân tích AI Muse trực tiếp từ video tải xuống',
        limitations: [
          `Phân tích bởi ${analysis.modelLabel} (${analysis.framesCount} khung hình${analysis.hasTranscript ? ' + lời thoại Whisper' : ''}). Nên rà soát lại trước khi bấm Đăng tải.`,
        ],
      },
    });
    appendCiAuditLog({
      ownerId: params.ownerId,
      action: 'BATCH_DOWNLOAD_AI_ANALYZED',
      targetType: 'content_item',
      targetId: created.id,
      summary: `Tự động phân tích ${analysis.framesCount} khung hình video bằng ${analysis.modelLabel} và lưu vào CI-07 (${validProjectId || 'Chưa gán dự án'}).`,
    });
  }

  const finalItem = getCiContentItemById(params.ownerId, created.id) || created;
  ingestedDownloadJobMap.set(dedupeKey, finalItem.id);
  return finalItem;
}

export async function reanalyzeContentItemFromVideoWithAi(params: {
  ownerId: string;
  contentId: string;
  targetLanguage?: string;
  customDirection?: string;
}): Promise<CiContentItem> {
  const item = getCiContentItemById(params.ownerId, params.contentId);
  if (!item) {
    throw new Error('Không tìm thấy mục nội dung trong Thư viện CI-07.');
  }
  if (item.workflowStatus === 'published') {
    throw new Error('Video đã xuất bản, không thể ghi đè nội dung đã phát hành.');
  }

  const project = item.projectId ? getCiProjectById(params.ownerId, item.projectId) : null;
  const memories = project ? listCiMemories(params.ownerId, project.id) : [];
  const language = String(
    params.targetLanguage || item.language || project?.primaryLanguage || 'Tiếng Việt'
  ).trim();
  const localFilePath = resolveContentLocalVideoFile(item.mediaUrl, item.localDiskPath);

  let durationSec = item.durationSec;
  let aspectRatio = item.aspectRatio;
  if (localFilePath && (!durationSec || durationSec <= 0)) {
    const probed = await probeCiVideoMetadata(localFilePath);
    if (probed.durationSec) durationSec = probed.durationSec;
    aspectRatio = probed.aspectRatio;
  }

  const analysis = await generateVideoMetadataWithAiMuse({
    ownerId: params.ownerId,
    project,
    memories,
    filePath: localFilePath,
    durationSec,
    aspectRatio,
    rawTitle: item.title,
    existingIdea: [item.workingIdea, item.scriptOutline, item.notes].filter(Boolean).join('\n'),
    targetLanguage: language,
    targetPlatforms:
      item.targetPlatforms.length > 0 ? item.targetPlatforms : ['youtube', 'tiktok', 'facebook'],
    customDirection: params.customDirection,
    labelPrefix: 'CI-07 Re-Analyze Video',
  });

  if (!analysis.aiAnalyzed) {
    throw new Error(
      analysis.errorDetail ||
        'Không kết nối được AI Muse để phân tích video. Hãy kiểm tra tài khoản Muse2API trong Cài đặt.'
    );
  }

  const updated = updateCiContentItemRecord(params.ownerId, item.id, {
    title: analysis.metadata.title,
    notes: analysis.metadata.description,
    tags: analysis.metadata.hashtags,
    scriptHook: analysis.metadata.hook,
    scriptOutline: analysis.metadata.scriptOutline || analysis.metadata.description,
    ctaText: analysis.metadata.cta,
    language,
    durationSec,
    aspectRatio,
    platformCopy: {
      ...item.platformCopy,
      ...analysis.metadata.platformCopy,
    },
    trustMeta: {
      ...item.trustMeta,
      dataSource: localFilePath ? 'public_metadata' : 'estimated',
      confidenceScore: analysis.hasTranscript ? 93 : analysis.framesCount > 0 ? 87 : 78,
      analysisPeriod: 'Tái phân tích trực tiếp bằng AI Muse',
      limitations: [
        `Tái phân tích bởi ${analysis.modelLabel} (${analysis.framesCount} khung hình${analysis.hasTranscript ? ' + lời thoại Whisper' : ''}).`,
      ],
    },
  });

  if (!updated) {
    throw new Error('Không thể lưu kết quả phân tích video.');
  }

  appendCiAuditLog({
    ownerId: params.ownerId,
    action: 'CONTENT_VIDEO_AI_REANALYZED',
    targetType: 'content_item',
    targetId: updated.id,
    summary: `AI Muse tái phân tích video & viết lại tiêu đề/mô tả "${updated.title.slice(0, 80)}".`,
  });

  return updated;
}

