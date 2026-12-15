import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Bookmark,
  BookmarkCheck,
  BookmarkPlus,
  Brain,
  Clapperboard,
  ExternalLink,
  GitCompare,
  Loader2,
  SearchCheck,
  Trash2,
} from 'lucide-react';
import type {
  CiChannelComparisonResult,
  CiProject,
  CiReferenceChannel,
  CiSignalVideo,
} from '../../types/channelIntelligence';
import {
  addCiReferenceVideo,
  analyzeCiChannel,
  ciApiFetch,
  compareCiChannels,
  fetchCiProjects,
  fetchCiReferenceChannels,
} from '../../lib/channelIntelligenceDb';

interface ChannelAnalyzerViewProps {
  initialChannelId?: string | null;
  onClearInitialChannel?: () => void;
  onOpenStudioWithIdea: (ideaPrompt: string, projectName: string) => void;
  onDataChanged: () => void;
}

type AnalyzerTabId =
  | 'overview'
  | 'positioning'
  | 'videos'
  | 'cadence'
  | 'hooks'
  | 'swot'
  | 'revenue'
  | 'compare';

const ANALYZER_TABS: { id: AnalyzerTabId; label: string }[] = [
  { id: 'overview', label: '1. Tổng quan & Điểm' },
  { id: 'positioning', label: '2. Chủ đề & Định vị' },
  { id: 'videos', label: '3. Video & Hiệu suất' },
  { id: 'cadence', label: '4. Tần suất & Định dạng' },
  { id: 'hooks', label: '5. Hook & Cấu trúc' },
  { id: 'swot', label: '6. Mạnh / Yếu / Cơ hội' },
  { id: 'revenue', label: '7. Ước tính doanh thu' },
  { id: 'compare', label: '8. So sánh (2–10 kênh)' },
];

