import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CalendarClock,
  CheckCircle2,
  Clock,
  ExternalLink,
  Film,
  Link2,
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
  CiPublishingStats,
  CiPublishStatus,
  CiPublishVisibility,
  CiScreenId,
  CiSocialAccount,
} from '../../types/channelIntelligence';
import {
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
  updateCiPublishJobApi,
} from '../../lib/channelIntelligenceDb';

interface PublishingCenterViewProps {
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

export const PublishingCenterView: React.FC<PublishingCenterViewProps> = ({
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
  const [creating, setCreating] = useState(false);

  // Detail editor state
  const [editTitle, setEditTitle] = useState('');
  const [editDesc, setEditDesc] = useState('');
  const [editHashtags, setEditHashtags] = useState('');
  const [editPinned, setEditPinned] = useState('');
  const [editVisibility, setEditVisibility] = useState<CiPublishVisibility>('public');
  const [editScheduleLocal, setEditScheduleLocal] = useState('');

  // Mandatory confirmation gate state
  const [confirmChecked, setConfirmChecked] = useState(false);
  const [confirmNote, setConfirmNote] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [aiRewriteDirection, setAiRewriteDirection] = useState('');

  const loadAll = useCallback(async () => {
    setLoading(true);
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
      setJobs(jobsRes.items);
      setStats(jobsRes.stats);
      const map: Record<string, CiContentItem> = {};
      for (const c of contentRes.items) map[c.id] = c;
      setAllContentsMap(map);
      setApprovedContents(contentRes.items.filter((c) => c.approvalStatus === 'approved'));
      setSocialAccounts(accountsData);
      setProjects(projRes.data || []);
      setSelectedJobId((cur) => {
        if (cur && jobsRes.items.some((j) => j.id === cur)) return cur;
        return jobsRes.items[0]?.id || null;
      });
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể tải dữ liệu Trung tâm đăng tải.');
    } finally {
      setLoading(false);
    }
  }, [projectFilter, platformFilter, statusFilter]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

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
    setConfirmChecked(false);
    setConfirmNote('');
    setConfirmDeleteId(null);
  }, [selectedJob]);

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
      const created = await createCiPublishJobApi({
        contentItemId: createContentId,
        socialAccountId: createAccountId,
        visibility: createVisibility,
        publishTitle: createTitle.trim(),
        publishDescription: createDesc.trim(),
        publishHashtags: hashtags,
        pinnedComment: createPinned.trim(),
        scheduledAt: createScheduleLocal ? new Date(createScheduleLocal).toISOString() : null,
      });
      setShowCreateForm(false);
      setCreateContentId('');
      setCreateAccountId('');
      setCreateScheduleLocal('');
      setSelectedJobId(created.id);
      setNoticeMsg('Đã tạo lệnh đăng tải mới (đang chờ bạn kiểm tra & xác nhận thủ công).');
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
      const updated = await updateCiPublishJobApi(selectedJob.id, {
        visibility: editVisibility,
        publishTitle: editTitle.trim(),
        publishDescription: editDesc.trim(),
        publishHashtags: hashtags,
        pinnedComment: editPinned.trim(),
        scheduledAt: editScheduleLocal ? new Date(editScheduleLocal).toISOString() : null,
      });
      replaceJob(updated);
      setNoticeMsg('Đã lưu chỉnh sửa nội dung đăng tải. Vui lòng xác nhận lại trước khi đăng.');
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

