import React, { useEffect, useState, useCallback } from 'react';
import {
  X,
  Download,
  Check,
  Sparkles,
  Star,
  ExternalLink,
  Loader2,
  AlertCircle,
  RefreshCw,
  Eye,
  Heart,
  Play,
  Server,
} from 'lucide-react';
import { TrendingVideoItem } from '../types/bilibili';
import { formatCompactCount, formatDuration, formatRelativeAge } from '../utils/formatters';
import { getDiscoveryThumbUrl } from './VideoDiscoveryCard';

interface VideoQuickPreviewModalProps {
  video: TrendingVideoItem | null;
  translatedTitle?: string;
  sessdata: string;
  ytCookies: string;
  isSaved: boolean;
  isQueued: boolean;
  onClose: () => void;
  onToggleBookmark: (video: TrendingVideoItem) => void;
  onAddSingle: (video: TrendingVideoItem, startImmediately: boolean) => void;
  onCreateDerivative: (video: TrendingVideoItem) => void;
}

type PreviewPayload =
  | { mode: 'embed'; embedUrl: string; canProxyFallback?: boolean }
  | { mode: 'video'; streamUrl: string; cached?: boolean };

export const VideoQuickPreviewModal: React.FC<VideoQuickPreviewModalProps> = ({
  video,
  translatedTitle,
  sessdata,
  ytCookies,
  isSaved,
  isQueued,
  onClose,
  onToggleBookmark,
  onAddSingle,
  onCreateDerivative,
}) => {
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [preview, setPreview] = useState<PreviewPayload | null>(null);
  const [usedProxy, setUsedProxy] = useState(false);

  const loadPreview = useCallback(
    async (target: TrendingVideoItem, forceProxy = false) => {
      setLoading(true);
      setErrorMsg('');
      setPreview(null);
      setUsedProxy(forceProxy);
      try {
        const res = await fetch('/api/trending/quick-preview', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: target.id,
            platform: target.platform,
            title: target.title,
            sourceUrl: target.sourceUrl,
            sessdata,
            ytCookies,
            forceProxy,
          }),
        });
        const json = (await res.json()) as PreviewPayload & { error?: string };
        if (!res.ok) {
          throw new Error(json?.error || `HTTP ${res.status}`);
        }
        setPreview(json);
      } catch (err: any) {
        setErrorMsg(
          err?.message || 'Không thể phát trực tiếp video này trong popup. Bạn có thể mở trang gốc.'
        );
      } finally {
        setLoading(false);
      }
    },
    [sessdata, ytCookies]
  );

  useEffect(() => {
    if (!video) {
      setPreview(null);
      setErrorMsg('');
      setLoading(false);
      return;
    }
    void loadPreview(video, false);
  }, [video, loadPreview]);

  useEffect(() => {
    if (!video) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [video, onClose]);

  if (!video) return null;

  const displayTitle = translatedTitle || video.translatedTitle || video.title;
  const ageText = formatRelativeAge(video.pubdate, video.publishedText);
  const thumbUrl = getDiscoveryThumbUrl(video.pic);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-slate-950/80 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`Xem nhanh: ${displayTitle}`}
        className="w-full max-w-4xl rounded-2xl bg-white dark:bg-[#0f152b] border border-slate-200 dark:border-slate-400/20 shadow-2xl overflow-hidden flex flex-col max-h-[92vh]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-4 sm:px-5 py-3 border-b border-slate-200 dark:border-slate-400/15 flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="flex flex-wrap items-center gap-2 text-[11px]">
              <span className="px-2 py-0.5 rounded-md bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 font-bold uppercase tracking-wide">
                {video.platformLabel}
              </span>
              <span className="px-1.5 py-0.5 rounded-md bg-amber-400 text-slate-950 font-extrabold font-mono tabular-nums">
                {video.score}
              </span>
              <span className="text-slate-500 dark:text-slate-400 truncate">
                {video.author}
                {video.duration > 0 ? ` · ${formatDuration(video.duration)}` : ''}
                {ageText ? ` · ${ageText}` : ''}
              </span>
            </div>
            <h2 className="text-sm sm:text-base font-bold text-slate-900 dark:text-white line-clamp-2">
              {displayTitle}
            </h2>
            {displayTitle !== video.title && (
              <p className="text-[11px] text-cyan-700 dark:text-cyan-300 line-clamp-1">
                {video.title}
              </p>
            )}
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Đóng xem nhanh"
            className="p-2 rounded-xl bg-slate-100 dark:bg-white/5 hover:bg-slate-200 dark:hover:bg-white/10 text-slate-600 dark:text-slate-300 cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Player Viewport */}
        <div className="relative bg-black flex items-center justify-center w-full aspect-video max-h-[62vh]">
          {loading ? (
            <div className="relative w-full h-full flex flex-col items-center justify-center text-white p-6 text-center">
              {thumbUrl && (
                <img
                  src={thumbUrl}
                  alt={video.title}
                  referrerPolicy="no-referrer"
                  className="absolute inset-0 w-full h-full object-cover opacity-25 blur-xs"
                />
              )}
              <div className="relative z-10 flex flex-col items-center gap-2.5 max-w-sm">
                <div className="w-12 h-12 rounded-2xl bg-cyan-500/20 border border-cyan-400/40 flex items-center justify-center">
                  <Loader2 className="w-6 h-6 text-cyan-300 animate-spin" />
                </div>
                <p className="text-sm font-semibold">
                  {usedProxy
                    ? 'Đang trích xuất luồng video qua máy chủ...'
                    : `Đang nạp video từ ${video.platformLabel}...`}
                </p>
                <p className="text-[11px] text-slate-300">
                  Lần đầu có thể mất vài giây để tải luồng phát trực tiếp (các lần sau mở tức thì).
                </p>
              </div>
            </div>
          ) : errorMsg ? (
            <div className="relative w-full h-full flex flex-col items-center justify-center text-white p-6 text-center">
              {thumbUrl && (
                <img
                  src={thumbUrl}
                  alt={video.title}
                  referrerPolicy="no-referrer"
                  className="absolute inset-0 w-full h-full object-cover opacity-20"
                />
              )}
              <div className="relative z-10 max-w-md space-y-3 bg-slate-950/85 border border-rose-500/35 rounded-2xl p-5">
                <div className="w-10 h-10 rounded-xl bg-rose-500/20 text-rose-300 mx-auto flex items-center justify-center">
                  <AlertCircle className="w-5 h-5" />
                </div>
                <p className="text-xs sm:text-sm text-rose-100">{errorMsg}</p>
                <div className="flex flex-wrap items-center justify-center gap-2 pt-1 text-xs">
                  <button
                    type="button"
                    onClick={() => void loadPreview(video, true)}
                    className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-bold cursor-pointer"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    <span>Thử lại</span>
                  </button>
                  <a
                    href={video.sourceUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-white/10 hover:bg-white/20 text-white font-semibold"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    <span>Mở trên {video.platformLabel}</span>
                  </a>
                </div>
              </div>
            </div>
          ) : preview?.mode === 'embed' ? (
            <iframe
              key={preview.embedUrl}
              src={preview.embedUrl}
              title={displayTitle}
              allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; fullscreen"
              allowFullScreen
              className="w-full h-full border-0"
            />
          ) : preview?.mode === 'video' ? (
            <video
              key={preview.streamUrl}
              src={preview.streamUrl}
              poster={thumbUrl || undefined}
              controls
              autoPlay
              playsInline
              onError={() => {
                setErrorMsg('Trình duyệt không phát được luồng video này. Vui lòng thử tải hoặc mở trang gốc.');
              }}
              className="w-full h-full max-h-[62vh] object-contain bg-black"
            />
          ) : (
            <div className="flex items-center justify-center text-slate-400 text-xs gap-2">
              <Play className="w-4 h-4" />
              <span>Đang chuẩn bị trình phát...</span>
            </div>
          )}
        </div>

        {/* Footer Controls */}
        <div className="px-4 sm:px-5 py-3 border-t border-slate-200 dark:border-slate-400/15 flex flex-wrap items-center justify-between gap-2.5 text-xs bg-slate-50/70 dark:bg-[#0c1021]/80">
          <div className="flex flex-wrap items-center gap-3 text-slate-600 dark:text-slate-300 font-mono tabular-nums">
            <span className="inline-flex items-center gap-1">
              <Eye className="w-3.5 h-3.5 text-slate-400" />
              {formatCompactCount(video.views)}
            </span>
            {video.likes && video.likes > 0 ? (
              <span className="inline-flex items-center gap-1">
                <Heart className="w-3.5 h-3.5 text-rose-400" />
                {formatCompactCount(video.likes)}
              </span>
            ) : null}
            {preview?.mode === 'embed' && preview.canProxyFallback && (
              <button
                type="button"
                onClick={() => void loadPreview(video, true)}
                className="inline-flex items-center gap-1 font-sans text-[11px] text-cyan-700 dark:text-cyan-300 hover:underline cursor-pointer"
                title="Nếu trình nhúng bị chặn, bấm để phát trực tiếp qua máy chủ"
              >
                <Server className="w-3 h-3" />
                <span>Không xem được? Phát qua máy chủ</span>
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => onAddSingle(video, true)}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl font-bold transition cursor-pointer whitespace-nowrap ${
                isQueued
                  ? 'bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 border border-emerald-400/35'
                  : 'bg-emerald-500 hover:bg-emerald-400 text-slate-950'
              }`}
            >
              {isQueued ? <Check className="w-3.5 h-3.5" /> : <Download className="w-3.5 h-3.5" />}
              <span>{isQueued ? 'Đã thêm tải' : 'Tải ngay'}</span>
            </button>

            <button
              type="button"
              onClick={() => {
                onClose();
                onCreateDerivative(video);
              }}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-violet-500/15 hover:bg-violet-500/25 border border-violet-400/35 text-violet-700 dark:text-violet-200 font-bold transition cursor-pointer whitespace-nowrap"
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>Studio phái sinh</span>
            </button>

            <button
              type="button"
              onClick={() => onToggleBookmark(video)}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border font-semibold transition cursor-pointer whitespace-nowrap ${
                isSaved
                  ? 'bg-amber-400/25 text-amber-700 dark:text-amber-300 border-amber-400/40'
                  : 'bg-white dark:bg-white/5 text-slate-700 dark:text-slate-200 border-slate-200 dark:border-white/10 hover:text-amber-500'
              }`}
            >
              <Star className={`w-3.5 h-3.5 ${isSaved ? 'fill-current' : ''}`} />
              <span>{isSaved ? 'Đã lưu' : 'Lưu'}</span>
            </button>

            <a
              href={video.sourceUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white dark:bg-white/5 border border-slate-200 dark:border-white/10 text-slate-700 dark:text-slate-200 hover:text-cyan-600 dark:hover:text-cyan-300 font-semibold transition whitespace-nowrap"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              <span>Mở gốc</span>
            </a>
          </div>
        </div>
      </div>
    </div>
  );
};
