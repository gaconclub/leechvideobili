import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowDownRight,
  ArrowUpRight,
  BarChart3,
  Brain,
  CheckCircle2,
  Database,
  Flame,
  Loader2,
  Plus,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Trash2,
  TrendingUp,
  X,
} from 'lucide-react';
import type {
  CiLivePerformanceSyncResult,
  CiMetricRecordScope,
  CiPerformanceAnomaly,
  CiPerformanceOverviewResponse,
  CiPerformanceTimeSeriesPoint,
  CiPlatformId,
  CiProject,
  CiPublishJob,
  CiScreenId,
  CiSocialAccount,
} from '../../types/channelIntelligence';
import {
  createCiPerformanceSnapshotApi,
  deleteCiPerformanceSnapshotApi,
  fetchCiPerformanceOverview,
  fetchCiProjects,
  fetchCiPublishJobs,
  fetchCiSocialAccounts,
  runCiPerformanceAiAnalysisApi,
  syncCiLivePerformanceApi,
} from '../../lib/channelIntelligenceDb';

import { ChannelPerformanceDetailPanel } from './ChannelPerformanceDetailPanel';
import type { CiBatchDownloadBridge } from './ChannelIntelligenceWorkspace';

interface PerformanceCenterViewProps {
  isActive?: boolean;
  initialProjectId?: string | null;
  onClearInitialProject?: () => void;
  onNavigateScreen?: (screen: CiScreenId) => void;
  onDataChanged?: () => void;
  batchDownloadBridge?: CiBatchDownloadBridge;
}

const PERIOD_OPTIONS = [
  { days: 7, label: '7 ngày' },
  { days: 30, label: '30 ngày' },
  { days: 90, label: '90 ngày' },
];

const PLATFORM_LABELS: Record<CiPlatformId, string> = {
  youtube: 'YouTube',
  tiktok: 'TikTok',
  facebook: 'Facebook',
};

