import React, { useRef, useState } from 'react';
import { BookmarkCheck, Check, FolderOpen, Loader2, Save, Trash2, Wand2, X } from 'lucide-react';
import {
  AiProviderId,
  LearnedVideoStyle,
  StudioUploadedAsset,
  StudioVideoStyle,
} from '../../types/bilibili';
import { fetchStudioJsonWithAutoRetry, uploadMediaFileToStudio } from './studioConfig';
import { formatFriendlyFetchError } from '../../utils/networkFetch';

interface LearnStyleModalProps {
  isOpen: boolean;
  aiProvider: AiProviderId;
  geminiModel?: 'gemini-3.5-flash' | 'gemini-3.5-flash-lite' | 'gemini-3.1-flash-lite' | 'gemini-4-hydrogen' | 'gemini-4-carbon';
  useProModel: boolean;
  sessdata?: string;
  ytCookies?: string;
  learnedStyles: LearnedVideoStyle[];
  activeStyleValue: StudioVideoStyle;
  onClose: () => void;
  onSaveStyle: (style: LearnedVideoStyle) => Promise<void>;
  onSelectSavedStyle: (style: LearnedVideoStyle) => void;
  onDeleteStyle: (styleId: string) => Promise<void>;
}

export const LearnStyleModal: React.FC<LearnStyleModalProps> = ({
  isOpen,
  aiProvider,
  geminiModel,
  useProModel,
  sessdata = '',
  ytCookies = '',
  learnedStyles,
  activeStyleValue,
  onClose,
  onSaveStyle,
  onSelectSavedStyle,
  onDeleteStyle,
}) => {
  const [sourceUrl, setSourceUrl] = useState('');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [styleName, setStyleName] = useState('');
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [statusLabel, setStatusLabel] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const [draftStyle, setDraftStyle] = useState<LearnedVideoStyle | null>(null);
  const [draftName, setDraftName] = useState('');
  const fileInputRef = useRef<HTMLInputElement>(null);

  if (!isOpen) return null;

  const handleClose = () => {
    if (isAnalyzing || isSaving) return;
    setErrorMsg('');
    setStatusLabel('');
    onClose();
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setSelectedFile(file);
    setSourceUrl('');
    setErrorMsg('');
    if (!styleName.trim()) {
      const base = file.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();
      if (base) setStyleName(base.slice(0, 48));
    }
    e.target.value = '';
  };

  const handleAnalyze = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isAnalyzing || isSaving) return;

    const cleanUrl = sourceUrl.trim();
    if (!selectedFile && !cleanUrl) {
      setErrorMsg('Vui lòng dán link video mẫu hoặc chọn file video trên máy.');
      return;
    }
    if (!selectedFile && !/^https?:\/\/\S+/i.test(cleanUrl)) {
      setErrorMsg('Link video mẫu cần bắt đầu bằng http:// hoặc https://.');
      return;
    }

    setIsAnalyzing(true);
    setErrorMsg('');
    setDraftStyle(null);

    try {
      let localAssetId = '';
      if (selectedFile) {
        setStatusLabel(`Đang tải video "${selectedFile.name}" lên máy chủ (0%)...`);
        const asset = await uploadMediaFileToStudio<StudioUploadedAsset>(
          selectedFile,
          'video',
          (pct) => {
            if (pct < 100) {
              setStatusLabel(`Đang tải video "${selectedFile.name}" lên máy chủ (${pct}%)...`);
            } else {
              setStatusLabel('Đang cắt 16 khung hình rải đều & phân tích phong cách bằng AI...');
            }
          }
        );
        localAssetId = asset.assetId;
      } else {
        setStatusLabel('Đang tải video mẫu (≤ 480p), cắt 16 khung hình rải đều & phân tích bằng AI...');
      }

      const { res, data } = await fetchStudioJsonWithAutoRetry<{
        style?: LearnedVideoStyle;
        error?: string;
      }>('/api/studio/learned-styles/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(localAssetId ? { localAssetId } : { sourceUrl: cleanUrl }),
          styleName: styleName.trim(),
          aiProvider,
          geminiModel,
          useProModel,
          persist: false,
          sessdata,
          ytCookies,
        }),
      });
      if (!res.ok || !data.style) {
        throw new Error(data.error || `Không thể phân tích phong cách (HTTP ${res.status}).`);
      }

      setDraftStyle(data.style);
      setDraftName(data.style.name || styleName.trim() || 'Phong cách mới');
      setSourceUrl('');
      setSelectedFile(null);
      setStyleName('');
      setStatusLabel('');
    } catch (err: any) {
      setErrorMsg(formatFriendlyFetchError(err, 'Phân tích phong cách thất bại. Vui lòng thử lại.'));
      setStatusLabel('');
    } finally {
      setIsAnalyzing(false);
    }
  };

  const handleConfirmSaveDraft = async () => {
    if (!draftStyle || isSaving) return;
    setIsSaving(true);
    setErrorMsg('');
    try {
      const styleToSave: LearnedVideoStyle = {
        ...draftStyle,
        name: draftName.trim().slice(0, 80) || draftStyle.name || 'Phong cách đã học',
      };
      await onSaveStyle(styleToSave);
      setDraftStyle(null);
      setDraftName('');
      onClose();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể lưu phong cách. Vui lòng thử lại.');
    } finally {
      setIsSaving(false);
    }
  };

  const handleDiscardDraft = () => {
    if (isSaving) return;
    setDraftStyle(null);
    setDraftName('');
    setErrorMsg('');
  };

  const handleDeleteSaved = async (styleId: string) => {
    if (deletingId) return;
    setDeletingId(styleId);
    setErrorMsg('');
    try {
      await onDeleteStyle(styleId);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể xóa phong cách.');
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
      onClick={handleClose}
    >
      <div
        className="w-full max-w-xl max-h-[90vh] flex flex-col rounded-2xl bg-white dark:bg-[#14182d] border border-slate-200 dark:border-slate-500/30 shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-600/30 flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2 text-slate-900 dark:text-white font-semibold text-sm">
            <Wand2 className="w-4 h-4 text-violet-500 dark:text-violet-300 shrink-0" />
            <span>Học &amp; lưu phong cách từ video mẫu</span>
          </div>
          <button
            type="button"
            disabled={isAnalyzing || isSaving}
            onClick={handleClose}
            aria-label="Đóng"
            className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-white rounded-lg transition cursor-pointer disabled:opacity-40"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-5 overflow-y-auto">
          {/* Preview analyzed style with explicit Save / Discard buttons */}
          {draftStyle ? (
            <div className="rounded-2xl border border-emerald-400/40 bg-emerald-500/5 p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-bold text-emerald-700 dark:text-emerald-300">
                  <BookmarkCheck className="w-4 h-4 shrink-0" />
                  <span>Đã phân tích xong phong cách từ video mẫu</span>
                </div>
                <span className="text-[10px] text-slate-500 dark:text-slate-400 truncate max-w-[180px]">
                  {draftStyle.sourceLabel}
                </span>
              </div>

              <div className="space-y-1">
                <label className="block text-[11px] font-medium text-slate-700 dark:text-slate-200">
                  Đặt tên phong cách để lưu lại dùng cho các phiên làm việc sau
                </label>
                <input
                  type="text"
                  value={draftName}
                  disabled={isSaving}
                  onChange={(e) => setDraftName(e.target.value)}
                  maxLength={80}
                  placeholder="vd: Điện ảnh ánh nắng ấm..."
                  className="w-full h-9 px-3 text-xs bg-white dark:bg-[#0d1122] border border-slate-200 dark:border-slate-500/30 rounded-xl text-slate-900 dark:text-white focus:outline-none focus:border-emerald-400"
                />
              </div>

              {draftStyle.visualToneVi && (
                <p className="text-xs text-slate-700 dark:text-slate-200 leading-relaxed bg-white/70 dark:bg-[#0d1122]/70 rounded-xl p-2.5 border border-slate-200/70 dark:border-white/10">
                  {draftStyle.visualToneVi}
                </p>
              )}

              {draftStyle.sampleFrames && draftStyle.sampleFrames.length > 0 && (
                <div className="grid grid-cols-4 gap-1.5">
                  {draftStyle.sampleFrames.slice(0, 4).map((frame, idx) => (
                    <img
                      key={idx}
                      src={frame}
                      alt={`Sample frame ${idx + 1}`}
                      className="w-full h-14 object-cover rounded-lg border border-slate-200 dark:border-white/10"
                    />
                  ))}
                </div>
              )}

              <div className="pt-1 flex flex-wrap items-center justify-end gap-2">
                <button
                  type="button"
                  disabled={isSaving}
                  onClick={handleDiscardDraft}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-rose-600 dark:text-rose-300 bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/25 rounded-xl transition cursor-pointer disabled:opacity-50"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>Xóa / Không lưu</span>
                </button>
                <button
                  type="button"
                  disabled={isSaving}
                  onClick={() => void handleConfirmSaveDraft()}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-500 rounded-xl shadow-md shadow-emerald-600/20 transition cursor-pointer disabled:opacity-60"
                >
                  {isSaving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
                  <span>{isSaving ? 'Đang lưu...' : 'Lưu phong cách & Áp dụng'}</span>
                </button>
              </div>
            </div>
          ) : (
            <form onSubmit={handleAnalyze} className="space-y-4">
              <div className="space-y-2">
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-200">
                  Link video mẫu (YouTube, TikTok, Facebook, Instagram, Douyin...)
                </label>
                <input
                  type="url"
                  value={sourceUrl}
                  disabled={isAnalyzing}
                  onChange={(e) => {
                    setSourceUrl(e.target.value);
                    if (e.target.value.trim()) setSelectedFile(null);
                    setErrorMsg('');
                  }}
                  placeholder="https://..."
                  className="w-full h-10 px-3 text-xs bg-slate-50 dark:bg-[#0d1122] border border-slate-200 dark:border-slate-500/30 rounded-xl text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none focus:border-violet-400 disabled:opacity-60"
                />

                <div className="flex flex-wrap items-center gap-2 pt-0.5">
                  <span className="text-[11px] text-slate-500 dark:text-slate-400">hoặc</span>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="video/*"
                    onChange={handleFileChange}
                    className="hidden"
                  />
                  <button
                    type="button"
                    disabled={isAnalyzing}
                    onClick={() => fileInputRef.current?.click()}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-slate-100 dark:bg-[#1c223d] hover:bg-slate-200/80 dark:hover:bg-[#242b4d] border border-slate-200 dark:border-slate-500/30 rounded-lg transition cursor-pointer disabled:opacity-50"
                  >
                    <FolderOpen className="w-3.5 h-3.5 text-amber-500 dark:text-amber-300 shrink-0" />
                    <span>Chọn file video trên máy</span>
                  </button>

                  {selectedFile && (
                    <div className="inline-flex items-center gap-1.5 text-[11px] text-emerald-700 dark:text-emerald-300 min-w-0">
                      <span className="truncate max-w-[200px] font-medium">{selectedFile.name}</span>
                      <span className="text-slate-400 tabular-nums shrink-0">
                        ({(selectedFile.size / (1024 * 1024)).toFixed(1)} MB)
                      </span>
                      {!isAnalyzing && (
                        <button
                          type="button"
                          onClick={() => setSelectedFile(null)}
                          title="Bỏ chọn file"
                          className="text-slate-400 hover:text-rose-500 p-0.5 cursor-pointer"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-200">
                  Tên phong cách (tuỳ chọn)
                </label>
                <input
                  type="text"
                  value={styleName}
                  disabled={isAnalyzing}
                  onChange={(e) => setStyleName(e.target.value)}
                  placeholder="vd: Hoạt hình đầu tròn, Điện ảnh nắng ấm..."
                  maxLength={80}
                  className="w-full h-10 px-3 text-xs bg-slate-50 dark:bg-[#0d1122] border border-slate-200 dark:border-slate-500/30 rounded-xl text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none focus:border-violet-400 disabled:opacity-60"
                />
              </div>

              <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                AI ({aiProvider === 'gemini' ? geminiModel || 'gemini-3.5-flash' : aiProvider}) sẽ trích nhanh khung hình &amp; đoạn video mẫu để phân tích màu sắc, ánh sáng, chất ảnh và góc quay. Sau khi phân tích xong, bạn có thể xem trước rồi bấm <strong>Lưu phong cách</strong> để dùng cho các phiên làm việc sau hoặc xóa bỏ.
              </p>

              {statusLabel && (
                <div className="p-3 rounded-xl bg-violet-500/10 border border-violet-400/30 text-xs text-violet-700 dark:text-violet-200 flex items-center gap-2">
                  <Loader2 className="w-4 h-4 animate-spin shrink-0" />
                  <span>{statusLabel}</span>
                </div>
              )}

              <div className="flex items-center justify-end gap-2.5">
                <button
                  type="button"
                  disabled={isAnalyzing}
                  onClick={handleClose}
                  className="px-4 py-2 text-xs font-medium text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white rounded-xl transition cursor-pointer disabled:opacity-50"
                >
                  Đóng
                </button>
                <button
                  type="submit"
                  disabled={isAnalyzing}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-indigo-500 hover:bg-indigo-400 rounded-xl shadow-md shadow-indigo-500/20 transition cursor-pointer disabled:opacity-60 whitespace-nowrap"
                >
                  {isAnalyzing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Wand2 className="w-3.5 h-3.5" />}
                  <span>{isAnalyzing ? 'Đang phân tích...' : 'Phân tích video mẫu'}</span>
                </button>
              </div>
            </form>
          )}

          {errorMsg && (
            <div className="p-3 rounded-xl bg-rose-500/10 border border-rose-400/30 text-xs text-rose-600 dark:text-rose-300">
              {errorMsg}
            </div>
          )}

          {/* Saved Learned Styles Library (Persisted across sessions) */}
          <div className="pt-3 border-t border-slate-200 dark:border-slate-600/30 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <h4 className="text-xs font-bold text-slate-800 dark:text-slate-100">
                Thư viện phong cách đã lưu ({learnedStyles.length})
              </h4>
              <span className="text-[10px] text-slate-500 dark:text-slate-400">
                Lưu bền vững trên trình duyệt &amp; máy chủ cho các phiên sau
              </span>
            </div>

            {learnedStyles.length === 0 ? (
              <div className="rounded-xl border border-dashed border-slate-300 dark:border-slate-600/40 px-3 py-4 text-center text-[11px] text-slate-500 dark:text-slate-400">
                Chưa có phong cách nào được lưu. Hãy phân tích một video mẫu ở trên rồi bấm Lưu phong cách.
              </div>
            ) : (
              <div className="space-y-2 max-h-56 overflow-y-auto pr-0.5">
                {learnedStyles.map((st) => {
                  const isSelected = activeStyleValue === (`learned:${st.id}` as StudioVideoStyle);
                  const isDeletingThis = deletingId === st.id;
                  return (
                    <div
                      key={st.id}
                      className={`rounded-xl border p-2.5 flex items-center gap-3 transition ${
                        isSelected
                          ? 'bg-blue-500/10 border-blue-400/40'
                          : 'bg-slate-50 dark:bg-[#0d1122]/80 border-slate-200 dark:border-slate-500/25'
                      }`}
                    >
                      {st.sampleFrames?.[0] ? (
                        <img
                          src={st.sampleFrames[0]}
                          alt={st.name}
                          className="w-12 h-10 rounded-lg object-cover border border-slate-200 dark:border-white/10 shrink-0"
                        />
                      ) : (
                        <div className="w-12 h-10 rounded-lg bg-violet-500/15 border border-violet-400/25 flex items-center justify-center shrink-0">
                          <Wand2 className="w-4 h-4 text-violet-500 dark:text-violet-300" />
                        </div>
                      )}

                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="text-xs font-semibold text-slate-900 dark:text-white truncate">
                            {st.name}
                          </span>
                          {isSelected && (
                            <span className="text-[10px] font-semibold text-blue-600 dark:text-blue-300 shrink-0">
                              (Đang dùng)
                            </span>
                          )}
                        </div>
                        <p className="text-[10px] text-slate-500 dark:text-slate-400 truncate">
                          {st.visualToneVi || st.sourceLabel}
                        </p>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          onClick={() => {
                            onSelectSavedStyle(st);
                            onClose();
                          }}
                          className={`inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-semibold rounded-lg transition cursor-pointer ${
                            isSelected
                              ? 'bg-blue-600 text-white'
                              : 'bg-white dark:bg-[#1a203b] text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-500/30 hover:border-blue-400'
                          }`}
                        >
                          {isSelected && <Check className="w-3 h-3" />}
                          <span>{isSelected ? 'Đang dùng' : 'Dùng'}</span>
                        </button>
                        <button
                          type="button"
                          disabled={isDeletingThis}
                          onClick={() => void handleDeleteSaved(st.id)}
                          title="Xóa phong cách đã lưu này"
                          className="inline-flex items-center gap-1 px-2 py-1.5 text-[11px] font-medium text-rose-600 dark:text-rose-300 bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/20 rounded-lg transition cursor-pointer disabled:opacity-50"
                        >
                          {isDeletingThis ? (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          ) : (
                            <Trash2 className="w-3 h-3" />
                          )}
                          <span>Xóa</span>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
