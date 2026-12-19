import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Bookmark,
  BookmarkCheck,
  BookmarkPlus,
  Brain,
  CheckCircle2,
  Clapperboard,
  Download,
  ExternalLink,
  FolderOpen,
  FolderPlus,
  GitCompare,
  Image as ImageIcon,
  Languages,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Scissors,
  Search,
  SearchCheck,
  Send,
  Sliders,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import type {
  CiChannelComparisonResult,
  CiContentItem,
  CiProject,
  CiReferenceChannel,
  CiSignalVideo,
  CiVideoFolder,
} from '../../types/channelIntelligence';
import {
  BATCH_DUB_LANGUAGES,
  OUTPUT_FORMATS,
  RESOLUTION_PRESETS,
  WATERMARK_PRESETS,
  type OutputFormat,
  type QueueVideoItem,
  type WatermarkMode,
} from '../../types/bilibili';
import {
  addCiReferenceVideo,
  analyzeCiChannel,
  ciApiFetch,
  compareCiChannels,
  deleteCiVideoFolderApi,
  fetchCiContentItems,
  fetchCiProjects,
  fetchCiReferenceChannels,
  fetchCiVideoFolders,
  fetchFullCiChannelVideosApi,
  saveCiVideoFolderApi,
  updateCiVideoFolderApi,
} from '../../lib/channelIntelligenceDb';
import {
  buildDownloadedLookupIndexes,
  DOWNLOADED_HISTORY_EVENT,
  loadDownloadedHistory,
  resolveVideoDownloadStatus,
  type DownloadedVideoRecord,
} from '../../utils/downloadHistory';
import type { CiBatchDownloadBridge } from './ChannelIntelligenceWorkspace';
import { VideoTransformEditor } from '../VideoTransformModal';
import { BatchLocalizationEditor } from '../BatchLocalizationModal';

interface ChannelAnalyzerViewProps {
  initialChannelId?: string | null;
  onClearInitialChannel?: () => void;
  onOpenStudioWithIdea: (ideaPrompt: string, projectName: string) => void;
  onOpenContentLibrary?: (projectId?: string | null, contentId?: string | null) => void;
  onDataChanged: () => void;
  batchDownloadBridge?: CiBatchDownloadBridge;
}

type AnalyzerTabId =
  | 'overview'
  | 'videos'
  | 'folders'
  | 'positioning'
  | 'cadence'
  | 'hooks'
  | 'swot'
  | 'revenue'
  | 'compare';