function formatCompactNumber(n: number): string {
  if (!Number.isFinite(n)) return '0';
  if (Math.abs(n) >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (Math.abs(n) >= 10_000) return `${(n / 1_000).toFixed(1)}K`;
  return Math.round(n).toLocaleString('vi-VN');
}

function formatUsd(n: number): string {
  return `$${(Number(n) || 0).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function todayDateInput(): string {
  return new Date().toISOString().slice(0, 10);
}

const DeltaIndicator: React.FC<{ value: number | null }> = ({ value }) => {
  if (value === null) {
    return <span className="text-[11px] text-slate-400">Chưa có kỳ trước</span>;
  }
  const positive = value >= 0;
  return (
    <span
      className={`inline-flex items-center gap-0.5 text-[11px] font-semibold tabular-nums ${
        positive ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'
      }`}
    >
      {positive ? <ArrowUpRight className="w-3.5 h-3.5" /> : <ArrowDownRight className="w-3.5 h-3.5" />}
      <span>
        {positive ? '+' : ''}
        {value}% so với kỳ trước
      </span>
    </span>
  );
};

const PerformanceTrendChart: React.FC<{
  points: CiPerformanceTimeSeriesPoint[];
}> = ({ points }) => {
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);

  if (points.length === 0) {
    return (
      <div className="h-56 flex flex-col items-center justify-center text-center px-4 border border-dashed border-slate-200 dark:border-white/10 rounded-xl bg-slate-50/50 dark:bg-white/[0.02]">
        <BarChart3 className="w-7 h-7 text-slate-400 mb-2" />
        <p className="text-xs font-semibold text-slate-700 dark:text-slate-200">
          Chưa có chuỗi dữ liệu hiệu suất trong chu kỳ này
        </p>
        <p className="text-[11px] text-slate-500 mt-1 max-w-sm">
          Đồng bộ số liệu từ API tài khoản kết nối hoặc ghi nhận bản ghi thực tế để hiển thị biểu đồ lượt xem và tỷ lệ tương tác theo ngày.
        </p>
      </div>
    );
  }

  const width = 680;
  const height = 220;
  const padLeft = 52;
  const padRight = 44;
  const padTop = 18;
  const padBottom = 30;
  const innerW = width - padLeft - padRight;
  const innerH = height - padTop - padBottom;

  const maxViews = Math.max(10, ...points.map((p) => p.views));
  const maxEng = Math.max(5, ...points.map((p) => p.engagementRatePct));
  const stepX = points.length > 1 ? innerW / points.length : innerW;
  const barW = Math.max(8, Math.min(34, stepX * 0.56));

  const coords = points.map((p, i) => {
    const cx = padLeft + i * stepX + stepX / 2;
    const barH = Math.max(2, (p.views / maxViews) * innerH);
    const barY = padTop + innerH - barH;
    const engY = padTop + innerH - (p.engagementRatePct / maxEng) * innerH;
    return { p, i, cx, barH, barY, engY };
  });

  const polylinePoints = coords.map((c) => `${c.cx.toFixed(1)},${c.engY.toFixed(1)}`).join(' ');
  const activePoint = hoveredIdx !== null ? coords[hoveredIdx] : null;
  const gridSteps = [0, 0.25, 0.5, 0.75, 1];

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
        <div className="flex items-center gap-4">
          <span className="inline-flex items-center gap-1.5 text-slate-600 dark:text-slate-300 font-medium">
            <span className="w-2.5 h-2.5 rounded-sm bg-indigo-500/80 inline-block" />
            Lượt xem (cột)
          </span>
          <span className="inline-flex items-center gap-1.5 text-slate-600 dark:text-slate-300 font-medium">
            <span className="w-3 h-0.5 bg-cyan-500 inline-block" />
            Tương tác % (đường)
          </span>
        </div>
        {activePoint ? (
          <div className="font-mono text-[11px] text-slate-800 dark:text-slate-200 tabular-nums">
            <span className="font-bold">{activePoint.p.date}</span> ·{' '}
            <span>{activePoint.p.views.toLocaleString('vi-VN')} views</span> ·{' '}
            <span className="text-violet-600 dark:text-violet-400">
              {activePoint.p.engagementRatePct}% tương tác
            </span>
            {activePoint.p.avgRetentionPct !== null && (
              <span> · {activePoint.p.avgRetentionPct}% giữ chân</span>
            )}
            {activePoint.p.revenueUsd > 0 && (
              <span className="text-emerald-600 dark:text-emerald-400">
                {' '}
                · {formatUsd(activePoint.p.revenueUsd)}
              </span>
            )}
          </div>
        ) : (
          <span className="text-slate-400">Di chuột lên từng mốc ngày để xem chi tiết</span>
        )}
      </div>

      <div className="w-full overflow-x-auto">
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="w-full h-56 select-none"
          role="img"
          aria-label="Biểu đồ xu hướng lượt xem và tỷ lệ tương tác theo ngày"
        >
          {gridSteps.map((ratio) => {
            const y = padTop + innerH - ratio * innerH;
            const vLabel = formatCompactNumber(Math.round(maxViews * ratio));
            const eLabel = `${Math.round(maxEng * ratio)}%`;
            return (
              <g key={ratio}>
                <line
                  x1={padLeft}
                  y1={y}
                  x2={width - padRight}
                  y2={y}
                  className="stroke-slate-200 dark:stroke-white/10"
                  strokeDasharray={ratio === 0 ? undefined : '3 3'}
                  strokeWidth={1}
                />
                <text
                  x={padLeft - 6}
                  y={y + 3}
                  textAnchor="end"
                  className="fill-slate-400 text-[9px] font-mono"
                >
                  {vLabel}
                </text>
                <text
                  x={width - padRight + 6}
                  y={y + 3}
                  textAnchor="start"
                  className="fill-cyan-500/85 text-[9px] font-mono"
                >
                  {eLabel}
                </text>
              </g>
            );
          })}

          {coords.map((c) => {
            const isActive = hoveredIdx === c.i;
            const showDateLabel =
              points.length <= 10 ||
              c.i === 0 ||
              c.i === points.length - 1 ||
              c.i % Math.ceil(points.length / 7) === 0;
            return (
              <g
                key={c.p.date}
                onMouseEnter={() => setHoveredIdx(c.i)}
                onMouseLeave={() => setHoveredIdx(null)}
                className="cursor-pointer"
              >
                <rect
                  x={c.cx - barW / 2}
                  y={c.barY}
                  width={barW}
                  height={c.barH}
                  rx={3}
                  className={
                    isActive
                      ? 'fill-violet-500 transition-colors'
                      : 'fill-indigo-600/85 dark:fill-indigo-500/80 transition-colors'
                  }
                />
                {showDateLabel && (
                  <text
                    x={c.cx}
                    y={height - 10}
                    textAnchor="middle"
                    className="fill-slate-500 dark:fill-slate-400 text-[9px] font-mono"
                  >
                    {c.p.date.slice(5)}
                  </text>
                )}
              </g>
            );
          })}

          {coords.length > 1 && (
            <polyline
              fill="none"
              stroke="#F97316"
              strokeWidth={2}
              strokeLinejoin="round"
              strokeLinecap="round"
              points={polylinePoints}
            />
          )}

          {coords.map((c) => (
            <circle
              key={`dot-${c.p.date}`}
              cx={c.cx}
              cy={c.engY}
              r={hoveredIdx === c.i ? 4.5 : 3}
              className="fill-cyan-500 stroke-white dark:stroke-slate-900"
              strokeWidth={1.5}
              onMouseEnter={() => setHoveredIdx(c.i)}
              onMouseLeave={() => setHoveredIdx(null)}
            />
          ))}
        </svg>
      </div>
    </div>
  );
};

export const PerformanceCenterView: React.FC<PerformanceCenterViewProps> = ({
  isActive = true,
  initialProjectId,
  onClearInitialProject,
  onNavigateScreen,
  onDataChanged,
  batchDownloadBridge,
}) => {
  const [viewMode, setViewMode] = useState<'channels' | 'overview'>(
    initialProjectId ? 'overview' : 'channels'
  );
  const [projects, setProjects] = useState<CiProject[]>([]);
  const [accounts, setAccounts] = useState<CiSocialAccount[]>([]);
  const [publishJobs, setPublishJobs] = useState<CiPublishJob[]>([]);

  const [selectedProjectId, setSelectedProjectId] = useState<string>(initialProjectId || 'all');
  const [platformFilter, setPlatformFilter] = useState<string>('all');
  const [periodDays, setPeriodDays] = useState<number>(30);
  const [scopeFilter, setScopeFilter] = useState<'all' | 'channel' | 'video'>('all');
  const [searchTerm, setSearchTerm] = useState('');

  const [overview, setOverview] = useState<CiPerformanceOverviewResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [noticeMsg, setNoticeMsg] = useState('');

  // Live API Sync state
  const [syncingApi, setSyncingApi] = useState(false);
  const [lastSyncResult, setLastSyncResult] = useState<CiLivePerformanceSyncResult | null>(null);

  // AI Performance Analyst state
  const [runningAi, setRunningAi] = useState(false);
  const [aiFocusQuestion, setAiFocusQuestion] = useState('');

  // Inline 2-step delete confirmation
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  // Manual Snapshot Recording Form
  const [showRecordForm, setShowRecordForm] = useState(false);
  const [savingSnapshot, setSavingSnapshot] = useState(false);
  const [formScope, setFormScope] = useState<CiMetricRecordScope>('video');
  const [formPlatform, setFormPlatform] = useState<CiPlatformId>('youtube');
  const [formProjectId, setFormProjectId] = useState<string>('');
  const [formAccountId, setFormAccountId] = useState<string>('');
  const [formPublishJobId, setFormPublishJobId] = useState<string>('');
  const [formTitle, setFormTitle] = useState('');
  const [formDate, setFormDate] = useState(todayDateInput());
  const [formViews, setFormViews] = useState('');
  const [formWatchTime, setFormWatchTime] = useState('');
  const [formRetention, setFormRetention] = useState('');
  const [formCtr, setFormCtr] = useState('');
  const [formLikes, setFormLikes] = useState('');
  const [formComments, setFormComments] = useState('');
  const [formShares, setFormShares] = useState('');
  const [formSubDelta, setFormSubDelta] = useState('');
  const [formRevenue, setFormRevenue] = useState('');
  const [formNotes, setFormNotes] = useState('');

  useEffect(() => {
    if (initialProjectId) {
      setSelectedProjectId(initialProjectId);
      setFormProjectId(initialProjectId);
      setViewMode('overview');
      onClearInitialProject?.();
    }
  }, [initialProjectId, onClearInitialProject]);

  const loadSupportingEntities = useCallback(async () => {
    try {
      const [projRes, accRes, jobsRes] = await Promise.all([
        fetchCiProjects({ pageSize: 50 }),
        fetchCiSocialAccounts(),
        fetchCiPublishJobs({ status: 'published' }),
      ]);
      setProjects(projRes.data || []);
      setAccounts(accRes || []);
      setPublishJobs(jobsRes.items || []);
    } catch {
      // non-fatal supporting dropdowns
    }
  }, []);

  const loadOverview = useCallback(async () => {
    setLoading(true);
    setErrorMsg('');
    try {
      const data = await fetchCiPerformanceOverview({
        projectId: selectedProjectId !== 'all' ? selectedProjectId : undefined,
        platform: platformFilter !== 'all' ? platformFilter : undefined,
        periodDays,
      });
      setOverview(data);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể tải dữ liệu hiệu suất.');
    } finally {
      setLoading(false);
    }
  }, [selectedProjectId, platformFilter, periodDays]);

  useEffect(() => {
    void loadSupportingEntities();
  }, [loadSupportingEntities]);

  useEffect(() => {
    if (isActive) {
      void loadSupportingEntities();
    }
  }, [isActive, loadSupportingEntities]);

  useEffect(() => {
    const onAccountsChanged = () => {
      void loadSupportingEntities();
      void loadOverview();
    };
    window.addEventListener('ci:social-accounts-changed', onAccountsChanged);
    return () => window.removeEventListener('ci:social-accounts-changed', onAccountsChanged);
  }, [loadSupportingEntities, loadOverview]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const handleSyncLiveApi = async () => {
    setSyncingApi(true);
    setErrorMsg('');
    setNoticeMsg('');
    try {
      const res = await syncCiLivePerformanceApi({
        projectId: selectedProjectId !== 'all' ? selectedProjectId : null,
      });
      setLastSyncResult(res);
      if (res.accountResults.length === 0) {
        setNoticeMsg(
          'Chưa có tài khoản MXH nào được kết nối trong CI-08 (hoặc gắn với dự án này). Bạn có thể kết nối OAuth trong CI-08 hoặc ghi nhận số liệu thực tế thủ công.'
        );
      } else {
        setNoticeMsg(`Đã đồng bộ ${res.syncedCount} bản ghi hiệu suất thực tế từ API chính thức.`);
      }
      await loadOverview();
      onDataChanged?.();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể đồng bộ số liệu từ API nền tảng.');
    } finally {
      setSyncingApi(false);
    }
  };

  const handleRunPerformanceAi = async () => {
    setRunningAi(true);
    setErrorMsg('');
    setNoticeMsg('');
    try {
      const report = await runCiPerformanceAiAnalysisApi({
        projectId: selectedProjectId !== 'all' ? selectedProjectId : null,
        platform: platformFilter !== 'all' ? platformFilter : undefined,
        periodDays,
        focusQuestion: aiFocusQuestion.trim() || undefined,
      });
      setAiFocusQuestion('');
      setNoticeMsg(
        `Performance Analyst AI đã hoàn tất phân tích (${report.trustMeta.sampleSize} mẫu thực tế) → tạo ${report.recommendationIds.length} đề xuất chờ duyệt và ghi ${report.memoryRecordedIds.length} bài học vào Trí nhớ AI.`
      );
      await loadOverview();
      onDataChanged?.();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể chạy phân tích Performance Analyst AI.');
    } finally {
      setRunningAi(false);
    }
  };

  const handleSelectPublishJob = (jobId: string) => {
    setFormPublishJobId(jobId);
    const job = publishJobs.find((j) => j.id === jobId);
    if (job) {
      setFormScope('video');
      setFormPlatform(job.platform);
      setFormTitle(job.publishTitle || job.contentTitle);
      if (job.projectId) setFormProjectId(job.projectId);
      if (job.socialAccountId) setFormAccountId(job.socialAccountId);
    }
  };

  const handleCreateSnapshot = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!formTitle.trim()) {
      setErrorMsg('Vui lòng nhập tên kênh hoặc tiêu đề video.');
      return;
    }
    setSavingSnapshot(true);
    setErrorMsg('');
    setNoticeMsg('');
    try {
      await createCiPerformanceSnapshotApi({
        projectId: formProjectId || (selectedProjectId !== 'all' ? selectedProjectId : null),
        socialAccountId: formAccountId || null,
        publishJobId: formPublishJobId || null,
        platform: formPlatform,
        scope: formScope,
        title: formTitle.trim(),
        snapshotDate: formDate || todayDateInput(),
        views: formViews !== '' ? Number(formViews) : 0,
        watchTimeHours: formWatchTime !== '' ? Number(formWatchTime) : 0,
        avgRetentionPct: formRetention !== '' ? Number(formRetention) : null,
        ctrPct: formCtr !== '' ? Number(formCtr) : null,
        likes: formLikes !== '' ? Number(formLikes) : 0,
        comments: formComments !== '' ? Number(formComments) : 0,
        shares: formShares !== '' ? Number(formShares) : 0,
        subscriberDelta: formSubDelta !== '' ? Number(formSubDelta) : 0,
        actualRevenueUsd: formRevenue !== '' ? Number(formRevenue) : 0,
        notes: formNotes.trim(),
      });
      setFormTitle('');
      setFormViews('');
      setFormWatchTime('');
      setFormRetention('');
      setFormCtr('');
      setFormLikes('');
      setFormComments('');
      setFormShares('');
      setFormSubDelta('');
      setFormRevenue('');
      setFormNotes('');
      setFormPublishJobId('');
      setShowRecordForm(false);
      setNoticeMsg('Đã lưu bản ghi hiệu suất thực tế (nguồn: Nhập thực tế).');
      await loadOverview();
      onDataChanged?.();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể lưu bản ghi hiệu suất.');
    } finally {
      setSavingSnapshot(false);
    }
  };

  const handleDeleteSnapshot = async (id: string) => {
    setDeletingId(id);
    setErrorMsg('');
    try {
      await deleteCiPerformanceSnapshotApi(id);
      setConfirmDeleteId(null);
      await loadOverview();
      onDataChanged?.();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể xóa bản ghi hiệu suất.');
    } finally {
      setDeletingId(null);
    }
  };

  const filteredSnapshots = useMemo(() => {
    const list = overview?.snapshots || [];
    const q = searchTerm.trim().toLowerCase();
    return list.filter((s) => {
      if (scopeFilter !== 'all' && s.scope !== scopeFilter) return false;
      if (q && !`${s.title} ${s.notes} ${s.snapshotDate}`.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [overview, scopeFilter, searchTerm]);

  const summary = overview?.summary;
  const maxPlatformViews = useMemo(() => {
    if (!summary) return 1;
    return Math.max(
      1,
      summary.byPlatform.youtube.views,
      summary.byPlatform.tiktok.views,
      summary.byPlatform.facebook.views
    );
  }, [summary]);

  const severityBadge = (sev: CiPerformanceAnomaly['severity']) => {
    if (sev === 'high') {
      return {
        label: 'Cảnh báo cao',
        cls: 'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-500/15 dark:text-rose-300 dark:border-rose-500/30',
      };
    }
    if (sev === 'medium') {
      return {
        label: 'Cần theo dõi',
        cls: 'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-500/15 dark:text-amber-300 dark:border-amber-500/30',
      };
    }
    return {
      label: 'Tín hiệu bứt phá',
      cls: 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-500/15 dark:text-emerald-300 dark:border-emerald-500/30',
    };
  };

  return (
    <div className="space-y-4">
      {/* Top Bar & Mode Switcher */}
      <div className="glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 p-4 space-y-3.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-extrabold text-slate-900 dark:text-white flex items-center gap-2">
              <BarChart3 className="w-4 h-4 text-indigo-500 dark:text-indigo-400" />
              <span>Hiệu suất kênh &amp; Video đang được đề xuất</span>
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Xem chi tiết hiệu suất từng kênh, danh sách video, chỉ số từng video, video đang lên đề xuất và tổng hợp KPI thực tế.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Mode Switcher */}
            <div className="inline-flex rounded-xl border border-slate-200 dark:border-slate-400/20 bg-slate-100/90 dark:bg-[#0c1021] p-1">
              <button
                type="button"
                onClick={() => setViewMode('channels')}
                className={`px-3 py-1.5 rounded-lg text-xs font-bold border flex items-center gap-1.5 transition cursor-pointer whitespace-nowrap ${
                  viewMode === 'channels'
                    ? 'bg-white dark:bg-[#192244] text-slate-900 dark:text-white border-slate-200 dark:border-violet-400/35 shadow-sm'
                    : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                <Flame className="w-3.5 h-3.5 text-cyan-600 dark:text-cyan-400" />
                <span>Chi tiết từng kênh &amp; Đề xuất</span>
              </button>
              <button
                type="button"
                onClick={() => setViewMode('overview')}
                className={`px-3 py-1.5 rounded-lg text-xs font-bold border flex items-center gap-1.5 transition cursor-pointer whitespace-nowrap ${
                  viewMode === 'overview'
                    ? 'bg-white dark:bg-[#192244] text-slate-900 dark:text-white border-slate-200 dark:border-violet-400/35 shadow-sm'
                    : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                <BarChart3 className="w-3.5 h-3.5 text-cyan-600 dark:text-cyan-400" />
                <span>Tổng quan KPI &amp; AI Học hỏi</span>
              </button>
            </div>

            {viewMode === 'overview' && (
              <>
                <button
                  type="button"
                  onClick={handleSyncLiveApi}
                  disabled={syncingApi}
                  className="px-3 py-2 rounded-xl bg-slate-100 dark:bg-[#0c1021]/90 hover:bg-slate-200/80 dark:hover:bg-white/10 border border-slate-200 dark:border-slate-400/20 text-slate-700 dark:text-slate-200 text-xs font-bold flex items-center gap-1.5 whitespace-nowrap shrink-0 transition cursor-pointer disabled:opacity-50"
                >
                  {syncingApi ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <RefreshCw className="w-3.5 h-3.5 text-cyan-600 dark:text-cyan-400" />
                  )}
                  <span>{syncingApi ? 'Đang đồng bộ...' : 'Đồng bộ API thật'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setShowRecordForm((v) => !v)}
                  className="px-3 py-2 rounded-xl bg-cyan-500/18 hover:bg-cyan-500/28 border border-cyan-500/45 text-cyan-800 dark:text-cyan-100 text-xs font-bold flex items-center gap-1.5 whitespace-nowrap shrink-0 transition cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Ghi nhận số liệu</span>
                </button>
              </>
            )}
          </div>
        </div>

        {/* Overview Filter Bar */}
        {viewMode === 'overview' && (
          <div className="flex flex-wrap items-center justify-between gap-3 pt-3 border-t border-slate-200/80 dark:border-slate-400/15">
            <div className="flex flex-wrap items-center gap-2">
              <select
                value={selectedProjectId}
                onChange={(e) => setSelectedProjectId(e.target.value)}
                className="rounded-xl bg-white/80 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-400/20 px-3 py-1.5 text-xs font-semibold text-slate-800 dark:text-slate-100"
              >
                <option value="all">Tất cả dự án kênh</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>

              <select
                value={platformFilter}
                onChange={(e) => setPlatformFilter(e.target.value)}
                className="rounded-xl bg-white/80 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-400/20 px-3 py-1.5 text-xs font-semibold text-slate-800 dark:text-slate-100"
              >
                <option value="all">Mọi nền tảng</option>
                <option value="youtube">YouTube</option>
                <option value="tiktok">TikTok</option>
                <option value="facebook">Facebook</option>
              </select>
            </div>

            <div className="inline-flex rounded-xl border border-slate-200 dark:border-slate-400/20 bg-slate-100/90 dark:bg-[#0c1021] p-0.5">
              {PERIOD_OPTIONS.map((opt) => (
                <button
                  key={opt.days}
                  type="button"
                  onClick={() => setPeriodDays(opt.days)}
                  className={`px-3 py-1 rounded-lg text-xs font-bold border transition cursor-pointer ${
                    periodDays === opt.days
                      ? 'bg-white dark:bg-[#192244] text-slate-900 dark:text-white border-slate-200 dark:border-cyan-400/35 shadow-sm'
                      : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Mode 1: Per-Channel Detailed Performance & Recommended Videos */}
      <div className={viewMode === 'channels' ? 'block' : 'hidden'}>
        <ChannelPerformanceDetailPanel
          socialAccounts={accounts}
          isActive={isActive && viewMode === 'channels'}
          onRefreshAccounts={loadSupportingEntities}
          onNavigateScreen={onNavigateScreen}
          onDataChanged={() => {
            void loadOverview();
            onDataChanged?.();
          }}
          batchDownloadBridge={batchDownloadBridge}
        />
      </div>

      <div className={viewMode === 'overview' ? 'block space-y-4' : 'hidden'}>

      {/* Feedback Alerts */}
      {errorMsg && (
        <div className="rounded-xl p-3 bg-rose-50 dark:bg-rose-500/10 border border-rose-200 dark:border-rose-500/30 text-rose-700 dark:text-rose-300 text-xs flex items-center justify-between gap-2">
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
        <div className="rounded-xl p-3 bg-emerald-50 dark:bg-emerald-500/10 border border-emerald-200 dark:border-emerald-500/30 text-emerald-800 dark:text-emerald-300 text-xs flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>{noticeMsg}</span>
          </div>
          <button type="button" onClick={() => setNoticeMsg('')} className="cursor-pointer">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Per-account Live Sync Transparency Panel */}
      {lastSyncResult && lastSyncResult.accountResults.length > 0 && (
        <div className="glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 p-3.5 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold text-slate-900 dark:text-white">
              Kết quả đồng bộ API thật ({lastSyncResult.syncedCount} bản ghi mới/cập nhật)
            </span>
            <button
              type="button"
              onClick={() => setLastSyncResult(null)}
              className="text-[11px] text-slate-500 hover:text-slate-800 cursor-pointer"
            >
              Đóng
            </button>
          </div>
          <div className="divide-y divide-slate-100 dark:divide-white/10 text-xs">
            {lastSyncResult.accountResults.map((ar) => (
              <div key={ar.accountId} className="py-1.5 flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-slate-800 dark:text-slate-200">
                  [{PLATFORM_LABELS[ar.platform]}] {ar.displayName}
                </span>
                <span
                  className={
                    ar.ok
                      ? 'text-emerald-700 dark:text-emerald-400'
                      : 'text-rose-600 dark:text-rose-400'
                  }
                >
                  {ar.message}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Collapsible Verified Manual Snapshot Form */}
      {showRecordForm && (
        <form
          onSubmit={handleCreateSnapshot}
          className="rounded-xl bg-white dark:bg-[#0d1224] border border-blue-200 dark:border-blue-500/30 p-4 space-y-3"
        >
          <div className="flex items-center justify-between border-b border-slate-100 dark:border-white/10 pb-2.5">
            <div>
              <h3 className="text-sm font-bold text-slate-950 dark:text-white">
                Ghi nhận bản ghi hiệu suất thực tế (Nguồn: Nhập thực tế)
              </h3>
              <p className="text-[11px] text-slate-500">
                Nhập số liệu thực từ YouTube Studio, TikTok Analytics hoặc Meta Business Suite để lưu dài hạn và cho AI phân tích.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setShowRecordForm(false)}
              className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
            <label className="space-y-1">
              <span className="font-semibold text-slate-700 dark:text-slate-300">Phạm vi</span>
              <select
                value={formScope}
                onChange={(e) => setFormScope(e.target.value as CiMetricRecordScope)}
                className="w-full rounded-lg bg-slate-50 dark:bg-[#090d1a] border border-slate-200 dark:border-white/15 px-2.5 py-2"
              >
                <option value="video">Video cụ thể</option>
                <option value="channel">Tổng quan kênh</option>
              </select>
            </label>

            <label className="space-y-1">
              <span className="font-semibold text-slate-700 dark:text-slate-300">Nền tảng</span>
              <select
                value={formPlatform}
                onChange={(e) => setFormPlatform(e.target.value as CiPlatformId)}
                className="w-full rounded-lg bg-slate-50 dark:bg-[#090d1a] border border-slate-200 dark:border-white/15 px-2.5 py-2"
              >
                <option value="youtube">YouTube</option>
                <option value="tiktok">TikTok</option>
                <option value="facebook">Facebook</option>
              </select>
            </label>

            <label className="space-y-1">
              <span className="font-semibold text-slate-700 dark:text-slate-300">Ngày ghi nhận</span>
              <input
                type="date"
                value={formDate}
                onChange={(e) => setFormDate(e.target.value)}
                required
                className="w-full rounded-lg bg-slate-50 dark:bg-[#090d1a] border border-slate-200 dark:border-white/15 px-2.5 py-2 font-mono"
              />
            </label>

            <label className="space-y-1">
              <span className="font-semibold text-slate-700 dark:text-slate-300">Dự án liên kết</span>
              <select
                value={formProjectId}
                onChange={(e) => setFormProjectId(e.target.value)}
                className="w-full rounded-lg bg-slate-50 dark:bg-[#090d1a] border border-slate-200 dark:border-white/15 px-2.5 py-2"
              >
                <option value="">— Không bắt buộc —</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 text-xs">
            <label className="space-y-1 lg:col-span-2">
              <span className="font-semibold text-slate-700 dark:text-slate-300">
                Tiêu đề video / Tên kênh *
              </span>
              <input
                type="text"
                value={formTitle}
                onChange={(e) => setFormTitle(e.target.value)}
                placeholder="VD: Tập 04 - Mẹo dựng video giữ chân 65% trong 3 giây đầu"
                required
                className="w-full rounded-lg bg-slate-50 dark:bg-[#090d1a] border border-slate-200 dark:border-white/15 px-3 py-2"
              />
            </label>

            <label className="space-y-1">
              <span className="font-semibold text-slate-700 dark:text-slate-300">
                Chọn nhanh từ bài đã đăng (CI-09)
              </span>
              <select
                value={formPublishJobId}
                onChange={(e) => handleSelectPublishJob(e.target.value)}
                className="w-full rounded-lg bg-slate-50 dark:bg-[#090d1a] border border-slate-200 dark:border-white/15 px-2.5 py-2"
              >
                <option value="">— Nhập tự do —</option>
                {publishJobs.map((j) => (
                  <option key={j.id} value={j.id}>
                    [{j.platform}] {j.publishTitle.slice(0, 50)}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3 text-xs">
            <label className="space-y-1">
              <span className="font-semibold text-slate-700 dark:text-slate-300">Lượt xem</span>
              <input
                type="number"
                min={0}
                value={formViews}
                onChange={(e) => setFormViews(e.target.value)}
                placeholder="0"
                className="w-full rounded-lg bg-slate-50 dark:bg-[#090d1a] border border-slate-200 dark:border-white/15 px-2.5 py-2 font-mono tabular-nums"
              />
            </label>
            <label className="space-y-1">
              <span className="font-semibold text-slate-700 dark:text-slate-300">Giờ xem</span>
              <input
                type="number"
                min={0}
                step="0.1"
                value={formWatchTime}
                onChange={(e) => setFormWatchTime(e.target.value)}
                placeholder="0"
                className="w-full rounded-lg bg-slate-50 dark:bg-[#090d1a] border border-slate-200 dark:border-white/15 px-2.5 py-2 font-mono tabular-nums"
              />
            </label>
            <label className="space-y-1">
              <span className="font-semibold text-slate-700 dark:text-slate-300">Giữ chân TB (%)</span>
              <input
                type="number"
                min={0}
                max={100}
                step="0.1"
                value={formRetention}
                onChange={(e) => setFormRetention(e.target.value)}
                placeholder="0 - 100"
                className="w-full rounded-lg bg-slate-50 dark:bg-[#090d1a] border border-slate-200 dark:border-white/15 px-2.5 py-2 font-mono tabular-nums"
              />
            </label>
            <label className="space-y-1">
              <span className="font-semibold text-slate-700 dark:text-slate-300">CTR (%)</span>
              <input
                type="number"
                min={0}
                max={100}
                step="0.1"
                value={formCtr}
                onChange={(e) => setFormCtr(e.target.value)}
                placeholder="0 - 100"
                className="w-full rounded-lg bg-slate-50 dark:bg-[#090d1a] border border-slate-200 dark:border-white/15 px-2.5 py-2 font-mono tabular-nums"
              />
            </label>
            <label className="space-y-1">
              <span className="font-semibold text-slate-700 dark:text-slate-300">Doanh thu (USD)</span>
              <input
                type="number"
                min={0}
                step="0.01"
                value={formRevenue}
                onChange={(e) => setFormRevenue(e.target.value)}
                placeholder="0.00"
                className="w-full rounded-lg bg-slate-50 dark:bg-[#090d1a] border border-slate-200 dark:border-white/15 px-2.5 py-2 font-mono tabular-nums"
              />
            </label>
            <label className="space-y-1">
              <span className="font-semibold text-slate-700 dark:text-slate-300">Likes</span>
              <input
                type="number"
                min={0}
                value={formLikes}
                onChange={(e) => setFormLikes(e.target.value)}
                placeholder="0"
                className="w-full rounded-lg bg-slate-50 dark:bg-[#090d1a] border border-slate-200 dark:border-white/15 px-2.5 py-2 font-mono tabular-nums"
              />
            </label>
            <label className="space-y-1">
              <span className="font-semibold text-slate-700 dark:text-slate-300">Bình luận</span>
              <input
                type="number"
                min={0}
                value={formComments}
                onChange={(e) => setFormComments(e.target.value)}
                placeholder="0"
                className="w-full rounded-lg bg-slate-50 dark:bg-[#090d1a] border border-slate-200 dark:border-white/15 px-2.5 py-2 font-mono tabular-nums"
              />
            </label>
            <label className="space-y-1">
              <span className="font-semibold text-slate-700 dark:text-slate-300">Chia sẻ</span>
              <input
                type="number"
                min={0}
                value={formShares}
                onChange={(e) => setFormShares(e.target.value)}
                placeholder="0"
                className="w-full rounded-lg bg-slate-50 dark:bg-[#090d1a] border border-slate-200 dark:border-white/15 px-2.5 py-2 font-mono tabular-nums"
              />
            </label>
            <label className="space-y-1">
              <span className="font-semibold text-slate-700 dark:text-slate-300">Tăng/Giảm Sub</span>
              <input
                type="number"
                value={formSubDelta}
                onChange={(e) => setFormSubDelta(e.target.value)}
                placeholder="0"
                className="w-full rounded-lg bg-slate-50 dark:bg-[#090d1a] border border-slate-200 dark:border-white/15 px-2.5 py-2 font-mono tabular-nums"
              />
            </label>
            <label className="space-y-1">
              <span className="font-semibold text-slate-700 dark:text-slate-300">Tài khoản MXH</span>
              <select
                value={formAccountId}
                onChange={(e) => setFormAccountId(e.target.value)}
                className="w-full rounded-lg bg-slate-50 dark:bg-[#090d1a] border border-slate-200 dark:border-white/15 px-2.5 py-2"
              >
                <option value="">— Không chọn —</option>
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    [{a.platform}] {a.displayName}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="flex flex-col sm:flex-row gap-2 pt-1">
            <input
              type="text"
              value={formNotes}
              onChange={(e) => setFormNotes(e.target.value)}
              placeholder="Ghi chú bối cảnh (VD: đổi thumbnail sau 24h, chạy thử hook mới...)"
              className="flex-1 rounded-lg bg-slate-50 dark:bg-[#090d1a] border border-slate-200 dark:border-white/15 px-3 py-2 text-xs"
            />
            <button
              type="submit"
              disabled={savingSnapshot}
              className="px-4 py-2 rounded-xl bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/40 text-emerald-700 dark:text-emerald-200 text-xs font-bold flex items-center justify-center gap-1.5 transition cursor-pointer disabled:opacity-50 shrink-0"
            >
              {savingSnapshot ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <CheckCircle2 className="w-3.5 h-3.5" />}
              <span>{savingSnapshot ? 'Đang lưu...' : 'Lưu bản ghi thực tế'}</span>
            </button>
          </div>
        </form>
      )}

      {/* 5-Column KPI Summary Strip (Single Elevation, Hairline Dividers) */}
      <div className="glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 divide-y sm:divide-y-0 sm:divide-x divide-slate-200 dark:divide-white/10">
        {loading && !summary ? (
          Array.from({ length: 5 }).map((_, idx) => (
            <div key={idx} className="p-4 space-y-2 animate-pulse">
              <div className="h-3 w-24 bg-slate-200 dark:bg-white/10 rounded" />
              <div className="h-6 w-20 bg-slate-200 dark:bg-white/10 rounded" />
              <div className="h-3 w-28 bg-slate-100 dark:bg-white/5 rounded" />
            </div>
          ))
        ) : (
          <>
            <div className="p-4 space-y-1">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                Tổng lượt xem ({periodDays}d)
              </div>
              <div className="text-2xl font-extrabold text-slate-950 dark:text-white font-mono tabular-nums">
                {formatCompactNumber(summary?.totalViews || 0)}
              </div>
              <DeltaIndicator value={summary?.viewsDeltaPct ?? null} />
            </div>

            <div className="p-4 space-y-1">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                Giữ chân TB &amp; CTR
              </div>
              <div className="text-2xl font-extrabold text-slate-950 dark:text-white font-mono tabular-nums">
                {summary?.avgRetentionPct !== null && summary?.avgRetentionPct !== undefined
                  ? `${summary.avgRetentionPct}%`
                  : '—'}
              </div>
              <div className="text-[11px] text-slate-500 font-mono tabular-nums">
                CTR: {summary?.avgCtrPct !== null && summary?.avgCtrPct !== undefined ? `${summary.avgCtrPct}%` : 'Chưa đo'} ·{' '}
                {(summary?.totalWatchTimeHours || 0).toLocaleString('vi-VN')}h xem
              </div>
            </div>

            <div className="p-4 space-y-1">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                Tỷ lệ tương tác
              </div>
              <div className="text-2xl font-extrabold text-slate-950 dark:text-white font-mono tabular-nums">
                {(summary?.engagementRatePct || 0).toFixed(2)}%
              </div>
              <DeltaIndicator value={summary?.engagementDeltaPct ?? null} />
            </div>

            <div className="p-4 space-y-1">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                Tăng trưởng Sub ròng
              </div>
              <div className="text-2xl font-extrabold text-slate-950 dark:text-white font-mono tabular-nums">
                {(summary?.netSubscribers || 0) >= 0 ? '+' : ''}
                {(summary?.netSubscribers || 0).toLocaleString('vi-VN')}
              </div>
              <div className="text-[11px] text-slate-500 font-mono tabular-nums">
                {(summary?.totalLikes || 0).toLocaleString('vi-VN')} likes ·{' '}
                {(summary?.totalComments || 0).toLocaleString('vi-VN')} cmt
              </div>
            </div>

            <div className="p-4 space-y-1">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                Doanh thu thực tế
              </div>
              <div className="text-2xl font-extrabold text-emerald-700 dark:text-emerald-400 font-mono tabular-nums">
                {formatUsd(summary?.totalRevenueUsd || 0)}
              </div>
              <DeltaIndicator value={summary?.revenueDeltaPct ?? null} />
            </div>
          </>
        )}
      </div>

      {/* Main Analytics Grid: Trend Chart (8) + Platform & Trust Breakdown (4) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <div className="lg:col-span-8 glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-bold text-slate-950 dark:text-white flex items-center gap-2">
              <TrendingUp className="w-4 h-4 text-violet-500" />
              <span>Xu hướng hiệu suất theo thời gian</span>
            </h3>
            <span className="text-[11px] font-mono text-slate-500 tabular-nums">
              {summary?.snapshotCount || 0} bản ghi · {periodDays} ngày
            </span>
          </div>
          <PerformanceTrendChart points={overview?.timeSeries || []} />
        </div>

        <div className="lg:col-span-4 glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 p-4 flex flex-col justify-between gap-4">
          <div className="space-y-3">
            <h3 className="text-sm font-bold text-slate-950 dark:text-white">
              Phân bổ theo nền tảng
            </h3>
            <div className="space-y-3">
              {(['youtube', 'tiktok', 'facebook'] as CiPlatformId[]).map((plat) => {
                const stat = summary?.byPlatform[plat] || {
                  views: 0,
                  engagementRatePct: 0,
                  revenueUsd: 0,
                  count: 0,
                };
                const pctWidth = Math.round((stat.views / maxPlatformViews) * 100);
                return (
                  <div key={plat} className="space-y-1">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-bold text-slate-800 dark:text-slate-100">
                        {PLATFORM_LABELS[plat]}
                        <span className="text-slate-400 font-normal ml-1.5">({stat.count})</span>
                      </span>
                      <span className="font-mono font-semibold text-slate-900 dark:text-white tabular-nums">
                        {formatCompactNumber(stat.views)} views
                      </span>
                    </div>
                    <div className="h-1.5 w-full rounded-full bg-slate-100 dark:bg-white/10 overflow-hidden">
                      <div
                        className={`h-full rounded-full ${
                          plat === 'youtube'
                            ? 'bg-rose-500/75'
                            : plat === 'tiktok'
                            ? 'bg-cyan-500/75'
                            : 'bg-indigo-500/75'
                        }`}
                        style={{ width: `${stat.views > 0 ? Math.max(4, pctWidth) : 0}%` }}
                      />
                    </div>
                    <div className="flex justify-between text-[11px] text-slate-500 font-mono tabular-nums">
                      <span>Tương tác: {stat.engagementRatePct}%</span>
                      <span>Doanh thu: {formatUsd(stat.revenueUsd)}</span>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="pt-3 border-t border-slate-200 dark:border-white/10 space-y-1.5 text-xs">
            <div className="flex items-center gap-1.5 font-bold text-slate-800 dark:text-slate-200">
              <Database className="w-3.5 h-3.5 text-blue-600" />
              <span>Độ minh bạch nguồn dữ liệu</span>
            </div>
            <div className="flex items-center justify-between text-[11px] text-slate-600 dark:text-slate-300 font-mono tabular-nums">
              <span>API chính thức (official_api)</span>
              <span className="font-bold">{summary?.officialApiCount || 0} bản ghi</span>
            </div>
            <div className="flex items-center justify-between text-[11px] text-slate-600 dark:text-slate-300 font-mono tabular-nums">
              <span>Nhập thực tế (user_input)</span>
              <span className="font-bold">{summary?.userInputCount || 0} bản ghi</span>
            </div>
          </div>
        </div>
      </div>

      {/* Deterministic Anomaly Alerts */}
      <div className="glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 p-4 space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-bold text-slate-950 dark:text-white flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-500" />
            <span>Phát hiện bất thường tự động ({overview?.anomalies.length || 0})</span>
          </h3>
          <span className="text-[11px] text-slate-500">
            Tính toán trực tiếp theo ngưỡng CTR, giữ chân và mức trung bình cùng nhóm
          </span>
        </div>

        {!overview || overview.anomalies.length === 0 ? (
          <p className="text-xs text-slate-500 py-2">
            Chưa phát hiện cảnh báo bất thường nào trong chu kỳ hiện tại.
          </p>
        ) : (
          <div className="divide-y divide-slate-100 dark:divide-white/10">
            {overview.anomalies.map((anom) => {
              const badge = severityBadge(anom.severity);
              return (
                <div
                  key={anom.id}
                  className="py-2.5 flex flex-wrap items-start justify-between gap-2 text-xs"
                >
                  <div className="space-y-0.5 min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className={`text-[10px] font-bold px-2 py-0.5 rounded border ${badge.cls}`}>
                        {badge.label}
                      </span>
                      <span className="font-bold text-slate-900 dark:text-white">{anom.title}</span>
                      <span className="text-[10px] font-mono uppercase text-slate-500">
                        {PLATFORM_LABELS[anom.platform]}
                      </span>
                    </div>
                    <p className="text-slate-600 dark:text-slate-300">{anom.detail}</p>
                  </div>
                  {anom.changePct !== null && (
                    <span className="font-mono text-xs font-bold tabular-nums text-slate-700 dark:text-slate-200 shrink-0">
                      {anom.changePct >= 0 ? '+' : ''}
                      {anom.changePct}%
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* High-Density Snapshots Data Table */}
      <div className="glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 overflow-hidden">
        <div className="p-4 border-b border-slate-200 dark:border-white/10 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-bold text-slate-950 dark:text-white">
              Bảng dữ liệu hiệu suất chi tiết ({filteredSnapshots.length})
            </h3>
            <p className="text-[11px] text-slate-500">
              Hiển thị theo mốc ngày mới nhất, phân biệt rõ nguồn API chính thức và số liệu nhập thực tế.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="Tìm tiêu đề, ghi chú..."
              className="rounded-lg bg-slate-50 dark:bg-[#090d1a] border border-slate-200 dark:border-white/15 px-3 py-1.5 text-xs w-48"
            />
            <select
              value={scopeFilter}
              onChange={(e) => setScopeFilter(e.target.value as 'all' | 'channel' | 'video')}
              className="rounded-lg bg-slate-50 dark:bg-[#090d1a] border border-slate-200 dark:border-white/15 px-2.5 py-1.5 text-xs font-semibold"
            >
              <option value="all">Kênh &amp; Video</option>
              <option value="video">Chỉ Video</option>
              <option value="channel">Chỉ Kênh</option>
            </select>
          </div>
        </div>

        {filteredSnapshots.length === 0 ? (
          <div className="p-8 text-center space-y-2">
            <p className="text-xs font-semibold text-slate-700 dark:text-slate-200">
              Chưa có bản ghi hiệu suất nào khớp bộ lọc.
            </p>
            <button
              type="button"
              onClick={() => setShowRecordForm(true)}
              className="px-3.5 py-1.5 rounded-xl bg-cyan-500/18 hover:bg-cyan-500/28 border border-cyan-500/45 text-cyan-800 dark:text-cyan-100 text-xs font-bold transition cursor-pointer"
            >
              Ghi nhận số liệu đầu tiên
            </button>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-slate-50 dark:bg-white/[0.03] border-b border-slate-200 dark:border-white/10 text-[11px] text-slate-500 uppercase">
                  <th className="py-2.5 px-3 font-semibold">Ngày</th>
                  <th className="py-2.5 px-3 font-semibold">Kênh / Video</th>
                  <th className="py-2.5 px-3 font-semibold">Nền tảng</th>
                  <th className="py-2.5 px-3 font-semibold">Nguồn</th>
                  <th className="py-2.5 px-3 font-semibold text-right">Lượt xem</th>
                  <th className="py-2.5 px-3 font-semibold text-right">Giữ chân / CTR</th>
                  <th className="py-2.5 px-3 font-semibold text-right">Tương tác</th>
                  <th className="py-2.5 px-3 font-semibold text-right">Doanh thu</th>
                  <th className="py-2.5 px-3 font-semibold text-right">Thao tác</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-white/10">
                {filteredSnapshots.map((s) => {
                  const engPct =
                    s.views > 0
                      ? (((s.likes + s.comments + s.shares) / s.views) * 100).toFixed(2)
                      : '0.00';
                  return (
                    <tr
                      key={s.id}
                      className="hover:bg-slate-50/80 dark:hover:bg-white/[0.02] transition-colors"
                    >
                      <td className="py-2.5 px-3 font-mono tabular-nums text-slate-600 dark:text-slate-300 whitespace-nowrap">
                        {s.snapshotDate}
                      </td>
                      <td className="py-2.5 px-3 max-w-xs">
                        <div className="font-semibold text-slate-900 dark:text-white truncate">
                          {s.title}
                        </div>
                        <div className="text-[11px] text-slate-500 truncate">
                          {s.scope === 'video' ? 'Video' : 'Kênh'}
                          {s.notes ? ` · ${s.notes}` : ''}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap font-semibold text-slate-700 dark:text-slate-200">
                        {PLATFORM_LABELS[s.platform]}
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        <span
                          className={`text-[10px] font-bold px-2 py-0.5 rounded border ${
                            s.dataSource === 'official_api'
                              ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-500/15 dark:text-emerald-300 dark:border-emerald-500/30'
                              : 'bg-slate-100 text-slate-700 border-slate-200 dark:bg-white/10 dark:text-slate-300 dark:border-white/15'
                          }`}
                        >
                          {s.dataSource === 'official_api' ? 'API chính thức' : 'Nhập thực tế'}
                        </span>
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums font-bold text-slate-900 dark:text-white">
                        {s.views.toLocaleString('vi-VN')}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-600 dark:text-slate-300 whitespace-nowrap">
                        {s.avgRetentionPct !== null ? `${s.avgRetentionPct}%` : '—'} /{' '}
                        {s.ctrPct !== null ? `${s.ctrPct}%` : '—'}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-700 dark:text-slate-200 whitespace-nowrap">
                        {engPct}%
                        <div className="text-[10px] text-slate-400">
                          {s.likes}L · {s.comments}C · {s.shares}S
                        </div>
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums font-semibold text-emerald-700 dark:text-emerald-400 whitespace-nowrap">
                        {formatUsd(s.actualRevenueUsd)}
                      </td>
                      <td className="py-2.5 px-3 text-right whitespace-nowrap">
                        {confirmDeleteId === s.id ? (
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              disabled={deletingId === s.id}
                              onClick={() => handleDeleteSnapshot(s.id)}
                              className="px-2 py-1 rounded bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/40 text-rose-700 dark:text-rose-200 text-[11px] font-bold transition cursor-pointer"
                            >
                              {deletingId === s.id ? '...' : 'Xóa'}
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(null)}
                              className="px-2 py-1 rounded bg-slate-200 dark:bg-white/10 text-slate-700 dark:text-slate-200 text-[11px] font-semibold cursor-pointer"
                            >
                              Hủy
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(s.id)}
                            className="p-1.5 rounded text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-500/10 cursor-pointer"
                            title="Xóa bản ghi"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Performance Analyst AI — Continuous Learning Loop */}
      <div className="glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 p-4 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="text-sm font-bold text-slate-950 dark:text-white flex items-center gap-2">
              <Brain className="w-4 h-4 text-violet-500" />
              <span>Performance Analyst AI · Vòng lặp học hỏi &amp; Tối ưu chiến lược</span>
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Phân tích số liệu thực tế trong chu kỳ, đúc kết bài học vào Trí nhớ Hiệu suất và tạo đề xuất thử nghiệm chờ bạn phê duyệt (không tự ý sửa chiến lược đã khóa).
            </p>
          </div>
        </div>

        <div className="flex flex-col sm:flex-row gap-2">
          <input
            type="text"
            value={aiFocusQuestion}
            onChange={(e) => setAiFocusQuestion(e.target.value)}
            placeholder="Câu hỏi trọng tâm tùy chọn (VD: Vì sao video dài có giữ chân thấp hơn Shorts? Nên đổi hook thế nào?)"
            className="flex-1 rounded-lg bg-slate-50 dark:bg-[#090d1a] border border-slate-200 dark:border-white/15 px-3 py-2 text-xs"
          />
          <button
            type="button"
            onClick={handleRunPerformanceAi}
            disabled={runningAi || !summary || summary.snapshotCount === 0}
            className="px-4 py-2 rounded-xl bg-violet-500/15 hover:bg-violet-500/25 border border-violet-400/35 disabled:opacity-50 text-violet-700 dark:text-violet-200 text-xs font-bold flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 transition cursor-pointer"
          >
            {runningAi ? (
              <>
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                <span>AI đang phân tích dữ liệu thật...</span>
              </>
            ) : (
              <>
                <Sparkles className="w-3.5 h-3.5" />
                <span>Phân tích &amp; Học hỏi AI</span>
              </>
            )}
          </button>
        </div>

        {!overview || overview.reports.length === 0 ? (
          <div className="rounded-lg border border-dashed border-slate-200 dark:border-white/10 p-5 text-center text-xs text-slate-500">
            Chưa có báo cáo học hỏi nào. Sau khi có ít nhất 1 bản ghi hiệu suất thực tế, bấm &ldquo;Phân tích &amp; Học hỏi AI&rdquo; để tạo báo cáo và đề xuất tối ưu.
          </div>
        ) : (
          <div className="space-y-4">
            {overview.reports.map((rep) => (
              <div
                key={rep.id}
                className="rounded-lg border border-slate-200 dark:border-white/10 p-4 space-y-3 bg-slate-50/40 dark:bg-white/[0.02]"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-slate-200/80 dark:border-white/10">
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="font-mono font-bold text-slate-900 dark:text-white">
                      {rep.createdAt.slice(0, 16).replace('T', ' ')}
                    </span>
                    <span className="text-slate-500">
                      · Chu kỳ {rep.periodDays} ngày · {rep.trustMeta.sampleSize} mẫu thực tế
                    </span>
                    <span className="font-mono text-[11px] font-semibold text-blue-700 dark:text-blue-400 tabular-nums">
                      Tin cậy {rep.trustMeta.confidenceScore}%
                    </span>
                    {rep.modelUsed && (
                      <span className="text-[11px] font-mono text-slate-400">{rep.modelUsed}</span>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2 text-[11px]">
                    {rep.memoryRecordedIds.length > 0 && onNavigateScreen && (
                      <button
                        type="button"
                        onClick={() => onNavigateScreen('CI-05')}
                        className="px-2.5 py-1 rounded-md bg-blue-50 dark:bg-blue-500/15 text-blue-700 dark:text-blue-300 font-semibold hover:underline cursor-pointer"
                      >
                        +{rep.memoryRecordedIds.length} Trí nhớ Hiệu suất (CI-05)
                      </button>
                    )}
                    {rep.recommendationIds.length > 0 && onNavigateScreen && (
                      <button
                        type="button"
                        onClick={() => onNavigateScreen('CI-11')}
                        className="px-2.5 py-1 rounded-md bg-violet-50 dark:bg-violet-500/15 text-violet-700 dark:text-violet-300 font-semibold hover:underline cursor-pointer"
                      >
                        +{rep.recommendationIds.length} Đề xuất chờ duyệt (CI-11)
                      </button>
                    )}
                  </div>
                </div>

                <p className="text-xs text-slate-800 dark:text-slate-200 leading-relaxed font-medium">
                  {rep.executiveSummary}
                </p>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
                  <div className="space-y-1.5">
                    <div className="font-bold text-emerald-700 dark:text-emerald-400">
                      Điểm sáng cần nhân bản
                    </div>
                    <ul className="list-disc pl-4 space-y-1 text-slate-600 dark:text-slate-300">
                      {rep.keyWins.map((w, idx) => (
                        <li key={idx}>{w}</li>
                      ))}
                    </ul>
                  </div>

                  <div className="space-y-1.5">
                    <div className="font-bold text-rose-700 dark:text-rose-400">
                      Điểm yếu / Dưới kỳ vọng
                    </div>
                    <ul className="list-disc pl-4 space-y-1 text-slate-600 dark:text-slate-300">
                      {rep.underperformers.map((u, idx) => (
                        <li key={idx}>{u}</li>
                      ))}
                    </ul>
                  </div>

                  <div className="space-y-1.5">
                    <div className="font-bold text-blue-700 dark:text-blue-400">
                      Điều chỉnh tối ưu đề xuất (Chờ duyệt)
                    </div>
                    <ul className="list-disc pl-4 space-y-1 text-slate-600 dark:text-slate-300">
                      {rep.strategyAdjustments.map((s, idx) => (
                        <li key={idx}>{s}</li>
                      ))}
                    </ul>
                  </div>

                  <div className="space-y-1.5">
                    <div className="font-bold text-amber-700 dark:text-amber-400">
                      Giả thuyết thử nghiệm A/B
                    </div>
                    <ul className="list-disc pl-4 space-y-1 text-slate-600 dark:text-slate-300">
                      {rep.experimentHypotheses.map((h, idx) => (
                        <li key={idx}>{h}</li>
                      ))}
                    </ul>
                  </div>
                </div>

                {rep.trustMeta.limitations.length > 0 && (
                  <div className="pt-2 border-t border-slate-200/70 dark:border-white/10 text-[11px] text-slate-500 flex items-start gap-1.5">
                    <ShieldCheck className="w-3.5 h-3.5 shrink-0 mt-0.5 text-slate-400" />
                    <span>
                      <strong>Giới hạn dữ liệu:</strong> {rep.trustMeta.limitations.join(' · ')}
                    </span>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
      </div>
    </div>
  );
};
