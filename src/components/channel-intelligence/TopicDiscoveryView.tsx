import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  Clapperboard,
  Compass,
  FolderPlus,
  Loader2,
  Search,
  Sparkles,
  Trash2,
  XCircle,
} from 'lucide-react';
import type {
  CiPlatformId,
  CiTopicOpportunity,
  CiTopicStatus,
  CiTrendDurability,
} from '../../types/channelIntelligence';
import {
  ciApiFetch,
  convertCiTopicToProject,
  discoverCiTopics,
  fetchCiTopics,
  updateCiTopicStatusApi,
} from '../../lib/channelIntelligenceDb';

interface TopicDiscoveryViewProps {
  onOpenProject: (projectId: string) => void;
  onOpenStudioWithIdea: (ideaPrompt: string, projectName: string) => void;
  onDataChanged: () => void;
}

const DURABILITY_LABELS: Record<CiTrendDurability, { label: string; color: string }> = {
  evergreen: { label: 'Bền vững (Evergreen)', color: 'text-emerald-700 dark:text-emerald-400' },
  rising_trend: { label: 'Xu hướng đang lên', color: 'text-blue-700 dark:text-blue-400' },
  short_viral: { label: 'Viral ngắn hạn', color: 'text-amber-700 dark:text-amber-400' },
  saturated: { label: 'Đã bão hòa', color: 'text-rose-700 dark:text-rose-400' },
};

const STATUS_LABELS: Record<CiTopicStatus, string> = {
  new: 'Mới phát hiện',
  shortlisted: 'Đã chọn lọc',
  converted_to_project: 'Đã tạo dự án',
  rejected: 'Đã loại',
};

