import React, { useEffect, useState } from 'react';
import {
  Download,
  Languages,
  Loader2,
  Mic,
  Sparkles,
  Subtitles,
  Volume2,
  CheckCircle2,
  AlertTriangle,
} from 'lucide-react';
import type {
  CiReAudioMixConfig,
  CiReNarrationSegment,
  CiReOutputConfig,
  CiReSubtitleCue,
  CiReSubtitleStyle,
  CiReSystemCapabilities,
} from '../../../types/ciRe';
import {
  BATCH_DUB_LANGUAGES,
  DEFAULT_BATCH_LOCALIZATION,
  type BatchLocalizationConfig,
} from '../../../types/bilibili';
import { BatchLocalizationEditor } from '../../BatchLocalizationModal';

interface CiReAudioSubtitleTabProps {
  projectId: string;
  outputConfig: CiReOutputConfig;
  audioMixConfig: CiReAudioMixConfig;
  subtitleStyle: CiReSubtitleStyle;
  localizationConfig?: BatchLocalizationConfig;
  narrationSegments: CiReNarrationSegment[];
  subtitleCues: CiReSubtitleCue[];
  capabilities: CiReSystemCapabilities | null;
  busyAction: string;
  onUpdateAudioMix: (patch: Partial<CiReAudioMixConfig>) => void;
  onUpdateSubtitleStyle: (patch: Partial<CiReSubtitleStyle>) => void;
  onUpdateLocalization?: (config: BatchLocalizationConfig) => void;
  onGenerateScript: () => void;
  onSaveNarrationText: (segments: CiReNarrationSegment[]) => void;
  onRunTts: () => void;
  onGenerateSubtitles: (sourceType: 'narration' | 'transcript') => void;
  onSaveSubtitleCues: (cues: CiReSubtitleCue[]) => void;
}

const AI_BRAIN_LABEL: Record<string, string> = {
  gemini: 'Gemini AI',
  hybrid: 'Hybrid (Whisper + Gemini)',
  muse: 'Muse2API',
  local: 'Local Offline (Whisper + Ollama)',
};

const SUB_REMOVE_LABEL: Record<string, string> = {
  auto_detect: 'Tự động dò & xóa sub',
  blur_band: 'Làm mờ dải sub',
  delogo_band: 'Delogo dải sub',
  black_bar: 'Thanh đen che sub',
  none: 'Không xóa sub gốc',
};

