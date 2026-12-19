import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  BarChart3,
  BookOpen,
  Bot,
  Compass,
  Download,
  Film,
  FolderKanban,
  Globe,
  LayoutDashboard,
  Radar,
  Radio,
  SearchCheck,
  Send,
  Settings,
  SlidersHorizontal,
} from 'lucide-react';
import {
  CI_MENU_ITEMS,
  type CiContentItem,
  type CiDashboardOverview,
  type CiScreenId,
} from '../../types/channelIntelligence';
import type {
  BatchLocalizationConfig,
  CustomLogoConfig,
  OutputFormat,
  QueueVideoItem,
  VideoTransformConfig,
  WatermarkMode,
} from '../../types/bilibili';
import {
  ciApiFetch,
  fetchCiDashboard,
  hydrateCiProjectsFromFirestore,
} from '../../lib/channelIntelligenceDb';
import { onFirebaseUserChanged } from '../../lib/firebaseFirestore';
import { DashboardView } from './DashboardView';
import { MarketResearchView } from './MarketResearchView';
import { ChannelAnalyzerView } from './ChannelAnalyzerView';
import { TopicDiscoveryView } from './TopicDiscoveryView';
import { ProjectsView } from './ProjectsView';
import { ReferenceLibraryView } from './ReferenceLibraryView';
import { ContentLibraryView } from './ContentLibraryView';
import { SocialAccountsView } from './SocialAccountsView';
import { PublishingCenterView } from './PublishingCenterView';
import { PerformanceCenterView } from './PerformanceCenterView';
import { AiControlCenterView } from './AiControlCenterView';
import { CiSettingsView } from './CiSettingsView';

export interface CiBatchDownloadBridge {
  queueItems: QueueVideoItem[];
  isInspecting: boolean;
  globalQn: number;
  globalFormat: OutputFormat;
  globalWatermark: WatermarkMode;
  concurrency: number;
  autoSave: boolean;
  folderName: string;
  subfolderName: string;
  folderNotice: string;
  customLogo: CustomLogoConfig;
  videoTransform: VideoTransformConfig;
  batchLocalization: BatchLocalizationConfig;
  onChangeQn: (qn: number) => void;
  onChangeFormat: (fmt: OutputFormat) => void;
  onChangeWatermark: (wm: WatermarkMode) => void;
  onChangeConcurrency: (n: number) => void;
  onToggleAutoSave: (val: boolean) => void;
  onChangeSubfolder: (name: string) => void;
  onPickFolder: () => void;
  onClearFolder: () => void;
  onOpenLogoModal: () => void;
  onToggleCustomLogo: () => void;
  onChangeVideoTransform: (cfg: VideoTransformConfig) => void;
  onResetTransform: () => void;
  onChangeBatchLocalization: (cfg: BatchLocalizationConfig) => void;
  onToggleLocalization: () => void;
  onBatchDownloadUrls: (
    urls: string[],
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
  ) => Promise<{ addedCount: number; errorCount: number }>;
  onOpenCiRe?: (payload: {
    projectId?: string | null;
    jobId?: string | null;
    contentId?: string | null;
    title?: string;
  }) => void;
  onStartSingle: (id: string) => void;
  onPauseItem: (id: string) => void;
  onResumeItem: (id: string) => void;
  onOpenDownloadTab: () => void;
}

interface ChannelIntelligenceWorkspaceProps {
  onOpenGlobalSettings: () => void;
  onOpenStudioWithIdea: (ideaPrompt: string, projectName: string) => void;
  batchDownloadBridge?: CiBatchDownloadBridge;
  externalNavRequest?: {
    screen: CiScreenId;
    projectId?: string | null;
    contentId?: string | null;
    nonce: number;
  } | null;
  onClearExternalNav?: () => void;
}

type CiNavGroupId = 'workspace' | 'research' | 'publish' | 'analytics';

interface CiNavGroup {
  id: CiNavGroupId;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  screens: CiScreenId[];
}

const CI_NAV_GROUPS: CiNavGroup[] = [
  {
    id: 'workspace',
    label: 'Tổng quan & Dự án',
    icon: LayoutDashboard,
    screens: ['CI-01', 'CI-05'],
  },
  {
    id: 'research',
    label: 'Nghiên cứu & Kênh',
    icon: SearchCheck,
    screens: ['CI-03', 'CI-02', 'CI-04', 'CI-06'],
  },
  {
    id: 'publish',
    label: 'Nội dung & Đăng tải',
    icon: Send,
    screens: ['CI-07', 'CI-08', 'CI-09'],
  },
  {
    id: 'analytics',
    label: 'Hiệu suất & Điều phối',
    icon: BarChart3,
    screens: ['CI-10', 'CI-11', 'CI-12'],
  },
];

