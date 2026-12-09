import fs from 'fs';
import path from 'path';
import net from 'net';
import tls from 'tls';

export type ProxyProtocol = 'http' | 'https' | 'socks4' | 'socks5';
export type ProxyAnonymity = 'elite' | 'anonymous' | 'transparent' | 'unknown';
export type ProxyCheckStatus = 'untested' | 'alive' | 'dead';

export interface ProxySourceDef {
  id: string;
  name: string;
  description: string;
  protocols: ProxyProtocol[];
  hasCountryMeta: boolean;
  urlHint: string;
}

export interface ProxyRecord {
  id: string; // protocol://ip:port
  ip: string;
  port: number;
  protocol: ProxyProtocol;
  countryCode: string; // ISO 3166-1 alpha-2 uppercase or 'XX'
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

export interface ProxyScanJobState {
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

export interface ProxyScanStartOptions {
  sourceIds?: string[];
  protocols?: ProxyProtocol[];
  countryCodes?: string[];
  excludeCountryCodes?: string[];
  concurrency?: number;
  timeoutMs?: number;
  maxCheckLimit?: number;
  customLines?: string;
  onlyTestExisting?: boolean;
  recheckAliveOnly?: boolean;
  verifyMuseAi?: boolean;
}

export const PROXY_SOURCES: ProxySourceDef[] = [
  {
    id: 'proxyscrape_v4',
    name: 'ProxyScrape v4 (JSON)',
    description: 'Nguồn tổng hợp lớn có sẵn quốc gia, giao thức, độ ẩn danh và ping kiểm tra định kỳ.',
    protocols: ['http', 'socks4', 'socks5'],
    hasCountryMeta: true,
    urlHint: 'api.proxyscrape.com',
  },
  {
    id: 'geonode',
    name: 'Geonode Public Proxy API',
    description: 'Danh sách proxy công khai có phân loại quốc gia, uptime, ISP và giao thức.',
    protocols: ['http', 'https', 'socks4', 'socks5'],
    hasCountryMeta: true,
    urlHint: 'proxylist.geonode.com',
  },
  {
    id: 'proxifly',
    name: 'Proxifly Fresh List',
    description: 'Cập nhật mỗi 5 phút qua jsDelivr CDN, có sẵn quốc gia và kiểm tra HTTP/SOCKS.',
    protocols: ['http', 'https', 'socks4', 'socks5'],
    hasCountryMeta: true,
    urlHint: 'cdn.jsdelivr.net/gh/proxifly/free-proxy-list',
  },
  {
    id: 'vakhov',
    name: 'Vakhov Fresh Proxy List',
    description: 'Kho proxy làm mới liên tục 5-20 phút/lần kèm mã quốc gia & độ trễ.',
    protocols: ['http', 'https', 'socks4', 'socks5'],
    hasCountryMeta: true,
    urlHint: 'raw.githubusercontent.com/vakhov/fresh-proxy-list',
  },
  {
    id: 'monosans',
    name: 'Monosans Geo Proxy List',
    description: 'Kiểm tra mỗi giờ, có phân tách quốc gia & ẩn danh cho HTTP/SOCKS4/SOCKS5.',
    protocols: ['http', 'socks4', 'socks5'],
    hasCountryMeta: true,
    urlHint: 'raw.githubusercontent.com/monosans/proxy-list',
  },
  {
    id: 'thespeedx',
    name: 'TheSpeedX PROXY-List',
    description: 'Kho proxy GitHub lâu đời (HTTP/SOCKS4/SOCKS5), tự động tra GeoIP theo lô khi quét.',
    protocols: ['http', 'socks4', 'socks5'],
    hasCountryMeta: false,
    urlHint: 'raw.githubusercontent.com/TheSpeedX/PROXY-List',
  },
];

const DATA_DIR = path.resolve(process.cwd(), 'data');
const PROXIES_STORE_FILE = path.join(DATA_DIR, 'proxies.json');

interface PersistedProxyStore {
  version: number;
  updatedAt: number;
  proxies: ProxyRecord[];
  lastSourceStats?: ProxyScanJobState['sourceStats'];
}

const REGION_DISPLAY_VI = (() => {
  try {
    return new Intl.DisplayNames(['vi'], { type: 'region' });
  } catch {
    return null;
  }
})();

const COUNTRY_NAME_FALLBACK: Record<string, string> = {
  VN: 'Việt Nam',
  US: 'Hoa Kỳ',
  CN: 'Trung Quốc',
  SG: 'Singapore',
  JP: 'Nhật Bản',
  KR: 'Hàn Quốc',
  HK: 'Hồng Kông',
  TW: 'Đài Loan',
  TH: 'Thái Lan',
  ID: 'Indonesia',
  MY: 'Malaysia',
  PH: 'Philippines',
  IN: 'Ấn Độ',
  GB: 'Vương quốc Anh',
  DE: 'Đức',
  FR: 'Pháp',
  NL: 'Hà Lan',
  RU: 'Nga',
  UA: 'Ukraina',
  PL: 'Ba Lan',
  CA: 'Canada',
  AU: 'Úc',
  BR: 'Brazil',
  TR: 'Thổ Nhĩ Kỳ',
  IT: 'Ý',
  ES: 'Tây Ban Nha',
  XX: 'Chưa xác định',
};

export function resolveCountryNameVi(code?: string, fallbackName?: string): string {
  const norm = normalizeCountryCode(code);
  if (norm === 'XX') {
    return fallbackName?.trim() || 'Chưa xác định';
  }
  if (COUNTRY_NAME_FALLBACK[norm]) {
    return COUNTRY_NAME_FALLBACK[norm];
  }
  if (REGION_DISPLAY_VI) {
    try {
      const display = REGION_DISPLAY_VI.of(norm);
      if (display && display !== norm) return display;
    } catch {
      // ignore invalid ISO code
    }
  }
  return fallbackName?.trim() || norm;
}

export function normalizeCountryCode(code?: string): string {
  const c = String(code || '').trim().toUpperCase();
  if (/^[A-Z]{2}$/.test(c) && c !== 'ZZ') {
    return c;
  }
  return 'XX';
}

function isValidIpv4(ip: string): boolean {
  const parts = ip.trim().split('.');
  if (parts.length !== 4) return false;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return false;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return false;
  }
  // Exclude private / loopback / reserved ranges
  const a = Number(parts[0]);
  const b = Number(parts[1]);
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  return true;
}

function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function normalizeProtocol(raw?: string, fallback: ProxyProtocol = 'http'): ProxyProtocol {
  const val = String(raw || '').trim().toLowerCase();
  if (val === 'https' || val === 'ssl') return 'https';
  if (val === 'socks5' || val === 'socks5h') return 'socks5';
  if (val === 'socks4' || val === 'socks4a') return 'socks4';
  if (val === 'http') return 'http';
  return fallback;
}

function normalizeAnonymity(raw?: string): ProxyAnonymity {
  const val = String(raw || '').trim().toLowerCase();
  if (!val) return 'unknown';
  if (val.includes('elite') || val.includes('high')) return 'elite';
  if (val.includes('anon')) return 'anonymous';
  if (val.includes('trans')) return 'transparent';
  return 'unknown';
}

function makeProxyId(protocol: ProxyProtocol, ip: string, port: number): string {
  return `${protocol}://${ip}:${port}`;
}

let proxyStoreMap = new Map<string, ProxyRecord>();
let lastSourceStats: ProxyScanJobState['sourceStats'] = [];

function loadProxyStore(): void {
  try {
    if (!fs.existsSync(PROXIES_STORE_FILE)) return;
    const raw = fs.readFileSync(PROXIES_STORE_FILE, 'utf8');
    const parsed = JSON.parse(raw) as PersistedProxyStore;
    if (Array.isArray(parsed?.proxies)) {
      const next = new Map<string, ProxyRecord>();
      for (const item of parsed.proxies) {
        if (!item || !isValidIpv4(item.ip) || !isValidPort(Number(item.port))) continue;
        const protocol = normalizeProtocol(item.protocol);
        const id = makeProxyId(protocol, item.ip.trim(), Number(item.port));
        const countryCode = normalizeCountryCode(item.countryCode);
        next.set(id, {
          ...item,
          id,
          ip: item.ip.trim(),
          port: Number(item.port),
          protocol,
          countryCode,
          countryName: resolveCountryNameVi(countryCode, item.countryName),
          anonymity: normalizeAnonymity(item.anonymity),
          status: item.status === 'alive' || item.status === 'dead' ? item.status : 'untested',
        });
      }
      proxyStoreMap = next;
    }
    if (Array.isArray(parsed?.lastSourceStats)) {
      lastSourceStats = parsed.lastSourceStats;
    }
  } catch (err) {
    console.warn('[ProxyScanner] Could not load persisted store:', err);
  }
}

function saveProxyStore(): void {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    const payload: PersistedProxyStore = {
      version: 1,
      updatedAt: Date.now(),
      proxies: Array.from(proxyStoreMap.values()),
      lastSourceStats,
    };
    fs.writeFileSync(PROXIES_STORE_FILE, JSON.stringify(payload, null, 2), 'utf8');
  } catch (err) {
    console.warn('[ProxyScanner] Failed to persist proxy store:', err);
  }
}

