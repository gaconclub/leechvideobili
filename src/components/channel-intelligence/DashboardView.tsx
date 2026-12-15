import React from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Bot,
  CheckCircle2,
  Clock,
  Film,
  FolderKanban,
  Play,
  Plus,
  Radio,
  RefreshCw,
  Send,
  Sparkles,
} from 'lucide-react';
import type { CiDashboardOverview, CiScreenId } from '../../types/channelIntelligence';

interface DashboardViewProps {
  overview: CiDashboardOverview | null;
  loading: boolean;
  onRefresh: () => void;
  onNavigate: (screen: CiScreenId) => void;
  onOpenProject: (projectId: string) => void;
  onRunSchedulerTick: () => void;
  isTickingScheduler: boolean;
}

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString('vi-VN', {
      hour: '2-digit',
      minute: '2-digit',
      day: '2-digit',
      month: '2-digit',
    });
  } catch {
    return '';
  }
}

export const DashboardView: React.FC<DashboardViewProps> = ({
  overview,
  loading,
  onRefresh,
  onNavigate,
  onOpenProject,
  onRunSchedulerTick,
  isTickingScheduler,
}) => {
  const counts = overview?.counts || {
    projects: 0,
    connectedChannels: 0,
    libraryVideos: 0,
    publishedVideos: 0,
    pendingApprovalVideos: 0,
    pendingStrategyRecommendations: 0,
    connectionAlerts: 0,
    activeAiTasks: 0,
  };

  const kpiCards = [
    {
      label: 'Dự án kênh',
      value: counts.projects,
      icon: FolderKanban,
      accent: 'text-violet-600 dark:text-violet-400',
      bg: 'bg-violet-500/10 border-violet-500/25',
      action: () => onNavigate('CI-05'),
    },
    {
      label: 'Kênh kết nối',
      value: counts.connectedChannels,
      icon: Radio,
      accent: 'text-indigo-600 dark:text-indigo-400',
      bg: 'bg-indigo-500/10 border-indigo-500/25',
      action: () => onNavigate('CI-08'),
    },
    {
      label: 'Video trong thư viện',
      value: counts.libraryVideos,
      icon: Film,
      accent: 'text-blue-600 dark:text-blue-400',
      bg: 'bg-blue-500/10 border-blue-500/25',
      action: () => onNavigate('CI-07'),
    },
    {
      label: 'Video đã đăng',
      value: counts.publishedVideos,
      icon: Send,
      accent: 'text-cyan-600 dark:text-cyan-400',
      bg: 'bg-cyan-500/10 border-cyan-500/25',
      action: () => onNavigate('CI-09'),
    },
  ];

  return (
    <div className="space-y-5">
      {/* Top Status & Quick Actions Bar */}
      <div className="glass-card rounded-2xl p-4 sm:p-5 border border-slate-200/80 dark:border-slate-400/15 flex flex-wrap items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="text-base sm:text-lg font-extrabold tracking-tight text-slate-900 dark:text-white">
              Tổng quan vận hành kênh
            </h2>
            <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold px-2.5 py-0.5 rounded-lg bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25">
              Hệ thống sẵn sàng
            </span>
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Mọi chỉ số dưới đây được đồng bộ trực tiếp từ dữ liệu thực tế trong hệ thống.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => onNavigate('CI-05')}
            className="px-3.5 py-2 rounded-xl bg-gradient-to-r from-violet-600 via-indigo-600 to-blue-600 hover:from-violet-500 hover:via-indigo-500 hover:to-blue-500 text-white font-bold text-xs shadow-sm shadow-indigo-500/20 transition flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Tạo dự án kênh</span>
          </button>
          <button
            type="button"
            onClick={() => onNavigate('CI-11')}
            className="px-3.5 py-2 rounded-xl bg-indigo-500/12 hover:bg-indigo-500/20 dark:bg-indigo-500/15 dark:hover:bg-indigo-500/25 text-indigo-700 dark:text-indigo-200 border border-indigo-400/30 font-bold text-xs transition flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
          >
            <Bot className="w-3.5 h-3.5" />
            <span>Giao việc AI Chủ tịch</span>
          </button>
          <button
            type="button"
            onClick={onRunSchedulerTick}
            disabled={isTickingScheduler}
            className="px-3 py-2 rounded-xl bg-slate-100 dark:bg-white/5 hover:bg-slate-200/80 dark:hover:bg-white/10 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-400/20 font-semibold text-xs transition flex items-center gap-1.5 cursor-pointer disabled:opacity-50 whitespace-nowrap"
          >
            <Play className="w-3.5 h-3.5 text-indigo-500 dark:text-indigo-400" />
            <span>{isTickingScheduler ? 'Đang kiểm tra...' : 'Chạy lịch ngay'}</span>
          </button>
          <button
            type="button"
            onClick={onRefresh}
            disabled={loading}
            className="p-2 rounded-xl bg-slate-100 dark:bg-white/5 hover:bg-slate-200/80 dark:hover:bg-white/10 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-400/20 transition cursor-pointer"
            title="Làm mới số liệu"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* 4 KPI Cards (Section 2.2) */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3.5">
        {kpiCards.map((card) => {
          const Icon = card.icon;
          return (
            <button
              key={card.label}
              type="button"
              onClick={card.action}
              className="glass-card rounded-2xl p-4 sm:p-5 border border-slate-200/80 dark:border-slate-400/15 hover:border-indigo-400/50 transition text-left cursor-pointer group"
            >
              <div className="flex items-center justify-between">
                <div className={`w-9 h-9 rounded-xl border flex items-center justify-center ${card.bg}`}>
                  <Icon className={`w-4 h-4 ${card.accent}`} />
                </div>
                <ArrowRight className="w-4 h-4 text-slate-400 group-hover:text-indigo-500 dark:group-hover:text-indigo-400 transition" />
              </div>
              <div className="mt-4">
                <div className="text-3xl font-extrabold font-mono tabular-nums text-slate-900 dark:text-white">
                  {String(card.value).padStart(2, '0')}
                </div>
                <div className="text-xs font-semibold text-slate-500 dark:text-slate-400 mt-1">
                  {card.label}
                </div>
              </div>
            </button>
          );
        })}
      </div>

      {/* Middle Row: AI Activity + Pending Tasks */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        {/* Hoạt động AI */}
        <div className="lg:col-span-7 glass-card rounded-2xl p-5 border border-slate-200/80 dark:border-slate-400/15 space-y-3.5">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
              <Activity className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
              <span>Hoạt động AI gần đây</span>
            </h3>
            <button
              type="button"
              onClick={() => onNavigate('CI-11')}
              className="text-xs font-semibold text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
            >
              Mở Điều phối AI →
            </button>
          </div>

          {!overview || overview.recentActivities.length === 0 ? (
            <div className="rounded-xl p-6 bg-slate-50 dark:bg-slate-900/60 border border-dashed border-slate-300 dark:border-slate-400/20 text-center space-y-2">
              <Sparkles className="w-6 h-6 text-indigo-500 dark:text-indigo-400 mx-auto" />
              <p className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                Chưa có hoạt động AI nào được thực thi
              </p>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Hãy tạo một dự án kênh mới hoặc giao tác vụ nghiên cứu cho Gemini Chủ tịch trong mục Điều phối AI.
              </p>
            </div>
          ) : (
            <div className="space-y-2">
              {overview.recentActivities.map((act) => (
                <div
                  key={act.id}
                  className="rounded-xl p-3 bg-slate-50/90 dark:bg-slate-900/60 border border-slate-200/70 dark:border-slate-400/15 flex items-start justify-between gap-3"
                >
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-medium text-slate-800 dark:text-slate-100 leading-relaxed">
                      {act.message}
                    </p>
                    <div className="flex items-center gap-2 mt-1 text-[10px] text-slate-500 dark:text-slate-400">
                      <Clock className="w-3 h-3" />
                      <span>{formatTime(act.timestamp)}</span>
                    </div>
                  </div>
                  <span
                    className={`text-[10px] font-bold px-2 py-0.5 rounded-md shrink-0 ${
                      act.status === 'COMPLETED'
                        ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                        : act.status === 'FAILED'
                        ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                        : act.status === 'RUNNING'
                        ? 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-300'
                        : 'bg-slate-200 dark:bg-white/10 text-slate-600 dark:text-slate-300'
                    }`}
                  >
                    {act.status}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Công việc cần xử lý */}
        <div className="lg:col-span-5 glass-card rounded-2xl p-5 border border-slate-200/80 dark:border-slate-400/15 space-y-3.5">
          <h3 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-violet-600 dark:text-violet-400" />
            <span>Công việc cần phê duyệt &amp; xử lý</span>
          </h3>

          <div className="space-y-2.5">
            <button
              type="button"
              onClick={() => onNavigate('CI-09')}
              className="w-full rounded-xl p-3.5 bg-slate-50/90 dark:bg-slate-900/60 border border-slate-200/80 dark:border-slate-400/15 hover:border-indigo-400/40 transition flex items-center justify-between cursor-pointer"
            >
              <span className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                Video chờ duyệt đăng tải
              </span>
              <span className="text-sm font-extrabold font-mono tabular-nums px-2.5 py-0.5 rounded-lg bg-slate-200/80 dark:bg-white/10 text-slate-900 dark:text-white">
                {String(counts.pendingApprovalVideos).padStart(2, '0')}
              </span>
            </button>

            <button
              type="button"
              onClick={() => onNavigate('CI-11')}
              className="w-full rounded-xl p-3.5 bg-slate-50/90 dark:bg-slate-900/60 border border-slate-200/80 dark:border-slate-400/15 hover:border-indigo-400/40 transition flex items-center justify-between cursor-pointer"
            >
              <span className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                Đề xuất chiến lược &amp; khuyến nghị mới
              </span>
              <span
                className={`text-sm font-extrabold font-mono tabular-nums px-2.5 py-0.5 rounded-lg ${
                  counts.pendingStrategyRecommendations > 0
                    ? 'bg-violet-500/20 text-violet-700 dark:text-violet-300'
                    : 'bg-slate-200/80 dark:bg-white/10 text-slate-900 dark:text-white'
                }`}
              >
                {String(counts.pendingStrategyRecommendations).padStart(2, '0')}
              </span>
            </button>

            <button
              type="button"
              onClick={() => onNavigate('CI-08')}
              className="w-full rounded-xl p-3.5 bg-slate-50/90 dark:bg-slate-900/60 border border-slate-200/80 dark:border-slate-400/15 hover:border-rose-500/40 transition flex items-center justify-between cursor-pointer"
            >
              <span className="text-xs font-semibold text-slate-700 dark:text-slate-200 flex items-center gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 text-amber-500" />
                Cảnh báo kết nối tài khoản
              </span>
              <span className="text-sm font-extrabold font-mono tabular-nums px-2.5 py-0.5 rounded-lg bg-slate-200/80 dark:bg-white/10 text-slate-900 dark:text-white">
                {String(counts.connectionAlerts).padStart(2, '0')}
              </span>
            </button>
          </div>

          {/* Recent Projects */}
          <div className="pt-3 border-t border-slate-200/70 dark:border-slate-400/15 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-slate-500 dark:text-slate-400">
                Dự án gần đây
              </span>
              <button
                type="button"
                onClick={() => onNavigate('CI-05')}
                className="text-[11px] font-semibold text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
              >
                Xem tất cả
              </button>
            </div>
            {!overview || overview.recentProjects.length === 0 ? (
              <p className="text-xs text-slate-500 dark:text-slate-400 py-2">
                Chưa có dự án nào. Bấm &quot;Tạo dự án kênh&quot; để khởi tạo.
              </p>
            ) : (
              <div className="space-y-1.5">
                {overview.recentProjects.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => onOpenProject(p.id)}
                    className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-white/5 hover:bg-indigo-500/10 border border-slate-200/70 dark:border-slate-400/15 flex items-center justify-between gap-2 text-left transition cursor-pointer"
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-bold text-slate-900 dark:text-white truncate">
                        {p.name}
                      </div>
                      <div className="text-[10px] text-slate-500 dark:text-slate-400 truncate">
                        {p.targetMarket} · {p.platforms.join(', ').toUpperCase()}
                      </div>
                    </div>
                    <ArrowRight className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
