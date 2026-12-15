import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  Link2,
  RefreshCw,
  Send,
  ShieldCheck,
  Trash2,
  Unlink,
  Users,
} from 'lucide-react';
import type {
  CiOAuthProviderReadiness,
  CiPlatformId,
  CiProject,
  CiScreenId,
  CiSocialAccount,
  CiSocialAccountStatus,
} from '../../types/channelIntelligence';
import {
  assignCiSocialAccountProject,
  disconnectCiSocialAccountApi,
  fetchCiOAuthProviders,
  fetchCiProjects,
  fetchCiSocialAccounts,
  refreshCiSocialAccountApi,
  requestCiSocialOAuthUrl,
} from '../../lib/channelIntelligenceDb';

interface SocialAccountsViewProps {
  onNavigateScreen: (screen: CiScreenId) => void;
  onDataChanged?: () => void;
}

const PLATFORM_LABELS: Record<CiPlatformId, string> = {
  youtube: 'YouTube',
  tiktok: 'TikTok',
  facebook: 'Facebook',
};

const STATUS_META: Record<
  CiSocialAccountStatus,
  { label: string; textClass: string; dotClass: string }
> = {
  connected: {
    label: 'Đang kết nối',
    textClass: 'text-emerald-700',
    dotClass: 'bg-emerald-500',
  },
  expiring_soon: {
    label: 'Token sắp hết hạn',
    textClass: 'text-amber-700',
    dotClass: 'bg-amber-500',
  },
  expired: {
    label: 'Token hết hạn',
    textClass: 'text-rose-700',
    dotClass: 'bg-rose-500',
  },
  revoked: {
    label: 'Đã thu hồi',
    textClass: 'text-slate-600',
    dotClass: 'bg-slate-400',
  },
  error: {
    label: 'Lỗi kết nối',
    textClass: 'text-rose-700',
    dotClass: 'bg-rose-500',
  },
};

function formatExpiryCountdown(iso: string | null): string {
  if (!iso) return 'Không có hạn cố định';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return 'Không xác định';
  const diffMs = ms - Date.now();
  if (diffMs <= 0) return 'Đã hết hạn';
  const hours = Math.floor(diffMs / (1000 * 60 * 60));
  if (hours < 24) return `Còn ${Math.max(1, hours)} giờ`;
  const days = Math.floor(hours / 24);
  return `Còn ${days} ngày (${new Date(ms).toLocaleDateString('vi-VN')})`;
}

