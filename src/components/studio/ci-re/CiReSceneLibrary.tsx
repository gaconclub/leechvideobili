import React, { useMemo, useState } from 'react';
import {
  CheckCircle2,
  EyeOff,
  Pin,
  Plus,
  Search,
  Sparkles,
  Star,
  AlertTriangle,
  Film,
} from 'lucide-react';
import type { CiReSceneCandidate, CiReSceneSegment } from '../../../types/ciRe';

interface CiReSceneLibraryProps {
  scenes: CiReSceneSegment[];
  onTogglePinScene: (sceneId: string, pinned: boolean) => void;
  onSetSceneStatus: (sceneId: string, status: 'selected' | 'available' | 'excluded') => void;
  onCandidateAction: (sceneId: string, candidateId: string, action: 'pin' | 'exclude') => void;
  onAddCandidateToTimeline: (scene: CiReSceneSegment, candidate: CiReSceneCandidate) => void;
  onSeekSource?: (timeSec: number) => void;
}

type FilterKey = 'all' | 'selected' | 'climax' | 'low_value' | 'duplicate' | 'excluded';

function fmtTime(sec: number): string {
  const s = Math.max(0, sec);
  const m = Math.floor(s / 60);
  const r = s - m * 60;
  return `${m}:${r.toFixed(1).padStart(4, '0')}`;
}

