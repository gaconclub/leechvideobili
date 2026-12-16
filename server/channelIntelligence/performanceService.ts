import { Type } from '@google/genai';
import type {
  CiChannelPerformanceDetailResponse,
  CiChannelVideoPerformance,
  CiDataSourceType,
  CiLivePerformanceSyncResult,
  CiMetricRecordScope,
  CiPerformanceAnomaly,
  CiPerformanceInsightReport,
  CiPerformanceOverviewResponse,
  CiPerformancePeriodSummary,
  CiPerformanceSnapshot,
  CiPerformanceTimeSeriesPoint,
  CiPlatformId,
  CiVideoRecommendationTier,
} from '../../src/types/channelIntelligence';
import { callGeminiStructuredJson } from './aiOrchestratorService';
import { buildProjectContextBlock, SPECIALIST_AGENT_PROMPTS } from './prompts';
import { fetchFullChannelVideos } from './researchService';
import {
  getDecryptedSocialToken,
  refreshSocialAccountHealthOrToken,
} from './socialOAuthService';
import {
  addCiMemory,
  appendCiAuditLog,
  createCiRecommendation,
  findCiPerformanceSnapshotForDailySync,
  generateCiId,
  getCiContentItemById,
  getCiProjectById,
  getCiPublishJobById,
  getCiReferenceChannelById,
  getCiSocialAccountById,
  listCiMemories,
  listCiPerformanceReports,
  listCiPerformanceSnapshots,
  listCiPublishJobs,
  listCiSocialAccounts,
  saveCiPerformanceReport,
  saveCiPerformanceSnapshot,
  updateCiSocialAccountRecord,
} from './store';

const VALID_PLATFORMS = new Set<CiPlatformId>(['youtube', 'tiktok', 'facebook']);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function todayIsoDate(): string {
  return new Date().toISOString().slice(0, 10);
}

function shiftIsoDate(baseDate: string, deltaDays: number): string {
  const ms = Date.parse(`${baseDate}T00:00:00.000Z`);
  if (!Number.isFinite(ms)) return todayIsoDate();
  return new Date(ms + deltaDays * 86_400_000).toISOString().slice(0, 10);
}

function normalizePeriodDays(raw?: number): number {
  const n = Number(raw);
  if (n === 7 || n === 30 || n === 90 || n === 365) return n;
  if (Number.isFinite(n) && n >= 1 && n <= 365) return Math.round(n);
  return 30;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function parseOptionalBoundedPct(val: unknown, label: string): number | null {
  if (val === null || val === undefined || val === '') return null;
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0 || num > 100) {
    throw new Error(`${label} phải nằm trong khoảng 0 đến 100%.`);
  }
  return round2(num);
}

function parseNonNegativeNumber(
  val: unknown,
  label: string,
  max: number,
  integer = false
): number {
  if (val === null || val === undefined || val === '') return 0;
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0 || num > max) {
    throw new Error(`${label} không hợp lệ (phải là số từ 0 đến ${max.toLocaleString('vi-VN')}).`);
  }
  return integer ? Math.round(num) : round2(num);
}

async function fetchJsonWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = 12_000
): Promise<{ ok: boolean; status: number; data: any }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: ctrl.signal });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  } finally {
    clearTimeout(timer);
  }
}

// =========================================================================
// 1. VALIDATED MANUAL / VERIFIED USER SNAPSHOT RECORDING
// =========================================================================

export function recordPerformanceSnapshotValidated(input: {
  ownerId: string;
  projectId?: string | null;
  socialAccountId?: string | null;
  publishJobId?: string | null;
  contentItemId?: string | null;
  platform: CiPlatformId;
  scope: CiMetricRecordScope;
  externalId?: string;
  title: string;
  snapshotDate?: string;
  views?: number;
  watchTimeHours?: number;
  avgRetentionPct?: number | null;
  ctrPct?: number | null;
  likes?: number;
  comments?: number;
  shares?: number;
  subscriberDelta?: number;
  actualRevenueUsd?: number;
  notes?: string;
}): CiPerformanceSnapshot {
  if (!VALID_PLATFORMS.has(input.platform)) {
    throw new Error('Nền tảng không hợp lệ (chỉ hỗ trợ youtube, tiktok, facebook).');
  }
  if (input.scope !== 'channel' && input.scope !== 'video') {
    throw new Error('Phạm vi bản ghi không hợp lệ (chỉ hỗ trợ channel hoặc video).');
  }

  const title = String(input.title || '').trim();
  if (!title || title.length > 300) {
    throw new Error('Vui lòng nhập tiêu đề kênh/video hợp lệ (1–300 ký tự).');
  }

  const snapshotDate = String(input.snapshotDate || todayIsoDate()).trim();
  if (!DATE_RE.test(snapshotDate) || !Number.isFinite(Date.parse(`${snapshotDate}T00:00:00Z`))) {
    throw new Error('Ngày ghi nhận không đúng định dạng YYYY-MM-DD.');
  }

  let projectId = input.projectId ? String(input.projectId).trim() : null;
  let socialAccountId = input.socialAccountId ? String(input.socialAccountId).trim() : null;
  let publishJobId = input.publishJobId ? String(input.publishJobId).trim() : null;
  let contentItemId = input.contentItemId ? String(input.contentItemId).trim() : null;
  let externalId = String(input.externalId || '').trim().slice(0, 200);

  if (projectId && !getCiProjectById(input.ownerId, projectId)) {
    throw new Error('Không tìm thấy dự án liên kết thuộc quyền sở hữu của bạn.');
  }
  if (socialAccountId) {
    const acc = getCiSocialAccountById(input.ownerId, socialAccountId);
    if (!acc) {
      throw new Error('Không tìm thấy tài khoản MXH liên kết.');
    }
    if (!projectId && acc.projectId) projectId = acc.projectId;
    if (!externalId) externalId = acc.externalAccountId;
  }
  if (publishJobId) {
    const job = getCiPublishJobById(input.ownerId, publishJobId);
    if (!job) {
      throw new Error('Không tìm thấy lệnh đăng tải liên kết.');
    }
    if (!projectId && job.projectId) projectId = job.projectId;
    if (!socialAccountId) socialAccountId = job.socialAccountId;
    if (!contentItemId) contentItemId = job.contentItemId;
    if (!externalId && job.externalPostId) externalId = job.externalPostId;
  }
  if (contentItemId && !getCiContentItemById(input.ownerId, contentItemId)) {
    throw new Error('Không tìm thấy nội dung liên kết trong Thư viện.');
  }

  const views = parseNonNegativeNumber(input.views, 'Lượt xem', 100_000_000_000, true);
  const watchTimeHours = parseNonNegativeNumber(input.watchTimeHours, 'Giờ xem', 1_000_000_000);
  const avgRetentionPct = parseOptionalBoundedPct(input.avgRetentionPct, 'Tỷ lệ giữ chân TB');
  const ctrPct = parseOptionalBoundedPct(input.ctrPct, 'Tỷ lệ nhấp CTR');
  const likes = parseNonNegativeNumber(input.likes, 'Lượt thích', 10_000_000_000, true);
  const comments = parseNonNegativeNumber(input.comments, 'Bình luận', 1_000_000_000, true);
  const shares = parseNonNegativeNumber(input.shares, 'Lượt chia sẻ', 1_000_000_000, true);
  const actualRevenueUsd = parseNonNegativeNumber(
    input.actualRevenueUsd,
    'Doanh thu thực tế (USD)',
    100_000_000
  );

  const subRaw =
    input.subscriberDelta === undefined || input.subscriberDelta === null
      ? 0
      : Number(input.subscriberDelta);
  if (!Number.isFinite(subRaw) || subRaw < -100_000_000 || subRaw > 1_000_000_000) {
    throw new Error('Biến động người đăng ký không hợp lệ.');
  }
  const subscriberDelta = Math.round(subRaw);

  const now = new Date().toISOString();
  const snapshot: CiPerformanceSnapshot = {
    id: generateCiId('perf'),
    ownerId: input.ownerId,
    projectId,
    socialAccountId,
    publishJobId,
    contentItemId,
    platform: input.platform,
    scope: input.scope,
    externalId,
    title,
    snapshotDate,
    views,
    watchTimeHours,
    avgRetentionPct,
    ctrPct,
    likes,
    comments,
    shares,
    subscriberDelta,
    actualRevenueUsd,
    dataSource: 'user_input',
    notes: String(input.notes || '').trim().slice(0, 1000),
    createdAt: now,
    updatedAt: now,
  };

  saveCiPerformanceSnapshot(snapshot);
  appendCiAuditLog({
    ownerId: input.ownerId,
    action: 'PERFORMANCE_SNAPSHOT_RECORDED',
    targetType: 'performance_snapshot',
    targetId: snapshot.id,
    summary: `Ghi nhận số liệu thực tế (${snapshot.platform}/${snapshot.scope}): "${snapshot.title}" ngày ${snapshot.snapshotDate} — ${snapshot.views.toLocaleString('vi-VN')} lượt xem.`,
  });

  return snapshot;
}

// =========================================================================
// 2. REAL OFFICIAL API SYNC FROM CONNECTED CI-08 ACCOUNTS & CI-09 JOBS
// =========================================================================