export const SocialAccountsView: React.FC<SocialAccountsViewProps> = ({
  onNavigateScreen,
  onDataChanged,
}) => {
  const [providers, setProviders] = useState<CiOAuthProviderReadiness[]>([]);
  const [accounts, setAccounts] = useState<CiSocialAccount[]>([]);
  const [projects, setProjects] = useState<CiProject[]>([]);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState('');
  const [noticeMsg, setNoticeMsg] = useState('');

  const [targetProjectId, setTargetProjectId] = useState<string>('');
  const [platformFilter, setPlatformFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<string>('all');

  const [connectingPlatform, setConnectingPlatform] = useState<CiPlatformId | null>(null);
  const [refreshingId, setRefreshingId] = useState<string | null>(null);
  const [assigningId, setAssigningId] = useState<string | null>(null);
  const [confirmDisconnectId, setConfirmDisconnectId] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const popupRef = useRef<Window | null>(null);
  const popupPollRef = useRef<number | null>(null);

  const loadAll = useCallback(async (preserveMessages = false) => {
    setLoading(true);
    if (!preserveMessages) setErrorMsg('');
    try {
      const [provData, accData, projRes] = await Promise.all([
        fetchCiOAuthProviders(),
        fetchCiSocialAccounts(),
        fetchCiProjects({ page: 1 }),
      ]);
      setProviders(provData);
      setAccounts(accData);
      setProjects(projRes.data || []);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể tải danh sách tài khoản mạng xã hội.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  // Listen for OAuth callback postMessage strictly from same origin & active popup
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      if (popupRef.current && event.source !== popupRef.current) return;
      const data = event.data;
      if (!data || typeof data !== 'object') return;
      if (data.type === 'CI_OAUTH_SUCCESS') {
        if (popupPollRef.current) {
          window.clearInterval(popupPollRef.current);
          popupPollRef.current = null;
        }
        popupRef.current = null;
        setConnectingPlatform(null);
        setErrorMsg('');
        setNoticeMsg(
          `Đã kết nối thành công tài khoản ${String(data.platform || '').toUpperCase()}: ${data.displayName || ''}.`
        );
        void loadAll(true);
        onDataChanged?.();
      } else if (data.type === 'CI_OAUTH_ERROR') {
        if (popupPollRef.current) {
          window.clearInterval(popupPollRef.current);
          popupPollRef.current = null;
        }
        popupRef.current = null;
        setConnectingPlatform(null);
        setNoticeMsg('');
        setErrorMsg(data.error || 'Không thể hoàn tất đăng nhập OAuth.');
      }
    };
    window.addEventListener('message', onMessage);
    return () => {
      window.removeEventListener('message', onMessage);
      if (popupPollRef.current) {
        window.clearInterval(popupPollRef.current);
        popupPollRef.current = null;
      }
    };
  }, [loadAll, onDataChanged]);

  const handleConnectOAuth = async (platform: CiPlatformId) => {
    setErrorMsg('');
    setNoticeMsg('');
    setConnectingPlatform(platform);
    try {
      const { url } = await requestCiSocialOAuthUrl(platform, targetProjectId || null);
      const popup = window.open(
        url,
        `ci_oauth_${platform}`,
        'width=620,height=720,menubar=no,toolbar=no,status=no'
      );
      if (!popup) {
        setConnectingPlatform(null);
        setErrorMsg('Trình duyệt đã chặn cửa sổ popup OAuth. Vui lòng cho phép popup cho trang này.');
        return;
      }
      popupRef.current = popup;
      if (popupPollRef.current) window.clearInterval(popupPollRef.current);
      popupPollRef.current = window.setInterval(() => {
        if (popup.closed) {
          if (popupPollRef.current) {
            window.clearInterval(popupPollRef.current);
            popupPollRef.current = null;
          }
          popupRef.current = null;
          setConnectingPlatform((cur) => (cur === platform ? null : cur));
          void loadAll(true);
        }
      }, 600);
    } catch (err: any) {
      setConnectingPlatform(null);
      setErrorMsg(err?.message || 'Không thể khởi tạo đường dẫn OAuth.');
    }
  };

  const handleCopyCallback = (platform: CiPlatformId, url: string) => {
    if (!navigator.clipboard) return;
    void navigator.clipboard.writeText(url).then(() => {
      setCopiedKey(platform);
      window.setTimeout(() => setCopiedKey((cur) => (cur === platform ? null : cur)), 1800);
    });
  };

  const handleAssignProject = async (accountId: string, projectId: string) => {
    setAssigningId(accountId);
    setErrorMsg('');
    try {
      const updated = await assignCiSocialAccountProject(accountId, projectId || null);
      setAccounts((prev) => prev.map((a) => (a.id === updated.id ? updated : a)));
      setNoticeMsg(`Đã cập nhật dự án liên kết cho "${updated.displayName}".`);
      onDataChanged?.();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể gắn dự án cho tài khoản.');
    } finally {
      setAssigningId(null);
    }
  };

  const handleRefreshHealth = async (accountId: string) => {
    setRefreshingId(accountId);
    setErrorMsg('');
    try {
      const updated = await refreshCiSocialAccountApi(accountId);
      setAccounts((prev) => prev.map((a) => (a.id === updated.id ? updated : a)));
      setNoticeMsg(`Đã kiểm tra/làm mới trạng thái token cho "${updated.displayName}".`);
      onDataChanged?.();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể kiểm tra trạng thái token.');
    } finally {
      setRefreshingId(null);
    }
  };

  const handleDisconnect = async (accountId: string) => {
    setErrorMsg('');
    try {
      await disconnectCiSocialAccountApi(accountId);
      setAccounts((prev) => prev.filter((a) => a.id !== accountId));
      setConfirmDisconnectId(null);
      setNoticeMsg('Đã ngắt kết nối và xóa token mã hóa khỏi máy chủ.');
      onDataChanged?.();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể ngắt kết nối tài khoản.');
    }
  };

  const filteredAccounts = useMemo(() => {
    return accounts.filter((acc) => {
      if (platformFilter !== 'all' && acc.platform !== platformFilter) return false;
      if (statusFilter !== 'all' && acc.status !== statusFilter) return false;
      return true;
    });
  }, [accounts, platformFilter, statusFilter]);

  const summary = useMemo(() => {
    const connected = accounts.filter((a) => a.status === 'connected').length;
    const warning = accounts.filter(
      (a) => a.status === 'expiring_soon' || a.status === 'expired' || a.status === 'error'
    ).length;
    const configuredProviders = providers.filter((p) => p.configured).length;
    return { total: accounts.length, connected, warning, configuredProviders };
  }, [accounts, providers]);

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
            CI-08 · Social Accounts
          </p>
          <h2 className="mt-1 text-xl font-semibold text-slate-900">
            Quản lý tài khoản mạng xã hội (OAuth 2.0)
          </h2>
          <p className="mt-1 text-sm text-slate-600">
            Kết nối trực tiếp YouTube, TikTok và Facebook qua API chính thức. Access token được mã
            hóa AES-256-GCM hoàn toàn phía máy chủ và không bao giờ lưu trên trình duyệt.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void loadAll()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            Làm mới
          </button>
          <button
            type="button"
            onClick={() => onNavigateScreen('CI-09')}
            className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-medium text-white hover:bg-slate-800"
          >
            <Send className="h-3.5 w-3.5" />
            Trung tâm đăng tải (CI-09)
          </button>
        </div>
      </div>

      {/* KPI Strip */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <p className="text-xs font-medium text-slate-500">Tổng tài khoản đã kết nối</p>
          <p className="mt-1.5 text-2xl font-semibold tabular-nums text-slate-900">
            {summary.total}
          </p>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <p className="text-xs font-medium text-slate-500">Kết nối ổn định</p>
          <p className="mt-1.5 text-2xl font-semibold tabular-nums text-emerald-700">
            {summary.connected}
          </p>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <p className="text-xs font-medium text-slate-500">Cảnh báo token / lỗi</p>
          <p
            className={`mt-1.5 text-2xl font-semibold tabular-nums ${
              summary.warning > 0 ? 'text-rose-700' : 'text-slate-900'
            }`}
          >
            {summary.warning}
          </p>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <p className="text-xs font-medium text-slate-500">Cổng OAuth sẵn sàng</p>
          <p className="mt-1.5 text-2xl font-semibold tabular-nums text-slate-900">
            {summary.configuredProviders}/3
          </p>
        </div>
      </div>

      {/* Alerts */}
      {errorMsg && (
        <div className="flex items-start gap-2.5 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-800">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600" />
          <p className="leading-relaxed">{errorMsg}</p>
        </div>
      )}
      {noticeMsg && (
        <div className="flex items-start gap-2.5 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-xs text-emerald-800">
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
          <p className="leading-relaxed">{noticeMsg}</p>
        </div>
      )}

      {/* OAuth Providers Connection Section */}
      <div className="rounded-xl border border-slate-200 bg-white p-5">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-4">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">
              Kết nối tài khoản mới qua OAuth 2.0 chính thức
            </h3>
            <p className="mt-0.5 text-xs text-slate-500">
              Chọn dự án mặc định (tùy chọn), đăng ký Callback URL trên Developer Console của nền
              tảng, sau đó bấm kết nối.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <label className="text-xs font-medium text-slate-600">Gắn dự án khi kết nối:</label>
            <select
              value={targetProjectId}
              onChange={(e) => setTargetProjectId(e.target.value)}
              className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-800 focus:border-slate-400 focus:outline-none"
            >
              <option value="">Chưa gắn dự án</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-3">
          {providers.map((prov) => {
            const isConnecting = connectingPlatform === prov.platform;
            return (
              <div
                key={prov.platform}
                className="flex flex-col justify-between rounded-xl border border-slate-200 bg-slate-50/40 p-4"
              >
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <h4 className="text-sm font-semibold text-slate-900">{prov.displayName}</h4>
                    <span
                      className={`inline-flex items-center gap-1.5 text-[11px] font-medium ${
                        prov.configured ? 'text-emerald-700' : 'text-amber-700'
                      }`}
                    >
                      <span
                        className={`h-1.5 w-1.5 rounded-full ${
                          prov.configured ? 'bg-emerald-500' : 'bg-amber-500'
                        }`}
                      />
                      {prov.configured ? 'Đã cấu hình Secrets' : 'Chưa có Secrets'}
                    </span>
                  </div>

                  <p className="mt-2 text-xs leading-relaxed text-slate-600">{prov.setupHint}</p>

                  {!prov.configured && prov.missingEnvKeys.length > 0 && (
                    <div className="mt-2.5 rounded-lg border border-amber-200 bg-amber-50/80 px-2.5 py-2 text-[11px] text-amber-900">
                      Cần khai báo trong <span className="font-semibold">Settings &gt; Secrets</span>:{' '}
                      <span className="font-mono font-semibold">
                        {prov.missingEnvKeys.join(', ')}
                      </span>
                    </div>
                  )}

                  <div className="mt-3">
                    <div className="flex items-center justify-between text-[11px] font-medium text-slate-500">
                      <span>Redirect / Callback URL</span>
                      <a
                        href={prov.developerConsoleUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-indigo-600 hover:underline"
                      >
                        Developer Console
                        <ExternalLink className="h-3 w-3" />
                      </a>
                    </div>
                    <div className="mt-1 flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5">
                      <code className="flex-1 truncate font-mono text-[11px] text-slate-700">
                        {prov.callbackUrl}
                      </code>
                      <button
                        type="button"
                        onClick={() => handleCopyCallback(prov.platform, prov.callbackUrl)}
                        className="shrink-0 rounded p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-800"
                        title="Sao chép Callback URL"
                      >
                        {copiedKey === prov.platform ? (
                          <Check className="h-3.5 w-3.5 text-emerald-600" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" />
                        )}
                      </button>
                    </div>
                    {(() => {
                      try {
                        const cbOrigin = new URL(prov.callbackUrl).origin;
                        if (cbOrigin !== window.location.origin) {
                          return (
                            <p className="mt-1.5 text-[11px] leading-snug text-amber-700">
                              Lưu ý: Bạn đang mở app ở <span className="font-mono">{window.location.origin}</span> nhưng Callback URL ở <span className="font-mono">{cbOrigin}</span>. Hãy mở app đúng địa chỉ <span className="font-mono">{cbOrigin}</span> để cookie OAuth khớp nhau.
                            </p>
                          );
                        }
                      } catch {
                        // ignore invalid URL
                      }
                      return null;
                    })()}
                  </div>
                </div>

                <div className="mt-4 pt-3 border-t border-slate-200/80">
                  <button
                    type="button"
                    disabled={!prov.configured || isConnecting}
                    onClick={() => void handleConnectOAuth(prov.platform)}
                    className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-slate-900 px-3 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:bg-slate-200 disabled:text-slate-500"
                  >
                    <Link2 className="h-3.5 w-3.5" />
                    {isConnecting
                      ? 'Đang chờ xác thực popup...'
                      : prov.configured
                        ? `Kết nối ${PLATFORM_LABELS[prov.platform]}`
                        : `Cấu hình Secrets để kết nối ${PLATFORM_LABELS[prov.platform]}`}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Connected Accounts Table */}
      <div className="rounded-xl border border-slate-200 bg-white">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <Users className="h-4 w-4 text-slate-500" />
            <h3 className="text-sm font-semibold text-slate-900">
              Danh sách tài khoản đã kết nối ({filteredAccounts.length})
            </h3>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <select
              value={platformFilter}
              onChange={(e) => setPlatformFilter(e.target.value)}
              className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-700"
            >
              <option value="all">Tất cả nền tảng</option>
              <option value="youtube">YouTube</option>
              <option value="tiktok">TikTok</option>
              <option value="facebook">Facebook</option>
            </select>
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-700"
            >
              <option value="all">Mọi trạng thái</option>
              <option value="connected">Đang kết nối</option>
              <option value="expiring_soon">Sắp hết hạn</option>
              <option value="expired">Hết hạn</option>
              <option value="error">Lỗi kết nối</option>
            </select>
          </div>
        </div>

        {loading ? (
          <div className="p-8 text-center text-xs text-slate-500">
            Đang tải danh sách tài khoản...
          </div>
        ) : filteredAccounts.length === 0 ? (
          <div className="p-10 text-center">
            <ShieldCheck className="mx-auto h-8 w-8 text-slate-300" />
            <p className="mt-2.5 text-sm font-medium text-slate-800">
              Chưa có tài khoản mạng xã hội nào được kết nối
            </p>
            <p className="mt-1 text-xs text-slate-500">
              Sau khi cấu hình khóa OAuth trong Settings &gt; Secrets và bấm Kết nối ở phía trên,
              kênh YouTube / TikTok / Facebook của bạn sẽ hiển thị tại đây.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 bg-slate-50/70 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="px-4 py-3">Tài khoản / Kênh</th>
                  <th className="px-4 py-3">Nền tảng</th>
                  <th className="px-4 py-3">Dự án liên kết</th>
                  <th className="px-4 py-3">Trạng thái & Hạn Token</th>
                  <th className="px-4 py-3 text-right">Thao tác</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredAccounts.map((acc) => {
                  const st = STATUS_META[acc.status] || STATUS_META.error;
                  return (
                    <tr key={acc.id} className="hover:bg-slate-50/50">
                      <td className="px-4 py-3.5">
                        <div className="flex items-center gap-3">
                          {acc.avatarUrl ? (
                            <img
                              src={acc.avatarUrl}
                              alt={acc.displayName}
                              className="h-9 w-9 rounded-full border border-slate-200 object-cover"
                            />
                          ) : (
                            <div className="flex h-9 w-9 items-center justify-center rounded-full bg-slate-100 text-xs font-semibold text-slate-600">
                              {acc.displayName.slice(0, 2).toUpperCase()}
                            </div>
                          )}
                          <div className="min-w-0">
                            <p className="truncate font-semibold text-slate-900">
                              {acc.displayName}
                            </p>
                            <p className="truncate text-[11px] text-slate-500">
                              {acc.handle}
                              {acc.followerCount !== null
                                ? ` · ${acc.followerCount.toLocaleString('vi-VN')} người theo dõi`
                                : ''}
                            </p>
                          </div>
                        </div>
                      </td>

                      <td className="px-4 py-3.5">
                        <span className="font-medium text-slate-800">
                          {PLATFORM_LABELS[acc.platform]}
                        </span>
                        <p className="mt-0.5 text-[11px] text-slate-400">
                          {acc.scopes.length} quyền API
                        </p>
                      </td>

                      <td className="px-4 py-3.5">
                        <select
                          value={acc.projectId || ''}
                          disabled={assigningId === acc.id}
                          onChange={(e) => void handleAssignProject(acc.id, e.target.value)}
                          className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-700 disabled:opacity-50"
                        >
                          <option value="">Chưa gắn dự án</option>
                          {projects.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.name}
                            </option>
                          ))}
                        </select>
                      </td>

                      <td className="px-4 py-3.5">
                        <div className={`inline-flex items-center gap-1.5 font-medium ${st.textClass}`}>
                          <span className={`h-1.5 w-1.5 rounded-full ${st.dotClass}`} />
                          {st.label}
                        </div>
                        <p className="mt-0.5 text-[11px] tabular-nums text-slate-500">
                          {formatExpiryCountdown(acc.tokenExpiresAt)}
                        </p>
                        {acc.lastError && (
                          <p className="mt-1 max-w-xs text-[11px] text-rose-600">{acc.lastError}</p>
                        )}
                      </td>

                      <td className="px-4 py-3.5 text-right">
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => void handleRefreshHealth(acc.id)}
                            disabled={refreshingId === acc.id}
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                          >
                            <RefreshCw
                              className={`h-3 w-3 ${refreshingId === acc.id ? 'animate-spin' : ''}`}
                            />
                            Làm mới
                          </button>

                          {confirmDisconnectId === acc.id ? (
                            <div className="inline-flex items-center gap-1">
                              <button
                                type="button"
                                onClick={() => void handleDisconnect(acc.id)}
                                className="inline-flex items-center gap-1 rounded-lg bg-rose-600 px-2.5 py-1.5 text-[11px] font-medium text-white hover:bg-rose-700"
                              >
                                <Trash2 className="h-3 w-3" />
                                Xác nhận ngắt
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmDisconnectId(null)}
                                className="rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-[11px] text-slate-600 hover:bg-slate-50"
                              >
                                Hủy
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setConfirmDisconnectId(acc.id)}
                              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-medium text-rose-600 hover:border-rose-200 hover:bg-rose-50"
                            >
                              <Unlink className="h-3 w-3" />
                              Ngắt kết nối
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