function formatNum(n?: number | null): string {
  if (n === null || n === undefined || !Number.isFinite(n) || n <= 0) return '—';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

function formatDuration(sec?: number): string {
  if (!sec || !Number.isFinite(sec)) return '—';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.round(sec % 60);
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function sanitizeFolderSlug(name: string): string {
  return name
    .replace(/[\\/:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60);
}

function normalizeChannelUrl(url?: string | null): string {
  return (url || '').trim().replace(/\/+$/, '').toLowerCase();
}

function resolveChannelSavedProjectId(
  channel: CiReferenceChannel | null,
  folderList: CiVideoFolder[],
  validProjectIds?: Set<string>
): string {
  if (!channel) return '';
  const chUrl = normalizeChannelUrl(channel.channelUrl);
  const matchingFolders = folderList
    .filter((f) => {
      if (!f.projectId) return false;
      if (validProjectIds && !validProjectIds.has(f.projectId)) return false;
      if (f.sourceChannelId && f.sourceChannelId === channel.id) return true;
      if (chUrl && f.sourceChannelUrl && normalizeChannelUrl(f.sourceChannelUrl) === chUrl) {
        return true;
      }
      return false;
    })
    .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));

  const latestFolder = matchingFolders[0];
  const channelProj =
    channel.projectId && (!validProjectIds || validProjectIds.has(channel.projectId))
      ? channel.projectId
      : '';

  if (latestFolder?.projectId) {
    if (channelProj && (channel.updatedAt || '') > (latestFolder.updatedAt || '')) {
      return channelProj;
    }
    return latestFolder.projectId;
  }

  return channelProj;
}

function findMatchingQueueItem(
  queueItems: QueueVideoItem[],
  videoUrl: string,
  videoId?: string
): QueueVideoItem | undefined {
  const normUrl = videoUrl.trim().toLowerCase();
  for (let i = queueItems.length - 1; i >= 0; i -= 1) {
    const q = queueItems[i];
    if (q.sourceUrl && q.sourceUrl.trim().toLowerCase() === normUrl) return q;
    if (videoId && q.bvid && q.bvid.toLowerCase() === videoId.toLowerCase()) return q;
    if (videoId && q.sourceUrl && q.sourceUrl.includes(videoId)) return q;
  }
  return undefined;
}

export const ChannelAnalyzerView: React.FC<ChannelAnalyzerViewProps> = ({
  initialChannelId,
  onClearInitialChannel,
  onOpenStudioWithIdea,
  onOpenContentLibrary,
  onDataChanged,
  batchDownloadBridge,
}) => {
  const [channels, setChannels] = useState<CiReferenceChannel[]>([]);
  const [projects, setProjects] = useState<CiProject[]>([]);
  const [folders, setFolders] = useState<CiVideoFolder[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<AnalyzerTabId>('videos');
  const [compareIds, setCompareIds] = useState<string[]>([]);
  const [comparison, setComparison] = useState<CiChannelComparisonResult | null>(null);

  const [loading, setLoading] = useState(true);
  const [analyzing, setAnalyzing] = useState(false);
  const [fetchingMoreVideos, setFetchingMoreVideos] = useState(false);
  const [comparing, setComparing] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  // Channel Analyzer Form
  const [channelUrl, setChannelUrl] = useState('');
  const [market, setMarket] = useState('Việt Nam / Quốc tế');
  const [initialMaxVideos, setInitialMaxVideos] = useState<number>(50);
  const [userContextNotes, setUserContextNotes] = useState('');
  const [memoryProjectId, setMemoryProjectId] = useState('');
  const [pushingMemory, setPushingMemory] = useState(false);
  const [savingVideoId, setSavingVideoId] = useState<string | null>(null);

  // Channel Videos Filter / Sort / Selection
  const [videoSearch, setVideoSearch] = useState('');
  const [videoFormatFilter, setVideoFormatFilter] = useState<'all' | 'shorts' | 'long'>('all');
  const [videoDownloadFilter, setVideoDownloadFilter] = useState<'all' | 'undownloaded' | 'downloaded'>('all');
  const [videoSort, setVideoSort] = useState<'default' | 'views' | 'outlier' | 'duration'>('default');
  const [selectedVideoUrls, setSelectedVideoUrls] = useState<string[]>([]);
  const [ciReMarkedUrls, setCiReMarkedUrls] = useState<string[]>([]);
  const [batchCiReAutoEdit, setBatchCiReAutoEdit] = useState(false);
  const [scanLimit, setScanLimit] = useState<number>(100);
  const [downloadingBatch, setDownloadingBatch] = useState(false);
  const [localSubfolder, setLocalSubfolder] = useState('');
  const [batchTargetProjectId, setBatchTargetProjectId] = useState('');
  const [activeBatchConfigPanel, setActiveBatchConfigPanel] = useState<
    'none' | 'output' | 'transform' | 'localization'
  >('none');

  // Downloaded video notice & duplicate protection
  const [downloadedHistory, setDownloadedHistory] = useState<DownloadedVideoRecord[]>(() =>
    loadDownloadedHistory()
  );
  const [ciContentItems, setCiContentItems] = useState<CiContentItem[]>([]);
  const [showDownloadedNotice, setShowDownloadedNotice] = useState<boolean>(() => {
    try {
      return localStorage.getItem('ci_show_downloaded_notice') !== '0';
    } catch {
      return true;
    }
  });
  const [duplicateDownloadPrompt, setDuplicateDownloadPrompt] = useState<{
    urls: string[];
    skippedUrls: string[];
    duplicateCount: number;
    duplicateTitles: string[];
    subfolderLabel?: string;
    openTab?: boolean;
    explicitProjectId?: string | null;
    explicitChannelName?: string;
  } | null>(null);

  // Save to Folder / Project Modal
  const [showSaveFolderModal, setShowSaveFolderModal] = useState(false);
  const [saveFolderMode, setSaveFolderMode] = useState<'new' | 'existing'>('new');
  const [targetFolderId, setTargetFolderId] = useState('');
  const [newFolderName, setNewFolderName] = useState('');
  const [newFolderDesc, setNewFolderDesc] = useState('');
  const [newFolderProjectId, setNewFolderProjectId] = useState('');
  const [savingFolder, setSavingFolder] = useState(false);

  // Saved Folders Browser
  const [folderFilterProject, setFolderFilterProject] = useState('all');
  const [folderSearch, setFolderSearch] = useState('');
  const [activeFolderId, setActiveFolderId] = useState<string | null>(null);
  const [selectedFolderVideoUrls, setSelectedFolderVideoUrls] = useState<string[]>([]);

  // Revenue tab local simulator
  const [simViews, setSimViews] = useState<number>(100000);
  const [simRpmBase, setSimRpmBase] = useState<number>(1.0);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [chList, projRes, folderList, contentRes] = await Promise.all([
        fetchCiReferenceChannels(),
        fetchCiProjects({ page: 1, pageSize: 100 }),
        fetchCiVideoFolders(),
        fetchCiContentItems().catch(() => ({ items: [] as CiContentItem[] })),
      ]);
      setChannels(chList);
      setProjects(projRes.data || []);
      setFolders(folderList);
      setCiContentItems(contentRes.items || []);
      setSelectedId((prev) => prev || chList[0]?.id || null);
      setActiveFolderId((prev) => prev || folderList[0]?.id || null);
    } catch (err: any) {
      setError(err?.message || 'Không thể tải danh sách kênh đã phân tích.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  useEffect(() => {
    try {
      localStorage.setItem('ci_show_downloaded_notice', showDownloadedNotice ? '1' : '0');
    } catch {
      // ignore
    }
  }, [showDownloadedNotice]);

  useEffect(() => {
    const onHistoryUpdated = () => {
      setDownloadedHistory(loadDownloadedHistory());
    };
    const onCiIngested = (ev: Event) => {
      const created = (ev as CustomEvent<CiContentItem>).detail;
      if (created?.id) {
        setCiContentItems((prev) => [created, ...prev.filter((c) => c.id !== created.id)]);
      }
      setDownloadedHistory(loadDownloadedHistory());
    };
    window.addEventListener(DOWNLOADED_HISTORY_EVENT, onHistoryUpdated);
    window.addEventListener('ci:content-ingested', onCiIngested);
    return () => {
      window.removeEventListener(DOWNLOADED_HISTORY_EVENT, onHistoryUpdated);
      window.removeEventListener('ci:content-ingested', onCiIngested);
    };
  }, []);

  useEffect(() => {
    if (!initialChannelId) return;
    setSelectedId(initialChannelId);
    if (!channels.some((c) => c.id === initialChannelId)) {
      void loadData();
    }
    onClearInitialChannel?.();
  }, [initialChannelId, channels, loadData, onClearInitialChannel]);

  const selectedChannel = useMemo(
    () => channels.find((c) => c.id === selectedId) || channels[0] || null,
    [channels, selectedId]
  );

  const validProjectIds = useMemo(() => new Set(projects.map((p) => p.id)), [projects]);

  const selectedChannelSavedProjectId = useMemo(
    () => resolveChannelSavedProjectId(selectedChannel, folders, validProjectIds),
    [selectedChannel, folders, validProjectIds]
  );

  const downloadLookupIndexes = useMemo(
    () =>
      buildDownloadedLookupIndexes({
        queueItems: batchDownloadBridge?.queueItems,
        history: downloadedHistory,
        ciItems: ciContentItems,
      }),
    [batchDownloadBridge?.queueItems, downloadedHistory, ciContentItems]
  );

  const getVideoDownloadStatus = useCallback(
    (url: string, videoId?: string) =>
      resolveVideoDownloadStatus(url, videoId, downloadLookupIndexes),
    [downloadLookupIndexes]
  );

  useEffect(() => {
    if (selectedChannel) {
      setSimViews(selectedChannel.revenueEstimate.eligibleMonetizedViews || 100000);
      setSimRpmBase(selectedChannel.revenueEstimate.rpmBaseUsd || 1.0);
      setSelectedVideoUrls([]);
      setDuplicateDownloadPrompt(null);
      setLocalSubfolder(sanitizeFolderSlug(selectedChannel.channelName));
    }
  }, [selectedChannel?.id]);

  useEffect(() => {
    if (selectedChannel) {
      setBatchTargetProjectId(selectedChannelSavedProjectId);
      setMemoryProjectId(selectedChannelSavedProjectId);
    } else {
      setBatchTargetProjectId('');
      setMemoryProjectId('');
    }
  }, [selectedChannel?.id, selectedChannelSavedProjectId]);

  const channelDownloadStats = useMemo(() => {
    const videos = selectedChannel?.sampledVideos || [];
    let downloadedCount = 0;
    for (const v of videos) {
      if (getVideoDownloadStatus(v.url, v.id).isDownloaded) downloadedCount += 1;
    }
    return {
      total: videos.length,
      downloadedCount,
      undownloadedCount: Math.max(0, videos.length - downloadedCount),
    };
  }, [selectedChannel, getVideoDownloadStatus]);

  const filteredChannelVideos = useMemo(() => {
    if (!selectedChannel) return [];
    const q = videoSearch.trim().toLowerCase();
    const median = selectedChannel.observedMetrics.medianViews || 1;
    let list = [...(selectedChannel.sampledVideos || [])];

    if (videoFormatFilter === 'shorts') {
      list = list.filter(
        (v) => (typeof v.durationSec === 'number' && v.durationSec > 0 && v.durationSec <= 65) || /\/shorts\//i.test(v.url)
      );
    } else if (videoFormatFilter === 'long') {
      list = list.filter(
        (v) => !(typeof v.durationSec === 'number' && v.durationSec > 0 && v.durationSec <= 65) && !/\/shorts\//i.test(v.url)
      );
    }

    if (videoDownloadFilter === 'downloaded') {
      list = list.filter((v) => getVideoDownloadStatus(v.url, v.id).isDownloaded);
    } else if (videoDownloadFilter === 'undownloaded') {
      list = list.filter((v) => !getVideoDownloadStatus(v.url, v.id).isDownloaded);
    }

    if (q) {
      list = list.filter((v) => v.title.toLowerCase().includes(q));
    }

    if (videoSort === 'views') {
      list.sort((a, b) => (b.views || 0) - (a.views || 0));
    } else if (videoSort === 'outlier') {
      list.sort((a, b) => (b.views || 0) / median - (a.views || 0) / median);
    } else if (videoSort === 'duration') {
      list.sort((a, b) => (b.durationSec || 0) - (a.durationSec || 0));
    }
    return list;
  }, [
    selectedChannel,
    videoSearch,
    videoFormatFilter,
    videoDownloadFilter,
    videoSort,
    getVideoDownloadStatus,
  ]);

  const filteredFolders = useMemo(() => {
    const q = folderSearch.trim().toLowerCase();
    return folders.filter((f) => {
      if (folderFilterProject !== 'all') {
        if (folderFilterProject === 'unassigned' && f.projectId) return false;
        if (folderFilterProject !== 'unassigned' && f.projectId !== folderFilterProject) return false;
      }
      if (q) {
        const hay = `${f.name} ${f.description} ${f.sourceChannelName}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [folders, folderFilterProject, folderSearch]);

  const activeFolder = useMemo(
    () => filteredFolders.find((f) => f.id === activeFolderId) || filteredFolders[0] || null,
    [filteredFolders, activeFolderId]
  );

  const projectNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projects) map.set(p.id, p.name);
    return map;
  }, [projects]);

  const handleAnalyze = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!channelUrl.trim()) {
      setError('Vui lòng dán liên kết kênh YouTube, TikTok, Facebook hoặc Bilibili.');
      return;
    }
    setError('');
    setNotice('');
    setAnalyzing(true);
    try {
      const ch = await analyzeCiChannel({
        channelUrl: channelUrl.trim(),
        market,
        userContextNotes: userContextNotes.trim() || undefined,
        saveToLibrary: true,
        maxVideos: initialMaxVideos,
      });
      setChannels((prev) => [ch, ...prev]);
      setSelectedId(ch.id);
      setActiveTab('videos');
      setChannelUrl('');
      setUserContextNotes('');
      setNotice(
        `Đã phân tích "${ch.channelName}" và thu thập ${ch.sampledVideos.length} video · Tổng điểm ${ch.scoreBreakdown.overallScore}/100.`
      );
      onDataChanged();
    } catch (err: any) {
      setError(err?.message || 'Lỗi khi phân tích kênh.');
    } finally {
      setAnalyzing(false);
    }
  };

  const handleFetchMoreVideos = async () => {
    if (!selectedChannel) return;
    setError('');
    setNotice('');
    setFetchingMoreVideos(true);
    try {
      const updated = await fetchFullCiChannelVideosApi(selectedChannel.id, scanLimit);
      setChannels((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
      setNotice(
        `Đã quét lại kênh "${updated.channelName}": hiện có ${updated.sampledVideos.length} video sẵn sàng tải hoặc lưu thư mục.`
      );
      onDataChanged();
    } catch (err: any) {
      setError(err?.message || 'Không thể quét thêm video của kênh này.');
    } finally {
      setFetchingMoreVideos(false);
    }
  };

  const toggleVideoUrlSelection = (url: string) => {
    setSelectedVideoUrls((prev) =>
      prev.includes(url) ? prev.filter((u) => u !== url) : [...prev, url]
    );
  };

  const handleSelectAllFiltered = () => {
    setSelectedVideoUrls(filteredChannelVideos.map((v) => v.url));
  };

  const handleSelectUndownloadedFiltered = () => {
    const urls = filteredChannelVideos
      .filter((v) => !getVideoDownloadStatus(v.url, v.id).isDownloaded)
      .map((v) => v.url);
    setSelectedVideoUrls(urls);
  };

  const handleSelectTop10Views = () => {
    const top10 = [...filteredChannelVideos]
      .sort((a, b) => (b.views || 0) - (a.views || 0))
      .slice(0, 10)
      .map((v) => v.url);
    setSelectedVideoUrls(top10);
  };

  const handleBatchDownloadVideos = async (
    urls: string[],
    subfolderLabel?: string,
    openTab = false,
    explicitProjectId?: string | null,
    explicitChannelName?: string,
    forceSkipDuplicateCheck = false
  ) => {
    if (!batchDownloadBridge) {
      setError('Bộ tải hàng loạt chưa được kết nối.');
      return;
    }
    if (urls.length === 0) {
      setError('Vui lòng tick chọn ít nhất 1 video cần tải.');
      return;
    }

    if (!forceSkipDuplicateCheck && showDownloadedNotice) {
      const videoMetaMap = new Map<string, { id?: string; title?: string }>();
      for (const v of selectedChannel?.sampledVideos || []) {
        videoMetaMap.set(v.url, { id: v.id, title: v.title });
      }
      for (const v of activeFolder?.videos || []) {
        if (!videoMetaMap.has(v.url)) {
          videoMetaMap.set(v.url, { id: v.id, title: v.title });
        }
      }
      const duplicateUrls: string[] = [];
      const duplicateTitles: string[] = [];
      const undownloadedUrls: string[] = [];

      for (const u of urls) {
        const meta = videoMetaMap.get(u);
        const st = getVideoDownloadStatus(u, meta?.id);
        if (st.isDownloaded) {
          duplicateUrls.push(u);
          if (meta?.title) duplicateTitles.push(meta.title);
        } else {
          undownloadedUrls.push(u);
        }
      }

      if (duplicateUrls.length > 0) {
        setDuplicateDownloadPrompt({
          urls,
          skippedUrls: undownloadedUrls,
          duplicateCount: duplicateUrls.length,
          duplicateTitles: duplicateTitles.slice(0, 3),
          subfolderLabel,
          openTab,
          explicitProjectId,
          explicitChannelName,
        });
        return;
      }
    }

    setDuplicateDownloadPrompt(null);
    setError('');
    setNotice('');
    setDownloadingBatch(true);
    try {
      const targetSub = sanitizeFolderSlug(subfolderLabel || localSubfolder || selectedChannel?.channelName || '');
      const resolvedProjectId =
        explicitProjectId !== undefined ? explicitProjectId : batchTargetProjectId || null;
      const targetLangCode = batchDownloadBridge.batchLocalization.enabled
        ? batchDownloadBridge.batchLocalization.targetLanguage
        : 'vi';
      const targetLangMeta = BATCH_DUB_LANGUAGES.find((l) => l.code === targetLangCode);
      const result = await batchDownloadBridge.onBatchDownloadUrls(urls, {
        subfolder: targetSub || undefined,
        projectId: resolvedProjectId,
        channelName: explicitChannelName || selectedChannel?.channelName || undefined,
        targetLanguage: targetLangMeta ? targetLangMeta.label.split(' (')[0] : 'Tiếng Việt',
        autoStart: true,
        openDownloadTab: openTab,
        ciReAutoEdit: batchCiReAutoEdit || undefined,
        ciReAutoEditUrls: ciReMarkedUrls.length > 0 ? ciReMarkedUrls : undefined,
      });
      if (result.addedCount > 0) {
        const projLabel = resolvedProjectId ? projectNameMap.get(resolvedProjectId) : null;
        setNotice(
          `Đã đưa ${result.addedCount} video vào hàng đợi tải tự động${targetSub ? ` (thư mục: ${targetSub})` : ''}${
            projLabel ? ` · Dự án CI-07: ${projLabel}` : ''
          }${
            result.errorCount > 0 ? ` · ${result.errorCount} link lỗi` : ''
          }${
            batchCiReAutoEdit || urls.some((u) => ciReMarkedUrls.includes(u))
              ? ' · Video đánh dấu Kéo+AI sẽ tải gốc sạch (bỏ qua Sub·Dịch·Lồng tiếng, logo & biến đổi khung hình) để xử lý cuối trong CI-RE'
              : ''
          } — sau khi tải xong sẽ tự động phân tích nội dung vào CI-07.`
        );
      } else {
        setError('Không thể phân tích link để tải. Kiểm tra Cookie nền tảng trong Cấu hình chung.');
      }
    } catch (err: any) {
      setError(err?.message || 'Lỗi khi gửi video vào hàng đợi tải hàng loạt.');
    } finally {
      setDownloadingBatch(false);
    }
  };

  const openSaveFolderDialog = () => {
    if (!selectedChannel) return;
    if (selectedVideoUrls.length === 0 && filteredChannelVideos.length === 0) {
      setError('Kênh chưa có video nào để lưu vào thư mục.');
      return;
    }
    setNewFolderName(`${selectedChannel.channelName} - Nguồn ý tưởng`);
    setNewFolderDesc(`Danh sách video từ kênh ${selectedChannel.channelName} (${selectedChannel.platform.toUpperCase()})`);
    setNewFolderProjectId(selectedChannelSavedProjectId);
    setSaveFolderMode('new');
    if (folders.length > 0 && !targetFolderId) {
      setTargetFolderId(folders[0].id);
    }
    setShowSaveFolderModal(true);
  };

  const syncChannelProjectMeta = async (channelId: string, projectId: string | null) => {
    try {
      const res = await ciApiFetch<CiReferenceChannel>(
        `/channels/${encodeURIComponent(channelId)}`,
        {
          method: 'PATCH',
          body: JSON.stringify({ projectId }),
        }
      );
      if (res.data) {
        setChannels((prev) => prev.map((c) => (c.id === channelId ? res.data! : c)));
      }
    } catch {
      // Keep UI responsive even if secondary channel-project sync fails
    }
  };

  const handleConfirmSaveFolder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedChannel) return;
    const videosToSave =
      selectedVideoUrls.length > 0
        ? selectedChannel.sampledVideos.filter((v) => selectedVideoUrls.includes(v.url))
        : filteredChannelVideos;
    if (videosToSave.length === 0) {
      setError('Không có video nào để lưu.');
      return;
    }

    const existingTargetFolder =
      saveFolderMode === 'existing'
        ? folders.find((f) => f.id === targetFolderId) || null
        : null;
    const folderProjectIdToSave =
      saveFolderMode === 'existing'
        ? existingTargetFolder?.projectId || null
        : newFolderProjectId || null;

    setSavingFolder(true);
    setError('');
    try {
      const saved = await saveCiVideoFolderApi({
        folderId: saveFolderMode === 'existing' ? targetFolderId : null,
        name: saveFolderMode === 'new' ? newFolderName.trim() : undefined,
        description: newFolderDesc.trim() || undefined,
        projectId: folderProjectIdToSave,
        sourceChannelId: selectedChannel.id,
        sourceChannelName: selectedChannel.channelName,
        sourceChannelUrl: selectedChannel.channelUrl,
        platform: selectedChannel.platform,
        videos: videosToSave,
      });
      setFolders((prev) => [saved, ...prev.filter((f) => f.id !== saved.id)]);
      setActiveFolderId(saved.id);
      if (saveFolderMode === 'new' || saved.projectId) {
        const syncedProjectId = saved.projectId || null;
        setMemoryProjectId(syncedProjectId || '');
        setBatchTargetProjectId(syncedProjectId || '');
        void syncChannelProjectMeta(selectedChannel.id, syncedProjectId);
      }
      setShowSaveFolderModal(false);
      setNotice(
        `Đã lưu ${videosToSave.length} video vào thư mục "${saved.name}" (tổng ${saved.videos.length} video).`
      );
      onDataChanged();
    } catch (err: any) {
      setError(err?.message || 'Không thể lưu danh sách video vào thư mục.');
    } finally {
      setSavingFolder(false);
    }
  };

  const handleAssignFolderProject = async (folderId: string, projectId: string) => {
    try {
      const updated = await updateCiVideoFolderApi(folderId, {
        projectId: projectId || null,
      });
      setFolders((prev) => prev.map((f) => (f.id === folderId ? updated : f)));
      const updatedUrl = normalizeChannelUrl(updated.sourceChannelUrl);
      const matchingChannels = channels.filter(
        (c) =>
          (updated.sourceChannelId && c.id === updated.sourceChannelId) ||
          (updatedUrl && normalizeChannelUrl(c.channelUrl) === updatedUrl)
      );
      for (const ch of matchingChannels) {
        void syncChannelProjectMeta(ch.id, projectId || null);
      }
      if (
        selectedChannel &&
        ((updated.sourceChannelId && selectedChannel.id === updated.sourceChannelId) ||
          (updatedUrl && normalizeChannelUrl(selectedChannel.channelUrl) === updatedUrl))
      ) {
        setMemoryProjectId(projectId);
        setBatchTargetProjectId(projectId);
      }
      setNotice(`Đã cập nhật dự án cho thư mục "${updated.name}".`);
    } catch (err: any) {
      setError(err?.message || 'Không thể cập nhật dự án cho thư mục.');
    }
  };

  const handleRemoveVideoFromFolder = async (folderId: string, videoUrl: string) => {
    try {
      const updated = await updateCiVideoFolderApi(folderId, { removeVideoUrl: videoUrl });
      setFolders((prev) => prev.map((f) => (f.id === folderId ? updated : f)));
      setSelectedFolderVideoUrls((prev) => prev.filter((u) => u !== videoUrl));
    } catch (err: any) {
      setError(err?.message || 'Không thể xóa video khỏi thư mục.');
    }
  };

  const handleDeleteFolder = async (folderId: string) => {
    try {
      await deleteCiVideoFolderApi(folderId);
      setFolders((prev) => prev.filter((f) => f.id !== folderId));
      if (activeFolderId === folderId) setActiveFolderId(null);
      setNotice('Đã xóa thư mục video.');
    } catch (err: any) {
      setError(err?.message || 'Không thể xóa thư mục.');
    }
  };

  const toggleCompareId = (id: string) => {
    setCompareIds((prev) => {
      if (prev.includes(id)) return prev.filter((x) => x !== id);
      if (prev.length >= 10) return prev;
      return [...prev, id];
    });
  };

  const handleRunCompare = async () => {
    if (compareIds.length < 2) {
      setError('Hãy tick chọn ít nhất 2 kênh (tối đa 10 kênh) ở cột bên trái để so sánh.');
      return;
    }
    setError('');
    setComparing(true);
    try {
      const res = await compareCiChannels(compareIds);
      setComparison(res);
      setActiveTab('compare');
    } catch (err: any) {
      setError(err?.message || 'Không thể chạy so sánh đa kênh.');
    } finally {
      setComparing(false);
    }
  };

  const handleToggleLibrary = async (ch: CiReferenceChannel) => {
    try {
      const res = await ciApiFetch<CiReferenceChannel>(`/channels/${encodeURIComponent(ch.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ savedToLibrary: !ch.savedToLibrary }),
      });
      if (res.data) {
        setChannels((prev) => prev.map((c) => (c.id === ch.id ? res.data! : c)));
      }
    } catch (err: any) {
      setError(err?.message || 'Không thể cập nhật trạng thái thư viện.');
    }
  };

  const handleDeleteChannel = async (id: string) => {
    try {
      await ciApiFetch(`/channels/${encodeURIComponent(id)}`, { method: 'DELETE' });
      setChannels((prev) => prev.filter((c) => c.id !== id));
      setCompareIds((prev) => prev.filter((x) => x !== id));
      if (selectedId === id) setSelectedId(null);
      onDataChanged();
    } catch (err: any) {
      setError(err?.message || 'Không thể xóa kênh.');
    }
  };

  const handleChangeChannelProject = async (nextProjectId: string) => {
    setMemoryProjectId(nextProjectId);
    setBatchTargetProjectId(nextProjectId);
    if (!selectedChannel) return;
    try {
      const res = await ciApiFetch<CiReferenceChannel>(
        `/channels/${encodeURIComponent(selectedChannel.id)}`,
        {
          method: 'PATCH',
          body: JSON.stringify({ projectId: nextProjectId || null }),
        }
      );
      if (res.data) {
        setChannels((prev) => prev.map((c) => (c.id === selectedChannel.id ? res.data! : c)));
      }
    } catch (err: any) {
      setError(err?.message || 'Không thể cập nhật dự án cho kênh.');
    }
  };

  const handlePushMemory = async () => {
    if (!selectedChannel || !memoryProjectId) return;
    setPushingMemory(true);
    setError('');
    setNotice('');
    try {
      await ciApiFetch(`/channels/${encodeURIComponent(selectedChannel.id)}/push-memory`, {
        method: 'POST',
        body: JSON.stringify({ projectId: memoryProjectId }),
      });
      setNotice('Đã ghi phân tích kênh vào Trí nhớ tham khảo (reference_memory) của dự án.');
    } catch (err: any) {
      setError(err?.message || 'Không thể ghi vào trí nhớ dự án.');
    } finally {
      setPushingMemory(false);
    }
  };

  const handleSaveSampleVideo = async (video: CiSignalVideo) => {
    if (!selectedChannel) return;
    setSavingVideoId(video.id);
    setError('');
    setNotice('');
    try {
      await addCiReferenceVideo({
        videoUrl: video.url,
        title: video.title,
        channelName: selectedChannel.channelName,
        channelId: selectedChannel.id,
        views: video.views,
        durationSec: video.durationSec,
        thumbnailUrl: video.thumbnailUrl,
        publishedAt: video.publishedAt,
        tags: [selectedChannel.platform, selectedChannel.channelName],
        notes: `Video mẫu từ phân tích kênh ${selectedChannel.channelName}.`,
      });
      setNotice(`Đã lưu "${video.title.slice(0, 60)}" vào Thư viện tham khảo.`);
    } catch (err: any) {
      setError(err?.message || 'Không thể lưu video mẫu.');
    } finally {
      setSavingVideoId(null);
    }
  };

  const comparedChannels = useMemo(
    () => channels.filter((c) => compareIds.includes(c.id)),
    [channels, compareIds]
  );

  const analyzerTabs: { id: AnalyzerTabId; label: string }[] = [
    { id: 'videos', label: `Video kênh & Tải (${selectedChannel?.sampledVideos.length || 0})` },
    { id: 'folders', label: `Thư mục đã lưu (${folders.length})` },
    { id: 'overview', label: 'Tổng quan & Điểm' },
    { id: 'positioning', label: 'Chủ đề & Định vị' },
    { id: 'cadence', label: 'Tần suất & Định dạng' },
    { id: 'hooks', label: 'Hook & Cấu trúc' },
    { id: 'swot', label: 'Mạnh / Yếu / Cơ hội' },
    { id: 'revenue', label: 'Ước tính doanh thu' },
    { id: 'compare', label: `So sánh (${compareIds.length})` },
  ];

  const queueItems = batchDownloadBridge?.queueItems || [];

  return (
    <div className="space-y-4">
      {/* Top Channel Analyzer Input Form */}
      <form
        onSubmit={handleAnalyze}
        className="glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 p-4 sm:p-5 space-y-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="font-display text-base font-bold text-slate-900 dark:text-white">
              Phân tích kênh, Quét danh sách video &amp; Tải hàng loạt
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Dán link kênh để AI chấm điểm 6 tiêu chí, tự động lấy danh sách video của kênh, tải hàng loạt hoặc lưu vào thư mục/dự án riêng.
            </p>
          </div>

          <button
            type="button"
            disabled={compareIds.length < 2 || comparing}
            onClick={() => void handleRunCompare()}
            className="px-3.5 py-2 rounded-xl bg-slate-100 dark:bg-[#0c1021]/90 hover:bg-cyan-500/15 border border-slate-200 dark:border-slate-400/20 hover:border-cyan-500/40 disabled:opacity-45 text-slate-700 dark:text-slate-200 text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap cursor-pointer transition"
          >
            {comparing ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <GitCompare className="w-3.5 h-3.5" />
            )}
            <span>So sánh {compareIds.length} kênh</span>
          </button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-12 gap-3">
          <div className="md:col-span-5">
            <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1">
              Liên kết kênh công khai (YouTube / TikTok / Facebook / Bilibili)
            </label>
            <input
              type="text"
              value={channelUrl}
              onChange={(e) => setChannelUrl(e.target.value)}
              placeholder="https://www.youtube.com/@handle/videos, space.bilibili.com/... hoặc link kênh..."
              className="w-full px-3 py-2 rounded-xl text-sm bg-white/90 dark:bg-[#0c1021]/90 border border-slate-200 dark:border-slate-700/80 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-violet-500/40"
            />
          </div>

          <div className="md:col-span-2">
            <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1">
              Số video quét
            </label>
            <select
              value={initialMaxVideos}
              onChange={(e) => setInitialMaxVideos(Number(e.target.value))}
              className="w-full px-3 py-2 rounded-xl text-sm bg-white/90 dark:bg-[#0c1021]/90 border border-slate-200 dark:border-slate-700/80 text-slate-900 dark:text-white"
            >
              <option value={30}>30 video mới nhất</option>
              <option value={50}>50 video mới nhất</option>
              <option value={100}>100 video mới nhất</option>
              <option value={200}>200 video (tối đa)</option>
            </select>
          </div>

          <div className="md:col-span-2">
            <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1">
              Thị trường
            </label>
            <select
              value={market}
              onChange={(e) => setMarket(e.target.value)}
              className="w-full px-3 py-2 rounded-xl text-sm bg-white/90 dark:bg-[#0c1021]/90 border border-slate-200 dark:border-slate-700/80 text-slate-900 dark:text-white"
            >
              <option value="Việt Nam">Việt Nam</option>
              <option value="Hoa Kỳ (US)">Hoa Kỳ (US)</option>
              <option value="Việt Nam / Quốc tế">Việt Nam / Quốc tế</option>
              <option value="Toàn cầu (EN)">Toàn cầu (EN)</option>
            </select>
          </div>

          <div className="md:col-span-3 flex items-end gap-2">
            <input
              type="text"
              value={userContextNotes}
              onChange={(e) => setUserContextNotes(e.target.value)}
              placeholder="Ghi chú (tùy chọn)"
              className="flex-1 min-w-0 px-3 py-2 rounded-xl text-sm bg-white/90 dark:bg-[#0c1021]/90 border border-slate-200 dark:border-slate-700/80 text-slate-900 dark:text-white"
            />
            <button
              type="submit"
              disabled={analyzing}
              className="py-2 px-4 rounded-xl bg-cyan-500/18 hover:bg-cyan-500/28 border border-cyan-500/45 disabled:opacity-60 text-cyan-800 dark:text-cyan-100 text-sm font-semibold flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 transition cursor-pointer"
            >
              {analyzing ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <SearchCheck className="w-4 h-4" />
              )}
              <span>{analyzing ? 'Đang quét...' : 'Phân tích'}</span>
            </button>
          </div>
        </div>

        {error && (
          <div className="text-xs text-rose-700 dark:text-rose-300 bg-rose-500/10 border border-rose-500/25 rounded-xl px-3.5 py-2">
            {error}
          </div>
        )}
        {notice && (
          <div className="text-xs text-emerald-700 dark:text-emerald-300 bg-emerald-500/10 border border-emerald-500/25 rounded-xl px-3.5 py-2">
            {notice}
          </div>
        )}
      </form>

      {/* Main Split Workspace */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
        {/* Left Sidebar: Analyzed Channels */}
        <div className="lg:col-span-3 glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-200/80 dark:border-slate-400/15 flex items-center justify-between">
            <h3 className="text-sm font-bold text-slate-900 dark:text-white">
              Kênh đã phân tích ({channels.length})
            </h3>
            <span className="text-[11px] text-slate-500 dark:text-slate-400">Tick so sánh</span>
          </div>

          {loading ? (
            <div className="p-6 text-center text-xs text-slate-500 dark:text-slate-400">
              Đang tải danh sách kênh...
            </div>
          ) : channels.length === 0 ? (
            <div className="p-6 text-center space-y-2 text-xs text-slate-500 dark:text-slate-400">
              <SearchCheck className="w-7 h-7 mx-auto text-slate-400" />
              <p>Dán link kênh ở trên để bắt đầu phân tích và quét danh sách video.</p>
            </div>
          ) : (
            <div className="divide-y divide-slate-200/60 dark:divide-slate-400/10 max-h-[720px] overflow-y-auto">
              {channels.map((ch) => {
                const active = selectedChannel?.id === ch.id;
                const checked = compareIds.includes(ch.id);
                return (
                  <div
                    key={ch.id}
                    onClick={() => setSelectedId(ch.id)}
                    className={`p-3 cursor-pointer transition-colors flex items-start gap-2.5 ${
                      active
                        ? 'bg-violet-500/10 dark:bg-violet-500/20'
                        : 'hover:bg-slate-100/70 dark:hover:bg-white/[0.03]'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onClick={(e) => e.stopPropagation()}
                      onChange={() => toggleCompareId(ch.id)}
                      aria-label={`Chọn so sánh ${ch.channelName}`}
                      className="mt-1 rounded border-slate-300 dark:border-slate-600 text-violet-600 focus:ring-violet-500 cursor-pointer"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="text-sm font-semibold text-slate-900 dark:text-white truncate">
                        {ch.channelName}
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 flex flex-wrap items-center gap-1.5">
                        <span className="uppercase">{ch.platform}</span>
                        <span>·</span>
                        <span className="font-mono tabular-nums font-semibold text-violet-600 dark:text-violet-300">
                          {ch.scoreBreakdown.overallScore}/100
                        </span>
                        <span>·</span>
                        <span className="font-mono tabular-nums">
                          {ch.sampledVideos.length} video
                        </span>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleDeleteChannel(ch.id);
                      }}
                      title="Xóa kênh"
                      className="p-1 text-slate-400 hover:text-rose-500 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Right Detail & Videos Viewport */}
        <div className="lg:col-span-9 space-y-4">
          {!selectedChannel && activeTab !== 'compare' && activeTab !== 'folders' ? (
            <div className="glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 p-10 text-center space-y-3">
              <p className="text-sm text-slate-500 dark:text-slate-400">
                Chọn một kênh bên trái hoặc dán link kênh mới ở trên để xem danh sách video, tải hàng loạt và phân tích AI.
              </p>
              {folders.length > 0 && (
                <button
                  type="button"
                  onClick={() => setActiveTab('folders')}
                  className="px-4 py-2 rounded-xl bg-slate-100 dark:bg-[#0c1021]/90 hover:bg-slate-200/80 dark:hover:bg-white/10 border border-slate-200 dark:border-slate-400/20 text-slate-700 dark:text-slate-200 text-xs font-semibold inline-flex items-center gap-1.5 transition cursor-pointer"
                >
                  <FolderOpen className="w-3.5 h-3.5" />
                  <span>Xem {folders.length} thư mục video đã lưu</span>
                </button>
              )}
            </div>
          ) : (
            <div className="glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 overflow-hidden">
              {/* Channel Header */}
              {selectedChannel && (
                <div className="p-4 sm:p-5 border-b border-slate-200/80 dark:border-slate-400/15 flex flex-wrap items-start justify-between gap-4">
                  <div className="space-y-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="font-display text-lg font-bold text-slate-900 dark:text-white truncate">
                        {selectedChannel.channelName}
                      </h3>
                      <a
                        href={selectedChannel.channelUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-xs text-violet-600 dark:text-cyan-400 hover:underline inline-flex items-center gap-1"
                      >
                        <span>Mở kênh</span>
                        <ExternalLink className="w-3 h-3" />
                      </a>
                    </div>
                    <div className="text-xs text-slate-500 dark:text-slate-400 flex flex-wrap items-center gap-2">
                      <span className="uppercase font-medium">{selectedChannel.platform}</span>
                      <span>·</span>
                      <span className="font-mono tabular-nums">
                        {selectedChannel.sampledVideos.length} video đã lấy
                      </span>
                      <span>·</span>
                      <span className="font-mono tabular-nums">
                        Điểm {selectedChannel.scoreBreakdown.overallScore}/100
                      </span>
                      <span>·</span>
                      <span className="font-mono tabular-nums">
                        Sub {formatNum(selectedChannel.subscriberCount)}
                      </span>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void handleToggleLibrary(selectedChannel)}
                      className={`px-3 py-1.5 rounded-xl text-xs font-semibold inline-flex items-center gap-1.5 border cursor-pointer transition ${
                        selectedChannel.savedToLibrary
                          ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/35'
                          : 'bg-slate-100/80 dark:bg-white/5 text-slate-700 dark:text-slate-200 border-slate-200 dark:border-white/10'
                      }`}
                    >
                      {selectedChannel.savedToLibrary ? (
                        <BookmarkCheck className="w-3.5 h-3.5" />
                      ) : (
                        <Bookmark className="w-3.5 h-3.5" />
                      )}
                      <span>{selectedChannel.savedToLibrary ? 'Đã lưu mẫu' : 'Lưu thư viện mẫu'}</span>
                    </button>

                    {projects.length > 0 && (
                      <div className="flex items-center gap-1.5">
                        <select
                          value={memoryProjectId}
                          onChange={(e) => void handleChangeChannelProject(e.target.value)}
                          title="Dự án của kênh (tự động đồng bộ theo Lưu thư mục)"
                          className="px-2.5 py-1.5 rounded-xl text-xs bg-white/90 dark:bg-[#0c1021]/90 border border-slate-200 dark:border-slate-700/80 text-slate-900 dark:text-white max-w-[220px]"
                        >
                          <option value="">Chưa gắn dự án</option>
                          {projects.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.name}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          disabled={pushingMemory || !memoryProjectId}
                          onClick={() => void handlePushMemory()}
                          title={
                            !memoryProjectId
                              ? 'Hãy chọn dự án trước khi Ghi Trí nhớ'
                              : 'Ghi phân tích kênh vào Trí nhớ dự án'
                          }
                          className="px-3 py-1.5 rounded-xl bg-violet-500/15 hover:bg-violet-500/25 disabled:opacity-45 border border-violet-400/35 text-violet-700 dark:text-violet-200 text-xs font-semibold inline-flex items-center gap-1 whitespace-nowrap transition cursor-pointer"
                        >
                          <Brain className="w-3.5 h-3.5" />
                          <span>Ghi Trí nhớ</span>
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* Clean Sub-Tabs Bar */}
              <div className="px-4 py-2 border-b border-slate-200/80 dark:border-slate-400/15 overflow-x-auto bg-slate-50/70 dark:bg-[#0c1021]/60">
                <div className="flex items-center gap-1 min-w-max">
                  {analyzerTabs.map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => setActiveTab(t.id)}
                      className={`px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors whitespace-nowrap cursor-pointer ${
                        activeTab === t.id
                          ? 'bg-white dark:bg-[#192244] text-slate-900 dark:text-white border-slate-200 dark:border-violet-400/35 shadow-sm'
                          : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                      }`}
                    >
                      {t.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Tab Content */}
              <div className="p-4 sm:p-5 space-y-4">
                {/* TAB: CHANNEL VIDEO LIST + INLINE BATCH DOWNLOAD + SAVE TO FOLDER */}
                {activeTab === 'videos' && selectedChannel && (
                  <div className="space-y-4">
                    {/* Inline Batch Download & Folder Action Bar */}
                    <div className="rounded-xl bg-slate-50/90 dark:bg-white/[0.03] border border-slate-200/80 dark:border-slate-400/15 p-3.5 space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2 text-xs">
                          <span className="font-semibold text-slate-900 dark:text-white">
                            Tải hàng loạt trực tiếp ({selectedVideoUrls.length} đã chọn)
                          </span>
                          <span className="text-slate-400">·</span>
                          <span className="text-slate-500 dark:text-slate-400">
                            Trung vị kênh: <strong className="font-mono tabular-nums text-slate-800 dark:text-slate-200">{formatNum(selectedChannel.observedMetrics.medianViews)}</strong> views
                          </span>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5">
                          {(() => {
                            const ingestedList = (selectedChannel.sampledVideos || [])
                              .map((v) =>
                                batchDownloadBridge
                                  ? findMatchingQueueItem(
                                      batchDownloadBridge.queueItems,
                                      v.url,
                                      v.id
                                    )
                                  : undefined
                              )
                              .filter((q): q is QueueVideoItem => Boolean(q?.ciContentId));
                            if (ingestedList.length === 0 || !onOpenContentLibrary) return null;
                            const latest = ingestedList[ingestedList.length - 1];
                            return (
                              <button
                                type="button"
                                onClick={() =>
                                  onOpenContentLibrary(
                                    latest.ciMeta?.projectId || null,
                                    latest.ciContentId
                                  )
                                }
                                className="px-2.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer transition whitespace-nowrap"
                              >
                                <Send className="w-3.5 h-3.5" />
                                <span>Mở CI-07 ({ingestedList.length} video sẵn sàng đăng)</span>
                              </button>
                            );
                          })()}
                          <select
                            value={scanLimit}
                            onChange={(e) => setScanLimit(Number(e.target.value))}
                            className="px-2 py-1.5 rounded-lg text-xs bg-white dark:bg-[#0c1021] border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200"
                            title="Số video muốn quét thêm từ kênh"
                          >
                            <option value={50}>Quét 50 video</option>
                            <option value={100}>Quét 100 video</option>
                            <option value={200}>Quét 200 video</option>
                          </select>
                          <button
                            type="button"
                            disabled={fetchingMoreVideos}
                            onClick={() => void handleFetchMoreVideos()}
                            className="px-2.5 py-1.5 rounded-lg bg-white dark:bg-white/5 hover:bg-slate-100 dark:hover:bg-white/10 border border-slate-200 dark:border-white/10 text-slate-700 dark:text-slate-200 text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                          >
                            <RefreshCw className={`w-3.5 h-3.5 ${fetchingMoreVideos ? 'animate-spin' : ''}`} />
                            <span>{fetchingMoreVideos ? 'Đang quét...' : 'Quét thêm video kênh'}</span>
                          </button>
                        </div>
                      </div>

                      {/* Download Settings Row (Mirrors GaConPro Batch Download Tab) */}
                      {batchDownloadBridge && (() => {
                        const locLangMeta =
                          BATCH_DUB_LANGUAGES.find(
                            (l) => l.code === batchDownloadBridge.batchLocalization.targetLanguage
                          ) || BATCH_DUB_LANGUAGES[0];
                        const isTransformActive =
                          Math.abs(batchDownloadBridge.videoTransform.speed - 1) > 0.01 ||
                          batchDownloadBridge.videoTransform.mirror !== 'none' ||
                          batchDownloadBridge.videoTransform.zoomPercent !== 100;

                        return (
                          <div className="space-y-3 pt-2 border-t border-slate-200/70 dark:border-slate-400/10">
                            <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-12 gap-2 items-center">
                              <div className="lg:col-span-2">
                                <select
                                  value={batchDownloadBridge.globalQn}
                                  onChange={(e) =>
                                    batchDownloadBridge.onChangeQn(Number(e.target.value))
                                  }
                                  className="w-full px-2.5 py-1.5 rounded-lg text-xs bg-white dark:bg-[#0c1021] border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200"
                                  title="Chất lượng tải"
                                >
                                  {RESOLUTION_PRESETS.map((opt) => (
                                    <option key={opt.qn} value={opt.qn}>
                                      {opt.label}
                                    </option>
                                  ))}
                                </select>
                              </div>

                              <div className="lg:col-span-2">
                                <select
                                  value={batchDownloadBridge.globalFormat}
                                  onChange={(e) =>
                                    batchDownloadBridge.onChangeFormat(e.target.value as OutputFormat)
                                  }
                                  className="w-full px-2.5 py-1.5 rounded-lg text-xs bg-white dark:bg-[#0c1021] border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200"
                                  title="Định dạng đầu ra"
                                >
                                  {OUTPUT_FORMATS.map((fmt) => (
                                    <option key={fmt.value} value={fmt.value}>
                                      {fmt.label}
                                    </option>
                                  ))}
                                </select>
                              </div>

                              <div className="lg:col-span-2">
                                <select
                                  value={batchDownloadBridge.globalWatermark}
                                  onChange={(e) =>
                                    batchDownloadBridge.onChangeWatermark(
                                      e.target.value as WatermarkMode
                                    )
                                  }
                                  className="w-full px-2.5 py-1.5 rounded-lg text-xs bg-white dark:bg-[#0c1021] border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200"
                                  title="Chế độ xóa logo"
                                >
                                  {WATERMARK_PRESETS.map((wm) => (
                                    <option key={wm.value} value={wm.value}>
                                      {wm.label}
                                    </option>
                                  ))}
                                </select>
                              </div>

                              <div className="col-span-2 sm:col-span-2 lg:col-span-2">
                                <select
                                  value={batchTargetProjectId}
                                  onChange={(e) => setBatchTargetProjectId(e.target.value)}
                                  className="w-full px-2.5 py-1.5 rounded-lg text-xs bg-white dark:bg-[#0c1021] border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200"
                                  title="Dự án kênh trong CI-07 để phân loại video tự động sau khi tải xong"
                                >
                                  <option value="">CI-07: Chưa gán dự án</option>
                                  {projects.map((p) => (
                                    <option key={p.id} value={p.id}>
                                      Dự án: {p.name}
                                    </option>
                                  ))}
                                </select>
                              </div>

                              <div className="col-span-2 sm:col-span-2 lg:col-span-2">
                                <input
                                  type="text"
                                  value={localSubfolder}
                                  onChange={(e) => {
                                    const val = e.target.value;
                                    setLocalSubfolder(val);
                                    batchDownloadBridge.onChangeSubfolder(val);
                                  }}
                                  placeholder="Tên thư mục lưu file..."
                                  className="w-full px-2.5 py-1.5 rounded-lg text-xs bg-white dark:bg-[#0c1021] border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200"
                                />
                              </div>

                              <div className="col-span-2 sm:col-span-4 lg:col-span-2 flex items-center gap-1.5">
                                <button
                                  type="button"
                                  disabled={
                                    downloadingBatch ||
                                    batchDownloadBridge.isInspecting ||
                                    selectedVideoUrls.length === 0
                                  }
                                  onClick={() =>
                                    void handleBatchDownloadVideos(
                                      selectedVideoUrls,
                                      localSubfolder,
                                      false
                                    )
                                  }
                                  className="flex-1 py-1.5 px-2.5 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/40 disabled:opacity-45 text-emerald-700 dark:text-emerald-200 text-xs font-semibold inline-flex items-center justify-center gap-1.5 transition cursor-pointer whitespace-nowrap"
                                >
                                  {downloadingBatch || batchDownloadBridge.isInspecting ? (
                                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                  ) : (
                                    <Download className="w-3.5 h-3.5" />
                                  )}
                                  <span>Tải ({selectedVideoUrls.length})</span>
                                </button>

                                <button
                                  type="button"
                                  onClick={() => setBatchCiReAutoEdit((prev) => !prev)}
                                  className={`py-1.5 px-2 rounded-lg border text-xs font-bold inline-flex items-center gap-1 transition cursor-pointer whitespace-nowrap ${
                                    batchCiReAutoEdit
                                      ? 'bg-orange-500/20 border-orange-500/60 text-orange-600 dark:text-orange-300'
                                      : 'bg-white/75 dark:bg-[#0c1021]/80 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:border-orange-500/40 hover:text-orange-600 dark:hover:text-orange-300'
                                  }`}
                                  title="Bật Kéo + AI: video được chọn sẽ tải gốc sạch (bỏ qua Sub·Dịch·Lồng tiếng, Xóa/Chèn logo & Biến đổi khung hình) và chỉ xử lý ở tiến trình cuối trong CI-RE"
                                >
                                  <Scissors className="w-3.5 h-3.5" />
                                  <span>AI</span>
                                </button>

                                <button
                                  type="button"
                                  onClick={openSaveFolderDialog}
                                  className="py-1.5 px-2.5 rounded-lg bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-500/40 text-cyan-800 dark:text-cyan-100 text-xs font-semibold inline-flex items-center gap-1 transition cursor-pointer whitespace-nowrap"
                                  title="Lưu danh sách video vào Thư mục hoặc Dự án riêng"
                                >
                                  <FolderPlus className="w-3.5 h-3.5" />
                                  <span className="hidden xl:inline">Lưu thư mục</span>
                                </button>
                              </div>
                            </div>

                            {/* 3 Advanced Processing Options Bar: Đầu ra & Lưu trữ | Biến đổi khung hình | Sub · Dịch · Lồng tiếng */}
                            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                              <button
                                type="button"
                                onClick={() =>
                                  setActiveBatchConfigPanel((prev) =>
                                    prev === 'output' ? 'none' : 'output'
                                  )
                                }
                                className={`flex items-center justify-between gap-2 px-3 py-2 rounded-xl text-xs font-semibold border transition cursor-pointer ${
                                  activeBatchConfigPanel === 'output'
                                    ? 'bg-white dark:bg-[#192244] text-slate-900 dark:text-white border-cyan-500/45 shadow-sm'
                                    : 'bg-white/75 dark:bg-[#0c1021]/80 text-slate-700 dark:text-slate-300 border-slate-200/80 dark:border-slate-700/80 hover:border-cyan-500/35'
                                }`}
                              >
                                <span className="flex items-center gap-2 min-w-0">
                                  <FolderOpen className="w-3.5 h-3.5 shrink-0 text-cyan-600 dark:text-cyan-300" />
                                  <span className="truncate">Đầu ra &amp; Lưu trữ</span>
                                </span>
                                <span className="text-[11px] font-normal text-slate-500 dark:text-slate-400 shrink-0">
                                  {batchDownloadBridge.folderName
                                    ? `Ổ đĩa: ${batchDownloadBridge.folderName}`
                                    : batchDownloadBridge.autoSave
                                    ? `Tự lưu · ${batchDownloadBridge.concurrency} luồng`
                                    : `${batchDownloadBridge.concurrency} luồng`}
                                </span>
                              </button>

                              <button
                                type="button"
                                onClick={() =>
                                  setActiveBatchConfigPanel((prev) =>
                                    prev === 'transform' ? 'none' : 'transform'
                                  )
                                }
                                className={`flex items-center justify-between gap-2 px-3 py-2 rounded-xl text-xs font-semibold border transition cursor-pointer ${
                                  activeBatchConfigPanel === 'transform'
                                    ? 'bg-white dark:bg-[#192244] text-slate-900 dark:text-white border-violet-500/45 shadow-sm'
                                    : 'bg-white/75 dark:bg-[#0c1021]/80 text-slate-700 dark:text-slate-300 border-slate-200/80 dark:border-slate-700/80 hover:border-violet-500/35'
                                }`}
                              >
                                <span className="flex items-center gap-2 min-w-0">
                                  <Sliders
                                    className={`w-3.5 h-3.5 shrink-0 ${
                                      isTransformActive
                                        ? 'text-violet-600 dark:text-violet-300'
                                        : 'text-slate-400 dark:text-slate-500'
                                    }`}
                                  />
                                  <span className="truncate">Biến đổi khung hình</span>
                                </span>
                                <span
                                  className={`text-[11px] shrink-0 ${
                                    isTransformActive
                                      ? 'font-semibold text-violet-600 dark:text-violet-300'
                                      : 'font-normal text-slate-500 dark:text-slate-400'
                                  }`}
                                >
                                  {isTransformActive
                                    ? `${batchDownloadBridge.videoTransform.speed}x · ${batchDownloadBridge.videoTransform.zoomPercent}%`
                                    : 'Mặc định'}
                                </span>
                              </button>

                              <div
                                role="button"
                                tabIndex={0}
                                onClick={() =>
                                  setActiveBatchConfigPanel((prev) =>
                                    prev === 'localization' ? 'none' : 'localization'
                                  )
                                }
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter' || e.key === ' ') {
                                    e.preventDefault();
                                    setActiveBatchConfigPanel((prev) =>
                                      prev === 'localization' ? 'none' : 'localization'
                                    );
                                  }
                                }}
                                className={`flex items-center justify-between gap-2 px-3 py-2 rounded-xl text-xs font-semibold border transition cursor-pointer ${
                                  activeBatchConfigPanel === 'localization'
                                    ? 'bg-white dark:bg-[#192244] text-slate-900 dark:text-white border-emerald-500/45 shadow-sm'
                                    : 'bg-white/75 dark:bg-[#0c1021]/80 text-slate-700 dark:text-slate-300 border-slate-200/80 dark:border-slate-700/80 hover:border-emerald-500/35'
                                }`}
                              >
                                <span className="flex items-center gap-2 min-w-0">
                                  <Languages
                                    className={`w-3.5 h-3.5 shrink-0 ${
                                      batchDownloadBridge.batchLocalization.enabled
                                        ? 'text-emerald-600 dark:text-emerald-300'
                                        : 'text-slate-400 dark:text-slate-500'
                                    }`}
                                  />
                                  <span className="truncate">
                                    Sub · Dịch · Lồng tiếng
                                    {batchDownloadBridge.batchLocalization.enabled
                                      ? ` · ${locLangMeta.short}`
                                      : ''}
                                  </span>
                                </span>
                                <label
                                  className="ios-switch shrink-0"
                                  title="Bật / Tắt tự động xóa sub, dịch & lồng tiếng AI khi tải"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  <input
                                    type="checkbox"
                                    checked={batchDownloadBridge.batchLocalization.enabled}
                                    onChange={batchDownloadBridge.onToggleLocalization}
                                  />
                                  <span className="ios-slider" />
                                </label>
                              </div>
                            </div>

                            {/* Expanded Panel 1: Đầu ra & Lưu trữ */}
                            {activeBatchConfigPanel === 'output' && (
                              <div className="rounded-xl bg-white dark:bg-[#0c1021]/95 border border-slate-200 dark:border-slate-700/80 p-3.5 space-y-3 text-xs">
                                <div className="flex items-center justify-between gap-2">
                                  <span className="font-semibold text-slate-900 dark:text-white">
                                    Cấu hình Đầu ra, Lưu trữ &amp; Logo thương hiệu
                                  </span>
                                  <button
                                    type="button"
                                    onClick={() => setActiveBatchConfigPanel('none')}
                                    className="p-1 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-white cursor-pointer"
                                    title="Thu gọn"
                                  >
                                    <X className="w-3.5 h-3.5" />
                                  </button>
                                </div>

                                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                                  <div className="space-y-2.5">
                                    <div>
                                      <label
                                        htmlFor="ci-batch-concurrency"
                                        className="block text-slate-500 dark:text-slate-400 mb-1"
                                      >
                                        Số luồng tải đồng thời
                                      </label>
                                      <select
                                        id="ci-batch-concurrency"
                                        value={batchDownloadBridge.concurrency}
                                        onChange={(e) =>
                                          batchDownloadBridge.onChangeConcurrency(
                                            Number(e.target.value)
                                          )
                                        }
                                        className="w-full rounded-xl bg-slate-50 dark:bg-[#131a35] border border-slate-200 dark:border-slate-400/20 px-3 py-2 text-xs font-medium font-mono tabular-nums text-slate-900 dark:text-white focus:outline-none cursor-pointer"
                                      >
                                        <option value={1}>1 luồng</option>
                                        <option value={2}>2 luồng</option>
                                        <option value={3}>3 luồng</option>
                                      </select>
                                    </div>

                                    <div className="flex items-center justify-between gap-3 rounded-xl bg-slate-50 dark:bg-[#131a35] border border-slate-200 dark:border-slate-400/20 px-3 py-2">
                                      <div className="flex items-center gap-2 min-w-0">
                                        <ImageIcon className="w-4 h-4 text-cyan-600 dark:text-cyan-300 shrink-0" />
                                        <span className="font-medium text-slate-700 dark:text-slate-200 truncate">
                                          Logo thương hiệu
                                        </span>
                                        {batchDownloadBridge.customLogo.dataUrl && (
                                          <span
                                            className={`text-[11px] font-semibold ${
                                              batchDownloadBridge.customLogo.enabled
                                                ? 'text-emerald-600 dark:text-emerald-300'
                                                : 'text-slate-400 dark:text-slate-500'
                                            }`}
                                          >
                                            ·{' '}
                                            {batchDownloadBridge.customLogo.enabled
                                              ? 'Đang bật'
                                              : 'Đang tắt'}
                                          </span>
                                        )}
                                      </div>

                                      <div className="flex items-center gap-2 shrink-0">
                                        {batchDownloadBridge.customLogo.dataUrl && (
                                          <label
                                            className="ios-switch"
                                            title="Bật / Tắt chèn logo thương hiệu"
                                          >
                                            <input
                                              type="checkbox"
                                              checked={batchDownloadBridge.customLogo.enabled}
                                              onChange={batchDownloadBridge.onToggleCustomLogo}
                                            />
                                            <span className="ios-slider" />
                                          </label>
                                        )}
                                        <button
                                          type="button"
                                          onClick={batchDownloadBridge.onOpenLogoModal}
                                          className="px-2.5 py-1 rounded-lg bg-white dark:bg-white/10 hover:bg-slate-100 dark:hover:bg-white/15 border border-slate-200 dark:border-white/10 text-cyan-700 dark:text-cyan-300 font-semibold transition cursor-pointer whitespace-nowrap"
                                        >
                                          {batchDownloadBridge.customLogo.dataUrl
                                            ? 'Chỉnh sửa logo'
                                            : 'Chèn logo riêng'}
                                        </button>
                                      </div>
                                    </div>
                                  </div>

                                  <div className="rounded-xl bg-slate-50 dark:bg-[#131a35] border border-slate-200 dark:border-slate-400/20 p-3 space-y-2.5">
                                    <div className="flex flex-wrap items-center justify-between gap-2">
                                      <label className="inline-flex items-center gap-2 cursor-pointer font-semibold text-slate-900 dark:text-white select-none">
                                        <input
                                          type="checkbox"
                                          checked={batchDownloadBridge.autoSave}
                                          onChange={(e) =>
                                            batchDownloadBridge.onToggleAutoSave(e.target.checked)
                                          }
                                          className="w-4 h-4 rounded accent-emerald-500 cursor-pointer"
                                        />
                                        <span>Tự động lưu về máy</span>
                                      </label>
                                      <span className="text-[11px] text-slate-500 dark:text-slate-400">
                                        Lưu trực tiếp · Hỗ trợ ZIP
                                      </span>
                                    </div>

                                    <div className="flex flex-wrap sm:flex-nowrap items-center gap-2">
                                      <span className="text-slate-500 dark:text-slate-400 shrink-0">
                                        Thư mục
                                      </span>
                                      <input
                                        type="text"
                                        value={localSubfolder}
                                        onChange={(e) => {
                                          const val = e.target.value;
                                          setLocalSubfolder(val);
                                          batchDownloadBridge.onChangeSubfolder(val);
                                        }}
                                        placeholder="BiliBatch_Downloads"
                                        className="flex-1 min-w-0 rounded-lg bg-white dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/20 px-2.5 py-1.5 text-slate-900 dark:text-white font-medium font-mono focus:border-emerald-400 focus:outline-none"
                                      />
                                      <button
                                        type="button"
                                        onClick={batchDownloadBridge.onPickFolder}
                                        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-white dark:bg-white/10 hover:bg-slate-100 dark:hover:bg-white/15 border border-slate-200 dark:border-white/10 text-slate-700 dark:text-slate-100 font-medium shrink-0 cursor-pointer whitespace-nowrap"
                                      >
                                        <FolderOpen className="w-3.5 h-3.5 text-cyan-600 dark:text-cyan-300" />
                                        <span>
                                          {batchDownloadBridge.folderName
                                            ? `Ổ đĩa: ${batchDownloadBridge.folderName}`
                                            : 'Chọn thư mục'}
                                        </span>
                                      </button>
                                      {batchDownloadBridge.folderName && (
                                        <button
                                          type="button"
                                          onClick={batchDownloadBridge.onClearFolder}
                                          title="Bỏ chọn thư mục trên máy"
                                          className="p-1 text-slate-400 hover:text-rose-500 cursor-pointer"
                                        >
                                          <X className="w-3.5 h-3.5" />
                                        </button>
                                      )}
                                    </div>

                                    {batchDownloadBridge.folderNotice ? (
                                      <p className="text-[11px] text-amber-600 dark:text-amber-300">
                                        {batchDownloadBridge.folderNotice}
                                      </p>
                                    ) : (
                                      <p className="text-[11px] text-emerald-700 dark:text-emerald-300/90 truncate">
                                        {batchDownloadBridge.folderName
                                          ? `Đang lưu vào: ${batchDownloadBridge.folderName}${
                                              localSubfolder ? `/${localSubfolder}` : ''
                                            }`
                                          : `Xuất theo thư mục "${
                                              localSubfolder || 'BiliBatch_Downloads'
                                            }"`}
                                      </p>
                                    )}
                                  </div>
                                </div>
                              </div>
                            )}

                            {/* Expanded Panel 2: Biến đổi khung hình */}
                            {activeBatchConfigPanel === 'transform' && (
                              <div className="rounded-xl bg-white dark:bg-[#0c1021]/95 border border-slate-200 dark:border-slate-700/80 p-3.5 space-y-2.5">
                                <div className="flex items-center justify-between gap-2">
                                  <span className="text-xs font-semibold text-slate-900 dark:text-white">
                                    Biến đổi khung hình (Tốc độ, Lật gương, Phóng to / Thu nhỏ)
                                  </span>
                                  <button
                                    type="button"
                                    onClick={() => setActiveBatchConfigPanel('none')}
                                    className="p-1 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-white cursor-pointer"
                                    title="Thu gọn"
                                  >
                                    <X className="w-3.5 h-3.5" />
                                  </button>
                                </div>
                                <VideoTransformEditor
                                  config={batchDownloadBridge.videoTransform}
                                  onChange={batchDownloadBridge.onChangeVideoTransform}
                                  onReset={batchDownloadBridge.onResetTransform}
                                  showResetButton
                                  wideLayout
                                />
                              </div>
                            )}

                            {/* Expanded Panel 3: Sub · Dịch · Lồng tiếng (capped height with slide bar) */}
                            {activeBatchConfigPanel === 'localization' && (
                              <div className="rounded-xl bg-white dark:bg-[#0c1021]/95 border border-slate-200 dark:border-slate-700/80 p-3.5 space-y-2.5">
                                <div className="flex items-center justify-between gap-2">
                                  <span className="text-xs font-semibold text-slate-900 dark:text-white">
                                    Xóa Sub · Dịch · Lồng tiếng AI (Đồng bộ thời gian thực với bộ tải)
                                  </span>
                                  <button
                                    type="button"
                                    onClick={() => setActiveBatchConfigPanel('none')}
                                    className="p-1 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-white cursor-pointer"
                                    title="Thu gọn"
                                  >
                                    <X className="w-3.5 h-3.5" />
                                  </button>
                                </div>
                                <div className="max-h-[65vh] overflow-y-auto pr-2 [scrollbar-gutter:stable] config-slidebar">
                                  <BatchLocalizationEditor
                                    config={batchDownloadBridge.batchLocalization}
                                    active={activeBatchConfigPanel === 'localization'}
                                    liveSync
                                    wideLayout={false}
                                    onChange={batchDownloadBridge.onChangeBatchLocalization}
                                  />
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      })()}
                    </div>

                    {/* Filter & Quick Select Row */}
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <div className="relative">
                          <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                          <input
                            type="text"
                            value={videoSearch}
                            onChange={(e) => setVideoSearch(e.target.value)}
                            placeholder="Tìm theo tiêu đề video..."
                            className="pl-8 pr-3 py-1.5 rounded-lg text-xs bg-white dark:bg-[#0c1021] border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200 w-48"
                          />
                        </div>

                        <select
                          value={videoFormatFilter}
                          onChange={(e) =>
                            setVideoFormatFilter(e.target.value as 'all' | 'shorts' | 'long')
                          }
                          className="px-2.5 py-1.5 rounded-lg text-xs bg-white dark:bg-[#0c1021] border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200"
                        >
                          <option value="all">Tất cả định dạng</option>
                          <option value="shorts">Video ngắn (&le;65s)</option>
                          <option value="long">Video dài (&gt;65s)</option>
                        </select>

                        <select
                          value={videoDownloadFilter}
                          onChange={(e) =>
                            setVideoDownloadFilter(
                              e.target.value as 'all' | 'undownloaded' | 'downloaded'
                            )
                          }
                          className="px-2.5 py-1.5 rounded-lg text-xs bg-white dark:bg-[#0c1021] border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200"
                          title="Lọc theo trạng thái đã tải về hay chưa"
                        >
                          <option value="all">
                            Tất cả trạng thái ({channelDownloadStats.total})
                          </option>
                          <option value="undownloaded">
                            Chưa tải ({channelDownloadStats.undownloadedCount})
                          </option>
                          <option value="downloaded">
                            Đã tải ({channelDownloadStats.downloadedCount})
                          </option>
                        </select>

                        <select
                          value={videoSort}
                          onChange={(e) =>
                            setVideoSort(
                              e.target.value as 'default' | 'views' | 'outlier' | 'duration'
                            )
                          }
                          className="px-2.5 py-1.5 rounded-lg text-xs bg-white dark:bg-[#0c1021] border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200"
                        >
                          <option value="default">Thứ tự kênh (Mới nhất)</option>
                          <option value="views">Lượt xem cao nhất</option>
                          <option value="outlier">Bứt phá so trung vị</option>
                          <option value="duration">Thời lượng dài nhất</option>
                        </select>

                        <label
                          className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-medium cursor-pointer select-none transition ${
                            showDownloadedNotice
                              ? 'bg-emerald-500/12 border-emerald-500/35 text-emerald-700 dark:text-emerald-300'
                              : 'bg-white dark:bg-[#0c1021] border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                          }`}
                          title="Bật để hiển thị thông báo Đã tải trên từng video và cảnh báo tránh tải trùng"
                        >
                          <input
                            type="checkbox"
                            checked={showDownloadedNotice}
                            onChange={(e) => setShowDownloadedNotice(e.target.checked)}
                            className="rounded border-slate-300 dark:border-slate-600 accent-emerald-500 cursor-pointer"
                          />
                          <span>Thông báo đã tải</span>
                          {channelDownloadStats.downloadedCount > 0 && (
                            <span className="font-mono tabular-nums font-bold">
                              ({channelDownloadStats.downloadedCount}/{channelDownloadStats.total})
                            </span>
                          )}
                        </label>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5 text-xs">
                        {channelDownloadStats.downloadedCount > 0 &&
                          channelDownloadStats.undownloadedCount > 0 && (
                            <button
                              type="button"
                              onClick={handleSelectUndownloadedFiltered}
                              className="px-2.5 py-1 rounded-lg bg-emerald-500/12 hover:bg-emerald-500/20 border border-emerald-500/30 text-emerald-700 dark:text-emerald-300 font-semibold cursor-pointer"
                              title="Chỉ tick chọn các video chưa tải về"
                            >
                              Chọn chưa tải (
                              {
                                filteredChannelVideos.filter(
                                  (v) => !getVideoDownloadStatus(v.url, v.id).isDownloaded
                                ).length
                              }
                              )
                            </button>
                          )}
                        <button
                          type="button"
                          onClick={handleSelectAllFiltered}
                          className="px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-white/5 hover:bg-slate-200/70 dark:hover:bg-white/10 text-slate-700 dark:text-slate-200 font-medium cursor-pointer"
                        >
                          Chọn tất cả ({filteredChannelVideos.length})
                        </button>
                        <button
                          type="button"
                          onClick={handleSelectTop10Views}
                          className="px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-white/5 hover:bg-slate-200/70 dark:hover:bg-white/10 text-slate-700 dark:text-slate-200 font-medium cursor-pointer"
                        >
                          Top 10 view
                        </button>
                        {selectedVideoUrls.length > 0 && (
                          <button
                            type="button"
                            onClick={() => setSelectedVideoUrls([])}
                            className="px-2 py-1 rounded-lg text-slate-500 hover:text-rose-500 cursor-pointer"
                          >
                            Bỏ chọn
                          </button>
                        )}
                        {batchDownloadBridge && (
                          <button
                            type="button"
                            onClick={batchDownloadBridge.onOpenDownloadTab}
                            className="px-2.5 py-1 rounded-lg text-violet-600 dark:text-cyan-400 hover:underline font-medium cursor-pointer"
                          >
                            Mở tab Tải hàng loạt →
                          </button>
                        )}
                      </div>
                    </div>

                    {duplicateDownloadPrompt && (
                      <div className="rounded-xl bg-amber-500/10 border border-amber-500/35 px-3.5 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
                        <div className="flex items-start gap-2.5 min-w-0">
                          <AlertTriangle className="w-4 h-4 text-amber-500 shrink-0 mt-0.5" />
                          <div className="space-y-0.5 min-w-0">
                            <div className="font-semibold text-amber-800 dark:text-amber-200">
                              Phát hiện {duplicateDownloadPrompt.duplicateCount}/
                              {duplicateDownloadPrompt.urls.length} video đã được tải về trước đó
                            </div>
                            {duplicateDownloadPrompt.duplicateTitles.length > 0 && (
                              <div className="text-[11px] text-amber-700/90 dark:text-amber-300/90 truncate max-w-2xl">
                                Video trùng: {duplicateDownloadPrompt.duplicateTitles.join(' · ')}
                                {duplicateDownloadPrompt.duplicateCount >
                                duplicateDownloadPrompt.duplicateTitles.length
                                  ? ` (+${
                                      duplicateDownloadPrompt.duplicateCount -
                                      duplicateDownloadPrompt.duplicateTitles.length
                                    } video khác)`
                                  : ''}
                              </div>
                            )}
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-2 shrink-0">
                          {duplicateDownloadPrompt.skippedUrls.length > 0 && (
                            <button
                              type="button"
                              onClick={() =>
                                void handleBatchDownloadVideos(
                                  duplicateDownloadPrompt.skippedUrls,
                                  duplicateDownloadPrompt.subfolderLabel,
                                  duplicateDownloadPrompt.openTab,
                                  duplicateDownloadPrompt.explicitProjectId,
                                  duplicateDownloadPrompt.explicitChannelName,
                                  true
                                )
                              }
                              className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-semibold cursor-pointer transition"
                            >
                              Chỉ tải {duplicateDownloadPrompt.skippedUrls.length} video chưa tải
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() =>
                              void handleBatchDownloadVideos(
                                duplicateDownloadPrompt.urls,
                                duplicateDownloadPrompt.subfolderLabel,
                                duplicateDownloadPrompt.openTab,
                                duplicateDownloadPrompt.explicitProjectId,
                                duplicateDownloadPrompt.explicitChannelName,
                                true
                              )
                            }
                            className="px-3 py-1.5 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-amber-800 dark:text-amber-100 font-semibold cursor-pointer transition"
                          >
                            Vẫn tải lại ({duplicateDownloadPrompt.urls.length})
                          </button>
                          <button
                            type="button"
                            onClick={() => setDuplicateDownloadPrompt(null)}
                            className="px-2.5 py-1.5 rounded-lg text-slate-600 dark:text-slate-300 hover:bg-slate-200/60 dark:hover:bg-white/10 font-medium cursor-pointer"
                          >
                            Hủy
                          </button>
                        </div>
                      </div>
                    )}

                    {/* Video List Table */}
                    {filteredChannelVideos.length === 0 ? (
                      <div className="p-8 text-center text-xs text-slate-500 dark:text-slate-400 border border-dashed border-slate-200 dark:border-slate-700 rounded-xl">
                        Không có video nào khớp bộ lọc. Hãy thử bấm <strong>Quét thêm video kênh</strong> hoặc bỏ từ khóa tìm kiếm.
                      </div>
                    ) : (
                      <div className="overflow-x-auto border border-slate-200/80 dark:border-slate-400/15 rounded-xl">
                        <table className="w-full text-left border-collapse">
                          <thead>
                            <tr className="bg-slate-50/90 dark:bg-white/[0.03] border-b border-slate-200/80 dark:border-slate-400/15 text-[11px] uppercase tracking-wider text-slate-500 dark:text-slate-400">
                              <th className="py-2.5 pl-3 pr-2 w-8">
                                <input
                                  type="checkbox"
                                  checked={
                                    filteredChannelVideos.length > 0 &&
                                    filteredChannelVideos.every((v) =>
                                      selectedVideoUrls.includes(v.url)
                                    )
                                  }
                                  onChange={(e) => {
                                    if (e.target.checked) handleSelectAllFiltered();
                                    else setSelectedVideoUrls([]);
                                  }}
                                  className="rounded border-slate-300 dark:border-slate-600 text-violet-600 cursor-pointer"
                                />
                              </th>
                              <th className="py-2.5 pr-3 font-semibold">Video</th>
                              <th className="py-2.5 px-2 font-semibold text-right">Lượt xem</th>
                              <th className="py-2.5 px-2 font-semibold text-right">So trung vị</th>
                              <th className="py-2.5 px-2 font-semibold text-right">Thời lượng</th>
                              <th className="py-2.5 pl-2 pr-3 font-semibold text-right">Thao tác</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-200/60 dark:divide-slate-400/10 text-xs">
                            {filteredChannelVideos.map((v) => {
                              const checked = selectedVideoUrls.includes(v.url);
                              const ratio =
                                selectedChannel.observedMetrics.medianViews > 0 && v.views
                                  ? Math.round(
                                      (v.views / selectedChannel.observedMetrics.medianViews) * 10
                                    ) / 10
                                  : null;
                              const dlStatus = getVideoDownloadStatus(v.url, v.id);
                              const qItem =
                                dlStatus.queueItem || findMatchingQueueItem(queueItems, v.url, v.id);
                              const isDownloading =
                                qItem &&
                                (qItem.status === 'queued' ||
                                  qItem.status === 'downloading' ||
                                  qItem.status === 'processing');
                              const isDownloadedMarked =
                                showDownloadedNotice && dlStatus.isDownloaded && !isDownloading;

                              return (
                                <tr
                                  key={`${v.id}-${v.url}`}
                                  className={`transition-colors ${
                                    checked
                                      ? 'bg-violet-500/[0.06] dark:bg-violet-500/10'
                                      : isDownloadedMarked
                                      ? 'bg-emerald-500/[0.04] dark:bg-emerald-500/[0.06] hover:bg-emerald-500/[0.08]'
                                      : 'hover:bg-slate-50/80 dark:hover:bg-white/[0.02]'
                                  }`}
                                >
                                  <td className="py-2.5 pl-3 pr-2 align-middle">
                                    <input
                                      type="checkbox"
                                      checked={checked}
                                      onChange={() => toggleVideoUrlSelection(v.url)}
                                      className="rounded border-slate-300 dark:border-slate-600 text-violet-600 cursor-pointer"
                                    />
                                  </td>
                                  <td className="py-2.5 pr-3 max-w-[380px]">
                                    <div className="flex items-center gap-2.5">
                                      {v.thumbnailUrl ? (
                                        <img
                                          src={v.thumbnailUrl}
                                          alt=""
                                          loading="lazy"
                                          referrerPolicy="no-referrer"
                                          className="w-16 h-9 rounded-md object-cover bg-slate-200 dark:bg-slate-800 shrink-0"
                                        />
                                      ) : (
                                        <div className="w-16 h-9 rounded-md bg-slate-200/70 dark:bg-slate-800 shrink-0" />
                                      )}
                                      <div className="min-w-0">
                                        <a
                                          href={v.url}
                                          target="_blank"
                                          rel="noopener noreferrer"
                                          className="font-medium text-slate-900 dark:text-white hover:text-violet-600 dark:hover:text-cyan-400 line-clamp-1"
                                        >
                                          {v.title}
                                        </a>
                                        <div className="text-[11px] text-slate-500 dark:text-slate-400 flex flex-wrap items-center gap-1.5 mt-0.5">
                                          {v.publishedAt && <span>{v.publishedAt.slice(0, 10)}</span>}
                                          {isDownloadedMarked && (
                                            <span
                                              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/35 text-emerald-700 dark:text-emerald-300 font-semibold"
                                              title={
                                                dlStatus.fileName
                                                  ? `Đã tải về: ${dlStatus.fileName}`
                                                  : 'Video này đã được tải về trước đó'
                                              }
                                            >
                                              <CheckCircle2 className="w-3 h-3" />
                                              <span>
                                                Đã tải
                                                {dlStatus.downloadedAt
                                                  ? ` (${new Date(dlStatus.downloadedAt).toLocaleDateString('vi-VN', {
                                                      day: '2-digit',
                                                      month: '2-digit',
                                                    })})`
                                                  : ''}
                                              </span>
                                            </span>
                                          )}
                                          {qItem && (
                                            <>
                                              {qItem.status !== 'completed' && (
                                                <span
                                                  className={`font-mono font-semibold ${
                                                    qItem.status === 'error'
                                                      ? 'text-rose-600 dark:text-rose-400'
                                                      : 'text-cyan-600 dark:text-cyan-400'
                                                  }`}
                                                >
                                                  {qItem.status === 'error'
                                                    ? 'Lỗi tải'
                                                    : qItem.status === 'paused'
                                                    ? `Tạm dừng ${Math.round(qItem.progress || 0)}%`
                                                    : `Đang tải ${Math.round(qItem.progress || 0)}%`}
                                                </span>
                                              )}
                                              {qItem.ciIngestStatus === 'analyzing' && (
                                                <span className="inline-flex items-center gap-1 text-cyan-600 dark:text-cyan-300 font-semibold">
                                                  · <Loader2 className="w-3 h-3 animate-spin" /> Đang phân tích vào CI-07...
                                                </span>
                                              )}
                                              {qItem.ciIngestStatus === 'done' && qItem.ciContentId && (
                                                <span className="inline-flex items-center gap-1 text-violet-600 dark:text-violet-300 font-semibold">
                                                  · <Sparkles className="w-3 h-3" /> Đã vào CI-07
                                                </span>
                                              )}
                                              {qItem.ciIngestStatus === 'error' && qItem.ciIngestError && (
                                                <span
                                                  className="text-rose-600 dark:text-rose-300 truncate max-w-[180px]"
                                                  title={qItem.ciIngestError}
                                                >
                                                  · CI-07: {qItem.ciIngestError}
                                                </span>
                                              )}
                                            </>
                                          )}
                                          {!qItem?.ciContentId &&
                                            isDownloadedMarked &&
                                            dlStatus.ciContentId && (
                                              <span className="inline-flex items-center gap-1 text-violet-600 dark:text-violet-300 font-semibold">
                                                · <Sparkles className="w-3 h-3" /> Đã vào CI-07
                                              </span>
                                            )}
                                          {qItem?.ciReProjectId && batchDownloadBridge?.onOpenCiRe ? (
                                            <button
                                              type="button"
                                              onClick={() =>
                                                batchDownloadBridge.onOpenCiRe?.({
                                                  projectId: qItem.ciReProjectId,
                                                  jobId: qItem.jobId,
                                                  contentId: qItem.ciContentId || dlStatus.ciContentId,
                                                  title: v.title,
                                                })
                                              }
                                              className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-orange-500/15 hover:bg-orange-500/25 border border-orange-500/40 text-orange-600 dark:text-orange-300 font-bold cursor-pointer transition"
                                              title="Mở dự án CI-RE Auto Edit đã sẵn sàng"
                                            >
                                              <Scissors className="w-3 h-3" />
                                              <span>AI · Sẵn sàng</span>
                                            </button>
                                          ) : qItem?.ciReStatus === 'attaching' ? (
                                            <span className="inline-flex items-center gap-0.5 text-orange-500 font-semibold">
                                              · <Loader2 className="w-3 h-3 animate-spin" /> AI...
                                            </span>
                                          ) : (batchCiReAutoEdit && checked) ||
                                            ciReMarkedUrls.includes(v.url) ||
                                            qItem?.ciReAutoEdit ? (
                                            <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-orange-500/12 border border-orange-500/35 text-orange-600 dark:text-orange-300 font-bold">
                                              <Scissors className="w-2.5 h-2.5" />
                                              <span>AI</span>
                                            </span>
                                          ) : null}
                                        </div>
                                      </div>
                                    </div>
                                  </td>
                                  <td className="py-2.5 px-2 text-right font-mono tabular-nums text-slate-800 dark:text-slate-200">
                                    {formatNum(v.views)}
                                  </td>
                                  <td className="py-2.5 px-2 text-right font-mono tabular-nums">
                                    {ratio !== null ? (
                                      <span
                                        className={
                                          ratio >= 1.5
                                            ? 'text-emerald-600 dark:text-emerald-400 font-semibold'
                                            : 'text-slate-500 dark:text-slate-400'
                                        }
                                      >
                                        {ratio}x
                                      </span>
                                    ) : (
                                      '—'
                                    )}
                                  </td>
                                  <td className="py-2.5 px-2 text-right font-mono tabular-nums text-slate-600 dark:text-slate-400">
                                    {formatDuration(v.durationSec)}
                                  </td>
                                  <td className="py-2.5 pl-2 pr-3 text-right whitespace-nowrap">
                                    <div className="inline-flex items-center gap-1">
                                      {batchDownloadBridge && (
                                        isDownloading && qItem ? (
                                          <button
                                            type="button"
                                            onClick={() => batchDownloadBridge.onPauseItem(qItem.id)}
                                            className="p-1.5 rounded-lg bg-amber-500/15 text-amber-700 dark:text-amber-300 hover:bg-amber-500/25 cursor-pointer"
                                            title="Tạm dừng tải"
                                          >
                                            <Pause className="w-3.5 h-3.5" />
                                          </button>
                                        ) : qItem?.status === 'paused' ? (
                                          <button
                                            type="button"
                                            onClick={() => batchDownloadBridge.onResumeItem(qItem.id)}
                                            className="p-1.5 rounded-lg bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 hover:bg-cyan-500/25 cursor-pointer"
                                            title="Tiếp tục tải"
                                          >
                                            <Play className="w-3.5 h-3.5" />
                                          </button>
                                        ) : isDownloadedMarked || qItem?.status === 'completed' ? (
                                          <>
                                            {(qItem?.ciContentId || dlStatus.ciContentId) &&
                                            onOpenContentLibrary ? (
                                              <button
                                                type="button"
                                                onClick={() =>
                                                  onOpenContentLibrary(
                                                    qItem?.ciMeta?.projectId ??
                                                      dlStatus.projectId ??
                                                      null,
                                                    qItem?.ciContentId || dlStatus.ciContentId
                                                  )
                                                }
                                                className="px-2 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-bold inline-flex items-center gap-1 cursor-pointer transition"
                                                title="Mở trong CI-07 · Nội dung & Sản xuất để sửa tiêu đề/hashtag và đăng ngay"
                                              >
                                                <Send className="w-3 h-3" />
                                                <span>Đăng (CI-07)</span>
                                              </button>
                                            ) : (
                                              <span
                                                className="px-2 py-1 rounded-lg bg-emerald-500/15 border border-emerald-500/35 text-emerald-700 dark:text-emerald-300 font-semibold inline-flex items-center gap-1"
                                                title={
                                                  dlStatus.fileName
                                                    ? `Đã tải về: ${dlStatus.fileName}`
                                                    : 'Video này đã được tải về'
                                                }
                                              >
                                                <CheckCircle2 className="w-3.5 h-3.5" />
                                                <span>Đã tải</span>
                                              </span>
                                            )}
                                            <button
                                              type="button"
                                              disabled={downloadingBatch}
                                              onClick={() =>
                                                void handleBatchDownloadVideos(
                                                  [v.url],
                                                  localSubfolder,
                                                  false,
                                                  undefined,
                                                  undefined,
                                                  true
                                                )
                                              }
                                              className="p-1.5 rounded-lg bg-slate-100 dark:bg-white/5 hover:bg-amber-500/15 hover:text-amber-600 dark:hover:text-amber-300 border border-slate-200 dark:border-white/10 text-slate-500 dark:text-slate-400 cursor-pointer transition"
                                              title="Tải lại video này"
                                            >
                                              <RotateCcw className="w-3.5 h-3.5" />
                                            </button>
                                          </>
                                        ) : (
                                          <button
                                            type="button"
                                            disabled={downloadingBatch}
                                            onClick={() =>
                                              void handleBatchDownloadVideos(
                                                [v.url],
                                                localSubfolder,
                                                false
                                              )
                                            }
                                            className="px-2 py-1 rounded-lg bg-emerald-500/12 hover:bg-emerald-500/22 border border-emerald-500/35 text-emerald-700 dark:text-emerald-200 font-semibold inline-flex items-center gap-1 cursor-pointer transition"
                                            title="Tải video này ngay"
                                          >
                                            <Download className="w-3.5 h-3.5" />
                                            <span>Tải</span>
                                          </button>
                                        )
                                      )}
                                      <button
                                        type="button"
                                        onClick={() => {
                                          const isDone = isDownloadedMarked || qItem?.status === 'completed';
                                          if (isDone && batchDownloadBridge?.onOpenCiRe) {
                                            batchDownloadBridge.onOpenCiRe({
                                              projectId: qItem?.ciReProjectId || null,
                                              jobId: qItem?.jobId || null,
                                              contentId: qItem?.ciContentId || dlStatus.ciContentId || null,
                                              title: v.title,
                                            });
                                            return;
                                          }
                                          setCiReMarkedUrls((prev) =>
                                            prev.includes(v.url)
                                              ? prev.filter((x) => x !== v.url)
                                              : [...prev, v.url]
                                          );
                                        }}
                                        className={`px-1.5 py-1 rounded-lg border text-[11px] font-bold inline-flex items-center gap-0.5 cursor-pointer transition ${
                                          (isDownloadedMarked || qItem?.status === 'completed') &&
                                          qItem?.ciReProjectId
                                            ? 'bg-orange-500 text-white border-orange-500 hover:bg-orange-600'
                                            : ciReMarkedUrls.includes(v.url) ||
                                              (batchCiReAutoEdit && checked) ||
                                              qItem?.ciReAutoEdit
                                            ? 'bg-orange-500/20 border-orange-500/60 text-orange-600 dark:text-orange-300 hover:bg-orange-500/30'
                                            : 'bg-slate-100 dark:bg-white/5 hover:bg-orange-500/15 hover:text-orange-600 dark:hover:text-orange-300 hover:border-orange-500/40 border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-300'
                                        }`}
                                        title={
                                          isDownloadedMarked || qItem?.status === 'completed'
                                            ? 'Gửi/Mở video này trong CI-RE Auto Edit'
                                            : ciReMarkedUrls.includes(v.url)
                                            ? 'Bỏ đánh dấu CI-RE Auto Edit cho video này'
                                            : 'Đánh dấu xử lý bằng CI-RE Auto Edit sau khi tải xong'
                                        }
                                      >
                                        <Scissors className="w-3.5 h-3.5" />
                                        <span>AI</span>
                                      </button>
                                      <button
                                        type="button"
                                        disabled={savingVideoId === v.id}
                                        onClick={() => void handleSaveSampleVideo(v)}
                                        className="p-1.5 rounded-lg bg-slate-100 dark:bg-white/5 hover:bg-violet-500/15 hover:text-violet-600 dark:hover:text-violet-300 border border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-300 cursor-pointer transition"
                                        title="Lưu vào Thư viện mẫu CI-06"
                                      >
                                        <BookmarkPlus className="w-3.5 h-3.5" />
                                      </button>
                                    </div>
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                )}

                {/* TAB: SAVED VIDEO FOLDERS (BY FOLDER NAME OR PROJECT) */}
                {activeTab === 'folders' && (
                  <div className="space-y-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <div className="relative">
                          <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                          <input
                            type="text"
                            value={folderSearch}
                            onChange={(e) => setFolderSearch(e.target.value)}
                            placeholder="Tìm tên thư mục..."
                            className="pl-8 pr-3 py-1.5 rounded-lg text-xs bg-white dark:bg-[#0c1021] border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200 w-48"
                          />
                        </div>
                        <select
                          value={folderFilterProject}
                          onChange={(e) => setFolderFilterProject(e.target.value)}
                          className="px-2.5 py-1.5 rounded-lg text-xs bg-white dark:bg-[#0c1021] border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200"
                        >
                          <option value="all">Tất cả dự án</option>
                          <option value="unassigned">Chưa gắn dự án</option>
                          {projects.map((p) => (
                            <option key={p.id} value={p.id}>
                              Dự án: {p.name}
                            </option>
                          ))}
                        </select>
                      </div>
                      {selectedChannel && (
                        <button
                          type="button"
                          onClick={openSaveFolderDialog}
                          className="px-3 py-1.5 rounded-lg bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-500/40 text-cyan-800 dark:text-cyan-100 text-xs font-semibold inline-flex items-center gap-1.5 transition cursor-pointer"
                        >
                          <FolderPlus className="w-3.5 h-3.5" />
                          <span>Lưu video kênh hiện tại vào thư mục</span>
                        </button>
                      )}
                    </div>

                    {filteredFolders.length === 0 ? (
                      <div className="p-10 text-center space-y-2 border border-dashed border-slate-200 dark:border-slate-700 rounded-xl">
                        <FolderOpen className="w-8 h-8 mx-auto text-slate-400" />
                        <p className="text-sm font-medium text-slate-700 dark:text-slate-200">
                          Chưa có thư mục video nào được lưu
                        </p>
                        <p className="text-xs text-slate-500 dark:text-slate-400">
                          Vào tab <strong>Video kênh &amp; Tải</strong>, tick chọn các video muốn giữ làm tư liệu rồi bấm <strong>Lưu thư mục</strong> để phân loại theo tên thư mục hoặc dự án riêng.
                        </p>
                      </div>
                    ) : (
                      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
                        <div className="lg:col-span-4 border border-slate-200/80 dark:border-slate-400/15 rounded-xl overflow-hidden divide-y divide-slate-200/60 dark:divide-slate-400/10">
                          {filteredFolders.map((f) => {
                            const isAct = activeFolder?.id === f.id;
                            const projName = f.projectId ? projectNameMap.get(f.projectId) : null;
                            return (
                              <div
                                key={f.id}
                                onClick={() => {
                                  setActiveFolderId(f.id);
                                  setSelectedFolderVideoUrls([]);
                                }}
                                className={`p-3 cursor-pointer flex items-start justify-between gap-2 transition ${
                                  isAct
                                    ? 'bg-violet-500/10 dark:bg-violet-500/20'
                                    : 'hover:bg-slate-50 dark:hover:bg-white/[0.03]'
                                }`}
                              >
                                <div className="min-w-0">
                                  <div className="text-xs font-bold text-slate-900 dark:text-white truncate">
                                    {f.name}
                                  </div>
                                  <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 truncate">
                                    {f.videos.length} video
                                    {projName ? ` · Dự án: ${projName}` : ' · Thư mục độc lập'}
                                  </div>
                                </div>
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void handleDeleteFolder(f.id);
                                  }}
                                  className="p-1 text-slate-400 hover:text-rose-500 cursor-pointer"
                                  title="Xóa thư mục"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            );
                          })}
                        </div>

                        <div className="lg:col-span-8 space-y-3">
                          {activeFolder && (
                            <>
                              <div className="p-3.5 rounded-xl bg-slate-50/90 dark:bg-white/[0.03] border border-slate-200/80 dark:border-slate-400/15 flex flex-wrap items-center justify-between gap-3">
                                <div className="min-w-0">
                                  <h4 className="text-sm font-bold text-slate-900 dark:text-white truncate">
                                    {activeFolder.name}
                                  </h4>
                                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                                    {activeFolder.description || `Nguồn: ${activeFolder.sourceChannelName || 'Nhiều kênh'}`} ·{' '}
                                    <span className="font-mono tabular-nums">{activeFolder.videos.length} video</span>
                                  </p>
                                </div>

                                <div className="flex flex-wrap items-center gap-2">
                                  <select
                                    value={activeFolder.projectId || ''}
                                    onChange={(e) =>
                                      void handleAssignFolderProject(activeFolder.id, e.target.value)
                                    }
                                    className="px-2.5 py-1.5 rounded-lg text-xs bg-white dark:bg-[#0c1021] border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200 max-w-[165px]"
                                    title="Gắn thư mục vào dự án phát triển kênh"
                                  >
                                    <option value="">Chưa gắn dự án</option>
                                    {projects.map((p) => (
                                      <option key={p.id} value={p.id}>
                                        Dự án: {p.name}
                                      </option>
                                    ))}
                                  </select>

                                  {batchDownloadBridge && (
                                    <>
                                      <button
                                        type="button"
                                        onClick={() => setBatchCiReAutoEdit((prev) => !prev)}
                                        className={`px-2 py-1.5 rounded-lg border text-xs font-bold inline-flex items-center gap-1 transition cursor-pointer whitespace-nowrap ${
                                          batchCiReAutoEdit
                                            ? 'bg-orange-500/20 border-orange-500/60 text-orange-600 dark:text-orange-300'
                                            : 'bg-white/75 dark:bg-[#0c1021]/80 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:border-orange-500/40 hover:text-orange-600 dark:hover:text-orange-300'
                                        }`}
                                        title="Bật Kéo + AI: video tải từ thư mục sẽ tải gốc sạch (bỏ qua Sub·Dịch·Lồng tiếng, logo & biến đổi khung hình) để xử lý cuối trong CI-RE"
                                      >
                                        <Scissors className="w-3.5 h-3.5" />
                                        <span>AI</span>
                                      </button>
                                      <button
                                        type="button"
                                        disabled={downloadingBatch || activeFolder.videos.length === 0}
                                        onClick={() => {
                                          const urls =
                                            selectedFolderVideoUrls.length > 0
                                              ? selectedFolderVideoUrls
                                              : activeFolder.videos.map((v) => v.url);
                                          void handleBatchDownloadVideos(
                                            urls,
                                            activeFolder.name,
                                            false,
                                            activeFolder.projectId || null,
                                            activeFolder.sourceChannelName || undefined
                                          );
                                        }}
                                        className="px-3 py-1.5 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/40 disabled:opacity-45 text-emerald-700 dark:text-emerald-200 text-xs font-semibold inline-flex items-center gap-1.5 transition cursor-pointer whitespace-nowrap"
                                      >
                                        <Download className="w-3.5 h-3.5" />
                                        <span>
                                          Tải{' '}
                                          {selectedFolderVideoUrls.length > 0
                                            ? `${selectedFolderVideoUrls.length} đã chọn`
                                            : `cả thư mục (${activeFolder.videos.length})`}
                                        </span>
                                      </button>
                                    </>
                                  )}
                                </div>
                              </div>

                              {duplicateDownloadPrompt && (
                                <div className="rounded-xl bg-amber-500/10 border border-amber-500/35 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                                  <div className="flex items-center gap-2 min-w-0">
                                    <AlertTriangle className="w-4 h-4 text-amber-500 shrink-0" />
                                    <span className="font-semibold text-amber-800 dark:text-amber-200">
                                      Có {duplicateDownloadPrompt.duplicateCount}/
                                      {duplicateDownloadPrompt.urls.length} video trong thư mục đã được tải về trước đó.
                                    </span>
                                  </div>
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    {duplicateDownloadPrompt.skippedUrls.length > 0 && (
                                      <button
                                        type="button"
                                        onClick={() =>
                                          void handleBatchDownloadVideos(
                                            duplicateDownloadPrompt.skippedUrls,
                                            duplicateDownloadPrompt.subfolderLabel,
                                            duplicateDownloadPrompt.openTab,
                                            duplicateDownloadPrompt.explicitProjectId,
                                            duplicateDownloadPrompt.explicitChannelName,
                                            true
                                          )
                                        }
                                        className="px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-semibold cursor-pointer"
                                      >
                                        Chỉ tải {duplicateDownloadPrompt.skippedUrls.length} chưa tải
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      onClick={() =>
                                        void handleBatchDownloadVideos(
                                          duplicateDownloadPrompt.urls,
                                          duplicateDownloadPrompt.subfolderLabel,
                                          duplicateDownloadPrompt.openTab,
                                          duplicateDownloadPrompt.explicitProjectId,
                                          duplicateDownloadPrompt.explicitChannelName,
                                          true
                                        )
                                      }
                                      className="px-2.5 py-1 rounded-lg bg-amber-500/20 border border-amber-500/40 text-amber-800 dark:text-amber-100 font-semibold cursor-pointer"
                                    >
                                      Vẫn tải lại
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => setDuplicateDownloadPrompt(null)}
                                      className="px-2 py-1 rounded-lg text-slate-500 hover:text-slate-800 dark:hover:text-white cursor-pointer"
                                    >
                                      Hủy
                                    </button>
                                  </div>
                                </div>
                              )}

                              <div className="overflow-x-auto border border-slate-200/80 dark:border-slate-400/15 rounded-xl">
                                <table className="w-full text-left border-collapse text-xs">
                                  <thead>
                                    <tr className="bg-slate-50/90 dark:bg-white/[0.03] border-b border-slate-200/80 dark:border-slate-400/15 text-[11px] uppercase text-slate-500">
                                      <th className="py-2 pl-3 pr-2 w-8">
                                        <input
                                          type="checkbox"
                                          checked={
                                            activeFolder.videos.length > 0 &&
                                            activeFolder.videos.every((v) =>
                                              selectedFolderVideoUrls.includes(v.url)
                                            )
                                          }
                                          onChange={(e) => {
                                            if (e.target.checked) {
                                              setSelectedFolderVideoUrls(
                                                activeFolder.videos.map((v) => v.url)
                                              );
                                            } else {
                                              setSelectedFolderVideoUrls([]);
                                            }
                                          }}
                                          className="rounded border-slate-300 dark:border-slate-600 text-violet-600 cursor-pointer"
                                        />
                                      </th>
                                      <th className="py-2 pr-3 font-semibold">Video đã lưu</th>
                                      <th className="py-2 px-2 font-semibold text-right">Lượt xem</th>
                                      <th className="py-2 px-2 font-semibold text-right">Thời lượng</th>
                                      <th className="py-2 pl-2 pr-3 font-semibold text-right">Thao tác</th>
                                    </tr>
                                  </thead>
                                  <tbody className="divide-y divide-slate-200/60 dark:divide-slate-400/10">
                                    {activeFolder.videos.map((v) => {
                                      const isSel = selectedFolderVideoUrls.includes(v.url);
                                      const dlStatus = getVideoDownloadStatus(v.url, v.id);
                                      const isDownloadedMarked =
                                        showDownloadedNotice && dlStatus.isDownloaded;
                                      return (
                                        <tr
                                          key={`${v.id}-${v.url}`}
                                          className={
                                            isDownloadedMarked
                                              ? 'bg-emerald-500/[0.04] dark:bg-emerald-500/[0.06] hover:bg-emerald-500/[0.08]'
                                              : 'hover:bg-slate-50/80 dark:hover:bg-white/[0.02]'
                                          }
                                        >
                                          <td className="py-2 pl-3 pr-2">
                                            <input
                                              type="checkbox"
                                              checked={isSel}
                                              onChange={() =>
                                                setSelectedFolderVideoUrls((prev) =>
                                                  prev.includes(v.url)
                                                    ? prev.filter((x) => x !== v.url)
                                                    : [...prev, v.url]
                                                )
                                              }
                                              className="rounded border-slate-300 dark:border-slate-600 text-violet-600 cursor-pointer"
                                            />
                                          </td>
                                          <td className="py-2 pr-3 max-w-[320px]">
                                            <a
                                              href={v.url}
                                              target="_blank"
                                              rel="noopener noreferrer"
                                              className="font-medium text-slate-900 dark:text-white hover:text-violet-600 dark:hover:text-cyan-400 line-clamp-1"
                                            >
                                              {v.title}
                                            </a>
                                            <div className="text-[11px] text-slate-500 dark:text-slate-400 flex flex-wrap items-center gap-1.5 mt-0.5">
                                              <span>{v.author || activeFolder.sourceChannelName}</span>
                                              {isDownloadedMarked && (
                                                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/35 text-emerald-700 dark:text-emerald-300 font-semibold">
                                                  <CheckCircle2 className="w-3 h-3" />
                                                  <span>Đã tải</span>
                                                </span>
                                              )}
                                            </div>
                                          </td>
                                          <td className="py-2 px-2 text-right font-mono tabular-nums">
                                            {formatNum(v.views)}
                                          </td>
                                          <td className="py-2 px-2 text-right font-mono tabular-nums text-slate-500">
                                            {formatDuration(v.durationSec)}
                                          </td>
                                          <td className="py-2 pl-2 pr-3 text-right whitespace-nowrap">
                                            <div className="inline-flex items-center gap-1">
                                              {batchDownloadBridge && (
                                                isDownloadedMarked ? (
                                                  <>
                                                    <span className="px-2 py-1 rounded-lg bg-emerald-500/15 border border-emerald-500/35 text-emerald-700 dark:text-emerald-300 font-semibold inline-flex items-center gap-1">
                                                      <CheckCircle2 className="w-3 h-3" />
                                                      <span>Đã tải</span>
                                                    </span>
                                                    <button
                                                      type="button"
                                                      onClick={() =>
                                                        void handleBatchDownloadVideos(
                                                          [v.url],
                                                          activeFolder.name,
                                                          false,
                                                          activeFolder.projectId || null,
                                                          activeFolder.sourceChannelName || undefined,
                                                          true
                                                        )
                                                      }
                                                      className="p-1.5 rounded-lg bg-slate-100 dark:bg-white/5 hover:bg-amber-500/15 hover:text-amber-600 border border-slate-200 dark:border-white/10 text-slate-500 dark:text-slate-400 transition cursor-pointer"
                                                      title="Tải lại video này"
                                                    >
                                                      <RotateCcw className="w-3.5 h-3.5" />
                                                    </button>
                                                  </>
                                                ) : (
                                                  <button
                                                    type="button"
                                                    onClick={() =>
                                                      void handleBatchDownloadVideos(
                                                        [v.url],
                                                        activeFolder.name,
                                                        false,
                                                        activeFolder.projectId || null,
                                                        activeFolder.sourceChannelName || undefined
                                                      )
                                                    }
                                                    className="p-1.5 rounded-lg bg-emerald-500/12 hover:bg-emerald-500/22 border border-emerald-500/30 text-emerald-700 dark:text-emerald-300 transition cursor-pointer"
                                                    title="Tải video này"
                                                  >
                                                    <Download className="w-3.5 h-3.5" />
                                                  </button>
                                                )
                                              )}
                                              {batchDownloadBridge && (
                                                <button
                                                  type="button"
                                                  onClick={() => {
                                                    if (isDownloadedMarked && batchDownloadBridge.onOpenCiRe) {
                                                      const fQItem =
                                                        dlStatus.queueItem ||
                                                        findMatchingQueueItem(queueItems, v.url, v.id);
                                                      batchDownloadBridge.onOpenCiRe({
                                                        projectId: fQItem?.ciReProjectId || null,
                                                        jobId: fQItem?.jobId || null,
                                                        contentId:
                                                          fQItem?.ciContentId ||
                                                          dlStatus.ciContentId ||
                                                          null,
                                                        title: v.title,
                                                      });
                                                      return;
                                                    }
                                                    setCiReMarkedUrls((prev) =>
                                                      prev.includes(v.url)
                                                        ? prev.filter((x) => x !== v.url)
                                                        : [...prev, v.url]
                                                    );
                                                  }}
                                                  className={`px-1.5 py-1 rounded-lg border text-[11px] font-bold inline-flex items-center gap-0.5 transition cursor-pointer ${
                                                    ciReMarkedUrls.includes(v.url) ||
                                                    (batchCiReAutoEdit && isSel)
                                                      ? 'bg-orange-500/20 border-orange-500/60 text-orange-600 dark:text-orange-300'
                                                      : 'bg-slate-100 dark:bg-white/5 hover:bg-orange-500/15 hover:text-orange-600 dark:hover:text-orange-300 hover:border-orange-500/40 border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-300'
                                                  }`}
                                                  title={
                                                    isDownloadedMarked
                                                      ? 'Gửi/Mở video này trong CI-RE Auto Edit'
                                                      : 'Đánh dấu xử lý bằng CI-RE Auto Edit sau khi tải'
                                                  }
                                                >
                                                  <Scissors className="w-3.5 h-3.5" />
                                                  <span>AI</span>
                                                </button>
                                              )}
                                              <button
                                                type="button"
                                                onClick={() =>
                                                  void handleRemoveVideoFromFolder(
                                                    activeFolder.id,
                                                    v.url
                                                  )
                                                }
                                                className="p-1.5 rounded-lg text-slate-400 hover:text-rose-500 cursor-pointer"
                                                title="Gỡ khỏi thư mục"
                                              >
                                                <Trash2 className="w-3.5 h-3.5" />
                                              </button>
                                            </div>
                                          </td>
                                        </tr>
                                      );
                                    })}
                                  </tbody>
                                </table>
                              </div>
                            </>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* TAB: Overview & 6-Criteria Score */}
                {activeTab === 'overview' && selectedChannel && (
                  <div className="space-y-5">
                    <div className="text-xs text-slate-600 dark:text-slate-300 bg-slate-50 dark:bg-white/[0.03] border border-slate-200/80 dark:border-slate-400/15 rounded-xl px-3.5 py-2.5">
                      {selectedChannel.trustMeta.limitations?.join(' · ') ||
                        `Nguồn: ${selectedChannel.trustMeta.dataSource} · Mẫu ${selectedChannel.trustMeta.sampleSize} video.`}
                    </div>

                    <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
                      {[
                        { label: 'Điểm tổng', value: `${selectedChannel.scoreBreakdown.overallScore}/100` },
                        { label: 'Sub công khai', value: formatNum(selectedChannel.subscriberCount) },
                        { label: 'View TB', value: formatNum(selectedChannel.observedMetrics.avgViews) },
                        { label: 'View Trung vị', value: formatNum(selectedChannel.observedMetrics.medianViews) },
                        {
                          label: 'Video / Tuần',
                          value: selectedChannel.observedMetrics.estimatedUploadsPerWeek
                            ? `${selectedChannel.observedMetrics.estimatedUploadsPerWeek}`
                            : '—',
                        },
                        { label: 'Tỷ lệ Shorts', value: `${selectedChannel.observedMetrics.shortRatioPct}%` },
                      ].map((kpi) => (
                        <div
                          key={kpi.label}
                          className="p-3 rounded-xl bg-slate-50/90 dark:bg-white/[0.03] border border-slate-200/80 dark:border-slate-400/15"
                        >
                          <div className="text-[11px] text-slate-500 dark:text-slate-400">{kpi.label}</div>
                          <div className="text-base font-bold font-mono tabular-nums text-slate-900 dark:text-white mt-1">
                            {kpi.value}
                          </div>
                        </div>
                      ))}
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                      <div className="space-y-2">
                        <h4 className="text-sm font-bold text-slate-900 dark:text-white">
                          Tóm tắt phân tích kênh
                        </h4>
                        <p className="text-sm text-slate-700 dark:text-slate-300 leading-relaxed">
                          {selectedChannel.analysis.overviewSummary}
                        </p>
                      </div>

                      <div className="space-y-2.5">
                        <h4 className="text-sm font-bold text-slate-900 dark:text-white">
                          Chấm điểm 6 tiêu chí (Trọng số Mục 5.3A)
                        </h4>
                        {[
                          { label: 'Sức hút nội dung (20%)', v: selectedChannel.scoreBreakdown.contentAppeal },
                          { label: 'Hiệu suất video (20%)', v: selectedChannel.scoreBreakdown.videoPerformance },
                          { label: 'Độ nhất quán (15%)', v: selectedChannel.scoreBreakdown.consistency },
                          { label: 'Tiềm năng tăng trưởng (15%)', v: selectedChannel.scoreBreakdown.growthPotential },
                          { label: 'Giữ chân khán giả (15%)', v: selectedChannel.scoreBreakdown.audienceRetention },
                          { label: 'Khả năng kiếm tiền (15%)', v: selectedChannel.scoreBreakdown.monetizationPotential },
                        ].map((row) => (
                          <div key={row.label} className="space-y-1">
                            <div className="flex justify-between text-xs">
                              <span className="text-slate-600 dark:text-slate-300">{row.label}</span>
                              <span className="font-mono tabular-nums font-semibold text-slate-900 dark:text-white">
                                {row.v}
                              </span>
                            </div>
                            <div className="h-1.5 rounded-full bg-slate-200/80 dark:bg-white/10 overflow-hidden">
                              <div
                                className="h-full bg-cyan-500/75 rounded-full"
                                style={{ width: `${Math.min(100, Math.max(0, row.v))}%` }}
                              />
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                )}

                {/* TAB: Positioning & Core Topics */}
                {activeTab === 'positioning' && selectedChannel && (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                    <div className="space-y-3">
                      <h4 className="text-sm font-bold text-slate-900 dark:text-white">
                        Định vị &amp; Khán giả mục tiêu
                      </h4>
                      <p className="text-sm text-slate-700 dark:text-slate-300 leading-relaxed">
                        {selectedChannel.analysis.positioning}
                      </p>
                      <p className="text-xs text-slate-600 dark:text-slate-400">
                        <strong className="text-slate-900 dark:text-white">Khán giả chính:</strong>{' '}
                        {selectedChannel.analysis.targetAudience}
                      </p>
                    </div>
                    <div className="space-y-4">
                      <div>
                        <h4 className="text-sm font-bold text-slate-900 dark:text-white mb-2">
                          Trụ cột chủ đề cốt lõi
                        </h4>
                        <ul className="list-disc pl-4 space-y-1 text-xs text-slate-700 dark:text-slate-300">
                          {selectedChannel.analysis.coreTopics.map((t, i) => (
                            <li key={i}>{t}</li>
                          ))}
                        </ul>
                      </div>
                      {selectedChannel.observedMetrics.topKeywords.length > 0 && (
                        <div>
                          <h4 className="text-xs font-bold text-slate-900 dark:text-white mb-1">
                            Từ khóa lặp lại nhiều trong tiêu đề thực tế
                          </h4>
                          <p className="text-xs text-slate-600 dark:text-slate-400">
                            {selectedChannel.observedMetrics.topKeywords.join(' · ')}
                          </p>
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {/* TAB: Cadence & Format */}
                {activeTab === 'cadence' && selectedChannel && (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                    <div className="space-y-3">
                      <h4 className="text-sm font-bold text-slate-900 dark:text-white">
                        Đánh giá tần suất đăng &amp; Kỷ luật xuất bản
                      </h4>
                      <p className="text-sm text-slate-700 dark:text-slate-300 leading-relaxed">
                        {selectedChannel.analysis.cadenceAssessment}
                      </p>
                      <div className="grid grid-cols-2 gap-3 pt-2">
                        <div className="p-3 rounded-xl bg-slate-50/90 dark:bg-white/[0.03] border border-slate-200/80 dark:border-slate-400/15">
                          <div className="text-xs text-slate-500">Thời lượng TB</div>
                          <div className="text-base font-bold font-mono tabular-nums text-slate-900 dark:text-white mt-0.5">
                            {formatDuration(selectedChannel.observedMetrics.avgDurationSec)}
                          </div>
                        </div>
                        <div className="p-3 rounded-xl bg-slate-50/90 dark:bg-white/[0.03] border border-slate-200/80 dark:border-slate-400/15">
                          <div className="text-xs text-slate-500">Tỷ lệ Short (&le;65s)</div>
                          <div className="text-base font-bold font-mono tabular-nums text-slate-900 dark:text-white mt-0.5">
                            {selectedChannel.observedMetrics.shortRatioPct}%
                          </div>
                        </div>
                      </div>
                    </div>
                    <div className="space-y-2">
                      <h4 className="text-sm font-bold text-slate-900 dark:text-white">
                        Chiến lược định dạng nội dung
                      </h4>
                      <p className="text-sm text-slate-700 dark:text-slate-300 leading-relaxed">
                        {selectedChannel.analysis.formatStrategy}
                      </p>
                    </div>
                  </div>
                )}

                {/* TAB: Hooks, Titles & Adaptation Ideas */}
                {activeTab === 'hooks' && selectedChannel && (
                  <div className="space-y-5">
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                      <div className="space-y-2">
                        <h4 className="text-sm font-bold text-slate-900 dark:text-white">
                          Công thức Hook mở đầu
                        </h4>
                        <ul className="list-disc pl-4 space-y-1.5 text-xs text-slate-700 dark:text-slate-300">
                          {selectedChannel.analysis.hookPatterns.map((h, i) => (
                            <li key={i}>{h}</li>
                          ))}
                        </ul>
                      </div>
                      <div className="space-y-2">
                        <h4 className="text-sm font-bold text-slate-900 dark:text-white">
                          Mẫu đặt tiêu đề lặp lại
                        </h4>
                        <ul className="list-disc pl-4 space-y-1.5 text-xs text-slate-700 dark:text-slate-300">
                          {selectedChannel.analysis.titleFormulas.map((t, i) => (
                            <li key={i}>{t}</li>
                          ))}
                        </ul>
                      </div>
                    </div>

                    <div className="space-y-1.5 pt-4 border-t border-slate-200/70 dark:border-slate-400/15">
                      <h4 className="text-sm font-bold text-slate-900 dark:text-white">
                        Cấu trúc kể chuyện (Storytelling)
                      </h4>
                      <p className="text-sm text-slate-700 dark:text-slate-300 leading-relaxed">
                        {selectedChannel.analysis.storytellingStructure}
                      </p>
                    </div>

                    <div className="space-y-2 pt-4 border-t border-slate-200/70 dark:border-slate-400/15">
                      <h4 className="text-sm font-bold text-slate-900 dark:text-white">
                        Ý tưởng biến thể nội dung gốc
                      </h4>
                      <div className="space-y-2">
                        {selectedChannel.analysis.adaptationIdeas.map((idea, idx) => (
                          <div
                            key={idx}
                            className="flex items-center justify-between gap-3 p-2.5 rounded-xl bg-slate-50/90 dark:bg-white/[0.03] border border-slate-200/80 dark:border-slate-400/15 text-xs"
                          >
                            <span className="text-slate-700 dark:text-slate-200">{idea}</span>
                            <button
                              type="button"
                              onClick={() =>
                                onOpenStudioWithIdea(
                                  `[Học cấu trúc từ ${selectedChannel.channelName}] ${idea}`,
                                  selectedChannel.channelName
                                )
                              }
                              className="px-2.5 py-1 rounded-lg bg-violet-500/15 hover:bg-violet-500/25 border border-violet-400/35 text-violet-700 dark:text-violet-200 font-semibold inline-flex items-center gap-1 whitespace-nowrap shrink-0 transition cursor-pointer"
                            >
                              <Clapperboard className="w-3 h-3" />
                              <span>Mở Studio</span>
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                )}

                {/* TAB: SWOT */}
                {activeTab === 'swot' && selectedChannel && (
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
                    <div className="space-y-2">
                      <h4 className="text-sm font-bold text-emerald-700 dark:text-emerald-400">
                        Điểm mạnh cốt lõi
                      </h4>
                      <ul className="list-disc pl-4 space-y-1.5 text-xs text-slate-700 dark:text-slate-300">
                        {selectedChannel.analysis.strengths.map((s, i) => (
                          <li key={i}>{s}</li>
                        ))}
                      </ul>
                    </div>
                    <div className="space-y-2">
                      <h4 className="text-sm font-bold text-amber-700 dark:text-amber-400">
                        Điểm yếu / Lỗ hổng
                      </h4>
                      <ul className="list-disc pl-4 space-y-1.5 text-xs text-slate-700 dark:text-slate-300">
                        {selectedChannel.analysis.weaknesses.map((w, i) => (
                          <li key={i}>{w}</li>
                        ))}
                      </ul>
                    </div>
                    <div className="space-y-2">
                      <h4 className="text-sm font-bold text-violet-700 dark:text-cyan-400">
                        Cơ hội vượt đối thủ
                      </h4>
                      <ul className="list-disc pl-4 space-y-1.5 text-xs text-slate-700 dark:text-slate-300">
                        {selectedChannel.analysis.opportunitiesToOutperform.map((o, i) => (
                          <li key={i}>{o}</li>
                        ))}
                      </ul>
                    </div>
                  </div>
                )}

                {/* TAB: Revenue Estimate */}
                {activeTab === 'revenue' && selectedChannel && (
                  <div className="space-y-4">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div>
                        <h4 className="text-sm font-bold text-slate-900 dark:text-white">
                          Ước tính doanh thu hàng tháng (3 kịch bản RPM)
                        </h4>
                        <p className="text-xs text-slate-500 mt-0.5">
                          {selectedChannel.revenueEstimate.monetizationProgram} ·{' '}
                          {selectedChannel.revenueEstimate.videoFormat}
                        </p>
                      </div>
                      <div className="flex items-center gap-3 text-xs">
                        <label className="flex items-center gap-1.5">
                          <span className="text-slate-500">Views/tháng:</span>
                          <input
                            type="number"
                            min={1000}
                            step={25000}
                            value={simViews}
                            onChange={(e) => setSimViews(Number(e.target.value) || 0)}
                            className="w-28 px-2 py-1 rounded-lg font-mono tabular-nums bg-white dark:bg-[#0c1021] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
                          />
                        </label>
                        <label className="flex items-center gap-1.5">
                          <span className="text-slate-500">RPM Base ($):</span>
                          <input
                            type="number"
                            min={0.05}
                            step={0.1}
                            value={simRpmBase}
                            onChange={(e) => setSimRpmBase(Number(e.target.value) || 0)}
                            className="w-20 px-2 py-1 rounded-lg font-mono tabular-nums bg-white dark:bg-[#0c1021] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
                          />
                        </label>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                      <div className="p-4 rounded-xl bg-slate-50/90 dark:bg-white/[0.03] border border-slate-200/80 dark:border-slate-400/15">
                        <div className="text-xs text-slate-500">Kịch bản Thấp</div>
                        <div className="text-xl font-bold font-mono tabular-nums text-slate-900 dark:text-white mt-1">
                          $
                          {Math.round(
                            (simViews / 1000) * selectedChannel.revenueEstimate.rpmLowUsd
                          ).toLocaleString()}
                        </div>
                        <div className="text-xs font-mono text-slate-500 mt-1">
                          RPM ${selectedChannel.revenueEstimate.rpmLowUsd}
                        </div>
                      </div>
                      <div className="p-4 rounded-xl bg-violet-500/10 border border-violet-500/30">
                        <div className="text-xs text-violet-700 dark:text-violet-300 font-semibold">
                          Kịch bản Cơ sở (Base)
                        </div>
                        <div className="text-xl font-bold font-mono tabular-nums text-slate-900 dark:text-white mt-1">
                          ${Math.round((simViews / 1000) * simRpmBase).toLocaleString()}
                        </div>
                        <div className="text-xs font-mono text-violet-700 dark:text-violet-300 mt-1">
                          RPM ${simRpmBase}
                        </div>
                      </div>
                      <div className="p-4 rounded-xl bg-slate-50/90 dark:bg-white/[0.03] border border-slate-200/80 dark:border-slate-400/15">
                        <div className="text-xs text-slate-500">Kịch bản Cao</div>
                        <div className="text-xl font-bold font-mono tabular-nums text-slate-900 dark:text-white mt-1">
                          $
                          {Math.round(
                            (simViews / 1000) * selectedChannel.revenueEstimate.rpmHighUsd
                          ).toLocaleString()}
                        </div>
                        <div className="text-xs font-mono text-slate-500 mt-1">
                          RPM ${selectedChannel.revenueEstimate.rpmHighUsd}
                        </div>
                      </div>
                    </div>
                  </div>
                )}

                {/* TAB: Multi-Channel Comparison */}
                {activeTab === 'compare' && (
                  <div className="space-y-5">
                    {comparedChannels.length < 2 ? (
                      <div className="p-8 text-center text-xs text-slate-500 space-y-2">
                        <GitCompare className="w-7 h-7 mx-auto text-slate-400" />
                        <p>
                          Tick chọn từ <strong>2 đến 10 kênh</strong> ở danh sách bên trái, sau đó bấm nút{' '}
                          <strong>So sánh kênh</strong> ở góc trên bên phải.
                        </p>
                      </div>
                    ) : (
                      <>
                        <div className="overflow-x-auto">
                          <table className="w-full text-left border-collapse text-xs">
                            <thead>
                              <tr className="border-b border-slate-200/80 dark:border-slate-400/15 text-slate-500">
                                <th className="py-2 pr-3 font-medium">Kênh</th>
                                <th className="py-2 px-2 font-medium text-right">Tổng điểm</th>
                                <th className="py-2 px-2 font-medium text-right">Nội dung</th>
                                <th className="py-2 px-2 font-medium text-right">Hiệu suất</th>
                                <th className="py-2 px-2 font-medium text-right">Tăng trưởng</th>
                                <th className="py-2 px-2 font-medium text-right">Kiếm tiền</th>
                                <th className="py-2 px-2 font-medium text-right">View TB</th>
                                <th className="py-2 pl-2 font-medium text-right">Base $/tháng</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-200/60 dark:divide-slate-400/10">
                              {comparedChannels.map((c) => (
                                <tr key={c.id} className="hover:bg-slate-50/80 dark:hover:bg-white/[0.02]">
                                  <td className="py-2.5 pr-3 font-semibold text-slate-900 dark:text-white">
                                    {c.channelName}{' '}
                                    <span className="font-normal text-slate-400 uppercase">({c.platform})</span>
                                  </td>
                                  <td className="py-2.5 px-2 text-right font-mono tabular-nums font-bold text-violet-600 dark:text-violet-300">
                                    {c.scoreBreakdown.overallScore}
                                  </td>
                                  <td className="py-2.5 px-2 text-right font-mono tabular-nums">
                                    {c.scoreBreakdown.contentAppeal}
                                  </td>
                                  <td className="py-2.5 px-2 text-right font-mono tabular-nums">
                                    {c.scoreBreakdown.videoPerformance}
                                  </td>
                                  <td className="py-2.5 px-2 text-right font-mono tabular-nums">
                                    {c.scoreBreakdown.growthPotential}
                                  </td>
                                  <td className="py-2.5 px-2 text-right font-mono tabular-nums">
                                    {c.scoreBreakdown.monetizationPotential}
                                  </td>
                                  <td className="py-2.5 px-2 text-right font-mono tabular-nums">
                                    {formatNum(c.observedMetrics.avgViews)}
                                  </td>
                                  <td className="py-2.5 pl-2 text-right font-mono tabular-nums">
                                    ${c.revenueEstimate.revenueBaseUsd.toLocaleString()}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>

                        {comparison && (
                          <div className="pt-4 border-t border-slate-200/70 dark:border-slate-400/15 space-y-4">
                            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                              <div className="p-3 rounded-xl bg-slate-50/90 dark:bg-white/[0.03] border border-slate-200/80 dark:border-slate-400/15">
                                <div className="text-[11px] text-slate-500">Dẫn đầu tổng thể</div>
                                <div className="text-sm font-bold text-slate-900 dark:text-white mt-0.5">
                                  {comparison.bestOverallChannelName}
                                </div>
                              </div>
                              <div className="p-3 rounded-xl bg-slate-50/90 dark:bg-white/[0.03] border border-slate-200/80 dark:border-slate-400/15">
                                <div className="text-[11px] text-slate-500">Tăng trưởng tốt nhất</div>
                                <div className="text-sm font-bold text-slate-900 dark:text-white mt-0.5">
                                  {comparison.bestGrowthChannelName}
                                </div>
                              </div>
                              <div className="p-3 rounded-xl bg-slate-50/90 dark:bg-white/[0.03] border border-slate-200/80 dark:border-slate-400/15">
                                <div className="text-[11px] text-slate-500">Kiếm tiền mạnh nhất</div>
                                <div className="text-sm font-bold text-slate-900 dark:text-white mt-0.5">
                                  {comparison.bestMonetizationChannelName}
                                </div>
                              </div>
                            </div>

                            <p className="text-sm text-slate-700 dark:text-slate-300 leading-relaxed">
                              {comparison.executiveVerdict}
                            </p>

                            <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
                              <div>
                                <h4 className="text-xs font-bold text-slate-900 dark:text-white mb-2">
                                  Điểm khác biệt cốt lõi
                                </h4>
                                <ul className="list-disc pl-4 space-y-1 text-xs text-slate-700 dark:text-slate-300">
                                  {comparison.keyDifferentiators.map((d, i) => (
                                    <li key={i}>{d}</li>
                                  ))}
                                </ul>
                              </div>
                              <div>
                                <h4 className="text-xs font-bold text-slate-900 dark:text-white mb-2">
                                  Playbook chiến thắng đề xuất
                                </h4>
                                <ul className="list-disc pl-4 space-y-1 text-xs text-slate-700 dark:text-slate-300">
                                  {comparison.winningPlaybook.map((p, i) => (
                                    <li key={i}>{p}</li>
                                  ))}
                                </ul>
                              </div>
                            </div>
                          </div>
                        )}
                      </>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Save Videos to Named Folder / Project Modal */}
      {showSaveFolderModal && selectedChannel && (
        <div className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-sm flex items-center justify-center p-4">
          <form
            onSubmit={handleConfirmSaveFolder}
            className="w-full max-w-md rounded-2xl bg-white dark:bg-[#0d1122] border border-slate-200 dark:border-slate-700/80 shadow-2xl p-5 space-y-4"
          >
            <div className="flex items-center justify-between">
              <div>
                <h3 className="font-display text-base font-bold text-slate-900 dark:text-white">
                  Lưu danh sách video vào Thư mục / Dự án
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Sẽ lưu{' '}
                  <strong className="font-mono text-violet-600 dark:text-cyan-400">
                    {selectedVideoUrls.length > 0
                      ? `${selectedVideoUrls.length} video đang tick`
                      : `tất cả ${filteredChannelVideos.length} video đang hiển thị`}
                  </strong>{' '}
                  của kênh {selectedChannel.channelName}.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowSaveFolderModal(false)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {folders.length > 0 && (
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setSaveFolderMode('new')}
                  className={`py-2 px-3 rounded-xl text-xs font-semibold border transition cursor-pointer ${
                    saveFolderMode === 'new'
                      ? 'bg-cyan-500/15 border-cyan-500/45 text-cyan-700 dark:text-cyan-200'
                      : 'bg-slate-100/80 dark:bg-[#0c1021]/90 text-slate-600 dark:text-slate-400 border-slate-200 dark:border-slate-400/20 hover:border-slate-300 dark:hover:border-slate-400/35'
                  }`}
                >
                  Tạo thư mục mới
                </button>
                <button
                  type="button"
                  onClick={() => setSaveFolderMode('existing')}
                  className={`py-2 px-3 rounded-xl text-xs font-semibold border transition cursor-pointer ${
                    saveFolderMode === 'existing'
                      ? 'bg-cyan-500/15 border-cyan-500/45 text-cyan-700 dark:text-cyan-200'
                      : 'bg-slate-100/80 dark:bg-[#0c1021]/90 text-slate-600 dark:text-slate-400 border-slate-200 dark:border-slate-400/20 hover:border-slate-300 dark:hover:border-slate-400/35'
                  }`}
                >
                  Thêm vào thư mục sẵn có
                </button>
              </div>
            )}

            {saveFolderMode === 'new' ? (
              <div className="space-y-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Tên thư mục video
                  </label>
                  <input
                    type="text"
                    required
                    value={newFolderName}
                    onChange={(e) => setNewFolderName(e.target.value)}
                    placeholder="VD: Nguồn Shorts Kinh Doanh, Tư liệu kênh Tech..."
                    className="w-full px-3 py-2 rounded-xl text-sm bg-slate-50 dark:bg-[#070a14] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Gắn vào Dự án kênh riêng (tùy chọn)
                  </label>
                  <select
                    value={newFolderProjectId}
                    onChange={(e) => setNewFolderProjectId(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl text-sm bg-slate-50 dark:bg-[#070a14] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
                  >
                    <option value="">Lưu độc lập theo tên thư mục</option>
                    {projects.map((p) => (
                      <option key={p.id} value={p.id}>
                        Dự án: {p.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Ghi chú kế hoạch phát triển (tùy chọn)
                  </label>
                  <input
                    type="text"
                    value={newFolderDesc}
                    onChange={(e) => setNewFolderDesc(e.target.value)}
                    placeholder="Ghi chú ý tưởng làm lại, phong cách dựng..."
                    className="w-full px-3 py-2 rounded-xl text-sm bg-slate-50 dark:bg-[#070a14] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
                  />
                </div>
              </div>
            ) : (
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Chọn thư mục đích
                </label>
                <select
                  value={targetFolderId}
                  onChange={(e) => setTargetFolderId(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl text-sm bg-slate-50 dark:bg-[#070a14] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
                >
                  {folders.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.name} ({f.videos.length} video)
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-200 dark:border-slate-800">
              <button
                type="button"
                onClick={() => setShowSaveFolderModal(false)}
                className="px-3.5 py-2 rounded-xl text-xs font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-white/5 cursor-pointer"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={savingFolder}
                className="px-4 py-2 rounded-xl bg-cyan-500/18 hover:bg-cyan-500/28 border border-cyan-500/45 disabled:opacity-50 text-cyan-800 dark:text-cyan-100 text-xs font-semibold inline-flex items-center gap-1.5 transition cursor-pointer"
              >
                {savingFolder ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <FolderPlus className="w-3.5 h-3.5" />
                )}
                <span>Lưu danh sách</span>
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
