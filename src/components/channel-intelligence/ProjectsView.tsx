import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  BarChart3,
  Brain,
  Check,
  CheckCircle2,
  Clapperboard,
  FolderKanban,
  Globe,
  Loader2,
  Lock,
  Plus,
  Search,
  Send,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import type {
  CiAiTask,
  CiChannelStrategy,
  CiContentItem,
  CiMemoryRecord,
  CiMemoryType,
  CiPerformanceOverviewResponse,
  CiPlatformId,
  CiProject,
  CiProjectDetailTab,
  CiProjectStatus,
  CiProjectTask,
  CiPublishJob,
  CiRecommendation,
  CiSocialAccount,
} from '../../types/channelIntelligence';
import {
  ciApiFetch,
  createCiContentItem,
  fetchCiContentItems,
  fetchCiPerformanceOverview,
  fetchCiProjectDetail,
  fetchCiProjects,
  fetchCiPublishJobs,
  fetchCiSocialAccounts,
  generateCiContentPlanApi,
  syncCiMemoryToFirestore,
  syncCiProjectToFirestore,
  syncCiStrategyToFirestore,
} from '../../lib/channelIntelligenceDb';

interface ProjectsViewProps {
  initialProjectId?: string | null;
  onClearInitialProject?: () => void;
  onOpenStudioWithIdea?: (ideaPrompt: string, projectName: string) => void;
  onOpenContentLibrary?: (projectId: string, contentId?: string) => void;
  onOpenSocialAccounts?: () => void;
  onOpenPublishingCenter?: () => void;
  onOpenPerformanceCenter?: (projectId: string) => void;
  onProjectsMutated?: () => void;
}

const PROJECT_TABS: { id: CiProjectDetailTab; label: string }[] = [
  { id: 'overview', label: '1. Tổng quan & Trí nhớ' },
  { id: 'strategy', label: '2. Chiến lược AI' },
  { id: 'channels', label: '3. Kênh kết nối' },
  { id: 'content_plan', label: '4. Nội dung (CI-07)' },
  { id: 'production', label: '5. Studio Phái sinh' },
  { id: 'publishing', label: '6. Đăng tải (CI-09)' },
  { id: 'analytics', label: '7. Hiệu suất (CI-10)' },
];

const MEMORY_TYPE_LABELS: Record<CiMemoryType, string> = {
  project_memory: 'Project Memory (Mục tiêu & Thị trường)',
  decision_memory: 'Decision Memory (Quyết định đã duyệt)',
  performance_memory: 'Performance Memory (Bài học hiệu suất)',
  reference_memory: 'Reference Memory (Đặc điểm kênh tham khảo)',
};

const PLATFORM_OPTIONS: { id: CiPlatformId; label: string }[] = [
  { id: 'youtube', label: 'YouTube' },
  { id: 'tiktok', label: 'TikTok' },
  { id: 'facebook', label: 'Facebook' },
];

