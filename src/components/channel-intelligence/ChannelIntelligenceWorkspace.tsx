import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  BarChart3,
  BookOpen,
  Bot,
  Compass,
  Film,
  FolderKanban,
  Globe,
  LayoutDashboard,
  Radio,
  SearchCheck,
  Send,
  Settings,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import {
  CI_MENU_ITEMS,
  type CiDashboardOverview,
  type CiScreenId,
} from '../../types/channelIntelligence';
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
import { AiControlCenterView } from './AiControlCenterView';
import { CiSettingsView } from './CiSettingsView';

interface ChannelIntelligenceWorkspaceProps {
  onOpenGlobalSettings: () => void;
  onOpenStudioWithIdea: (ideaPrompt: string, projectName: string) => void;
}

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
}) => {
  const [activeScreen, setActiveScreen] = useState<CiScreenId>('CI-01');
  const [overview, setOverview] = useState<CiDashboardOverview | null>(null);
  const [loadingOverview, setLoadingOverview] = useState(false);
  const [pendingProjectId, setPendingProjectId] = useState<string | null>(null);
  const [pendingChannelId, setPendingChannelId] = useState<string | null>(null);
  const [pendingContentTarget, setPendingContentTarget] = useState<{
    projectId?: string;
    contentId?: string;
  } | null>(null);
  const [tickingScheduler, setTickingScheduler] = useState(false);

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

  const handleOpenContentLibrary = useCallback((projectId: string, contentId?: string) => {
    setPendingContentTarget({ projectId, contentId });
    setActiveScreen('CI-07');
  }, []);

  const handleRunSchedulerTick = useCallback(async () => {
    setTickingScheduler(true);
    try {
      await ciApiFetch('/scheduler/tick', { method: 'POST' });
      await loadDashboard();
    } finally {
      setTickingScheduler(false);
    }
  }, [loadDashboard]);

  const activeMeta = CI_MENU_ITEMS.find((m) => m.id === activeScreen) || CI_MENU_ITEMS[0];

  return (
    <div className="space-y-4">
      {/* Module Top Header (Black / White / Orange / Blue Brand Identity) */}
      <div className="rounded-2xl bg-slate-950 text-white p-4 sm:p-5 border border-slate-800 shadow-lg flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3.5">
          <div className="w-11 h-11 rounded-2xl bg-gradient-to-br from-orange-500 to-blue-600 flex items-center justify-center shadow-lg shadow-orange-500/20 shrink-0">
            <Activity className="w-5 h-5 text-white" />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-lg sm:text-xl font-extrabold tracking-tight text-white">
                AI Channel Intelligence
              </h1>
              <span className="text-[10px] font-bold uppercase px-2 py-0.5 rounded bg-orange-500/20 text-orange-300 border border-orange-500/40">
                V1.0 · Giai đoạn 4
              </span>
              <span className="text-[10px] font-bold uppercase px-2 py-0.5 rounded bg-blue-500/20 text-blue-300 border border-blue-500/40">
                Hybrid AI Operation
              </span>
            </div>
            <p className="text-xs text-slate-300 mt-0.5">
              Hệ thống nghiên cứu, phân tích, xây dựng chiến lược, điều phối AI và vận hành kênh đa nền tảng YouTube · TikTok · Facebook.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 text-xs">
          <span className="px-3 py-1.5 rounded-xl bg-white/10 border border-white/15 font-mono font-bold text-orange-300">
            {activeMeta.id} · {activeMeta.label}
          </span>
        </div>
      </div>

      {/* 12-Module Horizontal Sub-Navigation Bar */}
      <div className="glass-card rounded-2xl p-2 border border-slate-200/80 dark:border-white/10 overflow-x-auto">
        <div className="flex items-center gap-1.5 min-w-max">
          {CI_MENU_ITEMS.map((item) => {
            const Icon = getScreenIcon(item.id);
            const active = activeScreen === item.id;
            const isReady = item.phase <= 4;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveScreen(item.id)}
                title={`${item.id} ${item.label} — ${item.description}`}
                className={`px-3 py-2 rounded-xl text-xs font-bold transition flex items-center gap-1.5 cursor-pointer border whitespace-nowrap ${
                  active
                    ? 'bg-orange-500 text-white border-orange-400 shadow-sm'
                    : isReady
                    ? 'bg-slate-100/90 dark:bg-[#0c1021]/85 text-slate-800 dark:text-slate-100 border-slate-200 dark:border-white/10 hover:border-blue-500/50'
                    : 'bg-transparent text-slate-500 dark:text-slate-400 border-transparent hover:bg-slate-100/70 dark:hover:bg-white/5'
                }`}
              >
                <Icon className="w-3.5 h-3.5 shrink-0" />
                <span>{item.shortLabel}</span>
                {!isReady && (
                  <span
                    className={`text-[9px] font-mono px-1 py-0.2 rounded ${
                      active ? 'bg-white/20 text-white' : 'bg-slate-200/80 dark:bg-white/10 text-slate-500'
                    }`}
                  >
                    GĐ{item.phase}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* Active Screen Viewport */}
      {activeScreen === 'CI-01' && (
        <DashboardView
          overview={overview}
          loading={loadingOverview}
          onRefresh={loadDashboard}
          onNavigate={setActiveScreen}
          onOpenProject={handleOpenProject}
          onRunSchedulerTick={handleRunSchedulerTick}
          isTickingScheduler={tickingScheduler}
        />
      )}

      {activeScreen === 'CI-02' && (
        <MarketResearchView
          onDataChanged={loadDashboard}
          onNavigateReferenceLibrary={() => setActiveScreen('CI-06')}
        />
      )}

      {activeScreen === 'CI-03' && (
        <ChannelAnalyzerView
          initialChannelId={pendingChannelId}
          onClearInitialChannel={() => setPendingChannelId(null)}
          onOpenStudioWithIdea={onOpenStudioWithIdea}
          onDataChanged={loadDashboard}
        />
      )}

      {activeScreen === 'CI-04' && (
        <TopicDiscoveryView
          onOpenProject={handleOpenProject}
          onOpenStudioWithIdea={onOpenStudioWithIdea}
          onDataChanged={loadDashboard}
        />
      )}

      {activeScreen === 'CI-05' && (
        <ProjectsView
          initialProjectId={pendingProjectId}
          onClearInitialProject={() => setPendingProjectId(null)}
          onOpenStudioWithIdea={onOpenStudioWithIdea}
          onOpenContentLibrary={handleOpenContentLibrary}
          onOpenSocialAccounts={() => setActiveScreen('CI-08')}
          onOpenPublishingCenter={() => setActiveScreen('CI-09')}
          onProjectsMutated={loadDashboard}
        />
      )}

      {activeScreen === 'CI-06' && (
        <ReferenceLibraryView
          onOpenChannelInAnalyzer={handleOpenChannelInAnalyzer}
          onOpenStudioWithIdea={onOpenStudioWithIdea}
          onDataChanged={loadDashboard}
        />
      )}

      {activeScreen === 'CI-07' && (
        <ContentLibraryView
          initialProjectId={pendingContentTarget?.projectId || null}
          initialContentId={pendingContentTarget?.contentId || null}
          onClearInitialTarget={() => setPendingContentTarget(null)}
          onOpenStudioWithIdea={onOpenStudioWithIdea}
          onDataChanged={loadDashboard}
        />
      )}

      {activeScreen === 'CI-08' && (
        <SocialAccountsView
          onNavigateScreen={setActiveScreen}
          onDataChanged={loadDashboard}
        />
      )}

      {activeScreen === 'CI-09' && (
        <PublishingCenterView
          onNavigateScreen={setActiveScreen}
          onDataChanged={loadDashboard}
        />
      )}

      {activeScreen === 'CI-11' && (
        <AiControlCenterView
          onOpenGlobalSettings={onOpenGlobalSettings}
          onDataChanged={loadDashboard}
        />
      )}

      {activeScreen === 'CI-12' && (
        <CiSettingsView
          onOpenGlobalSettings={onOpenGlobalSettings}
          onSynced={loadDashboard}
        />
      )}

      {/* Clean Phase 5 Ready Module Shell (No Mock Data) */}
      {activeScreen === 'CI-10' && (
        <div className="glass-card rounded-2xl p-8 sm:p-10 border border-slate-200/80 dark:border-white/10 text-center space-y-4">
          <div className="w-12 h-12 mx-auto rounded-2xl bg-blue-600/15 border border-blue-500/30 flex items-center justify-center">
            <ShieldCheck className="w-6 h-6 text-blue-600 dark:text-blue-400" />
          </div>
          <div className="max-w-xl mx-auto space-y-1.5">
            <div className="inline-flex items-center gap-2 text-[11px] font-bold uppercase px-2.5 py-0.5 rounded bg-orange-500/15 text-orange-700 dark:text-orange-300 border border-orange-500/25">
              {activeMeta.id} · Lộ trình Giai đoạn {activeMeta.phase}
            </div>
            <h2 className="text-lg font-extrabold text-slate-950 dark:text-white">
              {activeMeta.label} — {activeMeta.shortLabel}
            </h2>
            <p className="text-xs sm:text-sm text-slate-500 dark:text-slate-400">
              {activeMeta.description}. Giao diện khung và hạ tầng lưu trữ đã sẵn sàng — sẽ được kích hoạt dữ liệu thật theo đúng lộ trình ở Giai đoạn {activeMeta.phase} (không tạo dữ liệu giả lập).
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2 pt-2">
            <button
              type="button"
              onClick={() => setActiveScreen('CI-11')}
              className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer"
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>Chạy AI chuyên môn ngay trong CI-11</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveScreen('CI-05')}
              className="px-4 py-2 rounded-xl bg-slate-100 dark:bg-white/5 hover:bg-slate-200 dark:hover:bg-white/10 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-white/10 text-xs font-bold cursor-pointer"
            >
              Về quản lý Dự án (CI-05)
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
