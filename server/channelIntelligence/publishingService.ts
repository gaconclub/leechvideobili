import fs from 'fs';
import http from 'http';
import https from 'https';
import path from 'path';
import { Type } from '@google/genai';
import type {
  CiContentItem,
  CiPlatformId,
  CiPublishAiScheduleAdvice,
  CiPublishJob,
  CiPublishLogEntry,
  CiPublishPreflightCheck,
  CiPublishResumableSession,
  CiPublishScheduleMode,
  CiPublishUploadProgress,
  CiPublishVisibility,
  CiSocialAccount,
} from '../../src/types/channelIntelligence';
import { callGeminiStructuredJson } from './aiOrchestratorService';
import { buildProjectContextBlock, SPECIALIST_AGENT_PROMPTS } from './prompts';
import {
  generateVideoMetadataWithAiMuse,
  isMetadataRawOrFallback,
  resolveContentLocalVideoFile,
  sanitizePublicDescription,
  sanitizePublicHashtags,
} from './productionService';
import {
  getDecryptedSocialToken,
  refreshSocialAccountHealthOrToken,
} from './socialOAuthService';
import {
  addCiMemory,
  appendCiAuditLog,
  generateCiId,
  getCiContentItemById,
  getCiProjectById,
  getCiPublishJobById,
  getCiSocialAccountById,
  listAllDueScheduledPublishJobs,
  listCiMemories,
  recoverStalePublishingJobs,
  saveCiPublishJob,
  updateCiContentItemRecord,
} from './store';

const VALID_VISIBILITIES = new Set<CiPublishVisibility>(['public', 'unlisted', 'private']);

const PLATFORM_TITLE_LIMITS: Record<CiPlatformId, number> = {
  youtube: 100,
  tiktok: 150,
  facebook: 255,
};

function makePublishLog(
  level: CiPublishLogEntry['level'],
  event: string,
  message: string
): CiPublishLogEntry {
  return {
    id: generateCiId('plog'),
    timestamp: new Date().toISOString(),
    level,
    event,
    message,
  };
}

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

/**
 * Resolves a local video media path strictly within allowed GaConPro output roots.
 * Prevents path traversal outside project media directories.
 */
const ALLOWED_LOCAL_MEDIA_EXTS = new Set([
  '.mp4',
  '.mkv',
  '.webm',
  '.mov',
  '.avi',
  '.m4v',
  '.mp3',
  '.m4a',
]);

function resolveAllowedLocalVideoFile(mediaUrl: string, localDiskPath?: string): string | null {
  const directDisk = String(localDiskPath || '').trim();
  if (directDisk && !/[\r\n\0]/.test(directDisk)) {
    const resolvedDirect = path.resolve(directDisk);
    const ext = path.extname(resolvedDirect).toLowerCase();
    if (ALLOWED_LOCAL_MEDIA_EXTS.has(ext)) {
      try {
        const stat = fs.statSync(resolvedDirect);
        if (stat.isFile() && stat.size > 0) {
          return resolvedDirect;
        }
      } catch {
        // fall through to mediaUrl resolution
      }
    }
  }

  const raw = String(mediaUrl || '').trim();
  if (!raw) return null;

  const allowedRoots = [
    path.resolve(process.cwd(), 'data'),
    path.resolve(process.cwd(), 'tmp'),
    path.resolve(process.cwd(), 'public', 'uploads'),
  ];

  // Map known GaConPro relative API preview URLs to local storage safely
  let candidateRel = '';
  if (raw.startsWith('/api/v1/channel-intelligence/media/')) {
    const safeName = path.basename(decodeURIComponent(raw.replace('/api/v1/channel-intelligence/media/', '')));
    candidateRel = path.join('data', 'ci_media', safeName);
  } else if (raw.startsWith('/api/derivative/file/')) {
    candidateRel = path.join('data', 'derivative', decodeURIComponent(raw.replace('/api/derivative/file/', '')));
  } else if (raw.startsWith('/api/studio/file/')) {
    candidateRel = path.join('data', 'studio', decodeURIComponent(raw.replace('/api/studio/file/', '')));
  } else if (raw.startsWith('/uploads/')) {
    candidateRel = path.join('public', 'uploads', decodeURIComponent(raw.replace('/uploads/', '')));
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
    if (stat.isFile() && stat.size > 0) {
      return resolved;
    }
  } catch {
    return null;
  }
  return null;
}

