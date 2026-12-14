import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  X,
  GraduationCap,
  Sparkles,
  Loader2,
  CheckCircle2,
  AlertTriangle,
  Plus,
  Trash2,
  RotateCcw,
  BookOpen,
  History,
  SlidersHorizontal,
  ArrowRight,
  ShieldCheck,
} from 'lucide-react';
import type { BatchDubLanguage, BatchTranslationStyle } from '../types/bilibili';
import { fetchWithNetworkRetry, formatFriendlyFetchError } from '../utils/networkFetch';

export interface MuseGlossaryItemView {
  id: string;
  source: string;
  target: string;
  note?: string;
  addedAt: number;
}

export interface MuseFewShotItemView {
  id: string;
  source: string;
  target: string;
  category: string;
  lesson: string;
  addedAt: number;
}

export interface MuseTrainingLineDiffView {
  id: number;
  source: string;
  museBefore: string;
  museAfter?: string;
  geminiGold: string;
  issue: string;
  completenessOk: boolean;
}

export interface MuseTrainingSessionView {
  id: string;
  timestamp: number;
  targetLanguage: BatchDubLanguage;
  focusStyle: BatchTranslationStyle;
  usedCustomSamples: boolean;
  sampleCount: number;
  scoreBefore: number;
  scoreAfter: number;
  completenessBefore: number;
  completenessAfter: number;
  naturalnessBefore: number;
  naturalnessAfter: number;
  diagnosisSummary: string;
  newRulesAdded: string[];
  newGlossaryAdded: number;
  newFewShotsAdded: number;
  lineComparisons: MuseTrainingLineDiffView[];
}

export interface MuseTrainingStateView {
  version: number;
  playbookVersion: number;
  geminiCoachPerVideo: boolean;
  masterRules: string[];
  glossary: MuseGlossaryItemView[];
  fewShots: MuseFewShotItemView[];
  learnedWeaknesses: string[];
  lastTrainedAt?: number;
  lastScoreBefore?: number;
  lastScoreAfter?: number;
  lastCompletenessBefore?: number;
  lastCompletenessAfter?: number;
  totalSessions: number;
  trainingHistory: MuseTrainingSessionView[];
  geminiAvailable: boolean;
}

export interface MuseTrainingJobView {
  jobId: string;
  status: 'running' | 'completed' | 'error';
  stepLabel: string;
  startedAt: number;
  updatedAt: number;
  finishedAt?: number;
  targetLanguage: BatchDubLanguage;
  focusStyle: BatchTranslationStyle;
  session?: MuseTrainingSessionView;
  error?: string;
}

interface MuseTrainerModalProps {
  isOpen: boolean;
  onClose: () => void;
  defaultLanguage?: BatchDubLanguage;
  defaultStyle?: BatchTranslationStyle;
  onStateChanged?: (state: MuseTrainingStateView) => void;
}

type TrainerTab = 'rules' | 'glossary' | 'fewShots' | 'history';

const STYLE_LABELS: { value: BatchTranslationStyle; label: string }[] = [
  { value: 'natural_drama', label: 'Phim ngắn / Hội thoại tự nhiên' },
  { value: 'energetic_review', label: 'Review / Kể chuyện cuốn hút' },
  { value: 'documentary', label: 'Kiến thức / Thuyết minh chuẩn' },
  { value: 'literal', label: 'Sát nghĩa gốc' },
];