export const ProjectsView: React.FC<ProjectsViewProps> = ({
  initialProjectId,
  onClearInitialProject,
  onOpenStudioWithIdea,
  onOpenContentLibrary,
  onOpenSocialAccounts,
  onOpenPublishingCenter,
  onOpenPerformanceCenter,
  onProjectsMutated,
}) => {
  const [projects, setProjects] = useState<CiProject[]>([]);
  const [loadingList, setLoadingList] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [platformFilter, setPlatformFilter] = useState<string>('all');
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [errorMsg, setErrorMsg] = useState('');

  // Create Modal
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [newName, setNewName] = useState('');
  const [newNiche, setNewNiche] = useState('');
  const [newMarket, setNewMarket] = useState('Việt Nam');
  const [newLang, setNewLang] = useState('Tiếng Việt');
  const [newPlatforms, setNewPlatforms] = useState<CiPlatformId[]>(['youtube', 'tiktok']);
  const [newBudget, setNewBudget] = useState<number>(100);
  const [newGoals, setNewGoals] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [creating, setCreating] = useState(false);

  // Selected Project Detail (7 Tabs + 4-Layer AI Memory)
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(initialProjectId || null);
  const [activeTab, setActiveTab] = useState<CiProjectDetailTab>('overview');
  const [detailLoading, setDetailLoading] = useState(false);
  const [detail, setDetail] = useState<{
    project: CiProject;
    memories: CiMemoryRecord[];
    strategies: CiChannelStrategy[];
    tasks: CiProjectTask[];
    aiTasks: CiAiTask[];
    recommendations: CiRecommendation[];
  } | null>(null);

  // Strategy generation
  const [strategyReq, setStrategyReq] = useState('');
  const [generatingStrategy, setGeneratingStrategy] = useState(false);
  const [approvingStrategyId, setApprovingStrategyId] = useState<string | null>(null);

  // Add Memory Form
  const [memType, setMemType] = useState<CiMemoryType>('project_memory');
  const [memTitle, setMemTitle] = useState('');
  const [memSummary, setMemSummary] = useState('');
  const [savingMemory, setSavingMemory] = useState(false);

  // Add Project Task Form
  const [taskTitle, setTaskTitle] = useState('');
  const [taskPriority, setTaskPriority] = useState<'low' | 'medium' | 'high'>('medium');
  const [savingTask, setSavingTask] = useState(false);

  // Studio Handoff Draft
  const [studioIdeaPrompt, setStudioIdeaPrompt] = useState('');

  const loadProjects = useCallback(async () => {
    setLoadingList(true);
    setErrorMsg('');
    try {
      const res = await fetchCiProjects({
        status: statusFilter,
        platform: platformFilter,
        q: searchQuery.trim() || undefined,
        page,
      });
      setProjects(res.data || []);
      setTotalPages(res.pagination?.totalPages || 1);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể tải danh sách dự án.');
    } finally {
      setLoadingList(false);
    }
  }, [statusFilter, platformFilter, searchQuery, page]);

  useEffect(() => {
    loadProjects();
  }, [loadProjects]);

  useEffect(() => {
    if (initialProjectId) {
      setSelectedProjectId(initialProjectId);
      void loadProjects();
      onClearInitialProject?.();
    }
  }, [initialProjectId, loadProjects, onClearInitialProject]);

  const [projectContentItems, setProjectContentItems] = useState<CiContentItem[]>([]);
  const [projectAccounts, setProjectAccounts] = useState<CiSocialAccount[]>([]);
  const [projectPublishJobs, setProjectPublishJobs] = useState<CiPublishJob[]>([]);
  const [projectPerf, setProjectPerf] = useState<CiPerformanceOverviewResponse | null>(null);
  const [generatingContentPlan, setGeneratingContentPlan] = useState(false);
  const [savingStudioItem, setSavingStudioItem] = useState(false);

  const loadDetail = useCallback(async (projectId: string) => {
    setDetailLoading(true);
    setErrorMsg('');
    try {
      const [d, contentRes, accountsData, jobsRes, perfRes] = await Promise.all([
        fetchCiProjectDetail(projectId),
        fetchCiContentItems({ projectId }),
        fetchCiSocialAccounts({ projectId }),
        fetchCiPublishJobs({ projectId }),
        fetchCiPerformanceOverview({ projectId, periodDays: 30 }),
      ]);
      setDetail(d);
      setProjectContentItems(contentRes.items);
      setProjectAccounts(accountsData);
      setProjectPublishJobs(jobsRes.items);
      setProjectPerf(perfRes);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể tải chi tiết dự án.');
    } finally {
      setDetailLoading(false);
    }
  }, []);

  useEffect(() => {
    if (selectedProjectId) {
      loadDetail(selectedProjectId);
    } else {
      setDetail(null);
      setProjectContentItems([]);
      setProjectPerf(null);
    }
  }, [selectedProjectId, loadDetail]);

  const handleQuickGeneratePlan = async () => {
    if (!detail) return;
    setGeneratingContentPlan(true);
    setErrorMsg('');
    try {
      await generateCiContentPlanApi({
        projectId: detail.project.id,
        count: 5,
        aspectRatio: '9:16',
        language: detail.project.primaryLanguage || 'Tiếng Việt',
      });
      await loadDetail(detail.project.id);
      onProjectsMutated?.();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể lập kế hoạch nội dung bằng AI.');
    } finally {
      setGeneratingContentPlan(false);
    }
  };

  const handleTrackAndOpenStudio = async () => {
    if (!detail || !studioIdeaPrompt.trim()) return;
    setSavingStudioItem(true);
    setErrorMsg('');
    try {
      const text = studioIdeaPrompt.trim();
      await createCiContentItem({
        projectId: detail.project.id,
        sourceModule: 'studio',
        title: text.slice(0, 120),
        workingIdea: text,
        targetPlatforms: detail.project.platforms,
        aspectRatio: '9:16',
        language: detail.project.primaryLanguage || 'Tiếng Việt',
        workflowStatus: 'in_production',
        notes: `Chuyển từ CI-05 Production sang Studio cho dự án "${detail.project.name}".`,
      });
      await loadDetail(detail.project.id);
      onProjectsMutated?.();
      onOpenStudioWithIdea?.(
        `[Project:${detail.project.id} | ${detail.project.name}] ${text}`,
        detail.project.name
      );
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể lưu ý tưởng vào Thư viện nội dung.');
    } finally {
      setSavingStudioItem(false);
    }
  };

  const toggleNewPlatform = (id: CiPlatformId) => {
    setNewPlatforms((prev) => {
      if (prev.includes(id)) {
        return prev.length > 1 ? prev.filter((p) => p !== id) : prev;
      }
      return [...prev, id];
    });
  };

  const handleCreateProject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) return;
    setCreating(true);
    setErrorMsg('');
    try {
      const res = await ciApiFetch<CiProject>('/projects', {
        method: 'POST',
        body: JSON.stringify({
          name: newName.trim(),
          niche: newNiche.trim(),
          targetMarket: newMarket.trim() || 'Việt Nam',
          primaryLanguage: newLang.trim() || 'Tiếng Việt',
          platforms: newPlatforms,
          monthlyBudgetUsd: Number(newBudget) || 0,
          goals: newGoals.trim(),
          description: newDesc.trim(),
        }),
      });
      const created = res.data!;
      void syncCiProjectToFirestore(created).catch(() => {});
      setShowCreateForm(false);
      setNewName('');
      setNewNiche('');
      setNewGoals('');
      setNewDesc('');
      await loadProjects();
      onProjectsMutated?.();
      setSelectedProjectId(created.id);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể tạo dự án.');
    } finally {
      setCreating(false);
    }
  };

  const handleStatusChange = async (projectId: string, status: CiProjectStatus) => {
    try {
      const res = await ciApiFetch<CiProject>(`/projects/${encodeURIComponent(projectId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ status }),
      });
      if (res.data) {
        void syncCiProjectToFirestore(res.data).catch(() => {});
      }
      await loadDetail(projectId);
      await loadProjects();
      onProjectsMutated?.();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể cập nhật trạng thái dự án.');
    }
  };

  const handleArchiveProject = async (projectId: string) => {
    try {
      await ciApiFetch(`/projects/${encodeURIComponent(projectId)}`, { method: 'DELETE' });
      setSelectedProjectId(null);
      await loadProjects();
      onProjectsMutated?.();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể lưu trữ dự án.');
    }
  };

  const handleGenerateStrategy = async () => {
    if (!selectedProjectId) return;
    setGeneratingStrategy(true);
    setErrorMsg('');
    try {
      const res = await ciApiFetch<CiChannelStrategy>('/strategies/generate', {
        method: 'POST',
        body: JSON.stringify({
          projectId: selectedProjectId,
          extraRequirements: strategyReq.trim() || undefined,
        }),
      });
      if (res.data) {
        void syncCiStrategyToFirestore(res.data).catch(() => {});
      }
      setStrategyReq('');
      await loadDetail(selectedProjectId);
      onProjectsMutated?.();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể tạo chiến lược AI.');
    } finally {
      setGeneratingStrategy(false);
    }
  };

  const handleApproveStrategy = async (strategyId: string, decision: 'approved' | 'rejected') => {
    if (!selectedProjectId) return;
    setApprovingStrategyId(strategyId);
    try {
      const res = await ciApiFetch<CiChannelStrategy>(`/strategies/${encodeURIComponent(strategyId)}/approve`, {
        method: 'POST',
        body: JSON.stringify({ decision }),
      });
      if (res.data) {
        void syncCiStrategyToFirestore(res.data).catch(() => {});
      }
      await loadDetail(selectedProjectId);
      onProjectsMutated?.();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể phê duyệt chiến lược.');
    } finally {
      setApprovingStrategyId(null);
    }
  };

  const handleAddMemory = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedProjectId || !memTitle.trim() || !memSummary.trim()) return;
    setSavingMemory(true);
    try {
      const res = await ciApiFetch<CiMemoryRecord>(
        `/projects/${encodeURIComponent(selectedProjectId)}/memory`,
        {
          method: 'POST',
          body: JSON.stringify({
            memoryType: memType,
            title: memTitle.trim(),
            summary: memSummary.trim(),
            source: 'user_manual',
            dataSourceType: 'user_input',
            confidence: 100,
            verifiedStatus: 'verified',
          }),
        }
      );
      if (res.data) {
        void syncCiMemoryToFirestore(res.data).catch(() => {});
      }
      setMemTitle('');
      setMemSummary('');
      await loadDetail(selectedProjectId);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể lưu bản ghi trí nhớ AI.');
    } finally {
      setSavingMemory(false);
    }
  };

  const handleVerifyMemory = async (memoryId: string, status: 'verified' | 'superseded') => {
    if (!selectedProjectId) return;
    try {
      const res = await ciApiFetch<CiMemoryRecord>(
        `/projects/${encodeURIComponent(selectedProjectId)}/memory/${encodeURIComponent(memoryId)}`,
        {
          method: 'PATCH',
          body: JSON.stringify({ verifiedStatus: status }),
        }
      );
      if (res.data) {
        void syncCiMemoryToFirestore(res.data).catch(() => {});
      }
      await loadDetail(selectedProjectId);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể cập nhật trạng thái trí nhớ.');
    }
  };

  const handleAddTask = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedProjectId || !taskTitle.trim()) return;
    setSavingTask(true);
    try {
      await ciApiFetch(`/projects/${encodeURIComponent(selectedProjectId)}/tasks`, {
        method: 'POST',
        body: JSON.stringify({
          title: taskTitle.trim(),
          priority: taskPriority,
        }),
      });
      setTaskTitle('');
      await loadDetail(selectedProjectId);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể thêm công việc.');
    } finally {
      setSavingTask(false);
    }
  };

  const handleToggleTaskStatus = async (task: CiProjectTask) => {
    if (!selectedProjectId) return;
    const nextStatus = task.status === 'done' ? 'todo' : 'done';
    try {
      await ciApiFetch(
        `/projects/${encodeURIComponent(selectedProjectId)}/tasks/${encodeURIComponent(task.id)}`,
        {
          method: 'PATCH',
          body: JSON.stringify({ status: nextStatus }),
        }
      );
      await loadDetail(selectedProjectId);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể cập nhật công việc.');
    }
  };

  // ---- PROJECT DETAIL VIEW (7 TABS) ----
  if (selectedProjectId) {
    return (
      <div className="space-y-4">
        <div className="glass-card rounded-2xl p-4 border border-slate-200/80 dark:border-white/10 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => setSelectedProjectId(null)}
              className="px-3 py-1.5 rounded-xl bg-slate-100 dark:bg-white/5 hover:bg-slate-200 dark:hover:bg-white/10 text-xs font-semibold text-slate-700 dark:text-slate-200 flex items-center gap-1.5 cursor-pointer"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>Danh sách dự án</span>
            </button>
            {detail && (
              <div>
                <h2 className="text-base font-extrabold text-slate-950 dark:text-white">
                  {detail.project.name}
                </h2>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  {detail.project.niche || 'Chưa gắn ngách'} · {detail.project.targetMarket} ({detail.project.primaryLanguage}) ·{' '}
                  {detail.project.platforms.join(', ').toUpperCase()}
                </p>
              </div>
            )}
          </div>

          {detail && (
            <div className="flex items-center gap-2">
              <select
                value={detail.project.status}
                onChange={(e) => handleStatusChange(detail.project.id, e.target.value as CiProjectStatus)}
                className="rounded-xl bg-slate-100 dark:bg-[#0c1021] border border-slate-200 dark:border-white/15 px-3 py-1.5 text-xs font-bold text-slate-800 dark:text-slate-100"
              >
                <option value="planning">Đang lập kế hoạch</option>
                <option value="active">Đang vận hành</option>
                <option value="paused">Tạm dừng</option>
                <option value="archived">Lưu trữ</option>
              </select>
              <button
                type="button"
                onClick={() => handleArchiveProject(detail.project.id)}
                className="p-2 rounded-xl bg-rose-500/10 hover:bg-rose-500/20 text-rose-600 dark:text-rose-400 border border-rose-500/25 cursor-pointer"
                title="Lưu trữ (xóa mềm) dự án"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
        </div>

        {errorMsg && (
          <div className="rounded-xl p-3 bg-rose-500/10 border border-rose-500/30 text-rose-700 dark:text-rose-300 text-xs flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        )}

        {/* 7 Project Tabs */}
        <div className="flex flex-wrap items-center gap-1.5 bg-slate-100/90 dark:bg-[#0c1021]/90 p-1.5 rounded-2xl border border-slate-200/80 dark:border-white/10">
          {PROJECT_TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setActiveTab(t.id)}
              className={`px-3 py-2 rounded-xl text-xs font-bold border transition cursor-pointer whitespace-nowrap ${
                activeTab === t.id
                  ? 'bg-white dark:bg-[#192244] text-slate-900 dark:text-white border-slate-200 dark:border-violet-400/35 shadow-sm'
                  : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        {detail && (
          <div className="glass-card rounded-2xl border border-slate-200/80 dark:border-white/10 grid grid-cols-2 sm:grid-cols-5 divide-y sm:divide-y-0 sm:divide-x divide-slate-200/80 dark:divide-white/10 overflow-hidden">
            {(() => {
              const verifiedMem = detail.memories.filter((m) => m.verifiedStatus === 'verified').length;
              const approvedStrat = detail.strategies.find((s) => s.approvalStatus === 'approved');
              const readyVideos = projectContentItems.filter((c) => Boolean(c.mediaUrl)).length;
              const publishedCount = projectPublishJobs.filter((j) => j.status === 'published').length;
              return (
                <>
                  <button
                    type="button"
                    onClick={() => setActiveTab('overview')}
                    className="p-3 text-left hover:bg-slate-50/80 dark:hover:bg-white/[0.03] transition cursor-pointer"
                  >
                    <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                      Trí nhớ AI
                    </div>
                    <div className="text-sm font-extrabold font-mono tabular-nums text-slate-900 dark:text-white mt-0.5">
                      {verifiedMem}/{detail.memories.length} đã duyệt
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveTab('strategy')}
                    className="p-3 text-left hover:bg-slate-50/80 dark:hover:bg-white/[0.03] transition cursor-pointer"
                  >
                    <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                      Chiến lược
                    </div>
                    <div className="text-sm font-extrabold font-mono tabular-nums text-slate-900 dark:text-white mt-0.5">
                      {approvedStrat ? `v${approvedStrat.version} hiệu lực` : `${detail.strategies.length} bản nháp`}
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveTab('channels')}
                    className="p-3 text-left hover:bg-slate-50/80 dark:hover:bg-white/[0.03] transition cursor-pointer"
                  >
                    <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                      Kênh kết nối
                    </div>
                    <div className="text-sm font-extrabold font-mono tabular-nums text-slate-900 dark:text-white mt-0.5">
                      {projectAccounts.length} tài khoản
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveTab('content_plan')}
                    className="p-3 text-left hover:bg-slate-50/80 dark:hover:bg-white/[0.03] transition cursor-pointer"
                  >
                    <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                      Kho nội dung
                    </div>
                    <div className="text-sm font-extrabold font-mono tabular-nums text-slate-900 dark:text-white mt-0.5">
                      {projectContentItems.length} tập · {readyVideos} có tệp
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveTab('publishing')}
                    className="p-3 text-left hover:bg-slate-50/80 dark:hover:bg-white/[0.03] transition cursor-pointer"
                  >
                    <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                      Đăng tải CI-09
                    </div>
                    <div className="text-sm font-extrabold font-mono tabular-nums text-slate-900 dark:text-white mt-0.5">
                      {publishedCount}/{projectPublishJobs.length} đã đăng
                    </div>
                  </button>
                </>
              );
            })()}
          </div>
        )}

        {detailLoading || !detail ? (
          <div className="glass-card rounded-2xl p-10 text-center">
            <Loader2 className="w-6 h-6 animate-spin text-violet-500 mx-auto" />
          </div>
        ) : (
          <>
            {/* TAB 1: OVERVIEW + 4-LAYER AI MEMORY */}
            {activeTab === 'overview' && (
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
                <div className="lg:col-span-5 space-y-4">
                  <div className="glass-card rounded-2xl p-5 border border-slate-200/80 dark:border-white/10 space-y-3">
                    <h3 className="text-sm font-bold text-slate-950 dark:text-white">
                      Hồ sơ Dự án
                    </h3>
                    <div className="space-y-2 text-xs">
                      <div className="flex justify-between py-1.5 border-b border-slate-200/70 dark:border-white/10">
                        <span className="text-slate-500">Project ID</span>
                        <span className="font-mono font-semibold text-slate-800 dark:text-slate-200">
                          {detail.project.id}
                        </span>
                      </div>
                      <div className="flex justify-between py-1.5 border-b border-slate-200/70 dark:border-white/10">
                        <span className="text-slate-500">Thị trường / Ngôn ngữ</span>
                        <span className="font-semibold text-slate-800 dark:text-slate-200">
                          {detail.project.targetMarket} · {detail.project.primaryLanguage}
                        </span>
                      </div>
                      <div className="flex justify-between py-1.5 border-b border-slate-200/70 dark:border-white/10">
                        <span className="text-slate-500">Ngân sách tháng</span>
                        <span className="font-bold text-violet-600 dark:text-violet-400">
                          ${detail.project.monthlyBudgetUsd}
                        </span>
                      </div>
                      <div className="pt-1">
                        <span className="text-slate-500 block mb-1">Mục tiêu</span>
                        <p className="text-slate-800 dark:text-slate-200 leading-relaxed">
                          {detail.project.goals || 'Chưa ghi mục tiêu cụ thể.'}
                        </p>
                      </div>
                      {detail.project.description && (
                        <div className="pt-1">
                          <span className="text-slate-500 block mb-1">Mô tả</span>
                          <p className="text-slate-700 dark:text-slate-300 leading-relaxed">
                            {detail.project.description}
                          </p>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Project Checklist Tasks */}
                  <div className="glass-card rounded-2xl p-5 border border-slate-200/80 dark:border-white/10 space-y-3">
                    <h3 className="text-sm font-bold text-slate-950 dark:text-white">
                      Đầu việc dự án ({detail.tasks.length})
                    </h3>
                    <form onSubmit={handleAddTask} className="flex gap-2">
                      <input
                        type="text"
                        value={taskTitle}
                        onChange={(e) => setTaskTitle(e.target.value)}
                        placeholder="Thêm đầu việc mới..."
                        className="flex-1 rounded-xl bg-slate-50 dark:bg-[#0c1021] border border-slate-200 dark:border-white/15 px-3 py-2 text-xs text-slate-900 dark:text-white focus:outline-none focus:border-blue-500"
                      />
                      <select
                        value={taskPriority}
                        onChange={(e) => setTaskPriority(e.target.value as 'low' | 'medium' | 'high')}
                        className="rounded-xl bg-slate-100 dark:bg-[#0c1021] border border-slate-200 dark:border-white/15 px-2 text-xs"
                      >
                        <option value="high">Cao</option>
                        <option value="medium">TB</option>
                        <option value="low">Thấp</option>
                      </select>
                      <button
                        type="submit"
                        disabled={savingTask || !taskTitle.trim()}
                        className="px-3 py-2 rounded-xl bg-cyan-500/18 hover:bg-cyan-500/28 border border-cyan-500/45 text-cyan-800 dark:text-cyan-100 text-xs font-bold transition disabled:opacity-50 cursor-pointer"
                      >
                        Thêm
                      </button>
                    </form>
                    <div className="space-y-1.5 max-h-56 overflow-y-auto">
                      {detail.tasks.length === 0 ? (
                        <p className="text-xs text-slate-500 py-2">Chưa có đầu việc nào.</p>
                      ) : (
                        detail.tasks.map((t) => (
                          <button
                            key={t.id}
                            type="button"
                            onClick={() => handleToggleTaskStatus(t)}
                            className="w-full p-2.5 rounded-xl bg-slate-50 dark:bg-[#0c1021]/80 border border-slate-200/70 dark:border-white/10 flex items-center justify-between gap-2 text-left cursor-pointer"
                          >
                            <span
                              className={`text-xs font-medium ${
                                t.status === 'done'
                                  ? 'line-through text-slate-400'
                                  : 'text-slate-800 dark:text-slate-100'
                              }`}
                            >
                              {t.title}
                            </span>
                            <span className="text-[10px] font-bold uppercase px-1.5 py-0.5 rounded bg-slate-200 dark:bg-white/10">
                              {t.status}
                            </span>
                          </button>
                        ))
                      )}
                    </div>
                  </div>
                </div>

                {/* 4-Layer AI Memory Manager */}
                <div className="lg:col-span-7 glass-card rounded-2xl p-5 border border-slate-200/80 dark:border-white/10 space-y-4">
                  <div className="flex items-center justify-between">
                    <div>
                      <h3 className="text-sm font-bold text-slate-950 dark:text-white flex items-center gap-2">
                        <Brain className="w-4 h-4 text-violet-500" />
                        <span>Trí nhớ AI 4 tầng của dự án ({detail.memories.length})</span>
                      </h3>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400">
                        Hệ thống AI luôn đọc lại trí nhớ đã xác nhận trước khi phân tích video, viết tiêu đề/mô tả hoặc lập chiến lược.
                      </p>
                    </div>
                  </div>

                  {/* Add memory form */}
                  <form
                    onSubmit={handleAddMemory}
                    className="rounded-xl p-3.5 bg-slate-50/90 dark:bg-[#0c1021]/85 border border-slate-200/80 dark:border-white/10 space-y-2.5"
                  >
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <select
                        value={memType}
                        onChange={(e) => setMemType(e.target.value as CiMemoryType)}
                        className="rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-white/15 px-2.5 py-1.5 text-xs font-semibold"
                      >
                        {(Object.keys(MEMORY_TYPE_LABELS) as CiMemoryType[]).map((k) => (
                          <option key={k} value={k}>
                            {MEMORY_TYPE_LABELS[k]}
                          </option>
                        ))}
                      </select>
                      <input
                        type="text"
                        value={memTitle}
                        onChange={(e) => setMemTitle(e.target.value)}
                        placeholder="Tiêu đề ngắn gọn của bản ghi trí nhớ..."
                        className="rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-white/15 px-2.5 py-1.5 text-xs"
                      />
                    </div>
                    <textarea
                      rows={2}
                      value={memSummary}
                      onChange={(e) => setMemSummary(e.target.value)}
                      placeholder="Ghi nhận quyết định, ràng buộc thương hiệu, bài học hiệu suất hoặc đặc điểm kênh tham khảo..."
                      className="w-full rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-white/15 px-2.5 py-1.5 text-xs resize-none"
                    />
                    <div className="flex justify-end">
                      <button
                        type="submit"
                        disabled={savingMemory || !memTitle.trim() || !memSummary.trim()}
                        className="px-3 py-1.5 rounded-lg bg-violet-500/15 hover:bg-violet-500/25 border border-violet-400/35 text-violet-700 dark:text-violet-200 text-xs font-bold transition disabled:opacity-50 cursor-pointer"
                      >
                        {savingMemory ? 'Đang lưu...' : 'Lưu vào trí nhớ AI'}
                      </button>
                    </div>
                  </form>

                  {/* Memory list */}
                  <div className="space-y-2 max-h-[380px] overflow-y-auto pr-1">
                    {detail.memories.length === 0 ? (
                      <p className="text-xs text-slate-500 text-center py-6">
                        Chưa có bản ghi trí nhớ nào cho dự án này.
                      </p>
                    ) : (
                      detail.memories.map((m) => (
                        <div
                          key={m.id}
                          className="rounded-xl p-3 bg-slate-50/90 dark:bg-[#0c1021]/85 border border-slate-200/80 dark:border-white/10 space-y-1.5"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-blue-500/15 text-blue-700 dark:text-blue-300">
                                {m.memoryType}
                              </span>
                              <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-slate-200/80 dark:bg-white/10 text-slate-600 dark:text-slate-300">
                                Nguồn: {m.dataSourceType} · Tin cậy {m.confidence}%
                              </span>
                            </div>
                            <div className="flex items-center gap-1.5">
                              <span
                                className={`text-[10px] font-bold px-2 py-0.5 rounded ${
                                  m.verifiedStatus === 'verified'
                                    ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                                    : m.verifiedStatus === 'superseded'
                                    ? 'bg-slate-200 dark:bg-white/10 text-slate-500'
                                    : 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                                }`}
                              >
                                {m.verifiedStatus}
                              </span>
                              {m.verifiedStatus !== 'verified' && (
                                <button
                                  type="button"
                                  onClick={() => handleVerifyMemory(m.id, 'verified')}
                                  className="text-[10px] font-bold text-emerald-600 hover:underline cursor-pointer"
                                >
                                  Xác nhận
                                </button>
                              )}
                            </div>
                          </div>
                          <div className="text-xs font-bold text-slate-900 dark:text-white">{m.title}</div>
                          <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                            {m.summary}
                          </p>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* TAB 2: STRATEGY (VERSIONED + MANDATORY APPROVAL) */}
            {activeTab === 'strategy' && (
              <div className="space-y-4">
                <div className="glass-card rounded-2xl p-5 border border-slate-200/80 dark:border-white/10 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h3 className="text-sm font-bold text-slate-950 dark:text-white flex items-center gap-2">
                        <Sparkles className="w-4 h-4 text-violet-500" />
                        <span>Lập đề xuất chiến lược bằng Strategy Planner AI</span>
                      </h3>
                      <p className="text-xs text-slate-500 dark:text-slate-400">
                        AI tạo bản nháp theo phiên bản; chiến lược chỉ có hiệu lực và khóa sau khi bạn bấm Phê duyệt.
                      </p>
                    </div>
                  </div>
                  <div className="flex flex-col sm:flex-row gap-2">
                    <input
                      type="text"
                      value={strategyReq}
                      onChange={(e) => setStrategyReq(e.target.value)}
                      placeholder="Yêu cầu bổ sung (VD: ưu tiên video ngắn 45-60s, không lộ mặt, hướng tới doanh thu affiliate...)"
                      className="flex-1 rounded-xl bg-slate-50 dark:bg-[#0c1021] border border-slate-200 dark:border-white/15 px-3.5 py-2.5 text-xs text-slate-900 dark:text-white focus:outline-none focus:border-indigo-500"
                    />
                    <button
                      type="button"
                      onClick={handleGenerateStrategy}
                      disabled={generatingStrategy}
                      className="px-4 py-2.5 rounded-xl bg-violet-500/15 hover:bg-violet-500/25 border border-violet-400/35 disabled:opacity-50 text-violet-700 dark:text-violet-200 font-bold text-xs flex items-center justify-center gap-2 transition cursor-pointer shrink-0"
                    >
                      {generatingStrategy ? (
                        <>
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          <span>Đang lập chiến lược...</span>
                        </>
                      ) : (
                        <>
                          <Sparkles className="w-3.5 h-3.5" />
                          <span>Tạo phiên bản chiến lược mới</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>

                {detail.strategies.length === 0 ? (
                  <div className="glass-card rounded-2xl p-8 text-center border border-slate-200/80 dark:border-white/10 text-xs text-slate-500">
                    Chưa có phiên bản chiến lược nào cho dự án này. Hãy bấm nút trên để Strategy Planner AI đề xuất bản v1.
                  </div>
                ) : (
                  <div className="space-y-4">
                    {detail.strategies.map((st) => (
                      <div
                        key={st.id}
                        className="glass-card rounded-2xl p-5 border border-slate-200/80 dark:border-white/10 space-y-4"
                      >
                        <div className="flex flex-wrap items-start justify-between gap-3 pb-3 border-b border-slate-200/70 dark:border-white/10">
                          <div>
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-xs font-mono font-bold px-2 py-0.5 rounded bg-indigo-500/15 dark:bg-indigo-500/25 text-indigo-700 dark:text-indigo-200 border border-indigo-400/35">
                                v{st.version}
                              </span>
                              <h4 className="text-sm font-extrabold text-slate-950 dark:text-white">
                                {st.title}
                              </h4>
                              <span
                                className={`text-[10px] font-bold px-2 py-0.5 rounded uppercase ${
                                  st.approvalStatus === 'approved'
                                    ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                                    : st.approvalStatus === 'rejected'
                                    ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                                    : 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                                }`}
                              >
                                {st.approvalStatus === 'approved'
                                  ? 'Đã phê duyệt & Khóa'
                                  : st.approvalStatus === 'rejected'
                                  ? 'Đã từ chối'
                                  : 'Chờ phê duyệt'}
                              </span>
                            </div>
                            <p className="text-[11px] text-slate-500 mt-1">
                              Nguồn: {st.trustMeta.dataSource} · Độ tin cậy: {st.trustMeta.confidenceScore}%
                            </p>
                          </div>

                          {st.approvalStatus === 'pending_approval' ? (
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                disabled={approvingStrategyId === st.id}
                                onClick={() => handleApproveStrategy(st.id, 'approved')}
                                className="px-3.5 py-1.5 rounded-xl bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/40 text-emerald-700 dark:text-emerald-200 text-xs font-bold flex items-center gap-1.5 transition cursor-pointer"
                              >
                                <Check className="w-3.5 h-3.5" />
                                <span>Phê duyệt &amp; Khóa</span>
                              </button>
                              <button
                                type="button"
                                disabled={approvingStrategyId === st.id}
                                onClick={() => handleApproveStrategy(st.id, 'rejected')}
                                className="px-3 py-1.5 rounded-xl bg-slate-200 dark:bg-white/10 hover:bg-rose-500/20 text-slate-700 dark:text-slate-200 text-xs font-semibold cursor-pointer"
                              >
                                Từ chối
                              </button>
                            </div>
                          ) : st.approvalStatus === 'approved' ? (
                            <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-600 dark:text-emerald-400">
                              <Lock className="w-3.5 h-3.5" />
                              Đã ghi vào Decision Memory
                            </span>
                          ) : null}
                        </div>

                        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
                          <div className="space-y-1">
                            <div className="font-bold text-slate-900 dark:text-white">Định vị kênh</div>
                            <p className="text-slate-600 dark:text-slate-300 leading-relaxed">{st.positioning}</p>
                          </div>
                          <div className="space-y-1">
                            <div className="font-bold text-slate-900 dark:text-white">Định hướng thương hiệu &amp; Lịch đăng</div>
                            <p className="text-slate-600 dark:text-slate-300 leading-relaxed">
                              {st.brandDirection} — <span className="font-semibold">{st.postingSchedule}</span>
                            </p>
                          </div>
                        </div>

                        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
                          <div className="rounded-xl p-3 bg-slate-50 dark:bg-[#0c1021]/80 border border-slate-200/70 dark:border-white/10">
                            <div className="font-bold text-violet-600 dark:text-violet-400 mb-1">Lộ trình 30 ngày</div>
                            <p className="text-slate-600 dark:text-slate-300 leading-relaxed">{st.roadmap30d}</p>
                          </div>
                          <div className="rounded-xl p-3 bg-slate-50 dark:bg-[#0c1021]/80 border border-slate-200/70 dark:border-white/10">
                            <div className="font-bold text-blue-600 dark:text-blue-400 mb-1">Lộ trình 60 ngày</div>
                            <p className="text-slate-600 dark:text-slate-300 leading-relaxed">{st.roadmap60d}</p>
                          </div>
                          <div className="rounded-xl p-3 bg-slate-50 dark:bg-[#0c1021]/80 border border-slate-200/70 dark:border-white/10">
                            <div className="font-bold text-slate-900 dark:text-white mb-1">Lộ trình 90 ngày</div>
                            <p className="text-slate-600 dark:text-slate-300 leading-relaxed">{st.roadmap90d}</p>
                          </div>
                        </div>

                        {st.contentPillars.length > 0 && (
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-[11px] font-bold text-slate-500 mr-1">Trụ cột nội dung:</span>
                            {st.contentPillars.map((pillar, idx) => (
                              <span
                                key={idx}
                                className="text-[11px] font-semibold px-2.5 py-1 rounded-lg bg-blue-500/10 text-blue-700 dark:text-blue-300 border border-blue-500/25"
                              >
                                {pillar}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* TAB 4: CONTENT PLAN (PHASE 3 LIVE DATA LINKED TO CI-07) */}
            {activeTab === 'content_plan' && (
              <div className="glass-card rounded-2xl p-5 border border-slate-200/80 dark:border-white/10 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h3 className="text-sm font-extrabold text-slate-950 dark:text-white flex items-center gap-2">
                      <Sparkles className="w-4 h-4 text-blue-600" />
                      <span>Kế hoạch nội dung dự án ({projectContentItems.length} tập)</span>
                    </h3>
                    <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                      Đồng bộ trực tiếp với Thư viện Nội dung CI-07, bám sát chiến lược đã duyệt và 4 lớp trí nhớ AI của dự án.
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={generatingContentPlan}
                      onClick={handleQuickGeneratePlan}
                      className="px-3.5 py-2 rounded-xl bg-violet-500/15 hover:bg-violet-500/25 border border-violet-400/35 disabled:opacity-50 text-violet-700 dark:text-violet-200 text-xs font-bold flex items-center gap-1.5 transition cursor-pointer"
                    >
                      {generatingContentPlan ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Sparkles className="w-3.5 h-3.5" />
                      )}
                      <span>
                        {generatingContentPlan ? 'AI đang lập kế hoạch...' : 'AI Sinh 5 tập theo chiến lược'}
                      </span>
                    </button>
                    {onOpenContentLibrary && (
                      <button
                        type="button"
                        onClick={() => onOpenContentLibrary(detail.project.id)}
                        className="px-3.5 py-2 rounded-xl bg-indigo-500/10 dark:bg-indigo-500/15 hover:bg-indigo-500/20 dark:hover:bg-indigo-500/25 border border-indigo-400/35 text-indigo-700 dark:text-indigo-200 text-xs font-bold transition cursor-pointer"
                      >
                        Mở đầy đủ trong CI-07
                      </button>
                    )}
                  </div>
                </div>

                {projectContentItems.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-slate-300 dark:border-white/15 p-8 text-center space-y-2">
                    <p className="text-xs font-bold text-slate-700 dark:text-slate-200">
                      Dự án này chưa có tập video nào trong kế hoạch sản xuất.
                    </p>
                    <p className="text-[11px] text-slate-500">
                      Bấm &ldquo;AI Sinh 5 tập theo chiến lược&rdquo; để khởi tạo ngay các tập video nguyên bản kèm Hook 3 giây và dàn ý kịch bản.
                    </p>
                  </div>
                ) : (
                  <div className="divide-y divide-slate-200 dark:divide-white/10 rounded-xl border border-slate-200 dark:border-white/10 overflow-hidden">
                    {projectContentItems.map((item) => (
                      <div
                        key={item.id}
                        className="p-3.5 flex flex-wrap items-center justify-between gap-3 bg-white dark:bg-[#0c1021]/70"
                      >
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-bold text-xs text-slate-950 dark:text-white">
                              {item.title}
                            </span>
                            <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-100 dark:bg-white/10 text-slate-600 dark:text-slate-300">
                              {item.aspectRatio}
                            </span>
                            <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-violet-500/12 text-violet-700 dark:text-violet-300 border border-violet-500/25">
                              {item.workflowStatus}
                            </span>
                            {item.qaReport && (
                              <span className="text-[10px] font-bold tabular-nums text-emerald-700 dark:text-emerald-300">
                                QA {item.qaReport.readinessScore}/100
                              </span>
                            )}
                          </div>
                          {item.scriptHook && (
                            <p className="text-[11px] text-slate-500 dark:text-slate-400 line-clamp-1">
                              Hook: {item.scriptHook}
                            </p>
                          )}
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          {onOpenContentLibrary && (
                            <button
                              type="button"
                              onClick={() => onOpenContentLibrary(detail.project.id, item.id)}
                              className="px-2.5 py-1.5 rounded-lg bg-slate-100 dark:bg-white/10 hover:bg-slate-200 dark:hover:bg-white/15 text-xs font-bold text-slate-800 dark:text-slate-100 cursor-pointer"
                            >
                              Mở trong CI-07
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* TAB 5: PRODUCTION — DIRECT HANDOFF TO GACONPRO STUDIO & CI-07 */}
            {activeTab === 'production' && (
              <div className="glass-card rounded-2xl p-5 border border-slate-200/80 dark:border-white/10 space-y-4">
                <div className="flex items-start gap-3">
                  <div className="w-10 h-10 rounded-xl bg-violet-500/15 border border-violet-500/30 flex items-center justify-center shrink-0">
                    <Clapperboard className="w-5 h-5 text-violet-500" />
                  </div>
                  <div>
                    <h3 className="text-sm font-bold text-slate-950 dark:text-white">
                      Liên kết trực tiếp Studio &amp; Tạo Video Phái Sinh
                    </h3>
                    <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                      Chuyển ý tưởng video từ dự án này thẳng sang Studio hiện có (giữ nguyên mã dự án `{detail.project.id}`) và đồng thời ghi nhận theo dõi trong Thư viện Nội dung CI-07.
                    </p>
                  </div>
                </div>
                <textarea
                  rows={3}
                  value={studioIdeaPrompt}
                  onChange={(e) => setStudioIdeaPrompt(e.target.value)}
                  placeholder={`Nhập ý tưởng tập video thuộc dự án "${detail.project.name}" để chuyển sang Studio...`}
                  className="w-full rounded-xl bg-slate-50 dark:bg-[#0c1021] border border-slate-200 dark:border-white/15 px-3.5 py-2.5 text-xs text-slate-900 dark:text-white"
                />
                <div className="flex flex-wrap justify-end gap-2">
                  <button
                    type="button"
                    disabled={!studioIdeaPrompt.trim() || !onOpenStudioWithIdea}
                    onClick={() =>
                      onOpenStudioWithIdea?.(
                        `[Project:${detail.project.id} | ${detail.project.name}] ${studioIdeaPrompt.trim()}`,
                        detail.project.name
                      )
                    }
                    className="px-4 py-2 rounded-xl bg-slate-100 dark:bg-white/10 hover:bg-slate-200 dark:hover:bg-white/15 disabled:opacity-50 text-slate-800 dark:text-slate-100 text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                  >
                    <Send className="w-3.5 h-3.5" />
                    <span>Chỉ mở Studio</span>
                  </button>
                  <button
                    type="button"
                    disabled={!studioIdeaPrompt.trim() || savingStudioItem}
                    onClick={handleTrackAndOpenStudio}
                    className="px-4 py-2 rounded-xl bg-cyan-500/18 hover:bg-cyan-500/28 border border-cyan-500/45 disabled:opacity-50 text-cyan-800 dark:text-cyan-100 text-xs font-bold flex items-center gap-1.5 transition cursor-pointer"
                  >
                    {savingStudioItem ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Clapperboard className="w-3.5 h-3.5" />
                    )}
                    <span>Lưu vào CI-07 &amp; Mở Studio ngay</span>
                  </button>
                </div>
              </div>
            )}

            {/* TAB 3: CHANNELS (PHASE 4 REAL DATA LINKED TO CI-08) */}
            {activeTab === 'channels' && (
              <div className="glass-card rounded-2xl p-5 border border-slate-200/80 dark:border-white/10 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h3 className="text-sm font-extrabold text-slate-950 dark:text-white">
                      Kênh mạng xã hội thuộc dự án ({projectAccounts.length})
                    </h3>
                    <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                      Các tài khoản YouTube / TikTok / Facebook đã kết nối OAuth 2.0 và gắn vào dự án này.
                    </p>
                  </div>
                  {onOpenSocialAccounts && (
                    <button
                      type="button"
                      onClick={onOpenSocialAccounts}
                      className="px-3.5 py-2 rounded-xl bg-indigo-500/10 dark:bg-indigo-500/15 hover:bg-indigo-500/20 dark:hover:bg-indigo-500/25 border border-indigo-400/35 text-indigo-700 dark:text-indigo-200 text-xs font-bold transition cursor-pointer"
                    >
                      Quản lý kết nối OAuth (CI-08)
                    </button>
                  )}
                </div>

                {projectAccounts.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-slate-300 dark:border-white/15 p-8 text-center space-y-2">
                    <p className="text-xs font-bold text-slate-700 dark:text-slate-200">
                      Chưa có kênh nào được gắn vào dự án &ldquo;{detail.project.name}&rdquo;.
                    </p>
                    <p className="text-[11px] text-slate-500">
                      Mở CI-08 để kết nối tài khoản qua OAuth và chọn dự án này trong cột Dự án liên kết.
                    </p>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    {projectAccounts.map((acc) => (
                      <div
                        key={acc.id}
                        className="rounded-xl p-3.5 bg-white dark:bg-[#0c1021]/80 border border-slate-200 dark:border-white/10 flex items-center justify-between gap-3"
                      >
                        <div className="min-w-0">
                          <p className="text-[11px] font-bold uppercase text-slate-500">
                            {acc.platform}
                          </p>
                          <p className="text-xs font-bold text-slate-900 dark:text-white truncate">
                            {acc.displayName}
                          </p>
                          <p className="text-[11px] text-slate-500 truncate">{acc.handle}</p>
                        </div>
                        <span
                          className={`text-[11px] font-semibold ${
                            acc.status === 'connected'
                              ? 'text-emerald-600'
                              : acc.status === 'expiring_soon'
                              ? 'text-amber-600'
                              : 'text-rose-600'
                          }`}
                        >
                          {acc.status}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* TAB 6: PUBLISHING (PHASE 4 REAL DATA LINKED TO CI-09) */}
            {activeTab === 'publishing' && (
              <div className="glass-card rounded-2xl p-5 border border-slate-200/80 dark:border-white/10 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h3 className="text-sm font-extrabold text-slate-950 dark:text-white">
                      Lịch đăng tải &amp; trạng thái xuất bản ({projectPublishJobs.length})
                    </h3>
                    <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                      Đồng bộ trực tiếp với Trung tâm Đăng tải (CI-09) kèm kiểm tra Preflight và xác nhận thủ công.
                    </p>
                  </div>
                  {onOpenPublishingCenter && (
                    <button
                      type="button"
                      onClick={onOpenPublishingCenter}
                      className="px-3.5 py-2 rounded-xl bg-indigo-500/10 dark:bg-indigo-500/15 hover:bg-indigo-500/20 dark:hover:bg-indigo-500/25 border border-indigo-400/35 text-indigo-700 dark:text-indigo-200 text-xs font-bold transition cursor-pointer"
                    >
                      Mở Trung tâm Đăng tải (CI-09)
                    </button>
                  )}
                </div>

                {projectPublishJobs.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-slate-300 dark:border-white/15 p-8 text-center space-y-2">
                    <p className="text-xs font-bold text-slate-700 dark:text-slate-200">
                      Chưa có lệnh đăng tải nào cho dự án này.
                    </p>
                    <p className="text-[11px] text-slate-500">
                      Sau khi duyệt video ở CI-07 và kết nối tài khoản ở CI-08, bạn có thể tạo lệnh đăng trong CI-09.
                    </p>
                  </div>
                ) : (
                  <div className="divide-y divide-slate-200 dark:divide-white/10 rounded-xl border border-slate-200 dark:border-white/10 overflow-hidden">
                    {projectPublishJobs.map((job) => (
                      <div
                        key={job.id}
                        className="p-3.5 flex flex-wrap items-center justify-between gap-3 bg-white dark:bg-[#0c1021]/70"
                      >
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-2 text-[11px]">
                            <span className="font-bold uppercase text-slate-500">
                              {job.platform} · {job.socialAccountName}
                            </span>
                            <span className="font-semibold text-slate-900 dark:text-white">
                              {job.publishTitle}
                            </span>
                          </div>
                          <p className="text-[11px] text-slate-500">
                            {job.scheduledAt
                              ? `Hẹn giờ: ${new Date(job.scheduledAt).toLocaleString('vi-VN')}`
                              : 'Đăng thủ công'}{' '}
                            · {job.confirmedByUser ? 'Đã xác nhận' : 'Chờ xác nhận'}
                          </p>
                        </div>
                        <span
                          className={`text-[11px] font-bold uppercase ${
                            job.status === 'published'
                              ? 'text-emerald-600'
                              : job.status === 'failed'
                              ? 'text-rose-600'
                              : 'text-amber-600'
                          }`}
                        >
                          {job.status}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* TAB 7: ANALYTICS (PHASE 5 LIVE PROJECT PERFORMANCE LINKED TO CI-10) */}
            {activeTab === 'analytics' && (
              <div className="glass-card rounded-2xl p-5 border border-slate-200/80 dark:border-white/10 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h3 className="text-sm font-extrabold text-slate-950 dark:text-white flex items-center gap-2">
                      <BarChart3 className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                      <span>Hiệu suất dự án 30 ngày gần nhất</span>
                    </h3>
                    <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                      Tổng hợp số liệu thực từ CI-10 Performance Center (API chính thức &amp; bản ghi thực tế của dự án).
                    </p>
                  </div>
                  {onOpenPerformanceCenter && (
                    <button
                      type="button"
                      onClick={() => onOpenPerformanceCenter(detail.project.id)}
                      className="px-3.5 py-2 rounded-xl bg-indigo-500/10 dark:bg-indigo-500/15 hover:bg-indigo-500/20 dark:hover:bg-indigo-500/25 border border-indigo-400/35 text-indigo-700 dark:text-indigo-200 text-xs font-bold transition cursor-pointer"
                    >
                      Mở đầy đủ trong CI-10
                    </button>
                  )}
                </div>

                {!projectPerf || projectPerf.summary.snapshotCount === 0 ? (
                  <div className="rounded-xl border border-dashed border-slate-300 dark:border-white/15 p-8 text-center space-y-2">
                    <p className="text-xs font-bold text-slate-700 dark:text-slate-200">
                      Dự án &ldquo;{detail.project.name}&rdquo; chưa có bản ghi hiệu suất thực tế trong 30 ngày qua.
                    </p>
                    <p className="text-[11px] text-slate-500">
                      Mở CI-10 để đồng bộ từ API tài khoản đã kết nối hoặc ghi nhận số liệu thực tế và chạy Performance Analyst AI.
                    </p>
                  </div>
                ) : (
                  <>
                    <div className="rounded-xl border border-slate-200 dark:border-white/10 bg-white dark:bg-[#0c1021]/80 grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x divide-slate-200 dark:divide-white/10">
                      <div className="p-3.5">
                        <div className="text-[11px] text-slate-500 font-semibold">Tổng lượt xem</div>
                        <div className="text-lg font-extrabold font-mono tabular-nums text-slate-950 dark:text-white mt-0.5">
                          {projectPerf.summary.totalViews.toLocaleString('vi-VN')}
                        </div>
                      </div>
                      <div className="p-3.5">
                        <div className="text-[11px] text-slate-500 font-semibold">Tỷ lệ tương tác</div>
                        <div className="text-lg font-extrabold font-mono tabular-nums text-slate-950 dark:text-white mt-0.5">
                          {projectPerf.summary.engagementRatePct.toFixed(2)}%
                        </div>
                      </div>
                      <div className="p-3.5">
                        <div className="text-[11px] text-slate-500 font-semibold">Giữ chân TB</div>
                        <div className="text-lg font-extrabold font-mono tabular-nums text-slate-950 dark:text-white mt-0.5">
                          {projectPerf.summary.avgRetentionPct !== null
                            ? `${projectPerf.summary.avgRetentionPct}%`
                            : '—'}
                        </div>
                      </div>
                      <div className="p-3.5">
                        <div className="text-[11px] text-slate-500 font-semibold">Doanh thu thực tế</div>
                        <div className="text-lg font-extrabold font-mono tabular-nums text-emerald-700 dark:text-emerald-400 mt-0.5">
                          ${projectPerf.summary.totalRevenueUsd.toFixed(2)}
                        </div>
                      </div>
                    </div>

                    {projectPerf.timeSeries.length > 0 && (
                      <div className="rounded-xl border border-slate-200 dark:border-white/10 bg-white dark:bg-[#0c1021]/80 p-3.5 space-y-2">
                        <div className="text-xs font-bold text-slate-800 dark:text-slate-100">
                          Biểu đồ lượt xem theo ngày ({projectPerf.timeSeries.length} mốc)
                        </div>
                        <div className="flex items-end gap-1.5 h-24 pt-2">
                          {(() => {
                            const maxV = Math.max(1, ...projectPerf.timeSeries.map((pt) => pt.views));
                            return projectPerf.timeSeries.slice(-14).map((pt) => {
                              const pct = Math.max(6, Math.round((pt.views / maxV) * 100));
                              return (
                                <div
                                  key={pt.date}
                                  className="flex-1 flex flex-col items-center justify-end gap-1 h-full"
                                  title={`${pt.date}: ${pt.views.toLocaleString('vi-VN')} lượt xem`}
                                >
                                  <div
                                    className="w-full max-w-[28px] rounded-t bg-gradient-to-t from-violet-600 to-blue-500"
                                    style={{ height: `${pct}%` }}
                                  />
                                  <span className="text-[9px] font-mono text-slate-400 truncate">
                                    {pt.date.slice(5)}
                                  </span>
                                </div>
                              );
                            });
                          })()}
                        </div>
                      </div>
                    )}

                    {projectPerf.anomalies.length > 0 && (
                      <div className="rounded-xl border border-amber-200 dark:border-amber-500/30 bg-amber-50/60 dark:bg-amber-500/10 p-3.5 space-y-1.5">
                        <div className="text-xs font-bold text-amber-800 dark:text-amber-300">
                          Cảnh báo &amp; tín hiệu nổi bật ({projectPerf.anomalies.length})
                        </div>
                        {projectPerf.anomalies.slice(0, 3).map((a) => (
                          <p key={a.id} className="text-xs text-slate-700 dark:text-slate-200">
                            <span className="font-semibold">{a.title}:</span> {a.detail}
                          </p>
                        ))}
                      </div>
                    )}

                    <div className="divide-y divide-slate-200 dark:divide-white/10 rounded-xl border border-slate-200 dark:border-white/10 overflow-hidden">
                      {projectPerf.snapshots.slice(0, 8).map((snap) => (
                        <div
                          key={snap.id}
                          className="p-3 flex flex-wrap items-center justify-between gap-2 bg-white dark:bg-[#0c1021]/70 text-xs"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="font-semibold text-slate-900 dark:text-white truncate">
                              {snap.title}
                            </div>
                            <div className="text-[11px] text-slate-500 font-mono">
                              {snap.snapshotDate} · {snap.platform.toUpperCase()} ·{' '}
                              {snap.dataSource === 'official_api' ? 'API chính thức' : 'Nhập thực tế'}
                            </div>
                          </div>
                          <div className="font-mono tabular-nums text-right">
                            <div className="font-bold text-slate-900 dark:text-white">
                              {snap.views.toLocaleString('vi-VN')} views
                            </div>
                            <div className="text-[11px] text-slate-500">
                              {snap.avgRetentionPct !== null ? `Giữ chân ${snap.avgRetentionPct}%` : 'Chưa đo giữ chân'} · ${snap.actualRevenueUsd.toFixed(2)}
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  </>
                )}
              </div>
            )}
          </>
        )}
      </div>
    );
  }

  // ---- PROJECT LIST VIEW ----
  return (
    <div className="space-y-4">
      <div className="glass-card rounded-2xl p-4 sm:p-5 border border-slate-200/80 dark:border-white/10 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-extrabold text-slate-950 dark:text-white flex items-center gap-2">
            <FolderKanban className="w-4 h-4 text-violet-500" />
            <span>Quản lý Dự án Xây dựng Kênh (CI-05)</span>
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            Mỗi dự án có hồ sơ độc lập, 7 tab vận hành, chiến lược theo phiên bản có duyệt và trí nhớ AI 4 tầng.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setShowCreateForm((v) => !v)}
          className="px-4 py-2 rounded-xl bg-cyan-500/18 hover:bg-cyan-500/28 border border-cyan-500/45 text-cyan-800 dark:text-cyan-100 font-bold text-xs transition flex items-center gap-1.5 cursor-pointer"
        >
          {showCreateForm ? <X className="w-3.5 h-3.5" /> : <Plus className="w-3.5 h-3.5" />}
          <span>{showCreateForm ? 'Đóng biểu mẫu' : 'Tạo dự án mới'}</span>
        </button>
      </div>

      {/* Create Form */}
      {showCreateForm && (
        <form
          onSubmit={handleCreateProject}
          className="glass-card rounded-2xl p-5 border border-violet-500/35 space-y-4"
        >
          <h3 className="text-sm font-bold text-slate-950 dark:text-white">
            Khởi tạo Dự án Kênh mới
          </h3>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                Tên dự án *
              </label>
              <input
                type="text"
                required
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="VD: Kênh Review Đồ Gia Dụng Thông Minh VN"
                className="w-full rounded-xl bg-slate-50 dark:bg-[#0c1021] border border-slate-200 dark:border-white/15 px-3 py-2 text-xs text-slate-900 dark:text-white"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                Ngách nội dung / Chủ đề chính
              </label>
              <input
                type="text"
                value={newNiche}
                onChange={(e) => setNewNiche(e.target.value)}
                placeholder="VD: Mẹo nhà bếp, Review gia dụng, Tài chính cá nhân..."
                className="w-full rounded-xl bg-slate-50 dark:bg-[#0c1021] border border-slate-200 dark:border-white/15 px-3 py-2 text-xs text-slate-900 dark:text-white"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                Thị trường mục tiêu
              </label>
              <input
                type="text"
                value={newMarket}
                onChange={(e) => setNewMarket(e.target.value)}
                placeholder="Việt Nam, Mỹ, Nhật Bản..."
                className="w-full rounded-xl bg-slate-50 dark:bg-[#0c1021] border border-slate-200 dark:border-white/15 px-3 py-2 text-xs text-slate-900 dark:text-white"
              />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Ngôn ngữ chính
                </label>
                <input
                  type="text"
                  value={newLang}
                  onChange={(e) => setNewLang(e.target.value)}
                  className="w-full rounded-xl bg-slate-50 dark:bg-[#0c1021] border border-slate-200 dark:border-white/15 px-3 py-2 text-xs text-slate-900 dark:text-white"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Ngân sách/tháng (USD)
                </label>
                <input
                  type="number"
                  min={0}
                  value={newBudget}
                  onChange={(e) => setNewBudget(Number(e.target.value))}
                  className="w-full rounded-xl bg-slate-50 dark:bg-[#0c1021] border border-slate-200 dark:border-white/15 px-3 py-2 text-xs text-slate-900 dark:text-white"
                />
              </div>
            </div>
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5">
              Nền tảng triển khai
            </label>
            <div className="flex flex-wrap gap-2">
              {PLATFORM_OPTIONS.map((p) => {
                const active = newPlatforms.includes(p.id);
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => toggleNewPlatform(p.id)}
                    className={`px-3.5 py-1.5 rounded-xl text-xs font-bold border transition cursor-pointer flex items-center gap-1.5 ${
                      active
                        ? 'bg-cyan-500/15 border-cyan-500/45 text-cyan-700 dark:text-cyan-200'
                        : 'bg-slate-100/80 dark:bg-[#0c1021]/90 text-slate-600 dark:text-slate-400 border-slate-200 dark:border-slate-400/20 hover:border-slate-300 dark:hover:border-slate-400/35'
                    }`}
                  >
                    {active && <CheckCircle2 className="w-3.5 h-3.5" />}
                    <span>{p.label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                Mục tiêu tăng trưởng &amp; kiếm tiền
              </label>
              <textarea
                rows={2}
                value={newGoals}
                onChange={(e) => setNewGoals(e.target.value)}
                placeholder="VD: Đạt 10.000 sub trong 90 ngày, mở kiếm tiền AdSense & Affiliate..."
                className="w-full rounded-xl bg-slate-50 dark:bg-[#0c1021] border border-slate-200 dark:border-white/15 px-3 py-2 text-xs text-slate-900 dark:text-white"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                Mô tả thêm
              </label>
              <textarea
                rows={2}
                value={newDesc}
                onChange={(e) => setNewDesc(e.target.value)}
                placeholder="Đặc thù sản xuất, đội ngũ, nguồn video tham khảo..."
                className="w-full rounded-xl bg-slate-50 dark:bg-[#0c1021] border border-slate-200 dark:border-white/15 px-3 py-2 text-xs text-slate-900 dark:text-white"
              />
            </div>
          </div>

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowCreateForm(false)}
              className="px-4 py-2 rounded-xl bg-slate-100 dark:bg-white/5 text-xs font-semibold text-slate-600 dark:text-slate-300 cursor-pointer"
            >
              Hủy
            </button>
            <button
              type="submit"
              disabled={creating || !newName.trim()}
              className="px-5 py-2 rounded-xl bg-cyan-500/18 hover:bg-cyan-500/28 border border-cyan-500/45 disabled:opacity-50 text-cyan-800 dark:text-cyan-100 text-xs font-bold transition cursor-pointer"
            >
              {creating ? 'Đang khởi tạo...' : 'Tạo dự án'}
            </button>
          </div>
        </form>
      )}

      {/* Search & Filter Bar */}
      <div className="flex flex-wrap items-center gap-2.5">
        <div className="flex items-center gap-2 flex-1 min-w-[220px] rounded-xl bg-white dark:bg-[#0c1021] border border-slate-200 dark:border-white/15 px-3 py-2">
          <Search className="w-3.5 h-3.5 text-slate-400" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value);
              setPage(1);
            }}
            placeholder="Tìm dự án theo tên, ngách, thị trường..."
            className="w-full bg-transparent text-xs text-slate-900 dark:text-white focus:outline-none"
          />
        </div>
        <select
          value={statusFilter}
          onChange={(e) => {
            setStatusFilter(e.target.value);
            setPage(1);
          }}
          className="rounded-xl bg-white dark:bg-[#0c1021] border border-slate-200 dark:border-white/15 px-3 py-2 text-xs font-semibold"
        >
          <option value="all">Tất cả trạng thái</option>
          <option value="planning">Đang lập kế hoạch</option>
          <option value="active">Đang vận hành</option>
          <option value="paused">Tạm dừng</option>
        </select>
        <select
          value={platformFilter}
          onChange={(e) => {
            setPlatformFilter(e.target.value);
            setPage(1);
          }}
          className="rounded-xl bg-white dark:bg-[#0c1021] border border-slate-200 dark:border-white/15 px-3 py-2 text-xs font-semibold"
        >
          <option value="all">Mọi nền tảng</option>
          <option value="youtube">YouTube</option>
          <option value="tiktok">TikTok</option>
          <option value="facebook">Facebook</option>
        </select>
      </div>

      {errorMsg && (
        <div className="rounded-xl p-3 bg-rose-500/10 border border-rose-500/30 text-rose-700 dark:text-rose-300 text-xs flex items-center gap-2">
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {/* Project Cards */}
      {loadingList ? (
        <div className="glass-card rounded-2xl p-10 text-center">
          <Loader2 className="w-6 h-6 animate-spin text-violet-500 mx-auto" />
        </div>
      ) : projects.length === 0 ? (
        <div className="glass-card rounded-2xl p-10 border border-slate-200/80 dark:border-white/10 text-center space-y-2">
          <FolderKanban className="w-8 h-8 text-violet-500 mx-auto" />
          <div className="text-sm font-bold text-slate-900 dark:text-white">
            Chưa có dự án kênh nào
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Bấm &quot;Tạo dự án mới&quot; để khởi tạo dự án đầu tiên và kích hoạt trí nhớ AI riêng biệt.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
          {projects.map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => {
                setSelectedProjectId(p.id);
                setActiveTab('overview');
              }}
              className="glass-card rounded-2xl p-4 border border-slate-200/80 dark:border-white/10 hover:border-violet-500/50 transition text-left cursor-pointer flex flex-col justify-between gap-3"
            >
              <div className="space-y-2">
                <div className="flex items-start justify-between gap-2">
                  <h3 className="text-sm font-extrabold text-slate-950 dark:text-white line-clamp-2">
                    {p.name}
                  </h3>
                  <span className="text-[10px] font-bold uppercase px-2 py-0.5 rounded bg-blue-500/15 text-blue-700 dark:text-blue-300 shrink-0">
                    {p.status}
                  </span>
                </div>
                <p className="text-xs text-slate-500 dark:text-slate-400 line-clamp-2">
                  {p.niche || p.description || 'Chưa có mô tả ngách nội dung.'}
                </p>
              </div>
              <div className="pt-2 border-t border-slate-200/70 dark:border-white/10 flex flex-wrap items-center justify-between gap-2 text-[11px]">
                <span className="flex items-center gap-1 text-slate-600 dark:text-slate-300 font-medium">
                  <Globe className="w-3 h-3 text-blue-500" />
                  {p.targetMarket}
                </span>
                <div className="flex items-center gap-1">
                  {p.platforms.map((pl) => (
                    <span
                      key={pl}
                      className="px-1.5 py-0.5 rounded bg-slate-200/80 dark:bg-white/10 text-[10px] font-bold uppercase text-slate-700 dark:text-slate-200"
                    >
                      {pl}
                    </span>
                  ))}
                </div>
              </div>
            </button>
          ))}
        </div>
      )}

      {totalPages > 1 && (
        <div className="flex items-center justify-center gap-2 pt-2">
          <button
            type="button"
            disabled={page <= 1}
            onClick={() => setPage((p) => Math.max(1, p - 1))}
            className="px-3 py-1.5 rounded-lg bg-slate-100 dark:bg-white/5 text-xs font-semibold disabled:opacity-40 cursor-pointer"
          >
            Trang trước
          </button>
          <span className="text-xs font-mono text-slate-500">
            {page} / {totalPages}
          </span>
          <button
            type="button"
            disabled={page >= totalPages}
            onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
            className="px-3 py-1.5 rounded-lg bg-slate-100 dark:bg-white/5 text-xs font-semibold disabled:opacity-40 cursor-pointer"
          >
            Trang sau
          </button>
        </div>
      )}
    </div>
  );
};