function isValidPublicMediaUrl(mediaUrl: string): boolean {
  const raw = String(mediaUrl || '').trim();
  if (!/^https:\/\//i.test(raw)) return false;
  try {
    const parsed = new URL(raw);
    return !isPrivateOrBlockedHostname(parsed.hostname);
  } catch {
    return false;
  }
}

export function evaluatePublishPreflight(params: {
  ownerId: string;
  job: CiPublishJob;
  content: CiContentItem | null;
  account: CiSocialAccount | null;
}): { passed: boolean; checks: CiPublishPreflightCheck[] } {
  const checks: CiPublishPreflightCheck[] = [];
  const { job, content, account, ownerId } = params;

  // 1. Linked content approval check
  if (!content) {
    checks.push({
      code: 'CONTENT_APPROVED',
      label: 'Nội dung CI-07 đã phê duyệt',
      status: 'fail',
      detail: 'Không tìm thấy nội dung gốc trong Thư viện video (CI-07).',
    });
  } else if (content.approvalStatus !== 'approved') {
    checks.push({
      code: 'CONTENT_APPROVED',
      label: 'Nội dung CI-07 đã phê duyệt',
      status: 'fail',
      detail: `Video đang ở trạng thái "${content.approvalStatus}". Phải phê duyệt ở CI-07 trước khi đăng tải.`,
    });
  } else {
    checks.push({
      code: 'CONTENT_APPROVED',
      label: 'Nội dung CI-07 đã phê duyệt',
      status: 'pass',
      detail: `Video "${content.title.slice(0, 60)}" đã được phê duyệt hợp lệ.`,
    });
  }

  // 2. Video media source check
  const localFile = content
    ? resolveAllowedLocalVideoFile(content.mediaUrl, content.localDiskPath)
    : null;
  const publicUrlOk = content ? isValidPublicMediaUrl(content.mediaUrl) : false;
  if (localFile) {
    const sizeMb = (fs.statSync(localFile).size / (1024 * 1024)).toFixed(2);
    checks.push({
      code: 'MEDIA_SOURCE',
      label: 'Tệp video đầu ra sẵn sàng',
      status: 'pass',
      detail: `Tệp cục bộ hợp lệ (${sizeMb} MB) sẵn sàng tải lên nền tảng.`,
    });
  } else if (publicUrlOk) {
    checks.push({
      code: 'MEDIA_SOURCE',
      label: 'Tệp video đầu ra sẵn sàng',
      status: 'pass',
      detail: 'Đường dẫn HTTPS công khai hợp lệ cho video đầu ra.',
    });
  } else if (content?.mediaUrl?.startsWith('/api/')) {
    checks.push({
      code: 'MEDIA_SOURCE',
      label: 'Tệp video đầu ra sẵn sàng',
      status: 'warn',
      detail:
        'Video đang liên kết qua route xem trước cục bộ; cần tệp MP4 thực tế trong thư mục xuất bản khi bấm Đăng ngay.',
    });
  } else {
    checks.push({
      code: 'MEDIA_SOURCE',
      label: 'Tệp video đầu ra sẵn sàng',
      status: 'fail',
      detail: 'Chưa có tệp video MP4 hoặc URL video HTTPS hợp lệ trên mục nội dung CI-07.',
    });
  }

  // 3. Social account & OAuth token check
  if (!account) {
    checks.push({
      code: 'ACCOUNT_OAUTH',
      label: 'Tài khoản MXH & Token OAuth',
      status: 'fail',
      detail: 'Không tìm thấy tài khoản đích trong CI-08.',
    });
  } else if (account.status === 'expired' || account.status === 'revoked' || account.status === 'error') {
    checks.push({
      code: 'ACCOUNT_OAUTH',
      label: 'Tài khoản MXH & Token OAuth',
      status: 'fail',
      detail: `Tài khoản "${account.displayName}" đang ở trạng thái "${account.status}". ${account.lastError || 'Cần kết nối lại OAuth ở CI-08.'}`,
    });
  } else {
    const token = getDecryptedSocialToken(ownerId, account.id);
    if (!token) {
      checks.push({
        code: 'ACCOUNT_OAUTH',
        label: 'Tài khoản MXH & Token OAuth',
        status: 'fail',
        detail: 'Không tìm thấy OAuth access token mã hóa trên máy chủ. Vui lòng kết nối lại tài khoản.',
      });
    } else if (account.status === 'expiring_soon') {
      checks.push({
        code: 'ACCOUNT_OAUTH',
        label: 'Tài khoản MXH & Token OAuth',
        status: 'warn',
        detail: `Tài khoản "${account.displayName}" sắp hết hạn token — nên làm mới trước giờ đăng.`,
      });
    } else {
      checks.push({
        code: 'ACCOUNT_OAUTH',
        label: 'Tài khoản MXH & Token OAuth',
        status: 'pass',
        detail: `Kết nối OAuth hoạt động tốt (${account.displayName} · ${account.platform.toUpperCase()}).`,
      });
    }
  }

  // 4. Platform metadata compliance check
  const maxTitleLen = PLATFORM_TITLE_LIMITS[job.platform];
  const titleLen = job.publishTitle.trim().length;
  const project = job.projectId ? getCiProjectById(ownerId, job.projectId) : null;
  const targetLang = content?.language || project?.primaryLanguage || 'Tiếng Việt';
  const rawOrFallbackMeta = isMetadataRawOrFallback(
    job.publishTitle,
    job.publishDescription,
    job.publishHashtags,
    targetLang
  );
  if (titleLen === 0) {
    checks.push({
      code: 'METADATA_TITLE',
      label: 'Tiêu đề & Metadata nền tảng',
      status: 'fail',
      detail: 'Thiếu tiêu đề đăng tải cho bài viết.',
    });
  } else if (titleLen > maxTitleLen) {
    checks.push({
      code: 'METADATA_TITLE',
      label: 'Tiêu đề & Metadata nền tảng',
      status: 'fail',
      detail: `Tiêu đề dài ${titleLen} ký tự, vượt giới hạn ${maxTitleLen} ký tự của ${job.platform.toUpperCase()}.`,
    });
  } else if (!job.publishDescription.trim()) {
    checks.push({
      code: 'METADATA_TITLE',
      label: 'Tiêu đề & Metadata nền tảng',
      status: 'warn',
      detail: `Tiêu đề đạt chuẩn (${titleLen}/${maxTitleLen} ký tự), nhưng mô tả đang trống.`,
    });
  } else if (rawOrFallbackMeta) {
    checks.push({
      code: 'METADATA_TITLE',
      label: 'Tiêu đề & Metadata nền tảng',
      status: 'warn',
      detail: `Metadata còn thô / chưa bản địa hóa (${titleLen}/${maxTitleLen}). Nên bấm "AI Phân tích Video & Viết lại" trước khi đăng.`,
    });
  } else {
    checks.push({
      code: 'METADATA_TITLE',
      label: 'Tiêu đề & Metadata nền tảng',
      status: 'pass',
      detail: `Tiêu đề (${titleLen}/${maxTitleLen}), mô tả và ${job.publishHashtags.length} hashtag đạt chuẩn xuất bản.`,
    });
  }

  // 5. Schedule time & mode validity
  const scheduleMode: CiPublishScheduleMode =
    job.scheduleMode === 'platform_native' ? 'platform_native' : 'server_queue';
  if (job.scheduledAt) {
    const ms = Date.parse(job.scheduledAt);
    if (!Number.isFinite(ms)) {
      checks.push({
        code: 'SCHEDULE_TIME',
        label: 'Thời gian lên lịch',
        status: 'fail',
        detail: 'Định dạng thời gian hẹn đăng không hợp lệ.',
      });
    } else if (scheduleMode === 'platform_native') {
      const leadMs = ms - Date.now();
      if (job.platform === 'tiktok') {
        checks.push({
          code: 'SCHEDULE_TIME',
          label: 'Thời gian lên lịch',
          status: 'warn',
          detail:
            'TikTok API không hỗ trợ đẩy lịch sẵn khi tắt máy; hệ thống sẽ tự đăng theo hàng đợi máy chủ.',
        });
      } else if (leadMs < 10 * 60 * 1000) {
        checks.push({
          code: 'SCHEDULE_TIME',
          label: 'Thời gian lên lịch',
          status: 'warn',
          detail:
            'Lên lịch trực tiếp trên YouTube/Facebook cần cách hiện tại ít nhất 10–15 phút. Nếu cận giờ, hãy dùng Hàng đợi máy chủ.',
        });
      } else if (job.platform === 'facebook' && leadMs > 30 * 24 * 60 * 60 * 1000) {
        checks.push({
          code: 'SCHEDULE_TIME',
          label: 'Thời gian lên lịch',
          status: 'fail',
          detail: 'Facebook Page API chỉ cho phép hẹn lịch tối đa trước 30 ngày.',
        });
      } else {
        checks.push({
          code: 'SCHEDULE_TIME',
          label: 'Thời gian lên lịch',
          status: 'pass',
          detail: `Đẩy lịch trực tiếp lên ${job.platform.toUpperCase()} (${new Date(ms).toLocaleString('vi-VN')}) — tắt máy vẫn tự đăng.`,
        });
      }
    } else {
      checks.push({
        code: 'SCHEDULE_TIME',
        label: 'Thời gian lên lịch',
        status: 'pass',
        detail: `Hàng đợi máy chủ tự động đăng lúc ${new Date(ms).toLocaleString('vi-VN')} (chạy ngầm khi đóng trình duyệt, yêu cầu máy chủ hoạt động).`,
      });
    }
  } else {
    checks.push({
      code: 'SCHEDULE_TIME',
      label: 'Thời gian lên lịch',
      status: 'pass',
      detail: 'Chế độ đăng thủ công ngay sau khi người dùng xác nhận.',
    });
  }

  const passed = checks.every((c) => c.status !== 'fail');
  return { passed, checks };
}

function normalizeScheduleMode(
  mode: CiPublishScheduleMode | undefined,
  platform: CiPlatformId,
  scheduledAt: string | null
): CiPublishScheduleMode {
  if (!scheduledAt) return 'server_queue';
  if (mode === 'platform_native' && (platform === 'youtube' || platform === 'facebook')) {
    return 'platform_native';
  }
  return 'server_queue';
}

export function createPublishJobValidated(params: {
  ownerId: string;
  contentItemId: string;
  socialAccountId: string;
  visibility?: CiPublishVisibility;
  publishTitle?: string;
  publishDescription?: string;
  publishHashtags?: string[];
  pinnedComment?: string;
  scheduledAt?: string | null;
  scheduleMode?: CiPublishScheduleMode;
}): CiPublishJob {
  const content = getCiContentItemById(params.ownerId, params.contentItemId);
  if (!content) {
    throw new Error('Không tìm thấy video trong Thư viện nội dung (CI-07).');
  }
  if (content.approvalStatus !== 'approved') {
    throw new Error(
      'Chỉ có thể tạo lệnh đăng tải cho video đã được phê duyệt (Approved) tại CI-07.'
    );
  }

  const account = getCiSocialAccountById(params.ownerId, params.socialAccountId);
  if (!account) {
    throw new Error('Không tìm thấy tài khoản mạng xã hội đích (CI-08).');
  }

  const variant = content.platformCopy?.[account.platform];
  const rawTitle = (params.publishTitle || variant?.title || content.title || '').trim();
  if (!rawTitle) {
    throw new Error('Vui lòng nhập tiêu đề đăng tải.');
  }
  const rawDescription =
    typeof params.publishDescription === 'string'
      ? params.publishDescription.trim()
      : sanitizePublicDescription(
          variant?.description || content.notes || content.scriptOutline || ''
        );
  const hashtags = sanitizePublicHashtags(
    Array.isArray(params.publishHashtags)
      ? params.publishHashtags
      : Array.isArray(variant?.hashtags) && variant.hashtags.length > 0
        ? variant.hashtags
        : content.tags || []
  );
  const pinnedComment =
    typeof params.pinnedComment === 'string'
      ? params.pinnedComment.trim().slice(0, 500)
      : (variant?.pinnedComment || content.ctaText || '').trim().slice(0, 500);

  const visibility: CiPublishVisibility =
    params.visibility && VALID_VISIBILITIES.has(params.visibility)
      ? params.visibility
      : 'public';

  let scheduledAt: string | null = null;
  if (params.scheduledAt && String(params.scheduledAt).trim()) {
    const parsed = Date.parse(String(params.scheduledAt));
    if (!Number.isFinite(parsed)) {
      throw new Error('Thời gian hẹn đăng không đúng định dạng ngày giờ.');
    }
    scheduledAt = new Date(parsed).toISOString();
  }

  const scheduleMode = normalizeScheduleMode(params.scheduleMode, account.platform, scheduledAt);
  const nowIso = new Date().toISOString();
  const job: CiPublishJob = {
    id: generateCiId('pub'),
    ownerId: params.ownerId,
    projectId: content.projectId || account.projectId || null,
    contentItemId: content.id,
    contentTitle: content.title,
    socialAccountId: account.id,
    socialAccountName: account.displayName,
    platform: account.platform,
    visibility,
    publishTitle: rawTitle.slice(0, 300),
    publishDescription: rawDescription.slice(0, 5000),
    publishHashtags: hashtags,
    pinnedComment,
    scheduledAt,
    scheduleMode,
    scheduledOnPlatform: false,
    status: 'awaiting_confirmation',
    preflightPassed: false,
    preflightChecks: [],
    aiAdvice: null,
    confirmedByUser: false,
    confirmedAt: null,
    confirmationNote: '',
    externalPostId: '',
    externalPostUrl: '',
    publishedAt: null,
    lastError: '',
    retryCount: 0,
    publishLogs: [
      makePublishLog(
        'info',
        'JOB_CREATED',
        `Khởi tạo lệnh đăng tải lên ${account.platform.toUpperCase()} (${account.displayName}) — đang chờ người dùng xác nhận.`
      ),
    ],
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  const preflight = evaluatePublishPreflight({
    ownerId: params.ownerId,
    job,
    content,
    account,
  });
  job.preflightPassed = preflight.passed;
  job.preflightChecks = preflight.checks;

  saveCiPublishJob(job);
  appendCiAuditLog({
    ownerId: params.ownerId,
    action: 'PUBLISH_JOB_CREATED',
    targetType: 'publish_job',
    targetId: job.id,
    summary: `Tạo lệnh đăng tải "${job.publishTitle.slice(0, 80)}" lên ${job.platform.toUpperCase()} (${account.displayName}).`,
  });
  return job;
}

export function updatePublishJobValidated(
  ownerId: string,
  jobId: string,
  patch: Partial<{
    visibility?: CiPublishVisibility;
    publishTitle?: string;
    publishDescription?: string;
    publishHashtags?: string[];
    pinnedComment?: string;
    scheduledAt?: string | null;
    scheduleMode?: CiPublishScheduleMode;
  }>
): CiPublishJob {
  const existing = getCiPublishJobById(ownerId, jobId);
  if (!existing) {
    throw new Error('Không tìm thấy lệnh đăng tải.');
  }
  if (existing.status === 'published' || existing.status === 'publishing') {
    throw new Error('Không thể chỉnh sửa lệnh đăng đang chạy hoặc đã xuất bản.');
  }

  let nextScheduledAt = existing.scheduledAt;
  if (patch.scheduledAt !== undefined) {
    if (!patch.scheduledAt) {
      nextScheduledAt = null;
    } else {
      const ms = Date.parse(patch.scheduledAt);
      if (!Number.isFinite(ms)) {
        throw new Error('Thời gian hẹn đăng không hợp lệ.');
      }
      nextScheduledAt = new Date(ms).toISOString();
    }
  }

  const nextScheduleMode = normalizeScheduleMode(
    patch.scheduleMode !== undefined ? patch.scheduleMode : existing.scheduleMode,
    existing.platform,
    nextScheduledAt
  );

  // Editing metadata/schedule resets explicit user confirmation so user must re-confirm final payload!
  const updated: CiPublishJob = {
    ...existing,
    visibility:
      patch.visibility && VALID_VISIBILITIES.has(patch.visibility)
        ? patch.visibility
        : existing.visibility,
    publishTitle:
      typeof patch.publishTitle === 'string' && patch.publishTitle.trim()
        ? patch.publishTitle.trim().slice(0, 300)
        : existing.publishTitle,
    publishDescription:
      typeof patch.publishDescription === 'string'
        ? patch.publishDescription.trim().slice(0, 5000)
        : existing.publishDescription,
    publishHashtags: Array.isArray(patch.publishHashtags)
      ? patch.publishHashtags.map((h) => String(h).trim()).filter(Boolean).slice(0, 20)
      : existing.publishHashtags,
    pinnedComment:
      typeof patch.pinnedComment === 'string'
        ? patch.pinnedComment.trim().slice(0, 500)
        : existing.pinnedComment,
    scheduledAt: nextScheduledAt,
    scheduleMode: nextScheduleMode,
    confirmedByUser: false,
    confirmedAt: null,
    status: existing.status === 'cancelled' ? 'cancelled' : 'awaiting_confirmation',
    publishLogs: [
      makePublishLog(
        'info',
        'JOB_UPDATED',
        'Cập nhật metadata/lịch đăng — yêu cầu xác nhận lại trước khi xuất bản.'
      ),
      ...existing.publishLogs,
    ].slice(0, 40),
    updatedAt: new Date().toISOString(),
  };

  const content = getCiContentItemById(ownerId, updated.contentItemId);
  const account = getCiSocialAccountById(ownerId, updated.socialAccountId);
  const preflight = evaluatePublishPreflight({ ownerId, job: updated, content, account });
  updated.preflightPassed = preflight.passed;
  updated.preflightChecks = preflight.checks;

  saveCiPublishJob(updated);
  return updated;
}

export function runPublishJobPreflight(ownerId: string, jobId: string): CiPublishJob {
  const existing = getCiPublishJobById(ownerId, jobId);
  if (!existing) {
    throw new Error('Không tìm thấy lệnh đăng tải.');
  }
  const content = getCiContentItemById(ownerId, existing.contentItemId);
  const account = getCiSocialAccountById(ownerId, existing.socialAccountId);
  const preflight = evaluatePublishPreflight({ ownerId, job: existing, content, account });

  const updated: CiPublishJob = {
    ...existing,
    preflightPassed: preflight.passed,
    preflightChecks: preflight.checks,
    publishLogs: [
      makePublishLog(
        preflight.passed ? 'success' : 'warn',
        'PREFLIGHT_CHECK',
        preflight.passed
          ? 'Kiểm tra tiền xuất bản đạt 100% điều kiện.'
          : `Kiểm tra tiền xuất bản phát hiện ${preflight.checks.filter((c) => c.status === 'fail').length} lỗi cần khắc phục.`
      ),
      ...existing.publishLogs,
    ].slice(0, 40),
    updatedAt: new Date().toISOString(),
  };
  saveCiPublishJob(updated);
  return updated;
}

export async function generatePublishScheduleAdviceWithAi(
  ownerId: string,
  jobId: string
): Promise<CiPublishJob> {
  const existing = getCiPublishJobById(ownerId, jobId);
  if (!existing) {
    throw new Error('Không tìm thấy lệnh đăng tải.');
  }

  const content = getCiContentItemById(ownerId, existing.contentItemId);
  const project = existing.projectId ? getCiProjectById(ownerId, existing.projectId) : null;
  const projectBlock = project
    ? buildProjectContextBlock(project, listCiMemories(ownerId, project.id))
    : 'Chưa gắn dự án cụ thể.';

  const nowIso = new Date().toISOString();
  const prompt = `
Ngữ cảnh dự án:
${projectBlock}

Thông tin lệnh đăng tải cần tư vấn:
- Nền tảng: ${existing.platform.toUpperCase()}
- Tài khoản đích: ${existing.socialAccountName}
- Tiêu đề dự kiến: ${existing.publishTitle}
- Mô tả dự kiến: ${existing.publishDescription || '(trống)'}
- Hashtag: ${existing.publishHashtags.join(' ') || '(chưa có)'}
- Tỷ lệ khung hình: ${content?.aspectRatio || '9:16'}
- Chế độ hiển thị: ${existing.visibility}
- Thời điểm hiện tại (UTC ISO): ${nowIso}

Hãy tư vấn bằng tiếng Việt:
1. Khung giờ đăng tối ưu tiếp theo (recommendedWindowIso dạng ISO-8601 trong 72h tới và recommendedWindowLabel dễ hiểu theo giờ VN/thị trường mục tiêu).
2. Lý do ngắn gọn dựa trên hành vi người xem nền tảng.
3. 2–4 gợi ý tối ưu tiêu đề/mô tả/hashtag trước khi bấm đăng.
4. 2–3 điểm kiểm tra chính sách nền tảng cần lưu ý.
`;

  const responseSchema = {
    type: Type.OBJECT,
    properties: {
      recommendedWindowIso: { type: Type.STRING },
      recommendedWindowLabel: { type: Type.STRING },
      rationale: { type: Type.STRING },
      metadataSuggestions: { type: Type.ARRAY, items: { type: Type.STRING } },
      policyChecks: { type: Type.ARRAY, items: { type: Type.STRING } },
    },
    required: [
      'recommendedWindowIso',
      'recommendedWindowLabel',
      'rationale',
      'metadataSuggestions',
      'policyChecks',
    ],
  };

  const { data, modelUsed } = await callGeminiStructuredJson<{
    recommendedWindowIso: string;
    recommendedWindowLabel: string;
    rationale: string;
    metadataSuggestions: string[];
    policyChecks: string[];
  }>({
    ownerId,
    agent: 'PUBLISHING_MANAGER',
    systemInstruction: SPECIALIST_AGENT_PROMPTS.PUBLISHING_MANAGER,
    prompt,
    responseSchema,
    label: `CI-09 Schedule Advice: ${existing.platform}`,
  });

  const validIso = Number.isFinite(Date.parse(data.recommendedWindowIso))
    ? new Date(data.recommendedWindowIso).toISOString()
    : new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString();

  const advice: CiPublishAiScheduleAdvice = {
    recommendedWindowIso: validIso,
    recommendedWindowLabel: String(data.recommendedWindowLabel || 'Khung giờ cao điểm tối nay'),
    rationale: String(data.rationale || ''),
    metadataSuggestions: Array.isArray(data.metadataSuggestions)
      ? data.metadataSuggestions.map(String).slice(0, 6)
      : [],
    policyChecks: Array.isArray(data.policyChecks) ? data.policyChecks.map(String).slice(0, 6) : [],
    generatedAt: new Date().toISOString(),
    modelUsed,
  };

  const updated: CiPublishJob = {
    ...existing,
    aiAdvice: advice,
    publishLogs: [
      makePublishLog(
        'info',
        'AI_SCHEDULE_ADVICE',
        `Publishing Manager AI đề xuất khung giờ: ${advice.recommendedWindowLabel}.`
      ),
      ...existing.publishLogs,
    ].slice(0, 40),
    updatedAt: new Date().toISOString(),
  };
  saveCiPublishJob(updated);
  return updated;
}

export async function rewritePublishJobMetadataWithAi(params: {
  ownerId: string;
  jobId: string;
  targetLanguage?: string;
  customDirection?: string;
}): Promise<CiPublishJob> {
  const existing = getCiPublishJobById(params.ownerId, params.jobId);
  if (!existing) {
    throw new Error('Không tìm thấy lệnh đăng tải.');
  }
  if (existing.status === 'published' || existing.status === 'publishing') {
    throw new Error('Không thể chỉnh sửa lệnh đăng đang chạy hoặc đã xuất bản.');
  }

  const content = getCiContentItemById(params.ownerId, existing.contentItemId);
  const project = existing.projectId
    ? getCiProjectById(params.ownerId, existing.projectId)
    : content?.projectId
      ? getCiProjectById(params.ownerId, content.projectId)
      : null;
  const memories = project ? listCiMemories(params.ownerId, project.id) : [];
  const language = String(
    params.targetLanguage || content?.language || project?.primaryLanguage || 'Tiếng Việt'
  ).trim();
  const localVideoPath = content
    ? resolveContentLocalVideoFile(content.mediaUrl, content.localDiskPath)
    : null;

  const analysis = await generateVideoMetadataWithAiMuse({
    ownerId: params.ownerId,
    project,
    memories,
    filePath: localVideoPath,
    durationSec: content?.durationSec ?? null,
    aspectRatio: content?.aspectRatio || '9:16',
    rawTitle: existing.publishTitle || content?.title || 'Video mới',
    existingIdea: [
      content?.workingIdea,
      content?.scriptOutline,
      content?.notes,
      existing.publishDescription,
    ]
      .filter(Boolean)
      .join('\n'),
    targetLanguage: language,
    targetPlatforms: Array.from(
      new Set<CiPlatformId>([
        existing.platform,
        ...(content?.targetPlatforms || ['youtube', 'tiktok', 'facebook']),
      ])
    ),
    customDirection: params.customDirection,
    labelPrefix: `CI-09 Rewrite (${existing.platform.toUpperCase()})`,
  });

  if (!analysis.aiAnalyzed) {
    throw new Error(
      analysis.errorDetail ||
        'Không kết nối được AI Muse để viết lại tiêu đề/mô tả. Hãy kiểm tra kết nối Muse2API trong Cài đặt.'
    );
  }

  const variant = analysis.metadata.platformCopy[existing.platform];
  const maxTitle = PLATFORM_TITLE_LIMITS[existing.platform] || 100;
  const nextTitle = String(variant?.title || analysis.metadata.title || existing.publishTitle)
    .trim()
    .slice(0, maxTitle);
  const nextDesc =
    sanitizePublicDescription(variant?.description || analysis.metadata.description) ||
    existing.publishDescription;
  const nextTags = sanitizePublicHashtags(
    variant?.hashtags?.length ? variant.hashtags : analysis.metadata.hashtags
  );
  const nextPinned = String(
    variant?.pinnedComment || analysis.metadata.cta || existing.pinnedComment || ''
  )
    .trim()
    .slice(0, 500);

  const account = getCiSocialAccountById(params.ownerId, existing.socialAccountId);
  const updated: CiPublishJob = {
    ...existing,
    publishTitle: nextTitle,
    publishDescription: nextDesc,
    publishHashtags: nextTags,
    pinnedComment: nextPinned,
    confirmedByUser: false,
    confirmedAt: null,
    status: existing.status === 'cancelled' ? 'cancelled' : 'awaiting_confirmation',
    publishLogs: [
      makePublishLog(
        'success',
        'AI_METADATA_REWRITTEN',
        `AI Muse (${analysis.modelLabel}) đã phân tích video${analysis.framesCount > 0 ? ` (${analysis.framesCount} khung hình)` : ''} và tối ưu lại tiêu đề, mô tả & hashtag.`
      ),
      ...existing.publishLogs,
    ].slice(0, 40),
    updatedAt: new Date().toISOString(),
  };

  if (content && content.workflowStatus !== 'published') {
    const contentLooksRaw = isMetadataRawOrFallback(
      content.title,
      content.notes,
      content.tags,
      language
    );
    updateCiContentItemRecord(params.ownerId, content.id, {
      language,
      ...(contentLooksRaw
        ? {
            title: analysis.metadata.title,
            notes: analysis.metadata.description,
            tags: analysis.metadata.hashtags,
            scriptHook: analysis.metadata.hook,
            scriptOutline: analysis.metadata.scriptOutline || analysis.metadata.description,
            ctaText: analysis.metadata.cta,
          }
        : {}),
      platformCopy: {
        ...content.platformCopy,
        ...analysis.metadata.platformCopy,
      },
      trustMeta: {
        ...content.trustMeta,
        dataSource: localVideoPath ? 'public_metadata' : 'estimated',
        confidenceScore: Math.max(content.trustMeta.confidenceScore || 75, analysis.hasTranscript ? 93 : 87),
        analysisPeriod: 'Tối ưu trực tiếp bằng AI Muse tại CI-09',
        limitations: [
          `Cập nhật bởi ${analysis.modelLabel} (${analysis.framesCount} khung hình${analysis.hasTranscript ? ' + lời thoại Whisper' : ''}).`,
        ],
      },
    });
  }

  const preflight = evaluatePublishPreflight({ ownerId: params.ownerId, job: updated, content, account });
  updated.preflightPassed = preflight.passed;
  updated.preflightChecks = preflight.checks;
  saveCiPublishJob(updated);

  appendCiAuditLog({
    ownerId: params.ownerId,
    action: 'PUBLISH_JOB_AI_REWRITTEN',
    targetType: 'publish_job',
    targetId: updated.id,
    summary: `AI Muse tối ưu tiêu đề/mô tả lệnh đăng "${updated.publishTitle.slice(0, 80)}" (${updated.platform.toUpperCase()}).`,
  });

  return updated;
}

export function confirmPublishJob(params: {
  ownerId: string;
  jobId: string;
  confirmedByUser: boolean;
  confirmationNote?: string;
}): CiPublishJob {
  if (params.confirmedByUser !== true) {
    throw new Error('Bắt buộc có xác nhận chủ động (confirmedByUser = true) từ người dùng.');
  }

  const existing = getCiPublishJobById(params.ownerId, params.jobId);
  if (!existing) {
    throw new Error('Không tìm thấy lệnh đăng tải.');
  }
  if (existing.status === 'published') {
    throw new Error('Lệnh đăng này đã được xuất bản thành công.');
  }
  if (existing.status === 'cancelled') {
    throw new Error('Lệnh đăng đã bị hủy, không thể xác nhận.');
  }

  const content = getCiContentItemById(params.ownerId, existing.contentItemId);
  const account = getCiSocialAccountById(params.ownerId, existing.socialAccountId);
  const preflight = evaluatePublishPreflight({
    ownerId: params.ownerId,
    job: existing,
    content,
    account,
  });

  // Block confirmation if content isn't approved or title is invalid
  const blockingFails = preflight.checks.filter(
    (c) => c.status === 'fail' && (c.code === 'CONTENT_APPROVED' || c.code === 'METADATA_TITLE')
  );
  if (blockingFails.length > 0) {
    throw new Error(blockingFails[0].detail);
  }

  const nowIso = new Date().toISOString();
  const note = String(params.confirmationNote || 'Người dùng đã kiểm tra và xác nhận đăng tải.').trim().slice(0, 300);

  const updated: CiPublishJob = {
    ...existing,
    status: 'scheduled',
    preflightPassed: preflight.passed,
    preflightChecks: preflight.checks,
    confirmedByUser: true,
    confirmedAt: nowIso,
    confirmationNote: note,
    lastError: '',
    publishLogs: [
      makePublishLog(
        'success',
        'USER_CONFIRMED',
        `Người dùng đã xác nhận xuất bản (${note}). Sẵn sàng đăng lên ${existing.platform.toUpperCase()}.`
      ),
      ...existing.publishLogs,
    ].slice(0, 40),
    updatedAt: nowIso,
  };
  saveCiPublishJob(updated);

  if (content && content.workflowStatus === 'approved') {
    updateCiContentItemRecord(params.ownerId, content.id, { workflowStatus: 'scheduled' });
  }

  if (updated.projectId) {
    addCiMemory({
      ownerId: params.ownerId,
      projectId: updated.projectId,
      memoryType: 'decision_memory',
      title: `Xác nhận đăng tải: ${updated.publishTitle.slice(0, 100)}`,
      summary: `Phê duyệt đăng lên ${updated.platform.toUpperCase()} (${updated.socialAccountName}), chế độ ${updated.visibility}${updated.scheduledAt ? `, hẹn giờ ${updated.scheduledAt}` : ', đăng ngay'}.`,
      source: `publish_confirm:${updated.id}`,
      dataSourceType: 'user_input',
      confidence: 100,
      verifiedStatus: 'verified',
    });
  }

  appendCiAuditLog({
    ownerId: params.ownerId,
    action: 'PUBLISH_JOB_CONFIRMED',
    targetType: 'publish_job',
    targetId: updated.id,
    summary: `Người dùng xác nhận lệnh đăng "${updated.publishTitle.slice(0, 80)}" lên ${updated.platform.toUpperCase()}.`,
  });

  return updated;
}

export function cancelPublishJob(ownerId: string, jobId: string): CiPublishJob {
  const existing = getCiPublishJobById(ownerId, jobId);
  if (!existing) {
    throw new Error('Không tìm thấy lệnh đăng tải.');
  }
  if (existing.status === 'published') {
    throw new Error('Không thể hủy lệnh đăng đã xuất bản thành công.');
  }
  const nowIso = new Date().toISOString();
  const updated: CiPublishJob = {
    ...existing,
    status: 'cancelled',
    publishLogs: [
      makePublishLog('warn', 'JOB_CANCELLED', 'Người dùng đã hủy lệnh đăng tải.'),
      ...existing.publishLogs,
    ].slice(0, 40),
    updatedAt: nowIso,
  };
  saveCiPublishJob(updated);
  appendCiAuditLog({
    ownerId,
    action: 'PUBLISH_JOB_CANCELLED',
    targetType: 'publish_job',
    targetId: updated.id,
    summary: `Hủy lệnh đăng tải "${updated.publishTitle.slice(0, 80)}".`,
  });
  return updated;
}

// Persistent Keep-Alive HTTPS agent for stable multi-gigabyte YouTube uploads.
// Idle sockets are flushed on stalls/errors so degraded TCP connections are never reused.
const youtubeUploadHttpsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 20_000,
  maxSockets: 2,
  maxFreeSockets: 1,
});