function getScreenIcon(id: CiScreenId) {
  switch (id) {
    case 'CI-01':
      return LayoutDashboard;
    case 'CI-02':
      return Globe;
    case 'CI-03':
      return SearchCheck;
    case 'CI-04':
      return Compass;
    case 'CI-05':
      return FolderKanban;
    case 'CI-06':
      return BookOpen;
    case 'CI-07':
      return Film;
    case 'CI-08':
      return Radio;
    case 'CI-09':
      return Send;
    case 'CI-10':
      return BarChart3;
    case 'CI-11':
      return Bot;
    case 'CI-12':
      return Settings;
  }
}

export const ChannelIntelligenceWorkspace: React.FC<ChannelIntelligenceWorkspaceProps> = ({
  onOpenGlobalSettings,
  onOpenStudioWithIdea,
  batchDownloadBridge,
  externalNavRequest,
  onClearExternalNav,
}) => {
  const [activeScreen, setActiveScreen] = useState<CiScreenId>('CI-01');
  const [mountedScreens, setMountedScreens] = useState<Partial<Record<CiScreenId, boolean>>>({
    'CI-01': true,
  });
  const [overview, setOverview] = useState<CiDashboardOverview | null>(null);
  const [loadingOverview, setLoadingOverview] = useState(false);
  const [pendingProjectId, setPendingProjectId] = useState<string | null>(null);
  const [pendingChannelId, setPendingChannelId] = useState<string | null>(null);
  const [pendingPerfProjectId, setPendingPerfProjectId] = useState<string | null>(null);
  const [pendingContentTarget, setPendingContentTarget] = useState<{
    projectId?: string;
    contentId?: string;
  } | null>(null);
  const [recentIngested, setRecentIngested] = useState<{
    count: number;
    lastItem: CiContentItem;
  } | null>(null);
  const [tickingScheduler, setTickingScheduler] = useState(false);

  useEffect(() => {
    setMountedScreens((prev) => (prev[activeScreen] ? prev : { ...prev, [activeScreen]: true }));
    if (activeScreen === 'CI-07') {
      setRecentIngested(null);
    }
  }, [activeScreen]);

  useEffect(() => {
    if (!externalNavRequest) return;
    if (externalNavRequest.screen === 'CI-07') {
      setPendingContentTarget({
        projectId: externalNavRequest.projectId || undefined,
        contentId: externalNavRequest.contentId || undefined,
      });
    } else if (externalNavRequest.screen === 'CI-05' && externalNavRequest.projectId) {
      setPendingProjectId(externalNavRequest.projectId);
    }
    setActiveScreen(externalNavRequest.screen);
    onClearExternalNav?.();
  }, [externalNavRequest, onClearExternalNav]);

  const clearPendingProject = useCallback(() => setPendingProjectId(null), []);
  const clearPendingChannel = useCallback(() => setPendingChannelId(null), []);
  const clearPendingPerfProject = useCallback(() => setPendingPerfProjectId(null), []);
  const clearPendingContentTarget = useCallback(() => setPendingContentTarget(null), []);
  const handleOpenSocialAccounts = useCallback(() => setActiveScreen('CI-08'), []);
  const handleOpenPublishingCenter = useCallback(() => setActiveScreen('CI-09'), []);
  const handleNavigateReferenceLibrary = useCallback(() => setActiveScreen('CI-06'), []);

  const loadDashboard = useCallback(async () => {
    setLoadingOverview(true);
    try {
      const data = await fetchCiDashboard();
      setOverview(data);
    } catch {
      // handled in sub-views
    } finally {
      setLoadingOverview(false);
    }
  }, []);

  useEffect(() => {
    loadDashboard();
  }, [loadDashboard]);

  // Automatically hydrate Firestore projects when user is signed in to Firebase
  useEffect(() => {
    const unsub = onFirebaseUserChanged((user) => {
      if (user && user.emailVerified) {
        void hydrateCiProjectsFromFirestore()
          .then(() => loadDashboard())
          .catch(() => {});
      }
    });
    return unsub;
  }, [loadDashboard]);

  const handleOpenProject = useCallback((projectId: string) => {
    setPendingProjectId(projectId);
    setActiveScreen('CI-05');
  }, []);

  const handleOpenChannelInAnalyzer = useCallback((channelId: string) => {
    setPendingChannelId(channelId);
    setActiveScreen('CI-03');
  }, []);

  const handleOpenContentLibrary = useCallback((projectId?: string | null, contentId?: string | null) => {
    setPendingContentTarget({
      projectId: projectId || undefined,
      contentId: contentId || undefined,
    });
    setActiveScreen('CI-07');
  }, []);

  const handleOpenPerformanceCenter = useCallback((projectId: string) => {
    setPendingPerfProjectId(projectId);
    setActiveScreen('CI-10');
  }, []);

  const handleRunSchedulerTick = useCallback(async () => {
    setTickingScheduler(true);
    try {
      await ciApiFetch('/scheduler/tick', { method: 'POST' });
      window.dispatchEvent(new CustomEvent('ci:publish-jobs-changed'));
      await loadDashboard();
    } finally {
      setTickingScheduler(false);
    }
  }, [loadDashboard]);

  useEffect(() => {
    const onIngested = (evt: Event) => {
      const detail = (evt as CustomEvent<CiContentItem | undefined>).detail;
      if (detail && detail.id) {
        setRecentIngested((prev) => ({
          count: (prev?.count || 0) + 1,
          lastItem: detail,
        }));
      }
      void loadDashboard();
    };
    window.addEventListener('ci:content-ingested', onIngested);
    return () => window.removeEventListener('ci:content-ingested', onIngested);
  }, [loadDashboard]);

  const activeGroup = useMemo(
    () => CI_NAV_GROUPS.find((g) => g.screens.includes(activeScreen)) || CI_NAV_GROUPS[0],
    [activeScreen]
  );

  const activeMeta = useMemo(
    () => CI_MENU_ITEMS.find((m) => m.id === activeScreen) || CI_MENU_ITEMS[0],
    [activeScreen]
  );

  const activeDownloadCount = useMemo(() => {
    const list = batchDownloadBridge?.queueItems || [];
    return list.filter(
      (i) => i.status === 'queued' || i.status === 'downloading' || i.status === 'processing'
    ).length;
  }, [batchDownloadBridge?.queueItems]);

  const handleSelectGroup = (group: CiNavGroup) => {
    if (!group.screens.includes(activeScreen)) {
      setActiveScreen(group.screens[0]);
    }
  };

  return (
    <div className="space-y-4">
      {/* Unified GaConPro Navigation Shell (Clean 2-Tier: 4 Workflow Groups -> 2-4 Sub-Tabs) */}
      <div className="glass-card rounded-2xl border border-slate-200/80 dark:border-slate-400/15 overflow-hidden">
        {/* Tier 1: Compact Identity + 4 Workflow Pillar Tabs */}
        <div className="px-4 py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-violet-500/15 border border-violet-400/35 flex items-center justify-center shrink-0">
              <Radar className="w-4 h-4 text-violet-600 dark:text-violet-300" />
            </div>
            <div className="min-w-0">
              <h1 className="font-display font-bold text-base tracking-tight text-slate-900 dark:text-white truncate">
                Trung tâm chỉ huy sáng tạo AI
              </h1>
              <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                {activeMeta.shortLabel} · {activeMeta.description}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {CI_NAV_GROUPS.map((group) => {
              const Icon = group.icon;
              const isGroupActive = activeGroup.id === group.id;
              return (
                <button
                  key={group.id}
                  type="button"
                  onClick={() => handleSelectGroup(group)}
                  className={`px-3 py-2 rounded-xl text-xs font-semibold transition flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0 border ${
                    isGroupActive
                      ? 'bg-white dark:bg-[#192244] text-slate-900 dark:text-white border-slate-200 dark:border-violet-400/35 shadow-sm'
                      : 'bg-transparent text-slate-600 dark:text-slate-300 border-transparent hover:bg-slate-100/80 dark:hover:bg-white/5'
                  }`}
                >
                  <Icon
                    className={`w-3.5 h-3.5 shrink-0 ${
                      isGroupActive
                        ? 'text-cyan-600 dark:text-cyan-300'
                        : 'text-slate-400 dark:text-slate-400'
                    }`}
                  />
                  <span>{group.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Tier 2: Focused Sub-Navigation for Active Workflow Group */}
        <div className="px-4 py-2 bg-slate-50/80 dark:bg-white/[0.02] border-t border-slate-200/70 dark:border-slate-400/10 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1 overflow-x-auto">
            {activeGroup.screens.map((screenId) => {
              const meta = CI_MENU_ITEMS.find((m) => m.id === screenId);
              if (!meta) return null;
              const Icon = getScreenIcon(screenId);
              const isActive = activeScreen === screenId;

              let counter: number | null = null;
              if (screenId === 'CI-05' && overview?.counts.projects) {
                counter = overview.counts.projects;
              } else if (screenId === 'CI-08' && overview?.counts.connectedChannels) {
                counter = overview.counts.connectedChannels;
              } else if (screenId === 'CI-09' && overview?.counts.pendingApprovalVideos) {
                counter = overview.counts.pendingApprovalVideos;
              } else if (screenId === 'CI-11' && overview?.counts.pendingStrategyRecommendations) {
                counter = overview.counts.pendingStrategyRecommendations;
              }

              return (
                <button
                  key={screenId}
                  type="button"
                  onClick={() => setActiveScreen(screenId)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0 border ${
                    isActive
                      ? 'bg-white dark:bg-[#192244] text-slate-900 dark:text-white border-slate-200 dark:border-cyan-400/35 shadow-sm'
                      : 'border-transparent text-slate-600 dark:text-slate-300 hover:bg-slate-200/60 dark:hover:bg-white/8 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  <Icon
                    className={`w-3.5 h-3.5 shrink-0 ${
                      isActive ? 'text-cyan-600 dark:text-cyan-300' : 'text-slate-400 dark:text-slate-400'
                    }`}
                  />
                  <span>{meta.shortLabel}</span>
                  {counter !== null && counter > 0 && (
                    <span
                      className={`font-mono text-[11px] tabular-nums ml-0.5 ${
                        isActive ? 'text-cyan-600 dark:text-cyan-300' : 'text-slate-400 dark:text-slate-400'
                      }`}
                    >
                      ({counter})
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-2">
            {batchDownloadBridge && activeDownloadCount > 0 && (
              <button
                type="button"
                onClick={batchDownloadBridge.onOpenDownloadTab}
                className="px-2.5 py-1 rounded-lg text-xs font-semibold text-cyan-700 dark:text-cyan-300 bg-cyan-500/10 hover:bg-cyan-500/20 border border-cyan-500/25 flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
              >
                <Download className="w-3.5 h-3.5" />
                <span className="tabular-nums">Đang tải {activeDownloadCount} video</span>
              </button>
            )}
            <button
              type="button"
              onClick={onOpenGlobalSettings}
              className="px-2.5 py-1 rounded-lg text-xs font-medium text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white hover:bg-slate-200/60 dark:hover:bg-white/5 flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
              title="Mở cấu hình chung GaConPro (Cookie, Gemini API, Thư mục xuất)"
            >
              <SlidersHorizontal className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Cấu hình chung</span>
            </button>
          </div>
        </div>
      </div>

      {/* Live Notification Banner when batch-downloaded videos finish analyzing into CI-07 */}
      {recentIngested && activeScreen !== 'CI-07' && (
        <div className="rounded-2xl bg-emerald-500/12 border border-emerald-500/35 px-4 py-2.5 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2 text-xs text-emerald-900 dark:text-emerald-100 min-w-0">
            <Film className="w-4 h-4 text-emerald-600 dark:text-emerald-300 shrink-0" />
            <span className="truncate">
              Đã tự động phân tích &amp; lưu <strong>{recentIngested.count} video</strong> vào{' '}
              <strong>CI-07 · Nội dung &amp; Sản xuất</strong> (mới nhất:{' '}
              <span className="font-semibold">{recentIngested.lastItem.title}</span>)
            </span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() =>
                handleOpenContentLibrary(
                  recentIngested.lastItem.projectId || null,
                  recentIngested.lastItem.id
                )
              }
              className="px-3 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold inline-flex items-center gap-1.5 transition cursor-pointer"
            >
              <Send className="w-3.5 h-3.5" />
              <span>Mở CI-07 để sửa &amp; đăng ngay</span>
            </button>
            <button
              type="button"
              onClick={() => setRecentIngested(null)}
              className="text-xs text-slate-500 hover:text-slate-800 dark:hover:text-white px-1.5 py-1 cursor-pointer"
            >
              Ẩn
            </button>
          </div>
        </div>
      )}

      {/* Active Screen Viewport (Lazy-mount + CSS hidden so incomplete tasks keep running across tab switches) */}
      {mountedScreens['CI-01'] && (
        <div className={activeScreen === 'CI-01' ? 'block' : 'hidden'}>
          <DashboardView
            overview={overview}
            loading={loadingOverview}
            onRefresh={loadDashboard}
            onNavigate={setActiveScreen}
            onOpenProject={handleOpenProject}
            onRunSchedulerTick={handleRunSchedulerTick}
            isTickingScheduler={tickingScheduler}
          />
        </div>
      )}

      {mountedScreens['CI-02'] && (
        <div className={activeScreen === 'CI-02' ? 'block' : 'hidden'}>
          <MarketResearchView
            onDataChanged={loadDashboard}
            onNavigateReferenceLibrary={handleNavigateReferenceLibrary}
          />
        </div>
      )}

      {mountedScreens['CI-03'] && (
        <div className={activeScreen === 'CI-03' ? 'block' : 'hidden'}>
          <ChannelAnalyzerView
            initialChannelId={pendingChannelId}
            onClearInitialChannel={clearPendingChannel}
            onOpenStudioWithIdea={onOpenStudioWithIdea}
            onOpenContentLibrary={handleOpenContentLibrary}
            onDataChanged={loadDashboard}
            batchDownloadBridge={batchDownloadBridge}
          />
        </div>
      )}

      {mountedScreens['CI-04'] && (
        <div className={activeScreen === 'CI-04' ? 'block' : 'hidden'}>
          <TopicDiscoveryView
            onOpenProject={handleOpenProject}
            onOpenStudioWithIdea={onOpenStudioWithIdea}
            onDataChanged={loadDashboard}
          />
        </div>
      )}

      {mountedScreens['CI-05'] && (
        <div className={activeScreen === 'CI-05' ? 'block' : 'hidden'}>
          <ProjectsView
            initialProjectId={pendingProjectId}
            onClearInitialProject={clearPendingProject}
            onOpenStudioWithIdea={onOpenStudioWithIdea}
            onOpenContentLibrary={handleOpenContentLibrary}
            onOpenSocialAccounts={handleOpenSocialAccounts}
            onOpenPublishingCenter={handleOpenPublishingCenter}
            onOpenPerformanceCenter={handleOpenPerformanceCenter}
            onProjectsMutated={loadDashboard}
          />
        </div>
      )}

      {mountedScreens['CI-06'] && (
        <div className={activeScreen === 'CI-06' ? 'block' : 'hidden'}>
          <ReferenceLibraryView
            onOpenChannelInAnalyzer={handleOpenChannelInAnalyzer}
            onOpenStudioWithIdea={onOpenStudioWithIdea}
            onDataChanged={loadDashboard}
          />
        </div>
      )}

      {mountedScreens['CI-07'] && (
        <div className={activeScreen === 'CI-07' ? 'block' : 'hidden'}>
          <ContentLibraryView
            isActive={activeScreen === 'CI-07'}
            initialProjectId={pendingContentTarget?.projectId || null}
            initialContentId={pendingContentTarget?.contentId || null}
            onClearInitialTarget={clearPendingContentTarget}
            onOpenStudioWithIdea={onOpenStudioWithIdea}
            onOpenPublishingCenter={handleOpenPublishingCenter}
            onDataChanged={loadDashboard}
          />
        </div>
      )}

      {mountedScreens['CI-08'] && (
        <div className={activeScreen === 'CI-08' ? 'block' : 'hidden'}>
          <SocialAccountsView
            onNavigateScreen={setActiveScreen}
            onDataChanged={loadDashboard}
          />
        </div>
      )}

      {mountedScreens['CI-09'] && (
        <div className={activeScreen === 'CI-09' ? 'block' : 'hidden'}>
          <PublishingCenterView
            isActive={activeScreen === 'CI-09'}
            onNavigateScreen={setActiveScreen}
            onOpenContentLibrary={handleOpenContentLibrary}
            onDataChanged={loadDashboard}
          />
        </div>
      )}

      {mountedScreens['CI-10'] && (
        <div className={activeScreen === 'CI-10' ? 'block' : 'hidden'}>
          <PerformanceCenterView
            isActive={activeScreen === 'CI-10'}
            initialProjectId={pendingPerfProjectId}
            onClearInitialProject={clearPendingPerfProject}
            onNavigateScreen={setActiveScreen}
            onDataChanged={loadDashboard}
            batchDownloadBridge={batchDownloadBridge}
          />
        </div>
      )}

      {mountedScreens['CI-11'] && (
        <div className={activeScreen === 'CI-11' ? 'block' : 'hidden'}>
          <AiControlCenterView
            isActive={activeScreen === 'CI-11'}
            onOpenGlobalSettings={onOpenGlobalSettings}
            onDataChanged={loadDashboard}
          />
        </div>
      )}

      {mountedScreens['CI-12'] && (
        <div className={activeScreen === 'CI-12' ? 'block' : 'hidden'}>
          <CiSettingsView
            onOpenGlobalSettings={onOpenGlobalSettings}
            onSynced={loadDashboard}
          />
        </div>
      )}
    </div>
  );
};
