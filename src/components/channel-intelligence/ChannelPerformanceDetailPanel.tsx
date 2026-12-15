import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  ArrowUpRight,
  BookmarkPlus,
  CheckCircle2,
  Download,
  ExternalLink,
  Eye,
  Flame,
  FolderPlus,
  Loader2,
  MessageSquare,
  Radio,
  RefreshCw,
  Search,
  SearchCheck,
  ThumbsUp,
  TrendingUp,
  X,
} from 'lucide-react';
import type {
  CiChannelPerformanceDetailResponse,
  CiChannelVideoPerformance,
  CiMarketPlatformId,
  CiPlatformId,
  CiReferenceChannel,
  CiScreenId,
  CiSocialAccount,
  CiVideoRecommendationTier,
} from '../../types/channelIntelligence';
import {
  createCiPerformanceSnapshotApi,
  fetchCiChannelPerformanceDetail,
  fetchCiReferenceChannels,
  saveCiVideoFolderApi,
} from '../../lib/channelIntelligenceDb';
import type { CiBatchDownloadBridge } from './ChannelIntelligenceWorkspace';

interface ChannelPerformanceDetailPanelProps {
  socialAccounts: CiSocialAccount[];
  onNavigateScreen?: (screen: CiScreenId) => void;
  onDataChanged?: () => void;
  batchDownloadBridge?: CiBatchDownloadBridge;
}

type ChannelChoice = {
  key: string;
  sourceType: 'social_account' | 'reference_channel';
  targetId: string;
  name: string;
  platform: CiMarketPlatformId;
  handle: string;
  subscribers: number | null;
  badge: string;
};

function formatCompact(n?: number | null): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  if (Math.abs(n) >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (Math.abs(n) >= 10_000) return `${(n / 1_000).toFixed(1)}K`;
  return Math.round(n).toLocaleString('vi-VN');
}

