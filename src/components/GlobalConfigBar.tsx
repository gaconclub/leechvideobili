import React, { useState } from 'react';
import {
  Check,
  FolderOpen,
  X,
  Image as ImageIcon,
  Sliders,
  Languages,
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
}) => {
  const [activeSubTab, setActiveSubTab] = useState<ConfigSubTab>('output');
  const [presetKey, setPresetKey] = useState<
    'default' | 'bilibili_series' | 'shorts_clean' | 'cn_dub_vi'
  >('default');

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

  return (
    <aside
      id="output-config"
      className="w-full h-full max-h-[82vh] lg:h-[500px] lg:max-h-[500px] flex flex-col glass-card rounded-2xl p-4 sm:p-5 space-y-3"
    >
      {/* Header + Preset + Apply All */}
      <div className="shrink-0 flex flex-wrap items-start justify-between gap-2 pb-3 border-b border-slate-200/80 dark:border-slate-400/15">
        <div>
          <h2 className="font-display text-sm sm:text-base font-bold text-slate-900 dark:text-white">
            Cấu hình đầu ra &amp; xử lý video
          </h2>
          <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
            Thiết lập đầu ra, biến đổi khung hình và xóa sub / lồng tiếng AI đầy đủ
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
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
        </div>
      </div>

      {/* 3 Sub-Tabs Navigation */}
      <div
        role="tablist"
        aria-label="Nhóm cấu hình xử lý video"
        className="shrink-0 grid grid-cols-3 gap-1 p-1 rounded-xl bg-slate-100/90 dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/20"
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeSubTab === 'output'}
          onClick={() => setActiveSubTab('output')}
          className={`flex items-center justify-center gap-1.5 px-2.5 py-2 rounded-lg text-xs font-semibold transition whitespace-nowrap shrink-0 truncate cursor-pointer ${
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
          className={`flex items-center justify-center gap-1.5 px-2.5 py-2 rounded-lg text-xs font-semibold transition whitespace-nowrap shrink-0 truncate cursor-pointer ${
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
          className={`flex items-center justify-center gap-1.5 px-2.5 py-2 rounded-lg text-xs font-semibold transition whitespace-nowrap shrink-0 truncate cursor-pointer ${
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

      {/* Scrollable Tab Body (uses clean vertical slide/scrollbar when content exceeds card height) */}
      <div
        role="tabpanel"
        className="flex-1 min-h-0 overflow-y-auto pr-1.5 [scrollbar-gutter:stable]"
      >
        {/* SUB-TAB 1: ĐẦU RA & LƯU TRỮ */}
        {activeSubTab === 'output' && (
          <div className="flex flex-col justify-between space-y-3 text-xs pb-0.5">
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
            <div className="flex items-center justify-between gap-3 rounded-xl bg-slate-50 dark:bg-[#0c1021]/90 border border-slate-200 dark:border-slate-400/20 px-3.5 py-2">
              <div className="flex items-center gap-2 min-w-0">
                <ImageIcon className="w-3.5 h-3.5 text-cyan-600 dark:text-cyan-300 shrink-0" />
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
                  className="px-2.5 py-1 rounded-lg bg-white dark:bg-white/10 hover:bg-slate-100 dark:hover:bg-white/15 border border-slate-200 dark:border-white/10 text-cyan-700 dark:text-cyan-300 font-semibold transition cursor-pointer whitespace-nowrap"
                >
                  {customLogo.dataUrl ? 'Chỉnh sửa' : 'Chèn logo riêng'}
                </button>
              </div>
            </div>

            {/* Auto-save & Storage Folder */}
            <div className="rounded-xl bg-slate-50 dark:bg-[#0c1021]/90 border border-slate-200 dark:border-slate-400/20 p-3.5 space-y-2.5">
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
            </div>
          </div>
        )}

        {/* SUB-TAB 2: FULL BIẾN ĐỔI KHUNG HÌNH */}
        {activeSubTab === 'transform' && (
          <div className="pb-1">
            <VideoTransformEditor
              config={videoTransform}
              onChange={onChangeVideoTransform}
              onReset={onResetTransform}
              showResetButton
            />
          </div>
        )}

        {/* SUB-TAB 3: FULL XÓA SUB - DỊCH - LỒNG TIẾNG AI */}
        {activeSubTab === 'localization' && (
          <div className="pb-1">
            <BatchLocalizationEditor
              config={batchLocalization}
              active={activeSubTab === 'localization'}
              liveSync
              onChange={onChangeBatchLocalization}
            />
          </div>
        )}
      </div>
    </aside>
  );
};
