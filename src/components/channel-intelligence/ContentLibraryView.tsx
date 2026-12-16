import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ClipboardCopy,
  ExternalLink,
  Film,
  FolderOpen,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Send,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
  Video,
  Wand2,
  XCircle,
} from 'lucide-react';
import type {
  CiAspectRatio,
  CiContentItem,
  CiContentPipelineStats,
  CiContentSourceModule,
  CiContentWorkflowStatus,
  CiPlatformCopyVariant,
  CiPlatformId,
  CiProject,
  CiPublishJob,
  CiPublishScheduleMode,
  CiPublishVisibility,
  CiSocialAccount,
} from '../../types/channelIntelligence';
import {
  browseCiLocalDirectoryApi,
  type CiLocalBrowseResult,
  type CiLocalFsCapabilities,
  createCiContentItem,
  decideCiContentApprovalApi,
  deleteCiContentItemApi,
  directPublishCiContentApi,
  fetchCiContentItems,
  fetchCiLocalFsCapabilities,
  fetchCiProjects,
  fetchCiSocialAccounts,
  generateCiContentPlanApi,
  linkCiLocalDiskFilesApi,
  packageCiContentMetadataApi,
  reanalyzeCiContentVideoApi,
  runCiContentQaCheckApi,
  syncStudioVideosToCiContent,
  updateCiContentItemApi,
  uploadLocalVideoForCiContent,
} from '../../lib/channelIntelligenceDb';

interface ContentLibraryViewProps {
  initialProjectId?: string | null;
  initialContentId?: string | null;
  onClearInitialTarget?: () => void;
  isActive?: boolean;
  onOpenStudioWithIdea: (ideaPrompt: string, projectName: string) => void;
  onOpenPublishingCenter?: () => void;
  onDataChanged: () => void;
}

const WORKFLOW_LABELS: Record<CiContentWorkflowStatus, string> = {
  idea: 'Ý tưởng',
  scripting: 'Kịch bản',
  in_production: 'Đang dựng',
  ready_for_review: 'Chờ duyệt',
  approved: 'Đã duyệt',
  scheduled: 'Đã lên lịch',
  published: 'Đã đăng',
  archived: 'Lưu trữ',
};

const SOURCE_LABELS: Record<CiContentSourceModule, string> = {
  ai_plan: 'AI Kế hoạch',
  studio: 'Studio',
  derivative: 'Video Phái Sinh',
  video_to_video: 'Video-to-Video',
  batch_download: 'Tải xuống Hàng loạt',
  manual: 'Thủ công',
};

const PLATFORM_LABELS: Record<CiPlatformId, string> = {
  youtube: 'YouTube',
  tiktok: 'TikTok',
  facebook: 'Facebook',
};

function statusTone(status: CiContentWorkflowStatus): string {
  switch (status) {
    case 'approved':
    case 'scheduled':
      return 'text-emerald-700 dark:text-emerald-300 bg-emerald-500/12 border-emerald-500/30';
    case 'published':
      return 'text-blue-700 dark:text-blue-300 bg-blue-500/12 border-blue-500/30';
    case 'ready_for_review':
      return 'text-violet-700 dark:text-violet-300 bg-violet-500/12 border-violet-500/30';
    case 'in_production':
    case 'scripting':
      return 'text-sky-700 dark:text-sky-300 bg-sky-500/12 border-sky-500/30';
    default:
      return 'text-slate-700 dark:text-slate-300 bg-slate-500/10 border-slate-400/30';
  }
}

function isPlayableVideoUrl(url: string): boolean {
  const v = (url || '').trim();
  if (!v) return false;
  if (v.startsWith('/api/')) return true;
  return /\.(mp4|webm|mov)(\?.*)?$/i.test(v);
}

const CJK_REGEX = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/;

