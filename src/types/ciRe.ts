import type { BatchLocalizationConfig } from './bilibili';

export const CI_RE_MAX_SOURCE_SEGMENT_DURATION = 8.0;

export type CiReProjectStatus =
  | 'draft'
  | 'waiting_for_analysis'
  | 'analyzing'
  | 'analysis_completed'
  | 'planning_edit'
  | 'editing'
  | 'ready_to_render'
  | 'rendering'
  | 'quality_checking'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type CiReAspectRatio = '9:16' | '16:9' | '1:1';

export type CiReDurationPreset = '30s' | '60s' | '180s' | '300s' | '600s' | 'custom';

export type CiReEditMode =
  | 'smart_auto'
  | 'story_recap'
  | 'cinematic_trailer'
  | 'action_montage'
  | 'commentary_edit'
  | 'custom_edit';

export type CiReVoiceGender = 'male' | 'female' | 'auto';

export type CiReVoiceStyle =
  | 'cinematic'
  | 'storytelling'
  | 'commentary'
  | 'epic'
  | 'neutral'
  | 'emotional'
  | 'energetic'
  | 'mysterious';

export type CiReSourceAudioMode =
  | 'keep'
  | 'mute'
  | 'reduce'
  | 'keep_no_narration'
  | 'ducking';

export type CiReCropMode = 'smart_crop' | 'blur_pad' | 'black_pad';

export type CiReTransitionType = 'cut' | 'fade' | 'dissolve';

export type CiReSourceOrigin = 'upload' | 'download_job' | 'studio' | 'ci_content' | 'local_disk';

export type CiReJobType =
  | 'media_probe'
  | 'video_analysis'
  | 'scene_detection'
  | 'creative_planning'
  | 'tts_generation'
  | 'subtitle_generation'
  | 'rendering'
  | 'quality_control';

export type CiReJobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface CiReOutputConfig {
  aspectRatio: CiReAspectRatio;
  resolution: string;
  durationPreset: CiReDurationPreset;
  customDurationSeconds: number | null;
  narrationLanguage: string;
  customLanguage?: string;
  voiceGender: CiReVoiceGender;
  voiceStyle: CiReVoiceStyle;
  voiceId?: string;
  ttsProvider?: 'auto' | 'gemini' | 'vieneu';
  speechRate?: number;
  enableNarration: boolean;
  enableSubtitles: boolean;
  subtitleLanguage: string;
  outputFormat: 'mp4';
  videoCodec: 'h264';
  audioCodec: 'aac';
  fps: number;
  cropMode: CiReCropMode;
}

export interface CiReEditingPolicy {
  editMode: CiReEditMode;
  customPrompt: string;
  maxSourceSegmentDurationSeconds: number;
  intelligentSceneSegmentation: boolean;
  preserveContext: boolean;
  avoidRedundantSegments: boolean;
  allowManualTimelineEdit: boolean;
  requireEdlValidation: boolean;
}

export interface CiReAudioMixConfig {
  sourceAudioMode: CiReSourceAudioMode;
  sourceVolume: number; // 0..1.5
  narrationVolume: number; // 0..1.5
  bgmVolume: number; // 0..1
  bgmEnabled: boolean;
  bgmPath: string;
  bgmLabel: string;
  fadeInSec: number;
  fadeOutSec: number;
  normalizeAudio: boolean;
}

export interface CiReSubtitleStyle {
  format: 'ass' | 'srt';
  fontName: string;
  fontSize: number;
  primaryColor: string;
  outlineColor: string;
  outlineWidth: number;
  shadowDepth: number;
  position: 'bottom' | 'center' | 'top';
  marginV: number;
}

export type CiReWatermarkMode =
  | 'none'
  | 'auto'
  | 'top-right'
  | 'top-left'
  | 'bottom-right'
  | 'bottom-left';

export type CiReMirrorMode = 'none' | 'horizontal' | 'vertical';

export type CiReLogoPosition =
  | 'top-right'
  | 'top-left'
  | 'bottom-right'
  | 'bottom-left'
  | 'center';

export interface CiRePostProcessConfig {
  watermarkMode: CiReWatermarkMode;
  mirror: CiReMirrorMode;
  zoomPercent: number; // 50..150 (100 = normal)
  speed: number; // 0.5..2.0 (1.0 = normal)
  customLogoEnabled: boolean;
  customLogoDataUrl?: string;
  customLogoFileName?: string;
  customLogoPosition: CiReLogoPosition;
  customLogoScalePercent: number; // 5..40
  customLogoOpacity: number; // 0.2..1.0
  customLogoMargin: number; // px from edge
}

