import React, { useState, useCallback, useEffect } from 'react';
import {
  Download,
  Flame,
  Clapperboard,
  Settings,
  RefreshCw,
  Rocket,
  Menu,
  X,
  Cpu,
  Activity,
  Video,
  Wand2,
  Radar,
  PanelLeftClose,
  PanelLeftOpen,
  Scissors,
} from 'lucide-react';
import { ServerCapabilitiesStatus } from '../types/bilibili';
import { APP_VERSION } from '../version';

export type AppNavTab =
  | 'download'
  | 'trending'
  | 'search'
  | 'studio'
  | 'ci_re'
  | 'video_to_video'
  | 'copywriter'
  | 'channel_intelligence'
  | 'command_center'
  | 'production_monitor'
  | 'settings'
  | 'update';

interface SidebarProps {
  activeTab: AppNavTab;
  onSelectTab: (tab: Exclude<AppNavTab, 'search'>) => void;
  queueCount: number;
  trendingCount: number;
  configuredCookiesCount: number;
  updateAvailable: boolean;
  subfolderName: string;
  capabilities: ServerCapabilitiesStatus | null;
  appVersion?: string;
  onRunBatchAction: () => void;
  activeProductionProgressPct?: number;
  activeProductionRunning?: boolean;
  openIncidentsCount?: number;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
}

interface FloatingTooltipState {
  label: string;
  sublabel?: string;
  top: number;
}

interface SidebarNavItem {
  id: Exclude<AppNavTab, 'search'>;
  label: string;
  tooltipLabel?: string;
  icon: React.ReactNode;
  badge: React.ReactNode;
  tooltipBadge?: string;
  collapsedDot?: 'count' | 'danger' | 'warn' | 'ok' | null;
  collapsedCount?: number;
}

