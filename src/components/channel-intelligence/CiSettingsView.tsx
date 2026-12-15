import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  Check,
  Clock,
  Cloud,
  Cpu,
  Loader2,
  Play,
  Save,
  Settings,
  ShieldCheck,
} from 'lucide-react';
import type { CiSystemSettings } from '../../types/channelIntelligence';
import {
  ciApiFetch,
  hydrateCiProjectsFromFirestore,
  syncCiSettingsToFirestore,
} from '../../lib/channelIntelligenceDb';
import { auth, signInFirebaseCloudSync } from '../../lib/firebaseFirestore';

interface CiSettingsViewProps {
  onOpenGlobalSettings?: () => void;
  onSynced?: () => void;
}

const AVAILABLE_MODELS = [
  'gemini-4-hydrogen',
  'gemini-3.5-flash-lite',
  'gemini-3.5-flash',
  'gemini-3.5-pro',
  'gemini-2.5-flash',
];

export const CiSettingsView: React.FC<CiSettingsViewProps> = ({
  onOpenGlobalSettings,
  onSynced,
}) => {
  const [settings, setSettings] = useState<CiSystemSettings | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const [tickResult, setTickResult] = useState('');
  const [syncingCloud, setSyncingCloud] = useState(false);
  const [cloudUserEmail, setCloudUserEmail] = useState<string | null>(auth.currentUser?.email || null);

  const loadSettings = useCallback(async () => {
    setLoading(true);
    setErrorMsg('');
    try {
      const res = await ciApiFetch<CiSystemSettings>('/settings');
      setSettings(res.data || null);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể tải cấu hình hệ thống.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadSettings();
  }, [loadSettings]);

  const handleSave = async () => {
    if (!settings) return;
    setSaving(true);
    setErrorMsg('');
    setSavedNotice('');
    try {
      const res = await ciApiFetch<CiSystemSettings>('/settings', {
        method: 'PATCH',
        body: JSON.stringify(settings),
      });
      if (res.data) {
        setSettings(res.data);
        void syncCiSettingsToFirestore(res.data).catch(() => {});
      }
      setSavedNotice('Đã lưu cấu hình Trung tâm chỉ huy sáng tạo AI thành công.');
      setTimeout(() => setSavedNotice(''), 3000);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể lưu cấu hình.');
    } finally {
      setSaving(false);
    }
  };

  const handleRunTick = async () => {
    setTickResult('');
    try {
      const res = await ciApiFetch<{ checkedCount: number; triggeredTasks: string[]; checkedAt: string }>(
        '/scheduler/tick',
        { method: 'POST' }
      );
      const d = res.data!;
      setTickResult(
        `Đã kiểm tra ${d.checkedCount} lịch đang bật — kích hoạt ${d.triggeredTasks.length} tác vụ đến hạn (${new Date(d.checkedAt).toLocaleTimeString('vi-VN')}).`
      );
      await loadSettings();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể chạy kiểm tra lịch.');
    }
  };

  const handleCloudSignInAndSync = async () => {
    setSyncingCloud(true);
    setErrorMsg('');
    try {
      const user = auth.currentUser || (await signInFirebaseCloudSync());
      setCloudUserEmail(user.email);
      const merged = await hydrateCiProjectsFromFirestore();
      setSavedNotice(`Đã đồng bộ Cloud Firestore (${user.email}) — hợp nhất ${merged} dự án.`);
      onSynced?.();
      await loadSettings();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể kết nối đồng bộ Firebase Cloud.');
    } finally {
      setSyncingCloud(false);
    }
  };

  if (loading || !settings) {
    return (
      <div className="glass-card rounded-2xl p-10 text-center">
        <Loader2 className="w-6 h-6 animate-spin text-indigo-500 mx-auto" />
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <div className="glass-card rounded-2xl p-4 sm:p-5 border border-slate-200/80 dark:border-slate-400/15 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-extrabold text-slate-900 dark:text-white flex items-center gap-2">
            <Settings className="w-4 h-4 text-indigo-500 dark:text-indigo-400" />
            <span>Cấu hình Trung tâm chỉ huy sáng tạo AI</span>
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            Phân tầng model AI tiết kiệm chi phí, bật/tắt lịch vận hành tự động và cổng phê duyệt bảo mật.
          </p>
        </div>

        <div className="flex items-center gap-2">
          {onOpenGlobalSettings && (
            <button
              type="button"
              onClick={onOpenGlobalSettings}
              className="px-3 py-2 rounded-xl bg-slate-100 dark:bg-white/5 text-xs font-semibold text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-400/20 cursor-pointer"
            >
              Mở Gemini Key Pool
            </button>
          )}
          <button
            type="button"
            onClick={handleSave}
            disabled={saving}
            className="px-4 py-2 rounded-xl bg-gradient-to-r from-violet-600 via-indigo-600 to-blue-600 hover:from-violet-500 hover:via-indigo-500 hover:to-blue-500 disabled:opacity-50 text-white text-xs font-bold shadow-sm shadow-indigo-500/20 flex items-center gap-1.5 cursor-pointer"
          >
            {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
            <span>Lưu cấu hình</span>
          </button>
        </div>
      </div>

      {errorMsg && (
        <div className="rounded-xl p-3 bg-rose-500/10 border border-rose-500/30 text-rose-700 dark:text-rose-300 text-xs flex items-center gap-2">
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {savedNotice && (
        <div className="rounded-xl p-3 bg-emerald-500/10 border border-emerald-500/30 text-emerald-700 dark:text-emerald-300 text-xs flex items-center gap-2">
          <Check className="w-4 h-4 shrink-0" />
          <span>{savedNotice}</span>
        </div>
      )}

      <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
        {/* Left: Model Routing + Guardrails + Cloud Sync */}
        <div className="xl:col-span-6 space-y-4">
          {/* Cloud Persistence */}
          <div className="glass-card rounded-2xl p-5 border border-slate-200/80 dark:border-slate-400/15 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
                <Cloud className="w-4 h-4 text-indigo-500 dark:text-indigo-400" />
                <span>Đồng bộ lưu trữ đám mây (Firebase Firestore)</span>
              </h3>
              <span className="text-[11px] font-semibold text-slate-500">
                {cloudUserEmail ? `Đã đăng nhập: ${cloudUserEmail}` : 'Đang lưu cục bộ máy chủ'}
              </span>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Đăng nhập Google để đồng bộ lâu dài danh sách dự án, chiến lược đã phê duyệt, trí nhớ AI 4 tầng và cấu hình lên Firestore riêng tư của bạn.
            </p>
            <button
              type="button"
              onClick={handleCloudSignInAndSync}
              disabled={syncingCloud}
              className="px-4 py-2 rounded-xl bg-gradient-to-r from-violet-600 via-indigo-600 to-blue-600 hover:from-violet-500 hover:via-indigo-500 hover:to-blue-500 disabled:opacity-50 text-white text-xs font-bold shadow-sm shadow-indigo-500/20 flex items-center gap-1.5 cursor-pointer"
            >
              {syncingCloud ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Cloud className="w-3.5 h-3.5" />}
              <span>{cloudUserEmail ? 'Đồng bộ dữ liệu đám mây ngay' : 'Kết nối Google Cloud Sync'}</span>
            </button>
          </div>

          {/* Model Routing */}
          <div className="glass-card rounded-2xl p-5 border border-slate-200/80 dark:border-slate-400/15 space-y-3.5">
            <h3 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
              <Cpu className="w-4 h-4 text-violet-500 dark:text-violet-400" />
              <span>Phân tầng Model AI theo độ phức tạp</span>
            </h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
              {(
                [
                  ['chairmanModel', 'Gemini Chủ tịch (Điều phối)'],
                  ['strategyReasoningModel', 'Chiến lược & Nghiên cứu sâu'],
                  ['channelAnalysisModel', 'Phân tích kênh & Video'],
                  ['reportSynthesisModel', 'Tổng hợp báo cáo hiệu suất'],
                  ['classificationModel', 'Phân loại chủ đề / Xu hướng'],
                  ['metadataSummaryModel', 'Tóm tắt metadata / Nhắc việc'],
                ] as const
              ).map(([key, label]) => (
                <div key={key}>
                  <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1">
                    {label}
                  </label>
                  <select
                    value={settings.modelRouting[key]}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        modelRouting: {
                          ...settings.modelRouting,
                          [key]: e.target.value,
                        },
                      })
                    }
                    className="w-full rounded-xl bg-slate-50 dark:bg-[#0c1021] border border-slate-200 dark:border-white/15 px-3 py-2 text-xs font-mono font-semibold"
                  >
                    {AVAILABLE_MODELS.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                </div>
              ))}
            </div>
          </div>

          {/* Approval & Cost Guardrails */}
          <div className="glass-card rounded-2xl p-5 border border-slate-200/80 dark:border-white/10 space-y-3">
            <h3 className="text-sm font-bold text-slate-950 dark:text-white flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-emerald-500" />
              <span>Kiểm soát phê duyệt &amp; Hạn mức chi phí</span>
            </h3>
            <div className="grid grid-cols-2 gap-3 text-xs">
              <div>
                <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1">
                  Giới hạn tác vụ AI / ngày
                </label>
                <input
                  type="number"
                  min={1}
                  max={10000}
                  value={settings.dailyAiTaskLimit}
                  onChange={(e) =>
                    setSettings({ ...settings, dailyAiTaskLimit: Number(e.target.value) || 50 })
                  }
                  className="w-full rounded-xl bg-slate-50 dark:bg-[#0c1021] border border-slate-200 dark:border-white/15 px-3 py-2 text-xs font-bold"
                />
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1">
                  Hạn mức chi phí / tháng (USD)
                </label>
                <input
                  type="number"
                  min={0}
                  value={settings.monthlyBudgetCapUsd}
                  onChange={(e) =>
                    setSettings({ ...settings, monthlyBudgetCapUsd: Number(e.target.value) || 0 })
                  }
                  className="w-full rounded-xl bg-slate-50 dark:bg-[#0c1021] border border-slate-200 dark:border-white/15 px-3 py-2 text-xs font-bold"
                />
              </div>
            </div>
            <div className="space-y-2 pt-1 text-xs">
              <label className="flex items-center gap-2 cursor-pointer text-slate-700 dark:text-slate-200">
                <input
                  type="checkbox"
                  checked={settings.requireApprovalForStrategy}
                  onChange={(e) =>
                    setSettings({ ...settings, requireApprovalForStrategy: e.target.checked })
                  }
                />
                <span>Bắt buộc người dùng phê duyệt trước khi áp dụng Chiến lược mới</span>
              </label>
              <label className="flex items-center gap-2 cursor-pointer text-slate-700 dark:text-slate-200">
                <input
                  type="checkbox"
                  checked={settings.requireApprovalForPublishing}
                  onChange={(e) =>
                    setSettings({ ...settings, requireApprovalForPublishing: e.target.checked })
                  }
                />
                <span>Bắt buộc xác nhận &amp; xem trước cho mọi lệnh Đăng tải video</span>
              </label>
            </div>
          </div>
        </div>

        {/* Right: Hybrid Auto Scheduler (Section 7.4) */}
        <div className="xl:col-span-6 glass-card rounded-2xl p-5 border border-slate-200/80 dark:border-white/10 space-y-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-bold text-slate-950 dark:text-white flex items-center gap-2">
                <Clock className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                <span>Lịch vận hành tự động Hybrid (Mục 7.4)</span>
              </h3>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Cho phép bật/tắt từng lịch AI độc lập để kiểm soát quota và chi phí.
              </p>
            </div>
            <button
              type="button"
              onClick={handleRunTick}
              className="px-3 py-1.5 rounded-xl bg-indigo-500/15 hover:bg-indigo-500/25 text-indigo-700 dark:text-indigo-300 border border-indigo-400/25 text-xs font-bold flex items-center gap-1 cursor-pointer"
            >
              <Play className="w-3.5 h-3.5" />
              <span>Kiểm tra lịch ngay</span>
            </button>
          </div>

          {tickResult && (
            <div className="rounded-xl p-2.5 bg-indigo-500/10 border border-indigo-500/25 text-xs text-indigo-700 dark:text-indigo-300">
              {tickResult}
            </div>
          )}

          <div className="space-y-2">
            {settings.scheduledTasks.map((sched, idx) => (
              <div
                key={sched.id}
                className="rounded-xl p-3 bg-slate-50/90 dark:bg-slate-900/60 border border-slate-200/80 dark:border-slate-400/15 flex items-center justify-between gap-3"
              >
                <div className="min-w-0">
                  <div className="text-xs font-bold text-slate-900 dark:text-white">
                    {sched.label}
                  </div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                    Chu kỳ: <span className="font-semibold">{sched.intervalLabel}</span>
                    {sched.lastRunAt && (
                      <span> · Lần gần nhất: {new Date(sched.lastRunAt).toLocaleString('vi-VN')}</span>
                    )}
                  </div>
                </div>
                <label className="inline-flex items-center gap-2 cursor-pointer shrink-0">
                  <input
                    type="checkbox"
                    checked={sched.enabled}
                    onChange={(e) => {
                      const next = [...settings.scheduledTasks];
                      next[idx] = { ...sched, enabled: e.target.checked };
                      setSettings({ ...settings, scheduledTasks: next });
                    }}
                    className="w-4 h-4 accent-indigo-600 cursor-pointer"
                  />
                  <span className="text-[11px] font-bold text-slate-600 dark:text-slate-300">
                    {sched.enabled ? 'Bật' : 'Tắt'}
                  </span>
                </label>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};
