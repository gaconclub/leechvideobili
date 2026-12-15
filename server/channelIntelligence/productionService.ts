import path from 'path';
import { Type } from '@google/genai';
import type {
  CiAspectRatio,
  CiContentItem,
  CiContentQaCheckItem,
  CiContentQaReport,
  CiContentSourceModule,
  CiContentWorkflowStatus,
  CiPlatformCopyVariant,
  CiPlatformId,
} from '../../src/types/channelIntelligence';
import { callGeminiStructuredJson } from './aiOrchestratorService';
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

const VALID_PLATFORMS = new Set<CiPlatformId>(['youtube', 'tiktok', 'facebook']);
const VALID_SOURCE_MODULES = new Set<CiContentSourceModule>([
  'ai_plan',
  'studio',
  'derivative',
  'video_to_video',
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
  scriptHook?: string;
  scriptOutline?: string;
  ctaText?: string;
  workflowStatus?: CiContentWorkflowStatus;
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

  const workflowStatus: CiContentWorkflowStatus =
    params.workflowStatus &&
    VALID_WORKFLOW_STATUSES.has(params.workflowStatus) &&
    params.workflowStatus !== 'approved' &&
    params.workflowStatus !== 'published'
      ? params.workflowStatus
      : 'idea';

  const mediaUrl = validateSafeMediaUrl(params.mediaUrl, 'Đường dẫn video');
  const thumbnailUrl = validateSafeMediaUrl(params.thumbnailUrl, 'Đường dẫn ảnh bìa');
  const localFileName = sanitizeLocalFileName(params.localFileName);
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
    scriptHook: String(params.scriptHook || '').trim().slice(0, 600),
    scriptOutline: String(params.scriptOutline || '').trim().slice(0, 6000),
    ctaText: String(params.ctaText || '').trim().slice(0, 400),
    platformCopy: {},
    qaReport: null,
    workflowStatus,
    approvalStatus: workflowStatus === 'ready_for_review' ? 'pending_approval' : 'draft',
    approvedAt: null,
    rejectionReason: '',
    tags: Array.isArray(params.tags)
      ? params.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 20)
      : [],
    notes: String(params.notes || '').trim().slice(0, 2000),
    trustMeta: {
      dataSource: sourceModule === 'ai_plan' ? 'estimated' : 'user_input',
      confidenceScore: sourceModule === 'ai_plan' ? 75 : 95,
      dataCompleteness: mediaUrl || localFileName ? 85 : 55,
      sampleSize: 1,
      analysisPeriod: 'Khởi tạo trong thư viện nội dung',
      limitations: [
        sourceModule === 'ai_plan'
          ? 'Kế hoạch nội dung do AI đề xuất từ chiến lược dự án; cần người dùng rà soát trước khi sản xuất.'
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
  const language = String(params.targetLanguage || item.language || 'Tiếng Việt').trim();
  const platforms =
    Array.isArray(params.platforms) && params.platforms.length > 0
      ? normalizePlatforms(params.platforms)
      : item.targetPlatforms.length > 0
      ? item.targetPlatforms
      : (['youtube', 'tiktok', 'facebook'] as CiPlatformId[]);

  const prompt = [
    `Hãy tạo trọn gói Metadata đăng tải tối ưu riêng biệt cho từng nền tảng (${platforms.join(', ')}) bằng ngôn ngữ "${language}".`,
    project ? `- Dự án kênh: ${project.name} (Ngách: ${project.niche}, Thị trường: ${project.targetMarket})` : '',
    `- Tiêu đề làm việc: ${item.title}`,
    item.contentPillar ? `- Trụ cột nội dung: ${item.contentPillar}` : '',
    item.workingIdea ? `- Ý tưởng cốt lõi: ${item.workingIdea}` : '',
    item.scriptHook ? `- Hook 3 giây: ${item.scriptHook}` : '',
    item.scriptOutline ? `- Dàn ý kịch bản: ${item.scriptOutline.slice(0, 1800)}` : '',
    `- Tỷ lệ khung hình: ${item.aspectRatio} | Thời lượng: ${item.durationSec ? `${item.durationSec}s` : 'Chưa rõ'}`,
    '',
    'Quy chuẩn bắt buộc:',
    '- YouTube: Tiêu đề SEO rõ lợi ích (<= 70 ký tự lý tưởng), mô tả có cấu trúc rõ ràng + từ khóa tự nhiên, 5–8 hashtag chuẩn, ý tưởng thumbnail tương phản cao, bình luận ghim kéo thảo luận.',
    '- TikTok: Tiêu đề/caption ngắn gọn kích thích xem hết + thảo luận, 4–6 hashtag đúng ngách (không spam #fyp quá đà), bình luận ghim khơi gợi tranh luận nhẹ.',
    '- Facebook Reels/Video: Tiêu đề/mô tả tự nhiên thân thiện chia sẻ cộng đồng, 3–5 hashtag, bình luận ghim hỏi ý kiến người xem.',
    '- Tuyệt đối không giật tít sai sự thật hoặc vi phạm chính sách nền tảng.',
    '- Viết tự nhiên theo góc nhìn nhà sáng tạo nội dung; TUYỆT ĐỐI không nhắc tên hệ thống nội bộ hay mã agent (ví dụ "AGENT 08", "AI Agent") trong tiêu đề, mô tả hoặc hashtag.',
  ]
    .filter(Boolean)
    .join('\n');

  const platformVariantSchema = {
    type: Type.OBJECT,
    properties: {
      title: { type: Type.STRING },
      description: { type: Type.STRING },
      hashtags: { type: Type.ARRAY, items: { type: Type.STRING } },
      pinnedComment: { type: Type.STRING },
      thumbnailConcept: { type: Type.STRING },
    },
    required: ['title', 'description', 'hashtags', 'pinnedComment', 'thumbnailConcept'],
  };

  const responseSchema = {
    type: Type.OBJECT,
    properties: {
      refinedHook: { type: Type.STRING },
      refinedCta: { type: Type.STRING },
      youtube: platformVariantSchema,
      tiktok: platformVariantSchema,
      facebook: platformVariantSchema,
    },
    required: ['refinedHook', 'refinedCta', 'youtube', 'tiktok', 'facebook'],
  };

  const aiRes = await callGeminiStructuredJson<{
    refinedHook: string;
    refinedCta: string;
    youtube: CiPlatformCopyVariant;
    tiktok: CiPlatformCopyVariant;
    facebook: CiPlatformCopyVariant;
  }>({
    ownerId: params.ownerId,
    agent: 'PUBLISHING_MANAGER',
    systemInstruction: SPECIALIST_AGENT_PROMPTS.PUBLISHING_MANAGER,
    prompt,
    responseSchema,
    label: `CI-07 Packaging: ${item.title.slice(0, 36)}`,
  });

  const cleanVariant = (v?: CiPlatformCopyVariant): CiPlatformCopyVariant => ({
    title: String(v?.title || item.title).trim().slice(0, 200),
    description: String(v?.description || '').trim().slice(0, 5000),
    hashtags: Array.isArray(v?.hashtags)
      ? v.hashtags
          .map((h) => String(h).trim())
          .filter(Boolean)
          .map((h) => (h.startsWith('#') ? h : `#${h.replace(/\s+/g, '')}`))
          .slice(0, 15)
      : [],
    pinnedComment: String(v?.pinnedComment || '').trim().slice(0, 800),
    thumbnailConcept: String(v?.thumbnailConcept || '').trim().slice(0, 600),
  });

  const nextCopy: Partial<Record<CiPlatformId, CiPlatformCopyVariant>> = {
    ...item.platformCopy,
  };
  if (platforms.includes('youtube')) nextCopy.youtube = cleanVariant(aiRes.data.youtube);
  if (platforms.includes('tiktok')) nextCopy.tiktok = cleanVariant(aiRes.data.tiktok);
  if (platforms.includes('facebook')) nextCopy.facebook = cleanVariant(aiRes.data.facebook);

  const updated = updateCiContentItemRecord(params.ownerId, item.id, {
    language,
    scriptHook: item.scriptHook || String(aiRes.data.refinedHook || '').trim(),
    ctaText: item.ctaText || String(aiRes.data.refinedCta || '').trim(),
    platformCopy: nextCopy,
  });

  if (!updated) throw new Error('Không thể lưu gói metadata.');

  appendCiAuditLog({
    ownerId: params.ownerId,
    action: 'CONTENT_METADATA_PACKAGED',
    targetType: 'content_item',
    targetId: item.id,
    summary: `Tạo gói Metadata đa nền tảng (${platforms.join(', ')}) bằng ${aiRes.modelUsed} cho "${item.title}".`,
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
