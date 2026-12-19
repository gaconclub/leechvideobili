import React, { useEffect, useRef, useState } from 'react';
import {
  X,
  Languages,
  Eraser,
  Mic,
  Volume2,
  Subtitles,
  RotateCcw,
  Check,
  Loader2,
  Play,
  Square,
  Maximize2,
  Download,
  RefreshCw,
  Cpu,
  Cloud,
  ShieldCheck,
  Sparkles,
  GraduationCap,
} from 'lucide-react';
import {
  BATCH_DUB_LANGUAGES,
  BATCH_SUBTITLE_FONTS,
  BatchAiBrainMode,
  BatchAspectFitMode,
  BatchAspectRatio,
  BatchDubLanguage,
  BatchLocalizationConfig,
  BatchSubRemoveMode,
  BatchSubtitleStyle,
  BatchTranslationStyle,
  BatchVoiceEngine,
  DEFAULT_BATCH_LOCALIZATION,
  GeminiTtsVoiceId,
  LocalAiStatusInfo,
  LocalOcrMode,
  LocalOcrSpeed,
  LocalWhisperModel,
  OfflineTtsVoiceOption,
} from '../types/bilibili';
import { fetchWithNetworkRetry, formatFriendlyFetchError } from '../utils/networkFetch';
import { MuseTrainerModal, MuseTrainingStateView } from './MuseTrainerModal';

interface BatchLocalizationModalProps {
  isOpen: boolean;
  config: BatchLocalizationConfig;
  onSave: (config: BatchLocalizationConfig) => void;
  onClose: () => void;
}

const SUB_REMOVE_MODES: { value: BatchSubRemoveMode; label: string; desc: string }[] = [
  {
    value: 'auto_detect',
    label: 'AI tự quét vùng sub Trung',
    desc: 'Tự đo đúng vị trí và chiều cao chữ sub trên từng video rồi làm mờ tự nhiên',
  },
  {
    value: 'blur_band',
    label: 'Làm mờ vùng sub (tự khớp chiều cao)',
    desc: 'Che mờ mịn tự động co giãn đúng theo chiều cao chữ sub trên từng video',
  },
  {
    value: 'delogo_band',
    label: 'Nội suy xóa chữ (Delogo)',
    desc: 'Tái tạo nền từ viền xung quanh, tự khớp chiều cao sub từng video',
  },
  {
    value: 'black_bar',
    label: 'Dải nền đen điện ảnh',
    desc: 'Che kín sub gốc tự động theo chiều cao sub từng video, nổi bật sub mới',
  },
  {
    value: 'none',
    label: 'Không xóa sub gốc',
    desc: 'Giữ nguyên hình gốc, chỉ dịch và lồng tiếng',
  },
];

const ASPECT_RATIO_OPTIONS: { value: BatchAspectRatio; label: string; sub: string }[] = [
  { value: 'original', label: 'Giữ nguyên', sub: 'Gốc' },
  { value: '9:16', label: '9:16', sub: 'Shorts / TikTok' },
  { value: '16:9', label: '16:9', sub: 'YouTube ngang' },
  { value: '1:1', label: '1:1', sub: 'Vuông' },
];

const SUBTITLE_STYLE_CARDS: { id: BatchSubtitleStyle; label: string }[] = [
  { id: 'classic', label: 'Cổ điển' },
  { id: 'cinema', label: 'Phim' },
  { id: 'box', label: 'Nền hộp' },
  { id: 'tiktok', label: 'TikTok' },
  { id: 'karaoke', label: 'Karaoke' },
  { id: 'pop', label: 'Pop' },
];

const TRANSLATION_STYLES: { value: BatchTranslationStyle; label: string; hint: string }[] = [
  {
    value: 'natural_drama',
    label: 'Phim ngắn / Hội thoại tự nhiên',
    hint: 'Giữ cảm xúc, xưng hô & nhịp thoại đời thường',
  },
  {
    value: 'energetic_review',
    label: 'Review / Kể chuyện cuốn hút',
    hint: 'Câu ngắn gọn, bắt tai kiểu Shorts / TikTok / Reels',
  },
  {
    value: 'documentary',
    label: 'Kiến thức / Thuyết minh chuẩn',
    hint: 'Rõ ràng, mạch lạc, trang trọng',
  },
  {
    value: 'literal',
    label: 'Sát nghĩa gốc',
    hint: 'Trung thành với nội dung câu thoại ban đầu',
  },
];

const DUB_VOICES: { id: GeminiTtsVoiceId; label: string }[] = [
  { id: 'Kore', label: 'Kore · Nữ truyền cảm, rõ nét (Đề xuất)' },
  { id: 'Aoede', label: 'Aoede · Nữ nhẹ nhàng, kể chuyện' },
  { id: 'Leda', label: 'Leda · Nữ trẻ trung, tự nhiên' },
  { id: 'Zephyr', label: 'Zephyr · Nữ sáng, năng động' },
  { id: 'Sulafat', label: 'Sulafat · Nữ ấm áp, giàu cảm xúc' },
  { id: 'Puck', label: 'Puck · Nam hoạt bát, review cuốn' },
  { id: 'Fenrir', label: 'Fenrir · Nam trầm, kịch tính' },
  { id: 'Charon', label: 'Charon · Nam sâu lắng, thuyết minh' },
  { id: 'Orus', label: 'Orus · Nam chững chạc, dứt khoát' },
  { id: 'Gacrux', label: 'Gacrux · Nam trưởng thành, điềm tĩnh' },
];

const SAMPLE_PREVIEW_TEXT: Record<BatchDubLanguage, string> = {
  vi: 'Xin chào, đây là giọng lồng tiếng tự động khớp từng câu cho video sẵn sàng đăng.',
  en: 'Hello, this is an automatic dubbing voice synced sentence by sentence for your video.',
  id: 'Halo, ini adalah suara sulih bahasa otomatis yang sinkron setiap kalimat untuk video Anda.',
  th: 'สวัสดีครับ นี่คือเสียงพากย์อัตโนมัติที่ตรงจังหวะทุกประโยคสำหรับวิดีโอพร้อมโพสต์',
  ja: 'こんにちは。動画のセリフに合わせて自動吹き替えを行うサンプル音声です。',
  ko: '안녕하세요. 영상 대사에 맞춰 문장별로 자연스럽게 더빙되는 샘플 음성입니다.',
  es: 'Hola, esta es una voz de doblaje automático sincronizada frase por frase para tu video.',
  fr: 'Bonjour, voici une voix de doublage automatique synchronisée phrase par phrase pour votre vidéo.',
};

const SAMPLE_SUB_WORDS: Record<BatchDubLanguage, [string, string, string]> = {
  vi: ['Xin', 'chào', 'các bạn'],
  en: ['Hello', 'everyone', 'today!'],
  id: ['Halo', 'semua', 'teman!'],
  th: ['สวัสดี', 'ทุกคน', 'ครับ!'],
  ja: ['みなさん', 'こんにちは', '！'],
  ko: ['여러분', '안녕하세요', '!'],
  es: ['Hola', 'a todos', 'hoy!'],
  fr: ['Bonjour', 'à tous', '!'],
};

const fieldClass =
  'w-full rounded-xl bg-slate-50 dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/20 px-3 py-2 text-xs font-medium text-slate-900 dark:text-white focus:border-violet-500 dark:focus:border-violet-400 focus:outline-none';

function buildOutlineShadow(color: string, thickness: number): string {
  const t = thickness;
  return [
    `${-t}px ${-t}px 0 ${color}`,
    `${t}px ${-t}px 0 ${color}`,
    `${-t}px ${t}px 0 ${color}`,
    `${t}px ${t}px 0 ${color}`,
    `0 ${t + 1}px 2px rgba(0,0,0,0.65)`,
  ].join(', ');
}

export interface BatchLocalizationEditorProps {
  config: BatchLocalizationConfig;
  active?: boolean;
  liveSync?: boolean;
  wideLayout?: boolean;
  masterToggleTitle?: string;
  masterToggleDesc?: string;
  hideAspectRatio?: boolean;
  aspectRatioHint?: string;
  onChange: (config: BatchLocalizationConfig) => void;
  onClose?: () => void;
}

function sanitizeBatchLocalizationConfig(
  cfg: BatchLocalizationConfig
): BatchLocalizationConfig {
  const clampedPct = Number(
    Math.max(2.5, Math.min(9.0, Number(cfg.subtitleFontSizePercent) || 5.0)).toFixed(1)
  );
  const derivedLegacySize: 'small' | 'medium' | 'large' =
    clampedPct < 4.3 ? 'small' : clampedPct > 5.8 ? 'large' : 'medium';

  return {
    ...cfg,
    subBandTopPercent: Math.max(40, Math.min(92, Math.round(cfg.subBandTopPercent))),
    subBandHeightPercent: 10,
    originalAudioVolume: Math.max(
      0,
      Math.min(0.5, Number((cfg.originalAudioVolume || 0).toFixed(2)))
    ),
    voiceStylePrompt: (cfg.voiceStylePrompt || '').trim(),
    subtitleFontSize: derivedLegacySize,
    subtitleFontSizePercent: clampedPct,
    subtitleTextColor: (cfg.subtitleTextColor || '#FFFFFF').toUpperCase(),
    subtitleHighlightColor: (cfg.subtitleHighlightColor || '#FFE500').toUpperCase(),
    subtitleOutlineColor: (cfg.subtitleOutlineColor || '#000000').toUpperCase(),
  };
}