loadProxyStore();

let activeScanAbortController: AbortController | null = null;
let scanJobState: ProxyScanJobState = {
  running: false,
  phase: 'idle',
  message: 'Sẵn sàng quét proxy từ các nguồn công khai uy tín.',
  fetchedRawCount: 0,
  uniqueCandidateCount: proxyStoreMap.size,
  targetCheckCount: 0,
  checkedCount: 0,
  aliveCount: Array.from(proxyStoreMap.values()).filter((p) => p.status === 'alive').length,
  deadCount: Array.from(proxyStoreMap.values()).filter((p) => p.status === 'dead').length,
  sourceStats: lastSourceStats,
};

async function fetchWithTimeout(
  url: string,
  timeoutMs = 15_000,
  init?: RequestInit,
  outerSignal?: AbortSignal
): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const onOuterAbort = () => ctrl.abort();
  outerSignal?.addEventListener('abort', onOuterAbort, { once: true });
  try {
    return await fetch(url, {
      ...init,
      signal: ctrl.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
        Accept: 'application/json, text/plain, */*',
        ...(init?.headers || {}),
      },
    });
  } finally {
    clearTimeout(timer);
    outerSignal?.removeEventListener('abort', onOuterAbort);
  }
}

interface RawCandidate {
  ip: string;
  port: number;
  protocol: ProxyProtocol;
  countryCode: string;
  countryName?: string;
  city?: string;
  isp?: string;
  anonymity: ProxyAnonymity;
  sourceId: string;
  sourceName: string;
  uptimePct?: number;
}

export function parseCustomProxyLines(rawText: string, defaultProtocol: ProxyProtocol = 'http'): RawCandidate[] {
  const results: RawCandidate[] = [];
  const lines = String(rawText || '')
    .split(/[\r\n,;]+/)
    .map((l) => l.trim())
    .filter(Boolean);

  for (const line of lines) {
    if (line.startsWith('#')) continue;
    let protocol = defaultProtocol;
    let rest = line;
    const protoMatch = line.match(/^(https?|socks4a?|socks5h?):\/\/(.+)$/i);
    if (protoMatch) {
      protocol = normalizeProtocol(protoMatch[1], defaultProtocol);
      rest = protoMatch[2];
    }
    // Strip optional user:pass@ if present
    const atIdx = rest.lastIndexOf('@');
    if (atIdx !== -1) {
      rest = rest.slice(atIdx + 1);
    }
    const hostPortMatch = rest.match(/^(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})/);
    if (!hostPortMatch) continue;
    const ip = hostPortMatch[1];
    const port = Number(hostPortMatch[2]);
    if (!isValidIpv4(ip) || !isValidPort(port)) continue;
    results.push({
      ip,
      port,
      protocol,
      countryCode: 'XX',
      anonymity: 'unknown',
      sourceId: 'manual_import',
      sourceName: 'Nhập thủ công',
    });
  }
  return results;
}

async function fetchFromProxyScrapeV4(signal?: AbortSignal): Promise<RawCandidate[]> {
  const url =
    'https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&proxy_format=protocolipport&format=json&timeout=8000';
  const res = await fetchWithTimeout(url, 18_000, undefined, signal);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = (await res.json()) as { proxies?: any[] };
  const list = Array.isArray(data?.proxies) ? data.proxies : [];
  const out: RawCandidate[] = [];
  for (const item of list) {
    const ip = String(item?.ip || '').trim();
    const port = Number(item?.port);
    if (!isValidIpv4(ip) || !isValidPort(port)) continue;
    const protocol = normalizeProtocol(item?.protocol);
    const countryCode = normalizeCountryCode(item?.ip_data?.countryCode || item?.country);
    const countryName = String(item?.ip_data?.country || '').trim();
    const city = String(item?.ip_data?.city || '').trim() || undefined;
    const isp = String(item?.ip_data?.isp || item?.ip_data?.org || '').trim() || undefined;
    const anonymity = normalizeAnonymity(item?.anonymity);
    const uptimePct = typeof item?.uptime === 'number' ? Math.round(item.uptime) : undefined;
    out.push({
      ip,
      port,
      protocol,
      countryCode,
      countryName,
      city,
      isp,
      anonymity,
      sourceId: 'proxyscrape_v4',
      sourceName: 'ProxyScrape v4',
      uptimePct,
    });
  }
  return out;
}

async function fetchFromGeonode(signal?: AbortSignal): Promise<RawCandidate[]> {
  const url =
    'https://proxylist.geonode.com/api/proxy-list?limit=350&page=1&sort_by=lastChecked&sort_type=desc';
  const res = await fetchWithTimeout(url, 18_000, undefined, signal);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = (await res.json()) as { data?: any[] };
  const list = Array.isArray(data?.data) ? data.data : [];
  const out: RawCandidate[] = [];
  for (const item of list) {
    const ip = String(item?.ip || '').trim();
    const port = Number(item?.port);
    if (!isValidIpv4(ip) || !isValidPort(port)) continue;
    const protos = Array.isArray(item?.protocols) && item.protocols.length > 0 ? item.protocols : ['http'];
    const countryCode = normalizeCountryCode(item?.country);
    const city = String(item?.city || '').trim() || undefined;
    const isp = String(item?.isp || item?.org || '').trim() || undefined;
    const anonymity = normalizeAnonymity(item?.anonymityLevel);
    const uptimePct = typeof item?.upTime === 'number' ? Math.round(item.upTime) : undefined;
    for (const rawProto of protos) {
      out.push({
        ip,
        port,
        protocol: normalizeProtocol(rawProto),
        countryCode,
        city,
        isp,
        anonymity,
        sourceId: 'geonode',
        sourceName: 'Geonode API',
        uptimePct,
      });
    }
  }
  return out;
}

async function fetchFromProxifly(signal?: AbortSignal): Promise<RawCandidate[]> {
  const url = 'https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/all/data.json';
  const res = await fetchWithTimeout(url, 18_000, undefined, signal);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = (await res.json()) as any[];
  const list = Array.isArray(data) ? data : [];
  const out: RawCandidate[] = [];
  for (const item of list) {
    const ip = String(item?.ip || '').trim();
    const port = Number(item?.port);
    if (!isValidIpv4(ip) || !isValidPort(port)) continue;
    const protocol = normalizeProtocol(item?.protocol);
    const countryCode = normalizeCountryCode(item?.geolocation?.country || item?.country);
    const city = String(item?.geolocation?.city || '').trim() || undefined;
    const anonymity = normalizeAnonymity(item?.anonymity);
    out.push({
      ip,
      port,
      protocol,
      countryCode,
      city,
      anonymity,
      sourceId: 'proxifly',
      sourceName: 'Proxifly CDN',
    });
  }
  return out;
}