function formatNum(n?: number | null): string {
  if (n === null || n === undefined || !Number.isFinite(n) || n <= 0) return '—';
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

export const ChannelAnalyzerView: React.FC<ChannelAnalyzerViewProps> = ({
  initialChannelId,
  onClearInitialChannel,
  onOpenStudioWithIdea,
  onDataChanged,
}) => {
  const [channels, setChannels] = useState<CiReferenceChannel[]>([]);
  const [projects, setProjects] = useState<CiProject[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<AnalyzerTabId>('overview');
  const [compareIds, setCompareIds] = useState<string[]>([]);
  const [comparison, setComparison] = useState<CiChannelComparisonResult | null>(null);

  const [loading, setLoading] = useState(true);
  const [analyzing, setAnalyzing] = useState(false);
  const [comparing, setComparing] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  // Form inputs
  const [channelUrl, setChannelUrl] = useState('');
  const [market, setMarket] = useState('Việt Nam / Quốc tế');
  const [userContextNotes, setUserContextNotes] = useState('');
  const [memoryProjectId, setMemoryProjectId] = useState('');
  const [pushingMemory, setPushingMemory] = useState(false);
  const [savingVideoId, setSavingVideoId] = useState<string | null>(null);

  // Revenue tab local simulator
  const [simViews, setSimViews] = useState<number>(100000);
  const [simRpmBase, setSimRpmBase] = useState<number>(1.0);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [chList, projRes] = await Promise.all([
        fetchCiReferenceChannels(),
        fetchCiProjects({ page: 1 }),
      ]);
      setChannels(chList);
      setProjects(projRes.data || []);
      if (initialChannelId && chList.some((c) => c.id === initialChannelId)) {
        setSelectedId(initialChannelId);
        onClearInitialChannel?.();
      } else if (!selectedId && chList.length > 0) {
        setSelectedId(chList[0].id);
      }
      if (!memoryProjectId && (projRes.data || []).length > 0) {
        setMemoryProjectId(projRes.data![0].id);
      }
    } catch (err: any) {
      setError(err?.message || 'Không thể tải danh sách kênh đã phân tích.');
    } finally {
      setLoading(false);
    }
  }, [initialChannelId, onClearInitialChannel, selectedId, memoryProjectId]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const selectedChannel = useMemo(
    () => channels.find((c) => c.id === selectedId) || channels[0] || null,
    [channels, selectedId]
  );

  useEffect(() => {
    if (selectedChannel) {
      setSimViews(selectedChannel.revenueEstimate.eligibleMonetizedViews || 100000);
      setSimRpmBase(selectedChannel.revenueEstimate.rpmBaseUsd || 1.0);
    }
  }, [selectedChannel?.id]);

  const handleAnalyze = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!channelUrl.trim()) {
      setError('Vui lòng dán liên kết kênh YouTube, TikTok, Facebook hoặc Bilibili.');
      return;
    }
    setError('');
    setNotice('');
    setAnalyzing(true);
    try {
      const ch = await analyzeCiChannel({
        channelUrl: channelUrl.trim(),
        market,
        userContextNotes: userContextNotes.trim() || undefined,
        saveToLibrary: true,
      });
      setChannels((prev) => [ch, ...prev]);
      setSelectedId(ch.id);
      setActiveTab('overview');
      setChannelUrl('');
      setUserContextNotes('');
      setNotice(
        `Đã phân tích "${ch.channelName}" (${ch.observedMetrics.sampledVideoCount} video mẫu · Tổng điểm ${ch.scoreBreakdown.overallScore}/100).`
      );
      onDataChanged();
    } catch (err: any) {
      setError(err?.message || 'Lỗi khi phân tích kênh.');
    } finally {
      setAnalyzing(false);
    }
  };

  const toggleCompareId = (id: string) => {
    setCompareIds((prev) => {
      if (prev.includes(id)) return prev.filter((x) => x !== id);
      if (prev.length >= 10) return prev;
      return [...prev, id];
    });
  };

  const handleRunCompare = async () => {
    if (compareIds.length < 2) {
      setError('Hãy tick chọn ít nhất 2 kênh (tối đa 10 kênh) ở cột bên trái để so sánh.');
      return;
    }
    setError('');
    setComparing(true);
    try {
      const res = await compareCiChannels(compareIds);
      setComparison(res);
      setActiveTab('compare');
    } catch (err: any) {
      setError(err?.message || 'Không thể chạy so sánh đa kênh.');
    } finally {
      setComparing(false);
    }
  };

  const handleToggleLibrary = async (ch: CiReferenceChannel) => {
    try {
      const res = await ciApiFetch<CiReferenceChannel>(`/channels/${encodeURIComponent(ch.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ savedToLibrary: !ch.savedToLibrary }),
      });
      if (res.data) {
        setChannels((prev) => prev.map((c) => (c.id === ch.id ? res.data! : c)));
      }
    } catch (err: any) {
      setError(err?.message || 'Không thể cập nhật trạng thái thư viện.');
    }
  };

  const handleDeleteChannel = async (id: string) => {
    try {
      await ciApiFetch(`/channels/${encodeURIComponent(id)}`, { method: 'DELETE' });
      setChannels((prev) => prev.filter((c) => c.id !== id));
      setCompareIds((prev) => prev.filter((x) => x !== id));
      if (selectedId === id) setSelectedId(null);
      onDataChanged();
    } catch (err: any) {
      setError(err?.message || 'Không thể xóa kênh.');
    }
  };

  const handlePushMemory = async () => {
    if (!selectedChannel || !memoryProjectId) return;
    setPushingMemory(true);
    setError('');
    setNotice('');
    try {
      await ciApiFetch(`/channels/${encodeURIComponent(selectedChannel.id)}/push-memory`, {
        method: 'POST',
        body: JSON.stringify({ projectId: memoryProjectId }),
      });
      setNotice('Đã ghi phân tích kênh vào Trí nhớ tham khảo (reference_memory) của dự án.');
    } catch (err: any) {
      setError(err?.message || 'Không thể ghi vào trí nhớ dự án.');
    } finally {
      setPushingMemory(false);
    }
  };

  const handleSaveSampleVideo = async (video: CiSignalVideo) => {
    if (!selectedChannel) return;
    setSavingVideoId(video.id);
    setError('');
    setNotice('');
    try {
      await addCiReferenceVideo({
        videoUrl: video.url,
        title: video.title,
        channelName: selectedChannel.channelName,
        channelId: selectedChannel.id,
        views: video.views,
        durationSec: video.durationSec,
        thumbnailUrl: video.thumbnailUrl,
        publishedAt: video.publishedAt,
        tags: [selectedChannel.platform, selectedChannel.channelName],
        notes: `Video mẫu từ phân tích kênh ${selectedChannel.channelName}.`,
      });
      setNotice(`Đã lưu "${video.title.slice(0, 60)}" vào Thư viện tham khảo (CI-06).`);
    } catch (err: any) {
      setError(err?.message || 'Không thể lưu video mẫu.');
    } finally {
      setSavingVideoId(null);
    }
  };

  const comparedChannels = useMemo(
    () => channels.filter((c) => compareIds.includes(c.id)),
    [channels, compareIds]
  );

  return (
    <div className="space-y-4">
      {/* Channel URL Analyzer Bar */}
      <form
        onSubmit={handleAnalyze}
        className="rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-4 sm:p-5 space-y-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-bold text-slate-900 dark:text-white">
              Phân tích kênh chuyên sâu (8 Tab) & So sánh đối thủ
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Trích xuất dữ liệu video công khai, tính chỉ số quan sát thực và chấm điểm 6 trọng số (Mục 5.3A) bằng Channel Analyst AI.
            </p>
          </div>

          <button
            type="button"
            disabled={compareIds.length < 2 || comparing}
            onClick={() => void handleRunCompare()}
            className="px-3.5 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 disabled:opacity-45 text-white text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
          >
            {comparing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <GitCompare className="w-3.5 h-3.5" />}
            <span>So sánh {compareIds.length} kênh đã chọn</span>
          </button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-12 gap-3">
          <div className="md:col-span-5">
            <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1">
              Liên kết kênh công khai (YouTube / TikTok / Facebook / Bilibili)
            </label>
            <input
              type="text"
              value={channelUrl}
              onChange={(e) => setChannelUrl(e.target.value)}
              placeholder="https://www.youtube.com/@handle hoặc link kênh..."
              className="w-full px-3 py-2 rounded-lg text-sm bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-orange-500/40"
            />
          </div>

          <div className="md:col-span-2">
            <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1">
              Thị trường
            </label>
            <select
              value={market}
              onChange={(e) => setMarket(e.target.value)}
              className="w-full px-3 py-2 rounded-lg text-sm bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
            >
              <option value="Việt Nam">Việt Nam</option>
              <option value="Hoa Kỳ (US)">Hoa Kỳ (US)</option>
              <option value="Việt Nam / Quốc tế">Việt Nam / Quốc tế</option>
              <option value="Toàn cầu (EN)">Toàn cầu (EN)</option>
            </select>
          </div>

          <div className="md:col-span-3">
            <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1">
              Ghi chú bối cảnh (tùy chọn)
            </label>
            <input
              type="text"
              value={userContextNotes}
              onChange={(e) => setUserContextNotes(e.target.value)}
              placeholder="Mô tả thêm nếu kênh bị giới hạn quét..."
              className="w-full px-3 py-2 rounded-lg text-sm bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
            />
          </div>

          <div className="md:col-span-2 flex items-end">
            <button
              type="submit"
              disabled={analyzing}
              className="w-full py-2 px-4 rounded-lg bg-orange-500 hover:bg-orange-600 disabled:opacity-60 text-white text-sm font-semibold flex items-center justify-center gap-1.5 whitespace-nowrap cursor-pointer"
            >
              {analyzing ? <Loader2 className="w-4 h-4 animate-spin" /> : <SearchCheck className="w-4 h-4" />}
              <span>{analyzing ? 'Đang quét...' : 'Phân tích'}</span>
            </button>
          </div>
        </div>

        {error && (
          <div className="text-xs text-rose-700 dark:text-rose-300 bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800/60 rounded-lg px-3 py-2">
            {error}
          </div>
        )}
        {notice && (
          <div className="text-xs text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800/60 rounded-lg px-3 py-2">
            {notice}
          </div>
        )}
      </form>

      {/* Main Layout */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
        {/* Left List of Analyzed Channels */}
        <div className="lg:col-span-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
            <h3 className="text-sm font-bold text-slate-900 dark:text-white">
              Kênh đã phân tích ({channels.length})
            </h3>
            <span className="text-[11px] text-slate-500">Tick để so sánh</span>
          </div>

          {loading ? (
            <div className="p-6 text-center text-xs text-slate-500">Đang tải danh sách kênh...</div>
          ) : channels.length === 0 ? (
            <div className="p-6 text-center space-y-2 text-xs text-slate-500 dark:text-slate-400">
              <SearchCheck className="w-7 h-7 mx-auto text-slate-400" />
              <p>Dán link kênh YouTube, TikTok, Facebook hoặc Bilibili ở trên để bắt đầu phân tích.</p>
            </div>
          ) : (
            <div className="divide-y divide-slate-100 dark:divide-slate-800 max-h-[700px] overflow-y-auto">
              {channels.map((ch) => {
                const active = selectedChannel?.id === ch.id;
                const checked = compareIds.includes(ch.id);
                return (
                  <div
                    key={ch.id}
                    onClick={() => setSelectedId(ch.id)}
                    className={`p-3 cursor-pointer transition-colors flex items-start gap-2.5 ${
                      active
                        ? 'bg-orange-50/70 dark:bg-orange-500/10'
                        : 'hover:bg-slate-50 dark:hover:bg-slate-800/50'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onClick={(e) => e.stopPropagation()}
                      onChange={() => toggleCompareId(ch.id)}
                      aria-label={`Chọn so sánh ${ch.channelName}`}
                      className="mt-1 rounded border-slate-300 text-orange-500 focus:ring-orange-500 cursor-pointer"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="text-sm font-semibold text-slate-900 dark:text-white truncate">
                        {ch.channelName}
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 flex flex-wrap items-center gap-1.5">
                        <span className="uppercase">{ch.platform}</span>
                        <span>·</span>
                        <span className="font-mono tabular-nums font-semibold text-orange-600 dark:text-orange-400">
                          {ch.scoreBreakdown.overallScore}/100
                        </span>
                        <span>·</span>
                        <span className="font-mono tabular-nums">
                          {ch.observedMetrics.sampledVideoCount} vid
                        </span>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleDeleteChannel(ch.id);
                      }}
                      title="Xóa kênh"
                      className="p-1 text-slate-400 hover:text-rose-600 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Right 8-Tab Analysis Viewport */}
        <div className="lg:col-span-9 space-y-4">
          {!selectedChannel && activeTab !== 'compare' ? (
            <div className="rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-10 text-center text-sm text-slate-500">
              Chọn một kênh ở danh sách bên trái hoặc phân tích kênh mới để xem đầy đủ 8 tab chuyên sâu.
            </div>
          ) : (
            <div className="rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 overflow-hidden">
              {/* Channel Header */}
              {selectedChannel && (
                <div className="p-4 sm:p-5 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-start justify-between gap-4">
                  <div className="space-y-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-lg font-bold text-slate-900 dark:text-white truncate">
                        {selectedChannel.channelName}
                      </h3>
                      <a
                        href={selectedChannel.channelUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-xs text-blue-600 dark:text-blue-400 hover:underline inline-flex items-center gap-1"
                      >
                        <span>Mở kênh</span>
                        <ExternalLink className="w-3 h-3" />
                      </a>
                    </div>
                    <div className="text-xs text-slate-500 dark:text-slate-400 flex flex-wrap items-center gap-2">
                      <span className="uppercase font-medium">{selectedChannel.platform}</span>
                      <span>·</span>
                      <span className="font-mono tabular-nums">
                        {selectedChannel.observedMetrics.sampledVideoCount} video mẫu
                      </span>
                      <span>·</span>
                      <span className="font-mono tabular-nums">
                        Điểm tổng {selectedChannel.scoreBreakdown.overallScore}/100
                      </span>
                      <span>·</span>
                      <span className="font-mono tabular-nums">
                        Độ tin cậy {selectedChannel.trustMeta.confidenceScore}%
                      </span>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void handleToggleLibrary(selectedChannel)}
                      className={`px-3 py-1.5 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 border cursor-pointer ${
                        selectedChannel.savedToLibrary
                          ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-300 dark:border-emerald-500/40'
                          : 'bg-slate-50 dark:bg-slate-800 text-slate-700 dark:text-slate-200 border-slate-200 dark:border-slate-700'
                      }`}
                    >
                      {selectedChannel.savedToLibrary ? (
                        <BookmarkCheck className="w-3.5 h-3.5" />
                      ) : (
                        <Bookmark className="w-3.5 h-3.5" />
                      )}
                      <span>{selectedChannel.savedToLibrary ? 'Đã lưu CI-06' : 'Lưu vào CI-06'}</span>
                    </button>

                    {projects.length > 0 && (
                      <div className="flex items-center gap-1.5">
                        <select
                          value={memoryProjectId}
                          onChange={(e) => setMemoryProjectId(e.target.value)}
                          className="px-2 py-1.5 rounded-lg text-xs bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 max-w-[150px]"
                        >
                          {projects.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.name}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          disabled={pushingMemory}
                          onClick={() => void handlePushMemory()}
                          className="px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold inline-flex items-center gap-1 whitespace-nowrap cursor-pointer"
                        >
                          <Brain className="w-3.5 h-3.5" />
                          <span>Lưu Trí nhớ</span>
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* 8-Tab Bar */}
              <div className="px-4 py-2 border-b border-slate-200 dark:border-slate-800 overflow-x-auto bg-slate-50/70 dark:bg-slate-950/60">
                <div className="flex items-center gap-1 min-w-max">
                  {ANALYZER_TABS.map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => setActiveTab(t.id)}
                      className={`px-3 py-1.5 rounded-md text-xs font-semibold transition-colors whitespace-nowrap cursor-pointer ${
                        activeTab === t.id
                          ? 'bg-slate-900 dark:bg-orange-500 text-white'
                          : 'text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-800'
                      }`}
                    >
                      {t.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Tab Content */}
              <div className="p-5 space-y-5">
                {/* TAB 1: Overview & 6-Criteria Score */}
                {activeTab === 'overview' && selectedChannel && (
                  <div className="space-y-5">
                    <div className="text-xs text-slate-600 dark:text-slate-300 bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700/70 rounded-lg px-3.5 py-2.5">
                      {selectedChannel.trustMeta.limitations?.join(' · ') ||
                        `Nguồn: ${selectedChannel.trustMeta.dataSource} · Mẫu ${selectedChannel.trustMeta.sampleSize} video.`}
                    </div>

                    <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
                      {[
                        { label: 'Điểm tổng', value: `${selectedChannel.scoreBreakdown.overallScore}/100` },
                        { label: 'Sub công khai', value: formatNum(selectedChannel.subscriberCount) },
                        { label: 'View TB (mẫu)', value: formatNum(selectedChannel.observedMetrics.avgViews) },
                        { label: 'View Trung vị', value: formatNum(selectedChannel.observedMetrics.medianViews) },
                        { label: 'Video / Tuần', value: selectedChannel.observedMetrics.estimatedUploadsPerWeek ? `${selectedChannel.observedMetrics.estimatedUploadsPerWeek}` : '—' },
                        { label: 'Tỷ lệ Shorts', value: `${selectedChannel.observedMetrics.shortRatioPct}%` },
                      ].map((kpi) => (
                        <div
                          key={kpi.label}
                          className="p-3 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800"
                        >
                          <div className="text-[11px] text-slate-500 dark:text-slate-400">{kpi.label}</div>
                          <div className="text-base font-bold font-mono tabular-nums text-slate-900 dark:text-white mt-1">
                            {kpi.value}
                          </div>
                        </div>
                      ))}
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                      <div className="space-y-2">
                        <h4 className="text-sm font-bold text-slate-900 dark:text-white">
                          Tóm tắt phân tích kênh
                        </h4>
                        <p className="text-sm text-slate-700 dark:text-slate-300 leading-relaxed">
                          {selectedChannel.analysis.overviewSummary}
                        </p>
                      </div>

                      <div className="space-y-2.5">
                        <h4 className="text-sm font-bold text-slate-900 dark:text-white">
                          Chấm điểm 6 tiêu chí (Trọng số Mục 5.3A)
                        </h4>
                        {[
                          { label: 'Sức hút nội dung (20%)', v: selectedChannel.scoreBreakdown.contentAppeal },
                          { label: 'Hiệu suất video (20%)', v: selectedChannel.scoreBreakdown.videoPerformance },
                          { label: 'Độ nhất quán (15%)', v: selectedChannel.scoreBreakdown.consistency },
                          { label: 'Tiềm năng tăng trưởng (15%)', v: selectedChannel.scoreBreakdown.growthPotential },
                          { label: 'Giữ chân khán giả (15%)', v: selectedChannel.scoreBreakdown.audienceRetention },
                          { label: 'Khả năng kiếm tiền (15%)', v: selectedChannel.scoreBreakdown.monetizationPotential },
                        ].map((row) => (
                          <div key={row.label} className="space-y-1">
                            <div className="flex justify-between text-xs">
                              <span className="text-slate-600 dark:text-slate-300">{row.label}</span>
                              <span className="font-mono tabular-nums font-semibold text-slate-900 dark:text-white">
                                {row.v}
                              </span>
                            </div>
                            <div className="h-1.5 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                              <div
                                className="h-full bg-orange-500 rounded-full"
                                style={{ width: `${Math.min(100, Math.max(0, row.v))}%` }}
                              />
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                )}

                {/* TAB 2: Positioning & Core Topics */}
                {activeTab === 'positioning' && selectedChannel && (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                    <div className="space-y-3">
                      <h4 className="text-sm font-bold text-slate-900 dark:text-white">
                        Định vị & Khán giả mục tiêu
                      </h4>
                      <p className="text-sm text-slate-700 dark:text-slate-300 leading-relaxed">
                        {selectedChannel.analysis.positioning}
                      </p>
                      <p className="text-xs text-slate-600 dark:text-slate-400">
                        <strong className="text-slate-900 dark:text-white">Khán giả chính:</strong>{' '}
                        {selectedChannel.analysis.targetAudience}
                      </p>
                    </div>
                    <div className="space-y-4">
                      <div>
                        <h4 className="text-sm font-bold text-slate-900 dark:text-white mb-2">
                          Trụ cột chủ đề cốt lõi
                        </h4>
                        <ul className="list-disc pl-4 space-y-1 text-xs text-slate-700 dark:text-slate-300">
                          {selectedChannel.analysis.coreTopics.map((t, i) => (
                            <li key={i}>{t}</li>
                          ))}
                        </ul>
                      </div>
                      {selectedChannel.observedMetrics.topKeywords.length > 0 && (
                        <div>
                          <h4 className="text-xs font-bold text-slate-900 dark:text-white mb-1">
                            Từ khóa lặp lại nhiều trong tiêu đề thực tế
                          </h4>
                          <p className="text-xs text-slate-600 dark:text-slate-400">
                            {selectedChannel.observedMetrics.topKeywords.join(' · ')}
                          </p>
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {/* TAB 3: Sampled Videos & Performance */}
                {activeTab === 'videos' && selectedChannel && (
                  <div className="space-y-3">
                    <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                      <span>
                        Hiển thị {selectedChannel.sampledVideos.length} video mẫu thu thập từ kênh · View trung vị:{' '}
                        <strong className="font-mono tabular-nums text-slate-900 dark:text-white">
                          {formatNum(selectedChannel.observedMetrics.medianViews)}
                        </strong>
                      </span>
                    </div>

                    {selectedChannel.sampledVideos.length === 0 ? (
                      <p className="text-xs text-slate-500">
                        Nền tảng này giới hạn đọc danh sách video công khai tự động. Bạn có thể thêm trực tiếp từng video mẫu vào CI-06.
                      </p>
                    ) : (
                      <div className="overflow-x-auto">
                        <table className="w-full text-left border-collapse">
                          <thead>
                            <tr className="border-b border-slate-200 dark:border-slate-800 text-xs text-slate-500">
                              <th className="py-2 pr-3 font-medium">Tiêu đề video</th>
                              <th className="py-2 px-2 font-medium text-right">Lượt xem</th>
                              <th className="py-2 px-2 font-medium text-right">So trung vị</th>
                              <th className="py-2 px-2 font-medium text-right">Thời lượng</th>
                              <th className="py-2 pl-2 font-medium text-right">Lưu CI-06</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                            {selectedChannel.sampledVideos.map((v) => {
                              const ratio =
                                selectedChannel.observedMetrics.medianViews > 0 && v.views
                                  ? Math.round((v.views / selectedChannel.observedMetrics.medianViews) * 10) / 10
                                  : null;
                              return (
                                <tr key={v.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                                  <td className="py-2.5 pr-3 max-w-[360px]">
                                    <a
                                      href={v.url}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      className="font-medium text-slate-900 dark:text-white hover:text-blue-600 line-clamp-1"
                                    >
                                      {v.title}
                                    </a>
                                  </td>
                                  <td className="py-2.5 px-2 text-right font-mono tabular-nums text-slate-800 dark:text-slate-200">
                                    {formatNum(v.views)}
                                  </td>
                                  <td className="py-2.5 px-2 text-right font-mono tabular-nums">
                                    {ratio !== null ? (
                                      <span
                                        className={
                                          ratio >= 1.5
                                            ? 'text-emerald-600 dark:text-emerald-400 font-semibold'
                                            : 'text-slate-500'
                                        }
                                      >
                                        {ratio}x
                                      </span>
                                    ) : (
                                      '—'
                                    )}
                                  </td>
                                  <td className="py-2.5 px-2 text-right font-mono tabular-nums text-slate-600 dark:text-slate-400">
                                    {formatDuration(v.durationSec)}
                                  </td>
                                  <td className="py-2.5 pl-2 text-right whitespace-nowrap">
                                    <button
                                      type="button"
                                      disabled={savingVideoId === v.id}
                                      onClick={() => void handleSaveSampleVideo(v)}
                                      className="px-2.5 py-1 rounded-md bg-slate-100 dark:bg-slate-800 hover:bg-orange-500 hover:text-white text-slate-700 dark:text-slate-200 font-medium inline-flex items-center gap-1 cursor-pointer"
                                    >
                                      <BookmarkPlus className="w-3.5 h-3.5" />
                                      <span>{savingVideoId === v.id ? '...' : 'Lưu mẫu'}</span>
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
                )}

                {/* TAB 4: Cadence & Format */}
                {activeTab === 'cadence' && selectedChannel && (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                    <div className="space-y-3">
                      <h4 className="text-sm font-bold text-slate-900 dark:text-white">
                        Đánh giá tần suất đăng & Kỷ luật xuất bản
                      </h4>
                      <p className="text-sm text-slate-700 dark:text-slate-300 leading-relaxed">
                        {selectedChannel.analysis.cadenceAssessment}
                      </p>
                      <div className="grid grid-cols-2 gap-3 pt-2">
                        <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
                          <div className="text-xs text-slate-500">Thời lượng TB</div>
                          <div className="text-base font-bold font-mono tabular-nums text-slate-900 dark:text-white mt-0.5">
                            {formatDuration(selectedChannel.observedMetrics.avgDurationSec)}
                          </div>
                        </div>
                        <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
                          <div className="text-xs text-slate-500">Tỷ lệ Short (&le;65s)</div>
                          <div className="text-base font-bold font-mono tabular-nums text-slate-900 dark:text-white mt-0.5">
                            {selectedChannel.observedMetrics.shortRatioPct}%
                          </div>
                        </div>
                      </div>
                    </div>
                    <div className="space-y-2">
                      <h4 className="text-sm font-bold text-slate-900 dark:text-white">
                        Chiến lược định dạng nội dung
                      </h4>
                      <p className="text-sm text-slate-700 dark:text-slate-300 leading-relaxed">
                        {selectedChannel.analysis.formatStrategy}
                      </p>
                    </div>
                  </div>
                )}

                {/* TAB 5: Hooks, Titles & Adaptation Ideas */}
                {activeTab === 'hooks' && selectedChannel && (
                  <div className="space-y-5">
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                      <div className="space-y-2">
                        <h4 className="text-sm font-bold text-slate-900 dark:text-white">
                          Công thức Hook mở đầu
                        </h4>
                        <ul className="list-disc pl-4 space-y-1.5 text-xs text-slate-700 dark:text-slate-300">
                          {selectedChannel.analysis.hookPatterns.map((h, i) => (
                            <li key={i}>{h}</li>
                          ))}
                        </ul>
                      </div>
                      <div className="space-y-2">
                        <h4 className="text-sm font-bold text-slate-900 dark:text-white">
                          Mẫu đặt tiêu đề lặp lại
                        </h4>
                        <ul className="list-disc pl-4 space-y-1.5 text-xs text-slate-700 dark:text-slate-300">
                          {selectedChannel.analysis.titleFormulas.map((t, i) => (
                            <li key={i}>{t}</li>
                          ))}
                        </ul>
                      </div>
                    </div>

                    <div className="space-y-1.5 pt-4 border-t border-slate-200 dark:border-slate-800">
                      <h4 className="text-sm font-bold text-slate-900 dark:text-white">
                        Cấu trúc kể chuyện (Storytelling)
                      </h4>
                      <p className="text-sm text-slate-700 dark:text-slate-300 leading-relaxed">
                        {selectedChannel.analysis.storytellingStructure}
                      </p>
                    </div>

                    <div className="space-y-2 pt-4 border-t border-slate-200 dark:border-slate-800">
                      <h4 className="text-sm font-bold text-slate-900 dark:text-white">
                        Ý tưởng biến thể nội dung gốc (học cấu trúc, không sao chép)
                      </h4>
                      <div className="space-y-2">
                        {selectedChannel.analysis.adaptationIdeas.map((idea, idx) => (
                          <div
                            key={idx}
                            className="flex items-center justify-between gap-3 p-2.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs"
                          >
                            <span className="text-slate-700 dark:text-slate-200">{idea}</span>
                            <button
                              type="button"
                              onClick={() =>
                                onOpenStudioWithIdea(
                                  `[Học cấu trúc từ ${selectedChannel.channelName}] ${idea}`,
                                  selectedChannel.channelName
                                )
                              }
                              className="px-2.5 py-1 rounded-md bg-slate-900 dark:bg-blue-600 hover:bg-orange-500 text-white font-semibold inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
                            >
                              <Clapperboard className="w-3 h-3" />
                              <span>Mở Studio</span>
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                )}

                {/* TAB 6: Strengths, Weaknesses & Opportunities */}
                {activeTab === 'swot' && selectedChannel && (
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
                    <div className="space-y-2">
                      <h4 className="text-sm font-bold text-emerald-700 dark:text-emerald-400">
                        Điểm mạnh cốt lõi
                      </h4>
                      <ul className="list-disc pl-4 space-y-1.5 text-xs text-slate-700 dark:text-slate-300">
                        {selectedChannel.analysis.strengths.map((s, i) => (
                          <li key={i}>{s}</li>
                        ))}
                      </ul>
                    </div>
                    <div className="space-y-2">
                      <h4 className="text-sm font-bold text-amber-700 dark:text-amber-400">
                        Điểm yếu / Lỗ hổng
                      </h4>
                      <ul className="list-disc pl-4 space-y-1.5 text-xs text-slate-700 dark:text-slate-300">
                        {selectedChannel.analysis.weaknesses.map((w, i) => (
                          <li key={i}>{w}</li>
                        ))}
                      </ul>
                    </div>
                    <div className="space-y-2">
                      <h4 className="text-sm font-bold text-blue-700 dark:text-blue-400">
                        Cơ hội vượt đối thủ
                      </h4>
                      <ul className="list-disc pl-4 space-y-1.5 text-xs text-slate-700 dark:text-slate-300">
                        {selectedChannel.analysis.opportunitiesToOutperform.map((o, i) => (
                          <li key={i}>{o}</li>
                        ))}
                      </ul>
                    </div>
                  </div>
                )}

                {/* TAB 7: Revenue Estimate (3 Scenarios) */}
                {activeTab === 'revenue' && selectedChannel && (
                  <div className="space-y-4">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div>
                        <h4 className="text-sm font-bold text-slate-900 dark:text-white">
                          Ước tính doanh thu hàng tháng (3 kịch bản RPM · Không phải số liệu thực của chủ kênh)
                        </h4>
                        <p className="text-xs text-slate-500 mt-0.5">
                          {selectedChannel.revenueEstimate.monetizationProgram} · {selectedChannel.revenueEstimate.videoFormat}
                        </p>
                      </div>
                      <div className="flex items-center gap-3 text-xs">
                        <label className="flex items-center gap-1.5">
                          <span className="text-slate-500">Views/tháng:</span>
                          <input
                            type="number"
                            min={1000}
                            step={25000}
                            value={simViews}
                            onChange={(e) => setSimViews(Number(e.target.value) || 0)}
                            className="w-28 px-2 py-1 rounded-md font-mono tabular-nums bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700"
                          />
                        </label>
                        <label className="flex items-center gap-1.5">
                          <span className="text-slate-500">RPM Base ($):</span>
                          <input
                            type="number"
                            min={0.05}
                            step={0.1}
                            value={simRpmBase}
                            onChange={(e) => setSimRpmBase(Number(e.target.value) || 0)}
                            className="w-20 px-2 py-1 rounded-md font-mono tabular-nums bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700"
                          />
                        </label>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                      <div className="p-4 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
                        <div className="text-xs text-slate-500">Kịch bản Thấp</div>
                        <div className="text-xl font-bold font-mono tabular-nums text-slate-900 dark:text-white mt-1">
                          ${Math.round((simViews / 1000) * selectedChannel.revenueEstimate.rpmLowUsd).toLocaleString()}
                        </div>
                        <div className="text-xs font-mono text-slate-500 mt-1">
                          RPM ${selectedChannel.revenueEstimate.rpmLowUsd}
                        </div>
                      </div>
                      <div className="p-4 rounded-lg bg-orange-50/70 dark:bg-orange-500/10 border border-orange-200 dark:border-orange-500/30">
                        <div className="text-xs text-orange-800 dark:text-orange-300 font-semibold">
                          Kịch bản Cơ sở (Base)
                        </div>
                        <div className="text-xl font-bold font-mono tabular-nums text-slate-900 dark:text-white mt-1">
                          ${Math.round((simViews / 1000) * simRpmBase).toLocaleString()}
                        </div>
                        <div className="text-xs font-mono text-orange-700 dark:text-orange-300 mt-1">
                          RPM ${simRpmBase}
                        </div>
                      </div>
                      <div className="p-4 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
                        <div className="text-xs text-slate-500">Kịch bản Cao</div>
                        <div className="text-xl font-bold font-mono tabular-nums text-slate-900 dark:text-white mt-1">
                          ${Math.round((simViews / 1000) * selectedChannel.revenueEstimate.rpmHighUsd).toLocaleString()}
                        </div>
                        <div className="text-xs font-mono text-slate-500 mt-1">
                          RPM ${selectedChannel.revenueEstimate.rpmHighUsd}
                        </div>
                      </div>
                    </div>
                  </div>
                )}

                {/* TAB 8: Multi-Channel Comparison (2–10 Channels) */}
                {activeTab === 'compare' && (
                  <div className="space-y-5">
                    {comparedChannels.length < 2 ? (
                      <div className="p-8 text-center text-xs text-slate-500 space-y-2">
                        <GitCompare className="w-7 h-7 mx-auto text-slate-400" />
                        <p>
                          Tick chọn từ <strong>2 đến 10 kênh</strong> ở danh sách bên trái, sau đó bấm nút{' '}
                          <strong>So sánh kênh đã chọn</strong> ở góc trên bên phải.
                        </p>
                      </div>
                    ) : (
                      <>
                        <div className="overflow-x-auto">
                          <table className="w-full text-left border-collapse text-xs">
                            <thead>
                              <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
                                <th className="py-2 pr-3 font-medium">Kênh</th>
                                <th className="py-2 px-2 font-medium text-right">Tổng điểm</th>
                                <th className="py-2 px-2 font-medium text-right">Nội dung</th>
                                <th className="py-2 px-2 font-medium text-right">Hiệu suất</th>
                                <th className="py-2 px-2 font-medium text-right">Tăng trưởng</th>
                                <th className="py-2 px-2 font-medium text-right">Kiếm tiền</th>
                                <th className="py-2 px-2 font-medium text-right">View TB</th>
                                <th className="py-2 pl-2 font-medium text-right">Base $/tháng</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                              {comparedChannels.map((c) => (
                                <tr key={c.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                                  <td className="py-2.5 pr-3 font-semibold text-slate-900 dark:text-white">
                                    {c.channelName}{' '}
                                    <span className="font-normal text-slate-400 uppercase">({c.platform})</span>
                                  </td>
                                  <td className="py-2.5 px-2 text-right font-mono tabular-nums font-bold text-orange-600 dark:text-orange-400">
                                    {c.scoreBreakdown.overallScore}
                                  </td>
                                  <td className="py-2.5 px-2 text-right font-mono tabular-nums">
                                    {c.scoreBreakdown.contentAppeal}
                                  </td>
                                  <td className="py-2.5 px-2 text-right font-mono tabular-nums">
                                    {c.scoreBreakdown.videoPerformance}
                                  </td>
                                  <td className="py-2.5 px-2 text-right font-mono tabular-nums">
                                    {c.scoreBreakdown.growthPotential}
                                  </td>
                                  <td className="py-2.5 px-2 text-right font-mono tabular-nums">
                                    {c.scoreBreakdown.monetizationPotential}
                                  </td>
                                  <td className="py-2.5 px-2 text-right font-mono tabular-nums">
                                    {formatNum(c.observedMetrics.avgViews)}
                                  </td>
                                  <td className="py-2.5 pl-2 text-right font-mono tabular-nums">
                                    ${c.revenueEstimate.revenueBaseUsd.toLocaleString()}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>

                        {comparison && (
                          <div className="pt-4 border-t border-slate-200 dark:border-slate-800 space-y-4">
                            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                              <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
                                <div className="text-[11px] text-slate-500">Dẫn đầu tổng thể</div>
                                <div className="text-sm font-bold text-slate-900 dark:text-white mt-0.5">
                                  {comparison.bestOverallChannelName}
                                </div>
                              </div>
                              <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
                                <div className="text-[11px] text-slate-500">Tăng trưởng tốt nhất</div>
                                <div className="text-sm font-bold text-slate-900 dark:text-white mt-0.5">
                                  {comparison.bestGrowthChannelName}
                                </div>
                              </div>
                              <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
                                <div className="text-[11px] text-slate-500">Kiếm tiền mạnh nhất</div>
                                <div className="text-sm font-bold text-slate-900 dark:text-white mt-0.5">
                                  {comparison.bestMonetizationChannelName}
                                </div>
                              </div>
                            </div>

                            <p className="text-sm text-slate-700 dark:text-slate-300 leading-relaxed">
                              {comparison.executiveVerdict}
                            </p>

                            <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
                              <div>
                                <h4 className="text-xs font-bold text-slate-900 dark:text-white mb-2">
                                  Điểm khác biệt cốt lõi
                                </h4>
                                <ul className="list-disc pl-4 space-y-1 text-xs text-slate-700 dark:text-slate-300">
                                  {comparison.keyDifferentiators.map((d, i) => (
                                    <li key={i}>{d}</li>
                                  ))}
                                </ul>
                              </div>
                              <div>
                                <h4 className="text-xs font-bold text-slate-900 dark:text-white mb-2">
                                  Playbook chiến thắng đề xuất
                                </h4>
                                <ul className="list-disc pl-4 space-y-1 text-xs text-slate-700 dark:text-slate-300">
                                  {comparison.winningPlaybook.map((p, i) => (
                                    <li key={i}>{p}</li>
                                  ))}
                                </ul>
                              </div>
                            </div>
                          </div>
                        )}
                      </>
                    )}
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
