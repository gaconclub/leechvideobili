import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import {
  BATCH_DUB_LANGUAGES,
  BatchLocalizationConfig,
  CookieSiteId,
  CustomLogoConfig,
  DEFAULT_BATCH_LOCALIZATION,
  InspectError,
  OutputFormat,
  PerSiteCookies,
  QueueVideoItem,
  RESOLUTION_PRESETS,
  ServerCapabilitiesStatus,
  StudioDefaultConfig,
  TrendingVideoItem,
  VideoTransformConfig,
  WatermarkMode,
} from './types/bilibili';
import { Sidebar, AppNavTab } from './components/Sidebar';
import { TopBar } from './components/TopBar';
import { BatchInputPanel } from './components/BatchInputPanel';
import { GlobalConfigBar } from './components/GlobalConfigBar';
import { QueueTable } from './components/QueueTable';
import { DiscoveryPanel } from './components/DiscoveryPanel';
import { SettingsPanel } from './components/SettingsPanel';
import { UpdatePanel } from './components/UpdatePanel';
import { CustomLogoModal } from './components/CustomLogoModal';
import { VideoTransformModal } from './components/VideoTransformModal';
import { BatchLocalizationModal } from './components/BatchLocalizationModal';
import { UpdateModal, UpdateStatusInfo } from './components/UpdateModal';
import { StudioPanel } from './components/StudioPanel';
import { MotionTransferPanel } from './components/studio/MotionTransferPanel';
import { CiRePanel, type CiReIncomingRequest } from './components/studio/CiRePanel';
import { assignCiReSourceApi, createCiReProjectApi } from './lib/ciReApi';
import { VideoCopywriterPanel } from './components/VideoCopywriterPanel';
import { ChannelIntelligenceWorkspace } from './components/channel-intelligence/ChannelIntelligenceWorkspace';
import { CommandCenterPanel } from './components/CommandCenterPanel';
import { ProductionMonitorPanel } from './components/ProductionMonitorPanel';
import { useCommandCenterLive } from './hooks/useCommandCenterLive';
import { useCoordinationCenterLive } from './hooks/useCoordinationCenterLive';
import {
  COOKIE_SITES,
  buildCombinedCookiesString,
  DEFAULT_STUDIO_CONFIG,
  EMPTY_PER_SITE_COOKIES,
  migrateLegacyCookies,
} from './utils/cookies';
import { formatSpeed } from './utils/formatters';
import {
  fetchWithNetworkRetry,
  formatFriendlyFetchError,
  isTransientNetworkError,
} from './utils/networkFetch';
import { APP_VERSION } from './version';
import { onFirebaseUserChanged } from './lib/firebaseFirestore';
import { hydrateServerGeminiPoolFromCloud } from './lib/geminiAccountCloudSync';
import {
  fetchCiProjects,
  hydrateCiProjectsFromFirestore,
  ingestDownloadJobToCiContent,
} from './lib/channelIntelligenceDb';
import {
  recordCompletedDownload,
  updateDownloadedHistoryCiContent,
} from './utils/downloadHistory';
import type { CiProject, CiScreenId } from './types/channelIntelligence';

async function parseJsonSafe<T = any>(res: Response): Promise<T> {
  const text = await res.text();
  if (!text) {
    throw new Error(`Máy chủ trả về phản hồi rỗng (HTTP ${res.status})`);
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    const trimmed = text.trim();
    if (res.status === 429) {
      throw new Error('Quá giới hạn tần suất yêu cầu (HTTP 429). Đang tạm chậm lại để thử lại.');
    }
    if (trimmed.startsWith('<')) {
      throw new Error(
        `Máy chủ tạm thời trả về trang HTML thay vì JSON (HTTP ${res.status}). Vui lòng thử lại sau giây lát.`
      );
    }
    throw new Error(`Phản hồi không phải JSON hợp lệ (HTTP ${res.status}): ${trimmed.slice(0, 80)}`);
  }
}

