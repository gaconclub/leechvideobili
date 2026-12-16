import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  FileText,
  Globe,
  Hash,
  History,
  Languages,
  Lightbulb,
  Loader2,
  Plus,
  RefreshCw,
  Settings,
  Share2,
  SlidersHorizontal,
  Sparkles,
  Tag,
  Trash2,
  Video,
  Wand2,
  Youtube,
  Zap,
} from 'lucide-react';
import type { QueueVideoItem } from '../types/bilibili';
import {
  COPYWRITER_LANGUAGES,
  COPYWRITER_PLATFORMS,
  COPYWRITER_TONES,
  type CopywriterLanguageCode,
  type CopywriterPlatformId,
  type CopywriterToneId,
  type DetectedLanguageInfo,
  type VideoCopywriterHistoryItem,
  type VideoCopywriterPlatformResult,
  type VideoCopywriterResponse,
} from '../types/videoCopywriter';

const HISTORY_STORAGE_KEY = 'gaconpro_video_copywriter_history_v1';
const MAX_HISTORY_ITEMS = 20;

interface VideoCopywriterPanelProps {
  queueVideos?: QueueVideoItem[];
  onOpenSettings?: () => void;
}

const SAMPLE_PROMPTS: { label: string; langTag: string; text: string }[] = [
  {
    label: 'Mẹo nấu ăn (Tiếng Trung)',
    langTag: 'ZH',
    text: '3分钟学会超简单鸡蛋炒饭，粒粒分明不粘锅的秘诀，厨房小白也能一次成功',
  },
  {
    label: 'Review công nghệ (Tiếng Anh)',
    langTag: 'EN',
    text: 'I tested a $25 budget microphone vs a $400 studio mic for 30 days — the results surprised me',
  },
  {
    label: 'Du lịch / Vlog (Tiếng Nhật)',
    langTag: 'JA',
    text: '東京の隠れた絶品ラーメン店5選！地元民しか知らない本当におすすめの名店',
  },
  {
    label: 'Mẹo đời sống (Tiếng Indo)',
    langTag: 'ID',
    text: 'Cara mudah membersihkan panci gosong cuma pakai 2 bahan dapur dalam 5 menit',
  },
  {
    label: 'Kinh doanh / Viral (Tiếng Việt)',
    langTag: 'VI',
    text: '5 sai lầm khiến video ngắn mãi lẹt đẹt dưới 200 view và cách sửa ngay trong 1 ngày',
  },
];

function getPlatformIcon(platform: CopywriterPlatformId) {
  switch (platform) {
    case 'youtube':
      return <Youtube className="w-4 h-4 text-rose-500" />;
    case 'youtube_shorts':
      return <Zap className="w-4 h-4 text-red-500" />;
    case 'tiktok':
      return <Video className="w-4 h-4 text-cyan-500 dark:text-cyan-400" />;
    case 'facebook':
      return <Share2 className="w-4 h-4 text-blue-600 dark:text-blue-400" />;
  }
}

function getPlatformMeta(platform: CopywriterPlatformId) {
  return COPYWRITER_PLATFORMS.find((p) => p.id === platform) || COPYWRITER_PLATFORMS[0];
}

function formatHistoryTime(iso: string): string {
  try {
    const d = new Date(iso);
    return d.toLocaleString('vi-VN', {
      hour: '2-digit',
      minute: '2-digit',
      day: '2-digit',
      month: '2-digit',
    });
  } catch {
    return '';
  }
}

