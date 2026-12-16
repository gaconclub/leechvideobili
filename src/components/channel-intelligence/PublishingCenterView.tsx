import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CalendarClock,
  Check,
  CheckCircle2,
  Clock,
  ExternalLink,
  Film,
  Link2,
  Loader2,
  Plus,
  RefreshCw,
  Send,
  ShieldCheck,
  Sparkles,
  Trash2,
  XCircle,
} from 'lucide-react';
import type {
  CiContentItem,
  CiPlatformId,
  CiProject,
  CiPublishJob,
  CiPublishScheduleMode,
  CiPublishingStats,
  CiPublishStatus,
  CiPublishVisibility,
  CiScreenId,
  CiSocialAccount,
} from '../../types/channelIntelligence';
import {
  bulkDeleteCiPublishJobsApi,
  cancelCiPublishJobApi,
  confirmCiPublishJobApi,
  createCiPublishJobApi,
  deleteCiPublishJobApi,
  executeCiPublishJobApi,
  fetchCiContentItems,
  fetchCiProjects,
  fetchCiPublishJobs,
  fetchCiSocialAccounts,
  getCiPublishAiAdviceApi,
  rewriteCiPublishJobMetadataApi,
  runCiPublishPreflightApi,
  runCiSchedulerTickApi,
  updateCiPublishJobApi,
} from '../../lib/channelIntelligenceDb';

interface PublishingCenterViewProps {
  isActive?: boolean;
  onNavigateScreen: (screen: CiScreenId) => void;
  onOpenContentLibrary?: (projectId?: string | null, contentId?: string | null) => void;
  onDataChanged?: () => void;
}

const PLATFORM_LABELS: Record<CiPlatformId, string> = {
  youtube: 'YouTube',
  tiktok: 'TikTok',
  facebook: 'Facebook',
};

const PLATFORM_TITLE_LIMITS: Record<CiPlatformId, number> = {
  youtube: 100,
  tiktok: 150,
  facebook: 255,
};

const VISIBILITY_LABELS: Record<CiPublishVisibility, string> = {
  public: 'Công khai',
  unlisted: 'Không công khai',
  private: 'Riêng tư',
};

const CJK_CHAR_REGEX = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/;

