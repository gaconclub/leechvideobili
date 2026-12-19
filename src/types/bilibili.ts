export type OutputFormat = 'mp4' | 'mkv' | 'webm' | 'mp3' | 'm4a';

export type WatermarkMode =
  | 'auto'
  | 'none'
  | 'top-right'
  | 'top-left'
  | 'bottom-right'
  | 'bottom-left';

export type LogoPosition =
  | 'top-right'
  | 'top-left'
  | 'bottom-right'
  | 'bottom-left'
  | 'center';

export interface CustomLogoConfig {
  enabled: boolean;
  dataUrl?: string; // base64 data url of logo image
  fileName?: string;
  position: LogoPosition;
  scalePercent: number; // 10, 15, 20, 25 % of video width
  opacity: number; // 0.2 to 1.0
  margin: number; // px from edge
}

export type MirrorMode = 'none' | 'horizontal' | 'vertical';

export interface VideoTransformConfig {
  speed: number; // 0.5 to 2.0 (1.0 = normal)
  mirror: MirrorMode;
  zoomPercent: number; // 50 to 150 (100 = normal)
}

export type BatchDubLanguage = 'vi' | 'en' | 'id' | 'th' | 'ja' | 'ko' | 'es' | 'fr';

export type BatchSubRemoveMode =
  | 'auto_detect'
  | 'blur_band'
  | 'delogo_band'
  | 'black_bar'
  | 'none';

export type BatchTranslationStyle =
  | 'natural_drama'
  | 'energetic_review'
  | 'documentary'
  | 'literal';

export type BatchSubtitleStyle =
  | 'classic'
  | 'cinema'
  | 'box'
  | 'tiktok'
  | 'karaoke'
  | 'pop';

export type BatchAspectRatio = 'original' | '9:16' | '16:9' | '1:1';

export type BatchAspectFitMode = 'blur_pad' | 'cover';

export type BatchVoiceEngine = 'gemini' | 'vieneu';

export type BatchAiBrainMode = 'gemini' | 'hybrid' | 'local' | 'muse';

export type LocalWhisperModel = 'small' | 'base' | 'medium';

export type LocalOcrMode = 'auto_fallback' | 'always' | 'off';

export type LocalOcrSpeed = 'fast' | 'balanced';

export interface LocalAiStatusInfo {
  pythonAvailable: boolean;
  pythonCmd?: string;
  pythonVersion?: string;
  fasterWhisperInstalled: boolean;
  rapidOcrInstalled: boolean;
  ollamaUrl: string;
  ollamaReachable: boolean;
  ollamaModels: string[];
  hasQwen3b: boolean;
  hasQwen7b: boolean;
  readyForOffline: boolean;
  error?: string;
}

export const BATCH_SUBTITLE_FONTS: { id: string; label: string; cssFamily: string }[] = [
  { id: 'Arial', label: 'Arial (Gọn, phổ biến)', cssFamily: 'Arial, "Noto Sans", sans-serif' },
  { id: 'Noto Sans', label: 'Noto Sans (Chuẩn tiếng Việt & Đa ngữ)', cssFamily: '"Noto Sans", sans-serif' },
  { id: 'DejaVu Sans', label: 'DejaVu Sans (Đậm, sắc nét)', cssFamily: '"DejaVu Sans", sans-serif' },
  { id: 'Liberation Sans', label: 'Liberation Sans (Hiện đại)', cssFamily: '"Liberation Sans", Arial, sans-serif' },
  { id: 'Liberation Serif', label: 'Serif Điện Ảnh (Có chân)', cssFamily: '"Liberation Serif", Georgia, serif' },
  { id: 'JetBrains Mono', label: 'JetBrains Mono (Công nghệ)', cssFamily: '"JetBrains Mono", monospace' },
];

export interface BatchLocalizationConfig {
  enabled: boolean;
  aiBrainMode: BatchAiBrainMode;
  localOllamaUrl: string;
  localOllamaModel: string;
  localWhisperModel: LocalWhisperModel;
  localOcrMode: LocalOcrMode;
  localOcrSpeed?: LocalOcrSpeed;
  localNumCtx: number;
  removeChineseSub: boolean;
  subRemoveMode: BatchSubRemoveMode;
  subBandTopPercent: number; // 40..92
  subBandHeightPercent: number; // 6..35
  aspectRatio: BatchAspectRatio;
  aspectFitMode: BatchAspectFitMode;
  targetLanguage: BatchDubLanguage;
  translationStyle: BatchTranslationStyle;
  voiceEngine: BatchVoiceEngine;
  voiceName: GeminiTtsVoiceId;
  vieneuVoiceId: string;
  voiceStylePrompt?: string;
  preserveOriginalBgm: boolean;
  originalAudioVolume: number; // 0..0.5
  burnNewSubtitles: boolean;
  subtitleFontSize: 'small' | 'medium' | 'large';
  subtitleStyle: BatchSubtitleStyle;
  subtitleFontFamily: string;
  subtitleFontSizePercent: number; // 2.5..9.0
  subtitleTextColor: string; // #RRGGBB
  subtitleHighlightColor: string; // #RRGGBB
  subtitleOutlineColor: string; // #RRGGBB
}

