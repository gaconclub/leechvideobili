import React, { useEffect, useState } from 'react';
import {
  Check,
  FolderOpen,
  X,
  Image as ImageIcon,
  Sliders,
  Languages,
  Maximize2,
  Minimize2,
} from 'lucide-react';
import {
  BATCH_DUB_LANGUAGES,
  BatchLocalizationConfig,
  CustomLogoConfig,
  OUTPUT_FORMATS,
  OutputFormat,
  RESOLUTION_PRESETS,
  VideoTransformConfig,
  WATERMARK_PRESETS,
  WatermarkMode,
} from '../types/bilibili';
import type { CiProject } from '../types/channelIntelligence';
import { VideoTransformEditor } from './VideoTransformModal';
import { BatchLocalizationEditor } from './BatchLocalizationModal';

interface GlobalConfigBarProps {
  globalQn: number;
  globalFormat: OutputFormat;
  globalWatermark: WatermarkMode;
  concurrency: number;
  autoSave: boolean;
  folderName: string;
  subfolderName: string;
  folderNotice: string;
  hasItems: boolean;
  customLogo: CustomLogoConfig;
  videoTransform: VideoTransformConfig;
  batchLocalization: BatchLocalizationConfig;
  onOpenLogoModal: () => void;
  onToggleCustomLogo: () => void;
  onOpenTransformModal?: () => void;
  onChangeVideoTransform: (cfg: VideoTransformConfig) => void;
  onResetTransform: () => void;
  onOpenLocalizationModal?: () => void;
  onChangeBatchLocalization: (cfg: BatchLocalizationConfig) => void;
  onToggleLocalization?: () => void;
  onApplyPreset?: (
    preset: 'default' | 'bilibili_series' | 'shorts_clean' | 'cn_dub_vi'
  ) => void;
  onChangeGlobalQn: (qn: number) => void;
  onChangeGlobalFormat: (fmt: OutputFormat) => void;
  onChangeGlobalWatermark: (wm: WatermarkMode) => void;
  onChangeConcurrency: (n: number) => void;
  onToggleAutoSave: (val: boolean) => void;
  onChangeSubfolderName: (val: string) => void;
  onPickFolder: () => void;
  onClearFolder: () => void;
  onApplyToAll: () => void;
  ciProjects?: CiProject[];
  batchCiProjectId?: string;
  onChangeBatchCiProjectId?: (projectId: string) => void;
}

type ConfigSubTab = 'output' | 'transform' | 'localization';

const fieldSelectClass =
  'w-full rounded-xl bg-slate-50 dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/20 px-3 py-2 text-xs font-medium text-slate-900 dark:text-white focus:border-violet-500 dark:focus:border-violet-400 focus:outline-none cursor-pointer';

