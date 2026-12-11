import React, { useState } from 'react';
import {
  Check,
  FolderOpen,
  X,
  Image as ImageIcon,
  Sliders,
  Languages,
  Gauge,
  FlipHorizontal2,
  ZoomIn,
  RotateCcw,
  Settings2,
} from 'lucide-react';
import {
  BATCH_DUB_LANGUAGES,
  BatchAiBrainMode,
  BatchAspectFitMode,
  BatchAspectRatio,
  BatchDubLanguage,
  BatchLocalizationConfig,
  BatchSubRemoveMode,
  BatchTranslationStyle,
  BatchVoiceEngine,
  CustomLogoConfig,
  DEFAULT_BATCH_LOCALIZATION,
  GeminiTtsVoiceId,
  MirrorMode,
  OUTPUT_FORMATS,
  OutputFormat,
  RESOLUTION_PRESETS,
  VideoTransformConfig,
  WATERMARK_PRESETS,
  WatermarkMode,
} from '../types/bilibili';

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
  onOpenTransformModal: () => void;
  onChangeVideoTransform: (cfg: VideoTransformConfig) => void;
  onResetTransform: () => void;
  onOpenLocalizationModal: () => void;
  onChangeBatchLocalization: (cfg: BatchLocalizationConfig) => void;
  onToggleLocalization: () => void;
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

const SPEED_PRESETS = [0.75, 0.9, 1, 1.1, 1.25, 1.5];
const ZOOM_PRESETS = [85, 90, 100, 110, 120];

