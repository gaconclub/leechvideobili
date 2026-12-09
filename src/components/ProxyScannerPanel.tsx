import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Check,
  Copy,
  Download,
  Globe,
  Loader2,
  Play,
  RefreshCw,
  Search,
  Square,
  Trash2,
} from 'lucide-react';

type ProxyProtocol = 'http' | 'https' | 'socks4' | 'socks5';
type ProxyAnonymity = 'elite' | 'anonymous' | 'transparent' | 'unknown';
type ProxyCheckStatus = 'untested' | 'alive' | 'dead';

interface ProxySourceDef {
  id: string;
  name: string;
  description: string;
  protocols: ProxyProtocol[];
  hasCountryMeta: boolean;
  urlHint: string;
}

interface ProxyRecord {
  id: string;
  ip: string;
  port: number;
  protocol: ProxyProtocol;
  countryCode: string;
  countryName: string;
  city?: string;
  isp?: string;
  anonymity: ProxyAnonymity;
  sourceId: string;
  sourceName: string;
  status: ProxyCheckStatus;
  latencyMs?: number;
  lastCheckedAt?: number;
  lastError?: string;
  uptimePct?: number;
  addedAt: number;
  museCompatible?: boolean;
  museLatencyMs?: number;
  museError?: string;
  museCheckedAt?: number;
}

interface CountryBucket {
  countryCode: string;
  countryName: string;
  total: number;
  alive: number;
  dead: number;
  untested: number;
  museReady?: number;
}

interface ProxyScanJobState {
  running: boolean;
  phase: 'idle' | 'fetching' | 'geoip' | 'checking' | 'done' | 'stopped' | 'error';
  message: string;
  startedAt?: number;
  finishedAt?: number;
  fetchedRawCount: number;
  uniqueCandidateCount: number;
  targetCheckCount: number;
  checkedCount: number;
  aliveCount: number;
  deadCount: number;
  museReadyCount?: number;
  sourceStats: Array<{
    sourceId: string;
    sourceName: string;
    ok: boolean;
    count: number;
    error?: string;
  }>;
  error?: string;
}

interface ProxyDashboardSnapshot {
  sources: ProxySourceDef[];
  job: ProxyScanJobState;
  summary: {
    total: number;
    alive: number;
    dead: number;
    untested: number;
    museReadyCount?: number;
    countryCount: number;
  };
  countries: CountryBucket[];
  proxies: ProxyRecord[];
}

interface MuseProxyOverview {
  binding: {
    mode: 'disabled' | 'selected' | 'auto_non_vn';
    applyScope: 'video_only' | 'always';
    selectedProxyId: string;
    preferredCountries: string[];
    updatedAt: number;
  };
  selectedProxy: ProxyRecord | null;
  recommendedProxy: ProxyRecord | null;
  stats: {
    availableNonVnCount: number;
    museReadyCount: number;
  };
  museServer: {
    reachable: boolean;
    enabled: boolean;
    proxyUrl: string;
    activeBrowserProxy: string;
    browserRunning: boolean;
    hasPysocks: boolean;
    error?: string;
  };
  syncWarning?: string;
}

const PRESET_COUNTRIES: Array<{ code: string; label: string }> = [
  { code: 'VN', label: 'Việt Nam' },
  { code: 'US', label: 'Hoa Kỳ' },
  { code: 'SG', label: 'Singapore' },
  { code: 'JP', label: 'Nhật Bản' },
  { code: 'KR', label: 'Hàn Quốc' },
  { code: 'CN', label: 'Trung Quốc' },
  { code: 'HK', label: 'Hồng Kông' },
  { code: 'TW', label: 'Đài Loan' },
  { code: 'TH', label: 'Thái Lan' },
  { code: 'ID', label: 'Indonesia' },
  { code: 'DE', label: 'Đức' },
  { code: 'GB', label: 'Anh' },
  { code: 'FR', label: 'Pháp' },
  { code: 'NL', label: 'Hà Lan' },
  { code: 'CA', label: 'Canada' },
  { code: 'AU', label: 'Úc' },
  { code: 'IN', label: 'Ấn Độ' },
  { code: 'RU', label: 'Nga' },
];

const ALL_PROTOCOLS: ProxyProtocol[] = ['http', 'https', 'socks5', 'socks4'];