export interface CiReMediaMetadata {
  fileName: string;
  filePath: string;
  fileSizeBytes: number;
  containerFormat: string;
  durationSec: number;
  width: number;
  height: number;
  aspectRatioLabel: string;
  fps: number;
  videoCodec: string;
  videoBitrate: number | null;
  audioCodec: string | null;
  audioTrackCount: number;
  audioSampleRate: number | null;
  audioChannels: number | null;
  audioMissing: boolean;
  rotation: number;
  readable: boolean;
  probeError?: string;
  probedAt: string;
}

export interface CiReSourceVideo {
  id: string;
  origin: CiReSourceOrigin;
  refId?: string;
  fileName: string;
  filePath: string;
  previewUrl: string;
  sizeBytes: number;
  metadata: CiReMediaMetadata | null;
  validated: boolean;
  validationError?: string;
  addedAt: string;
}

export interface CiReCandidateScores {
  narrativeRelevance: number; // 0..1
  actionImportance: number; // 0..1
  visualQuality: number; // 0..1
  contextPreservation: number; // 0..1
  editModeRelevance: number; // 0..1
  redundancyPenalty: number; // 0..1
  audioRelevance: number; // 0..1
}

export interface CiReSceneCandidate {
  candidateId: string;
  sceneId: string;
  sourceStartSeconds: number;
  sourceEndSeconds: number;
  durationSeconds: number;
  label: string;
  description: string;
  actionNote: string;
  dialogueText: string;
  scores: CiReCandidateScores;
  selected: boolean;
  pinned?: boolean;
  excludedByUser?: boolean;
  reason: string;
  tags: string[];
}

export interface CiReSceneSegment {
  sceneId: string;
  sourceVideoId: string;
  sceneIndex: number;
  startSec: number;
  endSec: number;
  durationSec: number;
  thumbnailFileName: string;
  thumbnailUrl: string;
  description: string;
  characters: string[];
  characterCount: number;
  costumeOrVisualCue: string;
  setting: string;
  action: string;
  emotion: string;
  shotType: 'wide' | 'medium' | 'closeup' | 'unknown';
  cameraMovement: string;
  audioSummary: string;
  dialogueText: string;
  motionEnergy: number; // 0..100
  importanceScore: number; // 0..100
  qualityScore: number; // 0..100
  editFitScore: number; // 0..100
  isDuplicate: boolean;
  isLowValue: boolean;
  isClimax: boolean;
  isEnding: boolean;
  status: 'selected' | 'available' | 'excluded';
  userPinned?: boolean;
  tags: string[];
  candidates: CiReSceneCandidate[];
}

export interface CiReAnalysisResult {
  summary: string;
  mainTopic: string;
  narrativeArc: string;
  openingRange?: { startSec: number; endSec: number; note: string };
  climaxRange?: { startSec: number; endSec: number; note: string };
  endingRange?: { startSec: number; endSec: number; note: string };
  keyEvents: Array<{ timestampSec: number; description: string }>;
  audioStatus: 'present' | 'audio_missing' | 'transcribed';
  transcriptFull: string;
  transcriptSegments: Array<{ startSec: number; endSec: number; text: string }>;
  silenceRanges: Array<{ startSec: number; endSec: number }>;
  aiProviderUsed: string;
  aiModelUsed: string;
  usedVisionFrames: number;
  warnings: string[];
  completedAt: string;
}

export interface CiReCreativePlanSection {
  sectionName: string; // MỞ ĐẦU, DIỄN BIẾN, CAO TRÀO, KẾT THÚC
  goal: string;
  segmentIds: string[];
  estimatedDurationSec: number;
}

export interface CiReCreativePlan {
  id: string;
  editMode: CiReEditMode;
  objective: string;
  contentSummary: string;
  targetDurationSeconds: number;
  actualPlannedDurationSeconds: number;
  structure: CiReCreativePlanSection[];
  selectedCandidateIds: string[];
  rejectedSceneIds: string[];
  rejectionReasons: Record<string, string>;
  audioPlan: string;
  narrationPlan: string;
  subtitlePlan: string;
  manualReviewNotes: string[];
  aiProviderUsed: string;
  aiModelUsed: string;
  warnings: string[];
  accepted: boolean;
  createdAt: string;
}

export interface CiReEdlSegment {
  segmentId: string;
  sceneId: string;
  candidateId?: string;
  label: string;
  thumbnailUrl?: string;
  sourceStartSeconds: number;
  sourceEndSeconds: number;
  timelineStartSeconds: number;
  timelineEndSeconds: number;
  durationSeconds: number;
  order: number;
  selected: boolean;
  reason: string;
  cropMode: CiReCropMode;
  audioMode: CiReSourceAudioMode;
  volume?: number;
  transitionIn: CiReTransitionType;
  transitionOut: CiReTransitionType;
  transitionDurationSeconds: number;
  narrationHint?: string;
  reusedReason?: string;
}

