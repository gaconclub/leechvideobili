import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Download,
  Film,
  Image as ImageIcon,
  Languages,
  Loader2,
  Play,
  RefreshCw,
  RotateCcw,
  Sliders,
  Trash2,
  XCircle,
} from 'lucide-react';
import {
  CI_RE_DEFAULT_POST_PROCESS,
  type CiReLogoPosition,
  type CiRePostProcessConfig,
  type CiReProject,
  type CiReRenderJob,
  type CiReWatermarkMode,
} from '../../../types/ciRe';
import {
  deleteCiReOutputApi,
  listCiReOutputsApi,
  type CiReSavedOutputItem,
} from '../../../lib/ciReApi';
import { BATCH_DUB_LANGUAGES, type CustomLogoConfig } from '../../../types/bilibili';
import { VideoTransformEditor } from '../../VideoTransformModal';

interface CiReRenderExportTabProps {
  project: CiReProject;
  activeJob: CiReRenderJob | null;
  jobs: CiReRenderJob[];
  onStartRender: () => void;
  onCancelJob: (jobId: string) => void;
  onOutputDeleted?: (updatedProject: CiReProject | null) => void;
  onUpdatePostProcess?: (patch: Partial<CiRePostProcessConfig>) => void;
  onOpenAudioTab?: () => void;
  defaultCustomLogo?: CustomLogoConfig;
  busyAction: string;
}