export async function syncLiveSocialPerformance(params: {
  ownerId: string;
  projectId?: string | null;
  accountId?: string | null;
}): Promise<CiLivePerformanceSyncResult> {
  const syncedAt = new Date().toISOString();
  const dateStr = todayIsoDate();

  let accounts = listCiSocialAccounts({
    ownerId: params.ownerId,
    projectId: params.projectId || undefined,
  });
  if (params.accountId) {
    accounts = accounts.filter((a) => a.id === params.accountId);
  }

  if (accounts.length === 0) {
    return {
      syncedCount: 0,
      syncedSnapshots: [],
      accountResults: [],
      syncedAt,
    };
  }

  const syncedSnapshots: CiPerformanceSnapshot[] = [];
  const accountResults: CiLivePerformanceSyncResult['accountResults'] = [];

  for (const account of accounts) {
    if (account.status === 'revoked' || account.status === 'expired') {
      accountResults.push({
        accountId: account.id,
        displayName: account.displayName,
        platform: account.platform,
        ok: false,
        message: 'Tài khoản đang ở trạng thái hết hạn/đã thu hồi. Vui lòng kết nối lại trong CI-08.',
      });
      continue;
    }

    const token = getDecryptedSocialToken(params.ownerId, account.id);
    if (!token?.accessToken) {
      accountResults.push({
        accountId: account.id,
        displayName: account.displayName,
        platform: account.platform,
        ok: false,
        message: 'Không tìm thấy OAuth access token hợp lệ trong kho bảo mật máy chủ.',
      });
      continue;
    }

    try {
      if (account.platform === 'youtube') {
        const chRes = await fetchJsonWithTimeout(
          'https://www.googleapis.com/youtube/v3/channels?part=statistics,snippet&mine=true',
          {
            headers: {
              Authorization: `Bearer ${token.accessToken}`,
              Accept: 'application/json',
            },
          }
        );

        if (!chRes.ok || !Array.isArray(chRes.data?.items) || chRes.data.items.length === 0) {
          const errMsg =
            chRes.data?.error?.message ||
            `YouTube Data API trả về HTTP ${chRes.status} (kiểm tra scope youtube.readonly).`;
          accountResults.push({
            accountId: account.id,
            displayName: account.displayName,
            platform: 'youtube',
            ok: false,
            message: errMsg,
          });
          continue;
        }

        const ytItem = chRes.data.items[0];
        const stats = ytItem.statistics || {};
        const views = Number(stats.viewCount) || 0;
        const subscribers = Number(stats.subscriberCount) || 0;
        const prevSubs = typeof account.followerCount === 'number' ? account.followerCount : subscribers;
        const subDelta = subscribers - prevSubs;

        updateCiSocialAccountRecord(params.ownerId, account.id, {
          followerCount: subscribers,
          lastCheckedAt: syncedAt,
          lastError: '',
        });

        const existingDaily = findCiPerformanceSnapshotForDailySync({
          ownerId: params.ownerId,
          platform: 'youtube',
          scope: 'channel',
          externalId: account.externalAccountId,
          snapshotDate: dateStr,
        });

        const chSnapshot: CiPerformanceSnapshot = {
          id: existingDaily?.id || generateCiId('perf'),
          ownerId: params.ownerId,
          projectId: account.projectId,
          socialAccountId: account.id,
          publishJobId: null,
          contentItemId: null,
          platform: 'youtube',
          scope: 'channel',
          externalId: account.externalAccountId,
          title: `${account.displayName} (Tổng kênh YouTube)`,
          snapshotDate: dateStr,
          views,
          watchTimeHours: existingDaily?.watchTimeHours || 0,
          avgRetentionPct: existingDaily?.avgRetentionPct ?? null,
          ctrPct: existingDaily?.ctrPct ?? null,
          likes: existingDaily?.likes || 0,
          comments: existingDaily?.comments || 0,
          shares: existingDaily?.shares || 0,
          subscriberDelta: subDelta,
          actualRevenueUsd: existingDaily?.actualRevenueUsd || 0,
          dataSource: 'official_api',
          notes: `Đồng bộ YouTube Data API v3 · ${subscribers.toLocaleString('vi-VN')} subscribers · ${Number(stats.videoCount || 0)} video công khai.`,
          createdAt: existingDaily?.createdAt || syncedAt,
          updatedAt: syncedAt,
        };
        saveCiPerformanceSnapshot(chSnapshot);
        syncedSnapshots.push(chSnapshot);

        // Also sync individual published videos for this YouTube account
        const ytJobs = listCiPublishJobs({
          ownerId: params.ownerId,
          socialAccountId: account.id,
          status: 'published',
        }).filter((j) => j.externalPostId);

        let videoSyncCount = 0;
        if (ytJobs.length > 0) {
          const batchJobs = ytJobs.slice(0, 25);
          const idsParam = batchJobs.map((j) => encodeURIComponent(j.externalPostId)).join(',');
          const vidRes = await fetchJsonWithTimeout(
            `https://www.googleapis.com/youtube/v3/videos?part=statistics,snippet&id=${idsParam}`,
            {
              headers: {
                Authorization: `Bearer ${token.accessToken}`,
                Accept: 'application/json',
              },
            }
          );
          if (vidRes.ok && Array.isArray(vidRes.data?.items)) {
            for (const vItem of vidRes.data.items) {
              const matchedJob = batchJobs.find((j) => j.externalPostId === vItem.id);
              if (!matchedJob) continue;
              const vStats = vItem.statistics || {};
              const existingVid = findCiPerformanceSnapshotForDailySync({
                ownerId: params.ownerId,
                platform: 'youtube',
                scope: 'video',
                externalId: matchedJob.externalPostId,
                snapshotDate: dateStr,
              });
              const vidSnap: CiPerformanceSnapshot = {
                id: existingVid?.id || generateCiId('perf'),
                ownerId: params.ownerId,
                projectId: matchedJob.projectId || account.projectId,
                socialAccountId: account.id,
                publishJobId: matchedJob.id,
                contentItemId: matchedJob.contentItemId,
                platform: 'youtube',
                scope: 'video',
                externalId: matchedJob.externalPostId,
                title: vItem.snippet?.title || matchedJob.publishTitle,
                snapshotDate: dateStr,
                views: Number(vStats.viewCount) || 0,
                watchTimeHours: existingVid?.watchTimeHours || 0,
                avgRetentionPct: existingVid?.avgRetentionPct ?? null,
                ctrPct: existingVid?.ctrPct ?? null,
                likes: Number(vStats.likeCount) || 0,
                comments: Number(vStats.commentCount) || 0,
                shares: existingVid?.shares || 0,
                subscriberDelta: existingVid?.subscriberDelta || 0,
                actualRevenueUsd: existingVid?.actualRevenueUsd || 0,
                dataSource: 'official_api',
                notes: 'Đồng bộ từ YouTube Data API v3 (watchTime/CTR/doanh thu cần thêm YouTube Analytics API hoặc nhập từ YouTube Studio).',
                createdAt: existingVid?.createdAt || syncedAt,
                updatedAt: syncedAt,
              };
              saveCiPerformanceSnapshot(vidSnap);
              syncedSnapshots.push(vidSnap);
              videoSyncCount += 1;
            }
          }
        }

        accountResults.push({
          accountId: account.id,
          displayName: account.displayName,
          platform: 'youtube',
          ok: true,
          message: `Đã đồng bộ kênh (${views.toLocaleString('vi-VN')} lượt xem, ${subscribers.toLocaleString('vi-VN')} sub) và ${videoSyncCount} video đã đăng.`,
        });
      } else if (account.platform === 'tiktok') {
        const scopeSet = new Set(
          (account.scopes || []).map((s) => String(s).trim().toLowerCase()).filter(Boolean)
        );
        const userFields = ['open_id', 'display_name', 'avatar_url'];
        if (scopeSet.has('user.info.profile')) userFields.push('username', 'profile_deep_link');
        if (scopeSet.has('user.info.stats')) userFields.push('follower_count', 'likes_count', 'video_count');

        let ttRes = await fetchJsonWithTimeout(
          `https://open.tiktokapis.com/v2/user/info/?fields=${encodeURIComponent(userFields.join(','))}`,
          {
            headers: {
              Authorization: `Bearer ${token.accessToken}`,
              Accept: 'application/json',
            },
          }
        );
        let userObj = ttRes.data?.data?.user;
        if ((!ttRes.ok || !userObj) && userFields.length > 3) {
          ttRes = await fetchJsonWithTimeout(
            'https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name,avatar_url',
            {
              headers: {
                Authorization: `Bearer ${token.accessToken}`,
                Accept: 'application/json',
              },
            }
          );
          userObj = ttRes.data?.data?.user;
        }

        if (!ttRes.ok || !userObj) {
          const errMsg =
            ttRes.data?.error?.message ||
            `TikTok API trả về HTTP ${ttRes.status} (kiểm tra quyền user.info.basic / Display API).`;
          accountResults.push({
            accountId: account.id,
            displayName: account.displayName,
            platform: 'tiktok',
            ok: false,
            message: errMsg,
          });
          continue;
        }

        const resolvedName =
          String(userObj.display_name || userObj.username || '').trim() || account.displayName;
        const resolvedUsername = String(userObj.username || '').trim().replace(/^@+/, '');
        const resolvedHandle = resolvedUsername
          ? `@${resolvedUsername}`
          : userObj.display_name
            ? `@${String(userObj.display_name).trim().replace(/\s+/g, '')}`
            : account.handle;
        const resolvedAvatar =
          String(userObj.avatar_url || '').trim() || account.avatarUrl;
        const followers =
          typeof userObj.follower_count === 'number'
            ? userObj.follower_count
            : typeof account.followerCount === 'number'
              ? account.followerCount
              : 0;
        const likes = typeof userObj.likes_count === 'number' ? userObj.likes_count : 0;
        const prevFollowers =
          typeof account.followerCount === 'number' ? account.followerCount : followers;

        updateCiSocialAccountRecord(params.ownerId, account.id, {
          displayName: resolvedName,
          handle: resolvedHandle,
          avatarUrl: resolvedAvatar,
          followerCount: typeof userObj.follower_count === 'number' ? followers : account.followerCount,
          lastCheckedAt: syncedAt,
          lastError: '',
        });

        // Also sync recent TikTok videos when video.list scope is granted
        let syncedVideoCount = 0;
        let totalVideoViews = 0;
        let totalVideoLikes = 0;
        let totalVideoComments = 0;
        let totalVideoShares = 0;
        if (scopeSet.has('video.list')) {
          let cursor: number | undefined;
          for (let page = 0; page < 2; page += 1) {
            const vidRes = await fetchJsonWithTimeout(
              'https://open.tiktokapis.com/v2/video/list/?fields=id,title,video_description,cover_image_url,share_url,duration,create_time,view_count,like_count,comment_count,share_count',
              {
                method: 'POST',
                headers: {
                  Authorization: `Bearer ${token.accessToken}`,
                  'Content-Type': 'application/json',
                  Accept: 'application/json',
                },
                body: JSON.stringify(cursor ? { max_count: 20, cursor } : { max_count: 20 }),
              }
            );
            const videos = Array.isArray(vidRes.data?.data?.videos) ? vidRes.data.data.videos : [];
            if (!vidRes.ok || videos.length === 0) break;
            for (const tv of videos) {
              const vId = String(tv.id || '');
              if (!vId) continue;
              const vViews = Number(tv.view_count) || 0;
              const vLikes = Number(tv.like_count) || 0;
              const vComments = Number(tv.comment_count) || 0;
              const vShares = Number(tv.share_count) || 0;
              totalVideoViews += vViews;
              totalVideoLikes += vLikes;
              totalVideoComments += vComments;
              totalVideoShares += vShares;
              syncedVideoCount += 1;

              const existingVidSnap = findCiPerformanceSnapshotForDailySync({
                ownerId: params.ownerId,
                platform: 'tiktok',
                scope: 'video',
                externalId: vId,
                snapshotDate: dateStr,
              });
              const vidSnap: CiPerformanceSnapshot = {
                id: existingVidSnap?.id || generateCiId('perf'),
                ownerId: params.ownerId,
                projectId: account.projectId,
                socialAccountId: account.id,
                publishJobId: existingVidSnap?.publishJobId || null,
                contentItemId: existingVidSnap?.contentItemId || null,
                platform: 'tiktok',
                scope: 'video',
                externalId: vId,
                title: String(tv.title || tv.video_description || `TikTok Video #${vId}`).slice(0, 180),
                snapshotDate: dateStr,
                views: vViews,
                watchTimeHours: existingVidSnap?.watchTimeHours || 0,
                avgRetentionPct: existingVidSnap?.avgRetentionPct ?? null,
                ctrPct: existingVidSnap?.ctrPct ?? null,
                likes: vLikes,
                comments: vComments,
                shares: vShares,
                subscriberDelta: 0,
                actualRevenueUsd: existingVidSnap?.actualRevenueUsd || 0,
                dataSource: 'official_api',
                notes: String(tv.share_url || ''),
                createdAt: existingVidSnap?.createdAt || syncedAt,
                updatedAt: syncedAt,
              };
              saveCiPerformanceSnapshot(vidSnap);
              syncedSnapshots.push(vidSnap);
            }
            if (!vidRes.data?.data?.has_more || !vidRes.data?.data?.cursor) break;
            cursor = Number(vidRes.data.data.cursor);
          }
        }

        const existingDaily = findCiPerformanceSnapshotForDailySync({
          ownerId: params.ownerId,
          platform: 'tiktok',
          scope: 'channel',
          externalId: account.externalAccountId,
          snapshotDate: dateStr,
        });

        const ttSnap: CiPerformanceSnapshot = {
          id: existingDaily?.id || generateCiId('perf'),
          ownerId: params.ownerId,
          projectId: account.projectId,
          socialAccountId: account.id,
          publishJobId: null,
          contentItemId: null,
          platform: 'tiktok',
          scope: 'channel',
          externalId: account.externalAccountId,
          title: `${resolvedName} (Kênh TikTok)`,
          snapshotDate: dateStr,
          views: totalVideoViews > 0 ? totalVideoViews : existingDaily?.views || 0,
          watchTimeHours: existingDaily?.watchTimeHours || 0,
          avgRetentionPct: existingDaily?.avgRetentionPct ?? null,
          ctrPct: existingDaily?.ctrPct ?? null,
          likes: likes > 0 ? likes : totalVideoLikes,
          comments: totalVideoComments > 0 ? totalVideoComments : existingDaily?.comments || 0,
          shares: totalVideoShares > 0 ? totalVideoShares : existingDaily?.shares || 0,
          subscriberDelta: followers - prevFollowers,
          actualRevenueUsd: existingDaily?.actualRevenueUsd || 0,
          dataSource: 'official_api',
          notes: `Đồng bộ TikTok API v2 · ${followers.toLocaleString('vi-VN')} followers · ${likes.toLocaleString('vi-VN')} tổng tim · ${Number(userObj.video_count || syncedVideoCount)} video.`,
          createdAt: existingDaily?.createdAt || syncedAt,
          updatedAt: syncedAt,
        };
        saveCiPerformanceSnapshot(ttSnap);
        syncedSnapshots.push(ttSnap);

        accountResults.push({
          accountId: account.id,
          displayName: resolvedName,
          platform: 'tiktok',
          ok: true,
          message: scopeSet.has('video.list')
            ? `Đã đồng bộ TikTok "${resolvedName}" (${followers.toLocaleString('vi-VN')} followers, ${syncedVideoCount} video).`
            : `Đã cập nhật tên TikTok "${resolvedName}". Để lấy danh sách video & follower, hãy bật thêm Display API (user.info.profile, user.info.stats, video.list) trong TikTok Sandbox rồi kết nối lại.`,
        });
      } else if (account.platform === 'facebook') {
        const fbToken = token.pageAccessToken || token.accessToken;
        const pageId = token.pageId || account.externalAccountId;
        const fbRes = await fetchJsonWithTimeout(
          `https://graph.facebook.com/v21.0/${encodeURIComponent(pageId)}?fields=name,fan_count,followers_count`,
          {
            headers: {
              Authorization: `Bearer ${fbToken}`,
              Accept: 'application/json',
            },
          }
        );

        if (!fbRes.ok || fbRes.data?.error) {
          const errMsg =
            fbRes.data?.error?.message ||
            `Facebook Graph API trả về HTTP ${fbRes.status} (kiểm tra quyền pages_read_engagement).`;
          accountResults.push({
            accountId: account.id,
            displayName: account.displayName,
            platform: 'facebook',
            ok: false,
            message: errMsg,
          });
          continue;
        }

        const followers = Number(fbRes.data?.followers_count ?? fbRes.data?.fan_count ?? 0);
        const prevFollowers = typeof account.followerCount === 'number' ? account.followerCount : followers;

        updateCiSocialAccountRecord(params.ownerId, account.id, {
          followerCount: followers,
          lastCheckedAt: syncedAt,
          lastError: '',
        });

        const existingDaily = findCiPerformanceSnapshotForDailySync({
          ownerId: params.ownerId,
          platform: 'facebook',
          scope: 'channel',
          externalId: pageId,
          snapshotDate: dateStr,
        });

        const fbSnap: CiPerformanceSnapshot = {
          id: existingDaily?.id || generateCiId('perf'),
          ownerId: params.ownerId,
          projectId: account.projectId,
          socialAccountId: account.id,
          publishJobId: null,
          contentItemId: null,
          platform: 'facebook',
          scope: 'channel',
          externalId: pageId,
          title: `${account.displayName} (Facebook Page)`,
          snapshotDate: dateStr,
          views: existingDaily?.views || 0,
          watchTimeHours: existingDaily?.watchTimeHours || 0,
          avgRetentionPct: existingDaily?.avgRetentionPct ?? null,
          ctrPct: existingDaily?.ctrPct ?? null,
          likes: existingDaily?.likes || 0,
          comments: existingDaily?.comments || 0,
          shares: existingDaily?.shares || 0,
          subscriberDelta: followers - prevFollowers,
          actualRevenueUsd: existingDaily?.actualRevenueUsd || 0,
          dataSource: 'official_api',
          notes: `Đồng bộ Facebook Graph API v21 · ${followers.toLocaleString('vi-VN')} người theo dõi Page.`,
          createdAt: existingDaily?.createdAt || syncedAt,
          updatedAt: syncedAt,
        };
        saveCiPerformanceSnapshot(fbSnap);
        syncedSnapshots.push(fbSnap);

        // Sync published Facebook video jobs if present
        const fbJobs = listCiPublishJobs({
          ownerId: params.ownerId,
          socialAccountId: account.id,
          status: 'published',
        }).filter((j) => j.externalPostId);

        let fbVideoCount = 0;
        for (const job of fbJobs.slice(0, 15)) {
          const vRes = await fetchJsonWithTimeout(
            `https://graph.facebook.com/v21.0/${encodeURIComponent(job.externalPostId)}?fields=views,likes.summary(true),comments.summary(true)`,
            {
              headers: {
                Authorization: `Bearer ${fbToken}`,
                Accept: 'application/json',
              },
            }
          );
          if (!vRes.ok || vRes.data?.error) continue;
          const existingVid = findCiPerformanceSnapshotForDailySync({
            ownerId: params.ownerId,
            platform: 'facebook',
            scope: 'video',
            externalId: job.externalPostId,
            snapshotDate: dateStr,
          });
          const fbVidSnap: CiPerformanceSnapshot = {
            id: existingVid?.id || generateCiId('perf'),
            ownerId: params.ownerId,
            projectId: job.projectId || account.projectId,
            socialAccountId: account.id,
            publishJobId: job.id,
            contentItemId: job.contentItemId,
            platform: 'facebook',
            scope: 'video',
            externalId: job.externalPostId,
            title: job.publishTitle,
            snapshotDate: dateStr,
            views: Number(vRes.data?.views) || 0,
            watchTimeHours: existingVid?.watchTimeHours || 0,
            avgRetentionPct: existingVid?.avgRetentionPct ?? null,
            ctrPct: existingVid?.ctrPct ?? null,
            likes: Number(vRes.data?.likes?.summary?.total_count) || 0,
            comments: Number(vRes.data?.comments?.summary?.total_count) || 0,
            shares: existingVid?.shares || 0,
            subscriberDelta: 0,
            actualRevenueUsd: existingVid?.actualRevenueUsd || 0,
            dataSource: 'official_api',
            notes: 'Đồng bộ từ Facebook Graph API v21.',
            createdAt: existingVid?.createdAt || syncedAt,
            updatedAt: syncedAt,
          };
          saveCiPerformanceSnapshot(fbVidSnap);
          syncedSnapshots.push(fbVidSnap);
          fbVideoCount += 1;
        }

        accountResults.push({
          accountId: account.id,
          displayName: account.displayName,
          platform: 'facebook',
          ok: true,
          message: `Đã đồng bộ Facebook Page (${followers.toLocaleString('vi-VN')} followers) và ${fbVideoCount} video.`,
        });
      }
    } catch (err: any) {
      accountResults.push({
        accountId: account.id,
        displayName: account.displayName,
        platform: account.platform,
        ok: false,
        message: String(err?.message || 'Lỗi kết nối API nền tảng.'),
      });
    }
  }

  appendCiAuditLog({
    ownerId: params.ownerId,
    action: 'PERFORMANCE_LIVE_SYNC',
    targetType: 'performance',
    targetId: params.projectId || params.ownerId,
    summary: `Đồng bộ số liệu hiệu suất API thật: ${syncedSnapshots.length} bản ghi từ ${accounts.length} tài khoản kết nối.`,
  });

  return {
    syncedCount: syncedSnapshots.length,
    syncedSnapshots,
    accountResults,
    syncedAt,
  };
}

