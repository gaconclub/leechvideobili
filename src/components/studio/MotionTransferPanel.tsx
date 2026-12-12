import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Cpu,
  Download,
  Eye,
  Film,
  KeyRound,
  Layers,
  Loader2,
  Lock,
  PackagePlus,
  Play,
  Plug,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
  UserCheck,
  Video,
  Wrench,
} from 'lucide-react';
import type {
  CharacterReplacementConfig,
  ExternalV2VPresetId,
  MotionCvInstallState,
  MotionMapDocument,
  MotionPreservationTier,
  MotionTransferAdapterId,
  MotionTransferCapabilities,
  MotionTransferConfigPublic,
  MotionTransferJob,
  StudioLibraryVideoItem,
  StudioSavedCharacter,
  StudioUploadedAsset,
} from '../../types/bilibili';
import { formatDuration } from '../../utils/formatters';
import {
  compressImageFileToDataUrl,
  parseJsonSafe,
  uploadMediaFileToStudio,
} from './studioConfig';

const EXTERNAL_V2V_PRESETS: {
  id: ExternalV2VPresetId;
  label: string;
  sampleUrl: string;
  authHeader: string;
}[] = [
  {
    id: 'comfyui_local',
    label: 'ComfyUI Cục bộ (127.0.0.1:8188)',
    sampleUrl: 'http://127.0.0.1:8188/v2v',
    authHeader: 'Authorization',
  },
  {
    id: 'fal_wan_v2v',
    label: 'Fal.ai Wan / ControlNet V2V',
    sampleUrl: 'https://queue.fal.run/fal-ai/wan-v2.2-v2v',
    authHeader: 'Authorization',
  },
  {
    id: 'kling_motion',
    label: 'Kling Motion Control Webhook',
    sampleUrl: 'https://api.klingai.com/v1/videos/motion-control',
    authHeader: 'Authorization',
  },
  {
    id: 'runway_gen4',
    label: 'Runway Gen-3 / Gen-4 Video-to-Video',
    sampleUrl: 'https://api.dev.runwayml.com/v1/video_to_video',
    authHeader: 'Authorization',
  },
  {
    id: 'custom',
    label: 'Custom Webhook URL khác',
    sampleUrl: '',
    authHeader: 'Authorization',
  },
];

interface SourceVideoCandidate {
  assetId: string;
  fileName: string;
  durationSec: number;
  previewUrl: string;
  thumbnailUrl?: string;
}

interface MotionTransferPanelProps {
  characterLibrary: StudioSavedCharacter[];
  libraryVideos: StudioLibraryVideoItem[];
  preselectedSource?: SourceVideoCandidate | null;
  onRefreshLibraryVideos: () => void;
  onOpenSettings: () => void;
}

const PRESERVATION_TIERS: {
  tier: MotionPreservationTier;
  label: string;
  note: string;
}[] = [
  {
    tier: 99,
    label: 'Khóa tối đa (99%)',
    note: 'Ép chặt tỷ lệ cơ thể, hướng đầu, biểu cảm & vị trí từng khung hình; không thêm động tác ngoài kịch bản.',
  },
  {
    tier: 97,
    label: 'Cân bằng tự nhiên (97%)',
    note: 'Giữ nguyên hành động & bố cục gốc, cho phép chuyển tiếp trang phục/nếp áo mượt mà nhẹ.',
  },
  {
    tier: 95,
    label: 'Linh hoạt nhẹ (95%)',
    note: 'Giữ mạch hành động gốc và nới nhẹ biên độ góc mặt khi nhân vật quay nghiêng.',
  },
];