export const VideoCopywriterPanel: React.FC<VideoCopywriterPanelProps> = ({
  queueVideos = [],
  onOpenSettings,
}) => {
  const [inputText, setInputText] = useState('');
  const [extraNotes, setExtraNotes] = useState('');
  const [channelStyle, setChannelStyle] = useState('');
  const [showAdvanced, setShowAdvanced] = useState(false);

  const [outputLanguage, setOutputLanguage] = useState<CopywriterLanguageCode>('vi');
  const [selectedPlatforms, setSelectedPlatforms] = useState<CopywriterPlatformId[]>([
    'youtube',
    'tiktok',
    'facebook',
  ]);
  const [tone, setTone] = useState<CopywriterToneId>('viral');
  const [titleCount, setTitleCount] = useState<number>(4);
  const [includeEmoji, setIncludeEmoji] = useState<boolean>(true);
  const [includeCta, setIncludeCta] = useState<boolean>(true);

  const [liveDetected, setLiveDetected] = useState<DetectedLanguageInfo | null>(null);
  const [isDetecting, setIsDetecting] = useState(false);

  const [isGenerating, setIsGenerating] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [response, setResponse] = useState<VideoCopywriterResponse | null>(null);
  const [activeResultPlatform, setActiveResultPlatform] = useState<CopywriterPlatformId>('youtube');

  // Per-platform interactive edits (selected title index, edited description, excluded hashtags, custom hashtags)
  const [selectedTitleIdxByPlatform, setSelectedTitleIdxByPlatform] = useState<
    Partial<Record<CopywriterPlatformId, number>>
  >({});
  const [editedDescByPlatform, setEditedDescByPlatform] = useState<
    Partial<Record<CopywriterPlatformId, string>>
  >({});
  const [excludedTagsByPlatform, setExcludedTagsByPlatform] = useState<
    Partial<Record<CopywriterPlatformId, string[]>>
  >({});
  const [customTagsByPlatform, setCustomTagsByPlatform] = useState<
    Partial<Record<CopywriterPlatformId, string[]>>
  >({});
  const [newTagDraft, setNewTagDraft] = useState('');

  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const [history, setHistory] = useState<VideoCopywriterHistoryItem[]>(() => {
    try {
      const raw = localStorage.getItem(HISTORY_STORAGE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.slice(0, MAX_HISTORY_ITEMS) : [];
    } catch {
      return [];
    }
  });

  const copyTimeoutRef = useRef<number | null>(null);

  const priorityLanguages = useMemo(
    () => COPYWRITER_LANGUAGES.filter((l) => l.priority),
    []
  );
  const secondaryLanguages = useMemo(
    () => COPYWRITER_LANGUAGES.filter((l) => !l.priority),
    []
  );

  // Persist local history
  useEffect(() => {
    try {
      localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(history.slice(0, MAX_HISTORY_ITEMS)));
    } catch {
      // ignore storage quota
    }
  }, [history]);

  // Instant debounced auto language detection while typing
  useEffect(() => {
    const trimmed = inputText.trim();
    if (!trimmed) {
      setLiveDetected(null);
      setIsDetecting(false);
      return;
    }

    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      setIsDetecting(true);
      try {
        const res = await fetch('/api/studio/copywriter/detect-language', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: trimmed }),
          signal: controller.signal,
        });
        if (!res.ok) return;
        const data = await res.json();
        if (data?.detected) {
          setLiveDetected(data.detected);
        }
      } catch {
        // ignore abort/transient errors
      } finally {
        setIsDetecting(false);
      }
    }, 260);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [inputText]);

  const copyText = useCallback(async (text: string, key: string) => {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const el = document.createElement('textarea');
      el.value = text;
      el.style.position = 'fixed';
      el.style.opacity = '0';
      document.body.appendChild(el);
      el.select();
      document.execCommand('copy');
      document.body.removeChild(el);
    }
    setCopiedKey(key);
    if (copyTimeoutRef.current) window.clearTimeout(copyTimeoutRef.current);
    copyTimeoutRef.current = window.setTimeout(() => setCopiedKey(null), 1800);
  }, []);

  const togglePlatform = useCallback((id: CopywriterPlatformId) => {
    setSelectedPlatforms((prev) => {
      if (prev.includes(id)) {
        if (prev.length === 1) return prev; // Keep at least 1 platform
        return prev.filter((p) => p !== id);
      }
      const order: CopywriterPlatformId[] = ['youtube', 'youtube_shorts', 'tiktok', 'facebook'];
      return order.filter((p) => prev.includes(p) || p === id);
    });
  }, []);

  const selectAllPlatforms = useCallback(() => {
    setSelectedPlatforms(['youtube', 'youtube_shorts', 'tiktok', 'facebook']);
  }, []);

  const hydrateResultState = useCallback((resData: VideoCopywriterResponse) => {
    setResponse(resData);
    const firstPlatform = resData.results[0]?.platform || 'youtube';
    setActiveResultPlatform(firstPlatform);
    const descMap: Partial<Record<CopywriterPlatformId, string>> = {};
    const titleIdxMap: Partial<Record<CopywriterPlatformId, number>> = {};
    for (const r of resData.results) {
      descMap[r.platform] = r.description;
      titleIdxMap[r.platform] = 0;
    }
    setEditedDescByPlatform(descMap);
    setSelectedTitleIdxByPlatform(titleIdxMap);
    setExcludedTagsByPlatform({});
    setCustomTagsByPlatform({});
    setNewTagDraft('');
  }, []);

  const handleGenerate = useCallback(async () => {
    const trimmed = inputText.trim();
    if (!trimmed) {
      setErrorMsg('Vui lòng nhập tiêu đề gốc hoặc ý tưởng/gợi ý video trước khi sáng tạo.');
      return;
    }
    if (selectedPlatforms.length === 0) {
      setErrorMsg('Vui lòng chọn ít nhất một nền tảng đăng tải.');
      return;
    }

    setErrorMsg('');
    setIsGenerating(true);

    try {
      const res = await fetch('/api/studio/copywriter/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          inputText: trimmed,
          extraNotes: extraNotes.trim() || undefined,
          channelStyle: channelStyle.trim() || undefined,
          outputLanguage,
          platforms: selectedPlatforms,
          tone,
          titleCount,
          includeEmoji,
          includeCta,
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) {
        throw new Error(data?.error || `Máy chủ trả về lỗi (HTTP ${res.status})`);
      }

      const typedRes = data as VideoCopywriterResponse;
      hydrateResultState(typedRes);
      setLiveDetected(typedRes.detectedLanguage);

      const newHistoryItem: VideoCopywriterHistoryItem = {
        id: `cw_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        createdAt: typedRes.generatedAt,
        inputText: trimmed,
        extraNotes: extraNotes.trim() || undefined,
        outputLanguage,
        platforms: [...selectedPlatforms],
        tone,
        response: typedRes,
      };
      setHistory((prev) => [newHistoryItem, ...prev].slice(0, MAX_HISTORY_ITEMS));
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể kết nối máy chủ tạo nội dung. Vui lòng thử lại.');
    } finally {
      setIsGenerating(false);
    }
  }, [
    inputText,
    extraNotes,
    channelStyle,
    outputLanguage,
    selectedPlatforms,
    tone,
    titleCount,
    includeEmoji,
    includeCta,
    hydrateResultState,
  ]);

  const activeResult: VideoCopywriterPlatformResult | null = useMemo(() => {
    if (!response || response.results.length === 0) return null;
    return (
      response.results.find((r) => r.platform === activeResultPlatform) ||
      response.results[0]
    );
  }, [response, activeResultPlatform]);

  const activePlatformHashtags = useMemo(() => {
    if (!activeResult) return { all: [] as string[], active: [] as string[] };
    const custom = customTagsByPlatform[activeResult.platform] || [];
    const excluded = new Set(excludedTagsByPlatform[activeResult.platform] || []);
    const merged: string[] = [];
    const seen = new Set<string>();
    for (const tag of [...activeResult.hashtags, ...custom]) {
      const k = tag.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      merged.push(tag);
    }
    return {
      all: merged,
      active: merged.filter((t) => !excluded.has(t)),
    };
  }, [activeResult, customTagsByPlatform, excludedTagsByPlatform]);

  const toggleHashtagActive = useCallback(
    (platform: CopywriterPlatformId, tag: string) => {
      setExcludedTagsByPlatform((prev) => {
        const list = prev[platform] || [];
        const exists = list.includes(tag);
        return {
          ...prev,
          [platform]: exists ? list.filter((t) => t !== tag) : [...list, tag],
        };
      });
    },
    []
  );

  const handleAddCustomHashtag = useCallback(
    (e: React.FormEvent) => {
      e.preventDefault();
      if (!activeResult) return;
      const cleaned = newTagDraft
        .trim()
        .replace(/^#+/, '')
        .replace(/\s+/g, '')
        .replace(/[.,!?;:"'()[\]{}]/g, '');
      if (!cleaned) return;
      const formatted = `#${cleaned}`;
      setCustomTagsByPlatform((prev) => {
        const existing = prev[activeResult.platform] || [];
        if (existing.some((t) => t.toLowerCase() === formatted.toLowerCase())) return prev;
        return {
          ...prev,
          [activeResult.platform]: [...existing, formatted],
        };
      });
      setNewTagDraft('');
    },
    [activeResult, newTagDraft]
  );

  const handleCopyFullBundle = useCallback(() => {
    if (!activeResult) return;
    const chosenIdx = selectedTitleIdxByPlatform[activeResult.platform] ?? 0;
    const chosenTitle = activeResult.titles[chosenIdx]?.text || activeResult.titles[0]?.text || '';
    const desc = editedDescByPlatform[activeResult.platform] ?? activeResult.description;
    const tagsStr = activePlatformHashtags.active.join(' ');
    const sections = [chosenTitle, desc, tagsStr].filter(Boolean);
    copyText(sections.join('\n\n'), `bundle_${activeResult.platform}`);
  }, [activeResult, selectedTitleIdxByPlatform, editedDescByPlatform, activePlatformHashtags.active, copyText]);

  const handleLoadHistoryItem = useCallback(
    (item: VideoCopywriterHistoryItem) => {
      setInputText(item.inputText);
      setExtraNotes(item.extraNotes || '');
      setOutputLanguage(item.outputLanguage);
      setSelectedPlatforms(item.platforms);
      setTone(item.tone);
      setLiveDetected(item.response.detectedLanguage);
      hydrateResultState(item.response);
      setShowHistory(false);
    },
    [hydrateResultState]
  );

  const handleDeleteHistoryItem = useCallback((id: string) => {
    setHistory((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const uniqueQueueVideos = useMemo(() => {
    const seen = new Set<string>();
    const out: QueueVideoItem[] = [];
    for (const v of queueVideos) {
      const t = (v.title || '').trim();
      if (!t || seen.has(t)) continue;
      seen.add(t);
      out.push(v);
      if (out.length >= 15) break;
    }
    return out;
  }, [queueVideos]);

  const activePlatformMeta = activeResult ? getPlatformMeta(activeResult.platform) : null;
  const activeSelectedTitleIdx = activeResult
    ? selectedTitleIdxByPlatform[activeResult.platform] ?? 0
    : 0;
  const activeDescription = activeResult
    ? editedDescByPlatform[activeResult.platform] ?? activeResult.description
    : '';

  return (
    <div className="space-y-5">
      {/* Header Banner */}
      <div className="glass-card rounded-2xl p-5 flex flex-wrap items-center justify-between gap-4 border border-slate-200/80 dark:border-slate-400/15">
        <div className="flex items-start gap-3.5">
          <div className="w-11 h-11 rounded-2xl bg-gradient-to-br from-violet-600 via-indigo-600 to-cyan-500 flex items-center justify-center shadow-lg shadow-violet-500/25 shrink-0">
            <Wand2 className="w-5 h-5 text-white" />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-lg sm:text-xl font-bold text-slate-900 dark:text-white tracking-tight">
                Sáng tạo Tiêu đề, Mô tả &amp; Hashtag Video
              </h1>
              <span className="text-[11px] font-semibold px-2 py-0.5 rounded-md bg-violet-500/15 text-violet-700 dark:text-violet-300 border border-violet-500/25">
                Đa nền tảng · Đa ngôn ngữ
              </span>
              <span className="text-[11px] font-semibold px-2 py-0.5 rounded-md bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 border border-cyan-500/25">
                AI Muse (muse-spark)
              </span>
            </div>
            <p className="text-xs sm:text-sm text-slate-500 dark:text-slate-400 mt-0.5">
              Tự động nhận diện ngôn ngữ gốc, tối ưu tiêu đề hút view, mô tả chuẩn thuật toán và bộ hashtag cho YouTube, TikTok, Facebook bằng AI Muse.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setShowHistory((v) => !v)}
            className={`px-3 py-2 rounded-xl text-xs font-semibold border transition flex items-center gap-1.5 cursor-pointer ${
              showHistory
                ? 'bg-violet-600 text-white border-violet-500 shadow-sm'
                : 'bg-slate-100 dark:bg-[#0c1021]/85 text-slate-700 dark:text-slate-200 border-slate-200 dark:border-slate-400/20 hover:bg-slate-200/70 dark:hover:bg-white/10'
            }`}
          >
            <History className="w-3.5 h-3.5" />
            <span>Lịch sử ({history.length})</span>
          </button>
          {onOpenSettings && (
            <button
              type="button"
              onClick={onOpenSettings}
              className="px-3 py-2 rounded-xl text-xs font-medium bg-slate-100 dark:bg-[#0c1021]/85 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-400/20 hover:bg-slate-200/70 dark:hover:bg-white/10 transition flex items-center gap-1.5 cursor-pointer"
              title="Cấu hình AI Muse (Muse2API)"
            >
              <Settings className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Cấu hình AI Muse</span>
            </button>
          )}
        </div>
      </div>

      {/* Optional History Drawer */}
      {showHistory && (
        <div className="glass-card rounded-2xl p-4 border border-violet-500/25">
          <div className="flex items-center justify-between mb-3">
            <div className="flex items-center gap-2">
              <Clock className="w-4 h-4 text-violet-500" />
              <h2 className="text-sm font-bold text-slate-900 dark:text-white">
                Lịch sử sáng tạo gần đây ({history.length})
              </h2>
            </div>
            {history.length > 0 && (
              <button
                type="button"
                onClick={() => setHistory([])}
                className="text-xs text-rose-500 hover:text-rose-600 dark:hover:text-rose-400 font-medium flex items-center gap-1 cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                Xóa tất cả
              </button>
            )}
          </div>
          {history.length === 0 ? (
            <p className="text-xs text-slate-500 dark:text-slate-400 py-4 text-center">
              Chưa có lịch sử nào. Kết quả tạo thành công sẽ được lưu tự động tại đây.
            </p>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-2.5 max-h-64 overflow-y-auto pr-1">
              {history.map((item) => (
                <div
                  key={item.id}
                  className="rounded-xl p-3 bg-slate-50/90 dark:bg-[#0c1021]/85 border border-slate-200/80 dark:border-slate-400/15 hover:border-violet-500/40 transition flex flex-col justify-between gap-2"
                >
                  <button
                    type="button"
                    onClick={() => handleLoadHistoryItem(item)}
                    className="text-left cursor-pointer"
                  >
                    <p className="text-xs font-semibold text-slate-800 dark:text-slate-100 line-clamp-2">
                      {item.inputText}
                    </p>
                    <div className="flex flex-wrap items-center gap-1.5 mt-2 text-[10px]">
                      <span className="px-1.5 py-0.5 rounded bg-violet-500/15 text-violet-700 dark:text-violet-300 font-semibold">
                        {item.response.detectedLanguage.name} → {item.response.resolvedOutputLanguage.name}
                      </span>
                      <span className="text-slate-500 dark:text-slate-400">
                        {item.platforms.length} nền tảng · {formatHistoryTime(item.createdAt)}
                      </span>
                    </div>
                  </button>
                  <div className="flex items-center justify-end gap-2 pt-1 border-t border-slate-200/60 dark:border-white/5">
                    <button
                      type="button"
                      onClick={() => handleLoadHistoryItem(item)}
                      className="text-[11px] font-semibold text-violet-600 dark:text-violet-300 hover:underline cursor-pointer"
                    >
                      Mở lại
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDeleteHistoryItem(item.id)}
                      className="text-[11px] text-slate-400 hover:text-rose-500 cursor-pointer"
                      title="Xóa mục này"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Main 2-column Workspace */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start">
        {/* LEFT COLUMN: Input & Configuration */}
        <div className="xl:col-span-5 space-y-4">
          {/* 1. Original Title / Idea Input */}
          <div className="glass-card rounded-2xl p-4 sm:p-5 space-y-3.5 border border-slate-200/80 dark:border-slate-400/15">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label
                htmlFor="copywriter-input"
                className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2"
              >
                <FileText className="w-4 h-4 text-violet-500" />
                <span>Tiêu đề gốc hoặc ý tưởng video</span>
              </label>

              {/* Live auto-detected language badge */}
              <div className="flex items-center gap-1.5 text-[11px]">
                {isDetecting ? (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-100 dark:bg-white/5 text-slate-500 dark:text-slate-400">
                    <Loader2 className="w-3 h-3 animate-spin" />
                    Đang nhận diện...
                  </span>
                ) : liveDetected ? (
                  <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25 font-semibold">
                    <Languages className="w-3 h-3" />
                    <span>
                      Nhận diện: {liveDetected.name} ({liveDetected.code.toUpperCase()})
                    </span>
                  </span>
                ) : (
                  <span className="text-slate-400 dark:text-slate-500">
                    Tự động nhận diện ngôn ngữ
                  </span>
                )}
              </div>
            </div>

            <textarea
              id="copywriter-input"
              rows={4}
              value={inputText}
              onChange={(e) => setInputText(e.target.value)}
              placeholder="Dán tiêu đề gốc (tiếng Trung, Anh, Nhật, Indo, Pháp, Việt...) hoặc mô tả ngắn nội dung video bạn muốn đăng..."
              className="w-full rounded-xl bg-slate-50/90 dark:bg-[#0c1021]/90 border border-slate-200 dark:border-slate-400/20 focus:border-violet-500 focus:ring-2 focus:ring-violet-500/20 px-3.5 py-3 text-sm text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none resize-y"
            />

            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-slate-400">
              <span>{inputText.length} / 4000 ký tự</span>
              <div className="flex items-center gap-2">
                {inputText && (
                  <button
                    type="button"
                    onClick={() => {
                      setInputText('');
                      setLiveDetected(null);
                    }}
                    className="text-slate-400 hover:text-rose-500 transition cursor-pointer"
                  >
                    Xóa nội dung
                  </button>
                )}
              </div>
            </div>

            {/* Quick pick from Download Queue */}
            {uniqueQueueVideos.length > 0 && (
              <div className="pt-2 border-t border-slate-200/70 dark:border-white/10">
                <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1.5">
                  Lấy nhanh tiêu đề từ Hàng chờ tải ({uniqueQueueVideos.length} video)
                </label>
                <select
                  defaultValue=""
                  onChange={(e) => {
                    if (e.target.value) {
                      setInputText(e.target.value);
                      e.target.value = '';
                    }
                  }}
                  className="w-full rounded-xl bg-slate-100/90 dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/20 px-3 py-2 text-xs text-slate-800 dark:text-slate-200 focus:outline-none focus:border-violet-500"
                >
                  <option value="">-- Chọn 1 video trong hàng chờ để nạp tiêu đề --</option>
                  {uniqueQueueVideos.map((v) => (
                    <option key={v.id} value={v.title}>
                      {v.title.length > 85 ? `${v.title.slice(0, 85)}…` : v.title}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {/* Quick Sample Chips */}
            <div className="pt-2 border-t border-slate-200/70 dark:border-white/10">
              <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1.5">
                Thử nhanh với mẫu đa ngôn ngữ:
              </div>
              <div className="flex flex-wrap gap-1.5">
                {SAMPLE_PROMPTS.map((sample) => (
                  <button
                    key={sample.label}
                    type="button"
                    onClick={() => setInputText(sample.text)}
                    className="px-2.5 py-1 rounded-lg text-[11px] font-medium bg-slate-100 dark:bg-white/5 hover:bg-violet-500/15 hover:text-violet-700 dark:hover:text-violet-300 text-slate-600 dark:text-slate-300 border border-slate-200/80 dark:border-white/10 transition cursor-pointer"
                  >
                    <span className="font-bold mr-1 text-violet-600 dark:text-violet-400">
                      {sample.langTag}
                    </span>
                    {sample.label.split(' (')[0]}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* 2. Output Language Selector */}
          <div className="glass-card rounded-2xl p-4 sm:p-5 space-y-3 border border-slate-200/80 dark:border-slate-400/15">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-sm font-bold text-slate-900 dark:text-white">
                <Globe className="w-4 h-4 text-cyan-500" />
                <span>Ngôn ngữ đầu ra (Ưu tiên)</span>
              </div>
              <button
                type="button"
                onClick={() => setOutputLanguage('auto_same')}
                className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border transition cursor-pointer ${
                  outputLanguage === 'auto_same'
                    ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/40'
                    : 'bg-slate-100 dark:bg-white/5 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-white/10 hover:border-emerald-500/40'
                }`}
              >
                Theo ngôn ngữ gốc
              </button>
            </div>

            {/* 6 Priority Languages Grid */}
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
              {priorityLanguages.map((lang) => {
                const active = outputLanguage === lang.code;
                return (
                  <button
                    key={lang.code}
                    type="button"
                    onClick={() => setOutputLanguage(lang.code)}
                    className={`px-3 py-2.5 rounded-xl border text-left transition cursor-pointer flex items-center justify-between gap-2 ${
                      active
                        ? 'bg-violet-600 text-white border-violet-500 shadow-md shadow-violet-500/20'
                        : 'bg-slate-50/90 dark:bg-[#0c1021]/85 text-slate-800 dark:text-slate-200 border-slate-200 dark:border-slate-400/20 hover:border-violet-500/40'
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-bold truncate">{lang.label}</div>
                      <div
                        className={`text-[10px] truncate ${
                          active ? 'text-violet-100' : 'text-slate-500 dark:text-slate-400'
                        }`}
                      >
                        {lang.nativeLabel}
                      </div>
                    </div>
                    <span
                      className={`text-[10px] font-mono font-bold px-1.5 py-0.5 rounded shrink-0 ${
                        active
                          ? 'bg-white/20 text-white'
                          : 'bg-slate-200/80 dark:bg-white/10 text-slate-600 dark:text-slate-300'
                      }`}
                    >
                      {lang.shortCode}
                    </span>
                  </button>
                );
              })}
            </div>

            {/* Extra Languages */}
            <div className="flex flex-wrap items-center gap-1.5 pt-1">
              <span className="text-[11px] text-slate-500 dark:text-slate-400 mr-1">
                Ngôn ngữ khác:
              </span>
              {secondaryLanguages.map((lang) => {
                const active = outputLanguage === lang.code;
                return (
                  <button
                    key={lang.code}
                    type="button"
                    onClick={() => setOutputLanguage(lang.code)}
                    className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border transition cursor-pointer ${
                      active
                        ? 'bg-violet-600 text-white border-violet-500'
                        : 'bg-slate-100 dark:bg-white/5 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-white/10 hover:border-violet-500/40'
                    }`}
                  >
                    {lang.label} ({lang.shortCode})
                  </button>
                );
              })}
            </div>
          </div>

          {/* 3. Platform & Tone Configuration */}
          <div className="glass-card rounded-2xl p-4 sm:p-5 space-y-4 border border-slate-200/80 dark:border-slate-400/15">
            {/* Platforms */}
            <div className="space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
                  <Sparkles className="w-4 h-4 text-amber-500" />
                  <span>Nền tảng tối ưu ({selectedPlatforms.length})</span>
                </span>
                <button
                  type="button"
                  onClick={selectAllPlatforms}
                  className="text-[11px] font-semibold text-violet-600 dark:text-violet-300 hover:underline cursor-pointer"
                >
                  Chọn tất cả
                </button>
              </div>
              <div className="grid grid-cols-2 gap-2">
                {COPYWRITER_PLATFORMS.map((plat) => {
                  const active = selectedPlatforms.includes(plat.id);
                  return (
                    <button
                      key={plat.id}
                      type="button"
                      onClick={() => togglePlatform(plat.id)}
                      className={`p-3 rounded-xl border text-left transition cursor-pointer flex items-start gap-2.5 ${
                        active
                          ? 'bg-violet-500/12 dark:bg-violet-500/20 border-violet-500/50 text-slate-900 dark:text-white'
                          : 'bg-slate-50/80 dark:bg-[#0c1021]/75 border-slate-200 dark:border-slate-400/15 text-slate-600 dark:text-slate-400 hover:border-slate-300 dark:hover:border-white/25'
                      }`}
                    >
                      <div className="mt-0.5 shrink-0">{getPlatformIcon(plat.id)}</div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-1">
                          <span className="text-xs font-bold truncate">{plat.shortName}</span>
                          {active && (
                            <CheckCircle2 className="w-3.5 h-3.5 text-violet-600 dark:text-violet-400 shrink-0" />
                          )}
                        </div>
                        <div className="text-[10px] text-slate-500 dark:text-slate-400 truncate mt-0.5">
                          {plat.hashtagHint}
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Tone */}
            <div className="space-y-2">
              <span className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                Phong cách viết
              </span>
              <div className="grid grid-cols-2 gap-2">
                {COPYWRITER_TONES.map((t) => {
                  const active = tone === t.id;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => setTone(t.id)}
                      title={t.description}
                      className={`px-3 py-2 rounded-xl border text-left transition cursor-pointer ${
                        active
                          ? 'bg-indigo-600/15 dark:bg-indigo-500/25 border-indigo-500/50 text-indigo-800 dark:text-indigo-200 font-semibold'
                          : 'bg-slate-50/80 dark:bg-[#0c1021]/75 border-slate-200 dark:border-slate-400/15 text-slate-700 dark:text-slate-300 hover:border-slate-300 dark:hover:border-white/25'
                      }`}
                    >
                      <div className="text-xs font-semibold truncate">{t.label}</div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Advanced Options Toggle */}
            <div className="pt-2 border-t border-slate-200/70 dark:border-white/10">
              <button
                type="button"
                onClick={() => setShowAdvanced((v) => !v)}
                className="w-full flex items-center justify-between text-xs font-semibold text-slate-600 dark:text-slate-300 hover:text-violet-600 dark:hover:text-violet-300 cursor-pointer"
              >
                <span className="flex items-center gap-1.5">
                  <SlidersHorizontal className="w-3.5 h-3.5" />
                  Tùy chỉnh nâng cao (Ghi chú, CTA, Emoji, số tiêu đề)
                </span>
                <span>{showAdvanced ? 'Thu gọn' : 'Mở rộng'}</span>
              </button>

              {showAdvanced && (
                <div className="mt-3 space-y-3">
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1">
                      Ghi chú thêm / Từ khóa bắt buộc / Link CTA
                    </label>
                    <input
                      type="text"
                      value={extraNotes}
                      onChange={(e) => setExtraNotes(e.target.value)}
                      placeholder="VD: Nhấn mạnh chi phí dưới 100k, nhắc khán giả tải tài liệu ở bình luận..."
                      className="w-full rounded-xl bg-slate-50 dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/20 px-3 py-2 text-xs text-slate-900 dark:text-white focus:outline-none focus:border-violet-500"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1">
                      Phong cách kênh / Thương hiệu (Tùy chọn)
                    </label>
                    <input
                      type="text"
                      value={channelStyle}
                      onChange={(e) => setChannelStyle(e.target.value)}
                      placeholder="VD: Kênh review công nghệ thực tế, xưng mình - các bạn..."
                      className="w-full rounded-xl bg-slate-50 dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/20 px-3 py-2 text-xs text-slate-900 dark:text-white focus:outline-none focus:border-violet-500"
                    />
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                    <div className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300">
                      <span>Số tiêu đề / nền tảng:</span>
                      <select
                        value={titleCount}
                        onChange={(e) => setTitleCount(Number(e.target.value))}
                        className="rounded-lg bg-slate-100 dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/20 px-2 py-1 text-xs font-semibold"
                      >
                        {[3, 4, 5, 6].map((n) => (
                          <option key={n} value={n}>
                            {n} phương án
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="flex items-center gap-4 text-xs">
                      <label className="flex items-center gap-1.5 cursor-pointer text-slate-700 dark:text-slate-300">
                        <input
                          type="checkbox"
                          checked={includeEmoji}
                          onChange={(e) => setIncludeEmoji(e.target.checked)}
                          className="rounded border-slate-300 text-violet-600 focus:ring-violet-500"
                        />
                        <span>Dùng Emoji</span>
                      </label>
                      <label className="flex items-center gap-1.5 cursor-pointer text-slate-700 dark:text-slate-300">
                        <input
                          type="checkbox"
                          checked={includeCta}
                          onChange={(e) => setIncludeCta(e.target.checked)}
                          className="rounded border-slate-300 text-violet-600 focus:ring-violet-500"
                        />
                        <span>Kèm kêu gọi CTA</span>
                      </label>
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* Error Banner */}
            {errorMsg && (
              <div className="rounded-xl p-3 bg-rose-500/10 border border-rose-500/30 text-rose-700 dark:text-rose-300 text-xs flex items-start gap-2">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <div className="flex-1 space-y-1.5">
                  <p>{errorMsg}</p>
                  {onOpenSettings &&
                    (errorMsg.includes('Muse') ||
                      errorMsg.includes('API') ||
                      errorMsg.includes('Cài đặt')) && (
                      <button
                        type="button"
                        onClick={onOpenSettings}
                        className="text-xs font-bold underline cursor-pointer"
                      >
                        Mở Cài đặt AI Muse (Muse2API) →
                      </button>
                    )}
                </div>
              </div>
            )}

            {/* Primary CTA Button */}
            <button
              type="button"
              onClick={handleGenerate}
              disabled={isGenerating || !inputText.trim()}
              className="w-full py-3 px-4 rounded-xl bg-gradient-to-r from-violet-600 via-indigo-600 to-cyan-500 hover:brightness-110 disabled:opacity-50 text-white font-bold text-sm shadow-lg shadow-violet-500/25 transition flex items-center justify-center gap-2 cursor-pointer"
            >
              {isGenerating ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Đang sáng tạo cho {selectedPlatforms.length} nền tảng...</span>
                </>
              ) : (
                <>
                  <Wand2 className="w-4 h-4" />
                  <span>Sáng tạo Tiêu đề, Mô tả &amp; Hashtag</span>
                </>
              )}
            </button>
          </div>
        </div>

        {/* RIGHT COLUMN: Generated Output */}
        <div className="xl:col-span-7 space-y-4">
          {!response && !isGenerating && (
            <div className="glass-card rounded-2xl p-8 sm:p-12 border border-slate-200/80 dark:border-slate-400/15 text-center space-y-4">
              <div className="w-14 h-14 mx-auto rounded-2xl bg-violet-500/10 dark:bg-violet-500/20 border border-violet-500/25 flex items-center justify-center">
                <Sparkles className="w-7 h-7 text-violet-600 dark:text-violet-300" />
              </div>
              <div className="max-w-md mx-auto space-y-1.5">
                <h2 className="text-base font-bold text-slate-900 dark:text-white">
                  Sẵn sàng sáng tạo bộ nội dung chuẩn thuật toán
                </h2>
                <p className="text-xs sm:text-sm text-slate-500 dark:text-slate-400">
                  Nhập tiêu đề gốc hoặc ý tưởng ở khung bên trái, chọn ngôn ngữ đầu ra (Việt, Anh, Trung, Indo, Pháp, Nhật...) và các nền tảng bạn muốn đăng.
                </p>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 max-w-xl mx-auto pt-2 text-left">
                <div className="rounded-xl p-3 bg-slate-50 dark:bg-[#0c1021]/80 border border-slate-200/80 dark:border-white/10">
                  <div className="text-xs font-bold text-slate-800 dark:text-slate-100">
                    1. Tự nhận diện ngôn ngữ
                  </div>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
                    Dán tiêu đề tiếng Trung, Anh, Nhật, Indo hay Pháp đều tự động nhận diện chuẩn xác.
                  </p>
                </div>
                <div className="rounded-xl p-3 bg-slate-50 dark:bg-[#0c1021]/80 border border-slate-200/80 dark:border-white/10">
                  <div className="text-xs font-bold text-slate-800 dark:text-slate-100">
                    2. Chuẩn từng nền tảng
                  </div>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
                    YouTube chuẩn SEO, TikTok mở đầu hút mắt, Facebook kích thích bình luận.
                  </p>
                </div>
                <div className="rounded-xl p-3 bg-slate-50 dark:bg-[#0c1021]/80 border border-slate-200/80 dark:border-white/10">
                  <div className="text-xs font-bold text-slate-800 dark:text-slate-100">
                    3. Chỉnh &amp; Sao chép 1 chạm
                  </div>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
                    Chọn tiêu đề ưng ý, bật/tắt từng hashtag và sao chép trọn bộ đăng ngay.
                  </p>
                </div>
              </div>
            </div>
          )}

          {isGenerating && (
            <div className="glass-card rounded-2xl p-10 border border-violet-500/30 text-center space-y-3">
              <Loader2 className="w-8 h-8 animate-spin text-violet-500 mx-auto" />
              <div className="text-sm font-bold text-slate-900 dark:text-white">
                AI Muse đang phân tích ngôn ngữ &amp; tối ưu nội dung cho {selectedPlatforms.length} nền tảng...
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Đang tạo nhiều phương án tiêu đề, hook giữ chân, mô tả và bộ hashtag phù hợp từng nền tảng.
              </p>
            </div>
          )}

          {response && activeResult && activePlatformMeta && !isGenerating && (
            <div className="space-y-4">
              {/* Language Summary & Platform Tabs Bar */}
              <div className="glass-card rounded-2xl p-4 border border-slate-200/80 dark:border-slate-400/15 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25 font-semibold">
                      <Languages className="w-3.5 h-3.5" />
                      Gốc: {response.detectedLanguage.name} ({response.detectedLanguage.nativeName})
                    </span>
                    <span className="text-slate-400">→</span>
                    <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-violet-500/12 text-violet-700 dark:text-violet-300 border border-violet-500/25 font-semibold">
                      <Globe className="w-3.5 h-3.5" />
                      Đầu ra: {response.resolvedOutputLanguage.name} ({response.resolvedOutputLanguage.nativeName})
                    </span>
                    {response.modelUsed && (
                      <span className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-cyan-500/12 text-cyan-700 dark:text-cyan-300 border border-cyan-500/25 font-semibold">
                        <Sparkles className="w-3 h-3" />
                        {response.modelUsed}
                      </span>
                    )}
                  </div>

                  <button
                    type="button"
                    onClick={handleGenerate}
                    className="px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-slate-100 dark:bg-white/5 hover:bg-violet-500/15 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-white/10 transition flex items-center gap-1.5 cursor-pointer"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    <span>Tạo phương án khác</span>
                  </button>
                </div>

                {/* Platform Result Tabs */}
                <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-200/70 dark:border-white/10">
                  {response.results.map((r) => {
                    const meta = getPlatformMeta(r.platform);
                    const isActive = r.platform === activeResult.platform;
                    return (
                      <button
                        key={r.platform}
                        type="button"
                        onClick={() => setActiveResultPlatform(r.platform)}
                        className={`px-3.5 py-2 rounded-xl text-xs font-bold transition flex items-center gap-2 border cursor-pointer ${
                          isActive
                            ? 'bg-gradient-to-r from-violet-600 via-indigo-600 to-blue-600 text-white border-transparent shadow-sm shadow-indigo-500/25'
                            : 'bg-slate-100/90 dark:bg-[#0c1021]/85 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-400/20 hover:border-violet-500/40'
                        }`}
                      >
                        {getPlatformIcon(r.platform)}
                        <span>{meta.name}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Active Platform Content Card */}
              <div className="glass-card rounded-2xl p-4 sm:p-5 space-y-5 border border-slate-200/80 dark:border-slate-400/15">
                {/* Copy Full Bundle CTA Header */}
                <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-slate-200/70 dark:border-white/10">
                  <div className="flex items-center gap-2">
                    {getPlatformIcon(activeResult.platform)}
                    <div>
                      <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                        Bộ nội dung cho {activePlatformMeta.name}
                      </h3>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400">
                        Độ dài tiêu đề tối ưu: {activePlatformMeta.idealTitleChars} (tối đa {activePlatformMeta.titleMaxChars} ký tự)
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={handleCopyFullBundle}
                    className="px-3.5 py-2 rounded-xl bg-gradient-to-r from-emerald-500 to-cyan-500 hover:brightness-110 text-slate-950 font-bold text-xs shadow-md shadow-emerald-500/20 transition flex items-center gap-1.5 cursor-pointer"
                  >
                    {copiedKey === `bundle_${activeResult.platform}` ? (
                      <>
                        <Check className="w-3.5 h-3.5" />
                        <span>Đã sao chép trọn bộ!</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-3.5 h-3.5" />
                        <span>Sao chép trọn bộ</span>
                      </>
                    )}
                  </button>
                </div>

                {/* Section 1: Title Variations */}
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300">
                      Gợi ý tiêu đề ({activeResult.titles.length} phương án — bấm chọn tiêu đề chính)
                    </span>
                  </div>
                  <div className="space-y-2">
                    {activeResult.titles.map((titleObj, idx) => {
                      const isSelected = activeSelectedTitleIdx === idx;
                      const isOverLimit = titleObj.charCount > activePlatformMeta.titleMaxChars;
                      const copyId = `title_${activeResult.platform}_${idx}`;
                      return (
                        <div
                          key={idx}
                          onClick={() =>
                            setSelectedTitleIdxByPlatform((prev) => ({
                              ...prev,
                              [activeResult.platform]: idx,
                            }))
                          }
                          className={`rounded-xl p-3 border transition cursor-pointer flex items-start justify-between gap-3 ${
                            isSelected
                              ? 'bg-violet-500/10 dark:bg-violet-500/15 border-violet-500/50'
                              : 'bg-slate-50/90 dark:bg-[#0c1021]/80 border-slate-200/80 dark:border-slate-400/15 hover:border-violet-500/35'
                          }`}
                        >
                          <div className="min-w-0 flex-1 space-y-1.5">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span
                                className={`text-[10px] font-bold px-2 py-0.5 rounded-md ${
                                  isSelected
                                    ? 'bg-violet-600 text-white'
                                    : 'bg-slate-200/80 dark:bg-white/10 text-slate-600 dark:text-slate-300'
                                }`}
                              >
                                #{idx + 1} · {titleObj.angle}
                              </span>
                              <span
                                className={`text-[10px] font-mono ${
                                  isOverLimit
                                    ? 'text-rose-500 font-bold'
                                    : 'text-slate-500 dark:text-slate-400'
                                }`}
                              >
                                {titleObj.charCount}/{activePlatformMeta.titleMaxChars} ký tự
                              </span>
                              {isSelected && (
                                <span className="text-[10px] font-semibold text-violet-600 dark:text-violet-300">
                                  · Đang chọn làm tiêu đề chính
                                </span>
                              )}
                            </div>
                            <p className="text-sm font-semibold text-slate-900 dark:text-white leading-snug break-words">
                              {titleObj.text}
                            </p>
                          </div>

                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              copyText(titleObj.text, copyId);
                            }}
                            className="p-2 rounded-lg bg-white dark:bg-white/5 hover:bg-violet-500/15 border border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-300 shrink-0 transition cursor-pointer"
                            title="Sao chép tiêu đề này"
                          >
                            {copiedKey === copyId ? (
                              <Check className="w-3.5 h-3.5 text-emerald-500" />
                            ) : (
                              <Copy className="w-3.5 h-3.5" />
                            )}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </div>

                {/* Section 2: 3-Second Hook */}
                {activeResult.hookLine && (
                  <div className="rounded-xl p-3.5 bg-amber-500/8 dark:bg-amber-500/10 border border-amber-500/25 flex items-start justify-between gap-3">
                    <div className="space-y-1 min-w-0">
                      <div className="text-[11px] font-bold uppercase tracking-wider text-amber-700 dark:text-amber-300 flex items-center gap-1.5">
                        <Zap className="w-3.5 h-3.5" />
                        Câu mở đầu giữ chân (Hook 3 giây)
                      </div>
                      <p className="text-xs sm:text-sm font-medium text-slate-800 dark:text-slate-100">
                        {activeResult.hookLine}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => copyText(activeResult.hookLine, `hook_${activeResult.platform}`)}
                      className="p-2 rounded-lg bg-white/80 dark:bg-white/5 hover:bg-amber-500/20 border border-amber-500/25 text-amber-700 dark:text-amber-300 shrink-0 transition cursor-pointer"
                      title="Sao chép câu Hook"
                    >
                      {copiedKey === `hook_${activeResult.platform}` ? (
                        <Check className="w-3.5 h-3.5 text-emerald-500" />
                      ) : (
                        <Copy className="w-3.5 h-3.5" />
                      )}
                    </button>
                  </div>
                )}

                {/* Section 3: Editable Description */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300">
                      Mô tả video (Có thể chỉnh sửa trực tiếp)
                    </span>
                    <div className="flex items-center gap-2">
                      <span className="text-[11px] text-slate-500 dark:text-slate-400 font-mono">
                        {activeDescription.length} ký tự
                      </span>
                      <button
                        type="button"
                        onClick={() => copyText(activeDescription, `desc_${activeResult.platform}`)}
                        className="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-slate-100 dark:bg-white/5 hover:bg-violet-500/15 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-white/10 transition flex items-center gap-1 cursor-pointer"
                      >
                        {copiedKey === `desc_${activeResult.platform}` ? (
                          <>
                            <Check className="w-3 h-3 text-emerald-500" />
                            <span>Đã chép</span>
                          </>
                        ) : (
                          <>
                            <Copy className="w-3 h-3" />
                            <span>Chép mô tả</span>
                          </>
                        )}
                      </button>
                    </div>
                  </div>
                  <textarea
                    rows={6}
                    value={activeDescription}
                    onChange={(e) =>
                      setEditedDescByPlatform((prev) => ({
                        ...prev,
                        [activeResult.platform]: e.target.value,
                      }))
                    }
                    className="w-full rounded-xl bg-slate-50/90 dark:bg-[#0c1021]/90 border border-slate-200 dark:border-slate-400/20 focus:border-violet-500 px-3.5 py-3 text-xs sm:text-sm text-slate-800 dark:text-slate-100 leading-relaxed focus:outline-none resize-y"
                  />
                </div>

                {/* Section 4: Interactive Hashtags */}
                <div className="space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300 flex items-center gap-1.5">
                      <Hash className="w-3.5 h-3.5 text-cyan-500" />
                      <span>
                        Hashtag đề xuất ({activePlatformHashtags.active.length}/{activePlatformHashtags.all.length} đang bật)
                      </span>
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        copyText(
                          activePlatformHashtags.active.join(' '),
                          `tags_${activeResult.platform}`
                        )
                      }
                      disabled={activePlatformHashtags.active.length === 0}
                      className="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-slate-100 dark:bg-white/5 hover:bg-cyan-500/15 disabled:opacity-40 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-white/10 transition flex items-center gap-1 cursor-pointer"
                    >
                      {copiedKey === `tags_${activeResult.platform}` ? (
                        <>
                          <Check className="w-3 h-3 text-emerald-500" />
                          <span>Đã chép Hashtag</span>
                        </>
                      ) : (
                        <>
                          <Copy className="w-3 h-3" />
                          <span>Chép Hashtag</span>
                        </>
                      )}
                    </button>
                  </div>

                  <div className="flex flex-wrap gap-1.5">
                    {activePlatformHashtags.all.map((tag) => {
                      const isExcluded = (
                        excludedTagsByPlatform[activeResult.platform] || []
                      ).includes(tag);
                      return (
                        <button
                          key={tag}
                          type="button"
                          onClick={() => toggleHashtagActive(activeResult.platform, tag)}
                          title={isExcluded ? 'Bấm để bật lại hashtag này' : 'Bấm để tạm ẩn khỏi bản sao chép'}
                          className={`px-2.5 py-1 rounded-lg text-xs font-semibold border transition cursor-pointer ${
                            isExcluded
                              ? 'bg-slate-100/60 dark:bg-white/5 text-slate-400 dark:text-slate-500 border-slate-200/70 dark:border-white/5 line-through'
                              : 'bg-cyan-500/10 dark:bg-cyan-500/15 text-cyan-800 dark:text-cyan-200 border-cyan-500/30 hover:bg-cyan-500/20'
                          }`}
                        >
                          {tag}
                        </button>
                      );
                    })}
                  </div>

                  {/* Inline Add Custom Hashtag */}
                  <form onSubmit={handleAddCustomHashtag} className="flex items-center gap-2 max-w-xs">
                    <input
                      type="text"
                      value={newTagDraft}
                      onChange={(e) => setNewTagDraft(e.target.value)}
                      placeholder="Thêm hashtag riêng..."
                      className="flex-1 rounded-lg bg-slate-50 dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/20 px-2.5 py-1.5 text-xs text-slate-900 dark:text-white focus:outline-none focus:border-cyan-500"
                    />
                    <button
                      type="submit"
                      disabled={!newTagDraft.trim()}
                      className="px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-slate-200/80 dark:bg-white/10 hover:bg-cyan-500/20 disabled:opacity-40 text-slate-700 dark:text-slate-200 transition flex items-center gap-1 cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      Thêm
                    </button>
                  </form>
                </div>

                {/* Section 5: SEO Keywords / Studio Tags */}
                {activeResult.seoKeywords.length > 0 && (
                  <div className="space-y-2 pt-3 border-t border-slate-200/70 dark:border-white/10">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300 flex items-center gap-1.5">
                        <Tag className="w-3.5 h-3.5 text-indigo-500" />
                        <span>Từ khóa SEO / Studio Tags (dán trực tiếp)</span>
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          copyText(
                            activeResult.seoKeywords.join(', '),
                            `seo_${activeResult.platform}`
                          )
                        }
                        className="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-slate-100 dark:bg-white/5 hover:bg-indigo-500/15 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-white/10 transition flex items-center gap-1 cursor-pointer"
                      >
                        {copiedKey === `seo_${activeResult.platform}` ? (
                          <>
                            <Check className="w-3 h-3 text-emerald-500" />
                            <span>Đã chép từ khóa</span>
                          </>
                        ) : (
                          <>
                            <Copy className="w-3 h-3" />
                            <span>Chép chuỗi SEO</span>
                          </>
                        )}
                      </button>
                    </div>
                    <div className="rounded-xl p-3 bg-slate-50/90 dark:bg-[#0c1021]/80 border border-slate-200/80 dark:border-slate-400/15 text-xs text-slate-700 dark:text-slate-300 leading-relaxed">
                      {activeResult.seoKeywords.join(', ')}
                    </div>
                  </div>
                )}

                {/* Section 6: Platform Posting Tip */}
                {activeResult.postingTip && (
                  <div className="rounded-xl p-3 bg-violet-500/8 dark:bg-violet-500/10 border border-violet-500/20 flex items-start gap-2.5 text-xs text-slate-700 dark:text-slate-200">
                    <Lightbulb className="w-4 h-4 text-violet-500 shrink-0 mt-0.5" />
                    <div>
                      <span className="font-bold text-violet-700 dark:text-violet-300">
                        Mẹo tối ưu {activePlatformMeta.shortName}:{' '}
                      </span>
                      <span>{activeResult.postingTip}</span>
                    </div>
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