export const BATCH_DUB_LANGUAGES: { code: BatchDubLanguage; label: string; short: string }[] = [
  { code: 'vi', label: 'Tiếng Việt (Vietnam)', short: 'VI' },
  { code: 'en', label: 'Tiếng Anh (English)', short: 'EN' },
  { code: 'id', label: 'Tiếng Indonesia (Bahasa)', short: 'ID' },
  { code: 'th', label: 'Tiếng Thái (ภาษาไทย)', short: 'TH' },
  { code: 'ja', label: 'Tiếng Nhật (日本語)', short: 'JA' },
  { code: 'ko', label: 'Tiếng Hàn (한국어)', short: 'KO' },
  { code: 'es', label: 'Tiếng Tây Ban Nha (Español)', short: 'ES' },
  { code: 'fr', label: 'Tiếng Pháp (Français)', short: 'FR' },
];

export const DEFAULT_BATCH_LOCALIZATION: BatchLocalizationConfig = {
  enabled: false,
  aiBrainMode: 'gemini',
  localOllamaUrl: 'http://127.0.0.1:11434',
  localOllamaModel: 'qwen2.5:3b',
  localWhisperModel: 'small',
  localOcrMode: 'auto_fallback',
  localOcrSpeed: 'fast',
  localNumCtx: 2048,
  removeChineseSub: true,
  subRemoveMode: 'auto_detect',
  subBandTopPercent: 78,
  subBandHeightPercent: 10,
  aspectRatio: 'original',
  aspectFitMode: 'blur_pad',
  targetLanguage: 'vi',
  translationStyle: 'natural_drama',
  voiceEngine: 'gemini',
  voiceName: 'Kore',
  vieneuVoiceId: '',
  voiceStylePrompt: '',
  preserveOriginalBgm: true,
  originalAudioVolume: 0.14,
  burnNewSubtitles: true,
  subtitleFontSize: 'medium',
  subtitleStyle: 'classic',
  subtitleFontFamily: 'Arial',
  subtitleFontSizePercent: 5.0,
  subtitleTextColor: '#FFFFFF',
  subtitleHighlightColor: '#FFE500',
  subtitleOutlineColor: '#000000',
};

export interface QualityOption {
  qn: number;
  label: string;
}

export type JobStatus =
  | 'idle'
  | 'queued'
  | 'downloading'
  | 'processing'
  | 'paused'
  | 'completed'
  | 'error';

export type JobStageKey = 'download' | 'asr_ocr' | 'translate' | 'tts' | 'render';
export type JobStageStatus = 'pending' | 'active' | 'paused' | 'done' | 'error';

export interface JobStageProgress {
  key: JobStageKey;
  label: string;
  status: JobStageStatus;
  progress: number; // 0 - 100
  detail?: string;
}

export type VideoPlatform =
  | 'bilibili'
  | 'youtube'
  | 'tiktok'
  | 'douyin'
  | 'kuaishou'
  | 'xiaohongshu'
  | 'weibo'
  | 'xigua'
  | 'dailymotion'
  | 'facebook'
  | 'other';

export type TrendingPlatformId =
  | 'all'
  | 'youtube'
  | 'tiktok'
  | 'douyin'
  | 'bilibili'
  | 'kuaishou'
  | 'xiaohongshu'
  | 'weibo'
  | 'xigua'
  | 'dailymotion';

export type TrendingDurationFilter = 'all' | 'short' | 'medium' | 'long';
export type TrendingOrientationFilter = 'all' | 'vertical' | 'horizontal';
export type TrendingSortOption = 'best' | 'rising' | 'views' | 'engagement' | 'newest';
export type SearchSortOption = 'relevance' | 'views' | 'newest' | 'engagement';

export interface SearchApiResponse {
  query: string;
  translatedQuery?: string;
  videos: TrendingVideoItem[];
  platformStatuses: TrendingPlatformStatus[];
  updatedAt: number;
  fromCache?: boolean;
}