function needsAiMetadataOptimize(item: CiContentItem): boolean {
  const title = (item.title || '').trim();
  const notes = (item.notes || '').trim();
  const tags = item.tags || [];
  if (!title || title.length < 6) return true;
  if (/nguồn tham khảo:|thời lượng:\s*\d+\s*giây|agent\s*08/i.test(notes)) return true;
  if (tags.some((t) => /^#(reup|reupload)$/i.test(t.trim()))) return true;
  const lang = (item.language || 'Tiếng Việt').toLowerCase();
  const expectsLatin = lang.includes('việt') || lang.includes('viet') || lang.includes('english') || lang.includes('anh');
  if (expectsLatin && (CJK_REGEX.test(title) || CJK_REGEX.test(notes))) return true;
  if (item.sourceModule === 'batch_download') {
    if (!item.platformCopy || Object.keys(item.platformCopy).length === 0) return true;
    if ((item.trustMeta?.confidenceScore ?? 100) < 65) return true;
  }
  return false;
}

export const ContentLibraryView: React.FC<ContentLibraryViewProps> = ({
  initialProjectId,
  initialContentId,
  onClearInitialTarget,
  isActive = true,
  onOpenStudioWithIdea,
  onOpenPublishingCenter,
  onDataChanged,
}) => {
  const [projects, setProjects] = useState<CiProject[]>([]);
  const [items, setItems] = useState<CiContentItem[]>([]);
  const [stats, setStats] = useState<CiContentPipelineStats>({
    total: 0,
    idea: 0,
    inProduction: 0,
    pendingApproval: 0,
    approved: 0,
    published: 0,
  });
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [noticeMsg, setNoticeMsg] = useState('');

  // Filters
  const [filterProject, setFilterProject] = useState<string>(initialProjectId || 'all');
  const [filterStatus, setFilterStatus] = useState<string>('all');
  const [filterPlatform, setFilterPlatform] = useState<string>('all');
  const [filterSource, setFilterSource] = useState<string>('all');
  const [filterReadiness, setFilterReadiness] = useState<'all' | 'needs_ai' | 'ready'>('all');
  const [searchQuery, setSearchQuery] = useState('');

  // Selection & Inspector tab
  const [selectedId, setSelectedId] = useState<string | null>(initialContentId || null);
  const [inspectorTab, setInspectorTab] = useState<'production' | 'metadata' | 'qa' | 'approval'>(
    'production'
  );
  const [metadataPlatformTab, setMetadataPlatformTab] = useState<CiPlatformId>('youtube');

  // Action drawers
  const [showAddForm, setShowAddForm] = useState(false);
  const [showAiPlanForm, setShowAiPlanForm] = useState(false);

  // Manual create state
  const [newTitle, setNewTitle] = useState('');
  const [newProjectId, setNewProjectId] = useState('');
  const [newSource, setNewSource] = useState<CiContentSourceModule>('studio');
  const [newAspect, setNewAspect] = useState<CiAspectRatio>('9:16');
  const [newPlatforms, setNewPlatforms] = useState<CiPlatformId[]>(['youtube', 'tiktok']);
  const [newMediaUrl, setNewMediaUrl] = useState('');
  const [newLocalFile, setNewLocalFile] = useState('');
  const [newHook, setNewHook] = useState('');
  const [newOutline, setNewOutline] = useState('');
  const [creating, setCreating] = useState(false);

  // AI Batch Planner state
  const [planProjectId, setPlanProjectId] = useState('');
  const [planCount, setPlanCount] = useState(5);
  const [planAspect, setPlanAspect] = useState<CiAspectRatio>('9:16');
  const [planFocus, setPlanFocus] = useState('');
  const [planLanguage, setPlanLanguage] = useState('Tiếng Việt');
  const [planningAi, setPlanningAi] = useState(false);

  // Sync Studio state
  const [syncingStudio, setSyncingStudio] = useState(false);

  // Inspector edit buffers
  const [editTitle, setEditTitle] = useState('');
  const [editProjectId, setEditProjectId] = useState('');
  const [editPillar, setEditPillar] = useState('');
  const [editAspect, setEditAspect] = useState<CiAspectRatio>('9:16');
  const [editDuration, setEditDuration] = useState('');
  const [editLanguage, setEditLanguage] = useState('Tiếng Việt');
  const [editPlatforms, setEditPlatforms] = useState<CiPlatformId[]>(['youtube', 'tiktok']);
  const [editMediaUrl, setEditMediaUrl] = useState('');
  const [editLocalFile, setEditLocalFile] = useState('');
  const [editHook, setEditHook] = useState('');
  const [editOutline, setEditOutline] = useState('');
  const [editCta, setEditCta] = useState('');
  const [editNotes, setEditNotes] = useState('');
  const [editTagsText, setEditTagsText] = useState('');
  const [editWorkflow, setEditWorkflow] = useState<CiContentWorkflowStatus>('idea');
  const [editPlatformCopy, setEditPlatformCopy] = useState<
    Partial<Record<CiPlatformId, CiPlatformCopyVariant>>
  >({});

  // Local file upload & direct publish state
  const editFileInputRef = useRef<HTMLInputElement | null>(null);
  const newFileInputRef = useRef<HTMLInputElement | null>(null);
  const batchLocalFilesInputRef = useRef<HTMLInputElement | null>(null);
  const directPublishBoxRef = useRef<HTMLDivElement | null>(null);
  const [uploadingLocalVideo, setUploadingLocalVideo] = useState(false);
  const [batchUploadProgress, setBatchUploadProgress] = useState<{
    done: number;
    total: number;
    percent: number;
    currentFile: string;
  } | null>(null);
  const [socialAccounts, setSocialAccounts] = useState<CiSocialAccount[]>([]);
  const [selectedDirectAccountIds, setSelectedDirectAccountIds] = useState<string[]>([]);
  const [directVisibility, setDirectVisibility] = useState<CiPublishVisibility>('public');
  const [directScheduleMode, setDirectScheduleMode] = useState<'now' | 'scheduled'>('now');
  const [directScheduleType, setDirectScheduleType] =
    useState<CiPublishScheduleMode>('server_queue');
  const [directScheduleLocal, setDirectScheduleLocal] = useState('');
  const [directPublishing, setDirectPublishing] = useState(false);
  const [directPublishResults, setDirectPublishResults] = useState<CiPublishJob[]>([]);

  // Busy flags
  const [savingItem, setSavingItem] = useState(false);
  const [packagingAi, setPackagingAi] = useState(false);
  const [reanalyzingVideo, setReanalyzingVideo] = useState(false);
  const [aiVideoDirection, setAiVideoDirection] = useState('');
  const [checkedIds, setCheckedIds] = useState<Set<string>>(() => new Set());
  const batchOptimizeCancelRef = useRef(false);
  const [batchOptimizing, setBatchOptimizing] = useState<{
    done: number;
    total: number;
    okCount: number;
    failCount: number;
    currentId?: string;
    currentTitle?: string;
  } | null>(null);
  const [runningQa, setRunningQa] = useState(false);
  const [decidingApproval, setDecidingApproval] = useState(false);
  const [rejectReason, setRejectReason] = useState('');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Direct local-disk folder linking (zero upload when running on localhost / start-windows.bat)
  const [localFsCaps, setLocalFsCaps] = useState<CiLocalFsCapabilities | null>(null);
  const [showLocalFolderModal, setShowLocalFolderModal] = useState(false);
  const [localBrowseDir, setLocalBrowseDir] = useState('');
  const [localBrowseData, setLocalBrowseData] = useState<CiLocalBrowseResult | null>(null);
  const [localBrowseLoading, setLocalBrowseLoading] = useState(false);
  const [localBrowseError, setLocalBrowseError] = useState('');
  const [selectedLocalDiskFiles, setSelectedLocalDiskFiles] = useState<string[]>([]);
  const [linkingLocalFiles, setLinkingLocalFiles] = useState(false);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setErrorMsg('');
    try {
      const [projRes, contentRes, accList] = await Promise.all([
        fetchCiProjects(),
        fetchCiContentItems({
          projectId: filterProject,
          workflowStatus: filterStatus,
          platform: filterPlatform,
          sourceModule: filterSource,
          q: searchQuery,
        }),
        fetchCiSocialAccounts().catch(() => [] as CiSocialAccount[]),
      ]);
      const projList = projRes.data || [];
      setProjects(projList);
      setItems(contentRes.items);
      setStats(contentRes.stats);
      setSocialAccounts(accList);
      if (!planProjectId && projList.length > 0) {
        setPlanProjectId(initialProjectId || projList[0].id);
      }
      if (!newProjectId && projList.length > 0) {
        setNewProjectId(initialProjectId || projList[0].id);
      }
      setSelectedId((prev) => {
        if (initialContentId && contentRes.items.some((x) => x.id === initialContentId)) {
          return initialContentId;
        }
        if (prev && contentRes.items.some((x) => x.id === prev)) return prev;
        return contentRes.items[0]?.id || null;
      });
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể tải Thư viện nội dung.');
    } finally {
      setLoading(false);
    }
  }, [
    filterPlatform,
    filterProject,
    filterSource,
    filterStatus,
    initialContentId,
    initialProjectId,
    newProjectId,
    planProjectId,
    searchQuery,
  ]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  useEffect(() => {
    void fetchCiLocalFsCapabilities()
      .then((caps) => setLocalFsCaps(caps))
      .catch(() => setLocalFsCaps(null));
  }, []);

  useEffect(() => {
    if (!isActive) return;
    void fetchCiSocialAccounts()
      .then((accList) => setSocialAccounts(accList))
      .catch(() => {});
  }, [isActive]);

  useEffect(() => {
    const onIngested = () => {
      void loadAll();
    };
    const onAccountsChanged = () => {
      void fetchCiSocialAccounts()
        .then((accList) => setSocialAccounts(accList))
        .catch(() => {});
    };
    window.addEventListener('ci:content-ingested', onIngested);
    window.addEventListener('ci:social-accounts-changed', onAccountsChanged);
    return () => {
      window.removeEventListener('ci:content-ingested', onIngested);
      window.removeEventListener('ci:social-accounts-changed', onAccountsChanged);
    };
  }, [loadAll]);

  useEffect(() => {
    if (initialProjectId) {
      setFilterProject(initialProjectId);
      setPlanProjectId(initialProjectId);
      setNewProjectId(initialProjectId);
    }
    if (initialContentId) {
      setSelectedId(initialContentId);
    }
    if (initialProjectId || initialContentId) {
      void loadAll();
      onClearInitialTarget?.();
    }
  }, [initialProjectId, initialContentId, loadAll, onClearInitialTarget]);

  const hasOptimizableVideo = useCallback(
    (item: CiContentItem) =>
      Boolean(item.mediaUrl || item.localDiskPath) && item.workflowStatus !== 'published',
    []
  );

  const filteredItems = useMemo(() => {
    if (filterReadiness === 'needs_ai') {
      return items.filter((item) => needsAiMetadataOptimize(item));
    }
    if (filterReadiness === 'ready') {
      return items.filter(
        (item) => !needsAiMetadataOptimize(item) && Boolean(item.mediaUrl || item.localDiskPath)
      );
    }
    return items;
  }, [items, filterReadiness]);

  const rawNeedingAiCount = useMemo(
    () =>
      items.filter((item) => needsAiMetadataOptimize(item) && hasOptimizableVideo(item)).length,
    [items, hasOptimizableVideo]
  );

  // Keep checkedIds synchronized with currently loaded items
  useEffect(() => {
    setCheckedIds((prev) => {
      if (prev.size === 0) return prev;
      const validIds = new Set(items.map((item) => item.id));
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (validIds.has(id)) {
          next.add(id);
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [items]);

  const checkedVisibleCount = useMemo(
    () => filteredItems.reduce((acc, item) => acc + (checkedIds.has(item.id) ? 1 : 0), 0),
    [filteredItems, checkedIds]
  );

  const allVisibleChecked = filteredItems.length > 0 && checkedVisibleCount === filteredItems.length;

  const selectedOptimizableItems = useMemo(
    () => items.filter((item) => checkedIds.has(item.id) && hasOptimizableVideo(item)),
    [items, checkedIds, hasOptimizableVideo]
  );

  const visibleNeedsAiItems = useMemo(
    () =>
      filteredItems.filter((item) => needsAiMetadataOptimize(item) && hasOptimizableVideo(item)),
    [filteredItems, hasOptimizableVideo]
  );

  const toggleCheckItem = useCallback((id: string) => {
    setCheckedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }, []);

  const toggleCheckAllVisible = useCallback(() => {
    setCheckedIds((prev) => {
      const next = new Set(prev);
      if (allVisibleChecked) {
        for (const item of filteredItems) {
          next.delete(item.id);
        }
      } else {
        for (const item of filteredItems) {
          next.add(item.id);
        }
      }
      return next;
    });
  }, [allVisibleChecked, filteredItems]);

  const selectAllNeedsAi = useCallback(() => {
    const pool =
      visibleNeedsAiItems.length > 0
        ? visibleNeedsAiItems
        : items.filter((item) => needsAiMetadataOptimize(item) && hasOptimizableVideo(item));
    setCheckedIds(new Set(pool.map((item) => item.id)));
  }, [visibleNeedsAiItems, items, hasOptimizableVideo]);

  const clearCheckedItems = useCallback(() => {
    setCheckedIds(new Set());
  }, []);

  const selectedItem = useMemo(
    () => filteredItems.find((i) => i.id === selectedId) || items.find((i) => i.id === selectedId) || null,
    [filteredItems, items, selectedId]
  );

  useEffect(() => {
    if (!selectedItem) return;
    setEditTitle(selectedItem.title);
    setEditProjectId(selectedItem.projectId || '');
    setEditPillar(selectedItem.contentPillar || '');
    setEditAspect(selectedItem.aspectRatio);
    setEditDuration(selectedItem.durationSec ? String(selectedItem.durationSec) : '');
    setEditLanguage(selectedItem.language || 'Tiếng Việt');
    setEditPlatforms(selectedItem.targetPlatforms || ['youtube', 'tiktok']);
    setEditMediaUrl(selectedItem.mediaUrl || '');
    setEditLocalFile(selectedItem.localFileName || '');
    setEditHook(selectedItem.scriptHook || '');
    setEditOutline(selectedItem.scriptOutline || '');
    setEditCta(selectedItem.ctaText || '');
    setEditNotes(selectedItem.notes || '');
    setEditTagsText((selectedItem.tags || []).join(' '));
    setEditWorkflow(selectedItem.workflowStatus);
    setEditPlatformCopy(selectedItem.platformCopy || {});
    setRejectReason(selectedItem.rejectionReason || '');
    setDirectPublishResults([]);
    if (selectedItem.targetPlatforms?.length > 0) {
      setMetadataPlatformTab(selectedItem.targetPlatforms[0]);
    }
  }, [selectedItem]);

  const projectNameMap = useMemo(() => {
    const map = new Map<string, string>();
    projects.forEach((p) => map.set(p.id, p.name));
    return map;
  }, [projects]);

  const togglePlatformInList = (
    list: CiPlatformId[],
    setter: React.Dispatch<React.SetStateAction<CiPlatformId[]>>,
    p: CiPlatformId
  ) => {
    if (list.includes(p)) {
      if (list.length > 1) setter(list.filter((x) => x !== p));
    } else {
      setter([...list, p]);
    }
  };

  const handleSyncStudio = async () => {
    setSyncingStudio(true);
    setErrorMsg('');
    setNoticeMsg('');
    try {
      const targetProj = filterProject !== 'all' && filterProject !== 'unassigned' ? filterProject : null;
      const res = await syncStudioVideosToCiContent(targetProj);
      if (res.importedCount > 0) {
        setNoticeMsg(
          `Đã đồng bộ ${res.importedCount} video mới từ Studio / Video Phái Sinh vào Thư viện CI-07.`
        );
      } else {
        setNoticeMsg(
          res.totalStudioFound === 0
            ? 'Hiện chưa có video xuất bản cục bộ nào trong Studio / Video Phái Sinh để đồng bộ.'
            : `Tất cả ${res.totalStudioFound} video từ Studio đã có trong Thư viện CI-07.`
        );
      }
      await loadAll();
      onDataChanged();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể đồng bộ video từ Studio.');
    } finally {
      setSyncingStudio(false);
    }
  };

  const handleCreateManual = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTitle.trim()) return;
    setCreating(true);
    setErrorMsg('');
    setNoticeMsg('');
    try {
      const created = await createCiContentItem({
        projectId: newProjectId || null,
        sourceModule: newSource,
        title: newTitle.trim(),
        aspectRatio: newAspect,
        targetPlatforms: newPlatforms,
        mediaUrl: newMediaUrl.trim(),
        localFileName: newLocalFile.trim(),
        scriptHook: newHook.trim(),
        scriptOutline: newOutline.trim(),
        workflowStatus: newMediaUrl.trim() || newLocalFile.trim() ? 'ready_for_review' : 'idea',
      });
      setNewTitle('');
      setNewMediaUrl('');
      setNewLocalFile('');
      setNewHook('');
      setNewOutline('');
      setShowAddForm(false);
      setSelectedId(created.id);
      setNoticeMsg(`Đã thêm "${created.title}" vào Thư viện nội dung CI-07.`);
      await loadAll();
      onDataChanged();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể tạo nội dung mới.');
    } finally {
      setCreating(false);
    }
  };

  const handleGenerateAiPlan = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!planProjectId) {
      setErrorMsg('Vui lòng tạo hoặc chọn một dự án kênh trước khi lập kế hoạch bằng AI.');
      return;
    }
    setPlanningAi(true);
    setErrorMsg('');
    setNoticeMsg('');
    try {
      const created = await generateCiContentPlanApi({
        projectId: planProjectId,
        count: planCount,
        focusTopic: planFocus.trim() || undefined,
        aspectRatio: planAspect,
        language: planLanguage,
      });
      setShowAiPlanForm(false);
      setPlanFocus('');
      if (created[0]) setSelectedId(created[0].id);
      setNoticeMsg(`AI đã tạo ${created.length} tập video theo chiến lược & trí nhớ dự án.`);
      await loadAll();
      onDataChanged();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể lập kế hoạch sản xuất bằng AI.');
    } finally {
      setPlanningAi(false);
    }
  };

  const parseHashtagText = (raw: string): string[] =>
    raw
      .split(/\s+/)
      .map((t) => t.trim())
      .filter(Boolean)
      .map((t) => (t.startsWith('#') ? t : `#${t}`))
      .slice(0, 20);

  const handleSaveSelected = async () => {
    if (!selectedItem) return;
    setSavingItem(true);
    setErrorMsg('');
    setNoticeMsg('');
    try {
      const parsedTags = parseHashtagText(editTagsText);
      const updated = await updateCiContentItemApi(selectedItem.id, {
        projectId: editProjectId || null,
        title: editTitle,
        contentPillar: editPillar,
        aspectRatio: editAspect,
        durationSec: editDuration ? Number(editDuration) : null,
        language: editLanguage,
        targetPlatforms: editPlatforms,
        mediaUrl: editMediaUrl,
        localFileName: editLocalFile,
        scriptHook: editHook,
        scriptOutline: editOutline,
        ctaText: editCta,
        tags: parsedTags,
        notes: editNotes,
        workflowStatus:
          editWorkflow !== 'approved' && editWorkflow !== 'published' ? editWorkflow : undefined,
        platformCopy: editPlatformCopy,
      });
      setItems((prev) => prev.map((x) => (x.id === updated.id ? updated : x)));
      setNoticeMsg('Đã lưu thay đổi nội dung.');
      onDataChanged();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể lưu thay đổi.');
    } finally {
      setSavingItem(false);
    }
  };

  const handlePickLocalVideoForSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !selectedItem) return;
    setUploadingLocalVideo(true);
    setErrorMsg('');
    setNoticeMsg('');
    try {
      const uploaded = await uploadLocalVideoForCiContent(file);
      setEditMediaUrl(uploaded.mediaUrl);
      setEditLocalFile(uploaded.localFileName);
      if (uploaded.durationSec) setEditDuration(String(uploaded.durationSec));
      setEditAspect(uploaded.aspectRatio);
      const updated = await updateCiContentItemApi(selectedItem.id, {
        mediaUrl: uploaded.mediaUrl,
        localFileName: uploaded.localFileName,
        durationSec: uploaded.durationSec ?? (editDuration ? Number(editDuration) : null),
        aspectRatio: uploaded.aspectRatio,
      });
      setItems((prev) => prev.map((x) => (x.id === updated.id ? updated : x)));
      setNoticeMsg(`Đã thay thế bằng tệp video từ máy tính: "${uploaded.localFileName}".`);
      onDataChanged();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể tải lên tệp video từ máy tính.');
    } finally {
      setUploadingLocalVideo(false);
    }
  };

  const uploadMultipleLocalVideosToProject = async (
    files: File[],
    targetProjectId: string
  ) => {
    if (!files || files.length === 0) return;
    const resolvedProjectId = targetProjectId || null;
    const targetProject = resolvedProjectId
      ? projects.find((p) => p.id === resolvedProjectId) || null
      : null;
    const resolvedLang = targetProject?.primaryLanguage || 'Tiếng Việt';
    const resolvedPlatforms =
      newPlatforms.length > 0
        ? newPlatforms
        : targetProject?.platforms?.length
        ? targetProject.platforms
        : (['youtube', 'tiktok'] as CiPlatformId[]);

    setUploadingLocalVideo(true);
    setBatchUploadProgress({
      done: 0,
      total: files.length,
      percent: 0,
      currentFile: files[0]?.name || '',
    });
    setErrorMsg('');
    setNoticeMsg('');

    const createdIds: string[] = [];
    const failedFiles: string[] = [];

    try {
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        setBatchUploadProgress({
          done: i,
          total: files.length,
          percent: 0,
          currentFile: file.name || `video_${i + 1}.mp4`,
        });
        try {
          const uploaded = await uploadLocalVideoForCiContent(file, (percent) => {
            setBatchUploadProgress({
              done: i,
              total: files.length,
              percent,
              currentFile: file.name || `video_${i + 1}.mp4`,
            });
          });
          const cleanTitle =
            (uploaded.localFileName || file.name || '')
              .replace(/\.[^/.]+$/, '')
              .replace(/[_]+/g, ' ')
              .trim() || uploaded.localFileName || `Video ${i + 1}`;
          const created = await createCiContentItem({
            projectId: resolvedProjectId,
            sourceModule: newSource || 'manual',
            title: cleanTitle,
            aspectRatio: uploaded.aspectRatio || newAspect,
            durationSec: uploaded.durationSec,
            language: resolvedLang,
            targetPlatforms: resolvedPlatforms,
            mediaUrl: uploaded.mediaUrl,
            localFileName: uploaded.localFileName,
            workflowStatus: 'approved',
          });
          createdIds.push(created.id);
        } catch (err: any) {
          failedFiles.push(`${file.name}: ${err?.message || 'Lỗi tải lên'}`);
        }
      }

      if (createdIds.length > 0) {
        setSelectedId(createdIds[0]);
        setShowAddForm(false);
        setFilterReadiness('all');
        if (filterProject !== 'all') {
          const expectedFilter = resolvedProjectId || 'unassigned';
          if (filterProject !== expectedFilter) {
            setFilterProject(expectedFilter);
          }
        }
        await loadAll();
        onDataChanged();
        const projLabel = targetProject ? `"${targetProject.name}"` : 'Chưa gán dự án';
        setNoticeMsg(
          `Đã tải lên thành công ${createdIds.length}/${files.length} video từ máy tính vào dự án ${projLabel}.`
        );
      }

      if (failedFiles.length > 0) {
        setErrorMsg(
          `Không thể tải lên ${failedFiles.length} tệp: ${failedFiles.slice(0, 3).join(' | ')}`
        );
      }
    } finally {
      setBatchUploadProgress(null);
      setUploadingLocalVideo(false);
    }
  };

  const handlePickBatchLocalVideos = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []) as File[];
    e.target.value = '';
    if (files.length === 0) return;
    await uploadMultipleLocalVideosToProject(files, newProjectId);
  };

  const handlePickLocalVideoForNew = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []) as File[];
    e.target.value = '';
    if (files.length === 0) return;
    if (files.length > 1) {
      await uploadMultipleLocalVideosToProject(files, newProjectId);
      return;
    }
    const file = files[0];
    setUploadingLocalVideo(true);
    setErrorMsg('');
    try {
      const uploaded = await uploadLocalVideoForCiContent(file);
      setNewMediaUrl(uploaded.mediaUrl);
      setNewLocalFile(uploaded.localFileName);
      setNewAspect(uploaded.aspectRatio);
      if (!newTitle.trim()) {
        setNewTitle(uploaded.localFileName.replace(/\.[^.]+$/, ''));
      }
      setNoticeMsg(`Đã chọn tệp video "${uploaded.localFileName}".`);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể tải lên tệp video từ máy tính.');
    } finally {
      setUploadingLocalVideo(false);
    }
  };

  const loadLocalDirectory = async (dir?: string) => {
    setLocalBrowseLoading(true);
    setLocalBrowseError('');
    try {
      const data = await browseCiLocalDirectoryApi(dir);
      setLocalBrowseData(data);
      setLocalBrowseDir(data.currentDir);
      setSelectedLocalDiskFiles([]);
    } catch (err: any) {
      setLocalBrowseError(err?.message || 'Không thể mở thư mục này.');
    } finally {
      setLocalBrowseLoading(false);
    }
  };

  const openLocalFolderPicker = (startDir?: string) => {
    setShowLocalFolderModal(true);
    const targetDir = startDir || localBrowseDir || localFsCaps?.defaultDir || '';
    void loadLocalDirectory(targetDir);
  };

  const handleLinkSelectedLocalFiles = async () => {
    if (selectedLocalDiskFiles.length === 0) {
      setLocalBrowseError('Vui lòng tick chọn ít nhất 1 tệp video để liên kết.');
      return;
    }
    setLinkingLocalFiles(true);
    setLocalBrowseError('');
    setErrorMsg('');
    setNoticeMsg('');
    try {
      const resolvedProjId = newProjectId || null;
      const targetProj = resolvedProjId
        ? projects.find((p) => p.id === resolvedProjId) || null
        : null;
      const resolvedPlatforms =
        newPlatforms.length > 0
          ? newPlatforms
          : targetProj?.platforms?.length
          ? targetProj.platforms
          : (['youtube', 'tiktok'] as CiPlatformId[]);

      const result = await linkCiLocalDiskFilesApi({
        projectId: resolvedProjId,
        filePaths: selectedLocalDiskFiles,
        sourceModule: newSource || 'manual',
        targetPlatforms: resolvedPlatforms,
      });

      if (result.items.length > 0) {
        setSelectedId(result.items[0].id);
        setShowAddForm(false);
        setShowLocalFolderModal(false);
        setFilterReadiness('all');
        if (filterProject !== 'all') {
          const expectedFilter = resolvedProjId || 'unassigned';
          if (filterProject !== expectedFilter) {
            setFilterProject(expectedFilter);
          }
        }
        await loadAll();
        onDataChanged();
        const projLabel = targetProj ? `"${targetProj.name}"` : 'Chưa gán dự án';
        setNoticeMsg(
          `Đã liên kết trực tiếp ${result.items.length} video từ máy tính vào dự án ${projLabel} (không cần tải lên).`
        );
      }
      if (result.errors.length > 0) {
        setErrorMsg(result.errors.slice(0, 3).join(' | '));
      }
    } catch (err: any) {
      setLocalBrowseError(err?.message || 'Không thể liên kết danh sách tệp video.');
    } finally {
      setLinkingLocalFiles(false);
    }
  };

  const handleDirectPublishSelected = async () => {
    if (!selectedItem) return;
    if (selectedDirectAccountIds.length === 0) {
      setErrorMsg('Vui lòng chọn ít nhất 1 tài khoản mạng xã hội để đăng tải.');
      return;
    }
    setDirectPublishing(true);
    setErrorMsg('');
    setNoticeMsg('');
    setDirectPublishResults([]);
    try {
      const parsedTags = parseHashtagText(editTagsText);
      const saved = await updateCiContentItemApi(selectedItem.id, {
        projectId: editProjectId || null,
        title: editTitle,
        contentPillar: editPillar,
        aspectRatio: editAspect,
        durationSec: editDuration ? Number(editDuration) : null,
        language: editLanguage,
        targetPlatforms: editPlatforms,
        mediaUrl: editMediaUrl,
        localFileName: editLocalFile,
        scriptHook: editHook,
        scriptOutline: editOutline,
        ctaText: editCta,
        tags: parsedTags,
        notes: editNotes,
        workflowStatus:
          editWorkflow !== 'approved' && editWorkflow !== 'published' ? editWorkflow : undefined,
        platformCopy: editPlatformCopy,
      });

      const scheduledIso =
        directScheduleMode === 'scheduled' && directScheduleLocal
          ? new Date(directScheduleLocal).toISOString()
          : null;

      const res = await directPublishCiContentApi(saved.id, {
        socialAccountIds: selectedDirectAccountIds,
        visibility: directVisibility,
        publishTitle: editTitle.trim() || saved.title,
        publishDescription: editNotes.trim() || saved.notes || saved.scriptOutline || undefined,
        publishHashtags: parsedTags.length > 0 ? parsedTags : undefined,
        pinnedComment: editCta.trim() || undefined,
        scheduledAt: scheduledIso,
        scheduleMode: directScheduleMode === 'scheduled' ? directScheduleType : 'server_queue',
        executeNow: directScheduleMode === 'now',
      });

      setItems((prev) => prev.map((x) => (x.id === res.content.id ? res.content : x)));
      setDirectPublishResults(res.jobs);
      window.dispatchEvent(new CustomEvent('ci:publish-jobs-changed'));
      const publishingCount = res.jobs.filter((j) => j.status === 'publishing').length;
      const nativeScheduledCount = res.jobs.filter(
        (j) => j.status === 'published' && j.scheduledOnPlatform
      ).length;
      const publishedCount = res.jobs.filter(
        (j) => j.status === 'published' && !j.scheduledOnPlatform
      ).length;
      const scheduledCount = res.jobs.filter((j) => j.status === 'scheduled').length;
      const failedCount = res.jobs.filter((j) => j.status === 'failed').length;
      if (publishingCount > 0 || publishedCount > 0 || scheduledCount > 0 || nativeScheduledCount > 0) {
        setNoticeMsg(
          [
            publishingCount > 0
              ? `Đã bắt đầu tải video tốc độ cao trong nền lên ${publishingCount} tài khoản (mở Trung tâm đăng tải CI-09 để xem thanh tiến trình trực tiếp)`
              : '',
            publishedCount > 0 ? `Đã đăng ngay lên ${publishedCount} tài khoản` : '',
            nativeScheduledCount > 0
              ? `Đã đẩy lịch lên nền tảng cho ${nativeScheduledCount} tài khoản (tắt máy vẫn tự đăng)`
              : '',
            scheduledCount > 0
              ? `Đã đưa ${scheduledCount} lệnh vào Hàng đợi đăng tải CI-09`
              : '',
            failedCount > 0 ? `${failedCount} tài khoản gặp lỗi` : '',
          ]
            .filter(Boolean)
            .join(' · ')
        );
      } else if (failedCount > 0) {
        setErrorMsg(
          res.jobs[0]?.lastError || 'Đăng tải thất bại. Vui lòng kiểm tra trạng thái OAuth tài khoản trong CI-08.'
        );
      }
      await loadAll();
      onDataChanged();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể thực hiện đăng video trực tiếp.');
    } finally {
      setDirectPublishing(false);
    }
  };

  const handleReanalyzeSelectedVideo = async () => {
    if (!selectedItem) return;
    setReanalyzingVideo(true);
    setErrorMsg('');
    setNoticeMsg('');
    try {
      const updated = await reanalyzeCiContentVideoApi(selectedItem.id, {
        targetLanguage: editLanguage,
        customDirection: aiVideoDirection.trim() || undefined,
      });
      setItems((prev) => prev.map((x) => (x.id === updated.id ? updated : x)));
      setEditTitle(updated.title);
      setEditNotes(updated.notes || '');
      setEditTagsText((updated.tags || []).join(' '));
      setEditHook(updated.scriptHook || '');
      setEditOutline(updated.scriptOutline || '');
      setEditCta(updated.ctaText || '');
      setEditPillar(updated.contentPillar || '');
      setEditPlatformCopy(updated.platformCopy || {});
      setNoticeMsg(
        'AI Muse đã xem trực tiếp video và viết lại Tiêu đề, Mô tả, Hashtag & gói Metadata đa nền tảng.'
      );
      onDataChanged();
    } catch (err: any) {
      setErrorMsg(
        err?.message ||
          'AI Muse chưa thể phân tích video này. Kiểm tra Muse2API trong Cài đặt.'
      );
    } finally {
      setReanalyzingVideo(false);
    }
  };

  const runBatchAiOptimize = async (
    targets: CiContentItem[],
    skippedCount = 0
  ) => {
    if (targets.length === 0 || batchOptimizing) return;
    batchOptimizeCancelRef.current = false;
    setBatchOptimizing({
      done: 0,
      total: targets.length,
      okCount: 0,
      failCount: 0,
      currentId: targets[0]?.id,
      currentTitle: targets[0]?.title,
    });
    setErrorMsg('');
    setNoticeMsg('');
    let okCount = 0;
    let failCount = 0;
    let cancelled = false;
    let lastError = '';
    const succeededIds = new Set<string>();

    for (let idx = 0; idx < targets.length; idx++) {
      if (batchOptimizeCancelRef.current) {
        cancelled = true;
        break;
      }
      const item = targets[idx];
      setBatchOptimizing({
        done: idx,
        total: targets.length,
        okCount,
        failCount,
        currentId: item.id,
        currentTitle: item.title,
      });
      try {
        const updated = await reanalyzeCiContentVideoApi(item.id, {
          targetLanguage: item.language || 'Tiếng Việt',
        });
        okCount += 1;
        succeededIds.add(updated.id);
        setItems((prev) => prev.map((x) => (x.id === updated.id ? updated : x)));
        if (selectedId === updated.id) {
          setEditTitle(updated.title);
          setEditNotes(updated.notes || '');
          setEditTagsText((updated.tags || []).join(' '));
          setEditHook(updated.scriptHook || '');
          setEditOutline(updated.scriptOutline || '');
          setEditCta(updated.ctaText || '');
          setEditPillar(updated.contentPillar || '');
          setEditPlatformCopy(updated.platformCopy || {});
        }
      } catch (err: any) {
        failCount += 1;
        lastError = err?.message || 'Lỗi phân tích AI Muse';
      }
      setBatchOptimizing({
        done: idx + 1,
        total: targets.length,
        okCount,
        failCount,
        currentId: targets[idx + 1]?.id,
        currentTitle: targets[idx + 1]?.title,
      });
    }

    setBatchOptimizing(null);

    if (succeededIds.size > 0) {
      setCheckedIds((prev) => {
        if (prev.size === 0) return prev;
        const next = new Set(prev);
        for (const id of succeededIds) next.delete(id);
        return next;
      });
    }

    const skippedNote =
      skippedCount > 0 ? ` (bỏ qua ${skippedCount} mục chưa có tệp video hoặc đã xuất bản)` : '';
    if (okCount > 0) {
      const failNote = failCount > 0 ? ` · ${failCount} video gặp lỗi (vẫn giữ tick để thử lại)` : '';
      const stopNote = cancelled ? ' · Đã dừng theo yêu cầu' : '';
      setNoticeMsg(
        `AI đã phân tích & tối ưu xong ${okCount}/${targets.length} video${failNote}${skippedNote}${stopNote}.`
      );
      if (failCount > 0 && lastError) {
        setErrorMsg(`Lỗi gần nhất: ${lastError}`);
      }
      onDataChanged();
    } else if (cancelled) {
      setNoticeMsg('Đã dừng tiến trình AI tối ưu hàng loạt.');
    } else if (lastError) {
      setErrorMsg(lastError);
    }
  };

  const handleBatchOptimizeSelected = async () => {
    const totalSelected = checkedIds.size;
    if (totalSelected === 0) return;
    if (selectedOptimizableItems.length === 0) {
      setErrorMsg(
        'Các mục bạn đang chọn chưa có tệp video hoặc đã xuất bản nên không thể chạy AI tối ưu.'
      );
      return;
    }
    const skipped = Math.max(0, totalSelected - selectedOptimizableItems.length);
    await runBatchAiOptimize(selectedOptimizableItems, skipped);
  };

  const handleBatchOptimizeRaw = async () => {
    if (selectedOptimizableItems.length > 0) {
      await handleBatchOptimizeSelected();
      return;
    }
    const targets = items.filter((i) => needsAiMetadataOptimize(i) && hasOptimizableVideo(i));
    if (targets.length === 0) return;
    await runBatchAiOptimize(targets, 0);
  };

  const handlePackageMetadata = async () => {
    if (!selectedItem) return;
    setPackagingAi(true);
    setErrorMsg('');
    setNoticeMsg('');
    try {
      const updated = await packageCiContentMetadataApi(selectedItem.id, {
        targetLanguage: editLanguage,
        platforms: editPlatforms,
      });
      setItems((prev) => prev.map((x) => (x.id === updated.id ? updated : x)));
      setEditTitle(updated.title);
      setEditNotes(updated.notes || '');
      setEditTagsText((updated.tags || []).join(' '));
      setEditHook(updated.scriptHook || '');
      setEditCta(updated.ctaText || '');
      setEditPlatformCopy(updated.platformCopy || {});
      setInspectorTab('metadata');
      setNoticeMsg('AI Muse đã đóng gói xong tiêu đề, mô tả, hashtag & thumbnail cho từng nền tảng.');
      onDataChanged();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể tạo gói Metadata bằng AI.');
    } finally {
      setPackagingAi(false);
    }
  };

  const handleRunQaCheck = async () => {
    if (!selectedItem) return;
    setRunningQa(true);
    setErrorMsg('');
    setNoticeMsg('');
    try {
      const updated = await runCiContentQaCheckApi(selectedItem.id);
      setItems((prev) => prev.map((x) => (x.id === updated.id ? updated : x)));
      setInspectorTab('qa');
      setNoticeMsg(
        `Hoàn tất kiểm định QA: ${updated.qaReport?.readinessScore ?? 0}/100 (${
          updated.qaReport?.overallReady ? 'Đạt chuẩn duyệt' : 'Cần bổ sung'
        }).`
      );
      onDataChanged();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể chạy kiểm định QA.');
    } finally {
      setRunningQa(false);
    }
  };

  const handleApprovalAction = async (action: 'submit_review' | 'approve' | 'reject' | 'reopen') => {
    if (!selectedItem) return;
    setDecidingApproval(true);
    setErrorMsg('');
    setNoticeMsg('');
    try {
      const updated = await decideCiContentApprovalApi(selectedItem.id, action, rejectReason);
      setItems((prev) => prev.map((x) => (x.id === updated.id ? updated : x)));
      const labels: Record<typeof action, string> = {
        submit_review: 'Đã gửi nội dung vào hàng đợi chờ phê duyệt.',
        approve: 'Đã phê duyệt nội dung — sẵn sàng đưa sang Trung tâm Đăng tải (CI-09).',
        reject: 'Đã trả lại nội dung để chỉnh sửa.',
        reopen: 'Đã mở lại chế độ chỉnh sửa sản xuất.',
      };
      setNoticeMsg(labels[action]);
      await loadAll();
      onDataChanged();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể cập nhật trạng thái phê duyệt.');
    } finally {
      setDecidingApproval(false);
    }
  };

  const handleDeleteItem = async (id: string) => {
    setErrorMsg('');
    setNoticeMsg('');
    try {
      await deleteCiContentItemApi(id);
      setNoticeMsg('Đã xóa mục nội dung khỏi Thư viện.');
      await loadAll();
      onDataChanged();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể xóa mục nội dung.');
    }
  };

  const handleCopyText = (key: string, text: string) => {
    if (!text) return;
    void navigator.clipboard?.writeText(text);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 1600);
  };

  const handleSendToStudio = () => {
    if (!selectedItem) return;
    const projName = selectedItem.projectId
      ? projectNameMap.get(selectedItem.projectId) || 'GaConPro Channel'
      : 'GaConPro Channel';
    const promptBlock = [
      `Tiêu đề video: ${editTitle || selectedItem.title}`,
      editPillar ? `Trụ cột nội dung: ${editPillar}` : '',
      `Tỷ lệ khung hình: ${editAspect} | Nền tảng: ${editPlatforms.join(', ')}`,
      editHook ? `Hook 3 giây đầu: ${editHook}` : '',
      editOutline ? `Dàn ý kịch bản:\n${editOutline}` : '',
      editCta ? `CTA cuối video: ${editCta}` : '',
    ]
      .filter(Boolean)
      .join('\n');
    onOpenStudioWithIdea(promptBlock, projName);
  };

  const activeCopy = editPlatformCopy[metadataPlatformTab] || {
    title: '',
    description: '',
    hashtags: [],
    pinnedComment: '',
    thumbnailConcept: '',
  };

  const updateActiveCopyField = (
    field: keyof CiPlatformCopyVariant,
    value: string | string[]
  ) => {
    setEditPlatformCopy((prev) => ({
      ...prev,
      [metadataPlatformTab]: {
        title: prev[metadataPlatformTab]?.title || '',
        description: prev[metadataPlatformTab]?.description || '',
        hashtags: prev[metadataPlatformTab]?.hashtags || [],
        pinnedComment: prev[metadataPlatformTab]?.pinnedComment || '',
        thumbnailConcept: prev[metadataPlatformTab]?.thumbnailConcept || '',
        [field]: value,
      },
    }));
  };

  const isLockedPublished = selectedItem?.workflowStatus === 'published';

  return (
    <div className="space-y-4">
      {/* Top KPI Pipeline Strip */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
        {[
          { label: 'Tổng thư viện', value: stats.total, tone: 'text-slate-950 dark:text-white' },
          { label: 'Ý tưởng / Kịch bản', value: stats.idea, tone: 'text-sky-600 dark:text-sky-400' },
          { label: 'Đang sản xuất', value: stats.inProduction, tone: 'text-blue-600 dark:text-blue-400' },
          {
            label: 'Chờ phê duyệt',
            value: stats.pendingApproval,
            tone: 'text-violet-600 dark:text-violet-400',
          },
          { label: 'Đã duyệt', value: stats.approved, tone: 'text-emerald-600 dark:text-emerald-400' },
          { label: 'Đã đăng tải', value: stats.published, tone: 'text-indigo-600 dark:text-indigo-400' },
        ].map((kpi) => (
          <div
            key={kpi.label}
            className="glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 px-3.5 py-2.5"
          >
            <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">
              {kpi.label}
            </div>
            <div className={`text-xl font-extrabold tabular-nums mt-0.5 ${kpi.tone}`}>
              {String(kpi.value).padStart(2, '0')}
            </div>
          </div>
        ))}
      </div>

      {/* Primary Action & Filter Toolbar */}
      <div className="glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 p-3.5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div>
            <h2 className="text-sm font-extrabold text-slate-950 dark:text-white flex items-center gap-2">
              <Film className="w-4 h-4 text-violet-500" />
              <span>CI-07 · Thư viện Nội dung & Xưởng Sản xuất</span>
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Đồng bộ video đã render từ Studio, lập kế hoạch hàng loạt bằng AI, đóng gói Metadata đa nền tảng, kiểm định QA và phê duyệt trước khi đăng.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {(rawNeedingAiCount > 0 || selectedOptimizableItems.length > 0) && (
              <button
                type="button"
                onClick={handleBatchOptimizeRaw}
                disabled={Boolean(batchOptimizing)}
                className="px-3 py-1.5 rounded-xl bg-gradient-to-r from-violet-600 via-indigo-600 to-blue-600 hover:brightness-110 text-white shadow-sm shadow-indigo-500/20 text-xs font-bold flex items-center gap-1.5 transition cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                {batchOptimizing ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Sparkles className="w-3.5 h-3.5" />
                )}
                <span>
                  {batchOptimizing
                    ? `Đang tối ưu (${batchOptimizing.done}/${batchOptimizing.total})...`
                    : selectedOptimizableItems.length > 0
                    ? `AI tối ưu đã chọn (${selectedOptimizableItems.length})`
                    : `AI tối ưu tất cả cần xử lý (${rawNeedingAiCount})`}
                </span>
              </button>
            )}

            <button
              type="button"
              onClick={handleSyncStudio}
              disabled={syncingStudio}
              className="px-3 py-1.5 rounded-xl bg-indigo-500/10 dark:bg-indigo-500/15 hover:bg-indigo-500/20 dark:hover:bg-indigo-500/25 border border-indigo-400/35 text-indigo-700 dark:text-indigo-200 text-xs font-bold flex items-center gap-1.5 transition cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
            >
              {syncingStudio ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <RefreshCw className="w-3.5 h-3.5" />
              )}
              <span>Đồng bộ video từ Studio</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setShowAiPlanForm((v) => !v);
                setShowAddForm(false);
              }}
              className="px-3 py-1.5 rounded-xl bg-violet-500/15 hover:bg-violet-500/25 border border-violet-400/35 text-violet-700 dark:text-violet-200 text-xs font-bold flex items-center gap-1.5 transition cursor-pointer whitespace-nowrap shrink-0"
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>AI Lập kế hoạch loạt tập</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setShowAddForm((v) => !v);
                setShowAiPlanForm(false);
              }}
              className="px-3 py-1.5 rounded-xl bg-cyan-500/18 hover:bg-cyan-500/28 border border-cyan-500/45 text-cyan-800 dark:text-cyan-100 text-xs font-bold flex items-center gap-1.5 transition cursor-pointer whitespace-nowrap shrink-0"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Thêm video / Ý tưởng</span>
            </button>
          </div>
        </div>

        {/* Inline Filter Row */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2 pt-2 border-t border-slate-200/80 dark:border-white/10">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Tìm tiêu đề, hook, file..."
              className="w-full pl-8 pr-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-white/10 text-xs text-slate-900 dark:text-white"
            />
          </div>

          <input
            ref={batchLocalFilesInputRef}
            type="file"
            accept="video/*"
            multiple
            onChange={handlePickBatchLocalVideos}
            className="hidden"
          />

          <select
            value={filterProject}
            onChange={(e) => {
              const val = e.target.value;
              setFilterProject(val);
              if (val === 'unassigned') {
                setNewProjectId('');
              } else if (val !== 'all') {
                setNewProjectId(val);
              }
            }}
            className="px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-white/10 text-xs text-slate-900 dark:text-white"
          >
            <option value="all">Tất cả dự án kênh</option>
            <option value="unassigned">Chưa gán dự án</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>

          <select
            value={filterStatus}
            onChange={(e) => setFilterStatus(e.target.value)}
            className="px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-white/10 text-xs text-slate-900 dark:text-white"
          >
            <option value="all">Mọi trạng thái</option>
            {(Object.keys(WORKFLOW_LABELS) as CiContentWorkflowStatus[]).map((st) => (
              <option key={st} value={st}>
                {WORKFLOW_LABELS[st]}
              </option>
            ))}
          </select>

          <select
            value={filterPlatform}
            onChange={(e) => setFilterPlatform(e.target.value)}
            className="px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-white/10 text-xs text-slate-900 dark:text-white"
          >
            <option value="all">Mọi nền tảng</option>
            <option value="youtube">YouTube</option>
            <option value="tiktok">TikTok</option>
            <option value="facebook">Facebook</option>
          </select>

          <select
            value={filterSource}
            onChange={(e) => setFilterSource(e.target.value)}
            className="px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-white/10 text-xs text-slate-900 dark:text-white"
          >
            <option value="all">Mọi nguồn tạo</option>
            {(Object.keys(SOURCE_LABELS) as CiContentSourceModule[]).map((src) => (
              <option key={src} value={src}>
                {SOURCE_LABELS[src]}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* Feedback banners */}
      {errorMsg && (
        <div className="rounded-xl bg-red-500/10 border border-red-500/30 px-3.5 py-2.5 text-xs text-red-700 dark:text-red-300 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}
      {noticeMsg && (
        <div className="rounded-xl bg-emerald-500/10 border border-emerald-500/30 px-3.5 py-2.5 text-xs text-emerald-700 dark:text-emerald-300 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{noticeMsg}</span>
        </div>
      )}

      {/* Drawer 1: AI Batch Content Planner */}
      {showAiPlanForm && (
        <form
          onSubmit={handleGenerateAiPlan}
          className="rounded-2xl bg-white dark:bg-[#0d1224] border border-blue-500/35 p-4 space-y-3"
        >
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-extrabold uppercase tracking-wider text-blue-700 dark:text-blue-300 flex items-center gap-1.5">
              <Sparkles className="w-3.5 h-3.5" />
              <span>AI Lập kế hoạch sản xuất bám sát Chiến lược & 4 lớp Trí nhớ Dự án</span>
            </h3>
            <button
              type="button"
              onClick={() => setShowAiPlanForm(false)}
              className="text-xs text-slate-500 hover:text-slate-900 dark:hover:text-white cursor-pointer"
            >
              Đóng
            </button>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
            <div>
              <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1">
                Dự án kênh
              </label>
              <select
                value={planProjectId}
                onChange={(e) => setPlanProjectId(e.target.value)}
                required
                className="w-full px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-white/10 text-xs"
              >
                <option value="">-- Chọn dự án --</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.niche})
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1">
                Số tập cần tạo (2–8)
              </label>
              <input
                type="number"
                min={2}
                max={8}
                value={planCount}
                onChange={(e) => setPlanCount(Number(e.target.value))}
                className="w-full px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-white/10 text-xs"
              />
            </div>
            <div>
              <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1">
                Khung hình
              </label>
              <select
                value={planAspect}
                onChange={(e) => setPlanAspect(e.target.value as CiAspectRatio)}
                className="w-full px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-white/10 text-xs"
              >
                <option value="9:16">9:16 (Shorts / Reels / TikTok)</option>
                <option value="16:9">16:9 (YouTube ngang)</option>
                <option value="1:1">1:1 (Vuông)</option>
                <option value="4:5">4:5 (Feed dọc)</option>
              </select>
            </div>
            <div>
              <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1">
                Ngôn ngữ kịch bản
              </label>
              <input
                type="text"
                value={planLanguage}
                onChange={(e) => setPlanLanguage(e.target.value)}
                className="w-full px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-white/10 text-xs"
              />
            </div>
          </div>
          <div className="flex flex-col sm:flex-row gap-2">
            <input
              type="text"
              value={planFocus}
              onChange={(e) => setPlanFocus(e.target.value)}
              placeholder="Trọng tâm đợt nội dung này (tuỳ chọn, ví dụ: Series mẹo tiết kiệm pin / chủ đề mùa hè...)"
              className="flex-1 px-3 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-white/10 text-xs"
            />
            <button
              type="submit"
              disabled={planningAi || !planProjectId}
              className="px-4 py-1.5 rounded-xl bg-violet-500/15 hover:bg-violet-500/25 border border-violet-400/35 text-violet-700 dark:text-violet-200 text-xs font-bold flex items-center justify-center gap-1.5 transition cursor-pointer disabled:opacity-50"
            >
              {planningAi ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Wand2 className="w-3.5 h-3.5" />
              )}
              <span>{planningAi ? 'AI đang lập kế hoạch...' : `Sinh ${planCount} tập video`}</span>
            </button>
          </div>
        </form>
      )}

      {/* Drawer 2: Manual / Studio Video Registration */}
      {showAddForm && (
        <form
          onSubmit={handleCreateManual}
          className="rounded-2xl bg-white dark:bg-[#0d1224] border border-violet-500/35 p-4 space-y-3"
        >
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-extrabold uppercase tracking-wider text-violet-700 dark:text-violet-300">
              Đăng ký Video đã xử lý hoặc Ý tưởng sản xuất mới
            </h3>
            <button
              type="button"
              onClick={() => setShowAddForm(false)}
              className="text-xs text-slate-500 hover:text-slate-900 dark:hover:text-white cursor-pointer"
            >
              Đóng
            </button>
          </div>

          {/* Tải nhanh / Liên kết nhiều video từ máy tính (chỉ cần chọn Dự án) */}
          <div className="rounded-xl bg-cyan-500/8 border border-cyan-500/25 p-3 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-xs font-bold text-cyan-800 dark:text-cyan-200 flex items-center gap-1.5">
                <FolderOpen className="w-3.5 h-3.5 shrink-0" />
                <span>
                  {localFsCaps?.available
                    ? 'Liên kết hàng loạt video trên máy tính (Không cần tải lên)'
                    : 'Tải lên nhiều video từ máy tính cùng lúc'}
                </span>
              </div>
              <p className="text-[11px] text-slate-600 dark:text-slate-300 mt-0.5">
                {batchUploadProgress
                  ? `Đang tải lên (${batchUploadProgress.done + 1}/${batchUploadProgress.total} · ${batchUploadProgress.percent}%): ${batchUploadProgress.currentFile}`
                  : localFsCaps?.available
                  ? 'Chỉ cần chọn đúng dự án lưu trữ và chọn thư mục/tệp video trên ổ đĩa — hệ thống nhận thẳng đường dẫn để lên lịch đăng, không tốn thời gian tải lên.'
                  : 'Chỉ cần chọn đúng dự án và chọn hàng loạt video (hỗ trợ tệp lớn tới 2 GB). Lưu ý: bản web đám mây cần gửi video lên máy chủ để hẹn giờ tự đăng; nếu chạy trực tiếp trên máy tính (start-windows.bat), bạn có thể trỏ thẳng đường dẫn tệp.'}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <select
                value={newProjectId}
                disabled={uploadingLocalVideo || linkingLocalFiles}
                onChange={(e) => setNewProjectId(e.target.value)}
                aria-label="Dự án lưu trữ khi thêm hàng loạt"
                className="px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-white/15 text-xs text-slate-900 dark:text-white"
              >
                <option value="">Chưa gán dự án</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
              {localFsCaps?.available ? (
                <>
                  <button
                    type="button"
                    disabled={uploadingLocalVideo || linkingLocalFiles}
                    onClick={() => openLocalFolderPicker()}
                    className="px-3 py-1.5 rounded-lg bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-500/45 text-cyan-900 dark:text-cyan-100 text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 transition"
                  >
                    <FolderOpen className="w-3.5 h-3.5" />
                    <span>Chọn từ thư mục máy tính (0s)</span>
                  </button>
                  <button
                    type="button"
                    disabled={uploadingLocalVideo || linkingLocalFiles}
                    onClick={() => batchLocalFilesInputRef.current?.click()}
                    className="px-2.5 py-1.5 rounded-lg bg-slate-100 dark:bg-white/10 hover:bg-slate-200 dark:hover:bg-white/15 border border-slate-200 dark:border-white/15 text-slate-700 dark:text-slate-200 text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer disabled:opacity-50 transition"
                  >
                    <Upload className="w-3 h-3" />
                    <span>Tải qua trình duyệt</span>
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  disabled={uploadingLocalVideo}
                  onClick={() => batchLocalFilesInputRef.current?.click()}
                  className="px-3 py-1.5 rounded-lg bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-500/45 text-cyan-900 dark:text-cyan-100 text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 transition"
                >
                  {uploadingLocalVideo ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <FolderOpen className="w-3.5 h-3.5" />
                  )}
                  <span>
                    {batchUploadProgress
                      ? `Đang tải ${batchUploadProgress.done + 1}/${batchUploadProgress.total} (${batchUploadProgress.percent}%)`
                      : 'Chọn nhiều video từ máy tính'}
                  </span>
                </button>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
            <div className="md:col-span-2">
              <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1">
                Tiêu đề video * (dùng khi thêm lẻ 1 video hoặc ý tưởng)
              </label>
              <input
                type="text"
                required
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                placeholder="Ví dụ: 3 cách xử lý ảnh ngược sáng trong 15 giây"
                className="w-full px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-white/10 text-xs"
              />
            </div>
            <div>
              <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1">
                Dự án kênh
              </label>
              <select
                value={newProjectId}
                onChange={(e) => setNewProjectId(e.target.value)}
                className="w-full px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-white/10 text-xs"
              >
                <option value="">Chưa gán dự án</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1">
                Nguồn & Khung hình
              </label>
              <div className="flex gap-1.5">
                <select
                  value={newSource}
                  onChange={(e) => setNewSource(e.target.value as CiContentSourceModule)}
                  className="flex-1 px-2 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-white/10 text-xs"
                >
                  {(Object.keys(SOURCE_LABELS) as CiContentSourceModule[]).map((src) => (
                    <option key={src} value={src}>
                      {SOURCE_LABELS[src]}
                    </option>
                  ))}
                </select>
                <select
                  value={newAspect}
                  onChange={(e) => setNewAspect(e.target.value as CiAspectRatio)}
                  className="w-20 px-2 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-white/10 text-xs"
                >
                  <option value="9:16">9:16</option>
                  <option value="16:9">16:9</option>
                  <option value="1:1">1:1</option>
                  <option value="4:5">4:5</option>
                </select>
              </div>
            </div>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <div>
              <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1">
                Liên kết Video (/api/... hoặc https://...)
              </label>
              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  value={newMediaUrl}
                  onChange={(e) => setNewMediaUrl(e.target.value)}
                  placeholder="/api/v1/channel-intelligence/media/... hoặc https://..."
                  className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-white/10 text-xs"
                />
                <input
                  ref={newFileInputRef}
                  type="file"
                  accept="video/*"
                  multiple
                  onChange={handlePickLocalVideoForNew}
                  className="hidden"
                />
                <button
                  type="button"
                  disabled={uploadingLocalVideo}
                  onClick={() => newFileInputRef.current?.click()}
                  className="px-2.5 py-1.5 rounded-lg bg-slate-100 dark:bg-white/10 hover:bg-slate-200 dark:hover:bg-white/15 border border-slate-200 dark:border-white/10 text-[11px] font-semibold text-slate-700 dark:text-slate-200 inline-flex items-center gap-1 shrink-0 cursor-pointer disabled:opacity-50"
                  title="Chọn 1 hoặc nhiều video từ máy tính"
                >
                  {uploadingLocalVideo ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <FolderOpen className="w-3.5 h-3.5 text-cyan-600 dark:text-cyan-300" />
                  )}
                  <span>Chọn tệp</span>
                </button>
              </div>
            </div>
            <div>
              <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1">
                Tên tệp xuất cục bộ
              </label>
              <input
                type="text"
                value={newLocalFile}
                onChange={(e) => setNewLocalFile(e.target.value)}
                placeholder="ep01_final_9x16.mp4"
                className="w-full px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-white/10 text-xs"
              />
            </div>
            <div>
              <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1">
                Nền tảng đăng tải
              </label>
              <div className="flex items-center gap-1.5 pt-1">
                {(['youtube', 'tiktok', 'facebook'] as CiPlatformId[]).map((p) => (
                  <button
                    key={p}
                    type="button"
                    onClick={() => togglePlatformInList(newPlatforms, setNewPlatforms, p)}
                    className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border transition cursor-pointer ${
                      newPlatforms.includes(p)
                        ? 'bg-cyan-500/15 border-cyan-500/45 text-cyan-700 dark:text-cyan-200'
                        : 'bg-slate-100/80 dark:bg-[#0c1021]/90 text-slate-600 dark:text-slate-400 border-slate-200 dark:border-slate-400/20 hover:border-slate-300 dark:hover:border-slate-400/35'
                    }`}
                  >
                    {PLATFORM_LABELS[p]}
                  </button>
                ))}
              </div>
            </div>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <input
              type="text"
              value={newHook}
              onChange={(e) => setNewHook(e.target.value)}
              placeholder="Câu Hook mở đầu 3 giây..."
              className="px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-white/10 text-xs"
            />
            <input
              type="text"
              value={newOutline}
              onChange={(e) => setNewOutline(e.target.value)}
              placeholder="Ghi chú kịch bản ngắn..."
              className="px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-white/10 text-xs"
            />
          </div>
          <div className="flex justify-end">
            <button
              type="submit"
              disabled={creating}
              className="px-4 py-1.5 rounded-xl bg-cyan-500/18 hover:bg-cyan-500/28 border border-cyan-500/45 text-cyan-800 dark:text-cyan-100 text-xs font-bold flex items-center gap-1.5 transition cursor-pointer disabled:opacity-50"
            >
              {creating ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}
              <span>Lưu vào Thư viện</span>
            </button>
          </div>
        </form>
      )}

      {/* Main Master-Detail Split Workspace */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
        {/* Left List (5 cols) */}
        <div className="lg:col-span-5 glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 overflow-hidden">
          <div className="px-3.5 py-2.5 border-b border-slate-200 dark:border-white/10 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-slate-700 dark:text-slate-200 tabular-nums">
                Danh sách nội dung ({filteredItems.length})
              </span>
              {loading && <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-500" />}
            </div>

            <div className="flex items-center gap-1 p-0.5 rounded-lg bg-slate-100 dark:bg-white/[0.04]">
              {(
                [
                  { id: 'all', label: `Tất cả (${items.length})` },
                  { id: 'needs_ai', label: `Cần AI tối ưu (${rawNeedingAiCount})` },
                  { id: 'ready', label: 'Sẵn sàng đăng' },
                ] as const
              ).map((seg) => (
                <button
                  key={seg.id}
                  type="button"
                  onClick={() => setFilterReadiness(seg.id)}
                  className={`flex-1 px-2 py-1 rounded-md text-[11px] font-semibold transition cursor-pointer whitespace-nowrap truncate ${
                    filterReadiness === seg.id
                      ? 'bg-gradient-to-r from-violet-600/90 to-blue-600/90 text-white shadow-sm'
                      : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
                  }`}
                >
                  {seg.label}
                </button>
              ))}
            </div>

            {filteredItems.length > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
                <button
                  type="button"
                  disabled={Boolean(batchOptimizing)}
                  onClick={toggleCheckAllVisible}
                  className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-slate-600 dark:text-slate-300 hover:text-violet-600 dark:hover:text-violet-300 transition cursor-pointer disabled:opacity-50"
                >
                  <span
                    className={`w-4 h-4 rounded flex items-center justify-center border transition ${
                      allVisibleChecked
                        ? 'bg-gradient-to-br from-violet-600 to-blue-600 border-violet-500 text-white'
                        : checkedVisibleCount > 0
                        ? 'bg-violet-500/20 border-violet-500 text-violet-600 dark:text-violet-300'
                        : 'border-slate-300 dark:border-white/25 bg-white/70 dark:bg-white/[0.04]'
                    }`}
                  >
                    {allVisibleChecked ? (
                      <Check className="w-3 h-3" />
                    ) : checkedVisibleCount > 0 ? (
                      <span className="w-2 h-0.5 rounded-full bg-current" />
                    ) : null}
                  </span>
                  <span>
                    {allVisibleChecked
                      ? `Bỏ chọn tất cả (${filteredItems.length})`
                      : `Chọn tất cả (${filteredItems.length})`}
                  </span>
                </button>

                <div className="flex items-center gap-1.5">
                  {rawNeedingAiCount > 0 && (
                    <button
                      type="button"
                      disabled={Boolean(batchOptimizing)}
                      onClick={selectAllNeedsAi}
                      className="px-2 py-0.5 rounded-md bg-violet-500/12 hover:bg-violet-500/22 border border-violet-400/30 text-violet-700 dark:text-violet-200 text-[10px] font-bold transition cursor-pointer disabled:opacity-50 whitespace-nowrap"
                    >
                      Chọn Cần AI ({visibleNeedsAiItems.length > 0 ? visibleNeedsAiItems.length : rawNeedingAiCount})
                    </button>
                  )}
                  {checkedIds.size > 0 && (
                    <button
                      type="button"
                      disabled={Boolean(batchOptimizing)}
                      onClick={clearCheckedItems}
                      className="px-2 py-0.5 rounded-md bg-slate-200/70 dark:bg-white/[0.06] hover:bg-slate-200 dark:hover:bg-white/12 text-slate-600 dark:text-slate-300 text-[10px] font-semibold transition cursor-pointer disabled:opacity-50 whitespace-nowrap"
                    >
                      Bỏ chọn ({checkedIds.size})
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>

          {(checkedIds.size > 0 || batchOptimizing) && (
            <div className="px-3.5 py-2.5 border-b border-violet-400/25 bg-gradient-to-r from-violet-500/10 via-indigo-500/10 to-blue-500/10 dark:from-violet-500/15 dark:via-indigo-500/15 dark:to-blue-500/15 space-y-2">
              {batchOptimizing ? (
                <>
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0 flex items-center gap-1.5 text-[11px] font-bold text-violet-800 dark:text-violet-200">
                      <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0 text-violet-500" />
                      <span className="truncate tabular-nums">
                        Đang AI tối ưu {batchOptimizing.done}/{batchOptimizing.total}
                        {batchOptimizing.okCount > 0 ? ` · OK ${batchOptimizing.okCount}` : ''}
                        {batchOptimizing.failCount > 0 ? ` · Lỗi ${batchOptimizing.failCount}` : ''}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        batchOptimizeCancelRef.current = true;
                      }}
                      className="px-2 py-0.5 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 border border-rose-400/35 text-rose-700 dark:text-rose-200 text-[10px] font-bold transition cursor-pointer shrink-0"
                    >
                      Dừng
                    </button>
                  </div>
                  <div className="w-full h-1.5 rounded-full bg-slate-200/80 dark:bg-white/10 overflow-hidden">
                    <div
                      className="h-full bg-gradient-to-r from-violet-600 via-indigo-500 to-blue-500 transition-all duration-300"
                      style={{
                        width: `${Math.max(
                          6,
                          Math.round((batchOptimizing.done / Math.max(1, batchOptimizing.total)) * 100)
                        )}%`,
                      }}
                    />
                  </div>
                  {batchOptimizing.currentTitle && (
                    <div className="text-[10px] text-slate-600 dark:text-slate-300 truncate">
                      Đang xử lý: <span className="font-semibold">{batchOptimizing.currentTitle}</span>
                    </div>
                  )}
                </>
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-[11px] text-slate-700 dark:text-slate-200">
                    Đã chọn{' '}
                    <span className="font-extrabold text-violet-700 dark:text-violet-300 tabular-nums">
                      {checkedIds.size}
                    </span>{' '}
                    video
                    {selectedOptimizableItems.length < checkedIds.size && (
                      <span className="text-[10px] text-slate-500 dark:text-slate-400 ml-1">
                        ({selectedOptimizableItems.length} khả dụng)
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    disabled={selectedOptimizableItems.length === 0}
                    onClick={handleBatchOptimizeSelected}
                    className="px-2.5 py-1 rounded-lg bg-gradient-to-r from-violet-600 via-indigo-600 to-blue-600 hover:brightness-110 text-white text-[11px] font-bold flex items-center gap-1.5 shadow-sm shadow-indigo-500/25 transition cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    <span>AI tối ưu ({selectedOptimizableItems.length})</span>
                  </button>
                </div>
              )}
            </div>
          )}

          {filteredItems.length === 0 ? (
            <div className="p-8 text-center space-y-3">
              <Video className="w-8 h-8 mx-auto text-slate-400" />
              <p className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                Chưa có nội dung nào phù hợp bộ lọc.
              </p>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Video tải xong từ <strong>Tải hàng loạt</strong> hoặc <strong>CI-03 Phân tích kênh</strong> sẽ tự động hiển thị tại đây.{' '}
                {localFsCaps?.available
                  ? 'Bạn cũng có thể chọn đúng dự án bên dưới để liên kết trực tiếp nhiều video từ thư mục trên máy (không cần tải lên).'
                  : 'Bạn cũng có thể chọn đúng dự án bên dưới rồi chọn nhiều video trên máy (hỗ trợ tệp lớn tới 2 GB).'}
              </p>
              <div className="flex flex-col sm:flex-row items-center justify-center gap-2 pt-1">
                <select
                  value={newProjectId}
                  disabled={uploadingLocalVideo || linkingLocalFiles}
                  onChange={(e) => setNewProjectId(e.target.value)}
                  aria-label="Chọn dự án lưu trữ video"
                  className="px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-white/15 text-xs text-slate-900 dark:text-white max-w-[220px]"
                >
                  <option value="">Chưa gán dự án</option>
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      Dự án: {p.name}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={uploadingLocalVideo || linkingLocalFiles}
                  onClick={() =>
                    localFsCaps?.available
                      ? openLocalFolderPicker()
                      : batchLocalFilesInputRef.current?.click()
                  }
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-500/40 text-cyan-800 dark:text-cyan-100 text-xs font-bold cursor-pointer transition disabled:opacity-50"
                >
                  {uploadingLocalVideo || linkingLocalFiles ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <FolderOpen className="w-3.5 h-3.5" />
                  )}
                  <span>
                    {batchUploadProgress
                      ? `Đang tải ${batchUploadProgress.done + 1}/${batchUploadProgress.total} (${batchUploadProgress.percent}%)`
                      : localFsCaps?.available
                      ? 'Chọn tệp video trên máy tính (0s)'
                      : 'Chọn tệp video trên máy tính'}
                  </span>
                </button>
              </div>
              {localFsCaps?.available && (
                <button
                  type="button"
                  disabled={uploadingLocalVideo}
                  onClick={() => batchLocalFilesInputRef.current?.click()}
                  className="text-[11px] text-slate-500 hover:text-cyan-600 dark:hover:text-cyan-300 underline cursor-pointer"
                >
                  Hoặc tải lên tệp qua hộp thoại trình duyệt
                </button>
              )}
              {batchUploadProgress && (
                <p className="text-[11px] text-cyan-600 dark:text-cyan-300 truncate">
                  Đang xử lý ({batchUploadProgress.percent}%): {batchUploadProgress.currentFile}
                </p>
              )}
            </div>
          ) : (
            <div className="divide-y divide-slate-200/80 dark:divide-white/10 max-h-[680px] overflow-y-auto">
              {filteredItems.map((item) => {
                const active = item.id === selectedId;
                const isChecked = checkedIds.has(item.id);
                const isCurrentlyOptimizing = batchOptimizing?.currentId === item.id;
                const projLabel = item.projectId ? projectNameMap.get(item.projectId) : null;
                const rawFlag = needsAiMetadataOptimize(item);
                return (
                  <div
                    key={item.id}
                    className={`flex items-start gap-2.5 px-3 py-3 transition ${
                      active
                        ? 'bg-indigo-500/12 dark:bg-indigo-500/20'
                        : isChecked
                        ? 'bg-violet-500/[0.06] dark:bg-violet-500/[0.11]'
                        : 'hover:bg-slate-50 dark:hover:bg-white/[0.03]'
                    }`}
                  >
                    <button
                      type="button"
                      aria-label={isChecked ? `Bỏ chọn ${item.title}` : `Chọn ${item.title}`}
                      aria-pressed={isChecked}
                      disabled={Boolean(batchOptimizing)}
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleCheckItem(item.id);
                      }}
                      className={`mt-0.5 w-4 h-4 rounded flex items-center justify-center border shrink-0 transition cursor-pointer disabled:opacity-50 ${
                        isChecked
                          ? 'bg-gradient-to-br from-violet-600 to-blue-600 border-violet-500 text-white shadow-xs'
                          : 'border-slate-300 dark:border-white/25 bg-white/70 dark:bg-white/[0.04] hover:border-violet-400'
                      }`}
                    >
                      {isChecked && <Check className="w-3 h-3" />}
                    </button>

                    <button
                      type="button"
                      onClick={() => setSelectedId(item.id)}
                      className="flex-1 min-w-0 text-left cursor-pointer"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="font-bold text-xs text-slate-950 dark:text-white line-clamp-2 flex items-center gap-1.5">
                          {isCurrentlyOptimizing && (
                            <Loader2 className="w-3 h-3 animate-spin text-violet-500 shrink-0" />
                          )}
                          <span>{item.title}</span>
                        </div>
                        <span
                          className={`text-[10px] font-bold px-2 py-0.5 rounded border shrink-0 whitespace-nowrap ${statusTone(
                            item.workflowStatus
                          )}`}
                        >
                          {WORKFLOW_LABELS[item.workflowStatus]}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 mt-1.5 text-[11px] text-slate-500 dark:text-slate-400">
                        <span>{SOURCE_LABELS[item.sourceModule]}</span>
                        <span>·</span>
                        <span className="font-mono">{item.aspectRatio}</span>
                        {item.durationSec && (
                          <>
                            <span>·</span>
                            <span className="tabular-nums">{item.durationSec}s</span>
                          </>
                        )}
                        {rawFlag && (
                          <>
                            <span>·</span>
                            <span className="text-violet-600 dark:text-violet-300 font-semibold">
                              Cần AI tối ưu
                            </span>
                          </>
                        )}
                        {item.qaReport && (
                          <>
                            <span>·</span>
                            <span
                              className={`font-bold tabular-nums ${
                                item.qaReport.overallReady
                                  ? 'text-emerald-600 dark:text-emerald-400'
                                  : 'text-violet-600 dark:text-violet-400'
                              }`}
                            >
                              QA {item.qaReport.readinessScore}/100
                            </span>
                          </>
                        )}
                      </div>
                      <div className="flex items-center justify-between mt-1.5 text-[10px] text-slate-400">
                        <span className="truncate">{projLabel || 'Chưa gán dự án'}</span>
                        <span className="uppercase font-mono shrink-0">
                          {item.targetPlatforms.join(' / ')}
                        </span>
                      </div>
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Right Inspector (7 cols) */}
        <div className="lg:col-span-7 glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 overflow-hidden">
          {!selectedItem ? (
            <div className="p-12 text-center text-xs text-slate-500 dark:text-slate-400">
              Chọn một mục nội dung bên trái để xem trước video, chỉnh sửa kịch bản, đóng gói Metadata đa nền tảng, chạy QA hoặc phê duyệt.
            </div>
          ) : (
            <div>
              {/* Inspector Header */}
              <div className="p-4 border-b border-slate-200 dark:border-white/10 flex flex-wrap items-center justify-between gap-2.5">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`text-[10px] font-bold px-2 py-0.5 rounded border ${statusTone(
                        selectedItem.workflowStatus
                      )}`}
                    >
                      {WORKFLOW_LABELS[selectedItem.workflowStatus]}
                    </span>
                    <span className="text-[11px] font-mono text-slate-500">
                      {selectedItem.aspectRatio} · {SOURCE_LABELS[selectedItem.sourceModule]}
                    </span>
                  </div>
                  <h3 className="text-sm font-extrabold text-slate-950 dark:text-white mt-1 truncate">
                    {selectedItem.title}
                  </h3>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {!isLockedPublished && Boolean(editMediaUrl.trim() || selectedItem.mediaUrl) && (
                    <button
                      type="button"
                      onClick={() => {
                        setInspectorTab('production');
                        setTimeout(() => {
                          directPublishBoxRef.current?.scrollIntoView({
                            behavior: 'smooth',
                            block: 'nearest',
                          });
                        }, 60);
                      }}
                      className="px-2.5 py-1.5 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/40 text-emerald-700 dark:text-emerald-200 text-[11px] font-bold flex items-center gap-1 transition cursor-pointer whitespace-nowrap shrink-0"
                    >
                      <Send className="w-3.5 h-3.5" />
                      <span>Đăng ngay</span>
                    </button>
                  )}
                  {!isLockedPublished && Boolean(selectedItem.mediaUrl) && (
                    <button
                      type="button"
                      onClick={handleReanalyzeSelectedVideo}
                      disabled={reanalyzingVideo}
                      className="px-2.5 py-1.5 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/40 text-amber-800 dark:text-amber-200 text-[11px] font-bold flex items-center gap-1 transition cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
                    >
                      {reanalyzingVideo ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Sparkles className="w-3.5 h-3.5" />
                      )}
                      <span>{reanalyzingVideo ? 'Đang xem video...' : 'AI Xem video & Viết lại'}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={handleSendToStudio}
                    className="px-2.5 py-1.5 rounded-lg bg-slate-100 dark:bg-[#0c1021]/90 hover:bg-slate-200/80 dark:hover:bg-white/10 border border-slate-200 dark:border-slate-400/20 text-slate-700 dark:text-slate-200 text-[11px] font-bold flex items-center gap-1 transition cursor-pointer whitespace-nowrap shrink-0"
                  >
                    <Film className="w-3.5 h-3.5 text-cyan-600 dark:text-cyan-400" />
                    <span>Mở trong Studio</span>
                  </button>
                  <button
                    type="button"
                    onClick={handlePackageMetadata}
                    disabled={packagingAi || isLockedPublished}
                    className="px-2.5 py-1.5 rounded-lg bg-violet-500/15 hover:bg-violet-500/25 border border-violet-400/35 text-violet-700 dark:text-violet-200 text-[11px] font-bold flex items-center gap-1 transition cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
                  >
                    {packagingAi ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Sparkles className="w-3.5 h-3.5" />
                    )}
                    <span>AI Đóng gói Metadata</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleRunQaCheck}
                    disabled={runningQa}
                    className="px-2.5 py-1.5 rounded-lg bg-cyan-500/12 hover:bg-cyan-500/22 border border-cyan-500/35 text-cyan-700 dark:text-cyan-200 text-[11px] font-bold flex items-center gap-1 transition cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
                  >
                    {runningQa ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <ShieldCheck className="w-3.5 h-3.5" />
                    )}
                    <span>Chạy QA</span>
                  </button>
                </div>
              </div>

              {/* Inspector Tabs */}
              <div className="px-4 pt-2 border-b border-slate-200 dark:border-white/10 flex items-center gap-1 overflow-x-auto">
                {[
                  { id: 'production' as const, label: 'Sản xuất & Kịch bản' },
                  { id: 'metadata' as const, label: 'Metadata đa nền tảng' },
                  {
                    id: 'qa' as const,
                    label: selectedItem.qaReport
                      ? `Kiểm định QA (${selectedItem.qaReport.readinessScore}/100)`
                      : 'Kiểm định QA',
                  },
                  { id: 'approval' as const, label: 'Cổng phê duyệt' },
                ].map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setInspectorTab(tab.id)}
                    className={`px-3 py-2 text-xs font-bold border-b-2 transition cursor-pointer whitespace-nowrap ${
                      inspectorTab === tab.id
                        ? 'border-indigo-500 text-violet-600 dark:text-violet-400'
                        : 'border-transparent text-slate-500 hover:text-slate-900 dark:hover:text-white'
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>

              <div className="p-4 space-y-4">
                {/* TAB 1: Production, Video Preview & Script */}
                {inspectorTab === 'production' && (
                  <div className="space-y-3.5">
                    {isPlayableVideoUrl(editMediaUrl) && (
                      <div className="rounded-xl bg-slate-950 border border-slate-800 overflow-hidden">
                        <video
                          key={editMediaUrl}
                          src={editMediaUrl}
                          controls
                          className="w-full max-h-[300px] mx-auto bg-black"
                        />
                      </div>
                    )}

                    {!isLockedPublished && Boolean(selectedItem.mediaUrl) && (
                      <div
                        className={`rounded-xl border px-3 py-2.5 space-y-2 ${
                          needsAiMetadataOptimize(selectedItem)
                            ? 'border-amber-500/35 bg-amber-500/10'
                            : 'border-slate-200/80 dark:border-white/10 bg-slate-50/70 dark:bg-white/[0.02]'
                        }`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-[11px] font-semibold text-slate-800 dark:text-slate-200">
                            {needsAiMetadataOptimize(selectedItem)
                              ? 'Video này đang dùng tiêu đề/mô tả thô hoặc tag mặc định — bấm AI Muse xem video để viết lại sạch sẽ.'
                              : 'AI Muse · Phân tích khung hình & lời thoại để viết lại tiêu đề, mô tả và hashtag theo dự án'}
                          </span>
                        </div>
                        <div className="flex flex-col sm:flex-row gap-2">
                          <input
                            type="text"
                            value={aiVideoDirection}
                            onChange={(e) => setAiVideoDirection(e.target.value)}
                            placeholder="Gợi ý hướng viết cho AI (tùy chọn, VD: phong cách ấm áp, nhấn mạnh bài học gia đình...)"
                            className="flex-1 px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-white/10 text-[11px]"
                          />
                          <button
                            type="button"
                            onClick={handleReanalyzeSelectedVideo}
                            disabled={reanalyzingVideo}
                            className="px-3 py-1.5 rounded-lg bg-violet-600 hover:bg-violet-500 text-white text-[11px] font-bold inline-flex items-center justify-center gap-1.5 transition cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
                          >
                            {reanalyzingVideo ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <Sparkles className="w-3.5 h-3.5" />
                            )}
                            <span>{reanalyzingVideo ? 'AI đang xem video...' : 'AI Phân tích Video'}</span>
                          </button>
                        </div>
                      </div>
                    )}

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div className="sm:col-span-2">
                        <div className="flex items-center justify-between mb-1">
                          <label className="text-[11px] font-bold text-slate-600 dark:text-slate-300">
                            Tiêu đề làm việc
                          </label>
                          <span className="font-mono text-[10px] tabular-nums text-slate-400">
                            {editTitle.length} ký tự
                          </span>
                        </div>
                        <input
                          type="text"
                          disabled={isLockedPublished}
                          value={editTitle}
                          onChange={(e) => setEditTitle(e.target.value)}
                          className="w-full px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-white/10 text-xs"
                        />
                      </div>

                      <div>
                        <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1">
                          Dự án kênh
                        </label>
                        <select
                          disabled={isLockedPublished}
                          value={editProjectId}
                          onChange={(e) => setEditProjectId(e.target.value)}
                          className="w-full px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-white/10 text-xs"
                        >
                          <option value="">Chưa gán dự án</option>
                          {projects.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.name}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div>
                        <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1">
                          Trạng thái sản xuất
                        </label>
                        <select
                          disabled={isLockedPublished || selectedItem.workflowStatus === 'approved'}
                          value={editWorkflow}
                          onChange={(e) =>
                            setEditWorkflow(e.target.value as CiContentWorkflowStatus)
                          }
                          className="w-full px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-white/10 text-xs"
                        >
                          <option value="idea">Ý tưởng</option>
                          <option value="scripting">Kịch bản</option>
                          <option value="in_production">Đang dựng</option>
                          <option value="ready_for_review">Chờ duyệt</option>
                          <option value="archived">Lưu trữ</option>
                          {selectedItem.workflowStatus === 'approved' && (
                            <option value="approved">Đã duyệt (dùng Cổng phê duyệt để mở lại)</option>
                          )}
                        </select>
                      </div>

                      <div>
                        <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1">
                          Liên kết Video (/api/... hoặc https://...)
                        </label>
                        <div className="flex items-center gap-1.5">
                          <input
                            type="text"
                            disabled={isLockedPublished}
                            value={editMediaUrl}
                            onChange={(e) => setEditMediaUrl(e.target.value)}
                            placeholder="/api/v1/channel-intelligence/media/... hoặc https://..."
                            className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-white/10 text-xs"
                          />
                          <input
                            ref={editFileInputRef}
                            type="file"
                            accept="video/*"
                            onChange={handlePickLocalVideoForSelected}
                            className="hidden"
                          />
                          <button
                            type="button"
                            disabled={isLockedPublished || uploadingLocalVideo}
                            onClick={() => editFileInputRef.current?.click()}
                            className="px-2.5 py-1.5 rounded-lg bg-slate-100 dark:bg-white/10 hover:bg-slate-200 dark:hover:bg-white/15 border border-slate-200 dark:border-white/10 text-[11px] font-semibold text-slate-700 dark:text-slate-200 inline-flex items-center gap-1 shrink-0 cursor-pointer disabled:opacity-45"
                            title="Chọn hoặc thay thế bằng tệp video khác trên máy tính"
                          >
                            {uploadingLocalVideo ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <Upload className="w-3.5 h-3.5 text-cyan-600 dark:text-cyan-300" />
                            )}
                            <span>Đổi tệp máy tính</span>
                          </button>
                        </div>
                        {selectedItem?.localDiskPath && (
                          <div className="mt-1 text-[10px] text-emerald-700 dark:text-emerald-300 font-mono truncate" title={selectedItem.localDiskPath}>
                            Đường dẫn trên máy: {selectedItem.localDiskPath}
                          </div>
                        )}
                      </div>

                      <div>
                        <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1">
                          Tên tệp xuất cục bộ
                        </label>
                        <input
                          type="text"
                          disabled={isLockedPublished}
                          value={editLocalFile}
                          onChange={(e) => setEditLocalFile(e.target.value)}
                          placeholder="ep01_render.mp4"
                          className="w-full px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-white/10 text-xs"
                        />
                      </div>

                      <div className="grid grid-cols-3 gap-2">
                        <div>
                          <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1">
                            Khung hình
                          </label>
                          <select
                            disabled={isLockedPublished}
                            value={editAspect}
                            onChange={(e) => setEditAspect(e.target.value as CiAspectRatio)}
                            className="w-full px-2 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-white/10 text-xs"
                          >
                            <option value="9:16">9:16</option>
                            <option value="16:9">16:9</option>
                            <option value="1:1">1:1</option>
                            <option value="4:5">4:5</option>
                          </select>
                        </div>
                        <div>
                          <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1">
                            Giây
                          </label>
                          <input
                            type="number"
                            disabled={isLockedPublished}
                            value={editDuration}
                            onChange={(e) => setEditDuration(e.target.value)}
                            placeholder="45"
                            className="w-full px-2 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-white/10 text-xs"
                          />
                        </div>
                        <div>
                          <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1">
                            Ngôn ngữ
                          </label>
                          <input
                            type="text"
                            disabled={isLockedPublished}
                            value={editLanguage}
                            onChange={(e) => setEditLanguage(e.target.value)}
                            className="w-full px-2 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-white/10 text-xs"
                          />
                        </div>
                      </div>

                      <div>
                        <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1">
                          Nền tảng mục tiêu
                        </label>
                        <div className="flex items-center gap-1.5 pt-0.5">
                          {(['youtube', 'tiktok', 'facebook'] as CiPlatformId[]).map((p) => (
                            <button
                              key={p}
                              type="button"
                              disabled={isLockedPublished}
                              onClick={() =>
                                togglePlatformInList(editPlatforms, setEditPlatforms, p)
                              }
                              className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border transition cursor-pointer ${
                                editPlatforms.includes(p)
                                  ? 'bg-cyan-500/15 border-cyan-500/45 text-cyan-700 dark:text-cyan-200'
                                  : 'bg-slate-100/80 dark:bg-[#0c1021]/90 text-slate-600 dark:text-slate-400 border-slate-200 dark:border-slate-400/20 hover:border-slate-300 dark:hover:border-slate-400/35'
                              }`}
                            >
                              {PLATFORM_LABELS[p]}
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>

                    <div>
                      <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1">
                        Hook 3 giây đầu
                      </label>
                      <input
                        type="text"
                        disabled={isLockedPublished}
                        value={editHook}
                        onChange={(e) => setEditHook(e.target.value)}
                        className="w-full px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-white/10 text-xs"
                      />
                    </div>

                    <div>
                      <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1">
                        Dàn ý kịch bản & Nhịp dựng
                      </label>
                      <textarea
                        rows={4}
                        disabled={isLockedPublished}
                        value={editOutline}
                        onChange={(e) => setEditOutline(e.target.value)}
                        className="w-full px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-white/10 text-xs"
                      />
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1">
                          Lời kêu gọi (CTA)
                        </label>
                        <input
                          type="text"
                          disabled={isLockedPublished}
                          value={editCta}
                          onChange={(e) => setEditCta(e.target.value)}
                          className="w-full px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-white/10 text-xs"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1">
                          Trụ cột nội dung
                        </label>
                        <input
                          type="text"
                          disabled={isLockedPublished}
                          value={editPillar}
                          onChange={(e) => setEditPillar(e.target.value)}
                          className="w-full px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-white/10 text-xs"
                        />
                      </div>
                    </div>

                    <div>
                      <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1">
                        Hashtags (cách nhau bằng dấu cách)
                      </label>
                      <input
                        type="text"
                        disabled={isLockedPublished}
                        value={editTagsText}
                        onChange={(e) => setEditTagsText(e.target.value)}
                        placeholder="#trending #review #shorts"
                        className="w-full px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-white/10 text-xs font-mono"
                      />
                    </div>

                    <div>
                      <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1">
                        Mô tả video &amp; Ghi chú sản xuất
                      </label>
                      <textarea
                        rows={3}
                        disabled={isLockedPublished}
                        value={editNotes}
                        onChange={(e) => setEditNotes(e.target.value)}
                        placeholder="Mô tả nội dung video để đăng lên nền tảng..."
                        className="w-full px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-white/10 text-xs"
                      />
                    </div>

                    {!isLockedPublished && Boolean(editMediaUrl.trim() || selectedItem.mediaUrl) && (
                      <div
                        ref={directPublishBoxRef}
                        className="rounded-xl bg-emerald-500/[0.06] dark:bg-emerald-500/[0.08] border border-emerald-500/30 p-3.5 space-y-3"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div>
                            <div className="text-xs font-extrabold text-emerald-800 dark:text-emerald-200 flex items-center gap-1.5">
                              <Send className="w-3.5 h-3.5" />
                              <span>Đăng ngay lên nền tảng (Không cần qua Kịch bản / QA / Phê duyệt)</span>
                            </div>
                            <p className="text-[11px] text-slate-600 dark:text-slate-300 mt-0.5">
                              Sau khi kiểm tra &amp; chỉnh sửa tiêu đề, mô tả, hashtag và tệp video ở trên, chọn tài khoản đích để đăng trực tiếp.
                            </p>
                          </div>
                        </div>

                        {socialAccounts.filter((a) => a.status !== 'revoked' && a.status !== 'expired').length === 0 ? (
                          <div className="rounded-lg bg-white/80 dark:bg-[#0c1021]/90 border border-slate-200 dark:border-white/10 px-3 py-2 text-[11px] text-slate-600 dark:text-slate-300">
                            Chưa có tài khoản mạng xã hội nào đang hoạt động. Hãy vào <strong>CI-08 · Tài khoản Mạng xã hội</strong> để kết nối YouTube, TikTok hoặc Facebook Page trước khi đăng tải.
                          </div>
                        ) : (
                          <div className="space-y-2.5">
                            <div className="flex flex-wrap gap-1.5">
                              {socialAccounts
                                .filter((a) => a.status !== 'revoked' && a.status !== 'expired')
                                .map((acc) => {
                                  const checked = selectedDirectAccountIds.includes(acc.id);
                                  return (
                                    <button
                                      key={acc.id}
                                      type="button"
                                      onClick={() =>
                                        setSelectedDirectAccountIds((prev) =>
                                          prev.includes(acc.id)
                                            ? prev.filter((id) => id !== acc.id)
                                            : [...prev, acc.id]
                                        )
                                      }
                                      className={`px-2.5 py-1.5 rounded-lg text-[11px] font-semibold border transition cursor-pointer flex items-center gap-1.5 ${
                                        checked
                                          ? 'bg-emerald-500/20 border-emerald-500/50 text-emerald-800 dark:text-emerald-100'
                                          : 'bg-white dark:bg-[#0c1021] border-slate-200 dark:border-white/10 text-slate-700 dark:text-slate-300'
                                      }`}
                                    >
                                      <span className="uppercase font-mono text-[10px] opacity-75">
                                        {acc.platform}
                                      </span>
                                      <span>{acc.displayName}</span>
                                    </button>
                                  );
                                })}
                            </div>

                            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                              <select
                                value={directVisibility}
                                onChange={(e) =>
                                  setDirectVisibility(e.target.value as CiPublishVisibility)
                                }
                                className="px-2.5 py-1.5 rounded-lg bg-white dark:bg-[#0c1021] border border-slate-200 dark:border-white/10 text-xs"
                              >
                                <option value="public">Công khai (Public)</option>
                                <option value="unlisted">Không công khai (Unlisted)</option>
                                <option value="private">Riêng tư (Private)</option>
                              </select>

                              <select
                                value={directScheduleMode}
                                onChange={(e) =>
                                  setDirectScheduleMode(e.target.value as 'now' | 'scheduled')
                                }
                                className="px-2.5 py-1.5 rounded-lg bg-white dark:bg-[#0c1021] border border-slate-200 dark:border-white/10 text-xs"
                              >
                                <option value="now">Đăng ngay lập tức</option>
                                <option value="scheduled">Hẹn giờ đăng</option>
                              </select>

                              {directScheduleMode === 'scheduled' ? (
                                <input
                                  type="datetime-local"
                                  value={directScheduleLocal}
                                  onChange={(e) => setDirectScheduleLocal(e.target.value)}
                                  className="px-2.5 py-1.5 rounded-lg bg-white dark:bg-[#0c1021] border border-slate-200 dark:border-white/10 text-xs"
                                />
                              ) : (
                                <button
                                  type="button"
                                  disabled={
                                    directPublishing || selectedDirectAccountIds.length === 0
                                  }
                                  onClick={handleDirectPublishSelected}
                                  className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold inline-flex items-center justify-center gap-1.5 transition cursor-pointer disabled:opacity-45"
                                >
                                  {directPublishing ? (
                                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                  ) : (
                                    <Send className="w-3.5 h-3.5" />
                                  )}
                                  <span>
                                    {directPublishing
                                      ? 'Đang đăng video...'
                                      : `Đăng ngay (${selectedDirectAccountIds.length})`}
                                  </span>
                                </button>
                              )}
                            </div>

                            {directScheduleMode === 'scheduled' && (
                              <div className="space-y-2 rounded-lg bg-white/75 dark:bg-[#0c1021]/80 border border-slate-200 dark:border-white/10 p-2.5">
                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 items-center">
                                  <label className="text-[11px] font-semibold text-slate-700 dark:text-slate-300">
                                    Cách thực thi khi tắt trình duyệt / tắt máy:
                                  </label>
                                  <select
                                    value={directScheduleType}
                                    onChange={(e) =>
                                      setDirectScheduleType(e.target.value as CiPublishScheduleMode)
                                    }
                                    className="px-2.5 py-1.5 rounded-lg bg-white dark:bg-[#0c1021] border border-slate-200 dark:border-white/10 text-xs"
                                  >
                                    <option value="server_queue">
                                      Hàng đợi máy chủ (Đóng tab vẫn chạy, cần bật máy/server)
                                    </option>
                                    <option value="platform_native">
                                      Đẩy sẵn lên lịch YouTube/FB (Tắt máy vẫn tự đăng, ≥15 phút)
                                    </option>
                                  </select>
                                </div>
                                <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                                  {directScheduleType === 'platform_native'
                                    ? 'YouTube & Facebook sẽ nhận video ngay và tự công khai đúng giờ kể cả khi bạn tắt hẳn app/máy tính. Tài khoản TikTok vẫn tự đăng qua Hàng đợi máy chủ.'
                                    : 'Lệnh sẽ hiển thị trong Hàng đợi đăng tải (CI-09). Bạn có thể đóng tab trình duyệt, máy chủ nền sẽ tự đăng khi đến giờ (nếu tắt máy, hệ thống sẽ đăng bù ngay khi bật lại).'}
                                </p>
                                <div className="flex justify-end">
                                  <button
                                    type="button"
                                    disabled={
                                      directPublishing ||
                                      selectedDirectAccountIds.length === 0 ||
                                      !directScheduleLocal
                                    }
                                    onClick={handleDirectPublishSelected}
                                    className="px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold inline-flex items-center gap-1.5 transition cursor-pointer disabled:opacity-45"
                                  >
                                    {directPublishing ? (
                                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                    ) : (
                                      <Send className="w-3.5 h-3.5" />
                                    )}
                                    <span>
                                      {directScheduleType === 'platform_native'
                                        ? `Đẩy lên lịch & vào Hàng đợi (${selectedDirectAccountIds.length})`
                                        : `Đưa vào Hàng đợi hẹn giờ (${selectedDirectAccountIds.length})`}
                                    </span>
                                  </button>
                                </div>
                              </div>
                            )}

                            {directPublishResults.length > 0 && (
                              <div className="space-y-1.5 pt-1">
                                <div className="flex items-center justify-between">
                                  <span className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                                    Kết quả lệnh đăng ({directPublishResults.length})
                                  </span>
                                  {onOpenPublishingCenter && (
                                    <button
                                      type="button"
                                      onClick={onOpenPublishingCenter}
                                      className="text-[11px] font-bold text-indigo-600 dark:text-indigo-300 hover:underline cursor-pointer"
                                    >
                                      Xem trong Hàng đợi đăng tải (CI-09) →
                                    </button>
                                  )}
                                </div>
                                {directPublishResults.map((job) => (
                                  <div
                                    key={job.id}
                                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-white/90 dark:bg-[#0c1021] border border-slate-200 dark:border-white/10 px-2.5 py-1.5 text-[11px]"
                                  >
                                    <span className="font-semibold text-slate-800 dark:text-slate-200">
                                      [{job.platform.toUpperCase()}] {job.socialAccountName}
                                    </span>
                                    {job.status === 'published' && job.scheduledOnPlatform ? (
                                      <a
                                        href={job.externalPostUrl || '#'}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="text-indigo-600 dark:text-indigo-300 font-bold inline-flex items-center gap-1 hover:underline"
                                      >
                                        <span>
                                          Đã đẩy lịch lên {job.platform.toUpperCase()} (
                                          {job.scheduledAt
                                            ? new Date(job.scheduledAt).toLocaleString('vi-VN')
                                            : ''}
                                          )
                                        </span>
                                        <ExternalLink className="w-3 h-3" />
                                      </a>
                                    ) : job.status === 'published' ? (
                                      <a
                                        href={job.externalPostUrl || '#'}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="text-emerald-600 dark:text-emerald-300 font-bold inline-flex items-center gap-1 hover:underline"
                                      >
                                        <span>Đã đăng thành công</span>
                                        <ExternalLink className="w-3 h-3" />
                                      </a>
                                    ) : job.status === 'publishing' ? (
                                      <span className="inline-flex items-center gap-1.5 text-indigo-600 dark:text-indigo-300 font-bold">
                                        <Loader2 className="w-3 h-3 animate-spin" />
                                        <span>Đang tải lên trong nền (xem tiến độ tại CI-09)</span>
                                      </span>
                                    ) : job.status === 'scheduled' ? (
                                      <span className="text-cyan-600 dark:text-cyan-300 font-semibold">
                                        Đã vào Hàng đợi CI-09 · Tự đăng lúc{' '}
                                        {job.scheduledAt
                                          ? new Date(job.scheduledAt).toLocaleString('vi-VN')
                                          : ''}
                                      </span>
                                    ) : (
                                      <span className="text-rose-600 dark:text-rose-300">
                                        {job.lastError || 'Đăng tải thất bại'}
                                      </span>
                                    )}
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    )}

                    <div className="flex items-center justify-between pt-2 border-t border-slate-200 dark:border-white/10">
                      <button
                        type="button"
                        disabled={isLockedPublished}
                        onClick={() => handleDeleteItem(selectedItem.id)}
                        className="px-3 py-1.5 rounded-lg text-red-600 hover:bg-red-500/10 text-xs font-bold flex items-center gap-1 cursor-pointer disabled:opacity-40"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        <span>Xóa mục này</span>
                      </button>

                      <button
                        type="button"
                        disabled={savingItem || isLockedPublished}
                        onClick={handleSaveSelected}
                        className="px-4 py-1.5 rounded-xl bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/40 text-emerald-700 dark:text-emerald-200 text-xs font-bold flex items-center gap-1.5 transition cursor-pointer disabled:opacity-50"
                      >
                        {savingItem ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Save className="w-3.5 h-3.5" />
                        )}
                        <span>Lưu thay đổi</span>
                      </button>
                    </div>
                  </div>
                )}

                {/* TAB 2: Multi-Platform Metadata Packager */}
                {inspectorTab === 'metadata' && (
                  <div className="space-y-3.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        {(['youtube', 'tiktok', 'facebook'] as CiPlatformId[]).map((p) => {
                          const hasPack = Boolean(editPlatformCopy[p]?.title);
                          return (
                            <button
                              key={p}
                              type="button"
                              onClick={() => setMetadataPlatformTab(p)}
                              className={`px-3 py-1.5 rounded-lg text-xs font-bold border transition cursor-pointer flex items-center gap-1.5 ${
                                metadataPlatformTab === p
                                  ? 'bg-cyan-500/15 border-cyan-500/45 text-cyan-700 dark:text-cyan-200'
                                  : 'bg-slate-100/80 dark:bg-[#0c1021]/90 text-slate-600 dark:text-slate-400 border-slate-200 dark:border-slate-400/20 hover:border-slate-300 dark:hover:border-slate-400/35'
                              }`}
                            >
                              <span>{PLATFORM_LABELS[p]}</span>
                              {hasPack && <CheckCircle2 className="w-3 h-3 text-emerald-500" />}
                            </button>
                          );
                        })}
                      </div>

                      <button
                        type="button"
                        onClick={handlePackageMetadata}
                        disabled={packagingAi || isLockedPublished}
                        className="px-3 py-1.5 rounded-lg bg-violet-500/15 hover:bg-violet-500/25 border border-violet-400/35 text-violet-700 dark:text-violet-200 text-xs font-bold flex items-center gap-1.5 transition cursor-pointer disabled:opacity-50"
                      >
                        {packagingAi ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Sparkles className="w-3.5 h-3.5" />
                        )}
                        <span>AI Tạo trọn gói Metadata</span>
                      </button>
                    </div>

                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label className="text-[11px] font-bold text-slate-600 dark:text-slate-300">
                          Tiêu đề tối ưu ({PLATFORM_LABELS[metadataPlatformTab]})
                        </label>
                        <button
                          type="button"
                          onClick={() => handleCopyText('title', activeCopy.title)}
                          className="text-[11px] font-bold text-blue-600 hover:underline flex items-center gap-1 cursor-pointer"
                        >
                          {copiedKey === 'title' ? (
                            <Check className="w-3 h-3" />
                          ) : (
                            <ClipboardCopy className="w-3 h-3" />
                          )}
                          <span>{copiedKey === 'title' ? 'Đã chép' : 'Sao chép'}</span>
                        </button>
                      </div>
                      <input
                        type="text"
                        disabled={isLockedPublished}
                        value={activeCopy.title}
                        onChange={(e) => updateActiveCopyField('title', e.target.value)}
                        className="w-full px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-white/10 text-xs"
                      />
                    </div>

                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label className="text-[11px] font-bold text-slate-600 dark:text-slate-300">
                          Mô tả / Caption
                        </label>
                        <button
                          type="button"
                          onClick={() => handleCopyText('desc', activeCopy.description)}
                          className="text-[11px] font-bold text-blue-600 hover:underline flex items-center gap-1 cursor-pointer"
                        >
                          {copiedKey === 'desc' ? (
                            <Check className="w-3 h-3" />
                          ) : (
                            <ClipboardCopy className="w-3 h-3" />
                          )}
                          <span>{copiedKey === 'desc' ? 'Đã chép' : 'Sao chép'}</span>
                        </button>
                      </div>
                      <textarea
                        rows={5}
                        disabled={isLockedPublished}
                        value={activeCopy.description}
                        onChange={(e) => updateActiveCopyField('description', e.target.value)}
                        className="w-full px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-white/10 text-xs"
                      />
                    </div>

                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label className="text-[11px] font-bold text-slate-600 dark:text-slate-300">
                          Hashtags (cách nhau bằng dấu cách)
                        </label>
                        <button
                          type="button"
                          onClick={() =>
                            handleCopyText('tags', (activeCopy.hashtags || []).join(' '))
                          }
                          className="text-[11px] font-bold text-blue-600 hover:underline flex items-center gap-1 cursor-pointer"
                        >
                          {copiedKey === 'tags' ? (
                            <Check className="w-3 h-3" />
                          ) : (
                            <ClipboardCopy className="w-3 h-3" />
                          )}
                          <span>{copiedKey === 'tags' ? 'Đã chép' : 'Sao chép'}</span>
                        </button>
                      </div>
                      <input
                        type="text"
                        disabled={isLockedPublished}
                        value={(activeCopy.hashtags || []).join(' ')}
                        onChange={(e) =>
                          updateActiveCopyField(
                            'hashtags',
                            e.target.value
                              .split(/\s+/)
                              .map((s) => s.trim())
                              .filter(Boolean)
                          )
                        }
                        className="w-full px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-white/10 text-xs font-mono"
                      />
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1">
                          Bình luận ghim kéo tương tác
                        </label>
                        <textarea
                          rows={2}
                          disabled={isLockedPublished}
                          value={activeCopy.pinnedComment}
                          onChange={(e) => updateActiveCopyField('pinnedComment', e.target.value)}
                          className="w-full px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-white/10 text-xs"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1">
                          Ý tưởng Ảnh bìa / Thumbnail
                        </label>
                        <textarea
                          rows={2}
                          disabled={isLockedPublished}
                          value={activeCopy.thumbnailConcept}
                          onChange={(e) =>
                            updateActiveCopyField('thumbnailConcept', e.target.value)
                          }
                          className="w-full px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-white/10 text-xs"
                        />
                      </div>
                    </div>

                    <div className="flex justify-end pt-2 border-t border-slate-200 dark:border-white/10">
                      <button
                        type="button"
                        disabled={savingItem || isLockedPublished}
                        onClick={handleSaveSelected}
                        className="px-4 py-1.5 rounded-xl bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/40 text-emerald-700 dark:text-emerald-200 text-xs font-bold flex items-center gap-1.5 transition cursor-pointer disabled:opacity-50"
                      >
                        {savingItem ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Save className="w-3.5 h-3.5" />
                        )}
                        <span>Lưu gói Metadata</span>
                      </button>
                    </div>
                  </div>
                )}

                {/* TAB 3: QA Pre-check */}
                {inspectorTab === 'qa' && (
                  <div className="space-y-3.5">
                    {!selectedItem.qaReport ? (
                      <div className="rounded-xl border border-dashed border-slate-300 dark:border-white/15 p-6 text-center space-y-2.5">
                        <ShieldCheck className="w-8 h-8 mx-auto text-blue-500" />
                        <p className="text-xs font-bold text-slate-800 dark:text-slate-200">
                          Chưa có báo cáo kiểm định QA cho video này.
                        </p>
                        <p className="text-[11px] text-slate-500">
                          Hệ thống sẽ kiểm tra kỹ thuật (tệp đầu ra, khung hình, thời lượng, metadata) kết hợp AI đánh giá rủi ro chính sách và sức hút 3 giây đầu.
                        </p>
                        <button
                          type="button"
                          onClick={handleRunQaCheck}
                          disabled={runningQa}
                          className="px-4 py-2 rounded-xl bg-cyan-500/18 hover:bg-cyan-500/28 border border-cyan-500/45 text-cyan-800 dark:text-cyan-100 text-xs font-bold inline-flex items-center gap-1.5 transition cursor-pointer"
                        >
                          {runningQa ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <ShieldCheck className="w-3.5 h-3.5" />
                          )}
                          <span>Chạy kiểm định QA ngay</span>
                        </button>
                      </div>
                    ) : (
                      <>
                        <div className="rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-white/10 p-3.5 flex items-center justify-between gap-3">
                          <div>
                            <div className="text-[11px] font-semibold text-slate-500">
                              Điểm sẵn sàng xuất bản
                            </div>
                            <div className="text-2xl font-extrabold tabular-nums text-slate-950 dark:text-white">
                              {selectedItem.qaReport.readinessScore}/100
                            </div>
                          </div>
                          <div className="text-right">
                            <span
                              className={`text-xs font-bold px-2.5 py-1 rounded border ${
                                selectedItem.qaReport.overallReady
                                  ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border-emerald-500/30'
                                  : 'bg-violet-500/12 text-violet-700 dark:text-violet-300 border-violet-500/30'
                              }`}
                            >
                              {selectedItem.qaReport.overallReady
                                ? 'Đạt chuẩn đưa vào phê duyệt'
                                : 'Cần bổ sung trước khi duyệt'}
                            </span>
                            <div className="text-[10px] text-slate-400 mt-1">
                              Kiểm định lúc{' '}
                              {new Date(selectedItem.qaReport.checkedAt).toLocaleString('vi-VN')}
                            </div>
                          </div>
                        </div>

                        <div className="divide-y divide-slate-200 dark:divide-white/10 rounded-xl border border-slate-200 dark:border-white/10 overflow-hidden">
                          {selectedItem.qaReport.checks.map((chk, idx) => (
                            <div
                              key={`${chk.criterion}-${idx}`}
                              className="p-3 flex items-start justify-between gap-3 bg-white dark:bg-[#0d1224]"
                            >
                              <div className="space-y-0.5">
                                <div className="text-xs font-bold text-slate-900 dark:text-white">
                                  {chk.criterion}
                                </div>
                                <div className="text-[11px] text-slate-500 dark:text-slate-400">
                                  {chk.note}
                                </div>
                              </div>
                              <span
                                className={`text-[10px] font-bold uppercase px-2 py-0.5 rounded border shrink-0 ${
                                  chk.status === 'pass'
                                    ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border-emerald-500/30'
                                    : chk.status === 'fail'
                                    ? 'bg-red-500/12 text-red-700 dark:text-red-300 border-red-500/30'
                                    : 'bg-amber-500/12 text-amber-700 dark:text-amber-300 border-amber-500/30'
                                }`}
                              >
                                {chk.status === 'pass'
                                  ? 'Đạt'
                                  : chk.status === 'fail'
                                  ? 'Chưa đạt'
                                  : 'Lưu ý'}
                              </span>
                            </div>
                          ))}
                        </div>

                        {selectedItem.qaReport.policyWarnings.length > 0 && (
                          <div className="rounded-xl bg-red-500/8 border border-red-500/25 p-3 space-y-1">
                            <div className="text-[11px] font-bold text-red-700 dark:text-red-300">
                              Cảnh báo chính sách cần lưu ý
                            </div>
                            <ul className="list-disc pl-4 text-xs text-red-700/90 dark:text-red-200 space-y-0.5">
                              {selectedItem.qaReport.policyWarnings.map((w, i) => (
                                <li key={i}>{w}</li>
                              ))}
                            </ul>
                          </div>
                        )}

                        {selectedItem.qaReport.improvementTips.length > 0 && (
                          <div className="rounded-xl bg-blue-500/8 border border-blue-500/25 p-3 space-y-1">
                            <div className="text-[11px] font-bold text-blue-700 dark:text-blue-300">
                              Gợi ý tối ưu giữ chân người xem
                            </div>
                            <ul className="list-disc pl-4 text-xs text-slate-700 dark:text-slate-200 space-y-0.5">
                              {selectedItem.qaReport.improvementTips.map((t, i) => (
                                <li key={i}>{t}</li>
                              ))}
                            </ul>
                          </div>
                        )}
                      </>
                    )}
                  </div>
                )}

                {/* TAB 4: Mandatory Approval Gate */}
                {inspectorTab === 'approval' && (
                  <div className="space-y-4">
                    <div className="rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-white/10 p-4 space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-bold text-slate-700 dark:text-slate-200">
                          Trạng thái Cổng phê duyệt bắt buộc
                        </span>
                        <span
                          className={`text-[11px] font-bold px-2.5 py-0.5 rounded border ${statusTone(
                            selectedItem.workflowStatus
                          )}`}
                        >
                          {WORKFLOW_LABELS[selectedItem.workflowStatus]}
                        </span>
                      </div>
                      <p className="text-xs text-slate-500 dark:text-slate-400">
                        Theo nguyên tắc vận hành an toàn của GaConPro, mọi video phải được người dùng xác nhận phê duyệt và ghi nhật ký kiểm toán trước khi đưa sang Trung tâm Đăng tải (CI-09).
                      </p>
                      {selectedItem.approvedAt && (
                        <div className="text-xs font-semibold text-emerald-700 dark:text-emerald-300">
                          Đã phê duyệt lúc:{' '}
                          {new Date(selectedItem.approvedAt).toLocaleString('vi-VN')}
                        </div>
                      )}
                      {selectedItem.rejectionReason && (
                        <div className="text-xs text-red-600 dark:text-red-300">
                          Lý do yêu cầu chỉnh sửa gần nhất: {selectedItem.rejectionReason}
                        </div>
                      )}
                    </div>

                    {!isLockedPublished && (
                      <div className="space-y-3">
                        <div>
                          <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1">
                            Ghi chú phê duyệt / Lý do yêu cầu chỉnh sửa
                          </label>
                          <input
                            type="text"
                            value={rejectReason}
                            onChange={(e) => setRejectReason(e.target.value)}
                            placeholder="Nhập ghi chú nếu muốn yêu cầu chỉnh sửa lại..."
                            className="w-full px-3 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-white/10 text-xs"
                          />
                        </div>

                        <div className="flex flex-wrap items-center gap-2">
                          {selectedItem.approvalStatus !== 'pending_approval' &&
                            selectedItem.workflowStatus !== 'approved' && (
                              <button
                                type="button"
                                disabled={decidingApproval}
                                onClick={() => handleApprovalAction('submit_review')}
                                className="px-3.5 py-2 rounded-xl bg-cyan-500/18 hover:bg-cyan-500/28 border border-cyan-500/45 text-cyan-800 dark:text-cyan-100 text-xs font-bold flex items-center gap-1.5 transition cursor-pointer disabled:opacity-50"
                              >
                                <Send className="w-3.5 h-3.5" />
                                <span>Gửi vào hàng đợi duyệt</span>
                              </button>
                            )}

                          {selectedItem.workflowStatus !== 'approved' && (
                            <button
                              type="button"
                              disabled={decidingApproval}
                              onClick={() => handleApprovalAction('approve')}
                              className="px-3.5 py-2 rounded-xl bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/40 text-emerald-700 dark:text-emerald-200 text-xs font-bold flex items-center gap-1.5 transition cursor-pointer disabled:opacity-50"
                            >
                              <CheckCircle2 className="w-3.5 h-3.5" />
                              <span>Phê duyệt sẵn sàng đăng tải</span>
                            </button>
                          )}

                          {selectedItem.workflowStatus !== 'approved' && (
                            <button
                              type="button"
                              disabled={decidingApproval}
                              onClick={() => handleApprovalAction('reject')}
                              className="px-3.5 py-2 rounded-xl bg-red-600/10 hover:bg-red-600/20 text-red-700 dark:text-red-300 border border-red-500/30 text-xs font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                            >
                              <XCircle className="w-3.5 h-3.5" />
                              <span>Trả lại chỉnh sửa</span>
                            </button>
                          )}

                          {selectedItem.workflowStatus === 'approved' && (
                            <button
                              type="button"
                              disabled={decidingApproval}
                              onClick={() => handleApprovalAction('reopen')}
                              className="px-3.5 py-2 rounded-xl bg-slate-100 dark:bg-white/10 hover:bg-slate-200 dark:hover:bg-white/15 text-slate-800 dark:text-slate-100 text-xs font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                            >
                              <RotateCcw className="w-3.5 h-3.5" />
                              <span>Mở lại chỉnh sửa sản xuất</span>
                            </button>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Modal: Direct Local Folder & Multi-File Path Linker (when running locally on localhost) */}
      {showLocalFolderModal && (
        <div className="fixed inset-0 z-50 bg-black/65 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-3xl rounded-2xl bg-white dark:bg-[#0d1224] border border-cyan-500/40 shadow-2xl overflow-hidden flex flex-col max-h-[86vh]">
            <div className="px-4 py-3 border-b border-slate-200 dark:border-white/10 flex items-center justify-between gap-2">
              <div className="min-w-0">
                <h3 className="text-sm font-extrabold text-slate-950 dark:text-white flex items-center gap-2">
                  <FolderOpen className="w-4 h-4 text-cyan-500 shrink-0" />
                  <span>Chọn video trực tiếp từ thư mục trên máy tính (Không cần tải lên)</span>
                </h3>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  Hệ thống chỉ ghi nhận địa chỉ đường dẫn tệp video trên máy để xem trước và hẹn giờ đăng tải.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowLocalFolderModal(false)}
                className="px-2.5 py-1 rounded-lg text-xs text-slate-500 hover:text-slate-900 dark:hover:text-white cursor-pointer"
              >
                Đóng
              </button>
            </div>

            <div className="p-4 space-y-3 overflow-y-auto flex-1">
              {/* Quick shortcuts + drives */}
              {localFsCaps && (localFsCaps.quickDirs.length > 0 || localFsCaps.drives.length > 0) && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {localFsCaps.quickDirs.map((q) => (
                    <button
                      key={q.dir}
                      type="button"
                      onClick={() => void loadLocalDirectory(q.dir)}
                      className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border transition cursor-pointer ${
                        localBrowseDir === q.dir
                          ? 'bg-cyan-500/20 border-cyan-500/45 text-cyan-800 dark:text-cyan-100'
                          : 'bg-slate-100 dark:bg-white/5 border-slate-200 dark:border-white/10 text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-white/10'
                      }`}
                    >
                      {q.label}
                    </button>
                  ))}
                  {localFsCaps.drives.map((d) => (
                    <button
                      key={d.dir}
                      type="button"
                      onClick={() => void loadLocalDirectory(d.dir)}
                      className={`px-2 py-1 rounded-lg text-[11px] font-mono border transition cursor-pointer ${
                        localBrowseDir === d.dir
                          ? 'bg-cyan-500/20 border-cyan-500/45 text-cyan-800 dark:text-cyan-100'
                          : 'bg-slate-100 dark:bg-white/5 border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-400 hover:bg-slate-200 dark:hover:bg-white/10'
                      }`}
                    >
                      {d.label}
                    </button>
                  ))}
                </div>
              )}

              {/* Path input bar */}
              <div className="flex items-center gap-2">
                {localBrowseData?.parentDir && (
                  <button
                    type="button"
                    disabled={localBrowseLoading}
                    onClick={() => void loadLocalDirectory(localBrowseData.parentDir!)}
                    className="px-2.5 py-1.5 rounded-lg bg-slate-100 dark:bg-white/10 hover:bg-slate-200 dark:hover:bg-white/15 border border-slate-200 dark:border-white/10 text-xs font-semibold text-slate-700 dark:text-slate-200 shrink-0 cursor-pointer"
                  >
                    .. Lên
                  </button>
                )}
                <input
                  type="text"
                  value={localBrowseDir}
                  onChange={(e) => setLocalBrowseDir(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void loadLocalDirectory(localBrowseDir);
                    }
                  }}
                  placeholder="Dán đường dẫn thư mục chứa video, ví dụ: D:\Videos\TrungNien"
                  className="flex-1 px-3 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-white/15 text-xs font-mono text-slate-900 dark:text-white"
                />
                <button
                  type="button"
                  disabled={localBrowseLoading}
                  onClick={() => void loadLocalDirectory(localBrowseDir)}
                  className="px-3 py-1.5 rounded-lg bg-indigo-500/15 hover:bg-indigo-500/25 border border-indigo-400/35 text-indigo-700 dark:text-indigo-200 text-xs font-bold shrink-0 cursor-pointer"
                >
                  {localBrowseLoading ? 'Đang mở...' : 'Mở thư mục'}
                </button>
              </div>

              {localBrowseError && (
                <div className="rounded-lg bg-red-500/10 border border-red-500/30 px-3 py-2 text-xs text-red-700 dark:text-red-300">
                  {localBrowseError}
                </div>
              )}

              {/* Folder & Video list */}
              <div className="rounded-xl border border-slate-200 dark:border-white/10 overflow-hidden">
                <div className="px-3 py-2 bg-slate-50 dark:bg-white/[0.03] border-b border-slate-200 dark:border-white/10 flex items-center justify-between text-[11px]">
                  <span className="font-semibold text-slate-600 dark:text-slate-300">
                    {localBrowseData
                      ? `${localBrowseData.directories.length} thư mục con · ${localBrowseData.files.length} tệp video`
                      : 'Đang tải danh sách...'}
                  </span>
                  {localBrowseData && localBrowseData.files.length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        const allPaths = localBrowseData.files.map((f) => f.fullPath);
                        if (selectedLocalDiskFiles.length === allPaths.length) {
                          setSelectedLocalDiskFiles([]);
                        } else {
                          setSelectedLocalDiskFiles(allPaths);
                        }
                      }}
                      className="text-cyan-700 dark:text-cyan-300 font-bold hover:underline cursor-pointer"
                    >
                      {selectedLocalDiskFiles.length === localBrowseData.files.length
                        ? 'Bỏ chọn tất cả'
                        : `Chọn tất cả (${localBrowseData.files.length})`}
                    </button>
                  )}
                </div>

                <div className="max-h-72 overflow-y-auto divide-y divide-slate-200/70 dark:divide-white/10">
                  {localBrowseData?.directories.map((dir) => (
                    <button
                      key={dir.fullPath}
                      type="button"
                      onClick={() => void loadLocalDirectory(dir.fullPath)}
                      className="w-full px-3 py-2 text-left text-xs flex items-center gap-2 hover:bg-slate-50 dark:hover:bg-white/[0.04] cursor-pointer text-slate-800 dark:text-slate-200"
                    >
                      <FolderOpen className="w-3.5 h-3.5 text-amber-500 shrink-0" />
                      <span className="font-semibold truncate">{dir.name}</span>
                    </button>
                  ))}

                  {localBrowseData?.files.map((file) => {
                    const checked = selectedLocalDiskFiles.includes(file.fullPath);
                    const mb = (file.sizeBytes / (1024 * 1024)).toFixed(1);
                    return (
                      <label
                        key={file.fullPath}
                        className={`px-3 py-2 flex items-center justify-between gap-2 text-xs cursor-pointer transition ${
                          checked
                            ? 'bg-cyan-500/10 text-cyan-950 dark:text-cyan-100'
                            : 'hover:bg-slate-50 dark:hover:bg-white/[0.03] text-slate-800 dark:text-slate-200'
                        }`}
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={(e) => {
                              if (e.target.checked) {
                                setSelectedLocalDiskFiles((prev) => [...prev, file.fullPath]);
                              } else {
                                setSelectedLocalDiskFiles((prev) =>
                                  prev.filter((p) => p !== file.fullPath)
                                );
                              }
                            }}
                            className="rounded border-slate-300 dark:border-slate-600"
                          />
                          <Video className="w-3.5 h-3.5 text-cyan-500 shrink-0" />
                          <span className="truncate font-medium">{file.name}</span>
                        </div>
                        <span className="text-[11px] font-mono text-slate-500 shrink-0">
                          {mb} MB
                        </span>
                      </label>
                    );
                  })}

                  {localBrowseData &&
                    localBrowseData.directories.length === 0 &&
                    localBrowseData.files.length === 0 && (
                      <div className="p-6 text-center text-xs text-slate-500">
                        Thư mục này chưa có tệp video nào (.mp4, .mov, .mkv, .webm).
                      </div>
                    )}
                </div>
              </div>
            </div>

            <div className="px-4 py-3 border-t border-slate-200 dark:border-white/10 flex flex-wrap items-center justify-between gap-2 bg-slate-50/70 dark:bg-white/[0.02]">
              <div className="flex items-center gap-2">
                <span className="text-[11px] font-bold text-slate-600 dark:text-slate-300">
                  Dự án lưu trữ:
                </span>
                <select
                  value={newProjectId}
                  disabled={linkingLocalFiles}
                  onChange={(e) => setNewProjectId(e.target.value)}
                  className="px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-white/15 text-xs text-slate-900 dark:text-white"
                >
                  <option value="">Chưa gán dự án</option>
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </div>
              <button
                type="button"
                disabled={linkingLocalFiles || selectedLocalDiskFiles.length === 0}
                onClick={handleLinkSelectedLocalFiles}
                className="px-4 py-1.5 rounded-xl bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-500/45 text-cyan-900 dark:text-cyan-100 text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 transition"
              >
                {linkingLocalFiles ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Check className="w-3.5 h-3.5" />
                )}
                <span>
                  {linkingLocalFiles
                    ? 'Đang liên kết...'
                    : `Liên kết ${selectedLocalDiskFiles.length} video (Không tải lên)`}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
