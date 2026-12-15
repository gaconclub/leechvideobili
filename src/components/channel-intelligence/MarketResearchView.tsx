import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  BookmarkPlus,
  Brain,
  DollarSign,
  ExternalLink,
  Globe,
  Loader2,
  Search,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import type {
  CiMarketPlatformId,
  CiMarketReport,
  CiProject,
  CiSignalVideo,
} from '../../types/channelIntelligence';
import {
  addCiReferenceVideo,
  ciApiFetch,
  fetchCiMarketReports,
  fetchCiProjects,
  runCiMarketResearch,
} from '../../lib/channelIntelligenceDb';

interface MarketResearchViewProps {
  onDataChanged: () => void;
  onNavigateReferenceLibrary: () => void;
}

function formatCompactNumber(n?: number): string {
  if (!n || !Number.isFinite(n)) return '—';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

function formatDuration(sec?: number): string {
  if (!sec || !Number.isFinite(sec)) return '—';
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

const MARKET_PLATFORMS: { id: CiMarketPlatformId; label: string }[] = [
  { id: 'youtube', label: 'YouTube' },
  { id: 'tiktok', label: 'TikTok' },
  { id: 'facebook', label: 'Facebook' },
  { id: 'bilibili', label: 'BiliBili' },
  { id: 'douyin', label: 'Douyin' },
];

function formatPlatformLabel(platform: string): string {
  const found = MARKET_PLATFORMS.find((p) => p.id === platform);
  return found ? found.label : platform;
}

export const MarketResearchView: React.FC<MarketResearchViewProps> = ({
  onDataChanged,
  onNavigateReferenceLibrary,
}) => {
  const [reports, setReports] = useState<CiMarketReport[]>([]);
  const [projects, setProjects] = useState<CiProject[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  // Form inputs
  const [keyword, setKeyword] = useState('');
  const [niche, setNiche] = useState('');
  const [market, setMarket] = useState('Việt Nam');
  const [language, setLanguage] = useState('Tiếng Việt');
  const [platforms, setPlatforms] = useState<CiMarketPlatformId[]>(['youtube', 'tiktok']);
  const [monthlyTargetViews, setMonthlyTargetViews] = useState(500000);
  const [monthlyBudgetUsd, setMonthlyBudgetUsd] = useState(150);

  // Interactive RPM calculator overrides for selected report
  const [calcViews, setCalcViews] = useState<number>(500000);
  const [calcCostUsd, setCalcCostUsd] = useState<number>(150);
  const [memoryProjectId, setMemoryProjectId] = useState('');
  const [pushingMemory, setPushingMemory] = useState(false);
  const [savingVideoUrl, setSavingVideoUrl] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [repList, projRes] = await Promise.all([
        fetchCiMarketReports(),
        fetchCiProjects({ page: 1 }),
      ]);
      setReports(repList);
      setProjects(projRes.data || []);
      if (!selectedId && repList.length > 0) {
        setSelectedId(repList[0].id);
      }
      if (!memoryProjectId && (projRes.data || []).length > 0) {
        setMemoryProjectId(projRes.data![0].id);
      }
    } catch (err: any) {
      setError(err?.message || 'Không thể tải báo cáo thị trường.');
    } finally {
      setLoading(false);
    }
  }, [selectedId, memoryProjectId]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const selectedReport = useMemo(
    () => reports.find((r) => r.id === selectedId) || reports[0] || null,
    [reports, selectedId]
  );

  useEffect(() => {
    if (selectedReport) {
      setCalcViews(selectedReport.revenueEstimate.eligibleMonetizedViews || 500000);
      setCalcCostUsd(
        (selectedReport.revenueEstimate.productionCostUsd || 0) +
          (selectedReport.revenueEstimate.toolCostUsd || 0) +
          (selectedReport.revenueEstimate.operationCostUsd || 0)
      );
    }
  }, [selectedReport?.id]);

  const togglePlatform = (p: CiMarketPlatformId) => {
    setPlatforms((prev) => {
      if (prev.includes(p)) {
        return prev.length > 1 ? prev.filter((x) => x !== p) : prev;
      }
      return [...prev, p];
    });
  };

  const handleRunResearch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!keyword.trim()) {
      setError('Vui lòng nhập từ khóa hoặc chủ đề thị trường cần nghiên cứu.');
      return;
    }
    setError('');
    setNotice('');
    setRunning(true);
    try {
      const report = await runCiMarketResearch({
        keyword: keyword.trim(),
        niche: niche.trim() || keyword.trim(),
        market,
        language,
        platforms,
        monthlyTargetViews,
        monthlyProductionBudgetUsd: monthlyBudgetUsd,
      });
      setReports((prev) => [report, ...prev]);
      setSelectedId(report.id);
      setNotice(`Đã hoàn tất nghiên cứu "${report.keyword}" (${report.signalVideos.length} video tín hiệu thực tế).`);
      onDataChanged();
    } catch (err: any) {
      setError(err?.message || 'Lỗi khi chạy nghiên cứu thị trường.');
    } finally {
      setRunning(false);
    }
  };

  const handleDeleteReport = async (id: string) => {
    setError('');
    try {
      await ciApiFetch(`/research/market/${encodeURIComponent(id)}`, { method: 'DELETE' });
      setReports((prev) => prev.filter((r) => r.id !== id));
      if (selectedId === id) setSelectedId(null);
      onDataChanged();
    } catch (err: any) {
      setError(err?.message || 'Không thể xóa báo cáo.');
    }
  };

  const handlePushToMemory = async () => {
    if (!selectedReport || !memoryProjectId) return;
    setPushingMemory(true);
    setError('');
    setNotice('');
    try {
      await ciApiFetch(`/research/market/${encodeURIComponent(selectedReport.id)}/push-memory`, {
        method: 'POST',
        body: JSON.stringify({ projectId: memoryProjectId }),
      });
      setNotice('Đã ghi tóm tắt nghiên cứu thị trường vào Trí nhớ tham khảo (reference_memory) của dự án.');
    } catch (err: any) {
      setError(err?.message || 'Không thể ghi vào trí nhớ dự án.');
    } finally {
      setPushingMemory(false);
    }
  };

  const handleSaveSignalVideo = async (video: CiSignalVideo) => {
    setSavingVideoUrl(video.url);
    setError('');
    setNotice('');
    try {
      await addCiReferenceVideo({
        videoUrl: video.url,
        title: video.title,
        channelName: video.author,
        views: video.views,
        durationSec: video.durationSec,
        thumbnailUrl: video.thumbnailUrl,
        publishedAt: video.publishedAt,
        tags: [selectedReport?.keyword || 'market-signal', video.platform],
        notes: `Video tín hiệu thu thập từ CI-02 (${selectedReport?.keyword || ''}).`,
      });
      setNotice(`Đã lưu "${video.title.slice(0, 60)}" vào Thư viện tham khảo (CI-06).`);
    } catch (err: any) {
      setError(err?.message || 'Không thể lưu video tham khảo.');
    } finally {
      setSavingVideoUrl(null);
    }
  };

  const liveCalc = useMemo(() => {
    if (!selectedReport) return null;
    const rev = selectedReport.revenueEstimate;
    const views = Math.max(0, Number(calcViews) || 0);
    const cost = Math.max(0, Number(calcCostUsd) || 0);
    const low = Math.round((views / 1000) * rev.rpmLowUsd * 100) / 100;
    const base = Math.round((views / 1000) * rev.rpmBaseUsd * 100) / 100;
    const high = Math.round((views / 1000) * rev.rpmHighUsd * 100) / 100;
    const netBase = Math.round((base - cost) * 100) / 100;
    return { low, base, high, netBase };
  }, [selectedReport, calcViews, calcCostUsd]);

  return (
    <div className="space-y-4">
      {/* Research Input Bar */}
      <form
        onSubmit={handleRunResearch}
        className="glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 p-4 sm:p-5 space-y-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-bold text-slate-900 dark:text-white">
              Nghiên cứu thị trường & Mô hình doanh thu
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Thu thập tín hiệu video thực tế đa nền tảng kết hợp Market Research AI ước tính RPM 3 kịch bản.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100/90 dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/20 rounded-xl">
            {MARKET_PLATFORMS.map((p) => {
              const active = platforms.includes(p.id);
              return (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => togglePlatform(p.id)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap cursor-pointer border ${
                    active
                      ? 'bg-cyan-500/15 border-cyan-500/45 text-cyan-700 dark:text-cyan-200'
                      : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  {p.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-6 gap-3">
          <div className="lg:col-span-2">
            <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1">
              Từ khóa / Thị trường chính
            </label>
            <input
              type="text"
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder="Ví dụ: AI automation tools, kể chuyện lịch sử..."
              className="w-full px-3 py-2 rounded-lg text-sm bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1">
              Ngách cụ thể (tùy chọn)
            </label>
            <input
              type="text"
              value={niche}
              onChange={(e) => setNiche(e.target.value)}
              placeholder="Faceless Shorts, Review..."
              className="w-full px-3 py-2 rounded-lg text-sm bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1">
              Thị trường & Ngôn ngữ
            </label>
            <select
              value={`${market}|${language}`}
              onChange={(e) => {
                const [m, l] = e.target.value.split('|');
                setMarket(m);
                setLanguage(l);
              }}
              className="w-full px-3 py-2 rounded-lg text-sm bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
            >
              <option value="Việt Nam|Tiếng Việt">Việt Nam · Tiếng Việt</option>
              <option value="Trung Quốc|Tiếng Trung">Trung Quốc · Tiếng Trung</option>
              <option value="Hoa Kỳ (US)|Tiếng Anh">Hoa Kỳ (US) · Tiếng Anh</option>
              <option value="Toàn cầu|Tiếng Anh">Toàn cầu · Tiếng Anh</option>
              <option value="Indonesia|Tiếng Indo">Indonesia · Tiếng Indo</option>
              <option value="Nhật Bản|Tiếng Nhật">Nhật Bản · Tiếng Nhật</option>
              <option value="Pháp / Châu Âu|Tiếng Pháp">Pháp / Châu Âu · Tiếng Pháp</option>
            </select>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1">
              Mục tiêu View/tháng
            </label>
            <input
              type="number"
              min={10000}
              step={50000}
              value={monthlyTargetViews}
              onChange={(e) => setMonthlyTargetViews(Number(e.target.value) || 0)}
              className="w-full px-3 py-2 rounded-lg text-sm font-mono tabular-nums bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
            />
          </div>

          <div className="flex items-end">
            <button
              type="submit"
              disabled={running}
              className="w-full py-2 px-4 rounded-xl bg-cyan-500/18 hover:bg-cyan-500/28 border border-cyan-500/45 disabled:opacity-60 text-cyan-800 dark:text-cyan-100 text-sm font-semibold transition-colors flex items-center justify-center gap-2 whitespace-nowrap cursor-pointer"
            >
              {running ? <Loader2 className="w-4 h-4 animate-spin" /> : <Search className="w-4 h-4" />}
              <span>{running ? 'Đang phân tích...' : 'Phân tích thị trường'}</span>
            </button>
          </div>
        </div>

        {error && (
          <div className="text-xs text-rose-700 dark:text-rose-300 bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800/60 rounded-lg px-3 py-2">
            {error}
          </div>
        )}
        {notice && (
          <div className="text-xs text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800/60 rounded-lg px-3 py-2 flex items-center justify-between gap-2">
            <span>{notice}</span>
            <button
              type="button"
              onClick={onNavigateReferenceLibrary}
              className="underline font-semibold whitespace-nowrap cursor-pointer"
            >
              Mở CI-06
            </button>
          </div>
        )}
      </form>

      {/* Main Split Workspace */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
        {/* Saved Reports List */}
        <div className="lg:col-span-4 glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
            <h3 className="text-sm font-bold text-slate-900 dark:text-white">
              Báo cáo đã lưu ({reports.length})
            </h3>
          </div>

          {loading ? (
            <div className="p-6 text-center text-xs text-slate-500">Đang tải danh sách báo cáo...</div>
          ) : reports.length === 0 ? (
            <div className="p-6 text-center space-y-2">
              <Globe className="w-7 h-7 mx-auto text-slate-400" />
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Chưa có báo cáo thị trường nào. Nhập từ khóa phía trên để thu thập tín hiệu thực tế và chạy Market Research AI.
              </p>
            </div>
          ) : (
            <div className="divide-y divide-slate-100 dark:divide-slate-800 max-h-[680px] overflow-y-auto">
              {reports.map((rep) => {
                const active = selectedReport?.id === rep.id;
                return (
                  <div
                    key={rep.id}
                    onClick={() => setSelectedId(rep.id)}
                    className={`p-3.5 cursor-pointer transition-colors ${
                      active
                        ? 'bg-violet-50/70 dark:bg-violet-500/10'
                        : 'hover:bg-slate-50 dark:hover:bg-slate-800/50'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="text-sm font-semibold text-slate-900 dark:text-white truncate">
                          {rep.keyword}
                        </div>
                        <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 flex flex-wrap items-center gap-1.5">
                          <span>{rep.market}</span>
                          <span>·</span>
                          <span>{rep.platforms.map(formatPlatformLabel).join(' / ')}</span>
                          <span>·</span>
                          <span className="font-mono tabular-nums">
                            Base ${rep.revenueEstimate.revenueBaseUsd.toLocaleString()}
                          </span>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleDeleteReport(rep.id);
                        }}
                        title="Xóa báo cáo"
                        className="p-1.5 rounded-md text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/40 cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Report Detail Panel */}
        <div className="lg:col-span-8 space-y-4">
          {!selectedReport ? (
            <div className="glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 p-10 text-center text-sm text-slate-500 dark:text-slate-400">
              Chọn một báo cáo bên trái hoặc khởi chạy phân tích thị trường mới.
            </div>
          ) : (
            <div className="glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 p-5 space-y-6">
              {/* Header + Provenance */}
              <div className="flex flex-wrap items-start justify-between gap-4 pb-4 border-b border-slate-200 dark:border-slate-800">
                <div className="space-y-1">
                  <h3 className="text-lg font-bold text-slate-900 dark:text-white">
                    {selectedReport.keyword}
                  </h3>
                  <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                    <span>{selectedReport.market}</span>
                    <span>·</span>
                    <span>{selectedReport.language}</span>
                    <span>·</span>
                    <span className="font-mono tabular-nums">
                      {selectedReport.signalVideos.length} video tín hiệu thực tế
                    </span>
                    <span>·</span>
                    <span className="font-mono tabular-nums">
                      Độ tin cậy {selectedReport.trustMeta.confidenceScore}%
                    </span>
                    <span>·</span>
                    <span>
                      {selectedReport.trustMeta.dataSource === 'public_metadata'
                        ? 'Tín hiệu công khai + Ước tính AI'
                        : 'Ước tính thị trường'}
                    </span>
                  </div>
                </div>

                {/* Push to Project Reference Memory */}
                {projects.length > 0 && (
                  <div className="flex items-center gap-2">
                    <select
                      value={memoryProjectId}
                      onChange={(e) => setMemoryProjectId(e.target.value)}
                      className="px-2.5 py-1.5 rounded-lg text-xs bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200 max-w-[180px]"
                    >
                      {projects.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      onClick={handlePushToMemory}
                      disabled={pushingMemory}
                      className="px-3 py-1.5 rounded-xl bg-violet-500/15 hover:bg-violet-500/25 border border-violet-400/35 text-violet-700 dark:text-violet-200 text-xs font-semibold transition flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
                    >
                      <Brain className="w-3.5 h-3.5" />
                      <span>{pushingMemory ? 'Đang ghi...' : 'Lưu vào Trí nhớ AI'}</span>
                    </button>
                  </div>
                )}
              </div>

              {/* Disclaimer */}
              <div className="text-xs text-slate-600 dark:text-slate-300 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700/70 rounded-lg px-3.5 py-2.5">
                {selectedReport.trustMeta.limitations?.join(' · ') ||
                  `Mẫu ${selectedReport.trustMeta.sampleSize} video tín hiệu · ${selectedReport.trustMeta.analysisPeriod}.`}
              </div>

              {/* Executive Summary & Demand */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                <div className="space-y-2">
                  <h4 className="text-xs font-bold text-slate-900 dark:text-white">
                    Tổng quan thị trường
                  </h4>
                  <p className="text-sm text-slate-700 dark:text-slate-300 leading-relaxed">
                    {selectedReport.executiveSummary}
                  </p>
                </div>
                <div className="space-y-2">
                  <h4 className="text-xs font-bold text-slate-900 dark:text-white">
                    Nhu cầu & Chân dung khán giả
                  </h4>
                  <p className="text-sm text-slate-700 dark:text-slate-300 leading-relaxed">
                    {selectedReport.demandAnalysis}
                  </p>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Khán giả chính: {selectedReport.audienceProfile}
                  </p>
                </div>
              </div>

              {/* Interactive 3-Scenario RPM Revenue Calculator */}
              <div className="pt-5 border-t border-slate-200 dark:border-slate-800 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h4 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-1.5">
                      <DollarSign className="w-4 h-4 text-violet-500" />
                      <span>Mô phỏng doanh thu 3 kịch bản (Ước tính RPM)</span>
                    </h4>
                    <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                      Công thức: Lượt xem đủ điều kiện / 1.000 × RPM ({selectedReport.revenueEstimate.videoFormat} · {selectedReport.revenueEstimate.monetizationProgram})
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-3 text-xs">
                    <label className="flex items-center gap-1.5 text-slate-600 dark:text-slate-300">
                      <span>Views/tháng:</span>
                      <input
                        type="number"
                        min={10000}
                        step={50000}
                        value={calcViews}
                        onChange={(e) => setCalcViews(Number(e.target.value) || 0)}
                        className="w-28 px-2 py-1 rounded-md font-mono tabular-nums bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
                      />
                    </label>
                    <label className="flex items-center gap-1.5 text-slate-600 dark:text-slate-300">
                      <span>Chi phí ($):</span>
                      <input
                        type="number"
                        min={0}
                        step={25}
                        value={calcCostUsd}
                        onChange={(e) => setCalcCostUsd(Number(e.target.value) || 0)}
                        className="w-20 px-2 py-1 rounded-md font-mono tabular-nums bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
                      />
                    </label>
                  </div>
                </div>

                {liveCalc && (
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                    <div className="p-3.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
                      <div className="text-xs text-slate-500 dark:text-slate-400">Kịch bản Thấp</div>
                      <div className="text-lg font-bold font-mono tabular-nums text-slate-900 dark:text-white mt-1">
                        ${liveCalc.low.toLocaleString()}
                      </div>
                      <div className="text-[11px] font-mono tabular-nums text-slate-500 mt-0.5">
                        RPM ${selectedReport.revenueEstimate.rpmLowUsd}
                      </div>
                    </div>

                    <div className="p-3.5 rounded-lg bg-violet-50/70 dark:bg-violet-500/10 border border-violet-200 dark:border-violet-500/30">
                      <div className="text-xs text-violet-800 dark:text-violet-300 font-medium">
                        Kịch bản Cơ sở (Base)
                      </div>
                      <div className="text-lg font-bold font-mono tabular-nums text-slate-900 dark:text-white mt-1">
                        ${liveCalc.base.toLocaleString()}
                      </div>
                      <div className="text-[11px] font-mono tabular-nums text-violet-700 dark:text-violet-300 mt-0.5">
                        RPM ${selectedReport.revenueEstimate.rpmBaseUsd}
                      </div>
                    </div>

                    <div className="p-3.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
                      <div className="text-xs text-slate-500 dark:text-slate-400">Kịch bản Cao</div>
                      <div className="text-lg font-bold font-mono tabular-nums text-slate-900 dark:text-white mt-1">
                        ${liveCalc.high.toLocaleString()}
                      </div>
                      <div className="text-[11px] font-mono tabular-nums text-slate-500 mt-0.5">
                        RPM ${selectedReport.revenueEstimate.rpmHighUsd}
                      </div>
                    </div>

                    <div className="p-3.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
                      <div className="text-xs text-slate-500 dark:text-slate-400">Lợi nhuận ròng Base</div>
                      <div
                        className={`text-lg font-bold font-mono tabular-nums mt-1 ${
                          liveCalc.netBase >= 0
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : 'text-rose-600 dark:text-rose-400'
                        }`}
                      >
                        ${liveCalc.netBase.toLocaleString()}
                      </div>
                      <div className="text-[11px] font-mono tabular-nums text-slate-500 mt-0.5">
                        Sau trừ ${calcCostUsd} chi phí
                      </div>
                    </div>
                  </div>
                )}
              </div>

              {/* Gaps, Monetization, Risks */}
              <div className="grid grid-cols-1 md:grid-cols-3 gap-5 pt-5 border-t border-slate-200 dark:border-slate-800">
                <div className="space-y-2">
                  <h4 className="text-xs font-bold text-slate-900 dark:text-white">
                    Khoảng trống nội dung
                  </h4>
                  <ul className="space-y-1.5 text-xs text-slate-700 dark:text-slate-300 list-disc pl-4">
                    {selectedReport.contentGaps.map((g, i) => (
                      <li key={i}>{g}</li>
                    ))}
                  </ul>
                </div>

                <div className="space-y-2">
                  <h4 className="text-xs font-bold text-slate-900 dark:text-white">
                    Mô hình kiếm tiền & Định dạng
                  </h4>
                  <ul className="space-y-1.5 text-xs text-slate-700 dark:text-slate-300 list-disc pl-4">
                    {selectedReport.monetizationModels.map((m, i) => (
                      <li key={i}>{m}</li>
                    ))}
                    {selectedReport.recommendedFormats.map((f, i) => (
                      <li key={`f-${i}`} className="text-blue-700 dark:text-blue-300">
                        Định dạng: {f}
                      </li>
                    ))}
                  </ul>
                </div>

                <div className="space-y-2">
                  <h4 className="text-xs font-bold text-slate-900 dark:text-white flex items-center gap-1">
                    <ShieldAlert className="w-3.5 h-3.5 text-amber-500" />
                    <span>Rào cản & Rủi ro chính sách</span>
                  </h4>
                  <ul className="space-y-1.5 text-xs text-slate-700 dark:text-slate-300 list-disc pl-4">
                    {selectedReport.policyRisks.map((r, i) => (
                      <li key={i}>{r}</li>
                    ))}
                    {selectedReport.entryBarriers.map((b, i) => (
                      <li key={`b-${i}`}>{b}</li>
                    ))}
                  </ul>
                </div>
              </div>

              {/* Real Sampled Signal Videos */}
              <div className="pt-5 border-t border-slate-200 dark:border-slate-800 space-y-3">
                <div className="flex items-center justify-between">
                  <h4 className="text-sm font-bold text-slate-900 dark:text-white">
                    Video tín hiệu thực tế ({selectedReport.signalVideos.length})
                  </h4>
                  <span className="text-xs text-slate-500 dark:text-slate-400">
                    Lưu video mẫu trực tiếp sang Thư viện tham khảo CI-06
                  </span>
                </div>

                {selectedReport.signalVideos.length === 0 ? (
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Không có video mẫu trực tiếp cho lần truy vấn này (báo cáo dựa trên phân tích thị trường AI).
                  </p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse">
                      <thead>
                        <tr className="border-b border-slate-200 dark:border-slate-800 text-xs text-slate-500 dark:text-slate-400">
                          <th className="py-2 pr-3 font-medium">Tiêu đề & Kênh</th>
                          <th className="py-2 px-2 font-medium">Nền tảng</th>
                          <th className="py-2 px-2 font-medium text-right">Lượt xem</th>
                          <th className="py-2 px-2 font-medium text-right">Thời lượng</th>
                          <th className="py-2 pl-2 font-medium text-right">Thao tác</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80 text-xs">
                        {selectedReport.signalVideos.map((v) => (
                          <tr
                            key={v.id}
                            className="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors"
                          >
                            <td className="py-2.5 pr-3 max-w-[340px]">
                              <div className="font-medium text-slate-900 dark:text-white line-clamp-1">
                                {v.title}
                              </div>
                              <div className="text-slate-500 dark:text-slate-400 mt-0.5 truncate">
                                {v.author}
                              </div>
                            </td>
                            <td className="py-2.5 px-2 text-slate-600 dark:text-slate-300 whitespace-nowrap">
                              {formatPlatformLabel(v.platform)}
                            </td>
                            <td className="py-2.5 px-2 text-right font-mono tabular-nums text-slate-800 dark:text-slate-200">
                              {formatCompactNumber(v.views)}
                            </td>
                            <td className="py-2.5 px-2 text-right font-mono tabular-nums text-slate-600 dark:text-slate-300">
                              {formatDuration(v.durationSec)}
                            </td>
                            <td className="py-2.5 pl-2 text-right whitespace-nowrap">
                              <div className="inline-flex items-center gap-1.5">
                                <button
                                  type="button"
                                  disabled={savingVideoUrl === v.url}
                                  onClick={() => void handleSaveSignalVideo(v)}
                                  className="px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-[#0c1021]/90 border border-slate-200 dark:border-slate-400/20 hover:bg-cyan-500/15 hover:border-cyan-500/40 hover:text-cyan-700 dark:hover:text-cyan-200 text-slate-700 dark:text-slate-200 font-medium inline-flex items-center gap-1 transition-colors cursor-pointer"
                                >
                                  <BookmarkPlus className="w-3.5 h-3.5" />
                                  <span>{savingVideoUrl === v.url ? 'Đang lưu...' : 'Lưu mẫu'}</span>
                                </button>
                                <a
                                  href={v.url}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="p-1 rounded-md text-slate-400 hover:text-blue-600 dark:hover:text-blue-400"
                                  title="Mở liên kết gốc"
                                >
                                  <ExternalLink className="w-3.5 h-3.5" />
                                </a>
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