async function fetchFromVakhov(signal?: AbortSignal): Promise<RawCandidate[]> {
  const url = 'https://raw.githubusercontent.com/vakhov/fresh-proxy-list/master/proxylist.json';
  const res = await fetchWithTimeout(url, 18_000, undefined, signal);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = (await res.json()) as any[];
  const list = Array.isArray(data) ? data : [];
  const out: RawCandidate[] = [];
  for (const item of list) {
    const ip = String(item?.ip || '').trim();
    const port = Number(item?.port);
    if (!isValidIpv4(ip) || !isValidPort(port)) continue;
    const countryCode = normalizeCountryCode(item?.country_code || item?.country);
    const anonymity = normalizeAnonymity(item?.anon);
    const protos: ProxyProtocol[] = [];
    if (String(item?.socks5) === '1' || item?.socks5 === true) protos.push('socks5');
    if (String(item?.socks4) === '1' || item?.socks4 === true) protos.push('socks4');
    if (String(item?.ssl) === '1' || item?.ssl === true) protos.push('https');
    if (String(item?.http) === '1' || item?.http === true || protos.length === 0) protos.push('http');
    for (const protocol of protos) {
      out.push({
        ip,
        port,
        protocol,
        countryCode,
        anonymity,
        sourceId: 'vakhov',
        sourceName: 'Vakhov Fresh',
      });
    }
  }
  return out;
}

async function fetchFromMonosans(signal?: AbortSignal): Promise<RawCandidate[]> {
  // Try JSON feed first; fallback to geo text feeds
  const out: RawCandidate[] = [];
  try {
    const res = await fetchWithTimeout(
      'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies.json',
      18_000,
      undefined,
      signal
    );
    if (res.ok) {
      const list = (await res.json()) as any[];
      if (Array.isArray(list)) {
        for (const item of list) {
          const ip = String(item?.host || item?.ip || '').trim();
          const port = Number(item?.port);
          if (!isValidIpv4(ip) || !isValidPort(port)) continue;
          const protocol = normalizeProtocol(item?.protocol);
          const countryCode = normalizeCountryCode(item?.geolocation?.country?.iso_code || item?.country);
          const countryName = String(item?.geolocation?.country?.names?.en || '').trim() || undefined;
          const city = String(item?.geolocation?.city?.names?.en || '').trim() || undefined;
          const anonymity = normalizeAnonymity(item?.anonymity);
          out.push({
            ip,
            port,
            protocol,
            countryCode,
            countryName,
            city,
            anonymity,
            sourceId: 'monosans',
            sourceName: 'Monosans Geo',
          });
        }
        if (out.length > 0) return out;
      }
    }
  } catch {
    // Fallback to text files below
  }

  const feeds: Array<{ url: string; protocol: ProxyProtocol }> = [
    {
      url: 'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies_geolocation/http.txt',
      protocol: 'http',
    },
    {
      url: 'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies_geolocation/socks5.txt',
      protocol: 'socks5',
    },
    {
      url: 'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies_geolocation/socks4.txt',
      protocol: 'socks4',
    },
  ];
  await Promise.all(
    feeds.map(async (feed) => {
      try {
        const res = await fetchWithTimeout(feed.url, 15_000, undefined, signal);
        if (!res.ok) return;
        const text = await res.text();
        for (const line of text.split(/\r?\n/)) {
          // Format may be ip:port|CC|Region|City or ip:port
          const trimmed = line.trim();
          if (!trimmed) continue;
          const [hostPort, ccRaw, , cityRaw] = trimmed.split('|');
          const [ip, portStr] = (hostPort || '').split(':');
          const port = Number(portStr);
          if (!ip || !isValidIpv4(ip) || !isValidPort(port)) continue;
          out.push({
            ip: ip.trim(),
            port,
            protocol: feed.protocol,
            countryCode: normalizeCountryCode(ccRaw),
            city: cityRaw?.trim() || undefined,
            anonymity: 'unknown',
            sourceId: 'monosans',
            sourceName: 'Monosans Geo',
          });
        }
      } catch {
        // ignore single feed error
      }
    })
  );
  if (out.length === 0) throw new Error('Không tải được danh sách từ Monosans');
  return out;
}

async function fetchFromTheSpeedX(signal?: AbortSignal): Promise<RawCandidate[]> {
  const feeds: Array<{ url: string; protocol: ProxyProtocol }> = [
    { url: 'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt', protocol: 'http' },
    { url: 'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/socks5.txt', protocol: 'socks5' },
    { url: 'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/socks4.txt', protocol: 'socks4' },
  ];
  const out: RawCandidate[] = [];
  let anyOk = false;
  await Promise.all(
    feeds.map(async (feed) => {
      try {
        const res = await fetchWithTimeout(feed.url, 15_000, undefined, signal);
        if (!res.ok) return;
        anyOk = true;
        const text = await res.text();
        // Limit per-protocol raw lines from TheSpeedX to keep memory/time snappy
        const lines = text.split(/\r?\n/).slice(0, 650);
        for (const line of lines) {
          const parsed = parseCustomProxyLines(line, feed.protocol);
          for (const item of parsed) {
            out.push({
              ...item,
              sourceId: 'thespeedx',
              sourceName: 'TheSpeedX GitHub',
            });
          }
        }
      } catch {
        // ignore
      }
    })
  );
  if (!anyOk && out.length === 0) throw new Error('Không tải được danh sách từ TheSpeedX');
  return out;
}

async function enrichCountriesWithBatchGeoIp(records: ProxyRecord[], signal?: AbortSignal): Promise<void> {
  const needLookupIps = Array.from(
    new Set(records.filter((r) => r.countryCode === 'XX').map((r) => r.ip))
  );
  if (needLookupIps.length === 0) return;

  // ip-api.com/batch accepts up to 100 IPs per POST call (15 req/min free limit -> cap to 10 batches = 1000 IPs per scan)
  const MAX_BATCHES = 10;
  const batches: string[][] = [];
  for (let i = 0; i < needLookupIps.length && batches.length < MAX_BATCHES; i += 100) {
    batches.push(needLookupIps.slice(i, i + 100));
  }

  const geoMap = new Map<string, { countryCode: string; countryName?: string; city?: string; isp?: string }>();
  for (const batch of batches) {
    if (signal?.aborted) break;
    try {
      const res = await fetchWithTimeout(
        'http://ip-api.com/batch?fields=status,countryCode,country,city,isp,query',
        10_000,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(batch),
        },
        signal
      );
      if (!res.ok) {
        if (res.status === 429) break;
        continue;
      }
      const rows = (await res.json()) as any[];
      if (!Array.isArray(rows)) continue;
      for (const row of rows) {
        if (row?.status === 'success' && row?.query) {
          const cc = normalizeCountryCode(row.countryCode);
          geoMap.set(String(row.query), {
            countryCode: cc,
            countryName: String(row.country || '').trim() || undefined,
            city: String(row.city || '').trim() || undefined,
            isp: String(row.isp || '').trim() || undefined,
          });
        }
      }
    } catch {
      // Non-fatal GeoIP enrichment error
    }
  }

  if (geoMap.size === 0) return;
  for (const rec of records) {
    const found = geoMap.get(rec.ip);
    if (!found) continue;
    if (rec.countryCode === 'XX' && found.countryCode !== 'XX') {
      rec.countryCode = found.countryCode;
      rec.countryName = resolveCountryNameVi(found.countryCode, found.countryName);
    }
    if (!rec.city && found.city) rec.city = found.city;
    if (!rec.isp && found.isp) rec.isp = found.isp;
  }
}