export const BatchLocalizationEditor: React.FC<BatchLocalizationEditorProps> = ({
  config,
  active = true,
  liveSync = false,
  wideLayout = false,
  masterToggleTitle,
  masterToggleDesc,
  hideAspectRatio = false,
  aspectRatioHint,
  onChange,
  onClose,
}) => {
  const [draft, setDraft] = useState<BatchLocalizationConfig>(() => ({
    ...DEFAULT_BATCH_LOCALIZATION,
    ...config,
  }));
  const draftRef = useRef<BatchLocalizationConfig>(draft);
  draftRef.current = draft;
  const loadedStatusesRef = useRef(false);
  const [isPreviewingVoice, setIsPreviewingVoice] = useState(false);
  const [isPlayingVoice, setIsPlayingVoice] = useState(false);
  const [previewError, setPreviewError] = useState('');
  const [vieneuLoading, setVieneuLoading] = useState(false);
  const [vieneuInstalling, setVieneuInstalling] = useState(false);
  const [vieneuAvailable, setVieneuAvailable] = useState<boolean | null>(null);
  const [vieneuEngineLabel, setVieneuEngineLabel] = useState('');
  const [vieneuModeLabel, setVieneuModeLabel] = useState('');
  const [vieneuVoices, setVieneuVoices] = useState<OfflineTtsVoiceOption[]>([]);
  const [vieneuStatusMsg, setVieneuStatusMsg] = useState('');
  const [localAiStatus, setLocalAiStatus] = useState<LocalAiStatusInfo | null>(null);
  const [localAiLoading, setLocalAiLoading] = useState(false);
  const [localPyInstalling, setLocalPyInstalling] = useState(false);
  const [localOllamaPulling, setLocalOllamaPulling] = useState(false);
  const [localAiNotice, setLocalAiNotice] = useState('');
  const [localAiError, setLocalAiError] = useState('');
  const [museStatus, setMuseStatus] = useState<{
    reachable: boolean;
    ready: boolean;
    status: string;
    baseUrl?: string;
    accountsCount: number;
    healthyAccounts: number;
    error?: string;
  } | null>(null);
  const [museLoading, setMuseLoading] = useState(false);
  const [museTrainerState, setMuseTrainerState] = useState<MuseTrainingStateView | null>(null);
  const [showMuseTrainerModal, setShowMuseTrainerModal] = useState(false);
  const [togglingMuseCoach, setTogglingMuseCoach] = useState(false);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioUrlRef = useRef<string | null>(null);

  const stopPreviewAudio = () => {
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.currentTime = 0;
      audioRef.current = null;
    }
    if (audioUrlRef.current) {
      URL.revokeObjectURL(audioUrlRef.current);
      audioUrlRef.current = null;
    }
    setIsPlayingVoice(false);
  };

  const fetchVieNeuVoices = async (forceRefresh = false) => {
    setVieneuLoading(true);
    setVieneuStatusMsg('');
    try {
      const res = await fetchWithNetworkRetry(
        forceRefresh ? '/api/tts/offline/voices?refresh=1' : '/api/tts/offline/voices',
        undefined,
        { retries: 1, baseDelayMs: 700 }
      );
      const data = await res.json();
      const isVieNeu = Boolean(data?.available && data?.engineId === 'vieneu');
      setVieneuAvailable(isVieNeu);
      setVieneuEngineLabel(String(data?.engine || ''));
      const modeStr = data?.mode ? String(data.mode) : '';
      const srKHz = data?.sampleRate ? `${Math.round(Number(data.sampleRate) / 1000)}kHz` : '';
      setVieneuModeLabel([modeStr, srKHz].filter(Boolean).join(' · '));
      const list: OfflineTtsVoiceOption[] = Array.isArray(data?.voices)
        ? data.voices.map((v: any) => ({
            id: String(v?.id || ''),
            description: String(v?.description || v?.id || ''),
          })).filter((v: OfflineTtsVoiceOption) => Boolean(v.id))
        : [];
      setVieneuVoices(list);
      if (isVieNeu && list.length > 0) {
        setDraft((prev) =>
          prev.vieneuVoiceId && list.some((v) => v.id === prev.vieneuVoiceId)
            ? prev
            : { ...prev, vieneuVoiceId: list[0].id }
        );
      }
    } catch {
      setVieneuAvailable(false);
      setVieneuVoices([]);
    } finally {
      setVieneuLoading(false);
    }
  };

  const handleInstallVieNeu = async () => {
    setVieneuInstalling(true);
    setVieneuStatusMsg('Đang tải và khởi tạo thư viện giọng đọc VieNeu-TTS tiếng Việt (có thể mất 1–2 phút)...');
    setPreviewError('');
    try {
      const res = await fetch('/api/tts/offline/setup', { method: 'POST' });
      const data = await res.json();
      if (!res.ok || !data?.ok) {
        throw new Error(data?.error || 'Không thể cài đặt thư viện VieNeu-TTS.');
      }
      setVieneuStatusMsg('Đã cài đặt VieNeu-TTS thành công! Đang nạp danh sách giọng...');
      await fetchVieNeuVoices();
      setVieneuStatusMsg('Thư viện giọng đọc VieNeu-TTS tiếng Việt đã sẵn sàng.');
    } catch (err: any) {
      setVieneuStatusMsg('');
      setPreviewError(formatFriendlyFetchError(err, 'Không thể cài đặt VieNeu-TTS.'));
    } finally {
      setVieneuInstalling(false);
    }
  };

  const fetchLocalAiStatus = async (ollamaUrl?: string, forceRefresh = false) => {
    setLocalAiLoading(true);
    try {
      const qs = new URLSearchParams();
      if (ollamaUrl) qs.set('ollamaUrl', ollamaUrl);
      if (forceRefresh) qs.set('refresh', '1');
      const res = await fetchWithNetworkRetry(`/api/local-ai/status?${qs.toString()}`, undefined, {
        retries: 1,
        baseDelayMs: 700,
      });
      const data = await res.json();
      if (res.ok && data?.ok) {
        setLocalAiStatus(data as LocalAiStatusInfo);
      } else {
        setLocalAiStatus(null);
      }
    } catch {
      setLocalAiStatus(null);
    } finally {
      setLocalAiLoading(false);
    }
  };

  const fetchMuseStatus = async () => {
    setMuseLoading(true);
    try {
      const res = await fetchWithNetworkRetry('/api/muse2api/status', undefined, {
        retries: 1,
        baseDelayMs: 600,
      });
      const data = await res.json();
      if (res.ok && data) {
        setMuseStatus({
          reachable: Boolean(data.reachable),
          ready: Boolean(data.ready),
          status: String(data.status || 'offline'),
          baseUrl: data.baseUrl ? String(data.baseUrl) : undefined,
          accountsCount: Number(data.accountsCount || 0),
          healthyAccounts: Number(data.healthyAccounts || 0),
          error: data.error ? String(data.error) : undefined,
        });
      } else {
        setMuseStatus(null);
      }
    } catch {
      setMuseStatus(null);
    } finally {
      setMuseLoading(false);
    }
  };

  const fetchMuseTrainerState = async () => {
    try {
      const res = await fetchWithNetworkRetry('/api/muse-trainer/state', undefined, {
        retries: 1,
        baseDelayMs: 600,
      });
      const data = await res.json();
      if (res.ok && data?.ok) {
        setMuseTrainerState(data.state as MuseTrainingStateView);
      }
    } catch {
      // ignore non-fatal
    }
  };

  const handleToggleMuseCoachPerVideo = async (enabled: boolean) => {
    setTogglingMuseCoach(true);
    try {
      const res = await fetch('/api/muse-trainer/config', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ geminiCoachPerVideo: enabled }),
      });
      const data = await res.json();
      if (res.ok && data?.ok) {
        setMuseTrainerState(data.state as MuseTrainingStateView);
      }
    } catch {
      // ignore
    } finally {
      setTogglingMuseCoach(false);
    }
  };

  const handleInstallLocalPython = async () => {
    setLocalPyInstalling(true);
    setLocalAiError('');
    setLocalAiNotice(
      'Đang cài đặt faster-whisper (int8 CPU) + rapidocr-onnxruntime vào môi trường Python cục bộ (mất khoảng 1–2 phút)...'
    );
    try {
      const res = await fetch('/api/local-ai/setup-python', { method: 'POST' });
      const data = await res.json();
      if (!res.ok || !data?.ok) {
        throw new Error(data?.error || 'Không thể cài đặt gói Python Local AI.');
      }
      setLocalAiNotice(data.message || 'Đã cài đặt faster-whisper + RapidOCR thành công.');
      await fetchLocalAiStatus(draft.localOllamaUrl, true);
    } catch (err: any) {
      setLocalAiNotice('');
      setLocalAiError(formatFriendlyFetchError(err, 'Cài đặt gói Python Local AI thất bại.'));
    } finally {
      setLocalPyInstalling(false);
    }
  };

  const handlePullOllamaModel = async () => {
    setLocalOllamaPulling(true);
    setLocalAiError('');
    const targetModel = draft.localOllamaModel || 'qwen2.5:3b';
    setLocalAiNotice(
      `Đang tải model ${targetModel} về Ollama cục bộ (dung lượng ~2–5GB, vui lòng chờ)...`
    );
    try {
      const res = await fetch('/api/local-ai/pull-ollama', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ollamaUrl: draft.localOllamaUrl,
          model: targetModel,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data?.ok) {
        throw new Error(data?.error || `Không thể tải model ${targetModel} về Ollama.`);
      }
      setLocalAiNotice(data.message || `Đã tải xong model ${targetModel} vào Ollama.`);
      await fetchLocalAiStatus(draft.localOllamaUrl, true);
    } catch (err: any) {
      setLocalAiNotice('');
      setLocalAiError(formatFriendlyFetchError(err, 'Tải model Ollama thất bại.'));
    } finally {
      setLocalOllamaPulling(false);
    }
  };

  const updateDraft = (
    updater:
      | BatchLocalizationConfig
      | ((prev: BatchLocalizationConfig) => BatchLocalizationConfig)
  ) => {
    const nextRaw =
      typeof updater === 'function' ? updater(draftRef.current) : updater;
    draftRef.current = nextRaw;
    setDraft(nextRaw);
    if (liveSync) {
      onChange(sanitizeBatchLocalizationConfig(nextRaw));
    }
  };

  useEffect(() => {
    if (active) {
      const merged = { ...DEFAULT_BATCH_LOCALIZATION, ...config };
      if (JSON.stringify(merged) !== JSON.stringify(draftRef.current)) {
        draftRef.current = merged;
        setDraft(merged);
      }
      if (!liveSync || !loadedStatusesRef.current) {
        loadedStatusesRef.current = true;
        setPreviewError('');
        setVieneuStatusMsg('');
        setLocalAiNotice('');
        setLocalAiError('');
        void fetchVieNeuVoices();
        void fetchLocalAiStatus(merged.localOllamaUrl, false);
        void fetchMuseStatus();
        void fetchMuseTrainerState();
      }
    } else {
      stopPreviewAudio();
    }
  }, [active, config, liveSync]);

  useEffect(() => {
    return () => {
      stopPreviewAudio();
    };
  }, []);

  if (!liveSync && !active) return null;

  const handlePreviewVoice = async () => {
    if (isPlayingVoice) {
      stopPreviewAudio();
      return;
    }
    setPreviewError('');
    setIsPreviewingVoice(true);
    try {
      const isVieNeu = draft.voiceEngine === 'vieneu';
      const sampleText = isVieNeu
        ? SAMPLE_PREVIEW_TEXT.vi
        : SAMPLE_PREVIEW_TEXT[draft.targetLanguage] || SAMPLE_PREVIEW_TEXT.vi;
      const endpoint = isVieNeu ? '/api/tts/offline/preview' : '/api/tts/gemini/preview';
      const payload = isVieNeu
        ? {
            text: sampleText,
            voice: draft.vieneuVoiceId || '',
          }
        : {
            text: sampleText,
            voice: draft.voiceName,
            voiceStyle: draft.voiceStylePrompt?.trim() || '',
          };

      const res = await fetchWithNetworkRetry(
        endpoint,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        },
        { retries: 1, baseDelayMs: 900 }
      );
      if (!res.ok) {
        let msg = `Không thể nghe thử giọng (HTTP ${res.status})`;
        try {
          const errData = await res.json();
          if (errData?.error) msg = errData.error;
        } catch {
          // ignore
        }
        throw new Error(msg);
      }
      const blob = await res.blob();
      stopPreviewAudio();
      const url = URL.createObjectURL(blob);
      audioUrlRef.current = url;
      const audio = new Audio(url);
      audioRef.current = audio;
      audio.onended = () => setIsPlayingVoice(false);
      audio.onerror = () => {
        setIsPlayingVoice(false);
        setPreviewError('Không thể phát âm thanh thử nghiệm.');
      };
      setIsPlayingVoice(true);
      await audio.play();
    } catch (err: any) {
      setPreviewError(formatFriendlyFetchError(err, 'Lỗi khi nghe thử giọng.'));
    } finally {
      setIsPreviewingVoice(false);
    }
  };

  const handleReset = () => {
    updateDraft({
      ...DEFAULT_BATCH_LOCALIZATION,
      enabled: draftRef.current.enabled,
    });
    setPreviewError('');
  };

  const handleSave = () => {
    stopPreviewAudio();
    onChange(sanitizeBatchLocalizationConfig(draftRef.current));
    onClose?.();
  };

  const showBandOverlay = draft.removeChineseSub && draft.subRemoveMode !== 'none';
  const clampedBandHeight = Math.min(11, 100 - draft.subBandTopPercent);
  const selectedFontCss =
    BATCH_SUBTITLE_FONTS.find((f) => f.id === draft.subtitleFontFamily)?.cssFamily ||
    'Arial, "Noto Sans", sans-serif';
  const [w1, w2, w3] = SAMPLE_SUB_WORDS[draft.targetLanguage] || SAMPLE_SUB_WORDS.vi;

  const renderStyledSubtitleSample = (
    styleId: BatchSubtitleStyle,
    fontSizePx: number,
    compact = false
  ) => {
    const textCol = draft.subtitleTextColor;
    const hiCol = draft.subtitleHighlightColor;
    const outCol = draft.subtitleOutlineColor;
    const strokePx = styleId === 'cinema' ? 1 : styleId === 'pop' || styleId === 'tiktok' ? 1.5 : 1.2;
    const shadow = styleId === 'box' ? 'none' : buildOutlineShadow(outCol, strokePx);

    const baseStyle: React.CSSProperties = {
      fontFamily: selectedFontCss,
      fontSize: `${fontSizePx}px`,
      lineHeight: 1.2,
      color: textCol,
      textShadow: shadow,
      fontWeight: styleId === 'cinema' ? 500 : 800,
      letterSpacing: styleId === 'cinema' ? '0.03em' : undefined,
    };

    if (styleId === 'box') {
      return (
        <span
          className="inline-block px-2 py-0.5 rounded bg-black/85"
          style={baseStyle}
        >
          {w1} {w2} {w3}
        </span>
      );
    }

    if (styleId === 'tiktok') {
      return (
        <span style={baseStyle}>
          {w1}{' '}
          <span style={{ color: hiCol }}>{w2}</span>{' '}
          {w3}
        </span>
      );
    }

    if (styleId === 'karaoke') {
      return (
        <span style={baseStyle}>
          <span style={{ color: hiCol }}>
            {w1} {w2}
          </span>{' '}
          {w3}
        </span>
      );
    }

    if (styleId === 'pop') {
      return (
        <span className="uppercase inline-flex items-baseline gap-1" style={baseStyle}>
          <span>{w1}</span>
          <span
            style={{
              color: hiCol,
              fontSize: `${Math.round(fontSizePx * (compact ? 1.22 : 1.18))}px`,
            }}
          >
            {w2}
          </span>
        </span>
      );
    }

    return (
      <span style={baseStyle}>
        {w1} {w2} {w3}
      </span>
    );
  };

  const previewFrameClass =
    draft.aspectRatio === '16:9'
      ? 'w-full aspect-video'
      : draft.aspectRatio === '1:1'
      ? 'w-44 aspect-square'
      : 'w-32 aspect-[9/16]';

  const previewSubFontSize = Math.max(
    9,
    Math.min(18, Math.round(draft.subtitleFontSizePercent * 2.15))
  );

  const section1And2 = (
    <>
        {/* Section 1: Aspect Ratio + Chinese Hardsub Removal + Live Preview */}
        <div className="rounded-xl bg-slate-50/70 dark:bg-[#0c1021]/70 border border-slate-200 dark:border-slate-400/20 p-4 space-y-4">
          {/* Output Aspect Ratio */}
          {!hideAspectRatio ? (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-bold text-slate-900 dark:text-white">
                  <Maximize2 className="w-4 h-4 text-violet-600 dark:text-violet-300" />
                  <span>Khung hình đầu ra</span>
                </div>
                {draft.aspectRatio !== 'original' && (
                  <div className="inline-flex rounded-lg border border-slate-200 dark:border-slate-400/20 overflow-hidden text-[11px]">
                    {(
                      [
                        { id: 'blur_pad', label: 'Giữ đủ hình (Nền mờ)' },
                        { id: 'cover', label: 'Lấp đầy (Cắt vừa)' },
                      ] as { id: BatchAspectFitMode; label: string }[]
                    ).map((mode) => (
                      <button
                        key={mode.id}
                        type="button"
                        onClick={() => updateDraft((prev) => ({ ...prev, aspectFitMode: mode.id }))}
                        className={`px-2.5 py-1 font-medium transition cursor-pointer ${
                          draft.aspectFitMode === mode.id
                            ? 'bg-violet-600 text-white'
                            : 'bg-white dark:bg-[#131a35] text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-white/5'
                        }`}
                      >
                        {mode.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                {ASPECT_RATIO_OPTIONS.map((opt) => {
                  const active = draft.aspectRatio === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => updateDraft((prev) => ({ ...prev, aspectRatio: opt.value }))}
                      className={`px-3 py-2 rounded-xl border text-left transition cursor-pointer ${
                        active
                          ? 'bg-amber-500/15 border-amber-400 text-amber-700 dark:text-amber-300'
                          : 'bg-white dark:bg-[#131a35]/80 border-slate-200 dark:border-slate-400/20 text-slate-700 dark:text-slate-200 hover:border-slate-300 dark:hover:border-slate-400/40'
                      }`}
                    >
                      <div className="text-xs font-bold font-mono">{opt.label}</div>
                      <div className="text-[10px] opacity-75">{opt.sub}</div>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : aspectRatioHint ? (
            <div className="flex items-center gap-2 rounded-lg bg-orange-500/10 border border-orange-500/25 px-3 py-2 text-[11px] text-orange-700 dark:text-orange-300">
              <Maximize2 className="w-3.5 h-3.5 shrink-0" />
              <span>{aspectRatioHint}</span>
            </div>
          ) : null}

          <div className={`${!hideAspectRatio || aspectRatioHint ? 'border-t border-slate-200/80 dark:border-slate-400/15 pt-3.5' : ''} space-y-3`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs font-bold text-slate-900 dark:text-white">
                <Eraser className="w-4 h-4 text-cyan-600 dark:text-cyan-300" />
                <span>1. Xóa phụ đề tiếng Trung (Hardsub)</span>
              </div>
              <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-700 dark:text-slate-200 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={draft.removeChineseSub}
                  onChange={(e) =>
                    updateDraft((prev) => ({ ...prev, removeChineseSub: e.target.checked }))
                  }
                  className="w-4 h-4 rounded accent-emerald-500 cursor-pointer"
                />
                <span>Bật xóa sub gốc</span>
              </label>
            </div>

            <div className={`grid grid-cols-1 ${wideLayout || !liveSync ? 'md:grid-cols-12' : 'xl:grid-cols-12'} gap-4 items-start`}>
              {/* Controls */}
              <div className={`${wideLayout || !liveSync ? 'md:col-span-7' : 'xl:col-span-7'} space-y-3`}>
                <div>
                  <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                    Phương pháp xóa sub Trung
                  </label>
                  <select
                    disabled={!draft.removeChineseSub}
                    value={draft.subRemoveMode}
                    onChange={(e) =>
                      updateDraft((prev) => ({
                        ...prev,
                        subRemoveMode: e.target.value as BatchSubRemoveMode,
                      }))
                    }
                    className={`${fieldClass} disabled:opacity-50 cursor-pointer`}
                  >
                    {SUB_REMOVE_MODES.map((m) => (
                      <option key={m.value} value={m.value}>
                        {m.label}
                      </option>
                    ))}
                  </select>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
                    {SUB_REMOVE_MODES.find((m) => m.value === draft.subRemoveMode)?.desc}
                  </p>
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="text-slate-600 dark:text-slate-300">
                      Vị trí dự phòng từ mép trên (khi không quét thấy sub)
                    </span>
                    <span className="font-mono tabular-nums text-cyan-700 dark:text-cyan-300 font-semibold">
                      {draft.subBandTopPercent}%
                    </span>
                  </div>
                  <input
                    type="range"
                    min={40}
                    max={92}
                    step={1}
                    disabled={!showBandOverlay}
                    value={draft.subBandTopPercent}
                    onChange={(e) =>
                      updateDraft((prev) => ({ ...prev, subBandTopPercent: Number(e.target.value) }))
                    }
                    className="w-full accent-violet-500 cursor-pointer disabled:opacity-40"
                  />
                </div>

                <div className="flex items-center justify-between gap-2 rounded-lg bg-emerald-50/70 dark:bg-emerald-950/25 border border-emerald-200/80 dark:border-emerald-500/25 px-2.5 py-2 text-[11px]">
                  <span className="text-slate-600 dark:text-slate-300">
                    Chiều cao dải che sub
                  </span>
                  <span className="font-semibold text-emerald-700 dark:text-emerald-300">
                    Tự động theo chiều cao sub từng video
                  </span>
                </div>
              </div>

              {/* Live Frame + Subtitle Preview */}
              <div className={`${wideLayout || !liveSync ? 'md:col-span-5' : 'xl:col-span-5'} space-y-2`}>
                <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400">
                  <span>Xem trước khung hình &amp; phụ đề</span>
                  <span className="font-mono font-semibold text-amber-600 dark:text-amber-300">
                    {draft.aspectRatio === 'original' ? 'Gốc' : draft.aspectRatio}
                  </span>
                </div>

                <div className="flex justify-center">
                  <div
                    className={`relative rounded-xl overflow-hidden border border-slate-300 dark:border-slate-600/60 bg-gradient-to-br from-[#131a35] via-[#1f294d] to-[#0b1020] select-none transition-all duration-150 ${previewFrameClass}`}
                  >
                    <div className="absolute inset-0 flex items-center justify-center text-[10px] font-semibold text-slate-400/60 tracking-wider">
                      VIDEO GỐC
                    </div>

                    {/* Simulated original Chinese sub */}
                    <div
                      className="absolute inset-x-1 flex items-center justify-center text-center pointer-events-none"
                      style={{
                        top: `${draft.subBandTopPercent}%`,
                        height: `${clampedBandHeight}%`,
                      }}
                    >
                      <span className="text-[10px] font-bold text-amber-200/75 tracking-wide">
                        这是中文字幕示例
                      </span>
                    </div>

                    {/* Overlay removal band */}
                    {showBandOverlay && (
                      <div
                        className={`absolute inset-x-0 flex items-center justify-center transition-all duration-100 border-y border-cyan-400/70 ${
                          draft.subRemoveMode === 'black_bar'
                            ? 'bg-black/95'
                            : 'bg-slate-900/55 backdrop-blur-md'
                        }`}
                        style={{
                          top: `${draft.subBandTopPercent}%`,
                          height: `${clampedBandHeight}%`,
                        }}
                      >
                        {!draft.burnNewSubtitles && (
                          <span className="text-[9px] font-mono text-cyan-300">
                            {draft.subRemoveMode === 'auto_detect' ? 'AI AUTO' : 'VÙNG XÓA'}
                          </span>
                        )}
                      </div>
                    )}

                    {/* Live styled new subtitle preview */}
                    {draft.burnNewSubtitles && (
                      <div
                        className="absolute inset-x-1.5 flex items-center justify-center text-center pointer-events-none"
                        style={{
                          top: showBandOverlay ? `${draft.subBandTopPercent}%` : undefined,
                          height: showBandOverlay ? `${clampedBandHeight}%` : undefined,
                          bottom: showBandOverlay ? undefined : '10%',
                        }}
                      >
                        {renderStyledSubtitleSample(draft.subtitleStyle, previewSubFontSize)}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* Section 2: AI Brain Mode + Language & Contextual Translation */}
        <div className="rounded-xl bg-slate-50/70 dark:bg-[#0c1021]/70 border border-slate-200 dark:border-slate-400/20 p-4 space-y-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-bold text-slate-900 dark:text-white">
              <Languages className="w-4 h-4 text-violet-600 dark:text-violet-300" />
              <span>2. Bộ não AI, Nhận dạng lời thoại &amp; Dịch đúng ngữ cảnh</span>
            </div>
          </div>

          {/* 4-mode AI Brain Selector */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            {(
              [
                {
                  id: 'gemini',
                  title: 'Gemini AI (Cloud)',
                  desc: 'Nhanh nhất · Dịch mượt đa ngôn ngữ',
                  icon: Cloud,
                },
                {
                  id: 'hybrid',
                  title: 'Tự động dự phòng',
                  desc: 'Ưu tiên Gemini, gặp lỗi/429 tự chuyển Local',
                  icon: ShieldCheck,
                },
                {
                  id: 'muse',
                  title: 'Whisper/OCR + AI Muse',
                  desc: 'Whisper/OCR cục bộ · Xoay vòng tài khoản AI Muse (0đ Gemini)',
                  icon: Sparkles,
                },
                {
                  id: 'local',
                  title: 'Local Offline (0đ API)',
                  desc: 'Whisper + RapidOCR + Ollama Qwen2.5',
                  icon: Cpu,
                },
              ] as {
                id: BatchAiBrainMode;
                title: string;
                desc: string;
                icon: React.ComponentType<{ className?: string }>;
              }[]
            ).map((opt) => {
              const Icon = opt.icon;
              const active = draft.aiBrainMode === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => {
                    setLocalAiError('');
                    updateDraft((prev) => ({ ...prev, aiBrainMode: opt.id }));
                    if (opt.id !== 'gemini' && !localAiStatus) {
                      void fetchLocalAiStatus(draft.localOllamaUrl, false);
                    }
                    if (opt.id === 'muse' && !museStatus) {
                      void fetchMuseStatus();
                    }
                  }}
                  className={`p-2.5 rounded-xl border text-left transition cursor-pointer ${
                    active
                      ? 'bg-violet-500/15 border-violet-400 text-violet-800 dark:text-violet-200'
                      : 'bg-white dark:bg-[#131a35]/80 border-slate-200 dark:border-slate-400/20 text-slate-700 dark:text-slate-200 hover:border-slate-300 dark:hover:border-slate-400/40'
                  }`}
                >
                  <div className="flex items-center gap-1.5 text-xs font-bold">
                    <Icon className="w-3.5 h-3.5 shrink-0" />
                    <span>{opt.title}</span>
                  </div>
                  <div className="text-[10px] opacity-80 mt-0.5 leading-snug">{opt.desc}</div>
                </button>
              );
            })}
          </div>

          {/* Local / AI Muse Configuration Panel (shown for Hybrid, Muse & Local modes) */}
          {draft.aiBrainMode !== 'gemini' && (() => {
            const isMuseMode = draft.aiBrainMode === 'muse';
            const installedModels = localAiStatus?.ollamaModels || [];
            const selectedModel = draft.localOllamaModel || 'qwen2.5:3b';
            const isSelectedModelInstalled = installedModels.some(
              (m) => m.toLowerCase() === selectedModel.toLowerCase() || m.toLowerCase().startsWith(selectedModel.toLowerCase())
            );
            const knownModels = Array.from(
              new Set(['qwen2.5:3b', 'qwen2.5:7b', ...installedModels])
            );
            const museActiveCount = museStatus?.healthyAccounts || museStatus?.accountsCount || 0;
            const museReady = Boolean(museStatus?.reachable && (museStatus?.ready || museActiveCount > 0));

            return (
              <div className="rounded-xl bg-white/80 dark:bg-[#090d1b] border border-violet-500/25 p-3 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px]">
                    <span className="font-semibold text-slate-800 dark:text-slate-200">
                      {isMuseMode ? 'Trạng thái Whisper & AI Muse:' : 'Trạng thái Local (16GB RAM):'}
                    </span>
                    <span
                      className={
                        localAiStatus?.fasterWhisperInstalled
                          ? 'text-emerald-600 dark:text-emerald-400 font-medium'
                          : 'text-amber-600 dark:text-amber-300 font-medium'
                      }
                    >
                      Whisper: {localAiStatus?.fasterWhisperInstalled ? 'Sẵn sàng' : 'Chưa cài'}
                    </span>
                    <span
                      className={
                        localAiStatus?.rapidOcrInstalled
                          ? 'text-emerald-600 dark:text-emerald-400 font-medium'
                          : 'text-amber-600 dark:text-amber-300 font-medium'
                      }
                    >
                      RapidOCR: {localAiStatus?.rapidOcrInstalled ? 'Sẵn sàng' : 'Chưa cài'}
                    </span>
                    {isMuseMode ? (
                      <span
                        className={
                          museReady
                            ? 'text-emerald-600 dark:text-emerald-400 font-medium'
                            : 'text-rose-600 dark:text-rose-400 font-medium'
                        }
                      >
                        AI Muse:{' '}
                        {museReady
                          ? `Sẵn sàng (${museActiveCount} tài khoản)`
                          : museStatus?.reachable
                          ? 'Chưa có tài khoản Muse'
                          : 'Chưa kết nối Muse2API'}
                      </span>
                    ) : (
                      <span
                        className={
                          localAiStatus?.ollamaReachable
                            ? 'text-emerald-600 dark:text-emerald-400 font-medium'
                            : 'text-rose-600 dark:text-rose-400 font-medium'
                        }
                      >
                        Ollama:{' '}
                        {localAiStatus?.ollamaReachable
                          ? `Đang chạy (${installedModels.length} model)`
                          : 'Chưa kết nối'}
                      </span>
                    )}
                  </div>

                  <button
                    type="button"
                    disabled={localAiLoading || museLoading}
                    onClick={() => {
                      void fetchLocalAiStatus(draft.localOllamaUrl, true);
                      if (isMuseMode) void fetchMuseStatus();
                    }}
                    className="inline-flex items-center gap-1 text-[11px] font-medium text-cyan-600 dark:text-cyan-300 hover:underline cursor-pointer disabled:opacity-50"
                  >
                    <RefreshCw className={`w-3 h-3 ${localAiLoading || museLoading ? 'animate-spin' : ''}`} />
                    <span>Kiểm tra lại</span>
                  </button>
                </div>

                {/* Setup action buttons if missing Python packages or Ollama/Muse readiness */}
                {(!localAiStatus?.fasterWhisperInstalled ||
                  !localAiStatus?.rapidOcrInstalled ||
                  (!isMuseMode && (!localAiStatus?.ollamaReachable || !isSelectedModelInstalled)) ||
                  (isMuseMode && !museReady)) && (
                  <div className="flex flex-wrap items-center gap-2">
                    {(!localAiStatus?.fasterWhisperInstalled || !localAiStatus?.rapidOcrInstalled) && (
                      <button
                        type="button"
                        disabled={localPyInstalling}
                        onClick={handleInstallLocalPython}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[11px] font-bold text-slate-950 bg-amber-400 hover:bg-amber-300 disabled:opacity-50 transition cursor-pointer"
                      >
                        {localPyInstalling ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Download className="w-3.5 h-3.5" />
                        )}
                        <span>
                          {localPyInstalling
                            ? 'Đang cài Whisper + RapidOCR...'
                            : 'Cài Faster-Whisper + RapidOCR'}
                        </span>
                      </button>
                    )}

                    {!isMuseMode && localAiStatus?.ollamaReachable && !isSelectedModelInstalled && (
                      <button
                        type="button"
                        disabled={localOllamaPulling}
                        onClick={handlePullOllamaModel}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[11px] font-bold text-white bg-violet-600 hover:bg-violet-500 disabled:opacity-50 transition cursor-pointer"
                      >
                        {localOllamaPulling ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Download className="w-3.5 h-3.5" />
                        )}
                        <span>
                          {localOllamaPulling
                            ? `Đang tải ${selectedModel}...`
                            : `Tải ${selectedModel} về Ollama`}
                        </span>
                      </button>
                    )}

                    {!isMuseMode && !localAiStatus?.ollamaReachable && (
                      <span className="text-[11px] text-slate-500 dark:text-slate-400">
                        Chưa thấy Ollama chạy tại máy tính — hãy cài/mở Ollama rồi chạy{' '}
                        <code className="font-mono text-violet-600 dark:text-violet-300">
                          ollama pull {selectedModel}
                        </code>
                        .
                      </span>
                    )}

                    {isMuseMode && !museReady && (
                      <span className="text-[11px] text-amber-700 dark:text-amber-300">
                        {museStatus?.error ||
                          'Vào mục Cài đặt > Muse2API để khởi chạy dịch vụ và nạp Cookie các tài khoản AI Muse (hệ thống tự xoay vòng đều khi dịch).'}
                      </span>
                    )}
                  </div>
                )}

                {localAiNotice && (
                  <p className="text-[11px] text-cyan-700 dark:text-cyan-300">{localAiNotice}</p>
                )}
                {localAiError && (
                  <p className="text-[11px] text-rose-600 dark:text-rose-300">{localAiError}</p>
                )}

                {/* Whisper, OCR & Optional Ollama Settings */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  {!isMuseMode && (
                    <div>
                      <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                        Model dịch ngữ cảnh (Ollama)
                      </label>
                      <select
                        value={selectedModel}
                        onChange={(e) =>
                          updateDraft((prev) => ({ ...prev, localOllamaModel: e.target.value }))
                        }
                        className={`${fieldClass} cursor-pointer`}
                      >
                        {knownModels.map((m) => (
                          <option key={m} value={m}>
                            {m === 'qwen2.5:3b'
                              ? 'qwen2.5:3b · Nhẹ ~2.2GB RAM (Khuyên dùng 16GB)'
                              : m === 'qwen2.5:7b'
                              ? 'qwen2.5:7b · Dịch sâu ~4.8GB RAM'
                              : m}
                            {installedModels.some((im) => im.toLowerCase().startsWith(m.toLowerCase()))
                              ? ' ✓'
                              : ''}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}

                  <div>
                    <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                      Nhận dạng giọng nói (Whisper CPU int8)
                    </label>
                    <select
                      value={draft.localWhisperModel}
                      onChange={(e) =>
                        updateDraft((prev) => ({
                          ...prev,
                          localWhisperModel: e.target.value as LocalWhisperModel,
                        }))
                      }
                      className={`${fieldClass} cursor-pointer`}
                    >
                      <option value="small">Whisper small · Chuẩn Trung/Anh (~1GB RAM)</option>
                      <option value="base">Whisper base · Siêu nhanh (~500MB RAM)</option>
                      <option value="medium">Whisper medium · Chính xác cao (~2.5GB RAM)</option>
                    </select>
                  </div>

                  <div>
                    <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                      Quét chữ cứng màn hình (RapidOCR ONNX)
                    </label>
                    <select
                      value={draft.localOcrMode}
                      onChange={(e) =>
                        updateDraft((prev) => ({
                          ...prev,
                          localOcrMode: e.target.value as LocalOcrMode,
                        }))
                      }
                      className={`${fieldClass} cursor-pointer`}
                    >
                      <option value="auto_fallback">
                        Ưu tiên giọng nói · Tự quét bù OCR khoảng thiếu thoại (Nhanh nhất)
                      </option>
                      <option value="always">Luôn kết hợp cả giọng nói + quét OCR</option>
                      <option value="off">Tắt OCR (Chỉ nhận dạng giọng nói — Bỏ qua quét chữ)</option>
                    </select>
                  </div>

                  {draft.localOcrMode !== 'off' && (
                    <div>
                      <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                        Tốc độ quét RapidOCR
                      </label>
                      <select
                        value={draft.localOcrSpeed || 'fast'}
                        onChange={(e) =>
                          updateDraft((prev) => ({
                            ...prev,
                            localOcrSpeed: e.target.value as LocalOcrSpeed,
                          }))
                        }
                        className={`${fieldClass} cursor-pointer`}
                      >
                        <option value="fast">
                          Tăng tốc 3–5x (Khuyên dùng — Khóa dải sub + bỏ khung trùng)
                        </option>
                        <option value="balanced">
                          Quét kỹ (1.0 fps — Cho video đổi chữ phụ đề cực nhanh)
                        </option>
                      </select>
                    </div>
                  )}

                  {!isMuseMode && (
                    <div>
                      <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                        Địa chỉ Ollama (khóa ngữ cảnh num_ctx: {draft.localNumCtx})
                      </label>
                      <input
                        type="text"
                        value={draft.localOllamaUrl}
                        onChange={(e) =>
                          updateDraft((prev) => ({ ...prev, localOllamaUrl: e.target.value }))
                        }
                        placeholder="http://127.0.0.1:11434"
                        className={`${fieldClass} font-mono`}
                      />
                    </div>
                  )}
                </div>

                {draft.aiBrainMode === 'local' && draft.voiceEngine !== 'vieneu' && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-emerald-500/10 border border-emerald-500/25 px-3 py-2 text-[11px] text-emerald-700 dark:text-emerald-300">
                    <span>
                      Đang dùng giọng đọc Gemini AI — chuyển sang VieNeu-TTS để toàn bộ quy trình chạy 100% Offline không tốn API.
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        updateDraft((prev) => ({
                          ...prev,
                          voiceEngine: 'vieneu',
                          targetLanguage: 'vi',
                        }))
                      }
                      className="font-bold underline cursor-pointer whitespace-nowrap"
                    >
                      Bật trọn bộ 100% Offline
                    </button>
                  </div>
                )}

                {isMuseMode && (
                  <div className="rounded-xl bg-violet-500/10 border border-violet-500/30 p-3 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <GraduationCap className="w-4 h-4 text-violet-600 dark:text-violet-300 shrink-0" />
                        <div className="text-[11px]">
                          <div className="font-bold text-slate-900 dark:text-white">
                            Gemini Đào Tạo &amp; Soát Sót Chữ cho AI Muse
                            {museTrainerState ? ` · Giáo trình v${museTrainerState.playbookVersion}` : ''}
                          </div>
                          <div className="text-slate-600 dark:text-slate-300">
                            {museTrainerState?.lastScoreAfter !== undefined
                              ? `Điểm dịch gần nhất: ${museTrainerState.lastScoreBefore ?? 0} → ${museTrainerState.lastScoreAfter}/100 (Đủ chữ: ${museTrainerState.lastCompletenessAfter ?? 0}%)`
                              : 'Tích hợp sẵn luật chống sót chữ, từ điển lóng & câu mẫu chuẩn từ Gemini.'}
                          </div>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => setShowMuseTrainerModal(true)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[11px] font-bold text-white bg-gradient-to-r from-violet-600 to-cyan-500 hover:brightness-110 cursor-pointer shrink-0"
                      >
                        <GraduationCap className="w-3.5 h-3.5" />
                        <span>Huấn luyện Muse với Gemini</span>
                      </button>
                    </div>
                    {museTrainerState && (
                      <label className="flex items-center justify-between gap-2 pt-1.5 border-t border-violet-500/20 text-[11px] cursor-pointer">
                        <span className="text-slate-700 dark:text-slate-200">
                          Để Gemini kèm cặp sửa lỗi đồng âm &amp; rà sót chữ trực tiếp trên từng video khi Muse dịch
                        </span>
                        <input
                          type="checkbox"
                          disabled={togglingMuseCoach}
                          checked={museTrainerState.geminiCoachPerVideo}
                          onChange={(e) => void handleToggleMuseCoachPerVideo(e.target.checked)}
                          className="w-4 h-4 accent-violet-500 rounded cursor-pointer"
                        />
                      </label>
                    )}
                  </div>
                )}

                {isMuseMode && draft.voiceEngine !== 'vieneu' && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-emerald-500/10 border border-emerald-500/25 px-3 py-2 text-[11px] text-emerald-700 dark:text-emerald-300">
                    <span>
                      Đang dùng giọng đọc Gemini AI — chuyển sang VieNeu-TTS để toàn bộ nhận dạng, dịch thuật và lồng tiếng dùng 0đ quota Gemini.
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        updateDraft((prev) => ({
                          ...prev,
                          voiceEngine: 'vieneu',
                          targetLanguage: 'vi',
                        }))
                      }
                      className="font-bold underline cursor-pointer whitespace-nowrap"
                    >
                      Dùng trọn bộ 0đ Gemini
                    </button>
                  </div>
                )}
              </div>
            );
          })()}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                Ngôn ngữ dịch &amp; lồng tiếng đích
              </label>
              <select
                value={draft.targetLanguage}
                onChange={(e) =>
                  updateDraft((prev) => ({
                    ...prev,
                    targetLanguage: e.target.value as BatchDubLanguage,
                  }))
                }
                className={`${fieldClass} cursor-pointer`}
              >
                {BATCH_DUB_LANGUAGES.map((lang) => (
                  <option key={lang.code} value={lang.code}>
                    {lang.label}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                Phong cách biên dịch ngữ cảnh
              </label>
              <select
                value={draft.translationStyle}
                onChange={(e) =>
                  updateDraft((prev) => ({
                    ...prev,
                    translationStyle: e.target.value as BatchTranslationStyle,
                  }))
                }
                className={`${fieldClass} cursor-pointer`}
              >
                {TRANSLATION_STYLES.map((st) => (
                  <option key={st.value} value={st.value}>
                    {st.label}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            {TRANSLATION_STYLES.find((s) => s.value === draft.translationStyle)?.hint} — tự động căn độ dài câu dịch khớp thời lượng gốc để lồng tiếng không bị dồn chữ.
          </p>
        </div>
    </>
  );

  const section3And4 = (
    <>
        {/* Section 3: Voice Dubbing & BGM Mix */}
        <div className="rounded-xl bg-slate-50/70 dark:bg-[#0c1021]/70 border border-slate-200 dark:border-slate-400/20 p-4 space-y-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-bold text-slate-900 dark:text-white">
              <Mic className="w-4 h-4 text-emerald-600 dark:text-emerald-300" />
              <span>3. Giọng đọc lồng tiếng khớp từng câu &amp; Âm nền</span>
            </div>

            <div className="inline-flex rounded-xl border border-slate-200 dark:border-slate-400/20 overflow-hidden text-[11px]">
              {(
                [
                  { id: 'gemini', label: 'Gemini AI (Đa ngữ)' },
                  { id: 'vieneu', label: 'VieNeu-TTS (Tiếng Việt)' },
                ] as { id: BatchVoiceEngine; label: string }[]
              ).map((eng) => (
                <button
                  key={eng.id}
                  type="button"
                  onClick={() => {
                    stopPreviewAudio();
                    setPreviewError('');
                    updateDraft((prev) => ({
                      ...prev,
                      voiceEngine: eng.id,
                      ...(eng.id === 'vieneu' ? { targetLanguage: 'vi' as BatchDubLanguage } : {}),
                    }));
                  }}
                  className={`px-3 py-1.5 font-semibold transition cursor-pointer ${
                    draft.voiceEngine === eng.id
                      ? 'bg-emerald-500 text-slate-950'
                      : 'bg-white dark:bg-[#131a35] text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-white/5'
                  }`}
                >
                  {eng.label}
                </button>
              ))}
            </div>
          </div>

          {draft.voiceEngine === 'vieneu' ? (
            <div className="space-y-2.5">
              {draft.targetLanguage !== 'vi' && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-amber-500/10 border border-amber-500/30 px-3 py-2 text-[11px] text-amber-700 dark:text-amber-300">
                  <span>Thư viện VieNeu-TTS chuyên dụng cho Tiếng Việt.</span>
                  <button
                    type="button"
                    onClick={() => updateDraft((prev) => ({ ...prev, targetLanguage: 'vi' }))}
                    className="font-bold underline cursor-pointer"
                  >
                    Chuyển ngôn ngữ sang Tiếng Việt
                  </button>
                </div>
              )}

              {vieneuLoading ? (
                <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400 py-2">
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-cyan-500" />
                  <span>Đang tải thư viện giọng đọc VieNeu-TTS tiếng Việt...</span>
                </div>
              ) : vieneuAvailable ? (
                <>
                  <div className="flex flex-wrap sm:flex-nowrap items-end gap-2">
                    <div className="flex-1 min-w-[200px]">
                      <label className="flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                        <span>
                          Thư viện giọng đọc VieNeu-TTS ({vieneuVoices.length} giọng tiếng Việt
                          {vieneuModeLabel ? ` · ${vieneuModeLabel}` : ''})
                        </span>
                        <button
                          type="button"
                          onClick={() => void fetchVieNeuVoices(true)}
                          className="inline-flex items-center gap-1 text-cyan-600 dark:text-cyan-300 hover:underline cursor-pointer"
                          title="Tải lại danh sách giọng VieNeu đầy đủ (v3turbo)"
                        >
                          <RefreshCw className="w-3 h-3" />
                          <span>Làm mới</span>
                        </button>
                      </label>
                      <select
                        value={draft.vieneuVoiceId}
                        onChange={(e) =>
                          updateDraft((prev) => ({ ...prev, vieneuVoiceId: e.target.value }))
                        }
                        className={`${fieldClass} cursor-pointer`}
                      >
                        <option value="">Giọng VieNeu mặc định (Tự chọn)</option>
                        {vieneuVoices.map((v) => (
                          <option key={v.id} value={v.id}>
                            {v.description && v.description !== v.id
                              ? `${v.id} · ${v.description}`
                              : v.id}
                          </option>
                        ))}
                      </select>
                    </div>

                    <button
                      type="button"
                      disabled={isPreviewingVoice}
                      onClick={handlePreviewVoice}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-500/35 text-cyan-700 dark:text-cyan-300 transition whitespace-nowrap cursor-pointer disabled:opacity-50"
                    >
                      {isPreviewingVoice ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : isPlayingVoice ? (
                        <Square className="w-3.5 h-3.5" />
                      ) : (
                        <Play className="w-3.5 h-3.5" />
                      )}
                      <span>{isPlayingVoice ? 'Dừng nghe' : 'Nghe thử giọng'}</span>
                    </button>
                  </div>
                  <p className="text-[11px] text-emerald-700 dark:text-emerald-300/90">
                    Đang kết nối: {vieneuEngineLabel || 'VieNeu-TTS (Tiếng Việt Offline · ONNX)'} — chạy cục bộ miễn phí, không giới hạn quota.
                  </p>
                </>
              ) : (
                <div className="rounded-xl bg-amber-500/10 border border-amber-500/30 p-3 space-y-2">
                  <div className="text-xs font-semibold text-amber-700 dark:text-amber-300">
                    Thư viện VieNeu-TTS tiếng Việt chưa được cài trên máy chủ
                  </div>
                  <p className="text-[11px] text-slate-600 dark:text-slate-300">
                    Bấm nút bên dưới để tự động tải và kích hoạt bộ giọng đọc tiếng Việt VieNeu-TTS Offline, hoặc chuyển sang tab Gemini AI.
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={vieneuInstalling}
                      onClick={handleInstallVieNeu}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold text-slate-950 bg-amber-400 hover:bg-amber-300 disabled:opacity-50 transition cursor-pointer"
                    >
                      {vieneuInstalling ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Download className="w-3.5 h-3.5" />
                      )}
                      <span>{vieneuInstalling ? 'Đang cài VieNeu-TTS...' : 'Tải & Cài VieNeu-TTS Offline'}</span>
                    </button>
                    <button
                      type="button"
                      disabled={vieneuInstalling}
                      onClick={() => void fetchVieNeuVoices(true)}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs font-medium bg-white dark:bg-white/10 border border-slate-200 dark:border-white/10 text-slate-700 dark:text-slate-200 cursor-pointer"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      <span>Kiểm tra lại</span>
                    </button>
                  </div>
                </div>
              )}

              {vieneuStatusMsg && (
                <p className="text-[11px] text-cyan-700 dark:text-cyan-300">{vieneuStatusMsg}</p>
              )}
            </div>
          ) : (
            <>
              <div className="flex flex-wrap sm:flex-nowrap items-end gap-2">
                <div className="flex-1 min-w-[200px]">
                  <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                    Giọng đọc Gemini AI đa ngôn ngữ
                  </label>
                  <select
                    value={draft.voiceName}
                    onChange={(e) =>
                      updateDraft((prev) => ({
                        ...prev,
                        voiceName: e.target.value as GeminiTtsVoiceId,
                      }))
                    }
                    className={`${fieldClass} cursor-pointer`}
                  >
                    {DUB_VOICES.map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.label}
                      </option>
                    ))}
                  </select>
                </div>

                <button
                  type="button"
                  disabled={isPreviewingVoice}
                  onClick={handlePreviewVoice}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-500/35 text-cyan-700 dark:text-cyan-300 transition whitespace-nowrap cursor-pointer disabled:opacity-50"
                >
                  {isPreviewingVoice ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : isPlayingVoice ? (
                    <Square className="w-3.5 h-3.5" />
                  ) : (
                    <Play className="w-3.5 h-3.5" />
                  )}
                  <span>{isPlayingVoice ? 'Dừng nghe' : 'Nghe thử giọng'}</span>
                </button>
              </div>

              <div>
                <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                  Ghi chú sắc thái giọng đọc (tùy chọn)
                </label>
                <input
                  type="text"
                  value={draft.voiceStylePrompt || ''}
                  onChange={(e) =>
                    updateDraft((prev) => ({ ...prev, voiceStylePrompt: e.target.value }))
                  }
                  placeholder="VD: Giọng review phim hào hứng, nhấn nhá rõ ràng, hơi nhanh..."
                  className={fieldClass}
                />
              </div>
            </>
          )}

          {previewError && (
            <p className="text-[11px] text-rose-600 dark:text-rose-300">{previewError}</p>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
            <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-700 dark:text-slate-200 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={draft.preserveOriginalBgm}
                onChange={(e) =>
                  updateDraft((prev) => ({ ...prev, preserveOriginalBgm: e.target.checked }))
                }
                className="w-4 h-4 rounded accent-emerald-500 cursor-pointer"
              />
              <span>Giữ nhỏ nhạc nền / tiếng động gốc</span>
            </label>

            <div className="space-y-1">
              <div className="flex items-center justify-between text-[11px]">
                <span className="inline-flex items-center gap-1 text-slate-500 dark:text-slate-400">
                  <Volume2 className="w-3.5 h-3.5" />
                  <span>Âm lượng nền gốc</span>
                </span>
                <span className="font-mono tabular-nums font-semibold text-cyan-700 dark:text-cyan-300">
                  {Math.round(draft.originalAudioVolume * 100)}%
                </span>
              </div>
              <input
                type="range"
                min={0}
                max={40}
                step={2}
                disabled={!draft.preserveOriginalBgm}
                value={Math.round(draft.originalAudioVolume * 100)}
                onChange={(e) =>
                  updateDraft((prev) => ({
                    ...prev,
                    originalAudioVolume: Number(e.target.value) / 100,
                  }))
                }
                className="w-full accent-emerald-500 cursor-pointer disabled:opacity-40"
              />
            </div>
          </div>
        </div>

        {/* Section 4: New Subtitle Styling (Style cards, Font, Size %, Text/Highlight/Outline Colors) */}
        <div className="rounded-xl bg-slate-50/70 dark:bg-[#0c1021]/70 border border-slate-200 dark:border-slate-400/20 p-4 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="space-y-0.5">
              <div className="flex items-center gap-1.5 text-xs font-bold text-slate-900 dark:text-white">
                <Subtitles className="w-4 h-4 text-amber-500 dark:text-amber-300" />
                <span>4. Kiểu phụ đề mới, Font chữ, Cỡ chữ &amp; Màu sắc</span>
              </div>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Tùy chỉnh phong cách phụ đề gắn trực tiếp vào video xuất ra.
              </p>
            </div>
            <label className="ios-switch" title="Bật / Tắt gắn phụ đề mới lên video">
              <input
                type="checkbox"
                checked={draft.burnNewSubtitles}
                onChange={(e) =>
                  updateDraft((prev) => ({ ...prev, burnNewSubtitles: e.target.checked }))
                }
              />
              <span className="ios-slider" />
            </label>
          </div>

          <div className={draft.burnNewSubtitles ? 'space-y-4' : 'space-y-4 opacity-45 pointer-events-none'}>
            {/* 6 Subtitle Style Visual Cards */}
            <div className="space-y-2">
              <div className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                Kiểu phụ đề
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                {SUBTITLE_STYLE_CARDS.map((card) => {
                  const selected = draft.subtitleStyle === card.id;
                  return (
                    <button
                      key={card.id}
                      type="button"
                      onClick={() => updateDraft((prev) => ({ ...prev, subtitleStyle: card.id }))}
                      className={`rounded-xl overflow-hidden border text-left transition cursor-pointer ${
                        selected
                          ? 'border-amber-400 ring-1 ring-amber-400/50'
                          : 'border-slate-200 dark:border-slate-400/20 hover:border-slate-400/50'
                      }`}
                    >
                      <div className="h-14 px-2 bg-gradient-to-b from-[#2c2c24] via-[#26251f] to-[#1e1e1a] flex items-center justify-center text-center overflow-hidden">
                        {renderStyledSubtitleSample(card.id, 12, true)}
                      </div>
                      <div
                        className={`px-3 py-1.5 text-xs font-semibold bg-white dark:bg-[#0e111b] border-t border-slate-200/70 dark:border-white/10 ${
                          selected
                            ? 'text-amber-600 dark:text-amber-400'
                            : 'text-slate-700 dark:text-slate-300'
                        }`}
                      >
                        {card.label}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Font + Size % */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5 items-end">
              <div>
                <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                  Font chữ
                </label>
                <select
                  value={draft.subtitleFontFamily}
                  onChange={(e) =>
                    updateDraft((prev) => ({ ...prev, subtitleFontFamily: e.target.value }))
                  }
                  className={`${fieldClass} cursor-pointer`}
                >
                  {BATCH_SUBTITLE_FONTS.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.label}
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-slate-600 dark:text-slate-300 font-medium">Cỡ chữ</span>
                  <span className="font-mono tabular-nums font-bold text-amber-600 dark:text-amber-300">
                    {Number(draft.subtitleFontSizePercent).toFixed(1)}%
                  </span>
                </div>
                <input
                  type="range"
                  min={2.5}
                  max={9.0}
                  step={0.5}
                  value={draft.subtitleFontSizePercent}
                  onChange={(e) =>
                    updateDraft((prev) => ({
                      ...prev,
                      subtitleFontSizePercent: Number(e.target.value),
                    }))
                  }
                  className="w-full accent-amber-400 cursor-pointer"
                />
              </div>
            </div>

            {/* Colors: Text, Highlight, Outline */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              {(
                [
                  { key: 'subtitleTextColor', label: 'Màu chữ' },
                  { key: 'subtitleHighlightColor', label: 'Màu nhấn' },
                  { key: 'subtitleOutlineColor', label: 'Màu viền' },
                ] as const
              ).map((item) => {
                const val = draft[item.key];
                return (
                  <label
                    key={item.key}
                    className="flex items-center justify-between gap-2 rounded-xl bg-white dark:bg-[#131a35]/80 border border-slate-200 dark:border-slate-400/20 px-3 py-2 cursor-pointer"
                  >
                    <span className="text-xs font-medium text-slate-700 dark:text-slate-200">
                      {item.label}
                    </span>
                    <span className="inline-flex items-center gap-2">
                      <input
                        type="color"
                        value={val}
                        onChange={(e) =>
                          updateDraft((prev) => ({
                            ...prev,
                            [item.key]: e.target.value.toUpperCase(),
                          }))
                        }
                        className="w-7 h-7 rounded-lg border border-slate-300 dark:border-slate-500 bg-transparent cursor-pointer p-0.5"
                      />
                      <span className="font-mono text-[11px] font-semibold text-slate-600 dark:text-slate-300 uppercase">
                        {val}
                      </span>
                    </span>
                  </label>
                );
              })}
            </div>
          </div>
        </div>
    </>
  );

  const bodyContent = (
    <>
      {/* Master Enable Toggle */}
      <div className="flex items-center justify-between gap-3 rounded-xl bg-slate-50 dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/20 px-4 py-3">
        <div>
          <div className="text-xs font-bold text-slate-900 dark:text-white">
            {masterToggleTitle || 'Kích hoạt xử lý Việt hóa / Đa ngôn ngữ khi tải hàng loạt'}
          </div>
          <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
            {masterToggleDesc || 'Áp dụng cho mọi video định dạng MP4 / MKV / WEBM sau khi tải xong từ hàng đợi.'}
          </p>
        </div>
        <label className="ios-switch shrink-0">
          <input
            type="checkbox"
            checked={draft.enabled}
            onChange={(e) => updateDraft((prev) => ({ ...prev, enabled: e.target.checked }))}
          />
          <span className="ios-slider" />
        </label>
      </div>

      {wideLayout ? (
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 items-start">
          <div className="xl:col-span-6 space-y-4">{section1And2}</div>
          <div className="xl:col-span-6 space-y-4">{section3And4}</div>
        </div>
      ) : (
        <>
          {section1And2}
          {section3And4}
        </>
      )}

      {/* Footer */}
      {liveSync ? (
          <div className="flex items-center justify-between pt-2 border-t border-slate-200/80 dark:border-slate-400/20">
            <span className="text-[11px] text-slate-500 dark:text-slate-400">
              Mọi thay đổi được tự động lưu và áp dụng ngay
            </span>
            <button
              type="button"
              onClick={handleReset}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-white/10 rounded-xl transition cursor-pointer"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>Đặt lại mặc định</span>
            </button>
          </div>
        ) : (
          <div className="flex items-center justify-between pt-3 border-t border-slate-200/80 dark:border-slate-400/20">
            <button
              type="button"
              onClick={handleReset}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-white/10 rounded-xl transition cursor-pointer"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>Đặt lại mặc định</span>
            </button>

            <div className="flex items-center gap-2.5">
              <button
                type="button"
                onClick={() => {
                  stopPreviewAudio();
                  onClose?.();
                }}
                className="px-4 py-2 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-white/10 rounded-xl transition cursor-pointer"
              >
                Đóng
              </button>
              <button
                type="button"
                onClick={handleSave}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-bold text-slate-950 bg-gradient-to-r from-emerald-500 to-cyan-500 hover:brightness-110 rounded-xl transition cursor-pointer"
              >
                <Check className="w-4 h-4" />
                <span>Lưu &amp; Áp dụng</span>
              </button>
            </div>
          </div>
        )}
    </>
  );

  if (liveSync) {
    return (
      <div className="space-y-4">
        {bodyContent}
        <MuseTrainerModal
          isOpen={showMuseTrainerModal}
          onClose={() => setShowMuseTrainerModal(false)}
          defaultLanguage={draft.targetLanguage}
          defaultStyle={draft.translationStyle}
          onStateChanged={(next) => setMuseTrainerState(next)}
        />
      </div>
    );
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm"
    >
      <div className="glass-card-accent rounded-2xl w-full max-w-2xl max-h-[92vh] overflow-y-auto shadow-2xl p-6 space-y-5">
        {/* Header */}
        <div className="flex items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <span className="p-1.5 rounded-lg bg-emerald-500/20 text-emerald-600 dark:text-emerald-300">
                <Languages className="w-5 h-5" />
              </span>
              <h2 className="font-display text-base font-bold text-slate-900 dark:text-white">
                Xóa sub Trung, Dịch ngữ cảnh &amp; Lồng tiếng AI
              </h2>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Tự động xóa phụ đề Trung, chuyển tỷ lệ khung hình, nhận dạng &amp; dịch đúng ngữ cảnh, lồng tiếng khớp từng câu và gắn phụ đề chuẩn phong cách đăng kênh.
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              stopPreviewAudio();
              onClose?.();
            }}
            className="p-1.5 text-slate-400 hover:text-slate-700 dark:hover:text-white rounded-lg hover:bg-slate-100 dark:hover:bg-white/10 transition cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>
        {bodyContent}
      </div>

      <MuseTrainerModal
        isOpen={showMuseTrainerModal}
        onClose={() => setShowMuseTrainerModal(false)}
        defaultLanguage={draft.targetLanguage}
        defaultStyle={draft.translationStyle}
        onStateChanged={(next) => setMuseTrainerState(next)}
      />
    </div>
  );
};

export const BatchLocalizationModal: React.FC<BatchLocalizationModalProps> = ({
  isOpen,
  config,
  onSave,
  onClose,
}) => {
  return (
    <BatchLocalizationEditor
      config={config}
      active={isOpen}
      liveSync={false}
      onChange={onSave}
      onClose={onClose}
    />
  );
};