const youtubeUploadHttpAgent = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 20_000,
  maxSockets: 2,
  maxFreeSockets: 1,
});

// Prefer IPv4 on dual-stack home Wi-Fi / ISP routers where IPv6 upload peering often stalls;
// automatically falls back to dual-stack if the environment does not support IPv4.
let preferIpv4ForYouTubeUpload = true;

function destroyIdleUploadSockets(): void {
  const destroyFree = (agent: http.Agent) => {
    const freeSockets = (agent as any).freeSockets as Record<string, any[]> | undefined;
    if (!freeSockets) return;
    for (const sockets of Object.values(freeSockets)) {
      if (!Array.isArray(sockets)) continue;
      for (const sock of sockets) {
        try {
          sock?.destroy?.();
        } catch {
          // non-fatal
        }
      }
    }
  };
  destroyFree(youtubeUploadHttpsAgent);
  destroyFree(youtubeUploadHttpAgent);
}

// In-memory live progress overlay so 1-2s UI polling gets smooth byte-level speed/ETA without disk thrashing
const liveUploadProgressMap = new Map<string, CiPublishUploadProgress>();
const activePublishExecutionMap = new Map<string, Promise<CiPublishJob>>();

export function attachLivePublishProgress(job: CiPublishJob): CiPublishJob {
  if (job.status !== 'publishing') return job;
  const live = liveUploadProgressMap.get(job.id);
  if (!live) return job;
  return {
    ...job,
    uploadProgress: live,
  };
}