export const CiReRenderExportTab: React.FC<CiReRenderExportTabProps> = ({
  project,
  activeJob,
  jobs,
  onStartRender,
  onCancelJob,
  onOutputDeleted,
  onUpdatePostProcess,
  onOpenAudioTab,
  defaultCustomLogo,
  busyAction,
}) => {
  const logoInputRef = useRef<HTMLInputElement | null>(null);
  const pp: CiRePostProcessConfig = {
    ...CI_RE_DEFAULT_POST_PROCESS,
    ...(project.postProcess || {}),
  };
  const activePpCount = [
    pp.watermarkMode !== 'none',
    pp.mirror !== 'none',
    Math.abs((pp.zoomPercent || 100) - 100) >= 1,
    Math.abs((pp.speed || 1) - 1) >= 0.02,
    Boolean(pp.customLogoEnabled && pp.customLogoDataUrl),
  ].filter(Boolean).length;

  const isRendering = Boolean(
    activeJob && (activeJob.status === 'queued' || activeJob.status === 'running')
  );
  const out = project.outputFile;

  const [savedOutputs, setSavedOutputs] = useState<CiReSavedOutputItem[]>([]);
  const [loadingOutputs, setLoadingOutputs] = useState(false);
  const [outputScope, setOutputScope] = useState<'all' | 'project'>('all');
  const [selectedOutputKey, setSelectedOutputKey] = useState<string>('');
  const [confirmDeleteKey, setConfirmDeleteKey] = useState<string>('');
  const [deletingKey, setDeletingKey] = useState<string>('');
  const [outputsError, setOutputsError] = useState<string>('');

  const loadSavedOutputs = useCallback(async () => {
    setLoadingOutputs(true);
    setOutputsError('');
    try {
      const list = await listCiReOutputsApi();
      setSavedOutputs(list);
    } catch (err: any) {
      setOutputsError(String(err?.message || 'Không tải được danh sách video đã xuất.'));
    } finally {
      setLoadingOutputs(false);
    }
  }, []);

  useEffect(() => {
    void loadSavedOutputs();
  }, [loadSavedOutputs, project.id, out?.fileName, activeJob?.status]);

  // Reset manual preview selection when the current project renders a newer video
  const prevOutFileRef = useRef<string>(out?.fileName || '');
  useEffect(() => {
    if (out?.fileName && out.fileName !== prevOutFileRef.current) {
      setSelectedOutputKey(`${project.id}::${out.fileName}`);
    }
    prevOutFileRef.current = out?.fileName || '';
  }, [out?.fileName, project.id]);

  const currentProjectOutputItem: CiReSavedOutputItem | null = useMemo(() => {
    if (!out) return null;
    return {
      projectId: project.id,
      projectName: project.name || project.id,
      fileName: out.fileName,
      resolution: out.resolution || '',
      durationSec: Number(out.durationSec || 0),
      sizeBytes: Number(out.sizeBytes || 0),
      createdAt: out.createdAt || '',
      streamUrl: out.streamUrl,
      downloadUrl: out.downloadUrl,
      isActiveOutput: true,
    };
  }, [out, project.id, project.name]);

  const filteredOutputs = useMemo(() => {
    return outputScope === 'project'
      ? savedOutputs.filter((item) => item.projectId === project.id)
      : savedOutputs;
  }, [outputScope, savedOutputs, project.id]);

  const previewItem: CiReSavedOutputItem | null = useMemo(() => {
    if (selectedOutputKey) {
      const matched = savedOutputs.find((o) => `${o.projectId}::${o.fileName}` === selectedOutputKey);
      if (matched) return matched;
    }
    return currentProjectOutputItem || filteredOutputs[0] || savedOutputs[0] || null;
  }, [selectedOutputKey, savedOutputs, currentProjectOutputItem, filteredOutputs]);

  const handleDeleteOutput = async (item: CiReSavedOutputItem) => {
    const key = `${item.projectId}::${item.fileName}`;
    setDeletingKey(key);
    setOutputsError('');
    try {
      const res = await deleteCiReOutputApi(item.projectId, item.fileName);
      setSavedOutputs((prev) => prev.filter((o) => `${o.projectId}::${o.fileName}` !== key));
      setConfirmDeleteKey('');
      if (selectedOutputKey === key) setSelectedOutputKey('');
      onOutputDeleted?.(res.project);
    } catch (err: any) {
      setOutputsError(String(err?.message || 'Không xóa được video.'));
    } finally {
      setDeletingKey('');
    }
  };

  const formatDateShort = (iso: string) => {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleString('vi-VN', {
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  };

  const handleLogoUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !onUpdatePostProcess) return;
    if (file.size > 2.5 * 1024 * 1024) return;
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = typeof reader.result === 'string' ? reader.result : '';
      if (dataUrl) {
        onUpdatePostProcess({
          customLogoEnabled: true,
          customLogoDataUrl: dataUrl,
          customLogoFileName: file.name,
        });
      }
    };
    reader.readAsDataURL(file);
  };

  return (
    <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
      {/* Left: Post-process + Render Controls & Job History */}
      <div className="space-y-3">
        {onUpdatePostProcess && (
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/60 p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Sliders className="w-4 h-4 text-orange-500" />
                <div>
                  <h4 className="text-xs font-semibold text-slate-800 dark:text-slate-100">
                    Xử lý hậu kỳ cuối cùng (Logo · Khung hình · Tốc độ)
                  </h4>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    Áp dụng ở bước render cuối cùng trong CI-RE để tránh xử lý 2 lần khi tải.
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-1.5">
                {activePpCount > 0 && (
                  <span className="px-2 py-0.5 rounded bg-orange-500/15 border border-orange-500/35 text-orange-600 dark:text-orange-300 text-[10px] font-bold">
                    {activePpCount} tùy chọn đang bật
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => onUpdatePostProcess({ ...CI_RE_DEFAULT_POST_PROCESS })}
                  className="px-2 py-1 rounded-md border border-slate-200 dark:border-slate-700 text-[11px] text-slate-600 dark:text-slate-300 hover:border-orange-400 inline-flex items-center gap-1"
                  title="Đặt lại hậu kỳ về mặc định"
                >
                  <RotateCcw className="w-3 h-3" /> Mặc định
                </button>
              </div>
            </div>

            {/* Full Biến Đổi Khung Hình editor (live preview, speed/zoom presets, mirror) */}
            <VideoTransformEditor
              config={{
                speed: pp.speed,
                mirror: pp.mirror,
                zoomPercent: pp.zoomPercent,
              }}
              onChange={(nextTransform) =>
                onUpdatePostProcess({
                  speed: nextTransform.speed,
                  mirror: nextTransform.mirror,
                  zoomPercent: nextTransform.zoomPercent,
                })
              }
              onReset={() =>
                onUpdatePostProcess({
                  speed: 1.0,
                  mirror: 'none',
                  zoomPercent: 100,
                })
              }
              showResetButton={true}
            />

            <div className="pt-2 border-t border-slate-100 dark:border-slate-800 text-xs">
              <label className="space-y-1 block max-w-xs">
                <span className="text-[11px] text-slate-500">Xóa logo gốc (Delogo)</span>
                <select
                  value={pp.watermarkMode}
                  onChange={(e) => onUpdatePostProcess({ watermarkMode: e.target.value as CiReWatermarkMode })}
                  className="w-full rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-1.5"
                >
                  <option value="none">Không xóa (Giữ gốc)</option>
                  <option value="auto">Tự động dò góc logo</option>
                  <option value="top-right">Góc trên phải</option>
                  <option value="top-left">Góc trên trái</option>
                  <option value="bottom-right">Góc dưới phải</option>
                  <option value="bottom-left">Góc dưới trái</option>
                </select>
              </label>
            </div>

            {/* Custom Logo Overlay */}
            <div className="pt-2 border-t border-slate-100 dark:border-slate-800 space-y-2 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="flex items-center gap-2 cursor-pointer font-semibold text-slate-700 dark:text-slate-200">
                  <input
                    type="checkbox"
                    checked={pp.customLogoEnabled}
                    onChange={(e) => onUpdatePostProcess({ customLogoEnabled: e.target.checked })}
                    className="accent-orange-500"
                  />
                  <ImageIcon className="w-3.5 h-3.5 text-orange-500" />
                  <span>Chèn logo riêng (Watermark)</span>
                </label>

                <div className="flex items-center gap-1.5">
                  <input
                    ref={logoInputRef}
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    className="hidden"
                    onChange={handleLogoUpload}
                  />
                  <button
                    type="button"
                    onClick={() => logoInputRef.current?.click()}
                    className="px-2 py-1 rounded border border-slate-200 dark:border-slate-700 text-[11px] hover:border-orange-400"
                  >
                    Tải ảnh logo
                  </button>
                  {defaultCustomLogo?.dataUrl && (
                    <button
                      type="button"
                      onClick={() =>
                        onUpdatePostProcess({
                          customLogoEnabled: true,
                          customLogoDataUrl: defaultCustomLogo.dataUrl,
                          customLogoFileName: defaultCustomLogo.fileName || 'logo-he-thong.png',
                          customLogoPosition: defaultCustomLogo.position,
                          customLogoScalePercent: defaultCustomLogo.scalePercent,
                          customLogoOpacity: defaultCustomLogo.opacity,
                          customLogoMargin: defaultCustomLogo.margin,
                        })
                      }
                      className="px-2 py-1 rounded bg-orange-500/15 border border-orange-500/40 text-orange-600 dark:text-orange-300 text-[11px] font-medium"
                    >
                      Dùng logo chung
                    </button>
                  )}
                </div>
              </div>

              {pp.customLogoEnabled && (
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-1">
                  <label className="space-y-1">
                    <span className="text-[10px] text-slate-500">Vị trí</span>
                    <select
                      value={pp.customLogoPosition}
                      onChange={(e) => onUpdatePostProcess({ customLogoPosition: e.target.value as CiReLogoPosition })}
                      className="w-full rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-1.5 py-1 text-[11px]"
                    >
                      <option value="bottom-right">Dưới phải</option>
                      <option value="bottom-left">Dưới trái</option>
                      <option value="top-right">Trên phải</option>
                      <option value="top-left">Trên trái</option>
                      <option value="center">Giữa</option>
                    </select>
                  </label>
                  <label className="space-y-1">
                    <span className="text-[10px] text-slate-500">Cỡ ({pp.customLogoScalePercent}%)</span>
                    <input
                      type="range"
                      min={5}
                      max={40}
                      step={1}
                      value={pp.customLogoScalePercent}
                      onChange={(e) => onUpdatePostProcess({ customLogoScalePercent: Number(e.target.value) })}
                      className="w-full accent-orange-500"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-[10px] text-slate-500">Độ rõ ({Math.round(pp.customLogoOpacity * 100)}%)</span>
                    <input
                      type="range"
                      min={0.2}
                      max={1.0}
                      step={0.05}
                      value={pp.customLogoOpacity}
                      onChange={(e) => onUpdatePostProcess({ customLogoOpacity: Number(e.target.value) })}
                      className="w-full accent-orange-500"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-[10px] text-slate-500">Lề ({pp.customLogoMargin}px)</span>
                    <input
                      type="range"
                      min={0}
                      max={80}
                      step={2}
                      value={pp.customLogoMargin}
                      onChange={(e) => onUpdatePostProcess({ customLogoMargin: Number(e.target.value) })}
                      className="w-full accent-orange-500"
                    />
                  </label>
                  {pp.customLogoDataUrl && (
                    <div className="col-span-2 sm:col-span-4 flex items-center justify-between gap-2 rounded bg-slate-50 dark:bg-slate-950/60 px-2 py-1 border border-slate-200 dark:border-slate-800">
                      <div className="flex items-center gap-2 min-w-0">
                        <img
                          src={pp.customLogoDataUrl}
                          alt="Logo preview"
                          className="h-6 max-w-[80px] object-contain rounded bg-slate-200/60 dark:bg-slate-800 px-1"
                        />
                        <span className="text-[11px] text-slate-600 dark:text-slate-300 truncate">
                          {pp.customLogoFileName || 'logo.png'}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => onUpdatePostProcess({ customLogoEnabled: false, customLogoDataUrl: '', customLogoFileName: '' })}
                        className="text-[10px] text-rose-500 hover:underline shrink-0"
                      >
                        Gỡ logo
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        )}

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/60 p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h4 className="text-sm font-semibold text-slate-800 dark:text-slate-100">
                Xuất video hoàn chỉnh (FFmpeg)
              </h4>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                {project.outputConfig.aspectRatio} · {project.outputConfig.resolution} · {project.outputConfig.fps}fps · H.264/AAC MP4
              </p>
            </div>
            <div className="flex items-center gap-2">
              {isRendering && activeJob ? (
                <button
                  type="button"
                  onClick={() => onCancelJob(activeJob.jobId)}
                  className="px-3 py-2 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold flex items-center gap-1.5"
                >
                  <XCircle className="w-4 h-4" /> Hủy render
                </button>
              ) : (
                <button
                  type="button"
                  onClick={onStartRender}
                  disabled={!project.edl || project.edl.segments.length === 0 || Boolean(busyAction)}
                  className="px-4 py-2 rounded-lg bg-orange-500 hover:bg-orange-600 text-white text-xs font-semibold flex items-center gap-1.5 disabled:opacity-50"
                >
                  {busyAction === 'render' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4" />}
                  Render Video
                </button>
              )}
            </div>
          </div>

          {project.localizationConfig?.enabled && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-[11px] text-emerald-700 dark:text-emerald-300">
              <div className="flex items-center gap-1.5 min-w-0">
                <Languages className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">
                  Đang bật <strong>Sub · Dịch · Lồng tiếng đầy đủ</strong> (
                  {BATCH_DUB_LANGUAGES.find((l) => l.code === project.localizationConfig?.targetLanguage)?.short ||
                    project.localizationConfig.targetLanguage.toUpperCase()}{' '}
                  · {project.localizationConfig.aiBrainMode} · giọng{' '}
                  {project.localizationConfig.voiceEngine === 'vieneu'
                    ? 'VieNeu'
                    : project.localizationConfig.voiceName}{' '}
                  · {project.localizationConfig.subtitleStyle}) — gộp chung 1 lần render cuối cùng.
                </span>
              </div>
              {onOpenAudioTab && (
                <button
                  type="button"
                  onClick={onOpenAudioTab}
                  className="text-[11px] font-semibold underline shrink-0 cursor-pointer"
                >
                  Chỉnh sửa
                </button>
              )}
            </div>
          )}

          {activeJob && (
            <div className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 p-3 space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-slate-700 dark:text-slate-200">{activeJob.stageLabel}</span>
                <span className="font-mono font-semibold text-orange-600 dark:text-orange-400">
                  {activeJob.progressPct}%
                </span>
              </div>
              <div className="w-full h-2 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                <div
                  className={`h-full transition-all duration-300 ${
                    activeJob.status === 'failed'
                      ? 'bg-rose-500'
                      : activeJob.status === 'completed'
                        ? 'bg-emerald-500'
                        : 'bg-orange-500'
                  }`}
                  style={{ width: `${Math.min(100, Math.max(0, activeJob.progressPct))}%` }}
                />
              </div>
              {activeJob.etaSec !== null && activeJob.status === 'running' && (
                <div className="text-[11px] text-slate-500 font-mono">
                  Ước tính còn lại: ~{activeJob.etaSec}s · Đoạn {activeJob.currentSegmentIndex || 0}/{activeJob.totalSegments || 0}
                </div>
              )}
              {activeJob.errorMessage && (
                <p className="text-xs text-rose-500">{activeJob.errorMessage}</p>
              )}
            </div>
          )}

        </div>

        {/* Render Jobs History */}
        {jobs.length > 0 && (
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/60 p-3 space-y-2">
            <div className="text-xs font-semibold text-slate-800 dark:text-slate-100">
              Lịch sử render ({jobs.length})
            </div>
            <div className="space-y-1.5 max-h-48 overflow-y-auto">
              {jobs.map((j) => (
                <div
                  key={j.jobId}
                  className="flex items-center justify-between text-[11px] rounded-md px-2 py-1.5 bg-slate-50 dark:bg-slate-950/60"
                >
                  <span className="font-mono text-slate-600 dark:text-slate-300 truncate max-w-[200px]">
                    {j.outputFileName || j.jobId}
                  </span>
                  <span
                    className={`font-semibold ${
                      j.status === 'completed'
                        ? 'text-emerald-500'
                        : j.status === 'failed'
                          ? 'text-rose-500'
                          : j.status === 'cancelled'
                            ? 'text-amber-500'
                            : 'text-orange-500'
                    }`}
                  >
                    {j.status} ({j.progressPct}%)
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Right: Output Video Preview, Downloads & Previous Sessions History */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/60 p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-sm font-semibold text-slate-800 dark:text-slate-100">
            <Film className="w-4 h-4 text-orange-500" />
            Xem trước & Tải video đầu ra
          </div>
          {previewItem && (
            <div className="flex items-center gap-2">
              <a
                href={previewItem.downloadUrl}
                className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold flex items-center gap-1.5"
              >
                <Download className="w-3.5 h-3.5" /> Tải MP4
              </a>
              <button
                type="button"
                onClick={() => {
                  const k = `${previewItem.projectId}::${previewItem.fileName}`;
                  setConfirmDeleteKey(k);
                }}
                disabled={deletingKey === `${previewItem.projectId}::${previewItem.fileName}`}
                className="px-2.5 py-1.5 rounded-lg border border-rose-500/40 bg-rose-500/10 hover:bg-rose-500/20 text-rose-600 dark:text-rose-300 text-xs font-semibold flex items-center gap-1"
              >
                <Trash2 className="w-3.5 h-3.5" /> Xóa
              </button>
            </div>
          )}
        </div>

        {!previewItem ? (
          <div className="aspect-video rounded-xl border border-dashed border-slate-300 dark:border-slate-700 flex items-center justify-center text-xs text-slate-500 text-center px-4">
            Chưa có video đầu ra. Nhấn &quot;Render Video&quot; để xuất tệp MP4 thực tế.
          </div>
        ) : (
          <div className="space-y-2.5">
            <div className="rounded-xl bg-black overflow-hidden flex items-center justify-center max-h-[420px]">
              <video
                key={previewItem.streamUrl}
                controls
                src={previewItem.streamUrl}
                className="max-h-[420px] w-auto"
              />
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono text-slate-600 dark:text-slate-300">
              <div className="min-w-0 truncate">
                <span className="font-semibold text-slate-800 dark:text-slate-100">{previewItem.fileName}</span>
                {previewItem.projectId !== project.id && (
                  <span className="ml-2 text-[10px] font-sans text-orange-600 dark:text-orange-400">
                    ({previewItem.projectName})
                  </span>
                )}
              </div>
              <span className="shrink-0">
                {[
                  previewItem.resolution,
                  previewItem.durationSec > 0 ? `${previewItem.durationSec.toFixed(1)}s` : '',
                  `${(previewItem.sizeBytes / (1024 * 1024)).toFixed(2)} MB`,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            </div>
            {confirmDeleteKey === `${previewItem.projectId}::${previewItem.fileName}` && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-200">
                <span>Xóa vĩnh viễn tệp video này khỏi ổ đĩa?</span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => void handleDeleteOutput(previewItem)}
                    disabled={deletingKey === `${previewItem.projectId}::${previewItem.fileName}`}
                    className="px-2.5 py-1 rounded bg-rose-600 hover:bg-rose-700 text-white font-semibold flex items-center gap-1 disabled:opacity-50"
                  >
                    {deletingKey === `${previewItem.projectId}::${previewItem.fileName}` && (
                      <Loader2 className="w-3 h-3 animate-spin" />
                    )}
                    Xác nhận xóa
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDeleteKey('')}
                    className="px-2.5 py-1 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200"
                  >
                    Hủy
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {/* Saved Outputs From Previous Sessions */}
        <div className="border-t border-slate-200 dark:border-slate-800 pt-3 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-xs font-semibold text-slate-800 dark:text-slate-100">
              Video đã xuất các phiên trước ({filteredOutputs.length})
            </div>
            <div className="flex items-center gap-1.5">
              <div className="inline-flex rounded-lg border border-slate-200 dark:border-slate-700 p-0.5 text-[10px]">
                <button
                  type="button"
                  onClick={() => setOutputScope('all')}
                  className={`px-2 py-0.5 rounded-md font-medium ${
                    outputScope === 'all'
                      ? 'bg-orange-500 text-white'
                      : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  Tất cả phiên
                </button>
                <button
                  type="button"
                  onClick={() => setOutputScope('project')}
                  className={`px-2 py-0.5 rounded-md font-medium ${
                    outputScope === 'project'
                      ? 'bg-orange-500 text-white'
                      : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  Dự án này
                </button>
              </div>
              <button
                type="button"
                onClick={() => void loadSavedOutputs()}
                disabled={loadingOutputs}
                title="Làm mới danh sách video đã xuất"
                className="p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 hover:border-orange-400 text-slate-500 dark:text-slate-300"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingOutputs ? 'animate-spin' : ''}`} />
              </button>
            </div>
          </div>

          {outputsError && (
            <p className="text-[11px] text-rose-500">{outputsError}</p>
          )}

          {filteredOutputs.length === 0 ? (
            <p className="text-[11px] text-slate-500 dark:text-slate-400 py-3 text-center rounded-lg border border-dashed border-slate-200 dark:border-slate-800">
              {loadingOutputs ? 'Đang tải danh sách video...' : 'Chưa có video nào được lưu trong phạm vi này.'}
            </p>
          ) : (
            <div className="space-y-1.5 max-h-60 overflow-y-auto pr-0.5">
              {filteredOutputs.map((item) => {
                const key = `${item.projectId}::${item.fileName}`;
                const isSelected = previewItem
                  ? `${previewItem.projectId}::${previewItem.fileName}` === key
                  : false;
                const isConfirming = confirmDeleteKey === key;
                const isDeleting = deletingKey === key;

                return (
                  <div
                    key={key}
                    className={`rounded-lg border px-2.5 py-2 transition-colors ${
                      isSelected
                        ? 'border-orange-500/70 bg-orange-500/10'
                        : 'border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/50 hover:border-slate-300 dark:hover:border-slate-700'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => setSelectedOutputKey(key)}
                        className="min-w-0 flex-1 text-left space-y-0.5"
                      >
                        <div className="text-[11px] font-mono font-medium text-slate-800 dark:text-slate-100 truncate">
                          {item.fileName}
                        </div>
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] text-slate-500 dark:text-slate-400">
                          <span className="font-medium text-slate-600 dark:text-slate-300 truncate max-w-[160px]">
                            {item.projectName}
                          </span>
                          {item.resolution && <span>{item.resolution}</span>}
                          {item.durationSec > 0 && <span>{item.durationSec.toFixed(1)}s</span>}
                          <span>{(item.sizeBytes / (1024 * 1024)).toFixed(2)} MB</span>
                          {item.createdAt && <span>{formatDateShort(item.createdAt)}</span>}
                        </div>
                      </button>

                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() => setSelectedOutputKey(key)}
                          className={`px-2 py-1 rounded text-[10px] font-semibold flex items-center gap-1 ${
                            isSelected
                              ? 'bg-orange-500 text-white'
                              : 'border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:border-orange-400'
                          }`}
                        >
                          <Play className="w-2.5 h-2.5" /> {isSelected ? 'Đang xem' : 'Xem'}
                        </button>
                        <a
                          href={item.downloadUrl}
                          title="Tải MP4"
                          className="p-1.5 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-emerald-600 dark:text-emerald-400 hover:border-emerald-500"
                        >
                          <Download className="w-3 h-3" />
                        </a>
                        {isConfirming ? (
                          <>
                            <button
                              type="button"
                              onClick={() => void handleDeleteOutput(item)}
                              disabled={isDeleting}
                              className="px-2 py-1 rounded bg-rose-600 hover:bg-rose-700 text-white text-[10px] font-semibold disabled:opacity-50"
                            >
                              {isDeleting ? '...' : 'Xác nhận'}
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteKey('')}
                              className="px-1.5 py-1 rounded border border-slate-300 dark:border-slate-700 text-[10px] text-slate-600 dark:text-slate-300"
                            >
                              Hủy
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteKey(key)}
                            title="Xóa video"
                            className="p-1.5 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-rose-500 hover:border-rose-400"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