// =========================================================================
// 3. DETERMINISTIC ANALYTICS AGGREGATOR & ANOMALY DETECTOR
// =========================================================================

function computeAggregateMetrics(snapshots: CiPerformanceSnapshot[]) {
  let totalViews = 0;
  let totalWatchTimeHours = 0;
  let totalLikes = 0;
  let totalComments = 0;
  let totalShares = 0;
  let netSubscribers = 0;
  let totalRevenueUsd = 0;
  let retentionSum = 0;
  let retentionCount = 0;
  let ctrSum = 0;
  let ctrCount = 0;
  let officialApiCount = 0;
  let userInputCount = 0;

  for (const s of snapshots) {
    totalViews += s.views;
    totalWatchTimeHours += s.watchTimeHours;
    totalLikes += s.likes;
    totalComments += s.comments;
    totalShares += s.shares;
    netSubscribers += s.subscriberDelta;
    totalRevenueUsd += s.actualRevenueUsd;
    if (typeof s.avgRetentionPct === 'number') {
      retentionSum += s.avgRetentionPct;
      retentionCount += 1;
    }
    if (typeof s.ctrPct === 'number') {
      ctrSum += s.ctrPct;
      ctrCount += 1;
    }
    if (s.dataSource === 'official_api') officialApiCount += 1;
    else userInputCount += 1;
  }

  const interactions = totalLikes + totalComments + totalShares;
  const engagementRatePct = totalViews > 0 ? round2((interactions / totalViews) * 100) : 0;

  return {
    totalViews,
    totalWatchTimeHours: round2(totalWatchTimeHours),
    avgRetentionPct: retentionCount > 0 ? round2(retentionSum / retentionCount) : null,
    avgCtrPct: ctrCount > 0 ? round2(ctrSum / ctrCount) : null,
    totalLikes,
    totalComments,
    totalShares,
    netSubscribers,
    totalRevenueUsd: round2(totalRevenueUsd),
    engagementRatePct,
    officialApiCount,
    userInputCount,
  };
}