function countryCodeToFlag(code: string): string {
  const cc = String(code || '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(cc) || cc === 'XX') return '🌐';
  return String.fromCodePoint(...Array.from(cc).map((ch) => 127397 + ch.charCodeAt(0)));
}

function formatAnonymityLabel(anon: ProxyAnonymity): string {
  if (anon === 'elite') return 'Elite (Ẩn cao)';
  if (anon === 'anonymous') return 'Ẩn danh';
  if (anon === 'transparent') return 'Công khai IP';
  return 'Chưa rõ';
}

export const ProxyScannerPanel: React.FC<{
  onAliveCountChange?: (aliveCount: number) => void;
}> = ({ onAliveCountChange }) => {
  const [snapshot, setSnapshot] = useState<ProxyDashboardSnapshot | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [actionError, setActionError] = useState<string>('');
  const [actionNotice, setActionNotice] = useState<string>('');

  // Scan configuration
  const [selectedSources, setSelectedSources] = useState<string[]>([
    'proxyscrape_v4',
    'geonode',
    'proxifly',
    'vakhov',
    'monosans',
    'thespeedx',
  ]);
  const [scanProtocols, setScanProtocols] = useState<ProxyProtocol[]>(['http', 'https', 'socks5', 'socks4']);
  const [scanTargetCountries, setScanTargetCountries] = useState<string[]>([]); // empty = all countries
  const [concurrency, setConcurrency] = useState<number>(40);
  const [timeoutMs, setTimeoutMs] = useState<number>(4000);
  const [maxCheckLimit, setMaxCheckLimit] = useState<number>(600);
  const [verifyMuseAi, setVerifyMuseAi] = useState<boolean>(true);
  const [excludeVietnam, setExcludeVietnam] = useState<boolean>(false);
  const [customLines, setCustomLines] = useState<string>('');
  const [showCustomInput, setShowCustomInput] = useState<boolean>(false);

  // Muse AI Proxy binding state
  const [museOverview, setMuseOverview] = useState<MuseProxyOverview | null>(null);
  const [savingMuseProxy, setSavingMuseProxy] = useState<boolean>(false);

  // Result table filters
  const [activeCountry, setActiveCountry] = useState<string>('ALL');
  const [statusFilter, setStatusFilter] = useState<'alive' | 'all' | 'untested' | 'dead'>('alive');
  const [protocolFilter, setProtocolFilter] = useState<'ALL' | ProxyProtocol>('ALL');
  const [maxLatencyFilter, setMaxLatencyFilter] = useState<number>(0); // 0 = no limit
  const [museOnlyFilter, setMuseOnlyFilter] = useState<boolean>(false);
  const [searchTerm, setSearchTerm] = useState<string>('');
  const [page, setPage] = useState<number>(1);
  const PAGE_SIZE = 60;

  // Per-row & copy feedback
  const [testingId, setTestingId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [copiedBulkMode, setCopiedBulkMode] = useState<'ip' | 'uri' | null>(null);

  const fetchMuseOverview = useCallback(async () => {
    try {
      const res = await fetch('/api/muse2api/proxy-config', { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        if (data?.binding) setMuseOverview(data);
      }
    } catch {
      // ignore transient error
    }
  }, []);

  const fetchSnapshot = useCallback(
    async (opts?: { summaryOnly?: boolean }) => {
      try {
        const params = new URLSearchParams();
        params.set('country', activeCountry);
        params.set('status', statusFilter);
        if (museOnlyFilter) {
          params.set('museOnly', '1');
        }
        params.set('limit', '1500');
        if (opts?.summaryOnly) {
          params.set('summaryOnly', '1');
        }
        const res = await fetch(`/api/proxies?${params.toString()}`, { cache: 'no-store' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as ProxyDashboardSnapshot;
        setSnapshot((prev) => {
          if (opts?.summaryOnly && prev) {
            return {
              ...data,
              proxies: prev.proxies,
            };
          }
          return data;
        });
        onAliveCountChange?.(data.summary.alive);
      } catch (err: any) {
        setActionError(err?.message || 'Không thể tải dữ liệu proxy từ máy chủ.');
      } finally {
        setLoading(false);
      }
    },
    [activeCountry, statusFilter, museOnlyFilter, onAliveCountChange]
  );

  useEffect(() => {
    void fetchSnapshot();
    void fetchMuseOverview();
  }, [fetchSnapshot, fetchMuseOverview]);

  // Poll live scan progress while running (lightweight summary ticks + periodic row refresh)
  const isRunning = Boolean(snapshot?.job?.running);
  useEffect(() => {
    if (!isRunning) return;
    let tick = 0;
    const timer = setInterval(() => {
      tick += 1;
      void fetchSnapshot({ summaryOnly: tick % 3 !== 0 });
    }, 850);
    return () => {
      clearInterval(timer);
      void fetchSnapshot();
      void fetchMuseOverview();
    };
  }, [isRunning, fetchSnapshot, fetchMuseOverview]);

  // Reset pagination whenever filters change
  useEffect(() => {
    setPage(1);
  }, [activeCountry, statusFilter, protocolFilter, maxLatencyFilter, museOnlyFilter, searchTerm]);

  const handleToggleSource = (id: string) => {
    setSelectedSources((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const handleToggleScanProtocol = (proto: ProxyProtocol) => {
    setScanProtocols((prev) => {
      if (prev.includes(proto)) {
        return prev.length > 1 ? prev.filter((p) => p !== proto) : prev;
      }
      return [...prev, proto];
    });
  };

  const handleToggleTargetCountry = (code: string) => {
    setScanTargetCountries((prev) =>
      prev.includes(code) ? prev.filter((c) => c !== code) : [...prev, code]
    );
  };

  const handleStartScan = async (
    onlyTestExisting = false,
    presetOverrides?: {
      protocols?: ProxyProtocol[];
      countryCodes?: string[];
      excludeCountryCodes?: string[];
      verifyMuseAi?: boolean;
      maxCheckLimit?: number;
    }
  ) => {
    setActionError('');
    setActionNotice('');
    if (!onlyTestExisting && selectedSources.length === 0 && !customLines.trim()) {
      setActionError('Hãy chọn ít nhất 1 nguồn proxy hoặc dán danh sách thủ công.');
      return;
    }
    try {
      const res = await fetch('/api/proxies/scan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sourceIds: selectedSources,
          protocols: presetOverrides?.protocols ?? scanProtocols,
          countryCodes: presetOverrides?.countryCodes ?? scanTargetCountries,
          excludeCountryCodes: presetOverrides?.excludeCountryCodes ?? (excludeVietnam ? ['VN'] : []),
          verifyMuseAi: presetOverrides?.verifyMuseAi ?? verifyMuseAi,
          concurrency,
          timeoutMs,
          maxCheckLimit: presetOverrides?.maxCheckLimit ?? maxCheckLimit,
          customLines,
          onlyTestExisting,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || 'Không thể bắt đầu quét proxy.');
      }
      if (data.snapshot) {
        setSnapshot((prev) =>
          prev
            ? { ...data.snapshot, proxies: prev.proxies }
            : data.snapshot
        );
      }
      if (!onlyTestExisting && statusFilter !== 'alive') {
        setStatusFilter('alive');
      }
    } catch (err: any) {
      setActionError(err?.message || 'Lỗi khởi động quét proxy.');
    }
  };

  const handleUpdateMuseProxy = async (patch: {
    mode?: 'disabled' | 'selected' | 'auto_non_vn';
    applyScope?: 'video_only' | 'always';
    selectedProxyId?: string;
  }) => {
    setSavingMuseProxy(true);
    setActionError('');
    try {
      const res = await fetch('/api/muse2api/proxy-config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || 'Không thể cập nhật proxy cho AI Muse.');
      }
      setMuseOverview(data);
      if (patch.selectedProxyId) {
        setActionNotice(`Đã lưu proxy ${patch.selectedProxyId} (chỉ gán vào tài khoản Muse nhận lệnh tạo Video; Dịch/Phân tích/Tạo ảnh vẫn dùng mạng thường).`);
      } else if (patch.mode === 'auto_non_vn') {
        setActionNotice('Đã bật chế độ Tự động chọn & xoay Proxy ngoài VN riêng cho lệnh tạo Video.');
      } else if (patch.mode === 'disabled') {
        setActionNotice('Đã tắt proxy cho AI Muse (chuyển về kết nối trực tiếp).');
      }
    } catch (err: any) {
      setActionError(err?.message || 'Lỗi cập nhật proxy AI Muse.');
    } finally {
      setSavingMuseProxy(false);
    }
  };

  const handleScanForMusePreset = async () => {
    const targetProtos: ProxyProtocol[] = ['http', 'https', 'socks5'];
    const targetRegions = ['US', 'SG', 'JP', 'KR', 'HK', 'TW', 'DE', 'GB', 'CA', 'AU'];
    setScanProtocols(targetProtos);
    setScanTargetCountries(targetRegions);
    setVerifyMuseAi(true);
    setExcludeVietnam(true);
    setMuseOnlyFilter(false);
    await handleStartScan(false, {
      protocols: targetProtos,
      countryCodes: targetRegions,
      excludeCountryCodes: ['VN'],
      verifyMuseAi: true,
      maxCheckLimit: Math.max(400, maxCheckLimit),
    });
    if (museOverview?.binding?.mode === 'disabled') {
      await handleUpdateMuseProxy({ mode: 'auto_non_vn', applyScope: 'video_only' });
    }
  };

  const handleStopScan = async () => {
    setActionError('');
    try {
      const res = await fetch('/api/proxies/stop', { method: 'POST' });
      const data = await res.json();
      if (data.snapshot) {
        setSnapshot((prev) =>
          prev ? { ...data.snapshot, proxies: prev.proxies } : data.snapshot
        );
      }
      void fetchSnapshot();
    } catch (err: any) {
      setActionError(err?.message || 'Không thể dừng quét.');
    }
  };

  const handleClearDead = async () => {
    setActionError('');
    setActionNotice('');
    try {
      const res = await fetch('/api/proxies/clear-dead', { method: 'POST' });
      const data = await res.json();
      if (data.snapshot) {
        setSnapshot(data.snapshot);
        onAliveCountChange?.(data.snapshot.summary.alive);
      }
      setActionNotice(`Đã dọn ${data.removed ?? 0} proxy chết khỏi danh sách.`);
    } catch (err: any) {
      setActionError(err?.message || 'Lỗi khi xóa proxy chết.');
    }
  };

  const handleClearAll = async () => {
    setActionError('');
    setActionNotice('');
    try {
      const res = await fetch('/api/proxies/clear-all', { method: 'POST' });
      const data = await res.json();
      if (data.snapshot) {
        setSnapshot(data.snapshot);
        onAliveCountChange?.(0);
      }
      setActiveCountry('ALL');
      setActionNotice('Đã xóa toàn bộ danh sách proxy.');
    } catch (err: any) {
      setActionError(err?.message || 'Lỗi khi xóa danh sách.');
    }
  };

  const handleTestOne = async (id: string) => {
    setTestingId(id);
    setActionError('');
    try {
      const res = await fetch('/api/proxies/test-one', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, timeoutMs, verifyMuseAi: true }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || 'Kiểm tra proxy thất bại.');
      }
      if (data.snapshot) {
        setSnapshot(data.snapshot);
        onAliveCountChange?.(data.snapshot.summary.alive);
      }
      void fetchMuseOverview();
    } catch (err: any) {
      setActionError(err?.message || 'Lỗi kiểm tra proxy.');
    } finally {
      setTestingId(null);
    }
  };

  const filteredProxies = useMemo(() => {
    const all = snapshot?.proxies || [];
    const q = searchTerm.trim().toLowerCase();
    return all.filter((p) => {
      if (activeCountry !== 'ALL' && p.countryCode !== activeCountry) return false;
      if (statusFilter !== 'all' && p.status !== statusFilter) return false;
      if (protocolFilter !== 'ALL' && p.protocol !== protocolFilter) return false;
      if (museOnlyFilter && (p.museCompatible !== true || p.countryCode === 'VN')) return false;
      if (maxLatencyFilter > 0) {
        if (typeof p.latencyMs !== 'number' || p.latencyMs > maxLatencyFilter) return false;
      }
      if (q) {
        const hay = `${p.ip}:${p.port} ${p.countryCode} ${p.countryName} ${p.city || ''} ${p.isp || ''} ${p.sourceName}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [snapshot?.proxies, activeCountry, statusFilter, protocolFilter, maxLatencyFilter, museOnlyFilter, searchTerm]);

  const totalPages = Math.max(1, Math.ceil(filteredProxies.length / PAGE_SIZE));
  const pagedProxies = useMemo(() => {
    const safePage = Math.min(page, totalPages);
    const start = (safePage - 1) * PAGE_SIZE;
    return filteredProxies.slice(start, start + PAGE_SIZE);
  }, [filteredProxies, page, totalPages]);

  const avgLatencyMs = useMemo(() => {
    const aliveWithPing = (snapshot?.proxies || []).filter(
      (p) => p.status === 'alive' && typeof p.latencyMs === 'number'
    );
    if (aliveWithPing.length === 0) return null;
    const sum = aliveWithPing.reduce((acc, p) => acc + (p.latencyMs || 0), 0);
    return Math.round(sum / aliveWithPing.length);
  }, [snapshot?.proxies]);

  const handleCopyOne = async (text: string, id: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1500);
    } catch {
      setActionError('Trình duyệt không cho phép truy cập clipboard.');
    }
  };

  const handleCopyBulk = async (mode: 'ip' | 'uri') => {
    if (filteredProxies.length === 0) return;
    const content = filteredProxies
      .map((p) => (mode === 'uri' ? p.id : `${p.ip}:${p.port}`))
      .join('\n');
    try {
      await navigator.clipboard.writeText(content);
      setCopiedBulkMode(mode);
      setActionNotice(`Đã copy ${filteredProxies.length} proxy vào clipboard.`);
      setTimeout(() => setCopiedBulkMode(null), 1800);
    } catch {
      setActionError('Không thể copy tự động vào clipboard.');
    }
  };

  const handleExportFile = (format: 'txt' | 'json') => {
    if (filteredProxies.length === 0) return;
    const suffix = activeCountry === 'ALL' ? 'all' : activeCountry.toLowerCase();
    const fileName = `proxies_${suffix}_${statusFilter}.${format}`;
    const content =
      format === 'json'
        ? JSON.stringify(filteredProxies, null, 2)
        : filteredProxies.map((p) => `${p.protocol}://${p.ip}:${p.port}`).join('\n');
    const blob = new Blob([content], {
      type: format === 'json' ? 'application/json;charset=utf-8' : 'text/plain;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const sources = snapshot?.sources || [];
  const job = snapshot?.job;
  const summary = snapshot?.summary || { total: 0, alive: 0, dead: 0, untested: 0, countryCount: 0 };
  const countries = snapshot?.countries || [];

  const progressPct =
    job && job.targetCheckCount > 0
      ? Math.min(100, Math.round((job.checkedCount / job.targetCheckCount) * 100))
      : 0;

  return (
    <div className="space-y-5">
      {/* Header & Primary Controls */}
      <div className="glass-card rounded-2xl p-5 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2.5">
            <Globe className="w-5 h-5 text-cyan-600 dark:text-cyan-400 shrink-0" />
            <h1 className="text-xl font-extrabold font-display tracking-tight text-slate-900 dark:text-white">
              Scan Proxy Theo Quốc Gia
            </h1>
          </div>
          <p className="text-xs sm:text-sm text-slate-600 dark:text-slate-300 max-w-2xl">
            Tổng hợp proxy từ 6 nguồn công khai uy tín, tự động tra GeoIP và kiểm tra kết nối thực tế đa luồng để lọc proxy sống theo từng quốc gia.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {isRunning ? (
            <button
              type="button"
              onClick={handleStopScan}
              className="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-500 text-white text-xs sm:text-sm font-bold transition flex items-center gap-2 cursor-pointer whitespace-nowrap shrink-0"
            >
              <Square className="w-3.5 h-3.5 fill-current" />
              <span>Dừng quét</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => handleStartScan(false)}
              className="px-4 py-2 rounded-xl bg-gradient-to-r from-violet-600 via-indigo-600 to-cyan-500 hover:brightness-110 text-white text-xs sm:text-sm font-bold shadow-md shadow-violet-600/25 transition flex items-center gap-2 cursor-pointer whitespace-nowrap shrink-0"
            >
              <Play className="w-3.5 h-3.5 fill-current" />
              <span>Quét &amp; Lọc Ngay</span>
            </button>
          )}

          <button
            type="button"
            disabled={isRunning || summary.total === 0}
            onClick={() => handleStartScan(true)}
            className="px-3.5 py-2 rounded-xl bg-slate-100 dark:bg-white/5 hover:bg-slate-200/80 dark:hover:bg-white/10 disabled:opacity-45 border border-slate-200 dark:border-white/10 text-slate-800 dark:text-slate-200 text-xs font-semibold transition flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Test lại danh sách</span>
          </button>

          <button
            type="button"
            disabled={isRunning || summary.dead === 0}
            onClick={handleClearDead}
            className="px-3.5 py-2 rounded-xl bg-slate-100 dark:bg-white/5 hover:bg-slate-200/80 dark:hover:bg-white/10 disabled:opacity-45 border border-slate-200 dark:border-white/10 text-slate-700 dark:text-slate-300 text-xs font-semibold transition flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
          >
            <Trash2 className="w-3.5 h-3.5" />
            <span>Xóa proxy chết</span>
          </button>
        </div>
      </div>

      {/* 4 KPI Summary Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3.5">
        <div className="glass-card rounded-2xl p-4">
          <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">
            Kho proxy đã thu thập
          </div>
          <div className="text-2xl font-extrabold font-mono tabular-nums text-slate-900 dark:text-white mt-1">
            {summary.total.toLocaleString('vi-VN')}
          </div>
          <div className="text-xs text-slate-500 dark:text-slate-400 mt-1 flex items-center gap-1.5">
            <span>Chờ kiểm tra: {summary.untested}</span>
            <span aria-hidden="true">·</span>
            <span>Chết: {summary.dead}</span>
          </div>
        </div>

        <div className="glass-card rounded-2xl p-4">
          <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">
            Proxy sống hoạt động tốt
          </div>
          <div className="text-2xl font-extrabold font-mono tabular-nums text-emerald-600 dark:text-emerald-400 mt-1">
            {summary.alive.toLocaleString('vi-VN')}
          </div>
          <div className="text-xs text-slate-500 dark:text-slate-400 mt-1">
            {summary.total > 0
              ? `Tỷ lệ sống ${Math.round((summary.alive / summary.total) * 100)}%`
              : 'Chưa có dữ liệu kiểm tra'}
          </div>
        </div>

        <div className="glass-card rounded-2xl p-4">
          <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">
            Quốc gia khả dụng
          </div>
          <div className="text-2xl font-extrabold font-mono tabular-nums text-cyan-600 dark:text-cyan-300 mt-1">
            {summary.countryCount}
          </div>
          <div className="text-xs text-slate-500 dark:text-slate-400 mt-1 truncate">
            {countries.filter((c) => c.alive > 0 && c.countryCode !== 'XX').slice(0, 3).map((c) => `${c.countryCode} (${c.alive})`).join(' · ') ||
              'Tự động phân nhóm theo mã ISO'}
          </div>
        </div>

        <div className="glass-card rounded-2xl p-4">
          <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">
            Độ trễ trung bình (Sống)
          </div>
          <div className="text-2xl font-extrabold font-mono tabular-nums text-violet-600 dark:text-violet-300 mt-1">
            {avgLatencyMs !== null ? `${avgLatencyMs} ms` : '—'}
          </div>
          <div className="text-xs text-slate-500 dark:text-slate-400 mt-1">
            {isRunning
              ? `Đang quét ${job?.checkedCount || 0}/${job?.targetCheckCount || 0}`
              : `Cấu hình: ${concurrency} luồng · ${timeoutMs} ms`}
          </div>
        </div>
      </div>

      {/* Live Scan Status Banner */}
      {(isRunning || actionError || actionNotice || (job && job.phase !== 'idle')) && (
        <div className="glass-card rounded-2xl p-4 space-y-2.5">
          {job && job.phase !== 'idle' && (
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 text-xs">
              <div className="flex items-center gap-2 text-slate-800 dark:text-slate-200 font-medium">
                {isRunning && (
                  <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse shrink-0" />
                )}
                <span>{job.message}</span>
              </div>
              {job.targetCheckCount > 0 && (
                <div className="font-mono tabular-nums text-slate-600 dark:text-slate-300 shrink-0">
                  Đã test {job.checkedCount}/{job.targetCheckCount} · Sống {job.aliveCount} · Chết {job.deadCount} ({progressPct}%)
                </div>
              )}
            </div>
          )}

          {isRunning && job && job.targetCheckCount > 0 && (
            <div className="w-full h-2 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
              <div
                className="h-full bg-gradient-to-r from-violet-500 via-cyan-500 to-emerald-500 transition-all duration-200"
                style={{ width: `${progressPct}%` }}
              />
            </div>
          )}

          {actionError && (
            <div className="text-xs text-rose-600 dark:text-rose-400 font-medium">
              Lỗi: {actionError}
            </div>
          )}
          {actionNotice && !actionError && (
            <div className="text-xs text-emerald-600 dark:text-emerald-400 font-medium">
              {actionNotice}
            </div>
          )}
        </div>
      )}

      {/* AI Muse Video-Only Isolated Proxy Integration Bar */}
      <div className="glass-card rounded-2xl p-4 space-y-3">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
          <div className="space-y-0.5">
            <h2 className="text-sm font-bold text-slate-900 dark:text-white">
              Dùng Proxy riêng cho lệnh Tạo Video AI Muse (Chỉ gán vào tài khoản nhận lệnh)
            </h2>
            <p className="text-xs text-slate-600 dark:text-slate-300">
              Chỉ gắn proxy ngoài VN cho đúng tài khoản <code className="font-mono">muse.ai</code> nhận lệnh tạo Video; các tài khoản khác và tác vụ dịch, phân tích kịch bản, tạo ảnh vẫn chạy kết nối bình thường.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <div className="flex items-center gap-1 p-1 rounded-xl bg-slate-100 dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/20">
              {(
                [
                  { id: 'auto_non_vn', label: 'Tự động xoay (Ngoài VN)' },
                  { id: 'selected', label: 'Cố định proxy chọn' },
                  { id: 'disabled', label: 'Tắt' },
                ] as const
              ).map((m) => {
                const active = (museOverview?.binding?.mode || 'auto_non_vn') === m.id;
                return (
                  <button
                    key={m.id}
                    type="button"
                    disabled={savingMuseProxy}
                    onClick={() => void handleUpdateMuseProxy({ mode: m.id })}
                    className={`px-2.5 py-1 rounded-lg text-xs font-semibold transition cursor-pointer whitespace-nowrap shrink-0 ${
                      active
                        ? 'bg-white dark:bg-violet-600 text-slate-900 dark:text-white shadow-sm'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                    }`}
                  >
                    {m.label}
                  </button>
                );
              })}
            </div>

            <select
              value={museOverview?.binding?.applyScope === 'always' ? 'always' : 'video_only'}
              disabled={savingMuseProxy}
              onChange={(e) =>
                void handleUpdateMuseProxy({
                  applyScope: e.target.value as 'video_only' | 'always',
                })
              }
              aria-label="Phạm vi áp dụng proxy AI Muse"
              className="rounded-xl bg-slate-100 dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/20 px-2.5 py-1.5 text-xs font-medium text-slate-800 dark:text-slate-200"
            >
              <option value="video_only">Chỉ gán cho tài khoản Tạo Video (Khuyên dùng)</option>
              <option value="always">Bật cho mọi tác vụ Muse2API</option>
            </select>

            <button
              type="button"
              disabled={isRunning}
              onClick={() => void handleScanForMusePreset()}
              className="px-3 py-1.5 rounded-xl bg-cyan-600 hover:bg-cyan-500 disabled:opacity-45 text-white text-xs font-bold transition cursor-pointer whitespace-nowrap shrink-0"
            >
              Quét &amp; Lọc Proxy chạy AI Muse
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-600 dark:text-slate-300 pt-2 border-t border-slate-200/70 dark:border-slate-400/15 tabular-nums">
          <span>
            Sẵn sàng:{' '}
            <strong className="text-emerald-600 dark:text-emerald-400">
              {museOverview?.stats?.museReadyCount ?? summary.museReadyCount ?? 0} thông cổng muse.ai
            </strong>
            {' / '}
            {museOverview?.stats?.availableNonVnCount ?? 0} proxy ngoài VN
          </span>
          <span aria-hidden="true">·</span>
          <span>
            Proxy ưu tiên:{' '}
            {museOverview?.binding?.mode === 'disabled' ? (
              <span className="text-slate-500 dark:text-slate-400">Đang tắt (Kết nối trực tiếp)</span>
            ) : (museOverview?.binding?.mode === 'selected'
                ? museOverview.selectedProxy
                : museOverview?.recommendedProxy) ? (
              <code className="font-mono text-slate-900 dark:text-white">
                {countryCodeToFlag(
                  (museOverview?.binding?.mode === 'selected'
                    ? museOverview.selectedProxy
                    : museOverview?.recommendedProxy)!.countryCode
                )}{' '}
                {(museOverview?.binding?.mode === 'selected'
                  ? museOverview.selectedProxy
                  : museOverview?.recommendedProxy)!.id}
              </code>
            ) : (
              <span className="text-amber-600 dark:text-amber-300">
                Chưa có proxy ngoài VN — hãy bấm Quét &amp; Lọc Proxy chạy AI Muse
              </span>
            )}
          </span>
          <span aria-hidden="true">·</span>
          <span>
            Muse2API:{' '}
            {museOverview?.museServer?.reachable ? (
              museOverview.museServer.enabled ? (
                <span className="text-emerald-600 dark:text-emerald-400 font-medium">
                  Gắn toàn cục ({museOverview.museServer.proxyUrl})
                </span>
              ) : museOverview?.binding?.mode !== 'disabled' &&
                museOverview?.binding?.applyScope !== 'always' ? (
                <span className="text-cyan-600 dark:text-cyan-300 font-medium">
                  Chế độ cách ly: Mặc định nối trực tiếp (chỉ gán proxy khi có lệnh Video)
                </span>
              ) : (
                <span className="text-slate-500 dark:text-slate-400">Đang nối trực tiếp</span>
              )
            ) : (
              <span className="text-slate-500 dark:text-slate-400">
                Chờ bật (chỉ gán proxy riêng khi có lệnh tạo Video)
              </span>
            )}
          </span>
        </div>
      </div>

      {/* Main 12-Col Layout: Left 4 (Sources & Settings) | Right 8 (Country Filters & Table) */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 items-start">
        {/* Left Column: Sources & Scan Options */}
        <div className="xl:col-span-4 space-y-4">
          <div className="glass-card rounded-2xl p-4 space-y-4">
            <div className="flex items-center justify-between gap-2 pb-2 border-b border-slate-200/80 dark:border-slate-400/15">
              <h2 className="text-sm font-bold text-slate-900 dark:text-white">
                01. Nguồn Proxy Uy Tín
              </h2>
              <button
                type="button"
                onClick={() =>
                  setSelectedSources(
                    selectedSources.length === sources.length ? [] : sources.map((s) => s.id)
                  )
                }
                className="text-xs text-violet-600 dark:text-violet-300 hover:underline font-medium cursor-pointer whitespace-nowrap"
              >
                {selectedSources.length === sources.length ? 'Bỏ chọn tất cả' : 'Chọn tất cả'}
              </button>
            </div>

            <div className="divide-y divide-slate-200/70 dark:divide-slate-400/10">
              {sources.map((src) => {
                const checked = selectedSources.includes(src.id);
                const lastStat = job?.sourceStats?.find((st) => st.sourceId === src.id);
                return (
                  <label
                    key={src.id}
                    className="flex items-start gap-3 py-2.5 cursor-pointer hover:bg-slate-50/70 dark:hover:bg-white/[0.02] px-1 rounded-lg transition"
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => handleToggleSource(src.id)}
                      className="mt-1 rounded border-slate-300 dark:border-slate-600 text-violet-600 focus:ring-violet-500"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-slate-900 dark:text-white truncate">
                          {src.name}
                        </span>
                        {lastStat && (
                          <span
                            className={`text-[11px] font-mono tabular-nums shrink-0 ${
                              lastStat.ok
                                ? 'text-emerald-600 dark:text-emerald-400'
                                : 'text-rose-600 dark:text-rose-400'
                            }`}
                          >
                            {lastStat.ok ? `${lastStat.count} IP` : 'Lỗi tải'}
                          </span>
                        )}
                      </div>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 leading-snug">
                        {src.description}
                      </p>
                      <div className="text-[11px] text-slate-400 dark:text-slate-500 mt-1">
                        {src.protocols.map((p) => p.toUpperCase()).join(' / ')}
                        <span aria-hidden="true"> · </span>
                        {src.hasCountryMeta ? 'Có sẵn quốc gia' : 'Tra GeoIP tự động'}
                      </div>
                    </div>
                  </label>
                );
              })}
            </div>

            {/* Scan Parameters */}
            <div className="pt-3 border-t border-slate-200/80 dark:border-slate-400/15 space-y-3">
              <h3 className="text-xs font-bold text-slate-900 dark:text-white">
                02. Bộ lọc trước khi quét
              </h3>

              {/* Protocol toggles */}
              <div className="space-y-1.5">
                <div className="text-[11px] text-slate-500 dark:text-slate-400">
                  Giao thức cần quét:
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {ALL_PROTOCOLS.map((proto) => {
                    const active = scanProtocols.includes(proto);
                    return (
                      <button
                        key={proto}
                        type="button"
                        onClick={() => handleToggleScanProtocol(proto)}
                        className={`px-2.5 py-1.5 rounded-lg text-xs font-semibold uppercase transition cursor-pointer whitespace-nowrap shrink-0 ${
                          active
                            ? 'bg-violet-600 text-white'
                            : 'bg-slate-100 dark:bg-white/5 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-white/10'
                        }`}
                      >
                        {proto}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Pre-scan target country selector */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] text-slate-500 dark:text-slate-400">
                    Ưu tiên lọc nước khi quét ({scanTargetCountries.length === 0 ? 'Tất cả' : `${scanTargetCountries.length} nước`}):
                  </span>
                  {scanTargetCountries.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setScanTargetCountries([])}
                      className="text-[11px] text-cyan-600 dark:text-cyan-300 hover:underline cursor-pointer whitespace-nowrap"
                    >
                      Quét tất cả nước
                    </button>
                  )}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {PRESET_COUNTRIES.map((c) => {
                    const active = scanTargetCountries.includes(c.code);
                    return (
                      <button
                        key={c.code}
                        type="button"
                        onClick={() => handleToggleTargetCountry(c.code)}
                        className={`px-2 py-1 rounded-lg text-[11px] font-medium transition cursor-pointer whitespace-nowrap shrink-0 ${
                          active
                            ? 'bg-cyan-600 text-white'
                            : 'bg-slate-100 dark:bg-white/5 text-slate-700 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-white/10 border border-slate-200/80 dark:border-white/10'
                        }`}
                      >
                        {countryCodeToFlag(c.code)} {c.code}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Performance settings */}
              <div className="grid grid-cols-3 gap-2 pt-1">
                <label className="space-y-1">
                  <span className="block text-[11px] text-slate-500 dark:text-slate-400">Số luồng</span>
                  <select
                    value={concurrency}
                    onChange={(e) => setConcurrency(Number(e.target.value))}
                    className="w-full rounded-lg bg-slate-100 dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/20 px-2 py-1.5 text-xs font-mono text-slate-900 dark:text-white"
                  >
                    <option value={20}>20 luồng</option>
                    <option value={40}>40 luồng</option>
                    <option value={60}>60 luồng</option>
                    <option value={80}>80 luồng</option>
                  </select>
                </label>

                <label className="space-y-1">
                  <span className="block text-[11px] text-slate-500 dark:text-slate-400">Timeout</span>
                  <select
                    value={timeoutMs}
                    onChange={(e) => setTimeoutMs(Number(e.target.value))}
                    className="w-full rounded-lg bg-slate-100 dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/20 px-2 py-1.5 text-xs font-mono text-slate-900 dark:text-white"
                  >
                    <option value={2500}>2.5 giây</option>
                    <option value={4000}>4.0 giây</option>
                    <option value={6000}>6.0 giây</option>
                    <option value={9000}>9.0 giây</option>
                  </select>
                </label>

                <label className="space-y-1">
                  <span className="block text-[11px] text-slate-500 dark:text-slate-400">Tối đa/lượt</span>
                  <select
                    value={maxCheckLimit}
                    onChange={(e) => setMaxCheckLimit(Number(e.target.value))}
                    className="w-full rounded-lg bg-slate-100 dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/20 px-2 py-1.5 text-xs font-mono text-slate-900 dark:text-white"
                  >
                    <option value={300}>300 IP</option>
                    <option value={600}>600 IP</option>
                    <option value={1200}>1200 IP</option>
                    <option value={2000}>2000 IP</option>
                  </select>
                </label>
              </div>

              {/* Verification toggles */}
              <div className="space-y-1.5 pt-1">
                <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-200 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={verifyMuseAi}
                    onChange={(e) => setVerifyMuseAi(e.target.checked)}
                    className="rounded border-slate-300 dark:border-slate-600 text-violet-600 focus:ring-violet-500"
                  />
                  <span>Kiểm tra thông cổng HTTPS tới muse.ai (vượt chặn video)</span>
                </label>
                <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-200 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={excludeVietnam}
                    onChange={(e) => setExcludeVietnam(e.target.checked)}
                    className="rounded border-slate-300 dark:border-slate-600 text-violet-600 focus:ring-violet-500"
                  />
                  <span>Bỏ qua IP Việt Nam (VN) khi kiểm tra</span>
                </label>
              </div>

              {/* Manual proxy paste */}
              <div className="pt-1">
                <button
                  type="button"
                  onClick={() => setShowCustomInput((v) => !v)}
                  className="text-xs font-medium text-violet-600 dark:text-violet-300 hover:underline cursor-pointer"
                >
                  {showCustomInput ? 'Ẩn ô dán proxy thủ công' : '+ Dán thêm danh sách proxy thủ công để kiểm tra'}
                </button>
                {showCustomInput && (
                  <textarea
                    rows={4}
                    value={customLines}
                    onChange={(e) => setCustomLines(e.target.value)}
                    placeholder={'Mỗi dòng 1 proxy:\n103.15.22.10:8080\nsocks5://45.77.12.8:1080'}
                    className="mt-2 w-full rounded-xl bg-slate-100 dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/20 p-2.5 text-xs font-mono text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none focus:border-violet-500"
                  />
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Right Column: Country Breakdown Filter & Results Table */}
        <div className="xl:col-span-8 space-y-4">
          {/* Country Filter Selector */}
          <div className="glass-card rounded-2xl p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-bold text-slate-900 dark:text-white">
                03. Lọc theo từng Quốc gia
              </h2>
              {summary.total > 0 && (
                <button
                  type="button"
                  disabled={isRunning}
                  onClick={handleClearAll}
                  className="text-xs text-rose-600 dark:text-rose-400 hover:underline disabled:opacity-45 cursor-pointer whitespace-nowrap"
                >
                  Xóa sạch kho proxy
                </button>
              )}
            </div>

            <div className="flex flex-wrap gap-1.5 max-h-40 overflow-y-auto pr-1">
              <button
                type="button"
                onClick={() => setActiveCountry('ALL')}
                className={`px-3 py-1.5 rounded-xl text-xs font-semibold transition cursor-pointer whitespace-nowrap shrink-0 tabular-nums ${
                  activeCountry === 'ALL'
                    ? 'bg-slate-900 dark:bg-white text-white dark:text-slate-950'
                    : 'bg-slate-100 dark:bg-white/5 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-white/10 hover:bg-slate-200/70 dark:hover:bg-white/10'
                }`}
              >
                Tất cả các nước ({statusFilter === 'alive' ? summary.alive : summary.total})
              </button>

              {countries
                .filter((c) => (statusFilter === 'alive' ? c.alive > 0 : c.total > 0))
                .map((c) => {
                  const active = activeCountry === c.countryCode;
                  const countVal = statusFilter === 'alive' ? c.alive : c.total;
                  return (
                    <button
                      key={c.countryCode}
                      type="button"
                      onClick={() => setActiveCountry(c.countryCode)}
                      className={`px-2.5 py-1.5 rounded-xl text-xs font-medium transition cursor-pointer whitespace-nowrap shrink-0 tabular-nums flex items-center gap-1.5 ${
                        active
                          ? 'bg-cyan-600 text-white'
                          : 'bg-slate-100 dark:bg-white/5 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-white/10 hover:bg-slate-200/70 dark:hover:bg-white/10'
                      }`}
                    >
                      <span>{countryCodeToFlag(c.countryCode)}</span>
                      <span>{c.countryName}</span>
                      <span className="font-mono text-[11px] opacity-85">({countVal})</span>
                    </button>
                  );
                })}
            </div>
          </div>

          {/* Filter Bar + Export + Data Table */}
          <div className="glass-card rounded-2xl p-4 space-y-3.5">
            {/* Toolbar */}
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2">
                {/* Status segmented control */}
                <div className="flex items-center gap-1 p-1 rounded-xl bg-slate-100 dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/20">
                  {(
                    [
                      { id: 'alive', label: 'Sống' },
                      { id: 'all', label: 'Tất cả' },
                      { id: 'untested', label: 'Chờ test' },
                      { id: 'dead', label: 'Chết' },
                    ] as const
                  ).map((st) => (
                    <button
                      key={st.id}
                      type="button"
                      onClick={() => setStatusFilter(st.id)}
                      className={`px-2.5 py-1 rounded-lg text-xs font-semibold transition cursor-pointer whitespace-nowrap shrink-0 ${
                        statusFilter === st.id
                          ? 'bg-white dark:bg-violet-600 text-slate-900 dark:text-white shadow-sm'
                          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                      }`}
                    >
                      {st.label}
                    </button>
                  ))}
                </div>

                {/* Protocol filter */}
                <select
                  value={protocolFilter}
                  onChange={(e) => setProtocolFilter(e.target.value as 'ALL' | ProxyProtocol)}
                  aria-label="Lọc theo giao thức"
                  className="rounded-xl bg-slate-100 dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/20 px-2.5 py-1.5 text-xs font-medium text-slate-800 dark:text-slate-200"
                >
                  <option value="ALL">Mọi giao thức</option>
                  <option value="http">HTTP</option>
                  <option value="https">HTTPS</option>
                  <option value="socks5">SOCKS5</option>
                  <option value="socks4">SOCKS4</option>
                </select>

                {/* Max latency filter */}
                <select
                  value={maxLatencyFilter}
                  onChange={(e) => setMaxLatencyFilter(Number(e.target.value))}
                  aria-label="Lọc theo độ trễ"
                  className="rounded-xl bg-slate-100 dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/20 px-2.5 py-1.5 text-xs font-medium text-slate-800 dark:text-slate-200"
                >
                  <option value={0}>Mọi tốc độ</option>
                  <option value={500}>Ping &lt; 500 ms</option>
                  <option value={1000}>Ping &lt; 1000 ms</option>
                  <option value={2500}>Ping &lt; 2500 ms</option>
                </select>

                <button
                  type="button"
                  onClick={() => setMuseOnlyFilter((v) => !v)}
                  className={`px-2.5 py-1.5 rounded-xl text-xs font-semibold transition cursor-pointer whitespace-nowrap shrink-0 border ${
                    museOnlyFilter
                      ? 'bg-cyan-600 text-white border-cyan-600'
                      : 'bg-slate-100 dark:bg-[#0c1021] text-slate-700 dark:text-slate-200 border-slate-200 dark:border-slate-400/20'
                  }`}
                >
                  Chỉ thông cổng Muse.ai
                </button>
              </div>

              {/* Search */}
              <div className="flex items-center gap-2 rounded-xl bg-slate-100 dark:bg-[#0c1021] border border-slate-200 dark:border-slate-400/20 px-3 py-1.5 min-w-[200px]">
                <Search className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                <input
                  type="text"
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  placeholder="Tìm IP, nước, ISP..."
                  className="w-full bg-transparent text-xs text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none"
                />
              </div>
            </div>

            {/* Export / Copy action strip */}
            <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-200/80 dark:border-slate-400/15 text-xs">
              <span className="text-slate-600 dark:text-slate-300 font-mono tabular-nums">
                Đang hiển thị {filteredProxies.length} proxy
                {activeCountry !== 'ALL' ? ` (${activeCountry})` : ''}
              </span>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={filteredProxies.length === 0}
                  onClick={() => handleCopyBulk('ip')}
                  className="px-2.5 py-1.5 rounded-lg bg-slate-100 dark:bg-white/5 hover:bg-slate-200/70 dark:hover:bg-white/10 disabled:opacity-45 border border-slate-200 dark:border-white/10 text-slate-700 dark:text-slate-200 font-medium flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
                >
                  {copiedBulkMode === 'ip' ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
                  <span>Copy IP:Port</span>
                </button>

                <button
                  type="button"
                  disabled={filteredProxies.length === 0}
                  onClick={() => handleCopyBulk('uri')}
                  className="px-2.5 py-1.5 rounded-lg bg-slate-100 dark:bg-white/5 hover:bg-slate-200/70 dark:hover:bg-white/10 disabled:opacity-45 border border-slate-200 dark:border-white/10 text-slate-700 dark:text-slate-200 font-medium flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
                >
                  {copiedBulkMode === 'uri' ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
                  <span>Copy URI đầy đủ</span>
                </button>

                <button
                  type="button"
                  disabled={filteredProxies.length === 0}
                  onClick={() => handleExportFile('txt')}
                  className="px-2.5 py-1.5 rounded-lg bg-emerald-600/15 hover:bg-emerald-600/25 disabled:opacity-45 border border-emerald-500/30 text-emerald-700 dark:text-emerald-300 font-semibold flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Xuất .TXT</span>
                </button>

                <button
                  type="button"
                  disabled={filteredProxies.length === 0}
                  onClick={() => handleExportFile('json')}
                  className="px-2.5 py-1.5 rounded-lg bg-cyan-600/15 hover:bg-cyan-600/25 disabled:opacity-45 border border-cyan-500/30 text-cyan-700 dark:text-cyan-300 font-semibold flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Xuất .JSON</span>
                </button>
              </div>
            </div>

            {/* Table / Empty / Loading States */}
            {loading ? (
              <div className="py-14 flex flex-col items-center justify-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                <Loader2 className="w-5 h-5 animate-spin text-violet-500" />
                <span>Đang tải kho proxy...</span>
              </div>
            ) : filteredProxies.length === 0 ? (
              <div className="py-12 px-4 text-center space-y-3">
                <p className="text-sm font-semibold text-slate-800 dark:text-slate-200">
                  {summary.total === 0
                    ? 'Chưa có proxy nào được quét'
                    : 'Không có proxy nào khớp với bộ lọc hiện tại'}
                </p>
                <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto">
                  {summary.total === 0
                    ? 'Bấm nút "Quét & Lọc Ngay" để lấy proxy từ 6 nguồn uy tín và tự động lọc proxy sống theo từng nước.'
                    : 'Thử chuyển sang mục "Tất cả" hoặc chọn quốc gia khác ở thanh lọc phía trên.'}
                </p>
                {summary.total === 0 && !isRunning && (
                  <button
                    type="button"
                    onClick={() => handleStartScan(false)}
                    className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-violet-600 hover:bg-violet-500 text-white text-xs font-bold cursor-pointer"
                  >
                    <Play className="w-3.5 h-3.5 fill-current" />
                    <span>Quét Proxy Ngay</span>
                  </button>
                )}
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-slate-400/15 text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                      <th className="py-2 pr-3 whitespace-nowrap">Quốc gia</th>
                      <th className="py-2 pr-3 whitespace-nowrap">IP : Port</th>
                      <th className="py-2 pr-3 whitespace-nowrap">Giao thức</th>
                      <th className="py-2 pr-3 whitespace-nowrap">Trạng thái</th>
                      <th className="py-2 pr-3 whitespace-nowrap text-right">Ping</th>
                      <th className="py-2 pr-3 whitespace-nowrap">Muse.ai</th>
                      <th className="py-2 pr-3 whitespace-nowrap">Ẩn danh</th>
                      <th className="py-2 pr-3 whitespace-nowrap">Nguồn / ISP</th>
                      <th className="py-2 text-right whitespace-nowrap">Thao tác</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200/70 dark:divide-slate-400/10">
                    {pagedProxies.map((p) => {
                      const isRowTesting = testingId === p.id;
                      const isSelectedForMuse =
                        museOverview?.binding?.mode === 'selected' &&
                        museOverview?.binding?.selectedProxyId === p.id;
                      const canBindToMuse = p.status === 'alive' && p.countryCode !== 'VN';
                      return (
                        <tr
                          key={p.id}
                          className="hover:bg-slate-100/70 dark:hover:bg-white/[0.03] transition-colors"
                        >
                          <td className="py-2.5 pr-3 whitespace-nowrap">
                            <span className="font-medium text-slate-900 dark:text-slate-100">
                              {countryCodeToFlag(p.countryCode)} {p.countryName}
                            </span>
                            {p.city && (
                              <span className="text-[11px] text-slate-400 dark:text-slate-500 ml-1">
                                · {p.city}
                              </span>
                            )}
                          </td>

                          <td className="py-2.5 pr-3 font-mono tabular-nums text-slate-900 dark:text-white whitespace-nowrap">
                            {p.ip}:{p.port}
                          </td>

                          <td className="py-2.5 pr-3 font-mono uppercase text-[11px] font-semibold text-violet-700 dark:text-violet-300 whitespace-nowrap">
                            {p.protocol}
                          </td>

                          <td className="py-2.5 pr-3 whitespace-nowrap">
                            {p.status === 'alive' ? (
                              <span className="text-emerald-600 dark:text-emerald-400 font-semibold">
                                Sống
                              </span>
                            ) : p.status === 'dead' ? (
                              <span
                                title={p.lastError || 'Không kết nối được'}
                                className="text-rose-600 dark:text-rose-400 font-medium"
                              >
                                Chết
                              </span>
                            ) : (
                              <span className="text-slate-500 dark:text-slate-400">
                                Chưa test
                              </span>
                            )}
                          </td>

                          <td className="py-2.5 pr-3 text-right font-mono tabular-nums whitespace-nowrap">
                            {typeof p.latencyMs === 'number' ? (
                              <span
                                className={
                                  p.latencyMs < 600
                                    ? 'text-emerald-600 dark:text-emerald-400 font-semibold'
                                    : p.latencyMs < 1500
                                    ? 'text-amber-600 dark:text-amber-300 font-semibold'
                                    : 'text-slate-600 dark:text-slate-300'
                                }
                              >
                                {p.latencyMs} ms
                              </span>
                            ) : (
                              <span className="text-slate-400">—</span>
                            )}
                          </td>

                          <td className="py-2.5 pr-3 whitespace-nowrap">
                            {p.countryCode === 'VN' ? (
                              <span className="text-amber-600 dark:text-amber-300">
                                Hạn chế VN
                              </span>
                            ) : p.museCompatible === true ? (
                              <span className="text-emerald-600 dark:text-emerald-400 font-semibold tabular-nums">
                                Thông cổng{typeof p.museLatencyMs === 'number' ? ` · ${p.museLatencyMs} ms` : ''}
                              </span>
                            ) : p.museCompatible === false ? (
                              <span
                                title={p.museError || 'Không truy cập được muse.ai'}
                                className="text-rose-600 dark:text-rose-400"
                              >
                                Bị chặn
                              </span>
                            ) : (
                              <span className="text-slate-400">Chưa test</span>
                            )}
                          </td>

                          <td className="py-2.5 pr-3 text-slate-600 dark:text-slate-300 whitespace-nowrap">
                            {formatAnonymityLabel(p.anonymity)}
                          </td>

                          <td className="py-2.5 pr-3 text-slate-500 dark:text-slate-400 max-w-[180px] truncate">
                            {p.isp ? `${p.sourceName} · ${p.isp}` : p.sourceName}
                          </td>

                          <td className="py-2.5 text-right whitespace-nowrap">
                            <div className="inline-flex items-center gap-1.5">
                              {canBindToMuse && (
                                <button
                                  type="button"
                                  disabled={savingMuseProxy}
                                  onClick={() =>
                                    void handleUpdateMuseProxy({
                                      mode: 'selected',
                                      selectedProxyId: p.id,
                                    })
                                  }
                                  title="Chỉ gắn proxy này vào đúng tài khoản Muse khi nhận lệnh tạo Video"
                                  className={`px-2 py-1 rounded-lg text-[11px] font-semibold cursor-pointer whitespace-nowrap shrink-0 transition ${
                                    isSelectedForMuse
                                      ? 'bg-emerald-600 text-white'
                                      : 'bg-cyan-600/15 hover:bg-cyan-600/25 text-cyan-700 dark:text-cyan-300'
                                  }`}
                                >
                                  {isSelectedForMuse ? 'Đang dùng' : 'Dùng cho Muse'}
                                </button>
                              )}
                              <button
                                type="button"
                                disabled={isRowTesting}
                                onClick={() => handleTestOne(p.id)}
                                title="Kiểm tra kết nối & thông cổng muse.ai"
                                className="px-2 py-1 rounded-lg bg-slate-100 dark:bg-white/5 hover:bg-slate-200/80 dark:hover:bg-white/10 text-slate-700 dark:text-slate-200 text-[11px] font-medium cursor-pointer disabled:opacity-50"
                              >
                                {isRowTesting ? 'Đang test...' : 'Test'}
                              </button>
                              <button
                                type="button"
                                onClick={() => handleCopyOne(p.id, p.id)}
                                title={`Copy ${p.id}`}
                                className="px-2 py-1 rounded-lg bg-slate-100 dark:bg-white/5 hover:bg-slate-200/80 dark:hover:bg-white/10 text-slate-700 dark:text-slate-200 text-[11px] font-medium cursor-pointer"
                              >
                                {copiedId === p.id ? 'Đã copy' : 'Copy'}
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {/* Pagination */}
            {totalPages > 1 && (
              <div className="flex items-center justify-between pt-2 border-t border-slate-200/80 dark:border-slate-400/15 text-xs">
                <span className="text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                  Trang {page} / {totalPages}
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={page <= 1}
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                    className="px-3 py-1 rounded-lg bg-slate-100 dark:bg-white/5 disabled:opacity-45 text-slate-700 dark:text-slate-200 font-medium cursor-pointer"
                  >
                    Trước
                  </button>
                  <button
                    type="button"
                    disabled={page >= totalPages}
                    onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                    className="px-3 py-1 rounded-lg bg-slate-100 dark:bg-white/5 disabled:opacity-45 text-slate-700 dark:text-slate-200 font-medium cursor-pointer"
                  >
                    Sau
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