export const MuseTrainerModal: React.FC<MuseTrainerModalProps> = ({
  isOpen,
  onClose,
  defaultLanguage = 'vi',
  defaultStyle = 'natural_drama',
  onStateChanged,
}) => {
  const [state, setState] = useState<MuseTrainingStateView | null>(null);
  const [activeJob, setActiveJob] = useState<MuseTrainingJobView | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [loading, setLoading] = useState(false);
  const [training, setTraining] = useState(false);
  const [savingConfig, setSavingConfig] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [noticeMsg, setNoticeMsg] = useState('');
  const [focusStyle, setFocusStyle] = useState<BatchTranslationStyle>(defaultStyle);
  const [customSamples, setCustomSamples] = useState('');
  const [activeTab, setActiveTab] = useState<TrainerTab>('rules');
  const [selectedSession, setSelectedSession] = useState<MuseTrainingSessionView | null>(null);

  // Editable rules draft + new glossary input
  const [newRuleText, setNewRuleText] = useState('');
  const [newGlossSource, setNewGlossSource] = useState('');
  const [newGlossTarget, setNewGlossTarget] = useState('');
  const [newGlossNote, setNewGlossNote] = useState('');
  const [confirmReset, setConfirmReset] = useState(false);

  const applyJobSnapshot = (job: MuseTrainingJobView | null | undefined, nextState: MuseTrainingStateView) => {
    if (!job) {
      setActiveJob(null);
      setTraining(false);
      return;
    }
    setActiveJob(job);
    if (job.status === 'running') {
      setTraining(true);
      setErrorMsg('');
      setNoticeMsg(job.stepLabel || 'Gemini đang đào tạo AI Muse...');
    } else if (job.status === 'completed') {
      setTraining(false);
      if (job.session) {
        setSelectedSession(job.session);
        setNoticeMsg(
          `Huấn luyện hoàn tất! Điểm dịch Muse tăng từ ${job.session.scoreBefore} -> ${job.session.scoreAfter}/100 (độ đủ chữ: ${job.session.completenessBefore}% -> ${job.session.completenessAfter}%). Đã cập nhật Giáo trình v${nextState.playbookVersion}.`
        );
      }
    } else if (job.status === 'error') {
      setTraining(false);
      setNoticeMsg('');
      setErrorMsg(job.error || 'Quá trình huấn luyện gặp lỗi.');
    }
  };

  const loadState = async () => {
    setLoading(true);
    setErrorMsg('');
    try {
      const res = await fetchWithNetworkRetry('/api/muse-trainer/state', undefined, {
        retries: 1,
        baseDelayMs: 500,
      });
      const data = await res.json();
      if (!res.ok || !data?.ok) {
        throw new Error(data?.error || 'Không tải được trạng thái huấn luyện Muse.');
      }
      const next = data.state as MuseTrainingStateView;
      const job = (data.activeJob || null) as MuseTrainingJobView | null;
      setState(next);
      onStateChanged?.(next);
      if (next.trainingHistory.length > 0 && !selectedSession) {
        setSelectedSession(next.trainingHistory[0]);
      }
      if (job && job.status === 'running') {
        applyJobSnapshot(job, next);
      } else {
        setActiveJob(job);
        setTraining(false);
      }
    } catch (err: any) {
      setErrorMsg(formatFriendlyFetchError(err, 'Không tải được giáo trình Muse Trainer.'));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (isOpen) {
      setFocusStyle(defaultStyle);
      setNoticeMsg('');
      setErrorMsg('');
      setConfirmReset(false);
      void loadState();
    }
  }, [isOpen, defaultStyle]);

  // Poll running training job status until finished or closed
  useEffect(() => {
    if (!isOpen || !training) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const res = await fetch('/api/muse-trainer/state');
        if (!res.ok || cancelled) return;
        const data = await res.json();
        if (!data?.ok || cancelled) return;
        const nextState = data.state as MuseTrainingStateView;
        const job = (data.activeJob || null) as MuseTrainingJobView | null;
        setState(nextState);
        onStateChanged?.(nextState);
        applyJobSnapshot(job, nextState);
      } catch {
        // Ignore transient poll network hiccup
      }
    };
    const timer = window.setInterval(() => {
      void poll();
    }, 1200);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [isOpen, training]);

  // Elapsed timer during active training
  useEffect(() => {
    if (!isOpen || !training || !activeJob?.startedAt) {
      setElapsedSec(0);
      return;
    }
    const updateElapsed = () => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - activeJob.startedAt) / 1000)));
    };
    updateElapsed();
    const timer = window.setInterval(updateElapsed, 1000);
    return () => window.clearInterval(timer);
  }, [isOpen, training, activeJob?.startedAt]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const handleToggleCoachPerVideo = async (enabled: boolean) => {
    if (!state) return;
    setSavingConfig(true);
    setErrorMsg('');
    try {
      const res = await fetch('/api/muse-trainer/config', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ geminiCoachPerVideo: enabled }),
      });
      const data = await res.json();
      if (!res.ok || !data?.ok) throw new Error(data?.error || 'Cập nhật thất bại.');
      setState(data.state);
      onStateChanged?.(data.state);
    } catch (err: any) {
      setErrorMsg(formatFriendlyFetchError(err, 'Không lưu được tùy chọn hướng dẫn từng video.'));
    } finally {
      setSavingConfig(false);
    }
  };

  const handleStartTraining = async () => {
    setTraining(true);
    setErrorMsg('');
    setNoticeMsg('Đang khởi động phiên huấn luyện Gemini → AI Muse...');
    try {
      const res = await fetch('/api/muse-trainer/train', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          customSamples: customSamples.trim() || undefined,
          targetLanguage: defaultLanguage,
          focusStyle,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data?.ok) {
        throw new Error(data?.error || 'Quá trình huấn luyện thất bại.');
      }
      const nextState = data.state as MuseTrainingStateView;
      const job = data.job as MuseTrainingJobView;
      setState(nextState);
      onStateChanged?.(nextState);
      applyJobSnapshot(job, nextState);
    } catch (err: any) {
      setTraining(false);
      setNoticeMsg('');
      setErrorMsg(formatFriendlyFetchError(err, 'Gemini huấn luyện Muse gặp lỗi.'));
    }
  };

  const handleAddRule = async () => {
    const cleaned = newRuleText.trim();
    if (!cleaned || !state) return;
    setSavingConfig(true);
    setErrorMsg('');
    try {
      const nextRules = [cleaned, ...state.masterRules].slice(0, 18);
      const res = await fetch('/api/muse-trainer/config', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ masterRules: nextRules }),
      });
      const data = await res.json();
      if (!res.ok || !data?.ok) throw new Error(data?.error || 'Không thêm được luật mới.');
      setState(data.state);
      onStateChanged?.(data.state);
      setNewRuleText('');
      setNoticeMsg('Đã bổ sung luật dịch mới vào giáo trình của Muse.');
    } catch (err: any) {
      setErrorMsg(formatFriendlyFetchError(err, 'Thêm luật dịch thất bại.'));
    } finally {
      setSavingConfig(false);
    }
  };

  const handleDeleteRule = async (idx: number) => {
    if (!state || state.masterRules.length <= 1) return;
    setSavingConfig(true);
    try {
      const nextRules = state.masterRules.filter((_, i) => i !== idx);
      const res = await fetch('/api/muse-trainer/config', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ masterRules: nextRules }),
      });
      const data = await res.json();
      if (res.ok && data?.ok) {
        setState(data.state);
        onStateChanged?.(data.state);
      }
    } finally {
      setSavingConfig(false);
    }
  };

  const handleAddGlossary = async () => {
    if (!newGlossSource.trim() || !newGlossTarget.trim()) return;
    setSavingConfig(true);
    setErrorMsg('');
    try {
      const res = await fetch('/api/muse-trainer/config', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          addGlossary: {
            source: newGlossSource.trim(),
            target: newGlossTarget.trim(),
            note: newGlossNote.trim() || undefined,
          },
        }),
      });
      const data = await res.json();
      if (!res.ok || !data?.ok) throw new Error(data?.error || 'Không thêm được từ điển.');
      setState(data.state);
      onStateChanged?.(data.state);
      setNewGlossSource('');
      setNewGlossTarget('');
      setNewGlossNote('');
    } catch (err: any) {
      setErrorMsg(formatFriendlyFetchError(err, 'Không lưu được mục từ điển.'));
    } finally {
      setSavingConfig(false);
    }
  };

  const handleDeleteItem = async (kind: 'glossary' | 'fewShot', id: string) => {
    setSavingConfig(true);
    try {
      const res = await fetch(`/api/muse-trainer/item/${kind}/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      const data = await res.json();
      if (res.ok && data?.ok) {
        setState(data.state);
        onStateChanged?.(data.state);
      }
    } finally {
      setSavingConfig(false);
    }
  };

  const handleResetStore = async () => {
    setSavingConfig(true);
    setErrorMsg('');
    try {
      const res = await fetch('/api/muse-trainer/reset', { method: 'POST' });
      const data = await res.json();
      if (!res.ok || !data?.ok) throw new Error(data?.error || 'Không khôi phục được mặc định.');
      setState(data.state);
      onStateChanged?.(data.state);
      setSelectedSession(null);
      setConfirmReset(false);
      setNoticeMsg('Đã khôi phục giáo trình Muse về mặc định ban đầu.');
    } catch (err: any) {
      setErrorMsg(formatFriendlyFetchError(err, 'Đặt lại thất bại.'));
    } finally {
      setSavingConfig(false);
    }
  };

  const modalContent = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Gemini Đào Tạo Dịch Thuật Cho AI Muse"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-[90] flex items-center justify-center p-3 sm:p-5 bg-black/70 backdrop-blur-sm"
    >
      <div className="w-full max-w-4xl max-h-[90vh] flex flex-col overflow-hidden rounded-2xl bg-white dark:bg-[#0d1226] border border-slate-200 dark:border-violet-400/30 shadow-2xl">
        {/* Pinned Header */}
        <div className="shrink-0 flex items-start justify-between gap-4 border-b border-slate-200/80 dark:border-slate-400/20 px-5 sm:px-6 pt-5 pb-3.5">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-violet-500/20 to-cyan-500/20 border border-violet-400/35 flex items-center justify-center shrink-0">
              <GraduationCap className="w-5 h-5 text-violet-600 dark:text-violet-300" />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-base sm:text-lg font-bold text-slate-900 dark:text-white">
                  Gemini Đào Tạo Dịch Thuật Cho AI Muse
                </h2>
                {state && (
                  <span className="text-[11px] font-bold px-2 py-0.5 rounded-md bg-violet-500/15 text-violet-700 dark:text-violet-300 border border-violet-500/30 whitespace-nowrap">
                    Giáo trình v{state.playbookVersion} · {state.totalSessions} buổi học
                  </span>
                )}
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Dùng Gemini làm thầy kèm cặp: phát hiện lỗi sót chữ, sửa xưng hô, đúc kết luật &amp; mẫu câu chuẩn để Muse dịch đầy đủ và tự nhiên như Gemini.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Đóng"
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-white/10 transition cursor-pointer shrink-0"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 min-h-0 overflow-y-auto p-5 sm:p-6 space-y-5 config-slidebar">

        {loading && !state ? (
          <div className="py-12 flex items-center justify-center gap-2 text-sm text-slate-500 dark:text-slate-400">
            <Loader2 className="w-4 h-4 animate-spin" />
            <span>Đang tải giáo trình huấn luyện...</span>
          </div>
        ) : (
          <>
            {/* Missing Gemini Key Warning */}
            {state && !state.geminiAvailable && (
              <div className="rounded-xl bg-amber-500/10 border border-amber-500/30 p-3 flex items-start gap-2.5 text-xs text-amber-800 dark:text-amber-300">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <div>
                  Chưa phát hiện API Key Gemini khả dụng. Vào{' '}
                  <strong>Cài đặt &gt; Kết nối API Gemini</strong> thêm ít nhất 1 key để Gemini có thể huấn luyện và rà sót chữ cho Muse.
                </div>
              </div>
            )}

            {/* Live Co-Pilot Toggle */}
            {state && (
              <div className="rounded-xl bg-emerald-500/5 border border-emerald-500/25 p-3.5 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-start gap-2.5 max-w-2xl">
                  <ShieldCheck className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                  <div className="space-y-0.5">
                    <div className="text-xs font-bold text-slate-900 dark:text-white">
                      Gemini kèm cặp &amp; rà sót chữ trực tiếp trên từng video (Khuyên bật)
                    </div>
                    <p className="text-[11px] text-slate-600 dark:text-slate-400 leading-relaxed">
                      Trước khi Muse dịch: Gemini sửa lỗi đồng âm Whisper và chốt bảng xưng hô. Sau khi Muse dịch xong: Gemini quét lại các câu dịch thiếu vế/cụt chữ để cứu kịp thời và tự lưu bài học vào giáo trình cho các video sau.
                    </p>
                  </div>
                </div>
                <label className="inline-flex items-center gap-2 cursor-pointer shrink-0">
                  <input
                    type="checkbox"
                    disabled={savingConfig}
                    checked={state.geminiCoachPerVideo}
                    onChange={(e) => void handleToggleCoachPerVideo(e.target.checked)}
                    className="w-4 h-4 accent-emerald-500 rounded cursor-pointer"
                  />
                  <span className="text-xs font-bold text-emerald-700 dark:text-emerald-300">
                    {state.geminiCoachPerVideo ? 'Đang bật' : 'Đang tắt'}
                  </span>
                </label>
              </div>
            )}

            {/* Self-Play Training Session Launcher */}
            <div className="rounded-xl bg-slate-50 dark:bg-[#131a35]/85 border border-slate-200 dark:border-slate-400/20 p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-bold text-slate-900 dark:text-white">
                  <Sparkles className="w-4 h-4 text-violet-500" />
                  <span>Phiên huấn luyện &amp; nâng cấp não dịch AI Muse</span>
                </div>
                {state?.lastScoreAfter !== undefined && (
                  <div className="text-xs font-semibold text-cyan-700 dark:text-cyan-300">
                    Lần gần nhất: {state.lastScoreBefore ?? 0} <ArrowRight className="inline w-3 h-3" />{' '}
                    <span className="text-emerald-600 dark:text-emerald-400 font-bold">
                      {state.lastScoreAfter}/100
                    </span>{' '}
                    (Đủ chữ: {state.lastCompletenessBefore ?? 0}% → {state.lastCompletenessAfter ?? 0}%)
                  </div>
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                    Trọng tâm văn phong huấn luyện
                  </label>
                  <select
                    value={focusStyle}
                    onChange={(e) => setFocusStyle(e.target.value as BatchTranslationStyle)}
                    disabled={training}
                    className="w-full rounded-xl bg-white dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/20 px-3 py-2 text-xs font-medium text-slate-900 dark:text-white focus:outline-none focus:border-violet-400"
                  >
                    {STYLE_LABELS.map((s) => (
                      <option key={s.value} value={s.value}>
                        {s.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="sm:col-span-2">
                  <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                    Câu thoại gốc từng bị dịch sót (tùy chọn — bỏ trống để Gemini tự tạo 8 câu bẫy khó)
                  </label>
                  <textarea
                    rows={2}
                    value={customSamples}
                    onChange={(e) => setCustomSamples(e.target.value)}
                    disabled={training}
                    placeholder="Ví dụ dán vài dòng tiếng Trung hay bị sót chữ, mỗi câu 1 dòng..."
                    className="w-full rounded-xl bg-white dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/20 px-3 py-2 text-xs text-slate-900 dark:text-white focus:outline-none focus:border-violet-400 resize-y"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3">
                <span className="text-[11px] text-slate-500 dark:text-slate-400">
                  Quy trình: Gemini ra đề → Muse làm thử → Gemini soi lỗi sót chữ &amp; đúc kết luật/từ điển → Muse thi lại kiểm chứng.
                </span>
                <button
                  type="button"
                  disabled={training || !state?.geminiAvailable}
                  onClick={() => void handleStartTraining()}
                  className="inline-flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-bold text-white bg-gradient-to-r from-violet-600 to-cyan-500 hover:brightness-110 disabled:opacity-50 cursor-pointer shrink-0"
                >
                  {training ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <GraduationCap className="w-4 h-4" />
                  )}
                  <span>{training ? 'Gemini đang đào tạo Muse...' : 'Bắt đầu Gemini huấn luyện Muse'}</span>
                </button>
              </div>
            </div>

            {noticeMsg && (
              <div className="rounded-xl bg-cyan-500/10 border border-cyan-500/30 px-3.5 py-2.5 text-xs text-cyan-800 dark:text-cyan-200 flex items-center justify-between gap-2">
                <div className="flex items-start gap-2">
                  {training ? (
                    <Loader2 className="w-4 h-4 text-cyan-600 dark:text-cyan-400 animate-spin shrink-0 mt-0.5" />
                  ) : (
                    <CheckCircle2 className="w-4 h-4 text-cyan-600 dark:text-cyan-400 shrink-0 mt-0.5" />
                  )}
                  <span>{noticeMsg}</span>
                </div>
                {training && (
                  <span className="font-mono text-[11px] font-bold text-cyan-700 dark:text-cyan-300 shrink-0">
                    {elapsedSec}s
                  </span>
                )}
              </div>
            )}
            {errorMsg && (
              <div className="rounded-xl bg-rose-500/10 border border-rose-500/30 px-3.5 py-2.5 text-xs text-rose-700 dark:text-rose-300">
                {errorMsg}
              </div>
            )}

            {/* Latest / Selected Training Evaluation Result */}
            {selectedSession && (
              <div className="rounded-xl bg-white dark:bg-[#090d1c] border border-violet-500/30 p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200/70 dark:border-slate-400/15 pb-2.5">
                  <div>
                    <div className="text-xs font-bold text-slate-900 dark:text-white">
                      Kết quả đối chiếu trước &amp; sau khi Gemini dạy ({selectedSession.sampleCount} câu)
                    </div>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                      {selectedSession.diagnosisSummary}
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-2 text-[11px] font-bold">
                    <span className="px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-white/5 text-slate-700 dark:text-slate-200">
                      Tổng điểm: {selectedSession.scoreBefore} →{' '}
                      <span className="text-emerald-600 dark:text-emerald-400">
                        {selectedSession.scoreAfter}/100
                      </span>
                    </span>
                    <span className="px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-white/5 text-slate-700 dark:text-slate-200">
                      Đủ chữ: {selectedSession.completenessBefore}% →{' '}
                      <span className="text-emerald-600 dark:text-emerald-400">
                        {selectedSession.completenessAfter}%
                      </span>
                    </span>
                    <span className="px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-white/5 text-slate-700 dark:text-slate-200">
                      Tự nhiên: {selectedSession.naturalnessBefore} →{' '}
                      <span className="text-cyan-600 dark:text-cyan-300">
                        {selectedSession.naturalnessAfter}
                      </span>
                    </span>
                  </div>
                </div>

                <div className="max-h-64 overflow-y-auto space-y-2 pr-1">
                  {selectedSession.lineComparisons.map((line) => (
                    <div
                      key={line.id}
                      className="rounded-lg bg-slate-50 dark:bg-[#121831] border border-slate-200/70 dark:border-slate-400/15 p-2.5 text-[11px] space-y-1"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-semibold text-slate-900 dark:text-white break-words min-w-0">
                          #{line.id}: {line.source}
                        </span>
                        <span
                          className={`px-2 py-0.5 rounded font-semibold shrink-0 ${
                            line.completenessOk
                              ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                              : 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                          }`}
                        >
                          {line.issue}
                        </span>
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-1">
                        <div className="text-slate-500 dark:text-slate-400 break-words min-w-0">
                          <span className="font-semibold text-rose-500">Trước học:</span> {line.museBefore}
                        </div>
                        <div className="text-slate-700 dark:text-slate-200 break-words min-w-0">
                          <span className="font-semibold text-emerald-600 dark:text-emerald-400">Sau học:</span>{' '}
                          {line.museAfter || '—'}
                        </div>
                        <div className="text-slate-600 dark:text-slate-300 break-words min-w-0">
                          <span className="font-semibold text-violet-600 dark:text-violet-300">Chuẩn Gemini:</span>{' '}
                          {line.geminiGold}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Knowledge Base Tabs */}
            {state && (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 dark:border-slate-400/20 pb-2">
                  <div className="flex flex-wrap gap-1.5">
                    <button
                      type="button"
                      onClick={() => setActiveTab('rules')}
                      className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold cursor-pointer transition ${
                        activeTab === 'rules'
                          ? 'bg-violet-600 text-white'
                          : 'bg-slate-100 dark:bg-white/5 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-white/10'
                      }`}
                    >
                      <SlidersHorizontal className="w-3.5 h-3.5" />
                      <span>Luật dịch ({state.masterRules.length})</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setActiveTab('glossary')}
                      className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold cursor-pointer transition ${
                        activeTab === 'glossary'
                          ? 'bg-violet-600 text-white'
                          : 'bg-slate-100 dark:bg-white/5 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-white/10'
                      }`}
                    >
                      <BookOpen className="w-3.5 h-3.5" />
                      <span>Từ điển lóng ({state.glossary.length})</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setActiveTab('fewShots')}
                      className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold cursor-pointer transition ${
                        activeTab === 'fewShots'
                          ? 'bg-violet-600 text-white'
                          : 'bg-slate-100 dark:bg-white/5 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-white/10'
                      }`}
                    >
                      <Sparkles className="w-3.5 h-3.5" />
                      <span>Câu mẫu chuẩn ({state.fewShots.length})</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setActiveTab('history')}
                      className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold cursor-pointer transition ${
                        activeTab === 'history'
                          ? 'bg-violet-600 text-white'
                          : 'bg-slate-100 dark:bg-white/5 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-white/10'
                      }`}
                    >
                      <History className="w-3.5 h-3.5" />
                      <span>Lịch sử ({state.trainingHistory.length})</span>
                    </button>
                  </div>

                  {!confirmReset ? (
                    <button
                      type="button"
                      onClick={() => setConfirmReset(true)}
                      className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-500 hover:text-rose-500 cursor-pointer"
                    >
                      <RotateCcw className="w-3 h-3" />
                      <span>Đặt lại giáo trình gốc</span>
                    </button>
                  ) : (
                    <div className="flex items-center gap-2 text-[11px]">
                      <span className="text-rose-500 font-semibold">Xác nhận xóa bài đã học?</span>
                      <button
                        type="button"
                        disabled={savingConfig}
                        onClick={() => void handleResetStore()}
                        className="px-2 py-0.5 rounded bg-rose-500 text-white font-bold cursor-pointer"
                      >
                        Đồng ý
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmReset(false)}
                        className="px-2 py-0.5 rounded bg-slate-200 dark:bg-white/10 text-slate-700 dark:text-slate-200 cursor-pointer"
                      >
                        Hủy
                      </button>
                    </div>
                  )}
                </div>

                {activeTab === 'rules' && (
                  <div className="space-y-2.5">
                    <div className="flex gap-2">
                      <input
                        type="text"
                        value={newRuleText}
                        onChange={(e) => setNewRuleText(e.target.value)}
                        placeholder="Thêm luật nhắc riêng cho Muse (VD: Không được lược bỏ vế nguyên nhân-kết quả...)"
                        className="flex-1 rounded-xl bg-slate-50 dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/20 px-3 py-2 text-xs text-slate-900 dark:text-white focus:outline-none focus:border-violet-400"
                      />
                      <button
                        type="button"
                        disabled={savingConfig || !newRuleText.trim()}
                        onClick={() => void handleAddRule()}
                        className="inline-flex items-center gap-1 px-3 py-2 rounded-xl text-xs font-bold bg-violet-600 text-white hover:bg-violet-500 disabled:opacity-50 cursor-pointer"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        <span>Thêm luật</span>
                      </button>
                    </div>
                    <div className="space-y-1.5 max-h-56 overflow-y-auto">
                      {state.masterRules.map((rule, idx) => (
                        <div
                          key={idx}
                          className="flex items-start justify-between gap-2 rounded-lg bg-slate-50 dark:bg-[#121831] border border-slate-200/70 dark:border-slate-400/15 px-3 py-2 text-xs text-slate-700 dark:text-slate-200"
                        >
                          <span>
                            <strong className="text-violet-600 dark:text-violet-300">Luật {idx + 1}:</strong> {rule}
                          </span>
                          {state.masterRules.length > 1 && (
                            <button
                              type="button"
                              onClick={() => void handleDeleteRule(idx)}
                              className="text-slate-400 hover:text-rose-500 shrink-0 cursor-pointer"
                              title="Xóa luật này"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {activeTab === 'glossary' && (
                  <div className="space-y-2.5">
                    <div className="grid grid-cols-1 sm:grid-cols-12 gap-2">
                      <input
                        type="text"
                        value={newGlossSource}
                        onChange={(e) => setNewGlossSource(e.target.value)}
                        placeholder="Từ/Cụm gốc (VD: 离谱)"
                        className="sm:col-span-3 rounded-xl bg-slate-50 dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/20 px-3 py-2 text-xs text-slate-900 dark:text-white focus:outline-none focus:border-violet-400"
                      />
                      <input
                        type="text"
                        value={newGlossTarget}
                        onChange={(e) => setNewGlossTarget(e.target.value)}
                        placeholder="Nghĩa Tiếng Việt tự nhiên"
                        className="sm:col-span-4 rounded-xl bg-slate-50 dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/20 px-3 py-2 text-xs text-slate-900 dark:text-white focus:outline-none focus:border-violet-400"
                      />
                      <input
                        type="text"
                        value={newGlossNote}
                        onChange={(e) => setNewGlossNote(e.target.value)}
                        placeholder="Ghi chú ngữ cảnh (tùy chọn)"
                        className="sm:col-span-3 rounded-xl bg-slate-50 dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/20 px-3 py-2 text-xs text-slate-900 dark:text-white focus:outline-none focus:border-violet-400"
                      />
                      <button
                        type="button"
                        disabled={savingConfig || !newGlossSource.trim() || !newGlossTarget.trim()}
                        onClick={() => void handleAddGlossary()}
                        className="sm:col-span-2 inline-flex items-center justify-center gap-1 px-3 py-2 rounded-xl text-xs font-bold bg-emerald-500 text-slate-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        <span>Lưu</span>
                      </button>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-56 overflow-y-auto">
                      {state.glossary.map((g) => (
                        <div
                          key={g.id}
                          className="flex items-start justify-between gap-2 rounded-lg bg-slate-50 dark:bg-[#121831] border border-slate-200/70 dark:border-slate-400/15 px-3 py-2 text-xs"
                        >
                          <div className="min-w-0">
                            <div className="font-semibold text-slate-900 dark:text-white">
                              {g.source} <ArrowRight className="inline w-3 h-3 text-cyan-500" />{' '}
                              <span className="text-emerald-600 dark:text-emerald-400">{g.target}</span>
                            </div>
                            {g.note && (
                              <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                                {g.note}
                              </div>
                            )}
                          </div>
                          <button
                            type="button"
                            onClick={() => void handleDeleteItem('glossary', g.id)}
                            className="text-slate-400 hover:text-rose-500 shrink-0 cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {activeTab === 'fewShots' && (
                  <div className="space-y-2 max-h-60 overflow-y-auto">
                    {state.fewShots.map((fsItem) => (
                      <div
                        key={fsItem.id}
                        className="flex items-start justify-between gap-2 rounded-lg bg-slate-50 dark:bg-[#121831] border border-slate-200/70 dark:border-slate-400/15 p-3 text-xs"
                      >
                        <div className="space-y-1 min-w-0">
                          <div className="font-semibold text-slate-900 dark:text-white">{fsItem.source}</div>
                          <div className="text-emerald-700 dark:text-emerald-300">→ {fsItem.target}</div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400">
                            Bài học: {fsItem.lesson}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => void handleDeleteItem('fewShot', fsItem.id)}
                          className="text-slate-400 hover:text-rose-500 shrink-0 cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                {activeTab === 'history' && (
                  <div className="space-y-2 max-h-60 overflow-y-auto">
                    {state.trainingHistory.length === 0 ? (
                      <div className="py-6 text-center text-xs text-slate-500 dark:text-slate-400">
                        Chưa có buổi huấn luyện nào. Nhấn &ldquo;Bắt đầu Gemini huấn luyện Muse&rdquo; ở trên để đào tạo lứa đầu tiên.
                      </div>
                    ) : (
                      state.trainingHistory.map((sess) => (
                        <button
                          key={sess.id}
                          type="button"
                          onClick={() => setSelectedSession(sess)}
                          className={`w-full text-left rounded-lg border px-3 py-2 text-xs transition cursor-pointer ${
                            selectedSession?.id === sess.id
                              ? 'bg-violet-500/10 border-violet-500/40'
                              : 'bg-slate-50 dark:bg-[#121831] border-slate-200/70 dark:border-slate-400/15 hover:border-violet-400/40'
                          }`}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-bold text-slate-900 dark:text-white">
                              {new Date(sess.timestamp).toLocaleString('vi-VN')} · {sess.sampleCount} câu
                            </span>
                            <span className="font-bold text-emerald-600 dark:text-emerald-400">
                              Điểm: {sess.scoreBefore} → {sess.scoreAfter}/100 (Đủ chữ {sess.completenessBefore}% →{' '}
                              {sess.completenessAfter}%)
                            </span>
                          </div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate mt-0.5">
                            {sess.diagnosisSummary}
                          </div>
                        </button>
                      ))
                    )}
                  </div>
                )}
              </div>
            )}
          </>
        )}
        </div>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modalContent, document.body) : modalContent;
};
