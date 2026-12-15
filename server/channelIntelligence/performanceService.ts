import { Type } from '@google/genai';
import type {
  CiLivePerformanceSyncResult,
  CiMetricRecordScope,
  CiPerformanceAnomaly,
  CiPerformanceInsightReport,
  CiPerformanceOverviewResponse,
  CiPerformancePeriodSummary,
  CiPerformanceSnapshot,
  CiPerformanceTimeSeriesPoint,
  CiPlatformId,
} from '../../src/types/channelIntelligence';
import { callGeminiStructuredJson } from './aiOrchestratorService';
import { buildProjectContextBlock, SPECIALIST_AGENT_PROMPTS } from './prompts';
import { getDecryptedSocialToken } from './socialOAuthService';
import {
  addCiMemory,
  appendCiAuditLog,
  createCiRecommendation,
  findCiPerformanceSnapshotForDailySync,
  generateCiId,
  getCiContentItemById,
  getCiProjectById,
  getCiPublishJobById,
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
        const ttRes = await fetchJsonWithTimeout(
          'https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name,follower_count,likes_count,video_count',
          {
            headers: {
              Authorization: `Bearer ${token.accessToken}`,
              Accept: 'application/json',
            },
          }
        );
        const userObj = ttRes.data?.data?.user;
        if (!ttRes.ok || !userObj) {
          const errMsg =
            ttRes.data?.error?.message ||
            `TikTok API trả về HTTP ${ttRes.status} (kiểm tra quyền user.info.stats).`;
          accountResults.push({
            accountId: account.id,
            displayName: account.displayName,
            platform: 'tiktok',
            ok: false,
            message: errMsg,
          });
          continue;
        }

        const followers = Number(userObj.follower_count) || 0;
        const likes = Number(userObj.likes_count) || 0;
        const prevFollowers = typeof account.followerCount === 'number' ? account.followerCount : followers;

        updateCiSocialAccountRecord(params.ownerId, account.id, {
          followerCount: followers,
          lastCheckedAt: syncedAt,
          lastError: '',
        });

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
          title: `${account.displayName} (Kênh TikTok)`,
          snapshotDate: dateStr,
          views: existingDaily?.views || 0,
          watchTimeHours: existingDaily?.watchTimeHours || 0,
          avgRetentionPct: existingDaily?.avgRetentionPct ?? null,
          ctrPct: existingDaily?.ctrPct ?? null,
          likes,
          comments: existingDaily?.comments || 0,
          shares: existingDaily?.shares || 0,
          subscriberDelta: followers - prevFollowers,
          actualRevenueUsd: existingDaily?.actualRevenueUsd || 0,
          dataSource: 'official_api',
          notes: `Đồng bộ TikTok API v2 · ${followers.toLocaleString('vi-VN')} followers · ${likes.toLocaleString('vi-VN')} tổng tim · ${Number(userObj.video_count || 0)} video. (Lượt xem tổng không có trong endpoint user/info).`,
          createdAt: existingDaily?.createdAt || syncedAt,
          updatedAt: syncedAt,
        };
        saveCiPerformanceSnapshot(ttSnap);
        syncedSnapshots.push(ttSnap);

        accountResults.push({
          accountId: account.id,
          displayName: account.displayName,
          platform: 'tiktok',
          ok: true,
          message: `Đã đồng bộ TikTok (${followers.toLocaleString('vi-VN')} followers, ${likes.toLocaleString('vi-VN')} likes).`,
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