export const MotionTransferPanel: React.FC<MotionTransferPanelProps> = ({
  characterLibrary,
  libraryVideos,
  preselectedSource,
  onRefreshLibraryVideos,
  onOpenSettings,
}) => {
  const videoUploadRef = useRef<HTMLInputElement | null>(null);

  const [capabilities, setCapabilities] = useState<MotionTransferCapabilities | null>(null);
  const [showTechDetails, setShowTechDetails] = useState(true);
  const [motionConfig, setMotionConfig] = useState<MotionTransferConfigPublic | null>(null);
  const [cvInstallState, setCvInstallState] = useState<MotionCvInstallState | null>(null);

  const [extPresetDraft, setExtPresetDraft] = useState<ExternalV2VPresetId>('comfyui_local');
  const [extUrlDraft, setExtUrlDraft] = useState('');
  const [extHeaderDraft, setExtHeaderDraft] = useState('Authorization');
  const [extApiKeyDraft, setExtApiKeyDraft] = useState('');
  const [dashscopeKeyDraft, setDashscopeKeyDraft] = useState('');
  const [savingConfig, setSavingConfig] = useState(false);
  const [testingExternal, setTestingExternal] = useState(false);
  const [configNotice, setConfigNotice] = useState('');
  const [configError, setConfigError] = useState('');

  const [sourceVideo, setSourceVideo] = useState<SourceVideoCandidate | null>(preselectedSource || null);
  const [isUploadingVideo, setIsUploadingVideo] = useState(false);
  const [uploadProgressText, setUploadProgressText] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [analyzeProgress, setAnalyzeProgress] = useState(0);
  const [analyzeStepLabel, setAnalyzeStepLabel] = useState('');
  const [motionMap, setMotionMap] = useState<MotionMapDocument | null>(null);
  const [savedMaps, setSavedMaps] = useState<MotionMapDocument[]>([]);
  const [showTimelineTable, setShowTimelineTable] = useState(false);

  const [replacements, setReplacements] = useState<CharacterReplacementConfig[]>([]);
  const [preservationTier, setPreservationTier] = useState<MotionPreservationTier>(99);
  const [adapterId, setAdapterId] = useState<MotionTransferAdapterId>('muse2api');
  const [customExternalEndpoint, setCustomExternalEndpoint] = useState('');
  const [keepSourceAudio, setKeepSourceAudio] = useState(true);

  const [activeJob, setActiveJob] = useState<MotionTransferJob | null>(null);
  const [isStartingJob, setIsStartingJob] = useState(false);
  const [isVerifying, setIsVerifying] = useState(false);
  const [previewControlMode, setPreviewControlMode] = useState<'source' | 'control'>('source');

  useEffect(() => {
    if (preselectedSource && !sourceVideo) {
      setSourceVideo(preselectedSource);
    }
  }, [preselectedSource, sourceVideo]);

  const fetchCapabilitiesAndMaps = async () => {
    try {
      const [capRes, cfgRes, cvRes, mapsRes, jobsRes] = await Promise.all([
        fetch('/api/studio/motion-transfer/capabilities'),
        fetch('/api/studio/motion-transfer/config'),
        fetch('/api/studio/motion-transfer/install-cv/status'),
        fetch('/api/studio/motion-transfer/maps'),
        fetch('/api/studio/motion-transfer/jobs'),
      ]);
      if (capRes.ok) {
        const capData = await parseJsonSafe<MotionTransferCapabilities>(capRes);
        if (capData) setCapabilities(capData);
      }
      if (cfgRes.ok) {
        const cfgData = await parseJsonSafe<{ config?: MotionTransferConfigPublic }>(cfgRes);
        if (cfgData?.config) {
          setMotionConfig(cfgData.config);
          setExtPresetDraft(cfgData.config.externalV2V.preset);
          setExtUrlDraft(cfgData.config.externalV2V.endpointUrl);
          setExtHeaderDraft(cfgData.config.externalV2V.authHeaderName || 'Authorization');
          if (cfgData.config.externalV2V.endpointUrl && !customExternalEndpoint) {
            setCustomExternalEndpoint(cfgData.config.externalV2V.endpointUrl);
          }
        }
      }
      if (cvRes.ok) {
        const cvData = await parseJsonSafe<{ state?: MotionCvInstallState }>(cvRes);
        if (cvData?.state) setCvInstallState(cvData.state);
      }
      if (mapsRes.ok) {
        const mData = await parseJsonSafe<{ maps?: MotionMapDocument[] }>(mapsRes);
        if (Array.isArray(mData?.maps)) setSavedMaps(mData.maps);
      }
      if (jobsRes.ok) {
        const jData = await parseJsonSafe<{ jobs?: MotionTransferJob[] }>(jobsRes);
        const latest = Array.isArray(jData?.jobs) ? jData.jobs[0] : undefined;
        if (latest && !activeJob) {
          setActiveJob(latest);
        }
      }
    } catch {
      // ignore initial probe error
    }
  };

  useEffect(() => {
    void fetchCapabilitiesAndMaps();
  }, []);

  // Poll CV installer status while running
  useEffect(() => {
    if (!cvInstallState?.running) return;
    const timer = setInterval(async () => {
      try {
        const res = await fetch('/api/studio/motion-transfer/install-cv/status');
        if (!res.ok) return;
        const data = await parseJsonSafe<{ state?: MotionCvInstallState }>(res);
        if (data?.state) {
          setCvInstallState(data.state);
          if (!data.state.running) {
            void fetchCapabilitiesAndMaps();
          }
        }
      } catch {
        // ignore transient error
      }
    }, 1200);
    return () => clearInterval(timer);
  }, [cvInstallState?.running]);

  const handleStartCvInstall = async (bundle: 'core_cv' | 'face_id') => {
    setConfigError('');
    setConfigNotice('');
    try {
      const res = await fetch('/api/studio/motion-transfer/install-cv', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bundle }),
      });
      const data = await parseJsonSafe<{ state?: MotionCvInstallState; error?: string }>(res);
      if (!res.ok || !data?.state) {
        throw new Error(data?.error || `HTTP ${res.status}`);
      }
      setCvInstallState(data.state);
    } catch (err: any) {
      setConfigError(String(err?.message || 'Không khởi chạy được cài đặt Python CV.'));
    }
  };

  const handleSaveExternalAndDashscopeConfig = async (opts?: {
    clearExternalApiKey?: boolean;
    clearDashscopeApiKey?: boolean;
  }) => {
    setSavingConfig(true);
    setConfigError('');
    setConfigNotice('');
    try {
      const res = await fetch('/api/studio/motion-transfer/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          externalPreset: extPresetDraft,
          externalEndpointUrl: extUrlDraft.trim(),
          externalAuthHeaderName: extHeaderDraft.trim() || 'Authorization',
          externalApiKey: extApiKeyDraft.trim() || undefined,
          clearExternalApiKey: Boolean(opts?.clearExternalApiKey),
          dashscopeApiKey: dashscopeKeyDraft.trim() || undefined,
          clearDashscopeApiKey: Boolean(opts?.clearDashscopeApiKey),
        }),
      });
      const data = await parseJsonSafe<{ config?: MotionTransferConfigPublic; error?: string }>(res);
      if (!res.ok || !data?.config) {
        throw new Error(data?.error || `HTTP ${res.status}`);
      }
      setMotionConfig(data.config);
      setExtApiKeyDraft('');
      setDashscopeKeyDraft('');
      if (data.config.externalV2V.endpointUrl) {
        setCustomExternalEndpoint(data.config.externalV2V.endpointUrl);
      }
      setConfigNotice('Đã lưu cấu hình API & Key trên máy chủ (mã hóa hiển thị).');
      void fetchCapabilitiesAndMaps();
    } catch (err: any) {
      setConfigError(String(err?.message || 'Không lưu được cấu hình API.'));
    } finally {
      setSavingConfig(false);
    }
  };

  const handleTestExternalConnection = async () => {
    setTestingExternal(true);
    setConfigError('');
    setConfigNotice('');
    try {
      const res = await fetch('/api/studio/motion-transfer/config/test-external', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpointUrl: extUrlDraft.trim() }),
      });
      const data = await parseJsonSafe<{ ok?: boolean; message?: string }>(res);
      if (!res.ok || !data?.ok) {
        throw new Error(data?.message || `HTTP ${res.status}`);
      }
      setConfigNotice(data.message || 'Kết nối tới External V2V API thành công!');
    } catch (err: any) {
      setConfigError(String(err?.message || 'Không kết nối được tới External V2V API.'));
    } finally {
      setTestingExternal(false);
    }
  };

  // Initialize replacement config entries when Motion Map changes
  useEffect(() => {
    if (!motionMap) return;
    setReplacements((prev) =>
      motionMap.characters.map((ch, idx) => {
        const existing = prev.find((p) => p.targetCharId === ch.charId);
        if (existing) return existing;
        return {
          targetCharId: ch.charId,
          enabled: idx === 0,
          displayName: `Nhân vật thay cho ${ch.charId}`,
          outfitDescription: '',
          extraRefDataUrls: [],
          lockRules: {
            preserveProportions: true,
            preserveRelativeHeight: true,
            preservePositionAndTrajectory: true,
            preserveGesturesAndExpression: true,
            preserveHeadAndGaze: true,
            clothPhysicsNatural: true,
          },
        };
      })
    );
  }, [motionMap?.mapId]);

  // Poll active transfer job while running
  useEffect(() => {
    if (!activeJob) return;
    const isTerminal =
      activeJob.status === 'completed' ||
      activeJob.status === 'completed_with_warnings' ||
      activeJob.status === 'failed';
    if (isTerminal) return;

    const timer = setInterval(async () => {
      try {
        const res = await fetch(`/api/studio/motion-transfer/jobs/${encodeURIComponent(activeJob.jobId)}`);
        if (!res.ok) return;
        const data = await parseJsonSafe<{ job?: MotionTransferJob }>(res);
        if (data?.job) setActiveJob(data.job);
      } catch {
        // retry next tick
      }
    }, 2500);
    return () => clearInterval(timer);
  }, [activeJob?.jobId, activeJob?.status]);

  const handleUploadSourceVideo = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setErrorMsg('');
    setIsUploadingVideo(true);
    setUploadProgressText('Đang tải video nguồn...');
    try {
      const asset = await uploadMediaFileToStudio<StudioUploadedAsset>(file, 'video', (pct) => {
        setUploadProgressText(`Đang tải ${pct}%...`);
      });
      setSourceVideo({
        assetId: asset.assetId,
        fileName: asset.fileName,
        durationSec: asset.durationSec,
        previewUrl: asset.previewUrl,
        thumbnailUrl: asset.keyframes?.[0],
      });
      setMotionMap(null);
      setActiveJob(null);
    } catch (err: any) {
      setErrorMsg(String(err?.message || 'Không tải lên được video nguồn.'));
    } finally {
      setIsUploadingVideo(false);
      setUploadProgressText('');
    }
  };

  const handleAnalyzeMotion = async () => {
    if (!sourceVideo?.assetId) {
      setErrorMsg('Vui lòng tải lên hoặc chọn video nguồn trước khi phân tích chuyển động.');
      return;
    }
    setErrorMsg('');
    setIsAnalyzing(true);
    setAnalyzeProgress(4);
    setAnalyzeStepLabel('Đang gửi yêu cầu trích xuất Motion Map...');
    try {
      const startRes = await fetch('/api/studio/motion-transfer/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assetId: sourceVideo.assetId, sampleFps: 2 }),
      });
      const startData = await parseJsonSafe<any>(startRes);
      if (!startRes.ok || !startData?.jobId) {
        throw new Error(startData?.error || `HTTP ${startRes.status}`);
      }
      const analyzeJobId = String(startData.jobId);
      while (true) {
        await new Promise((r) => setTimeout(r, 1400));
        const pollRes = await fetch(`/api/studio/motion-transfer/analyze/jobs/${encodeURIComponent(analyzeJobId)}`);
        const pollData = await parseJsonSafe<any>(pollRes);
        if (!pollRes.ok) {
          throw new Error(pollData?.error || `HTTP ${pollRes.status}`);
        }
        setAnalyzeProgress(Number(pollData.progress) || 0);
        setAnalyzeStepLabel(String(pollData.stepLabel || 'Đang phân tích...'));
        if (pollData.status === 'completed' && pollData.map) {
          setMotionMap(pollData.map);
          setSavedMaps((prev) => [pollData.map, ...prev.filter((m) => m.mapId !== pollData.map.mapId)]);
          break;
        }
        if (pollData.status === 'failed') {
          throw new Error(pollData.error || 'Phân tích chuyển động thất bại.');
        }
      }
    } catch (err: any) {
      setErrorMsg(String(err?.message || 'Lỗi khi phân tích chuyển động video gốc.'));
    } finally {
      setIsAnalyzing(false);
    }
  };

  const updateReplacement = (targetCharId: string, patch: Partial<CharacterReplacementConfig>) => {
    setReplacements((prev) =>
      prev.map((item) => (item.targetCharId === targetCharId ? { ...item, ...patch } : item))
    );
  };

  const handleUploadCharAsset = async (
    targetCharId: string,
    field: 'faceImageDataUrl' | 'fullBodyImageDataUrl' | 'outfitImageDataUrl',
    file?: File
  ) => {
    if (!file) return;
    try {
      const dataUrl = await compressImageFileToDataUrl(file, 960);
      updateReplacement(targetCharId, { [field]: dataUrl, enabled: true });
    } catch (err: any) {
      setErrorMsg(String(err?.message || 'Không đọc được ảnh tham chiếu nhân vật.'));
    }
  };

  const handlePickLibraryCharacter = (targetCharId: string, libChar: StudioSavedCharacter) => {
    updateReplacement(targetCharId, {
      enabled: true,
      libraryCharacterId: libChar.id,
      displayName: libChar.name,
      faceImageDataUrl: libChar.dataUrl,
      fullBodyImageDataUrl: libChar.dataUrl,
      outfitDescription:
        libChar.syncProfile?.costume ||
        libChar.description ||
        '',
    });
  };

  const hasEnabledReplacement = useMemo(
    () =>
      replacements.some(
        (r) =>
          r.enabled &&
          (r.faceImageDataUrl || r.fullBodyImageDataUrl || r.outfitImageDataUrl || r.outfitDescription.trim())
      ),
    [replacements]
  );

  const handleStartTransfer = async () => {
    if (!motionMap) {
      setErrorMsg('Hãy chạy "AI phân tích chuyển động" để lập Motion Map trước.');
      return;
    }
    if (!hasEnabledReplacement) {
      setErrorMsg('Vui lòng chọn ít nhất 1 nhân vật nguồn và nạp ảnh khuôn mặt / toàn thân / trang phục thay thế.');
      return;
    }
    const resolvedExtUrl = (customExternalEndpoint || motionConfig?.externalV2V.endpointUrl || '').trim();
    if (adapterId === 'external_v2v' && !resolvedExtUrl) {
      setErrorMsg('Vui lòng nhập URL Endpoint External V2V API hoặc lưu trước trong bảng Cài đặt thư viện & API.');
      return;
    }

    setErrorMsg('');
    setIsStartingJob(true);
    try {
      const res = await fetch('/api/studio/motion-transfer/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mapId: motionMap.mapId,
          replacements,
          preservationTier,
          adapterId,
          keepSourceAudio,
          customExternalEndpoint: customExternalEndpoint.trim() || undefined,
        }),
      });
      const data = await parseJsonSafe<{ job?: MotionTransferJob; error?: string }>(res);
      if (!res.ok || !data?.job) {
        throw new Error(data?.error || `HTTP ${res.status}`);
      }
      setActiveJob(data.job);
    } catch (err: any) {
      setErrorMsg(String(err?.message || 'Không khởi tạo được tác vụ Video-to-Video.'));
    } finally {
      setIsStartingJob(false);
    }
  };

  const handleRetrySegments = async (segmentIndices: number[]) => {
    if (!activeJob || segmentIndices.length === 0) return;
    setErrorMsg('');
    try {
      const res = await fetch(
        `/api/studio/motion-transfer/jobs/${encodeURIComponent(activeJob.jobId)}/retry-segment`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ segmentIndices }),
        }
      );
      const data = await parseJsonSafe<{ job?: MotionTransferJob; error?: string }>(res);
      if (!res.ok || !data?.job) {
        throw new Error(data?.error || `HTTP ${res.status}`);
      }
      setActiveJob(data.job);
    } catch (err: any) {
      setErrorMsg(String(err?.message || 'Không thể xếp hàng xử lý lại đoạn lỗi.'));
    }
  };

  const handleResumeJob = async () => {
    if (!activeJob) return;
    setErrorMsg('');
    try {
      const res = await fetch(
        `/api/studio/motion-transfer/jobs/${encodeURIComponent(activeJob.jobId)}/resume`,
        { method: 'POST' }
      );
      const data = await parseJsonSafe<{ job?: MotionTransferJob; error?: string }>(res);
      if (!res.ok || !data?.job) {
        throw new Error(data?.error || `HTTP ${res.status}`);
      }
      setActiveJob(data.job);
    } catch (err: any) {
      setErrorMsg(String(err?.message || 'Không thể tiếp tục tác vụ.'));
    }
  };

  const handleRerunVerify = async () => {
    if (!activeJob) return;
    setIsVerifying(true);
    setErrorMsg('');
    try {
      const res = await fetch(
        `/api/studio/motion-transfer/jobs/${encodeURIComponent(activeJob.jobId)}/verify`,
        { method: 'POST' }
      );
      const data = await parseJsonSafe<{ job?: MotionTransferJob; error?: string }>(res);
      if (!res.ok || !data?.job) {
        throw new Error(data?.error || `HTTP ${res.status}`);
      }
      setActiveJob(data.job);
    } catch (err: any) {
      setErrorMsg(String(err?.message || 'Không thể chạy kiểm định lại.'));
    } finally {
      setIsVerifying(false);
    }
  };

  const selectedAdapterMeta = capabilities?.adapters.find((a) => a.id === adapterId);

  return (
    <div className="space-y-4">
      {/* Header Banner + Real Capabilities Summary */}
      <div className="glass-card rounded-2xl p-4 sm:p-5 space-y-3 border border-indigo-500/25">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <Activity className="w-4 h-4 text-indigo-500 dark:text-indigo-300 shrink-0" />
              <h2 className="font-display text-sm sm:text-base font-extrabold text-slate-900 dark:text-white tracking-tight">
                Video Motion Transfer — Sao chép chuyển động video gốc
              </h2>
            </div>
            <p className="text-xs text-slate-600 dark:text-slate-300 max-w-3xl leading-relaxed">
              Phân tích nhân vật, tư thế, hướng nhìn, camera &amp; Motion Map đồng bộ FPS từ video gốc; khóa tỷ lệ cơ thể và hành động khi thay khuôn mặt/trang phục nhân vật mới, kèm kiểm định tự động từng phân đoạn.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setShowTechDetails((v) => !v)}
              className="inline-flex items-center gap-1.5 h-8 px-3 rounded-xl bg-slate-100 dark:bg-white/5 hover:bg-slate-200/70 dark:hover:bg-white/10 border border-slate-200 dark:border-white/10 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer"
            >
              <Cpu className="w-3.5 h-3.5 text-cyan-600 dark:text-cyan-300" />
              <span>Hạ tầng CV &amp; API</span>
              {showTechDetails ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
            </button>
            <button
              type="button"
              onClick={onOpenSettings}
              className="inline-flex items-center gap-1.5 h-8 px-3 rounded-xl bg-slate-100 dark:bg-white/5 hover:bg-slate-200/70 dark:hover:bg-white/10 border border-slate-200 dark:border-white/10 text-xs font-medium text-slate-700 dark:text-slate-200 cursor-pointer"
            >
              <Wrench className="w-3.5 h-3.5" />
              <span>Cấu hình AI</span>
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 pt-1 text-[11px] tabular-nums">
          <div
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border ${
              capabilities?.pythonPackages.cv2 && capabilities?.pythonPackages.mediapipe
                ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-700 dark:text-emerald-300'
                : 'bg-amber-500/10 border-amber-500/30 text-amber-700 dark:text-amber-300'
            }`}
          >
            {capabilities?.pythonPackages.cv2 && capabilities?.pythonPackages.mediapipe ? (
              <CheckCircle2 className="w-3.5 h-3.5" />
            ) : (
              <PackagePlus className="w-3.5 h-3.5" />
            )}
            <span>
              OpenCV + MediaPipe:{' '}
              {capabilities?.pythonPackages.cv2 && capabilities?.pythonPackages.mediapipe ? 'Đã cài trên máy' : 'Chưa cài'}
            </span>
          </div>
          <div
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border ${
              capabilities?.pythonPackages.insightface
                ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-700 dark:text-emerald-300'
                : 'bg-slate-100 dark:bg-white/5 border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-300'
            }`}
          >
            <span>InsightFace: {capabilities?.pythonPackages.insightface ? 'Đã cài' : 'Tùy chọn (chưa cài)'}</span>
          </div>
          <div
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border ${
              motionConfig?.dashscope.hasKey
                ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-700 dark:text-emerald-300'
                : 'bg-slate-100 dark:bg-white/5 border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-300'
            }`}
          >
            <span>Alibaba DashScope: {motionConfig?.dashscope.hasKey ? motionConfig.dashscope.maskedKey : 'Chưa có key'}</span>
          </div>
          <div
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border ${
              motionConfig?.externalV2V.endpointUrl
                ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-700 dark:text-emerald-300'
                : 'bg-slate-100 dark:bg-white/5 border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-300'
            }`}
          >
            <span>External V2V API: {motionConfig?.externalV2V.endpointUrl ? 'Đã lưu URL' : 'Chưa kết nối'}</span>
          </div>
        </div>

        {showTechDetails && (
          <div className="pt-3 border-t border-slate-200/80 dark:border-slate-400/15 space-y-3 text-xs">
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-3">
              {/* Column A: One-Click Local Python CV Packages Installer */}
              <div className="lg:col-span-5 p-3.5 rounded-xl bg-slate-50/90 dark:bg-[#0c1021]/90 border border-slate-200 dark:border-slate-400/20 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 font-bold text-slate-900 dark:text-white">
                    <Cpu className="w-4 h-4 text-cyan-600 dark:text-cyan-300" />
                    <span>1. Cài thư viện CV trên máy (.venv-vieneu)</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => void fetchCapabilitiesAndMaps()}
                    title="Kiểm tra lại thư viện trên máy"
                    className="p-1 text-slate-400 hover:text-cyan-500 cursor-pointer"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                  </button>
                </div>

                <div className="grid grid-cols-2 gap-1.5 text-[11px]">
                  {[
                    { name: 'opencv-python (cv2)', ok: Boolean(capabilities?.pythonPackages.cv2) },
                    { name: 'mediapipe (Pose 33đ)', ok: Boolean(capabilities?.pythonPackages.mediapipe) },
                    { name: 'numpy', ok: Boolean(capabilities?.pythonPackages.numpy) },
                    { name: 'insightface (Face ID)', ok: Boolean(capabilities?.pythonPackages.insightface) },
                  ].map((pkg) => (
                    <div
                      key={pkg.name}
                      className="flex items-center justify-between px-2 py-1 rounded-lg bg-white dark:bg-[#131a35] border border-slate-200 dark:border-slate-400/20"
                    >
                      <span className="font-mono text-[10px] text-slate-700 dark:text-slate-200 truncate">{pkg.name}</span>
                      <span
                        className={`font-semibold text-[10px] shrink-0 ${
                          pkg.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-400'
                        }`}
                      >
                        {pkg.ok ? 'Đã cài' : 'Thiếu'}
                      </span>
                    </div>
                  ))}
                </div>

                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={Boolean(cvInstallState?.running)}
                    onClick={() => void handleStartCvInstall('core_cv')}
                    className="inline-flex items-center gap-1.5 h-8 px-3 rounded-lg bg-gradient-to-r from-violet-600 to-cyan-500 hover:brightness-110 disabled:opacity-50 text-white text-[11px] font-bold cursor-pointer"
                  >
                    {cvInstallState?.running && cvInstallState.bundle === 'core_cv' ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <PackagePlus className="w-3.5 h-3.5" />
                    )}
                    <span>
                      {capabilities?.pythonPackages.cv2 && capabilities?.pythonPackages.mediapipe
                        ? 'Cài lại OpenCV + MediaPipe'
                        : 'Cài OpenCV + MediaPipe'}
                    </span>
                  </button>

                  <button
                    type="button"
                    disabled={Boolean(cvInstallState?.running)}
                    onClick={() => void handleStartCvInstall('face_id')}
                    className="inline-flex items-center gap-1.5 h-8 px-3 rounded-lg bg-slate-200/80 dark:bg-white/10 hover:bg-indigo-500/20 disabled:opacity-50 text-slate-800 dark:text-slate-100 text-[11px] font-semibold cursor-pointer"
                  >
                    {cvInstallState?.running && cvInstallState.bundle === 'face_id' ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <PackagePlus className="w-3.5 h-3.5" />
                    )}
                    <span>Cài InsightFace (Face ID)</span>
                  </button>
                </div>

                {cvInstallState && (cvInstallState.running || cvInstallState.logs.length > 0) && (
                  <div className="p-2 rounded-lg bg-slate-900 text-slate-100 text-[10px] space-y-1">
                    <div className="flex items-center justify-between font-semibold">
                      <span className="truncate">{cvInstallState.message}</span>
                      <span className="font-mono tabular-nums">{cvInstallState.progress}%</span>
                    </div>
                    {cvInstallState.running && (
                      <div className="h-1 w-full rounded-full bg-slate-700 overflow-hidden">
                        <div
                          className="h-full bg-cyan-400 transition-all"
                          style={{ width: `${Math.max(5, cvInstallState.progress)}%` }}
                        />
                      </div>
                    )}
                    {cvInstallState.logs.length > 0 && (
                      <div className="max-h-20 overflow-y-auto font-mono text-[9px] text-slate-300 space-y-0.5 pt-1 border-t border-slate-700/70">
                        {cvInstallState.logs.slice(-6).map((line, i) => (
                          <div key={i} className="truncate">
                            {line}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Column B: External Native V2V API & DashScope Key */}
              <div className="lg:col-span-7 p-3.5 rounded-xl bg-slate-50/90 dark:bg-[#0c1021]/90 border border-slate-200 dark:border-slate-400/20 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 font-bold text-slate-900 dark:text-white">
                    <Plug className="w-4 h-4 text-indigo-600 dark:text-indigo-300" />
                    <span>2. Kết nối API Video-to-Video ngoài &amp; DashScope Key</span>
                  </div>
                  <button
                    type="button"
                    onClick={onOpenSettings}
                    className="text-[11px] font-semibold text-indigo-600 dark:text-indigo-300 hover:underline cursor-pointer"
                  >
                    Mở Gemini / Muse2API Pool
                  </button>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <label className="space-y-1">
                    <span className="text-[10px] font-semibold text-slate-500 dark:text-slate-400">
                      Dịch vụ Video-to-Video (Preset)
                    </span>
                    <select
                      value={extPresetDraft}
                      onChange={(e) => {
                        const nextId = e.target.value as ExternalV2VPresetId;
                        setExtPresetDraft(nextId);
                        const meta = EXTERNAL_V2V_PRESETS.find((p) => p.id === nextId);
                        if (meta?.sampleUrl) setExtUrlDraft(meta.sampleUrl);
                        if (meta?.authHeader) setExtHeaderDraft(meta.authHeader);
                      }}
                      className="w-full h-8 px-2 text-xs bg-white dark:bg-[#131a35] border border-slate-200 dark:border-slate-400/25 rounded-lg text-slate-900 dark:text-white focus:outline-none"
                    >
                      {EXTERNAL_V2V_PRESETS.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.label}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label className="space-y-1">
                    <span className="text-[10px] font-semibold text-slate-500 dark:text-slate-400">
                      Header xác thực (mặc định Authorization)
                    </span>
                    <input
                      type="text"
                      value={extHeaderDraft}
                      onChange={(e) => setExtHeaderDraft(e.target.value)}
                      placeholder="Authorization"
                      className="w-full h-8 px-2.5 text-xs bg-white dark:bg-[#131a35] border border-slate-200 dark:border-slate-400/25 rounded-lg text-slate-900 dark:text-white focus:outline-none"
                    />
                  </label>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <label className="space-y-1">
                    <span className="text-[10px] font-semibold text-slate-500 dark:text-slate-400">
                      URL External V2V Endpoint
                    </span>
                    <input
                      type="url"
                      value={extUrlDraft}
                      onChange={(e) => setExtUrlDraft(e.target.value)}
                      placeholder="http://127.0.0.1:8188/v2v hoặc https://..."
                      className="w-full h-8 px-2.5 text-xs bg-white dark:bg-[#131a35] border border-slate-200 dark:border-slate-400/25 rounded-lg text-slate-900 dark:text-white focus:outline-none"
                    />
                  </label>

                  <label className="space-y-1">
                    <span className="text-[10px] font-semibold text-slate-500 dark:text-slate-400 flex items-center justify-between">
                      <span>API Key External V2V</span>
                      {motionConfig?.externalV2V.hasApiKey && (
                        <span className="font-mono text-emerald-600 dark:text-emerald-400">
                          {motionConfig.externalV2V.maskedApiKey}
                        </span>
                      )}
                    </span>
                    <input
                      type="password"
                      value={extApiKeyDraft}
                      onChange={(e) => setExtApiKeyDraft(e.target.value)}
                      placeholder={
                        motionConfig?.externalV2V.hasApiKey
                          ? 'Để trống nếu giữ nguyên key cũ...'
                          : 'Nhập Bearer Token / API Key...'
                      }
                      className="w-full h-8 px-2.5 text-xs bg-white dark:bg-[#131a35] border border-slate-200 dark:border-slate-400/25 rounded-lg text-slate-900 dark:text-white focus:outline-none"
                    />
                  </label>
                </div>

                {/* Inline Alibaba DashScope Key Override */}
                <div className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-end pt-1 border-t border-slate-200/70 dark:border-slate-700/60">
                  <label className="sm:col-span-7 space-y-1">
                    <span className="text-[10px] font-semibold text-slate-500 dark:text-slate-400 flex items-center justify-between">
                      <span className="inline-flex items-center gap-1">
                        <KeyRound className="w-3 h-3 text-amber-500" />
                        <span>Alibaba DASHSCOPE_API_KEY (cho Wan Animate)</span>
                      </span>
                      {motionConfig?.dashscope.hasKey && (
                        <span className="font-mono text-emerald-600 dark:text-emerald-400">
                          {motionConfig.dashscope.maskedKey}
                        </span>
                      )}
                    </span>
                    <input
                      type="password"
                      value={dashscopeKeyDraft}
                      onChange={(e) => setDashscopeKeyDraft(e.target.value)}
                      placeholder={
                        motionConfig?.dashscope.hasKey
                          ? 'Đã có key — nhập mới để thay thế...'
                          : 'Dán khóa sk-... từ Alibaba Model Studio...'
                      }
                      className="w-full h-8 px-2.5 text-xs bg-white dark:bg-[#131a35] border border-slate-200 dark:border-slate-400/25 rounded-lg text-slate-900 dark:text-white focus:outline-none"
                    />
                  </label>

                  <div className="sm:col-span-5 flex flex-wrap gap-1.5 justify-end">
                    <button
                      type="button"
                      disabled={savingConfig}
                      onClick={() => void handleSaveExternalAndDashscopeConfig()}
                      className="inline-flex items-center gap-1 h-8 px-3 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white text-[11px] font-bold cursor-pointer"
                    >
                      {savingConfig ? <Loader2 className="w-3 h-3 animate-spin" /> : <Save className="w-3 h-3" />}
                      <span>Lưu cấu hình</span>
                    </button>
                    <button
                      type="button"
                      disabled={testingExternal || !extUrlDraft.trim()}
                      onClick={() => void handleTestExternalConnection()}
                      className="inline-flex items-center gap-1 h-8 px-2.5 rounded-lg bg-emerald-600/15 hover:bg-emerald-600/25 border border-emerald-500/35 text-emerald-700 dark:text-emerald-300 text-[11px] font-semibold cursor-pointer disabled:opacity-45"
                    >
                      {testingExternal ? <Loader2 className="w-3 h-3 animate-spin" /> : <Plug className="w-3 h-3" />}
                      <span>Test</span>
                    </button>
                    {(motionConfig?.externalV2V.hasApiKey || motionConfig?.dashscope.source === 'ui_saved') && (
                      <button
                        type="button"
                        title="Xóa Key đã lưu trên App"
                        onClick={() =>
                          void handleSaveExternalAndDashscopeConfig({
                            clearExternalApiKey: Boolean(motionConfig?.externalV2V.hasApiKey),
                            clearDashscopeApiKey: motionConfig?.dashscope.source === 'ui_saved',
                          })
                        }
                        className="inline-flex items-center justify-center h-8 w-8 rounded-lg bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/30 text-rose-600 dark:text-rose-300 cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>

                {configNotice && (
                  <p className="text-[11px] text-emerald-600 dark:text-emerald-400 font-medium">{configNotice}</p>
                )}
                {configError && (
                  <p className="text-[11px] text-rose-600 dark:text-rose-400 font-medium">{configError}</p>
                )}
              </div>
            </div>
          </div>
        )}
      </div>

      {errorMsg && (
        <div className="flex items-start gap-2 p-3 rounded-xl bg-rose-500/10 border border-rose-500/35 text-xs text-rose-700 dark:text-rose-300">
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
          <span className="flex-1">{errorMsg}</span>
        </div>
      )}

      {/* Main 12-Col Workspace */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
        {/* LEFT COLUMN (6 cols): Step 1 Source Video + Step 2 Motion Map + Step 3 Character Replacement */}
        <div className="lg:col-span-6 space-y-4">
          {/* Card 1: Source Video & Motion Map Analysis */}
          <div className="glass-card rounded-2xl p-4 sm:p-5 space-y-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Film className="w-4 h-4 text-cyan-600 dark:text-cyan-300" />
                <h3 className="font-display text-sm font-bold text-slate-900 dark:text-white">
                  Bước 1 &amp; 2 · Video gốc &amp; Motion Map
                </h3>
              </div>

              <div className="flex items-center gap-2">
                <input
                  ref={videoUploadRef}
                  type="file"
                  accept="video/*"
                  onChange={handleUploadSourceVideo}
                  className="hidden"
                />
                <button
                  type="button"
                  disabled={isUploadingVideo}
                  onClick={() => videoUploadRef.current?.click()}
                  className="inline-flex items-center gap-1.5 h-8 px-3 rounded-xl bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-500/35 text-cyan-700 dark:text-cyan-200 text-xs font-semibold cursor-pointer disabled:opacity-50"
                >
                  {isUploadingVideo ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Upload className="w-3.5 h-3.5" />}
                  <span>{isUploadingVideo ? uploadProgressText || 'Đang tải...' : 'Tải video gốc'}</span>
                </button>
              </div>
            </div>

            {/* Quick pick from Studio Library uploaded videos */}
            {libraryVideos.filter((v) => v.localAssetId).length > 0 && (
              <div className="flex items-center gap-2 text-xs">
                <select
                  value={sourceVideo?.assetId || ''}
                  onChange={(e) => {
                    const found = libraryVideos.find((v) => v.localAssetId === e.target.value);
                    if (found && found.localAssetId) {
                      setSourceVideo({
                        assetId: found.localAssetId,
                        fileName: found.title,
                        durationSec: found.durationSec,
                        previewUrl: found.previewUrl,
                        thumbnailUrl: found.keyframes?.[0],
                      });
                      setMotionMap(null);
                      setActiveJob(null);
                    }
                  }}
                  aria-label="Chọn nhanh video đã tải lên Studio"
                  className="flex-1 h-8 px-2.5 text-xs bg-slate-50 dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/20 rounded-xl text-slate-800 dark:text-slate-100 focus:outline-none focus:border-cyan-400"
                >
                  <option value="">-- Hoặc chọn video có sẵn trong Studio ({libraryVideos.filter((v) => v.localAssetId).length}) --</option>
                  {libraryVideos
                    .filter((v) => v.localAssetId)
                    .map((item) => (
                      <option key={item.id} value={item.localAssetId}>
                        {item.title} ({Math.round(item.durationSec)}s · {item.resolution})
                      </option>
                    ))}
                </select>
                <button
                  type="button"
                  onClick={onRefreshLibraryVideos}
                  title="Làm mới danh sách video"
                  className="h-8 px-2 rounded-xl bg-slate-100 dark:bg-white/5 border border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-300 cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {/* Saved Motion Maps quick loader */}
            {savedMaps.length > 0 && (
              <div className="flex items-center gap-2 text-xs">
                <select
                  value={motionMap?.mapId || ''}
                  onChange={(e) => {
                    const found = savedMaps.find((m) => m.mapId === e.target.value);
                    if (found) {
                      setMotionMap(found);
                      setSourceVideo({
                        assetId: found.source.assetId,
                        fileName: found.source.fileName,
                        durationSec: found.source.durationSec,
                        previewUrl: found.source.previewUrl,
                      });
                    }
                  }}
                  aria-label="Nạp Motion Map đã lưu"
                  className="flex-1 h-8 px-2.5 text-[11px] bg-slate-50 dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/20 rounded-xl text-slate-700 dark:text-slate-200 focus:outline-none"
                >
                  <option value="">-- Tái sử dụng Motion Map đã trích xuất ({savedMaps.length}) --</option>
                  {savedMaps.map((m) => (
                    <option key={m.mapId} value={m.mapId}>
                      {m.source.fileName} · {m.characters.length} NV · {m.segments.length} đoạn · {m.source.fps} FPS
                    </option>
                  ))}
                </select>
              </div>
            )}

            {sourceVideo ? (
              <div className="flex items-center justify-between gap-3 p-2.5 rounded-xl bg-slate-50 dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/20">
                <div className="min-w-0">
                  <div className="text-xs font-bold text-slate-900 dark:text-white truncate">
                    {sourceVideo.fileName}
                  </div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                    Thời lượng: {formatDuration(sourceVideo.durationSec)}
                    {motionMap ? ` · ${motionMap.source.fps} FPS · ${motionMap.source.width}×${motionMap.source.height}` : ''}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={isAnalyzing}
                  onClick={() => void handleAnalyzeMotion()}
                  className="inline-flex items-center gap-1.5 h-9 px-3.5 rounded-xl bg-gradient-to-r from-violet-600 via-indigo-600 to-cyan-500 hover:brightness-110 disabled:opacity-50 text-white text-xs font-bold shadow-sm transition cursor-pointer whitespace-nowrap shrink-0"
                >
                  {isAnalyzing ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      <span className="tabular-nums">Đang phân tích {analyzeProgress}%</span>
                    </>
                  ) : (
                    <>
                      <Eye className="w-3.5 h-3.5" />
                      <span>{motionMap ? 'Phân tích lại Motion Map' : 'AI phân tích chuyển động'}</span>
                    </>
                  )}
                </button>
              </div>
            ) : (
              <div className="border border-dashed border-slate-300 dark:border-slate-400/25 rounded-xl p-5 text-center text-xs text-slate-500 dark:text-slate-400">
                Tải lên hoặc chọn 1 video gốc để bắt đầu trích xuất khung xương, quỹ đạo chuyển động &amp; danh sách nhân vật.
              </div>
            )}

            {isAnalyzing && (
              <div className="space-y-1.5">
                <div className="h-1.5 w-full rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                  <div
                    className="h-full bg-gradient-to-r from-violet-500 to-cyan-400 transition-all duration-300"
                    style={{ width: `${Math.max(4, analyzeProgress)}%` }}
                  />
                </div>
                <p className="text-[11px] text-indigo-700 dark:text-indigo-300">{analyzeStepLabel}</p>
              </div>
            )}

            {/* Motion Map Structured Summary */}
            {motionMap && (
              <div className="p-3 rounded-xl bg-indigo-500/6 dark:bg-indigo-500/10 border border-indigo-400/30 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="font-bold text-slate-900 dark:text-white tabular-nums">
                    Motion Map: {motionMap.characters.length} nhân vật · {motionMap.segments.length} phân đoạn · {motionMap.source.fps} FPS ({motionMap.source.totalFrames} frames)
                  </div>
                  <button
                    type="button"
                    onClick={() => setShowTimelineTable((v) => !v)}
                    className="text-[11px] font-semibold text-indigo-600 dark:text-indigo-300 hover:underline cursor-pointer"
                  >
                    {showTimelineTable ? 'Ẩn Motion Timeline' : 'Xem Motion Timeline'}
                  </button>
                </div>
                <div className="text-[11px] text-slate-600 dark:text-slate-300 leading-snug">
                  <strong>Bối cảnh:</strong> {motionMap.globalSetting} · <strong>Camera:</strong> {motionMap.cameraStyleSummary}
                </div>
                <div className="text-[10px] text-slate-500 dark:text-slate-400">
                  Engine phân tích: <span className="font-mono">{motionMap.analysisEngine.cvBackend}</span>
                  {motionMap.analysisEngine.visionModel ? ` + ${motionMap.analysisEngine.visionModel}` : ''}
                </div>

                {showTimelineTable && (
                  <div className="space-y-1.5 max-h-60 overflow-y-auto pt-1 border-t border-indigo-400/20">
                    {motionMap.segments.map((seg) => (
                      <div
                        key={seg.segmentIndex}
                        className="p-2 rounded-lg bg-white/90 dark:bg-[#0c1021]/90 border border-slate-200 dark:border-slate-400/20 text-[11px] space-y-1"
                      >
                        <div className="flex items-center justify-between font-bold text-slate-900 dark:text-white tabular-nums">
                          <span>
                            Đoạn {String(seg.segmentIndex).padStart(2, '0')} · {seg.startSec.toFixed(1)}s–{seg.endSec.toFixed(1)}s ({seg.startFrame}–{seg.endFrame}f)
                          </span>
                          <span className="text-[10px] font-normal text-indigo-600 dark:text-indigo-300">
                            {seg.motionEnergy} · {seg.cameraMovement}
                          </span>
                        </div>
                        <p className="text-slate-600 dark:text-slate-300">{seg.actionSequence.join(' → ')}</p>
                        {seg.characterTracks.map((tr) => (
                          <p key={tr.charId} className="text-[10px] text-slate-500 dark:text-slate-400">
                            <strong className="text-violet-700 dark:text-violet-300">{tr.charId}:</strong> {tr.startPose} → {tr.peakPose} → {tr.endPose} ({tr.gazeAndExpression})
                          </p>
                        ))}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Card 2: Step 3 Detected Characters & Replacement Assets */}
          <div className="glass-card rounded-2xl p-4 sm:p-5 space-y-3.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <UserCheck className="w-4 h-4 text-violet-600 dark:text-violet-300" />
                <h3 className="font-display text-sm font-bold text-slate-900 dark:text-white">
                  Bước 3 · Nhận diện &amp; Thay thế nhân vật
                </h3>
              </div>
              <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
                <Lock className="w-3 h-3" />
                <span>Khóa tỷ lệ, vóc dáng &amp; cử chỉ gốc</span>
              </span>
            </div>

            {!motionMap ? (
              <p className="text-xs text-slate-500 dark:text-slate-400 py-3">
                Chạy <strong>AI phân tích chuyển động</strong> ở Bước 1 &amp; 2 để hiển thị danh sách nhân vật (CHAR_1, CHAR_2...) kèm ảnh cắt thực tế từ video gốc.
              </p>
            ) : (
              <div className="space-y-3">
                {motionMap.characters.map((ch) => {
                  const rep = replacements.find((r) => r.targetCharId === ch.charId);
                  if (!rep) return null;
                  return (
                    <div
                      key={ch.charId}
                      className={`p-3 rounded-xl border transition space-y-3 ${
                        rep.enabled
                          ? 'border-violet-500/45 bg-violet-500/5 dark:bg-violet-500/10'
                          : 'border-slate-200 dark:border-slate-400/20 bg-slate-50/70 dark:bg-[#0c1021]/80'
                      }`}
                    >
                      <div className="flex items-start gap-3">
                        <div className="w-16 h-20 rounded-lg overflow-hidden bg-slate-200 dark:bg-slate-800 border border-slate-300 dark:border-slate-600/40 shrink-0">
                          {ch.cropImageUrl ? (
                            <img src={ch.cropImageUrl} alt={ch.charId} className="w-full h-full object-cover" />
                          ) : (
                            <div className="w-full h-full flex items-center justify-center text-[10px] text-slate-500">
                              {ch.charId}
                            </div>
                          )}
                        </div>
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex items-center justify-between gap-2">
                            <div className="text-xs font-bold text-slate-900 dark:text-white">
                              {ch.charId} · {ch.label}
                            </div>
                            <label className="inline-flex items-center gap-1.5 text-xs font-semibold cursor-pointer text-violet-700 dark:text-violet-300">
                              <input
                                type="checkbox"
                                checked={rep.enabled}
                                onChange={(e) => updateReplacement(ch.charId, { enabled: e.target.checked })}
                                className="w-4 h-4 accent-violet-600 rounded"
                              />
                              <span>Thay nhân vật này</span>
                            </label>
                          </div>
                          <p className="text-[11px] text-slate-600 dark:text-slate-300 leading-snug">
                            {ch.appearanceSummary}
                          </p>
                          <div className="text-[10px] text-slate-500 dark:text-slate-400 tabular-nums">
                            Chiều cao khung: {Math.round(ch.relativeHeightRatio * 100)}% · Xuất hiện: {ch.firstSeenSec.toFixed(1)}s–{ch.lastSeenSec.toFixed(1)}s
                          </div>
                        </div>
                      </div>

                      {rep.enabled && (
                        <div className="pt-2.5 border-t border-slate-200/80 dark:border-slate-400/15 space-y-2.5">
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                            <input
                              type="text"
                              value={rep.displayName}
                              onChange={(e) => updateReplacement(ch.charId, { displayName: e.target.value })}
                              placeholder="Tên nhân vật mới..."
                              className="h-8 px-2.5 text-xs bg-white dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/25 rounded-lg text-slate-900 dark:text-white focus:outline-none focus:border-violet-400"
                            />
                            {characterLibrary.length > 0 && (
                              <select
                                value={rep.libraryCharacterId || ''}
                                onChange={(e) => {
                                  const found = characterLibrary.find((c) => c.id === e.target.value);
                                  if (found) handlePickLibraryCharacter(ch.charId, found);
                                }}
                                aria-label="Chọn từ Thư viện nhân vật Studio"
                                className="h-8 px-2 text-xs bg-white dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/25 rounded-lg text-slate-800 dark:text-slate-100 focus:outline-none"
                              >
                                <option value="">-- Chọn nhanh từ Thư viện ({characterLibrary.length}) --</option>
                                {characterLibrary.map((lib) => (
                                  <option key={lib.id} value={lib.id}>
                                    {lib.name}
                                  </option>
                                ))}
                              </select>
                            )}
                          </div>

                          {/* 3 Image Ref Uploaders: Face, Full Body, Outfit */}
                          <div className="grid grid-cols-3 gap-2">
                            {[
                              {
                                key: 'faceImageDataUrl' as const,
                                label: 'Ảnh khuôn mặt',
                                val: rep.faceImageDataUrl,
                              },
                              {
                                key: 'fullBodyImageDataUrl' as const,
                                label: 'Ảnh toàn thân',
                                val: rep.fullBodyImageDataUrl,
                              },
                              {
                                key: 'outfitImageDataUrl' as const,
                                label: 'Ảnh trang phục mới',
                                val: rep.outfitImageDataUrl,
                              },
                            ].map((slot) => (
                              <label
                                key={slot.key}
                                className="flex flex-col items-center justify-center gap-1 p-2 rounded-xl border border-dashed border-slate-300 dark:border-slate-500/40 bg-white/80 dark:bg-[#0c1021]/80 hover:border-violet-400 cursor-pointer text-center min-h-[82px]"
                              >
                                <input
                                  type="file"
                                  accept="image/*"
                                  onChange={(e) => {
                                    void handleUploadCharAsset(ch.charId, slot.key, e.target.files?.[0]);
                                    e.target.value = '';
                                  }}
                                  className="hidden"
                                />
                                {slot.val ? (
                                  <img
                                    src={slot.val}
                                    alt={slot.label}
                                    className="w-12 h-12 rounded-lg object-cover border border-violet-400/40"
                                  />
                                ) : (
                                  <Upload className="w-4 h-4 text-slate-400" />
                                )}
                                <span className="text-[10px] font-semibold text-slate-700 dark:text-slate-200 leading-tight">
                                  {slot.label}
                                </span>
                              </label>
                            ))}
                          </div>

                          <input
                            type="text"
                            value={rep.outfitDescription}
                            onChange={(e) => updateReplacement(ch.charId, { outfitDescription: e.target.value })}
                            placeholder="Mô tả trang phục mới chi tiết (VD: Áo khoác da đen, quần jeans xám, giày thể thao trắng)..."
                            className="w-full h-8 px-2.5 text-xs bg-white dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/25 rounded-lg text-slate-900 dark:text-white focus:outline-none focus:border-violet-400"
                          />
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* RIGHT COLUMN (6 cols): Step 4 Adapter + Preservation + Start + Step 5 Preview & Verification */}
        <div className="lg:col-span-6 space-y-4">
          {/* Card 3: Step 4 Configuration & Launch */}
          <div className="glass-card rounded-2xl p-4 sm:p-5 space-y-3.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Layers className="w-4 h-4 text-indigo-600 dark:text-indigo-300" />
                <h3 className="font-display text-sm font-bold text-slate-900 dark:text-white">
                  Bước 4 · Model Adapter &amp; Mức độ bảo toàn chuyển động
                </h3>
              </div>
            </div>

            {/* Preservation Tiers */}
            <div className="space-y-1.5">
              <div className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                Mục tiêu khóa chuyển động (Preservation Intensity Target)
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                {PRESERVATION_TIERS.map((opt) => (
                  <button
                    key={opt.tier}
                    type="button"
                    onClick={() => setPreservationTier(opt.tier)}
                    className={`text-left p-2.5 rounded-xl border transition cursor-pointer space-y-1 ${
                      preservationTier === opt.tier
                        ? 'border-indigo-500 bg-indigo-500/12 dark:bg-indigo-500/20'
                        : 'border-slate-200 dark:border-slate-400/20 bg-slate-50/70 dark:bg-[#0c1021]/80 hover:border-indigo-400/50'
                    }`}
                  >
                    <div className="text-xs font-bold text-slate-900 dark:text-white tabular-nums">
                      {opt.label}
                    </div>
                    <p className="text-[10px] text-slate-500 dark:text-slate-400 leading-snug">
                      {opt.note}
                    </p>
                  </button>
                ))}
              </div>
            </div>

            {/* Model Adapter Selector */}
            <div className="space-y-2 text-xs">
              <label className="block space-y-1">
                <span className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                  Chọn Video Model Adapter
                </span>
                <select
                  value={adapterId}
                  onChange={(e) => setAdapterId(e.target.value as MotionTransferAdapterId)}
                  className="w-full h-9 px-3 text-xs font-medium bg-slate-50 dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/25 rounded-xl text-slate-900 dark:text-white focus:outline-none focus:border-indigo-400"
                >
                  <option value="muse2api">Muse2API (Mặc định · Pose Keyframe Chain + Retiming)</option>
                  <option value="alibaba_wan_animate">Alibaba Wan Animate / Wan I2V (DashScope)</option>
                  <option value="gemini_veo">Gemini + Veo Video Engine</option>
                  <option value="external_v2v">External V2V API (Kling / Runway / ComfyUI Webhook)</option>
                </select>
              </label>

              {selectedAdapterMeta && (
                <div className="p-2.5 rounded-xl bg-slate-50 dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/20 text-[11px] space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-slate-800 dark:text-slate-100">
                      {selectedAdapterMeta.ready ? 'Trạng thái: Sẵn sàng' : 'Trạng thái: Chưa cấu hình đủ'}
                    </span>
                    <span className="text-[10px] text-slate-500 dark:text-slate-400">
                      {selectedAdapterMeta.estimatedCostNote}
                    </span>
                  </div>
                  <p className="text-slate-600 dark:text-slate-300 leading-snug">
                    {selectedAdapterMeta.detail}
                  </p>
                </div>
              )}

              {adapterId === 'external_v2v' && (
                <input
                  type="url"
                  value={customExternalEndpoint}
                  onChange={(e) => setCustomExternalEndpoint(e.target.value)}
                  placeholder="https://your-v2v-worker.example.com/render hoặc http://127.0.0.1:8188/v2v"
                  className="w-full h-9 px-3 text-xs bg-white dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/25 rounded-xl text-slate-900 dark:text-white focus:outline-none focus:border-indigo-400"
                />
              )}

              <label className="inline-flex items-center gap-2 text-xs text-slate-700 dark:text-slate-200 cursor-pointer pt-0.5">
                <input
                  type="checkbox"
                  checked={keepSourceAudio}
                  onChange={(e) => setKeepSourceAudio(e.target.checked)}
                  className="w-4 h-4 accent-indigo-600 rounded"
                />
                <span>Giữ lại âm thanh / lời thoại gốc từ video nguồn</span>
              </label>
            </div>

            <button
              type="button"
              disabled={!motionMap || !hasEnabledReplacement || isStartingJob}
              onClick={() => void handleStartTransfer()}
              className="w-full inline-flex items-center justify-center gap-2 h-10 px-4 rounded-xl bg-gradient-to-r from-violet-600 via-indigo-600 to-cyan-500 hover:brightness-110 disabled:opacity-45 text-white font-bold text-xs sm:text-sm shadow-md shadow-indigo-500/20 transition cursor-pointer"
            >
              {isStartingJob ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Đang khởi tạo tác vụ...</span>
                </>
              ) : (
                <>
                  <Play className="w-4 h-4" />
                  <span>Bắt đầu tạo video theo chuyển động gốc</span>
                </>
              )}
            </button>
          </div>

          {/* Card 4: Job Queue Monitor + Side-by-Side Preview + Verification Report */}
          {(activeJob || sourceVideo) && (
            <div className="glass-card rounded-2xl p-4 sm:p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Video className="w-4 h-4 text-emerald-600 dark:text-emerald-300" />
                  <h3 className="font-display text-sm font-bold text-slate-900 dark:text-white">
                    Xem trước song song &amp; Kiểm định chất lượng
                  </h3>
                </div>
                {motionMap?.motionControlVideoUrl && (
                  <div className="inline-flex p-0.5 rounded-lg bg-slate-100 dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/20 text-[11px]">
                    <button
                      type="button"
                      onClick={() => setPreviewControlMode('source')}
                      className={`px-2 py-0.5 rounded-md font-semibold cursor-pointer ${
                        previewControlMode === 'source'
                          ? 'bg-white dark:bg-[#131a35] text-slate-900 dark:text-white'
                          : 'text-slate-500 dark:text-slate-400'
                      }`}
                    >
                      Video gốc
                    </button>
                    <button
                      type="button"
                      onClick={() => setPreviewControlMode('control')}
                      className={`px-2 py-0.5 rounded-md font-semibold cursor-pointer ${
                        previewControlMode === 'control'
                          ? 'bg-white dark:bg-[#131a35] text-slate-900 dark:text-white'
                          : 'text-slate-500 dark:text-slate-400'
                      }`}
                    >
                      Biên chuyển động
                    </button>
                  </div>
                )}
              </div>

              {/* Side-by-Side Source vs Output Video Preview */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <div className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                    {previewControlMode === 'control' && motionMap?.motionControlVideoUrl
                      ? 'Video điều khiển chuyển động (Edge/Motion Map)'
                      : 'Video gốc'}
                  </div>
                  <div className="aspect-video rounded-xl overflow-hidden bg-slate-950 border border-slate-200 dark:border-slate-700/60">
                    {(previewControlMode === 'control' && motionMap?.motionControlVideoUrl) ||
                    sourceVideo?.previewUrl ? (
                      <video
                        key={
                          previewControlMode === 'control' && motionMap?.motionControlVideoUrl
                            ? motionMap.motionControlVideoUrl
                            : sourceVideo?.previewUrl
                        }
                        src={
                          previewControlMode === 'control' && motionMap?.motionControlVideoUrl
                            ? motionMap.motionControlVideoUrl
                            : sourceVideo?.previewUrl
                        }
                        controls
                        className="w-full h-full object-contain"
                      />
                    ) : (
                      <div className="w-full h-full flex items-center justify-center text-xs text-slate-500">
                        Chưa có video gốc
                      </div>
                    )}
                  </div>
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="font-semibold text-slate-600 dark:text-slate-300">
                      Video kết quả (Motion Transfer)
                    </span>
                    {activeJob?.outputVideoUrl && (
                      <a
                        href={activeJob.outputVideoUrl}
                        download={`motion_transfer_${activeJob.jobId}.mp4`}
                        className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-300 font-semibold hover:underline"
                      >
                        <Download className="w-3 h-3" />
                        <span>Tải MP4</span>
                      </a>
                    )}
                  </div>
                  <div className="aspect-video rounded-xl overflow-hidden bg-slate-950 border border-slate-200 dark:border-slate-700/60">
                    {activeJob?.outputVideoUrl ? (
                      <video
                        key={`${activeJob.outputVideoUrl}_${activeJob.updatedAt}`}
                        src={activeJob.outputVideoUrl}
                        controls
                        className="w-full h-full object-contain"
                      />
                    ) : (
                      <div className="w-full h-full flex items-center justify-center text-xs text-slate-500 px-3 text-center">
                        {activeJob
                          ? 'Đang dựng từng phân đoạn theo Motion Map...'
                          : 'Video phái sinh sẽ hiển thị tại đây sau khi tạo.'}
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* Active Job Progress & Per-Segment Queue */}
              {activeJob && (
                <div className="space-y-3 pt-2 border-t border-slate-200/80 dark:border-slate-400/15">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-bold text-slate-900 dark:text-white">
                      {activeJob.stepLabel}
                    </span>
                    <div className="flex items-center gap-2">
                      <span className="font-mono font-bold tabular-nums text-indigo-600 dark:text-indigo-300">
                        {activeJob.progress}%
                      </span>
                      {(activeJob.status === 'failed' || activeJob.status === 'completed_with_warnings') && (
                        <button
                          type="button"
                          onClick={() => void handleResumeJob()}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/35 text-[11px] font-bold cursor-pointer"
                        >
                          <RotateCcw className="w-3 h-3" />
                          <span>Tiếp tục đoạn lỗi</span>
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="h-1.5 w-full rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                    <div
                      className={`h-full transition-all duration-300 ${
                        activeJob.status === 'failed'
                          ? 'bg-rose-500'
                          : activeJob.status === 'completed_with_warnings'
                          ? 'bg-amber-500'
                          : 'bg-gradient-to-r from-violet-500 to-emerald-400'
                      }`}
                      style={{ width: `${Math.max(3, activeJob.progress)}%` }}
                    />
                  </div>

                  {activeJob.warnings.length > 0 && (
                    <div className="p-2.5 rounded-xl bg-amber-500/8 border border-amber-500/25 text-[11px] text-amber-800 dark:text-amber-200 space-y-1">
                      {activeJob.warnings.slice(0, 3).map((w, i) => (
                        <div key={i}>• {w}</div>
                      ))}
                    </div>
                  )}

                  {/* Segment Queue List */}
                  <div className="space-y-1.5 max-h-52 overflow-y-auto pr-1">
                    {activeJob.segments.map((seg) => (
                      <div
                        key={seg.segmentIndex}
                        className="flex items-center justify-between gap-2 p-2 rounded-xl bg-slate-50 dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/20 text-[11px]"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          {seg.replacedKeyframeUrl && (
                            <img
                              src={seg.replacedKeyframeUrl}
                              alt={`Keyframe ${seg.segmentIndex}`}
                              className="w-10 h-7 rounded object-cover border border-slate-300 dark:border-slate-700 shrink-0"
                            />
                          )}
                          <div className="min-w-0">
                            <div className="font-bold text-slate-900 dark:text-white tabular-nums truncate">
                              Đoạn #{seg.segmentIndex} ({seg.startSec.toFixed(1)}s–{seg.endSec.toFixed(1)}s)
                              {typeof seg.verificationScore === 'number' ? ` · ${seg.verificationScore}%` : ''}
                            </div>
                            <div className="text-[10px] text-slate-500 dark:text-slate-400 truncate">
                              {seg.error
                                ? seg.error
                                : seg.executionMode || seg.status}
                            </div>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => void handleRetrySegments([seg.segmentIndex])}
                          className="px-2 py-1 rounded-lg bg-slate-200/80 dark:bg-white/10 hover:bg-indigo-500/20 text-[10px] font-semibold text-slate-700 dark:text-slate-200 cursor-pointer shrink-0"
                        >
                          Làm lại đoạn
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Step 5: 8-Criteria Automated Verification Report */}
              {activeJob?.verificationReport && (
                <div className="pt-3 border-t border-slate-200/80 dark:border-slate-400/15 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <ShieldCheck
                        className={`w-4 h-4 ${
                          activeJob.verificationReport.passed
                            ? 'text-emerald-500'
                            : 'text-amber-500'
                        }`}
                      />
                      <span className="text-xs font-bold text-slate-900 dark:text-white tabular-nums">
                        Báo cáo kiểm định tự động: {activeJob.verificationReport.overallScore}% (Ngưỡng đạt {activeJob.verificationReport.threshold}%)
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={isVerifying}
                        onClick={() => void handleRerunVerify()}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-white/5 border border-slate-200 dark:border-white/10 text-[11px] font-semibold cursor-pointer"
                      >
                        <RefreshCw className={`w-3 h-3 ${isVerifying ? 'animate-spin' : ''}`} />
                        <span>Đo lại</span>
                      </button>
                      {activeJob.verificationReport.failedSegmentIndices.length > 0 && (
                        <button
                          type="button"
                          onClick={() =>
                            void handleRetrySegments(activeJob.verificationReport!.failedSegmentIndices)
                          }
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-[11px] font-bold cursor-pointer"
                        >
                          <Sparkles className="w-3 h-3" />
                          <span>
                            Xử lý lại {activeJob.verificationReport.failedSegmentIndices.length} đoạn lỗi
                          </span>
                        </button>
                      )}
                    </div>
                  </div>

                  <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-snug">
                    {activeJob.verificationReport.measurementDisclaimer}
                  </p>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {activeJob.verificationReport.criteria.map((c) => (
                      <div
                        key={c.key}
                        className="p-2.5 rounded-xl bg-slate-50 dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/20 space-y-1"
                      >
                        <div className="flex items-center justify-between gap-2 text-[11px]">
                          <span className="font-semibold text-slate-800 dark:text-slate-100 truncate">
                            {c.label}
                          </span>
                          <span
                            className={`font-mono font-bold tabular-nums shrink-0 ${
                              c.score >= activeJob.verificationReport!.threshold
                                ? 'text-emerald-600 dark:text-emerald-400'
                                : 'text-amber-600 dark:text-amber-400'
                            }`}
                          >
                            {c.score}%
                          </span>
                        </div>
                        <div className="text-[10px] text-slate-500 dark:text-slate-400 truncate">
                          {c.method}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