export interface TrendingVideoItem {
  id: string;
  platform: VideoPlatform;
  platformLabel: string;
  title: string;
  translatedTitle?: string;
  author: string;
  pic: string;
  sourceUrl: string;
  duration: number; // seconds
  views: number;
  likes?: number;
  comments?: number;
  pubdate?: number; // unix seconds
  publishedText?: string;
  score: number; // 0-99 composite trend score
  velocityPerHour?: number;
  category: string;
  categoryLabel: string;
  orientation: 'vertical' | 'horizontal' | 'unknown';
  rank?: number;
}

export interface TrendingTopicItem {
  id: string;
  platform: VideoPlatform;
  platformLabel: string;
  rank: number;
  title: string;
  translatedTitle?: string;
  hotValue: number;
  videoCount?: number;
  tag?: string;
  pic?: string;
  url: string;
  eventTime?: number;
}

export interface TrendingPlatformStatus {
  platform: TrendingPlatformId;
  label: string;
  status: 'ok' | 'partial' | 'cookie_required' | 'unavailable';
  count: number;
  message?: string;
  exploreUrl: string;
}

export interface TrendingApiResponse {
  videos: TrendingVideoItem[];
  topics: TrendingTopicItem[];
  platformStatuses: TrendingPlatformStatus[];
  updatedAt: number;
  fromCache?: boolean;
}

export const TRENDING_PLATFORMS: {
  id: TrendingPlatformId;
  label: string;
  exploreUrl: string;
}[] = [
  { id: 'all', label: 'Tất cả', exploreUrl: '' },
  { id: 'youtube', label: 'YouTube', exploreUrl: 'https://www.youtube.com' },
  { id: 'tiktok', label: 'TikTok', exploreUrl: 'https://www.tiktok.com/explore' },
  { id: 'douyin', label: 'Douyin', exploreUrl: 'https://www.douyin.com/hot' },
  { id: 'bilibili', label: 'Bilibili', exploreUrl: 'https://www.bilibili.com/v/popular/all' },
  { id: 'kuaishou', label: 'Kuaishou', exploreUrl: 'https://www.kuaishou.com/brilliant' },
  { id: 'xiaohongshu', label: 'Xiaohongshu', exploreUrl: 'https://www.xiaohongshu.com/explore' },
  { id: 'weibo', label: 'Weibo', exploreUrl: 'https://weibo.com/hot/search' },
  { id: 'xigua', label: 'Xigua', exploreUrl: 'https://www.ixigua.com' },
  { id: 'dailymotion', label: 'Dailymotion', exploreUrl: 'https://www.dailymotion.com' },
];

export const TRENDING_CATEGORIES: { id: string; label: string }[] = [
  { id: 'all', label: 'Đang hot' },
  { id: 'knowledge', label: 'Kiến thức' },
  { id: 'shortfilm', label: 'Phim ngắn' },
  { id: 'food', label: 'Ẩm thực' },
  { id: 'pets', label: 'Thú cưng' },
  { id: 'rural', label: 'Nông thôn' },
  { id: 'travel', label: 'Du lịch' },
  { id: 'auto', label: 'Ô tô' },
  { id: 'tech', label: 'Công nghệ' },
  { id: 'ai', label: 'AI' },
  { id: 'entertainment', label: 'Giải trí' },
  { id: 'sports', label: 'Thể thao' },
  { id: 'diy', label: 'Thủ công' },
  { id: 'vlog', label: 'Vlog' },
  { id: 'gaming', label: 'Game' },
  { id: 'anime', label: 'Anime' },
  { id: 'music', label: 'Âm nhạc' },
  { id: 'comedy', label: 'Chế / Hài' },
  { id: 'dance', label: 'Nhảy' },
];

export interface QueueVideoItem {
  id: string;
  platform?: VideoPlatform;
  bvid: string;
  aid: number;
  cid: number;
  page: number;
  totalPages: number;
  title: string;
  partTitle: string;
  author: string;
  duration: number; // seconds
  views?: number;
  pubdate?: number; // unix seconds
  pic: string;
  sourceUrl: string;
  availableQualities: QualityOption[];
  selectedQn: number; // 0 = auto best
  selectedFormat: OutputFormat;
  selectedWatermark: WatermarkMode;
  selected: boolean;
  // Runtime job state
  jobId?: string;
  status: JobStatus;
  progress: number; // 0 - 100
  speedBytesPerSec?: number;
  downloadedBytes?: number;
  totalBytes?: number;
  fileSize?: number;
  fileName?: string;
  stepLabel?: string;
  stages?: JobStageProgress[];
  savedToDisk?: boolean;
  saveError?: string;
  error?: string;
  ciMeta?: {
    projectId?: string | null;
    channelName?: string;
    targetLanguage?: string;
    subfolder?: string;
  };
  ciContentId?: string;
  ciIngestStatus?: 'analyzing' | 'done' | 'error';
  ciIngestError?: string;
  ciReAutoEdit?: boolean;
  ciReProjectId?: string;
  ciReStatus?: 'queued' | 'attaching' | 'ready' | 'error';
  ciReError?: string;
}