function formatDuration(sec?: number | null): string {
  if (!sec || !Number.isFinite(sec)) return '—';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.round(sec % 60);
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function tierDisplay(tier: CiVideoRecommendationTier): {
  label: string;
  textCls: string;
  bgCls: string;
} {
  switch (tier) {
    case 'hot_recommended':
      return {
        label: 'Đang đề xuất mạnh',
        textCls: 'text-emerald-700 dark:text-emerald-300',
        bgCls: 'bg-emerald-500/15 border-emerald-500/35',
      };
    case 'rising_recommended':
      return {
        label: 'Đang lên đề xuất',
        textCls: 'text-cyan-700 dark:text-cyan-300',
        bgCls: 'bg-cyan-500/15 border-cyan-500/35',
      };
    case 'underperforming':
      return {
        label: 'Chưa bứt phá',
        textCls: 'text-amber-700 dark:text-amber-300',
        bgCls: 'bg-amber-500/15 border-amber-500/30',
      };
    default:
      return {
        label: 'Ổn định',
        textCls: 'text-slate-600 dark:text-slate-300',
        bgCls: 'bg-slate-200/70 dark:bg-white/5 border-slate-300/70 dark:border-white/10',
      };
  }
}

export const ChannelPerformanceDetailPanel: React.FC<ChannelPerformanceDetailPanelProps> = ({
  socialAccounts,
  onNavigateScreen,
  onDataChanged,
  batchDownloadBridge,
}) => {
  const [refChannels, setRefChannels] = useState<CiReferenceChannel[]>([]);
  const [loadingChannels, setLoadingChannels] = useState(true);

  const [selectedKey, setSelectedKey] = useState<string>('');
  const [maxVideos, setMaxVideos] = useState<number>(50);
  const [detail, setDetail] = useState<CiChannelPerformanceDetailResponse | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [noticeMsg, setNoticeMsg] = useState('');

  // Video List Filters
  const [tierFilter, setTierFilter] = useState<'all' | CiVideoRecommendationTier>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [sortBy, setSortBy] = useState<'recommendation' | 'views' | 'velocity' | 'engagement' | 'newest'>(
    'recommendation'
  );

  // Video Detail Modal
  const [inspectedVideo, setInspectedVideo] = useState<CiChannelVideoPerformance | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLoadingChannels(true);
    fetchCiReferenceChannels()
      .then((list) => {
        if (active) setRefChannels(list || []);
      })
      .catch(() => {})
      .finally(() => {
        if (active) setLoadingChannels(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const channelChoices: ChannelChoice[] = useMemo(() => {
    const connected: ChannelChoice[] = socialAccounts.map((acc) => ({
      key: `social_account:${acc.id}`,
      sourceType: 'social_account',
      targetId: acc.id,
      name: acc.displayName,
      platform: acc.platform,
      handle: acc.handle || '',
      subscribers: acc.followerCount ?? null,
      badge: 'Kênh kết nối OAuth',
    }));
    const analyzed: ChannelChoice[] = refChannels.map((ch) => ({
      key: `reference_channel:${ch.id}`,
      sourceType: 'reference_channel',
      targetId: ch.id,
      name: ch.channelName,
      platform: ch.platform,
      handle: ch.handle || '',
      subscribers: ch.subscriberCount ?? null,
      badge: 'Kênh đã phân tích',
    }));
    return [...connected, ...analyzed];
  }, [socialAccounts, refChannels]);

  useEffect(() => {
    if (!selectedKey && channelChoices.length > 0) {
      setSelectedKey(channelChoices[0].key);
    }
  }, [channelChoices, selectedKey]);

  const activeChoice = useMemo(
    () => channelChoices.find((c) => c.key === selectedKey) || channelChoices[0] || null,
    [channelChoices, selectedKey]
  );

  const loadChannelDetail = useCallback(
    async (choice: ChannelChoice, refresh = false) => {
      setLoadingDetail(true);
      setErrorMsg('');
      try {
        const data = await fetchCiChannelPerformanceDetail({
          sourceType: choice.sourceType,
          targetId: choice.targetId,
          maxVideos,
          refresh,
        });
        setDetail(data);
      } catch (err: any) {
        setDetail(null);
        setErrorMsg(err?.message || 'Không thể tải hiệu suất chi tiết của kênh này.');
      } finally {
        setLoadingDetail(false);
      }
    },
    [maxVideos]
  );

  useEffect(() => {
    if (activeChoice) {
      void loadChannelDetail(activeChoice, false);
    }
  }, [activeChoice?.key, maxVideos, loadChannelDetail]);

  const recommendedSpotlight = useMemo(() => {
    if (!detail) return [];
    return detail.videos
      .filter(
        (v) =>
          v.recommendationTier === 'hot_recommended' ||
          v.recommendationTier === 'rising_recommended'
      )
      .slice(0, 6);
  }, [detail]);

  const filteredVideos = useMemo(() => {
    if (!detail) return [];
    const q = searchQuery.trim().toLowerCase();
    let list = detail.videos.filter((v) => {
      if (tierFilter !== 'all' && v.recommendationTier !== tierFilter) return false;
      if (q && !v.title.toLowerCase().includes(q)) return false;
      return true;
    });

    if (sortBy === 'views') {
      list = [...list].sort((a, b) => b.views - a.views);
    } else if (sortBy === 'velocity') {
      list = [...list].sort((a, b) => b.viewsPerDay - a.viewsPerDay);
    } else if (sortBy === 'engagement') {
      list = [...list].sort((a, b) => b.engagementRatePct - a.engagementRatePct);
    } else if (sortBy === 'newest') {
      list = [...list].sort((a, b) => (b.publishedAt || '').localeCompare(a.publishedAt || ''));
    } else {
      list = [...list].sort(
        (a, b) => b.recommendationScore - a.recommendationScore || b.views - a.views
      );
    }
    return list;
  }, [detail, tierFilter, searchQuery, sortBy]);

  const handleDownloadVideo = async (video: CiChannelVideoPerformance) => {
    if (!batchDownloadBridge) return;
    setBusyAction(`dl:${video.id}`);
    setErrorMsg('');
    setNoticeMsg('');
    try {
      const res = await batchDownloadBridge.onBatchDownloadUrls([video.url], {
        subfolder: detail?.channelName || undefined,
        autoStart: true,
        openDownloadTab: false,
      });
      if (res.addedCount > 0) {
        setNoticeMsg(`Đã đưa "${video.title.slice(0, 55)}" vào hàng đợi tải tự động.`);
      } else {
        setErrorMsg('Không thể phân tích liên kết tải cho video này.');
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Lỗi khi tải video.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveVideoToFolder = async (video: CiChannelVideoPerformance) => {
    if (!detail) return;
    setBusyAction(`fold:${video.id}`);
    setErrorMsg('');
    setNoticeMsg('');
    try {
      const folderName = `${detail.channelName} - Video đề xuất`;
      const saved = await saveCiVideoFolderApi({
        name: folderName,
        description: `Video hiệu suất cao từ kênh ${detail.channelName}`,
        projectId: detail.projectId,
        sourceChannelName: detail.channelName,
        sourceChannelUrl: detail.channelUrl,
        platform: detail.platform,
        videos: [
          {
            id: video.id,
            platform: detail.platform,
            title: video.title,
            author: detail.channelName,
            url: video.url,
            thumbnailUrl: video.thumbnailUrl || undefined,
            views: video.views,
            likes: video.likes,
            comments: video.comments,
            durationSec: video.durationSec || undefined,
            publishedAt: video.publishedAt || undefined,
          },
        ],
      });
      setNoticeMsg(`Đã lưu vào thư mục "${saved.name}" (${saved.videos.length} video).`);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể lưu video vào thư mục.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleRecordSnapshotFromVideo = async (video: CiChannelVideoPerformance) => {
    if (!detail) return;
    const plat: CiPlatformId =
      detail.platform === 'tiktok' || detail.platform === 'facebook' ? detail.platform : 'youtube';
    setBusyAction(`snap:${video.id}`);
    setErrorMsg('');
    setNoticeMsg('');
    try {
      await createCiPerformanceSnapshotApi({
        projectId: detail.projectId,
        socialAccountId: detail.sourceType === 'social_account' ? detail.targetId : null,
        platform: plat,
        scope: 'video',
        externalId: video.id,
        title: video.title,
        views: video.views,
        likes: video.likes,
        comments: video.comments,
        shares: video.shares,
        notes: `Ghi nhận từ Hiệu suất kênh ${detail.channelName} · ${video.outlierRatio}x trung vị (${video.viewsPerDay.toLocaleString('vi-VN')} views/ngày).`,
      });
      setNoticeMsg(`Đã ghi nhận snapshot hiệu suất cho "${video.title.slice(0, 50)}".`);
      onDataChanged?.();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể ghi nhận snapshot.');
    } finally {
      setBusyAction(null);
    }
  };

  if (loadingChannels && channelChoices.length === 0) {
    return (
      <div className="glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 p-10 text-center text-xs text-slate-500">
        <Loader2 className="w-5 h-5 animate-spin mx-auto mb-2 text-violet-500" />
        Đang tải danh sách kênh...
      </div>
    );
  }

  if (channelChoices.length === 0) {
    return (
      <div className="glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 p-10 text-center space-y-3">
        <TrendingUp className="w-8 h-8 mx-auto text-violet-500" />
        <h3 className="font-display text-base font-bold text-slate-900 dark:text-white">
          Chưa có kênh nào để xem hiệu suất chi tiết
        </h3>
        <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto">
          Kết nối tài khoản YouTube / TikTok / Facebook trong mục Tài khoản MXH hoặc dán link kênh vào mục Phân tích kênh để theo dõi hiệu suất từng video và phát hiện video đang được đề xuất.
        </p>
        <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
          <button
            type="button"
            onClick={() => onNavigateScreen?.('CI-08')}
            className="px-4 py-2 rounded-xl bg-cyan-500/18 hover:bg-cyan-500/28 border border-cyan-500/45 text-cyan-800 dark:text-cyan-100 text-xs font-semibold inline-flex items-center gap-1.5 transition cursor-pointer"
          >
            <Radio className="w-3.5 h-3.5" />
            <span>Kết nối tài khoản MXH</span>
          </button>
          <button
            type="button"
            onClick={() => onNavigateScreen?.('CI-03')}
            className="px-4 py-2 rounded-xl bg-slate-100 dark:bg-white/10 text-slate-800 dark:text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
          >
            <SearchCheck className="w-3.5 h-3.5" />
            <span>Phân tích kênh công khai</span>
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Channel Selector Bar */}
      <div className="glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="font-display text-sm font-bold text-slate-900 dark:text-white">
              Chọn kênh xem hiệu suất chi tiết ({channelChoices.length} kênh)
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Xem danh sách video trong kênh, chỉ số chi tiết từng video và nhận diện tự động video đang được thuật toán đề xuất.
            </p>
          </div>

          <div className="flex items-center gap-2">
            <select
              value={maxVideos}
              onChange={(e) => setMaxVideos(Number(e.target.value))}
              className="px-2.5 py-1.5 rounded-xl text-xs bg-white dark:bg-[#0c1021] border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200"
            >
              <option value={30}>30 video gần nhất</option>
              <option value={50}>50 video gần nhất</option>
              <option value={100}>100 video gần nhất</option>
            </select>
            <button
              type="button"
              disabled={!activeChoice || loadingDetail}
              onClick={() => activeChoice && void loadChannelDetail(activeChoice, true)}
              className="px-3 py-1.5 rounded-xl bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-500/40 disabled:opacity-50 text-cyan-800 dark:text-cyan-100 text-xs font-semibold inline-flex items-center gap-1.5 transition cursor-pointer whitespace-nowrap"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingDetail ? 'animate-spin' : ''}`} />
              <span>Làm mới kênh</span>
            </button>
          </div>
        </div>

        <div className="flex items-center gap-2 overflow-x-auto pb-1">
          {channelChoices.map((ch) => {
            const isSel = activeChoice?.key === ch.key;
            return (
              <button
                key={ch.key}
                type="button"
                onClick={() => {
                  setSelectedKey(ch.key);
                  setTierFilter('all');
                  setSearchQuery('');
                }}
                className={`px-3.5 py-2 rounded-xl border text-left transition cursor-pointer shrink-0 min-w-[200px] ${
                  isSel
                    ? 'bg-white dark:bg-[#192244] border-cyan-500/45 text-slate-900 dark:text-white shadow-sm'
                    : 'bg-slate-50/80 dark:bg-[#0c1021]/90 border-slate-200/80 dark:border-slate-400/20 text-slate-700 dark:text-slate-300 hover:border-slate-300 dark:hover:border-slate-400/35'
                }`}
              >
                <div className="text-xs font-bold truncate">{ch.name}</div>
                <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 flex items-center gap-1.5">
                  <span className="uppercase font-semibold">{ch.platform}</span>
                  <span>·</span>
                  <span>{ch.badge}</span>
                  {ch.subscribers !== null && (
                    <>
                      <span>·</span>
                      <span className="font-mono tabular-nums">{formatCompact(ch.subscribers)} sub</span>
                    </>
                  )}
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {errorMsg && (
        <div className="rounded-xl p-3 bg-rose-500/10 border border-rose-500/25 text-rose-700 dark:text-rose-300 text-xs flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{errorMsg}</span>
          </div>
          <button type="button" onClick={() => setErrorMsg('')} className="cursor-pointer">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {noticeMsg && (
        <div className="rounded-xl p-3 bg-emerald-500/10 border border-emerald-500/25 text-emerald-700 dark:text-emerald-300 text-xs flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>{noticeMsg}</span>
          </div>
          <button type="button" onClick={() => setNoticeMsg('')} className="cursor-pointer">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {loadingDetail && !detail ? (
        <div className="glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 p-10 text-center text-xs text-slate-500">
          <Loader2 className="w-6 h-6 animate-spin mx-auto mb-2 text-violet-500" />
          Đang tải danh sách video và phân tích tín hiệu đề xuất của kênh...
        </div>
      ) : detail ? (
        <>
          {/* Per-Channel Summary KPI Strip */}
          <div className="glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200/70 dark:border-slate-400/15 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2.5 min-w-0">
                {detail.avatarUrl ? (
                  <img
                    src={detail.avatarUrl}
                    alt=""
                    className="w-9 h-9 rounded-full object-cover border border-slate-200 dark:border-white/15 shrink-0"
                  />
                ) : null}
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <h4 className="font-display text-sm font-bold text-slate-900 dark:text-white truncate">
                      {detail.channelName}
                    </h4>
                    <a
                      href={detail.channelUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-xs text-violet-600 dark:text-cyan-400 hover:underline inline-flex items-center gap-0.5 shrink-0"
                    >
                      <span>Mở kênh</span>
                      <ExternalLink className="w-3 h-3" />
                    </a>
                  </div>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                    {detail.dataNote}
                  </p>
                </div>
              </div>
              <span className="text-[11px] font-mono text-slate-500 dark:text-slate-400 tabular-nums shrink-0">
                {detail.summary.analyzedVideoCount} video phân tích
              </span>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 divide-y sm:divide-y-0 sm:divide-x divide-slate-200/70 dark:divide-slate-400/15">
              <div className="p-3.5">
                <div className="text-[11px] text-slate-500 dark:text-slate-400">Subscribers</div>
                <div className="text-lg font-extrabold font-mono tabular-nums text-slate-900 dark:text-white mt-0.5">
                  {formatCompact(detail.summary.subscriberCount)}
                </div>
              </div>
              <div className="p-3.5">
                <div className="text-[11px] text-slate-500 dark:text-slate-400">Tổng lượt xem</div>
                <div className="text-lg font-extrabold font-mono tabular-nums text-slate-900 dark:text-white mt-0.5">
                  {formatCompact(detail.summary.totalChannelViews)}
                </div>
              </div>
              <div className="p-3.5">
                <div className="text-[11px] text-slate-500 dark:text-slate-400">View Trung vị / TB</div>
                <div className="text-lg font-extrabold font-mono tabular-nums text-slate-900 dark:text-white mt-0.5">
                  {formatCompact(detail.summary.medianViews)}
                </div>
                <div className="text-[11px] font-mono text-slate-500 tabular-nums">
                  TB: {formatCompact(detail.summary.avgViews)}
                </div>
              </div>
              <div className="p-3.5">
                <div className="text-[11px] text-slate-500 dark:text-slate-400">Tốc độ trung vị</div>
                <div className="text-lg font-extrabold font-mono tabular-nums text-slate-900 dark:text-white mt-0.5">
                  {formatCompact(detail.summary.medianViewsPerDay)}/ng
                </div>
              </div>
              <div className="p-3.5">
                <div className="text-[11px] text-slate-500 dark:text-slate-400">Tương tác TB</div>
                <div className="text-lg font-extrabold font-mono tabular-nums text-slate-900 dark:text-white mt-0.5">
                  {detail.summary.avgEngagementRatePct.toFixed(2)}%
                </div>
              </div>
              <div className="p-3.5 bg-emerald-500/[0.06] dark:bg-emerald-500/10">
                <div className="text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                  Video đang đề xuất
                </div>
                <div className="text-lg font-extrabold font-mono tabular-nums text-emerald-700 dark:text-emerald-300 mt-0.5">
                  {detail.summary.hotRecommendedCount + detail.summary.risingRecommendedCount}
                </div>
                <div className="text-[11px] text-emerald-700/80 dark:text-emerald-300/80 font-mono tabular-nums">
                  {detail.summary.hotRecommendedCount} mạnh · {detail.summary.risingRecommendedCount} đang lên
                </div>
              </div>
            </div>
          </div>

          {/* Spotlight: Recommended Videos Section */}
          <div className="glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Flame className="w-4 h-4 text-emerald-500" />
                <h3 className="font-display text-sm font-bold text-slate-900 dark:text-white">
                  Video đang được đề xuất trên kênh ({recommendedSpotlight.length})
                </h3>
              </div>
              <span className="text-[11px] text-slate-500 dark:text-slate-400">
                Xếp hạng theo mức bứt phá lượt xem so với trung vị kênh &amp; tốc độ views/ngày
              </span>
            </div>

            {recommendedSpotlight.length === 0 ? (
              <div className="p-6 text-center text-xs text-slate-500 dark:text-slate-400 border border-dashed border-slate-200 dark:border-slate-700 rounded-xl">
                Chưa phát hiện video nào vượt ngưỡng đề xuất (≥ 1.35x trung vị hoặc tốc độ ≥ 1.5x trung vị) trong nhóm video hiện tại.
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
                {recommendedSpotlight.map((v) => {
                  const badge = tierDisplay(v.recommendationTier);
                  return (
                    <div
                      key={v.id}
                      onClick={() => setInspectedVideo(v)}
                      className="rounded-xl bg-white/80 dark:bg-white/[0.03] border border-slate-200/80 dark:border-slate-400/15 hover:border-violet-400/50 transition p-3 flex flex-col justify-between gap-2.5 cursor-pointer"
                    >
                      <div className="flex items-start gap-2.5">
                        {v.thumbnailUrl ? (
                          <img
                            src={v.thumbnailUrl}
                            alt=""
                            loading="lazy"
                            className="w-24 h-14 rounded-lg object-cover bg-slate-200 dark:bg-slate-800 shrink-0"
                          />
                        ) : (
                          <div className="w-24 h-14 rounded-lg bg-slate-200/70 dark:bg-slate-800 shrink-0" />
                        )}
                        <div className="min-w-0 flex-1">
                          <span
                            className={`inline-block text-[10px] font-bold px-2 py-0.5 rounded-md border ${badge.bgCls} ${badge.textCls}`}
                          >
                            {badge.label} · {v.outlierRatio}x
                          </span>
                          <div className="text-xs font-bold text-slate-900 dark:text-white line-clamp-2 mt-1">
                            {v.title}
                          </div>
                        </div>
                      </div>

                      <div className="text-[11px] text-slate-600 dark:text-slate-300 line-clamp-2">
                        {v.recommendationReasons[0]}
                      </div>

                      <div className="flex items-center justify-between pt-2 border-t border-slate-200/60 dark:border-white/10 text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                        <span>
                          <strong className="text-slate-900 dark:text-white">{formatCompact(v.views)}</strong> views ·{' '}
                          {formatCompact(v.viewsPerDay)}/ng
                        </span>
                        <span className="text-violet-600 dark:text-cyan-400 font-semibold inline-flex items-center gap-0.5">
                          Chi tiết <ArrowUpRight className="w-3 h-3" />
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Full Channel Video Performance Table */}
          <div className="glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1 p-1 rounded-xl bg-slate-100/90 dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/20">
                {(
                  [
                    { id: 'all', label: `Tất cả (${detail.videos.length})` },
                    { id: 'hot_recommended', label: `Đề xuất mạnh (${detail.summary.hotRecommendedCount})` },
                    { id: 'rising_recommended', label: `Đang lên (${detail.summary.risingRecommendedCount})` },
                    { id: 'normal', label: 'Ổn định' },
                    { id: 'underperforming', label: 'Chưa bứt phá' },
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setTierFilter(tab.id)}
                    className={`px-2.5 py-1.5 rounded-lg text-xs font-semibold border transition cursor-pointer whitespace-nowrap ${
                      tierFilter === tab.id
                        ? 'bg-white dark:bg-[#192244] text-slate-900 dark:text-white border-slate-200 dark:border-violet-400/35 shadow-sm'
                        : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <div className="relative">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Tìm video trong kênh..."
                    className="pl-8 pr-3 py-1.5 rounded-lg text-xs bg-white dark:bg-[#0c1021] border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200 w-48"
                  />
                </div>
                <select
                  value={sortBy}
                  onChange={(e) => setSortBy(e.target.value as any)}
                  className="px-2.5 py-1.5 rounded-lg text-xs bg-white dark:bg-[#0c1021] border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200"
                >
                  <option value="recommendation">Điểm đề xuất cao nhất</option>
                  <option value="views">Lượt xem cao nhất</option>
                  <option value="velocity">Tốc độ views/ngày</option>
                  <option value="engagement">Tương tác % cao nhất</option>
                  <option value="newest">Mới đăng nhất</option>
                </select>
              </div>
            </div>

            {filteredVideos.length === 0 ? (
              <div className="p-8 text-center text-xs text-slate-500 dark:text-slate-400 border border-dashed border-slate-200 dark:border-slate-700 rounded-xl">
                Không có video nào phù hợp bộ lọc hiện tại.
              </div>
            ) : (
              <div className="overflow-x-auto border border-slate-200/80 dark:border-slate-400/15 rounded-xl">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="bg-slate-50/90 dark:bg-white/[0.03] border-b border-slate-200/80 dark:border-slate-400/15 text-[11px] uppercase tracking-wider text-slate-500">
                      <th className="py-2.5 pl-3 pr-3 font-semibold">Video trong kênh</th>
                      <th className="py-2.5 px-2 font-semibold text-right">Lượt xem</th>
                      <th className="py-2.5 px-2 font-semibold text-right">Views/ngày</th>
                      <th className="py-2.5 px-2 font-semibold text-right">So trung vị</th>
                      <th className="py-2.5 px-2 font-semibold text-right">Tương tác</th>
                      <th className="py-2.5 px-2 font-semibold">Trạng thái đề xuất</th>
                      <th className="py-2.5 pl-2 pr-3 font-semibold text-right">Xem</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200/60 dark:divide-slate-400/10">
                    {filteredVideos.map((v) => {
                      const badge = tierDisplay(v.recommendationTier);
                      return (
                        <tr
                          key={v.id}
                          onClick={() => setInspectedVideo(v)}
                          className="hover:bg-slate-50/80 dark:hover:bg-white/[0.02] cursor-pointer transition-colors"
                        >
                          <td className="py-2.5 pl-3 pr-3 max-w-[340px]">
                            <div className="flex items-center gap-2.5">
                              {v.thumbnailUrl ? (
                                <img
                                  src={v.thumbnailUrl}
                                  alt=""
                                  loading="lazy"
                                  className="w-16 h-9 rounded-md object-cover bg-slate-200 dark:bg-slate-800 shrink-0"
                                />
                              ) : (
                                <div className="w-16 h-9 rounded-md bg-slate-200/70 dark:bg-slate-800 shrink-0" />
                              )}
                              <div className="min-w-0">
                                <div className="font-semibold text-slate-900 dark:text-white line-clamp-1">
                                  {v.title}
                                </div>
                                <div className="text-[11px] text-slate-500 dark:text-slate-400">
                                  {v.publishedAt ? v.publishedAt.slice(0, 10) : '—'}
                                  {v.durationSec ? ` · ${formatDuration(v.durationSec)}` : ''}
                                  {v.isShort ? ' · Short' : ''}
                                </div>
                              </div>
                            </div>
                          </td>
                          <td className="py-2.5 px-2 text-right font-mono tabular-nums font-semibold text-slate-900 dark:text-white">
                            {formatCompact(v.views)}
                          </td>
                          <td className="py-2.5 px-2 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">
                            {formatCompact(v.viewsPerDay)}
                          </td>
                          <td className="py-2.5 px-2 text-right font-mono tabular-nums font-semibold">
                            <span
                              className={
                                v.outlierRatio >= 1.5
                                  ? 'text-emerald-600 dark:text-emerald-400'
                                  : v.outlierRatio < 0.6
                                  ? 'text-amber-600 dark:text-amber-400'
                                  : 'text-slate-600 dark:text-slate-300'
                              }
                            >
                              {v.outlierRatio}x
                            </span>
                          </td>
                          <td className="py-2.5 px-2 text-right font-mono tabular-nums text-slate-600 dark:text-slate-300">
                            {v.engagementRatePct.toFixed(2)}%
                          </td>
                          <td className="py-2.5 px-2 whitespace-nowrap">
                            <span
                              className={`inline-block text-[11px] font-semibold px-2 py-0.5 rounded-md border ${badge.bgCls} ${badge.textCls}`}
                            >
                              {badge.label}
                            </span>
                          </td>
                          <td className="py-2.5 pl-2 pr-3 text-right whitespace-nowrap">
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setInspectedVideo(v);
                              }}
                              className="px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-[#0c1021]/90 hover:bg-slate-200/80 dark:hover:bg-white/10 border border-slate-200 dark:border-slate-400/20 text-slate-700 dark:text-slate-200 font-semibold cursor-pointer transition"
                            >
                              Chi tiết
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      ) : null}

      {/* Video Detail Inspector Modal */}
      {inspectedVideo && detail && (
        <div
          onClick={() => setInspectedVideo(null)}
          className="fixed inset-0 z-50 bg-slate-950/65 backdrop-blur-sm flex items-center justify-center p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-2xl bg-white dark:bg-[#0d1122] border border-slate-200 dark:border-slate-700/80 shadow-2xl p-5 space-y-4"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="space-y-1 min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={`text-[11px] font-bold px-2.5 py-0.5 rounded-md border ${
                      tierDisplay(inspectedVideo.recommendationTier).bgCls
                    } ${tierDisplay(inspectedVideo.recommendationTier).textCls}`}
                  >
                    {tierDisplay(inspectedVideo.recommendationTier).label} · Điểm{' '}
                    {inspectedVideo.recommendationScore}/100
                  </span>
                  <span className="text-xs text-slate-500 dark:text-slate-400">
                    {detail.channelName}
                  </span>
                </div>
                <h3 className="font-display text-base font-bold text-slate-900 dark:text-white leading-snug">
                  {inspectedVideo.title}
                </h3>
                <div className="text-xs text-slate-500 dark:text-slate-400 flex flex-wrap items-center gap-2">
                  <span>
                    Đăng ngày: {inspectedVideo.publishedAt ? inspectedVideo.publishedAt.slice(0, 10) : 'Không rõ'}
                  </span>
                  {inspectedVideo.ageDays !== null && (
                    <>
                      <span>·</span>
                      <span>{Math.round(inspectedVideo.ageDays)} ngày trước</span>
                    </>
                  )}
                  <span>·</span>
                  <span>Thời lượng: {formatDuration(inspectedVideo.durationSec)}</span>
                  <a
                    href={inspectedVideo.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-violet-600 dark:text-cyan-400 hover:underline inline-flex items-center gap-1 font-medium"
                  >
                    <span>Xem video gốc</span>
                    <ExternalLink className="w-3 h-3" />
                  </a>
                </div>
              </div>

              <button
                type="button"
                onClick={() => setInspectedVideo(null)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-white cursor-pointer shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {inspectedVideo.thumbnailUrl && (
              <img
                src={inspectedVideo.thumbnailUrl}
                alt=""
                className="w-full max-h-60 object-cover rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-white/10"
              />
            )}

            {/* Video KPI Grid */}
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
              <div className="p-3 rounded-xl bg-slate-50 dark:bg-white/[0.03] border border-slate-200/80 dark:border-white/10">
                <div className="text-[11px] text-slate-500 flex items-center gap-1">
                  <Eye className="w-3 h-3" /> Lượt xem
                </div>
                <div className="text-base font-bold font-mono tabular-nums text-slate-900 dark:text-white mt-0.5">
                  {inspectedVideo.views.toLocaleString('vi-VN')}
                </div>
              </div>
              <div className="p-3 rounded-xl bg-slate-50 dark:bg-white/[0.03] border border-slate-200/80 dark:border-white/10">
                <div className="text-[11px] text-slate-500">Views / ngày</div>
                <div className="text-base font-bold font-mono tabular-nums text-slate-900 dark:text-white mt-0.5">
                  {inspectedVideo.viewsPerDay.toLocaleString('vi-VN')}
                </div>
              </div>
              <div className="p-3 rounded-xl bg-slate-50 dark:bg-white/[0.03] border border-slate-200/80 dark:border-white/10">
                <div className="text-[11px] text-slate-500 flex items-center gap-1">
                  <ThumbsUp className="w-3 h-3" /> Lượt thích
                </div>
                <div className="text-base font-bold font-mono tabular-nums text-slate-900 dark:text-white mt-0.5">
                  {formatCompact(inspectedVideo.likes)}
                </div>
              </div>
              <div className="p-3 rounded-xl bg-slate-50 dark:bg-white/[0.03] border border-slate-200/80 dark:border-white/10">
                <div className="text-[11px] text-slate-500 flex items-center gap-1">
                  <MessageSquare className="w-3 h-3" /> Bình luận
                </div>
                <div className="text-base font-bold font-mono tabular-nums text-slate-900 dark:text-white mt-0.5">
                  {formatCompact(inspectedVideo.comments)}
                </div>
              </div>
              <div className="p-3 rounded-xl bg-slate-50 dark:bg-white/[0.03] border border-slate-200/80 dark:border-white/10">
                <div className="text-[11px] text-slate-500">Tương tác</div>
                <div className="text-base font-bold font-mono tabular-nums text-violet-600 dark:text-cyan-400 mt-0.5">
                  {inspectedVideo.engagementRatePct.toFixed(2)}%
                </div>
              </div>
            </div>

            {/* Benchmark Comparison vs Channel Median */}
            <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-white/[0.03] border border-slate-200/80 dark:border-white/10 space-y-2.5">
              <h4 className="text-xs font-bold text-slate-900 dark:text-white">
                So sánh với mặt bằng trung vị của kênh
              </h4>
              <div className="space-y-1.5 text-xs">
                <div className="flex justify-between">
                  <span className="text-slate-600 dark:text-slate-300">
                    Bứt phá lượt xem vs Trung vị kênh ({formatCompact(detail.summary.medianViews)})
                  </span>
                  <span className="font-mono font-bold tabular-nums text-slate-900 dark:text-white">
                    {inspectedVideo.outlierRatio}x
                  </span>
                </div>
                <div className="h-2 rounded-full bg-slate-200 dark:bg-white/10 overflow-hidden">
                  <div
                    className="h-full bg-emerald-500/75 rounded-full"
                    style={{ width: `${Math.min(100, Math.max(6, inspectedVideo.outlierRatio * 33))}%` }}
                  />
                </div>
              </div>

              <div className="space-y-1.5 text-xs">
                <div className="flex justify-between">
                  <span className="text-slate-600 dark:text-slate-300">
                    Tốc độ views/ngày vs Trung vị ({formatCompact(detail.summary.medianViewsPerDay)}/ng)
                  </span>
                  <span className="font-mono font-bold tabular-nums text-slate-900 dark:text-white">
                    {inspectedVideo.velocityRatio}x
                  </span>
                </div>
                <div className="h-2 rounded-full bg-slate-200 dark:bg-white/10 overflow-hidden">
                  <div
                    className="h-full bg-cyan-500/75 rounded-full"
                    style={{ width: `${Math.min(100, Math.max(6, inspectedVideo.velocityRatio * 33))}%` }}
                  />
                </div>
              </div>
            </div>

            {/* Recommendation Signals */}
            <div className="space-y-1.5">
              <h4 className="text-xs font-bold text-slate-900 dark:text-white">
                Tín hiệu đánh giá đề xuất
              </h4>
              <ul className="list-disc pl-4 space-y-1 text-xs text-slate-700 dark:text-slate-300">
                {inspectedVideo.recommendationReasons.map((reason, idx) => (
                  <li key={idx}>{reason}</li>
                ))}
              </ul>
            </div>

            {inspectedVideo.description && (
              <div className="space-y-1">
                <h4 className="text-xs font-bold text-slate-900 dark:text-white">Mô tả video</h4>
                <p className="text-xs text-slate-600 dark:text-slate-400 whitespace-pre-line line-clamp-4">
                  {inspectedVideo.description}
                </p>
              </div>
            )}

            {/* Quick Actions */}
            <div className="flex flex-wrap items-center justify-end gap-2 pt-3 border-t border-slate-200 dark:border-slate-800">
              {batchDownloadBridge && (
                <button
                  type="button"
                  disabled={busyAction === `dl:${inspectedVideo.id}`}
                  onClick={() => void handleDownloadVideo(inspectedVideo)}
                  className="px-3.5 py-2 rounded-xl bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/40 disabled:opacity-50 text-emerald-700 dark:text-emerald-200 text-xs font-semibold inline-flex items-center gap-1.5 transition cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Tải video này</span>
                </button>
              )}
              <button
                type="button"
                disabled={busyAction === `fold:${inspectedVideo.id}`}
                onClick={() => void handleSaveVideoToFolder(inspectedVideo)}
                className="px-3.5 py-2 rounded-xl bg-violet-500/15 hover:bg-violet-500/25 border border-violet-400/35 disabled:opacity-50 text-violet-700 dark:text-violet-200 text-xs font-semibold inline-flex items-center gap-1.5 transition cursor-pointer"
              >
                <FolderPlus className="w-3.5 h-3.5" />
                <span>Lưu vào thư mục</span>
              </button>
              <button
                type="button"
                disabled={busyAction === `snap:${inspectedVideo.id}`}
                onClick={() => void handleRecordSnapshotFromVideo(inspectedVideo)}
                className="px-3.5 py-2 rounded-xl bg-slate-100 dark:bg-[#0c1021]/90 hover:bg-slate-200/80 dark:hover:bg-white/10 border border-slate-200 dark:border-slate-400/20 disabled:opacity-50 text-slate-700 dark:text-slate-200 text-xs font-semibold inline-flex items-center gap-1.5 transition cursor-pointer"
              >
                <BookmarkPlus className="w-3.5 h-3.5" />
                <span>Lưu Snapshot KPI</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
