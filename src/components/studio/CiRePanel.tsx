import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  Download,
  FileText,
  Film,
  FolderOpen,
  HardDrive,
  Link2,
  Loader2,
  Mic,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Scissors,
  Search,
  ShieldCheck,
  Sparkles,
  Square,
  Trash2,
  Upload,
  Volume2,
  Wand2,
  X,
  XCircle,
} from 'lucide-react';
import {
  CI_RE_EDIT_MODES,
  CI_RE_GEMINI_VOICES,
  CI_RE_LANGUAGES,
  CI_RE_MAX_SOURCE_SEGMENT_DURATION,
  CI_RE_RESOLUTION_MAP,
  CI_RE_VOICE_STYLES,
  getCiReEditModeLabel,
  resolveCiReTargetDurationSeconds,
  type CiReAspectRatio,
  type CiReDurationPreset,
  type CiReEditMode,
  type CiReEdl,
  type CiReProject,
  type CiReProjectLog,
  type CiReRenderJob,
  type CiReSceneCandidate,
  type CiReSceneSegment,
  type CiReSystemCapabilities,
  type CiReVoiceGender,
  type CiReVoiceStyle,
} from '../../types/ciRe';
import type { CustomLogoConfig, OfflineTtsVoiceOption } from '../../types/bilibili';
import {
  analyzeCiReProjectApi,
  askCiReAiOptimizeTimelineApi,
  assignCiReSourceApi,
  browseCiReLocalFs,
  cancelCiReRenderJobApi,
  createCiReProjectApi,
  deleteCiReProjectApi,
  duplicateCiReProjectApi,
  fetchCiReAvailableSources,
  fetchCiReLogsApi,
  fetchCiReSavedChannels,
  fetchCiReStatus,
  generateCiReCreativePlanApi,
  generateCiReNarrationScriptApi,
  generateCiReSubtitlesApi,
  getCiReProjectApi,
  listCiReProjectsApi,
  listCiReRenderJobsApi,
  lookupCiReChannelOrSearch,
  removeCiReSourceApi,
  restoreCiReTimelineVersionApi,
  runCiReQcApi,
  saveCiReEdlApi,
  startCiReRenderApi,
  synthesizeCiReTtsApi,
  updateCiReNarrationSegmentsApi,
  updateCiReProjectApi,
  updateCiReSceneApi,
  updateCiReSubtitlesApi,
  uploadCiReSourceFileChunked,
  type CiReAvailableSourceItem,
  type CiReScannedChannelInfo,
  type CiReScannedChannelVideo,
} from '../../lib/ciReApi';
import { CiReSceneLibrary } from './ci-re/CiReSceneLibrary';
import { CiReTimelineEditor } from './ci-re/CiReTimelineEditor';
import { CiReAudioSubtitleTab } from './ci-re/CiReAudioSubtitleTab';
import { CiReRenderExportTab } from './ci-re/CiReRenderExportTab';
import { parseUrlsFromText } from '../../utils/formatters';
import {
  BATCH_DUB_LANGUAGES,
  DEFAULT_BATCH_LOCALIZATION,
} from '../../types/bilibili';

type WorkspaceTab = 'scenes' | 'timeline' | 'plan' | 'audio' | 'render' | 'logs';

export interface CiReIncomingRequest {
  projectId?: string | null;
  jobId?: string | null;
  contentId?: string | null;
  title?: string;
  nonce: number;
}

interface CiRePanelProps {
  sessdata?: string;
  ytCookies?: string;
  defaultCustomLogo?: CustomLogoConfig;
  incomingRequest?: CiReIncomingRequest | null;
  onClearIncoming?: () => void;
}