export interface InspectError {
  url: string;
  message: string;
}

export const WATERMARK_PRESETS: { value: WatermarkMode; label: string }[] = [
  { value: 'auto', label: 'Tự động phát hiện & xóa' },
  { value: 'none', label: 'Giữ nguyên gốc' },
  { value: 'top-right', label: 'Xóa góc trên phải' },
  { value: 'top-left', label: 'Xóa góc trên trái' },
  { value: 'bottom-right', label: 'Xóa góc dưới phải' },
  { value: 'bottom-left', label: 'Xóa góc dưới trái' },
];

export const RESOLUTION_PRESETS: QualityOption[] = [
  { qn: 0, label: 'Tốt nhất (Auto)' },
  { qn: 120, label: '4K (2160P)' },
  { qn: 116, label: '1080P60' },
  { qn: 112, label: '1080P+' },
  { qn: 80, label: '1080P' },
  { qn: 64, label: '720P' },
  { qn: 32, label: '480P' },
  { qn: 16, label: '360P' },
];

export const OUTPUT_FORMATS: { value: OutputFormat; label: string; desc: string }[] = [
  { value: 'mp4', label: 'MP4', desc: 'H.264 / AAC · Phổ biến nhất' },
  { value: 'mkv', label: 'MKV', desc: 'Matroska · Giữ nguyên chất lượng' },
  { value: 'webm', label: 'WEBM', desc: 'VP9 / Opus · Tối ưu web' },
  { value: 'mp3', label: 'MP3', desc: 'Chỉ âm thanh · 320 kbps' },
  { value: 'm4a', label: 'M4A', desc: 'Chỉ âm thanh · AAC gốc' },
];

export type StudioCreationMode = 'creative' | 'derivative';
export type StudioScriptMode = 'series' | 'independent_batch';
export type StudioProductionFormat = 'dialogue_film' | 'narration_story';
export type CharacterAgeGroup =
  | 'auto'
  | 'child'
  | 'youth'
  | 'adult_male'
  | 'adult_female'
  | 'middle_aged'
  | 'elderly';
export type CharacterGenderHint = 'auto' | 'male' | 'female';
export type BuiltInStudioVideoStyle =
  | 'professional'
  | 'cinematic'
  | 'cinematic_filmmaking'
  | 'anime'
  | 'stickman'
  | '3d_animation'
  | 'documentary'
  | 'comic'
  | 'vlog'
  | 'custom';

export type StudioVideoStyle = BuiltInStudioVideoStyle | `learned:${string}`;

export type DerivativeVisualMode = 'remix' | 'storyboard_motion' | 'gemini_omni' | 'muse2api_video' | 'qwen_video';
export type DerivativeStylePreset = 'none' | 'summary_fast' | 'storytelling_review' | 'top_list' | 'tips_tutorial';
export type GeminiTtsVoiceId =
  | 'Kore'
  | 'Puck'
  | 'Zephyr'
  | 'Charon'
  | 'Fenrir'
  | 'Aoede'
  | 'Leda'
  | 'Orus'
  | 'Callirrhoe'
  | 'Autonoe'
  | 'Enceladus'
  | 'Iapetus'
  | 'Umbriel'
  | 'Algieba'
  | 'Despina'
  | 'Erinome'
  | 'Algenib'
  | 'Rasalgethi'
  | 'Laomedeia'
  | 'Achernar'
  | 'Alnilam'
  | 'Schedar'
  | 'Gacrux'
  | 'Pulcherrima'
  | 'Achird'
  | 'Zubenelgenubi'
  | 'Vindemiatrix'
  | 'Sadachbia'
  | 'Sadaltager'
  | 'Sulafat';