export function attachLivePublishProgressList(jobs: CiPublishJob[]): CiPublishJob[] {
  if (liveUploadProgressMap.size === 0) return jobs;
  return jobs.map((job) => attachLivePublishProgress(job));
}

function detectVideoMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.mov') return 'video/quicktime';
  if (ext === '.webm') return 'video/webm';
  if (ext === '.mkv') return 'video/x-matroska';
  if (ext === '.avi') return 'video/x-msvideo';
  if (ext === '.m4v') return 'video/x-m4v';
  return 'video/mp4';
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableUploadFailure(err: unknown): boolean {
  const name = String((err as any)?.name || '');
  const code = String((err as any)?.code || '').toUpperCase();
  const msg = String((err as any)?.message || '').toLowerCase();
  return (
    name === 'TimeoutError' ||
    name === 'AbortError' ||
    code === 'ESTALLED' ||
    code === 'ECONNRESET' ||
    code === 'ETIMEDOUT' ||
    code === 'EPIPE' ||
    code === 'EAI_AGAIN' ||
    code === 'ENOTFOUND' ||
    code === 'ECONNABORTED' ||
    code === 'ERR_SOCKET_TIMEOUT' ||
    code === 'EADDRNOTAVAIL' ||
    code === 'ENETUNREACH' ||
    code === 'EAFNOSUPPORT' ||
    msg.includes('timeout') ||
    msg.includes('aborted') ||
    msg.includes('stalled') ||
    msg.includes('nghẽn') ||
    msg.includes('econnreset') ||
    msg.includes('etimedout') ||
    msg.includes('epipe') ||
    msg.includes('eai_again') ||
    msg.includes('socket') ||
    msg.includes('hang up') ||
    msg.includes('fetch failed') ||
    msg.includes('network')
  );
}

function parseResumableRangeNextOffset(rangeHeader: string | null | undefined): number | null {
  if (!rangeHeader) return null;
  const match = /bytes=\d+-(\d+)/i.exec(rangeHeader);
  if (!match) return null;
  const lastByte = Number(match[1]);
  return Number.isFinite(lastByte) && lastByte >= 0 ? lastByte + 1 : null;
}

interface StreamPutResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  bodyText: string;
}

function streamChunkPutHttps(params: {
  uploadUrl: string;
  accessToken: string;
  localFilePath: string;
  mimeType: string;
  offset: number;
  chunkLength: number;
  totalSize: number;
  inactivityTimeoutMs?: number;
  responseTimeoutMs?: number;
  stallMinBytesPerSec?: number;
  stallGraceMs?: number;
  stallTriggerMs?: number;
  onBytesSent?: (bytesSentInChunk: number) => void;
}): Promise<StreamPutResult> {
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(params.uploadUrl);
    const isHttps = parsedUrl.protocol === 'https:';
    const transport = isHttps ? https : http;
    const endByte = params.offset + params.chunkLength - 1;
    const inactivityMs = params.inactivityTimeoutMs ?? 30_000;
    const responseTimeoutMs = params.responseTimeoutMs ?? 45_000;
    const stallMinBytesPerSec = params.stallMinBytesPerSec ?? 35 * 1024; // 35 KB/s
    const stallGraceMs = params.stallGraceMs ?? 10_000;
    const stallTriggerMs = params.stallTriggerMs ?? 15_000;

    let settled = false;
    let responseStarted = false;
    let waitingForDrain = false;
    let streamEnded = false;
    let bytesSubmittedToReq = 0;

    let activeSocket: import('net').Socket | null = null;
    let initialSocketBytesWritten = 0;
    let lastWireDelta = 0;
    let lastWireActivityAt = Date.now();
    let requestBodyFinishedAt: number | null = null;
    let lowSpeedSinceAt: number | null = null;
    const chunkStartedAt = Date.now();
    const wireSamples: Array<{ at: number; bytes: number }> = [{ at: chunkStartedAt, bytes: 0 }];

    let monitorInterval: ReturnType<typeof setInterval> | null = null;
    let readStream: fs.ReadStream | null = null;
    let req: http.ClientRequest | null = null;

    const cleanup = () => {
      if (monitorInterval) {
        clearInterval(monitorInterval);
        monitorInterval = null;
      }
      if (readStream && !readStream.destroyed) {
        readStream.destroy();
      }
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      const errCode = String((err as any)?.code || '').toUpperCase();
      if (
        preferIpv4ForYouTubeUpload &&
        (errCode === 'EADDRNOTAVAIL' ||
          errCode === 'ENETUNREACH' ||
          errCode === 'EAFNOSUPPORT' ||
          errCode === 'ENOTFOUND')
      ) {
        preferIpv4ForYouTubeUpload = false;
      }
      // Always destroy the underlying socket on error/stall so a poisoned TCP connection
      // is never returned to the Keep-Alive agent pool.
      try {
        activeSocket?.destroy();
      } catch {
        // non-fatal
      }
      if (req && !req.destroyed) {
        req.destroy(err);
      }
      reject(err);
    };

    const getRealWireBodyBytes = (): { wireDelta: number; bodyBytes: number } => {
      if (!activeSocket) return { wireDelta: 0, bodyBytes: 0 };
      const wireDelta = Math.max(0, activeSocket.bytesWritten - initialSocketBytesWritten);
      // Subtract ~512B HTTP header/TLS framing overhead and cap by submitted disk bytes & chunkLength
      const estimated = Math.max(0, wireDelta - 512);
      const bodyBytes = Math.min(params.chunkLength, bytesSubmittedToReq, estimated);
      return { wireDelta, bodyBytes };
    };

    req = transport.request(
      {
        protocol: parsedUrl.protocol,
        hostname: parsedUrl.hostname,
        port: parsedUrl.port ? Number(parsedUrl.port) : isHttps ? 443 : 80,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method: 'PUT',
        agent: isHttps ? youtubeUploadHttpsAgent : youtubeUploadHttpAgent,
        family: preferIpv4ForYouTubeUpload ? 4 : undefined,
        headers: {
          Authorization: `Bearer ${params.accessToken}`,
          'Content-Type': params.mimeType,
          'Content-Length': String(params.chunkLength),
          'Content-Range': `bytes ${params.offset}-${endByte}/${params.totalSize}`,
          Connection: 'keep-alive',
        },
      },
      (res) => {
        responseStarted = true;
        lastWireActivityAt = Date.now();
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => {
          lastWireActivityAt = Date.now();
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            bodyText: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', (err) => fail(err));
      }
    );

    req.on('socket', (socket) => {
      activeSocket = socket;
      initialSocketBytesWritten = socket.bytesWritten;
      lastWireDelta = 0;
      lastWireActivityAt = Date.now();
      try {
        // Disable Nagle to avoid 40-200ms Delayed ACK stalls with TLS records on Wi-Fi;
        // our 64 KiB writes already fill full 1460-byte TCP MSS packets.
        socket.setNoDelay(true);
        socket.setKeepAlive(true, 15_000);
      } catch {
        // non-fatal
      }
    });

    req.on('error', (err) => fail(err));

    // Monitor actual wire progress every 500 ms so UI progress reflects real network transmission
    // (never local NVMe-to-RAM buffering) and stalled TCP sockets are recycled automatically.
    monitorInterval = setInterval(() => {
      if (settled) return;
      const now = Date.now();

      if (responseStarted) {
        if (now - lastWireActivityAt >= responseTimeoutMs) {
          const timeoutErr = new Error(
            `YouTube phản hồi chậm quá ${Math.round(responseTimeoutMs / 1000)} giây sau khi nhận gói dữ liệu.`
          );
          (timeoutErr as any).code = 'ETIMEDOUT';
          fail(timeoutErr);
        }
        return;
      }

      const { wireDelta, bodyBytes } = getRealWireBodyBytes();
      if (wireDelta > lastWireDelta) {
        lastWireDelta = wireDelta;
        lastWireActivityAt = now;
        if (params.onBytesSent && bodyBytes > 0) {
          params.onBytesSent(bodyBytes);
        }
      }

      // 1. Complete idle timeout (zero wire bytes moved)
      const idleLimitMs = requestBodyFinishedAt !== null ? responseTimeoutMs : inactivityMs;
      const idleBaseAt =
        requestBodyFinishedAt !== null
          ? Math.max(lastWireActivityAt, requestBodyFinishedAt)
          : lastWireActivityAt;
      if (now - idleBaseAt >= idleLimitMs) {
        const timeoutErr = new Error(
          `Không có dữ liệu truyền qua mạng trong ${Math.round(idleLimitMs / 1000)} giây (socket timeout).`
        );
        (timeoutErr as any).code = 'ETIMEDOUT';
        fail(timeoutErr);
        return;
      }

      // 2. Proactive TCP stall detector: recycle poisoned sockets stuck at a few KB/s on Wi-Fi
      wireSamples.push({ at: now, bytes: wireDelta });
      while (wireSamples.length > 2 && now - wireSamples[0].at > 10_000) {
        wireSamples.shift();
      }

      const stillTransmittingBody =
        requestBodyFinishedAt === null &&
        req !== null &&
        !req.writableEnded &&
        bodyBytes < params.chunkLength;

      if (stillTransmittingBody && now - chunkStartedAt >= stallGraceMs && wireSamples.length >= 2) {
        const oldest = wireSamples[0];
        const windowSec = (now - oldest.at) / 1000;
        if (windowSec >= 7.5) {
          const rollingBps = Math.max(0, wireDelta - oldest.bytes) / windowSec;
          if (rollingBps < stallMinBytesPerSec) {
            if (lowSpeedSinceAt === null) {
              lowSpeedSinceAt = now;
            } else if (now - lowSpeedSinceAt >= stallTriggerMs) {
              const stallErr = new Error(
                `Tốc độ kết nối TCP bị nghẽn xuống còn ${(rollingBps / 1024).toFixed(0)} KB/s, đang tự động mở kết nối mới.`
              );
              (stallErr as any).code = 'ESTALLED';
              fail(stallErr);
              return;
            }
          } else {
            lowSpeedSinceAt = null;
          }
        }
      }
    }, 500);

    // Strict manual backpressure pump (64 KiB read chunks + req.write/drain pacing).
    // Never combines .on('data') with .pipe(), keeping Node's user-space write buffer tiny
    // so NVMe reads cannot flood the Wi-Fi driver queue and trigger TCP bufferbloat.
    readStream = fs.createReadStream(params.localFilePath, {
      start: params.offset,
      end: endByte,
      highWaterMark: 64 * 1024,
    });

    const pump = () => {
      if (settled || waitingForDrain || !readStream || !req || req.destroyed) return;
      while (!settled && !waitingForDrain) {
        const chunk = readStream.read() as Buffer | null;
        if (chunk === null) break;
        bytesSubmittedToReq += chunk.length;
        const canContinue = req.write(chunk);
        if (!canContinue) {
          waitingForDrain = true;
          req.once('drain', () => {
            waitingForDrain = false;
            pump();
          });
          return;
        }
      }
      if (streamEnded && !waitingForDrain && !req.writableEnded && !req.destroyed) {
        requestBodyFinishedAt = Date.now();
        req.end();
      }
    };

    readStream.on('readable', pump);
    readStream.on('end', () => {
      streamEnded = true;
      if (!waitingForDrain && req && !req.writableEnded && !req.destroyed) {
        requestBodyFinishedAt = Date.now();
        req.end();
      }
    });
    readStream.on('error', (err) => fail(err));
  });
}

async function probeYouTubeUploadOffset(params: {
  uploadUrl: string;
  accessToken: string;
  totalSize: number;
}): Promise<{ status: number; nextOffset: number | null; bodyJson: any }> {
  const probeRes = await fetch(params.uploadUrl, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${params.accessToken}`,
      'Content-Length': '0',
      'Content-Range': `bytes */${params.totalSize}`,
    },
    signal: AbortSignal.timeout(30_000),
  });
  const bodyJson: any =
    probeRes.status === 200 || probeRes.status === 201
      ? await probeRes.json().catch(() => ({}))
      : {};
  const nextOffset =
    probeRes.status === 308
      ? parseResumableRangeNextOffset(probeRes.headers.get('range')) ?? 0
      : null;
  return { status: probeRes.status, nextOffset, bodyJson };
}

async function initYouTubeResumableSession(params: {
  accessToken: string;
  totalSize: number;
  mimeType: string;
  initBody: string;
}): Promise<string> {
  let lastInitError = '';
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const initRes = await fetch(
        'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${params.accessToken}`,
            'Content-Type': 'application/json; charset=UTF-8',
            'X-Upload-Content-Length': String(params.totalSize),
            'X-Upload-Content-Type': params.mimeType,
          },
          body: params.initBody,
          signal: AbortSignal.timeout(45_000),
        }
      );

      if (initRes.ok) {
        const uploadUrl = initRes.headers.get('location');
        if (!uploadUrl) {
          throw new Error('YouTube API không trả về resumable upload Location header.');
        }
        return uploadUrl;
      }

      const errText = await initRes.text().catch(() => '');
      lastInitError = `YouTube API từ chối khởi tạo upload (${initRes.status}): ${errText.slice(0, 300)}`;
      if ((initRes.status >= 500 || initRes.status === 429 || initRes.status === 408) && attempt < 4) {
        await sleepMs(attempt * 2000);
        continue;
      }
      throw new Error(lastInitError);
    } catch (err: any) {
      lastInitError = String(err?.message || 'Lỗi kết nối khi khởi tạo phiên tải lên YouTube.');
      if (isRetryableUploadFailure(err) && attempt < 4) {
        await sleepMs(attempt * 2000);
        continue;
      }
      throw new Error(lastInitError);
    }
  }
  throw new Error(lastInitError || 'Không khởi tạo được phiên tải lên YouTube.');
}