export const CiRePanel: React.FC<CiRePanelProps> = ({
  sessdata = '',
  ytCookies = '',
  defaultCustomLogo,
  incomingRequest = null,
  onClearIncoming,
}) => {
  const [capabilities, setCapabilities] = useState<CiReSystemCapabilities | null>(null);
  const [projects, setProjects] = useState<CiReProject[]>([]);
  const [activeId, setActiveId] = useState<string>('');
  const [activeProject, setActiveProject] = useState<CiReProject | null>(null);
  const [jobs, setJobs] = useState<CiReRenderJob[]>([]);
  const [logs, setLogs] = useState<CiReProjectLog[]>([]);
  const [tab, setTab] = useState<WorkspaceTab>('scenes');

  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string>('');
  const [uploadPct, setUploadPct] = useState<number>(0);
  const [banner, setBanner] = useState<{ type: 'ok' | 'err' | 'warn'; msg: string } | null>(null);

  // Source Picker modal state
  const [showSourceModal, setShowSourceModal] = useState(false);
  const [sourceModalTab, setSourceModalTab] = useState<'studio' | 'ci' | 'channel' | 'disk'>('studio');
  const [availSources, setAvailSources] = useState<{
    studioVideos: CiReAvailableSourceItem[];
    ciVideos: CiReAvailableSourceItem[];
    localFsAvailable: boolean;
  }>({ studioVideos: [], ciVideos: [], localFsAvailable: false });
  const [diskState, setDiskState] = useState<{
    currentDir: string;
    parentDir: string | null;
    roots: string[];
    entries: Array<{ name: string; path: string; isDirectory: boolean; sizeBytes?: number }>;
  } | null>(null);

  // Channel URL / Name lookup inside CI-RE
  const [channelQuery, setChannelQuery] = useState('');
  const [channelLoading, setChannelLoading] = useState(false);
  const [savedChannels, setSavedChannels] = useState<CiReScannedChannelInfo[]>([]);
  const [scannedChannel, setScannedChannel] = useState<CiReScannedChannelInfo | null>(null);
  const [scannedVideos, setScannedVideos] = useState<CiReScannedChannelVideo[]>([]);
  const [channelError, setChannelError] = useState('');
  const [downloadingUrl, setDownloadingUrl] = useState<string | null>(null);
  const [downloadPct, setDownloadPct] = useState<number>(0);
  const [quickLinkInput, setQuickLinkInput] = useState('');
  const [quickLinkBusy, setQuickLinkBusy] = useState(false);
  const [quickLinkError, setQuickLinkError] = useState('');
  const [quickDownloadLabel, setQuickDownloadLabel] = useState('');
  const [vieneuVoices, setVieneuVoices] = useState<OfflineTtsVoiceOption[]>([]);
  const [isPreviewingVoice, setIsPreviewingVoice] = useState(false);
  const [isPlayingVoice, setIsPlayingVoice] = useState(false);
  const voiceAudioRef = useRef<HTMLAudioElement | null>(null);
  const voiceAudioUrlRef = useRef<string | null>(null);
  const handledIncomingNonceRef = useRef<number>(0);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const sourceVideoRef = useRef<HTMLVideoElement | null>(null);
  const outputCompareVideoRef = useRef<HTMLVideoElement | null>(null);

  const flash = (type: 'ok' | 'err' | 'warn', msg: string) => {
    setBanner({ type, msg });
  };

  const loadInitial = useCallback(async () => {
    setLoading(true);
    try {
      const [statusRes, projList] = await Promise.all([
        fetchCiReStatus().catch(() => null),
        listCiReProjectsApi(),
      ]);
      if (statusRes) setCapabilities(statusRes.capabilities);
      setProjects(projList);
      if (projList.length > 0) {
        const first = projList[0];
        setActiveId(first.id);
        setActiveProject(first);
        const [j, l] = await Promise.all([
          listCiReRenderJobsApi(first.id).catch(() => []),
          fetchCiReLogsApi(first.id).catch(() => []),
        ]);
        setJobs(j);
        setLogs(l);
      }
    } catch (err: any) {
      flash('err', String(err?.message || err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadInitial();
    fetch('/api/tts/offline/voices')
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data?.voices && Array.isArray(data.voices)) {
          setVieneuVoices(data.voices);
        }
      })
      .catch(() => {});
    return () => {
      if (voiceAudioRef.current) {
        voiceAudioRef.current.pause();
        voiceAudioRef.current = null;
      }
      if (voiceAudioUrlRef.current) {
        URL.revokeObjectURL(voiceAudioUrlRef.current);
        voiceAudioUrlRef.current = null;
      }
    };
  }, [loadInitial]);

  const stopVoicePreview = () => {
    if (voiceAudioRef.current) {
      voiceAudioRef.current.pause();
      voiceAudioRef.current.currentTime = 0;
      voiceAudioRef.current = null;
    }
    if (voiceAudioUrlRef.current) {
      URL.revokeObjectURL(voiceAudioUrlRef.current);
      voiceAudioUrlRef.current = null;
    }
    setIsPlayingVoice(false);
  };

  const handlePreviewVoice = async () => {
    if (!activeProject) return;
    if (isPlayingVoice) {
      stopVoicePreview();
      return;
    }
    setIsPreviewingVoice(true);
    try {
      const cfg = activeProject.outputConfig;
      const useVieneu =
        cfg.ttsProvider === 'vieneu' ||
        (cfg.ttsProvider !== 'gemini' &&
          !capabilities?.ttsProviders.gemini.configured &&
          capabilities?.ttsProviders.vieneu.configured);
      const isGeminiVoice = CI_RE_GEMINI_VOICES.some((v) => v.id === cfg.voiceId);
      const sampleText =
        cfg.narrationLanguage === 'English'
          ? 'Hello, this is a preview of the AI narration voice selected for CI-RE Auto Edit.'
          : 'Xin chào, đây là giọng đọc AI được chọn từ hệ thống để lồng tiếng trong CI-RE Auto Edit.';

      const endpoint = useVieneu ? '/api/tts/offline/preview' : '/api/tts/gemini/preview';
      const fallbackGemini = cfg.voiceGender === 'female' ? 'Kore' : 'Charon';
      const payload = useVieneu
        ? { text: sampleText, voice: !isGeminiVoice && cfg.voiceId ? cfg.voiceId : '' }
        : {
            text: sampleText,
            voice: isGeminiVoice && cfg.voiceId ? cfg.voiceId : fallbackGemini,
            voiceStyle: `Natural ${cfg.voiceStyle} narration`,
          };
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData?.error || 'Không thể nghe thử giọng đọc.');
      }
      const blob = await res.blob();
      stopVoicePreview();
      const url = URL.createObjectURL(blob);
      voiceAudioUrlRef.current = url;
      const audio = new Audio(url);
      voiceAudioRef.current = audio;
      audio.onended = () => setIsPlayingVoice(false);
      setIsPlayingVoice(true);
      await audio.play();
    } catch (err: any) {
      flash('err', String(err?.message || 'Lỗi nghe thử giọng đọc AI.'));
    } finally {
      setIsPreviewingVoice(false);
    }
  };

  const refreshProject = useCallback(async (projectId: string) => {
    if (!projectId) return;
    const [p, j, l] = await Promise.all([
      getCiReProjectApi(projectId),
      listCiReRenderJobsApi(projectId).catch(() => []),
      fetchCiReLogsApi(projectId).catch(() => []),
    ]);
    setActiveProject(p);
    setProjects((prev) => prev.map((it) => (it.id === p.id ? p : it)));
    setJobs(j);
    setLogs(l);
  }, []);

  // Poll render progress while active job is running/queued
  useEffect(() => {
    if (!activeProject?.id) return;
    const hasActiveJob =
      Boolean(activeProject.activeRenderJobId) ||
      jobs.some((j) => j.status === 'queued' || j.status === 'running');
    if (!hasActiveJob) return;
    const t = setInterval(() => {
      void refreshProject(activeProject.id).catch(() => {});
    }, 1800);
    return () => clearInterval(t);
  }, [activeProject?.id, activeProject?.activeRenderJobId, jobs, refreshProject]);

  const selectProject = async (id: string) => {
    setActiveId(id);
    setBanner(null);
    if (!id) {
      setActiveProject(null);
      return;
    }
    try {
      await refreshProject(id);
    } catch (err: any) {
      flash('err', String(err?.message || err));
    }
  };

  const handleCreateProject = async () => {
    setBusyAction('create');
    try {
      const p = await createCiReProjectApi({ name: `CI-RE Project #${projects.length + 1}` });
      setProjects((prev) => [p, ...prev]);
      setActiveId(p.id);
      setActiveProject(p);
      setJobs([]);
      setLogs([]);
      flash('ok', `Đã tạo dự án "${p.name}".`);
    } catch (err: any) {
      flash('err', String(err?.message || err));
    } finally {
      setBusyAction('');
    }
  };

  const handleDuplicateProject = async () => {
    if (!activeProject) return;
    setBusyAction('duplicate');
    try {
      const copy = await duplicateCiReProjectApi(activeProject.id);
      setProjects((prev) => [copy, ...prev]);
      setActiveId(copy.id);
      setActiveProject(copy);
      flash('ok', `Đã nhân bản thành "${copy.name}".`);
    } catch (err: any) {
      flash('err', String(err?.message || err));
    } finally {
      setBusyAction('');
    }
  };

  const handleDeleteProject = async () => {
    if (!activeProject) return;
    if (!window.confirm(`Xóa vĩnh viễn dự án "${activeProject.name}" và các tệp tạm?`)) return;
    setBusyAction('delete');
    try {
      await deleteCiReProjectApi(activeProject.id);
      const nextList = projects.filter((p) => p.id !== activeProject.id);
      setProjects(nextList);
      if (nextList.length > 0) {
        setActiveId(nextList[0].id);
        await refreshProject(nextList[0].id);
      } else {
        setActiveId('');
        setActiveProject(null);
        setJobs([]);
        setLogs([]);
      }
      flash('ok', 'Đã xóa dự án.');
    } catch (err: any) {
      flash('err', String(err?.message || err));
    } finally {
      setBusyAction('');
    }
  };

  const patchTimerRef = useRef<number | null>(null);
  const pendingPatchRef = useRef<Parameters<typeof updateCiReProjectApi>[1]>({});
  const pendingPatchProjectIdRef = useRef<string | null>(null);

  const flushPendingPatch = async (expectedProjectId?: string) => {
    const targetId = pendingPatchProjectIdRef.current;
    const payload = pendingPatchRef.current;
    if (!targetId || Object.keys(payload).length === 0) return;
    if (patchTimerRef.current !== null) {
      window.clearTimeout(patchTimerRef.current);
      patchTimerRef.current = null;
    }
    pendingPatchRef.current = {};
    pendingPatchProjectIdRef.current = null;
    try {
      const updated = await updateCiReProjectApi(targetId, payload);
      if (!expectedProjectId || updated.id === expectedProjectId) {
        setActiveProject((prev) => (prev && prev.id === updated.id ? updated : prev));
      }
      setProjects((prev) => prev.map((it) => (it.id === updated.id ? updated : it)));
    } catch (err: any) {
      flash('err', String(err?.message || err));
    }
  };

  const patchProject = async (patch: Parameters<typeof updateCiReProjectApi>[1]) => {
    if (!activeProject) return;
    try {
      const updated = await updateCiReProjectApi(activeProject.id, patch);
      setActiveProject(updated);
      setProjects((prev) => prev.map((it) => (it.id === updated.id ? updated : it)));
    } catch (err: any) {
      flash('err', String(err?.message || err));
    }
  };

  // Optimistically updates local state immediately and debounces PATCH calls during rapid slider drags
  const debouncedPatchProject = (patch: Parameters<typeof updateCiReProjectApi>[1]) => {
    if (!activeProject) return;
    const targetId = activeProject.id;
    if (pendingPatchProjectIdRef.current && pendingPatchProjectIdRef.current !== targetId) {
      void flushPendingPatch();
    }
    setActiveProject((prev) => (prev && prev.id === targetId ? { ...prev, ...patch } : prev));
    pendingPatchProjectIdRef.current = targetId;
    pendingPatchRef.current = { ...pendingPatchRef.current, ...patch };
    if (patchTimerRef.current !== null) {
      window.clearTimeout(patchTimerRef.current);
    }
    patchTimerRef.current = window.setTimeout(() => {
      void flushPendingPatch(targetId);
    }, 220);
  };

  const ensureProjectExists = async (): Promise<CiReProject> => {
    if (activeProject) return activeProject;
    const p = await createCiReProjectApi({ name: `CI-RE Project #${projects.length + 1}` });
    setProjects((prev) => [p, ...prev]);
    setActiveId(p.id);
    setActiveProject(p);
    return p;
  };

  const handleUploadFile = async (file: File) => {
    setBusyAction('upload');
    setUploadPct(0);
    setBanner(null);
    try {
      const proj = await ensureProjectExists();
      const updated = await uploadCiReSourceFileChunked(proj.id, file, (pct) => setUploadPct(pct));
      setActiveProject(updated);
      setProjects((prev) => prev.map((it) => (it.id === updated.id ? updated : it)));
      flash('ok', `Đã nạp video nguồn "${updated.sourceVideo?.fileName}" (${updated.sourceVideo?.metadata?.durationSec.toFixed(1)}s).`);
    } catch (err: any) {
      flash('err', String(err?.message || err));
    } finally {
      setBusyAction('');
      setUploadPct(0);
    }
  };

  const openSourceModal = async (initialTab: 'studio' | 'ci' | 'channel' | 'disk' = 'studio') => {
    setSourceModalTab(initialTab);
    setShowSourceModal(true);
    setChannelError('');
    try {
      const [data, savedChs] = await Promise.all([
        fetchCiReAvailableSources(),
        fetchCiReSavedChannels().catch(() => [] as CiReScannedChannelInfo[]),
      ]);
      setAvailSources(data);
      setSavedChannels(savedChs);
      if (data.localFsAvailable) {
        const d = await browseCiReLocalFs().catch(() => null);
        if (d) setDiskState(d);
      }
    } catch (err: any) {
      flash('err', String(err?.message || err));
    }
  };

  const handleLookupChannel = async () => {
    const q = channelQuery.trim();
    if (!q) {
      setChannelError('Vui lòng nhập link kênh (https://...) hoặc tên kênh / từ khóa.');
      return;
    }
    setChannelLoading(true);
    setChannelError('');
    try {
      const res = await lookupCiReChannelOrSearch(q, {
        maxVideos: 50,
        sessdata,
        ytCookies,
      });
      setScannedChannel(res.channel);
      setScannedVideos(res.videos);
      if (res.savedChannels.length > 0) {
        setSavedChannels(res.savedChannels);
      }
      if (res.videos.length === 0 && res.savedChannels.length === 0) {
        setChannelError('Không tìm thấy video nào khớp liên kết hoặc tên kênh này.');
      }
    } catch (err: any) {
      setChannelError(String(err?.message || 'Lỗi quét danh sách video từ kênh.'));
    } finally {
      setChannelLoading(false);
    }
  };

  const isLikelyChannelUrl = (rawUrl: string): boolean => {
    const u = rawUrl.trim();
    if (/space\.bilibili\.com\/\d+/i.test(u) && !/\/lists\/|\/video\//i.test(u)) return true;
    if (/youtube\.com\/(@[^/?#]+|channel\/|c\/|user\/)/i.test(u) && !/[?&]v=|\/shorts\//i.test(u)) return true;
    if (/tiktok\.com\/@[^/?#]+\/?(\?.*)?$/i.test(u)) return true;
    if (/douyin\.com\/user\//i.test(u)) return true;
    return false;
  };

  const mapInspectedToScannedVideo = (it: any): CiReScannedChannelVideo => ({
    id: String(it.bvid || it.id || it.sourceUrl || ''),
    title: String(it.partTitle ? `${it.title} - ${it.partTitle}` : it.title || 'Video'),
    url: String(it.sourceUrl || it.url || ''),
    thumbnailUrl: String(it.pic || it.thumbnailUrl || ''),
    durationSec: Number(it.duration || it.durationSec || 0),
    views: Number(it.views || 0),
    publishedAt: '',
    platform: String(it.platform || 'other'),
    author: String(it.author || ''),
  });

  const handleDownloadAndAttachVideo = async (
    video: CiReScannedChannelVideo,
    preInspected?: any
  ): Promise<boolean> => {
    if (downloadingUrl) return false;
    setDownloadingUrl(video.url);
    setDownloadPct(5);
    setQuickDownloadLabel('Đang phân tích liên kết video...');
    setChannelError('');
    setQuickLinkError('');
    try {
      const proj = await ensureProjectExists();
      // 1) Inspect via existing /api/bilibili/inspect (unless already inspected)
      let inspected = preInspected;
      if (!inspected) {
        const inspectRes = await fetch('/api/bilibili/inspect', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            urls: [video.url],
            expandPages: false,
            sessdata,
            ytCookies,
          }),
        });
        const inspectData = await inspectRes.json().catch(() => ({}));
        inspected = Array.isArray(inspectData?.items) ? inspectData.items[0] : null;
        if (!inspectRes.ok || !inspected) {
          throw new Error(
            inspectData?.error || inspectData?.errors?.[0]?.message || 'Không phân tích được liên kết video.'
          );
        }
      }

      // 2) Start download via existing /api/bilibili/download
      setDownloadPct(15);
      setQuickDownloadLabel(`Đang tải "${inspected.title || video.title}"...`);
      const dlRes = await fetch('/api/bilibili/download', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          platform: inspected.platform || 'bilibili',
          sourceUrl: inspected.sourceUrl || video.url,
          bvid: inspected.bvid,
          cid: inspected.cid,
          title: inspected.title || video.title,
          partTitle: inspected.partTitle || '',
          qn: 0,
          format: 'mp4',
          // Always download untouched raw video into CI-RE; watermark removal/logo/transform happen in CI-RE final pass
          watermark: 'none',
          rawOnly: true,
          sessdata,
          ytCookies,
        }),
      });
      const dlData = await dlRes.json().catch(() => ({}));
      const jobId = String(dlData?.jobId || '');
      if (!dlRes.ok || !jobId) {
        throw new Error(dlData?.error || 'Không khởi tạo được tác vụ tải video.');
      }

      // 3) Poll existing download job until finished
      let finished = false;
      for (let i = 0; i < 180; i++) {
        await new Promise((r) => setTimeout(r, 1500));
        const stRes = await fetch(`/api/bilibili/jobs/${jobId}`);
        if (!stRes.ok) continue;
        const st = await stRes.json().catch(() => ({}));
        setDownloadPct(Math.max(15, Math.min(96, Math.round(Number(st?.progress || 0)))));
        if (st?.stepLabel) {
          setQuickDownloadLabel(String(st.stepLabel));
        }
        if (st?.status === 'completed') {
          finished = true;
          break;
        }
        if (st?.status === 'error' || st?.status === 'cancelled') {
          throw new Error(st?.error || 'Tải video thất bại.');
        }
      }
      if (!finished) {
        throw new Error('Quá thời gian chờ tải video. Bạn có thể kiểm tra trong tab Tải hàng loạt.');
      }

      // 4) Attach completed download job into active CI-RE project
      setQuickDownloadLabel('Đang gắn video vào dự án CI-RE...');
      const updated = await assignCiReSourceApi(proj.id, {
        origin: 'download_job',
        refId: jobId,
      });
      setActiveProject(updated);
      setProjects((prev) => {
        const exists = prev.some((it) => it.id === updated.id);
        return exists ? prev.map((it) => (it.id === updated.id ? updated : it)) : [updated, ...prev];
      });
      setShowSourceModal(false);
      flash('ok', `Đã tải & nạp video "${updated.sourceVideo?.fileName}" vào CI-RE Auto Edit.`);
      return true;
    } catch (err: any) {
      const msg = String(err?.message || 'Lỗi tải video về CI-RE.');
      setChannelError(msg);
      setQuickLinkError(msg);
      return false;
    } finally {
      setDownloadingUrl(null);
      setDownloadPct(0);
      setQuickDownloadLabel('');
    }
  };

  const handleQuickLinkSubmit = async () => {
    const raw = quickLinkInput.trim();
    if (!raw || quickLinkBusy || downloadingUrl) {
      if (!raw) setQuickLinkError('Vui lòng dán link video, playlist, link kênh hoặc nhập tên kênh.');
      return;
    }
    setQuickLinkBusy(true);
    setQuickLinkError('');
    setChannelError('');
    try {
      const urls = parseUrlsFromText(raw);

      // Plain text (channel name / keyword) -> open Channel lookup tab with results
      if (urls.length === 0) {
        setChannelQuery(raw);
        setShowSourceModal(true);
        setSourceModalTab('channel');
        setChannelLoading(true);
        try {
          const [res, savedChs] = await Promise.all([
            lookupCiReChannelOrSearch(raw, { maxVideos: 50, sessdata, ytCookies }),
            fetchCiReSavedChannels().catch(() => [] as CiReScannedChannelInfo[]),
          ]);
          setScannedChannel(res.channel);
          setScannedVideos(res.videos);
          setSavedChannels(res.savedChannels.length > 0 ? res.savedChannels : savedChs);
          if (res.videos.length === 0 && res.savedChannels.length === 0) {
            setChannelError('Không tìm thấy video nào khớp tên kênh hoặc từ khóa này.');
          } else {
            setQuickLinkInput('');
          }
        } finally {
          setChannelLoading(false);
        }
        return;
      }

      // Single channel URL -> scan via CI-03 channel lookup (reuse existing scraper)
      if (urls.length === 1 && isLikelyChannelUrl(urls[0])) {
        setChannelQuery(urls[0]);
        setShowSourceModal(true);
        setSourceModalTab('channel');
        setChannelLoading(true);
        try {
          const res = await lookupCiReChannelOrSearch(urls[0], { maxVideos: 50, sessdata, ytCookies });
          setScannedChannel(res.channel);
          setScannedVideos(res.videos);
          if (res.videos.length === 0) {
            setChannelError('Không lấy được danh sách video từ kênh này. Kiểm tra lại liên kết hoặc Cookie.');
          } else {
            setQuickLinkInput('');
          }
        } finally {
          setChannelLoading(false);
        }
        return;
      }

      // Video / Playlist / Season / Multi-URL -> inspect via /api/bilibili/inspect
      const inspectRes = await fetch('/api/bilibili/inspect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          urls,
          expandPages: false,
          sessdata,
          ytCookies,
        }),
      });
      const inspectData = await inspectRes.json().catch(() => ({}));
      const items: any[] = Array.isArray(inspectData?.items) ? inspectData.items : [];

      if (inspectRes.ok && items.length === 1) {
        const video = mapInspectedToScannedVideo(items[0]);
        setQuickLinkBusy(false);
        const ok = await handleDownloadAndAttachVideo(video, items[0]);
        if (ok) setQuickLinkInput('');
        return;
      }

      if (inspectRes.ok && items.length > 1) {
        setChannelQuery(urls[0]);
        setScannedChannel(null);
        setScannedVideos(items.map(mapInspectedToScannedVideo));
        setShowSourceModal(true);
        setSourceModalTab('channel');
        setQuickLinkInput('');
        return;
      }

      // Fallback: if single URL couldn't be inspected as video, try channel lookup
      if (urls.length === 1) {
        const res = await lookupCiReChannelOrSearch(urls[0], { maxVideos: 50, sessdata, ytCookies }).catch(() => null);
        if (res && res.videos.length > 0) {
          setChannelQuery(urls[0]);
          setScannedChannel(res.channel);
          setScannedVideos(res.videos);
          setShowSourceModal(true);
          setSourceModalTab('channel');
          setQuickLinkInput('');
          return;
        }
      }

      const firstErr =
        inspectData?.error ||
        inspectData?.errors?.[0]?.message ||
        'Không thể phân tích liên kết. Kiểm tra lại URL hoặc Cookie nền tảng trong Cấu hình chung.';
      setQuickLinkError(String(firstErr));
    } catch (err: any) {
      setQuickLinkError(String(err?.message || 'Lỗi khi phân tích liên kết video / kênh.'));
    } finally {
      setQuickLinkBusy(false);
    }
  };

  // Handle incoming video/project handoff from Tải Hàng Loạt or Trung tâm chỉ huy sáng tạo AI
  useEffect(() => {
    if (!incomingRequest || loading) return;
    if (handledIncomingNonceRef.current === incomingRequest.nonce) return;
    handledIncomingNonceRef.current = incomingRequest.nonce;

    const run = async () => {
      try {
        if (incomingRequest.projectId) {
          await refreshProject(incomingRequest.projectId);
          setActiveId(incomingRequest.projectId);
          flash('ok', 'Đã mở dự án CI-RE Auto Edit được liên kết.');
        } else if (incomingRequest.jobId || incomingRequest.contentId) {
          const cleanName = String(incomingRequest.title || 'CI-RE Auto Edit').slice(0, 60);
          const created = await createCiReProjectApi({ name: `CI-RE · ${cleanName}` });
          const attached = await assignCiReSourceApi(
            created.id,
            incomingRequest.jobId
              ? { origin: 'download_job', refId: incomingRequest.jobId }
              : { origin: 'ci_content', refId: incomingRequest.contentId! }
          );
          setProjects((prev) => [attached, ...prev.filter((it) => it.id !== attached.id)]);
          setActiveId(attached.id);
          setActiveProject(attached);
          setTab('scenes');
          flash('ok', `Đã nạp "${attached.sourceVideo?.fileName}" vào dự án CI-RE Auto Edit mới.`);
        }
      } catch (err: any) {
        flash('err', `Không nạp được video vào CI-RE: ${String(err?.message || err)}`);
      } finally {
        onClearIncoming?.();
      }
    };
    void run();
  }, [incomingRequest, loading, refreshProject, onClearIncoming]);

  const handleAssignSource = async (payload: {
    origin: 'studio' | 'ci_content' | 'download_job' | 'local_disk';
    refId?: string;
    localDiskPath?: string;
  }) => {
    setBusyAction('assign');
    try {
      const proj = await ensureProjectExists();
      const updated = await assignCiReSourceApi(proj.id, payload);
      setActiveProject(updated);
      setProjects((prev) => prev.map((it) => (it.id === updated.id ? updated : it)));
      setShowSourceModal(false);
      flash('ok', `Đã gắn video nguồn "${updated.sourceVideo?.fileName}".`);
    } catch (err: any) {
      flash('err', String(err?.message || err));
    } finally {
      setBusyAction('');
    }
  };

  const handleAnalyze = async () => {
    if (!activeProject) return;
    setBusyAction('analyze');
    setBanner(null);
    try {
      const updated = await analyzeCiReProjectApi(activeProject.id);
      setActiveProject(updated);
      setProjects((prev) => prev.map((it) => (it.id === updated.id ? updated : it)));
      setTab('scenes');
      const warnCount = updated.analysisResult?.warnings?.length || 0;
      flash(
        warnCount > 0 ? 'warn' : 'ok',
        `Phân tích xong ${updated.scenes.length} phân cảnh (${updated.analysisResult?.aiProviderUsed}).${
          warnCount > 0 ? ` Có ${warnCount} lưu ý.` : ''
        }`
      );
      void refreshProject(updated.id);
    } catch (err: any) {
      flash('err', String(err?.message || err));
    } finally {
      setBusyAction('');
    }
  };

  const handleGeneratePlan = async () => {
    if (!activeProject) return;
    setBusyAction('plan');
    setBanner(null);
    try {
      const targetSec = resolveCiReTargetDurationSeconds(activeProject.outputConfig);
      const updated = await generateCiReCreativePlanApi(activeProject.id, {
        editMode: activeProject.editingPolicy.editMode,
        customPrompt: activeProject.editingPolicy.customPrompt,
        targetDurationSeconds: targetSec,
      });
      setActiveProject(updated);
      setProjects((prev) => prev.map((it) => (it.id === updated.id ? updated : it)));
      setTab('timeline');
      flash(
        'ok',
        `Đã lập bản dựng EDL v${updated.edl?.version}: ${updated.edl?.segments.length} đoạn (${updated.edl?.actualDurationSeconds.toFixed(1)}s, mọi đoạn ≤ 8.0s).`
      );
      void refreshProject(updated.id);
    } catch (err: any) {
      flash('err', String(err?.message || err));
    } finally {
      setBusyAction('');
    }
  };

  const handleAddCandidateToTimeline = async (sc: CiReSceneSegment, cand: CiReSceneCandidate) => {
    if (!activeProject) return;
    const baseEdl: CiReEdl = activeProject.edl || {
      version: 0,
      projectId: activeProject.id,
      sourceVideoId: activeProject.sourceVideo?.id || '',
      targetDurationSeconds: resolveCiReTargetDurationSeconds(activeProject.outputConfig),
      actualDurationSeconds: 0,
      aspectRatio: activeProject.outputConfig.aspectRatio,
      maxSourceSegmentDurationSeconds: CI_RE_MAX_SOURCE_SEGMENT_DURATION,
      segments: [],
      validationStatus: 'valid',
      validationErrors: [],
      updatedAt: new Date().toISOString(),
      updatedBy: 'user',
    };
    const nextSeg = {
      segmentId: `seg_${Date.now().toString(36).slice(-5)}`,
      sceneId: sc.sceneId,
      candidateId: cand.candidateId,
      label: cand.label,
      thumbnailUrl: sc.thumbnailUrl,
      sourceStartSeconds: cand.sourceStartSeconds,
      sourceEndSeconds: cand.sourceEndSeconds,
      timelineStartSeconds: baseEdl.actualDurationSeconds,
      timelineEndSeconds: baseEdl.actualDurationSeconds + cand.durationSeconds,
      durationSeconds: cand.durationSeconds,
      order: baseEdl.segments.length + 1,
      selected: true,
      reason: 'Người dùng thêm từ Thư viện cảnh',
      cropMode: activeProject.outputConfig.cropMode,
      audioMode: activeProject.audioMixConfig.sourceAudioMode,
      transitionIn: 'cut' as const,
      transitionOut: 'cut' as const,
      transitionDurationSeconds: 0,
      narrationHint: sc.description,
    };
    try {
      const saved = await saveCiReEdlApi(
        activeProject.id,
        { ...baseEdl, segments: [...baseEdl.segments, nextSeg] },
        `Thêm ${cand.label}`
      );
      setActiveProject(saved.project);
      flash('ok', `Đã thêm ${cand.label} (${cand.durationSeconds.toFixed(1)}s) vào cuối timeline.`);
    } catch (err: any) {
      flash('err', String(err?.message || err));
    }
  };

  const handleStartRender = async () => {
    if (!activeProject) return;
    setBusyAction('render');
    setBanner(null);
    try {
      await flushPendingPatch(activeProject.id);
      const job = await startCiReRenderApi(activeProject.id);
      setJobs((prev) => [job, ...prev]);
      await refreshProject(activeProject.id);
      flash('ok', 'Đã đưa tác vụ render vào hàng đợi FFmpeg.');
    } catch (err: any) {
      flash('err', String(err?.message || err));
    } finally {
      setBusyAction('');
    }
  };

  const seekSourceVideo = (sec: number) => {
    if (sourceVideoRef.current) {
      sourceVideoRef.current.currentTime = Math.max(0, sec);
      sourceVideoRef.current.play().catch(() => {});
    }
  };

  const handleComparePlayBoth = () => {
    sourceVideoRef.current?.play().catch(() => {});
    outputCompareVideoRef.current?.play().catch(() => {});
  };

  const handleComparePauseBoth = () => {
    sourceVideoRef.current?.pause();
    outputCompareVideoRef.current?.pause();
  };

  const activeJob =
    jobs.find((j) => j.jobId === activeProject?.activeRenderJobId) || jobs[0] || null;
  const hasSideBySideCompare = Boolean(activeProject?.sourceVideo && activeProject?.outputFile);
  const aspectBoxClass =
    activeProject?.outputConfig.aspectRatio === '9:16'
      ? 'w-14 h-24'
      : activeProject?.outputConfig.aspectRatio === '1:1'
        ? 'w-20 h-20'
        : 'w-24 h-14';

  if (loading) {
    return (
      <div className="p-8 flex items-center justify-center gap-2 text-sm text-slate-500">
        <Loader2 className="w-4 h-4 animate-spin text-orange-500" />
        Đang khởi tạo CI-RE · AI Auto Re-Editor...
      </div>
    );
  }

  return (
    <div className="space-y-4 pb-8">
      {/* Header Bar */}
      <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/80 p-4 shadow-sm">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <div className="w-8 h-8 rounded-lg bg-orange-500/15 border border-orange-500/30 flex items-center justify-center">
                <Scissors className="w-4 h-4 text-orange-500" />
              </div>
              <h2 className="text-lg font-bold tracking-tight text-slate-900 dark:text-white">
                CI-RE · AI Auto Re-Editor
              </h2>
              <span className="px-2 py-0.5 rounded-md bg-orange-500/15 border border-orange-500/40 text-orange-600 dark:text-orange-300 text-[11px] font-semibold flex items-center gap-1">
                <ShieldCheck className="w-3.5 h-3.5" />
                Giới hạn đoạn trích nguồn: tối đa 8 giây/segment
              </span>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              AI phân tích video nguồn, tự chọn cảnh, tái cấu trúc nội dung và dựng thành video hoàn chỉnh bằng FFmpeg.
            </p>
          </div>

          {/* Project selector & CRUD */}
          <div className="flex flex-wrap items-center gap-1.5">
            <select
              value={activeId}
              onChange={(e) => void selectProject(e.target.value)}
              className="text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-slate-800 dark:text-slate-100 min-w-[200px]"
            >
              {projects.length === 0 ? (
                <option value="">Chưa có dự án</option>
              ) : (
                projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.outputConfig.aspectRatio})
                  </option>
                ))
              )}
            </select>
            <button
              type="button"
              onClick={handleCreateProject}
              disabled={busyAction === 'create'}
              className="px-2.5 py-1.5 rounded-lg bg-orange-500 hover:bg-orange-600 text-white text-xs font-semibold flex items-center gap-1"
            >
              <Plus className="w-3.5 h-3.5" /> Tạo mới
            </button>
            {activeProject && (
              <>
                <button
                  type="button"
                  onClick={handleDuplicateProject}
                  className="p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:border-orange-400"
                  title="Nhân bản dự án"
                >
                  <Copy className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={handleDeleteProject}
                  className="p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-rose-500 hover:border-rose-400"
                  title="Xóa dự án"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </>
            )}
          </div>
        </div>

        {/* Real System Capabilities */}
        {capabilities && (
          <div className="flex flex-wrap items-center gap-2 mt-3 pt-2.5 border-t border-slate-100 dark:border-slate-800 text-[11px]">
            <span
              className={`px-2 py-0.5 rounded-md border ${
                capabilities.ffmpegAvailable
                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                  : 'border-rose-500/30 bg-rose-500/10 text-rose-600'
              }`}
            >
              FFmpeg: {capabilities.ffmpegAvailable ? (capabilities.hwEncoder || 'CPU Ready') : 'Thiếu'}
            </span>
            <span
              className={`px-2 py-0.5 rounded-md border ${
                capabilities.aiProviders.muse2api.configured
                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                  : 'border-slate-300 dark:border-slate-700 text-slate-500'
              }`}
            >
              Muse: {capabilities.aiProviders.muse2api.configured ? 'Sẵn sàng' : 'Chưa kết nối'}
            </span>
            <span
              className={`px-2 py-0.5 rounded-md border ${
                capabilities.aiProviders.gemini.configured
                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                  : 'border-slate-300 dark:border-slate-700 text-slate-500'
              }`}
            >
              Gemini: {capabilities.aiProviders.gemini.configured ? `${capabilities.aiProviders.gemini.keysCount} key` : 'Chưa cấu hình'}
            </span>
            <span
              className={`px-2 py-0.5 rounded-md border ${
                capabilities.aiProviders.ollama.configured
                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                  : 'border-slate-300 dark:border-slate-700 text-slate-500'
              }`}
            >
              Ollama: {capabilities.aiProviders.ollama.configured ? capabilities.aiProviders.ollama.model : 'Offline'}
            </span>
          </div>
        )}
      </div>

      {/* Feedback Banner */}
      {banner && (
        <div
          className={`rounded-xl border px-3.5 py-2.5 text-xs flex items-center justify-between gap-2 ${
            banner.type === 'ok'
              ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
              : banner.type === 'warn'
                ? 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                : 'border-rose-500/40 bg-rose-500/10 text-rose-700 dark:text-rose-300'
          }`}
        >
          <div className="flex items-center gap-2">
            {banner.type === 'ok' ? <CheckCircle2 className="w-4 h-4 shrink-0" /> : <AlertTriangle className="w-4 h-4 shrink-0" />}
            <span>{banner.msg}</span>
          </div>
          <button type="button" onClick={() => setBanner(null)} className="opacity-70 hover:opacity-100">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Hidden File Input for Chunked Upload */}
      <input
        ref={fileInputRef}
        type="file"
        accept="video/mp4,video/quicktime,video/x-matroska,video/webm,video/x-msvideo,.mp4,.mov,.mkv,.webm,.m4v,.avi"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void handleUploadFile(f);
          e.target.value = '';
        }}
      />

      {/* Empty Welcome State */}
      {!activeProject ? (
        <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-6 sm:p-8 space-y-5 shadow-sm">
          <div className="text-center space-y-2 max-w-xl mx-auto">
            <div className="w-11 h-11 mx-auto rounded-xl bg-orange-500/15 border border-orange-500/30 flex items-center justify-center">
              <Scissors className="w-5 h-5 text-orange-500" />
            </div>
            <h3 className="text-base sm:text-lg font-bold text-slate-900 dark:text-slate-100">
              Bắt đầu dự án biên tập tự động đầu tiên
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Dán link video, playlist, link kênh (YouTube, Bilibili, TikTok, Facebook, Douyin...) hoặc tên kênh như bên Tải hàng loạt để tự động nạp nguồn vào CI-RE.
            </p>
          </div>

          {/* Quick Video / Channel URL Input (mirrors Batch Download) */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleQuickLinkSubmit();
            }}
            className="max-w-3xl mx-auto space-y-2.5"
          >
            <textarea
              rows={3}
              value={quickLinkInput}
              onChange={(e) => {
                setQuickLinkInput(e.target.value);
                if (quickLinkError) setQuickLinkError('');
              }}
              placeholder={`https://www.youtube.com/watch?v=...\nhttps://www.bilibili.com/video/BV1xx411c7mD\nhttps://www.youtube.com/@tenkenh  hoặc  nhập tên kênh để tìm danh sách video...`}
              className="w-full rounded-xl bg-slate-50 dark:bg-slate-950/90 border border-slate-300 dark:border-slate-700 focus:border-orange-500 focus:outline-none p-3 text-xs sm:text-sm font-mono text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 transition-colors resize-y"
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
                <Link2 className="w-3.5 h-3.5 text-orange-500 shrink-0" />
                {(() => {
                  const urls = parseUrlsFromText(quickLinkInput);
                  if (urls.length === 1 && isLikelyChannelUrl(urls[0])) {
                    return 'Nhận diện link kênh — bấm để quét danh sách video';
                  }
                  if (urls.length > 0) {
                    return `${urls.length} liên kết hợp lệ — ${urls.length === 1 ? 'sẽ tải & nạp thẳng vào CI-RE' : 'sẽ tách danh sách để chọn'}`;
                  }
                  return quickLinkInput.trim()
                    ? 'Sẽ tìm kênh & video theo tên / từ khóa'
                    : 'Hỗ trợ link video đơn, playlist, link kênh hoặc tên kênh';
                })()}
              </span>
              <div className="flex items-center gap-2">
                {quickLinkInput && (
                  <button
                    type="button"
                    onClick={() => {
                      setQuickLinkInput('');
                      setQuickLinkError('');
                    }}
                    className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-500 hover:text-rose-500 text-xs font-medium cursor-pointer"
                  >
                    Xóa
                  </button>
                )}
                <button
                  type="submit"
                  disabled={!quickLinkInput.trim() || quickLinkBusy || Boolean(downloadingUrl)}
                  className="px-4 py-2 rounded-lg bg-orange-500 hover:bg-orange-600 disabled:opacity-45 text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer transition"
                >
                  {quickLinkBusy || Boolean(downloadingUrl) ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Scissors className="w-3.5 h-3.5" />
                  )}
                  <span>
                    {downloadingUrl
                      ? `Đang tải ${downloadPct}%...`
                      : quickLinkBusy
                        ? 'Đang phân tích...'
                        : 'Phân tích & Nạp CI-RE'}
                  </span>
                </button>
              </div>
            </div>

            {downloadingUrl && (
              <div className="space-y-1 text-xs pt-1">
                <div className="flex justify-between text-[11px]">
                  <span className="text-slate-500 dark:text-slate-400 truncate">
                    {quickDownloadLabel || 'Đang tải video nguồn...'}
                  </span>
                  <span className="font-mono text-orange-500 font-semibold shrink-0">{downloadPct}%</span>
                </div>
                <div className="w-full h-1.5 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                  <div className="h-full bg-orange-500 transition-all" style={{ width: `${downloadPct}%` }} />
                </div>
              </div>
            )}

            {quickLinkError && (
              <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 text-rose-600 dark:text-rose-300 px-3 py-2 text-xs flex items-start gap-2">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <span>{quickLinkError}</span>
              </div>
            )}
          </form>

          <div className="flex flex-wrap items-center justify-center gap-2 pt-3 border-t border-slate-100 dark:border-slate-800">
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="px-3.5 py-2 rounded-lg border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 text-xs font-semibold flex items-center gap-1.5 hover:border-orange-400 cursor-pointer"
            >
              <Upload className="w-3.5 h-3.5" /> Tải tệp từ máy tính
            </button>
            <button
              type="button"
              onClick={() => void openSourceModal('studio')}
              className="px-3.5 py-2 rounded-lg border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 text-xs font-semibold flex items-center gap-1.5 hover:border-orange-400 cursor-pointer"
            >
              <FolderOpen className="w-3.5 h-3.5" /> Chọn từ thư viện / CI-07
            </button>
            <button
              type="button"
              onClick={handleCreateProject}
              className="px-3.5 py-2 rounded-lg border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 text-xs font-semibold flex items-center gap-1.5 hover:border-orange-400 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" /> Tạo dự án trống
            </button>
          </div>
        </div>
      ) : (
        <>
          {/* Zones 1 & 2: Source Video (+ Side-by-side Output Compare) + Output Configuration */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
            {/* Zone 1: Source & Preview (expands to 12 cols when output exists for side-by-side compare) */}
            <div
              className={`${
                hasSideBySideCompare ? 'lg:col-span-12' : 'lg:col-span-5'
              } rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-4 space-y-3`}
            >
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    {hasSideBySideCompare ? '1. Video nguồn & Đối chiếu đầu ra' : '1. Video nguồn'}
                  </span>
                  {hasSideBySideCompare && (
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={handleComparePlayBoth}
                        className="px-2 py-0.5 rounded-md border border-emerald-500/40 bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 text-[10px] font-semibold flex items-center gap-1"
                      >
                        <Play className="w-2.5 h-2.5" /> Phát cùng lúc
                      </button>
                      <button
                        type="button"
                        onClick={handleComparePauseBoth}
                        className="px-2 py-0.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 hover:border-orange-400 text-slate-700 dark:text-slate-200 text-[10px] font-semibold flex items-center gap-1"
                      >
                        <Pause className="w-2.5 h-2.5" /> Dừng cả hai
                      </button>
                    </div>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => void openSourceModal('channel')}
                    disabled={Boolean(busyAction)}
                    className="px-2.5 py-1 rounded-md bg-orange-500/15 hover:bg-orange-500/25 border border-orange-500/40 text-orange-600 dark:text-orange-300 text-[11px] font-semibold flex items-center gap-1"
                  >
                    <Search className="w-3 h-3" /> Quét kênh
                  </button>
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    disabled={Boolean(busyAction)}
                    className="px-2.5 py-1 rounded-md bg-orange-500 hover:bg-orange-600 text-white text-[11px] font-medium flex items-center gap-1"
                  >
                    <Upload className="w-3 h-3" /> Tải tệp
                  </button>
                  <button
                    type="button"
                    onClick={() => void openSourceModal('studio')}
                    disabled={Boolean(busyAction)}
                    className="px-2.5 py-1 rounded-md border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 text-[11px] font-medium flex items-center gap-1 hover:border-orange-400"
                  >
                    <FolderOpen className="w-3 h-3" /> Thư viện
                  </button>
                </div>
              </div>

              {busyAction === 'upload' && (
                <div className="space-y-1 text-xs">
                  <div className="flex justify-between">
                    <span className="text-slate-500">Đang tải lên (chunk 4MB)...</span>
                    <span className="font-mono text-orange-500 font-semibold">{uploadPct}%</span>
                  </div>
                  <div className="w-full h-1.5 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                    <div className="h-full bg-orange-500 transition-all" style={{ width: `${uploadPct}%` }} />
                  </div>
                </div>
              )}

              {!activeProject.sourceVideo ? (
                <div className="space-y-2.5">
                  {/* Inline Video / Channel URL input */}
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      void handleQuickLinkSubmit();
                    }}
                    className="rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950/70 p-2.5 space-y-2"
                  >
                    <div className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-700 dark:text-slate-200">
                      <Link2 className="w-3.5 h-3.5 text-orange-500" />
                      <span>Dán link video, link kênh hoặc tên kênh</span>
                    </div>
                    <textarea
                      rows={2}
                      value={quickLinkInput}
                      onChange={(e) => {
                        setQuickLinkInput(e.target.value);
                        if (quickLinkError) setQuickLinkError('');
                      }}
                      placeholder="https://www.youtube.com/watch?v=... | link kênh | tên kênh..."
                      className="w-full rounded-lg bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 focus:border-orange-500 focus:outline-none px-2.5 py-1.5 text-[11px] font-mono text-slate-800 dark:text-slate-100 placeholder:text-slate-400 resize-none"
                    />
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[10px] text-slate-500 truncate">
                        {(() => {
                          const urls = parseUrlsFromText(quickLinkInput);
                          if (urls.length === 1 && isLikelyChannelUrl(urls[0])) return 'Link kênh · sẽ quét video';
                          if (urls.length > 0) return `${urls.length} link hợp lệ`;
                          return 'YouTube, Bilibili, TikTok, FB...';
                        })()}
                      </span>
                      <button
                        type="submit"
                        disabled={!quickLinkInput.trim() || quickLinkBusy || Boolean(downloadingUrl)}
                        className="px-2.5 py-1 rounded-md bg-orange-500 hover:bg-orange-600 disabled:opacity-45 text-white text-[11px] font-semibold inline-flex items-center gap-1 shrink-0 cursor-pointer"
                      >
                        {quickLinkBusy || Boolean(downloadingUrl) ? (
                          <Loader2 className="w-3 h-3 animate-spin" />
                        ) : (
                          <Scissors className="w-3 h-3" />
                        )}
                        <span>
                          {downloadingUrl
                            ? `${downloadPct}%`
                            : quickLinkBusy
                              ? 'Đang quét...'
                              : 'Lấy video'}
                        </span>
                      </button>
                    </div>
                    {downloadingUrl && (
                      <div className="space-y-1">
                        <div className="flex justify-between text-[10px]">
                          <span className="text-slate-500 truncate">{quickDownloadLabel || 'Đang tải...'}</span>
                          <span className="font-mono text-orange-500 font-semibold">{downloadPct}%</span>
                        </div>
                        <div className="w-full h-1 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                          <div className="h-full bg-orange-500 transition-all" style={{ width: `${downloadPct}%` }} />
                        </div>
                      </div>
                    )}
                    {quickLinkError && (
                      <p className="text-[10px] text-rose-600 dark:text-rose-300 leading-snug">
                        {quickLinkError}
                      </p>
                    )}
                  </form>

                  <div
                    onClick={() => fileInputRef.current?.click()}
                    className="py-5 px-3 rounded-xl border-2 border-dashed border-slate-300 dark:border-slate-700 hover:border-orange-500 cursor-pointer flex flex-col items-center justify-center gap-1.5 text-slate-500 transition-colors"
                  >
                    <Upload className="w-5 h-5 text-orange-500" />
                    <span className="text-xs font-medium text-center">Hoặc chọn video từ máy tính (MP4/MOV/MKV/WebM)</span>
                    <span className="text-[11px] opacity-75 text-center">Hoặc bấm &quot;Thư viện&quot; để dùng video Studio / CI-07</span>
                  </div>
                </div>
              ) : (
                <div className={hasSideBySideCompare ? 'grid grid-cols-1 md:grid-cols-2 gap-3' : 'space-y-2'}>
                  {/* Source video */}
                  <div className="space-y-2 min-w-0">
                    {hasSideBySideCompare && (
                      <div className="flex items-center justify-between text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                        <span>Video gốc (nguồn)</span>
                        {activeProject.sourceVideo.metadata && (
                          <span className="font-mono font-normal text-[10px] text-slate-500 dark:text-slate-400">
                            {activeProject.sourceVideo.metadata.durationSec.toFixed(1)}s
                          </span>
                        )}
                      </div>
                    )}
                    <div className="rounded-xl bg-black overflow-hidden aspect-video flex items-center justify-center">
                      <video
                        ref={sourceVideoRef}
                        key={activeProject.sourceVideo.previewUrl}
                        controls
                        src={activeProject.sourceVideo.previewUrl}
                        className="w-full h-full object-contain"
                      />
                    </div>
                    <div className="flex items-start justify-between gap-2 text-[11px]">
                      <div className="min-w-0">
                        <div className="font-semibold text-slate-800 dark:text-slate-100 truncate">
                          {activeProject.sourceVideo.fileName}
                        </div>
                        {activeProject.sourceVideo.metadata && (
                          <div className="font-mono text-slate-500 dark:text-slate-400">
                            {activeProject.sourceVideo.metadata.durationSec.toFixed(1)}s ·{' '}
                            {activeProject.sourceVideo.metadata.width}x{activeProject.sourceVideo.metadata.height} (
                            {activeProject.sourceVideo.metadata.aspectRatioLabel}) ·{' '}
                            {activeProject.sourceVideo.metadata.fps}fps ·{' '}
                            {activeProject.sourceVideo.metadata.audioMissing ? 'Không có audio' : activeProject.sourceVideo.metadata.audioCodec}
                          </div>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={async () => {
                          const updated = await removeCiReSourceApi(activeProject.id);
                          setActiveProject(updated);
                        }}
                        className="text-rose-500 hover:underline shrink-0"
                      >
                        Gỡ
                      </button>
                    </div>
                  </div>

                  {/* Rendered output comparison video */}
                  {activeProject.outputFile && (
                    <div className="space-y-2 min-w-0">
                      <div className="flex items-center justify-between gap-2 text-[11px]">
                        <span className="font-semibold text-emerald-700 dark:text-emerald-300">
                          Video đầu ra (đã xuất)
                        </span>
                        <div className="flex items-center gap-2 shrink-0">
                          <a
                            href={activeProject.outputFile.downloadUrl}
                            className="text-emerald-600 dark:text-emerald-400 hover:underline font-semibold flex items-center gap-0.5 text-[10px]"
                          >
                            <Download className="w-3 h-3" /> Tải MP4
                          </a>
                          <button
                            type="button"
                            onClick={() => setTab('render')}
                            className="text-orange-600 dark:text-orange-400 hover:underline font-semibold text-[10px]"
                          >
                            Lịch sử / Xóa
                          </button>
                        </div>
                      </div>
                      <div className="rounded-xl bg-black overflow-hidden aspect-video flex items-center justify-center ring-1 ring-emerald-500/30">
                        <video
                          ref={outputCompareVideoRef}
                          key={activeProject.outputFile.streamUrl}
                          controls
                          src={activeProject.outputFile.streamUrl}
                          className="w-full h-full object-contain"
                        />
                      </div>
                      <div className="flex items-start justify-between gap-2 text-[11px]">
                        <div className="min-w-0">
                          <div className="font-semibold text-slate-800 dark:text-slate-100 truncate">
                            {activeProject.outputFile.fileName}
                          </div>
                          <div className="font-mono text-slate-500 dark:text-slate-400">
                            {activeProject.outputFile.durationSec.toFixed(1)}s ·{' '}
                            {activeProject.outputFile.resolution} ·{' '}
                            {(activeProject.outputFile.sizeBytes / (1024 * 1024)).toFixed(2)} MB
                          </div>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Primary Pipeline Action Buttons */}
              <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-100 dark:border-slate-800">
                <button
                  type="button"
                  onClick={handleAnalyze}
                  disabled={!activeProject.sourceVideo || Boolean(busyAction)}
                  className="flex-1 min-w-[120px] px-3 py-2 rounded-lg bg-slate-900 dark:bg-slate-800 hover:bg-slate-800 dark:hover:bg-slate-700 text-white text-xs font-semibold flex items-center justify-center gap-1.5 disabled:opacity-40"
                >
                  {busyAction === 'analyze' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5 text-orange-400" />}
                  Phân tích video
                </button>
                <button
                  type="button"
                  onClick={handleGeneratePlan}
                  disabled={activeProject.scenes.length === 0 || Boolean(busyAction)}
                  className="flex-1 min-w-[130px] px-3 py-2 rounded-lg bg-orange-500 hover:bg-orange-600 text-white text-xs font-semibold flex items-center justify-center gap-1.5 disabled:opacity-40"
                >
                  {busyAction === 'plan' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Wand2 className="w-3.5 h-3.5" />}
                  Tạo bản dựng AI
                </button>
                <button
                  type="button"
                  onClick={handleStartRender}
                  disabled={!activeProject.edl || activeProject.edl.segments.length === 0 || Boolean(busyAction)}
                  className="px-3 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold flex items-center justify-center gap-1.5 disabled:opacity-40"
                >
                  {busyAction === 'render' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Film className="w-3.5 h-3.5" />}
                  Render
                </button>
              </div>
              <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-950/70 p-3 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <h4 className="text-xs font-semibold text-slate-800 dark:text-slate-100 truncate">
                      Xuất video hoàn chỉnh (FFmpeg)
                    </h4>
                    <p className="text-[10px] text-slate-500 dark:text-slate-400 truncate">
                      {activeProject.outputConfig.aspectRatio} · {activeProject.outputConfig.resolution} · {activeProject.outputConfig.fps}fps · H.264/AAC MP4
                    </p>
                  </div>
                  {activeJob && (activeJob.status === 'running' || activeJob.status === 'queued') ? (
                    <button
                      type="button"
                      onClick={async () => {
                        await cancelCiReRenderJobApi(activeJob.jobId);
                        await refreshProject(activeProject.id);
                        flash('warn', 'Đã hủy render.');
                      }}
                      className="px-2.5 py-1 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-[11px] font-semibold flex items-center gap-1 shrink-0"
                    >
                      <XCircle className="w-3.5 h-3.5" /> Hủy render
                    </button>
                  ) : activeJob?.status === 'completed' ? (
                    <button
                      type="button"
                      onClick={() => setTab('render')}
                      className="px-2.5 py-1 rounded-lg border border-emerald-500/40 bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 text-[11px] font-semibold shrink-0"
                    >
                      Mở Render
                    </button>
                  ) : null}
                </div>

                {activeJob ? (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2 text-[11px]">
                      <span className="font-medium text-slate-700 dark:text-slate-200 truncate">
                        {activeJob.stageLabel}
                      </span>
                      <span className="font-mono font-semibold text-orange-600 dark:text-orange-400 tabular-nums shrink-0">
                        {activeJob.progressPct}%
                      </span>
                    </div>
                    <div className="w-full h-2 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                      <div
                        className={`h-full transition-all duration-300 ${
                          activeJob.status === 'failed'
                            ? 'bg-rose-500'
                            : activeJob.status === 'completed'
                              ? 'bg-emerald-500'
                              : 'bg-orange-500'
                        }`}
                        style={{ width: `${Math.min(100, Math.max(0, activeJob.progressPct))}%` }}
                      />
                    </div>
                    {activeJob.etaSec !== null && activeJob.status === 'running' && (
                      <div className="text-[10px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                        Ước tính còn lại: ~{activeJob.etaSec}s · Đoạn {activeJob.currentSegmentIndex || 0}/{activeJob.totalSegments || 0}
                      </div>
                    )}
                    {activeJob.errorMessage && (
                      <p className="text-[11px] text-rose-500 break-words">{activeJob.errorMessage}</p>
                    )}
                  </div>
                ) : (
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                    {activeProject.progressMessage}
                  </p>
                )}
              </div>
            </div>

            {/* Zone 2: Output Configuration */}
            <div
              className={`${
                hasSideBySideCompare ? 'lg:col-span-12' : 'lg:col-span-7'
              } rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-4 space-y-3`}
            >
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  2. Cấu hình đầu ra & Chế độ biên tập
                </span>
                <input
                  type="text"
                  defaultValue={activeProject.name}
                  key={activeProject.id}
                  onBlur={(e) => {
                    const v = e.target.value.trim();
                    if (v && v !== activeProject.name) void patchProject({ name: v });
                  }}
                  className="text-xs font-semibold text-right bg-transparent border-b border-transparent hover:border-slate-300 focus:border-orange-500 focus:outline-none text-slate-800 dark:text-slate-100"
                />
              </div>

              <div className="grid grid-cols-1 md:grid-cols-12 gap-3 text-xs">
                {/* Aspect Ratio + Preview Frame */}
                <div className="md:col-span-5 space-y-2">
                  <div className="text-[11px] text-slate-500">Tỷ lệ khung hình</div>
                  <div className="flex items-center gap-3">
                    <div className="w-24 h-24 rounded-lg bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 flex items-center justify-center shrink-0">
                      <div className={`${aspectBoxClass} rounded border-2 border-orange-500 bg-orange-500/15 flex items-center justify-center text-[10px] font-mono font-bold text-orange-600 dark:text-orange-300 transition-all`}>
                        {activeProject.outputConfig.aspectRatio}
                      </div>
                    </div>
                    <div className="flex flex-col gap-1.5 flex-1">
                      {(['9:16', '16:9', '1:1'] as CiReAspectRatio[]).map((ratio) => (
                        <button
                          key={ratio}
                          type="button"
                          onClick={() =>
                            void patchProject({
                              outputConfig: {
                                ...activeProject.outputConfig,
                                aspectRatio: ratio,
                                resolution: CI_RE_RESOLUTION_MAP[ratio].label,
                              },
                            })
                          }
                          className={`px-2 py-1 rounded-md border text-[11px] font-mono text-left transition-colors ${
                            activeProject.outputConfig.aspectRatio === ratio
                              ? 'border-orange-500 bg-orange-500/15 text-orange-600 dark:text-orange-300 font-semibold'
                              : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:border-orange-400'
                          }`}
                        >
                          {ratio} · {CI_RE_RESOLUTION_MAP[ratio].label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                {/* Duration & Language */}
                <div className="md:col-span-7 grid grid-cols-2 gap-2">
                  <label className="space-y-1">
                    <span className="text-[11px] text-slate-500">Thời lượng mục tiêu</span>
                    <select
                      value={activeProject.outputConfig.durationPreset}
                      onChange={(e) =>
                        void patchProject({
                          outputConfig: {
                            ...activeProject.outputConfig,
                            durationPreset: e.target.value as CiReDurationPreset,
                          },
                        })
                      }
                      className="w-full rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-1.5"
                    >
                      <option value="30s">30 giây (Short)</option>
                      <option value="60s">60 giây (Mặc định)</option>
                      <option value="180s">3 phút</option>
                      <option value="300s">5 phút</option>
                      <option value="600s">10 phút</option>
                      <option value="custom">Tùy chỉnh...</option>
                    </select>
                  </label>

                  {activeProject.outputConfig.durationPreset === 'custom' ? (
                    <label className="space-y-1">
                      <span className="text-[11px] text-slate-500">Số giây tùy chỉnh</span>
                      <input
                        type="number"
                        min={5}
                        max={1800}
                        defaultValue={activeProject.outputConfig.customDurationSeconds || 90}
                        onBlur={(e) =>
                          void patchProject({
                            outputConfig: {
                              ...activeProject.outputConfig,
                              customDurationSeconds: Math.max(5, Number(e.target.value) || 60),
                            },
                          })
                        }
                        className="w-full rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-1.5 font-mono"
                      />
                    </label>
                  ) : (
                    <label className="space-y-1">
                      <span className="text-[11px] text-slate-500">Xử lý khung hình</span>
                      <select
                        value={activeProject.outputConfig.cropMode}
                        onChange={(e) =>
                          void patchProject({
                            outputConfig: {
                              ...activeProject.outputConfig,
                              cropMode: e.target.value as any,
                            },
                          })
                        }
                        className="w-full rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-1.5"
                      >
                        <option value="smart_crop">Smart Crop (Fill)</option>
                        <option value="blur_pad">Blur Pad (Nền mờ)</option>
                        <option value="black_pad">Black Pad (Viền đen)</option>
                      </select>
                    </label>
                  )}

                  {activeProject.localizationConfig?.enabled ? (
                    <div className="col-span-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-2 flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="text-[11px] font-semibold text-emerald-700 dark:text-emerald-300 flex items-center gap-1.5">
                          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                          <span>Đang dùng bộ xử lý Xóa Sub · Dịch · Lồng tiếng đầy đủ</span>
                        </div>
                        <div className="text-[11px] text-emerald-800/80 dark:text-emerald-200/80 mt-0.5 truncate">
                          {BATCH_DUB_LANGUAGES.find(
                            (l) => l.code === activeProject.localizationConfig?.targetLanguage
                          )?.short ||
                            activeProject.localizationConfig.targetLanguage.toUpperCase()}{' '}
                          · {activeProject.localizationConfig.aiBrainMode} ·{' '}
                          {activeProject.localizationConfig.voiceEngine === 'vieneu'
                            ? 'VieNeu'
                            : activeProject.localizationConfig.voiceName}{' '}
                          · {activeProject.localizationConfig.subtitleStyle}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => setTab('audio')}
                        className="px-2 py-1 rounded-md border border-emerald-500/40 bg-white/80 dark:bg-slate-900/70 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/20 cursor-pointer shrink-0"
                      >
                        Chỉnh cấu hình
                      </button>
                    </div>
                  ) : (
                    <>
                      <label className="space-y-1">
                        <span className="text-[11px] text-slate-500">Ngôn ngữ lời bình</span>
                        <select
                          value={activeProject.outputConfig.narrationLanguage}
                          onChange={(e) =>
                            void patchProject({
                              outputConfig: {
                                ...activeProject.outputConfig,
                                narrationLanguage: e.target.value,
                                enableNarration: e.target.value !== 'None',
                              },
                            })
                          }
                          className="w-full rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-1.5"
                        >
                          {CI_RE_LANGUAGES.map((l) => (
                            <option key={l.value} value={l.value}>
                              {l.label}
                            </option>
                          ))}
                        </select>
                      </label>

                      <label className="space-y-1">
                        <span className="text-[11px] text-slate-500">Nguồn giọng AI</span>
                        <select
                          value={activeProject.outputConfig.ttsProvider || 'auto'}
                          onChange={(e) => {
                            const nextProv = e.target.value as 'auto' | 'gemini' | 'vieneu';
                            const isGemVoice = CI_RE_GEMINI_VOICES.some(
                              (v) => v.id === activeProject.outputConfig.voiceId
                            );
                            const clearedVoiceId =
                              (nextProv === 'vieneu' && isGemVoice) ||
                              (nextProv === 'gemini' && activeProject.outputConfig.voiceId && !isGemVoice)
                                ? ''
                                : activeProject.outputConfig.voiceId || '';
                            void patchProject({
                              outputConfig: {
                                ...activeProject.outputConfig,
                                ttsProvider: nextProv,
                                voiceId: clearedVoiceId,
                              },
                            });
                          }}
                          className="w-full rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-1.5"
                        >
                          <option value="auto">Tự động (Gemini / VieNeu)</option>
                          <option value="gemini">Gemini TTS (Cloud)</option>
                          <option value="vieneu">
                            VieNeu-TTS Offline {vieneuVoices.length > 0 ? `(${vieneuVoices.length})` : ''}
                          </option>
                        </select>
                      </label>

                      <label className="space-y-1">
                        <span className="text-[11px] text-slate-500">Giới tính giọng</span>
                        <select
                          value={activeProject.outputConfig.voiceGender}
                          onChange={(e) => {
                            const nextGender = e.target.value as CiReVoiceGender;
                            const matchedGem = CI_RE_GEMINI_VOICES.find((v) => v.id === activeProject.outputConfig.voiceId);
                            const nextVoiceId =
                              matchedGem && nextGender !== 'auto' && matchedGem.gender !== nextGender
                                ? ''
                                : activeProject.outputConfig.voiceId || '';
                            void patchProject({
                              outputConfig: {
                                ...activeProject.outputConfig,
                                voiceGender: nextGender,
                                voiceId: nextVoiceId,
                              },
                            });
                          }}
                          className="w-full rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-1.5"
                        >
                          <option value="male">Giọng nam</option>
                          <option value="female">Giọng nữ</option>
                          <option value="auto">Tự động (Tất cả giọng)</option>
                        </select>
                      </label>

                      <div className="space-y-1 sm:col-span-2">
                        <span className="text-[11px] text-slate-500">Giọng đọc AI (hệ thống app)</span>
                        <div className="flex items-center gap-1.5">
                          <select
                            value={activeProject.outputConfig.voiceId || ''}
                            onChange={(e) =>
                              void patchProject({
                                outputConfig: {
                                  ...activeProject.outputConfig,
                                  voiceId: e.target.value,
                                },
                              })
                            }
                            className="flex-1 min-w-0 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-1.5"
                          >
                            <option value="">
                              Mặc định theo giới tính (
                              {activeProject.outputConfig.ttsProvider === 'vieneu'
                                ? 'VieNeu tự động'
                                : activeProject.outputConfig.voiceGender === 'female'
                                  ? 'Kore · Nữ'
                                  : 'Charon · Nam'}
                              )
                            </option>
                            {activeProject.outputConfig.ttsProvider !== 'vieneu' && (
                              <optgroup label="Gemini TTS">
                                {CI_RE_GEMINI_VOICES.filter(
                                  (v) =>
                                    activeProject.outputConfig.voiceGender === 'auto' ||
                                    v.gender === activeProject.outputConfig.voiceGender
                                ).map((v) => (
                                  <option key={v.id} value={v.id}>
                                    {v.label}
                                  </option>
                                ))}
                              </optgroup>
                            )}
                            {activeProject.outputConfig.ttsProvider !== 'gemini' &&
                              vieneuVoices.length > 0 && (
                                <optgroup label="VieNeu-TTS Offline">
                                  {vieneuVoices.map((v) => (
                                    <option key={v.id} value={v.id}>
                                      {v.description ? `${v.id} · ${v.description}` : v.id}
                                    </option>
                                  ))}
                                </optgroup>
                              )}
                          </select>
                          <button
                            type="button"
                            disabled={isPreviewingVoice}
                            onClick={() => void handlePreviewVoice()}
                            className="px-2.5 py-1.5 rounded-md border border-orange-500/40 bg-orange-500/10 hover:bg-orange-500/20 text-orange-600 dark:text-orange-300 text-[11px] font-semibold inline-flex items-center gap-1 shrink-0 cursor-pointer disabled:opacity-50"
                            title="Nghe thử giọng đọc AI đã chọn"
                          >
                            {isPreviewingVoice ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : isPlayingVoice ? (
                              <Square className="w-3 h-3" />
                            ) : (
                              <Volume2 className="w-3.5 h-3.5" />
                            )}
                            <span>{isPlayingVoice ? 'Dừng' : 'Thử'}</span>
                          </button>
                        </div>
                      </div>

                      <label className="space-y-1">
                        <span className="text-[11px] text-slate-500">Phong cách giọng</span>
                        <select
                          value={activeProject.outputConfig.voiceStyle}
                          onChange={(e) =>
                            void patchProject({
                              outputConfig: {
                                ...activeProject.outputConfig,
                                voiceStyle: e.target.value as CiReVoiceStyle,
                              },
                            })
                          }
                          className="w-full rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-1.5"
                        >
                          {CI_RE_VOICE_STYLES.map((vs) => (
                            <option key={vs.value} value={vs.value}>
                              {vs.label}
                            </option>
                          ))}
                        </select>
                      </label>
                    </>
                  )}

                  <label className="space-y-1">
                    <span className="text-[11px] text-slate-500">Chế độ biên tập</span>
                    <select
                      value={activeProject.editingPolicy.editMode}
                      title={CI_RE_EDIT_MODES.find((m) => m.value === activeProject.editingPolicy.editMode)?.desc}
                      onChange={(e) =>
                        void patchProject({
                          editingPolicy: {
                            ...activeProject.editingPolicy,
                            editMode: e.target.value as CiReEditMode,
                          },
                        })
                      }
                      className="w-full rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-1.5"
                    >
                      {CI_RE_EDIT_MODES.map((m) => (
                        <option key={m.value} value={m.value} title={m.desc}>
                          {m.label}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              </div>

              {/* Custom edit prompt */}
              <div className="space-y-1 text-xs">
                <span className="text-[11px] text-slate-500">Yêu cầu biên tập tùy chọn (AI sẽ áp dụng khi lập kế hoạch)</span>
                <input
                  type="text"
                  defaultValue={activeProject.editingPolicy.customPrompt}
                  key={`prompt-${activeProject.id}`}
                  onBlur={(e) => {
                    if (e.target.value !== activeProject.editingPolicy.customPrompt) {
                      void patchProject({
                        editingPolicy: {
                          ...activeProject.editingPolicy,
                          customPrompt: e.target.value,
                        },
                      });
                    }
                  }}
                  placeholder="Ví dụ: Mở đầu bằng cảnh cao trào nhất, giữ nhịp nhanh cho Shorts, bỏ các đoạn tĩnh..."
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-xs focus:outline-none focus:border-orange-500"
                />
              </div>

              <div className="flex flex-wrap items-center gap-4 pt-1 text-xs">
                {!activeProject.localizationConfig?.enabled ? (
                  <>
                    <label className="flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={activeProject.outputConfig.enableSubtitles}
                        onChange={(e) =>
                          void patchProject({
                            outputConfig: { ...activeProject.outputConfig, enableSubtitles: e.target.checked },
                          })
                        }
                        className="accent-orange-500"
                      />
                      <span className="text-slate-700 dark:text-slate-200">Bật phụ đề burn-in</span>
                    </label>
                    <label className="flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={activeProject.outputConfig.enableNarration}
                        onChange={(e) =>
                          void patchProject({
                            outputConfig: { ...activeProject.outputConfig, enableNarration: e.target.checked },
                          })
                        }
                        className="accent-orange-500"
                      />
                      <span className="text-slate-700 dark:text-slate-200">Bật lời bình / lồng tiếng</span>
                    </label>
                  </>
                ) : (
                  <span className="text-[11px] text-slate-500 dark:text-slate-400">
                    Đã tự ẩn tùy chọn phụ đề &amp; lời bình thủ công để tránh trùng lặp khi Render cuối.
                  </span>
                )}
                <div className="flex flex-wrap items-center gap-1.5 ml-auto">
                  <button
                    type="button"
                    onClick={() => setTab('audio')}
                    className={`px-2 py-1 rounded-md border text-[11px] font-medium transition cursor-pointer ${
                      activeProject.localizationConfig?.enabled
                        ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-600 dark:text-emerald-300'
                        : 'border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:border-orange-400'
                    }`}
                  >
                    Sub · Dịch · Lồng tiếng{activeProject.localizationConfig?.enabled ? ' (Đang bật)' : ''}
                  </button>
                  <button
                    type="button"
                    onClick={() => setTab('render')}
                    className="px-2 py-1 rounded-md border border-slate-300 dark:border-slate-700 text-[11px] font-medium text-slate-600 dark:text-slate-300 hover:border-orange-400 transition cursor-pointer"
                  >
                    Biến đổi khung hình &amp; Logo
                  </button>
                </div>
              </div>
            </div>
          </div>

          {/* Zone 3: Workspace Tabs */}
          <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 px-4 pt-3 border-b border-slate-200 dark:border-slate-800">
              <div className="flex flex-wrap items-center gap-1">
                {(
                  [
                    { id: 'scenes', label: `Thư viện cảnh (${activeProject.scenes.length})`, icon: Sparkles },
                    { id: 'timeline', label: `Timeline & EDL (${activeProject.edl?.segments.length || 0})`, icon: Scissors },
                    { id: 'plan', label: 'Kế hoạch dựng', icon: Wand2 },
                    {
                      id: 'audio',
                      label: activeProject.localizationConfig?.enabled
                        ? 'Sub · Dịch · Lồng tiếng ●'
                        : 'Sub · Dịch · Lồng tiếng',
                      icon: Mic,
                    },
                    { id: 'render', label: 'Biến đổi & Render', icon: Film },
                    { id: 'logs', label: `Nhật ký (${logs.length})`, icon: FileText },
                  ] as Array<{ id: WorkspaceTab; label: string; icon: React.ComponentType<any> }>
                ).map((t) => {
                  const Icon = t.icon;
                  const active = tab === t.id;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => setTab(t.id)}
                      className={`px-3 py-2 text-xs font-semibold flex items-center gap-1.5 border-b-2 transition-colors ${
                        active
                          ? 'border-orange-500 text-orange-600 dark:text-orange-400'
                          : 'border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
                      }`}
                    >
                      <Icon className="w-3.5 h-3.5" />
                      {t.label}
                    </button>
                  );
                })}
              </div>
              <button
                type="button"
                onClick={() => void refreshProject(activeProject.id)}
                className="mb-2 p-1.5 rounded-md border border-slate-200 dark:border-slate-700 text-slate-500 hover:border-orange-400"
                title="Làm mới dữ liệu dự án"
              >
                <RefreshCw className="w-3.5 h-3.5" />
              </button>
            </div>

            <div className="p-4">
              {tab === 'scenes' && (
                <CiReSceneLibrary
                  scenes={activeProject.scenes}
                  onTogglePinScene={async (sceneId, pinned) => {
                    const updated = await updateCiReSceneApi(activeProject.id, sceneId, { userPinned: pinned });
                    setActiveProject(updated);
                  }}
                  onSetSceneStatus={async (sceneId, status) => {
                    const updated = await updateCiReSceneApi(activeProject.id, sceneId, { status });
                    setActiveProject(updated);
                  }}
                  onCandidateAction={async (sceneId, candidateId, action) => {
                    const updated = await updateCiReSceneApi(activeProject.id, sceneId, { candidateId, candidateAction: action });
                    setActiveProject(updated);
                  }}
                  onAddCandidateToTimeline={(sc, cand) => void handleAddCandidateToTimeline(sc, cand)}
                  onSeekSource={seekSourceVideo}
                />
              )}

              {tab === 'timeline' && (
                <CiReTimelineEditor
                  edl={activeProject.edl}
                  sourceDurationSec={activeProject.sourceVideo?.metadata?.durationSec || 0}
                  narrationSegments={activeProject.narrationSegments}
                  subtitleCues={activeProject.subtitleCues}
                  versions={activeProject.timelineVersions}
                  busy={Boolean(busyAction)}
                  onSeekSource={seekSourceVideo}
                  onSaveEdl={async (nextEdl, label) => {
                    setBusyAction('edl');
                    try {
                      const saved = await saveCiReEdlApi(activeProject.id, nextEdl, label);
                      setActiveProject(saved.project);
                      flash('ok', `Đã lưu EDL v${saved.edl.version} (hợp lệ, tất cả ≤ 8.0s).`);
                    } catch (err: any) {
                      flash('err', String(err?.message || err));
                    } finally {
                      setBusyAction('');
                    }
                  }}
                  onRestoreVersion={async (verId) => {
                    const updated = await restoreCiReTimelineVersionApi(activeProject.id, verId);
                    setActiveProject(updated);
                    flash('ok', 'Đã khôi phục phiên bản timeline.');
                  }}
                  onAskAiOptimize={async (instruction) => {
                    const res = await askCiReAiOptimizeTimelineApi(activeProject.id, instruction);
                    return res.advice;
                  }}
                />
              )}

              {tab === 'plan' && (
                <div className="space-y-3 text-xs">
                  {!activeProject.creativePlan ? (
                    <div className="p-8 text-center text-slate-500 border border-dashed border-slate-300 dark:border-slate-700 rounded-xl">
                      Chưa có kế hoạch biên tập. Nhấn &quot;Tạo bản dựng AI&quot; để AI xây dựng cấu trúc dựng phim.
                    </div>
                  ) : (
                    <>
                      <div className="rounded-xl border border-slate-200 dark:border-slate-800 p-3 space-y-1.5">
                        <div className="font-semibold text-slate-800 dark:text-slate-100">
                          Mục tiêu dựng ({getCiReEditModeLabel(activeProject.creativePlan.editMode)}) — {activeProject.creativePlan.aiProviderUsed}
                        </div>
                        <p className="text-slate-600 dark:text-slate-300">{activeProject.creativePlan.objective}</p>
                        <p className="text-slate-500 dark:text-slate-400">{activeProject.creativePlan.contentSummary}</p>
                      </div>
                      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3">
                        {activeProject.creativePlan.structure.map((s, idx) => (
                          <div key={idx} className="rounded-xl border border-slate-200 dark:border-slate-800 p-3 space-y-1 bg-slate-50 dark:bg-slate-950/60">
                            <div className="font-bold text-orange-500">{s.sectionName}</div>
                            <p className="text-slate-600 dark:text-slate-300">{s.goal}</p>
                            <div className="font-mono text-[10px] text-slate-500">
                              {s.segmentIds.length} đoạn
                            </div>
                          </div>
                        ))}
                      </div>
                      {activeProject.creativePlan.warnings.length > 0 && (
                        <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-amber-700 dark:text-amber-300 space-y-1">
                          {activeProject.creativePlan.warnings.map((w, i) => (
                            <p key={i}>• {w}</p>
                          ))}
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}

              {tab === 'audio' && (
                <CiReAudioSubtitleTab
                  projectId={activeProject.id}
                  outputConfig={activeProject.outputConfig}
                  audioMixConfig={activeProject.audioMixConfig}
                  subtitleStyle={activeProject.subtitleStyle}
                  localizationConfig={
                    activeProject.localizationConfig || { ...DEFAULT_BATCH_LOCALIZATION, enabled: false }
                  }
                  narrationSegments={activeProject.narrationSegments}
                  subtitleCues={activeProject.subtitleCues}
                  capabilities={capabilities}
                  busyAction={busyAction}
                  onUpdateAudioMix={(patch) =>
                    debouncedPatchProject({ audioMixConfig: { ...activeProject.audioMixConfig, ...patch } })
                  }
                  onUpdateSubtitleStyle={(patch) =>
                    void updateCiReSubtitlesApi(activeProject.id, { subtitleStyle: patch }).then((p) => setActiveProject(p))
                  }
                  onUpdateLocalization={(cfg) =>
                    debouncedPatchProject({ localizationConfig: cfg })
                  }
                  onGenerateScript={async () => {
                    setBusyAction('script');
                    try {
                      const p = await generateCiReNarrationScriptApi(activeProject.id);
                      setActiveProject(p);
                      flash('ok', `Đã tạo kịch bản lời bình (${p.narrationSegments.length} câu).`);
                    } catch (err: any) {
                      flash('err', String(err?.message || err));
                    } finally {
                      setBusyAction('');
                    }
                  }}
                  onSaveNarrationText={async (segs) => {
                    const p = await updateCiReNarrationSegmentsApi(activeProject.id, segs);
                    setActiveProject(p);
                  }}
                  onRunTts={async () => {
                    setBusyAction('tts');
                    try {
                      const p = await synthesizeCiReTtsApi(activeProject.id);
                      setActiveProject(p);
                      flash('ok', p.progressMessage);
                    } catch (err: any) {
                      flash('err', String(err?.message || err));
                    } finally {
                      setBusyAction('');
                    }
                  }}
                  onGenerateSubtitles={async (sourceType) => {
                    setBusyAction('sub');
                    try {
                      const p = await generateCiReSubtitlesApi(activeProject.id, sourceType);
                      setActiveProject(p);
                      flash('ok', `Đã xuất ${p.subtitleCues.length} dòng phụ đề.`);
                    } catch (err: any) {
                      flash('err', String(err?.message || err));
                    } finally {
                      setBusyAction('');
                    }
                  }}
                  onSaveSubtitleCues={async (cues) => {
                    const p = await updateCiReSubtitlesApi(activeProject.id, { subtitleCues: cues });
                    setActiveProject(p);
                  }}
                />
              )}

              {tab === 'render' && (
                <CiReRenderExportTab
                  project={activeProject}
                  activeJob={activeJob}
                  jobs={jobs}
                  busyAction={busyAction}
                  defaultCustomLogo={defaultCustomLogo}
                  onOpenAudioTab={() => setTab('audio')}
                  onUpdatePostProcess={(patch) =>
                    debouncedPatchProject({
                      postProcess: {
                        ...(activeProject.postProcess || {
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
                        }),
                        ...patch,
                      },
                    })
                  }
                  onStartRender={handleStartRender}
                  onCancelJob={async (jobId) => {
                    await cancelCiReRenderJobApi(jobId);
                    await refreshProject(activeProject.id);
                    flash('warn', 'Đã hủy render.');
                  }}
                  onOutputDeleted={(updatedProj) => {
                    if (updatedProj && updatedProj.id === activeProject.id) {
                      setActiveProject(updatedProj);
                    }
                    flash('ok', 'Đã xóa video đầu ra.');
                  }}
                />
              )}

              {tab === 'logs' && (
                <div className="space-y-1.5 max-h-[380px] overflow-y-auto font-mono text-[11px]">
                  {logs.length === 0 ? (
                    <p className="text-slate-500 text-center py-6">Chưa có nhật ký xử lý.</p>
                  ) : (
                    logs.map((l) => (
                      <div
                        key={l.id}
                        className={`rounded px-2.5 py-1.5 border ${
                          l.level === 'error'
                            ? 'border-rose-500/30 bg-rose-500/10 text-rose-600 dark:text-rose-300'
                            : l.level === 'warn'
                              ? 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                              : 'border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 text-slate-600 dark:text-slate-300'
                        }`}
                      >
                        <span className="opacity-60">{new Date(l.timestamp).toLocaleTimeString('vi-VN')}</span>{' '}
                        <span className="font-bold text-orange-500">[{l.stage}]</span> {l.message}
                      </div>
                    ))
                  )}
                </div>
              )}
            </div>
          </div>
        </>
      )}

      {/* Modal: Pick Source Video from GaConPro Library / Localhost Disk */}
      {showSourceModal && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="w-full max-w-2xl rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-2xl overflow-hidden">
            <div className="flex items-center justify-between px-4 py-3 border-b border-slate-200 dark:border-slate-800">
              <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                Chọn video nguồn từ hệ thống
              </h3>
              <button type="button" onClick={() => setShowSourceModal(false)} className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="flex items-center gap-1 px-4 pt-2 border-b border-slate-200 dark:border-slate-800 text-xs">
              <button
                type="button"
                onClick={() => setSourceModalTab('channel')}
                className={`px-3 py-2 border-b-2 font-medium flex items-center gap-1 ${
                  sourceModalTab === 'channel' ? 'border-orange-500 text-orange-500' : 'border-transparent text-slate-500'
                }`}
              >
                <Search className="w-3.5 h-3.5" /> Quét kênh / Tên kênh
              </button>
              <button
                type="button"
                onClick={() => setSourceModalTab('studio')}
                className={`px-3 py-2 border-b-2 font-medium ${
                  sourceModalTab === 'studio' ? 'border-orange-500 text-orange-500' : 'border-transparent text-slate-500'
                }`}
              >
                Studio ({availSources.studioVideos.length})
              </button>
              <button
                type="button"
                onClick={() => setSourceModalTab('ci')}
                className={`px-3 py-2 border-b-2 font-medium ${
                  sourceModalTab === 'ci' ? 'border-orange-500 text-orange-500' : 'border-transparent text-slate-500'
                }`}
              >
                Thư viện CI-07 ({availSources.ciVideos.length})
              </button>
              {availSources.localFsAvailable && (
                <button
                  type="button"
                  onClick={() => setSourceModalTab('disk')}
                  className={`px-3 py-2 border-b-2 font-medium flex items-center gap-1 ${
                    sourceModalTab === 'disk' ? 'border-orange-500 text-orange-500' : 'border-transparent text-slate-500'
                  }`}
                >
                  <HardDrive className="w-3.5 h-3.5" /> Ổ đĩa máy tính
                </button>
              )}
            </div>

            <div className="p-4 max-h-[420px] overflow-y-auto space-y-2 text-xs">
              {sourceModalTab === 'channel' && (
                <div className="space-y-3">
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={channelQuery}
                      onChange={(e) => setChannelQuery(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void handleLookupChannel();
                      }}
                      placeholder="Dán link kênh (YouTube/Bilibili/TikTok...) hoặc nhập tên kênh..."
                      className="flex-1 px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs text-slate-800 dark:text-slate-100 focus:outline-none focus:border-orange-500"
                    />
                    <button
                      type="button"
                      disabled={channelLoading}
                      onClick={() => void handleLookupChannel()}
                      className="px-3.5 py-2 rounded-lg bg-orange-500 hover:bg-orange-600 text-white text-xs font-semibold flex items-center gap-1.5 disabled:opacity-50 shrink-0"
                    >
                      {channelLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Search className="w-3.5 h-3.5" />}
                      <span>Lấy danh sách</span>
                    </button>
                  </div>

                  {channelError && (
                    <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 text-rose-600 dark:text-rose-300 px-3 py-2 text-[11px]">
                      {channelError}
                    </div>
                  )}

                  {savedChannels.length > 0 && (
                    <div className="space-y-1.5">
                      <div className="text-[11px] font-semibold text-slate-500">
                        Kênh đã phân tích trong CI-03 (chọn nhanh):
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {savedChannels.map((ch) => (
                          <button
                            key={ch.id}
                            type="button"
                            onClick={() => {
                              setScannedChannel(ch);
                              setScannedVideos(ch.videos || []);
                              setChannelError('');
                            }}
                            className={`px-2.5 py-1 rounded-lg border text-[11px] font-medium transition ${
                              scannedChannel?.id === ch.id
                                ? 'border-orange-500 bg-orange-500/15 text-orange-600 dark:text-orange-300'
                                : 'border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:border-orange-400'
                            }`}
                          >
                            {ch.channelName} ({ch.videos?.length || 0})
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {scannedVideos.length > 0 && (
                    <div className="space-y-1.5 pt-1">
                      <div className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                        {scannedChannel ? `Video từ kênh "${scannedChannel.channelName}"` : 'Kết quả tìm kiếm'} ({scannedVideos.length})
                      </div>
                      {scannedVideos.map((v) => {
                        const isThisDl = downloadingUrl === v.url;
                        return (
                          <div
                            key={`${v.id}-${v.url}`}
                            className="flex items-center justify-between gap-2.5 p-2 rounded-lg border border-slate-200 dark:border-slate-800 hover:border-orange-500/60"
                          >
                            <div className="flex items-center gap-2.5 min-w-0">
                              {v.thumbnailUrl ? (
                                <img
                                  src={
                                    v.thumbnailUrl.includes('hdslb.com')
                                      ? `/api/bilibili/proxy-image?url=${encodeURIComponent(v.thumbnailUrl)}`
                                      : v.thumbnailUrl
                                  }
                                  alt=""
                                  referrerPolicy="no-referrer"
                                  className="w-16 h-9 rounded object-cover bg-slate-800 shrink-0"
                                />
                              ) : (
                                <div className="w-16 h-9 rounded bg-slate-200 dark:bg-slate-800 shrink-0" />
                              )}
                              <div className="min-w-0">
                                <div className="font-medium text-slate-800 dark:text-slate-100 line-clamp-1">
                                  {v.title}
                                </div>
                                <div className="text-[10px] font-mono text-slate-500">
                                  {v.author ? `${v.author} · ` : ''}
                                  {v.durationSec ? `${Math.round(v.durationSec)}s · ` : ''}
                                  {v.views ? `${v.views.toLocaleString('vi-VN')} views` : v.platform}
                                </div>
                              </div>
                            </div>
                            <button
                              type="button"
                              disabled={Boolean(downloadingUrl)}
                              onClick={() => void handleDownloadAndAttachVideo(v)}
                              className="px-2.5 py-1.5 rounded-lg bg-orange-500 hover:bg-orange-600 disabled:opacity-50 text-white text-[11px] font-semibold inline-flex items-center gap-1 shrink-0 whitespace-nowrap"
                              title="Tải video và nạp thẳng vào CI-RE Auto Edit"
                            >
                              {isThisDl ? (
                                <>
                                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                  <span>{downloadPct}%</span>
                                </>
                              ) : (
                                <>
                                  <Scissors className="w-3.5 h-3.5" />
                                  <span>AI</span>
                                </>
                              )}
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {sourceModalTab === 'studio' &&
                (availSources.studioVideos.length === 0 ? (
                  <p className="text-center text-slate-500 py-8">Chưa có video nào trong thư viện Studio.</p>
                ) : (
                  availSources.studioVideos.map((v) => (
                    <div
                      key={v.refId}
                      className="flex items-center justify-between gap-2 p-2.5 rounded-lg border border-slate-200 dark:border-slate-800 hover:border-orange-500"
                    >
                      <div className="min-w-0">
                        <div className="font-medium text-slate-800 dark:text-slate-100 truncate">{v.title}</div>
                        <div className="text-[11px] font-mono text-slate-500">
                          {v.durationSec}s · {v.resolution} · {v.kind}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleAssignSource({ origin: 'studio', refId: v.refId })}
                        className="px-3 py-1 rounded-md bg-orange-500 hover:bg-orange-600 text-white font-medium shrink-0"
                      >
                        Chọn
                      </button>
                    </div>
                  ))
                ))}

              {sourceModalTab === 'ci' &&
                (availSources.ciVideos.length === 0 ? (
                  <p className="text-center text-slate-500 py-8">Chưa có video nào trong thư viện CI-07.</p>
                ) : (
                  availSources.ciVideos.map((v) => (
                    <div
                      key={v.refId}
                      className="flex items-center justify-between gap-2 p-2.5 rounded-lg border border-slate-200 dark:border-slate-800 hover:border-orange-500"
                    >
                      <div className="min-w-0">
                        <div className="font-medium text-slate-800 dark:text-slate-100 truncate">{v.title}</div>
                        <div className="text-[11px] font-mono text-slate-500">
                          {v.fileName} · {v.durationSec}s
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleAssignSource({ origin: 'ci_content', refId: v.refId })}
                        className="px-3 py-1 rounded-md bg-orange-500 hover:bg-orange-600 text-white font-medium shrink-0"
                      >
                        Chọn
                      </button>
                    </div>
                  ))
                ))}

              {sourceModalTab === 'disk' && diskState && (
                <div className="space-y-2">
                  <div className="flex items-center gap-2">
                    {diskState.parentDir && (
                      <button
                        type="button"
                        onClick={() => void browseCiReLocalFs(diskState.parentDir!).then(setDiskState)}
                        className="px-2 py-1 rounded border border-slate-300 dark:border-slate-700"
                      >
                        ↑ Lên
                      </button>
                    )}
                    <span className="font-mono text-[11px] text-slate-500 truncate">{diskState.currentDir}</span>
                  </div>
                  {diskState.entries.map((e) => (
                    <div
                      key={e.path}
                      className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded border border-slate-200 dark:border-slate-800"
                    >
                      <span className="truncate text-slate-700 dark:text-slate-200">
                        {e.isDirectory ? `📁 ${e.name}` : `🎬 ${e.name}`}
                      </span>
                      {e.isDirectory ? (
                        <button
                          type="button"
                          onClick={() => void browseCiReLocalFs(e.path).then(setDiskState)}
                          className="text-orange-500 hover:underline shrink-0"
                        >
                          Mở
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => void handleAssignSource({ origin: 'local_disk', localDiskPath: e.path })}
                          className="px-2.5 py-0.5 rounded bg-orange-500 text-white shrink-0"
                        >
                          Chọn
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