export type DerivativeVoiceId = 'none' | GeminiTtsVoiceId;
export type DerivativeVoiceMode = 'ai_online' | 'offline_system' | 'none';
export type DerivativeMusicMode = 'none' | 'auto_adaptive' | 'ai_lyria' | 'public_free' | 'uploaded';
export type AiMusicStyleId =
  | 'auto_context'
  | 'country'
  | 'remix'
  | 'chamber'
  | 'kids_fun'
  | 'cinematic'
  | 'lofi_chill'
  | 'viet_folk'
  | 'bolero_romantic'
  | 'pop_upbeat'
  | 'suspense_mystery'
  | 'custom';
export type DerivativeAspectRatio = '9:16' | '16:9' | '1:1';
export type DerivativeOutputLanguage = 'vi' | 'en' | 'zh' | 'vi_en';

export type AiProviderId =
  | 'local_offline'
  | 'gemini'
  | 'openai'
  | 'meta'
  | 'muse2api'
  | 'xingchi'
  | 'alibaba';
export type ReferenceVideoAnalysisMode = 'detailed_description' | 'motion_copy';
export type MotionPreservationMode = 'preserve_100' | 'creative_80_20';
export type BrollSourceId = 'wikimedia' | 'auto' | 'pexels' | 'pixabay' | 'none';

export type CookieSiteId =
  | 'youtube'
  | 'tiktok'
  | 'bilibili'
  | 'douyin'
  | 'kuaishou'
  | 'xiaohongshu'
  | 'weibo'
  | 'xigua'
  | 'facebook'
  | 'muse'
  | 'other';

export type PerSiteCookies = Record<CookieSiteId, string>;

export interface OfflineTtsVoiceOption {
  id: string;
  description: string;
}

export interface StudioDefaultConfig {
  aiProvider: AiProviderId;
  brollSource: BrollSourceId;
  stylePreset: DerivativeStylePreset;
  aspectRatioMode: 'auto' | DerivativeAspectRatio;
  targetDurationSec: number; // 10 to 900 seconds (supports 10s up to 15 min)
  visualMode: DerivativeVisualMode;
  voice: DerivativeVoiceId;
  offlineVoice?: string;
  keepSourceAudio: boolean;
}

export interface StudioUploadedAsset {
  assetId: string;
  fileName: string;
  fileSize: number;
  durationSec: number;
  resolution: string;
  keyframes: string[]; // base64 data URLs of extracted frames
  previewUrl: string;
  hasAudio: boolean;
}

export interface CharacterFivePartProfile {
  face: string; // 1. Gương mặt
  physique: string; // 2. Vóc dáng
  costume: string; // 3. Trang phục
  voice: string; // 4. Giọng nói
  distinguishingMarks: string; // 5. Đặc điểm nhận dạng
}

export interface StudioCharacterRef {
  id: string;
  libraryId?: string;
  name: string;
  dataUrl: string;
  description?: string;
  source: 'uploaded' | 'ai_generated';
  ageGroup?: CharacterAgeGroup;
  gender?: CharacterGenderHint;
  voiceMode?: 'default' | 'ai_online' | 'offline_system';
  voiceId?: Exclude<DerivativeVoiceId, 'none'>;
  offlineVoice?: string;
  voiceStyle?: string;
  accentLock?: 'vn_north';
  syncProfile?: CharacterFivePartProfile;
}

export interface StudioSavedCharacter extends StudioCharacterRef {
  createdAt: number;
  updatedAt: number;
}

export interface CharacterVoiceProfile {
  characterName: string;
  ageGroup: Exclude<CharacterAgeGroup, 'auto'>;
  gender: Exclude<CharacterGenderHint, 'auto'>;
  voiceId: Exclude<DerivativeVoiceId, 'none'>;
  vocalToneNote: string;
}

export interface StudioMusicTrack {
  id: string;
  title: string;
  source: 'ai_lyria' | 'wikimedia' | 'uploaded';
  url?: string;
  assetId?: string;
  durationSec?: number;
  mimeType?: string;
  lyrics?: string;
}

export interface StudioProjectProfile {
  id: string;
  name: string;
  description?: string;
  videoStyle: StudioVideoStyle;
  allowFreeCostumeChange?: boolean;
  characterBible: string;
  settingBible: string;
  visualStyleBible: string;
  costumeBible: string;
  continuityBible: string;
  characterRefs: StudioCharacterRef[];
  updatedAt: number;
}

export interface StudioLibraryVideoItem {
  id: string;
  kind: 'uploaded' | 'rendered';
  title: string;
  durationSec: number;
  resolution: string;
  previewUrl: string;
  localAssetId?: string;
  jobId?: string;
  keyframes?: string[];
  hasAudio?: boolean;
  createdAt: number;
}