export interface CiReEdlValidationError {
  code: string;
  segmentId?: string;
  message: string;
  severity: 'error' | 'warning';
}

export interface CiReEdl {
  version: number;
  projectId: string;
  sourceVideoId: string;
  targetDurationSeconds: number;
  actualDurationSeconds: number;
  aspectRatio: CiReAspectRatio;
  maxSourceSegmentDurationSeconds: number;
  segments: CiReEdlSegment[];
  validationStatus: 'valid' | 'invalid';
  validationErrors: CiReEdlValidationError[];
  updatedAt: string;
  updatedBy: 'ai' | 'user';
}

export interface CiReNarrationSegment {
  voiceSegmentId: string;
  segmentId: string;
  sceneId: string;
  text: string;
  language: string;
  voiceId: string;
  voiceProvider: string;
  startSec: number;
  endSec: number;
  targetDurationSec: number;
  actualAudioDurationSec: number | null;
  audioFileName: string;
  audioUrl: string;
  status: 'draft' | 'generating' | 'ready' | 'failed';
  error?: string;
}

export interface CiReSubtitleCue {
  id: string;
  text: string;
  startSec: number;
  endSec: number;
  language: string;
  source: 'narration' | 'transcript' | 'manual';
}

export interface CiReTimelineVersion {
  versionId: string;
  versionNumber: number;
  label: string;
  actor: 'ai' | 'user';
  edl: CiReEdl;
  narrationSegments: CiReNarrationSegment[];
  subtitleCues: CiReSubtitleCue[];
  createdAt: string;
}

export interface CiReQcIssue {
  id: string;
  category: 'file' | 'video' | 'audio' | 'content' | 'policy_8s';
  severity: 'critical' | 'warning' | 'info';
  timestampSec: number | null;
  message: string;
  suggestion: string;
  autoFixable: boolean;
}

export interface CiReQcReport {
  status: 'passed' | 'warning' | 'failed';
  checkedAt: string;
  fileChecks: {
    exists: boolean;
    readable: boolean;
    durationSec: number | null;
    targetDurationSec: number;
    resolution: string;
    expectedResolution: string;
    fps: number | null;
    videoCodec: string;
    audioCodec: string | null;
    hasAudio: boolean;
    hasSubtitles: boolean;
    maxSegmentDurationFound: number;
  };
  issues: CiReQcIssue[];
  aiContentNotes: string[];
  summary: string;
}

export interface CiReRenderJob {
  jobId: string;
  projectId: string;
  jobType: CiReJobType;
  status: CiReJobStatus;
  progressPct: number;
  stageLabel: string;
  processedSec: number;
  totalSec: number;
  etaSec: number | null;
  renderFps: number | null;
  currentSegmentIndex: number | null;
  totalSegments: number | null;
  errorCode?: string;
  errorMessage?: string;
  outputFileName?: string;
  outputPath?: string;
  retryCount: number;
  startedAt: string;
  finishedAt?: string;
}

export interface CiReOutputFile {
  id: string;
  fileName: string;
  filePath: string;
  streamUrl: string;
  downloadUrl: string;
  sizeBytes: number;
  durationSec: number;
  resolution: string;
  aspectRatio: CiReAspectRatio;
  fps: number;
  videoCodec: string;
  audioCodec: string | null;
  qcStatus: 'passed' | 'warning' | 'failed' | 'pending';
  createdAt: string;
}

export interface CiReProjectLog {
  id: string;
  timestamp: string;
  level: 'info' | 'warn' | 'error';
  stage: string;
  message: string;
}