function testHttpOrHttpsProxy(
  ip: string,
  port: number,
  protocol: 'http' | 'https',
  timeoutMs: number,
  signal?: AbortSignal
): Promise<{ ok: boolean; latencyMs?: number; error?: string }> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ ok: false, error: 'Đã dừng' });
      return;
    }
    const start = Date.now();
    let settled = false;
    const socket = net.connect({ host: ip, port });

    const finish = (ok: boolean, error?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      try {
        socket.destroy();
      } catch {
        // ignore
      }
      resolve(ok ? { ok: true, latencyMs: Math.max(1, Date.now() - start) } : { ok: false, error });
    };

    const onAbort = () => finish(false, 'Đã dừng');
    signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      finish(false, 'Quá thời gian phản hồi');
    }, timeoutMs);

    socket.setTimeout(timeoutMs);
    socket.on('timeout', () => finish(false, 'Socket timeout'));
    socket.on('error', (err: any) => finish(false, err?.code || err?.message || 'Lỗi kết nối'));

    let buffer = '';
    socket.on('connect', () => {
      if (protocol === 'https') {
        socket.write(
          'CONNECT cp.cloudflare.com:443 HTTP/1.1\r\nHost: cp.cloudflare.com:443\r\nProxy-Connection: keep-alive\r\n\r\n'
        );
      } else {
        socket.write(
          'GET http://cp.cloudflare.com/generate_204 HTTP/1.1\r\nHost: cp.cloudflare.com\r\nUser-Agent: Mozilla/5.0\r\nConnection: close\r\n\r\n'
        );
      }
    });

    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1');
      const firstLineEnd = buffer.indexOf('\r\n');
      if (firstLineEnd !== -1 || buffer.length > 256) {
        const statusLine = firstLineEnd !== -1 ? buffer.slice(0, firstLineEnd) : buffer;
        const match = statusLine.match(/^HTTP\/\d\.\d\s+(\d{3})/i);
        if (!match) {
          finish(false, 'Phản hồi không phải HTTP proxy');
          return;
        }
        const code = Number(match[1]);
        if (protocol === 'https') {
          if (code === 200) {
            finish(true);
          } else {
            finish(false, `CONNECT HTTP ${code}`);
          }
        } else {
          if (code === 204 || code === 200) {
            finish(true);
          } else {
            finish(false, `HTTP ${code}`);
          }
        }
      }
    });

    socket.on('end', () => {
      if (!settled) finish(false, 'Đóng kết nối sớm');
    });
  });
}

function testSocks5Proxy(
  ip: string,
  port: number,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<{ ok: boolean; latencyMs?: number; error?: string }> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ ok: false, error: 'Đã dừng' });
      return;
    }
    const start = Date.now();
    let settled = false;
    let stage: 'greeting' | 'connect' | 'http' = 'greeting';
    let rxBuf = Buffer.alloc(0);
    const socket = net.connect({ host: ip, port });

    const finish = (ok: boolean, error?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      try {
        socket.destroy();
      } catch {
        // ignore
      }
      resolve(ok ? { ok: true, latencyMs: Math.max(1, Date.now() - start) } : { ok: false, error });
    };

    const onAbort = () => finish(false, 'Đã dừng');
    signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => finish(false, 'Quá thời gian phản hồi'), timeoutMs);
    socket.setTimeout(timeoutMs);
    socket.on('timeout', () => finish(false, 'Socket timeout'));
    socket.on('error', (err: any) => finish(false, err?.code || err?.message || 'Lỗi kết nối'));

    socket.on('connect', () => {
      // SOCKS5 greeting: version 5, 1 auth method, 0x00 (No Auth)
      socket.write(Buffer.from([0x05, 0x01, 0x00]));
    });

    socket.on('data', (chunk) => {
      rxBuf = Buffer.concat([rxBuf, chunk]);
      if (stage === 'greeting') {
        if (rxBuf.length < 2) return;
        if (rxBuf[0] !== 0x05 || rxBuf[1] !== 0x00) {
          finish(false, 'SOCKS5 yêu cầu xác thực hoặc sai giao thức');
          return;
        }
        rxBuf = Buffer.alloc(0);
        stage = 'connect';
        const domain = Buffer.from('cp.cloudflare.com', 'ascii');
        const req = Buffer.concat([
          Buffer.from([0x05, 0x01, 0x00, 0x03, domain.length]),
          domain,
          Buffer.from([0x00, 80]),
        ]);
        socket.write(req);
      } else if (stage === 'connect') {
        if (rxBuf.length < 4) return;
        if (rxBuf[0] !== 0x05 || rxBuf[1] !== 0x00) {
          finish(false, `SOCKS5 từ chối (${rxBuf[1]})`);
          return;
        }
        rxBuf = Buffer.alloc(0);
        stage = 'http';
        socket.write(
          'GET /generate_204 HTTP/1.1\r\nHost: cp.cloudflare.com\r\nUser-Agent: Mozilla/5.0\r\nConnection: close\r\n\r\n'
        );
      } else if (stage === 'http') {
        const text = rxBuf.toString('latin1');
        const lineEnd = text.indexOf('\r\n');
        if (lineEnd !== -1 || text.length > 200) {
          const match = text.match(/^HTTP\/\d\.\d\s+(\d{3})/i);
          if (match && (Number(match[1]) === 204 || Number(match[1]) === 200)) {
            finish(true);
          } else {
            finish(false, match ? `HTTP ${match[1]}` : 'Phản hồi HTTP không hợp lệ');
          }
        }
      }
    });

    socket.on('end', () => {
      if (!settled) finish(false, 'Đóng kết nối sớm');
    });
  });
}

function testSocks4Proxy(
  ip: string,
  port: number,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<{ ok: boolean; latencyMs?: number; error?: string }> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ ok: false, error: 'Đã dừng' });
      return;
    }
    const start = Date.now();
    let settled = false;
    let stage: 'connect' | 'http' = 'connect';
    let rxBuf = Buffer.alloc(0);
    const socket = net.connect({ host: ip, port });

    const finish = (ok: boolean, error?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      try {
        socket.destroy();
      } catch {
        // ignore
      }
      resolve(ok ? { ok: true, latencyMs: Math.max(1, Date.now() - start) } : { ok: false, error });
    };

    const onAbort = () => finish(false, 'Đã dừng');
    signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => finish(false, 'Quá thời gian phản hồi'), timeoutMs);
    socket.setTimeout(timeoutMs);
    socket.on('timeout', () => finish(false, 'Socket timeout'));
    socket.on('error', (err: any) => finish(false, err?.code || err?.message || 'Lỗi kết nối'));

    socket.on('connect', () => {
      // SOCKS4a CONNECT to cp.cloudflare.com:80
      const domain = Buffer.from('cp.cloudflare.com\0', 'ascii');
      const req = Buffer.concat([
        Buffer.from([0x04, 0x01, 0x00, 80, 0x00, 0x00, 0x00, 0x01, 0x00]),
        domain,
      ]);
      socket.write(req);
    });

    socket.on('data', (chunk) => {
      rxBuf = Buffer.concat([rxBuf, chunk]);
      if (stage === 'connect') {
        if (rxBuf.length < 8) return;
        if (rxBuf[1] !== 0x5a) {
          finish(false, `SOCKS4 từ chối (${rxBuf[1]})`);
          return;
        }
        rxBuf = Buffer.alloc(0);
        stage = 'http';
        socket.write(
          'GET /generate_204 HTTP/1.1\r\nHost: cp.cloudflare.com\r\nUser-Agent: Mozilla/5.0\r\nConnection: close\r\n\r\n'
        );
      } else if (stage === 'http') {
        const text = rxBuf.toString('latin1');
        const lineEnd = text.indexOf('\r\n');
        if (lineEnd !== -1 || text.length > 200) {
          const match = text.match(/^HTTP\/\d\.\d\s+(\d{3})/i);
          if (match && (Number(match[1]) === 204 || Number(match[1]) === 200)) {
            finish(true);
          } else {
            finish(false, match ? `HTTP ${match[1]}` : 'Phản hồi HTTP không hợp lệ');
          }
        }
      }
    });

    socket.on('end', () => {
      if (!settled) finish(false, 'Đóng kết nối sớm');
    });
  });
}