function pctDelta(current: number, previous: number): number | null {
  if (previous <= 0) return null;
  return round2(((current - previous) / previous) * 100);
}

function detectDeterministicAnomalies(snapshots: CiPerformanceSnapshot[]): CiPerformanceAnomaly[] {
  const anomalies: CiPerformanceAnomaly[] = [];
  if (snapshots.length === 0) return anomalies;

  // Group averages by platform + scope for fair baseline comparison
  const groups = new Map<string, CiPerformanceSnapshot[]>();
  for (const s of snapshots) {
    const key = `${s.platform}:${s.scope}`;
    const list = groups.get(key) || [];
    list.push(s);
    groups.set(key, list);
  }

  for (const s of snapshots) {
    // Rule 1: Low retention alert
    if (typeof s.avgRetentionPct === 'number' && s.avgRetentionPct < 25) {
      anomalies.push({
        id: `anom_ret_${s.id}`,
        severity: s.avgRetentionPct < 15 ? 'high' : 'medium',
        metric: 'avgRetentionPct',
        title: `Giữ chân khán giả thấp (${s.avgRetentionPct}%)`,
        detail: `"${s.title}" có tỷ lệ giữ chân ${s.avgRetentionPct}% (ngưỡng cảnh báo < 25%). Cần kiểm tra lại 3 giây mở đầu và nhịp dựng.`,
        detectedValue: s.avgRetentionPct,
        baselineValue: 25,
        changePct: round2(((s.avgRetentionPct - 25) / 25) * 100),
        relatedSnapshotId: s.id,
        platform: s.platform,
      });
    }

    // Rule 2: Low CTR alert on video
    if (s.scope === 'video' && typeof s.ctrPct === 'number' && s.ctrPct < 2.0) {
      anomalies.push({
        id: `anom_ctr_${s.id}`,
        severity: 'medium',
        metric: 'ctrPct',
        title: `CTR tiêu đề/thumbnail thấp (${s.ctrPct}%)`,
        detail: `Video "${s.title}" đạt CTR ${s.ctrPct}% (< 2.0%). Nên thử nghiệm A/B thumbnail và móc tò mò ở tiêu đề.`,
        detectedValue: s.ctrPct,
        baselineValue: 2.0,
        changePct: round2(((s.ctrPct - 2.0) / 2.0) * 100),
        relatedSnapshotId: s.id,
        platform: s.platform,
      });
    }

    // Rule 3: Zero-view video alert
    if (s.scope === 'video' && s.views === 0) {
      anomalies.push({
        id: `anom_zero_${s.id}`,
        severity: 'medium',
        metric: 'views',
        title: 'Video chưa có lượt xem (0 views)',
        detail: `"${s.title}" ngày ${s.snapshotDate} ghi nhận 0 lượt xem. Kiểm tra chế độ hiển thị, phân phối hoặc trạng thái duyệt nền tảng.`,
        detectedValue: 0,
        baselineValue: 1,
        changePct: -100,
        relatedSnapshotId: s.id,
        platform: s.platform,
      });
    }

    // Rule 4: Peer baseline drop or breakout spike (requires >= 2 peers in same platform & scope)
    const peers = groups.get(`${s.platform}:${s.scope}`) || [];
    if (peers.length >= 2) {
      const otherPeers = peers.filter((p) => p.id !== s.id);
      const baselineViews =
        otherPeers.reduce((acc, p) => acc + p.views, 0) / Math.max(1, otherPeers.length);
      if (baselineViews >= 100) {
        const changePct = round2(((s.views - baselineViews) / baselineViews) * 100);
        if (changePct <= -50) {
          anomalies.push({
            id: `anom_drop_${s.id}`,
            severity: 'high',
            metric: 'views',
            title: `Lượt xem giảm đột biến (${changePct}%)`,
            detail: `"${s.title}" đạt ${s.views.toLocaleString('vi-VN')} lượt xem, thấp hơn ${Math.abs(changePct)}% so với trung bình cùng nhóm (${Math.round(baselineViews).toLocaleString('vi-VN')}).`,
            detectedValue: s.views,
            baselineValue: Math.round(baselineViews),
            changePct,
            relatedSnapshotId: s.id,
            platform: s.platform,
          });
        } else if (changePct >= 100) {
          anomalies.push({
            id: `anom_spike_${s.id}`,
            severity: 'low',
            metric: 'views',
            title: `Bùng nổ lượt xem (+${changePct}%)`,
            detail: `"${s.title}" đạt ${s.views.toLocaleString('vi-VN')} lượt xem, vượt ${changePct}% so với mức trung bình (${Math.round(baselineViews).toLocaleString('vi-VN')}). Đáng mổ xẻ để nhân bản công thức.`,
            detectedValue: s.views,
            baselineValue: Math.round(baselineViews),
            changePct,
            relatedSnapshotId: s.id,
            platform: s.platform,
          });
        }
      }
    }
  }

  const severityRank: Record<CiPerformanceAnomaly['severity'], number> = {
    high: 0,
    medium: 1,
    low: 2,
  };
  return anomalies
    .sort((a, b) => severityRank[a.severity] - severityRank[b.severity])
    .slice(0, 12);
}

export function computePerformanceOverview(params: {
  ownerId: string;
  projectId?: string;
  platform?: string;
  periodDays?: number;
}): CiPerformanceOverviewResponse {
  const periodDays = normalizePeriodDays(params.periodDays);
  const today = todayIsoDate();
  const currentStart = shiftIsoDate(today, -(periodDays - 1));
  const prevStart = shiftIsoDate(today, -(periodDays * 2 - 1));

  const allScoped = listCiPerformanceSnapshots({
    ownerId: params.ownerId,
    projectId: params.projectId,
    platform: params.platform,
  });

  const currentSnapshots = allScoped.filter((s) => s.snapshotDate >= currentStart);
  const previousSnapshots = allScoped.filter(
    (s) => s.snapshotDate >= prevStart && s.snapshotDate < currentStart
  );

  const curAgg = computeAggregateMetrics(currentSnapshots);
  const prevAgg = computeAggregateMetrics(previousSnapshots);

  const platforms: CiPlatformId[] = ['youtube', 'tiktok', 'facebook'];
  const byPlatform = {} as CiPerformancePeriodSummary['byPlatform'];
  for (const p of platforms) {
    const sub = currentSnapshots.filter((s) => s.platform === p);
    const agg = computeAggregateMetrics(sub);
    byPlatform[p] = {
      views: agg.totalViews,
      engagementRatePct: agg.engagementRatePct,
      revenueUsd: agg.totalRevenueUsd,
      count: sub.length,
    };
  }

  const summary: CiPerformancePeriodSummary = {
    periodDays,
    totalViews: curAgg.totalViews,
    totalWatchTimeHours: curAgg.totalWatchTimeHours,
    avgRetentionPct: curAgg.avgRetentionPct,
    avgCtrPct: curAgg.avgCtrPct,
    totalLikes: curAgg.totalLikes,
    totalComments: curAgg.totalComments,
    totalShares: curAgg.totalShares,
    netSubscribers: curAgg.netSubscribers,
    totalRevenueUsd: curAgg.totalRevenueUsd,
    engagementRatePct: curAgg.engagementRatePct,
    snapshotCount: currentSnapshots.length,
    officialApiCount: curAgg.officialApiCount,
    userInputCount: curAgg.userInputCount,
    viewsDeltaPct:
      previousSnapshots.length > 0 ? pctDelta(curAgg.totalViews, prevAgg.totalViews) : null,
    engagementDeltaPct:
      previousSnapshots.length > 0
        ? pctDelta(curAgg.engagementRatePct, prevAgg.engagementRatePct)
        : null,
    revenueDeltaPct:
      previousSnapshots.length > 0
        ? pctDelta(curAgg.totalRevenueUsd, prevAgg.totalRevenueUsd)
        : null,
    byPlatform,
  };

  // Build daily chronological time series
  const byDate = new Map<string, CiPerformanceSnapshot[]>();
  for (const s of currentSnapshots) {
    const arr = byDate.get(s.snapshotDate) || [];
    arr.push(s);
    byDate.set(s.snapshotDate, arr);
  }
  const timeSeries: CiPerformanceTimeSeriesPoint[] = Array.from(byDate.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, list]) => {
      const agg = computeAggregateMetrics(list);
      return {
        date,
        views: agg.totalViews,
        engagementRatePct: agg.engagementRatePct,
        avgRetentionPct: agg.avgRetentionPct,
        revenueUsd: agg.totalRevenueUsd,
        snapshotCount: list.length,
      };
    });

  const anomalies = detectDeterministicAnomalies(currentSnapshots);
  const reports = listCiPerformanceReports({
    ownerId: params.ownerId,
    projectId: params.projectId,
    limit: 15,
  });

  return {
    summary,
    timeSeries,
    anomalies,
    snapshots: currentSnapshots,
    reports,
  };
}