export const CiReSceneLibrary: React.FC<CiReSceneLibraryProps> = ({
  scenes,
  onTogglePinScene,
  onSetSceneStatus,
  onCandidateAction,
  onAddCandidateToTimeline,
  onSeekSource,
}) => {
  const [filter, setFilter] = useState<FilterKey>('all');
  const [query, setQuery] = useState('');
  const [expandedSceneId, setExpandedSceneId] = useState<string | null>(null);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return scenes.filter((sc) => {
      if (filter === 'selected' && sc.status !== 'selected') return false;
      if (filter === 'climax' && !sc.isClimax && sc.importanceScore < 80) return false;
      if (filter === 'low_value' && !sc.isLowValue) return false;
      if (filter === 'duplicate' && !sc.isDuplicate) return false;
      if (filter === 'excluded' && sc.status !== 'excluded') return false;
      if (q) {
        const hay = `${sc.description} ${sc.action} ${sc.dialogueText} ${sc.setting} ${sc.tags.join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [scenes, filter, query]);

  if (scenes.length === 0) {
    return (
      <div className="rounded-xl border border-dashed border-slate-300 dark:border-slate-700/80 p-10 text-center">
        <Film className="w-8 h-8 mx-auto text-slate-400 mb-2" />
        <p className="text-sm font-medium text-slate-700 dark:text-slate-200">
          Chưa có phân cảnh nào
        </p>
        <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
          Nạp video nguồn và nhấn &quot;Phân tích video&quot; để hệ thống tách cảnh thực tế bằng FFmpeg và đánh giá bằng AI.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {(
            [
              { k: 'all', label: `Tất cả (${scenes.length})` },
              { k: 'selected', label: `Đã chọn (${scenes.filter((s) => s.status === 'selected').length})` },
              { k: 'climax', label: 'Điểm cao / Cao trào' },
              { k: 'duplicate', label: 'Trùng lặp' },
              { k: 'low_value', label: 'Giá trị thấp' },
              { k: 'excluded', label: 'Đã loại' },
            ] as Array<{ k: FilterKey; label: string }>
          ).map((f) => (
            <button
              key={f.k}
              type="button"
              onClick={() => setFilter(f.k)}
              className={`px-2.5 py-1 rounded-md text-xs font-medium border transition-colors ${
                filter === f.k
                  ? 'bg-orange-500 text-white border-orange-500'
                  : 'bg-white dark:bg-slate-900/70 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:border-orange-400'
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>

        <div className="relative min-w-[200px]">
          <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Tìm nội dung cảnh, thoại..."
            className="w-full pl-8 pr-2.5 py-1.5 rounded-lg text-xs border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100 focus:outline-none focus:border-orange-500"
          />
        </div>
      </div>

      {/* Scene Grid */}
      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
        {filtered.map((sc) => {
          const isExpanded = expandedSceneId === sc.sceneId;
          const borderClass =
            sc.status === 'selected'
              ? 'border-emerald-500/60 bg-emerald-500/[0.04]'
              : sc.status === 'excluded'
                ? 'border-rose-500/40 opacity-70 bg-slate-50 dark:bg-slate-900/40'
                : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/60';

          return (
            <div key={sc.sceneId} className={`rounded-xl border overflow-hidden transition-all ${borderClass}`}>
              {/* Thumbnail */}
              <div className="relative aspect-video bg-slate-950 overflow-hidden group">
                {sc.thumbnailUrl ? (
                  <img
                    src={sc.thumbnailUrl}
                    alt={sc.sceneId}
                    className="w-full h-full object-cover cursor-pointer group-hover:scale-[1.02] transition-transform"
                    onClick={() => onSeekSource?.(sc.startSec)}
                  />
                ) : (
                  <div className="w-full h-full flex items-center justify-center text-slate-500 text-xs">
                    Không có ảnh
                  </div>
                )}
                <div className="absolute top-2 left-2 flex items-center gap-1">
                  <span className="px-1.5 py-0.5 rounded bg-black/75 text-white text-[10px] font-mono">
                    #{sc.sceneIndex} · {fmtTime(sc.startSec)}–{fmtTime(sc.endSec)}
                  </span>
                  <span className="px-1.5 py-0.5 rounded bg-black/75 text-orange-300 text-[10px] font-mono">
                    {sc.durationSec.toFixed(1)}s
                  </span>
                </div>
                <div className="absolute top-2 right-2 flex items-center gap-1">
                  {sc.status === 'selected' && (
                    <span className="px-1.5 py-0.5 rounded bg-emerald-600/90 text-white text-[10px] font-semibold flex items-center gap-0.5">
                      <CheckCircle2 className="w-3 h-3" /> Đã chọn
                    </span>
                  )}
                  {sc.isClimax && (
                    <span className="px-1.5 py-0.5 rounded bg-orange-500/90 text-white text-[10px] font-semibold">
                      Cao trào
                    </span>
                  )}
                </div>
                <div className="absolute bottom-2 left-2 right-2 flex items-center justify-between text-[10px] font-mono">
                  <span className="px-1.5 py-0.5 rounded bg-black/70 text-slate-100 flex items-center gap-1">
                    <Star className="w-3 h-3 text-amber-400" /> {sc.importanceScore}
                  </span>
                  <span className="px-1.5 py-0.5 rounded bg-black/70 text-slate-200">
                    {sc.candidates.length} đoạn ≤ 8s
                  </span>
                </div>
              </div>

              {/* Body */}
              <div className="p-2.5 space-y-2">
                <p className="text-xs text-slate-800 dark:text-slate-100 line-clamp-2 leading-relaxed">
                  {sc.description}
                </p>
                {sc.dialogueText && (
                  <p className="text-[11px] italic text-slate-500 dark:text-slate-400 line-clamp-1">
                    &ldquo;{sc.dialogueText}&rdquo;
                  </p>
                )}

                {(sc.isDuplicate || sc.isLowValue) && (
                  <div className="flex items-center gap-1 text-[10px] text-amber-600 dark:text-amber-400">
                    <AlertTriangle className="w-3 h-3 shrink-0" />
                    <span>{sc.isDuplicate ? 'Cảnh có thể trùng lặp' : 'Cảnh giá trị nội dung thấp'}</span>
                  </div>
                )}

                {/* Actions */}
                <div className="flex items-center justify-between gap-1.5 pt-1 border-t border-slate-100 dark:border-slate-800">
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => onTogglePinScene(sc.sceneId, !sc.userPinned)}
                      className={`px-2 py-1 rounded text-[11px] flex items-center gap-1 border transition-colors ${
                        sc.userPinned
                          ? 'bg-orange-500/15 border-orange-500 text-orange-600 dark:text-orange-300'
                          : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:border-orange-400'
                      }`}
                      title="Ghim cảnh để AI giữ lại"
                    >
                      <Pin className="w-3 h-3" /> {sc.userPinned ? 'Đã ghim' : 'Ghim'}
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        onSetSceneStatus(sc.sceneId, sc.status === 'excluded' ? 'available' : 'excluded')
                      }
                      className={`px-2 py-1 rounded text-[11px] flex items-center gap-1 border transition-colors ${
                        sc.status === 'excluded'
                          ? 'bg-rose-500/15 border-rose-500 text-rose-600 dark:text-rose-300'
                          : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:border-rose-400'
                      }`}
                    >
                      <EyeOff className="w-3 h-3" /> {sc.status === 'excluded' ? 'Khôi phục' : 'Loại'}
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={() => setExpandedSceneId(isExpanded ? null : sc.sceneId)}
                    className="px-2 py-1 rounded text-[11px] font-medium text-orange-600 dark:text-orange-400 hover:bg-orange-500/10 flex items-center gap-1"
                  >
                    <Sparkles className="w-3 h-3" />
                    {isExpanded ? 'Thu gọn' : `${sc.candidates.length} đoạn`}
                  </button>
                </div>

                {/* Expanded <=8s Candidate Segments */}
                {isExpanded && (
                  <div className="space-y-1.5 pt-2 border-t border-slate-100 dark:border-slate-800">
                    {sc.candidates.map((cand) => (
                      <div
                        key={cand.candidateId}
                        className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 bg-slate-50 dark:bg-slate-800/60 text-[11px]"
                      >
                        <div className="min-w-0">
                          <div className="font-mono text-slate-800 dark:text-slate-100">
                            {cand.label} · {cand.sourceStartSeconds.toFixed(1)}s–{cand.sourceEndSeconds.toFixed(1)}s{' '}
                            <span className="text-emerald-600 dark:text-emerald-400 font-semibold">
                              ({cand.durationSeconds.toFixed(1)}s)
                            </span>
                          </div>
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                          <button
                            type="button"
                            onClick={() => onCandidateAction(sc.sceneId, cand.candidateId, 'pin')}
                            className={`p-1 rounded border ${
                              cand.pinned
                                ? 'border-orange-500 text-orange-500 bg-orange-500/10'
                                : 'border-slate-300 dark:border-slate-600 text-slate-500'
                            }`}
                            title="Ghim đoạn con"
                          >
                            <Pin className="w-3 h-3" />
                          </button>
                          <button
                            type="button"
                            onClick={() => onAddCandidateToTimeline(sc, cand)}
                            className="px-1.5 py-1 rounded bg-orange-500 text-white hover:bg-orange-600 flex items-center gap-0.5 text-[10px] font-medium"
                            title="Chèn đoạn này vào cuối timeline"
                          >
                            <Plus className="w-3 h-3" /> Timeline
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