function verifyProxyForMuseAi(
  ip: string,
  port: number,
  protocol: ProxyProtocol,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<{ ok: boolean; latencyMs?: number; error?: string }> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ ok: false, error: 'Đã dừng' });
      return;
    }
    const start = Date.now();
    let settled = false;
    const rawSocket = net.connect({ host: ip, port });
    let tlsSocket: tls.TLSSocket | null = null;

    const finish = (ok: boolean, error?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      try {
        tlsSocket?.destroy();
      } catch {
        // ignore
      }
      try {
        rawSocket.destroy();
      } catch {
        // ignore
      }
      resolve(ok ? { ok: true, latencyMs: Math.max(1, Date.now() - start) } : { ok: false, error });
    };

    const onAbort = () => finish(false, 'Đã dừng');
    signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => finish(false, 'Quá thời gian kết nối TLS tới muse.ai'), timeoutMs);
    rawSocket.setTimeout(timeoutMs);
    rawSocket.on('timeout', () => finish(false, 'Proxy tunnel timeout'));
    rawSocket.on('error', (err: any) => finish(false, err?.code || err?.message || 'Lỗi tunnel'));

    const startTlsProbe = () => {
      rawSocket.removeAllListeners('data');
      rawSocket.removeAllListeners('end');
      tlsSocket = tls.connect(
        {
          socket: rawSocket,
          servername: 'muse.ai',
          rejectUnauthorized: true,
        },
        () => {
          tlsSocket?.write(
            'GET /api/session HTTP/1.1\r\nHost: muse.ai\r\nUser-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/135.0.0.0 Safari/537.36\r\nAccept: application/json\r\nConnection: close\r\n\r\n'
          );
        }
      );
      tlsSocket.setTimeout(timeoutMs);
      tlsSocket.on('timeout', () => finish(false, 'HTTPS muse.ai timeout'));
      tlsSocket.on('error', (err: any) =>
        finish(false, err?.code || err?.message || 'Lỗi bắt tay TLS muse.ai')
      );

      let httpsBuf = '';
      tlsSocket.on('data', (chunk) => {
        httpsBuf += chunk.toString('latin1');
        const lineEnd = httpsBuf.indexOf('\r\n');
        if (lineEnd !== -1 || httpsBuf.length > 512) {
          const statusLine = lineEnd !== -1 ? httpsBuf.slice(0, lineEnd) : httpsBuf;
          const m = statusLine.match(/^HTTP\/\d\.\d\s+(\d{3})/i);
          if (!m) {
            finish(false, 'Phản hồi HTTPS không phải từ muse.ai');
            return;
          }
          const code = Number(m[1]);
          // 401 (unauthenticated JSON) or 200 proves muse.ai accepted the tunnel & IP is NOT blocked 403
          if (code === 401 || code === 200) {
            finish(true);
          } else if (code === 403) {
            finish(false, 'IP proxy bị Muse.ai chặn 403');
          } else if (code === 429) {
            finish(false, 'IP proxy bị giới hạn tần suất (429)');
          } else {
            finish(false, `muse.ai HTTP ${code}`);
          }
        }
      });
      tlsSocket.on('end', () => {
        if (!settled) finish(false, 'muse.ai đóng kết nối sớm');
      });
    };

    if (protocol === 'http' || protocol === 'https') {
      let tunnelBuf = '';
      rawSocket.on('connect', () => {
        rawSocket.write(
          'CONNECT muse.ai:443 HTTP/1.1\r\nHost: muse.ai:443\r\nProxy-Connection: keep-alive\r\n\r\n'
        );
      });
      rawSocket.on('data', (chunk) => {
        tunnelBuf += chunk.toString('latin1');
        if (tunnelBuf.includes('\r\n\r\n') || tunnelBuf.length > 512) {
          const m = tunnelBuf.match(/^HTTP\/\d\.\d\s+(\d{3})/i);
          if (m && Number(m[1]) === 200) {
            startTlsProbe();
          } else {
            finish(false, m ? `Không mở được HTTPS tunnel (${m[1]})` : 'Proxy từ chối HTTPS CONNECT');
          }
        }
      });
      rawSocket.on('end', () => {
        if (!settled) finish(false, 'Proxy đóng tunnel HTTPS');
      });
    } else if (protocol === 'socks5') {
      let stage: 'greeting' | 'connect' = 'greeting';
      let rxBuf = Buffer.alloc(0);
      rawSocket.on('connect', () => {
        rawSocket.write(Buffer.from([0x05, 0x01, 0x00]));
      });
      rawSocket.on('data', (chunk) => {
        rxBuf = Buffer.concat([rxBuf, chunk]);
        if (stage === 'greeting') {
          if (rxBuf.length < 2) return;
          if (rxBuf[0] !== 0x05 || rxBuf[1] !== 0x00) {
            finish(false, 'SOCKS5 yêu cầu xác thực');
            return;
          }
          rxBuf = Buffer.alloc(0);
          stage = 'connect';
          const domain = Buffer.from('muse.ai', 'ascii');
          rawSocket.write(
            Buffer.concat([
              Buffer.from([0x05, 0x01, 0x00, 0x03, domain.length]),
              domain,
              Buffer.from([0x01, 0xbb]), // port 443 = 0x01BB
            ])
          );
        } else {
          if (rxBuf.length < 4) return;
          if (rxBuf[0] !== 0x05 || rxBuf[1] !== 0x00) {
            finish(false, `SOCKS5 từ chối port 443 (${rxBuf[1]})`);
            return;
          }
          startTlsProbe();
        }
      });
      rawSocket.on('end', () => {
        if (!settled) finish(false, 'SOCKS5 đóng kết nối sớm');
      });
    } else {
      // SOCKS4a CONNECT muse.ai:443
      let rxBuf = Buffer.alloc(0);
      rawSocket.on('connect', () => {
        const domain = Buffer.from('muse.ai\0', 'ascii');
        rawSocket.write(
          Buffer.concat([
            Buffer.from([0x04, 0x01, 0x01, 0xbb, 0x00, 0x00, 0x00, 0x01, 0x00]),
            domain,
          ])
        );
      });
      rawSocket.on('data', (chunk) => {
        rxBuf = Buffer.concat([rxBuf, chunk]);
        if (rxBuf.length < 8) return;
        if (rxBuf[1] !== 0x5a) {
          finish(false, `SOCKS4 từ chối port 443 (${rxBuf[1]})`);
          return;
        }
        startTlsProbe();
      });
      rawSocket.on('end', () => {
        if (!settled) finish(false, 'SOCKS4 đóng kết nối sớm');
      });
    }
  });
}