async function uploadToYouTubeReal(params: {
  accessToken: string;
  localFilePath: string;
  job: CiPublishJob;
  refreshAccessToken?: () => Promise<string | null>;
  onSessionCreated?: (session: CiPublishResumableSession) => void;
  onSessionResumed?: (resumedOffsetBytes: number, totalSize: number) => void;
  onProgress?: (info: {
    uploadedBytes: number;
    totalBytes: number;
    speedBytesPerSec: number;
    etaSeconds: number | null;
    resumedFromBytes?: number;
  }) => void;
}): Promise<{ externalPostId: string; externalPostUrl: string; scheduledOnPlatform?: boolean }> {
  const stat = fs.statSync(params.localFilePath);
  const totalSize = stat.size;
  const fileMtimeMs = Math.trunc(stat.mtimeMs);
  if (!Number.isFinite(totalSize) || totalSize <= 0) {
    throw new Error('Tệp video cục bộ rỗng (0 byte), không thể tải lên YouTube.');
  }

  const mimeType = detectVideoMimeType(params.localFilePath);
  const fullDesc = [
    params.job.publishDescription,
    params.job.publishHashtags.length > 0 ? params.job.publishHashtags.join(' ') : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  const schedMs = params.job.scheduledAt ? Date.parse(params.job.scheduledAt) : NaN;
  const useNativeSchedule =
    params.job.scheduleMode === 'platform_native' &&
    Number.isFinite(schedMs) &&
    schedMs > Date.now() + 2 * 60 * 1000;

  const statusPayload: Record<string, unknown> = useNativeSchedule
    ? {
        // YouTube Data API v3 requires privacyStatus: 'private' when publishAt is set
        privacyStatus: 'private',
        publishAt: new Date(schedMs).toISOString(),
        selfDeclaredMadeForKids: false,
      }
    : {
        privacyStatus: params.job.visibility,
        selfDeclaredMadeForKids: false,
      };

  const initBody = JSON.stringify({
    snippet: {
      title: params.job.publishTitle.slice(0, 100),
      description: fullDesc.slice(0, 5000),
      tags: params.job.publishHashtags.map((t) => t.replace(/^#/, '')).slice(0, 15),
    },
    status: statusPayload,
  });

  let currentAccessToken = params.accessToken;
  let uploadUrl: string | null = null;
  let offset = 0;
  let resumedFromBytes = 0;

  // Step 0: Attempt to resume an existing Google Resumable Upload session if file is unchanged (< 20h old)
  const prevSession = params.job.resumableSession;
  if (
    prevSession &&
    prevSession.uploadUrl &&
    prevSession.filePath === params.localFilePath &&
    prevSession.fileSize === totalSize &&
    prevSession.fileMtimeMs === fileMtimeMs &&
    Date.now() - Date.parse(prevSession.createdAt) < 20 * 60 * 60 * 1000
  ) {
    try {
      const probe = await probeYouTubeUploadOffset({
        uploadUrl: prevSession.uploadUrl,
        accessToken: currentAccessToken,
        totalSize,
      });
      if ((probe.status === 200 || probe.status === 201) && probe.bodyJson?.id) {
        params.onProgress?.({
          uploadedBytes: totalSize,
          totalBytes: totalSize,
          speedBytesPerSec: 0,
          etaSeconds: 0,
        });
        return {
          externalPostId: String(probe.bodyJson.id),
          externalPostUrl: `https://www.youtube.com/watch?v=${probe.bodyJson.id}`,
          scheduledOnPlatform: useNativeSchedule,
        };
      }
      if (probe.status === 308 && probe.nextOffset !== null && probe.nextOffset < totalSize) {
        uploadUrl = prevSession.uploadUrl;
        offset = probe.nextOffset;
        resumedFromBytes = probe.nextOffset;
        if (offset > 0) {
          params.onSessionResumed?.(offset, totalSize);
        }
      }
    } catch {
      // Ignore stale session probe errors and create a fresh session below
    }
  }

  // Step 1: Create a new resumable upload session if not resuming
  const createFreshSession = async () => {
    const newUrl = await initYouTubeResumableSession({
      accessToken: currentAccessToken,
      totalSize,
      mimeType,
      initBody,
    });
    params.onSessionCreated?.({
      uploadUrl: newUrl,
      filePath: params.localFilePath,
      fileSize: totalSize,
      fileMtimeMs,
      createdAt: new Date().toISOString(),
    });
    return newUrl;
  };

  if (!uploadUrl) {
    uploadUrl = await createFreshSession();
  }

  // Step 2: Bandwidth-matched adaptive streaming upload (4 MiB .. 32 MiB, targeting ~8s/chunk).
  // Starting at 8 MiB calibrates quickly on Wi-Fi without bufferbloat and ramps smoothly on Fiber.
  const MB = 1024 * 1024;
  const MIN_CHUNK_SIZE = 4 * MB; // Exact multiple of 256 KiB
  const MAX_CHUNK_SIZE = 32 * MB; // Exact multiple of 256 KiB
  const quantizeChunkSize = (rawBytes: number): number => {
    const clamped = Math.max(MIN_CHUNK_SIZE, Math.min(MAX_CHUNK_SIZE, rawBytes));
    // Round to 1 MiB increments (guaranteed multiple of 256 KiB required by YouTube Resumable API)
    return Math.max(MIN_CHUNK_SIZE, Math.min(MAX_CHUNK_SIZE, Math.round(clamped / MB) * MB));
  };

  let chunkSize = 8 * MB;
  const MAX_CONSECUTIVE_ERRORS = 12;
  const MAX_SESSION_RECREATIONS = 1;

  let consecutiveErrors = 0;
  let sessionRecreations = 0;
  let tokenRefreshedDuringUpload = false;
  let smoothedSpeedBps = 0;
  let lastSpeedSampleAt = Date.now();
  let lastSpeedSampleBytes = offset;
  const totalMb = (totalSize / MB).toFixed(1);

  const emitProgress = (currentBytes: number) => {
    const now = Date.now();
    if (currentBytes < lastSpeedSampleBytes) {
      lastSpeedSampleAt = now;
      lastSpeedSampleBytes = currentBytes;
    } else {
      const dtSec = (now - lastSpeedSampleAt) / 1000;
      if (dtSec >= 0.8 && currentBytes > lastSpeedSampleBytes) {
        const instantBps = (currentBytes - lastSpeedSampleBytes) / dtSec;
        smoothedSpeedBps =
          smoothedSpeedBps > 0 ? smoothedSpeedBps * 0.65 + instantBps * 0.35 : instantBps;
        lastSpeedSampleAt = now;
        lastSpeedSampleBytes = currentBytes;
      }
    }
    const remainingBytes = Math.max(0, totalSize - currentBytes);
    const etaSeconds =
      smoothedSpeedBps > 10_000 ? Math.max(1, Math.round(remainingBytes / smoothedSpeedBps)) : null;
    params.onProgress?.({
      uploadedBytes: Math.min(currentBytes, totalSize),
      totalBytes: totalSize,
      speedBytesPerSec: smoothedSpeedBps,
      etaSeconds,
      resumedFromBytes: resumedFromBytes > 0 ? resumedFromBytes : undefined,
    });
  };

  emitProgress(offset);

  while (offset < totalSize) {
    const remaining = totalSize - offset;
    const chunkLen = Math.min(chunkSize, remaining);
    const chunkStartedAt = Date.now();

    try {
      const uploadRes = await streamChunkPutHttps({
        uploadUrl,
        accessToken: currentAccessToken,
        localFilePath: params.localFilePath,
        mimeType,
        offset,
        chunkLength: chunkLen,
        totalSize,
        inactivityTimeoutMs: 30_000,
        responseTimeoutMs: 45_000,
        stallMinBytesPerSec: 35 * 1024,
        stallGraceMs: 10_000,
        stallTriggerMs: 15_000,
        onBytesSent: (bytesSentInChunk) => {
          // Cap optimistic display at 99% until Google confirms the final byte
          const optimistic = Math.min(offset + bytesSentInChunk, totalSize - 1);
          emitProgress(optimistic);
        },
      });

      // 200 / 201: Upload finished completely
      if (uploadRes.status === 200 || uploadRes.status === 201) {
        let uploadJson: any = {};
        try {
          uploadJson = JSON.parse(uploadRes.bodyText || '{}');
        } catch {
          uploadJson = {};
        }
        if (!uploadJson?.id) {
          throw new Error(
            `YouTube trả về mã ${uploadRes.status} nhưng thiếu ID video: ${uploadJson?.error?.message || 'Unknown response'}`
          );
        }
        params.onProgress?.({
          uploadedBytes: totalSize,
          totalBytes: totalSize,
          speedBytesPerSec: smoothedSpeedBps,
          etaSeconds: 0,
          resumedFromBytes: resumedFromBytes > 0 ? resumedFromBytes : undefined,
        });
        return {
          externalPostId: String(uploadJson.id),
          externalPostUrl: `https://www.youtube.com/watch?v=${uploadJson.id}`,
          scheduledOnPlatform: useNativeSchedule,
        };
      }

      // 308 Resume Incomplete: chunk committed cleanly
      if (uploadRes.status === 308) {
        consecutiveErrors = 0;
        const rangeHeader = Array.isArray(uploadRes.headers.range)
          ? uploadRes.headers.range[0]
          : uploadRes.headers.range;
        const nextOffset = parseResumableRangeNextOffset(rangeHeader);
        offset = nextOffset !== null ? nextOffset : offset + chunkLen;
        emitProgress(offset);

        // Adapt next chunk size to actual committed wire speed, targeting ~8 seconds per chunk.
        const elapsedSec = Math.max(0.25, (Date.now() - chunkStartedAt) / 1000);
        const chunkSpeedBps = chunkLen / elapsedSec;
        const targetChunkSize = quantizeChunkSize(chunkSpeedBps * 8);
        if (targetChunkSize > chunkSize) {
          // Ramp up conservatively (at most 2x per chunk) to avoid sudden Wi-Fi buffer spikes
          chunkSize = quantizeChunkSize(Math.min(targetChunkSize, chunkSize * 2));
        } else if (targetChunkSize < chunkSize) {
          chunkSize = targetChunkSize;
        }
        continue;
      }

      // 401 Unauthorized mid-upload (e.g., 60-min Google access token expired during a large >1 GB upload)
      if (uploadRes.status === 401 && params.refreshAccessToken && !tokenRefreshedDuringUpload) {
        tokenRefreshedDuringUpload = true;
        const freshToken = await params.refreshAccessToken();
        if (freshToken) {
          currentAccessToken = freshToken;
          // Query exact committed offset with fresh token and keep uploading!
          const probe = await probeYouTubeUploadOffset({
            uploadUrl,
            accessToken: currentAccessToken,
            totalSize,
          });
          if ((probe.status === 200 || probe.status === 201) && probe.bodyJson?.id) {
            return {
              externalPostId: String(probe.bodyJson.id),
              externalPostUrl: `https://www.youtube.com/watch?v=${probe.bodyJson.id}`,
              scheduledOnPlatform: useNativeSchedule,
            };
          }
          if (probe.status === 308 && probe.nextOffset !== null) {
            offset = probe.nextOffset;
            lastSpeedSampleAt = Date.now();
            lastSpeedSampleBytes = offset;
            emitProgress(offset);
          }
          continue;
        }
      }

      // 404 / 410: Resumable session expired on Google side — recreate once automatically
      if ((uploadRes.status === 404 || uploadRes.status === 410) && sessionRecreations < MAX_SESSION_RECREATIONS) {
        sessionRecreations += 1;
        consecutiveErrors = 0;
        offset = 0;
        resumedFromBytes = 0;
        lastSpeedSampleAt = Date.now();
        lastSpeedSampleBytes = 0;
        destroyIdleUploadSockets();
        uploadUrl = await createFreshSession();
        continue;
      }

      // Transient HTTP errors (408 / 429 / 5xx)
      if (uploadRes.status >= 500 || uploadRes.status === 429 || uploadRes.status === 408) {
        throw new Error(`HTTP ${uploadRes.status} từ máy chủ YouTube: ${uploadRes.bodyText.slice(0, 200)}`);
      }

      // Non-retryable 4xx (400 quota/metadata, 403 forbidden, etc.)
      let errJson: any = {};
      try {
        errJson = JSON.parse(uploadRes.bodyText || '{}');
      } catch {
        errJson = {};
      }
      throw new Error(
        `YouTube upload video thất bại (${uploadRes.status}): ${errJson?.error?.message || uploadRes.bodyText.slice(0, 220) || 'Unknown error'}`
      );
    } catch (err: any) {
      const errCode = String(err?.code || '').toUpperCase();
      const retryable =
        isRetryableUploadFailure(err) || /^HTTP (408|429|5\d\d)\b/.test(String(err?.message || ''));
      if (!retryable || consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
        const uploadedMb = (offset / MB).toFixed(1);
        const rawReason = String(err?.message || 'Mất kết nối mạng');
        if (isRetryableUploadFailure(err)) {
          throw new Error(
            `Mất kết nối khi tải lên YouTube tại ${uploadedMb}/${totalMb} MB sau ${consecutiveErrors + 1} lần tự thử lại (${rawReason}). Phiên đã được lưu — bấm "Thử đăng tải lại ngay" sẽ tự tải tiếp từ ${uploadedMb} MB mà không cần tải lại từ đầu.`
          );
        }
        throw err;
      }

      consecutiveErrors += 1;
      // Flush any idle Keep-Alive sockets so the retry opens a brand-new TCP/TLS connection
      destroyIdleUploadSockets();

      // Step down chunk size on choppy Wi-Fi to improve completion stability
      if (chunkSize > MIN_CHUNK_SIZE) {
        chunkSize = quantizeChunkSize(chunkSize / 2);
      }

      // Fast reconnect on proactive TCP stall reset; exponential backoff on hard network drops
      const backoffMs =
        errCode === 'ESTALLED'
          ? 1500
          : Math.min(12_000, 1500 * Math.pow(2, Math.min(consecutiveErrors - 1, 3)));
      await sleepMs(backoffMs);

      // Query YouTube for exact committed byte offset before retrying
      try {
        const probe = await probeYouTubeUploadOffset({
          uploadUrl,
          accessToken: currentAccessToken,
          totalSize,
        });
        if ((probe.status === 200 || probe.status === 201) && probe.bodyJson?.id) {
          params.onProgress?.({
            uploadedBytes: totalSize,
            totalBytes: totalSize,
            speedBytesPerSec: smoothedSpeedBps,
            etaSeconds: 0,
          });
          return {
            externalPostId: String(probe.bodyJson.id),
            externalPostUrl: `https://www.youtube.com/watch?v=${probe.bodyJson.id}`,
            scheduledOnPlatform: useNativeSchedule,
          };
        }
        if (probe.status === 308 && probe.nextOffset !== null) {
          offset = probe.nextOffset;
          lastSpeedSampleAt = Date.now();
          lastSpeedSampleBytes = offset;
          emitProgress(offset);
        } else if (probe.status === 401 && params.refreshAccessToken && !tokenRefreshedDuringUpload) {
          tokenRefreshedDuringUpload = true;
          const freshToken = await params.refreshAccessToken();
          if (freshToken) currentAccessToken = freshToken;
        } else if (
          (probe.status === 404 || probe.status === 410) &&
          sessionRecreations < MAX_SESSION_RECREATIONS
        ) {
          sessionRecreations += 1;
          consecutiveErrors = 0;
          offset = 0;
          resumedFromBytes = 0;
          lastSpeedSampleAt = Date.now();
          lastSpeedSampleBytes = 0;
          uploadUrl = await createFreshSession();
        }
      } catch {
        // Ignore transient probe hiccup and retry from current offset
      }
    }
  }

  throw new Error('Đã gửi hết dữ liệu video nhưng YouTube chưa trả về mã xác nhận video.');
}

async function uploadToTikTokReal(params: {
  accessToken: string;
  localFilePath: string | null;
  publicVideoUrl: string | null;
  job: CiPublishJob;
  onProgress?: (info: { uploadedBytes: number; totalBytes: number; stage: string }) => void;
  onInfoLog?: (message: string) => void;
}): Promise<{ externalPostId: string; externalPostUrl: string }> {
  const privacyMap: Record<CiPublishVisibility, string> = {
    public: 'PUBLIC_TO_EVERYONE',
    unlisted: 'MUTUAL_FOLLOW_FRIENDS',
    private: 'SELF_ONLY',
  };
  const caption = [params.job.publishTitle, params.job.publishHashtags.join(' ')]
    .filter(Boolean)
    .join(' ')
    .slice(0, 150);

  if (params.localFilePath) {
    const stat = fs.statSync(params.localFilePath);
    const totalBytes = stat.size;
    if (!Number.isFinite(totalBytes) || totalBytes <= 0) {
      throw new Error('Tệp video MP4 rỗng hoặc không hợp lệ để tải lên TikTok.');
    }

    // TikTok FILE_UPLOAD chunk rules:
    // - <= 64 MiB: single chunk (chunk_size = totalBytes, total_chunk_count = 1)
    // - > 64 MiB: chunk_size in [5 MiB, 64 MiB], total_chunk_count = floor(totalBytes / chunk_size),
    //   and the final chunk absorbs any trailing bytes (< chunk_size) so final chunk is [chunk_size, 2*chunk_size - 1].
    const MAX_SINGLE_CHUNK = 64 * 1024 * 1024;
    const MULTI_CHUNK_SIZE = 10 * 1024 * 1024;
    const chunkSize = totalBytes <= MAX_SINGLE_CHUNK ? totalBytes : MULTI_CHUNK_SIZE;
    const totalChunkCount =
      totalBytes <= MAX_SINGLE_CHUNK ? 1 : Math.max(1, Math.floor(totalBytes / chunkSize));

    const sourceInfo = {
      source: 'FILE_UPLOAD',
      video_size: totalBytes,
      chunk_size: chunkSize,
      total_chunk_count: totalChunkCount,
    };

    const initDirectPost = async (privacyLevel: string) => {
      const res = await fetch('https://open.tiktokapis.com/v2/post/publish/video/init/', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${params.accessToken}`,
          'Content-Type': 'application/json; charset=UTF-8',
        },
        body: JSON.stringify({
          post_info: {
            title: caption,
            privacy_level: privacyLevel,
            disable_duet: false,
            disable_comment: false,
            disable_stitch: false,
          },
          source_info: sourceInfo,
        }),
        signal: AbortSignal.timeout(25_000),
      });
      const json: any = await res.json().catch(() => ({}));
      return { res, json };
    };

    const initInboxDraft = async () => {
      const res = await fetch('https://open.tiktokapis.com/v2/post/publish/inbox/video/init/', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${params.accessToken}`,
          'Content-Type': 'application/json; charset=UTF-8',
        },
        body: JSON.stringify({
          source_info: sourceInfo,
        }),
        signal: AbortSignal.timeout(25_000),
      });
      const json: any = await res.json().catch(() => ({}));
      return { res, json };
    };

    const requestedPrivacy = privacyMap[params.job.visibility] || 'SELF_ONLY';
    let { res: initRes, json: initJson } = await initDirectPost(requestedPrivacy);
    let initErrCode = String(initJson?.error?.code || '').toLowerCase();

    // Sandbox / unaudited TikTok apps only permit SELF_ONLY privacy on Direct Post
    if (
      (!initRes.ok || !initJson?.data?.upload_url) &&
      requestedPrivacy !== 'SELF_ONLY' &&
      (initErrCode === 'unaudited_client_can_only_post_to_private_accounts' ||
        /private|unaudited|self_only/i.test(String(initJson?.error?.message || '')))
    ) {
      params.onInfoLog?.(
        'Ứng dụng TikTok đang ở chế độ Sandbox (chưa kiểm duyệt) — tự động chuyển chế độ đăng sang Chỉ mình tôi (SELF_ONLY).'
      );
      ({ res: initRes, json: initJson } = await initDirectPost('SELF_ONLY'));
      initErrCode = String(initJson?.error?.code || '').toLowerCase();
    }

    // If video.publish is not granted yet (or Direct Post is blocked), fallback to Inbox Draft (video.upload)
    let uploadedToInbox = false;
    if (
      (!initRes.ok || !initJson?.data?.upload_url) &&
      (initErrCode === 'scope_not_authorized' ||
        initErrCode === 'access_token_invalid' ||
        initErrCode === 'unaudited_client_can_only_post_to_private_accounts' ||
        initRes.status === 403)
    ) {
      const inboxAttempt = await initInboxDraft();
      if (inboxAttempt.res.ok && inboxAttempt.json?.data?.upload_url && inboxAttempt.json?.data?.publish_id) {
        initRes = inboxAttempt.res;
        initJson = inboxAttempt.json;
        uploadedToInbox = true;
        params.onInfoLog?.(
          'Chuyển sang tải lên Hộp thư nháp TikTok (Inbox Draft qua quyền video.upload) — bạn mở ứng dụng TikTok để xem lại và đăng.'
        );
      }
    }

    if (!initRes.ok || !initJson?.data?.upload_url || !initJson?.data?.publish_id) {
      const apiCode = String(initJson?.error?.code || '');
      const apiMsg = String(initJson?.error?.message || '');
      throw new Error(
        `TikTok API từ chối khởi tạo đăng video (${initRes.status}${apiCode ? ` · ${apiCode}` : ''}): ${apiMsg || 'Kiểm tra quyền Content Posting API (video.publish / video.upload) trong TikTok Developer Portal'}`
      );
    }

    const uploadUrl = String(initJson.data.upload_url);
    const mimeType = detectVideoMimeType(params.localFilePath);
    const fd = fs.openSync(params.localFilePath, 'r');
    let uploadedBytes = 0;

    try {
      for (let chunkIdx = 0; chunkIdx < totalChunkCount; chunkIdx += 1) {
        const start = chunkIdx * chunkSize;
        const endExclusive =
          chunkIdx === totalChunkCount - 1 ? totalBytes : Math.min(totalBytes, start + chunkSize);
        const len = endExclusive - start;
        const buf = Buffer.allocUnsafe(len);
        const bytesRead = fs.readSync(fd, buf, 0, len, start);
        const slice = bytesRead === len ? buf : buf.subarray(0, bytesRead);
        const contentRange = `bytes ${start}-${start + slice.length - 1}/${totalBytes}`;

        const putRes = await fetch(uploadUrl, {
          method: 'PUT',
          headers: {
            'Content-Type': mimeType,
            'Content-Length': String(slice.length),
            'Content-Range': contentRange,
          },
          body: slice,
          signal: AbortSignal.timeout(300_000),
        });
        if (!putRes.ok && putRes.status !== 206) {
          const putText = await putRes.text().catch(() => '');
          throw new Error(
            `TikTok upload dữ liệu video thất bại ở phần ${chunkIdx + 1}/${totalChunkCount} (HTTP ${putRes.status}${putText ? `: ${putText.slice(0, 140)}` : ''}).`
          );
        }

        uploadedBytes = start + slice.length;
        const upMb = (uploadedBytes / (1024 * 1024)).toFixed(1);
        const totMb = (totalBytes / (1024 * 1024)).toFixed(1);
        params.onProgress?.({
          uploadedBytes,
          totalBytes,
          stage: uploadedToInbox
            ? `Đang tải lên Hộp thư nháp TikTok (${upMb}/${totMb} MB)...`
            : `Đang tải lên TikTok (${upMb}/${totMb} MB)...`,
        });
      }
    } finally {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }

    return {
      externalPostId: String(initJson.data.publish_id),
      externalPostUrl: 'https://www.tiktok.com/creator-center/content',
    };
  }

  if (params.publicVideoUrl) {
    const initRes = await fetch('https://open.tiktokapis.com/v2/post/publish/video/init/', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${params.accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
      },
      body: JSON.stringify({
        post_info: {
          title: caption,
          privacy_level: privacyMap[params.job.visibility] || 'SELF_ONLY',
        },
        source_info: {
          source: 'PULL_FROM_URL',
          video_url: params.publicVideoUrl,
        },
      }),
      signal: AbortSignal.timeout(25_000),
    });
    const initJson: any = await initRes.json().catch(() => ({}));
    if (!initRes.ok || !initJson?.data?.publish_id) {
      throw new Error(
        `TikTok PULL_FROM_URL thất bại (${initRes.status}): ${initJson?.error?.message || 'Domain chưa được xác minh trên TikTok'}`
      );
    }
    return {
      externalPostId: String(initJson.data.publish_id),
      externalPostUrl: 'https://www.tiktok.com/creator-center/content',
    };
  }

  throw new Error('Không có tệp video MP4 hoặc URL video công khai hợp lệ để đăng lên TikTok.');
}