export const GlobalConfigBar: React.FC<GlobalConfigBarProps> = ({
  globalQn,
  globalFormat,
  globalWatermark,
  concurrency,
  autoSave,
  folderName,
  subfolderName,
  folderNotice,
  hasItems,
  customLogo,
  videoTransform,
  batchLocalization,
  onOpenLogoModal,
  onToggleCustomLogo,
  onChangeVideoTransform,
  onResetTransform,
  onChangeBatchLocalization,
  onApplyPreset,
  onChangeGlobalQn,
  onChangeGlobalFormat,
  onChangeGlobalWatermark,
  onChangeConcurrency,
  onToggleAutoSave,
  onChangeSubfolderName,
  onPickFolder,
  onClearFolder,
  onApplyToAll,
  ciProjects = [],
  batchCiProjectId = '',
  onChangeBatchCiProjectId,
}) => {
  const [activeSubTab, setActiveSubTab] = useState<ConfigSubTab>('output');
  const [isExpanded, setIsExpanded] = useState(false);
  const [presetKey, setPresetKey] = useState<
    'default' | 'bilibili_series' | 'shorts_clean' | 'cn_dub_vi'
  >('default');

  useEffect(() => {
    if (!isExpanded) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsExpanded(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isExpanded]);

  const locLangMeta =
    BATCH_DUB_LANGUAGES.find((l) => l.code === batchLocalization.targetLanguage) ||
    BATCH_DUB_LANGUAGES[0];

  const isTransformActive =
    Math.abs(videoTransform.speed - 1) > 0.01 ||
    videoTransform.mirror !== 'none' ||
    videoTransform.zoomPercent !== 100;

  const handlePresetChange = (
    next: 'default' | 'bilibili_series' | 'shorts_clean' | 'cn_dub_vi'
  ) => {
    setPresetKey(next);
    if (onApplyPreset) {
      onApplyPreset(next);
    } else {
      if (next === 'default') {
        onChangeGlobalQn(0);
        onChangeGlobalFormat('mp4');
        onChangeGlobalWatermark('auto');
      } else if (next === 'bilibili_series') {
        onChangeGlobalQn(80);
        onChangeGlobalFormat('mp4');
        onChangeGlobalWatermark('auto');
      } else {
        onChangeGlobalQn(0);
        onChangeGlobalFormat('mp4');
        onChangeGlobalWatermark('auto');
      }
    }
  };

  const renderPanelContent = (expanded: boolean) => (
    <>
      {/* Header + Preset + Apply All + Expand/Minimize */}
      <div className="shrink-0 flex flex-wrap items-center justify-between gap-2.5 pb-3 border-b border-slate-200/80 dark:border-slate-400/15">
        <div className="min-w-0 flex-1 space-y-0.5">
          <h2 className="font-display text-sm sm:text-base font-bold text-slate-900 dark:text-white">
            Cấu hình đầu ra &amp; xử lý video
          </h2>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            {expanded
              ? 'Chế độ khung làm việc mở rộng — tự động lưu mọi thay đổi theo thời gian thực'
              : 'Thiết lập đầu ra, biến đổi khung hình và xóa sub / lồng tiếng AI đầy đủ'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          <select
            value={presetKey}
            onChange={(e) =>
              handlePresetChange(
                e.target.value as 'default' | 'bilibili_series' | 'shorts_clean' | 'cn_dub_vi'
              )
            }
            aria-label="Chọn cấu hình nhanh"
            className="rounded-xl bg-slate-50 dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/20 px-2.5 py-1.5 text-xs font-medium text-cyan-700 dark:text-cyan-300 focus:outline-none cursor-pointer"
          >
            <option value="default">Preset: Chuẩn Reup</option>
            <option value="bilibili_series">Preset: Bilibili Series 1080p</option>
            <option value="shorts_clean">Preset: Shorts 9:16 Xóa Logo</option>
            <option value="cn_dub_vi">Preset: Xóa Sub Trung + Lồng Tiếng Việt</option>
          </select>

          <button
            type="button"
            disabled={!hasItems}
            onClick={onApplyToAll}
            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-emerald-500/15 hover:bg-emerald-500/25 disabled:opacity-40 disabled:cursor-not-allowed border border-emerald-500/35 text-emerald-700 dark:text-emerald-300 text-xs font-semibold transition whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Check className="w-3.5 h-3.5" />
            <span>Áp dụng cho tất cả</span>
          </button>

          <button
            type="button"
            onClick={() => setIsExpanded(!expanded)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-500/35 text-cyan-700 dark:text-cyan-200 text-xs font-semibold transition whitespace-nowrap shrink-0 cursor-pointer"
          >
            {expanded ? (
              <>
                <Minimize2 className="w-3.5 h-3.5" />
                <span>Thu nhỏ lại</span>
              </>
            ) : (
              <>
                <Maximize2 className="w-3.5 h-3.5" />
                <span>Mở rộng khung</span>
              </>
            )}
          </button>

          {expanded && (
            <button
              type="button"
              onClick={() => setIsExpanded(false)}
              title="Đóng khung mở rộng (Esc)"
              className="p-1.5 rounded-xl text-slate-400 hover:text-slate-700 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-white/10 transition cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>

      {/* 3 Sub-Tabs Navigation */}
      <div
        role="tablist"
        aria-label="Nhóm cấu hình xử lý video"
        className="shrink-0 grid grid-cols-1 sm:grid-cols-3 gap-1.5 p-1 rounded-xl bg-slate-100/90 dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/20"
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeSubTab === 'output'}
          onClick={() => setActiveSubTab('output')}
          className={`flex items-center justify-center gap-2 px-3 py-2 rounded-lg text-xs font-semibold transition whitespace-nowrap shrink-0 truncate cursor-pointer ${
            activeSubTab === 'output'
              ? 'bg-white dark:bg-[#192244] text-slate-900 dark:text-white shadow-sm'
              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
          }`}
        >
          <FolderOpen className="w-3.5 h-3.5 shrink-0 text-cyan-600 dark:text-cyan-300" />
          <span className="truncate">Đầu ra &amp; Lưu trữ</span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeSubTab === 'transform'}
          onClick={() => setActiveSubTab('transform')}
          className={`flex items-center justify-center gap-2 px-3 py-2 rounded-lg text-xs font-semibold transition whitespace-nowrap shrink-0 truncate cursor-pointer ${
            activeSubTab === 'transform'
              ? 'bg-white dark:bg-[#192244] text-slate-900 dark:text-white shadow-sm'
              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
          }`}
        >
          <Sliders
            className={`w-3.5 h-3.5 shrink-0 ${
              isTransformActive
                ? 'text-violet-600 dark:text-violet-300'
                : 'text-slate-400 dark:text-slate-500'
            }`}
          />
          <span className="truncate">
            Biến đổi khung hình{isTransformActive ? ' · Bật' : ''}
          </span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeSubTab === 'localization'}
          onClick={() => setActiveSubTab('localization')}
          className={`flex items-center justify-center gap-2 px-3 py-2 rounded-lg text-xs font-semibold transition whitespace-nowrap shrink-0 truncate cursor-pointer ${
            activeSubTab === 'localization'
              ? 'bg-white dark:bg-[#192244] text-slate-900 dark:text-white shadow-sm'
              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
          }`}
        >
          <Languages
            className={`w-3.5 h-3.5 shrink-0 ${
              batchLocalization.enabled
                ? 'text-emerald-600 dark:text-emerald-300'
                : 'text-slate-400 dark:text-slate-500'
            }`}
          />
          <span className="truncate">
            Sub · Dịch · Lồng tiếng{batchLocalization.enabled ? ` · ${locLangMeta.short}` : ''}
          </span>
        </button>
      </div>

      {/* Tab Body (Cap localization tab at 75% viewport height inline with slide bar; full 2-col layout when expanded) */}
      <div
        role="tabpanel"
        className={`w-full ${
          !expanded && activeSubTab === 'localization'
            ? 'flex-1 min-h-0 overflow-y-auto pr-2 [scrollbar-gutter:stable] config-slidebar'
            : ''
        }`}
      >
        {/* SUB-TAB 1: ĐẦU RA & LƯU TRỮ */}
        {activeSubTab === 'output' && (
          <div
            className={
              expanded
                ? 'grid grid-cols-1 lg:grid-cols-12 gap-4 items-stretch text-xs'
                : 'flex flex-col justify-between space-y-3 text-xs'
            }
          >
            <div className={expanded ? 'lg:col-span-7 flex flex-col justify-between space-y-3' : 'space-y-3'}>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="global-resolution" className="block text-slate-500 dark:text-slate-400 mb-1">
                    Độ phân giải
                  </label>
                  <select
                    id="global-resolution"
                    value={globalQn}
                    onChange={(e) => onChangeGlobalQn(Number(e.target.value))}
                    className={fieldSelectClass}
                  >
                    {RESOLUTION_PRESETS.map((opt) => (
                      <option key={opt.qn} value={opt.qn}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label htmlFor="global-format" className="block text-slate-500 dark:text-slate-400 mb-1">
                    Định dạng tệp
                  </label>
                  <select
                    id="global-format"
                    value={globalFormat}
                    onChange={(e) => onChangeGlobalFormat(e.target.value as OutputFormat)}
                    className={fieldSelectClass}
                  >
                    {OUTPUT_FORMATS.map((fmt) => (
                      <option key={fmt.value} value={fmt.value}>
                        {fmt.label} — {fmt.desc}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label htmlFor="global-concurrency" className="block text-slate-500 dark:text-slate-400 mb-1">
                    Số luồng tải đồng thời
                  </label>
                  <select
                    id="global-concurrency"
                    value={concurrency}
                    onChange={(e) => onChangeConcurrency(Number(e.target.value))}
                    className={`${fieldSelectClass} font-mono tabular-nums`}
                  >
                    <option value={1}>1 luồng</option>
                    <option value={2}>2 luồng</option>
                    <option value={3}>3 luồng</option>
                  </select>
                </div>

                <div>
                  <label htmlFor="global-watermark" className="block text-slate-500 dark:text-slate-400 mb-1">
                    Xóa logo gốc
                  </label>
                  <select
                    id="global-watermark"
                    value={globalWatermark}
                    onChange={(e) => onChangeGlobalWatermark(e.target.value as WatermarkMode)}
                    className={fieldSelectClass}
                  >
                    {WATERMARK_PRESETS.map((wm) => (
                      <option key={wm.value} value={wm.value}>
                        {wm.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {/* Brand Logo Row */}
              <div className="flex items-center justify-between gap-3 rounded-xl bg-slate-50 dark:bg-[#0c1021]/90 border border-slate-200 dark:border-slate-400/20 px-3.5 py-2.5">
                <div className="flex items-center gap-2 min-w-0">
                  <ImageIcon className="w-4 h-4 text-cyan-600 dark:text-cyan-300 shrink-0" />
                  <span className="font-medium text-slate-700 dark:text-slate-200 truncate">
                    Logo thương hiệu
                  </span>
                  {customLogo.dataUrl && (
                    <span
                      className={`text-[11px] font-semibold ${
                        customLogo.enabled
                          ? 'text-emerald-600 dark:text-emerald-300'
                          : 'text-slate-400 dark:text-slate-500'
                      }`}
                    >
                      · {customLogo.enabled ? 'Đang bật' : 'Đang tắt'}
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  {customLogo.dataUrl && (
                    <label className="ios-switch" title="Bật / Tắt chèn logo thương hiệu">
                      <input
                        type="checkbox"
                        checked={customLogo.enabled}
                        onChange={onToggleCustomLogo}
                      />
                      <span className="ios-slider" />
                    </label>
                  )}
                  <button
                    type="button"
                    onClick={onOpenLogoModal}
                    className="px-3 py-1 rounded-lg bg-white dark:bg-white/10 hover:bg-slate-100 dark:hover:bg-white/15 border border-slate-200 dark:border-white/10 text-cyan-700 dark:text-cyan-300 font-semibold transition cursor-pointer whitespace-nowrap"
                  >
                    {customLogo.dataUrl ? 'Chỉnh sửa logo' : 'Chèn logo riêng'}
                  </button>
                </div>
              </div>
            </div>

            {/* Auto-save & Storage Folder */}
            <div
              className={`${
                expanded ? 'lg:col-span-5 flex flex-col justify-between' : ''
              } rounded-xl bg-slate-50 dark:bg-[#0c1021]/90 border border-slate-200 dark:border-slate-400/20 p-3.5 space-y-2.5`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="inline-flex items-center gap-2 cursor-pointer font-semibold text-slate-900 dark:text-white select-none">
                  <input
                    type="checkbox"
                    checked={autoSave}
                    onChange={(e) => onToggleAutoSave(e.target.checked)}
                    className="w-4 h-4 rounded accent-emerald-500 cursor-pointer"
                  />
                  <span>Tự động lưu về máy</span>
                </label>
                <span className="text-[11px] text-slate-500 dark:text-slate-400">
                  Lưu trực tiếp về Downloads · Hỗ trợ xuất ZIP
                </span>
              </div>

              <div className="flex flex-wrap sm:flex-nowrap items-center gap-2">
                <label htmlFor="storage-subfolder" className="text-slate-500 dark:text-slate-400 shrink-0">
                  Thư mục
                </label>
                <input
                  id="storage-subfolder"
                  type="text"
                  value={subfolderName}
                  onChange={(e) => onChangeSubfolderName(e.target.value)}
                  placeholder="BiliBatch_Downloads"
                  className="flex-1 min-w-0 rounded-xl bg-white dark:bg-[#131a35] border border-slate-200 dark:border-slate-400/20 px-3 py-1.5 text-slate-900 dark:text-white font-medium font-mono focus:border-emerald-400 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={onPickFolder}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white dark:bg-white/10 hover:bg-slate-100 dark:hover:bg-white/15 border border-slate-200 dark:border-white/10 text-slate-700 dark:text-slate-100 font-medium shrink-0 cursor-pointer whitespace-nowrap"
                >
                  <FolderOpen className="w-3.5 h-3.5 text-cyan-600 dark:text-cyan-300" />
                  <span>{folderName ? `Ổ đĩa: ${folderName}` : 'Chọn thư mục'}</span>
                </button>
                {folderName && (
                  <button
                    type="button"
                    onClick={onClearFolder}
                    title="Bỏ chọn thư mục trên máy"
                    className="p-1 text-slate-400 hover:text-rose-500 cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>

              {folderNotice ? (
                <p className="text-[11px] text-amber-600 dark:text-amber-300">{folderNotice}</p>
              ) : (
                <p className="text-[11px] text-emerald-700 dark:text-emerald-300/90 truncate">
                  {folderName
                    ? `Đang lưu vào: ${folderName}${subfolderName ? `/${subfolderName}` : ''}`
                    : `Xuất ZIP theo thư mục "${subfolderName || 'BiliBatch_Downloads'}"`}
                </p>
              )}

              {onChangeBatchCiProjectId && (
                <div className="pt-2 border-t border-slate-200/80 dark:border-white/10 flex flex-wrap sm:flex-nowrap items-center gap-2">
                  <label htmlFor="storage-ci-project" className="text-slate-500 dark:text-slate-400 shrink-0">
                    Dự án CI-07
                  </label>
                  <select
                    id="storage-ci-project"
                    value={batchCiProjectId}
                    onChange={(e) => onChangeBatchCiProjectId(e.target.value)}
                    className="flex-1 min-w-0 rounded-xl bg-white dark:bg-[#131a35] border border-slate-200 dark:border-slate-400/20 px-2.5 py-1.5 text-slate-900 dark:text-white font-medium focus:border-emerald-400 focus:outline-none cursor-pointer"
                    title="Video tải xong sẽ tự động phân tích nội dung và xếp vào dự án này trong CI-07"
                  >
                    <option value="">Chưa gán dự án (vẫn lưu vào CI-07)</option>
                    {ciProjects.map((p) => (
                      <option key={p.id} value={p.id}>
                        Dự án: {p.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </div>
          </div>
        )}

        {/* SUB-TAB 2: FULL BIẾN ĐỔI KHUNG HÌNH */}
        {activeSubTab === 'transform' && (
          <VideoTransformEditor
            config={videoTransform}
            onChange={onChangeVideoTransform}
            onReset={onResetTransform}
            showResetButton
            wideLayout
          />
        )}

        {/* SUB-TAB 3: FULL XÓA SUB - DỊCH - LỒNG TIẾNG AI */}
        {activeSubTab === 'localization' && (
          <BatchLocalizationEditor
            config={batchLocalization}
            active={activeSubTab === 'localization'}
            liveSync
            wideLayout={expanded}
            onChange={onChangeBatchLocalization}
          />
        )}
      </div>
    </>
  );

  return (
    <>
      <aside
        id="output-config"
        className={`w-full h-full flex flex-col glass-card rounded-2xl p-4 sm:p-5 space-y-3.5 ${
          !isExpanded && activeSubTab === 'localization' ? 'max-h-[75vh]' : ''
        }`}
      >
        {!isExpanded ? (
          renderPanelContent(false)
        ) : (
          <div className="py-10 text-center space-y-2">
            <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
              Đang mở khung cấu hình làm việc lớn…
            </p>
            <button
              type="button"
              onClick={() => setIsExpanded(false)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-cyan-500/15 border border-cyan-500/35 text-cyan-700 dark:text-cyan-200 text-xs font-semibold cursor-pointer"
            >
              <Minimize2 className="w-3.5 h-3.5" />
              <span>Thu nhỏ về màn hình chính</span>
            </button>
          </div>
        )}
      </aside>

      {isExpanded && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Khung làm việc cấu hình đầu ra và xử lý video"
          onClick={(e) => {
            if (e.target === e.currentTarget) setIsExpanded(false);
          }}
          className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-black/75 backdrop-blur-sm"
        >
          <div className="glass-card-accent rounded-2xl w-[95vw] max-w-6xl max-h-[92vh] overflow-y-auto shadow-2xl p-5 sm:p-6 space-y-4">
            {renderPanelContent(true)}
          </div>
        </div>
      )}
    </>
  );
};