// =========================================================================
// 4. PERFORMANCE ANALYST AI — LEARNING LOOP (MEMORY + APPROVAL RECOMMENDATIONS)
// =========================================================================

interface PerformanceAiRawOutput {
  executiveSummary: string;
  keyWins: string[];
  underperformers: string[];
  anomalyExplanations: string[];
  strategyAdjustments: string[];
  experimentHypotheses: string[];
  memoryEntries: {
    title: string;
    summary: string;
    confidence: number;
  }[];
  proposedRecommendations: {
    title: string;
    reason: string;
    evidence: string;
    expectedImpact: string;
    risk: string;
    experimentMethod: string;
    measurementMetric: string;
  }[];
  confidenceScore: number;
  limitations: string[];
}

export async function runPerformanceLearningReportWithAi(params: {
  ownerId: string;
  projectId?: string | null;
  platform?: string;
  periodDays?: number;
  focusQuestion?: string;
}): Promise<CiPerformanceInsightReport> {
  const periodDays = normalizePeriodDays(params.periodDays);
  const projectId = params.projectId && params.projectId !== 'all' ? params.projectId : null;

  const project = projectId ? getCiProjectById(params.ownerId, projectId) : null;
  if (projectId && !project) {
    throw new Error('Không tìm thấy dự án để chạy phân tích hiệu suất.');
  }

  const overview = computePerformanceOverview({
    ownerId: params.ownerId,
    projectId: projectId || undefined,
    platform: params.platform,
    periodDays,
  });

  if (overview.snapshots.length === 0) {
    throw new Error(
      'Chưa có bản ghi hiệu suất thực tế trong chu kỳ đã chọn. Vui lòng đồng bộ từ API hoặc ghi nhận số liệu thực tế trước khi chạy Performance Analyst AI.'
    );
  }

  const memories = project ? listCiMemories(params.ownerId, project.id) : [];
  const contextBlock = buildProjectContextBlock(project, memories);

  const sortedByViews = [...overview.snapshots].sort((a, b) => b.views - a.views);
  const topSnapshots = sortedByViews.slice(0, 6);
  const bottomSnapshots = sortedByViews.slice(-4);

  const metricsBlock = [
    `=== TỔNG HỢP HIỆU SUẤT THỰC TẾ (${periodDays} NGÀY GẦN NHẤT) ===`,
    `- Tổng số bản ghi: ${overview.summary.snapshotCount} (API chính thức: ${overview.summary.officialApiCount}, Nhập thực tế: ${overview.summary.userInputCount})`,
    `- Tổng lượt xem: ${overview.summary.totalViews.toLocaleString('vi-VN')} (so với kỳ trước: ${overview.summary.viewsDeltaPct !== null ? `${overview.summary.viewsDeltaPct}%` : 'Chưa có dữ liệu kỳ trước'})`,
    `- Tổng giờ xem: ${overview.summary.totalWatchTimeHours} giờ`,
    `- Tỷ lệ giữ chân TB: ${overview.summary.avgRetentionPct !== null ? `${overview.summary.avgRetentionPct}%` : 'Chưa đo'} | CTR TB: ${overview.summary.avgCtrPct !== null ? `${overview.summary.avgCtrPct}%` : 'Chưa đo'}`,
    `- Tỷ lệ tương tác: ${overview.summary.engagementRatePct}% (${overview.summary.totalLikes} likes, ${overview.summary.totalComments} comments, ${overview.summary.totalShares} shares)`,
    `- Tăng trưởng Sub ròng: ${overview.summary.netSubscribers >= 0 ? '+' : ''}${overview.summary.netSubscribers}`,
    `- Doanh thu thực tế ghi nhận: $${overview.summary.totalRevenueUsd} USD`,
    '',
    '=== TOP HIỆU SUẤT CAO NHẤT ===',
    ...topSnapshots.map(
      (s) =>
        `- [${s.platform}/${s.scope} | ${s.snapshotDate} | ${s.dataSource}] "${s.title}": ${s.views} views, ${s.likes} likes, ${s.comments} cmts, retention=${s.avgRetentionPct ?? 'N/A'}%, CTR=${s.ctrPct ?? 'N/A'}%, rev=$${s.actualRevenueUsd}`
    ),
    '',
    '=== NHÓM HIỆU SUẤT THẤP NHẤT ===',
    ...bottomSnapshots.map(
      (s) =>
        `- [${s.platform}/${s.scope} | ${s.snapshotDate} | ${s.dataSource}] "${s.title}": ${s.views} views, retention=${s.avgRetentionPct ?? 'N/A'}%, CTR=${s.ctrPct ?? 'N/A'}%`
    ),
    '',
    '=== CẢNH BÁO BẤT THƯỜNG PHÁT HIỆN TỰ ĐỘNG ===',
    ...(overview.anomalies.length > 0
      ? overview.anomalies.map((a) => `- [${a.severity.toUpperCase()}] ${a.title}: ${a.detail}`)
      : ['- Không phát hiện bất thường nghiêm trọng theo ngưỡng tự động.']),
  ].join('\n');

  const prompt = [
    contextBlock,
    '',
    metricsBlock,
    params.focusQuestion?.trim() ? `\n=== CÂU HỎI TRỌNG TÂM CỦA CHỦ KÊNH ===\n${params.focusQuestion.trim()}` : '',
    '',
    'YÊU CẦU:',
    '1. Chỉ kết luận dựa trên đúng dữ liệu thực tế ở trên, tuyệt đối không bịa thêm số liệu.',
    '2. Phân biệt rõ bài học đã có bằng chứng (memoryEntries) và giả thuyết cần thử nghiệm (experimentHypotheses).',
    '3. Đề xuất tối đa 3 điều chỉnh tối ưu ở dạng proposedRecommendations để người dùng phê duyệt (KHÔNG tự ý sửa chiến lược đã duyệt).',
    '4. Nếu số lượng mẫu nhỏ (< 5 bản ghi) hoặc thiếu CTR/Retention, hạ confidenceScore và nêu rõ trong limitations.',
  ]
    .filter(Boolean)
    .join('\n');

  const responseSchema = {
    type: Type.OBJECT,
    properties: {
      executiveSummary: { type: Type.STRING },
      keyWins: { type: Type.ARRAY, items: { type: Type.STRING } },
      underperformers: { type: Type.ARRAY, items: { type: Type.STRING } },
      anomalyExplanations: { type: Type.ARRAY, items: { type: Type.STRING } },
      strategyAdjustments: { type: Type.ARRAY, items: { type: Type.STRING } },
      experimentHypotheses: { type: Type.ARRAY, items: { type: Type.STRING } },
      memoryEntries: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            title: { type: Type.STRING },
            summary: { type: Type.STRING },
            confidence: { type: Type.NUMBER },
          },
          required: ['title', 'summary', 'confidence'],
        },
      },
      proposedRecommendations: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            title: { type: Type.STRING },
            reason: { type: Type.STRING },
            evidence: { type: Type.STRING },
            expectedImpact: { type: Type.STRING },
            risk: { type: Type.STRING },
            experimentMethod: { type: Type.STRING },
            measurementMetric: { type: Type.STRING },
          },
          required: [
            'title',
            'reason',
            'evidence',
            'expectedImpact',
            'risk',
            'experimentMethod',
            'measurementMetric',
          ],
        },
      },
      confidenceScore: { type: Type.NUMBER },
      limitations: { type: Type.ARRAY, items: { type: Type.STRING } },
    },
    required: [
      'executiveSummary',
      'keyWins',
      'underperformers',
      'anomalyExplanations',
      'strategyAdjustments',
      'experimentHypotheses',
      'memoryEntries',
      'proposedRecommendations',
      'confidenceScore',
      'limitations',
    ],
  };

  const aiResult = await callGeminiStructuredJson<PerformanceAiRawOutput>({
    ownerId: params.ownerId,
    agent: 'PERFORMANCE_ANALYST',
    systemInstruction: SPECIALIST_AGENT_PROMPTS.PERFORMANCE_ANALYST,
    prompt,
    responseSchema,
    label: `CI-10 Performance Analyst (${periodDays}d)`,
  });

  const out = aiResult.data;
  const now = new Date().toISOString();
  const primarySource =
    overview.summary.officialApiCount > 0 ? 'official_api' : 'user_input';

  // Record performance_memory entries when linked to a project (unverified until owner confirms)
  const memoryRecordedIds: string[] = [];
  if (project) {
    for (const mem of (out.memoryEntries || []).slice(0, 3)) {
      if (!mem?.title?.trim() || !mem?.summary?.trim()) continue;
      const savedMem = addCiMemory({
        ownerId: params.ownerId,
        projectId: project.id,
        memoryType: 'performance_memory',
        title: mem.title.trim().slice(0, 200),
        summary: mem.summary.trim().slice(0, 3000),
        source: `performance_analyst:${periodDays}d`,
        dataSourceType: primarySource,
        confidence: Math.max(0, Math.min(100, Number(mem.confidence) || 65)),
        verifiedStatus: 'unverified',
      });
      memoryRecordedIds.push(savedMem.id);
    }
  }

  // Create approval-gated recommendations (never auto-modify approved strategy!)
  const recommendationIds: string[] = [];
  for (const rec of (out.proposedRecommendations || []).slice(0, 3)) {
    if (!rec?.title?.trim()) continue;
    const savedRec = createCiRecommendation({
      ownerId: params.ownerId,
      projectId,
      sourceTaskId: null,
      agent: 'PERFORMANCE_ANALYST',
      title: rec.title.trim().slice(0, 200),
      reason: String(rec.reason || '').trim().slice(0, 1500),
      evidence: String(rec.evidence || '').trim().slice(0, 1500),
      expectedImpact: String(rec.expectedImpact || '').trim().slice(0, 800),
      risk: String(rec.risk || '').trim().slice(0, 800),
      experimentMethod: String(rec.experimentMethod || '').trim().slice(0, 800),
      measurementMetric: String(rec.measurementMetric || '').trim().slice(0, 400),
    });
    recommendationIds.push(savedRec.id);
  }

  const completeness = Math.min(
    100,
    Math.round(
      (overview.snapshots.length >= 5 ? 45 : overview.snapshots.length * 9) +
        (overview.summary.avgRetentionPct !== null ? 25 : 0) +
        (overview.summary.avgCtrPct !== null ? 15 : 0) +
        (overview.summary.officialApiCount > 0 ? 15 : 5)
    )
  );

  const report: CiPerformanceInsightReport = {
    id: generateCiId('perfrpt'),
    ownerId: params.ownerId,
    projectId,
    periodDays,
    executiveSummary: String(out.executiveSummary || '').trim().slice(0, 3000),
    keyWins: (out.keyWins || []).map((s) => String(s).trim()).filter(Boolean).slice(0, 8),
    underperformers: (out.underperformers || [])
      .map((s) => String(s).trim())
      .filter(Boolean)
      .slice(0, 8),
    anomalyExplanations: (out.anomalyExplanations || [])
      .map((s) => String(s).trim())
      .filter(Boolean)
      .slice(0, 8),
    strategyAdjustments: (out.strategyAdjustments || [])
      .map((s) => String(s).trim())
      .filter(Boolean)
      .slice(0, 8),
    experimentHypotheses: (out.experimentHypotheses || [])
      .map((s) => String(s).trim())
      .filter(Boolean)
      .slice(0, 8),
    memoryRecordedIds,
    recommendationIds,
    trustMeta: {
      confidenceScore: Math.max(
        10,
        Math.min(100, Math.round(Number(out.confidenceScore) || completeness))
      ),
      dataCompleteness: completeness,
      sampleSize: overview.snapshots.length,
      dataSource: primarySource,
      analysisPeriod: `${periodDays} ngày gần nhất (${todayIsoDate()})`,
      limitations: (out.limitations || []).map((s) => String(s).trim()).filter(Boolean).slice(0, 6),
    },
    modelUsed: aiResult.modelUsed,
    createdAt: now,
  };

  saveCiPerformanceReport(report);
  appendCiAuditLog({
    ownerId: params.ownerId,
    action: 'PERFORMANCE_REPORT_GENERATED',
    targetType: 'performance_report',
    targetId: report.id,
    summary: `Performance Analyst AI tạo báo cáo học hỏi (${periodDays} ngày, ${overview.snapshots.length} mẫu) → ghi ${memoryRecordedIds.length} trí nhớ hiệu suất & ${recommendationIds.length} đề xuất chờ duyệt.`,
  });

  return report;
}