async function uploadToFacebookReal(params: {
  pageId: string;
  pageAccessToken: string;
  localFilePath: string | null;
  publicVideoUrl: string | null;
  job: CiPublishJob;
}): Promise<{ externalPostId: string; externalPostUrl: string; scheduledOnPlatform?: boolean }> {
  const description = [params.job.publishDescription, params.job.publishHashtags.join(' ')]
    .filter(Boolean)
    .join('\n\n');

  const schedMs = params.job.scheduledAt ? Date.parse(params.job.scheduledAt) : NaN;
  const nowMs = Date.now();
  const useNativeSchedule =
    params.job.scheduleMode === 'platform_native' &&
    Number.isFinite(schedMs) &&
    schedMs >= nowMs + 10 * 60 * 1000 &&
    schedMs <= nowMs + 30 * 24 * 60 * 60 * 1000;
  const scheduledUnixSec = useNativeSchedule ? String(Math.floor(schedMs / 1000)) : null;

  if (params.publicVideoUrl && !params.localFilePath) {
    const bodyParams = new URLSearchParams({
      access_token: params.pageAccessToken,
      file_url: params.publicVideoUrl,
      title: params.job.publishTitle,
      description,
      published: useNativeSchedule ? 'false' : params.job.visibility === 'public' ? 'true' : 'false',
    });
    if (scheduledUnixSec) {
      bodyParams.set('scheduled_publish_time', scheduledUnixSec);
    }
    const res = await fetch(
      `https://graph-video.facebook.com/v21.0/${encodeURIComponent(params.pageId)}/videos`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: bodyParams,
        signal: AbortSignal.timeout(60_000),
      }
    );
    const json: any = await res.json().catch(() => ({}));
    if (!res.ok || !json.id) {
      throw new Error(
        `Facebook Graph API từ chối đăng video (${res.status}): ${json?.error?.message || 'Unknown error'}`
      );
    }
    return {
      externalPostId: String(json.id),
      externalPostUrl: `https://www.facebook.com/${json.id}`,
      scheduledOnPlatform: useNativeSchedule,
    };
  }

  if (params.localFilePath) {
    const form = new FormData();
    const bytes = fs.readFileSync(params.localFilePath);
    const blob = new Blob([bytes], { type: 'video/mp4' });
    form.append('access_token', params.pageAccessToken);
    form.append('title', params.job.publishTitle);
    form.append('description', description);
    form.append(
      'published',
      useNativeSchedule ? 'false' : params.job.visibility === 'public' ? 'true' : 'false'
    );
    if (scheduledUnixSec) {
      form.append('scheduled_publish_time', scheduledUnixSec);
    }
    form.append('source', blob, path.basename(params.localFilePath));

    const res = await fetch(
      `https://graph-video.facebook.com/v21.0/${encodeURIComponent(params.pageId)}/videos`,
      {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(600_000),
      }
    );
    const json: any = await res.json().catch(() => ({}));
    if (!res.ok || !json.id) {
      throw new Error(
        `Facebook upload video thất bại (${res.status}): ${json?.error?.message || 'Unknown error'}`
      );
    }
    return {
      externalPostId: String(json.id),
      externalPostUrl: `https://www.facebook.com/${json.id}`,
      scheduledOnPlatform: useNativeSchedule,
    };
  }

  throw new Error('Không tìm thấy tệp video MP4 hoặc URL video công khai hợp lệ để đăng Facebook.');
}

