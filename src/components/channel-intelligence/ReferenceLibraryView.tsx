import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  BookOpen,
  Brain,
  Clapperboard,
  ExternalLink,
  Film,
  Loader2,
  Plus,
  Search,
  Sparkles,
  Trash2,
} from 'lucide-react';
import type {
  CiProject,
  CiReferenceChannel,
  CiReferenceVideo,
} from '../../types/channelIntelligence';
import {
  addCiReferenceVideo,
  analyzeCiVideoHook,
  ciApiFetch,
  fetchCiProjects,
  fetchCiReferenceChannels,
  fetchCiReferenceVideos,
} from '../../lib/channelIntelligenceDb';

interface ReferenceLibraryViewProps {
  onOpenChannelInAnalyzer: (channelId: string) => void;
  onOpenStudioWithIdea: (ideaPrompt: string, projectName: string) => void;
  onDataChanged: () => void;
}

function formatNum(n?: number | null): string {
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

export const ReferenceLibraryView: React.FC<ReferenceLibraryViewProps> = ({
  onOpenChannelInAnalyzer,
  onOpenStudioWithIdea,
  onDataChanged,
}) => {
  const [subTab, setSubTab] = useState<'channels' | 'videos'>('channels');
  const [channels, setChannels] = useState<CiReferenceChannel[]>([]);
  const [videos, setVideos] = useState<CiReferenceVideo[]>([]);
  const [projects, setProjects] = useState<CiProject[]>([]);
  const [selectedVideoId, setSelectedVideoId] = useState<string | null>(null);

  const [platformFilter, setPlatformFilter] = useState('all');
  const [searchText, setSearchText] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  // Quick add reference video form
  const [videoUrl, setVideoUrl] = useState('');
  const [videoNotes, setVideoNotes] = useState('');
  const [addingVideo, setAddingVideo] = useState(false);
  const [analyzingHookId, setAnalyzingHookId] = useState<string | null>(null);
  const [memoryProjectId, setMemoryProjectId] = useState('');

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [chList, vidList, projRes] = await Promise.all([
        fetchCiReferenceChannels({ savedOnly: true }),
        fetchCiReferenceVideos(),
        fetchCiProjects({ page: 1 }),
      ]);
      setChannels(chList);
      setVideos(vidList);
      setProjects(projRes.data || []);
      if (!selectedVideoId && vidList.length > 0) {
        setSelectedVideoId(vidList[0].id);
      }
      if (!memoryProjectId && (projRes.data || []).length > 0) {
        setMemoryProjectId(projRes.data![0].id);
      }
    } catch (err: any) {
      setError(err?.message || 'Không thể tải thư viện tham khảo.');
    } finally {
      setLoading(false);
    }
  }, [selectedVideoId, memoryProjectId]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const filteredChannels = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    return channels.filter((c) => {
      if (platformFilter !== 'all' && c.platform !== platformFilter) return false;
      if (q) {
        const hay = `${c.channelName} ${c.handle} ${c.tags.join(' ')} ${c.notes}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [channels, platformFilter, searchText]);

  const filteredVideos = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    return videos.filter((v) => {
      if (platformFilter !== 'all' && v.platform !== platformFilter) return false;
      if (q) {
        const hay = `${v.title} ${v.channelName} ${v.tags.join(' ')} ${v.notes}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [videos, platformFilter, searchText]);

  const selectedVideo = useMemo(
    () => filteredVideos.find((v) => v.id === selectedVideoId) || filteredVideos[0] || null,
    [filteredVideos, selectedVideoId]
  );

  const handleAddVideo = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!videoUrl.trim()) {
      setError('Vui lòng dán liên kết video YouTube, TikTok, Facebook hoặc Bilibili.');
      return;
    }
    setError('');
    setNotice('');
    setAddingVideo(true);
    try {
      const created = await addCiReferenceVideo({
        videoUrl: videoUrl.trim(),
        notes: videoNotes.trim() || undefined,
      });
      setVideos((prev) => [created, ...prev]);
      setSelectedVideoId(created.id);
      setSubTab('videos');
      setVideoUrl('');
      setVideoNotes('');
      setNotice(`Đã thêm video tham khảo "${created.title}".`);
      onDataChanged();
    } catch (err: any) {
      setError(err?.message || 'Không thể thêm video tham khảo.');
    } finally {
      setAddingVideo(false);
    }
  };

  const handleAnalyzeHook = async (video: CiReferenceVideo) => {
    setAnalyzingHookId(video.id);
    setError('');
    setNotice('');
    try {
      const updated = await analyzeCiVideoHook(video.id);
      setVideos((prev) => prev.map((v) => (v.id === video.id ? updated : v)));
      setNotice('Content Analyst AI đã hoàn tất phân tích Hook 3 giây & cấu trúc kể chuyện.');
    } catch (err: any) {
      setError(err?.message || 'Không thể phân tích Hook video.');
    } finally {
      setAnalyzingHookId(null);
    }
  };

  const handlePushVideoToMemory = async (videoId: string) => {
    if (!memoryProjectId) return;
    setError('');
    setNotice('');
    try {
      await ciApiFetch(`/references/videos/${encodeURIComponent(videoId)}/push-memory`, {
        method: 'POST',
        body: JSON.stringify({ projectId: memoryProjectId }),
      });
      setNotice('Đã ghi phân tích video vào Trí nhớ tham khảo (reference_memory) của dự án.');
    } catch (err: any) {
      setError(err?.message || 'Không thể ghi vào trí nhớ dự án.');
    }
  };

  const handleDeleteVideo = async (id: string) => {
    try {
      await ciApiFetch(`/references/videos/${encodeURIComponent(id)}`, { method: 'DELETE' });
      setVideos((prev) => prev.filter((v) => v.id !== id));
      if (selectedVideoId === id) setSelectedVideoId(null);
    } catch (err: any) {
      setError(err?.message || 'Không thể xóa video.');
    }
  };

  const handleRemoveChannelFromLibrary = async (id: string) => {
    try {
      await ciApiFetch(`/channels/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ savedToLibrary: false }),
      });
      setChannels((prev) => prev.filter((c) => c.id !== id));
    } catch (err: any) {
      setError(err?.message || 'Không thể gỡ kênh khỏi thư viện.');
    }
  };

  return (
    <div className="space-y-4">
      {/* Top Toolbar */}
      <div className="glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-bold text-slate-900 dark:text-white">
              Thư viện kênh & Video tham khảo (CI-06)
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Lưu trữ có hệ thống các kênh đối chuẩn và video mẫu để mổ xẻ Hook 3 giây bằng Content Analyst AI.
            </p>
          </div>

          <div className="flex items-center gap-1 p-1 bg-slate-100/90 dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/20 rounded-xl">
            <button
              type="button"
              onClick={() => setSubTab('channels')}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold border flex items-center gap-1.5 whitespace-nowrap transition cursor-pointer ${
                subTab === 'channels'
                  ? 'bg-white dark:bg-[#192244] text-slate-900 dark:text-white border-slate-200 dark:border-violet-400/35 shadow-sm'
                  : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              <BookOpen className="w-3.5 h-3.5" />
              <span>Kênh tham khảo ({channels.length})</span>
            </button>
            <button
              type="button"
              onClick={() => setSubTab('videos')}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold border flex items-center gap-1.5 whitespace-nowrap transition cursor-pointer ${
                subTab === 'videos'
                  ? 'bg-white dark:bg-[#192244] text-slate-900 dark:text-white border-slate-200 dark:border-violet-400/35 shadow-sm'
                  : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              <Film className="w-3.5 h-3.5" />
              <span>Video mẫu & Hook AI ({videos.length})</span>
            </button>
          </div>
        </div>

        {/* Search + Filter + Quick Add Video */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchText}
                onChange={(e) => setSearchText(e.target.value)}
                placeholder="Tìm theo tên kênh, tiêu đề, tag..."
                className="pl-8 pr-3 py-1.5 rounded-lg text-xs bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 w-56"
              />
            </div>

            <select
              value={platformFilter}
              onChange={(e) => setPlatformFilter(e.target.value)}
              className="px-2.5 py-1.5 rounded-lg text-xs bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700"
            >
              <option value="all">Tất cả nền tảng</option>
              <option value="youtube">YouTube</option>
              <option value="tiktok">TikTok</option>
              <option value="facebook">Facebook</option>
              <option value="bilibili">Bilibili</option>
            </select>
          </div>

          <form onSubmit={handleAddVideo} className="flex flex-wrap items-center gap-2 flex-1 max-w-xl">
            <input
              type="text"
              value={videoUrl}
              onChange={(e) => setVideoUrl(e.target.value)}
              placeholder="Dán link video mẫu để lưu & phân tích Hook..."
              className="flex-1 min-w-[200px] px-3 py-1.5 rounded-lg text-xs bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700"
            />
            <input
              type="text"
              value={videoNotes}
              onChange={(e) => setVideoNotes(e.target.value)}
              placeholder="Ghi chú nhanh..."
              className="w-36 px-2.5 py-1.5 rounded-lg text-xs bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700"
            />
            <button
              type="submit"
              disabled={addingVideo}
              className="px-3 py-1.5 rounded-lg bg-cyan-500/18 hover:bg-cyan-500/28 border border-cyan-500/45 disabled:opacity-60 text-cyan-800 dark:text-cyan-100 text-xs font-semibold inline-flex items-center gap-1 whitespace-nowrap transition cursor-pointer"
            >
              {addingVideo ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}
              <span>Lưu video</span>
            </button>
          </form>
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
      </div>

      {/* TAB 1: Saved Reference Channels */}
      {subTab === 'channels' && (
        <div className="glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 overflow-hidden">
          {loading ? (
            <div className="p-8 text-center text-xs text-slate-500">Đang tải kênh tham khảo...</div>
          ) : filteredChannels.length === 0 ? (
            <div className="p-10 text-center space-y-2 text-xs text-slate-500 dark:text-slate-400">
              <BookOpen className="w-7 h-7 mx-auto text-slate-400" />
              <p>Chưa có kênh tham khảo nào trong thư viện. Hãy phân tích kênh trong CI-03 Channel Analyzer để tự động lưu tại đây.</p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
                    <th className="py-2.5 pl-4 pr-2 font-medium">Kênh & Định vị</th>
                    <th className="py-2.5 px-2 font-medium">Nền tảng</th>
                    <th className="py-2.5 px-2 font-medium text-right">Điểm 6 tiêu chí</th>
                    <th className="py-2.5 px-2 font-medium text-right">View TB mẫu</th>
                    <th className="py-2.5 pr-4 pl-2 font-medium text-right">Thao tác</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {filteredChannels.map((ch) => (
                    <tr key={ch.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                      <td className="py-3 pl-4 pr-2 max-w-[360px]">
                        <div className="font-semibold text-slate-900 dark:text-white">
                          {ch.channelName}
                        </div>
                        <div className="text-slate-500 dark:text-slate-400 line-clamp-1 mt-0.5">
                          {ch.analysis.positioning}
                        </div>
                      </td>
                      <td className="py-3 px-2 uppercase text-slate-600 dark:text-slate-300">
                        {ch.platform}
                      </td>
                      <td className="py-3 px-2 text-right font-mono tabular-nums font-bold text-violet-600 dark:text-violet-400">
                        {ch.scoreBreakdown.overallScore}/100
                      </td>
                      <td className="py-3 px-2 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">
                        {formatNum(ch.observedMetrics.avgViews)}
                      </td>
                      <td className="py-3 pr-4 pl-2 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => onOpenChannelInAnalyzer(ch.id)}
                            className="px-2.5 py-1 rounded-md bg-slate-100 dark:bg-[#0c1021]/90 hover:bg-slate-200/80 dark:hover:bg-white/10 border border-slate-200 dark:border-slate-400/20 text-slate-700 dark:text-slate-200 font-semibold transition cursor-pointer"
                          >
                            Xem 8 tab (CI-03)
                          </button>
                          <a
                            href={ch.channelUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="p-1.5 text-slate-400 hover:text-blue-600"
                            title="Mở liên kết kênh"
                          >
                            <ExternalLink className="w-3.5 h-3.5" />
                          </a>
                          <button
                            type="button"
                            onClick={() => void handleRemoveChannelFromLibrary(ch.id)}
                            title="Gỡ khỏi thư viện"
                            className="p-1.5 text-slate-400 hover:text-rose-600 cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* TAB 2: Saved Reference Videos + Content Analyst AI Hook Breakdown */}
      {subTab === 'videos' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
          <div className="lg:col-span-5 glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 text-sm font-bold text-slate-900 dark:text-white">
              Video tham khảo ({filteredVideos.length})
            </div>
            {loading ? (
              <div className="p-6 text-center text-xs text-slate-500">Đang tải danh sách video...</div>
            ) : filteredVideos.length === 0 ? (
              <div className="p-8 text-center space-y-2 text-xs text-slate-500">
                <Film className="w-7 h-7 mx-auto text-slate-400" />
                <p>Chưa có video tham khảo nào. Dán link video ở thanh phía trên hoặc lưu trực tiếp từ CI-02 / CI-03.</p>
              </div>
            ) : (
              <div className="divide-y divide-slate-100 dark:divide-slate-800 max-h-[640px] overflow-y-auto">
                {filteredVideos.map((v) => {
                  const active = selectedVideo?.id === v.id;
                  return (
                    <div
                      key={v.id}
                      onClick={() => setSelectedVideoId(v.id)}
                      className={`p-3.5 cursor-pointer transition-colors ${
                        active
                          ? 'bg-violet-50/70 dark:bg-violet-500/10'
                          : 'hover:bg-slate-50 dark:hover:bg-slate-800/50'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="text-xs font-semibold text-slate-900 dark:text-white line-clamp-2">
                            {v.title}
                          </div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-1 flex flex-wrap items-center gap-1.5">
                            <span>{v.channelName}</span>
                            <span>·</span>
                            <span className="uppercase">{v.platform}</span>
                            <span>·</span>
                            <span className="font-mono tabular-nums">{formatNum(v.views)} views</span>
                            <span>·</span>
                            <span className="font-mono tabular-nums">{formatDuration(v.durationSec)}</span>
                            {v.hookAnalysis && (
                              <>
                                <span>·</span>
                                <span className="text-emerald-600 dark:text-emerald-400 font-medium">
                                  Đã phân tích Hook
                                </span>
                              </>
                            )}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleDeleteVideo(v.id);
                          }}
                          className="p-1 text-slate-400 hover:text-rose-600 cursor-pointer"
                          title="Xóa video"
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

          <div className="lg:col-span-7">
            {!selectedVideo ? (
              <div className="glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 p-10 text-center text-xs text-slate-500">
                Chọn một video tham khảo bên trái để xem chi tiết hoặc chạy phân tích Hook bằng Content Analyst AI.
              </div>
            ) : (
              <div className="glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 p-5 space-y-5">
                <div className="flex flex-wrap items-start justify-between gap-3 pb-4 border-b border-slate-200 dark:border-slate-800">
                  <div className="space-y-1 min-w-0 flex-1">
                    <h3 className="text-base font-bold text-slate-900 dark:text-white">
                      {selectedVideo.title}
                    </h3>
                    <div className="text-xs text-slate-500 dark:text-slate-400 flex flex-wrap items-center gap-2">
                      <span>{selectedVideo.channelName}</span>
                      <span>·</span>
                      <span className="uppercase">{selectedVideo.platform}</span>
                      <span>·</span>
                      <span className="font-mono tabular-nums">{formatNum(selectedVideo.views)} views</span>
                      <span>·</span>
                      <a
                        href={selectedVideo.videoUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-blue-600 dark:text-blue-400 hover:underline inline-flex items-center gap-1"
                      >
                        <span>Mở video gốc</span>
                        <ExternalLink className="w-3 h-3" />
                      </a>
                    </div>
                  </div>

                  <button
                    type="button"
                    disabled={analyzingHookId === selectedVideo.id}
                    onClick={() => void handleAnalyzeHook(selectedVideo)}
                    className="px-3.5 py-2 rounded-xl bg-violet-500/15 hover:bg-violet-500/25 border border-violet-400/35 disabled:opacity-60 text-violet-700 dark:text-violet-200 text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap transition cursor-pointer"
                  >
                    {analyzingHookId === selectedVideo.id ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Sparkles className="w-3.5 h-3.5" />
                    )}
                    <span>
                      {selectedVideo.hookAnalysis ? 'Phân tích lại Hook AI' : 'Phân tích Hook & Cấu trúc'}
                    </span>
                  </button>
                </div>

                {selectedVideo.notes && (
                  <p className="text-xs text-slate-600 dark:text-slate-300 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg px-3 py-2">
                    Ghi chú: {selectedVideo.notes}
                  </p>
                )}

                {!selectedVideo.hookAnalysis ? (
                  <div className="py-8 text-center space-y-2 text-xs text-slate-500">
                    <Sparkles className="w-7 h-7 mx-auto text-slate-400" />
                    <p>
                      Bấm <strong>Phân tích Hook & Cấu trúc</strong> để Content Analyst AI mổ xẻ 3 giây mở đầu, nhịp dựng, mẫu tiêu đề và đề xuất góc nội dung gốc mới.
                    </p>
                  </div>
                ) : (
                  <div className="space-y-4">
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                      <div className="p-3.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 space-y-1">
                        <div className="text-[11px] font-medium text-slate-500">Loại Hook & Cơ chế 3 giây đầu</div>
                        <div className="text-sm font-bold text-slate-900 dark:text-white">
                          {selectedVideo.hookAnalysis.hookType}
                        </div>
                        <p className="text-xs text-slate-700 dark:text-slate-300 leading-relaxed">
                          {selectedVideo.hookAnalysis.opening3SecMechanic}
                        </p>
                      </div>

                      <div className="p-3.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 space-y-1">
                        <div className="text-[11px] font-medium text-slate-500">Mẫu tiêu đề & Cảm xúc kích hoạt</div>
                        <div className="text-sm font-bold text-slate-900 dark:text-white">
                          {selectedVideo.hookAnalysis.titlePattern}
                        </div>
                        <p className="text-xs text-slate-600 dark:text-slate-400">
                          {selectedVideo.hookAnalysis.emotionalTriggers.join(' · ')}
                        </p>
                      </div>
                    </div>

                    <div className="space-y-2 text-xs text-slate-700 dark:text-slate-300">
                      <p>
                        <strong className="text-slate-900 dark:text-white">Cấu trúc kể chuyện:</strong>{' '}
                        {selectedVideo.hookAnalysis.storytellingArc}
                      </p>
                      <p>
                        <strong className="text-slate-900 dark:text-white">Nhịp dựng & Hình ảnh:</strong>{' '}
                        {selectedVideo.hookAnalysis.pacingAndVisualNotes}
                      </p>
                      <p className="text-slate-500 dark:text-slate-400">
                        <strong>Tuân thủ bản quyền:</strong> {selectedVideo.hookAnalysis.complianceNotes}
                      </p>
                    </div>

                    <div className="space-y-2 pt-3 border-t border-slate-200 dark:border-slate-800">
                      <div className="text-xs font-bold text-slate-900 dark:text-white">
                        Góc biến thể nội dung gốc (gửi thẳng sang Studio)
                      </div>
                      <div className="space-y-1.5">
                        {selectedVideo.hookAnalysis.reusableAdaptationAngles.map((angle, idx) => (
                          <div
                            key={idx}
                            className="flex items-center justify-between gap-2 p-2.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs"
                          >
                            <span className="text-slate-700 dark:text-slate-200">{angle}</span>
                            <button
                              type="button"
                              onClick={() =>
                                onOpenStudioWithIdea(
                                  `[Biến thể gốc từ cấu trúc Hook: ${selectedVideo.hookAnalysis?.hookType}] ${angle}`,
                                  selectedVideo.channelName
                                )
                              }
                              className="px-2.5 py-1 rounded-md bg-slate-100 dark:bg-[#0c1021]/90 hover:bg-slate-200/80 dark:hover:bg-white/10 border border-slate-200 dark:border-slate-400/20 text-slate-700 dark:text-slate-200 font-semibold inline-flex items-center gap-1 whitespace-nowrap shrink-0 transition cursor-pointer"
                            >
                              <Clapperboard className="w-3 h-3" />
                              <span>Studio</span>
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>

                    {projects.length > 0 && (
                      <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-200 dark:border-slate-800">
                        <select
                          value={memoryProjectId}
                          onChange={(e) => setMemoryProjectId(e.target.value)}
                          className="px-2.5 py-1.5 rounded-lg text-xs bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 max-w-[200px]"
                        >
                          {projects.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.name}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          onClick={() => void handlePushVideoToMemory(selectedVideo.id)}
                          className="px-3 py-1.5 rounded-lg bg-violet-500/15 hover:bg-violet-500/25 border border-violet-400/35 text-violet-700 dark:text-violet-200 text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap transition cursor-pointer"
                        >
                          <Brain className="w-3.5 h-3.5" />
                          <span>Lưu vào Trí nhớ Dự án</span>
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