const DUB_VOICES: { id: GeminiTtsVoiceId; label: string }[] = [
  { id: 'Kore', label: 'Kore · Nữ truyền cảm (Đề xuất)' },
  { id: 'Aoede', label: 'Aoede · Nữ nhẹ nhàng, kể chuyện' },
  { id: 'Leda', label: 'Leda · Nữ trẻ trung, tự nhiên' },
  { id: 'Zephyr', label: 'Zephyr · Nữ sáng, năng động' },
  { id: 'Sulafat', label: 'Sulafat · Nữ ấm áp, cảm xúc' },
  { id: 'Puck', label: 'Puck · Nam hoạt bát, review' },
  { id: 'Fenrir', label: 'Fenrir · Nam trầm, kịch tính' },
  { id: 'Charon', label: 'Charon · Nam sâu lắng, thuyết minh' },
  { id: 'Orus', label: 'Orus · Nam chững chạc' },
  { id: 'Gacrux', label: 'Gacrux · Nam điềm tĩnh' },
];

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
  onOpenLocalizationModal,
  onChangeBatchLocalization,
  onToggleLocalization,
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

  const previewTransform = [
    videoTransform.mirror === 'horizontal' ? 'scaleX(-1)' : '',
    videoTransform.mirror === 'vertical' ? 'scaleY(-1)' : '',
    `scale(${videoTransform.zoomPercent / 100})`,
  ]
    .filter(Boolean)
    .join(' ');

  const mirrorLabel =
    videoTransform.mirror === 'horizontal'
      ? 'Lật ngang'
      : videoTransform.mirror === 'vertical'
      ? 'Lật dọc'
      : 'Không lật';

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
      className="w-full h-full flex flex-col glass-card rounded-2xl p-4 sm:p-5 space-y-3.5"
    >
      {/* Header + Preset + Apply All */}
      <div className="flex flex-wrap items-start justify-between gap-2 pb-3 border-b border-slate-200/80 dark:border-slate-400/15">
        <div>
          <h2 className="font-display text-sm sm:text-base font-bold text-slate-900 dark:text-white">
            Cấu hình đầu ra &amp; xử lý video
          </h2>
          <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
            Thiết lập nhanh đầu ra, biến đổi khung hình và xóa sub/lồng tiếng AI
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
        className="grid grid-cols-3 gap-1 p-1 rounded-xl bg-slate-100/90 dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/20"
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

      {/* SUB-TAB 1: ĐẦU RA & LƯU TRỮ */}
      {activeSubTab === 'output' && (
        <div role="tabpanel" className="flex-1 flex flex-col justify-between space-y-3 text-xs">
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

      {/* SUB-TAB 2: BIẾN ĐỔI KHUNG HÌNH */}
      {activeSubTab === 'transform' && (
        <div role="tabpanel" className="flex-1 flex flex-col justify-between space-y-3 text-xs">
          {/* Compact Live Preview */}
          <div className="flex items-center justify-between gap-3 rounded-xl bg-slate-50 dark:bg-[#0c1021]/90 border border-slate-200 dark:border-slate-400/20 p-2.5">
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-32 h-[72px] rounded-lg bg-black overflow-hidden border border-slate-300/30 flex items-center justify-center shrink-0 select-none">
                <div
                  className="w-full h-full bg-gradient-to-br from-[#131a35] via-[#1c2345] to-[#0c1021] flex items-center justify-center gap-1 text-white transition-transform duration-150 border border-violet-500/40"
                  style={{ transform: previewTransform }}
                >
                  <span className="px-1 py-0.5 rounded bg-violet-600 text-[9px] font-bold">T</span>
                  <span className="text-[10px] font-display font-bold">VIDEO</span>
                  <span className="px-1 py-0.5 rounded bg-cyan-500 text-slate-950 text-[9px] font-bold">P</span>
                </div>
              </div>
              <div className="min-w-0 space-y-0.5">
                <div className="font-mono font-bold tabular-nums text-cyan-700 dark:text-cyan-300 truncate">
                  {videoTransform.speed}x · {mirrorLabel} · Zoom {videoTransform.zoomPercent}%
                </div>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-snug">
                  {videoTransform.zoomPercent < 100
                    ? 'Thu nhỏ nội dung giữ nguyên khung'
                    : videoTransform.zoomPercent > 100
                    ? 'Phóng to cắt vừa khung hình gốc'
                    : 'Giữ nguyên kích thước khung hình 100%'}
                </p>
              </div>
            </div>

            {isTransformActive && (
              <button
                type="button"
                onClick={onResetTransform}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white dark:bg-white/10 hover:bg-rose-500/15 text-slate-600 dark:text-slate-300 hover:text-rose-600 dark:hover:text-rose-300 border border-slate-200 dark:border-white/10 text-[11px] font-semibold transition whitespace-nowrap shrink-0 cursor-pointer"
              >
                <RotateCcw className="w-3 h-3" />
                <span>Đặt lại</span>
              </button>
            )}
          </div>

          {/* Speed Control */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="inline-speed-range" className="flex items-center gap-1.5 font-semibold text-slate-800 dark:text-slate-200">
                <Gauge className="w-3.5 h-3.5 text-cyan-600 dark:text-cyan-300" />
                <span>Tốc độ phát</span>
              </label>
              <span className="font-mono font-semibold text-cyan-700 dark:text-cyan-300 tabular-nums">
                {videoTransform.speed.toFixed(2).replace(/\.00$/, '.0')}x
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {SPEED_PRESETS.map((val) => (
                <button
                  key={val}
                  type="button"
                  onClick={() => onChangeVideoTransform({ ...videoTransform, speed: val })}
                  className={`px-2 py-1 text-[11px] font-mono font-medium rounded-lg border transition cursor-pointer ${
                    Math.abs(videoTransform.speed - val) < 0.01
                      ? 'bg-violet-600 text-white border-violet-500'
                      : 'bg-slate-50 dark:bg-[#0c1021] text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-400/20 hover:bg-slate-100 dark:hover:bg-white/5'
                  }`}
                >
                  {val === 1 ? '1.0x' : `${val}x`}
                </button>
              ))}
              <input
                id="inline-speed-range"
                type="range"
                min={0.5}
                max={2.0}
                step={0.05}
                value={videoTransform.speed}
                onChange={(e) =>
                  onChangeVideoTransform({
                    ...videoTransform,
                    speed: Number(Number(e.target.value).toFixed(2)),
                  })
                }
                className="flex-1 min-w-[90px] accent-violet-500 cursor-pointer"
              />
            </div>
          </div>

          {/* Mirror Mode */}
          <div className="space-y-1.5">
            <div className="flex items-center gap-1.5 font-semibold text-slate-800 dark:text-slate-200">
              <FlipHorizontal2 className="w-3.5 h-3.5 text-cyan-600 dark:text-cyan-300" />
              <span>Lật gương video</span>
            </div>
            <div className="grid grid-cols-3 gap-2">
              {(
                [
                  { id: 'none', label: 'Không lật' },
                  { id: 'horizontal', label: 'Lật ngang' },
                  { id: 'vertical', label: 'Lật dọc' },
                ] as { id: MirrorMode; label: string }[]
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => onChangeVideoTransform({ ...videoTransform, mirror: opt.id })}
                  className={`px-2.5 py-1.5 text-xs font-medium rounded-xl border transition whitespace-nowrap cursor-pointer ${
                    videoTransform.mirror === opt.id
                      ? 'bg-violet-600 text-white border-violet-500'
                      : 'bg-slate-50 dark:bg-[#0c1021] text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-400/20 hover:bg-slate-100 dark:hover:bg-white/5'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          {/* Zoom Control */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="inline-zoom-range" className="flex items-center gap-1.5 font-semibold text-slate-800 dark:text-slate-200">
                <ZoomIn className="w-3.5 h-3.5 text-cyan-600 dark:text-cyan-300" />
                <span>Thu nhỏ / Phóng to</span>
              </label>
              <span className="font-mono font-semibold text-cyan-700 dark:text-cyan-300 tabular-nums">
                {videoTransform.zoomPercent}%
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {ZOOM_PRESETS.map((val) => (
                <button
                  key={val}
                  type="button"
                  onClick={() => onChangeVideoTransform({ ...videoTransform, zoomPercent: val })}
                  className={`px-2 py-1 text-[11px] font-mono font-medium rounded-lg border transition cursor-pointer ${
                    videoTransform.zoomPercent === val
                      ? 'bg-violet-600 text-white border-violet-500'
                      : 'bg-slate-50 dark:bg-[#0c1021] text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-400/20 hover:bg-slate-100 dark:hover:bg-white/5'
                  }`}
                >
                  {val}%
                </button>
              ))}
              <input
                id="inline-zoom-range"
                type="range"
                min={50}
                max={150}
                step={1}
                value={videoTransform.zoomPercent}
                onChange={(e) =>
                  onChangeVideoTransform({
                    ...videoTransform,
                    zoomPercent: Math.round(Number(e.target.value)),
                  })
                }
                className="flex-1 min-w-[90px] accent-violet-500 cursor-pointer"
              />
            </div>
          </div>
        </div>
      )}

      {/* SUB-TAB 3: XÓA SUB - DỊCH - LỒNG TIẾNG AI */}
      {activeSubTab === 'localization' && (
        <div role="tabpanel" className="flex-1 flex flex-col justify-between space-y-3 text-xs">
          {/* Master Enable Toggle */}
          <div
            className={`flex items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5 transition ${
              batchLocalization.enabled
                ? 'bg-emerald-500/[0.08] border-emerald-500/40'
                : 'bg-slate-50 dark:bg-[#0c1021]/90 border-slate-200 dark:border-slate-400/20'
            }`}
          >
            <div className="min-w-0">
              <div className="font-bold text-slate-900 dark:text-white truncate">
                Kích hoạt Xóa Sub · Dịch &amp; Lồng Tiếng AI
              </div>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                {batchLocalization.enabled
                  ? `Đang bật · Tự động xử lý sau khi tải video gốc`
                  : 'Tự động xóa sub Trung, dịch đúng ngữ cảnh và lồng tiếng khớp câu'}
              </p>
            </div>
            <label
              className="ios-switch shrink-0"
              title="Bật / Tắt xóa sub Trung, dịch & lồng tiếng AI"
            >
              <input
                type="checkbox"
                checked={batchLocalization.enabled}
                onChange={onToggleLocalization}
              />
              <span className="ios-slider" />
            </label>
          </div>

          {/* Core Inline Controls */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <div>
              <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                Bộ não AI dịch thuật
              </label>
              <select
                value={batchLocalization.aiBrainMode}
                onChange={(e) =>
                  onChangeBatchLocalization({
                    ...batchLocalization,
                    aiBrainMode: e.target.value as BatchAiBrainMode,
                  })
                }
                className={fieldSelectClass}
              >
                <option value="gemini">Gemini AI (Cloud · Nhanh nhất)</option>
                <option value="hybrid">Tự động dự phòng (Gemini → Local)</option>
                <option value="muse">Whisper/OCR + AI Muse (0đ Gemini)</option>
                <option value="local">Local Offline (Whisper + Ollama)</option>
              </select>
            </div>

            <div>
              <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                Ngôn ngữ đầu ra
              </label>
              <select
                value={batchLocalization.targetLanguage}
                onChange={(e) =>
                  onChangeBatchLocalization({
                    ...batchLocalization,
                    targetLanguage: e.target.value as BatchDubLanguage,
                  })
                }
                className={fieldSelectClass}
              >
                {BATCH_DUB_LANGUAGES.map((lang) => (
                  <option key={lang.code} value={lang.code}>
                    {lang.label}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                Xóa phụ đề tiếng Trung
              </label>
              <select
                value={
                  batchLocalization.removeChineseSub ? batchLocalization.subRemoveMode : 'none'
                }
                onChange={(e) => {
                  const val = e.target.value as BatchSubRemoveMode;
                  onChangeBatchLocalization({
                    ...batchLocalization,
                    removeChineseSub: val !== 'none',
                    subRemoveMode: val,
                  });
                }}
                className={fieldSelectClass}
              >
                <option value="auto_detect">AI tự quét vùng sub Trung</option>
                <option value="blur_band">Làm mờ vùng sub (tự khớp)</option>
                <option value="delogo_band">Nội suy xóa chữ (Delogo)</option>
                <option value="black_bar">Dải nền đen điện ảnh</option>
                <option value="none">Không xóa sub gốc</option>
              </select>
            </div>

            <div>
              <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                Tỷ lệ khung hình xuất
              </label>
              <div className="flex items-center gap-1.5">
                <select
                  value={batchLocalization.aspectRatio}
                  onChange={(e) =>
                    onChangeBatchLocalization({
                      ...batchLocalization,
                      aspectRatio: e.target.value as BatchAspectRatio,
                    })
                  }
                  className={fieldSelectClass}
                >
                  <option value="original">Giữ nguyên khung gốc</option>
                  <option value="9:16">9:16 (Shorts / TikTok)</option>
                  <option value="16:9">16:9 (YouTube ngang)</option>
                  <option value="1:1">1:1 (Vuông)</option>
                </select>
                {batchLocalization.aspectRatio !== 'original' && (
                  <select
                    aria-label="Cách ghép khung"
                    value={batchLocalization.aspectFitMode}
                    onChange={(e) =>
                      onChangeBatchLocalization({
                        ...batchLocalization,
                        aspectFitMode: e.target.value as BatchAspectFitMode,
                      })
                    }
                    className="rounded-xl bg-slate-50 dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/20 px-2 py-2 text-xs text-slate-900 dark:text-white cursor-pointer shrink-0"
                  >
                    <option value="blur_pad">Nền mờ</option>
                    <option value="cover">Cắt vừa</option>
                  </select>
                )}
              </div>
            </div>

            <div>
              <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                Công cụ &amp; Giọng lồng tiếng
              </label>
              <div className="flex items-center gap-1.5">
                <select
                  aria-label="Công cụ TTS"
                  value={batchLocalization.voiceEngine}
                  onChange={(e) =>
                    onChangeBatchLocalization({
                      ...batchLocalization,
                      voiceEngine: e.target.value as BatchVoiceEngine,
                    })
                  }
                  className="rounded-xl bg-slate-50 dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/20 px-2 py-2 text-xs font-medium text-slate-900 dark:text-white cursor-pointer shrink-0"
                >
                  <option value="gemini">Gemini TTS</option>
                  <option value="vieneu">VieNeu-TTS</option>
                </select>
                {batchLocalization.voiceEngine === 'gemini' ? (
                  <select
                    aria-label="Chọn giọng Gemini"
                    value={batchLocalization.voiceName}
                    onChange={(e) =>
                      onChangeBatchLocalization({
                        ...batchLocalization,
                        voiceName: e.target.value as GeminiTtsVoiceId,
                      })
                    }
                    className={fieldSelectClass}
                  >
                    {DUB_VOICES.map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.label}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    type="text"
                    value={batchLocalization.vieneuVoiceId}
                    onChange={(e) =>
                      onChangeBatchLocalization({
                        ...batchLocalization,
                        vieneuVoiceId: e.target.value,
                      })
                    }
                    placeholder="Mặc định VieNeu"
                    className={`${fieldSelectClass} cursor-text`}
                  />
                )}
              </div>
            </div>

            <div>
              <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                Phong cách biên dịch
              </label>
              <select
                value={batchLocalization.translationStyle}
                onChange={(e) =>
                  onChangeBatchLocalization({
                    ...batchLocalization,
                    translationStyle: e.target.value as BatchTranslationStyle,
                  })
                }
                className={fieldSelectClass}
              >
                <option value="natural_drama">Phim ngắn / Hội thoại tự nhiên</option>
                <option value="energetic_review">Review / Kể chuyện cuốn hút</option>
                <option value="documentary">Kiến thức / Thuyết minh chuẩn</option>
                <option value="literal">Dịch sát nghĩa gốc</option>
              </select>
            </div>
          </div>

          {/* Toggles + Deep Config Footer */}
          <div className="flex flex-wrap items-center justify-between gap-2.5 pt-1">
            <div className="flex flex-wrap items-center gap-3">
              <label className="inline-flex items-center gap-1.5 cursor-pointer text-slate-700 dark:text-slate-200 select-none">
                <input
                  type="checkbox"
                  checked={batchLocalization.burnNewSubtitles}
                  onChange={(e) =>
                    onChangeBatchLocalization({
                      ...batchLocalization,
                      burnNewSubtitles: e.target.checked,
                    })
                  }
                  className="w-4 h-4 rounded accent-emerald-500 cursor-pointer"
                />
                <span>Gắn phụ đề mới</span>
              </label>

              <label className="inline-flex items-center gap-1.5 cursor-pointer text-slate-700 dark:text-slate-200 select-none">
                <input
                  type="checkbox"
                  checked={batchLocalization.preserveOriginalBgm}
                  onChange={(e) =>
                    onChangeBatchLocalization({
                      ...batchLocalization,
                      preserveOriginalBgm: e.target.checked,
                      originalAudioVolume: e.target.checked
                        ? Math.max(0.1, batchLocalization.originalAudioVolume || 0.14)
                        : 0,
                    })
                  }
                  className="w-4 h-4 rounded accent-emerald-500 cursor-pointer"
                />
                <span>Giữ nhạc nền gốc</span>
              </label>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() =>
                  onChangeBatchLocalization({
                    ...DEFAULT_BATCH_LOCALIZATION,
                    enabled: batchLocalization.enabled,
                  })
                }
                title="Khôi phục cài đặt mặc định"
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-slate-100 dark:bg-white/5 hover:bg-slate-200 dark:hover:bg-white/10 text-slate-600 dark:text-slate-300 text-[11px] font-medium transition cursor-pointer"
              >
                <RotateCcw className="w-3 h-3" />
                <span>Mặc định</span>
              </button>

              <button
                type="button"
                onClick={onOpenLocalizationModal}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-500/35 text-cyan-700 dark:text-cyan-300 text-[11px] font-semibold transition whitespace-nowrap cursor-pointer"
              >
                <Settings2 className="w-3.5 h-3.5" />
                <span>Chi tiết, Font Sub &amp; Nghe thử</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </aside>
  );
};