export interface LearnedVideoStyle {
  id: string;
  name: string;
  sourceLabel: string;
  sourceUrl?: string;
  promptDirective: string;
  visualToneVi: string;
  artStyleAndLinework: string;
  colorPalette: string;
  lightingStyle: string;
  cameraAndComposition: string;
  characterRendering: string;
  sampleFrames?: string[];
  usedProvider?: AiProviderId;
  usedModel?: string;
  createdAt: number;
}

export interface ServerCapabilitiesStatus {
  aiProviders: {
    local_offline?: {
      configured: boolean;
      reachable: boolean;
      model: string;
      models: string[];
      baseUrl: string;
      source: 'ollama' | 'none';
    };
    gemini: {
      configured: boolean;
      model: string;
      ttsModel: string;
      accountsCount?: number;
      healthyAccounts?: number;
      activeChairmanLabel?: string;
      source: 'pool' | 'env' | 'none';
    };
    openai: { configured: boolean; model: string; source: 'env' | 'none' };
    meta: { configured: boolean; model: string; baseUrl: string; source: 'env' | 'none' };
    muse2api: {
      configured: boolean;
      reachable: boolean;
      status: 'ready' | 'no_account' | 'auth_error' | 'offline';
      model: string;
      baseUrl: string;
      accountsCount: number;
      healthyAccounts: number;
      source: 'env' | 'local_dotenv' | 'none';
    };
    xingchi?: {
      configured: boolean;
      enabled: boolean;
      status: 'ready' | 'untested' | 'auth_error' | 'quota_exceeded' | 'error' | 'unconfigured';
      model: string;
      protocol: 'openai' | 'anthropic';
      baseUrl: string;
      source: 'env' | 'none';
    };
    alibaba?: {
      configured: boolean;
      enabled: boolean;
      status: 'ready' | 'untested' | 'auth_error' | 'quota_exceeded' | 'error' | 'unconfigured';
      model: string;
      imageModel: string;
      videoModel: string;
      region: 'intl' | 'us' | 'cn';
      baseUrl: string;
      source: 'env' | 'none';
    };
  };
  paidModels: {
    omniVideoModel: string;
    muse2apiImageModel: string;
    muse2apiVideoModel: string;
    qwenImageModel?: string;
    qwenVideoModel?: string;
    imageModel: string;
    imageProModel: string;
    musicClipModel: string;
    musicProModel: string;
    proScriptModel: string;
  };
  brollProviders: {
    wikimedia: { configured: boolean; freeNoKey: boolean };
    pexels: { configured: boolean };
    pixabay: { configured: boolean };
  };
  localTools: {
    ffmpeg: { available: boolean; version: string };
    ytDlp: { available: boolean; version: string };
    node: { available: boolean; version: string };
    offlineTts: {
      available: boolean;
      engine: string;
      engineId?: 'vieneu' | 'win_sapi' | 'macos_say' | 'espeak';
    };
  };
}

export type XingchiProtocol = 'responses' | 'openai' | 'anthropic';
export type XingchiWebSearchMode = 'live' | 'off';
export type XingchiConnectionStatus =
  | 'ready'
  | 'untested'
  | 'auth_error'
  | 'quota_exceeded'
  | 'error'
  | 'unconfigured';

export interface XingchiModelItem {
  id: string;
  ownedBy?: string;
  family: 'claude' | 'gpt' | 'gemini' | 'other';
  created?: number;
}

export interface XingchiPublicStatus {
  baseUrl: string;
  modelCatalogUrl: string;
  hasKey: boolean;
  maskedKey: string;
  keySource: 'env' | 'none';
  enabled: boolean;
  configured: boolean;
  protocol: XingchiProtocol;
  selectedModel: string;
  reviewModel: string;
  webSearch: XingchiWebSearchMode;
  disableResponseStorage: boolean;
  imageGeneration: boolean;
  apiKeyModelDiscovery: boolean;
  httpHeaders: Record<string, string>;
  timeoutSec: number;
  status: XingchiConnectionStatus;
  lastCheckedAt?: number;
  lastLatencyMs?: number;
  lastError?: string;
  requestsCount: number;
  successCount: number;
  errorCount: number;
  models: XingchiModelItem[];
  modelsFetchedAt?: number;
}

export type AlibabaRegionId = 'intl' | 'us' | 'cn';
export type AlibabaConnectionStatus =
  | 'ready'
  | 'untested'
  | 'auth_error'
  | 'quota_exceeded'
  | 'error'
  | 'unconfigured';

