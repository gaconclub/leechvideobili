import fs from 'fs';
import path from 'path';
import { Type } from '@google/genai';
import type {
  CiContentItem,
  CiPlatformId,
  CiPublishAiScheduleAdvice,
  CiPublishJob,
  CiPublishLogEntry,
  CiPublishPreflightCheck,
  CiPublishScheduleMode,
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
  const msg = String((err as any)?.message || '').toLowerCase();
  return (
    name === 'TimeoutError' ||
    name === 'AbortError' ||
    msg.includes('timeout') ||
    msg.includes('aborted') ||
    msg.includes('econnreset') ||
    msg.includes('etimedout') ||
    msg.includes('eai_again') ||
    msg.includes('socket') ||
    msg.includes('fetch failed') ||
    msg.includes('network')
  );
}

function parseResumableRangeNextOffset(rangeHeader: string | null): number | null {
  if (!rangeHeader) return null;
  const match = /bytes=\d+-(\d+)/i.exec(rangeHeader);
  if (!match) return null;
  const lastByte = Number(match[1]);
  return Number.isFinite(lastByte) && lastByte >= 0 ? lastByte + 1 : null;
}

async function uploadToYouTubeReal(params: {
  accessToken: string;
  localFilePath: string;
  job: CiPublishJob;
  onProgress?: (uploadedBytes: number, totalBytes: number) => void;
}): Promise<{ externalPostId: string; externalPostUrl: string; scheduledOnPlatform?: boolean }> {
  const stat = fs.statSync(params.localFilePath);
  const totalSize = stat.size;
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

  // Step 1: Initialize YouTube Resumable Upload session (with retry on transient network/timeout)
  let uploadUrl: string | null = null;
  let lastInitError = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const initRes = await fetch(
        'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${params.accessToken}`,
            'Content-Type': 'application/json; charset=UTF-8',
            'X-Upload-Content-Length': String(totalSize),
            'X-Upload-Content-Type': mimeType,
          },
          body: initBody,
          signal: AbortSignal.timeout(45_000),
        }
      );

      if (initRes.ok) {
        uploadUrl = initRes.headers.get('location');
        if (!uploadUrl) {
          throw new Error('YouTube API không trả về resumable upload Location header.');
        }
        break;
      }

      const errText = await initRes.text().catch(() => '');
      lastInitError = `YouTube API từ chối khởi tạo upload (${initRes.status}): ${errText.slice(0, 300)}`;
      if ((initRes.status >= 500 || initRes.status === 429 || initRes.status === 408) && attempt < 3) {
        await sleepMs(attempt * 2000);
        continue;
      }
      throw new Error(lastInitError);
    } catch (err: any) {
      lastInitError = String(err?.message || 'Lỗi kết nối khi khởi tạo phiên tải lên YouTube.');
      if (isRetryableUploadFailure(err) && attempt < 3) {
        await sleepMs(attempt * 2000);
        continue;
      }
      throw new Error(lastInitError);
    }
  }

  if (!uploadUrl) {
    throw new Error(lastInitError || 'Không khởi tạo được phiên tải lên YouTube.');
  }

  // Step 2: Stream file in 8 MiB chunks (multiple of 256 KiB per Google Resumable Upload protocol)
  const CHUNK_SIZE = 8 * 1024 * 1024;
  const PER_CHUNK_TIMEOUT_MS = 120_000;
  const MAX_CHUNK_RETRIES = 4;
  const chunkBuffer = Buffer.allocUnsafe(Math.min(CHUNK_SIZE, totalSize));
  const fd = fs.openSync(params.localFilePath, 'r');

  try {
    let offset = 0;
    let consecutiveChunkErrors = 0;
    const totalMb = (totalSize / (1024 * 1024)).toFixed(1);

    while (offset < totalSize) {
      const remaining = totalSize - offset;
      const chunkLen = Math.min(CHUNK_SIZE, remaining);
      let bytesReadTotal = 0;
      while (bytesReadTotal < chunkLen) {
        const n = fs.readSync(
          fd,
          chunkBuffer,
          bytesReadTotal,
          chunkLen - bytesReadTotal,
          offset + bytesReadTotal
        );
        if (n <= 0) {
          throw new Error('Không thể đọc đủ dữ liệu tệp video cục bộ trong quá trình tải lên YouTube.');
        }
        bytesReadTotal += n;
      }

      const payload = bytesReadTotal === chunkBuffer.length ? chunkBuffer : chunkBuffer.subarray(0, bytesReadTotal);
      const endByte = offset + bytesReadTotal - 1;

      try {
        const uploadRes = await fetch(uploadUrl, {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${params.accessToken}`,
            'Content-Type': mimeType,
            'Content-Length': String(bytesReadTotal),
            'Content-Range': `bytes ${offset}-${endByte}/${totalSize}`,
          },
          body: payload,
          signal: AbortSignal.timeout(PER_CHUNK_TIMEOUT_MS),
        });

        // 200 / 201: Upload finished completely
        if (uploadRes.status === 200 || uploadRes.status === 201) {
          const uploadJson: any = await uploadRes.json().catch(() => ({}));
          if (!uploadJson?.id) {
            throw new Error(
              `YouTube trả về mã ${uploadRes.status} nhưng thiếu ID video: ${uploadJson?.error?.message || 'Unknown response'}`
            );
          }
          params.onProgress?.(totalSize, totalSize);
          return {
            externalPostId: String(uploadJson.id),
            externalPostUrl: `https://www.youtube.com/watch?v=${uploadJson.id}`,
            scheduledOnPlatform: useNativeSchedule,
          };
        }

        // 308 Resume Incomplete: chunk accepted, advance to next byte offset
        if (uploadRes.status === 308) {
          consecutiveChunkErrors = 0;
          const nextOffset = parseResumableRangeNextOffset(uploadRes.headers.get('range'));
          offset = nextOffset !== null ? nextOffset : endByte + 1;
          params.onProgress?.(Math.min(offset, totalSize), totalSize);
          continue;
        }

        // Transient HTTP errors (408 / 429 / 5xx): query committed offset & retry
        if (uploadRes.status >= 500 || uploadRes.status === 429 || uploadRes.status === 408) {
          const errText = await uploadRes.text().catch(() => '');
          throw new Error(`HTTP ${uploadRes.status} từ máy chủ YouTube: ${errText.slice(0, 200)}`);
        }

        // Non-retryable 4xx (e.g., 400 quota/metadata, 401 token, 403 forbidden, 404/410 expired session)
        const errJson: any = await uploadRes.json().catch(() => ({}));
        throw new Error(
          `YouTube upload video thất bại (${uploadRes.status}): ${errJson?.error?.message || 'Unknown error'}`
        );
      } catch (err: any) {
        const retryable =
          isRetryableUploadFailure(err) || /^HTTP (408|429|5\d\d)\b/.test(String(err?.message || ''));
        if (!retryable || consecutiveChunkErrors >= MAX_CHUNK_RETRIES) {
          const uploadedMb = (offset / (1024 * 1024)).toFixed(1);
          const rawReason = String(err?.message || 'Timeout / lỗi kết nối');
          if (isRetryableUploadFailure(err)) {
            throw new Error(
              `Quá thời gian chờ / mất kết nối khi tải lên YouTube tại ${uploadedMb}/${totalMb} MB sau ${consecutiveChunkErrors + 1} lần thử (${rawReason}). Vui lòng kiểm tra tốc độ mạng tải lên rồi bấm thử lại.`
            );
          }
          throw err;
        }

        consecutiveChunkErrors += 1;
        await sleepMs(Math.min(10_000, 1500 * Math.pow(2, consecutiveChunkErrors - 1)));

        // Query YouTube for exact committed byte offset before retrying
        try {
          const probeRes = await fetch(uploadUrl, {
            method: 'PUT',
            headers: {
              Authorization: `Bearer ${params.accessToken}`,
              'Content-Length': '0',
              'Content-Range': `bytes */${totalSize}`,
            },
            signal: AbortSignal.timeout(30_000),
          });
          if (probeRes.status === 200 || probeRes.status === 201) {
            const doneJson: any = await probeRes.json().catch(() => ({}));
            if (doneJson?.id) {
              params.onProgress?.(totalSize, totalSize);
              return {
                externalPostId: String(doneJson.id),
                externalPostUrl: `https://www.youtube.com/watch?v=${doneJson.id}`,
                scheduledOnPlatform: useNativeSchedule,
              };
            }
          } else if (probeRes.status === 308) {
            const committedOffset = parseResumableRangeNextOffset(probeRes.headers.get('range'));
            offset = committedOffset !== null ? committedOffset : 0;
            params.onProgress?.(Math.min(offset, totalSize), totalSize);
          } else if (probeRes.status === 404 || probeRes.status === 410) {
            throw new Error(
              'Phiên tải lên YouTube (resumable session) đã hết hạn giữa chừng. Vui lòng bấm thực thi lại.'
            );
          }
        } catch (probeErr: any) {
          if (String(probeErr?.message || '').includes('hết hạn giữa chừng')) {
            throw probeErr;
          }
          // Ignore probe network hiccup and retry current offset
        }
      }
    }

    throw new Error('Đã gửi hết dữ liệu video nhưng YouTube chưa trả về mã xác nhận video.');
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore close errors
    }
  }
}

