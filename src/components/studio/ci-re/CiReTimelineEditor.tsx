import React, { useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  History,
  Save,
  Scissors,
  Sparkles,
  Trash2,
  Loader2,
  ShieldCheck,
} from 'lucide-react';
import {
  CI_RE_MAX_SOURCE_SEGMENT_DURATION,
  type CiReEdl,
  type CiReEdlSegment,
  type CiReNarrationSegment,
  type CiReSubtitleCue,
  type CiReTimelineVersion,
} from '../../../types/ciRe';

interface CiReTimelineEditorProps {
  edl: CiReEdl | null;
  sourceDurationSec: number;
  narrationSegments: CiReNarrationSegment[];
  subtitleCues: CiReSubtitleCue[];
  versions: CiReTimelineVersion[];
  busy: boolean;
  onSaveEdl: (nextEdl: CiReEdl, label?: string) => Promise<void>;
  onRestoreVersion: (versionId: string) => Promise<void>;
  onAskAiOptimize: (instruction: string) => Promise<{
    summary: string;
    suggestions: Array<{
      type: string;
      segmentId?: string;
      message: string;
      suggestedStartSec?: number;
      suggestedEndSec?: number;
      suggestedTransition?: 'cut' | 'fade' | 'dissolve';
    }>;
  } | null>;
  onSeekSource?: (sec: number) => void;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function recalcLocal(segments: CiReEdlSegment[]): { segments: CiReEdlSegment[]; total: number } {
  let cursor = 0;
  const out = segments.map((s, idx) => {
    const dur = round3(Math.max(0, s.sourceEndSeconds - s.sourceStartSeconds));
    const overlap =
      idx > 0 && s.transitionIn === 'dissolve'
        ? Math.min(Math.max(0, s.transitionDurationSeconds || 0.35), Math.min(dur * 0.3, cursor * 0.4, 0.8))
        : 0;
    const tlStart = round3(Math.max(0, cursor - overlap));
    const tlEnd = round3(tlStart + dur);
    cursor = tlEnd;
    return {
      ...s,
      order: idx + 1,
      durationSeconds: dur,
      timelineStartSeconds: tlStart,
      timelineEndSeconds: tlEnd,
    };
  });
  return { segments: out, total: round3(cursor) };
}

export const CiReTimelineEditor: React.FC<CiReTimelineEditorProps> = ({
  edl,
  sourceDurationSec,
  narrationSegments,
  subtitleCues,
  versions,
  busy,
  onSaveEdl,
  onRestoreVersion,
  onAskAiOptimize,
  onSeekSource,
}) => {
  const [aiPrompt, setAiPrompt] = useState('');
  const [aiBusy, setAiBusy] = useState(false);
  const [aiAdvice, setAiAdvice] = useState<{
    summary: string;
    suggestions: Array<{
      type: string;
      segmentId?: string;
      message: string;
    }>;
  } | null>(null);
  const [localError, setLocalError] = useState('');

  if (!edl || edl.segments.length === 0) {
    return (
      <div className="rounded-xl border border-dashed border-slate-300 dark:border-slate-700/80 p-10 text-center">
        <Scissors className="w-8 h-8 mx-auto text-slate-400 mb-2" />
        <p className="text-sm font-medium text-slate-700 dark:text-slate-200">
          Timeline chưa có phân đoạn
        </p>
        <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
          Nhấn &quot;Tạo bản dựng AI (EDL)&quot; sau khi phân tích, hoặc thêm thủ công từ Thư viện cảnh.
        </p>
      </div>
    );
  }

  const totalSec = Math.max(1, edl.actualDurationSeconds);

  const commitSegments = async (segments: CiReEdlSegment[], label?: string) => {
    setLocalError('');
    for (const seg of segments) {
      const dur = round3(seg.sourceEndSeconds - seg.sourceStartSeconds);
      if (dur <= 0.1) {
        setLocalError(`Đoạn ${seg.segmentId} có thời lượng không hợp lệ (${dur}s).`);
        return;
      }
      if (dur > CI_RE_MAX_SOURCE_SEGMENT_DURATION + 0.001) {
        setLocalError(
          `Bị chặn: Đoạn ${seg.segmentId} dài ${dur.toFixed(2)}s vượt giới hạn tối đa ${CI_RE_MAX_SOURCE_SEGMENT_DURATION.toFixed(1)}s/segment!`
        );
        return;
      }
      if (sourceDurationSec > 0 && seg.sourceEndSeconds > sourceDurationSec + 0.05) {
        setLocalError(`Đoạn ${seg.segmentId} vượt quá thời lượng video nguồn (${sourceDurationSec.toFixed(1)}s).`);
        return;
      }
    }
    const { segments: norm, total } = recalcLocal(segments);
    await onSaveEdl({ ...edl, segments: norm, actualDurationSeconds: total }, label);
  };

  const moveSeg = (idx: number, dir: -1 | 1) => {
    const next = [...edl.segments];
    const target = idx + dir;
    if (target < 0 || target >= next.length) return;
    const tmp = next[idx];
    next[idx] = next[target];
    next[target] = tmp;
    void commitSegments(next, 'Sắp xếp lại thứ tự segment');
  };

  const removeSeg = (idx: number) => {
    const next = edl.segments.filter((_, i) => i !== idx);
    void commitSegments(next, 'Xóa segment khỏi timeline');
  };

  const splitSeg = (idx: number) => {
    const seg = edl.segments[idx];
    const dur = seg.sourceEndSeconds - seg.sourceStartSeconds;
    if (dur < 1.6) {
      setLocalError('Đoạn quá ngắn (< 1.6s) để tách đôi.');
      return;
    }
    const mid = round3(seg.sourceStartSeconds + dur / 2);
    const a: CiReEdlSegment = {
      ...seg,
      sourceEndSeconds: mid,
      durationSeconds: round3(mid - seg.sourceStartSeconds),
      label: `${seg.label} (A)`,
    };
    const b: CiReEdlSegment = {
      ...seg,
      segmentId: `${seg.segmentId}_b_${Date.now().toString(36).slice(-3)}`,
      sourceStartSeconds: mid,
      durationSeconds: round3(seg.sourceEndSeconds - mid),
      label: `${seg.label} (B)`,
      transitionIn: 'cut',
    };
    const next = [...edl.segments];
    next.splice(idx, 1, a, b);
    void commitSegments(next, `Tách đôi ${seg.segmentId}`);
  };

  const updateSegField = (
    idx: number,
    patch: Partial<Pick<CiReEdlSegment, 'sourceStartSeconds' | 'sourceEndSeconds' | 'transitionIn' | 'cropMode'>>
  ) => {
    const next = edl.segments.map((s, i) => {
      if (i !== idx) return s;
      const merged = { ...s, ...patch };
      if (patch.transitionIn) {
        merged.transitionDurationSeconds = patch.transitionIn === 'cut' ? 0 : 0.35;
      }
      return merged;
    });
    void commitSegments(next, 'Chỉnh sửa segment');
  };

  const handleAiOptimize = async () => {
    setAiBusy(true);
    setLocalError('');
    try {
      const res = await onAskAiOptimize(aiPrompt || 'Tối ưu nhịp dựng và mở đầu ấn tượng hơn.');
      if (res) setAiAdvice(res);
    } catch (err: any) {
      setLocalError(String(err?.message || err));
    } finally {
      setAiBusy(false);
    }
  };

  const maxSegFound = edl.segments.reduce((m, s) => Math.max(m, s.sourceEndSeconds - s.sourceStartSeconds), 0);

  return (
    <div className="space-y-4">
      {/* Summary & Policy Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 px-3 py-2">
        <div className="flex flex-wrap items-center gap-3 text-xs">
          <span className="font-semibold text-slate-800 dark:text-slate-100">
            EDL v{edl.version}
          </span>
          <span className="text-slate-500 dark:text-slate-400">
            {edl.segments.length} phân đoạn
          </span>
          <span className="font-mono text-orange-600 dark:text-orange-400 font-semibold">
            {edl.actualDurationSeconds.toFixed(1)}s / {edl.targetDurationSeconds}s
          </span>
          <span
            className={`px-2 py-0.5 rounded-md text-[11px] font-medium flex items-center gap-1 ${
              maxSegFound <= CI_RE_MAX_SOURCE_SEGMENT_DURATION + 0.001
                ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                : 'bg-rose-500/15 text-rose-600 dark:text-rose-300'
            }`}
          >
            <ShieldCheck className="w-3.5 h-3.5" />
            Max đoạn nguồn: {maxSegFound.toFixed(2)}s / 8.0s
          </span>
        </div>

        {/* Version restore */}
        {versions.length > 0 && (
          <div className="flex items-center gap-1.5 text-xs">
            <History className="w-3.5 h-3.5 text-slate-400" />
            <select
              onChange={(e) => {
                if (e.target.value) void onRestoreVersion(e.target.value);
                e.target.value = '';
              }}
              defaultValue=""
              className="text-xs rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1 text-slate-700 dark:text-slate-200"
            >
              <option value="">Lịch sử phiên bản ({versions.length})</option>
              {versions.map((v) => (
                <option key={v.versionId} value={v.versionId}>
                  v{v.versionNumber} · {v.label} ({v.actor})
                </option>
              ))}
            </select>
          </div>
        )}
      </div>

      {localError && (
        <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 text-rose-700 dark:text-rose-300 px-3 py-2 text-xs flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{localError}</span>
        </div>
      )}

      {/* Multi-Track Visual Timeline */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-950 p-3 space-y-2 overflow-x-auto">
        <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
          Video Track ({edl.segments.length} clip · {edl.aspectRatio})
        </div>
        <div className="flex items-stretch gap-1 min-w-[600px] h-14">
          {edl.segments.map((seg) => {
            const pct = Math.max(4, (seg.durationSeconds / totalSec) * 100);
            const exceeds = seg.durationSeconds > CI_RE_MAX_SOURCE_SEGMENT_DURATION + 0.001;
            return (
              <div
                key={seg.segmentId}
                style={{ width: `${pct}%` }}
                onClick={() => onSeekSource?.(seg.sourceStartSeconds)}
                title={`${seg.label}: ${seg.sourceStartSeconds.toFixed(1)}s–${seg.sourceEndSeconds.toFixed(1)}s (${seg.durationSeconds.toFixed(1)}s)`}
                className={`relative rounded-md overflow-hidden border cursor-pointer shrink-0 group ${
                  exceeds ? 'border-rose-500 bg-rose-900/60' : 'border-orange-500/70 bg-slate-800 hover:border-orange-400'
                }`}
              >
                {seg.thumbnailUrl && (
                  <img
                    src={seg.thumbnailUrl}
                    alt={seg.segmentId}
                    className="w-full h-full object-cover opacity-55 group-hover:opacity-80 transition-opacity"
                  />
                )}
                <div className="absolute inset-0 p-1 flex flex-col justify-between text-[9px] font-mono text-white">
                  <span className="truncate font-bold">#{seg.order}</span>
                  <span className="bg-black/70 px-1 rounded w-fit">{seg.durationSeconds.toFixed(1)}s</span>
                </div>
              </div>
            );
          })}
        </div>

        {/* Narration Audio Track */}
        <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 pt-1">
          Voice / Narration Track ({narrationSegments.filter((n) => n.status === 'ready').length}/{narrationSegments.length} ready)
        </div>
        <div className="relative h-6 rounded bg-slate-900 min-w-[600px] overflow-hidden">
          {narrationSegments.map((nar) => {
            const left = Math.max(0, (nar.startSec / totalSec) * 100);
            const width = Math.max(2, ((nar.actualAudioDurationSec || nar.targetDurationSec) / totalSec) * 100);
            return (
              <div
                key={nar.voiceSegmentId}
                style={{ left: `${left}%`, width: `${Math.min(100 - left, width)}%` }}
                title={nar.text}
                className={`absolute top-0.5 bottom-0.5 rounded px-1 text-[9px] truncate flex items-center ${
                  nar.status === 'ready'
                    ? 'bg-emerald-600/80 text-white'
                    : nar.status === 'failed'
                      ? 'bg-rose-600/70 text-white'
                      : 'bg-slate-700 text-slate-200'
                }`}
              >
                {nar.text}
              </div>
            );
          })}
        </div>

        {/* Subtitle Track */}
        <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
          Subtitle Track ({subtitleCues.length} dòng)
        </div>
        <div className="relative h-5 rounded bg-slate-900 min-w-[600px] overflow-hidden">
          {subtitleCues.map((cue) => {
            const left = Math.max(0, (cue.startSec / totalSec) * 100);
            const width = Math.max(2, ((cue.endSec - cue.startSec) / totalSec) * 100);
            return (
              <div
                key={cue.id}
                style={{ left: `${left}%`, width: `${Math.min(100 - left, width)}%` }}
                title={cue.text}
                className="absolute top-0.5 bottom-0.5 rounded bg-amber-500/70 text-black px-1 text-[9px] font-medium truncate flex items-center"
              >
                {cue.text}
              </div>
            );
          })}
        </div>
      </div>

      {/* Segment Editor Table */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 overflow-x-auto bg-white dark:bg-slate-900/60">
        <table className="w-full text-xs">
          <thead className="bg-slate-50 dark:bg-slate-900 text-slate-500 dark:text-slate-400 uppercase text-[10px]">
            <tr>
              <th className="py-2 px-2 text-left">#</th>
              <th className="py-2 px-2 text-left">Cảnh / Lý do</th>
              <th className="py-2 px-2 text-left">Bắt đầu (s)</th>
              <th className="py-2 px-2 text-left">Kết thúc (s)</th>
              <th className="py-2 px-2 text-left">Dài</th>
              <th className="py-2 px-2 text-left">Chuyển cảnh</th>
              <th className="py-2 px-2 text-left">Crop</th>
              <th className="py-2 px-2 text-right">Thao tác</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
            {edl.segments.map((seg, idx) => {
              const dur = round3(seg.sourceEndSeconds - seg.sourceStartSeconds);
              const bad = dur > CI_RE_MAX_SOURCE_SEGMENT_DURATION + 0.001 || dur <= 0;
              return (
                <tr key={seg.segmentId} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                  <td className="py-2 px-2 font-mono text-slate-500">{seg.order}</td>
                  <td className="py-2 px-2 min-w-[180px]">
                    <div className="font-medium text-slate-800 dark:text-slate-100">{seg.label}</div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400 line-clamp-1">{seg.reason}</div>
                  </td>
                  <td className="py-2 px-2">
                    <input
                      type="number"
                      step={0.1}
                      min={0}
                      max={sourceDurationSec || 9999}
                      defaultValue={seg.sourceStartSeconds}
                      key={`${seg.segmentId}-s-${seg.sourceStartSeconds}`}
                      onBlur={(e) => {
                        const val = Number(e.target.value);
                        if (Number.isFinite(val) && val !== seg.sourceStartSeconds) {
                          updateSegField(idx, { sourceStartSeconds: round3(val) });
                        }
                      }}
                      className="w-20 px-1.5 py-1 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 font-mono text-xs"
                    />
                  </td>
                  <td className="py-2 px-2">
                    <input
                      type="number"
                      step={0.1}
                      min={0}
                      max={sourceDurationSec || 9999}
                      defaultValue={seg.sourceEndSeconds}
                      key={`${seg.segmentId}-e-${seg.sourceEndSeconds}`}
                      onBlur={(e) => {
                        const val = Number(e.target.value);
                        if (Number.isFinite(val) && val !== seg.sourceEndSeconds) {
                          updateSegField(idx, { sourceEndSeconds: round3(val) });
                        }
                      }}
                      className="w-20 px-1.5 py-1 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 font-mono text-xs"
                    />
                  </td>
                  <td className={`py-2 px-2 font-mono font-semibold ${bad ? 'text-rose-500' : 'text-emerald-600 dark:text-emerald-400'}`}>
                    {dur.toFixed(1)}s
                  </td>
                  <td className="py-2 px-2">
                    <select
                      value={seg.transitionIn}
                      onChange={(e) =>
                        updateSegField(idx, { transitionIn: e.target.value as 'cut' | 'fade' | 'dissolve' })
                      }
                      className="px-1.5 py-1 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs"
                    >
                      <option value="cut">Cut</option>
                      <option value="fade">Fade</option>
                      <option value="dissolve">Dissolve</option>
                    </select>
                  </td>
                  <td className="py-2 px-2">
                    <select
                      value={seg.cropMode}
                      onChange={(e) =>
                        updateSegField(idx, { cropMode: e.target.value as 'smart_crop' | 'blur_pad' | 'black_pad' })
                      }
                      className="px-1.5 py-1 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs"
                    >
                      <option value="smart_crop">Smart Crop</option>
                      <option value="blur_pad">Blur Pad</option>
                      <option value="black_pad">Black Pad</option>
                    </select>
                  </td>
                  <td className="py-2 px-2 text-right whitespace-nowrap">
                    <div className="inline-flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => moveSeg(idx, -1)}
                        disabled={idx === 0 || busy}
                        className="p-1 rounded border border-slate-200 dark:border-slate-700 disabled:opacity-30 hover:border-orange-400"
                        title="Đẩy lên"
                      >
                        <ArrowUp className="w-3 h-3" />
                      </button>
                      <button
                        type="button"
                        onClick={() => moveSeg(idx, 1)}
                        disabled={idx === edl.segments.length - 1 || busy}
                        className="p-1 rounded border border-slate-200 dark:border-slate-700 disabled:opacity-30 hover:border-orange-400"
                        title="Đẩy xuống"
                      >
                        <ArrowDown className="w-3 h-3" />
                      </button>
                      <button
                        type="button"
                        onClick={() => splitSeg(idx)}
                        disabled={busy}
                        className="p-1 rounded border border-slate-200 dark:border-slate-700 hover:border-orange-400"
                        title="Tách đôi segment"
                      >
                        <Scissors className="w-3 h-3" />
                      </button>
                      <button
                        type="button"
                        onClick={() => removeSeg(idx)}
                        disabled={busy}
                        className="p-1 rounded border border-slate-200 dark:border-slate-700 text-rose-500 hover:border-rose-400"
                        title="Xóa segment"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* AI Timeline Advice Box (Proposal Only — Never Overwrites Manual Edits) */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/60 p-3 space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <Sparkles className="w-4 h-4 text-orange-500" />
          <span className="text-xs font-semibold text-slate-800 dark:text-slate-100">
            AI Đề xuất tối ưu timeline (chỉ gợi ý, không tự ghi đè)
          </span>
        </div>
        <div className="flex gap-2">
          <input
            type="text"
            value={aiPrompt}
            onChange={(e) => setAiPrompt(e.target.value)}
            placeholder="Ví dụ: làm mở đầu kịch tính hơn, cắt ngắn bớt cảnh giữa..."
            className="flex-1 px-2.5 py-1.5 rounded-lg text-xs border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
          />
          <button
            type="button"
            onClick={handleAiOptimize}
            disabled={aiBusy}
            className="px-3 py-1.5 rounded-lg bg-orange-500 hover:bg-orange-600 text-white text-xs font-medium flex items-center gap-1.5 disabled:opacity-50"
          >
            {aiBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
            Xin gợi ý AI
          </button>
        </div>
        {aiAdvice && (
          <div className="rounded-lg bg-orange-500/10 border border-orange-500/30 p-2.5 space-y-1.5 text-xs">
            <p className="font-medium text-slate-800 dark:text-slate-100">{aiAdvice.summary}</p>
            <ul className="list-disc pl-4 space-y-1 text-slate-600 dark:text-slate-300">
              {aiAdvice.suggestions.map((s, i) => (
                <li key={i}>
                  {s.segmentId ? <span className="font-mono text-orange-600 dark:text-orange-400">[{s.segmentId}] </span> : null}
                  {s.message}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
};