export interface AlibabaModelItem {
  id: string;
  ownedBy?: string;
  group: 'text' | 'vision' | 'reasoning' | 'coder' | 'other';
}

export interface AlibabaModelStudioStatus {
  region: AlibabaRegionId;
  regionLabel: string;
  baseUrl: string;
  hasKey: boolean;
  maskedKey: string;
  keySource: 'env' | 'ui_saved' | 'none';
  enabled: boolean;
  configured: boolean;
  selectedModel: string;
  imageModel: string;
  videoModel: string;
  timeoutSec: number;
  status: AlibabaConnectionStatus;
  lastCheckedAt?: number;
  lastLatencyMs?: number;
  lastError?: string;
  requestsCount: number;
  successCount: number;
  errorCount: number;
  models: AlibabaModelItem[];
  modelsFetchedAt?: number;
}

export interface ExpandedCreativeIdeaItem {
  id: string;
  index: number;
  title: string;
  summary: string;
  detail: string;
  suggestedSetting?: string;
}

export interface ReferenceVideoAnalysis {
  mainTheme: string;
  plotProgression: string;
  characterTraits: string;
  settingAndSpace: string;
  visualStyle: string;
  cameraAndMovement: string;
  lightingAndColor: string;
  editingPacing: string;
  dialogueAndAudio: string;
}

export interface ReferenceMotionCharacter {
  charId: string; // Persistent ID across all scenes, e.g. CHAR_1
  name: string;
  role: string;
  appearanceCue: string;
}

export interface ReferenceMotionCharacterAction {
  charId: string;
  characterName: string;
  positionAndTrajectory: string;
  actionGesturePosture: string;
  expression: string;
  directionSpeedTiming: string;
  interactions: string;
}

export interface ReferenceMotionScene {
  sceneIndex: number;
  startSec: number;
  endSec: number;
  timeRange: string; // e.g. "00:00 - 00:05"
  setting: string;
  propsAndLayout: string;
  lightingAndEnvChange: string;
  cameraMovement: string;
  characterActions: ReferenceMotionCharacterAction[];
  continuityFromPrev: string;
  endStateForNext: string;
  recreationPrompt: string;
}

export interface ReferenceMotionTimeline {
  analysisMode: 'motion_copy';
  totalDurationSec: number;
  chunkCount?: number;
  characters: ReferenceMotionCharacter[];
  scenes: ReferenceMotionScene[];
  overallSettingSummary: string;
  signatureMovements: string[];
}

export interface StudioQcIssue {
  id: string;
  rule:
    | 'speaker_ref_sync'
    | 'pace_duration'
    | 'continuity_chain'
    | 'prompt_hygiene'
    | 'de_ai_craft'
    | 'voice_cast_uniqueness'
    | 'costume_lock_violation';
  severity: 'error' | 'warning' | 'fixed';
  sceneIndex?: number;
  message: string;
  autoFixable?: boolean;
}

export interface StudioQcReport {
  score: number; // 0-100
  passedChecks: number;
  totalChecks: number;
  autoFixedCount: number;
  issues: StudioQcIssue[];
}

export interface DerivativeScene {
  id: string;
  sceneIndex: number; // Scene 01, Scene 02...
  sceneTitle?: string; // Tên phân cảnh ngắn gọn
  sceneSummary?: string; // Mô tả nội dung / diễn biến chính
  durationSec: number;
  sourceVideoIndex: number;
  sourceStartPercent: number;
  onScreenText: string; // Chữ phụ đề trên khung hình
  charactersInScene?: string; // Nhân vật xuất hiện trong cảnh
  settingDetail?: string; // Bối cảnh: không gian, địa điểm, thời gian
  actionDetail?: string; // Hành động và diễn biến cụ thể
  cameraAngle?: string; // Góc máy: Cận cảnh, trung cảnh, toàn cảnh, góc thấp, góc cao...
  lighting?: string; // Ánh sáng: tự nhiên, điện ảnh, ngược sáng...
  costume?: string; // Trang phục cụ thể của nhân vật
  cameraMovement?: string; // Kiểu quay: Tracking shot, dolly, handheld, crane...
  cameraEquipment?: string; // Thiết bị quay & ống kính: ARRI Alexa Mini LF 35mm, Sony FX3 + Ronin gimbal...
  shotStyle?: string; // Phong cách quay: Điện ảnh, tài liệu, anime, quảng cáo...
  dialogue?: string; // Lời thoại nhân vật nói
  narration: string; // Lồng tiếng / thuyết minh hoặc giọng dẫn (rỗng khi tắt lồng tiếng)
  videoTimeline?: string; // Timeline chi tiết theo từng giây (1s - Ns: hành động, lời thoại, góc quay, chuyển động camera)
  imagePrompt?: string; // Prompt hình ảnh chi tiết đồng bộ
  videoPrompt?: string; // Prompt video chi tiết hành động & chuyển động đồng bộ
  continuityNote?: string; // Mạch liên kết từ trạng thái cuối cảnh trước
  sceneEndState?: string; // Trạng thái cuối cảnh này để nối tiếp sang cảnh sau
  vfxNotes?: string; // Ghi chú kỹ xảo, vật liệu bề mặt, hạt môi trường & chuyển cảnh
  soundLayersNote?: string; // Ghi chú 4 lớp âm thanh (MUS/AMB/BIO/DET)
  visualNote?: string; // Alias tương thích ngược cho imagePrompt
  brollKeywordEn?: string;
  musicMoodEn?: string; // Gợi ý cảm xúc nhạc nền cho phân cảnh
  selectedCharacterIds?: string[]; // Danh sách ID nhân vật đồng bộ được chọn cho phân cảnh
  sceneImageDataUrl?: string;
  sceneImageSource?: 'uploaded' | 'ai';
  omniClipAssetId?: string;
  omniClipPreviewUrl?: string;
}