export const Sidebar: React.FC<SidebarProps> = ({
  activeTab,
  onSelectTab,
  queueCount,
  trendingCount,
  configuredCookiesCount,
  updateAvailable,
  subfolderName,
  capabilities,
  appVersion = APP_VERSION,
  onRunBatchAction,
  activeProductionProgressPct,
  activeProductionRunning = false,
  openIncidentsCount = 0,
  collapsed = false,
  onToggleCollapse,
}) => {
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [tooltip, setTooltip] = useState<FloatingTooltipState | null>(null);

  const normalizedTab = activeTab === 'search' ? 'trending' : activeTab;
  const muse = capabilities?.aiProviders?.muse2api;
  const ffmpegAvailable = capabilities?.localTools?.ffmpeg?.available ?? true;
  const museStatusText = muse?.configured
    ? `${muse.healthyAccounts}/${muse.accountsCount || 1} kênh`
    : muse?.reachable
    ? 'Chưa nạp acc'
    : 'Sẵn sàng tự host';

  const handleNavClick = (tab: Exclude<AppNavTab, 'search'>) => {
    onSelectTab(tab);
    setMobileMenuOpen(false);
    setTooltip(null);
  };

  const showTooltip = useCallback(
    (e: React.MouseEvent<HTMLElement> | React.FocusEvent<HTMLElement>, label: string, sublabel?: string) => {
      if (!collapsed) return;
      if (typeof window !== 'undefined' && window.innerWidth < 1024) return;
      const rect = e.currentTarget.getBoundingClientRect();
      setTooltip({
        label,
        sublabel,
        top: rect.top + rect.height / 2,
      });
    },
    [collapsed]
  );

  const hideTooltip = useCallback(() => {
    setTooltip(null);
  }, []);

  useEffect(() => {
    if (!collapsed) {
      setTooltip(null);
    }
  }, [collapsed]);

  const primaryItems: SidebarNavItem[] = [
    {
      id: 'download',
      label: 'Tải hàng loạt',
      icon: <Download className="w-4 h-4 text-cyan-600 dark:text-cyan-300 shrink-0" />,
      badge: (
        <span className="text-[10px] font-mono tabular-nums px-1.5 py-0.5 rounded-md bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 border border-cyan-400/25 font-semibold">
          {queueCount}
        </span>
      ),
      tooltipBadge: `${queueCount} mục`,
      collapsedDot: queueCount > 0 ? 'count' : null,
      collapsedCount: queueCount,
    },
    {
      id: 'trending',
      label: 'Xu hướng',
      icon: <Flame className="w-4 h-4 text-amber-500 dark:text-amber-300 shrink-0" />,
      badge: (
        <span className="text-[10px] font-mono tabular-nums px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-400/25 font-semibold">
          {trendingCount > 0 ? trendingCount : 'Hot'}
        </span>
      ),
      tooltipBadge: trendingCount > 0 ? `${trendingCount} video` : 'Hot',
    },
    {
      id: 'studio',
      label: 'Studio',
      icon: <Clapperboard className="w-4 h-4 text-violet-600 dark:text-violet-300 shrink-0" />,
      badge: (
        <span className="text-[10px] px-1.5 py-0.5 rounded-md bg-violet-500/15 dark:bg-violet-500/20 text-violet-700 dark:text-violet-300 border border-violet-400/30 font-semibold whitespace-nowrap">
          3 Pha
        </span>
      ),
      tooltipBadge: '3 Pha',
    },
    {
      id: 'ci_re',
      label: 'CI-RE Auto Edit',
      tooltipLabel: 'CI-RE · AI Auto Re-Editor',
      icon: <Scissors className="w-4 h-4 text-orange-500 shrink-0" />,
      badge: (
        <span className="text-[10px] px-1.5 py-0.5 rounded-md bg-orange-500/15 dark:bg-orange-500/20 text-orange-600 dark:text-orange-300 border border-orange-400/30 font-semibold whitespace-nowrap">
          AI
        </span>
      ),
      tooltipBadge: 'AI · ≤8s',
    },
    {
      id: 'video_to_video',
      label: 'Video To Video',
      icon: <Video className="w-4 h-4 text-cyan-600 dark:text-cyan-300 shrink-0" />,
      badge: (
        <span className="text-[10px] px-1.5 py-0.5 rounded-md bg-cyan-500/15 dark:bg-cyan-500/20 text-cyan-700 dark:text-cyan-300 border border-cyan-400/30 font-semibold whitespace-nowrap">
          Motion
        </span>
      ),
      tooltipBadge: 'Motion',
    },
    {
      id: 'copywriter',
      label: 'Tiêu đề & Hashtag',
      icon: <Wand2 className="w-4 h-4 text-fuchsia-600 dark:text-fuchsia-300 shrink-0" />,
      badge: (
        <span className="text-[10px] px-1.5 py-0.5 rounded-md bg-fuchsia-500/15 dark:bg-fuchsia-500/20 text-fuchsia-700 dark:text-fuchsia-300 border border-fuchsia-400/30 font-semibold whitespace-nowrap">
          SEO
        </span>
      ),
      tooltipBadge: 'SEO',
    },
    {
      id: 'channel_intelligence',
      label: 'Trung tâm chỉ huy sáng tạo AI',
      icon: <Radar className="w-4 h-4 text-violet-600 dark:text-violet-300 shrink-0" />,
      badge: (
        <span className="text-[10px] font-mono px-1.5 py-0.5 rounded-md bg-violet-500/15 dark:bg-violet-500/20 text-violet-700 dark:text-violet-300 border border-violet-400/30 font-semibold whitespace-nowrap">
          Pro
        </span>
      ),
      tooltipBadge: 'Pro',
    },
    {
      id: 'command_center',
      label: 'Trung Tâm Điều Phối AI',
      icon: <Cpu className="w-4 h-4 text-cyan-600 dark:text-cyan-300 shrink-0" />,
      badge:
        openIncidentsCount > 0 ? (
          <span className="text-[10px] font-mono tabular-nums px-1.5 py-0.5 rounded-md bg-rose-500/15 text-rose-700 dark:text-rose-300 border border-rose-400/35 font-semibold whitespace-nowrap">
            {openIncidentsCount} lỗi
          </span>
        ) : (
          <span className="text-[10px] font-mono tabular-nums px-1.5 py-0.5 rounded-md bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 border border-cyan-400/25 font-semibold whitespace-nowrap">
            Sheets
          </span>
        ),
      tooltipBadge: openIncidentsCount > 0 ? `${openIncidentsCount} lỗi` : 'Sheets',
      collapsedDot: openIncidentsCount > 0 ? 'danger' : null,
      collapsedCount: openIncidentsCount,
    },
    {
      id: 'production_monitor',
      label: 'Phiên Sản Xuất',
      icon: (
        <Activity
          className={`w-4 h-4 shrink-0 ${
            activeProductionRunning
              ? 'text-emerald-500 animate-pulse'
              : 'text-emerald-600 dark:text-emerald-300'
          }`}
        />
      ),
      badge: (
        <span className="text-[10px] font-mono tabular-nums px-1.5 py-0.5 rounded-md bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-400/25 font-semibold whitespace-nowrap">
          {typeof activeProductionProgressPct === 'number' ? `${activeProductionProgressPct}%` : 'Live'}
        </span>
      ),
      tooltipBadge:
        typeof activeProductionProgressPct === 'number' ? `${activeProductionProgressPct}%` : 'Live',
      collapsedDot: activeProductionRunning ? 'ok' : null,
    },
  ];

  const systemItems: SidebarNavItem[] = [
    {
      id: 'settings',
      label: `Cấu hình ${configuredCookiesCount > 0 ? `• ${configuredCookiesCount}/11` : '• Đã lưu'}`,
      tooltipLabel: 'Cấu hình hệ thống',
      icon: <Settings className="w-4 h-4 text-slate-500 dark:text-slate-300 shrink-0" />,
      badge: (
        <span
          className={`w-2 h-2 rounded-full shrink-0 ${
            configuredCookiesCount > 0 ? 'bg-emerald-500 dark:bg-emerald-400' : 'bg-amber-400'
          }`}
        />
      ),
      tooltipBadge: configuredCookiesCount > 0 ? `${configuredCookiesCount}/11 cookie` : 'Đã lưu',
      collapsedDot: configuredCookiesCount > 0 ? 'ok' : 'warn',
    },
    {
      id: 'update',
      label: 'Cập nhật',
      icon: <RefreshCw className="w-4 h-4 text-emerald-600 dark:text-emerald-300 shrink-0" />,
      badge: updateAvailable ? (
        <span className="text-[10px] px-1.5 py-0.5 rounded-md bg-amber-500/20 text-amber-700 dark:text-amber-300 font-semibold">
          Có bản mới
        </span>
      ) : (
        <span className="text-[10px] text-emerald-600 dark:text-emerald-300 font-mono font-medium">
          V{appVersion}
        </span>
      ),
      tooltipBadge: updateAvailable ? 'Có bản mới' : `V${appVersion}`,
      collapsedDot: updateAvailable ? 'warn' : null,
    },
  ];

  const renderNavItem = (item: SidebarNavItem) => {
    const isActive = normalizedTab === item.id;
    const tooltipText = item.tooltipLabel || item.label;

    return (
      <li key={item.id}>
        <button
          type="button"
          onClick={() => handleNavClick(item.id)}
          onMouseEnter={(e) => showTooltip(e, tooltipText, item.tooltipBadge)}
          onMouseLeave={hideTooltip}
          onFocus={(e) => showTooltip(e, tooltipText, item.tooltipBadge)}
          onBlur={hideTooltip}
          aria-label={tooltipText}
          aria-current={isActive ? 'page' : undefined}
          className={`relative w-full flex items-center gap-2 rounded-xl font-medium transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/70 ${
            collapsed
              ? 'justify-between px-3 py-2.5 lg:w-11 lg:h-11 lg:mx-auto lg:justify-center lg:px-0 lg:py-0 lg:gap-0'
              : 'justify-between px-2.5 py-2.5'
          } ${
            isActive
              ? 'bg-gradient-to-r from-violet-600/15 via-indigo-500/12 to-blue-500/12 dark:from-violet-600/35 dark:via-indigo-500/25 dark:to-blue-500/20 text-slate-900 dark:text-white border border-violet-400/45 shadow-sm'
              : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100/80 dark:hover:bg-white/5 border border-transparent'
          }`}
        >
          <span className={`flex items-center gap-2.5 min-w-0 text-left ${collapsed ? 'lg:gap-0' : ''}`}>
            {item.icon}
            <span className={`leading-snug whitespace-normal break-words ${collapsed ? 'lg:hidden' : ''}`}>
              {item.label}
            </span>
          </span>

          <span className={collapsed ? 'lg:hidden shrink-0' : 'shrink-0'}>{item.badge}</span>

          {/* Compact desktop rail indicator for live counts / alerts */}
          {collapsed && item.collapsedDot === 'count' && (item.collapsedCount ?? 0) > 0 && (
            <span className="hidden lg:inline-flex items-center justify-center min-w-[16px] h-4 px-1 rounded-full bg-gradient-to-r from-violet-600 to-blue-600 text-white text-[9px] font-mono font-bold tabular-nums absolute -top-1 -right-1 shadow-sm">
              {(item.collapsedCount ?? 0) > 99 ? '99+' : item.collapsedCount}
            </span>
          )}
          {collapsed && item.collapsedDot === 'danger' && (item.collapsedCount ?? 0) > 0 && (
            <span className="hidden lg:inline-flex items-center justify-center min-w-[16px] h-4 px-1 rounded-full bg-rose-500 text-white text-[9px] font-mono font-bold tabular-nums absolute -top-1 -right-1 shadow-sm">
              {(item.collapsedCount ?? 0) > 99 ? '99+' : item.collapsedCount}
            </span>
          )}
          {collapsed && item.collapsedDot === 'warn' && (
            <span className="hidden lg:block w-2 h-2 rounded-full bg-amber-400 ring-2 ring-white dark:ring-[#0c1021] absolute top-1.5 right-1.5" />
          )}
          {collapsed && item.collapsedDot === 'ok' && item.id === 'production_monitor' && (
            <span className="hidden lg:block w-2 h-2 rounded-full bg-emerald-400 ring-2 ring-white dark:ring-[#0c1021] absolute top-1.5 right-1.5 animate-pulse" />
          )}
        </button>
      </li>
    );
  };

  const batchCtaLabel = normalizedTab === 'studio' ? 'Đi tới Xuất Lô MP4' : 'Chạy Lô Phái Sinh / Tải';

  return (
    <>
      <aside
        onScroll={hideTooltip}
        className={`w-full lg:shrink-0 glass-card border-b lg:border-b-0 lg:border-r border-slate-200/80 dark:border-slate-400/15 flex flex-col justify-between lg:sticky lg:top-0 lg:h-screen overflow-y-auto overflow-x-hidden z-30 transition-[width,padding] duration-200 ease-out motion-reduce:transition-none ${
          collapsed ? 'p-4 lg:w-[76px] lg:px-2.5 lg:py-4' : 'p-4 lg:w-[304px] lg:px-3.5'
        }`}
      >
        <div className="space-y-5">
          {/* Brand Header & Desktop Collapse Toggle */}
          <div
            className={`pb-3 border-b border-slate-200/80 dark:border-slate-400/15 ${
              collapsed
                ? 'flex items-center justify-between gap-2 lg:flex-col lg:items-center lg:gap-2.5'
                : 'flex items-center justify-between gap-2'
            }`}
          >
            <div className={`flex items-center gap-2.5 min-w-0 ${collapsed ? 'lg:justify-center' : ''}`}>
              <button
                type="button"
                onClick={() => {
                  if (collapsed && onToggleCollapse) {
                    setTooltip(null);
                    onToggleCollapse();
                  }
                }}
                onMouseEnter={(e) => showTooltip(e, `GaConPro V${appVersion}`, 'Bấm để mở rộng menu')}
                onMouseLeave={hideTooltip}
                title={collapsed ? `GaConPro V${appVersion} — Mở rộng menu` : undefined}
                aria-label={collapsed ? 'Mở rộng menu GaConPro' : 'Logo GaConPro'}
                className={`w-9 h-9 rounded-xl bg-gradient-to-br from-violet-600 via-indigo-600 to-blue-600 flex items-center justify-center shadow-lg shadow-violet-600/30 font-display font-extrabold text-white text-sm shrink-0 ${
                  collapsed ? 'lg:cursor-pointer lg:hover:brightness-110 transition' : 'cursor-default'
                }`}
              >
                GP
              </button>

              <div className={`min-w-0 ${collapsed ? 'lg:hidden' : ''}`}>
                <div className="flex items-center gap-1.5">
                  <span className="font-display font-extrabold text-sm tracking-tight text-slate-900 dark:text-white truncate">
                    GaConPro
                  </span>
                  <span className="text-[10px] font-bold px-1.5 py-0.5 rounded-md bg-violet-500/15 dark:bg-violet-500/20 text-violet-700 dark:text-violet-300 border border-violet-400/30 tabular-nums shrink-0">
                    V{appVersion}
                  </span>
                </div>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                  Batch &amp; Derivative AI Suite
                </p>
              </div>
            </div>

            {/* Desktop Collapse / Expand Button */}
            {onToggleCollapse && (
              <button
                type="button"
                onClick={() => {
                  setTooltip(null);
                  onToggleCollapse();
                }}
                onMouseEnter={(e) => showTooltip(e, 'Mở rộng menu chính', 'Ctrl+B')}
                onMouseLeave={hideTooltip}
                onFocus={(e) => showTooltip(e, 'Mở rộng menu chính', 'Ctrl+B')}
                onBlur={hideTooltip}
                title={collapsed ? 'Mở rộng menu chính (Ctrl+B)' : 'Thu gọn menu chính (Ctrl+B)'}
                aria-label={collapsed ? 'Mở rộng menu chính' : 'Thu gọn menu chính'}
                aria-expanded={!collapsed}
                className={`hidden lg:inline-flex items-center justify-center rounded-xl border transition cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/70 ${
                  collapsed
                    ? 'w-11 h-9 bg-gradient-to-r from-violet-600/15 via-indigo-500/15 to-blue-500/15 hover:from-violet-600/25 hover:via-indigo-500/25 hover:to-blue-500/25 border-violet-400/35 text-violet-700 dark:text-violet-200'
                    : 'w-8 h-8 bg-slate-100/80 dark:bg-white/5 hover:bg-violet-500/15 dark:hover:bg-violet-500/20 border-slate-200/80 dark:border-white/10 hover:border-violet-400/40 text-slate-500 dark:text-slate-300 hover:text-violet-700 dark:hover:text-violet-200'
                }`}
              >
                {collapsed ? (
                  <PanelLeftOpen className="w-4 h-4" />
                ) : (
                  <PanelLeftClose className="w-4 h-4" />
                )}
              </button>
            )}

            {/* Mobile Hamburger Toggle */}
            <button
              type="button"
              onClick={() => setMobileMenuOpen((v) => !v)}
              aria-label="Mở menu điều hướng"
              className="lg:hidden inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-slate-100 dark:bg-white/5 border border-slate-200 dark:border-white/10 text-xs font-medium text-slate-700 dark:text-slate-200 cursor-pointer"
            >
              {mobileMenuOpen ? <X className="w-3.5 h-3.5" /> : <Menu className="w-3.5 h-3.5" />}
              <span>Menu</span>
            </button>
          </div>

          {/* Navigation Groups */}
          <div className={`${mobileMenuOpen ? 'block' : 'hidden'} lg:block space-y-5`}>
            <div>
              <div
                className={`px-2.5 mb-2 text-[10px] font-bold uppercase tracking-widest text-slate-400 dark:text-slate-400 ${
                  collapsed ? 'lg:hidden' : ''
                }`}
              >
                LUỒNG CHÍNH
              </div>
              <ul className="space-y-1 text-xs sm:text-[13px]">{primaryItems.map(renderNavItem)}</ul>
            </div>

            <div>
              <div
                className={`px-2.5 mb-2 text-[10px] font-bold uppercase tracking-widest text-slate-400 dark:text-slate-400 ${
                  collapsed ? 'lg:hidden' : ''
                }`}
              >
                HỆ THỐNG &amp; DỮ LIỆU
              </div>
              {collapsed && (
                <div className="hidden lg:block mx-2.5 mb-3 border-t border-slate-200/80 dark:border-slate-400/15" />
              )}
              <ul className="space-y-1 text-xs sm:text-[13px]">{systemItems.map(renderNavItem)}</ul>
            </div>
          </div>
        </div>

        {/* Bottom Batch Engine CTA Card */}
        <div className={`${mobileMenuOpen ? 'block' : 'hidden'} lg:block mt-5`}>
          {/* Compact Icon-Only CTA for Collapsed Desktop Rail */}
          {collapsed && (
            <div className="hidden lg:flex flex-col items-center gap-2 pt-3 border-t border-slate-200/80 dark:border-slate-400/15">
              <button
                type="button"
                onClick={onRunBatchAction}
                onMouseEnter={(e) =>
                  showTooltip(
                    e,
                    batchCtaLabel,
                    `${ffmpegAvailable ? 'FFmpeg Ready' : 'FFmpeg Check'} · ${subfolderName.trim() || 'Downloads'}`
                  )
                }
                onMouseLeave={hideTooltip}
                onFocus={(e) =>
                  showTooltip(
                    e,
                    batchCtaLabel,
                    `${ffmpegAvailable ? 'FFmpeg Ready' : 'FFmpeg Check'} · ${subfolderName.trim() || 'Downloads'}`
                  )
                }
                onBlur={hideTooltip}
                aria-label={batchCtaLabel}
                className="w-11 h-11 rounded-xl bg-gradient-to-r from-violet-600 via-indigo-600 to-blue-600 hover:brightness-110 text-white shadow-lg shadow-violet-600/25 transition flex items-center justify-center cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/70"
              >
                <Rocket className="w-4 h-4 shrink-0" />
              </button>
            </div>
          )}

          {/* Full Batch Engine Card (Expanded Desktop + Mobile) */}
          <div
            className={`rounded-2xl glass-card-accent p-3.5 space-y-3 ${
              collapsed ? 'lg:hidden' : ''
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-bold uppercase tracking-wider text-violet-700 dark:text-violet-200">
                Batch Engine
              </span>
              <span className="text-[10px] px-2 py-0.5 rounded-full bg-emerald-500/15 dark:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 border border-emerald-400/30 font-semibold whitespace-nowrap">
                {ffmpegAvailable ? 'FFmpeg Ready' : 'FFmpeg Check'}
              </span>
            </div>

            <div className="space-y-1 text-[11px] text-slate-600 dark:text-slate-300">
              <div className="flex justify-between gap-2">
                <span className="text-slate-500 dark:text-slate-400">Muse2API Pool:</span>
                <span className="text-cyan-700 dark:text-cyan-300 font-medium font-mono tabular-nums truncate">
                  {museStatusText}
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-slate-500 dark:text-slate-400">Thư mục xuất:</span>
                <span className="text-slate-900 dark:text-white font-medium truncate max-w-[125px]">
                  {subfolderName.trim() || 'Downloads'}
                </span>
              </div>
            </div>

            <button
              type="button"
              onClick={onRunBatchAction}
              className="w-full py-2.5 px-3 rounded-xl bg-gradient-to-r from-violet-600 via-indigo-600 to-blue-600 hover:brightness-110 text-white font-bold text-xs shadow-lg shadow-violet-600/25 transition flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap"
            >
              <Rocket className="w-3.5 h-3.5 shrink-0" />
              <span>{batchCtaLabel}</span>
            </button>

            <div className="text-[10px] text-center text-slate-500 dark:text-slate-400">
              © 2026 GaConPro • FFmpeg Stream
            </div>
          </div>
        </div>
      </aside>

      {/* Fixed Floating Tooltip for Collapsed Desktop Rail (never clipped by overflow scroll) */}
      {collapsed && tooltip && (
        <div
          role="tooltip"
          style={{ top: `${tooltip.top}px` }}
          className="hidden lg:flex fixed left-[84px] -translate-y-1/2 z-50 pointer-events-none items-center gap-2 px-3 py-1.5 rounded-xl bg-white/95 dark:bg-[#11162c]/95 backdrop-blur-md border border-violet-400/35 shadow-xl shadow-slate-950/20 whitespace-nowrap"
        >
          <span className="text-xs font-semibold text-slate-900 dark:text-white">
            {tooltip.label}
          </span>
          {tooltip.sublabel && (
            <span className="text-[10px] font-mono tabular-nums text-violet-700 dark:text-violet-300 border-l border-slate-200 dark:border-white/15 pl-2">
              {tooltip.sublabel}
            </span>
          )}
        </div>
      )}
    </>
  );
};