export interface CiReProject {
  id: string;
  ownerId: string;
  name: string;
  status: CiReProjectStatus;
  progressPct: number;
  progressMessage: string;
  lastError: string;
  sourceVideo: CiReSourceVideo | null;
  outputConfig: CiReOutputConfig;
  editingPolicy: CiReEditingPolicy;
  audioMixConfig: CiReAudioMixConfig;
  subtitleStyle: CiReSubtitleStyle;
  postProcess?: CiRePostProcessConfig;
  localizationConfig?: BatchLocalizationConfig;
  analysisResult: CiReAnalysisResult | null;
  scenes: CiReSceneSegment[];
  creativePlan: CiReCreativePlan | null;
  edl: CiReEdl | null;
  timelineVersions: CiReTimelineVersion[];
  narrationSegments: CiReNarrationSegment[];
  subtitleCues: CiReSubtitleCue[];
  activeSubtitleFile: { format: 'srt' | 'ass'; fileName: string; path: string } | null;
  qcReport: CiReQcReport | null;
  outputFile: CiReOutputFile | null;
  outputHistory: CiReOutputFile[];
  renderJobIds: string[];
  activeRenderJobId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CiReSystemCapabilities {
  ffmpegAvailable: boolean;
  ffprobeAvailable: boolean;
  hwEncoder: string | null;
  whisperAvailable: boolean;
  localFsAvailable: boolean;
  aiProviders: {
    muse2api: { configured: boolean; label: string; accountsCount: number; message: string };
    gemini: { configured: boolean; label: string; keysCount: number; message: string };
    ollama: { configured: boolean; label: string; model: string | null; message: string };
  };
  ttsProviders: {
    gemini: { configured: boolean; message: string };
    vieneu: { configured: boolean; voicesCount: number; message: string };
  };
}

export const CI_RE_RESOLUTION_MAP: Record<CiReAspectRatio, { width: number; height: number; label: string }> = {
  '9:16': { width: 1080, height: 1920, label: '1080x1920' },
  '16:9': { width: 1920, height: 1080, label: '1920x1080' },
  '1:1': { width: 1080, height: 1080, label: '1080x1080' },
};

export const CI_RE_DURATION_PRESET_SECONDS: Record<Exclude<CiReDurationPreset, 'custom'>, number> = {
  '30s': 30,
  '60s': 60,
  '180s': 180,
  '300s': 300,
  '600s': 600,
};

export const CI_RE_LANGUAGES = [
  { value: 'Vietnamese', label: 'Tiếng Việt' },
  { value: 'Chinese', label: 'Tiếng Trung' },
  { value: 'English', label: 'Tiếng Anh' },
  { value: 'Indonesian', label: 'Tiếng Indonesia' },
  { value: 'Thai', label: 'Tiếng Thái' },
  { value: 'Japanese', label: 'Tiếng Nhật' },
  { value: 'Korean', label: 'Tiếng Hàn' },
  { value: 'Spanish', label: 'Tiếng Tây Ban Nha' },
  { value: 'French', label: 'Tiếng Pháp' },
  { value: 'None', label: 'Không lồng tiếng' },
  { value: 'Other', label: 'Ngôn ngữ khác' },
] as const;

export const CI_RE_GEMINI_VOICES: Array<{
  id: string;
  gender: 'male' | 'female';
  label: string;
}> = [
  { id: 'Kore', gender: 'female', label: 'Kore · Nữ truyền cảm, rõ nét (Đề xuất)' },
  { id: 'Aoede', gender: 'female', label: 'Aoede · Nữ nhẹ nhàng, kể chuyện' },
  { id: 'Leda', gender: 'female', label: 'Leda · Nữ trẻ trung, tự nhiên' },
  { id: 'Zephyr', gender: 'female', label: 'Zephyr · Nữ sáng, năng động' },
  { id: 'Sulafat', gender: 'female', label: 'Sulafat · Nữ ấm áp, giàu cảm xúc' },
  { id: 'Puck', gender: 'male', label: 'Puck · Nam hoạt bát, review cuốn' },
  { id: 'Fenrir', gender: 'male', label: 'Fenrir · Nam trầm, kịch tính' },
  { id: 'Charon', gender: 'male', label: 'Charon · Nam sâu lắng, thuyết minh' },
  { id: 'Orus', gender: 'male', label: 'Orus · Nam chững chạc, dứt khoát' },
  { id: 'Gacrux', gender: 'male', label: 'Gacrux · Nam trưởng thành, điềm tĩnh' },
];

export const CI_RE_VOICE_STYLES: Array<{ value: CiReVoiceStyle; label: string; desc: string }> = [
  { value: 'cinematic', label: 'Điện ảnh', desc: 'Nhịp vừa, trầm ấm, nhấn nhá cao trào' },
  { value: 'storytelling', label: 'Kể chuyện', desc: 'Tự nhiên, dẫn dắt mạch cảm xúc' },
  { value: 'commentary', label: 'Bình luận', desc: 'Rõ ràng, phân tích, nhấn trọng tâm' },
  { value: 'epic', label: 'Hào hùng', desc: 'Mạnh mẽ, kịch tính, truyền cảm hứng' },
  { value: 'neutral', label: 'Trung tính', desc: 'Khách quan, đều nhịp, dễ nghe' },
  { value: 'emotional', label: 'Cảm xúc', desc: 'Mềm mại, giàu sắc thái đồng cảm' },
  { value: 'energetic', label: 'Nhanh, sôi động', desc: 'Nhịp nhanh, giữ chân người xem ngắn' },
  { value: 'mysterious', label: 'Trầm, bí ẩn', desc: 'Chậm rãi, tạo sự tò mò hồi hộp' },
];

export const CI_RE_EDIT_MODES: Array<{ value: CiReEditMode; label: string; desc: string }> = [
  { value: 'smart_auto', label: 'Tự động thông minh', desc: 'AI tự phân tích, chọn cảnh giá trị và dựng tối ưu' },
  { value: 'story_recap', label: 'Tóm tắt cốt truyện', desc: 'Tóm tắt mạch truyện: mở đầu, diễn biến, cao trào, kết' },
  { value: 'cinematic_trailer', label: 'Trailer điện ảnh', desc: 'Mở đầu hút mắt, tăng dần nhịp dựng, kết ấn tượng' },
  { value: 'action_montage', label: 'Dựng nhanh hành động', desc: 'Ưu tiên cảnh chuyển động, hành động, đối đầu, nhịp nhanh' },
  { value: 'commentary_edit', label: 'Bình luận & phân tích', desc: 'Cấu trúc rõ ràng cho lời bình, giải thích & nhận xét' },
  { value: 'custom_edit', label: 'Tùy chỉnh theo yêu cầu', desc: 'Nhập yêu cầu riêng bằng văn bản để AI lập kế hoạch' },
];

export function getCiReEditModeLabel(mode: CiReEditMode | string): string {
  return CI_RE_EDIT_MODES.find((m) => m.value === mode)?.label || mode;
}

export const CI_RE_DEFAULT_OUTPUT_CONFIG: CiReOutputConfig = {
  aspectRatio: '9:16',
  resolution: '1080x1920',
  durationPreset: '60s',
  customDurationSeconds: null,
  narrationLanguage: 'Vietnamese',
  customLanguage: '',
  voiceGender: 'male',
  voiceStyle: 'cinematic',
  voiceId: '',
  ttsProvider: 'auto',
  speechRate: 1.0,
  enableNarration: true,
  enableSubtitles: true,
  subtitleLanguage: 'Vietnamese',
  outputFormat: 'mp4',
  videoCodec: 'h264',
  audioCodec: 'aac',
  fps: 30,
  cropMode: 'smart_crop',
};

export const CI_RE_DEFAULT_EDITING_POLICY: CiReEditingPolicy = {
  editMode: 'smart_auto',
  customPrompt: '',
  maxSourceSegmentDurationSeconds: CI_RE_MAX_SOURCE_SEGMENT_DURATION,
  intelligentSceneSegmentation: true,
  preserveContext: true,
  avoidRedundantSegments: true,
  allowManualTimelineEdit: true,
  requireEdlValidation: true,
};

export const CI_RE_DEFAULT_AUDIO_MIX: CiReAudioMixConfig = {
  sourceAudioMode: 'ducking',
  sourceVolume: 0.65,
  narrationVolume: 1.0,
  bgmVolume: 0.22,
  bgmEnabled: false,
  bgmPath: '',
  bgmLabel: '',
  fadeInSec: 0.25,
  fadeOutSec: 0.4,
  normalizeAudio: true,
};

export const CI_RE_DEFAULT_SUBTITLE_STYLE: CiReSubtitleStyle = {
  format: 'ass',
  fontName: 'Arial',
  fontSize: 42,
  primaryColor: '#FFFFFF',
  outlineColor: '#000000',
  outlineWidth: 3,
  shadowDepth: 1,
  position: 'bottom',
  marginV: 120,
};

export const CI_RE_DEFAULT_POST_PROCESS: CiRePostProcessConfig = {
  watermarkMode: 'none',
  mirror: 'none',
  zoomPercent: 100,
  speed: 1.0,
  customLogoEnabled: false,
  customLogoDataUrl: '',
  customLogoFileName: '',
  customLogoPosition: 'bottom-right',
  customLogoScalePercent: 15,
  customLogoOpacity: 0.85,
  customLogoMargin: 24,
};

export function resolveCiReTargetDurationSeconds(cfg: CiReOutputConfig): number {
  if (cfg.durationPreset === 'custom') {
    const custom = Number(cfg.customDurationSeconds || 0);
    if (!Number.isFinite(custom) || custom <= 0) return 60;
    return Math.min(1800, Math.max(5, Math.round(custom)));
  }
  return CI_RE_DURATION_PRESET_SECONDS[cfg.durationPreset] || 60;
}