async function uploadToTikTokReal(params: {
  accessToken: string;
  localFilePath: string | null;
  publicVideoUrl: string | null;
  job: CiPublishJob;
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
    const fileBuffer = fs.readFileSync(params.localFilePath);
    const initRes = await fetch('https://open.tiktokapis.com/v2/post/publish/video/init/', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${params.accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
      },
      body: JSON.stringify({
        post_info: {
          title: caption,
          privacy_level: privacyMap[params.job.visibility],
          disable_duet: false,
          disable_comment: false,
          disable_stitch: false,
        },
        source_info: {
          source: 'FILE_UPLOAD',
          video_size: fileBuffer.length,
          chunk_size: fileBuffer.length,
          total_chunk_count: 1,
        },
      }),
      signal: AbortSignal.timeout(25_000),
    });
    const initJson: any = await initRes.json().catch(() => ({}));
    if (!initRes.ok || !initJson?.data?.upload_url || !initJson?.data?.publish_id) {
      throw new Error(
        `TikTok API từ chối khởi tạo đăng video (${initRes.status}): ${initJson?.error?.message || 'Check scope video.publish'}`
      );
    }

    const putRes = await fetch(String(initJson.data.upload_url), {
      method: 'PUT',
      headers: {
        'Content-Type': detectVideoMimeType(params.localFilePath),
        'Content-Length': String(fileBuffer.length),
        'Content-Range': `bytes 0-${fileBuffer.length - 1}/${fileBuffer.length}`,
      },
      body: fileBuffer,
      signal: AbortSignal.timeout(600_000),
    });
    if (!putRes.ok) {
      throw new Error(`TikTok upload binary video thất bại (HTTP ${putRes.status}).`);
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
          privacy_level: privacyMap[params.job.visibility],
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

export async function executePublishJobNow(
  ownerId: string,
  jobId: string
): Promise<CiPublishJob> {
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
  let account = getCiSocialAccountById(ownerId, existing.socialAccountId);
  if (account) {
    account = await ensureFreshSocialAccountForPublish(ownerId, account);
  }
  const preflight = evaluatePublishPreflight({ ownerId, job: existing, content, account });

  const startIso = new Date().toISOString();
  const publishingState: CiPublishJob = {
    ...existing,
    status: 'publishing',
    preflightPassed: preflight.passed,
    preflightChecks: preflight.checks,
    retryCount: existing.status === 'failed' ? existing.retryCount + 1 : existing.retryCount,
    uploadProgress: {
      percent: 2,
      uploadedBytes: 0,
      totalBytes: 0,
      stage: `Đang kết nối API ${existing.platform.toUpperCase()}...`,
      updatedAt: startIso,
    },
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
  saveCiPublishJob(publishingState);

  try {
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
    publishingState.uploadProgress = {
      percent: 5,
      uploadedBytes: 0,
      totalBytes: localFileSize,
      stage: `Đang khởi tạo phiên tải lên ${existing.platform.toUpperCase()}...`,
      updatedAt: new Date().toISOString(),
    };
    publishingState.updatedAt = publishingState.uploadProgress.updatedAt;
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
      let lastLoggedQuarter = 0;
      result = await uploadToYouTubeReal({
        accessToken: token.accessToken,
        localFilePath,
        job: publishingState,
        onProgress: (uploadedBytes, totalBytes) => {
          const nowMs = Date.now();
          const nowIso = new Date(nowMs).toISOString();
          const rawPct =
            totalBytes > 0 ? Math.min(99, Math.max(5, Math.round((uploadedBytes / totalBytes) * 100))) : 10;
          const pct = uploadedBytes >= totalBytes && totalBytes > 0 ? 100 : rawPct;
          const upMb = (uploadedBytes / (1024 * 1024)).toFixed(1);
          const totMb = (totalBytes / (1024 * 1024)).toFixed(1);
          publishingState.uploadProgress = {
            percent: pct,
            uploadedBytes,
            totalBytes,
            stage:
              pct >= 100
                ? 'Đang hoàn tất xác nhận video trên YouTube...'
                : `Đang tải lên YouTube (${upMb}/${totMb} MB)`,
            updatedAt: nowIso,
          };
          publishingState.updatedAt = nowIso;
          const quarter = Math.floor(pct / 25);
          if (quarter > lastLoggedQuarter && pct < 100) {
            lastLoggedQuarter = quarter;
            publishingState.publishLogs = [
              makePublishLog(
                'info',
                'UPLOAD_PROGRESS',
                `Đang tải video lên YouTube: ${pct}% (${upMb}/${totMb} MB)...`
              ),
              ...publishingState.publishLogs,
            ].slice(0, 40);
          }
          saveCiPublishJob(publishingState);
        },
      });
    } else if (existing.platform === 'tiktok') {
      publishingState.uploadProgress = {
        percent: 25,
        uploadedBytes: 0,
        totalBytes: localFileSize,
        stage: 'Đang đẩy video lên máy chủ TikTok...',
        updatedAt: new Date().toISOString(),
      };
      saveCiPublishJob(publishingState);
      result = await uploadToTikTokReal({
        accessToken: token.accessToken,
        localFilePath,
        publicVideoUrl,
        job: publishingState,
      });
    } else {
      if (!token.pageId || !token.pageAccessToken) {
        throw new Error(
          'Facebook Graph API yêu cầu kết nối một Facebook Page (pages_manage_posts) có Page Access Token hợp lệ.'
        );
      }
      publishingState.uploadProgress = {
        percent: 25,
        uploadedBytes: 0,
        totalBytes: localFileSize,
        stage: 'Đang đẩy video lên Facebook Graph API...',
        updatedAt: new Date().toISOString(),
      };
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
      uploadProgress: {
        percent: 100,
        uploadedBytes: localFileSize,
        totalBytes: localFileSize,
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
    const prevProg = publishingState.uploadProgress;
    const failedJob: CiPublishJob = {
      ...publishingState,
      status: 'failed',
      lastError: errMsg.slice(0, 1000),
      uploadProgress: prevProg
        ? {
            ...prevProg,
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
      const executed = await executePublishJobNow(params.ownerId, confirmed.id);
      jobs.push(executed);
    } else {
      jobs.push(confirmed);
    }
  }

  const finalContent = getCiContentItemById(params.ownerId, existingContent.id) || existingContent;
  return { content: finalContent, jobs };
}