async function ensureFreshSocialAccountForPublish(
  ownerId: string,
  account: CiSocialAccount
): Promise<CiSocialAccount> {
  const expMs = account.tokenExpiresAt ? Date.parse(account.tokenExpiresAt) : NaN;
  const expiresSoonOrExpired =
    Number.isFinite(expMs) && expMs - Date.now() <= 30 * 60 * 1000;
  if (
    account.hasRefreshToken &&
    (expiresSoonOrExpired || account.status === 'expiring_soon' || account.status === 'expired')
  ) {
    try {
      return await refreshSocialAccountHealthOrToken(ownerId, account.id);
    } catch {
      return account;
    }
  }
  return account;
}

function prepareJobForPublishingExecution(
  ownerId: string,
  jobId: string
): {
  existing: CiPublishJob;
  publishingState: CiPublishJob;
  content: CiContentItem | null;
  account: CiSocialAccount | null;
} {
  const existing = getCiPublishJobById(ownerId, jobId);
  if (!existing) {
    throw new Error('Không tìm thấy lệnh đăng tải.');
  }
  if (existing.status === 'published') {
    throw new Error('Lệnh đăng tải này đã hoàn tất xuất bản.');
  }
  if (existing.status === 'cancelled') {
    throw new Error('Lệnh đăng tải đã bị hủy.');
  }
  if (!existing.confirmedByUser) {
    throw new Error(
      'Cần xác nhận thủ công từ người dùng (cổng phê duyệt bắt buộc) trước khi thực thi đăng tải.'
    );
  }

  const content = getCiContentItemById(ownerId, existing.contentItemId);
  const account = getCiSocialAccountById(ownerId, existing.socialAccountId);
  const preflight = evaluatePublishPreflight({ ownerId, job: existing, content, account });

  const startIso = new Date().toISOString();
  const initialProgress: CiPublishUploadProgress = {
    percent: 2,
    uploadedBytes: 0,
    totalBytes: 0,
    stage: `Đang kết nối API ${existing.platform.toUpperCase()}...`,
    speedBytesPerSec: 0,
    etaSeconds: null,
    updatedAt: startIso,
  };
  const publishingState: CiPublishJob = {
    ...existing,
    status: 'publishing',
    preflightPassed: preflight.passed,
    preflightChecks: preflight.checks,
    retryCount: existing.status === 'failed' ? existing.retryCount + 1 : existing.retryCount,
    uploadProgress: initialProgress,
    publishLogs: [
      makePublishLog(
        'info',
        'PUBLISH_STARTED',
        `Bắt đầu gửi video lên API chính thức của ${existing.platform.toUpperCase()} (${existing.socialAccountName}).`
      ),
      ...existing.publishLogs,
    ].slice(0, 40),
    updatedAt: startIso,
  };
  liveUploadProgressMap.set(publishingState.id, initialProgress);
  saveCiPublishJob(publishingState);

  return { existing, publishingState, content, account };
}

async function runPreparedPublishJobExecution(params: {
  ownerId: string;
  existing: CiPublishJob;
  publishingState: CiPublishJob;
  content: CiContentItem | null;
  account: CiSocialAccount | null;
}): Promise<CiPublishJob> {
  const { ownerId, existing, publishingState, content } = params;
  let account = params.account;

  try {
    if (account) {
      account = await ensureFreshSocialAccountForPublish(ownerId, account);
    }

    if (!content || content.approvalStatus !== 'approved') {
      throw new Error('Video gốc trong CI-07 chưa ở trạng thái đã phê duyệt (approved).');
    }
    if (!account) {
      throw new Error('Tài khoản mạng xã hội đích không còn tồn tại trong CI-08.');
    }
    if (account.status === 'expired' || account.status === 'revoked' || account.status === 'error') {
      throw new Error(
        `Tài khoản "${account.displayName}" đang ở trạng thái "${account.status}". Vui lòng kết nối lại OAuth.`
      );
    }

    const token = getDecryptedSocialToken(ownerId, account.id);
    if (!token?.accessToken) {
      throw new Error(
        'Không tìm thấy OAuth access token hợp lệ trên máy chủ. Vui lòng kết nối lại tài khoản ở CI-08.'
      );
    }

    const localFilePath = resolveAllowedLocalVideoFile(content.mediaUrl, content.localDiskPath);
    const publicVideoUrl = isValidPublicMediaUrl(content.mediaUrl) ? content.mediaUrl : null;

    if (!localFilePath && !publicVideoUrl) {
      throw new Error(
        'Không tìm thấy tệp video MP4 hợp lệ trong thư mục xuất bản hoặc URL HTTPS công khai trên nội dung CI-07.'
      );
    }

    const localFileSize =
      localFilePath && fs.existsSync(localFilePath) ? fs.statSync(localFilePath).size : 0;
    const initProg: CiPublishUploadProgress = {
      percent: 4,
      uploadedBytes: 0,
      totalBytes: localFileSize,
      stage: `Đang khởi tạo phiên tải lên ${existing.platform.toUpperCase()}...`,
      speedBytesPerSec: 0,
      etaSeconds: null,
      updatedAt: new Date().toISOString(),
    };
    publishingState.uploadProgress = initProg;
    publishingState.updatedAt = initProg.updatedAt;
    liveUploadProgressMap.set(publishingState.id, initProg);
    saveCiPublishJob(publishingState);

    let result: {
      externalPostId: string;
      externalPostUrl: string;
      scheduledOnPlatform?: boolean;
    };
    if (existing.platform === 'youtube') {
      if (!localFilePath) {
        throw new Error(
          'YouTube Data API v3 yêu cầu tệp video MP4 cục bộ đã render từ Studio/Video Phái Sinh để tải lên.'
        );
      }
      let lastDiskSaveAt = Date.now();
      let lastLoggedQuarter = 0;
      const accountIdForRefresh = account.id;
      result = await uploadToYouTubeReal({
        accessToken: token.accessToken,
        localFilePath,
        job: publishingState,
        refreshAccessToken: async () => {
          try {
            await refreshSocialAccountHealthOrToken(ownerId, accountIdForRefresh);
            const refreshedToken = getDecryptedSocialToken(ownerId, accountIdForRefresh);
            return refreshedToken?.accessToken || null;
          } catch {
            return null;
          }
        },
        onSessionCreated: (session) => {
          publishingState.resumableSession = session;
          publishingState.updatedAt = new Date().toISOString();
          saveCiPublishJob(publishingState);
        },
        onSessionResumed: (resumedOffsetBytes, totalBytes) => {
          const resumedMb = (resumedOffsetBytes / (1024 * 1024)).toFixed(1);
          const totalMb = (totalBytes / (1024 * 1024)).toFixed(1);
          publishingState.publishLogs = [
            makePublishLog(
              'info',
              'UPLOAD_RESUMED',
              `Khôi phục phiên tải lên YouTube thành công — tiếp tục từ ${resumedMb}/${totalMb} MB (không phải tải lại từ đầu).`
            ),
            ...publishingState.publishLogs,
          ].slice(0, 40);
          publishingState.updatedAt = new Date().toISOString();
          saveCiPublishJob(publishingState);
        },
        onProgress: ({ uploadedBytes, totalBytes, speedBytesPerSec, etaSeconds, resumedFromBytes }) => {
          const nowMs = Date.now();
          const nowIso = new Date(nowMs).toISOString();
          const rawPct =
            totalBytes > 0 ? Math.min(99, Math.max(4, Math.round((uploadedBytes / totalBytes) * 100))) : 8;
          const pct = uploadedBytes >= totalBytes && totalBytes > 0 ? 100 : rawPct;
          const upMb = (uploadedBytes / (1024 * 1024)).toFixed(1);
          const totMb = (totalBytes / (1024 * 1024)).toFixed(1);
          const speedMbps = speedBytesPerSec > 0 ? (speedBytesPerSec / (1024 * 1024)).toFixed(1) : '';
          const prog: CiPublishUploadProgress = {
            percent: pct,
            uploadedBytes,
            totalBytes,
            speedBytesPerSec,
            etaSeconds,
            resumedFromBytes,
            stage:
              pct >= 100
                ? 'Đang hoàn tất xác nhận video trên YouTube...'
                : speedMbps
                ? `Đang tải lên YouTube (${upMb}/${totMb} MB · ${speedMbps} MB/s)`
                : `Đang tải lên YouTube (${upMb}/${totMb} MB)`,
            updatedAt: nowIso,
          };
          // Always update in-memory map immediately (0 disk I/O cost!)
          liveUploadProgressMap.set(publishingState.id, prog);
          publishingState.uploadProgress = prog;
          publishingState.updatedAt = nowIso;

          const quarter = Math.floor(pct / 25);
          const reachedMilestone = quarter > lastLoggedQuarter && pct < 100;
          if (reachedMilestone) {
            lastLoggedQuarter = quarter;
            publishingState.publishLogs = [
              makePublishLog(
                'info',
                'UPLOAD_PROGRESS',
                `Đang tải video lên YouTube: ${pct}% (${upMb}/${totMb} MB${speedMbps ? ` · ${speedMbps} MB/s` : ''})...`
              ),
              ...publishingState.publishLogs,
            ].slice(0, 40);
          }

          // Persist to disk only every 15s or at 25% milestones so disk I/O never throttles upload speed
          if (reachedMilestone || nowMs - lastDiskSaveAt >= 15_000) {
            lastDiskSaveAt = nowMs;
            saveCiPublishJob(publishingState);
          }
        },
      });
    } else if (existing.platform === 'tiktok') {
      const tkProg: CiPublishUploadProgress = {
        percent: 10,
        uploadedBytes: 0,
        totalBytes: localFileSize,
        stage: 'Đang khởi tạo phiên tải lên TikTok...',
        updatedAt: new Date().toISOString(),
      };
      publishingState.uploadProgress = tkProg;
      liveUploadProgressMap.set(publishingState.id, tkProg);
      saveCiPublishJob(publishingState);
      result = await uploadToTikTokReal({
        accessToken: token.accessToken,
        localFilePath,
        publicVideoUrl,
        job: publishingState,
        onInfoLog: (msg) => {
          publishingState.publishLogs = [
            makePublishLog('info', 'TIKTOK_FALLBACK', msg),
            ...publishingState.publishLogs,
          ].slice(0, 40);
          publishingState.updatedAt = new Date().toISOString();
          saveCiPublishJob(publishingState);
        },
        onProgress: ({ uploadedBytes, totalBytes, stage }) => {
          const pct =
            totalBytes > 0
              ? Math.min(99, Math.max(12, Math.round((uploadedBytes / totalBytes) * 100)))
              : 50;
          const prog: CiPublishUploadProgress = {
            percent: pct,
            uploadedBytes,
            totalBytes,
            stage,
            updatedAt: new Date().toISOString(),
          };
          publishingState.uploadProgress = prog;
          publishingState.updatedAt = prog.updatedAt;
          liveUploadProgressMap.set(publishingState.id, prog);
        },
      });
    } else {
      if (!token.pageId || !token.pageAccessToken) {
        throw new Error(
          'Facebook Graph API yêu cầu kết nối một Facebook Page (pages_manage_posts) có Page Access Token hợp lệ.'
        );
      }
      const fbProg: CiPublishUploadProgress = {
        percent: 25,
        uploadedBytes: 0,
        totalBytes: localFileSize,
        stage: 'Đang đẩy video lên Facebook Graph API...',
        updatedAt: new Date().toISOString(),
      };
      publishingState.uploadProgress = fbProg;
      liveUploadProgressMap.set(publishingState.id, fbProg);
      saveCiPublishJob(publishingState);
      result = await uploadToFacebookReal({
        pageId: token.pageId,
        pageAccessToken: token.pageAccessToken,
        localFilePath,
        publicVideoUrl,
        job: publishingState,
      });
    }

    const doneIso = new Date().toISOString();
    const isNativeScheduled = Boolean(result.scheduledOnPlatform);
    const publishedJob: CiPublishJob = {
      ...publishingState,
      status: 'published',
      scheduledOnPlatform: isNativeScheduled,
      externalPostId: result.externalPostId,
      externalPostUrl: result.externalPostUrl,
      publishedAt: doneIso,
      lastError: '',
      resumableSession: null,
      uploadProgress: {
        percent: 100,
        uploadedBytes: localFileSize,
        totalBytes: localFileSize,
        speedBytesPerSec: publishingState.uploadProgress?.speedBytesPerSec || 0,
        etaSeconds: 0,
        stage: isNativeScheduled ? 'Đã đẩy lên lịch nền tảng' : 'Hoàn tất xuất bản',
        updatedAt: doneIso,
      },
      publishLogs: [
        makePublishLog(
          'success',
          isNativeScheduled ? 'PUBLISH_SCHEDULED_ON_PLATFORM' : 'PUBLISH_SUCCEEDED',
          isNativeScheduled && publishingState.scheduledAt
            ? `Đã tải video và đặt lịch trực tiếp trên ${publishingState.platform.toUpperCase()} vào ${new Date(publishingState.scheduledAt).toLocaleString('vi-VN')} (nền tảng sẽ tự công khai kể cả khi bạn tắt máy). ID: ${result.externalPostId}.`
            : `Xuất bản thành công! Mã bài đăng: ${result.externalPostId}.`
        ),
        ...publishingState.publishLogs,
      ].slice(0, 40),
      updatedAt: doneIso,
    };
    liveUploadProgressMap.delete(publishingState.id);
    saveCiPublishJob(publishedJob);

    updateCiContentItemRecord(ownerId, content.id, {
      workflowStatus: isNativeScheduled ? 'scheduled' : 'published',
    });

    appendCiAuditLog({
      ownerId,
      action: isNativeScheduled ? 'PUBLISH_JOB_SCHEDULED_NATIVE' : 'PUBLISH_JOB_PUBLISHED',
      targetType: 'publish_job',
      targetId: publishedJob.id,
      summary: isNativeScheduled
        ? `Đẩy video lên lịch ${publishedJob.platform.toUpperCase()} "${publishedJob.publishTitle.slice(0, 70)}" (ID: ${publishedJob.externalPostId}).`
        : `Đăng tải thành công "${publishedJob.publishTitle.slice(0, 80)}" lên ${publishedJob.platform.toUpperCase()} (ID: ${publishedJob.externalPostId}).`,
    });

    return publishedJob;
  } catch (err: any) {
    const errMsg = String(err?.message || 'Lỗi không xác định khi gọi API đăng tải nền tảng.');
    const failIso = new Date().toISOString();
    const prevProg = liveUploadProgressMap.get(publishingState.id) || publishingState.uploadProgress;
    const failedJob: CiPublishJob = {
      ...publishingState,
      status: 'failed',
      lastError: errMsg.slice(0, 1000),
      uploadProgress: prevProg
        ? {
            ...prevProg,
            speedBytesPerSec: 0,
            etaSeconds: null,
            stage: 'Đăng tải thất bại',
            updatedAt: failIso,
          }
        : null,
      publishLogs: [
        makePublishLog('error', 'PUBLISH_FAILED', errMsg.slice(0, 500)),
        ...publishingState.publishLogs,
      ].slice(0, 40),
      updatedAt: failIso,
    };
    liveUploadProgressMap.delete(publishingState.id);
    saveCiPublishJob(failedJob);

    appendCiAuditLog({
      ownerId,
      action: 'PUBLISH_JOB_FAILED',
      targetType: 'publish_job',
      targetId: failedJob.id,
      summary: `Đăng tải thất bại "${failedJob.publishTitle.slice(0, 60)}" lên ${failedJob.platform.toUpperCase()}: ${errMsg.slice(0, 200)}`,
    });

    return failedJob;
  }
}

