import React from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Film,
  Loader2,
  Play,
  RefreshCw,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import type { CiReProject, CiReRenderJob } from '../../../types/ciRe';

interface CiReRenderExportTabProps {
  project: CiReProject;
  activeJob: CiReRenderJob | null;
  jobs: CiReRenderJob[];
  onStartRender: () => void;
  onCancelJob: (jobId: string) => void;
  onRunQc: () => void;
  busyAction: string;
}

export const CiReRenderExportTab: React.FC<CiReRenderExportTabProps> = ({
  project,
  activeJob,
  jobs,
  onStartRender,
  onCancelJob,
  onRunQc,
  busyAction,
}) => {
  const isRendering = Boolean(
    activeJob && (activeJob.status === 'queued' || activeJob.status === 'running')
  );
  const qc = project.qcReport;
  const out = project.outputFile;

  return (
    <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
      {/* Left: Render Controls & Job History */}
      <div className="space-y-3">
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

          {/* QC Report */}
          <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-3 space-y-2">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-800 dark:text-slate-100">
                <ShieldCheck className="w-4 h-4 text-emerald-500" />
                Kiểm tra chất lượng (QC)
              </div>
              {out && (
                <button
                  type="button"
                  onClick={onRunQc}
                  disabled={Boolean(busyAction)}
                  className="px-2 py-1 rounded border border-slate-200 dark:border-slate-700 text-[11px] flex items-center gap-1 hover:border-orange-400"
                >
                  <RefreshCw className={`w-3 h-3 ${busyAction === 'qc' ? 'animate-spin' : ''}`} />
                  Chạy lại QC
                </button>
              )}
            </div>

            {!qc ? (
              <p className="text-xs text-slate-500 dark:text-slate-400">
                QC sẽ tự động chạy ngay sau khi render hoàn tất.
              </p>
            ) : (
              <div className="space-y-2 text-xs">
                <div
                  className={`rounded-md px-2.5 py-1.5 flex items-center gap-2 ${
                    qc.status === 'passed'
                      ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                      : qc.status === 'warning'
                        ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                        : 'bg-rose-500/15 text-rose-600 dark:text-rose-300'
                  }`}
                >
                  {qc.status === 'passed' ? (
                    <CheckCircle2 className="w-4 h-4 shrink-0" />
                  ) : (
                    <AlertTriangle className="w-4 h-4 shrink-0" />
                  )}
                  <span>{qc.summary}</span>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-3 gap-1.5 text-[11px] font-mono">
                  <div className="rounded bg-slate-100 dark:bg-slate-800/70 px-2 py-1">
                    Res: {qc.fileChecks.resolution}
                  </div>
                  <div className="rounded bg-slate-100 dark:bg-slate-800/70 px-2 py-1">
                    Dài: {qc.fileChecks.durationSec?.toFixed(1)}s
                  </div>
                  <div className="rounded bg-slate-100 dark:bg-slate-800/70 px-2 py-1">
                    FPS: {qc.fileChecks.fps}
                  </div>
                  <div className="rounded bg-slate-100 dark:bg-slate-800/70 px-2 py-1">
                    Codec: {qc.fileChecks.videoCodec}/{qc.fileChecks.audioCodec || 'none'}
                  </div>
                  <div className="rounded bg-slate-100 dark:bg-slate-800/70 px-2 py-1 text-emerald-600 dark:text-emerald-400">
                    MaxSeg: {qc.fileChecks.maxSegmentDurationFound.toFixed(2)}s
                  </div>
                  <div className="rounded bg-slate-100 dark:bg-slate-800/70 px-2 py-1">
                    Sub: {qc.fileChecks.hasSubtitles ? 'Có' : 'Không'}
                  </div>
                </div>

                {qc.issues.length > 0 && (
                  <ul className="space-y-1 text-[11px] text-amber-700 dark:text-amber-300">
                    {qc.issues.map((it) => (
                      <li key={it.id} className="flex items-start gap-1.5">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                        <span>
                          {it.message} — <span className="text-slate-500 dark:text-slate-400">{it.suggestion}</span>
                        </span>
                      </li>
                    ))}
                  </ul>
                )}

                {qc.aiContentNotes.length > 0 && (
                  <div className="border-t border-slate-200 dark:border-slate-800 pt-2">
                    <div className="text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1">
                      Nhận xét AI QC:
                    </div>
                    <ul className="list-disc pl-4 space-y-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                      {qc.aiContentNotes.map((n, i) => (
                        <li key={i}>{n}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}
          </div>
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

      {/* Right: Output Video Preview & Downloads */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/60 p-4 space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 text-sm font-semibold text-slate-800 dark:text-slate-100">
            <Film className="w-4 h-4 text-orange-500" />
            Xem trước & Tải video đầu ra
          </div>
          {out && (
            <a
              href={out.downloadUrl}
              className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold flex items-center gap-1.5"
            >
              <Download className="w-3.5 h-3.5" /> Tải MP4
            </a>
          )}
        </div>

        {!out ? (
          <div className="aspect-video rounded-xl border border-dashed border-slate-300 dark:border-slate-700 flex items-center justify-center text-xs text-slate-500">
            Chưa có video đầu ra. Nhấn &quot;Render Video&quot; để xuất tệp MP4 thực tế.
          </div>
        ) : (
          <div className="space-y-3">
            <div className="rounded-xl bg-black overflow-hidden flex items-center justify-center max-h-[460px]">
              <video
                key={out.streamUrl}
                controls
                src={out.streamUrl}
                className="max-h-[460px] w-auto"
              />
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono text-slate-600 dark:text-slate-300">
              <span>{out.fileName}</span>
              <span>
                {out.resolution} · {out.durationSec.toFixed(1)}s · {(out.sizeBytes / (1024 * 1024)).toFixed(2)} MB
              </span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