// =========================================================================
// 5. PER-CHANNEL DETAILED PERFORMANCE, VIDEO LIST & RECOMMENDED VIDEO DETECTION
// =========================================================================

function parseIsoDurationToSec(iso?: string): number | null {
  if (!iso || typeof iso !== 'string') return null;
  const match = iso.match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i);
  if (!match) return null;
  const h = Number(match[1] || 0);
  const m = Number(match[2] || 0);
  const s = Number(match[3] || 0);
  return h * 3600 + m * 60 + s;
}

function computeMedian(values: number[]): number {
  const positive = values.filter((n) => Number.isFinite(n) && n >= 0).sort((a, b) => a - b);
  if (positive.length === 0) return 0;
  const mid = Math.floor(positive.length / 2);
  return positive.length % 2 === 0
    ? (positive[mid - 1] + positive[mid]) / 2
    : positive[mid];
}

interface RawChannelVideoMetric {
  id: string;
  title: string;
  url: string;
  thumbnailUrl: string;
  publishedAt: string | null;
  durationSec: number | null;
  views: number;
  likes: number;
  comments: number;
  shares: number;
  description?: string;
  tags?: string[];
  dataSource: CiDataSourceType;
}

function buildChannelVideoPerformanceList(rawVideos: RawChannelVideoMetric[]): {
  videos: CiChannelVideoPerformance[];
  avgViews: number;
  medianViews: number;
  medianViewsPerDay: number;
  avgEngagementRatePct: number;
  hotRecommendedCount: number;
  risingRecommendedCount: number;
  totalLikes: number;
  totalComments: number;
} {
  const nowMs = Date.now();
  const enriched = rawVideos.map((v) => {
    const pubMs = v.publishedAt ? Date.parse(v.publishedAt) : NaN;
    const ageDays = Number.isFinite(pubMs)
      ? Math.max(0.5, Math.round(((nowMs - pubMs) / 86_400_000) * 10) / 10)
      : null;
    const viewsPerDay =
      ageDays !== null ? Math.round(v.views / Math.max(1, ageDays)) : Math.round(v.views / 30);
    const engagementRatePct =
      v.views > 0 ? round2(((v.likes + v.comments + v.shares) / v.views) * 100) : 0;
    const isShort =
      (typeof v.durationSec === 'number' && v.durationSec > 0 && v.durationSec <= 65) ||
      /\/shorts\//i.test(v.url);

    return {
      ...v,
      ageDays,
      viewsPerDay,
      engagementRatePct,
      isShort,
    };
  });

  const nonZeroViews = enriched.map((v) => v.views).filter((n) => n > 0);
  const medianViews = Math.max(1, Math.round(computeMedian(nonZeroViews)));
  const avgViews =
    nonZeroViews.length > 0
      ? Math.round(nonZeroViews.reduce((acc, n) => acc + n, 0) / nonZeroViews.length)
      : 0;
  const medianViewsPerDay = Math.max(
    1,
    Math.round(computeMedian(enriched.map((v) => v.viewsPerDay).filter((n) => n > 0)))
  );
  const avgEngagementRatePct =
    enriched.length > 0
      ? round2(enriched.reduce((acc, v) => acc + v.engagementRatePct, 0) / enriched.length)
      : 0;

  let hotRecommendedCount = 0;
  let risingRecommendedCount = 0;
  let totalLikes = 0;
  let totalComments = 0;

  const videos: CiChannelVideoPerformance[] = enriched.map((v) => {
    totalLikes += v.likes;
    totalComments += v.comments;

    const outlierRatio = nonZeroViews.length > 0 ? round2(v.views / medianViews) : 1;
    const velocityRatio = round2(v.viewsPerDay / medianViewsPerDay);
    const reasons: string[] = [];

    if (outlierRatio >= 2.0) {
      reasons.push(`Lượt xem gấp ${outlierRatio}x trung vị kênh (${medianViews.toLocaleString('vi-VN')} views)`);
    } else if (outlierRatio >= 1.35) {
      reasons.push(`Lượt xem cao hơn ${Math.round((outlierRatio - 1) * 100)}% so với trung vị kênh`);
    } else if (outlierRatio < 0.6 && nonZeroViews.length >= 3) {
      reasons.push(`Thấp hơn trung vị kênh (${outlierRatio}x) — cần xem lại tiêu đề/thumbnail hoặc hook 3s`);
    }

    if (v.ageDays !== null && v.ageDays <= 30 && velocityRatio >= 1.6) {
      reasons.push(
        `Video mới (${Math.round(v.ageDays)} ngày) có tốc độ tăng ${v.viewsPerDay.toLocaleString('vi-VN')} views/ngày (${velocityRatio}x trung vị)`
      );
    } else if (velocityRatio >= 2.0) {
      reasons.push(
        `Tốc độ kéo view bền bỉ: ${v.viewsPerDay.toLocaleString('vi-VN')} views/ngày (${velocityRatio}x trung vị)`
      );
    }

    if (v.engagementRatePct >= Math.max(3.5, avgEngagementRatePct * 1.35) && v.views >= 100) {
      reasons.push(`Tỷ lệ tương tác nổi bật ${v.engagementRatePct}% (trung bình kênh ${avgEngagementRatePct}%)`);
    }

    let tier: CiVideoRecommendationTier = 'normal';
    if (
      (nonZeroViews.length >= 2 && outlierRatio >= 2.0) ||
      (v.ageDays !== null && v.ageDays <= 30 && velocityRatio >= 2.0 && v.views >= 100) ||
      (v.ageDays !== null && v.ageDays <= 7 && outlierRatio >= 1.3 && v.views >= 100)
    ) {
      tier = 'hot_recommended';
      hotRecommendedCount += 1;
    } else if (
      (nonZeroViews.length >= 2 && outlierRatio >= 1.35) ||
      (velocityRatio >= 1.5 && v.views >= 100)
    ) {
      tier = 'rising_recommended';
      risingRecommendedCount += 1;
    } else if (nonZeroViews.length >= 3 && outlierRatio < 0.6) {
      tier = 'underperforming';
    }

    if (reasons.length === 0) {
      reasons.push('Hiệu suất ổn định quanh mức trung vị của kênh');
    }

    // Deterministic 0-100 score from real signals (outlier ratio + velocity + engagement)
    const rawScore =
      Math.min(50, Math.round(outlierRatio * 22)) +
      Math.min(35, Math.round(velocityRatio * 15)) +
      Math.min(15, Math.round(v.engagementRatePct * 2.5));
    const recommendationScore = Math.max(5, Math.min(100, rawScore));

    return {
      id: v.id,
      title: v.title,
      url: v.url,
      thumbnailUrl: v.thumbnailUrl,
      publishedAt: v.publishedAt,
      ageDays: v.ageDays,
      durationSec: v.durationSec,
      isShort: v.isShort,
      views: v.views,
      likes: v.likes,
      comments: v.comments,
      shares: v.shares,
      engagementRatePct: v.engagementRatePct,
      viewsPerDay: v.viewsPerDay,
      outlierRatio,
      velocityRatio,
      recommendationTier: tier,
      recommendationScore,
      recommendationReasons: reasons,
      description: v.description,
      tags: v.tags,
      dataSource: v.dataSource,
    };
  });

  // Sort default: hottest recommended first, then views descending
  const tierRank: Record<CiVideoRecommendationTier, number> = {
    hot_recommended: 0,
    rising_recommended: 1,
    normal: 2,
    underperforming: 3,
  };
  videos.sort(
    (a, b) =>
      tierRank[a.recommendationTier] - tierRank[b.recommendationTier] ||
      b.recommendationScore - a.recommendationScore ||
      b.views - a.views
  );

  return {
    videos,
    avgViews,
    medianViews: nonZeroViews.length > 0 ? medianViews : 0,
    medianViewsPerDay: enriched.length > 0 ? medianViewsPerDay : 0,
    avgEngagementRatePct,
    hotRecommendedCount,
    risingRecommendedCount,
    totalLikes,
    totalComments,
  };
}