function isRawOrFallbackJobMetadata(
  job: CiPublishJob,
  linkedContent?: CiContentItem | null
): boolean {
  const title = (job.publishTitle || '').trim();
  const desc = (job.publishDescription || '').trim();
  const tags = job.publishHashtags || [];
  if (!title || title.length < 6) return true;
  if (/nguồn tham khảo:|thời lượng:\s*\d+\s*giây|agent\s*08/i.test(desc)) return true;
  if (tags.some((t) => /^#(reup|reupload)$/i.test(t.trim()))) return true;
  const targetLang = (linkedContent?.language || 'Tiếng Việt').toLowerCase();
  const expectsLatin = targetLang.includes('việt') || targetLang.includes('viet') || targetLang.includes('english') || targetLang.includes('anh');
  if (expectsLatin && (CJK_CHAR_REGEX.test(title) || CJK_CHAR_REGEX.test(desc))) {
    return true;
  }
  return false;
}

const JOB_STATUS_META: Record<
  CiPublishStatus,
  { label: string; textClass: string; dotClass: string }
> = {
  draft: { label: 'Bản nháp', textClass: 'text-slate-600 dark:text-slate-400', dotClass: 'bg-slate-400' },
  awaiting_confirmation: {
    label: 'Chờ xác nhận',
    textClass: 'text-amber-600 dark:text-amber-400',
    dotClass: 'bg-amber-500',
  },
  scheduled: {
    label: 'Đã xác nhận / Lên lịch',
    textClass: 'text-indigo-600 dark:text-indigo-400',
    dotClass: 'bg-indigo-500',
  },
  publishing: { label: 'Đang đăng tải', textClass: 'text-sky-600 dark:text-sky-400', dotClass: 'bg-sky-500' },
  published: {
    label: 'Đã xuất bản',
    textClass: 'text-emerald-600 dark:text-emerald-400',
    dotClass: 'bg-emerald-500',
  },
  failed: { label: 'Thất bại', textClass: 'text-rose-600 dark:text-rose-400', dotClass: 'bg-rose-500' },
  cancelled: { label: 'Đã hủy', textClass: 'text-slate-500 dark:text-slate-400', dotClass: 'bg-slate-400' },
};

function isoToDatetimeLocal(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatScheduleCountdown(iso: string | null): string {
  if (!iso) return '';
  const targetMs = Date.parse(iso);
  if (!Number.isFinite(targetMs)) return '';
  const diffMs = targetMs - Date.now();
  if (diffMs <= 0) return 'Đến giờ — đang chờ quét tự động';
  const totalMin = Math.round(diffMs / 60_000);
  if (totalMin < 60) return `Còn ${Math.max(1, totalMin)} phút`;
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  if (hours < 24) return mins > 0 ? `Còn ${hours}g ${mins}p` : `Còn ${hours} giờ`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `Còn ${days} ngày ${remHours}g` : `Còn ${days} ngày`;
}

function getQueuePriority(status: CiPublishStatus): number {
  switch (status) {
    case 'publishing':
      return 0;
    case 'scheduled':
      return 1;
    case 'awaiting_confirmation':
    case 'draft':
      return 2;
    case 'failed':
      return 3;
    case 'published':
      return 4;
    default:
      return 5;
  }
}

function formatEtaVietnamese(etaSeconds?: number | null): string {
  if (!etaSeconds || !Number.isFinite(etaSeconds) || etaSeconds <= 0) return '';
  if (etaSeconds < 60) return `Còn ~${Math.round(etaSeconds)} giây`;
  const mins = Math.floor(etaSeconds / 60);
  const secs = Math.round(etaSeconds % 60);
  if (mins < 60) return secs > 0 ? `Còn ~${mins}p ${secs}s` : `Còn ~${mins} phút`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `Còn ~${hrs}g ${remMins}p` : `Còn ~${hrs} giờ`;
}

function getJobProgressDisplay(
  job: CiPublishJob,
  isExecutingLocally: boolean,
  countdown: string
): { percent: number; label: string; barClass: string; active: boolean } {
  if (job.status === 'publishing' || isExecutingLocally) {
    const up = job.uploadProgress;
    const pct = up ? Math.max(4, Math.min(100, Math.round(up.percent))) : 8;
    const eta = formatEtaVietnamese(up?.etaSeconds);
    const baseStage = up?.stage || 'Đang tải video lên API nền tảng...';
    const stage = eta && pct < 100 ? `${baseStage} · ${eta}` : baseStage;
    return {
      percent: pct,
      label: stage,
      barClass: 'bg-gradient-to-r from-violet-600 via-indigo-500 to-blue-500 animate-pulse',
      active: true,
    };
  }
  if (job.status === 'published') {
    return {
      percent: 100,
      label: job.scheduledOnPlatform ? 'Đã đẩy lên lịch nền tảng' : 'Xuất bản hoàn tất',
      barClass: 'bg-gradient-to-r from-emerald-500 to-teal-500',
      active: false,
    };
  }
  if (job.status === 'scheduled') {
    return {
      percent: 60,
      label: countdown ? `Sẵn sàng · ${countdown}` : 'Đã xác nhận · Chờ đăng tải',
      barClass: 'bg-gradient-to-r from-violet-500 to-indigo-500',
      active: false,
    };
  }
  if (job.status === 'failed') {
    const stoppedPct = job.uploadProgress?.percent
      ? Math.max(12, Math.min(98, Math.round(job.uploadProgress.percent)))
      : 28;
    return {
      percent: stoppedPct,
      label: job.uploadProgress?.percent
        ? `Thất bại tại ${job.uploadProgress.percent}%`
        : 'Thất bại — bấm thử lại hoặc xóa',
      barClass: 'bg-rose-500',
      active: false,
    };
  }
  if (job.status === 'cancelled') {
    return {
      percent: 0,
      label: 'Đã hủy',
      barClass: 'bg-slate-400/50',
      active: false,
    };
  }
  return {
    percent: 25,
    label: 'Chờ xác nhận trước khi đăng',
    barClass: 'bg-indigo-400/70 dark:bg-indigo-400/50',
    active: false,
  };
}

export const PublishingCenterView: React.FC<PublishingCenterViewProps> = ({
  isActive = true,
  onNavigateScreen,
  onOpenContentLibrary,
  onDataChanged,
}) => {
  const [jobs, setJobs] = useState<CiPublishJob[]>([]);
  const [stats, setStats] = useState<CiPublishingStats>({
    total: 0,
    awaitingConfirmation: 0,
    scheduled: 0,
    publishing: 0,
    published: 0,
    failed: 0,
  });
  const [approvedContents, setApprovedContents] = useState<CiContentItem[]>([]);
  const [allContentsMap, setAllContentsMap] = useState<Record<string, CiContentItem>>({});
  const [socialAccounts, setSocialAccounts] = useState<CiSocialAccount[]>([]);
  const [projects, setProjects] = useState<CiProject[]>([]);

  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState('');
  const [noticeMsg, setNoticeMsg] = useState('');

  // Filters
  const [projectFilter, setProjectFilter] = useState('all');
  const [platformFilter, setPlatformFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');

  // Create drawer
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [createContentId, setCreateContentId] = useState('');
  const [createAccountId, setCreateAccountId] = useState('');
  const [createVisibility, setCreateVisibility] = useState<CiPublishVisibility>('public');
  const [createTitle, setCreateTitle] = useState('');
  const [createDesc, setCreateDesc] = useState('');
  const [createHashtags, setCreateHashtags] = useState('');
  const [createPinned, setCreatePinned] = useState('');
  const [createScheduleLocal, setCreateScheduleLocal] = useState('');
  const [createScheduleMode, setCreateScheduleMode] =
    useState<CiPublishScheduleMode>('server_queue');
  const [createConfirmNow, setCreateConfirmNow] = useState(true);
  const [creating, setCreating] = useState(false);

  // Detail editor state
  const [editTitle, setEditTitle] = useState('');
  const [editDesc, setEditDesc] = useState('');
  const [editHashtags, setEditHashtags] = useState('');
  const [editPinned, setEditPinned] = useState('');
  const [editVisibility, setEditVisibility] = useState<CiPublishVisibility>('public');
  const [editScheduleLocal, setEditScheduleLocal] = useState('');
  const [editScheduleMode, setEditScheduleMode] =
    useState<CiPublishScheduleMode>('server_queue');

  // Mandatory confirmation gate state
  const [confirmChecked, setConfirmChecked] = useState(false);
  const [confirmNote, setConfirmNote] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [selectedQueueIds, setSelectedQueueIds] = useState<Set<string>>(() => new Set());
  const [confirmBulkDeleteMode, setConfirmBulkDeleteMode] = useState<
    null | 'selected' | 'finished' | 'all'
  >(null);
  const [executingJobId, setExecutingJobId] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [aiRewriteDirection, setAiRewriteDirection] = useState('');

  const loadAll = useCallback(async (opts?: { silent?: boolean }) => {
    if (!opts?.silent) setLoading(true);
    setErrorMsg('');
    try {
      const [jobsRes, contentRes, accountsData, projRes] = await Promise.all([
        fetchCiPublishJobs({
          projectId: projectFilter,
          platform: platformFilter,
          status: statusFilter,
        }),
        fetchCiContentItems(),
        fetchCiSocialAccounts(),
        fetchCiProjects({ page: 1 }),
      ]);
      const sorted = [...jobsRes.items].sort((a, b) => {
        const pa = getQueuePriority(a.status);
        const pb = getQueuePriority(b.status);
        if (pa !== pb) return pa - pb;
        if (a.status === 'scheduled' && b.status === 'scheduled') {
          const ta = a.scheduledAt ? Date.parse(a.scheduledAt) : Infinity;
          const tb = b.scheduledAt ? Date.parse(b.scheduledAt) : Infinity;
          if (ta !== tb) return ta - tb;
        }
        return b.updatedAt.localeCompare(a.updatedAt);
      });
      setJobs(sorted);
      setStats(jobsRes.stats);
      const map: Record<string, CiContentItem> = {};
      for (const c of contentRes.items) map[c.id] = c;
      setAllContentsMap(map);
      setApprovedContents(contentRes.items.filter((c) => c.approvalStatus === 'approved'));
      setSocialAccounts(accountsData);
      setProjects(projRes.data || []);
      setSelectedJobId((cur) => {
        if (cur && sorted.some((j) => j.id === cur)) return cur;
        return sorted[0]?.id || null;
      });
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể tải dữ liệu Trung tâm đăng tải.');
    } finally {
      if (!opts?.silent) setLoading(false);
    }
  }, [projectFilter, platformFilter, statusFilter]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    if (isActive) {
      void loadAll({ silent: true });
    }
  }, [isActive, loadAll]);

  useEffect(() => {
    const onJobsChanged = () => {
      void loadAll({ silent: true });
    };
    window.addEventListener('ci:publish-jobs-changed', onJobsChanged);
    window.addEventListener('ci:social-accounts-changed', onJobsChanged);
    return () => {
      window.removeEventListener('ci:publish-jobs-changed', onJobsChanged);
      window.removeEventListener('ci:social-accounts-changed', onJobsChanged);
    };
  }, [loadAll]);

  const hasPublishingJobs = useMemo(
    () => Boolean(executingJobId) || jobs.some((j) => j.status === 'publishing'),
    [executingJobId, jobs]
  );

  const hasScheduledJobs = useMemo(
    () => jobs.some((j) => j.status === 'scheduled'),
    [jobs]
  );

  useEffect(() => {
    if (!hasPublishingJobs && !hasScheduledJobs) return;
    const intervalMs = hasPublishingJobs ? 1_500 : 15_000;
    const timer = setInterval(() => {
      void loadAll({ silent: true });
    }, intervalMs);
    return () => clearInterval(timer);
  }, [hasPublishingJobs, hasScheduledJobs, loadAll]);

  // Keep selectedQueueIds synced with currently visible jobs
  useEffect(() => {
    setSelectedQueueIds((prev) => {
      if (prev.size === 0) return prev;
      const validIds = new Set(jobs.map((j) => j.id));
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
  }, [jobs]);

  const queueProgressSummary = useMemo(() => {
    const total = jobs.length;
    if (total === 0) {
      return { total: 0, published: 0, publishing: 0, failed: 0, finishedCount: 0, overallPercent: 0 };
    }
    let published = 0;
    let publishing = 0;
    let failed = 0;
    let finishedCount = 0;
    let progressSum = 0;

    for (const job of jobs) {
      const isLocalExec = executingJobId === job.id;
      if (job.status === 'published') {
        published += 1;
        finishedCount += 1;
        progressSum += 100;
      } else if (job.status === 'publishing' || isLocalExec) {
        publishing += 1;
        progressSum += Math.max(5, Math.min(99, job.uploadProgress?.percent ?? 10));
      } else if (job.status === 'scheduled') {
        progressSum += 55;
      } else if (job.status === 'awaiting_confirmation' || job.status === 'draft') {
        progressSum += 20;
      } else if (job.status === 'failed') {
        failed += 1;
        finishedCount += 1;
      } else if (job.status === 'cancelled') {
        finishedCount += 1;
      }
    }

    return {
      total,
      published,
      publishing,
      failed,
      finishedCount,
      overallPercent: Math.round(progressSum / total),
    };
  }, [jobs, executingJobId]);

  const deletableJobsCount = useMemo(
    () => jobs.filter((j) => j.status !== 'publishing' && executingJobId !== j.id).length,
    [jobs, executingJobId]
  );

  const allDeletableSelected = useMemo(() => {
    if (deletableJobsCount === 0) return false;
    const deletable = jobs.filter((j) => j.status !== 'publishing' && executingJobId !== j.id);
    return deletable.every((j) => selectedQueueIds.has(j.id));
  }, [jobs, deletableJobsCount, executingJobId, selectedQueueIds]);

  const toggleQueueSelect = useCallback((jobId: string) => {
    setSelectedQueueIds((prev) => {
      const next = new Set(prev);
      if (next.has(jobId)) {
        next.delete(jobId);
      } else {
        next.add(jobId);
      }
      return next;
    });
    setConfirmBulkDeleteMode(null);
  }, []);

  const toggleSelectAllQueue = useCallback(() => {
    const deletable = jobs.filter((j) => j.status !== 'publishing' && executingJobId !== j.id);
    if (deletable.length === 0) return;
    if (allDeletableSelected) {
      setSelectedQueueIds(new Set());
    } else {
      setSelectedQueueIds(new Set(deletable.map((j) => j.id)));
    }
    setConfirmBulkDeleteMode(null);
  }, [jobs, executingJobId, allDeletableSelected]);

  const selectedJob = useMemo(
    () => jobs.find((j) => j.id === selectedJobId) || null,
    [jobs, selectedJobId]
  );

  const linkedContent = useMemo(
    () => (selectedJob ? allContentsMap[selectedJob.contentItemId] || null : null),
    [selectedJob, allContentsMap]
  );

  const projectNameMap = useMemo(() => {
    const map = new Map<string, string>();
    projects.forEach((p) => map.set(p.id, p.name));
    return map;
  }, [projects]);

  // Sync detail editor when selected job changes
  useEffect(() => {
    if (!selectedJob) return;
    setEditTitle(selectedJob.publishTitle);
    setEditDesc(selectedJob.publishDescription);
    setEditHashtags(selectedJob.publishHashtags.join(' '));
    setEditPinned(selectedJob.pinnedComment);
    setEditVisibility(selectedJob.visibility);
    setEditScheduleLocal(isoToDatetimeLocal(selectedJob.scheduledAt));
    setEditScheduleMode(
      selectedJob.scheduleMode === 'platform_native' ? 'platform_native' : 'server_queue'
    );
    setConfirmChecked(false);
    setConfirmNote('');
    setConfirmDeleteId(null);
  }, [selectedJob]);

  // Reset stale createAccountId if account was disconnected/reconnected in CI-08
  useEffect(() => {
    if (createAccountId && !socialAccounts.some((a) => a.id === createAccountId)) {
      const activeFirst = socialAccounts.find(
        (a) => a.status !== 'revoked' && a.status !== 'expired'
      );
      setCreateAccountId(activeFirst?.id || '');
    }
  }, [createAccountId, socialAccounts]);

  // Auto-fill create form when user picks content + social account
  useEffect(() => {
    const content = approvedContents.find((c) => c.id === createContentId);
    const account = socialAccounts.find((a) => a.id === createAccountId);
    if (!content) return;
    const variant = account ? content.platformCopy?.[account.platform] : undefined;
    setCreateTitle(variant?.title || content.title || '');
    setCreateDesc(variant?.description || content.notes || content.scriptOutline || '');
    const tags = variant?.hashtags?.length ? variant.hashtags : content.tags || [];
    setCreateHashtags(tags.join(' '));
    setCreatePinned(variant?.pinnedComment || content.ctaText || '');
  }, [createContentId, createAccountId, approvedContents, socialAccounts]);

  const replaceJob = (updated: CiPublishJob) => {
    setJobs((prev) => prev.map((j) => (j.id === updated.id ? updated : j)));
    void loadAll();
    onDataChanged?.();
  };

  const handleCreateJob = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!createContentId || !createAccountId) {
      setErrorMsg('Vui lòng chọn cả video đã duyệt (CI-07) và tài khoản đích (CI-08).');
      return;
    }
    setCreating(true);
    setErrorMsg('');
    setNoticeMsg('');
    try {
      const hashtags = createHashtags
        .split(/[\s,]+/)
        .map((t) => t.trim())
        .filter(Boolean);
      const scheduledIso = createScheduleLocal
        ? new Date(createScheduleLocal).toISOString()
        : null;
      const created = await createCiPublishJobApi({
        contentItemId: createContentId,
        socialAccountId: createAccountId,
        visibility: createVisibility,
        publishTitle: createTitle.trim(),
        publishDescription: createDesc.trim(),
        publishHashtags: hashtags,
        pinnedComment: createPinned.trim(),
        scheduledAt: scheduledIso,
        scheduleMode: scheduledIso ? createScheduleMode : 'server_queue',
        confirmNow: Boolean(scheduledIso && createConfirmNow),
      });
      setShowCreateForm(false);
      setCreateContentId('');
      setCreateAccountId('');
      setCreateScheduleLocal('');
      setCreateScheduleMode('server_queue');
      setSelectedJobId(created.id);
      if (created.status === 'publishing') {
        setNoticeMsg(
          `Đã bắt đầu tải video tốc độ cao lên lịch chính thức của ${PLATFORM_LABELS[created.platform]} trong nền — theo dõi trực tiếp tại thanh tiến trình bên dưới.`
        );
      } else if (created.status === 'published' && created.scheduledOnPlatform) {
        setNoticeMsg(
          `Đã đẩy video lên lịch chính thức của ${PLATFORM_LABELS[created.platform]} — tắt máy/app vẫn tự công khai đúng giờ.`
        );
      } else if (created.status === 'scheduled') {
        setNoticeMsg(
          'Đã xác nhận và đưa video vào Hàng đợi đăng tải tự động! Máy chủ nền sẽ đăng đúng giờ đã hẹn.'
        );
      } else {
        setNoticeMsg('Đã tạo lệnh đăng tải mới (đang chờ bạn kiểm tra & xác nhận thủ công).');
      }
      await loadAll();
      onDataChanged?.();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể tạo lệnh đăng tải.');
    } finally {
      setCreating(false);
    }
  };

  const handleSaveJobEdits = async () => {
    if (!selectedJob) return;
    setBusyAction('save');
    setErrorMsg('');
    setNoticeMsg('');
    try {
      const hashtags = editHashtags
        .split(/[\s,]+/)
        .map((t) => t.trim())
        .filter(Boolean);
      const scheduledIso = editScheduleLocal
        ? new Date(editScheduleLocal).toISOString()
        : null;
      const updated = await updateCiPublishJobApi(selectedJob.id, {
        visibility: editVisibility,
        publishTitle: editTitle.trim(),
        publishDescription: editDesc.trim(),
        publishHashtags: hashtags,
        pinnedComment: editPinned.trim(),
        scheduledAt: scheduledIso,
        scheduleMode: scheduledIso ? editScheduleMode : 'server_queue',
      });
      replaceJob(updated);
      setNoticeMsg('Đã lưu chỉnh sửa & lịch hẹn. Vui lòng bấm Xác nhận ở Cổng xác nhận bên dưới để đưa vào hàng đợi tự động đăng.');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể cập nhật lệnh đăng tải.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleRunPreflight = async () => {
    if (!selectedJob) return;
    setBusyAction('preflight');
    setErrorMsg('');
    try {
      const updated = await runCiPublishPreflightApi(selectedJob.id);
      replaceJob(updated);
      setNoticeMsg(
        updated.preflightPassed
          ? 'Kiểm tra tiền xuất bản đạt 100% điều kiện.'
          : 'Kiểm tra tiền xuất bản hoàn tất — có hạng mục cần xử lý.'
      );
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể chạy kiểm tra tiền xuất bản.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleAiRewriteJobMetadata = async () => {
    if (!selectedJob) return;
    setBusyAction('ai_rewrite');
    setErrorMsg('');
    setNoticeMsg('');
    try {
      const updated = await rewriteCiPublishJobMetadataApi(selectedJob.id, {
        targetLanguage: linkedContent?.language || 'Tiếng Việt',
        customDirection: aiRewriteDirection.trim() || undefined,
      });
      setEditTitle(updated.publishTitle);
      setEditDesc(updated.publishDescription);
      setEditHashtags(updated.publishHashtags.join(' '));
      setEditPinned(updated.pinnedComment);
      replaceJob(updated);
      setNoticeMsg(
        'AI Muse đã xem nội dung video và viết lại tiêu đề, mô tả, hashtag & bình luận ghim chuẩn chỉnh.'
      );
    } catch (err: any) {
      setErrorMsg(
        err?.message ||
          'AI Muse chưa thể phân tích video lúc này. Hãy đảm bảo Muse2API đang bật trong Cài đặt.'
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleSyncFromContentLibrary = () => {
    if (!selectedJob || !linkedContent) return;
    const variant = linkedContent.platformCopy?.[selectedJob.platform];
    setEditTitle(variant?.title || linkedContent.title || editTitle);
    setEditDesc(
      variant?.description || linkedContent.notes || linkedContent.scriptOutline || editDesc
    );
    const tags = variant?.hashtags?.length ? variant.hashtags : linkedContent.tags || [];
    if (tags.length > 0) setEditHashtags(tags.join(' '));
    setEditPinned(variant?.pinnedComment || linkedContent.ctaText || editPinned);
    setNoticeMsg('Đã đồng bộ tiêu đề, mô tả & hashtag mới nhất từ CI-07 vào trình chỉnh sửa — bấm "Lưu thay đổi" để áp dụng.');
  };

  const handleAiAdvice = async () => {
    if (!selectedJob) return;
    setBusyAction('ai_advice');
    setErrorMsg('');
    try {
      const updated = await getCiPublishAiAdviceApi(selectedJob.id);
      replaceJob(updated);
      setNoticeMsg('Publishing Manager AI đã đề xuất khung giờ đăng và lưu ý tối ưu.');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể lấy tư vấn khung giờ AI.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleApplyAiWindow = () => {
    if (!selectedJob?.aiAdvice?.recommendedWindowIso) return;
    setEditScheduleLocal(isoToDatetimeLocal(selectedJob.aiAdvice.recommendedWindowIso));
    setNoticeMsg('Đã điền khung giờ AI gợi ý vào ô hẹn lịch — bấm "Lưu thay đổi" để áp dụng.');
  };

  const handleRunSchedulerNow = async () => {
    setBusyAction('scheduler_tick');
    setErrorMsg('');
    setNoticeMsg('');
    try {
      const res = await runCiSchedulerTickApi();
      await loadAll();
      onDataChanged?.();
      const pt = res?.publishTick;
      if (pt && pt.executedCount > 0) {
        setNoticeMsg(
          `Đã quét lịch đến hạn: thực thi ${pt.executedCount} lệnh (${pt.publishedCount} thành công, ${pt.failedCount} lỗi).`
        );
      } else {
        setNoticeMsg('Đã kiểm tra hàng đợi: chưa có lệnh nào đến giờ hẹn cần đăng ngay.');
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể chạy kiểm tra lịch tự động.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleConfirmPublish = async () => {
    if (!selectedJob || !confirmChecked) return;
    setBusyAction('confirm');
    setErrorMsg('');
    setNoticeMsg('');
    try {
      const updated = await confirmCiPublishJobApi(
        selectedJob.id,
        confirmNote.trim() || 'Đã xem trước video và xác nhận thông tin đăng tải.'
      );
      setConfirmChecked(false);
      if (
        updated.scheduledAt &&
        updated.scheduleMode === 'platform_native' &&
        (updated.platform === 'youtube' || updated.platform === 'facebook')
      ) {
        const executed = await executeCiPublishJobApi(updated.id);
        replaceJob(executed);
        if (executed.status === 'publishing') {
          setNoticeMsg(
            `Đã bắt đầu đẩy video tốc độ cao lên lịch ${PLATFORM_LABELS[executed.platform]} trong nền — thanh tiến trình sẽ tự động cập nhật đến khi hoàn tất.`
          );
        } else if (executed.status === 'published') {
          setNoticeMsg(
            `Đã đẩy video lên lịch chính thức của ${PLATFORM_LABELS[executed.platform]}! Kể cả khi tắt app/máy tính, nền tảng vẫn tự công khai đúng giờ.`
          );
        } else {
          setErrorMsg(
            `Đã xác nhận nhưng chưa đẩy được lên lịch ${PLATFORM_LABELS[executed.platform]}: ${executed.lastError || 'Vui lòng kiểm tra kết nối.'}`
          );
        }
      } else {
        replaceJob(updated);
        setNoticeMsg(
          updated.scheduledAt
            ? `Đã xác nhận & đưa vào Hàng đợi tự động đăng lúc ${new Date(updated.scheduledAt).toLocaleString('vi-VN')} (đóng tab trình duyệt vẫn tự đăng khi máy chủ đang chạy).`
            : 'Đã xác nhận xuất bản & ghi nhật ký kiểm toán. Bạn có thể bấm Đăng tải ngay.'
        );
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể xác nhận lệnh đăng tải.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleExecutePublish = async () => {
    if (!selectedJob) return;
    setBusyAction('execute');
    setExecutingJobId(selectedJob.id);
    setErrorMsg('');
    setNoticeMsg('');
    try {
      const updated = await executeCiPublishJobApi(selectedJob.id);
      replaceJob(updated);
      if (updated.status === 'publishing') {
        setNoticeMsg(
          `Đã khởi chạy tải video tốc độ cao lên ${PLATFORM_LABELS[updated.platform]} trong nền (luồng 32–64 MB thích ứng, tự nối tiếp nếu đứt mạng). Bạn có thể chuyển tab hoặc theo dõi tiến độ trực tiếp ngay tại đây.`
        );
      } else if (updated.status === 'published') {
        setNoticeMsg(`Xuất bản thành công lên ${PLATFORM_LABELS[updated.platform]}!`);
      } else if (updated.status === 'failed') {
        setErrorMsg(`Đăng tải thất bại: ${updated.lastError || 'Vui lòng xem nhật ký chi tiết.'}`);
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể thực thi đăng tải.');
    } finally {
      setExecutingJobId(null);
      setBusyAction(null);
    }
  };

  const handleCancelJob = async () => {
    if (!selectedJob) return;
    setBusyAction('cancel');
    setErrorMsg('');
    try {
      const updated = await cancelCiPublishJobApi(selectedJob.id);
      replaceJob(updated);
      setNoticeMsg('Đã hủy lệnh đăng tải.');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể hủy lệnh đăng.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeleteJob = async (jobId: string) => {
    setBusyAction('delete');
    setErrorMsg('');
    setNoticeMsg('');
    try {
      await deleteCiPublishJobApi(jobId);
      setConfirmDeleteId(null);
      setSelectedQueueIds((prev) => {
        if (!prev.has(jobId)) return prev;
        const next = new Set(prev);
        next.delete(jobId);
        return next;
      });
      setNoticeMsg('Đã xóa lệnh khỏi hàng đợi đăng tải.');
      await loadAll();
      onDataChanged?.();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể xóa lệnh đăng.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleBulkDeleteQueue = async (mode: 'selected' | 'finished' | 'all') => {
    setBusyAction('bulk_delete');
    setErrorMsg('');
    setNoticeMsg('');
    try {
      const payload =
        mode === 'selected'
          ? { scope: 'selected' as const, ids: Array.from(selectedQueueIds) }
          : { scope: mode };
      const res = await bulkDeleteCiPublishJobsApi(payload);
      setConfirmBulkDeleteMode(null);
      if (res.deletedIds.length > 0) {
        setSelectedQueueIds((prev) => {
          const next = new Set(prev);
          for (const id of res.deletedIds) next.delete(id);
          return next;
        });
      }
      const skippedNote =
        res.skippedPublishingCount > 0
          ? ` (giữ lại ${res.skippedPublishingCount} lệnh đang tải lên)`
          : '';
      if (res.deletedCount > 0) {
        setNoticeMsg(`Đã xóa ${res.deletedCount} lệnh khỏi hàng đợi đăng tải${skippedNote}.`);
      } else {
        setNoticeMsg(`Không có lệnh nào phù hợp để xóa${skippedNote}.`);
      }
      await loadAll();
      onDataChanged?.();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể xóa hàng đợi đăng tải.');
    } finally {
      setBusyAction(null);
    }
  };

  const isLocked =
    selectedJob?.status === 'published' || selectedJob?.status === 'publishing';

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 p-5 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-base sm:text-lg font-extrabold text-slate-900 dark:text-white tracking-tight">
            Trung tâm đăng tải đa nền tảng có kiểm soát
          </h2>
          <p className="mt-1 text-xs sm:text-sm text-slate-500 dark:text-slate-400">
            Xem trước bài đăng, kiểm tra Preflight, nhận tư vấn khung giờ AI và bắt buộc xác nhận
            thủ công trước khi gửi video lên YouTube, TikTok hoặc Facebook.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void handleRunSchedulerNow()}
            disabled={busyAction === 'scheduler_tick'}
            className="inline-flex items-center gap-1.5 rounded-xl border border-indigo-400/35 bg-indigo-500/10 hover:bg-indigo-500/20 px-3 py-2 text-xs font-semibold text-indigo-700 dark:text-indigo-200 cursor-pointer whitespace-nowrap disabled:opacity-50"
          >
            <CalendarClock
              className={`h-3.5 w-3.5 ${busyAction === 'scheduler_tick' ? 'animate-spin' : ''}`}
            />
            {busyAction === 'scheduler_tick' ? 'Đang quét...' : 'Quét lịch đến hạn'}
          </button>
          <button
            type="button"
            onClick={() => void loadAll()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 dark:border-slate-400/20 bg-white/80 dark:bg-white/5 px-3 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-white/10 cursor-pointer whitespace-nowrap"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            Làm mới
          </button>
          <button
            type="button"
            onClick={() => setShowCreateForm((v) => !v)}
            className="inline-flex items-center gap-1.5 rounded-xl bg-cyan-500/18 hover:bg-cyan-500/28 border border-cyan-500/45 px-3.5 py-2 text-xs font-bold text-cyan-800 dark:text-cyan-100 transition cursor-pointer whitespace-nowrap"
          >
            <Plus className="h-3.5 w-3.5" />
            Tạo lệnh đăng mới
          </button>
        </div>
      </div>

      {/* Auto-scheduler explanation banner */}
      <div className="rounded-xl border border-indigo-400/25 bg-indigo-500/[0.06] dark:bg-indigo-500/[0.09] px-4 py-2.5 text-xs text-slate-700 dark:text-slate-200 flex flex-wrap items-center justify-between gap-2">
        <div className="leading-relaxed">
          <span className="font-bold text-indigo-700 dark:text-indigo-300">
            Bộ lập lịch tự động đang bật (quét 20 giây/lần):
          </span>{' '}
          Đóng tab hoặc trình duyệt vẫn tự đăng đúng giờ khi máy chủ đang chạy. Nếu cần{' '}
          <strong>tắt hẳn app &amp; tắt máy tính</strong> vẫn tự đăng, hãy chọn chế độ{' '}
          <strong>Đẩy sẵn lên lịch YouTube/Facebook</strong> (≥ 15 phút trước giờ đăng).
        </div>
      </div>

      {/* KPI Strip */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
        <div className="glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 p-3.5">
          <p className="text-xs font-medium text-slate-500 dark:text-slate-400">Chờ xác nhận</p>
          <p className="mt-1 text-2xl font-extrabold font-mono tabular-nums text-amber-600 dark:text-amber-400">
            {stats.awaitingConfirmation}
          </p>
        </div>
        <div className="glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 p-3.5">
          <p className="text-xs font-medium text-slate-500 dark:text-slate-400">Đã lên lịch</p>
          <p className="mt-1 text-2xl font-extrabold font-mono tabular-nums text-indigo-600 dark:text-indigo-400">
            {stats.scheduled}
          </p>
        </div>
        <div className="glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 p-3.5">
          <p className="text-xs font-medium text-slate-500 dark:text-slate-400">Đang đăng</p>
          <p className="mt-1 text-2xl font-extrabold font-mono tabular-nums text-sky-600 dark:text-sky-400">
            {stats.publishing}
          </p>
        </div>
        <div className="glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 p-3.5">
          <p className="text-xs font-medium text-slate-500 dark:text-slate-400">Đã xuất bản</p>
          <p className="mt-1 text-2xl font-extrabold font-mono tabular-nums text-emerald-600 dark:text-emerald-400">
            {stats.published}
          </p>
        </div>
        <div className="glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 p-3.5">
          <p className="text-xs font-medium text-slate-500 dark:text-slate-400">Thất bại</p>
          <p
            className={`mt-1 text-2xl font-extrabold font-mono tabular-nums ${
              stats.failed > 0
                ? 'text-rose-600 dark:text-rose-400'
                : 'text-slate-900 dark:text-white'
            }`}
          >
            {stats.failed}
          </p>
        </div>
      </div>

      {/* Alerts */}
      {errorMsg && (
        <div className="flex items-start gap-2.5 rounded-xl border border-rose-200 dark:border-rose-500/30 bg-rose-50 dark:bg-rose-500/10 px-4 py-3 text-xs text-rose-700 dark:text-rose-300">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400" />
          <p className="leading-relaxed">{errorMsg}</p>
        </div>
      )}
      {noticeMsg && (
        <div className="flex items-start gap-2.5 rounded-xl border border-emerald-200 dark:border-emerald-500/30 bg-emerald-50 dark:bg-emerald-500/10 px-4 py-3 text-xs text-emerald-700 dark:text-emerald-300">
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
          <p className="leading-relaxed">{noticeMsg}</p>
        </div>
      )}

      {/* Create New Publish Job Form */}
      {showCreateForm && (
        <form
          onSubmit={(e) => void handleCreateJob(e)}
          className="glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 p-5 space-y-4"
        >
          <div className="flex items-center justify-between border-b border-slate-200/70 dark:border-slate-400/15 pb-3">
            <div>
              <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                Khởi tạo lệnh đăng tải mới (Chỉ nhận video đã duyệt từ Thư viện video)
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Lệnh tạo mới sẽ ở trạng thái Chờ xác nhận cho tới khi bạn duyệt lần cuối.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setShowCreateForm(false)}
              className="text-xs font-medium text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-white cursor-pointer"
            >
              Đóng
            </button>
          </div>

          {approvedContents.length === 0 || socialAccounts.length === 0 ? (
            <div className="rounded-xl border border-amber-200 dark:border-amber-500/30 bg-amber-50/80 dark:bg-amber-500/10 p-4 text-xs text-amber-800 dark:text-amber-200 space-y-2.5">
              <p className="font-semibold">Chưa đủ điều kiện khởi tạo lệnh đăng tải:</p>
              <div className="flex flex-wrap gap-2">
                {approvedContents.length === 0 && (
                  <button
                    type="button"
                    onClick={() => onNavigateScreen('CI-07')}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-white dark:bg-slate-900/80 px-3 py-1.5 font-semibold text-slate-800 dark:text-slate-100 border border-amber-300 dark:border-amber-500/40 hover:bg-amber-100/60 dark:hover:bg-white/10 cursor-pointer"
                  >
                    <Film className="h-3.5 w-3.5" />
                    Mở Thư viện video để phê duyệt ít nhất 1 video
                  </button>
                )}
                {socialAccounts.length === 0 && (
                  <button
                    type="button"
                    onClick={() => onNavigateScreen('CI-08')}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-white dark:bg-slate-900/80 px-3 py-1.5 font-semibold text-slate-800 dark:text-slate-100 border border-amber-300 dark:border-amber-500/40 hover:bg-amber-100/60 dark:hover:bg-white/10 cursor-pointer"
                  >
                    <Link2 className="h-3.5 w-3.5" />
                    Mở Tài khoản MXH để kết nối ít nhất 1 kênh
                  </button>
                )}
              </div>
            </div>
          ) : (
            <>
              <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                    1. Video đã phê duyệt *
                  </label>
                  <select
                    required
                    value={createContentId}
                    onChange={(e) => setCreateContentId(e.target.value)}
                    className="mt-1 w-full rounded-xl border border-slate-200 dark:border-slate-400/20 bg-white dark:bg-slate-900/80 px-3 py-2 text-xs text-slate-800 dark:text-slate-100"
                  >
                    <option value="">-- Chọn video đã duyệt --</option>
                    {approvedContents.map((c) => (
                      <option key={c.id} value={c.id}>
                        [{c.aspectRatio}] {c.title}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                    2. Tài khoản đích *
                  </label>
                  <select
                    required
                    value={createAccountId}
                    onChange={(e) => setCreateAccountId(e.target.value)}
                    className="mt-1 w-full rounded-xl border border-slate-200 dark:border-slate-400/20 bg-white dark:bg-slate-900/80 px-3 py-2 text-xs text-slate-800 dark:text-slate-100"
                  >
                    <option value="">-- Chọn tài khoản MXH --</option>
                    {socialAccounts.map((a) => (
                      <option key={a.id} value={a.id}>
                        [{PLATFORM_LABELS[a.platform]}] {a.displayName} ({a.status})
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                    3. Chế độ hiển thị &amp; Hẹn giờ
                  </label>
                  <div className="mt-1 flex gap-2">
                    <select
                      value={createVisibility}
                      onChange={(e) => setCreateVisibility(e.target.value as CiPublishVisibility)}
                      className="w-32 rounded-xl border border-slate-200 dark:border-slate-400/20 bg-white dark:bg-slate-900/80 px-2.5 py-2 text-xs text-slate-800 dark:text-slate-100"
                    >
                      <option value="public">Công khai</option>
                      <option value="unlisted">Không công khai</option>
                      <option value="private">Riêng tư</option>
                    </select>
                    <input
                      type="datetime-local"
                      value={createScheduleLocal}
                      onChange={(e) => setCreateScheduleLocal(e.target.value)}
                      className="flex-1 rounded-xl border border-slate-200 dark:border-slate-400/20 bg-white dark:bg-slate-900/80 px-2.5 py-2 text-xs text-slate-800 dark:text-slate-100"
                    />
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                    Tiêu đề đăng tải *
                  </label>
                  <input
                    required
                    type="text"
                    value={createTitle}
                    onChange={(e) => setCreateTitle(e.target.value)}
                    placeholder="Nhập tiêu đề tối ưu cho nền tảng..."
                    className="mt-1 w-full rounded-xl border border-slate-200 dark:border-slate-400/20 bg-white dark:bg-slate-900/80 px-3 py-2 text-xs text-slate-800 dark:text-slate-100"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                    Hashtags (cách nhau bằng dấu cách)
                  </label>
                  <input
                    type="text"
                    value={createHashtags}
                    onChange={(e) => setCreateHashtags(e.target.value)}
                    placeholder="#shorts #ai #review"
                    className="mt-1 w-full rounded-xl border border-slate-200 dark:border-slate-400/20 bg-white dark:bg-slate-900/80 px-3 py-2 text-xs text-slate-800 dark:text-slate-100"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                    Mô tả bài đăng
                  </label>
                  <textarea
                    rows={3}
                    value={createDesc}
                    onChange={(e) => setCreateDesc(e.target.value)}
                    className="mt-1 w-full rounded-xl border border-slate-200 dark:border-slate-400/20 bg-white dark:bg-slate-900/80 px-3 py-2 text-xs text-slate-800 dark:text-slate-100"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                    Bình luận ghim (tùy chọn)
                  </label>
                  <textarea
                    rows={3}
                    value={createPinned}
                    onChange={(e) => setCreatePinned(e.target.value)}
                    className="mt-1 w-full rounded-xl border border-slate-200 dark:border-slate-400/20 bg-white dark:bg-slate-900/80 px-3 py-2 text-xs text-slate-800 dark:text-slate-100"
                  />
                </div>
              </div>

              {createScheduleLocal && (
                <div className="rounded-xl border border-indigo-400/25 bg-indigo-500/[0.06] dark:bg-indigo-500/[0.09] p-3 space-y-2.5">
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 items-center">
                    <label className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                      Chế độ chạy lịch tự động:
                    </label>
                    <select
                      value={createScheduleMode}
                      onChange={(e) =>
                        setCreateScheduleMode(e.target.value as CiPublishScheduleMode)
                      }
                      className="rounded-xl border border-slate-200 dark:border-slate-400/20 bg-white dark:bg-slate-900/80 px-3 py-1.5 text-xs text-slate-800 dark:text-slate-100"
                    >
                      <option value="server_queue">
                        Hàng đợi máy chủ (Đóng tab vẫn tự đăng, cần bật máy/server)
                      </option>
                      <option value="platform_native">
                        Đẩy sẵn lên lịch YouTube/Facebook (Tắt máy vẫn tự đăng, ≥15 phút)
                      </option>
                    </select>
                  </div>
                  <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-200 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={createConfirmNow}
                      onChange={(e) => setCreateConfirmNow(e.target.checked)}
                      className="rounded border-slate-300 dark:border-slate-600 accent-indigo-600"
                    />
                    <span>
                      <strong>Xác nhận ngay &amp; đưa vào Hàng đợi tự động đăng</strong> (không cần
                      bấm xác nhận lại lần 2)
                    </span>
                  </label>
                </div>
              )}

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowCreateForm(false)}
                  className="rounded-xl border border-slate-200 dark:border-slate-400/20 bg-white dark:bg-white/5 px-3.5 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-white/10 cursor-pointer"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  disabled={creating}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-cyan-500/18 hover:bg-cyan-500/28 border border-cyan-500/45 px-4 py-2 text-xs font-bold text-cyan-800 dark:text-cyan-100 transition disabled:opacity-50 cursor-pointer"
                >
                  <Plus className="h-3.5 w-3.5" />
                  {creating
                    ? 'Đang khởi tạo...'
                    : createScheduleLocal && createConfirmNow
                      ? 'Lên lịch & Đưa vào hàng đợi'
                      : 'Tạo lệnh chờ xác nhận'}
                </button>
              </div>
            </>
          )}
        </form>
      )}

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-2">
        <select
          value={projectFilter}
          onChange={(e) => setProjectFilter(e.target.value)}
          className="rounded-xl border border-slate-200 dark:border-slate-400/20 bg-white dark:bg-slate-900/80 px-3 py-1.5 text-xs text-slate-700 dark:text-slate-200"
        >
          <option value="all">Tất cả dự án</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>

        <select
          value={platformFilter}
          onChange={(e) => setPlatformFilter(e.target.value)}
          className="rounded-xl border border-slate-200 dark:border-slate-400/20 bg-white dark:bg-slate-900/80 px-3 py-1.5 text-xs text-slate-700 dark:text-slate-200"
        >
          <option value="all">Tất cả nền tảng</option>
          <option value="youtube">YouTube</option>
          <option value="tiktok">TikTok</option>
          <option value="facebook">Facebook</option>
        </select>

        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          className="rounded-xl border border-slate-200 dark:border-slate-400/20 bg-white dark:bg-slate-900/80 px-3 py-1.5 text-xs text-slate-700 dark:text-slate-200"
        >
          <option value="all">Mọi trạng thái</option>
          <option value="awaiting_confirmation">Chờ xác nhận</option>
          <option value="scheduled">Đã lên lịch</option>
          <option value="published">Đã xuất bản</option>
          <option value="failed">Thất bại</option>
          <option value="cancelled">Đã hủy</option>
        </select>
      </div>

      {/* Master-Detail Workspace */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        {/* Left: Publish Queue */}
        <div className="lg:col-span-4 glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 overflow-hidden">
          <div className="border-b border-slate-200/70 dark:border-slate-400/15 px-4 py-3 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <h3 className="text-xs font-bold text-slate-700 dark:text-slate-200 truncate">
                  Hàng đợi đăng tải ({jobs.length})
                </h3>
                {queueProgressSummary.publishing > 0 && (
                  <span className="inline-flex items-center gap-1 text-[10px] font-bold text-indigo-600 dark:text-indigo-300 shrink-0">
                    <Loader2 className="h-3 w-3 animate-spin" />
                    Đang tải ({queueProgressSummary.publishing})
                  </span>
                )}
              </div>

              {jobs.length > 0 && deletableJobsCount > 0 && (
                <button
                  type="button"
                  disabled={busyAction === 'bulk_delete'}
                  onClick={() =>
                    setConfirmBulkDeleteMode((prev) => (prev === 'all' ? null : 'all'))
                  }
                  className="inline-flex items-center gap-1 rounded-lg border border-rose-400/30 bg-rose-500/10 hover:bg-rose-500/20 px-2 py-1 text-[10px] font-bold text-rose-700 dark:text-rose-200 transition cursor-pointer disabled:opacity-50 shrink-0 whitespace-nowrap"
                >
                  <Trash2 className="h-3 w-3" />
                  Xóa hàng đợi
                </button>
              )}
            </div>

            {/* Overall Queue Progress Bar */}
            {jobs.length > 0 && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-slate-500 dark:text-slate-400">
                    Tiến độ hàng đợi:{' '}
                    <strong className="text-slate-800 dark:text-slate-100 tabular-nums">
                      {queueProgressSummary.published}/{queueProgressSummary.total}
                    </strong>{' '}
                    đã xuất bản
                    {queueProgressSummary.failed > 0 && (
                      <span className="text-rose-600 dark:text-rose-400 font-semibold">
                        {' '}
                        · {queueProgressSummary.failed} lỗi
                      </span>
                    )}
                  </span>
                  <span className="font-mono text-[11px] font-bold text-violet-700 dark:text-violet-300 tabular-nums">
                    {queueProgressSummary.overallPercent}%
                  </span>
                </div>
                <div className="h-2 w-full rounded-full bg-slate-200/80 dark:bg-white/10 overflow-hidden">
                  <div
                    className={`h-full rounded-full transition-all duration-500 ${
                      queueProgressSummary.published === queueProgressSummary.total &&
                      queueProgressSummary.total > 0
                        ? 'bg-gradient-to-r from-emerald-500 to-teal-500'
                        : 'bg-gradient-to-r from-violet-600 via-indigo-500 to-blue-500'
                    } ${queueProgressSummary.publishing > 0 ? 'animate-pulse' : ''}`}
                    style={{ width: `${Math.max(4, queueProgressSummary.overallPercent)}%` }}
                  />
                </div>
              </div>
            )}

            {/* Queue Selection & Quick Cleanup Controls */}
            {jobs.length > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
                <button
                  type="button"
                  disabled={deletableJobsCount === 0 || busyAction === 'bulk_delete'}
                  onClick={toggleSelectAllQueue}
                  className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-slate-600 dark:text-slate-300 hover:text-violet-600 dark:hover:text-violet-300 transition cursor-pointer disabled:opacity-50"
                >
                  <span
                    className={`w-4 h-4 rounded flex items-center justify-center border transition ${
                      allDeletableSelected
                        ? 'bg-gradient-to-br from-violet-600 to-blue-600 border-violet-500 text-white'
                        : selectedQueueIds.size > 0
                        ? 'bg-violet-500/20 border-violet-500 text-violet-600 dark:text-violet-300'
                        : 'border-slate-300 dark:border-white/25 bg-white/70 dark:bg-white/[0.04]'
                    }`}
                  >
                    {allDeletableSelected ? (
                      <Check className="w-3 h-3" />
                    ) : selectedQueueIds.size > 0 ? (
                      <span className="w-2 h-0.5 rounded-full bg-current" />
                    ) : null}
                  </span>
                  <span>
                    {allDeletableSelected
                      ? 'Bỏ chọn tất cả'
                      : selectedQueueIds.size > 0
                      ? `Đã chọn (${selectedQueueIds.size})`
                      : 'Chọn tất cả'}
                  </span>
                </button>

                <div className="flex items-center gap-1.5">
                  {selectedQueueIds.size > 0 && (
                    <button
                      type="button"
                      disabled={busyAction === 'bulk_delete'}
                      onClick={() => setConfirmBulkDeleteMode('selected')}
                      className="px-2 py-0.5 rounded-md bg-rose-500/15 hover:bg-rose-500/25 border border-rose-400/35 text-rose-700 dark:text-rose-200 text-[10px] font-bold transition cursor-pointer disabled:opacity-50 whitespace-nowrap"
                    >
                      Xóa đã chọn ({selectedQueueIds.size})
                    </button>
                  )}
                  {queueProgressSummary.finishedCount > 0 && selectedQueueIds.size === 0 && (
                    <button
                      type="button"
                      disabled={busyAction === 'bulk_delete'}
                      onClick={() => setConfirmBulkDeleteMode('finished')}
                      className="px-2 py-0.5 rounded-md bg-indigo-500/10 hover:bg-indigo-500/20 border border-indigo-400/30 text-indigo-700 dark:text-indigo-200 text-[10px] font-semibold transition cursor-pointer disabled:opacity-50 whitespace-nowrap"
                    >
                      Dọn đã xong/lỗi ({queueProgressSummary.finishedCount})
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* Inline 2-step Bulk Delete Confirmation Bar */}
            {confirmBulkDeleteMode && (
              <div className="rounded-xl border border-rose-400/35 bg-rose-500/10 px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-[11px]">
                <span className="font-semibold text-rose-800 dark:text-rose-200">
                  {confirmBulkDeleteMode === 'selected'
                    ? `Xóa ${selectedQueueIds.size} lệnh đang chọn?`
                    : confirmBulkDeleteMode === 'finished'
                    ? `Dọn ${queueProgressSummary.finishedCount} lệnh đã xuất bản / lỗi / hủy?`
                    : `Xóa toàn bộ ${deletableJobsCount} lệnh trong hàng đợi?`}
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={busyAction === 'bulk_delete'}
                    onClick={() => void handleBulkDeleteQueue(confirmBulkDeleteMode)}
                    className="px-2.5 py-1 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-[10px] font-bold transition cursor-pointer disabled:opacity-50"
                  >
                    {busyAction === 'bulk_delete' ? 'Đang xóa...' : 'Xác nhận xóa'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmBulkDeleteMode(null)}
                    className="px-2 py-1 rounded-lg bg-slate-200/70 dark:bg-white/10 text-slate-700 dark:text-slate-200 text-[10px] font-semibold cursor-pointer"
                  >
                    Hủy
                  </button>
                </div>
              </div>
            )}
          </div>

          {loading ? (
            <div className="p-6 text-center text-xs text-slate-500 dark:text-slate-400">
              Đang tải...
            </div>
          ) : jobs.length === 0 ? (
            <div className="p-8 text-center">
              <CalendarClock className="mx-auto h-7 w-7 text-slate-300 dark:text-slate-600" />
              <p className="mt-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
                Chưa có lệnh đăng tải nào
              </p>
              <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                Bấm &ldquo;Tạo lệnh đăng mới&rdquo; từ video đã phê duyệt trong Thư viện video.
              </p>
            </div>
          ) : (
            <div className="divide-y divide-slate-200/60 dark:divide-slate-400/10 max-h-[680px] overflow-y-auto">
              {jobs.map((job) => {
                const st = JOB_STATUS_META[job.status] || JOB_STATUS_META.draft;
                const active = job.id === selectedJobId;
                const isChecked = selectedQueueIds.has(job.id);
                const isLocalExec = executingJobId === job.id;
                const isBusyUpload = job.status === 'publishing' || isLocalExec;
                const linked = allContentsMap[job.contentItemId] || null;
                const projLabel = job.projectId ? projectNameMap.get(job.projectId) : null;
                const needsRewrite = isRawOrFallbackJobMetadata(job, linked);
                const statusLabel =
                  isLocalExec
                    ? 'Đang đăng tải'
                    : job.status === 'published' && job.scheduledOnPlatform
                    ? 'Đã đẩy lịch nền tảng'
                    : st.label;
                const countdown =
                  job.status === 'scheduled' && job.scheduledAt
                    ? formatScheduleCountdown(job.scheduledAt)
                    : '';
                const prog = getJobProgressDisplay(job, isLocalExec, countdown);

                return (
                  <div
                    key={job.id}
                    className={`flex items-start gap-2.5 px-3.5 py-3 transition-colors ${
                      active
                        ? 'bg-indigo-500/10 dark:bg-indigo-500/15'
                        : isChecked
                        ? 'bg-violet-500/[0.06] dark:bg-violet-500/[0.11]'
                        : 'hover:bg-slate-50/70 dark:hover:bg-white/[0.03]'
                    }`}
                  >
                    <button
                      type="button"
                      disabled={isBusyUpload || busyAction === 'bulk_delete'}
                      aria-label={isChecked ? `Bỏ chọn ${job.publishTitle}` : `Chọn ${job.publishTitle}`}
                      aria-pressed={isChecked}
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleQueueSelect(job.id);
                      }}
                      className={`mt-0.5 w-4 h-4 rounded flex items-center justify-center border shrink-0 transition cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed ${
                        isChecked
                          ? 'bg-gradient-to-br from-violet-600 to-blue-600 border-violet-500 text-white'
                          : 'border-slate-300 dark:border-white/25 bg-white/70 dark:bg-white/[0.04] hover:border-violet-400'
                      }`}
                    >
                      {isChecked && <Check className="w-3 h-3" />}
                    </button>

                    <div className="flex-1 min-w-0">
                      <button
                        type="button"
                        onClick={() => setSelectedJobId(job.id)}
                        className="w-full text-left cursor-pointer"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 truncate">
                            {PLATFORM_LABELS[job.platform]} · {job.socialAccountName}
                            {projLabel ? ` · ${projLabel}` : ''}
                          </span>
                          <span
                            className={`inline-flex items-center gap-1 text-[11px] font-semibold shrink-0 whitespace-nowrap ${
                              isLocalExec ? 'text-sky-600 dark:text-sky-400' : st.textClass
                            }`}
                          >
                            {isBusyUpload ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <span className={`h-1.5 w-1.5 rounded-full ${st.dotClass}`} />
                            )}
                            {statusLabel}
                          </span>
                        </div>
                        <p className="mt-1 line-clamp-2 text-xs font-semibold text-slate-900 dark:text-white">
                          {job.publishTitle}
                        </p>

                        {/* Per-Job Progress Bar */}
                        <div className="mt-2 space-y-1">
                          <div className="flex items-center justify-between gap-2 text-[10px]">
                            <span
                              className={`truncate ${
                                prog.active
                                  ? 'text-indigo-700 dark:text-indigo-300 font-semibold'
                                  : job.status === 'failed'
                                  ? 'text-rose-600 dark:text-rose-400 font-semibold'
                                  : 'text-slate-500 dark:text-slate-400'
                              }`}
                            >
                              {prog.label}
                            </span>
                            <span className="font-mono font-bold tabular-nums text-slate-600 dark:text-slate-300 shrink-0">
                              {prog.percent}%
                            </span>
                          </div>
                          <div className="h-1.5 w-full rounded-full bg-slate-200/80 dark:bg-white/10 overflow-hidden">
                            <div
                              className={`h-full rounded-full transition-all duration-500 ${prog.barClass}`}
                              style={{ width: `${prog.percent}%` }}
                            />
                          </div>
                        </div>
                      </button>

                      <div className="mt-2 flex items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-slate-400">
                        <span className="inline-flex items-center gap-1 tabular-nums truncate">
                          <Clock className="h-3 w-3 shrink-0" />
                          <span className="truncate">
                            {job.scheduledAt
                              ? `${new Date(job.scheduledAt).toLocaleString('vi-VN')}${countdown ? ` · ${countdown}` : ''}`
                              : 'Đăng thủ công'}
                          </span>
                        </span>

                        <div className="flex items-center gap-1.5 shrink-0">
                          {needsRewrite && job.status !== 'published' ? (
                            <span className="text-[10px] text-violet-600 dark:text-violet-300 font-semibold whitespace-nowrap">
                              Cần AI viết lại
                            </span>
                          ) : job.confirmedByUser && job.status !== 'published' ? (
                            <span className="text-[10px] text-emerald-600 dark:text-emerald-400 font-semibold whitespace-nowrap">
                              {job.scheduleMode === 'platform_native' ? 'Lịch nền tảng' : 'Đã xác nhận'}
                            </span>
                          ) : null}

                          {!isBusyUpload && (
                            confirmDeleteId === job.id ? (
                              <span className="inline-flex items-center gap-1">
                                <button
                                  type="button"
                                  disabled={busyAction === 'delete'}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void handleDeleteJob(job.id);
                                  }}
                                  className="px-1.5 py-0.5 rounded bg-rose-600 hover:bg-rose-500 text-white text-[10px] font-bold cursor-pointer disabled:opacity-50"
                                >
                                  Xóa?
                                </button>
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setConfirmDeleteId(null);
                                  }}
                                  className="px-1 py-0.5 rounded bg-slate-200 dark:bg-white/10 text-slate-600 dark:text-slate-300 text-[10px] cursor-pointer"
                                >
                                  Hủy
                                </button>
                              </span>
                            ) : (
                              <button
                                type="button"
                                title="Xóa lệnh khỏi hàng đợi"
                                aria-label={`Xóa lệnh ${job.publishTitle}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setConfirmDeleteId(job.id);
                                }}
                                className="p-1 rounded-md text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-500/10 transition cursor-pointer"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            )
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Right: Job Detail, Preview, Preflight, Confirmation Gate & Logs */}
        <div className="lg:col-span-8 space-y-4">
          {!selectedJob ? (
            <div className="glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 p-12 text-center">
              <Send className="mx-auto h-8 w-8 text-slate-300 dark:text-slate-600" />
              <p className="mt-2.5 text-sm font-semibold text-slate-800 dark:text-slate-200">
                Chọn một lệnh đăng tải để xem trước và phê duyệt
              </p>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                Mọi thao tác xuất bản đều đi qua kiểm tra Preflight, cổng xác nhận thủ công và lưu
                nhật ký kiểm toán.
              </p>
            </div>
          ) : (
            <>
              {/* Top status & Published / Failed banners */}
              <div className="glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 p-5 space-y-4">
                <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-200/70 dark:border-slate-400/15 pb-3.5">
                  <div>
                    <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                      <span className="font-semibold text-slate-800 dark:text-slate-200">
                        {PLATFORM_LABELS[selectedJob.platform]}
                      </span>
                      <span>·</span>
                      <span>{selectedJob.socialAccountName}</span>
                      <span>·</span>
                      <span>{VISIBILITY_LABELS[selectedJob.visibility]}</span>
                    </div>
                    <h3 className="mt-1 text-base font-bold text-slate-900 dark:text-white">
                      {selectedJob.publishTitle}
                    </h3>
                  </div>

                  <div className="flex items-center gap-2">
                    <span
                      className={`inline-flex items-center gap-1.5 text-xs font-semibold ${
                        JOB_STATUS_META[selectedJob.status].textClass
                      }`}
                    >
                      {selectedJob.status === 'publishing' || executingJobId === selectedJob.id ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-500" />
                      ) : (
                        <span
                          className={`h-2 w-2 rounded-full ${
                            JOB_STATUS_META[selectedJob.status].dotClass
                          }`}
                        />
                      )}
                      {JOB_STATUS_META[selectedJob.status].label}
                    </span>

                    {selectedJob.status !== 'publishing' && executingJobId !== selectedJob.id && (
                      confirmDeleteId === selectedJob.id ? (
                        <div className="inline-flex items-center gap-1">
                          <button
                            type="button"
                            disabled={busyAction === 'delete'}
                            onClick={() => void handleDeleteJob(selectedJob.id)}
                            className="inline-flex items-center gap-1 rounded-lg bg-rose-600 hover:bg-rose-500 px-2.5 py-1 text-[11px] font-bold text-white transition cursor-pointer disabled:opacity-50"
                          >
                            <Trash2 className="h-3 w-3" />
                            Xác nhận xóa
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(null)}
                            className="rounded-lg bg-slate-200/70 dark:bg-white/10 px-2 py-1 text-[11px] font-semibold text-slate-600 dark:text-slate-300 cursor-pointer"
                          >
                            Hủy
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(selectedJob.id)}
                          className="inline-flex items-center gap-1 rounded-lg border border-rose-400/30 bg-rose-500/10 hover:bg-rose-500/20 px-2.5 py-1 text-[11px] font-semibold text-rose-700 dark:text-rose-200 transition cursor-pointer"
                        >
                          <Trash2 className="h-3 w-3" />
                          Xóa khỏi hàng đợi
                        </button>
                      )
                    )}
                  </div>
                </div>

                {(selectedJob.status === 'publishing' || executingJobId === selectedJob.id) && (
                  <div className="rounded-xl border border-indigo-400/35 bg-gradient-to-r from-violet-500/10 via-indigo-500/10 to-blue-500/10 px-4 py-3 space-y-2">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="inline-flex items-center gap-1.5 font-bold text-indigo-800 dark:text-indigo-200 min-w-0">
                        <Loader2 className="h-3.5 w-3.5 animate-spin text-violet-500 shrink-0" />
                        <span className="truncate">
                          {selectedJob.uploadProgress?.stage ||
                            `Đang tải video tốc độ cao lên ${PLATFORM_LABELS[selectedJob.platform]}...`}
                        </span>
                      </span>
                      <span className="font-mono font-extrabold tabular-nums text-violet-700 dark:text-violet-300 shrink-0">
                        {Math.max(4, Math.min(100, selectedJob.uploadProgress?.percent ?? 8))}%
                      </span>
                    </div>
                    <div className="h-2.5 w-full rounded-full bg-slate-200/80 dark:bg-white/10 overflow-hidden">
                      <div
                        className="h-full rounded-full bg-gradient-to-r from-violet-600 via-indigo-500 to-blue-500 transition-all duration-500 animate-pulse"
                        style={{
                          width: `${Math.max(
                            6,
                            Math.min(100, selectedJob.uploadProgress?.percent ?? 8)
                          )}%`,
                        }}
                      />
                    </div>
                    {selectedJob.uploadProgress && selectedJob.uploadProgress.totalBytes > 0 && (
                      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-600 dark:text-slate-300 tabular-nums">
                        <span>
                          Đã tải:{' '}
                          <strong>
                            {(selectedJob.uploadProgress.uploadedBytes / (1024 * 1024)).toFixed(1)} MB
                          </strong>{' '}
                          /{' '}
                          {(selectedJob.uploadProgress.totalBytes / (1024 * 1024)).toFixed(1)} MB
                          {selectedJob.uploadProgress.speedBytesPerSec &&
                          selectedJob.uploadProgress.speedBytesPerSec > 0
                            ? ` · Tốc độ ${(
                                selectedJob.uploadProgress.speedBytesPerSec /
                                (1024 * 1024)
                              ).toFixed(1)} MB/s`
                            : ''}
                        </span>
                        <span className="font-semibold text-indigo-700 dark:text-indigo-300">
                          {formatEtaVietnamese(selectedJob.uploadProgress.etaSeconds) ||
                            'Đang chạy nền ổn định'}
                          {selectedJob.uploadProgress.resumedFromBytes &&
                          selectedJob.uploadProgress.resumedFromBytes > 0
                            ? ` · Nối tiếp từ ${(
                                selectedJob.uploadProgress.resumedFromBytes /
                                (1024 * 1024)
                              ).toFixed(0)} MB`
                            : ''}
                        </span>
                      </div>
                    )}
                  </div>
                )}

                {selectedJob.status === 'published' && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-200 dark:border-emerald-500/30 bg-emerald-50 dark:bg-emerald-500/10 px-4 py-3 text-xs text-emerald-800 dark:text-emerald-200">
                    <div>
                      <p className="font-semibold">
                        {selectedJob.scheduledOnPlatform && selectedJob.scheduledAt
                          ? `Đã tải lên & đặt lịch trực tiếp trên ${PLATFORM_LABELS[selectedJob.platform]} — sẽ tự công khai lúc ${new Date(selectedJob.scheduledAt).toLocaleString('vi-VN')} (kể cả khi tắt máy)`
                          : `Đã xuất bản thành công (${
                              selectedJob.publishedAt
                                ? new Date(selectedJob.publishedAt).toLocaleString('vi-VN')
                                : ''
                            })`}
                      </p>
                      <p className="mt-0.5 font-mono text-[11px]">
                        Post ID: {selectedJob.externalPostId}
                      </p>
                    </div>
                    {selectedJob.externalPostUrl && (
                      <a
                        href={selectedJob.externalPostUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 font-semibold text-emerald-700 dark:text-emerald-300 underline"
                      >
                        Mở bài đăng
                        <ExternalLink className="h-3.5 w-3.5" />
                      </a>
                    )}
                  </div>
                )}

                {selectedJob.status === 'failed' && selectedJob.lastError && (
                  <div className="rounded-xl border border-rose-200 dark:border-rose-500/30 bg-rose-50 dark:bg-rose-500/10 px-4 py-3 text-xs text-rose-800 dark:text-rose-200">
                    <p className="font-semibold">
                      Lỗi xuất bản gần nhất (lần thử #{selectedJob.retryCount + 1}):
                    </p>
                    <p className="mt-1 leading-relaxed">{selectedJob.lastError}</p>
                  </div>
                )}

                {/* Video Preview + Platform Card */}
                <div className="grid grid-cols-1 gap-4 md:grid-cols-12">
                  <div className="md:col-span-5">
                    <p className="mb-1.5 text-xs font-semibold text-slate-600 dark:text-slate-300">
                      Xem trước Video gốc
                    </p>
                    {linkedContent?.mediaUrl ? (
                      <video
                        controls
                        src={linkedContent.mediaUrl}
                        className="w-full max-h-64 rounded-xl border border-slate-200 dark:border-slate-400/20 bg-slate-950 object-contain"
                      />
                    ) : (
                      <div className="flex h-44 flex-col items-center justify-center rounded-xl border border-dashed border-slate-200 dark:border-slate-400/20 bg-slate-50/70 dark:bg-slate-900/60 p-4 text-center text-xs text-slate-500 dark:text-slate-400">
                        <Film className="h-6 w-6 text-slate-300 dark:text-slate-600" />
                        <p className="mt-1.5">Chưa có tệp video đính kèm trong Thư viện</p>
                      </div>
                    )}
                  </div>

                  <div className="md:col-span-7 space-y-3">
                    {!isLocked && isRawOrFallbackJobMetadata(selectedJob, linkedContent) && (
                      <div className="rounded-xl border border-amber-500/35 bg-amber-500/10 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2.5">
                        <div className="text-xs text-amber-900 dark:text-amber-100 leading-snug">
                          <span className="font-bold">Phát hiện tiêu đề/mô tả thô chưa tối ưu</span>
                          <span className="block text-[11px] text-amber-800/90 dark:text-amber-200/85 mt-0.5">
                            Bấm để AI Muse phân tích trực tiếp khung hình &amp; lời thoại video, viết lại tiêu đề, mô tả và hashtag sạch sẽ.
                          </span>
                        </div>
                        <button
                          type="button"
                          disabled={busyAction === 'ai_rewrite'}
                          onClick={() => void handleAiRewriteJobMetadata()}
                          className="inline-flex items-center gap-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 px-3 py-1.5 text-xs font-bold transition cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
                        >
                          <Sparkles className={`h-3.5 w-3.5 ${busyAction === 'ai_rewrite' ? 'animate-spin' : ''}`} />
                          {busyAction === 'ai_rewrite' ? 'Đang xem video...' : 'AI Phân tích & Viết lại'}
                        </button>
                      </div>
                    )}

                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="text-xs font-semibold text-slate-600 dark:text-slate-300">
                        Nội dung hiển thị khi đăng
                        {selectedJob.projectId && projectNameMap.get(selectedJob.projectId) && (
                          <span className="ml-2 text-[11px] font-normal text-slate-400">
                            · Dự án: {projectNameMap.get(selectedJob.projectId)}
                          </span>
                        )}
                      </div>
                      {!isLocked && (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => void handleAiRewriteJobMetadata()}
                            disabled={busyAction === 'ai_rewrite'}
                            className="inline-flex items-center gap-1 rounded-lg border border-violet-400/35 bg-violet-500/12 px-2.5 py-1 text-[11px] font-semibold text-violet-700 dark:text-violet-200 hover:bg-violet-500/22 disabled:opacity-50 cursor-pointer whitespace-nowrap shrink-0"
                          >
                            <Sparkles className={`h-3 w-3 ${busyAction === 'ai_rewrite' ? 'animate-spin' : ''}`} />
                            {busyAction === 'ai_rewrite' ? 'Đang phân tích...' : 'AI Phân tích Video'}
                          </button>
                          {linkedContent && (
                            <button
                              type="button"
                              onClick={handleSyncFromContentLibrary}
                              className="rounded-lg border border-slate-200 dark:border-slate-400/20 bg-white dark:bg-white/5 px-2.5 py-1 text-[11px] font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-white/10 cursor-pointer whitespace-nowrap shrink-0"
                            >
                              Lấy từ CI-07
                            </button>
                          )}
                          {linkedContent && onOpenContentLibrary && (
                            <button
                              type="button"
                              onClick={() =>
                                onOpenContentLibrary(
                                  linkedContent.projectId || null,
                                  linkedContent.id
                                )
                              }
                              className="rounded-lg border border-slate-200 dark:border-slate-400/20 bg-white dark:bg-white/5 px-2.5 py-1 text-[11px] font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-white/10 cursor-pointer whitespace-nowrap shrink-0"
                            >
                              Mở CI-07
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => void handleSaveJobEdits()}
                            disabled={busyAction === 'save'}
                            className="rounded-lg border border-cyan-500/40 bg-cyan-500/15 px-2.5 py-1 text-[11px] font-bold text-cyan-800 dark:text-cyan-100 hover:bg-cyan-500/25 disabled:opacity-50 cursor-pointer whitespace-nowrap shrink-0"
                          >
                            {busyAction === 'save' ? 'Đang lưu...' : 'Lưu thay đổi'}
                          </button>
                        </div>
                      )}
                    </div>

                    {!isLocked && (
                      <input
                        type="text"
                        value={aiRewriteDirection}
                        onChange={(e) => setAiRewriteDirection(e.target.value)}
                        placeholder="Gợi ý hướng viết cho AI (tùy chọn, VD: nhấn mạnh tình cảm gia đình, hook tò mò 3 giây đầu...)"
                        className="w-full rounded-xl border border-slate-200/80 dark:border-slate-400/15 bg-slate-50/80 dark:bg-slate-900/50 px-3 py-1.5 text-[11px] text-slate-700 dark:text-slate-200"
                      />
                    )}

                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                          Tiêu đề bài đăng
                        </label>
                        <span
                          className={`font-mono text-[10px] tabular-nums ${
                            editTitle.length > PLATFORM_TITLE_LIMITS[selectedJob.platform]
                              ? 'text-rose-500 font-bold'
                              : 'text-slate-400'
                          }`}
                        >
                          {editTitle.length}/{PLATFORM_TITLE_LIMITS[selectedJob.platform]}
                        </span>
                      </div>
                      <input
                        type="text"
                        disabled={isLocked}
                        value={editTitle}
                        onChange={(e) => setEditTitle(e.target.value)}
                        className="w-full rounded-xl border border-slate-200 dark:border-slate-400/20 bg-white dark:bg-slate-900/80 px-3 py-2 text-xs font-medium text-slate-900 dark:text-slate-100 disabled:opacity-60"
                        placeholder="Tiêu đề bài đăng"
                      />
                    </div>

                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                          Mô tả bài đăng
                        </label>
                        <span className="font-mono text-[10px] tabular-nums text-slate-400">
                          {editDesc.length} ký tự
                        </span>
                      </div>
                      <textarea
                        rows={4}
                        disabled={isLocked}
                        value={editDesc}
                        onChange={(e) => setEditDesc(e.target.value)}
                        className="w-full rounded-xl border border-slate-200 dark:border-slate-400/20 bg-white dark:bg-slate-900/80 px-3 py-2 text-xs leading-relaxed text-slate-800 dark:text-slate-100 disabled:opacity-60"
                        placeholder="Mô tả nội dung video cuốn hút, chuẩn SEO nền tảng..."
                      />
                    </div>

                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <div>
                        <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1">
                          Hashtags
                        </label>
                        <input
                          type="text"
                          disabled={isLocked}
                          value={editHashtags}
                          onChange={(e) => setEditHashtags(e.target.value)}
                          className="w-full rounded-xl border border-slate-200 dark:border-slate-400/20 bg-white dark:bg-slate-900/80 px-3 py-1.5 text-xs font-mono text-slate-800 dark:text-slate-100 disabled:opacity-60"
                          placeholder="#hashtag1 #hashtag2"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1">
                          Chế độ hiển thị
                        </label>
                        <select
                          disabled={isLocked}
                          value={editVisibility}
                          onChange={(e) => setEditVisibility(e.target.value as CiPublishVisibility)}
                          className="w-full rounded-xl border border-slate-200 dark:border-slate-400/20 bg-white dark:bg-slate-900/80 px-3 py-1.5 text-xs text-slate-800 dark:text-slate-100 disabled:opacity-60"
                        >
                          <option value="public">Công khai</option>
                          <option value="unlisted">Không công khai</option>
                          <option value="private">Riêng tư</option>
                        </select>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <div>
                        <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1">
                          Hẹn giờ đăng tải
                        </label>
                        <input
                          type="datetime-local"
                          disabled={isLocked}
                          value={editScheduleLocal}
                          onChange={(e) => setEditScheduleLocal(e.target.value)}
                          className="w-full rounded-xl border border-slate-200 dark:border-slate-400/20 bg-white dark:bg-slate-900/80 px-3 py-1.5 text-xs text-slate-800 dark:text-slate-100 disabled:opacity-60"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1">
                          Bình luận ghim kéo tương tác
                        </label>
                        <input
                          type="text"
                          disabled={isLocked}
                          value={editPinned}
                          onChange={(e) => setEditPinned(e.target.value)}
                          placeholder="Câu hỏi hoặc CTA mở đầu phần bình luận..."
                          className="w-full rounded-xl border border-slate-200 dark:border-slate-400/20 bg-white dark:bg-slate-900/80 px-3 py-1.5 text-xs text-slate-800 dark:text-slate-100 disabled:opacity-60"
                        />
                      </div>
                    </div>

                    {editScheduleLocal && (
                      <div className="rounded-xl border border-indigo-400/25 bg-indigo-500/[0.05] dark:bg-indigo-500/[0.08] px-3 py-2 space-y-1.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <label className="text-[11px] font-semibold text-slate-700 dark:text-slate-200">
                            Cơ chế chạy lịch hẹn:
                          </label>
                          <select
                            disabled={isLocked}
                            value={editScheduleMode}
                            onChange={(e) =>
                              setEditScheduleMode(e.target.value as CiPublishScheduleMode)
                            }
                            className="rounded-lg border border-slate-200 dark:border-slate-400/20 bg-white dark:bg-slate-900/80 px-2.5 py-1 text-[11px] text-slate-800 dark:text-slate-100 disabled:opacity-60"
                          >
                            <option value="server_queue">
                              Hàng đợi máy chủ (Đóng tab vẫn chạy, cần bật máy/server)
                            </option>
                            {(selectedJob.platform === 'youtube' ||
                              selectedJob.platform === 'facebook') && (
                              <option value="platform_native">
                                Đẩy sẵn lên lịch {PLATFORM_LABELS[selectedJob.platform]} (Tắt máy
                                vẫn tự đăng, ≥15 phút)
                              </option>
                            )}
                          </select>
                        </div>
                        <p className="text-[11px] text-slate-500 dark:text-slate-400">
                          {editScheduleMode === 'platform_native'
                            ? `Sau khi bấm Lưu thay đổi & Xác nhận, video sẽ được tải lên ${PLATFORM_LABELS[selectedJob.platform]} Studio với lịch công khai sẵn — bạn có thể tắt hẳn app và máy tính.`
                            : 'Sau khi Lưu thay đổi & Xác nhận, lệnh sẽ nằm ở Hàng đợi (Đã lên lịch) và tự động đăng đúng giờ kể cả khi bạn đóng trình duyệt.'}
                        </p>
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* Preflight & AI Schedule Advisor */}
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                <div className="glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 p-4 space-y-3">
                  <div className="flex items-center justify-between">
                    <h4 className="text-xs font-bold text-slate-800 dark:text-slate-200">
                      Kiểm tra tiền xuất bản (Preflight)
                    </h4>
                    <button
                      type="button"
                      disabled={busyAction === 'preflight'}
                      onClick={() => void handleRunPreflight()}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-400/20 bg-white dark:bg-white/5 px-2.5 py-1 text-[11px] font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-white/10 cursor-pointer"
                    >
                      <RefreshCw
                        className={`h-3 w-3 ${busyAction === 'preflight' ? 'animate-spin' : ''}`}
                      />
                      Chạy lại
                    </button>
                  </div>

                  <div className="space-y-2">
                    {selectedJob.preflightChecks.map((chk) => (
                      <div
                        key={chk.code}
                        className="flex items-start gap-2 rounded-xl border border-slate-200/60 dark:border-slate-400/15 bg-slate-50/70 dark:bg-slate-900/50 px-3 py-2 text-xs"
                      >
                        {chk.status === 'pass' ? (
                          <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-500" />
                        ) : chk.status === 'warn' ? (
                          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-500" />
                        ) : (
                          <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-500" />
                        )}
                        <div>
                          <p className="font-semibold text-slate-800 dark:text-slate-100">
                            {chk.label}
                          </p>
                          <p className="text-[11px] text-slate-500 dark:text-slate-400">
                            {chk.detail}
                          </p>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 p-4 space-y-3">
                  <div className="flex items-center justify-between">
                    <h4 className="text-xs font-bold text-slate-800 dark:text-slate-200">
                      Publishing Manager AI
                    </h4>
                    <button
                      type="button"
                      disabled={busyAction === 'ai_advice'}
                      onClick={() => void handleAiAdvice()}
                      className="inline-flex items-center gap-1 rounded-lg border border-indigo-400/30 bg-indigo-500/10 dark:bg-indigo-500/20 px-2.5 py-1 text-[11px] font-semibold text-indigo-700 dark:text-indigo-200 hover:bg-indigo-500/20 dark:hover:bg-indigo-500/30 disabled:opacity-50 cursor-pointer"
                    >
                      <Sparkles className="h-3 w-3" />
                      {busyAction === 'ai_advice' ? 'Đang phân tích...' : 'Gợi ý khung giờ AI'}
                    </button>
                  </div>

                  {selectedJob.aiAdvice ? (
                    <div className="space-y-2.5 text-xs">
                      <div className="rounded-xl border border-indigo-400/25 bg-indigo-500/10 dark:bg-indigo-500/15 p-3">
                        <div className="flex items-center justify-between gap-2">
                          <p className="font-bold text-indigo-900 dark:text-indigo-200">
                            {selectedJob.aiAdvice.recommendedWindowLabel}
                          </p>
                          {!isLocked && (
                            <button
                              type="button"
                              onClick={handleApplyAiWindow}
                              className="text-[11px] font-semibold text-indigo-600 dark:text-indigo-300 underline cursor-pointer"
                            >
                              Áp dụng giờ này
                            </button>
                          )}
                        </div>
                        <p className="mt-1 text-[11px] leading-relaxed text-slate-600 dark:text-slate-300">
                          {selectedJob.aiAdvice.rationale}
                        </p>
                      </div>
                      {selectedJob.aiAdvice.metadataSuggestions.length > 0 && (
                        <div>
                          <p className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                            Gợi ý tối ưu:
                          </p>
                          <ul className="mt-1 list-disc space-y-0.5 pl-4 text-[11px] text-slate-600 dark:text-slate-300">
                            {selectedJob.aiAdvice.metadataSuggestions.map((s, i) => (
                              <li key={i}>{s}</li>
                            ))}
                          </ul>
                        </div>
                      )}
                      {selectedJob.aiAdvice.policyChecks.length > 0 && (
                        <div>
                          <p className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                            Lưu ý chính sách:
                          </p>
                          <ul className="mt-1 list-disc space-y-0.5 pl-4 text-[11px] text-slate-600 dark:text-slate-300">
                            {selectedJob.aiAdvice.policyChecks.map((p, i) => (
                              <li key={i}>{p}</li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </div>
                  ) : (
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      Bấm &ldquo;Gợi ý khung giờ AI&rdquo; để nhận đề xuất thời điểm vàng, kiểm tra
                      rủi ro chính sách và tối ưu tiêu đề theo ngữ cảnh dự án.
                    </p>
                  )}
                </div>
              </div>

              {/* Mandatory Explicit Confirmation Gate & Execution Controls */}
              {selectedJob.status !== 'published' && selectedJob.status !== 'cancelled' && (
                <div className="glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 p-5 space-y-4">
                  <div className="flex items-center gap-2">
                    <ShieldCheck className="h-4 w-4 text-indigo-500 dark:text-indigo-400" />
                    <h4 className="text-sm font-bold text-slate-900 dark:text-white">
                      Cổng xác nhận bắt buộc trước khi đăng tải
                    </h4>
                  </div>

                  {!selectedJob.confirmedByUser ? (
                    <div className="space-y-3">
                      <label className="flex items-start gap-2.5 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={confirmChecked}
                          onChange={(e) => setConfirmChecked(e.target.checked)}
                          className="mt-0.5 rounded border-slate-300 dark:border-slate-600 accent-indigo-600"
                        />
                        <span>
                          Tôi đã xem trước video, kiểm tra tiêu đề, mô tả, chế độ hiển thị và xác
                          nhận xuất bản lên tài khoản{' '}
                          <strong className="text-slate-900 dark:text-white">
                            {selectedJob.socialAccountName}
                          </strong>{' '}
                          ({PLATFORM_LABELS[selectedJob.platform]}).
                        </span>
                      </label>

                      <input
                        type="text"
                        value={confirmNote}
                        onChange={(e) => setConfirmNote(e.target.value)}
                        placeholder="Ghi chú xác nhận lưu nhật ký kiểm toán (tùy chọn)..."
                        className="w-full rounded-xl border border-slate-200 dark:border-slate-400/20 bg-white dark:bg-slate-900/80 px-3 py-2 text-xs text-slate-800 dark:text-slate-100"
                      />

                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <button
                          type="button"
                          disabled={!confirmChecked || busyAction === 'confirm'}
                          onClick={() => void handleConfirmPublish()}
                          className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/40 px-4 py-2 text-xs font-bold text-emerald-700 dark:text-emerald-200 transition cursor-pointer disabled:cursor-not-allowed disabled:bg-slate-200 dark:disabled:bg-white/10 disabled:border-transparent disabled:text-slate-500 dark:disabled:text-slate-400"
                        >
                          <ShieldCheck className="h-3.5 w-3.5" />
                          {busyAction === 'confirm'
                            ? 'Đang xác nhận...'
                            : 'Xác nhận xuất bản (Ghi Audit Log)'}
                        </button>

                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => void handleCancelJob()}
                            className="rounded-xl border border-slate-200 dark:border-slate-400/20 bg-white dark:bg-white/5 px-3 py-2 text-xs font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-white/10 cursor-pointer"
                          >
                            Hủy lệnh
                          </button>
                          {confirmDeleteId === selectedJob.id ? (
                            <button
                              type="button"
                              onClick={() => void handleDeleteJob(selectedJob.id)}
                              className="inline-flex items-center gap-1 rounded-xl bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/40 px-3 py-2 text-xs font-semibold text-rose-700 dark:text-rose-200 transition cursor-pointer"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                              Xác nhận xóa
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(selectedJob.id)}
                              className="rounded-xl border border-slate-200 dark:border-rose-500/30 bg-white dark:bg-rose-500/10 px-3 py-2 text-xs font-semibold text-rose-600 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-500/20 cursor-pointer"
                            >
                              Xóa
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="space-y-3">
                      <div className="rounded-xl border border-emerald-200 dark:border-emerald-500/30 bg-emerald-50/70 dark:bg-emerald-500/10 px-3.5 py-2.5 text-xs text-emerald-800 dark:text-emerald-200">
                        <p className="font-semibold">
                          Đã xác nhận bởi người dùng lúc{' '}
                          {selectedJob.confirmedAt
                            ? new Date(selectedJob.confirmedAt).toLocaleString('vi-VN')
                            : ''}
                          {selectedJob.scheduledAt
                            ? ` · Hẹn tự đăng lúc ${new Date(selectedJob.scheduledAt).toLocaleString('vi-VN')} (${formatScheduleCountdown(selectedJob.scheduledAt)})`
                            : ''}
                        </p>
                        {selectedJob.confirmationNote && (
                          <p className="mt-0.5 text-[11px]">{selectedJob.confirmationNote}</p>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <button
                          type="button"
                          disabled={busyAction === 'execute'}
                          onClick={() => void handleExecutePublish()}
                          className="inline-flex items-center gap-1.5 rounded-xl bg-cyan-500/18 hover:bg-cyan-500/28 border border-cyan-500/45 px-4 py-2 text-xs font-bold text-cyan-800 dark:text-cyan-100 transition disabled:opacity-50 cursor-pointer"
                        >
                          <Send className="h-3.5 w-3.5" />
                          {busyAction === 'execute'
                            ? 'Đang gửi video lên API nền tảng...'
                            : selectedJob.status === 'failed'
                              ? 'Thử đăng tải lại ngay'
                              : selectedJob.scheduleMode === 'platform_native' &&
                                  selectedJob.scheduledAt
                                ? `Đẩy lên lịch ${PLATFORM_LABELS[selectedJob.platform]} ngay`
                                : 'Đăng tải ngay (không chờ đến giờ hẹn)'}
                        </button>

                        <button
                          type="button"
                          onClick={() => void handleCancelJob()}
                          className="rounded-xl border border-slate-200 dark:border-slate-400/20 bg-white dark:bg-white/5 px-3 py-2 text-xs font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-white/10 cursor-pointer"
                        >
                          Hủy lệnh đăng
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Publish Audit Log Timeline */}
              <div className="glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 p-4">
                <h4 className="text-xs font-bold text-slate-700 dark:text-slate-200">
                  Nhật ký đăng tải &amp; kiểm toán ({selectedJob.publishLogs.length})
                </h4>
                <div className="mt-3 space-y-2 max-h-56 overflow-y-auto">
                  {selectedJob.publishLogs.map((log) => (
                    <div
                      key={log.id}
                      className="flex items-start justify-between gap-3 border-b border-slate-200/60 dark:border-slate-400/10 pb-2 last:border-0 text-xs"
                    >
                      <div className="min-w-0">
                        <span
                          className={`font-mono text-[10px] font-semibold uppercase ${
                            log.level === 'error'
                              ? 'text-rose-600 dark:text-rose-400'
                              : log.level === 'success'
                                ? 'text-emerald-600 dark:text-emerald-400'
                                : log.level === 'warn'
                                  ? 'text-amber-600 dark:text-amber-400'
                                  : 'text-slate-500 dark:text-slate-400'
                          }`}
                        >
                          {log.event}
                        </span>
                        <p className="mt-0.5 text-slate-700 dark:text-slate-200">{log.message}</p>
                      </div>
                      <span className="shrink-0 text-[11px] tabular-nums text-slate-400 dark:text-slate-500">
                        {new Date(log.timestamp).toLocaleTimeString('vi-VN')}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
