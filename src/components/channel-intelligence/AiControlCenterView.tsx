import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  Bot,
  Check,
  CheckCircle2,
  ClipboardList,
  Cpu,
  History,
  Loader2,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  StopCircle,
  X,
} from 'lucide-react';
import type {
  CiAgentDefinition,
  CiAgentId,
  CiAiTask,
  CiAuditLog,
  CiProject,
  CiRecommendation,
} from '../../types/channelIntelligence';
import {
  ciApiFetch,
  fetchCiAiTasks,
  fetchCiAuditLogs,
  fetchCiProjects,
  fetchCiRecommendations,
} from '../../lib/channelIntelligenceDb';

interface AiControlCenterViewProps {
  isActive?: boolean;
  onOpenGlobalSettings?: () => void;
  onDataChanged?: () => void;
}

interface AgentRosterResponse {
  agents: (CiAgentDefinition & { configuredModel: string })[];
  geminiPool: {
    totalAccounts: number;
    healthyAccounts: number;
    chairmanLabel: string;
    hasAvailableKey: boolean;
  };
}

export const AiControlCenterView: React.FC<AiControlCenterViewProps> = ({
  isActive = true,
  onOpenGlobalSettings,
  onDataChanged,
}) => {
  const [subTab, setSubTab] = useState<'orchestrator' | 'recommendations' | 'audit'>('orchestrator');
  const [roster, setRoster] = useState<AgentRosterResponse | null>(null);
  const [projects, setProjects] = useState<CiProject[]>([]);
  const [tasks, setTasks] = useState<CiAiTask[]>([]);
  const [recommendations, setRecommendations] = useState<CiRecommendation[]>([]);
  const [auditLogs, setAuditLogs] = useState<CiAuditLog[]>([]);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  // Launcher form
  const [selectedAgent, setSelectedAgent] = useState<CiAgentId>('GEMINI_CHAIRMAN');
  const [selectedProjectId, setSelectedProjectId] = useState<string>('');
  const [instruction, setInstruction] = useState('');
  const [running, setRunning] = useState(false);
  const [retryingId, setRetryingId] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setErrorMsg('');
    try {
      const [rosterRes, projRes, taskList, recList, logs] = await Promise.all([
        ciApiFetch<AgentRosterResponse>('/agents'),
        fetchCiProjects({ page: 1 }),
        fetchCiAiTasks(),
        fetchCiRecommendations(),
        fetchCiAuditLogs(),
      ]);
      setRoster(rosterRes.data || null);
      setProjects(projRes.data || []);
      setTasks(taskList);
      setRecommendations(recList);
      setAuditLogs(logs);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể tải dữ liệu AI Control Center.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    if (isActive) {
      void loadAll();
    }
  }, [isActive, loadAll]);

  useEffect(() => {
    const onAccountsChanged = () => {
      void loadAll();
    };
    window.addEventListener('ci:social-accounts-changed', onAccountsChanged);
    return () => window.removeEventListener('ci:social-accounts-changed', onAccountsChanged);
  }, [loadAll]);

  const handleRunTask = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!instruction.trim()) return;
    setRunning(true);
    setErrorMsg('');
    try {
      await ciApiFetch<CiAiTask>('/tasks/run', {
        method: 'POST',
        body: JSON.stringify({
          agent: selectedAgent,
          projectId: selectedProjectId || null,
          mode: 'on_demand',
          instruction: instruction.trim(),
          createRecommendations: true,
        }),
      });
      setInstruction('');
      await loadAll();
      onDataChanged?.();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể thực thi tác vụ AI.');
    } finally {
      setRunning(false);
    }
  };

  const handleCancelTask = async (taskId: string) => {
    try {
      await ciApiFetch(`/tasks/${encodeURIComponent(taskId)}/cancel`, { method: 'POST' });
      await loadAll();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể hủy tác vụ.');
    }
  };

  const handleRetryTask = async (taskId: string) => {
    setRetryingId(taskId);
    setErrorMsg('');
    try {
      await ciApiFetch(`/tasks/${encodeURIComponent(taskId)}/retry`, { method: 'POST' });
      await loadAll();
      onDataChanged?.();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Chạy lại tác vụ thất bại.');
    } finally {
      setRetryingId(null);
    }
  };

  const handleDecideRecommendation = async (recId: string, decision: 'approved' | 'rejected') => {
    try {
      await ciApiFetch(`/recommendations/${encodeURIComponent(recId)}/approve`, {
        method: 'POST',
        body: JSON.stringify({ decision }),
      });
      await loadAll();
      onDataChanged?.();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể cập nhật phê duyệt đề xuất.');
    }
  };

  const pendingRecCount = recommendations.filter((r) => r.approvalStatus === 'pending_approval').length;

  return (
    <div className="space-y-4">
      {/* Header + Gemini Pool Health */}
      <div className="glass-card rounded-2xl p-4 sm:p-5 border border-slate-200/80 dark:border-slate-400/15 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-extrabold text-slate-900 dark:text-white flex items-center gap-2">
            <Bot className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
            <span>Điều phối AI — Gemini Chủ tịch &amp; 8 AI Chuyên môn</span>
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            Chạy độc lập từng AI chuyên môn hoặc để Gemini Chủ tịch điều phối; kết quả có độ tin cậy, nguồn dữ liệu và cổng phê duyệt.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {roster && (
            <div className="px-3 py-1.5 rounded-xl bg-slate-100 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-400/20 text-xs flex items-center gap-2">
              <span
                className={`w-2 h-2 rounded-full ${
                  roster.geminiPool.hasAvailableKey ? 'bg-emerald-500' : 'bg-rose-500'
                }`}
              />
              <span className="font-semibold text-slate-800 dark:text-slate-200">
                Gemini Pool: {roster.geminiPool.healthyAccounts}/{roster.geminiPool.totalAccounts} sẵn sàng
              </span>
            </div>
          )}
          {onOpenGlobalSettings && (
            <button
              type="button"
              onClick={onOpenGlobalSettings}
              className="px-3 py-1.5 rounded-xl bg-slate-100 dark:bg-white/5 hover:bg-slate-200 dark:hover:bg-white/10 text-xs font-semibold text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-400/20 cursor-pointer"
            >
              Quản lý Gemini Pool
            </button>
          )}
          <button
            type="button"
            onClick={loadAll}
            disabled={loading}
            className="p-2 rounded-xl bg-slate-100 dark:bg-white/5 border border-slate-200 dark:border-slate-400/20 text-slate-700 dark:text-slate-200 cursor-pointer"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* Sub-tabs */}
      <div className="flex flex-wrap items-center gap-1.5 p-1 rounded-xl bg-slate-100/90 dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/20 w-fit">
        <button
          type="button"
          onClick={() => setSubTab('orchestrator')}
          className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer flex items-center gap-1.5 border ${
            subTab === 'orchestrator'
              ? 'bg-white dark:bg-[#192244] text-slate-900 dark:text-white border-slate-200 dark:border-violet-400/35 shadow-sm'
              : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
          }`}
        >
          <Cpu className="w-3.5 h-3.5" />
          <span>Điều phối &amp; Hàng đợi tác vụ ({tasks.length})</span>
        </button>
        <button
          type="button"
          onClick={() => setSubTab('recommendations')}
          className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer flex items-center gap-1.5 border ${
            subTab === 'recommendations'
              ? 'bg-white dark:bg-[#192244] text-slate-900 dark:text-white border-slate-200 dark:border-violet-400/35 shadow-sm'
              : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
          }`}
        >
          <Sparkles className="w-3.5 h-3.5" />
          <span>Đề xuất chờ duyệt ({pendingRecCount})</span>
        </button>
        <button
          type="button"
          onClick={() => setSubTab('audit')}
          className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer flex items-center gap-1.5 border ${
            subTab === 'audit'
              ? 'bg-white dark:bg-[#192244] text-slate-900 dark:text-white border-slate-200 dark:border-violet-400/35 shadow-sm'
              : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
          }`}
        >
          <History className="w-3.5 h-3.5" />
          <span>Nhật ký kiểm toán ({auditLogs.length})</span>
        </button>
      </div>

      {errorMsg && (
        <div className="rounded-xl p-3 bg-rose-500/10 border border-rose-500/30 text-rose-700 dark:text-rose-300 text-xs flex items-center gap-2">
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {/* SUBTAB 1: ORCHESTRATOR & TASK QUEUE */}
      {subTab === 'orchestrator' && (
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start">
          {/* Left: Agent Selector + Command Launcher */}
          <div className="xl:col-span-5 space-y-4">
            <form
              onSubmit={handleRunTask}
              className="glass-card rounded-2xl p-4 sm:p-5 border border-slate-200/80 dark:border-white/10 space-y-3.5"
            >
              <h3 className="text-sm font-bold text-slate-950 dark:text-white">
                Giao tác vụ AI theo yêu cầu (On-Demand)
              </h3>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div>
                  <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1">
                    Chọn AI thực hiện
                  </label>
                  <select
                    value={selectedAgent}
                    onChange={(e) => setSelectedAgent(e.target.value as CiAgentId)}
                    className="w-full rounded-xl bg-slate-50 dark:bg-[#0c1021] border border-slate-200 dark:border-white/15 px-3 py-2 text-xs font-semibold text-slate-900 dark:text-white"
                  >
                    {(roster?.agents || []).map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.code} — {a.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1">
                    Gắn dự án (nạp 4 tầng AI Memory)
                  </label>
                  <select
                    value={selectedProjectId}
                    onChange={(e) => setSelectedProjectId(e.target.value)}
                    className="w-full rounded-xl bg-slate-50 dark:bg-[#0c1021] border border-slate-200 dark:border-white/15 px-3 py-2 text-xs font-semibold text-slate-900 dark:text-white"
                  >
                    <option value="">-- Phạm vi toàn hệ thống --</option>
                    {projects.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1">
                  Yêu cầu phân tích / nghiên cứu / điều phối
                </label>
                <textarea
                  rows={4}
                  value={instruction}
                  onChange={(e) => setInstruction(e.target.value)}
                  placeholder="VD: Đánh giá cơ hội ngách video ngắn về mẹo AI cho dân văn phòng tại Việt Nam trên YouTube Shorts & TikTok, chỉ rõ rủi ro và lộ trình thử nghiệm 14 ngày..."
                  className="w-full rounded-xl bg-slate-50 dark:bg-slate-900/80 border border-slate-200 dark:border-slate-400/20 px-3.5 py-2.5 text-xs text-slate-900 dark:text-white focus:outline-none focus:border-indigo-500"
                />
              </div>

              <button
                type="submit"
                disabled={running || !instruction.trim()}
                className="w-full py-2.5 px-4 rounded-xl bg-cyan-500/18 hover:bg-cyan-500/28 border border-cyan-500/45 disabled:opacity-45 text-cyan-800 dark:text-cyan-100 font-semibold text-xs transition flex items-center justify-center gap-2 cursor-pointer"
              >
                {running ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>AI đang phân tích &amp; tổng hợp JSON...</span>
                  </>
                ) : (
                  <>
                    <Play className="w-3.5 h-3.5" />
                    <span>Thực thi tác vụ AI</span>
                  </>
                )}
              </button>
            </form>

            {/* 1 Chairman + 8 Specialist Roster */}
            <div className="glass-card rounded-2xl p-4 border border-slate-200/80 dark:border-slate-400/15 space-y-2.5">
              <div className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                Đội ngũ AI ({roster?.agents.length || 9})
              </div>
              <div className="space-y-1.5 max-h-[380px] overflow-y-auto pr-1">
                {(roster?.agents || []).map((a) => {
                  const active = selectedAgent === a.id;
                  return (
                    <button
                      key={a.id}
                      type="button"
                      onClick={() => setSelectedAgent(a.id)}
                      className={`w-full p-2.5 rounded-xl border text-left transition cursor-pointer ${
                        active
                          ? 'bg-indigo-500/12 border-indigo-500/50'
                          : 'bg-slate-50/80 dark:bg-slate-900/60 border-slate-200/70 dark:border-slate-400/15 hover:border-indigo-400/40'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-bold text-slate-900 dark:text-white">
                          {a.name}
                        </span>
                        <span
                          className={`text-[10px] font-mono px-1.5 py-0.5 rounded ${
                            a.tier === 'chairman'
                              ? 'bg-violet-500/20 text-violet-700 dark:text-violet-300 font-bold'
                              : 'bg-slate-200/80 dark:bg-white/10 text-slate-600 dark:text-slate-300'
                          }`}
                        >
                          {a.configuredModel}
                        </span>
                      </div>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1 line-clamp-2">
                        {a.description}
                      </p>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Right: Executed Tasks & Structured Reports */}
          <div className="xl:col-span-7 space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
                <ClipboardList className="w-4 h-4 text-indigo-500 dark:text-indigo-400" />
                <span>Lịch sử &amp; Kết quả tác vụ AI ({tasks.length})</span>
              </h3>
            </div>

            {tasks.length === 0 ? (
              <div className="glass-card rounded-2xl p-10 text-center border border-slate-200/80 dark:border-slate-400/15 text-xs text-slate-500 dark:text-slate-400">
                Chưa có tác vụ AI nào. Chọn Gemini Chủ tịch hoặc 1 trong 8 AI chuyên môn ở cột trái để chạy tác vụ đầu tiên.
              </div>
            ) : (
              tasks.map((task) => (
                <div
                  key={task.id}
                  className="glass-card rounded-2xl p-4 border border-slate-200/80 dark:border-slate-400/15 space-y-3"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[10px] font-semibold px-2 py-0.5 rounded bg-violet-500/15 border border-violet-400/30 text-violet-700 dark:text-violet-200">
                          {task.agent}
                        </span>
                        <span
                          className={`text-[10px] font-bold px-2 py-0.5 rounded ${
                            task.status === 'COMPLETED'
                              ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                              : task.status === 'FAILED'
                              ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                              : task.status === 'CANCELLED'
                              ? 'bg-slate-200 dark:bg-white/10 text-slate-500'
                              : 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-300'
                          }`}
                        >
                          {task.status}
                        </span>
                        {task.modelUsed && (
                          <span className="text-[10px] font-mono text-slate-500">{task.modelUsed}</span>
                        )}
                        {task.trustMeta && (
                          <span className="text-[10px] font-semibold px-2 py-0.5 rounded bg-violet-500/15 text-violet-700 dark:text-violet-300">
                            Tin cậy {task.trustMeta.confidenceScore}% · {task.trustMeta.dataSource}
                          </span>
                        )}
                      </div>
                      <p className="text-xs font-bold text-slate-900 dark:text-white">
                        {task.promptSummary}
                      </p>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      {task.status === 'RUNNING' && (
                        <button
                          type="button"
                          onClick={() => handleCancelTask(task.id)}
                          className="px-2.5 py-1 rounded-lg bg-rose-500/15 text-rose-600 dark:text-rose-300 text-[11px] font-bold flex items-center gap-1 cursor-pointer"
                        >
                          <StopCircle className="w-3.5 h-3.5" />
                          Hủy
                        </button>
                      )}
                      {(task.status === 'FAILED' || task.status === 'CANCELLED') && (
                        <button
                          type="button"
                          disabled={retryingId === task.id}
                          onClick={() => handleRetryTask(task.id)}
                          className="px-2.5 py-1 rounded-lg bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 text-[11px] font-bold flex items-center gap-1 cursor-pointer"
                        >
                          <RotateCcw className="w-3 h-3" />
                          {retryingId === task.id ? 'Đang chạy...' : 'Chạy lại'}
                        </button>
                      )}
                    </div>
                  </div>

                  {task.errorMessage && (
                    <div className="rounded-xl p-2.5 bg-rose-500/10 border border-rose-500/25 text-xs text-rose-700 dark:text-rose-300">
                      {task.errorMessage}
                    </div>
                  )}

                  {task.summary && (
                    <p className="text-xs text-slate-700 dark:text-slate-200 leading-relaxed">
                      {task.summary}
                    </p>
                  )}

                  {task.findings && task.findings.length > 0 && (
                    <div className="rounded-xl p-3 bg-slate-50 dark:bg-[#0c1021]/85 border border-slate-200/70 dark:border-white/10 space-y-1">
                      <div className="text-[11px] font-bold text-slate-700 dark:text-slate-300">
                        Phát hiện chính:
                      </div>
                      <ul className="list-disc pl-4 space-y-1 text-xs text-slate-600 dark:text-slate-300">
                        {task.findings.map((f, idx) => (
                          <li key={idx}>{f}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {task.trustMeta?.limitations && task.trustMeta.limitations.length > 0 && (
                    <div className="rounded-xl p-2.5 bg-amber-500/10 border border-amber-500/25 text-[11px] text-amber-800 dark:text-amber-200 flex items-start gap-2">
                      <ShieldAlert className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                      <div>
                        <span className="font-bold">Giới hạn dữ liệu: </span>
                        {task.trustMeta.limitations.join(' • ')}
                      </div>
                    </div>
                  )}

                  {task.nextActions && task.nextActions.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                      <span className="font-bold text-slate-500">Bước tiếp theo:</span>
                      {task.nextActions.map((act, i) => (
                        <span
                          key={i}
                          className="px-2 py-0.5 rounded bg-indigo-500/10 text-indigo-700 dark:text-indigo-300"
                        >
                          {act}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* SUBTAB 2: RECOMMENDATIONS APPROVAL QUEUE */}
      {subTab === 'recommendations' && (
        <div className="space-y-3">
          {recommendations.length === 0 ? (
            <div className="glass-card rounded-2xl p-10 text-center border border-slate-200/80 dark:border-slate-400/15 text-xs text-slate-500">
              Chưa có đề xuất chiến lược nào từ AI. Khi bạn chạy tác vụ điều phối, các đề xuất mới sẽ xuất hiện tại đây để bạn phê duyệt.
            </div>
          ) : (
            recommendations.map((rec) => (
              <div
                key={rec.id}
                className="glass-card rounded-2xl p-4 sm:p-5 border border-slate-200/80 dark:border-slate-400/15 space-y-3"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-indigo-500/15 text-indigo-700 dark:text-indigo-300">
                        {rec.agent}
                      </span>
                      <span
                        className={`text-[10px] font-bold px-2 py-0.5 rounded uppercase ${
                          rec.approvalStatus === 'approved'
                            ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                            : rec.approvalStatus === 'rejected'
                            ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                            : 'bg-violet-500/15 text-violet-700 dark:text-violet-300'
                        }`}
                      >
                        {rec.approvalStatus}
                      </span>
                    </div>
                    <h4 className="text-sm font-extrabold text-slate-900 dark:text-white mt-1.5">
                      {rec.title}
                    </h4>
                  </div>

                  {rec.approvalStatus === 'pending_approval' && (
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => handleDecideRecommendation(rec.id, 'approved')}
                        className="px-3.5 py-1.5 rounded-xl bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/40 text-emerald-700 dark:text-emerald-200 text-xs font-semibold flex items-center gap-1 cursor-pointer transition"
                      >
                        <Check className="w-3.5 h-3.5" />
                        Phê duyệt
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDecideRecommendation(rec.id, 'rejected')}
                        className="px-3 py-1.5 rounded-xl bg-slate-200 dark:bg-white/10 hover:bg-rose-500/20 text-slate-700 dark:text-slate-200 text-xs font-semibold flex items-center gap-1 cursor-pointer"
                      >
                        <X className="w-3.5 h-3.5" />
                        Từ chối
                      </button>
                    </div>
                  )}
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                  <div>
                    <span className="font-bold text-slate-800 dark:text-slate-200">Lý do &amp; Bằng chứng: </span>
                    <span className="text-slate-600 dark:text-slate-300">
                      {rec.reason} — {rec.evidence}
                    </span>
                  </div>
                  <div>
                    <span className="font-bold text-slate-800 dark:text-slate-200">Tác động dự kiến &amp; Rủi ro: </span>
                    <span className="text-slate-600 dark:text-slate-300">
                      {rec.expectedImpact} (Rủi ro: {rec.risk})
                    </span>
                  </div>
                  <div>
                    <span className="font-bold text-slate-800 dark:text-slate-200">Phương án thử nghiệm: </span>
                    <span className="text-slate-600 dark:text-slate-300">{rec.experimentMethod}</span>
                  </div>
                  <div>
                    <span className="font-bold text-slate-800 dark:text-slate-200">Chỉ số đo lường: </span>
                    <span className="text-slate-600 dark:text-slate-300">{rec.measurementMetric}</span>
                  </div>
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {/* SUBTAB 3: AUDIT LOGS */}
      {subTab === 'audit' && (
        <div className="glass-card rounded-2xl p-4 sm:p-5 border border-slate-200/80 dark:border-slate-400/15 space-y-2.5">
          <h3 className="text-sm font-bold text-slate-900 dark:text-white">
            Nhật ký kiểm toán &amp; phê duyệt (Append-Only)
          </h3>
          {auditLogs.length === 0 ? (
            <p className="text-xs text-slate-500 py-4 text-center">Chưa có bản ghi nhật ký nào.</p>
          ) : (
            <div className="space-y-2 max-h-[460px] overflow-y-auto">
              {auditLogs.map((log) => (
                <div
                  key={log.id}
                  className="p-3 rounded-xl bg-slate-50 dark:bg-slate-900/60 border border-slate-200/70 dark:border-slate-400/15 flex flex-wrap items-center justify-between gap-2 text-xs"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <CheckCircle2 className="w-3.5 h-3.5 text-indigo-500 dark:text-indigo-400 shrink-0" />
                    <span className="font-mono text-[10px] font-bold px-1.5 py-0.5 rounded bg-slate-200 dark:bg-white/10">
                      {log.action}
                    </span>
                    <span className="text-slate-700 dark:text-slate-200 truncate">{log.summary}</span>
                  </div>
                  <span className="text-[10px] font-mono text-slate-400">
                    {new Date(log.createdAt).toLocaleString('vi-VN')}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