export async function verifySingleProxyRecord(
  rec: ProxyRecord,
  timeoutMs = 4500,
  signal?: AbortSignal,
  verifyMuseAi = false
): Promise<ProxyRecord> {
  let result: { ok: boolean; latencyMs?: number; error?: string };
  if (rec.protocol === 'socks5') {
    result = await testSocks5Proxy(rec.ip, rec.port, timeoutMs, signal);
  } else if (rec.protocol === 'socks4') {
    result = await testSocks4Proxy(rec.ip, rec.port, timeoutMs, signal);
  } else {
    result = await testHttpOrHttpsProxy(rec.ip, rec.port, rec.protocol, timeoutMs, signal);
  }

  rec.status = result.ok ? 'alive' : 'dead';
  rec.latencyMs = result.ok ? result.latencyMs : undefined;
  rec.lastError = result.ok ? undefined : result.error;
  rec.lastCheckedAt = Date.now();

  if (!result.ok) {
    rec.museCompatible = false;
    rec.museLatencyMs = undefined;
  } else if (verifyMuseAi) {
    if (rec.countryCode === 'VN') {
      rec.museCompatible = false;
      rec.museError = 'IP Việt Nam (Muse.ai hạn chế tạo video)';
      rec.museCheckedAt = Date.now();
    } else {
      const museRes = await verifyProxyForMuseAi(
        rec.ip,
        rec.port,
        rec.protocol,
        Math.min(10_000, Math.max(3500, timeoutMs + 1500)),
        signal
      );
      rec.museCompatible = museRes.ok;
      rec.museLatencyMs = museRes.ok ? museRes.latencyMs : undefined;
      rec.museError = museRes.ok ? undefined : museRes.error;
      rec.museCheckedAt = Date.now();
    }
  }
  return rec;
}

export async function testSingleProxyById(
  proxyId: string,
  timeoutMs = 5000,
  verifyMuseAi = true
): Promise<ProxyRecord | null> {
  const rec = proxyStoreMap.get(proxyId);
  if (!rec) return null;
  await verifySingleProxyRecord(
    rec,
    Math.min(12_000, Math.max(1500, timeoutMs)),
    undefined,
    verifyMuseAi
  );
  if (rec.status === 'alive' && rec.countryCode === 'XX') {
    await enrichCountriesWithBatchGeoIp([rec]);
    if (verifyMuseAi && String(rec.countryCode) === 'VN') {
      rec.museCompatible = false;
      rec.museError = 'IP Việt Nam (Muse.ai hạn chế tạo video)';
    }
  }
  saveProxyStore();
  return rec;
}

export function getProxyById(proxyId: string): ProxyRecord | undefined {
  return proxyStoreMap.get(proxyId);
}

export function markProxyMuseResult(proxyId: string, ok: boolean, error?: string): void {
  const rec = proxyStoreMap.get(proxyId);
  if (!rec) return;
  rec.museCompatible = ok;
  rec.museCheckedAt = Date.now();
  rec.museError = ok ? undefined : String(error || 'Không tương thích Muse.ai').slice(0, 160);
  if (!ok && /timeout|tunnel|connect|refused|reset|eof/i.test(rec.museError || '')) {
    rec.status = 'dead';
    rec.lastError = rec.museError;
    rec.lastCheckedAt = Date.now();
  }
  saveProxyStore();
}

export function pickBestProxyForMuseAi(options?: {
  selectedProxyId?: string;
  preferredCountries?: string[];
  excludeProxyIds?: Set<string>;
}): ProxyRecord | null {
  const exclude = options?.excludeProxyIds || new Set<string>();
  const preferred = new Set(
    (options?.preferredCountries || []).map((c) => normalizeCountryCode(c)).filter((c) => c !== 'XX')
  );

  if (options?.selectedProxyId) {
    const manual = proxyStoreMap.get(options.selectedProxyId);
    if (manual && !exclude.has(manual.id) && manual.status !== 'dead' && manual.museCompatible !== false) {
      return manual;
    }
  }

  const candidates = Array.from(proxyStoreMap.values()).filter((p) => {
    if (exclude.has(p.id)) return false;
    if (p.status !== 'alive') return false;
    if (p.countryCode === 'VN') return false;
    if (p.museCompatible === false) return false;
    if (preferred.size > 0 && p.countryCode !== 'XX' && !preferred.has(p.countryCode)) {
      return false;
    }
    return true;
  });

  const pool =
    candidates.length > 0
      ? candidates
      : Array.from(proxyStoreMap.values()).filter(
          (p) =>
            !exclude.has(p.id) &&
            p.status === 'alive' &&
            p.countryCode !== 'VN' &&
            p.museCompatible !== false
        );

  if (pool.length === 0) return null;

  pool.sort((a, b) => {
    // 1) Verified muse.ai compatible first
    const aMuse = a.museCompatible === true ? 0 : 1;
    const bMuse = b.museCompatible === true ? 0 : 1;
    if (aMuse !== bMuse) return aMuse - bMuse;

    // 2) HTTP / HTTPS slightly preferred for Python requests + Chromium compatibility, then SOCKS5
    const protoRank = (proto: ProxyProtocol) =>
      proto === 'http' || proto === 'https' ? 0 : proto === 'socks5' ? 1 : 2;
    const ap = protoRank(a.protocol);
    const bp = protoRank(b.protocol);
    if (ap !== bp) return ap - bp;

    // 3) Preferred country match
    if (preferred.size > 0) {
      const aPref = preferred.has(a.countryCode) ? 0 : 1;
      const bPref = preferred.has(b.countryCode) ? 0 : 1;
      if (aPref !== bPref) return aPref - bPref;
    }

    // 4) Lowest latency
    return (a.museLatencyMs ?? a.latencyMs ?? 99999) - (b.museLatencyMs ?? b.latencyMs ?? 99999);
  });

  return pool[0] || null;
}

export function getMuseProxyStats(): { availableNonVnCount: number; museReadyCount: number } {
  let availableNonVnCount = 0;
  let museReadyCount = 0;
  for (const p of proxyStoreMap.values()) {
    if (p.status === 'alive' && p.countryCode !== 'VN' && p.museCompatible !== false) {
      availableNonVnCount += 1;
    }
    if (p.status === 'alive' && p.countryCode !== 'VN' && p.museCompatible === true) {
      museReadyCount += 1;
    }
  }
  return { availableNonVnCount, museReadyCount };
}

export function getProxyDashboardSnapshot(options?: {
  countryCode?: string;
  status?: string;
  museOnly?: boolean;
  limit?: number;
  summaryOnly?: boolean;
}) {
  const all = Array.from(proxyStoreMap.values());
  const countryMap = new Map<
    string,
    { countryCode: string; countryName: string; total: number; alive: number; dead: number; untested: number; museReady: number }
  >();

  let aliveCount = 0;
  let deadCount = 0;
  let untestedCount = 0;
  let museReadyCount = 0;

  for (const p of all) {
    if (p.status === 'alive') aliveCount += 1;
    else if (p.status === 'dead') deadCount += 1;
    else untestedCount += 1;
    if (p.status === 'alive' && p.countryCode !== 'VN' && p.museCompatible === true) {
      museReadyCount += 1;
    }

    const cc = p.countryCode || 'XX';
    let entry = countryMap.get(cc);
    if (!entry) {
      entry = {
        countryCode: cc,
        countryName: resolveCountryNameVi(cc, p.countryName),
        total: 0,
        alive: 0,
        dead: 0,
        untested: 0,
        museReady: 0,
      };
      countryMap.set(cc, entry);
    }
    entry.total += 1;
    if (p.status === 'alive') entry.alive += 1;
    else if (p.status === 'dead') entry.dead += 1;
    else entry.untested += 1;
    if (p.status === 'alive' && cc !== 'VN' && p.museCompatible === true) {
      entry.museReady += 1;
    }
  }

  const countries = Array.from(countryMap.values()).sort((a, b) => {
    if (b.alive !== a.alive) return b.alive - a.alive;
    return b.total - a.total;
  });

  let proxies: ProxyRecord[] = [];
  if (!options?.summaryOnly) {
    const reqCountry = String(options?.countryCode || 'ALL').trim().toUpperCase();
    const reqStatus = String(options?.status || 'all').trim().toLowerCase();
    const museOnly = Boolean(options?.museOnly);
    const limit = Math.min(3000, Math.max(50, Number(options?.limit) || 1200));

    const filtered = all.filter((p) => {
      if (reqCountry !== 'ALL' && p.countryCode !== reqCountry) return false;
      if (reqStatus !== 'all' && p.status !== reqStatus) return false;
      if (museOnly && (p.museCompatible !== true || p.countryCode === 'VN')) return false;
      return true;
    });

    // Sort proxies: muse-compatible alive -> other alive (fastest first) -> untested -> dead
    filtered.sort((a, b) => {
      const rank = (s: ProxyCheckStatus) => (s === 'alive' ? 0 : s === 'untested' ? 1 : 2);
      const ra = rank(a.status);
      const rb = rank(b.status);
      if (ra !== rb) return ra - rb;
      if (ra === 0) {
        const aMuse = a.museCompatible === true ? 0 : 1;
        const bMuse = b.museCompatible === true ? 0 : 1;
        if (aMuse !== bMuse) return aMuse - bMuse;
        return (a.museLatencyMs ?? a.latencyMs ?? 99999) - (b.museLatencyMs ?? b.latencyMs ?? 99999);
      }
      return b.addedAt - a.addedAt;
    });

    proxies = filtered.slice(0, limit);
  }

  return {
    sources: PROXY_SOURCES,
    job: {
      ...scanJobState,
      aliveCount: scanJobState.running ? scanJobState.aliveCount : aliveCount,
      deadCount: scanJobState.running ? scanJobState.deadCount : deadCount,
      uniqueCandidateCount: all.length,
    },
    summary: {
      total: all.length,
      alive: aliveCount,
      dead: deadCount,
      untested: untestedCount,
      museReadyCount,
      countryCount: countries.filter((c) => c.countryCode !== 'XX').length,
    },
    countries,
    proxies,
  };
}