export const TopicDiscoveryView: React.FC<TopicDiscoveryViewProps> = ({
  onOpenProject,
  onOpenStudioWithIdea,
  onDataChanged,
}) => {
  const [topics, setTopics] = useState<CiTopicOpportunity[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [discovering, setDiscovering] = useState(false);
  const [convertingId, setConvertingId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  // Discovery inputs
  const [seedNiche, setSeedNiche] = useState('');
  const [market, setMarket] = useState('Việt Nam');
  const [language, setLanguage] = useState('Tiếng Việt');
  const [platforms, setPlatforms] = useState<CiPlatformId[]>(['youtube', 'tiktok']);
  const [count, setCount] = useState(5);

  // Filters & sorting
  const [searchText, setSearchText] = useState('');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [sortBy, setSortBy] = useState<'opportunity' | 'low_competition' | 'monetization' | 'feasibility'>('opportunity');

  const loadTopics = useCallback(async () => {
    setLoading(true);
    try {
      const list = await fetchCiTopics();
      setTopics(list);
      if (!selectedId && list.length > 0) {
        setSelectedId(list[0].id);
      }
    } catch (err: any) {
      setError(err?.message || 'Không thể tải danh sách chủ đề.');
    } finally {
      setLoading(false);
    }
  }, [selectedId]);

  useEffect(() => {
    void loadTopics();
  }, [loadTopics]);

  const togglePlatform = (p: CiPlatformId) => {
    setPlatforms((prev) => {
      if (prev.includes(p)) return prev.length > 1 ? prev.filter((x) => x !== p) : prev;
      return [...prev, p];
    });
  };

  const handleDiscover = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!seedNiche.trim()) {
      setError('Vui lòng nhập lĩnh vực gốc hoặc từ khóa hạt giống.');
      return;
    }
    setError('');
    setNotice('');
    setDiscovering(true);
    try {
      const created = await discoverCiTopics({
        seedNiche: seedNiche.trim(),
        market,
        language,
        platforms,
        count,
      });
      setTopics((prev) => [...created, ...prev]);
      if (created[0]) setSelectedId(created[0].id);
      setNotice(`Đã khám phá và chấm điểm ${created.length} ngách/chủ đề theo công thức 6 trọng số (Mục 5.3B).`);
      onDataChanged();
    } catch (err: any) {
      setError(err?.message || 'Lỗi khi tìm kiếm chủ đề AI.');
    } finally {
      setDiscovering(false);
    }
  };

  const handleStatusChange = async (topicId: string, status: CiTopicStatus) => {
    setError('');
    try {
      const updated = await updateCiTopicStatusApi(topicId, status);
      setTopics((prev) => prev.map((t) => (t.id === topicId ? updated : t)));
    } catch (err: any) {
      setError(err?.message || 'Không thể cập nhật trạng thái chủ đề.');
    }
  };

  const handleConvertToProject = async (topic: CiTopicOpportunity) => {
    setConvertingId(topic.id);
    setError('');
    setNotice('');
    try {
      const res = await convertCiTopicToProject(topic.id);
      setTopics((prev) => prev.map((t) => (t.id === topic.id ? res.topic : t)));
      onDataChanged();
      onOpenProject(res.project.id);
    } catch (err: any) {
      setError(err?.message || 'Không thể chuyển chủ đề thành dự án.');
    } finally {
      setConvertingId(null);
    }
  };

  const handleDelete = async (topicId: string) => {
    try {
      await ciApiFetch(`/topics/${encodeURIComponent(topicId)}`, { method: 'DELETE' });
      setTopics((prev) => prev.filter((t) => t.id !== topicId));
      if (selectedId === topicId) setSelectedId(null);
    } catch (err: any) {
      setError(err?.message || 'Không thể xóa chủ đề.');
    }
  };

  const filteredTopics = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    const list = topics.filter((t) => {
      if (statusFilter !== 'all' && t.status !== statusFilter) return false;
      if (q) {
        const hay = `${t.title} ${t.niche} ${t.market} ${t.monetizationAngle}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    return [...list].sort((a, b) => {
      if (sortBy === 'low_competition') {
        return a.scoreBreakdown.competitionIntensity - b.scoreBreakdown.competitionIntensity;
      }
      if (sortBy === 'monetization') {
        return b.scoreBreakdown.monetization - a.scoreBreakdown.monetization;
      }
      if (sortBy === 'feasibility') {
        return b.scoreBreakdown.productionFeasibility - a.scoreBreakdown.productionFeasibility;
      }
      return b.scoreBreakdown.opportunityScore - a.scoreBreakdown.opportunityScore;
    });
  }, [topics, searchText, statusFilter, sortBy]);

  const selectedTopic = useMemo(
    () => filteredTopics.find((t) => t.id === selectedId) || filteredTopics[0] || null,
    [filteredTopics, selectedId]
  );

  return (
    <div className="space-y-4">
      {/* Discovery Form */}
      <form
        onSubmit={handleDiscover}
        className="glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 p-4 sm:p-5 space-y-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-bold text-slate-900 dark:text-white">
              Tìm kiếm ngách & Chấm điểm cơ hội chủ đề
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Điểm Cơ Hội tính theo 6 trọng số (Nhu cầu 20% · Lượt xem 15% · Kiếm tiền 20% · Khả thi 20% · Nhân bản 15% · Thuận lợi cạnh tranh 10%) và tách riêng Mức Độ Cạnh Tranh.
            </p>
          </div>
          <div className="flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-800 rounded-lg">
            {(['youtube', 'tiktok', 'facebook'] as CiPlatformId[]).map((p) => {
              const active = platforms.includes(p);
              return (
                <button
                  key={p}
                  type="button"
                  onClick={() => togglePlatform(p)}
                  className={`px-3 py-1.5 rounded-md text-xs font-semibold transition-colors whitespace-nowrap cursor-pointer ${
                    active
                      ? 'bg-gradient-to-r from-violet-600 via-indigo-600 to-blue-600 text-white'
                      : 'text-slate-600 dark:text-slate-300'
                  }`}
                >
                  {p === 'youtube' ? 'YouTube' : p === 'tiktok' ? 'TikTok' : 'Facebook'}
                </button>
              );
            })}
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-12 gap-3">
          <div className="md:col-span-5">
            <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1">
              Lĩnh vực hạt giống / Ý tưởng ngách
            </label>
            <input
              type="text"
              value={seedNiche}
              onChange={(e) => setSeedNiche(e.target.value)}
              placeholder="Ví dụ: Công nghệ AI thực dụng, tài chính cá nhân, tâm lý học hành vi..."
              className="w-full px-3 py-2 rounded-lg text-sm bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
            />
          </div>

          <div className="md:col-span-3">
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
              <option value="Hoa Kỳ (US)|Tiếng Anh">Hoa Kỳ (US) · Tiếng Anh</option>
              <option value="Toàn cầu|Tiếng Anh">Toàn cầu · Tiếng Anh</option>
              <option value="Indonesia|Tiếng Indo">Indonesia · Tiếng Indo</option>
              <option value="Nhật Bản|Tiếng Nhật">Nhật Bản · Tiếng Nhật</option>
            </select>
          </div>

          <div className="md:col-span-2">
            <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1">
              Số lượng ngách
            </label>
            <select
              value={count}
              onChange={(e) => setCount(Number(e.target.value))}
              className="w-full px-3 py-2 rounded-lg text-sm font-mono bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
            >
              <option value={4}>4 chủ đề</option>
              <option value={5}>5 chủ đề</option>
              <option value={6}>6 chủ đề</option>
              <option value={8}>8 chủ đề</option>
            </select>
          </div>

          <div className="md:col-span-2 flex items-end">
            <button
              type="submit"
              disabled={discovering}
              className="w-full py-2 px-4 rounded-lg bg-gradient-to-r from-violet-600 via-indigo-600 to-blue-600 hover:from-violet-500 hover:via-indigo-500 hover:to-blue-500 shadow-sm shadow-indigo-500/20 disabled:opacity-60 text-white text-sm font-semibold transition-colors flex items-center justify-center gap-2 whitespace-nowrap cursor-pointer"
            >
              {discovering ? <Loader2 className="w-4 h-4 animate-spin" /> : <Sparkles className="w-4 h-4" />}
              <span>{discovering ? 'Đang tìm...' : 'Tìm ngách'}</span>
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

      {/* Filter & Sort Bar */}
      <div className="glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 p-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
              placeholder="Lọc nhanh chủ đề..."
              className="pl-8 pr-3 py-1.5 rounded-lg text-xs bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white w-48 sm:w-60"
            />
          </div>

          <div className="flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-800 rounded-lg">
            {[
              { id: 'all', label: 'Tất cả' },
              { id: 'new', label: 'Mới' },
              { id: 'shortlisted', label: 'Chọn lọc' },
              { id: 'converted_to_project', label: 'Đã tạo dự án' },
            ].map((st) => (
              <button
                key={st.id}
                type="button"
                onClick={() => setStatusFilter(st.id)}
                className={`px-2.5 py-1 rounded-md text-xs font-medium whitespace-nowrap cursor-pointer ${
                  statusFilter === st.id
                    ? 'bg-white dark:bg-slate-950 text-slate-900 dark:text-white shadow-sm'
                    : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                {st.label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-2 text-xs">
          <span className="text-slate-500 dark:text-slate-400">Sắp xếp:</span>
          <select
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as any)}
            className="px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200"
          >
            <option value="opportunity">Điểm cơ hội cao nhất</option>
            <option value="low_competition">Cạnh tranh thấp nhất</option>
            <option value="monetization">Kiếm tiền cao nhất</option>
            <option value="feasibility">Dễ sản xuất nhất</option>
          </select>
        </div>
      </div>

      {/* Main Grid: Table + Selected Detail */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
        <div className="lg:col-span-7 glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 overflow-hidden">
          {loading ? (
            <div className="p-8 text-center text-xs text-slate-500">Đang tải danh sách ngách...</div>
          ) : filteredTopics.length === 0 ? (
            <div className="p-8 text-center space-y-2">
              <Compass className="w-7 h-7 mx-auto text-slate-400" />
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Chưa có chủ đề nào khớp bộ lọc. Nhập lĩnh vực gốc ở khung phía trên để AI đề xuất và chấm điểm ngách.
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-xs text-slate-500 dark:text-slate-400">
                    <th className="py-2.5 pl-4 pr-2 font-medium">Chủ đề & Độ bền</th>
                    <th className="py-2.5 px-2 font-medium text-right">Cơ hội</th>
                    <th className="py-2.5 px-2 font-medium text-right">Cạnh tranh</th>
                    <th className="py-2.5 px-2 font-medium text-right">RPM Base</th>
                    <th className="py-2.5 pr-4 pl-2 font-medium text-right">Trạng thái</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80 text-xs">
                  {filteredTopics.map((topic) => {
                    const active = selectedTopic?.id === topic.id;
                    const dur = DURABILITY_LABELS[topic.trendDurability] || DURABILITY_LABELS.rising_trend;
                    return (
                      <tr
                        key={topic.id}
                        onClick={() => setSelectedId(topic.id)}
                        className={`cursor-pointer transition-colors ${
                          active
                            ? 'bg-violet-50/70 dark:bg-violet-500/10'
                            : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'
                        }`}
                      >
                        <td className="py-3 pl-4 pr-2 max-w-[260px]">
                          <div className="font-semibold text-slate-900 dark:text-white line-clamp-1">
                            {topic.title}
                          </div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400">
                            <span className={dur.color}>{dur.label}</span>
                            <span>·</span>
                            <span>{topic.market}</span>
                          </div>
                        </td>
                        <td className="py-3 px-2 text-right font-mono tabular-nums font-bold text-slate-900 dark:text-white">
                          {topic.scoreBreakdown.opportunityScore}
                        </td>
                        <td className="py-3 px-2 text-right font-mono tabular-nums">
                          <span
                            className={
                              topic.scoreBreakdown.competitionIntensity <= 45
                                ? 'text-emerald-600 dark:text-emerald-400 font-semibold'
                                : topic.scoreBreakdown.competitionIntensity <= 70
                                ? 'text-amber-600 dark:text-amber-400 font-semibold'
                                : 'text-rose-600 dark:text-rose-400 font-semibold'
                            }
                          >
                            {topic.scoreBreakdown.competitionIntensity}
                          </span>
                        </td>
                        <td className="py-3 px-2 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">
                          ${topic.revenueEstimate.rpmBaseUsd}
                        </td>
                        <td className="py-3 pr-4 pl-2 text-right text-slate-600 dark:text-slate-300 whitespace-nowrap">
                          {STATUS_LABELS[topic.status]}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Selected Topic Breakdown Panel */}
        <div className="lg:col-span-5">
          {!selectedTopic ? (
            <div className="glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 p-8 text-center text-xs text-slate-500">
              Chọn một chủ đề trong bảng để xem chi tiết 6 tiêu chí chấm điểm và ý tưởng video.
            </div>
          ) : (
            <div className="glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 p-5 space-y-5">
              <div className="space-y-1.5 pb-4 border-b border-slate-200 dark:border-slate-800">
                <div className="flex items-start justify-between gap-2">
                  <h3 className="text-base font-bold text-slate-900 dark:text-white">
                    {selectedTopic.title}
                  </h3>
                  <button
                    type="button"
                    onClick={() => void handleDelete(selectedTopic.id)}
                    title="Xóa chủ đề"
                    className="p-1.5 rounded-md text-slate-400 hover:text-rose-600 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
                <div className="text-xs text-slate-500 dark:text-slate-400 flex flex-wrap items-center gap-1.5">
                  <span>{selectedTopic.niche}</span>
                  <span>·</span>
                  <span>{selectedTopic.platforms.join(' / ')}</span>
                  <span>·</span>
                  <span>{selectedTopic.formatRecommendation}</span>
                </div>
              </div>

              {/* Dual Score Header: Opportunity vs Separate Competition Intensity */}
              <div className="grid grid-cols-2 gap-3">
                <div className="p-3.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
                  <div className="text-xs text-slate-500 dark:text-slate-400">Điểm Cơ Hội (Weighted)</div>
                  <div className="text-2xl font-bold font-mono tabular-nums text-violet-600 dark:text-violet-400 mt-1">
                    {selectedTopic.scoreBreakdown.opportunityScore}
                    <span className="text-xs font-normal text-slate-400"> /100</span>
                  </div>
                </div>
                <div className="p-3.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
                  <div className="text-xs text-slate-500 dark:text-slate-400">Mức Cạnh Tranh (Độc lập)</div>
                  <div className="text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-white mt-1">
                    {selectedTopic.scoreBreakdown.competitionIntensity}
                    <span className="text-xs font-normal text-slate-400"> /100</span>
                  </div>
                </div>
              </div>

              {/* 6-Criteria Bars */}
              <div className="space-y-2.5">
                {[
                  { label: 'Nhu cầu thị trường (20%)', val: selectedTopic.scoreBreakdown.marketDemand },
                  { label: 'Tiềm năng lượt xem (15%)', val: selectedTopic.scoreBreakdown.viewPotential },
                  { label: 'Khả năng kiếm tiền (20%)', val: selectedTopic.scoreBreakdown.monetization },
                  { label: 'Khả thi sản xuất (20%)', val: selectedTopic.scoreBreakdown.productionFeasibility },
                  { label: 'Khả năng nhân bản (15%)', val: selectedTopic.scoreBreakdown.scalability },
                  { label: 'Thuận lợi cạnh tranh (10%)', val: selectedTopic.scoreBreakdown.competitionFavorability },
                ].map((row) => (
                  <div key={row.label} className="space-y-1">
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-slate-600 dark:text-slate-300">{row.label}</span>
                      <span className="font-mono tabular-nums font-semibold text-slate-900 dark:text-white">
                        {row.val}
                      </span>
                    </div>
                    <div className="h-1.5 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                      <div
                        className="h-full bg-gradient-to-r from-violet-500 via-indigo-500 to-blue-500 rounded-full"
                        style={{ width: `${Math.min(100, Math.max(0, row.val))}%` }}
                      />
                    </div>
                  </div>
                ))}
              </div>

              {/* Why Now & Monetization */}
              <div className="space-y-2 text-xs text-slate-700 dark:text-slate-300 pt-3 border-t border-slate-200 dark:border-slate-800">
                <p>
                  <strong className="text-slate-900 dark:text-white">Tại sao nên làm lúc này:</strong>{' '}
                  {selectedTopic.whyNow}
                </p>
                <p>
                  <strong className="text-slate-900 dark:text-white">Hướng kiếm tiền:</strong>{' '}
                  {selectedTopic.monetizationAngle} (Ước tính RPM ${selectedTopic.revenueEstimate.rpmLowUsd}–${selectedTopic.revenueEstimate.rpmHighUsd})
                </p>
                <p>
                  <strong className="text-slate-900 dark:text-white">Đối tượng:</strong>{' '}
                  {selectedTopic.targetAudience}
                </p>
              </div>

              {/* Sample Video Ideas -> Direct Studio Handoff */}
              {selectedTopic.sampleVideoIdeas.length > 0 && (
                <div className="space-y-2 pt-3 border-t border-slate-200 dark:border-slate-800">
                  <div className="text-xs font-bold text-slate-900 dark:text-white">
                    Ý tưởng video thử nghiệm đầu tiên
                  </div>
                  <div className="space-y-1.5">
                    {selectedTopic.sampleVideoIdeas.map((idea, idx) => (
                      <div
                        key={idx}
                        className="flex items-center justify-between gap-2 p-2 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs"
                      >
                        <span className="text-slate-700 dark:text-slate-200">{idea}</span>
                        <button
                          type="button"
                          onClick={() =>
                            onOpenStudioWithIdea(
                              `[Chủ đề CI-04: ${selectedTopic.title}] ${idea} (Thị trường: ${selectedTopic.market}, Định dạng: ${selectedTopic.formatRecommendation})`,
                              selectedTopic.title
                            )
                          }
                          className="px-2 py-1 rounded-md bg-gradient-to-r from-violet-600 via-indigo-600 to-blue-600 hover:from-violet-500 hover:via-indigo-500 hover:to-blue-500 shadow-sm shadow-indigo-500/20 text-white text-[11px] font-semibold inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          <Clapperboard className="w-3 h-3" />
                          <span>Studio</span>
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Actions */}
              <div className="flex flex-wrap items-center gap-2 pt-3 border-t border-slate-200 dark:border-slate-800">
                {selectedTopic.convertedProjectId ? (
                  <button
                    type="button"
                    onClick={() => onOpenProject(selectedTopic.convertedProjectId!)}
                    className="flex-1 py-2 px-3 rounded-lg bg-gradient-to-r from-violet-600 via-indigo-600 to-blue-600 hover:from-violet-500 hover:via-indigo-500 hover:to-blue-500 shadow-sm shadow-indigo-500/20 text-white text-xs font-semibold flex items-center justify-center gap-1.5 whitespace-nowrap cursor-pointer"
                  >
                    <FolderPlus className="w-3.5 h-3.5" />
                    <span>Mở Dự án đã tạo (CI-05)</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={convertingId === selectedTopic.id}
                    onClick={() => void handleConvertToProject(selectedTopic)}
                    className="flex-1 py-2 px-3 rounded-lg bg-gradient-to-r from-violet-600 via-indigo-600 to-blue-600 hover:from-violet-500 hover:via-indigo-500 hover:to-blue-500 shadow-sm shadow-indigo-500/20 disabled:opacity-60 text-white text-xs font-semibold flex items-center justify-center gap-1.5 whitespace-nowrap cursor-pointer"
                  >
                    {convertingId === selectedTopic.id ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <FolderPlus className="w-3.5 h-3.5" />
                    )}
                    <span>Tạo Dự án Kênh (CI-05)</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => void handleStatusChange(selectedTopic.id, 'shortlisted')}
                  className="py-2 px-3 rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-emerald-600 hover:text-white text-slate-700 dark:text-slate-200 text-xs font-semibold inline-flex items-center gap-1 cursor-pointer"
                >
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  <span>Chọn lọc</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleStatusChange(selectedTopic.id, 'rejected')}
                  className="py-2 px-3 rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-rose-600 hover:text-white text-slate-700 dark:text-slate-200 text-xs font-semibold inline-flex items-center gap-1 cursor-pointer"
                >
                  <XCircle className="w-3.5 h-3.5" />
                  <span>Loại</span>
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