export interface DerivativeSourceInsight {
  index: number;
  title: string;
  platformLabel: string;
  author: string;
  hasDescription: boolean;
  hasCaptions: boolean;
  hasThumbnail: boolean;
  keyPoint: string;
}

export interface DerivativeBlueprint {
  mode?: StudioCreationMode;
  scriptMode?: StudioScriptMode;
  productionFormat?: StudioProductionFormat;
  batchIndex?: number;
  batchTotal?: number;
  sharedSpiritNote?: string;
  targetDurationSec?: number;
  ideaPrompt?: string;
  videoStyle?: StudioVideoStyle;
  allowFreeCostumeChange?: boolean;
  costumeLockWarnings?: string[];
  // 5-part Synchronization Bible (Section 2.6)
  characterBible?: string; // Character Reference
  settingBible?: string; // Environment Reference
  visualStyleBible?: string; // Visual Style Reference
  costumeBible?: string; // Costume Reference
  continuityBible?: string; // Story Continuity
  adaptiveMusicPrompt?: string;
  characterVoiceProfiles?: CharacterVoiceProfile[];
  qcReport?: StudioQcReport;
  enableVoiceover?: boolean;
  referenceAnalysis?: ReferenceVideoAnalysis;
  referenceAnalysisMode?: ReferenceVideoAnalysisMode;
  motionPreservationMode?: MotionPreservationMode;
  motionTimeline?: ReferenceMotionTimeline;
  learnedSummary: string;
  keyTakeaways: string[];
  hookFormula: string;
  derivativeTitle: string;
  derivativeHook: string;
  hashtags: string[];
  aspectRatio: DerivativeAspectRatio;
  sourcesAnalyzed: DerivativeSourceInsight[];
  scenes: DerivativeScene[];
  usedProvider?: AiProviderId;
  usedModel?: string;
}

export type DerivativeSceneStageStatus =
  | 'pending'
  | 'reused'
  | 'running'
  | 'completed'
  | 'error'
  | 'skipped';

export interface DerivativeSceneProgress {
  sceneIndex: number;
  sceneNumber: number;
  sceneTitle: string;
  progress: number;
  status: 'pending' | 'running' | 'completed' | 'error';
  stageLabel: string;
  imageStatus: DerivativeSceneStageStatus;
  imageSource?: 'step2_reused' | 'generated' | 'none';
  imagePreviewUrl?: string;
  videoStatus: DerivativeSceneStageStatus;
  videoAssetId?: string;
  videoPreviewUrl?: string;
  audioStatus: DerivativeSceneStageStatus;
  renderStatus: DerivativeSceneStageStatus;
  error?: string;
  failedStage?: 'image' | 'video' | 'audio' | 'render';
  updatedAt: number;
}

export interface DerivativeJobState {
  jobId: string;
  status:
    | 'queued'
    | 'learning'
    | 'downloading'
    | 'tts'
    | 'rendering'
    | 'partial_error'
    | 'completed'
    | 'error';
  progress: number;
  stepLabel: string;
  visualMode?: DerivativeVisualMode;
  scenes?: DerivativeSceneProgress[];
  fileName?: string;
  fileSize?: number;
  durationSec?: number;
  resolution?: string;
  error?: string;
  warnings?: string[];
}

export * from './motionTransfer';