export const CiReAudioSubtitleTab: React.FC<CiReAudioSubtitleTabProps> = ({
  projectId,
  outputConfig,
  audioMixConfig,
  subtitleStyle,
  localizationConfig,
  narrationSegments,
  subtitleCues,
  capabilities,
  busyAction,
  onUpdateAudioMix,
  onUpdateSubtitleStyle,
  onUpdateLocalization,
  onGenerateScript,
  onSaveNarrationText,
  onRunTts,
  onGenerateSubtitles,
  onSaveSubtitleCues,
}) => {
  const effectiveLoc: BatchLocalizationConfig = {
    ...DEFAULT_BATCH_LOCALIZATION,
    ...(localizationConfig || {}),
  };
  const [subMode, setSubMode] = useState<'localization' | 'narration'>(() =>
    onUpdateLocalization ? 'localization' : 'narration'
  );

  useEffect(() => {
    if (onUpdateLocalization && effectiveLoc.enabled && subMode === 'narration') {
      setSubMode('localization');
    }
  }, [onUpdateLocalization, effectiveLoc.enabled, subMode]);

  const ttsReady =
    Boolean(capabilities?.ttsProviders.gemini.configured) ||
    Boolean(capabilities?.ttsProviders.vieneu.configured);

  const langLabel =
    BATCH_DUB_LANGUAGES.find((l) => l.code === effectiveLoc.targetLanguage)?.short ||
    effectiveLoc.targetLanguage.toUpperCase();

  return (
    <div className="space-y-3">
      {/* Sub-mode switcher */}
      {onUpdateLocalization && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-950/60 p-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setSubMode('localization')}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition cursor-pointer ${
                subMode === 'localization'
                  ? 'bg-orange-500 text-white shadow-sm'
                  : 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:border-orange-400'
              }`}
            >
              <Languages className="w-3.5 h-3.5" />
              <span>Sub · Dịch · Lồng tiếng đầy đủ</span>
              {effectiveLoc.enabled && (
                <span
                  className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                    subMode === 'localization'
                      ? 'bg-white/20 text-white'
                      : 'bg-emerald-500/20 text-emerald-600 dark:text-emerald-300'
                  }`}
                >
                  Đang bật
                </span>
              )}
            </button>
            {!effectiveLoc.enabled && (
              <button
                type="button"
                onClick={() => setSubMode('narration')}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition cursor-pointer ${
                  subMode === 'narration'
                    ? 'bg-orange-500 text-white shadow-sm'
                    : 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:border-orange-400'
                }`}
              >
                <Mic className="w-3.5 h-3.5" />
                <span>Lời bình AI & Phụ đề thủ công</span>
                {(narrationSegments.length > 0 || subtitleCues.length > 0) && (
                  <span
                    className={`px-1.5 py-0.5 rounded text-[10px] font-mono ${
                      subMode === 'narration'
                        ? 'bg-white/20 text-white'
                        : 'bg-slate-200 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
                    }`}
                  >
                    {narrationSegments.length}/{subtitleCues.length}
                  </span>
                )}
              </button>
            )}
          </div>

          <div className="text-[11px] text-slate-600 dark:text-slate-300 px-1 flex flex-wrap items-center gap-2">
            {effectiveLoc.enabled ? (
              <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400 font-medium">
                <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                Render cuối dùng Sub · Dịch · Lồng tiếng ({langLabel} · {AI_BRAIN_LABEL[effectiveLoc.aiBrainMode] || effectiveLoc.aiBrainMode} · {effectiveLoc.voiceEngine === 'vieneu' ? 'VieNeu' : effectiveLoc.voiceName} · {SUB_REMOVE_LABEL[effectiveLoc.removeChineseSub ? effectiveLoc.subRemoveMode : 'none']})
              </span>
            ) : (
              <span className="text-slate-500 dark:text-slate-400">
                Chọn 1 trong 2 chế độ: bật công tắc để xóa sub gốc &amp; lồng tiếng đầy đủ, hoặc dùng Lời bình &amp; Phụ đề thủ công.
              </span>
            )}
          </div>
        </div>
      )}

      {onUpdateLocalization && subMode === 'localization' ? (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/60 p-3 sm:p-4">
          <BatchLocalizationEditor
            config={effectiveLoc}
            active={true}
            liveSync={true}
            wideLayout={true}
            hideAspectRatio={true}
            aspectRatioHint={`Tỷ lệ khung hình đầu ra được đồng bộ theo cấu hình CI-RE (${outputConfig.aspectRatio} · ${outputConfig.resolution}).`}
            masterToggleTitle="Kích hoạt bộ xử lý Xóa Sub · Dịch · Lồng tiếng đầy đủ trong CI-RE"
            masterToggleDesc="Thực thi một lần duy nhất ở bước Render cuối (sau khi AI cắt dựng các cảnh <= 8s): xóa phụ đề gốc, nhận dạng Whisper/RapidOCR, dịch đúng ngữ cảnh (Gemini/Muse/Local), lồng tiếng khớp từng câu và đốt phụ đề theo 6 mẫu chuyên nghiệp. Không lồng tiếng 2 lần."
            onChange={onUpdateLocalization}
          />
        </div>
      ) : (
        <div className="space-y-3">
          {effectiveLoc.enabled && (
            <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200 flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>
                Bộ <strong>Sub · Dịch · Lồng tiếng đầy đủ</strong> đang bật — khi Render video, hệ thống sẽ ưu tiên pipeline đó (xóa sub gốc, dịch, lồng tiếng &amp; phụ đề) để tránh lồng tiếng hoặc chèn phụ đề 2 lần. Tắt công tắc bên tab kia nếu bạn muốn dùng Lời bình &amp; Phụ đề thủ công dưới đây.
              </span>
            </div>
          )}

          <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
            {/* Left: Narration & Audio Mix */}
            <div className="space-y-3">
              <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/60 p-3 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-xs font-semibold text-slate-800 dark:text-slate-100">
                    <Mic className="w-4 h-4 text-orange-500" />
                    Lời bình & Lồng tiếng ({outputConfig.narrationLanguage})
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={onGenerateScript}
                      disabled={Boolean(busyAction)}
                      className="px-2.5 py-1 rounded-md bg-orange-500 hover:bg-orange-600 text-white text-xs font-medium flex items-center gap-1 disabled:opacity-50"
                    >
                      {busyAction === 'script' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
                      Tạo kịch bản AI
                    </button>
                    <button
                      type="button"
                      onClick={onRunTts}
                      disabled={Boolean(busyAction) || narrationSegments.length === 0}
                      className="px-2.5 py-1 rounded-md bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-medium flex items-center gap-1 disabled:opacity-50"
                    >
                      {busyAction === 'tts' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Volume2 className="w-3.5 h-3.5" />}
                      Tạo giọng TTS
                    </button>
                  </div>
                </div>

                <div
                  className={`text-[11px] rounded-lg px-2.5 py-1.5 border flex items-center gap-2 ${
                    ttsReady
                      ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                      : 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                  }`}
                >
                  {ttsReady ? <CheckCircle2 className="w-3.5 h-3.5 shrink-0" /> : <AlertTriangle className="w-3.5 h-3.5 shrink-0" />}
                  <span>
                    Gemini TTS: {capabilities?.ttsProviders.gemini.configured ? 'Sẵn sàng' : 'Chưa cấu hình'} · VieNeu-TTS offline:{' '}
                    {capabilities?.ttsProviders.vieneu.configured ? 'Sẵn sàng' : 'Chưa cài'}
                  </span>
                </div>

                {narrationSegments.length === 0 ? (
                  <p className="text-xs text-slate-500 dark:text-slate-400 py-4 text-center">
                    Chưa có lời bình. Hãy nhấn &quot;Tạo kịch bản AI&quot; sau khi đã có timeline/EDL.
                  </p>
                ) : (
                  <div className="space-y-2 max-h-[380px] overflow-y-auto pr-1">
                    {narrationSegments.map((nar, idx) => (
                      <div
                        key={nar.voiceSegmentId}
                        className="rounded-lg border border-slate-200 dark:border-slate-800 p-2 space-y-1.5 bg-slate-50 dark:bg-slate-950/50"
                      >
                        <div className="flex items-center justify-between text-[11px] font-mono text-slate-500">
                          <span>
                            {nar.segmentId} · {nar.startSec.toFixed(1)}s–{nar.endSec.toFixed(1)}s (mục tiêu {nar.targetDurationSec.toFixed(1)}s)
                          </span>
                          <span
                            className={
                              nar.status === 'ready'
                                ? 'text-emerald-500 font-semibold'
                                : nar.status === 'failed'
                                  ? 'text-rose-500 font-semibold'
                                  : 'text-slate-400'
                            }
                          >
                            {nar.status === 'ready'
                              ? `OK (${nar.actualAudioDurationSec?.toFixed(1) || '?'}s)`
                              : nar.status === 'failed'
                                ? 'Lỗi TTS'
                                : 'Nháp'}
                          </span>
                        </div>
                        <textarea
                          rows={2}
                          defaultValue={nar.text}
                          onBlur={(e) => {
                            const val = e.target.value;
                            if (val !== nar.text) {
                              const next = narrationSegments.map((it, i) => (i === idx ? { ...it, text: val } : it));
                              onSaveNarrationText(next);
                            }
                          }}
                          className="w-full rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1 text-xs text-slate-800 dark:text-slate-100"
                        />
                        {nar.error && <p className="text-[10px] text-rose-500">{nar.error}</p>}
                        {nar.audioUrl && (
                          <audio controls src={nar.audioUrl} className="w-full h-7" preload="none" />
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Audio Mix */}
              <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/60 p-3 space-y-2.5">
                <div className="text-xs font-semibold text-slate-800 dark:text-slate-100">Trộn âm thanh (Audio Mix)</div>
                <div className="grid grid-cols-2 gap-2 text-xs">
                  <label className="space-y-1">
                    <span className="text-slate-500 text-[11px]">Âm thanh gốc</span>
                    <select
                      value={audioMixConfig.sourceAudioMode}
                      onChange={(e) => onUpdateAudioMix({ sourceAudioMode: e.target.value as any })}
                      className="w-full rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-1.5"
                    >
                      <option value="ducking">Ducking (giảm khi có thoại)</option>
                      <option value="keep">Giữ nguyên âm thanh gốc</option>
                      <option value="reduce">Giảm nhỏ âm lượng gốc</option>
                      <option value="mute">Tắt âm thanh gốc</option>
                      <option value="keep_no_narration">Chỉ giữ gốc (không lời bình)</option>
                    </select>
                  </label>
                  <label className="space-y-1">
                    <span className="text-slate-500 text-[11px]">Âm lượng gốc ({Math.round(audioMixConfig.sourceVolume * 100)}%)</span>
                    <input
                      type="range"
                      min={0}
                      max={1.2}
                      step={0.05}
                      value={audioMixConfig.sourceVolume}
                      onChange={(e) => onUpdateAudioMix({ sourceVolume: Number(e.target.value) })}
                      className="w-full accent-orange-500"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-slate-500 text-[11px]">Âm lượng lời bình ({Math.round(audioMixConfig.narrationVolume * 100)}%)</span>
                    <input
                      type="range"
                      min={0.2}
                      max={1.5}
                      step={0.05}
                      value={audioMixConfig.narrationVolume}
                      onChange={(e) => onUpdateAudioMix({ narrationVolume: Number(e.target.value) })}
                      className="w-full accent-orange-500"
                    />
                  </label>
                  <label className="flex items-center gap-2 pt-4 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={audioMixConfig.normalizeAudio}
                      onChange={(e) => onUpdateAudioMix({ normalizeAudio: e.target.checked })}
                      className="accent-orange-500"
                    />
                    <span className="text-xs text-slate-700 dark:text-slate-200">Chuẩn hóa âm lượng (loudnorm)</span>
                  </label>
                </div>
              </div>
            </div>

            {/* Right: Subtitles */}
            <div className="space-y-3">
              <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/60 p-3 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-xs font-semibold text-slate-800 dark:text-slate-100">
                    <Subtitles className="w-4 h-4 text-orange-500" />
                    Phụ đề đồng bộ ({subtitleCues.length} dòng)
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => onGenerateSubtitles('narration')}
                      disabled={Boolean(busyAction)}
                      className="px-2 py-1 rounded-md bg-orange-500 hover:bg-orange-600 text-white text-[11px] font-medium disabled:opacity-50"
                    >
                      Từ lời bình
                    </button>
                    <button
                      type="button"
                      onClick={() => onGenerateSubtitles('transcript')}
                      disabled={Boolean(busyAction)}
                      className="px-2 py-1 rounded-md border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 text-[11px] font-medium hover:border-orange-400"
                    >
                      Từ thoại gốc
                    </button>
                    {subtitleCues.length > 0 && (
                      <>
                        <a
                          href={`/api/ci-re/projects/${projectId}/subtitles/srt`}
                          className="px-2 py-1 rounded-md border border-emerald-500/40 text-emerald-600 dark:text-emerald-400 text-[11px] flex items-center gap-1"
                        >
                          <Download className="w-3 h-3" /> SRT
                        </a>
                        <a
                          href={`/api/ci-re/projects/${projectId}/subtitles/ass`}
                          className="px-2 py-1 rounded-md border border-emerald-500/40 text-emerald-600 dark:text-emerald-400 text-[11px] flex items-center gap-1"
                        >
                          <Download className="w-3 h-3" /> ASS
                        </a>
                      </>
                    )}
                  </div>
                </div>

                <div className="grid grid-cols-3 gap-2 text-xs">
                  <label className="space-y-1">
                    <span className="text-[11px] text-slate-500">Định dạng</span>
                    <select
                      value={subtitleStyle.format}
                      onChange={(e) => onUpdateSubtitleStyle({ format: e.target.value as 'ass' | 'srt' })}
                      className="w-full rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-1"
                    >
                      <option value="ass">ASS (đẹp)</option>
                      <option value="srt">SRT (cơ bản)</option>
                    </select>
                  </label>
                  <label className="space-y-1">
                    <span className="text-[11px] text-slate-500">Vị trí</span>
                    <select
                      value={subtitleStyle.position}
                      onChange={(e) => onUpdateSubtitleStyle({ position: e.target.value as any })}
                      className="w-full rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-1"
                    >
                      <option value="bottom">Dưới</option>
                      <option value="center">Giữa</option>
                      <option value="top">Trên</option>
                    </select>
                  </label>
                  <label className="space-y-1">
                    <span className="text-[11px] text-slate-500">Cỡ chữ</span>
                    <input
                      type="number"
                      min={20}
                      max={90}
                      value={subtitleStyle.fontSize}
                      onChange={(e) => onUpdateSubtitleStyle({ fontSize: Number(e.target.value) || 42 })}
                      className="w-full rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-1 font-mono"
                    />
                  </label>
                </div>

                {subtitleCues.length === 0 ? (
                  <p className="text-xs text-slate-500 dark:text-slate-400 py-6 text-center">
                    Chưa có phụ đề. Chọn &quot;Từ lời bình&quot; hoặc &quot;Từ thoại gốc&quot; để tạo phụ đề SRT/ASS tự động.
                  </p>
                ) : (
                  <div className="space-y-1.5 max-h-[420px] overflow-y-auto pr-1">
                    {subtitleCues.map((cue, idx) => (
                      <div
                        key={cue.id}
                        className="flex items-start gap-2 rounded-lg border border-slate-200 dark:border-slate-800 p-1.5 bg-slate-50 dark:bg-slate-950/50 text-xs"
                      >
                        <div className="text-[10px] font-mono text-slate-500 shrink-0 pt-1">
                          {cue.startSec.toFixed(1)}s–{cue.endSec.toFixed(1)}s
                        </div>
                        <input
                          type="text"
                          defaultValue={cue.text}
                          onBlur={(e) => {
                            const v = e.target.value;
                            if (v !== cue.text) {
                              const next = subtitleCues.map((c, i) => (i === idx ? { ...c, text: v } : c));
                              onSaveSubtitleCues(next);
                            }
                          }}
                          className="flex-1 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1 text-xs"
                        />
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