export function stopProxyScan(): boolean {
  if (!scanJobState.running || !activeScanAbortController) {
    return false;
  }
  activeScanAbortController.abort();
  scanJobState.message = 'Đang dừng phiên quét proxy...';
  return true;
}

export function clearDeadProxies(): { removed: number; remaining: number } {
  let removed = 0;
  for (const [id, rec] of proxyStoreMap.entries()) {
    if (rec.status === 'dead') {
      proxyStoreMap.delete(id);
      removed += 1;
    }
  }
  saveProxyStore();
  return { removed, remaining: proxyStoreMap.size };
}

export function clearAllProxies(): void {
  if (scanJobState.running && activeScanAbortController) {
    activeScanAbortController.abort();
  }
  proxyStoreMap.clear();
  saveProxyStore();
  scanJobState = {
    ...scanJobState,
    running: false,
    phase: 'idle',
    message: 'Đã xóa toàn bộ danh sách proxy.',
    fetchedRawCount: 0,
    uniqueCandidateCount: 0,
    targetCheckCount: 0,
    checkedCount: 0,
    aliveCount: 0,
    deadCount: 0,
  };
}

export function startProxyScan(options: ProxyScanStartOptions = {}): { started: boolean; error?: string } {
  if (scanJobState.running) {
    return { started: false, error: 'Đang có một phiên quét proxy đang chạy.' };
  }

  const ctrl = new AbortController();
  activeScanAbortController = ctrl;

  const selectedSourceIds =
    Array.isArray(options.sourceIds) && options.sourceIds.length > 0
      ? options.sourceIds
      : PROXY_SOURCES.map((s) => s.id);

  const selectedProtocols = new Set<ProxyProtocol>(
    Array.isArray(options.protocols) && options.protocols.length > 0
      ? options.protocols.map((p) => normalizeProtocol(p))
      : ['http', 'https', 'socks4', 'socks5']
  );

  const selectedCountries = new Set<string>(
    Array.isArray(options.countryCodes)
      ? options.countryCodes.map((c) => normalizeCountryCode(c)).filter((c) => c !== 'XX')
      : []
  );
  const excludedCountries = new Set<string>(
    Array.isArray(options.excludeCountryCodes)
      ? options.excludeCountryCodes.map((c) => normalizeCountryCode(c)).filter((c) => c !== 'XX')
      : []
  );

  const concurrency = Math.min(80, Math.max(5, Number(options.concurrency) || 40));
  const timeoutMs = Math.min(12_000, Math.max(1200, Number(options.timeoutMs) || 4000));
  const maxCheckLimit = Math.min(2500, Math.max(20, Number(options.maxCheckLimit) || 600));
  const onlyTestExisting = Boolean(options.onlyTestExisting);
  const recheckAliveOnly = Boolean(options.recheckAliveOnly);
  const verifyMuseAi = Boolean(options.verifyMuseAi);
  const customLines = String(options.customLines || '').trim();

  scanJobState = {
    running: true,
    phase: onlyTestExisting ? 'checking' : 'fetching',
    message: onlyTestExisting
      ? 'Đang chuẩn bị kiểm tra lại danh sách proxy hiện có...'
      : 'Đang tải danh sách proxy từ các nguồn uy tín...',
    startedAt: Date.now(),
    finishedAt: undefined,
    fetchedRawCount: 0,
    uniqueCandidateCount: proxyStoreMap.size,
    targetCheckCount: 0,
    checkedCount: 0,
    aliveCount: 0,
    deadCount: 0,
    museReadyCount: 0,
    sourceStats: [],
    error: undefined,
  };

  // Run asynchronously in background
  void (async () => {
    try {
      const now = Date.now();
      let targetsToCheck: ProxyRecord[] = [];

      if (!onlyTestExisting) {
        const fetchTasks: Array<{
          sourceId: string;
          sourceName: string;
          fn: () => Promise<RawCandidate[]>;
        }> = [];

        if (selectedSourceIds.includes('proxyscrape_v4')) {
          fetchTasks.push({
            sourceId: 'proxyscrape_v4',
            sourceName: 'ProxyScrape v4 (JSON)',
            fn: () => fetchFromProxyScrapeV4(ctrl.signal),
          });
        }
        if (selectedSourceIds.includes('geonode')) {
          fetchTasks.push({
            sourceId: 'geonode',
            sourceName: 'Geonode Public Proxy API',
            fn: () => fetchFromGeonode(ctrl.signal),
          });
        }
        if (selectedSourceIds.includes('proxifly')) {
          fetchTasks.push({
            sourceId: 'proxifly',
            sourceName: 'Proxifly Fresh List',
            fn: () => fetchFromProxifly(ctrl.signal),
          });
        }
        if (selectedSourceIds.includes('vakhov')) {
          fetchTasks.push({
            sourceId: 'vakhov',
            sourceName: 'Vakhov Fresh Proxy List',
            fn: () => fetchFromVakhov(ctrl.signal),
          });
        }
        if (selectedSourceIds.includes('monosans')) {
          fetchTasks.push({
            sourceId: 'monosans',
            sourceName: 'Monosans Geo Proxy List',
            fn: () => fetchFromMonosans(ctrl.signal),
          });
        }
        if (selectedSourceIds.includes('thespeedx')) {
          fetchTasks.push({
            sourceId: 'thespeedx',
            sourceName: 'TheSpeedX PROXY-List',
            fn: () => fetchFromTheSpeedX(ctrl.signal),
          });
        }

        const fetchedAll: RawCandidate[] = [];
        const stats: ProxyScanJobState['sourceStats'] = [];

        await Promise.all(
          fetchTasks.map(async (task) => {
            try {
              const rows = await task.fn();
              fetchedAll.push(...rows);
              stats.push({
                sourceId: task.sourceId,
                sourceName: task.sourceName,
                ok: true,
                count: rows.length,
              });
            } catch (err: any) {
              stats.push({
                sourceId: task.sourceId,
                sourceName: task.sourceName,
                ok: false,
                count: 0,
                error: err?.name === 'AbortError' ? 'Đã dừng' : err?.message || 'Lỗi tải nguồn',
              });
            }
          })
        );

        if (customLines) {
          const manualRows = parseCustomProxyLines(customLines, 'http');
          fetchedAll.push(...manualRows);
          stats.push({
            sourceId: 'manual_import',
            sourceName: 'Danh sách nhập thủ công',
            ok: true,
            count: manualRows.length,
          });
        }

        lastSourceStats = stats;
        scanJobState.sourceStats = stats;
        scanJobState.fetchedRawCount = fetchedAll.length;

        if (ctrl.signal.aborted) {
          scanJobState.phase = 'stopped';
          scanJobState.message = 'Đã dừng quét theo yêu cầu.';
          scanJobState.running = false;
          scanJobState.finishedAt = Date.now();
          return;
        }

        // Merge into store while preserving higher-quality metadata (e.g. country code)
        const freshImportedIds = new Set<string>();
        for (const cand of fetchedAll) {
          if (!selectedProtocols.has(cand.protocol)) continue;
          const id = makeProxyId(cand.protocol, cand.ip, cand.port);
          const existing = proxyStoreMap.get(id);
          const nextCc =
            cand.countryCode !== 'XX'
              ? cand.countryCode
              : existing?.countryCode || 'XX';
          const nextCountryName = resolveCountryNameVi(
            nextCc,
            cand.countryName || existing?.countryName
          );
          const rec: ProxyRecord = {
            id,
            ip: cand.ip,
            port: cand.port,
            protocol: cand.protocol,
            countryCode: nextCc,
            countryName: nextCountryName,
            city: cand.city || existing?.city,
            isp: cand.isp || existing?.isp,
            anonymity: cand.anonymity !== 'unknown' ? cand.anonymity : existing?.anonymity || 'unknown',
            sourceId: cand.sourceId,
            sourceName: cand.sourceName,
            status: existing?.status || 'untested',
            latencyMs: existing?.latencyMs,
            lastCheckedAt: existing?.lastCheckedAt,
            lastError: existing?.lastError,
            uptimePct: cand.uptimePct ?? existing?.uptimePct,
            addedAt: existing?.addedAt || now,
            museCompatible: existing?.museCompatible,
            museLatencyMs: existing?.museLatencyMs,
            museError: existing?.museError,
            museCheckedAt: existing?.museCheckedAt,
          };
          proxyStoreMap.set(id, rec);
          freshImportedIds.add(id);
        }

        // If some proxies are missing countryCode (like TheSpeedX or manual paste), enrich a batch before filtering
        const missingCountryPool = Array.from(proxyStoreMap.values()).filter(
          (p) => p.countryCode === 'XX' && freshImportedIds.has(p.id)
        );
        if (missingCountryPool.length > 0 && !ctrl.signal.aborted) {
          scanJobState.phase = 'geoip';
          scanJobState.message = `Đang tra cứu quốc gia (GeoIP) cho ${Math.min(1000, missingCountryPool.length)} proxy...`;
          await enrichCountriesWithBatchGeoIp(missingCountryPool, ctrl.signal);
        }

        // Select check candidates matching protocol & country filter
        targetsToCheck = Array.from(proxyStoreMap.values()).filter((p) => {
          if (!selectedProtocols.has(p.protocol)) return false;
          if (selectedCountries.size > 0 && !selectedCountries.has(p.countryCode)) return false;
          if (excludedCountries.has(p.countryCode)) return false;
          return freshImportedIds.has(p.id) || p.status === 'untested';
        });
      } else {
        // Test existing stored proxies matching filter
        targetsToCheck = Array.from(proxyStoreMap.values()).filter((p) => {
          if (!selectedProtocols.has(p.protocol)) return false;
          if (selectedCountries.size > 0 && !selectedCountries.has(p.countryCode)) return false;
          if (excludedCountries.has(p.countryCode)) return false;
          if (recheckAliveOnly && p.status !== 'alive') return false;
          return true;
        });
      }

      // Prioritize proxies with known country & higher uptime / alive status first
      targetsToCheck.sort((a, b) => {
        const aCountryKnown = a.countryCode !== 'XX' ? 0 : 1;
        const bCountryKnown = b.countryCode !== 'XX' ? 0 : 1;
        if (aCountryKnown !== bCountryKnown) return aCountryKnown - bCountryKnown;
        if (verifyMuseAi) {
          const aAlive = a.status === 'alive' ? 0 : 1;
          const bAlive = b.status === 'alive' ? 0 : 1;
          if (aAlive !== bAlive) return aAlive - bAlive;
        }
        return (b.uptimePct ?? 0) - (a.uptimePct ?? 0);
      });

      if (targetsToCheck.length > maxCheckLimit) {
        targetsToCheck = targetsToCheck.slice(0, maxCheckLimit);
      }

      scanJobState.uniqueCandidateCount = proxyStoreMap.size;
      scanJobState.targetCheckCount = targetsToCheck.length;
      scanJobState.phase = 'checking';
      scanJobState.message =
        targetsToCheck.length > 0
          ? verifyMuseAi
            ? `Đang kiểm tra ${targetsToCheck.length} proxy (${concurrency} luồng, kèm thông cổng HTTPS muse.ai)...`
            : `Đang kiểm tra kết nối thực tế ${targetsToCheck.length} proxy (${concurrency} luồng)...`
          : 'Không có proxy nào khớp bộ lọc để kiểm tra.';

      if (targetsToCheck.length > 0 && !ctrl.signal.aborted) {
        let cursor = 0;
        let lastSaveAt = Date.now();
        const workerCount = Math.min(concurrency, targetsToCheck.length);

        const workers = Array.from({ length: workerCount }, async () => {
          while (!ctrl.signal.aborted) {
            const idx = cursor++;
            if (idx >= targetsToCheck.length) break;
            const rec = targetsToCheck[idx];
            await verifySingleProxyRecord(rec, timeoutMs, ctrl.signal, verifyMuseAi);
            scanJobState.checkedCount += 1;
            if (rec.status === 'alive') {
              scanJobState.aliveCount += 1;
              if (rec.museCompatible === true) {
                scanJobState.museReadyCount = (scanJobState.museReadyCount || 0) + 1;
              }
            } else {
              scanJobState.deadCount += 1;
            }
            if (Date.now() - lastSaveAt > 4000) {
              lastSaveAt = Date.now();
              saveProxyStore();
            }
          }
        });

        await Promise.all(workers);

        // Final GeoIP enrichment for any alive proxy still missing countryCode
        const aliveMissingGeo = targetsToCheck.filter(
          (p) => p.status === 'alive' && p.countryCode === 'XX'
        );
        if (aliveMissingGeo.length > 0 && !ctrl.signal.aborted) {
          scanJobState.phase = 'geoip';
          scanJobState.message = `Đang hoàn tất xác định quốc gia cho ${aliveMissingGeo.length} proxy sống...`;
          await enrichCountriesWithBatchGeoIp(aliveMissingGeo, ctrl.signal);
        }
      }

      saveProxyStore();
      scanJobState.phase = ctrl.signal.aborted ? 'stopped' : 'done';
      const museSuffix = verifyMuseAi ? `, ${scanJobState.museReadyCount || 0} proxy chạy được Muse.ai` : '';
      scanJobState.message = ctrl.signal.aborted
        ? `Đã dừng sớm: kiểm tra ${scanJobState.checkedCount}/${scanJobState.targetCheckCount} proxy, tìm thấy ${scanJobState.aliveCount} proxy sống${museSuffix}.`
        : `Hoàn tất quét! Đã kiểm tra ${scanJobState.checkedCount} proxy — ${scanJobState.aliveCount} proxy sống${museSuffix}.`;
    } catch (err: any) {
      scanJobState.phase = 'error';
      scanJobState.error = err?.message || 'Lỗi không xác định khi quét proxy';
      scanJobState.message = `Lỗi quét proxy: ${scanJobState.error}`;
    } finally {
      scanJobState.running = false;
      scanJobState.finishedAt = Date.now();
      activeScanAbortController = null;
      saveProxyStore();
    }
  })();

  return { started: true };
}