export default function App() {
  const [activeTab, setActiveTab] = useState<Exclude<AppNavTab, 'search'>>('download');
  const [mountedDiscovery, setMountedDiscovery] = useState(false);
  const [mountedStudio, setMountedStudio] = useState(false);
  const [mountedCiRe, setMountedCiRe] = useState(false);
  const [mountedVideoToVideo, setMountedVideoToVideo] = useState(false);
  const [mountedCopywriter, setMountedCopywriter] = useState(false);
  const [mountedChannelIntelligence, setMountedChannelIntelligence] = useState(false);
  const [mountedCommandCenter, setMountedCommandCenter] = useState(false);
  const [mountedProductionMonitor, setMountedProductionMonitor] = useState(false);
  const [ccSubTabRequest, setCcSubTabRequest] = useState<{
    subTab: 'overview' | 'progress' | 'chairman' | 'chat' | 'tasks' | 'pipeline' | 'qa' | 'incidents' | 'perf';
    nonce: number;
  } | null>(null);
  const ccLive = useCommandCenterLive(false);
  const coordLive = useCoordinationCenterLive(
    activeTab === 'command_center' || activeTab === 'production_monitor'
  );
  const [trendingCount, setTrendingCount] = useState<number>(0);
  const [capabilities, setCapabilities] = useState<ServerCapabilitiesStatus | null>(null);
  const [searchQueryRequest, setSearchQueryRequest] = useState<{ query: string; nonce: number } | null>(null);
  const [items, setItems] = useState<QueueVideoItem[]>([]);
  const [globalQn, setGlobalQn] = useState<number>(0); // Default: Tốt nhất (Auto)
  const [globalFormat, setGlobalFormat] = useState<OutputFormat>('mp4');
  const [globalWatermark, setGlobalWatermark] = useState<WatermarkMode>('auto');
  const [concurrency, setConcurrency] = useState<number>(3);
  const [autoSave, setAutoSave] = useState<boolean>(() => {
    const saved = localStorage.getItem('bilibatch_autosave');
    return saved === null ? true : saved === 'true';
  });
  const [folderName, setFolderName] = useState<string>('');
  const [subfolderName, setSubfolderName] = useState<string>(() => {
    return localStorage.getItem('bilibatch_subfolder') ?? 'BiliBatch_Downloads';
  });
  const [folderNotice, setFolderNotice] = useState<string>('');
  const [isInspecting, setIsInspecting] = useState(false);
  const [inspectErrors, setInspectErrors] = useState<InspectError[]>([]);
  const [isLogoModalOpen, setIsLogoModalOpen] = useState(false);
  const [isTransformModalOpen, setIsTransformModalOpen] = useState(false);
  const [isLocalizationModalOpen, setIsLocalizationModalOpen] = useState(false);
  const [isUpdateModalOpen, setIsUpdateModalOpen] = useState(false);
  const [updateStatus, setUpdateStatus] = useState<UpdateStatusInfo | null>(null);
  const [isCheckingUpdate, setIsCheckingUpdate] = useState(false);
  const [isApplyingUpdate, setIsApplyingUpdate] = useState(false);
  const [isConnectingGithub, setIsConnectingGithub] = useState(false);
  const [isServerRestarting, setIsServerRestarting] = useState(false);
  const [updateError, setUpdateError] = useState('');
  const [updateCanForceReset, setUpdateCanForceReset] = useState(false);
  const [updateSuccessMsg, setUpdateSuccessMsg] = useState('');
  const [studioIncoming, setStudioIncoming] = useState<{
    videos: TrendingVideoItem[];
    query: string;
    nonce: number;
  }>({ videos: [], query: '', nonce: 0 });
  const [ciProjects, setCiProjects] = useState<CiProject[]>([]);
  const [batchCiProjectId, setBatchCiProjectId] = useState<string>('');
  const batchCiProjectIdRef = useRef<string>('');
  batchCiProjectIdRef.current = batchCiProjectId;
  const [ciExternalNavRequest, setCiExternalNavRequest] = useState<{
    screen: CiScreenId;
    projectId?: string | null;
    contentId?: string | null;
    nonce: number;
  } | null>(null);
  const [ciReIncomingRequest, setCiReIncomingRequest] = useState<CiReIncomingRequest | null>(null);

  const [videoTransform, setVideoTransform] = useState<VideoTransformConfig>(() => {
    try {
      const raw = localStorage.getItem('bilibatch_video_transform');
      if (!raw) return { speed: 1, mirror: 'none', zoomPercent: 100 };
      const parsed = JSON.parse(raw);
      return {
        speed: typeof parsed?.speed === 'number' ? parsed.speed : 1,
        mirror: parsed?.mirror === 'horizontal' || parsed?.mirror === 'vertical' ? parsed.mirror : 'none',
        zoomPercent: typeof parsed?.zoomPercent === 'number' ? parsed.zoomPercent : 100,
      };
    } catch {
      return { speed: 1, mirror: 'none', zoomPercent: 100 };
    }
  });

  const videoTransformRef = useRef(videoTransform);
  videoTransformRef.current = videoTransform;

  const handleSaveVideoTransform = (cfg: VideoTransformConfig) => {
    setVideoTransform(cfg);
    try {
      localStorage.setItem('bilibatch_video_transform', JSON.stringify(cfg));
    } catch {
      // ignore
    }
  };

  const handleResetTransform = () => {
    handleSaveVideoTransform({ speed: 1, mirror: 'none', zoomPercent: 100 });
  };

  const [customLogo, setCustomLogo] = useState<CustomLogoConfig>(() => {
    try {
      const raw = localStorage.getItem('bilibatch_custom_logo');
      if (!raw) {
        return {
          enabled: false,
          position: 'bottom-right',
          scalePercent: 15,
          opacity: 0.85,
          margin: 24,
        };
      }
      return JSON.parse(raw);
    } catch {
      return {
        enabled: false,
        position: 'bottom-right',
        scalePercent: 15,
        opacity: 0.85,
        margin: 24,
      };
    }
  });

  const customLogoRef = useRef(customLogo);
  customLogoRef.current = customLogo;

  const handleSaveCustomLogo = (cfg: CustomLogoConfig) => {
    setCustomLogo(cfg);
    try {
      localStorage.setItem('bilibatch_custom_logo', JSON.stringify(cfg));
    } catch {
      // ignore
    }
  };

  const handleToggleCustomLogo = () => {
    if (!customLogo.dataUrl) {
      setIsLogoModalOpen(true);
      return;
    }
    const next = { ...customLogo, enabled: !customLogo.enabled };
    setCustomLogo(next);
    try {
      localStorage.setItem('bilibatch_custom_logo', JSON.stringify(next));
    } catch {
      // ignore
    }
  };

  const [batchLocalization, setBatchLocalization] = useState<BatchLocalizationConfig>(() => {
    try {
      const raw = localStorage.getItem('bilibatch_localization_config');
      if (!raw) return DEFAULT_BATCH_LOCALIZATION;
      return { ...DEFAULT_BATCH_LOCALIZATION, ...JSON.parse(raw) };
    } catch {
      return DEFAULT_BATCH_LOCALIZATION;
    }
  });

  const batchLocalizationRef = useRef(batchLocalization);
  batchLocalizationRef.current = batchLocalization;

  const handleSaveBatchLocalization = (cfg: BatchLocalizationConfig) => {
    setBatchLocalization(cfg);
    try {
      localStorage.setItem('bilibatch_localization_config', JSON.stringify(cfg));
    } catch {
      // ignore
    }
  };

  const handleToggleBatchLocalization = () => {
    const next = { ...batchLocalizationRef.current, enabled: !batchLocalizationRef.current.enabled };
    handleSaveBatchLocalization(next);
  };

  const dirHandleRef = useRef<any>(null);
  const autoSaveRef = useRef(autoSave);
  autoSaveRef.current = autoSave;
  const subfolderRef = useRef(subfolderName);
  subfolderRef.current = subfolderName;

  const handleToggleAutoSave = (val: boolean) => {
    setAutoSave(val);
    localStorage.setItem('bilibatch_autosave', String(val));
  };

  const handleChangeSubfolderName = (val: string) => {
    setSubfolderName(val);
    localStorage.setItem('bilibatch_subfolder', val);
  };

  const handlePickFolder = async () => {
    setFolderNotice('');
    const picker = (window as any).showDirectoryPicker;
    if (typeof picker !== 'function') {
      setFolderNotice(
        'Trình duyệt hiện tại không hỗ trợ chọn ổ đĩa trực tiếp; hãy dùng ô Thư mục lưu trữ + Tải tất cả ZIP hoặc tự lưu về Downloads.'
      );
      return;
    }
    try {
      const handle = await picker({ mode: 'readwrite' });
      dirHandleRef.current = handle;
      setFolderName(handle.name || 'Thư mục đã chọn');
    } catch (err: any) {
      if (err?.name === 'AbortError') return;
      setFolderNotice(
        'Khung xem trước không hỗ trợ hộp thoại chọn ổ đĩa; hãy dùng ô Thư mục lưu trữ + Tải tất cả ZIP hoặc tự lưu về Downloads.'
      );
    }
  };

  const handleClearFolder = () => {
    dirHandleRef.current = null;
    setFolderName('');
    setFolderNotice('');
  };

  const [perSiteCookies, setPerSiteCookies] = useState<PerSiteCookies>(() => {
    try {
      const saved = localStorage.getItem('bilibatch_per_site_cookies');
      if (saved) {
        return { ...EMPTY_PER_SITE_COOKIES, ...(JSON.parse(saved) as Partial<PerSiteCookies>) };
      }
    } catch {
      // ignore parse failure
    }
    return migrateLegacyCookies(
      localStorage.getItem('bilibatch_yt_cookies') || '',
      localStorage.getItem('bilibatch_sessdata') || ''
    );
  });

  const [studioDefaults, setStudioDefaults] = useState<StudioDefaultConfig>(() => {
    try {
      const saved = localStorage.getItem('bilibatch_studio_defaults');
      if (saved) {
        const parsed = JSON.parse(saved) as Partial<StudioDefaultConfig> & {
          targetDuration?: string;
          schemaVersion?: number;
        };
        const migratedSec =
          typeof parsed.targetDurationSec === 'number' && parsed.targetDurationSec >= 10
            ? parsed.targetDurationSec
            : parsed.targetDuration === 'medium'
            ? 45
            : DEFAULT_STUDIO_CONFIG.targetDurationSec;
        const isLegacySchema = !parsed.schemaVersion || parsed.schemaVersion < 2;
        const isPreGeminiDefaultSchema = !parsed.schemaVersion || parsed.schemaVersion < 5;
        const migratedAiProvider: StudioDefaultConfig['aiProvider'] = isPreGeminiDefaultSchema
          ? 'gemini'
          : (parsed.aiProvider as string) === 'muse'
          ? 'gemini'
          : parsed.aiProvider || DEFAULT_STUDIO_CONFIG.aiProvider;
        const migratedVisualMode = isLegacySchema
          ? 'muse2api_video'
          : (parsed.visualMode as string) === 'muse_edison'
          ? 'muse2api_video'
          : parsed.visualMode || DEFAULT_STUDIO_CONFIG.visualMode;
        const nextConfig: StudioDefaultConfig = {
          ...DEFAULT_STUDIO_CONFIG,
          ...parsed,
          aiProvider: migratedAiProvider,
          visualMode: migratedVisualMode,
          targetDurationSec: migratedSec,
        };
        if (isLegacySchema || isPreGeminiDefaultSchema) {
          localStorage.setItem(
            'bilibatch_studio_defaults',
            JSON.stringify({ ...nextConfig, schemaVersion: 5 })
          );
        }
        return nextConfig;
      }
    } catch {
      // ignore
    }
    return DEFAULT_STUDIO_CONFIG;
  });

  const sessdata = perSiteCookies.bilibili || '';
  const ytCookies = useMemo(() => buildCombinedCookiesString(perSiteCookies), [perSiteCookies]);

  const [darkMode, setDarkMode] = useState<boolean>(() => {
    return localStorage.getItem('bilibatch_theme') !== 'light';
  });

  useEffect(() => {
    document.documentElement.classList.toggle('dark', darkMode);
    localStorage.setItem('bilibatch_theme', darkMode ? 'dark' : 'light');
  }, [darkMode]);

  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem('gaconpro_sidebar_collapsed') === 'true';
    } catch {
      return false;
    }
  });

  const handleToggleSidebarCollapse = useCallback(() => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('gaconpro_sidebar_collapsed', String(next));
      } catch {
        // ignore storage failure
      }
      return next;
    });
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'b') {
        const target = e.target as HTMLElement | null;
        if (
          target &&
          (target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.tagName === 'SELECT' ||
            target.isContentEditable)
        ) {
          return;
        }
        e.preventDefault();
        handleToggleSidebarCollapse();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleToggleSidebarCollapse]);

  useEffect(() => {
    // Luôn dọn sạch hàng đợi từ phiên cũ để phiên làm việc mới bắt đầu từ đầu
    try {
      localStorage.removeItem('bilibatch_queue_items');
    } catch {
      // Ignore
    }
  }, []);

  const fetchCapabilities = useCallback(async () => {
    try {
      const res = await fetchWithNetworkRetry('/api/config/capabilities', undefined, {
        retries: 2,
        baseDelayMs: 800,
      });
      if (!res.ok) return;
      const data = await parseJsonSafe<ServerCapabilitiesStatus>(res);
      setCapabilities(data);
    } catch {
      // ignore transient startup failure
    }
  }, []);

  useEffect(() => {
    fetchCapabilities();
  }, [fetchCapabilities]);

  const loadCiProjectsList = useCallback(async () => {
    try {
      const res = await fetchCiProjects();
      setCiProjects(res.data || []);
    } catch {
      // non-fatal
    }
  }, []);

  useEffect(() => {
    void loadCiProjectsList();
  }, [loadCiProjectsList]);

  const hydratedCloudUidRef = useRef<string | null>(null);
  useEffect(() => {
    const unsub = onFirebaseUserChanged((user) => {
      if (!user || !user.emailVerified) {
        hydratedCloudUidRef.current = null;
        void loadCiProjectsList();
        return;
      }
      if (hydratedCloudUidRef.current === user.uid) return;
      hydratedCloudUidRef.current = user.uid;
      void hydrateCiProjectsFromFirestore()
        .then(() => loadCiProjectsList())
        .catch(() => loadCiProjectsList());
      void hydrateServerGeminiPoolFromCloud(user)
        .then((res) => {
          if (res.syncedCount > 0) {
            void fetchCapabilities();
            window.dispatchEvent(new CustomEvent('gemini-pool-synced', { detail: res }));
          }
        })
        .catch(() => {
          // non-fatal background cloud sync failure
        });
    });
    return () => unsub();
  }, [fetchCapabilities, loadCiProjectsList]);

  const checkSystemUpdate = useCallback(async () => {
    setIsCheckingUpdate(true);
    setUpdateError('');
    try {
      const res = await fetchWithNetworkRetry('/api/system/update-status', undefined, {
        retries: 2,
        baseDelayMs: 900,
      });
      const data = await parseJsonSafe<UpdateStatusInfo>(res);
      setUpdateStatus(data);
    } catch (err: any) {
      setUpdateError(formatFriendlyFetchError(err, 'Không thể kiểm tra cập nhật từ máy chủ'));
    } finally {
      setIsCheckingUpdate(false);
    }
  }, []);

  useEffect(() => {
    checkSystemUpdate();
  }, [checkSystemUpdate]);

  const handleOpenUpdateModal = () => {
    setUpdateSuccessMsg('');
    setUpdateError('');
    setUpdateCanForceReset(false);
    setIsUpdateModalOpen(true);
    checkSystemUpdate();
  };

  const handleApplyUpdate = async (force = false) => {
    setIsApplyingUpdate(true);
    setUpdateError('');
    setUpdateCanForceReset(false);
    setUpdateSuccessMsg('');
    try {
      const res = await fetch('/api/system/self-update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force }),
      });
      const data = await parseJsonSafe<{
        ok?: boolean;
        restarting?: boolean;
        commit?: string;
        message?: string;
        canForceReset?: boolean;
        error?: string;
      }>(res);
      if (!res.ok) {
        if (data.canForceReset) setUpdateCanForceReset(true);
        throw new Error(data.error || 'Cập nhật thất bại');
      }

      if (data.restarting) {
        setIsApplyingUpdate(false);
        setIsServerRestarting(true);
        const deadline = Date.now() + 45_000;
        const pollServer = async () => {
          await new Promise((r) => setTimeout(r, 1500));
          while (Date.now() < deadline) {
            try {
              const ping = await fetch('/api/system/update-status', { cache: 'no-store' });
              if (ping.ok) {
                window.location.reload();
                return;
              }
            } catch {
              // server still restarting
            }
            await new Promise((r) => setTimeout(r, 1000));
          }
          setIsServerRestarting(false);
          setUpdateSuccessMsg('Đã tải bản mới. Bạn hãy bấm tải lại trang (F5) để sử dụng.');
        };
        pollServer();
      } else {
        setIsApplyingUpdate(false);
        setUpdateSuccessMsg(
          `Đã kéo code mới từ GitHub (${data.commit || 'mới nhất'}). Hãy đóng cửa sổ dòng lệnh và chạy lại file start-windows.bat để áp dụng hoàn toàn.`
        );
        checkSystemUpdate();
      }
    } catch (err: any) {
      setIsApplyingUpdate(false);
      setUpdateError(formatFriendlyFetchError(err, 'Lỗi khi cập nhật từ GitHub'));
    }
  };

  const handleConnectGithub = async (repoUrl: string, branch?: string): Promise<boolean> => {
    setIsConnectingGithub(true);
    setUpdateError('');
    setUpdateSuccessMsg('');
    try {
      const res = await fetch('/api/system/connect-github', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repoUrl: repoUrl.trim(), branch: branch?.trim() || '' }),
      });
      const data = await parseJsonSafe<{ ok?: boolean; remoteUrl?: string; branch?: string; error?: string }>(res);
      if (!res.ok || !data.ok) {
        throw new Error(data.error || 'Không thể kết nối kho GitHub.');
      }
      setUpdateSuccessMsg(
        `Đã kết nối GitHub (${data.branch || 'main'}). Bấm "Cập nhật ngay" để tải bản mới nhất.`
      );
      await checkSystemUpdate();
      return true;
    } catch (err: any) {
      setUpdateError(err?.message || 'Không thể kết nối kho GitHub.');
      return false;
    } finally {
      setIsConnectingGithub(false);
    }
  };

  const persistPerSiteCookies = useCallback((next: PerSiteCookies) => {
    setPerSiteCookies(next);
    localStorage.setItem('bilibatch_per_site_cookies', JSON.stringify(next));
    const nextBili = next.bilibili?.trim() || '';
    const nextCombined = buildCombinedCookiesString(next);
    if (nextBili) {
      localStorage.setItem('bilibatch_sessdata', nextBili);
    } else {
      localStorage.removeItem('bilibatch_sessdata');
    }
    if (nextCombined) {
      localStorage.setItem('bilibatch_yt_cookies', nextCombined);
    } else {
      localStorage.removeItem('bilibatch_yt_cookies');
    }
  }, []);

  const handleSaveSiteCookie = useCallback(
    (siteId: CookieSiteId, value: string) => {
      persistPerSiteCookies({ ...perSiteCookies, [siteId]: value });
    },
    [perSiteCookies, persistPerSiteCookies]
  );

  const handleUpdateStudioDefaults = useCallback((next: StudioDefaultConfig) => {
    setStudioDefaults(next);
    localStorage.setItem('bilibatch_studio_defaults', JSON.stringify({ ...next, schemaVersion: 5 }));
  }, []);

  const fetchChunkWithRetry = async (url: string, expectedBytes?: number): Promise<ArrayBuffer> => {
    let lastErr: Error | null = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const res = await fetch(url);
        if (!res.ok) {
          let msg = `Không thể tải đoạn dữ liệu (HTTP ${res.status})`;
          try {
            const errData = await parseJsonSafe(res);
            if (errData?.error) msg = errData.error;
          } catch (e: any) {
            if (e?.message) msg = e.message;
          }
          if (res.status >= 400 && res.status < 500 && res.status !== 429) {
            throw new Error(msg);
          }
          lastErr = new Error(msg);
        } else {
          const buf = await res.arrayBuffer();
          if (expectedBytes && expectedBytes > 0 && buf.byteLength !== expectedBytes) {
            throw new Error(
              `Đoạn video bị tải thiếu dữ liệu (${buf.byteLength}/${expectedBytes} bytes)`
            );
          }
          return buf;
        }
      } catch (err: any) {
        lastErr = err instanceof Error ? err : new Error(String(err));
        if (lastErr.message.includes('HTTP 404') || lastErr.message.includes('hết hạn')) {
          throw lastErr;
        }
      }
      if (attempt < 3) {
        await new Promise((r) => setTimeout(r, 1000 * attempt));
      }
    }
    throw lastErr || new Error('Lỗi tải dữ liệu từ máy chủ');
  };

  const downloadBlobInChunks = async (
    baseUrl: string,
    totalSize: number,
    contentType: string,
    onChunk?: (chunk: ArrayBuffer) => Promise<void> | void
  ): Promise<Blob | null> => {
    const CHUNK_SIZE = 8 * 1024 * 1024; // 8 MiB per request (well under 32 MiB proxy limit)
    if (totalSize <= CHUNK_SIZE) {
      const expected = Math.max(1, totalSize);
      const buf = await fetchChunkWithRetry(`${baseUrl}?offset=0&limit=${expected}`, totalSize > 0 ? totalSize : undefined);
      if (onChunk) {
        await onChunk(buf);
        return null;
      }
      return new Blob([buf], { type: contentType || 'application/octet-stream' });
    }

    const parts: BlobPart[] = [];
    let offset = 0;
    while (offset < totalSize) {
      const limit = Math.min(CHUNK_SIZE, totalSize - offset);
      const buf = await fetchChunkWithRetry(`${baseUrl}?offset=${offset}&limit=${limit}`, limit);
      if (buf.byteLength === 0) {
        throw new Error(`Tệp video bị tải thiếu dữ liệu (${offset}/${totalSize} bytes)`);
      }
      if (onChunk) {
        await onChunk(buf);
      } else {
        parts.push(buf);
      }
      offset += buf.byteLength;
    }

    if (offset < totalSize) {
      throw new Error(`Tệp video bị tải thiếu dữ liệu (${offset}/${totalSize} bytes)`);
    }

    return onChunk ? null : new Blob(parts, { type: contentType || 'application/octet-stream' });
  };

  const fetchJobFileInfo = async (jobId: string) => {
    const infoRes = await fetchWithNetworkRetry(`/api/bilibili/jobs/${jobId}/file-info`, undefined, {
      retries: 2,
      baseDelayMs: 900,
    });
    if (!infoRes.ok) {
      let msg = `Không thể kiểm tra tệp (HTTP ${infoRes.status})`;
      try {
        const errData = await parseJsonSafe(infoRes);
        if (errData?.error) msg = errData.error;
      } catch (e: any) {
        if (e?.message) msg = e.message;
      }
      throw new Error(msg);
    }
    return await parseJsonSafe<{ fileSize: number; fileName: string; contentType: string }>(infoRes);
  };

  const notifyServerJobSaved = (jobId?: string) => {
    if (!jobId) return;
    fetch(`/api/bilibili/jobs/${jobId}/ack-saved`, { method: 'POST' }).catch(() => {});
  };

  const cleanupServerJobs = (jobIds: string[]) => {
    const validIds = jobIds.filter(Boolean);
    if (validIds.length === 0) return;
    fetch('/api/bilibili/jobs/cleanup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobIds: validIds }),
    }).catch(() => {});
  };

  const triggerBrowserFileDownload = async (
    itemId: string,
    jobId: string,
    targetName: string,
    skipAck = false
  ) => {
    try {
      const info = await fetchJobFileInfo(jobId);
      const blob = await downloadBlobInChunks(
        `/api/bilibili/jobs/${jobId}/file`,
        info.fileSize,
        info.contentType
      );
      if (!blob) throw new Error('Không tạo được dữ liệu tải xuống');

      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = targetName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);

      if (!skipAck) {
        notifyServerJobSaved(jobId);
      }

      setItems((prev) =>
        prev.map((it) =>
          it.id === itemId ? { ...it, savedToDisk: true, saveError: undefined } : it
        )
      );
    } catch (saveErr: any) {
      setItems((prev) =>
        prev.map((it) =>
          it.id === itemId
            ? {
                ...it,
                savedToDisk: false,
                saveError: saveErr?.message || 'Lỗi tải tệp từ máy chủ',
              }
            : it
        )
      );
    }
  };

  // Track active downloads via idempotent Set + per-item AbortControllers for instant pause/cancel
  const activeJobSlotsRef = useRef<Set<string>>(new Set());
  const itemAbortControllersRef = useRef<Map<string, AbortController>>(new Map());
  const activeJobIdsRef = useRef<Map<string, string>>(new Map());
  const [schedulerTick, setSchedulerTick] = useState(0);
  const itemsRef = useRef<QueueVideoItem[]>(items);
  itemsRef.current = items;

  const runJobForItem = useCallback(
    async (item: QueueVideoItem) => {
      if (activeJobSlotsRef.current.has(item.id)) return;
      activeJobSlotsRef.current.add(item.id);

      const controller = new AbortController();
      itemAbortControllersRef.current.set(item.id, controller);

      const sleepWithAbort = (ms: number) =>
        new Promise<void>((resolve, reject) => {
          if (controller.signal.aborted) {
            reject(new DOMException('Aborted', 'AbortError'));
            return;
          }
          const timer = setTimeout(() => {
            controller.signal.removeEventListener('abort', onAbort);
            resolve();
          }, ms);
          const onAbort = () => {
            clearTimeout(timer);
            reject(new DOMException('Aborted', 'AbortError'));
          };
          controller.signal.addEventListener('abort', onAbort, { once: true });
        });

      try {
        setItems((prev) =>
          prev.map((it) =>
            it.id === item.id
              ? { ...it, status: 'downloading', progress: 0, stepLabel: undefined, error: undefined }
              : it
          )
        );

        let res: Response | null = null;
        const isCiReRaw = Boolean(item.ciReAutoEdit);
        const activeLogo = customLogoRef.current;
        const activeTransform = videoTransformRef.current;
        const activeLocalization = batchLocalizationRef.current;
        for (let attempt = 1; attempt <= 3; attempt += 1) {
          if (controller.signal.aborted) return;
          try {
            res = await fetch('/api/bilibili/download', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              signal: controller.signal,
              body: JSON.stringify({
                platform: item.platform || 'bilibili',
                sourceUrl: item.sourceUrl,
                bvid: item.bvid,
                cid: item.cid,
                title: item.title,
                partTitle: item.partTitle,
                qn: item.selectedQn,
                format: item.selectedFormat,
                // When CI-RE Auto Edit is ticked, download raw untouched video;
                // Sub/Dub/TTS, watermark removal, logo overlay, and frame transform run in CI-RE final pass.
                watermark: isCiReRaw ? 'none' : item.selectedWatermark,
                sessdata,
                ytCookies,
                customLogo:
                  !isCiReRaw && activeLogo.enabled && activeLogo.dataUrl ? activeLogo : undefined,
                videoTransform: isCiReRaw
                  ? { speed: 1, mirror: 'none', zoomPercent: 100 }
                  : activeTransform,
                localization:
                  !isCiReRaw && activeLocalization.enabled ? activeLocalization : undefined,
                rawOnly: isCiReRaw,
              }),
            });
            if ((res.status !== 429 && res.status !== 502 && res.status !== 503 && res.status !== 504) || attempt === 3) {
              break;
            }
          } catch (fetchErr: any) {
            if (controller.signal.aborted || fetchErr?.name === 'AbortError') return;
            if (!isTransientNetworkError(fetchErr) || attempt === 3) {
              throw fetchErr;
            }
          }
          await sleepWithAbort(2000 * attempt);
        }

        if (controller.signal.aborted) return;

        const data = await parseJsonSafe(res!);
        if (!res!.ok || !data.jobId) {
          throw new Error(data.error || 'Không thể khởi tạo tác vụ tải');
        }

        const jobId = data.jobId as string;
        activeJobIdsRef.current.set(item.id, jobId);

        if (controller.signal.aborted) {
          fetch(`/api/bilibili/jobs/${jobId}/cancel`, { method: 'POST' }).catch(() => {});
          return;
        }

        setItems((prev) =>
          prev.map((it) =>
            it.id === item.id
              ? {
                  ...it,
                  jobId,
                  fileName: data.fileName,
                  stages: Array.isArray(data.stages) ? data.stages : it.stages,
                }
              : it
          )
        );

        // Poll until completed, paused, or error (with retry tolerance for transient network/429 hiccups)
        let consecutiveFailures = 0;
        while (!controller.signal.aborted) {
          await sleepWithAbort(1200);
          if (controller.signal.aborted) return;

          let jobData: any;
          try {
            const jobRes = await fetch(`/api/bilibili/jobs/${jobId}`, {
              signal: controller.signal,
            });
            if (!jobRes.ok) {
              if (jobRes.status === 404) {
                throw new Error(
                  'Tác vụ tải không còn tồn tại trên máy chủ (có thể máy chủ vừa khởi động lại). Vui lòng bấm Thử lại.'
                );
              }
              throw new Error(`HTTP ${jobRes.status}`);
            }
            jobData = await parseJsonSafe(jobRes);
            consecutiveFailures = 0;
          } catch (pollErr: any) {
            if (controller.signal.aborted || pollErr?.name === 'AbortError') {
              return;
            }
            if (pollErr?.message?.includes('không còn tồn tại')) {
              throw pollErr;
            }
            consecutiveFailures += 1;
            const isRateLimit = String(pollErr?.message || '').includes('429');
            if (consecutiveFailures >= (isRateLimit ? 8 : 6)) {
              throw new Error(
                `Mất kết nối với tác vụ tải (${pollErr?.message || 'lỗi mạng'})`
              );
            }
            await sleepWithAbort(isRateLimit ? 3000 : 1200);
            continue;
          }

          if (controller.signal.aborted) return;

          setItems((prev) =>
            prev.map((it) =>
              it.id === item.id
                ? {
                    ...it,
                    status: jobData.status,
                    progress: jobData.progress ?? it.progress,
                    speedBytesPerSec: jobData.speedBytesPerSec,
                    downloadedBytes: jobData.downloadedBytes,
                    totalBytes: jobData.totalBytes,
                    fileSize: jobData.fileSize,
                    fileName: jobData.fileName || it.fileName,
                    stepLabel: jobData.stepLabel,
                    stages: Array.isArray(jobData.stages) ? jobData.stages : it.stages,
                    error: jobData.error,
                  }
                : it
            )
          );

          if (jobData.status === 'paused' || jobData.status === 'error') {
            break;
          }

          if (jobData.status === 'completed') {
            const fallbackTitle = (item.partTitle ? `${item.title} - ${item.partTitle}` : item.title)
              .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
              .trim();
            const cleanBvid = item.bvid?.replace(/^(?:bili_|yt_|fb_)/i, '') || '';
            const fallbackBase = cleanBvid
              ? `[${cleanBvid}]${fallbackTitle || 'video'}`
              : fallbackTitle || 'video';
            const targetName =
              jobData.fileName || item.fileName || `${fallbackBase}.${item.selectedFormat}`;

            const isVideoAsset = item.selectedFormat !== 'mp3' && item.selectedFormat !== 'm4a';
            const resolvedCiMeta = item.ciMeta || {
              projectId: batchCiProjectIdRef.current || null,
              targetLanguage: batchLocalizationRef.current.enabled
                ? BATCH_DUB_LANGUAGES.find(
                    (l) => l.code === batchLocalizationRef.current.targetLanguage
                  )?.label.split(' (')[0] || 'Tiếng Việt'
                : 'Tiếng Việt',
              subfolder: subfolderRef.current,
            };

            recordCompletedDownload({
              url: item.sourceUrl,
              videoId: item.bvid || item.id,
              title: item.partTitle ? `${item.title} - ${item.partTitle}` : item.title,
              fileName: targetName,
              projectId: resolvedCiMeta.projectId || null,
            });

            let ingestPromise: Promise<void> = Promise.resolve();
            let ciRePromise: Promise<void> = Promise.resolve();
            if (isVideoAsset) {
              setItems((prev) =>
                prev.map((it) =>
                  it.id === item.id
                    ? {
                        ...it,
                        ciMeta: it.ciMeta || resolvedCiMeta,
                        ciIngestStatus: 'analyzing',
                        ciIngestError: undefined,
                      }
                    : it
                )
              );
              ingestPromise = ingestDownloadJobToCiContent({
                jobId,
                fileName: targetName,
                projectId: resolvedCiMeta.projectId || null,
                sourceUrl: item.sourceUrl,
                rawTitle: item.partTitle ? `${item.title} - ${item.partTitle}` : item.title,
                channelName: resolvedCiMeta.channelName || item.author,
                targetLanguage: resolvedCiMeta.targetLanguage || 'Tiếng Việt',
              })
                .then((createdItem) => {
                  updateDownloadedHistoryCiContent(
                    item.sourceUrl,
                    item.bvid || item.id,
                    createdItem.id,
                    createdItem.projectId
                  );
                  setItems((prev) =>
                    prev.map((it) =>
                      it.id === item.id
                        ? {
                            ...it,
                            ciMeta: it.ciMeta || resolvedCiMeta,
                            ciIngestStatus: 'done',
                            ciContentId: createdItem.id,
                            ciIngestError: undefined,
                          }
                        : it
                    )
                  );
                  window.dispatchEvent(
                    new CustomEvent('ci:content-ingested', { detail: createdItem })
                  );
                })
                .catch((ingestErr: any) => {
                  setItems((prev) =>
                    prev.map((it) =>
                      it.id === item.id
                        ? {
                            ...it,
                            ciMeta: it.ciMeta || resolvedCiMeta,
                            ciIngestStatus: 'error',
                            ciIngestError: ingestErr?.message || 'Không thể đưa vào CI-07',
                          }
                        : it
                    )
                  );
                });

              // Optional CI-RE Auto Edit handoff (runs alongside normal CI-07 workflow only when toggled ON)
              const liveItem = itemsRef.current.find((it) => it.id === item.id);
              const wantCiRe = Boolean(liveItem?.ciReAutoEdit || item.ciReAutoEdit);
              if (wantCiRe && !liveItem?.ciReProjectId) {
                setItems((prev) =>
                  prev.map((it) =>
                    it.id === item.id
                      ? { ...it, ciReAutoEdit: true, ciReStatus: 'attaching', ciReError: undefined }
                      : it
                  )
                );
                const cleanTitle = (item.partTitle ? `${item.title} - ${item.partTitle}` : item.title).slice(0, 60);
                ciRePromise = createCiReProjectApi({ name: `CI-RE · ${cleanTitle}` })
                  .then((proj) => assignCiReSourceApi(proj.id, { origin: 'download_job', refId: jobId }))
                  .then((attached) => {
                    setItems((prev) =>
                      prev.map((it) =>
                        it.id === item.id
                          ? { ...it, ciReProjectId: attached.id, ciReStatus: 'ready', ciReError: undefined }
                          : it
                      )
                    );
                  })
                  .catch((ciReErr: any) => {
                    setItems((prev) =>
                      prev.map((it) =>
                        it.id === item.id
                          ? {
                              ...it,
                              ciReStatus: 'error',
                              ciReError: ciReErr?.message || 'Không thể nạp vào CI-RE',
                            }
                          : it
                      )
                    );
                  });
              }
            }

            if (autoSaveRef.current) {
              const fileUrl = `/api/bilibili/jobs/${jobId}/file`;

              if (dirHandleRef.current) {
                try {
                  const info = await fetchJobFileInfo(jobId);
                  let targetDir = dirHandleRef.current;
                  const cleanSub = subfolderRef.current.replace(/[<>:"/\\|?*]/g, '_').trim();
                  if (cleanSub) {
                    targetDir = await dirHandleRef.current.getDirectoryHandle(cleanSub, {
                      create: true,
                    });
                  }
                  const fileHandle = await targetDir.getFileHandle(targetName, {
                    create: true,
                  });
                  const writable = await fileHandle.createWritable();
                  try {
                    await downloadBlobInChunks(
                      fileUrl,
                      info.fileSize,
                      info.contentType,
                      async (chunk) => {
                        await writable.write(chunk);
                      }
                    );
                    await writable.close();
                    await Promise.all([ingestPromise, ciRePromise]);
                    notifyServerJobSaved(jobId);
                  } catch (writeErr) {
                    await writable.abort().catch(() => {});
                    throw writeErr;
                  }
                  setItems((prev) =>
                    prev.map((it) =>
                      it.id === item.id ? { ...it, savedToDisk: true, saveError: undefined } : it
                    )
                  );
                } catch (saveErr: any) {
                  await Promise.all([ingestPromise, ciRePromise]);
                  setItems((prev) =>
                    prev.map((it) =>
                      it.id === item.id
                        ? {
                            ...it,
                            savedToDisk: false,
                            saveError: saveErr?.message || 'Lỗi ghi vào thư mục đã chọn',
                          }
                        : it
                    )
                  );
                }
              } else {
                await triggerBrowserFileDownload(item.id, jobId, targetName, isVideoAsset);
                if (isVideoAsset) {
                  await Promise.all([ingestPromise, ciRePromise]);
                  notifyServerJobSaved(jobId);
                }
              }
            } else {
              await Promise.all([ingestPromise, ciRePromise]);
            }
            break;
          }
        }
      } catch (err: any) {
        if (controller.signal.aborted || err?.name === 'AbortError') {
          return;
        }
        setItems((prev) =>
          prev.map((it) =>
            it.id === item.id
              ? {
                  ...it,
                  status: 'error',
                  error: formatFriendlyFetchError(err, 'Lỗi tải xuống'),
                }
              : it
          )
        );
      } finally {
        if (itemAbortControllersRef.current.get(item.id) === controller) {
          itemAbortControllersRef.current.delete(item.id);
        }
        activeJobSlotsRef.current.delete(item.id);
        setSchedulerTick((t) => t + 1);
      }
    },
    [sessdata, ytCookies, customLogo]
  );

  // Queue scheduler effect: dispatches queued items up to concurrency limit
  useEffect(() => {
    const queuedItems = items.filter(
      (it) => it.status === 'queued' && !activeJobSlotsRef.current.has(it.id)
    );
    if (queuedItems.length === 0) return;

    const availableSlots = concurrency - activeJobSlotsRef.current.size;
    if (availableSlots <= 0) return;

    const toStart = queuedItems.slice(0, availableSlots);
    for (const item of toStart) {
      runJobForItem(item);
    }
  }, [items, concurrency, schedulerTick, runJobForItem]);

  const handleInspect = async (urls: string[]): Promise<boolean> => {
    setIsInspecting(true);
    setInspectErrors([]);

    const collectedItems: QueueVideoItem[] = [];
    const collectedErrors: InspectError[] = [];
    let firstSuggestedFolder = '';

    const fetchInspectChunkWithRetry = async (chunk: string[]) => {
      const retryDelays = [1200, 2500];
      let lastErr: any = null;
      for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
        try {
          const res = await fetch('/api/bilibili/inspect', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ urls: chunk, expandPages: false, sessdata, ytCookies }),
          });
          if ((res.status === 502 || res.status === 503 || res.status === 504) && attempt < retryDelays.length) {
            await new Promise((r) => setTimeout(r, retryDelays[attempt]));
            continue;
          }
          const data = await parseJsonSafe(res);
          return { res, data };
        } catch (err: any) {
          lastErr = err;
          const msg = String(err?.message || err || '');
          const isTransientNetwork =
            /NetworkError|Failed to fetch|Load failed|fetch|network|reset|aborted/i.test(msg);
          if (isTransientNetwork && attempt < retryDelays.length) {
            await new Promise((r) => setTimeout(r, retryDelays[attempt]));
            continue;
          }
          throw err;
        }
      }
      throw lastErr || new Error('Không thể kết nối tới máy chủ');
    };

    try {
      // Chunk large link lists (max 3 URLs per request) so reverse proxies never drop a long single POST
      const chunkSize = 3;
      for (let i = 0; i < urls.length; i += chunkSize) {
        const chunk = urls.slice(i, i + chunkSize);
        try {
          const { res, data } = await fetchInspectChunkWithRetry(chunk);
          if (!res.ok) {
            for (const u of chunk) {
              collectedErrors.push({ url: u, message: data.error || `Lỗi phân tích liên kết (HTTP ${res.status})` });
            }
            continue;
          }

          const activeLangLabel = batchLocalizationRef.current.enabled
            ? BATCH_DUB_LANGUAGES.find(
                (l) => l.code === batchLocalizationRef.current.targetLanguage
              )?.label.split(' (')[0] || 'Tiếng Việt'
            : 'Tiếng Việt';

          const newItems: QueueVideoItem[] = (data.items || []).map((raw: any) => ({
            ...raw,
            selectedQn: globalQn,
            selectedFormat: globalFormat,
            selectedWatermark: raw.platform === 'youtube' ? 'none' : globalWatermark,
            selected: true,
            status: 'idle',
            progress: 0,
            ciMeta: {
              projectId: batchCiProjectIdRef.current || null,
              channelName: raw.author || undefined,
              targetLanguage: activeLangLabel,
              subfolder: subfolderRef.current,
            },
          }));
          collectedItems.push(...newItems);

          if (!firstSuggestedFolder && typeof data.suggestedFolder === 'string' && data.suggestedFolder.trim()) {
            firstSuggestedFolder = data.suggestedFolder.trim();
          }
          if (Array.isArray(data.errors) && data.errors.length > 0) {
            collectedErrors.push(...data.errors);
          }
        } catch (err: any) {
          const rawMsg = String(err?.message || '');
          const friendlyMsg = /NetworkError|Failed to fetch|Load failed/i.test(rawMsg)
            ? 'Mất kết nối tạm thời tới máy chủ khi phân tích (hệ thống đã tự thử lại). Vui lòng bấm Phân tích lại sau vài giây.'
            : rawMsg || 'Không thể kết nối máy chủ';
          for (const u of chunk) {
            collectedErrors.push({ url: u, message: friendlyMsg });
          }
        }
      }

      if (collectedItems.length > 0) {
        setItems((prev) => [...prev, ...collectedItems]);
      }
      if (firstSuggestedFolder) {
        handleChangeSubfolderName(firstSuggestedFolder);
      }
      if (collectedErrors.length > 0) {
        setInspectErrors(collectedErrors);
      }
      return collectedErrors.length === 0 && collectedItems.length > 0;
    } finally {
      setIsInspecting(false);
    }
  };

  const handleBatchDownloadFromChannel = async (
    rawUrls: string[],
    opts?: {
      subfolder?: string;
      projectId?: string | null;
      channelName?: string;
      targetLanguage?: string;
      autoStart?: boolean;
      openDownloadTab?: boolean;
      ciReAutoEdit?: boolean;
      ciReAutoEditUrls?: string[];
    }
  ): Promise<{ addedCount: number; errorCount: number }> => {
    const cleanUrls = Array.from(
      new Set(rawUrls.map((u) => String(u || '').trim()).filter((u) => /^https?:\/\//i.test(u)))
    );
    if (cleanUrls.length === 0) return { addedCount: 0, errorCount: 0 };

    if (opts?.subfolder && opts.subfolder.trim()) {
      handleChangeSubfolderName(opts.subfolder.trim());
    }

    setIsInspecting(true);
    setInspectErrors([]);

    const collectedItems: QueueVideoItem[] = [];
    const collectedErrors: InspectError[] = [];
    const autoStart = opts?.autoStart !== false;

    try {
      const chunkSize = 3;
      for (let i = 0; i < cleanUrls.length; i += chunkSize) {
        const chunk = cleanUrls.slice(i, i + chunkSize);
        try {
          const res = await fetch('/api/bilibili/inspect', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ urls: chunk, expandPages: false, sessdata, ytCookies }),
          });
          const data = await parseJsonSafe(res);
          if (!res.ok) {
            for (const u of chunk) {
              collectedErrors.push({
                url: u,
                message: data.error || `Lỗi phân tích liên kết (HTTP ${res.status})`,
              });
            }
            continue;
          }

          const ciReUrlSet = new Set(
            (opts?.ciReAutoEditUrls || []).map((u) => String(u || '').trim())
          );
          const newItems: QueueVideoItem[] = (data.items || []).map((raw: any) => ({
            ...raw,
            selectedQn: globalQn,
            selectedFormat: globalFormat,
            selectedWatermark: raw.platform === 'youtube' ? 'none' : globalWatermark,
            selected: true,
            status: autoStart ? 'queued' : 'idle',
            progress: 0,
            ciMeta: {
              projectId: opts?.projectId ?? null,
              channelName: opts?.channelName,
              targetLanguage: opts?.targetLanguage || 'Tiếng Việt',
              subfolder: opts?.subfolder,
            },
            ciReAutoEdit: Boolean(opts?.ciReAutoEdit || ciReUrlSet.has(String(raw.sourceUrl || '').trim())),
          }));
          collectedItems.push(...newItems);
          if (Array.isArray(data.errors) && data.errors.length > 0) {
            collectedErrors.push(...data.errors);
          }
        } catch (err: any) {
          for (const u of chunk) {
            collectedErrors.push({
              url: u,
              message: String(err?.message || 'Không thể kết nối máy chủ'),
            });
          }
        }
      }

      if (collectedItems.length > 0) {
        setItems((prev) => [...prev, ...collectedItems]);
        if (autoStart) {
          setSchedulerTick((t) => t + 1);
        }
      }
      if (collectedErrors.length > 0) {
        setInspectErrors(collectedErrors);
      }
      if (opts?.openDownloadTab) {
        handleChangeTab('download');
      }
      return {
        addedCount: collectedItems.length,
        errorCount: collectedErrors.length,
      };
    } finally {
      setIsInspecting(false);
    }
  };

  const handleApplyToAll = () => {
    setItems((prev) =>
      prev.map((it) => {
        const isBusy =
          it.status === 'queued' ||
          it.status === 'downloading' ||
          it.status === 'processing';
        if (isBusy) return it;
        return {
          ...it,
          selectedQn: globalQn,
          selectedFormat: globalFormat,
          selectedWatermark: globalWatermark,
          status: it.status === 'completed' ? 'idle' : it.status,
          progress: it.status === 'completed' ? 0 : it.progress,
        };
      })
    );
  };

  const handleStartAll = () => {
    setItems((prev) =>
      prev.map((it) =>
        it.status === 'idle' || it.status === 'error'
          ? { ...it, status: 'queued', progress: 0, error: undefined }
          : it
      )
    );
  };

  const handleStartSelected = () => {
    setItems((prev) =>
      prev.map((it) =>
        it.selected && (it.status === 'idle' || it.status === 'error')
          ? { ...it, status: 'queued', progress: 0, error: undefined }
          : it
      )
    );
  };

  const handleStartSingle = (id: string) => {
    setItems((prev) =>
      prev.map((it) =>
        it.id === id
          ? {
              ...it,
              status: 'queued',
              progress: it.status === 'paused' ? it.progress : 0,
              error: undefined,
            }
          : it
      )
    );
    setSchedulerTick((t) => t + 1);
  };

  const handlePauseItem = (id: string) => {
    const target = itemsRef.current.find((it) => it.id === id);
    const jobId = target?.jobId || activeJobIdsRef.current.get(id);

    const controller = itemAbortControllersRef.current.get(id);
    if (controller) {
      controller.abort();
      itemAbortControllersRef.current.delete(id);
    }
    activeJobSlotsRef.current.delete(id);

    if (jobId) {
      fetch(`/api/bilibili/jobs/${jobId}/pause`, { method: 'POST' }).catch(() => {});
    }

    setItems((prev) =>
      prev.map((it) => {
        if (it.id !== id) return it;
        const pausedStages = Array.isArray(it.stages)
          ? it.stages.map((st) =>
              st.status === 'active'
                ? { ...st, status: 'paused' as const, detail: st.detail || 'Đã tạm dừng' }
                : st
            )
          : it.stages;
        return {
          ...it,
          status: 'paused',
          speedBytesPerSec: 0,
          stepLabel: 'Đã tạm dừng',
          stages: pausedStages,
        };
      })
    );
    setSchedulerTick((t) => t + 1);
  };

  const handleResumeItem = (id: string) => {
    setItems((prev) =>
      prev.map((it) =>
        it.id === id
          ? {
              ...it,
              status: 'queued',
              error: undefined,
              stepLabel: 'Đang chờ tiếp tục...',
            }
          : it
      )
    );
    setSchedulerTick((t) => t + 1);
  };

  const handlePauseAllActive = () => {
    const toPause = itemsRef.current.filter(
      (it) =>
        it.status === 'downloading' ||
        it.status === 'processing' ||
        it.status === 'queued'
    );
    if (toPause.length === 0) return;

    const pauseIds = new Set(toPause.map((it) => it.id));
    for (const it of toPause) {
      const controller = itemAbortControllersRef.current.get(it.id);
      if (controller) {
        controller.abort();
        itemAbortControllersRef.current.delete(it.id);
      }
      activeJobSlotsRef.current.delete(it.id);
      const jobId = it.jobId || activeJobIdsRef.current.get(it.id);
      if (jobId) {
        fetch(`/api/bilibili/jobs/${jobId}/pause`, { method: 'POST' }).catch(() => {});
      }
    }

    setItems((prev) =>
      prev.map((it) => {
        if (!pauseIds.has(it.id)) return it;
        const pausedStages = Array.isArray(it.stages)
          ? it.stages.map((st) =>
              st.status === 'active'
                ? { ...st, status: 'paused' as const, detail: st.detail || 'Đã tạm dừng' }
                : st
            )
          : it.stages;
        return {
          ...it,
          status: 'paused',
          speedBytesPerSec: 0,
          stepLabel: 'Đã tạm dừng',
          stages: pausedStages,
        };
      })
    );
    setSchedulerTick((t) => t + 1);
  };

  const handleResumeAllPaused = () => {
    setItems((prev) =>
      prev.map((it) =>
        it.status === 'paused'
          ? {
              ...it,
              status: 'queued',
              error: undefined,
              stepLabel: 'Đang chờ tiếp tục...',
            }
          : it
      )
    );
    setSchedulerTick((t) => t + 1);
  };

  const handleRetryErrors = () => {
    setItems((prev) =>
      prev.map((it) =>
        it.status === 'error'
          ? { ...it, status: 'queued', progress: 0, error: undefined }
          : it
      )
    );
  };

  const handleToggleSelectVisible = (visibleIds: string[], selected: boolean) => {
    const idSet = new Set(visibleIds);
    setItems((prev) =>
      prev.map((it) => (idSet.has(it.id) ? { ...it, selected } : it))
    );
  };

  const handleToggleSelect = (id: string) => {
    setItems((prev) =>
      prev.map((it) => (it.id === id ? { ...it, selected: !it.selected } : it))
    );
  };

  const handleUpdateItemConfig = (
    id: string,
    qn: number,
    format: OutputFormat,
    watermark: WatermarkMode
  ) => {
    setItems((prev) =>
      prev.map((it) =>
        it.id === id
          ? {
              ...it,
              selectedQn: qn,
              selectedFormat: format,
              selectedWatermark: watermark,
              status: it.status === 'completed' ? 'idle' : it.status,
              progress: it.status === 'completed' ? 0 : it.progress,
            }
          : it
      )
    );
  };

  const handleRemoveItem = (id: string) => {
    const target = itemsRef.current.find((it) => it.id === id);
    const jobId = target?.jobId || activeJobIdsRef.current.get(id);

    const controller = itemAbortControllersRef.current.get(id);
    if (controller) {
      controller.abort();
      itemAbortControllersRef.current.delete(id);
    }
    activeJobSlotsRef.current.delete(id);
    activeJobIdsRef.current.delete(id);

    if (jobId) {
      fetch(`/api/bilibili/jobs/${jobId}/cancel`, { method: 'POST' }).catch(() => {});
    }
    setItems((prev) => prev.filter((it) => it.id !== id));
    setSchedulerTick((t) => t + 1);
  };

  const handleRemoveSelected = () => {
    const selectedTargets = itemsRef.current.filter((it) => it.selected);
    const removedJobIds: string[] = [];
    for (const it of selectedTargets) {
      const controller = itemAbortControllersRef.current.get(it.id);
      if (controller) {
        controller.abort();
        itemAbortControllersRef.current.delete(it.id);
      }
      activeJobSlotsRef.current.delete(it.id);
      const jobId = it.jobId || activeJobIdsRef.current.get(it.id);
      activeJobIdsRef.current.delete(it.id);
      if (jobId) removedJobIds.push(jobId);
    }
    cleanupServerJobs(removedJobIds);
    setItems((prev) => prev.filter((it) => !it.selected));
    setSchedulerTick((t) => t + 1);
  };

  const handleClearAll = () => {
    const removedJobIds = itemsRef.current
      .filter(
        (it) =>
          it.status !== 'downloading' &&
          it.status !== 'processing' &&
          it.status !== 'paused' &&
          Boolean(it.jobId)
      )
      .map((it) => it.jobId!);
    cleanupServerJobs(removedJobIds);
    setItems((prev) =>
      prev.filter(
        (it) =>
          it.status === 'downloading' ||
          it.status === 'processing' ||
          it.status === 'paused'
      )
    );
  };

  const handleSaveSingle = async (item: QueueVideoItem) => {
    if (!item.jobId) return;
    const fallbackTitle = (item.partTitle ? `${item.title} - ${item.partTitle}` : item.title)
      .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
      .trim();
    const cleanBvid = item.bvid?.replace(/^(?:bili_|yt_|fb_)/i, '') || '';
    const fallbackBase = cleanBvid
      ? `[${cleanBvid}]${fallbackTitle || 'video'}`
      : fallbackTitle || 'video';
    const targetName = item.fileName || `${fallbackBase}.${item.selectedFormat}`;
    await triggerBrowserFileDownload(item.id, item.jobId, targetName);
  };

  const handleDownloadZip = async () => {
    const completedJobIds = items
      .filter((it) => it.status === 'completed' && it.jobId)
      .map((it) => it.jobId!);

    if (completedJobIds.length === 0) return;

    try {
      const prepRes = await fetchWithNetworkRetry(
        '/api/bilibili/batch-zip/prepare',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jobIds: completedJobIds,
            folderName: subfolderName.trim() || 'BiliBatch_Downloads',
          }),
        },
        { retries: 2, baseDelayMs: 1000 }
      );

      if (!prepRes.ok) return;
      const prepData = await parseJsonSafe<{ zipId: string; zipName: string; zipSize: number }>(prepRes);
      const blob = await downloadBlobInChunks(
        `/api/bilibili/batch-zip/${prepData.zipId}`,
        prepData.zipSize,
        'application/zip'
      );
      if (!blob) return;

      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = prepData.zipName || `${(subfolderName.trim() || 'BiliBatch_Downloads').replace(/[<>:"/\\|?*]/g, '_')}.zip`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      fetch(`/api/bilibili/batch-zip/${prepData.zipId}/cleanup`, { method: 'POST' }).catch(() => {});
    } catch (err: any) {
      setInspectErrors([
        {
          url: 'ZIP',
          message: formatFriendlyFetchError(err, 'Không thể nén và tải tệp ZIP lúc này.'),
        },
      ]);
    }
  };

  const queuedSourceUrls = useMemo(() => new Set(items.map((it) => it.sourceUrl)), [items]);

  const handleAddTrendingVideosToQueue = useCallback(
    (videos: TrendingVideoItem[], startImmediately: boolean) => {
      if (!videos || videos.length === 0) return;
      const defaultQualities = RESOLUTION_PRESETS.filter((q) => q.qn !== 0);

      setItems((prev) => {
        const next = [...prev];
        const byUrl = new Map(next.map((it, idx) => [it.sourceUrl, idx]));

        for (const v of videos) {
          const existingIdx = byUrl.get(v.sourceUrl);
          if (existingIdx !== undefined) {
            if (startImmediately) {
              const cur = next[existingIdx];
              if (cur.status === 'idle' || cur.status === 'error') {
                next[existingIdx] = { ...cur, status: 'queued', progress: 0, error: undefined };
              }
            }
            continue;
          }

          const cleanBvid =
            v.platform === 'bilibili' ? v.id.replace(/^bili_/, '') : v.id;

          const activeLangLabel = batchLocalizationRef.current.enabled
            ? BATCH_DUB_LANGUAGES.find(
                (l) => l.code === batchLocalizationRef.current.targetLanguage
              )?.label.split(' (')[0] || 'Tiếng Việt'
            : 'Tiếng Việt';

          const newItem: QueueVideoItem = {
            id: `${v.id}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            platform: v.platform,
            bvid: cleanBvid,
            aid: 0,
            cid: 0,
            page: 1,
            totalPages: 1,
            title: v.translatedTitle || v.title,
            partTitle: '',
            author: v.author,
            duration: v.duration || 0,
            views: v.views,
            pubdate: v.pubdate,
            pic: v.pic,
            sourceUrl: v.sourceUrl,
            availableQualities: defaultQualities,
            selectedQn: globalQn,
            selectedFormat: globalFormat,
            selectedWatermark: v.platform === 'youtube' ? 'none' : globalWatermark,
            selected: true,
            status: startImmediately ? 'queued' : 'idle',
            progress: 0,
            ciMeta: {
              projectId: batchCiProjectIdRef.current || null,
              channelName: v.author || undefined,
              targetLanguage: activeLangLabel,
              subfolder: subfolderRef.current,
            },
          };
          next.push(newItem);
          byUrl.set(v.sourceUrl, next.length - 1);
        }

        return next;
      });
    },
    [globalQn, globalFormat, globalWatermark]
  );

  const [bookmarks, setBookmarks] = useState<TrendingVideoItem[]>(() => {
    try {
      const raw = localStorage.getItem('gaconpro_trending_bookmarks_v1');
      return raw ? (JSON.parse(raw) as TrendingVideoItem[]) : [];
    } catch {
      return [];
    }
  });

  useEffect(() => {
    try {
      localStorage.setItem('gaconpro_trending_bookmarks_v1', JSON.stringify(bookmarks));
    } catch {
      // ignore
    }
  }, [bookmarks]);

  const bookmarkIds = useMemo(() => new Set(bookmarks.map((b) => b.id)), [bookmarks]);

  const handleToggleBookmark = useCallback((video: TrendingVideoItem) => {
    setBookmarks((prev) => {
      if (prev.some((b) => b.id === video.id)) {
        return prev.filter((b) => b.id !== video.id);
      }
      return [video, ...prev];
    });
  }, []);

  const handleChangeTab = useCallback(
    (tab: Exclude<AppNavTab, 'search'>) => {
      setActiveTab(tab);
      if (tab === 'trending') setMountedDiscovery(true);
      if (tab === 'studio') setMountedStudio(true);
      if (tab === 'ci_re') setMountedCiRe(true);
      if (tab === 'video_to_video') setMountedVideoToVideo(true);
      if (tab === 'copywriter') setMountedCopywriter(true);
      if (tab === 'channel_intelligence') setMountedChannelIntelligence(true);
      if (tab === 'command_center') setMountedCommandCenter(true);
      if (tab === 'production_monitor') setMountedProductionMonitor(true);
      if (tab === 'settings') fetchCapabilities();
      if (tab === 'update') checkSystemUpdate();
    },
    [fetchCapabilities, checkSystemUpdate]
  );

  const handleApplyPreset = useCallback(
    (preset: 'default' | 'bilibili_series' | 'shorts_clean' | 'cn_dub_vi') => {
      if (preset === 'default') {
        setGlobalQn(0);
        setGlobalFormat('mp4');
        setGlobalWatermark('auto');
      } else if (preset === 'bilibili_series') {
        setGlobalQn(80);
        setGlobalFormat('mp4');
        setGlobalWatermark('none');
      } else if (preset === 'shorts_clean') {
        setGlobalQn(0);
        setGlobalFormat('mp4');
        setGlobalWatermark('auto');
        handleSaveVideoTransform({ speed: 1.05, mirror: 'horizontal', zoomPercent: 108 });
      } else if (preset === 'cn_dub_vi') {
        setGlobalQn(0);
        setGlobalFormat('mp4');
        setGlobalWatermark('auto');
        handleSaveBatchLocalization({
          ...batchLocalizationRef.current,
          enabled: true,
          removeChineseSub: true,
          subRemoveMode: 'auto_detect',
          targetLanguage: 'vi',
          burnNewSubtitles: true,
        });
      }
    },
    []
  );

  const handleQuickSearch = useCallback(
    (rawQuery: string) => {
      const q = rawQuery.trim();
      if (!q) return;
      const isDirectVideoLink =
        /https?:\/\//i.test(q) ||
        /^(BV[1-9A-HJ-NP-Za-km-z]{10}|av\d+)$/i.test(q) ||
        /\.(com|tv|be|watch|cn)\//i.test(q);
      if (isDirectVideoLink) {
        setActiveTab('download');
        handleInspect([q]);
      } else {
        setMountedDiscovery(true);
        setActiveTab('trending');
        setSearchQueryRequest({ query: q, nonce: Date.now() });
      }
    },
    [globalQn, globalFormat, globalWatermark, sessdata, ytCookies]
  );

  const handleOpenDerivativeStudio = useCallback((videos: TrendingVideoItem[], query = '') => {
    if (!videos || videos.length === 0) return;
    setMountedStudio(true);
    setStudioIncoming({ videos, query, nonce: Date.now() });
    setActiveTab('studio');
  }, []);

  const handleOpenCi07Target = useCallback(
    (projectId?: string | null, contentId?: string | null) => {
      setMountedChannelIntelligence(true);
      setActiveTab('channel_intelligence');
      setCiExternalNavRequest({
        screen: 'CI-07',
        projectId: projectId || null,
        contentId: contentId || null,
        nonce: Date.now(),
      });
    },
    []
  );

  const handleIngestOrOpenCi07 = useCallback(
    async (item: QueueVideoItem) => {
      if (item.ciContentId) {
        handleOpenCi07Target(item.ciMeta?.projectId || null, item.ciContentId);
        return;
      }
      if (!item.jobId) return;
      setItems((prev) =>
        prev.map((it) =>
          it.id === item.id ? { ...it, ciIngestStatus: 'analyzing', ciIngestError: undefined } : it
        )
      );
      try {
        const createdItem = await ingestDownloadJobToCiContent({
          jobId: item.jobId,
          fileName: item.fileName,
          projectId: item.ciMeta?.projectId ?? (batchCiProjectIdRef.current || null),
          sourceUrl: item.sourceUrl,
          rawTitle: item.partTitle ? `${item.title} - ${item.partTitle}` : item.title,
          channelName: item.ciMeta?.channelName || item.author,
          targetLanguage: item.ciMeta?.targetLanguage || 'Tiếng Việt',
        });
        setItems((prev) =>
          prev.map((it) =>
            it.id === item.id
              ? {
                  ...it,
                  ciIngestStatus: 'done',
                  ciContentId: createdItem.id,
                  ciIngestError: undefined,
                }
              : it
          )
        );
        window.dispatchEvent(new CustomEvent('ci:content-ingested', { detail: createdItem }));
        handleOpenCi07Target(createdItem.projectId || null, createdItem.id);
      } catch (err: any) {
        setItems((prev) =>
          prev.map((it) =>
            it.id === item.id
              ? {
                  ...it,
                  ciIngestStatus: 'error',
                  ciIngestError: err?.message || 'Không thể đưa vào CI-07',
                }
              : it
          )
        );
      }
    },
    [handleOpenCi07Target]
  );

  const handleToggleCiReAutoEdit = useCallback((id: string) => {
    setItems((prev) =>
      prev.map((it) =>
        it.id === id ? { ...it, ciReAutoEdit: !it.ciReAutoEdit } : it
      )
    );
  }, []);

  const handleBulkToggleCiReAutoEdit = useCallback((ids: string[]) => {
    const idSet = new Set(ids);
    setItems((prev) => {
      const targetItems = prev.filter((it) => idSet.has(it.id));
      const allEnabled = targetItems.length > 0 && targetItems.every((it) => it.ciReAutoEdit);
      return prev.map((it) =>
        idSet.has(it.id) ? { ...it, ciReAutoEdit: !allEnabled } : it
      );
    });
  }, []);

  const handleOpenCiReFromQueue = useCallback((item: QueueVideoItem) => {
    setMountedCiRe(true);
    setActiveTab('ci_re');
    if (item.ciReProjectId) {
      setCiReIncomingRequest({
        projectId: item.ciReProjectId,
        nonce: Date.now(),
      });
    } else if (item.jobId) {
      setCiReIncomingRequest({
        jobId: item.jobId,
        title: item.partTitle ? `${item.title} - ${item.partTitle}` : item.title,
        nonce: Date.now(),
      });
    } else if (item.ciContentId) {
      setCiReIncomingRequest({
        contentId: item.ciContentId,
        title: item.title,
        nonce: Date.now(),
      });
    }
  }, []);

  const handleOpenCiReExternal = useCallback(
    (payload: { projectId?: string | null; jobId?: string | null; contentId?: string | null; title?: string }) => {
      setMountedCiRe(true);
      setActiveTab('ci_re');
      setCiReIncomingRequest({ ...payload, nonce: Date.now() });
    },
    []
  );

  const handleSidebarBatchAction = useCallback(() => {
    if (activeTab === 'studio') {
      const studioBtn = document.getElementById('btn-studio-render-primary') as HTMLButtonElement | null;
      if (studioBtn && !studioBtn.disabled) {
        studioBtn.click();
        return;
      }
    }
    setActiveTab('download');
    handleStartAll();
  }, [activeTab]);

  const isAnyDownloading = items.some(
    (it) =>
      it.status === 'queued' ||
      it.status === 'downloading' ||
      it.status === 'processing'
  );

  const configuredCookiesCount = useMemo(
    () => COOKIE_SITES.filter((site) => Boolean(perSiteCookies[site.id]?.trim())).length,
    [perSiteCookies]
  );

  const completedCount = useMemo(
    () => items.filter((it) => it.status === 'completed').length,
    [items]
  );

  const pendingDownloadCount = useMemo(
    () => items.filter((it) => it.status === 'idle' || it.status === 'error').length,
    [items]
  );

  const activeThreadsCount = useMemo(
    () =>
      items.filter(
        (it) => it.status === 'downloading' || it.status === 'processing' || it.status === 'queued'
      ).length,
    [items]
  );

  const activeSpeedBytes = useMemo(
    () =>
      items
        .filter((it) => it.status === 'downloading')
        .reduce((sum, it) => sum + (it.speedBytesPerSec || 0), 0),
    [items]
  );

  const successRateLabel = useMemo(() => {
    if (items.length === 0) return '100%';
    const finishedOrErr = items.filter(
      (it) => it.status === 'completed' || it.status === 'error'
    ).length;
    if (finishedOrErr === 0) return '100%';
    const pct = Math.round((completedCount / finishedOrErr) * 1000) / 10;
    return `${pct}%`;
  }, [items, completedCount]);

  const ffmpegReady = capabilities?.localTools?.ffmpeg?.available ?? true;
  const speedDisplay = activeSpeedBytes > 0 ? formatSpeed(activeSpeedBytes) : isAnyDownloading ? 'Đang kết nối...' : '0 B/s';
  const transformActive =
    videoTransform.speed !== 1 ||
    videoTransform.mirror !== 'none' ||
    videoTransform.zoomPercent !== 100;

  const appVersion = updateStatus?.localVersion || APP_VERSION;

  return (
    <div id="top" className="min-h-screen flex flex-col lg:flex-row">
      <Sidebar
        activeTab={activeTab}
        onSelectTab={handleChangeTab}
        queueCount={items.length}
        trendingCount={trendingCount}
        configuredCookiesCount={configuredCookiesCount}
        updateAvailable={Boolean(updateStatus?.supported && updateStatus?.hasUpdate)}
        subfolderName={subfolderName}
        capabilities={capabilities}
        appVersion={appVersion}
        onRunBatchAction={handleSidebarBatchAction}
        activeProductionProgressPct={(() => {
          const sessions = coordLive.state?.sessions || [];
          const active =
            sessions.find((s) => s.sessionId === coordLive.state?.activeSessionId) || sessions[0];
          if (!active || active.tasks.length === 0) return undefined;
          const done = active.tasks.filter((t) => t.status === 'HOAN_THANH').length;
          return Math.round((done / active.tasks.length) * 100);
        })()}
        activeProductionRunning={Boolean(
          (coordLive.state?.sessions || []).some((s) => s.status === 'DANG_CHAY')
        )}
        openIncidentsCount={(coordLive.state?.sessions || []).reduce(
          (acc, s) => acc + s.tasks.filter((t) => t.status === 'LOI').length,
          0
        )}
        collapsed={sidebarCollapsed}
        onToggleCollapse={handleToggleSidebarCollapse}
      />

      <div className="flex-1 flex flex-col min-w-0">
        <TopBar
          darkMode={darkMode}
          onToggleDark={() => setDarkMode((d) => !d)}
          onQuickSearch={handleQuickSearch}
          onOpenHealth={() => handleChangeTab('settings')}
          onDownloadAll={() => {
            setActiveTab('download');
            handleStartAll();
          }}
          pendingDownloadCount={pendingDownloadCount}
          isDownloading={isAnyDownloading}
          configuredCookiesCount={configuredCookiesCount}
          ffmpegReady={ffmpegReady}
        />

        <main className="flex-1 w-full max-w-[1680px] mx-auto p-3 sm:p-5 space-y-5">
          {/* VIEW 1: TẢI HÀNG LOẠT */}
          <div className={activeTab === 'download' ? 'space-y-5' : 'hidden'}>
            {/* 4 Live KPI Cards + Sparklines */}
            <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3.5">
              <div className="glass-card rounded-2xl p-4 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wider">
                    Tốc độ tải hiện tại
                  </div>
                  <div className="text-xl sm:text-2xl font-extrabold font-display text-slate-900 dark:text-white mt-1 truncate">
                    {speedDisplay}
                  </div>
                  <div className="text-[11px] text-emerald-600 dark:text-emerald-400 mt-0.5 truncate">
                    ● {activeThreadsCount} luồng hoạt động (tối đa {concurrency})
                  </div>
                </div>
                <svg className="w-20 h-10 text-emerald-500 dark:text-emerald-400 shrink-0" viewBox="0 0 80 40" fill="none">
                  <path d="M2 32 L18 24 L32 28 L48 14 L62 18 L78 6" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </div>

              <div className="glass-card rounded-2xl p-4 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wider">
                    Tỷ lệ hoàn tất &amp; Cookie
                  </div>
                  <div className="text-xl sm:text-2xl font-extrabold font-display text-slate-900 dark:text-white mt-1">
                    {successRateLabel}
                  </div>
                  <div className="text-[11px] text-cyan-600 dark:text-cyan-300 mt-0.5 truncate">
                    ● Cookie {configuredCookiesCount}/{COOKIE_SITES.length} nền tảng sẵn sàng
                  </div>
                </div>
                <svg className="w-20 h-10 text-cyan-500 dark:text-cyan-400 shrink-0" viewBox="0 0 80 40" fill="none">
                  <path d="M2 28 L16 26 L30 18 L45 21 L60 11 L78 9" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </div>

              <div className="glass-card rounded-2xl p-4 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wider">
                    Tổng lô hiện tại
                  </div>
                  <div className="text-xl sm:text-2xl font-extrabold font-display text-slate-900 dark:text-white mt-1">
                    {items.length} mục
                  </div>
                  <div className="text-[11px] text-violet-600 dark:text-violet-300 mt-0.5 truncate">
                    Đã xong {completedCount}/{items.length} • Chờ {pendingDownloadCount}
                  </div>
                </div>
                <svg className="w-20 h-10 text-violet-500 dark:text-violet-400 shrink-0" viewBox="0 0 80 40" fill="none">
                  <path d="M2 34 L20 29 L36 22 L52 25 L66 13 L78 8" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </div>

              <div className="glass-card rounded-2xl p-4 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wider">
                    Xử lý FFmpeg &amp; Lồng tiếng
                  </div>
                  <div className="text-xl sm:text-2xl font-extrabold font-display text-slate-900 dark:text-white mt-1 truncate">
                    {batchLocalization.enabled
                      ? `Dub ${
                          BATCH_DUB_LANGUAGES.find(
                            (l) => l.code === batchLocalization.targetLanguage
                          )?.short || batchLocalization.targetLanguage.toUpperCase()
                        } + Sub`
                      : customLogo.enabled && customLogo.dataUrl
                      ? 'Logo + Stream'
                      : transformActive
                      ? 'Biến đổi bật'
                      : 'Auto Clean'}
                  </div>
                  <div className="text-[11px] text-amber-600 dark:text-amber-300 mt-0.5 truncate">
                    {batchLocalization.enabled
                      ? `${batchLocalization.removeChineseSub && batchLocalization.subRemoveMode !== 'none' ? 'Xóa sub Trung · ' : ''}Giọng ${
                          batchLocalization.voiceEngine === 'vieneu'
                            ? batchLocalization.vieneuVoiceId
                              ? `VieNeu (${batchLocalization.vieneuVoiceId})`
                              : 'VieNeu-TTS'
                            : batchLocalization.voiceName
                        }`
                      : `${globalFormat.toUpperCase()} · ${videoTransform.speed}x · Zoom ${videoTransform.zoomPercent}%`}
                  </div>
                </div>
                <svg className="w-20 h-10 text-amber-500 dark:text-amber-300 shrink-0" viewBox="0 0 80 40" fill="none">
                  <path d="M2 24 L18 30 L34 16 L50 19 L64 12 L78 14" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </div>
            </div>

            {/* Row 1: 35/65 Side-by-Side Workspace (BatchInputPanel + GlobalConfigBar) */}
            <div className="grid grid-cols-1 lg:grid-cols-[35fr_65fr] gap-4 items-stretch">
              <div className="min-w-0 flex">
                <BatchInputPanel
                  isInspecting={isInspecting}
                  inspectErrors={inspectErrors}
                  onInspect={handleInspect}
                  onClearErrors={() => setInspectErrors([])}
                />
              </div>

              <div className="min-w-0 flex">
                <GlobalConfigBar
                  globalQn={globalQn}
                  globalFormat={globalFormat}
                  globalWatermark={globalWatermark}
                  concurrency={concurrency}
                  autoSave={autoSave}
                  folderName={folderName}
                  subfolderName={subfolderName}
                  folderNotice={folderNotice}
                  hasItems={items.length > 0}
                  customLogo={customLogo}
                  videoTransform={videoTransform}
                  batchLocalization={batchLocalization}
                  onOpenLogoModal={() => setIsLogoModalOpen(true)}
                  onToggleCustomLogo={handleToggleCustomLogo}
                  onOpenTransformModal={() => setIsTransformModalOpen(true)}
                  onChangeVideoTransform={handleSaveVideoTransform}
                  onResetTransform={handleResetTransform}
                  onOpenLocalizationModal={() => setIsLocalizationModalOpen(true)}
                  onChangeBatchLocalization={handleSaveBatchLocalization}
                  onToggleLocalization={handleToggleBatchLocalization}
                  onApplyPreset={handleApplyPreset}
                  onChangeGlobalQn={setGlobalQn}
                  onChangeGlobalFormat={setGlobalFormat}
                  onChangeGlobalWatermark={setGlobalWatermark}
                  onChangeConcurrency={setConcurrency}
                  onToggleAutoSave={handleToggleAutoSave}
                  onChangeSubfolderName={handleChangeSubfolderName}
                  onPickFolder={handlePickFolder}
                  onClearFolder={handleClearFolder}
                  onApplyToAll={handleApplyToAll}
                  ciProjects={ciProjects}
                  batchCiProjectId={batchCiProjectId}
                  onChangeBatchCiProjectId={setBatchCiProjectId}
                />
              </div>
            </div>

            {/* Row 2: Full-Width Queue Table with Inline Per-Stage Progress */}
            <div className="w-full">
              <QueueTable
                items={items}
                onToggleSelectVisible={handleToggleSelectVisible}
                onToggleSelect={handleToggleSelect}
                onUpdateItemConfig={handleUpdateItemConfig}
                onStartSingle={handleStartSingle}
                onPauseItem={handlePauseItem}
                onResumeItem={handleResumeItem}
                onPauseAllActive={handlePauseAllActive}
                onResumeAllPaused={handleResumeAllPaused}
                onRemoveItem={handleRemoveItem}
                onRemoveSelected={handleRemoveSelected}
                onStartSelected={handleStartSelected}
                onRetryErrors={handleRetryErrors}
                onClearAll={handleClearAll}
                onSaveSingle={handleSaveSingle}
                onDownloadZip={handleDownloadZip}
                onPushToStudio={handleOpenDerivativeStudio}
                onOpenCi07={handleOpenCi07Target}
                onIngestToCi07={handleIngestOrOpenCi07}
                onToggleCiReAutoEdit={handleToggleCiReAutoEdit}
                onBulkToggleCiReAutoEdit={handleBulkToggleCiReAutoEdit}
                onOpenCiRe={handleOpenCiReFromQueue}
                customLogo={customLogo}
                videoTransform={videoTransform}
                batchLocalization={batchLocalization}
              />
            </div>
          </div>

          {/* VIEW 2: XU HƯỚNG & TÌM VIDEO GỘP */}
          {mountedDiscovery && (
            <div className={activeTab === 'trending' ? 'block' : 'hidden'}>
              <DiscoveryPanel
                sessdata={sessdata}
                ytCookies={ytCookies}
                externalQueryRequest={searchQueryRequest}
                queuedSourceUrls={queuedSourceUrls}
                bookmarks={bookmarks}
                bookmarkIds={bookmarkIds}
                onToggleBookmark={handleToggleBookmark}
                onAddVideosToQueue={handleAddTrendingVideosToQueue}
                onOpenCookieModal={() => handleChangeTab('settings')}
                onOpenDerivativeStudio={handleOpenDerivativeStudio}
                onTrendingCountChange={setTrendingCount}
              />
            </div>
          )}

          {/* VIEW 3: STUDIO AI PHÁI SINH */}
          {mountedStudio && (
            <div className={activeTab === 'studio' ? 'block' : 'hidden'}>
              <StudioPanel
                incomingVideos={studioIncoming.videos}
                incomingQuery={studioIncoming.query}
                incomingNonce={studioIncoming.nonce}
                sessdata={sessdata}
                ytCookies={ytCookies}
                studioDefaults={studioDefaults}
                onOpenSettings={() => handleChangeTab('settings')}
                onOpenCommandCenter={() => handleChangeTab('command_center')}
              />
            </div>
          )}

          {/* VIEW 3C-2: CI-RE · AI AUTO RE-EDITOR */}
          {mountedCiRe && (
            <div className={activeTab === 'ci_re' ? 'block' : 'hidden'}>
              <CiRePanel
                sessdata={sessdata}
                ytCookies={ytCookies}
                defaultCustomLogo={customLogo}
                incomingRequest={ciReIncomingRequest}
                onClearIncoming={() => setCiReIncomingRequest(null)}
              />
            </div>
          )}

          {/* VIEW 3D: VIDEO TO VIDEO (ĐỘC LẬP) */}
          {mountedVideoToVideo && (
            <div className={activeTab === 'video_to_video' ? 'block' : 'hidden'}>
              <MotionTransferPanel onOpenSettings={() => handleChangeTab('settings')} />
            </div>
          )}

          {/* VIEW 3E: SÁNG TẠO TIÊU ĐỀ, MÔ TẢ & HASHTAG */}
          {mountedCopywriter && (
            <div className={activeTab === 'copywriter' ? 'block' : 'hidden'}>
              <VideoCopywriterPanel
                queueVideos={items}
                onOpenSettings={() => handleChangeTab('settings')}
              />
            </div>
          )}

          {/* VIEW 3F: AI CHANNEL INTELLIGENCE (V1.0) */}
          {mountedChannelIntelligence && (
            <div className={activeTab === 'channel_intelligence' ? 'block' : 'hidden'}>
              <ChannelIntelligenceWorkspace
                onOpenGlobalSettings={() => handleChangeTab('settings')}
                onOpenStudioWithIdea={(ideaPrompt) => {
                  setMountedStudio(true);
                  setStudioIncoming({ videos: [], query: ideaPrompt, nonce: Date.now() });
                  setActiveTab('studio');
                }}
                externalNavRequest={ciExternalNavRequest}
                onClearExternalNav={() => setCiExternalNavRequest(null)}
                batchDownloadBridge={{
                  queueItems: items,
                  isInspecting,
                  globalQn,
                  globalFormat,
                  globalWatermark,
                  concurrency,
                  autoSave,
                  folderName,
                  subfolderName,
                  folderNotice,
                  customLogo,
                  videoTransform,
                  batchLocalization,
                  onChangeQn: setGlobalQn,
                  onChangeFormat: setGlobalFormat,
                  onChangeWatermark: setGlobalWatermark,
                  onChangeConcurrency: setConcurrency,
                  onToggleAutoSave: handleToggleAutoSave,
                  onChangeSubfolder: handleChangeSubfolderName,
                  onPickFolder: handlePickFolder,
                  onClearFolder: handleClearFolder,
                  onOpenLogoModal: () => setIsLogoModalOpen(true),
                  onToggleCustomLogo: handleToggleCustomLogo,
                  onChangeVideoTransform: handleSaveVideoTransform,
                  onResetTransform: handleResetTransform,
                  onChangeBatchLocalization: handleSaveBatchLocalization,
                  onToggleLocalization: handleToggleBatchLocalization,
                  onBatchDownloadUrls: handleBatchDownloadFromChannel,
                  onStartSingle: handleStartSingle,
                  onPauseItem: handlePauseItem,
                  onResumeItem: handleResumeItem,
                  onOpenDownloadTab: () => handleChangeTab('download'),
                  onOpenCiRe: handleOpenCiReExternal,
                }}
              />
            </div>
          )}

          {/* VIEW 3B: PHÒNG ĐIỀU HÀNH AI MUSE */}
          {mountedCommandCenter && (
            <div className={activeTab === 'command_center' ? 'block' : 'hidden'}>
              <CommandCenterPanel
                onOpenSettings={() => handleChangeTab('settings')}
                onOpenProductionMonitor={() => handleChangeTab('production_monitor')}
                isActiveTab={activeTab === 'command_center'}
                liveState={ccLive.state}
                setLiveState={ccLive.setState}
                liveLoading={ccLive.loading}
                sseConnected={ccLive.sseConnected}
                onRefreshLive={ccLive.refreshState}
                externalSubTabRequest={ccSubTabRequest}
              />
            </div>
          )}

          {/* VIEW 3C: PHIÊN SẢN XUẤT (PRODUCTION MONITOR) */}
          {mountedProductionMonitor && (
            <div className={activeTab === 'production_monitor' ? 'block' : 'hidden'}>
              <ProductionMonitorPanel
                state={ccLive.state}
                setState={ccLive.setState}
                loading={ccLive.loading}
                sseConnected={ccLive.sseConnected}
                onRefresh={ccLive.refreshState}
                onOpenCommandCenter={(subTab) => {
                  setCcSubTabRequest({ subTab: subTab || 'overview', nonce: Date.now() });
                  handleChangeTab('command_center');
                }}
              />
            </div>
          )}

          {/* VIEW 4: CẤU HÌNH HỆ THỐNG */}
          {activeTab === 'settings' && (
            <SettingsPanel
              perSiteCookies={perSiteCookies}
              studioDefaults={studioDefaults}
              onSaveSiteCookie={handleSaveSiteCookie}
              onSaveAllCookies={persistPerSiteCookies}
              onUpdateStudioDefaults={handleUpdateStudioDefaults}
            />
          )}

          {/* VIEW 5: CẬP NHẬT HỆ THỐNG */}
          {activeTab === 'update' && (
            <UpdatePanel
              status={updateStatus}
              isChecking={isCheckingUpdate}
              isUpdating={isApplyingUpdate}
              isConnecting={isConnectingGithub}
              isRestarting={isServerRestarting}
              updateError={updateError}
              canForceReset={updateCanForceReset}
              updateSuccessMsg={updateSuccessMsg}
              onCheckNow={checkSystemUpdate}
              onApplyUpdate={() => handleApplyUpdate(false)}
              onForceUpdate={() => handleApplyUpdate(true)}
              onConnectGithub={handleConnectGithub}
            />
          )}
        </main>

        <footer className="border-t border-slate-200/80 dark:border-slate-400/15 py-5 px-6 text-xs text-slate-500 dark:text-slate-400">
          <div className="max-w-[1680px] mx-auto flex flex-wrap items-center justify-between gap-4">
            <span>GaConPro V{appVersion} · Hỗ Trợ Phần Mềm : Zalo Đỗ Oanh 08.2626.8282</span>
            <div className="flex items-center gap-3">
              <span>Hỗ trợ MP4, MKV, WEBM, MP3, M4A · Xử lý ghép luồng bằng FFmpeg</span>
              <button
                type="button"
                onClick={handleOpenUpdateModal}
                className="text-violet-600 dark:text-violet-300 hover:underline font-medium cursor-pointer"
              >
                Kiểm tra bản cập nhật
              </button>
            </div>
          </div>
        </footer>
      </div>

      <CustomLogoModal
        isOpen={isLogoModalOpen}
        config={customLogo}
        onSave={handleSaveCustomLogo}
        onClose={() => setIsLogoModalOpen(false)}
      />

      <VideoTransformModal
        isOpen={isTransformModalOpen}
        config={videoTransform}
        onSave={handleSaveVideoTransform}
        onClose={() => setIsTransformModalOpen(false)}
      />

      <BatchLocalizationModal
        isOpen={isLocalizationModalOpen}
        config={batchLocalization}
        onSave={handleSaveBatchLocalization}
        onClose={() => setIsLocalizationModalOpen(false)}
      />

      <UpdateModal
        isOpen={isUpdateModalOpen}
        status={updateStatus}
        isChecking={isCheckingUpdate}
        isUpdating={isApplyingUpdate}
        isConnecting={isConnectingGithub}
        isRestarting={isServerRestarting}
        updateError={updateError}
        canForceReset={updateCanForceReset}
        updateSuccessMsg={updateSuccessMsg}
        onCheckNow={checkSystemUpdate}
        onApplyUpdate={() => handleApplyUpdate(false)}
        onForceUpdate={() => handleApplyUpdate(true)}
        onConnectGithub={handleConnectGithub}
        onClose={() => setIsUpdateModalOpen(false)}
      />
    </div>
  );
}