  const handleConfirmPublish = async () => {
    if (!selectedJob || !confirmChecked) return;
    setBusyAction('confirm');
    setErrorMsg('');
    try {
      const updated = await confirmCiPublishJobApi(
        selectedJob.id,
        confirmNote.trim() || 'Đã xem trước video và xác nhận thông tin đăng tải.'
      );
      replaceJob(updated);
      setConfirmChecked(false);
      setNoticeMsg('Đã xác nhận xuất bản & ghi nhật ký kiểm toán. Bạn có thể bấm Đăng tải ngay.');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể xác nhận lệnh đăng tải.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleExecutePublish = async () => {
    if (!selectedJob) return;
    setBusyAction('execute');
    setErrorMsg('');
    setNoticeMsg('');
    try {
      const updated = await executeCiPublishJobApi(selectedJob.id);
      replaceJob(updated);
      if (updated.status === 'published') {
        setNoticeMsg(`Xuất bản thành công lên ${PLATFORM_LABELS[updated.platform]}!`);
      } else if (updated.status === 'failed') {
        setErrorMsg(`Đăng tải thất bại: ${updated.lastError || 'Vui lòng xem nhật ký chi tiết.'}`);
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể thực thi đăng tải.');
    } finally {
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
    try {
      await deleteCiPublishJobApi(jobId);
      setConfirmDeleteId(null);
      setNoticeMsg('Đã xóa lệnh đăng tải.');
      await loadAll();
      onDataChanged?.();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể xóa lệnh đăng.');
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

        <div className="flex items-center gap-2 shrink-0">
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
                  {creating ? 'Đang khởi tạo...' : 'Tạo lệnh chờ xác nhận'}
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
          <div className="border-b border-slate-200/70 dark:border-slate-400/15 px-4 py-3">
            <h3 className="text-xs font-bold text-slate-700 dark:text-slate-200">
              Hàng đợi đăng tải ({jobs.length})
            </h3>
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
                const linked = allContentsMap[job.contentItemId] || null;
                const projLabel = job.projectId ? projectNameMap.get(job.projectId) : null;
                const needsRewrite = isRawOrFallbackJobMetadata(job, linked);
                return (
                  <button
                    key={job.id}
                    type="button"
                    onClick={() => setSelectedJobId(job.id)}
                    className={`w-full text-left px-4 py-3.5 transition-colors cursor-pointer ${
                      active
                        ? 'bg-indigo-500/10 dark:bg-indigo-500/15'
                        : 'hover:bg-slate-50/70 dark:hover:bg-white/[0.03]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 truncate">
                        {PLATFORM_LABELS[job.platform]} · {job.socialAccountName}
                        {projLabel ? ` · ${projLabel}` : ''}
                      </span>
                      <span
                        className={`inline-flex items-center gap-1 text-[11px] font-semibold shrink-0 whitespace-nowrap ${st.textClass}`}
                      >
                        <span className={`h-1.5 w-1.5 rounded-full ${st.dotClass}`} />
                        {st.label}
                      </span>
                    </div>
                    <p className="mt-1 line-clamp-2 text-xs font-semibold text-slate-900 dark:text-white">
                      {job.publishTitle}
                    </p>
                    <div className="mt-1.5 flex items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-slate-400">
                      <span className="inline-flex items-center gap-1 tabular-nums">
                        <Clock className="h-3 w-3" />
                        {job.scheduledAt
                          ? new Date(job.scheduledAt).toLocaleString('vi-VN')
                          : 'Đăng thủ công'}
                      </span>
                      {needsRewrite ? (
                        <span className="text-amber-600 dark:text-amber-400 font-semibold whitespace-nowrap">
                          Cần AI viết lại
                        </span>
                      ) : job.confirmedByUser ? (
                        <span className="text-emerald-600 dark:text-emerald-400 font-semibold whitespace-nowrap">
                          Đã xác nhận
                        </span>
                      ) : null}
                    </div>
                  </button>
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
                      <span
                        className={`h-2 w-2 rounded-full ${
                          JOB_STATUS_META[selectedJob.status].dotClass
                        }`}
                      />
                      {JOB_STATUS_META[selectedJob.status].label}
                    </span>
                  </div>
                </div>

                {selectedJob.status === 'published' && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-200 dark:border-emerald-500/30 bg-emerald-50 dark:bg-emerald-500/10 px-4 py-3 text-xs text-emerald-800 dark:text-emerald-200">
                    <div>
                      <p className="font-semibold">
                        Đã xuất bản thành công (
                        {selectedJob.publishedAt
                          ? new Date(selectedJob.publishedAt).toLocaleString('vi-VN')
                          : ''}
                        )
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
                              : 'Đăng tải ngay qua API chính thức'}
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