export async function getDetailedChannelPerformance(params: {
  ownerId: string;
  sourceType: 'social_account' | 'reference_channel';
  targetId: string;
  maxVideos?: number;
  refresh?: boolean;
}): Promise<CiChannelPerformanceDetailResponse> {
  const maxVideos = Math.max(10, Math.min(100, Math.round(Number(params.maxVideos) || 50)));
  const fetchedAt = new Date().toISOString();

  if (params.sourceType === 'reference_channel') {
    let channel = getCiReferenceChannelById(params.ownerId, params.targetId);
    if (!channel) {
      throw new Error('Không tìm thấy kênh phân tích đã chọn.');
    }

    if (params.refresh || (channel.sampledVideos || []).length === 0) {
      try {
        channel = await fetchFullChannelVideos({
          ownerId: params.ownerId,
          channelId: channel.id,
          maxVideos,
        });
      } catch (err) {
        if ((channel.sampledVideos || []).length === 0) {
          throw err;
        }
      }
    }

    const rawVideos: RawChannelVideoMetric[] = (channel.sampledVideos || []).map((v) => ({
      id: v.id,
      title: v.title,
      url: v.url,
      thumbnailUrl: v.thumbnailUrl || '',
      publishedAt: v.publishedAt || null,
      durationSec: typeof v.durationSec === 'number' ? v.durationSec : null,
      views: Number(v.views) || 0,
      likes: Number(v.likes) || 0,
      comments: Number(v.comments) || 0,
      shares: 0,
      description: v.description,
      dataSource: 'public_metadata',
    }));

    const agg = buildChannelVideoPerformanceList(rawVideos);
    const totalViews = rawVideos.reduce((sum, v) => sum + v.views, 0);

    return {
      sourceType: 'reference_channel',
      targetId: channel.id,
      platform: channel.platform,
      channelName: channel.channelName,
      handle: channel.handle || '',
      channelUrl: channel.channelUrl,
      avatarUrl: channel.avatarUrl || '',
      projectId: channel.projectId ?? null,
      dataSource: 'public_metadata',
      dataNote: `Dữ liệu công khai trên ${rawVideos.length} video của kênh. Các video "Đang đề xuất" được tính minh bạch từ tỷ lệ bứt phá so với trung vị kênh và tốc độ views/ngày.`,
      fetchedAt,
      summary: {
        subscriberCount: channel.subscriberCount ?? null,
        totalChannelViews: totalViews,
        totalVideoCount: channel.totalVideoCount ?? rawVideos.length,
        analyzedVideoCount: agg.videos.length,
        avgViews: agg.avgViews,
        medianViews: agg.medianViews,
        medianViewsPerDay: agg.medianViewsPerDay,
        avgEngagementRatePct: agg.avgEngagementRatePct,
        hotRecommendedCount: agg.hotRecommendedCount,
        risingRecommendedCount: agg.risingRecommendedCount,
        totalLikes: agg.totalLikes,
        totalComments: agg.totalComments,
      },
      videos: agg.videos,
    };
  }

  // sourceType === 'social_account' (Connected OAuth channel in CI-08)
  const account = getCiSocialAccountById(params.ownerId, params.targetId);
  if (!account) {
    throw new Error('Không tìm thấy tài khoản kênh đã kết nối.');
  }

  let token = getDecryptedSocialToken(params.ownerId, account.id);
  if (!token?.accessToken) {
    throw new Error('Không tìm thấy OAuth token hợp lệ. Vui lòng kết nối lại tài khoản trong CI-08.');
  }

  const rawVideos: RawChannelVideoMetric[] = [];
  let subscriberCount: number | null = account.followerCount ?? null;
  let totalChannelViews = 0;
  let totalVideoCount: number | null = null;
  let channelUrl = '';
  let dataNote = 'Dữ liệu trực tiếp từ API chính thức của nền tảng.';
  let dataSource: CiDataSourceType = 'official_api';

  if (account.platform === 'youtube') {
    channelUrl = account.externalAccountId
      ? `https://www.youtube.com/channel/${account.externalAccountId}`
      : 'https://www.youtube.com';

    let chRes = await fetchJsonWithTimeout(
      'https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics,contentDetails&mine=true',
      {
        headers: {
          Authorization: `Bearer ${token.accessToken}`,
          Accept: 'application/json',
        },
      }
    );

    if (chRes.status === 401) {
      await refreshSocialAccountHealthOrToken(params.ownerId, account.id);
      token = getDecryptedSocialToken(params.ownerId, account.id);
      if (token?.accessToken) {
        chRes = await fetchJsonWithTimeout(
          'https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics,contentDetails&mine=true',
          {
            headers: {
              Authorization: `Bearer ${token.accessToken}`,
              Accept: 'application/json',
            },
          }
        );
      }
    }

    if (!chRes.ok || !Array.isArray(chRes.data?.items) || chRes.data.items.length === 0) {
      throw new Error(
        chRes.data?.error?.message ||
          `YouTube Data API trả về HTTP ${chRes.status}. Kiểm tra token và quyền youtube.readonly trong CI-08.`
      );
    }

    const ytChannel = chRes.data.items[0];
    const stats = ytChannel.statistics || {};
    subscriberCount = Number(stats.subscriberCount) || 0;
    totalChannelViews = Number(stats.viewCount) || 0;
    totalVideoCount = Number(stats.videoCount) || 0;

    updateCiSocialAccountRecord(params.ownerId, account.id, {
      followerCount: subscriberCount,
      lastCheckedAt: fetchedAt,
      lastError: '',
    });

    const uploadsPlaylistId = ytChannel.contentDetails?.relatedPlaylists?.uploads;
    if (uploadsPlaylistId) {
      const playlistLimit = Math.min(50, maxVideos);
      const plRes = await fetchJsonWithTimeout(
        `https://www.googleapis.com/youtube/v3/playlistItems?part=snippet,contentDetails&playlistId=${encodeURIComponent(
          uploadsPlaylistId
        )}&maxResults=${playlistLimit}`,
        {
          headers: {
            Authorization: `Bearer ${token!.accessToken}`,
            Accept: 'application/json',
          },
        }
      );

      const videoIds: string[] = Array.isArray(plRes.data?.items)
        ? plRes.data.items
            .map((it: any) => String(it?.contentDetails?.videoId || '').trim())
            .filter(Boolean)
        : [];

      if (videoIds.length > 0) {
        const vidRes = await fetchJsonWithTimeout(
          `https://www.googleapis.com/youtube/v3/videos?part=snippet,statistics,contentDetails&id=${videoIds
            .map((id) => encodeURIComponent(id))
            .join(',')}`,
          {
            headers: {
              Authorization: `Bearer ${token!.accessToken}`,
              Accept: 'application/json',
            },
          }
        );

        if (vidRes.ok && Array.isArray(vidRes.data?.items)) {
          for (const item of vidRes.data.items) {
            const vStats = item.statistics || {};
            const sn = item.snippet || {};
            const durSec = parseIsoDurationToSec(item.contentDetails?.duration);
            const thumb =
              sn.thumbnails?.high?.url ||
              sn.thumbnails?.medium?.url ||
              sn.thumbnails?.default?.url ||
              '';
            rawVideos.push({
              id: String(item.id),
              title: String(sn.title || 'Untitled Video'),
              url: `https://www.youtube.com/watch?v=${item.id}`,
              thumbnailUrl: thumb,
              publishedAt: sn.publishedAt || null,
              durationSec: durSec,
              views: Number(vStats.viewCount) || 0,
              likes: Number(vStats.likeCount) || 0,
              comments: Number(vStats.commentCount) || 0,
              shares: 0,
              description: typeof sn.description === 'string' ? sn.description.slice(0, 800) : undefined,
              tags: Array.isArray(sn.tags) ? sn.tags.slice(0, 15) : undefined,
              dataSource: 'official_api',
            });
          }
        }
      }
    }

    dataNote = `Dữ liệu thực tế từ YouTube Data API v3 (${rawVideos.length} video mới nhất trong tổng số ${totalVideoCount} video của kênh). Nhãn "Đang đề xuất" tính tự động từ tỷ lệ bứt phá so với trung vị kênh và tốc độ views/ngày.`;
  } else if (account.platform === 'facebook') {
    const fbToken = token.pageAccessToken || token.accessToken;
    const pageId = token.pageId || account.externalAccountId;
    channelUrl = `https://www.facebook.com/${pageId}`;

    const fbRes = await fetchJsonWithTimeout(
      `https://graph.facebook.com/v21.0/${encodeURIComponent(
        pageId
      )}?fields=name,fan_count,followers_count,videos.limit(${Math.min(
        40,
        maxVideos
      )}){id,title,description,views,length,created_time,permalink_url,picture,likes.summary(true),comments.summary(true)}`,
      {
        headers: {
          Authorization: `Bearer ${fbToken}`,
          Accept: 'application/json',
        },
      }
    );

    if (!fbRes.ok || fbRes.data?.error) {
      throw new Error(
        fbRes.data?.error?.message ||
          `Facebook Graph API trả về HTTP ${fbRes.status}. Kiểm tra quyền pages_read_engagement.`
      );
    }

    subscriberCount = Number(fbRes.data?.followers_count ?? fbRes.data?.fan_count ?? 0);
    const fbVideos = Array.isArray(fbRes.data?.videos?.data) ? fbRes.data.videos.data : [];
    for (const fv of fbVideos) {
      const pUrl =
        typeof fv.permalink_url === 'string'
          ? fv.permalink_url.startsWith('http')
            ? fv.permalink_url
            : `https://www.facebook.com${fv.permalink_url}`
          : `https://www.facebook.com/${pageId}/videos/${fv.id}`;
      rawVideos.push({
        id: String(fv.id),
        title: String(fv.title || fv.description || `Facebook Video #${fv.id}`).slice(0, 180),
        url: pUrl,
        thumbnailUrl: typeof fv.picture === 'string' ? fv.picture : '',
        publishedAt: fv.created_time || null,
        durationSec: typeof fv.length === 'number' ? Math.round(fv.length) : null,
        views: Number(fv.views) || 0,
        likes: Number(fv.likes?.summary?.total_count) || 0,
        comments: Number(fv.comments?.summary?.total_count) || 0,
        shares: 0,
        description: typeof fv.description === 'string' ? fv.description.slice(0, 800) : undefined,
        dataSource: 'official_api',
      });
    }
    totalChannelViews = rawVideos.reduce((s, v) => s + v.views, 0);
    totalVideoCount = rawVideos.length;
    dataNote = `Dữ liệu trực tiếp từ Facebook Graph API v21 (${rawVideos.length} video gần nhất trên Page).`;
  } else if (account.platform === 'tiktok') {
    const scopeSet = new Set(
      (account.scopes || []).map((s) => String(s).trim().toLowerCase()).filter(Boolean)
    );
    const userFields = ['open_id', 'display_name', 'avatar_url'];
    if (scopeSet.has('user.info.profile')) userFields.push('username', 'profile_deep_link');
    if (scopeSet.has('user.info.stats')) userFields.push('follower_count', 'likes_count', 'video_count');

    let userInfoRes = await fetchJsonWithTimeout(
      `https://open.tiktokapis.com/v2/user/info/?fields=${encodeURIComponent(userFields.join(','))}`,
      {
        headers: {
          Authorization: `Bearer ${token.accessToken}`,
          Accept: 'application/json',
        },
      }
    );
    let ttUser = userInfoRes.data?.data?.user;
    if ((!userInfoRes.ok || !ttUser) && userFields.length > 3) {
      userInfoRes = await fetchJsonWithTimeout(
        'https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name,avatar_url',
        {
          headers: {
            Authorization: `Bearer ${token.accessToken}`,
            Accept: 'application/json',
          },
        }
      );
      ttUser = userInfoRes.data?.data?.user;
    }

    if (ttUser) {
      const nextName = String(ttUser.display_name || ttUser.username || '').trim();
      const nextUser = String(ttUser.username || '').trim().replace(/^@+/, '');
      const nextHandle = nextUser
        ? `@${nextUser}`
        : nextName
          ? `@${nextName.replace(/\s+/g, '')}`
          : account.handle;
      const nextAvatar = String(ttUser.avatar_url || '').trim();
      if (nextName || nextAvatar || typeof ttUser.follower_count === 'number') {
        updateCiSocialAccountRecord(params.ownerId, account.id, {
          ...(nextName ? { displayName: nextName } : {}),
          ...(nextHandle ? { handle: nextHandle } : {}),
          ...(nextAvatar ? { avatarUrl: nextAvatar } : {}),
          ...(typeof ttUser.follower_count === 'number'
            ? { followerCount: ttUser.follower_count }
            : {}),
        });
      }
      if (typeof ttUser.follower_count === 'number') {
        subscriberCount = ttUser.follower_count;
      }
      if (typeof ttUser.video_count === 'number') {
        totalVideoCount = ttUser.video_count;
      }
      if (typeof ttUser.profile_deep_link === 'string' && ttUser.profile_deep_link.trim()) {
        channelUrl = ttUser.profile_deep_link.trim();
      } else if (nextUser) {
        channelUrl = `https://www.tiktok.com/@${nextUser}`;
      }
    }

    if (!channelUrl) {
      channelUrl = account.handle
        ? `https://www.tiktok.com/${account.handle.startsWith('@') ? account.handle : `@${account.handle}`}`
        : 'https://www.tiktok.com';
    }

    let ttListError = '';
    const maxPages = Math.max(1, Math.min(3, Math.ceil(maxVideos / 20)));
    let cursor: number | undefined;
    for (let page = 0; page < maxPages && rawVideos.length < maxVideos; page += 1) {
      const pageCount = Math.min(20, maxVideos - rawVideos.length);
      const ttRes = await fetchJsonWithTimeout(
        'https://open.tiktokapis.com/v2/video/list/?fields=id,title,video_description,cover_image_url,share_url,duration,create_time,view_count,like_count,comment_count,share_count',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token.accessToken}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify(cursor ? { max_count: pageCount, cursor } : { max_count: pageCount }),
        }
      );

      const errCode = String(ttRes.data?.error?.code || '').toLowerCase();
      if (!ttRes.ok || (errCode && errCode !== 'ok')) {
        ttListError = String(
          ttRes.data?.error?.message || ttRes.data?.error?.code || `HTTP ${ttRes.status}`
        );
        break;
      }

      const ttVideos = Array.isArray(ttRes.data?.data?.videos) ? ttRes.data.data.videos : [];
      if (ttVideos.length === 0) break;

      for (const tv of ttVideos) {
        rawVideos.push({
          id: String(tv.id),
          title: String(tv.title || tv.video_description || `TikTok Video #${tv.id}`).slice(0, 180),
          url: String(tv.share_url || channelUrl),
          thumbnailUrl: String(tv.cover_image_url || ''),
          publishedAt:
            typeof tv.create_time === 'number'
              ? new Date(tv.create_time * 1000).toISOString()
              : null,
          durationSec: typeof tv.duration === 'number' ? Math.round(tv.duration) : null,
          views: Number(tv.view_count) || 0,
          likes: Number(tv.like_count) || 0,
          comments: Number(tv.comment_count) || 0,
          shares: Number(tv.share_count) || 0,
          description:
            typeof tv.video_description === 'string' ? tv.video_description.slice(0, 800) : undefined,
          dataSource: 'official_api',
        });
      }

      if (!ttRes.data?.data?.has_more || !ttRes.data?.data?.cursor) break;
      cursor = Number(ttRes.data.data.cursor);
    }

    if (rawVideos.length > 0) {
      dataNote = `Dữ liệu trực tiếp từ TikTok Open API v2 (${rawVideos.length} video mới nhất).`;
    } else {
      // Graceful fallback to stored video snapshots for this TikTok account
      const snaps = listCiPerformanceSnapshots({
        ownerId: params.ownerId,
        platform: 'tiktok',
      }).filter((s) => s.socialAccountId === account.id && s.scope === 'video');
      for (const s of snaps) {
        rawVideos.push({
          id: s.externalId || s.id,
          title: s.title,
          url: channelUrl,
          thumbnailUrl: '',
          publishedAt: `${s.snapshotDate}T00:00:00.000Z`,
          durationSec: null,
          views: s.views,
          likes: s.likes,
          comments: s.comments,
          shares: s.shares,
          description: s.notes,
          dataSource: s.dataSource,
        });
      }
      dataSource = rawVideos.length > 0 ? rawVideos[0].dataSource : 'user_input';
      const missingVideoList = !scopeSet.has('video.list') || /scope|unauthorized|access_token/i.test(ttListError);
      dataNote = missingVideoList
        ? `Tài khoản TikTok chưa được cấp quyền video.list (${ttListError || 'thiếu Display API'}). Hãy bật sản phẩm Display API trong TikTok Sandbox, sau đó Ngắt kết nối và Kết nối lại TikTok để tải danh sách video.`
        : `TikTok API không trả về video công khai nào${ttListError ? ` (${ttListError})` : ''}; đang hiển thị các snapshot video đã lưu.`;
    }
    totalChannelViews = rawVideos.reduce((s, v) => s + v.views, 0);
    if (!totalVideoCount) {
      totalVideoCount = rawVideos.length;
    }
  }

  const freshAccount = getCiSocialAccountById(params.ownerId, account.id) || account;
  const agg = buildChannelVideoPerformanceList(rawVideos);

  return {
    sourceType: 'social_account',
    targetId: freshAccount.id,
    platform: freshAccount.platform,
    channelName: freshAccount.displayName,
    handle: freshAccount.handle || '',
    channelUrl,
    avatarUrl: freshAccount.avatarUrl || '',
    projectId: freshAccount.projectId,
    dataSource,
    dataNote,
    fetchedAt,
    summary: {
      subscriberCount,
      totalChannelViews: totalChannelViews || rawVideos.reduce((s, v) => s + v.views, 0),
      totalVideoCount: totalVideoCount ?? agg.videos.length,
      analyzedVideoCount: agg.videos.length,
      avgViews: agg.avgViews,
      medianViews: agg.medianViews,
      medianViewsPerDay: agg.medianViewsPerDay,
      avgEngagementRatePct: agg.avgEngagementRatePct,
      hotRecommendedCount: agg.hotRecommendedCount,
      risingRecommendedCount: agg.risingRecommendedCount,
      totalLikes: agg.totalLikes,
      totalComments: agg.totalComments,
    },
    videos: agg.videos,
  };
}