export function startPublishJobInBackground(ownerId: string, jobId: string): CiPublishJob {
  const existing = getCiPublishJobById(ownerId, jobId);
  if (!existing) {
    throw new Error('Không tìm thấy lệnh đăng tải.');
  }
  if (activePublishExecutionMap.has(jobId)) {
    return attachLivePublishProgress(existing);
  }
  const prepared = prepareJobForPublishingExecution(ownerId, jobId);
  const promise = runPreparedPublishJobExecution({
    ownerId,
    existing: prepared.existing,
    publishingState: prepared.publishingState,
    content: prepared.content,
    account: prepared.account,
  }).finally(() => {
    activePublishExecutionMap.delete(jobId);
  });
  activePublishExecutionMap.set(jobId, promise);
  return prepared.publishingState;
}

export async function executePublishJobNow(
  ownerId: string,
  jobId: string
): Promise<CiPublishJob> {
  const running = activePublishExecutionMap.get(jobId);
  if (running) {
    return await running;
  }
  const prepared = prepareJobForPublishingExecution(ownerId, jobId);
  const promise = runPreparedPublishJobExecution({
    ownerId,
    existing: prepared.existing,
    publishingState: prepared.publishingState,
    content: prepared.content,
    account: prepared.account,
  }).finally(() => {
    activePublishExecutionMap.delete(jobId);
  });
  activePublishExecutionMap.set(jobId, promise);
  return await promise;
}

const activeScheduledJobIds = new Set<string>();
let publishSchedulerSweepRunning = false;

export async function runDueScheduledPublishJobs(options?: {
  ownerId?: string;
}): Promise<{
  checkedAt: string;
  dueCount: number;
  executedCount: number;
  publishedCount: number;
  failedCount: number;
  recoveredCount: number;
  processedJobIds: string[];
}> {
  const checkedAt = new Date().toISOString();
  if (publishSchedulerSweepRunning) {
    return {
      checkedAt,
      dueCount: 0,
      executedCount: 0,
      publishedCount: 0,
      failedCount: 0,
      recoveredCount: 0,
      processedJobIds: [],
    };
  }
  publishSchedulerSweepRunning = true;
  try {
    const recoveredCount = recoverStalePublishingJobs(15 * 60 * 1000);
    const dueJobs = listAllDueScheduledPublishJobs(Date.now(), options?.ownerId);
    let executedCount = 0;
    let publishedCount = 0;
    let failedCount = 0;
    const processedJobIds: string[] = [];

    for (const job of dueJobs) {
      if (activeScheduledJobIds.has(job.id)) continue;
      activeScheduledJobIds.add(job.id);
      try {
        console.log(
          `[CI Scheduler] Executing due scheduled publish job ${job.id} (${job.platform} -> ${job.socialAccountName}, scheduledAt=${job.scheduledAt})`
        );
        const result = await executePublishJobNow(job.ownerId, job.id);
        executedCount += 1;
        processedJobIds.push(job.id);
        if (result.status === 'published') publishedCount += 1;
        else if (result.status === 'failed') failedCount += 1;
      } catch (err: any) {
        executedCount += 1;
        failedCount += 1;
        processedJobIds.push(job.id);
        console.error(
          `[CI Scheduler] Scheduled job ${job.id} threw unexpected error:`,
          err?.message || err
        );
      } finally {
        activeScheduledJobIds.delete(job.id);
      }
    }

    return {
      checkedAt,
      dueCount: dueJobs.length,
      executedCount,
      publishedCount,
      failedCount,
      recoveredCount,
      processedJobIds,
    };
  } finally {
    publishSchedulerSweepRunning = false;
  }
}

export async function directPublishContentToAccounts(params: {
  ownerId: string;
  contentId: string;
  socialAccountIds: string[];
  visibility?: CiPublishVisibility;
  publishTitle?: string;
  publishDescription?: string;
  publishHashtags?: string[];
  pinnedComment?: string;
  scheduledAt?: string | null;
  scheduleMode?: CiPublishScheduleMode;
  executeNow?: boolean;
}): Promise<{ content: CiContentItem; jobs: CiPublishJob[] }> {
  const existingContent = getCiContentItemById(params.ownerId, params.contentId);
  if (!existingContent) {
    throw new Error('Không tìm thấy nội dung trong Thư viện CI-07.');
  }
  if (existingContent.workflowStatus === 'archived') {
    throw new Error('Nội dung đã lưu trữ, không thể đăng tải.');
  }

  const accountIds = Array.from(
    new Set(
      (Array.isArray(params.socialAccountIds) ? params.socialAccountIds : [])
        .map((id) => String(id || '').trim())
        .filter(Boolean)
    )
  );
  if (accountIds.length === 0) {
    throw new Error('Vui lòng chọn ít nhất 1 tài khoản mạng xã hội đã kết nối để đăng tải.');
  }

  const localFilePath = resolveAllowedLocalVideoFile(
    existingContent.mediaUrl,
    existingContent.localDiskPath
  );
  const publicVideoUrl = isValidPublicMediaUrl(existingContent.mediaUrl)
    ? existingContent.mediaUrl
    : null;
  if (!localFilePath && !publicVideoUrl) {
    throw new Error(
      'Video chưa có tệp trên máy chủ hoặc liên kết HTTPS công khai hợp lệ để đăng tải. Vui lòng chọn tệp video từ máy tính trước.'
    );
  }

  if (existingContent.approvalStatus !== 'approved') {
    const nowIso = new Date().toISOString();
    updateCiContentItemRecord(params.ownerId, existingContent.id, {
      workflowStatus: 'approved',
      approvalStatus: 'approved',
      approvedAt: existingContent.approvedAt || nowIso,
      rejectionReason: '',
    });
    appendCiAuditLog({
      ownerId: params.ownerId,
      action: 'CONTENT_DIRECT_PUBLISH_READY',
      targetType: 'content_item',
      targetId: existingContent.id,
      summary: `Chuyển nhanh "${existingContent.title}" sang trạng thái sẵn sàng đăng trực tiếp từ CI-07.`,
    });
  }

  const jobs: CiPublishJob[] = [];
  for (const socialAccountId of accountIds) {
    const job = createPublishJobValidated({
      ownerId: params.ownerId,
      contentItemId: existingContent.id,
      socialAccountId,
      visibility: params.visibility,
      publishTitle: params.publishTitle,
      publishDescription: params.publishDescription,
      publishHashtags: params.publishHashtags,
      pinnedComment: params.pinnedComment,
      scheduledAt: params.scheduledAt ?? null,
      scheduleMode: params.scheduleMode,
    });

    const confirmed = confirmPublishJob({
      ownerId: params.ownerId,
      jobId: job.id,
      confirmedByUser: true,
      confirmationNote: params.scheduledAt
        ? job.scheduleMode === 'platform_native'
          ? 'Đẩy trước lên lịch chính thức của nền tảng từ CI-07.'
          : 'Hẹn giờ tự động đăng qua hàng đợi máy chủ từ CI-07.'
        : 'Đăng trực tiếp từ CI-07 sau khi kiểm tra nội dung.',
    });

    const shouldUploadImmediately =
      (!params.scheduledAt && params.executeNow !== false) ||
      (Boolean(params.scheduledAt) && confirmed.scheduleMode === 'platform_native');

    if (shouldUploadImmediately) {
      const started = startPublishJobInBackground(params.ownerId, confirmed.id);
      jobs.push(started);
    } else {
      jobs.push(confirmed);
    }
  }

  const finalContent = getCiContentItemById(params.ownerId, existingContent.id) || existingContent;
  return { content: finalContent, jobs };
}

