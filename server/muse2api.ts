import fs from 'fs';
import path from 'path';
import { spawn, ChildProcess } from 'child_process';
import {
  ProxyRecord,
  getMuseProxyStats,
  getProxyById,
  markProxyMuseResult,
  pickBestProxyForMuseAi,
} from './proxyScanner';

export interface Muse2ApiConfig {
  baseUrl: string;
  apiKey: string;
  hasKey: boolean;
  maskedKey: string;
  source: 'cloud_override' | 'env' | 'local_dotenv' | 'none';
  imageTimeoutSec: number;
  videoTimeoutSec: number;
  chatTimeoutSec: number;
}

export interface Muse2ApiRuntimeOverride {
  baseUrl?: string;
  apiKey?: string;
}

const MUSE2API_CONFIG_FILE = path.join(process.cwd(), 'data', 'muse2api_config.json');
const LEGACY_CC_CONFIG_FILE = path.join(process.cwd(), 'data', 'muse_command_center.json');
const MUSE_PROXY_BINDING_FILE = path.join(process.cwd(), 'data', 'muse_proxy_binding.json');
const DEFAULT_MUSE_PREFERRED_COUNTRIES = ['US', 'SG', 'JP', 'KR', 'HK', 'TW', 'DE', 'GB', 'CA', 'AU'];

export type MuseProxyMode = 'disabled' | 'selected' | 'auto_non_vn';
export type MuseProxyScope = 'video_only' | 'always';

export interface MuseProxyBindingConfig {
  mode: MuseProxyMode;
  applyScope: MuseProxyScope;
  selectedProxyId: string;
  preferredCountries: string[];
  updatedAt: number;
}

function normalizeMuseProxyScope(raw: unknown): MuseProxyScope {
  return raw === 'always' ? 'always' : 'video_only';
}

function loadMuseProxyBindingConfig(): MuseProxyBindingConfig {
  try {
    if (fs.existsSync(MUSE_PROXY_BINDING_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(MUSE_PROXY_BINDING_FILE, 'utf8'));
      const mode: MuseProxyMode =
        parsed?.mode === 'disabled' || parsed?.mode === 'selected' || parsed?.mode === 'auto_non_vn'
          ? parsed.mode
          : 'auto_non_vn';
      const applyScope: MuseProxyScope = normalizeMuseProxyScope(parsed?.applyScope);
      const preferredCountries = Array.isArray(parsed?.preferredCountries) && parsed.preferredCountries.length > 0
        ? parsed.preferredCountries.map((c: any) => String(c || '').trim().toUpperCase()).filter(Boolean)
        : [...DEFAULT_MUSE_PREFERRED_COUNTRIES];
      const loaded: MuseProxyBindingConfig = {
        mode,
        applyScope,
        selectedProxyId: typeof parsed?.selectedProxyId === 'string' ? parsed.selectedProxyId.trim() : '',
        preferredCountries,
        updatedAt: Number(parsed?.updatedAt || Date.now()),
      };
      if (parsed?.applyScope !== applyScope) {
        persistMuseProxyBindingConfig(loaded);
      }
      return loaded;
    }
  } catch {
    // ignore corrupted file
  }
  return {
    mode: 'auto_non_vn',
    applyScope: 'video_only',
    selectedProxyId: '',
    preferredCountries: [...DEFAULT_MUSE_PREFERRED_COUNTRIES],
    updatedAt: Date.now(),
  };
}

function persistMuseProxyBindingConfig(cfg: MuseProxyBindingConfig): void {
  try {
    const dir = path.dirname(MUSE_PROXY_BINDING_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(MUSE_PROXY_BINDING_FILE, JSON.stringify(cfg, null, 2), 'utf8');
  } catch {
    // ignore disk write error
  }
}

let museProxyBinding: MuseProxyBindingConfig = loadMuseProxyBindingConfig();
let lastAppliedMuseProxyUrl: string | null = null;

export function getMuseProxyBindingConfig(): MuseProxyBindingConfig {
  return {
    ...museProxyBinding,
    preferredCountries: [...museProxyBinding.preferredCountries],
  };
}

export function formatProxyRecordUrl(proxy: ProxyRecord | null | undefined): string {
  if (!proxy) return '';
  return `${proxy.protocol}://${proxy.ip}:${proxy.port}`;
}

export async function fetchMuseServerProxyState(): Promise<{
  reachable: boolean;
  enabled: boolean;
  proxyUrl: string;
  activeBrowserProxy: string;
  browserRunning: boolean;
  hasPysocks: boolean;
  error?: string;
}> {
  try {
    const res = await museFetch('/admin/proxy', {}, 4500);
    const data = await parseMuseResponseJson<any>(res);
    const proxyUrl = String(data?.proxy_url || '').trim();
    lastAppliedMuseProxyUrl = proxyUrl;
    return {
      reachable: true,
      enabled: Boolean(data?.enabled),
      proxyUrl,
      activeBrowserProxy: String(data?.active_browser_proxy || '').trim(),
      browserRunning: Boolean(data?.browser_running),
      hasPysocks: Boolean(data?.has_pysocks),
    };
  } catch (err: any) {
    return {
      reachable: false,
      enabled: false,
      proxyUrl: '',
      activeBrowserProxy: '',
      browserRunning: false,
      hasPysocks: false,
      error: err?.message || 'Không kết nối được /admin/proxy trên Muse2API',
    };
  }
}

export async function applyProxyToMuse2ApiServer(
  proxyUrl: string,
  force = false
): Promise<{ ok: boolean; proxyUrl: string; error?: string }> {
  const clean = String(proxyUrl || '').trim();
  if (!force && lastAppliedMuseProxyUrl !== null && lastAppliedMuseProxyUrl === clean) {
    return { ok: true, proxyUrl: clean };
  }
  try {
    const res = await museFetch(
      '/admin/proxy',
      {
        method: 'POST',
        body: JSON.stringify({ proxy_url: clean, restart_browser: true }),
      },
      10_000
    );
    const data = await parseMuseResponseJson<any>(res);
    lastAppliedMuseProxyUrl = clean;
    if (clean) {
      console.log(`[Muse2API Proxy] Đã gắn proxy ${clean} cho phiên Muse2API (${data?.restarted ? 'đã khởi động lại trình duyệt' : 'sẵn sàng'}).`);
    } else if (data?.changed) {
      console.log('[Muse2API Proxy] Đã tắt proxy trên Muse2API (chuyển về kết nối trực tiếp).');
    }
    return { ok: true, proxyUrl: String(data?.proxy_url || clean) };
  } catch (err: any) {
    return {
      ok: false,
      proxyUrl: clean,
      error: err?.message || 'Không đồng bộ được proxy sang Muse2API',
    };
  }
}

async function clearStaleGlobalMuseProxy(): Promise<void> {
  if (lastAppliedMuseProxyUrl === null) {
    await fetchMuseServerProxyState().catch(() => null);
  }
  if (lastAppliedMuseProxyUrl) {
    await applyProxyToMuse2ApiServer('').catch(() => {});
  }
}

function pickMuseProxyCandidate(
  binding: MuseProxyBindingConfig,
  excludeProxyIds?: Set<string>
): ProxyRecord | null {
  if (binding.mode === 'disabled') return null;
  if (binding.mode === 'selected') {
    const manual = binding.selectedProxyId ? getProxyById(binding.selectedProxyId) : undefined;
    if (manual && !excludeProxyIds?.has(manual.id)) {
      return manual;
    }
    return pickBestProxyForMuseAi({
      preferredCountries: binding.preferredCountries,
      excludeProxyIds,
    });
  }
  return pickBestProxyForMuseAi({
    selectedProxyId: binding.selectedProxyId || undefined,
    preferredCountries: binding.preferredCountries,
    excludeProxyIds,
  });
}

export async function ensureMuseProxyForOperation(
  operation: 'video' | 'auth' | 'image' | 'chat',
  excludeProxyIds?: Set<string>
): Promise<{ applied: boolean; proxy: ProxyRecord | null; proxyUrl: string; warning?: string }> {
  const binding = getMuseProxyBindingConfig();
  if (binding.mode === 'disabled') {
    await clearStaleGlobalMuseProxy();
    return { applied: false, proxy: null, proxyUrl: '' };
  }

  // In default 'video_only' scope:
  // - Never set global /admin/proxy across all Muse accounts
  // - Clear any stale global proxy if present
  // - Non-video tasks (auth/test/keepalive, chat/translate/analyze, image) stay 100% direct
  // - Video task gets a per-request proxy passed ONLY in POST /v1/videos for that single command & account
  if (binding.applyScope === 'video_only') {
    await clearStaleGlobalMuseProxy();
    if (operation !== 'video') {
      return { applied: false, proxy: null, proxyUrl: '' };
    }
    const picked = pickMuseProxyCandidate(binding, excludeProxyIds);
    if (!picked) {
      return {
        applied: false,
        proxy: null,
        proxyUrl: '',
        warning: 'Chưa có proxy ngoài VN khả dụng trong Scan Proxy — đang dùng kết nối trực tiếp.',
      };
    }
    return {
      applied: true,
      proxy: picked,
      proxyUrl: formatProxyRecordUrl(picked),
    };
  }

  // Explicit 'always' scope applies proxy globally across Muse2API operations
  const picked = pickMuseProxyCandidate(binding, excludeProxyIds);
  if (!picked) {
    if (lastAppliedMuseProxyUrl) {
      await applyProxyToMuse2ApiServer('').catch(() => {});
    }
    return {
      applied: false,
      proxy: null,
      proxyUrl: '',
      warning: 'Chưa có proxy ngoài VN khả dụng trong Scan Proxy — đang dùng kết nối trực tiếp.',
    };
  }

  const targetUrl = formatProxyRecordUrl(picked);
  const syncRes = await applyProxyToMuse2ApiServer(targetUrl);
  return {
    applied: syncRes.ok,
    proxy: picked,
    proxyUrl: targetUrl,
    warning: syncRes.ok ? undefined : syncRes.error,
  };
}

export async function getMuseProxyStatusOverview() {
  const binding = getMuseProxyBindingConfig();
  const selectedProxy = binding.selectedProxyId ? getProxyById(binding.selectedProxyId) || null : null;
  const recommendedProxy = pickBestProxyForMuseAi({
    selectedProxyId: binding.mode === 'selected' ? binding.selectedProxyId : undefined,
    preferredCountries: binding.preferredCountries,
  });
  const stats = getMuseProxyStats();
  const museServer = await fetchMuseServerProxyState();
  return {
    binding,
    selectedProxy,
    recommendedProxy,
    stats,
    museServer,
  };
}

export async function updateMuseProxyBindingConfig(patch: {
  mode?: MuseProxyMode;
  applyScope?: MuseProxyScope | 'video_and_auth';
  selectedProxyId?: string;
  preferredCountries?: string[];
}) {
  const next: MuseProxyBindingConfig = {
    mode:
      patch.mode === 'disabled' || patch.mode === 'selected' || patch.mode === 'auto_non_vn'
        ? patch.mode
        : museProxyBinding.mode,
    applyScope:
      patch.applyScope !== undefined
        ? normalizeMuseProxyScope(patch.applyScope)
        : museProxyBinding.applyScope,
    selectedProxyId:
      patch.selectedProxyId !== undefined
        ? String(patch.selectedProxyId || '').trim()
        : museProxyBinding.selectedProxyId,
    preferredCountries:
      Array.isArray(patch.preferredCountries) && patch.preferredCountries.length > 0
        ? patch.preferredCountries.map((c) => String(c || '').trim().toUpperCase()).filter(Boolean)
        : [...museProxyBinding.preferredCountries],
    updatedAt: Date.now(),
  };
  museProxyBinding = next;
  persistMuseProxyBindingConfig(next);

  // Only push global proxy to Muse2API when scope === 'always'.
  // In 'video_only' (or 'disabled'), keep global proxy cleared so non-video tasks and other accounts remain direct;
  // video commands inject proxy_url per-request strictly for the executing account.
  let syncWarning: string | undefined;
  if (next.mode === 'disabled' || next.applyScope === 'video_only') {
    const res = await applyProxyToMuse2ApiServer('', true);
    if (!res.ok) syncWarning = res.error;
  } else {
    const candidate =
      next.mode === 'selected'
        ? getProxyById(next.selectedProxyId) || null
        : pickBestProxyForMuseAi({
            selectedProxyId: next.selectedProxyId || undefined,
            preferredCountries: next.preferredCountries,
          });
    if (candidate) {
      const res = await applyProxyToMuse2ApiServer(formatProxyRecordUrl(candidate), true);
      if (!res.ok) syncWarning = res.error;
    } else {
      await applyProxyToMuse2ApiServer('', true).catch(() => {});
    }
  }

  const overview = await getMuseProxyStatusOverview();
  return {
    ...overview,
    syncWarning,
  };
}

function loadPersistedMuseOverride(): Muse2ApiRuntimeOverride {
  try {
    if (fs.existsSync(MUSE2API_CONFIG_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(MUSE2API_CONFIG_FILE, 'utf8'));
      return {
        baseUrl: typeof parsed?.baseUrl === 'string' ? parsed.baseUrl.trim() : '',
        apiKey: typeof parsed?.apiKey === 'string' ? parsed.apiKey.trim() : '',
      };
    }
    if (fs.existsSync(LEGACY_CC_CONFIG_FILE)) {
      const legacy = JSON.parse(fs.readFileSync(LEGACY_CC_CONFIG_FILE, 'utf8'));
      const legacyUrl = typeof legacy?.cloudConfig?.muse2ApiBaseUrl === 'string' ? legacy.cloudConfig.muse2ApiBaseUrl.trim() : '';
      const legacyKey = typeof legacy?.cloudConfig?.customMuse2ApiKey === 'string' ? legacy.cloudConfig.customMuse2ApiKey.trim() : '';
      if (legacyUrl || legacyKey) {
        return { baseUrl: legacyUrl, apiKey: legacyKey };
      }
    }
  } catch {
    // ignore corrupted config file
  }
  return {};
}

function persistMuseOverride(override: Muse2ApiRuntimeOverride): void {
  try {
    const dir = path.dirname(MUSE2API_CONFIG_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      MUSE2API_CONFIG_FILE,
      JSON.stringify(
        {
          baseUrl: override.baseUrl || '',
          apiKey: override.apiKey || '',
          updatedAt: Date.now(),
        },
        null,
        2
      ),
      'utf8'
    );
  } catch {
    // ignore disk write failure
  }
}

let museRuntimeOverride: Muse2ApiRuntimeOverride = loadPersistedMuseOverride();

export function setMuse2ApiRuntimeOverride(override?: Muse2ApiRuntimeOverride): void {
  const nextBaseUrl =
    override?.baseUrl !== undefined ? override.baseUrl.trim() : museRuntimeOverride.baseUrl || '';
  const nextApiKey =
    override?.apiKey !== undefined ? override.apiKey.trim() : museRuntimeOverride.apiKey || '';
  museRuntimeOverride = {
    baseUrl: nextBaseUrl,
    apiKey: nextApiKey,
  };
  persistMuseOverride(museRuntimeOverride);
}

export function getMuse2ApiRuntimeOverride(): Muse2ApiRuntimeOverride {
  return { ...museRuntimeOverride };
}

export interface Muse2ApiStatusResult {
  reachable: boolean;
  ready: boolean;
  status: 'ready' | 'no_account' | 'auth_error' | 'offline';
  baseUrl: string;
  hasKey: boolean;
  maskedKey: string;
  keySource: 'cloud_override' | 'env' | 'local_dotenv' | 'none';
  accountsCount: number;
  healthyAccounts: number;
  browserRunning: boolean;
  mediaCount: number;
  stats?: {
    total?: number;
    enabled?: number;
    disabled?: number;
    healthy?: number;
    error?: number;
    expiring?: number;
    expired?: number;
  };
  accounts?: any[];
  localRuntime: {
    bundledDirExists: boolean;
    pythonAvailable: boolean;
    uvicornInstalled: boolean;
    chromiumAvailable: boolean;
    processRunning: boolean;
  };
  error?: string;
}

const MUSE2API_DIR = path.join(process.cwd(), 'muse2api');
let localMuseProc: ChildProcess | null = null;
let cachedRuntimeProbe: {
  checkedAt: number;
  bundledDirExists: boolean;
  pythonAvailable: boolean;
  uvicornInstalled: boolean;
  chromiumAvailable: boolean;
} | null = null;

function readLocalMuse2ApiDotenv(): Record<string, string> {
  const envPath = path.join(MUSE2API_DIR, '.env');
  const out: Record<string, string> = {};
  if (!fs.existsSync(envPath)) return out;
  try {
    const raw = fs.readFileSync(envPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const s = line.trim();
      if (!s || s.startsWith('#') || !s.includes('=')) continue;
      const idx = s.indexOf('=');
      const k = s.slice(0, idx).trim();
      const v = s.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
      if (k) out[k] = v;
    }
  } catch {
    // ignore read error
  }
  return out;
}

function maskKey(k: string): string {
  if (!k) return '';
  if (k.length <= 10) return '••••••••';
  return `${k.slice(0, 6)}••••••${k.slice(-4)}`;
}

export function resolveMuse2ApiConfig(): Muse2ApiConfig {
  const localEnv = readLocalMuse2ApiDotenv();
  const overrideUrl = museRuntimeOverride.baseUrl?.trim();
  const envUrl = process.env.MUSE2API_BASE_URL?.trim();
  const localPort = localEnv.MUSE2API_PORT?.trim() || '18610';
  const rawUrl = (overrideUrl || envUrl || `http://127.0.0.1:${localPort}`).replace(/\/v1\/?$/i, '').replace(/\/+$/, '');

  const overrideKey = museRuntimeOverride.apiKey?.trim() || '';
  const envKey = process.env.MUSE2API_KEY?.trim() || '';
  const fileKey = localEnv.MUSE2API_KEY?.trim() || '';
  const apiKey = overrideKey || envKey || fileKey;
  const source: 'cloud_override' | 'env' | 'local_dotenv' | 'none' = overrideKey
    ? 'cloud_override'
    : envKey
    ? 'env'
    : fileKey
    ? 'local_dotenv'
    : 'none';

  return {
    baseUrl: rawUrl,
    apiKey,
    hasKey: Boolean(apiKey),
    maskedKey: maskKey(apiKey),
    source,
    imageTimeoutSec: Math.max(30, Number(process.env.MUSE2API_IMAGE_TIMEOUT || localEnv.MUSE2API_IMAGE_TIMEOUT || 240)),
    videoTimeoutSec: Math.max(60, Number(process.env.MUSE2API_VIDEO_TIMEOUT || localEnv.MUSE2API_VIDEO_TIMEOUT || 720)),
    chatTimeoutSec: Math.max(30, Number(process.env.MUSE2API_CHAT_TIMEOUT || localEnv.MUSE2API_CHAT_TIMEOUT || 300)),
  };
}

function checkCmdSync(cmd: string, args: string[], timeoutMs = 6000): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const p = spawn(cmd, args, { stdio: 'ignore', windowsHide: true });
      const timer = setTimeout(() => {
        try {
          p.kill();
        } catch {
          // ignore
        }
        resolve(false);
      }, timeoutMs);
      p.on('close', (code) => {
        clearTimeout(timer);
        resolve(code === 0);
      });
      p.on('error', () => {
        clearTimeout(timer);
        resolve(false);
      });
    } catch {
      resolve(false);
    }
  });
}

async function resolveLocalPythonCommand(): Promise<{ cmd: string; baseArgs: string[] } | null> {
  const venvCandidates = [
    path.join(MUSE2API_DIR, '.venv', 'Scripts', 'python.exe'),
    path.join(MUSE2API_DIR, '.venv', 'bin', 'python'),
    path.join(MUSE2API_DIR, '.venv', 'bin', 'python3'),
  ];
  for (const c of venvCandidates) {
    if (fs.existsSync(c)) {
      if (await checkCmdSync(c, ['--version'])) {
        return { cmd: c, baseArgs: [] };
      }
    }
  }

  const sysCandidates: { cmd: string; baseArgs: string[] }[] =
    process.platform === 'win32'
      ? [
          { cmd: 'python', baseArgs: [] },
          { cmd: 'py', baseArgs: ['-3'] },
          { cmd: 'python3', baseArgs: [] },
        ]
      : [
          { cmd: 'python3', baseArgs: [] },
          { cmd: 'python', baseArgs: [] },
        ];

  for (const cand of sysCandidates) {
    if (await checkCmdSync(cand.cmd, [...cand.baseArgs, '--version'])) {
      return cand;
    }
  }
  return null;
}

function isFilePathCandidate(bin: string): boolean {
  return bin.startsWith('/') || /^[A-Za-z]:[\\/]/.test(bin) || bin.includes('\\');
}

async function detectChromiumBinaryAvailable(): Promise<boolean> {
  const candidates = [
    process.env.MUSE2API_CHROMIUM?.trim() || '',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe')
      : '',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    'chromium',
    'chromium-browser',
    'google-chrome',
    'chrome',
    'msedge',
  ];

  for (const bin of candidates) {
    if (!bin) continue;
    if (isFilePathCandidate(bin)) {
      if (fs.existsSync(bin)) return true;
    } else if (await checkCmdSync(bin, ['--version'])) {
      return true;
    }
  }
  return false;
}

export async function probeLocalMuse2ApiRuntime(force = false) {
  if (!force && cachedRuntimeProbe && Date.now() - cachedRuntimeProbe.checkedAt < 60_000) {
    return {
      ...cachedRuntimeProbe,
      processRunning: Boolean(localMuseProc && localMuseProc.exitCode === null),
    };
  }

  const bundledDirExists = fs.existsSync(path.join(MUSE2API_DIR, 'app.py'));
  const pyCmd = await resolveLocalPythonCommand();
  const pythonAvailable = Boolean(pyCmd);
  const uvicornInstalled = pyCmd
    ? await checkCmdSync(pyCmd.cmd, [...pyCmd.baseArgs, '-c', 'import fastapi, uvicorn, pydantic, requests, websocket'])
    : false;
  const chromiumAvailable = await detectChromiumBinaryAvailable();

  cachedRuntimeProbe = {
    checkedAt: Date.now(),
    bundledDirExists,
    pythonAvailable,
    uvicornInstalled,
    chromiumAvailable,
  };

  return {
    ...cachedRuntimeProbe,
    processRunning: Boolean(localMuseProc && localMuseProc.exitCode === null),
  };
}

export async function startLocalMuse2ApiProcess(forceProbe = true): Promise<{ ok: boolean; message: string }> {
  const runtime = await probeLocalMuse2ApiRuntime(forceProbe);
  if (!runtime.bundledDirExists) {
    return { ok: false, message: 'Không tìm thấy thư mục /muse2api trên máy chủ.' };
  }
  if (!runtime.pythonAvailable) {
    return { ok: false, message: 'Máy chủ chưa có Python 3.10+. Hãy cài Python 3 hoặc chạy Muse2API bằng Docker rồi trỏ MUSE2API_BASE_URL tới đó.' };
  }
  if (!runtime.uvicornInstalled) {
    return {
      ok: false,
      message: 'Thiếu thư viện Python (fastapi, uvicorn...). Hãy chạy: pip install -r muse2api/requirements.txt trong môi trường ảo rồi thử lại.',
    };
  }
  if (!runtime.chromiumAvailable) {
    return {
      ok: false,
      message: 'Môi trường này chưa cài Chromium/Chrome nên không thể mở phiên muse.ai trực tiếp tại đây. Hãy cài Chrome/Chromium hoặc chạy Muse2API qua Docker.',
    };
  }
  if (localMuseProc && localMuseProc.exitCode === null) {
    return { ok: true, message: 'Tiến trình Muse2API cục bộ đang chạy.' };
  }

  const pyCmd = await resolveLocalPythonCommand();
  if (!pyCmd) {
    return { ok: false, message: 'Không tìm thấy lệnh Python hợp lệ để khởi chạy Muse2API.' };
  }

  const cfg = resolveMuse2ApiConfig();
  let port = '18610';
  try {
    const parsed = new URL(cfg.baseUrl);
    if (parsed.port) port = parsed.port;
  } catch {
    // ignore
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PYTHONUNBUFFERED: '1',
    MUSE2API_PORT: port,
  };
  if (cfg.apiKey && !env.MUSE2API_KEY) {
    env.MUSE2API_KEY = cfg.apiKey;
  }

  localMuseProc = spawn(
    pyCmd.cmd,
    [...pyCmd.baseArgs, '-m', 'uvicorn', 'app:app', '--host', '127.0.0.1', '--port', port],
    {
      cwd: MUSE2API_DIR,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    }
  );
  localMuseProc.stdout?.on('data', (chunk) => {
    const line = String(chunk || '').trim();
    if (line) console.log(`[Muse2API] ${line.split(/\r?\n/)[0]}`);
  });
  localMuseProc.stderr?.on('data', (chunk) => {
    const line = String(chunk || '').trim();
    if (line && !line.includes('INFO:')) {
      console.log(`[Muse2API] ${line.split(/\r?\n/)[0]}`);
    }
  });
  localMuseProc.on('exit', () => {
    localMuseProc = null;
  });

  // Wait up to 8s for /readyz to respond
  for (let i = 0; i < 16; i += 1) {
    await new Promise((r) => setTimeout(r, 500));
    try {
      const r = await fetch(`http://127.0.0.1:${port}/readyz`, { signal: AbortSignal.timeout(1500) });
      if (r.ok) {
        return { ok: true, message: `Đã khởi chạy Muse2API nội bộ tại cổng ${port}.` };
      }
    } catch {
      // keep waiting
    }
  }

  return { ok: true, message: 'Đã gửi lệnh khởi chạy Muse2API cục bộ. Đang khởi tạo uvicorn...' };
}

export async function autoStartLocalMuse2ApiOnServerBoot(): Promise<void> {
  if (process.env.MUSE2API_AUTOSTART === '0' || process.env.MUSE2API_AUTOSTART === 'false') {
    return;
  }
  const cfg = resolveMuse2ApiConfig();
  let isLocalTarget = true;
  try {
    const parsed = new URL(cfg.baseUrl);
    const host = parsed.hostname.toLowerCase();
    isLocalTarget = host === '127.0.0.1' || host === 'localhost' || host === '0.0.0.0';
  } catch {
    isLocalTarget = true;
  }
  if (!isLocalTarget) {
    return;
  }

  try {
    const r = await fetch(`${cfg.baseUrl}/readyz`, { signal: AbortSignal.timeout(1500) });
    if (r.ok) {
      console.log(`[Muse2API] Đã phát hiện dịch vụ đang chạy sẵn tại ${cfg.baseUrl}`);
      return;
    }
  } catch {
    // not running yet -> attempt local autostart
  }

  const runtime = await probeLocalMuse2ApiRuntime(true);
  if (!runtime.bundledDirExists) return;
  if (!runtime.pythonAvailable || !runtime.uvicornInstalled || !runtime.chromiumAvailable) {
    console.log(
      `[Muse2API] Bỏ qua tự khởi chạy (${cfg.baseUrl}): python=${runtime.pythonAvailable}, deps=${runtime.uvicornInstalled}, chrome=${runtime.chromiumAvailable}`
    );
    return;
  }

  console.log(`[Muse2API] Đang tự động khởi chạy máy chủ ${cfg.baseUrl} cùng phiên làm việc...`);
  const res = await startLocalMuse2ApiProcess(false);
  console.log(`[Muse2API] ${res.message}`);
}

export function stopLocalMuse2ApiProcess(): { ok: boolean; message: string } {
  if (localMuseProc && localMuseProc.exitCode === null) {
    const pid = localMuseProc.pid;
    try {
      if (process.platform === 'win32' && pid) {
        const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
        });
        killer.unref();
      } else {
        localMuseProc.kill('SIGTERM');
      }
    } catch {
      // ignore kill error
    }
    localMuseProc = null;
    return { ok: true, message: 'Đã dừng tiến trình Muse2API cục bộ.' };
  }
  return { ok: true, message: 'Không có tiến trình Muse2API cục bộ đang chạy.' };
}

async function museFetch(pathAndQuery: string, init: RequestInit = {}, timeoutMs = 15_000): Promise<Response> {
  const cfg = resolveMuse2ApiConfig();
  const headers: Record<string, string> = {
    ...(init.headers as Record<string, string> | undefined),
  };
  if (cfg.apiKey) {
    headers['Authorization'] = `Bearer ${cfg.apiKey}`;
  }
  if (init.body && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  return fetch(`${cfg.baseUrl}${pathAndQuery}`, {
    ...init,
    headers,
    signal: init.signal || AbortSignal.timeout(timeoutMs),
  });
}

async function parseMuseResponseJson<T = any>(res: Response): Promise<T> {
  const txt = await res.text();
  let json: any = null;
  try {
    json = txt ? JSON.parse(txt) : null;
  } catch {
    json = null;
  }
  if (!res.ok) {
    const errMsg =
      json?.error?.message ||
      (typeof json?.error === 'string' ? json.error : '') ||
      json?.detail ||
      json?.message ||
      txt.slice(0, 200) ||
      `HTTP ${res.status}`;
    if (res.status === 401) {
      throw new Error(`Muse2API từ chối xác thực (401): ${errMsg}. Hãy kiểm tra MUSE2API_KEY trong Settings > Secrets hoặc .env.`);
    }
    throw new Error(`Muse2API lỗi (HTTP ${res.status}): ${errMsg}`);
  }
  return json as T;
}

export function convertCookieTextToHeader(rawInput: string): string {
  const trimmed = String(rawInput || '').trim();
  if (!trimmed) return '';

  // JSON format (Cookie-Editor array or { cookies: [...] } or key-value map)
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        const pairs = parsed
          .map((item) => {
            const name = String(item?.name || '').trim();
            const val = String(item?.value ?? '').trim();
            return name ? `${name}=${val}` : '';
          })
          .filter(Boolean);
        if (pairs.length > 0) return pairs.join('; ');
      } else if (parsed && typeof parsed === 'object') {
        if (Array.isArray(parsed.cookies)) {
          const pairs = parsed.cookies
            .map((item: any) => (item?.name ? `${String(item.name).trim()}=${String(item.value ?? '').trim()}` : ''))
            .filter(Boolean);
          if (pairs.length > 0) return pairs.join('; ');
        } else {
          const pairs = Object.entries(parsed)
            .map(([k, v]) => `${k.trim()}=${String(v ?? '').trim()}`)
            .filter((p) => !p.startsWith('='));
          if (pairs.length > 0) return pairs.join('; ');
        }
      }
    } catch {
      // fall through
    }
  }

  // Netscape cookies.txt (7 tab-separated columns)
  if (trimmed.startsWith('# Netscape') || trimmed.startsWith('# HTTP Cookie') || trimmed.includes('\t')) {
    const pairs: string[] = [];
    for (const line of trimmed.split(/\r?\n/)) {
      const s = line.trim();
      if (!s || s.startsWith('#')) continue;
      const cols = s.split('\t');
      if (cols.length >= 7 && cols[5]?.trim()) {
        pairs.push(`${cols[5].trim()}=${(cols[6] ?? '').trim()}`);
      }
    }
    if (pairs.length > 0) return pairs.join('; ');
  }

  // Strip optional leading "cookie:" prefix from Request Headers copy
  return trimmed.replace(/^cookie:\s*/i, '').trim();
}

export async function getMuse2ApiStatus(forceRuntimeProbe = false): Promise<Muse2ApiStatusResult> {
  const cfg = resolveMuse2ApiConfig();
  const localRuntime = await probeLocalMuse2ApiRuntime(forceRuntimeProbe);

  let readyData: { status?: string; accounts?: number; browser_running?: boolean } | null = null;
  let lastConnectError = '';
  try {
    const readyRes = await fetch(`${cfg.baseUrl}/readyz`, {
      signal: AbortSignal.timeout(4000),
    });
    if (readyRes.ok) {
      readyData = (await readyRes.json().catch(() => ({ status: 'ready' }))) as any;
    } else if (readyRes.status === 404 || readyRes.status === 405) {
      // Some Muse2API proxies/containers expose /health or /v1/models instead of /readyz
      const healthRes = await fetch(`${cfg.baseUrl}/health`, {
        signal: AbortSignal.timeout(3500),
      }).catch(() => null);
      if (healthRes?.ok) {
        readyData = (await healthRes.json().catch(() => ({ status: 'ready' }))) as any;
      } else {
        const modelsRes = await museFetch('/v1/models', {}, 3500).catch(() => null);
        if (modelsRes && (modelsRes.ok || modelsRes.status === 401)) {
          readyData = { status: modelsRes.ok ? 'ready' : 'auth_required' };
        }
      }
    } else {
      lastConnectError = `HTTP ${readyRes.status} từ ${cfg.baseUrl}/readyz`;
    }
  } catch (err: any) {
    lastConnectError = err?.message || 'Service chưa chạy';
  }

  if (!readyData) {
    return {
      reachable: false,
      ready: false,
      status: 'offline',
      baseUrl: cfg.baseUrl,
      hasKey: cfg.hasKey,
      maskedKey: cfg.maskedKey,
      keySource: cfg.source,
      accountsCount: 0,
      healthyAccounts: 0,
      browserRunning: false,
      mediaCount: 0,
      localRuntime,
      error: `Không kết nối được tới Muse2API (${cfg.baseUrl}): ${lastConnectError || 'Service chưa chạy hoặc sai địa chỉ URL'}`,
    };
  }

  try {
    const statusRes = await museFetch('/admin/status', {}, 5000);
    if (statusRes.status === 401) {
      return {
        reachable: true,
        ready: readyData.status === 'ready',
        status: 'auth_error',
        baseUrl: cfg.baseUrl,
        hasKey: cfg.hasKey,
        maskedKey: cfg.maskedKey,
        keySource: cfg.source,
        accountsCount: Number(readyData.accounts || 0),
        healthyAccounts: 0,
        browserRunning: Boolean(readyData.browser_running),
        mediaCount: 0,
        localRuntime,
        error: cfg.hasKey
          ? 'MUSE2API_KEY không khớp với máy chủ Muse2API.'
          : 'Muse2API đang chạy nhưng thiếu MUSE2API_KEY trong Settings > Secrets hoặc .env.',
      };
    }
    const adminData = await parseMuseResponseJson<any>(statusRes);
    const stats = adminData?.stats || {};
    const accounts = Array.isArray(adminData?.accounts) ? adminData.accounts : [];
    const accountsCount = Number(stats.total ?? accounts.length ?? readyData.accounts ?? 0);
    const enabledCount = Number(stats.enabled ?? readyData.accounts ?? 0);
    const healthyCount = Number(stats.healthy ?? accounts.filter((a: any) => a?.ok === true).length ?? 0);

    return {
      reachable: true,
      ready: enabledCount > 0,
      status: enabledCount > 0 ? 'ready' : 'no_account',
      baseUrl: cfg.baseUrl,
      hasKey: cfg.hasKey,
      maskedKey: cfg.maskedKey,
      keySource: cfg.source,
      accountsCount,
      healthyAccounts: healthyCount,
      browserRunning: Boolean(adminData?.browser_running ?? readyData.browser_running),
      mediaCount: Number(adminData?.media_count || 0),
      stats,
      accounts,
      localRuntime,
    };
  } catch (err: any) {
    return {
      reachable: true,
      ready: readyData.status === 'ready',
      status: readyData.status === 'ready' ? 'ready' : 'no_account',
      baseUrl: cfg.baseUrl,
      hasKey: cfg.hasKey,
      maskedKey: cfg.maskedKey,
      keySource: cfg.source,
      accountsCount: Number(readyData.accounts || 0),
      healthyAccounts: 0,
      browserRunning: Boolean(readyData.browser_running),
      mediaCount: 0,
      localRuntime,
      error: err?.message,
    };
  }
}

export async function listMuse2ApiAccounts() {
  const res = await museFetch('/admin/accounts', {}, 8000);
  return parseMuseResponseJson<{ accounts: any[]; stats: any }>(res);
}

export async function listHealthyMuse2ApiAccounts(): Promise<{ id: string; label: string }[]> {
  try {
    const st = await getMuse2ApiStatus(false);
    const rawList = Array.isArray(st.accounts) ? st.accounts : [];
    const enabled = rawList.filter((a: any) => a && a.enabled !== false && (a.id || a.account_id));
    if (enabled.length === 0) return [];

    const healthy = enabled.filter((a: any) => {
      const statusStr = String(a.status || '').toLowerCase();
      if (a.ok === false) return false;
      if (statusStr === 'error' || statusStr === 'expired' || statusStr === 'auth_error' || statusStr === 'invalid') {
        return false;
      }
      return true;
    });

    const chosen = healthy.length > 0 ? healthy : enabled;
    return chosen.map((a: any, idx: number) => {
      const id = String(a.id || a.account_id);
      const label = String(a.label || a.name || a.email || `Muse #${idx + 1}`).trim();
      return { id, label };
    });
  } catch {
    return [];
  }
}

export async function addMuse2ApiAccount(payload: { label?: string; cookieHeader?: string; batch?: string }) {
  const body: any = {};
  if (payload.batch?.trim()) {
    const convertedLines = payload.batch
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        if (line.includes('|')) {
          const [lbl, rest] = line.split('|', 2);
          if (!lbl.includes('=')) {
            return `${lbl.trim()} | ${convertCookieTextToHeader(rest)}`;
          }
        }
        return convertCookieTextToHeader(line);
      })
      .join('\n');
    body.batch = convertedLines;
  } else {
    body.label = payload.label?.trim() || 'Muse Account';
    body.cookie_header = convertCookieTextToHeader(payload.cookieHeader || '');
    if (!body.cookie_header) {
      throw new Error('Không đọc được Cookie hợp lệ của muse.ai.');
    }
  }
  const res = await museFetch('/admin/accounts', {
    method: 'POST',
    body: JSON.stringify(body),
  }, 10_000);
  return parseMuseResponseJson(res);
}

export async function testMuse2ApiAccount(accountId: string) {
  const triedProxyIds = new Set<string>();
  let lastData: any = null;
  let lastErr: any = null;
  const binding = getMuseProxyBindingConfig();
  const maxAttempts = binding.applyScope === 'always' && binding.mode === 'auto_non_vn' ? 3 : 1;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const proxyState = await ensureMuseProxyForOperation('auth', triedProxyIds);
    if (proxyState.proxy) {
      triedProxyIds.add(proxyState.proxy.id);
    }
    try {
      const res = await museFetch(`/admin/accounts/${encodeURIComponent(accountId)}/test`, { method: 'POST' }, 70_000);
      const data = await parseMuseResponseJson<any>(res);
      lastData = data;
      if (data?.ok) {
        if (proxyState.proxy) {
          markProxyMuseResult(proxyState.proxy.id, true);
        }
        return {
          ...data,
          proxyUsed: proxyState.proxy
            ? { id: proxyState.proxy.id, ip: proxyState.proxy.ip, port: proxyState.proxy.port, countryCode: proxyState.proxy.countryCode, protocol: proxyState.proxy.protocol }
            : null,
        };
      }
      const errMsg = String(data?.message || data?.error || '');
      if (
        proxyState.proxy &&
        attempt + 1 < maxAttempts &&
        (isMuseVideoRegionOrAccountBlockedError(errMsg) || isMuseProxyOrNetworkError(errMsg))
      ) {
        markProxyMuseResult(proxyState.proxy.id, false, errMsg);
        console.warn(`[Muse2API Auth] Test tài khoản qua proxy ${proxyState.proxyUrl} lỗi (${errMsg.slice(0, 120)}) -> xoay proxy khác...`);
        continue;
      }
      return {
        ...data,
        proxyUsed: proxyState.proxy
          ? { id: proxyState.proxy.id, ip: proxyState.proxy.ip, port: proxyState.proxy.port, countryCode: proxyState.proxy.countryCode, protocol: proxyState.proxy.protocol }
          : null,
      };
    } catch (err: any) {
      lastErr = err;
      const errMsg = String(err?.message || err || '');
      if (
        proxyState.proxy &&
        attempt + 1 < maxAttempts &&
        (isMuseVideoRegionOrAccountBlockedError(errMsg) || isMuseProxyOrNetworkError(errMsg))
      ) {
        markProxyMuseResult(proxyState.proxy.id, false, errMsg);
        console.warn(`[Muse2API Auth] Test tài khoản qua proxy ${proxyState.proxyUrl} gặp lỗi mạng (${errMsg.slice(0, 120)}) -> xoay proxy khác...`);
        continue;
      }
      throw err;
    }
  }
  if (lastData) return lastData;
  throw lastErr || new Error('Kiểm tra tài khoản thất bại.');
}

export async function keepaliveMuse2ApiAccount(accountId: string) {
  await ensureMuseProxyForOperation('auth');
  const res = await museFetch(`/admin/accounts/${encodeURIComponent(accountId)}/keepalive`, { method: 'POST' }, 25_000);
  return parseMuseResponseJson(res);
}

export async function keepaliveAllMuse2ApiAccounts() {
  await ensureMuseProxyForOperation('auth');
  const res = await museFetch('/admin/accounts/keepalive?force=true', { method: 'POST' }, 60_000);
  return parseMuseResponseJson(res);
}

export async function quotaMuse2ApiAccount(accountId: string) {
  await ensureMuseProxyForOperation('auth');
  const res = await museFetch(`/admin/accounts/${encodeURIComponent(accountId)}/quota`, { method: 'POST' }, 45_000);
  return parseMuseResponseJson(res);
}

export async function patchMuse2ApiAccount(accountId: string, patch: { label?: string; enabled?: boolean }) {
  const res = await museFetch(`/admin/accounts/${encodeURIComponent(accountId)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  }, 10_000);
  return parseMuseResponseJson(res);
}

export async function deleteMuse2ApiAccount(accountId: string) {
  const res = await museFetch(`/admin/accounts/${encodeURIComponent(accountId)}`, {
    method: 'DELETE',
  }, 10_000);
  return parseMuseResponseJson(res);
}

export async function listMuse2ApiTasks(limit = 30) {
  const res = await museFetch(`/admin/tasks?limit=${limit}`, {}, 10_000);
  return parseMuseResponseJson<{ tasks: any[] }>(res);
}

export async function listMuse2ApiMedia() {
  const res = await museFetch('/admin/media', {}, 10_000);
  return parseMuseResponseJson<{ media: any[]; count: number }>(res);
}

function resolveMuseMediaAbsoluteUrl(mediaPathOrUrl: string): string {
  const cfg = resolveMuse2ApiConfig();
  const s = String(mediaPathOrUrl || '').trim();
  if (!s) return '';
  if (s.startsWith('http://') || s.startsWith('https://')) {
    try {
      const parsed = new URL(s);
      const baseParsed = new URL(cfg.baseUrl);
      const isLocalHost = (h: string) => h === '127.0.0.1' || h === 'localhost' || h === '0.0.0.0';
      if (isLocalHost(parsed.hostname) && parsed.host !== baseParsed.host) {
        return `${cfg.baseUrl}${parsed.pathname}${parsed.search}`;
      }
    } catch {
      // keep original
    }
    return s;
  }
  return `${cfg.baseUrl}${s.startsWith('/') ? '' : '/'}${s}`;
}

export async function chatWithMuse2ApiSpark(
  messages: { role: 'system' | 'user' | 'assistant'; content: string }[],
  timeoutSec?: number,
  attachments?: string[],
  accountId?: string
): Promise<string> {
  await ensureMuseProxyForOperation('chat');
  const cfg = resolveMuse2ApiConfig();
  const effectiveTimeout = Math.max(30, timeoutSec || cfg.chatTimeoutSec);
  const cleanAttachments = (attachments || []).map((a) => String(a || '').trim()).filter(Boolean);
  const cleanAcc = accountId && accountId !== 'auto' ? accountId.trim() : '';
  const res = await museFetch(
    '/v1/chat/completions',
    {
      method: 'POST',
      body: JSON.stringify({
        model: 'muse-spark',
        messages,
        stream: false,
        timeout: effectiveTimeout,
        ...(cleanAcc ? { account_id: cleanAcc } : {}),
        ...(cleanAttachments.length > 0 ? { attachments: cleanAttachments } : {}),
      }),
    },
    (effectiveTimeout + 20) * 1000
  );
  const data = await parseMuseResponseJson<any>(res);
  const text = String(data?.choices?.[0]?.message?.content || '').trim();
  if (!text) {
    throw new Error('Muse2API (muse-spark) không trả về nội dung phản hồi.');
  }
  return text;
}

const MUSE_SPARK_COOLDOWN_MS = 90_000;
const museSparkCooldownUntil = new Map<string, number>();
let museSparkRoundRobinCursor = 0;

export async function chatWithMuse2ApiSparkFailover(
  messages: { role: 'system' | 'user' | 'assistant'; content: string }[],
  opts?: {
    timeoutSec?: number;
    label?: string;
    onRotateNotice?: (accountLabel: string, attempt: number, total: number) => void;
  }
): Promise<{ text: string; accountId?: string; accountLabel: string }> {
  let status = await getMuse2ApiStatus(false);
  if (!status.reachable) {
    await autoStartLocalMuse2ApiOnServerBoot().catch(() => {});
    status = await getMuse2ApiStatus(false);
  }

  if (!status.reachable) {
    throw new Error(
      `Không kết nối được tới Muse2API (${status.baseUrl}). Hãy mở Muse2API hoặc kiểm tra mục Cài đặt > Muse2API.`
    );
  }
  if (status.status === 'auth_error') {
    throw new Error(
      status.error || 'Muse2API từ chối xác thực (MUSE2API_KEY không khớp). Hãy kiểm tra lại trong Cài đặt > Muse2API.'
    );
  }

  const rawAccounts = Array.isArray(status.accounts) ? status.accounts : [];
  const enabled = rawAccounts.filter((a: any) => a && a.enabled !== false && (a.id || a.account_id));
  const healthy = enabled.filter((a: any) => {
    const statusStr = String(a.status || '').toLowerCase();
    if (a.ok === false) return false;
    if (
      statusStr === 'error' ||
      statusStr === 'expired' ||
      statusStr === 'auth_error' ||
      statusStr === 'invalid'
    ) {
      return false;
    }
    return true;
  });

  const pool = (healthy.length > 0 ? healthy : enabled).map((a: any, idx: number) => ({
    id: String(a.id || a.account_id),
    label: String(a.label || a.name || a.email || `Muse #${idx + 1}`).trim(),
  }));

  if (pool.length === 0) {
    if (status.ready && status.accountsCount > 0) {
      // Proxy/gateway mode without detailed /admin/accounts list: let server auto-route
      const text = await chatWithMuse2ApiSpark(messages, opts?.timeoutSec);
      return { text, accountLabel: 'Muse Auto' };
    }
    throw new Error(
      'Muse2API đang chạy nhưng chưa có tài khoản AI Muse nào hoạt động (0 tài khoản). Hãy nạp Cookie tài khoản Muse trong Cài đặt > Muse2API.'
    );
  }

  const startOffset = museSparkRoundRobinCursor % pool.length;
  museSparkRoundRobinCursor = (museSparkRoundRobinCursor + 1) % pool.length;
  const rotated = [...pool.slice(startOffset), ...pool.slice(0, startOffset)];

  const now = Date.now();
  const readyCandidates = rotated.filter((a) => (museSparkCooldownUntil.get(a.id) || 0) <= now);
  const coolingCandidates = rotated.filter((a) => (museSparkCooldownUntil.get(a.id) || 0) > now);
  const ordered = readyCandidates.length > 0 ? [...readyCandidates, ...coolingCandidates] : rotated;

  let lastErr: any = null;
  for (let idx = 0; idx < ordered.length; idx += 1) {
    const acc = ordered[idx];
    try {
      opts?.onRotateNotice?.(acc.label, idx + 1, ordered.length);
      const text = await chatWithMuse2ApiSpark(messages, opts?.timeoutSec, undefined, acc.id);
      museSparkCooldownUntil.delete(acc.id);
      return { text, accountId: acc.id, accountLabel: acc.label };
    } catch (err: any) {
      lastErr = err;
      const msg = String(err?.message || err || '');
      // Do not loop across accounts if global MUSE2API_KEY auth fails
      if (/từ chối xác thực \(401\)|MUSE2API_KEY/i.test(msg)) {
        throw err;
      }
      museSparkCooldownUntil.set(acc.id, Date.now() + MUSE_SPARK_COOLDOWN_MS);
      console.warn(
        `[Muse2API Spark] Tài khoản "${acc.label}" lỗi${opts?.label ? ` (${opts.label})` : ''}: ${msg.slice(0, 140)} -> chuyển sang tài khoản tiếp theo (${idx + 1}/${ordered.length}).`
      );
    }
  }

  throw new Error(
    `Tất cả ${ordered.length} tài khoản AI Muse đều gặp lỗi khi dịch: ${String(
      lastErr?.message || lastErr || 'Không xác định'
    )}`
  );
}

const MUSE_VIDEO_REGION_BLOCK_TTL_MS = 15 * 60 * 1000;
const museVideoRegionBlockedUntil = new Map<string, number>();

export function isMuseProxyOrNetworkError(err: any): boolean {
  const raw = String(err?.message || err || '').toLowerCase();
  return (
    raw.includes('proxy') ||
    raw.includes('tunnel') ||
    raw.includes('err_proxy') ||
    raw.includes('err_tunnel') ||
    raw.includes('econn') ||
    raw.includes('etimedout') ||
    raw.includes('fetch failed') ||
    raw.includes('页面加载超时') ||
    raw.includes('参考图上传未确认') ||
    raw.includes('ảnh tham chiếu chưa xác nhận') ||
    raw.includes('提示词发送未确认') ||
    raw.includes('không thể gửi lệnh lên muse.ai') ||
    raw.includes('chưa xác nhận gửi') ||
    raw.includes('未能取回生成结果') ||
    raw.includes('quá thời gian chờ khung nhập') ||
    raw.includes('mạng/proxy') ||
    raw.includes('/api/session 网络请求失败') ||
    raw.includes('http 502')
  );
}

export function isMuseVideoRegionOrAccountBlockedError(err: any): boolean {
  const raw = String(err?.message || err || '').toLowerCase();
  return (
    raw.includes('trả 403') ||
    raw.includes('http 403') ||
    (raw.includes('403') && (raw.includes('video') || raw.includes('khu vực') || raw.includes('region') || raw.includes('地区') || raw.includes('forbidden'))) ||
    raw.includes('khu vực này không hỗ trợ') ||
    raw.includes('không hỗ trợ tạo video') ||
    raw.includes('giới hạn lâu dài') ||
    raw.includes('region not supported') ||
    raw.includes('not supported in your region') ||
    raw.includes('not available in your region') ||
    raw.includes('not available in your country') ||
    raw.includes('地区不支持') ||
    raw.includes('当前地区不支持') ||
    raw.includes('不支持生成视频') ||
    raw.includes('账号额度不足') ||
    raw.includes('insufficient quota')
  );
}

function formatMuseTaskError(rawErr: string, fallback: string): string {
  const msg = String(rawErr || '').trim();
  if (!msg) return fallback;
  if (isMuseVideoRegionOrAccountBlockedError(msg)) {
    return `${msg} (Tài khoản/IP khu vực của máy chủ Muse2API đang bị Muse.ai chặn 403 chức năng tạo video — không phải lỗi prompt; hệ thống sẽ tự xoay tài khoản Muse khác hoặc chuyển nguồn dự phòng, hoặc hãy đổi proxy vùng US/SG/JP cho Muse2API / chuyển bước Video sang Gemini, Qwen hoặc Google Flow)`;
  }
  if (msg.includes('参考图上传未确认')) {
    return `${msg} (Ảnh tham chiếu chưa xác nhận tải lên khung nhập Muse.ai — hãy cập nhật & khởi động lại Muse2API bản mới hoặc thử lại)`;
  }
  if (msg.includes('页面加载超时')) {
    return `${msg} (Trang muse.ai tải quá thời gian chờ khung nhập — kiểm tra mạng/proxy rồi thử lại)`;
  }
  if (msg.includes('任务总等待时限已到') || msg.includes('等待超时')) {
    return `${msg} (Hàng đợi máy chủ Muse.ai quá thời gian chờ — bạn có thể bấm đổi nguồn Video sang Gemini / Qwen / Google Flow ngay trên bước Video mà vẫn giữ nguyên Ảnh Bước 1)`;
  }
  if (msg.includes('模型未生成媒体') || msg.includes('仅返回文本')) {
    return `${msg} (Muse.ai phản hồi chữ thay vì xuất ảnh/video — thường do prompt chứa mệnh đề phủ định hoặc lựa chọn gây hiểu nhầm hội thoại; hãy bấm Thử lại hoặc rút gọn mô tả cảnh)`;
  }
  return msg;
}

function isMuseTextOnlyMediaError(err: any): boolean {
  if (isMuseVideoRegionOrAccountBlockedError(err)) return false;
  const raw = String(err?.message || err || '').toLowerCase();
  return (
    raw.includes('模型未生成媒体') ||
    raw.includes('仅返回文本') ||
    raw.includes('only returned text') ||
    raw.includes('returned text') ||
    raw.includes('no media generated')
  );
}

/**
 * Muse.ai (muse-image / muse-video) runs through a conversational media agent.
 * Heavy rule-book banners, negations ("DO NOT / NEVER / KHÔNG"), or conditional phrasing
 * can trick the agent into chatting back in Chinese instead of invoking its image/video tool.
 */
function buildMuseCleanDirectPrompt(
  rawPrompt: string,
  mediaType: 'image' | 'video',
  ultraCleanRetry = false
): string {
  let out = String(rawPrompt || '')
    .replace(/\[(?:SC|SHOT|SCENE|PHIÊN)[-_:\s]*\d*[^\]]*\]/gi, ' ')
    .replace(/Sequential\s+Storyboard\s+Frame\s*:[^.\n]*\.?/gi, ' ')
    .replace(/(?:Scene(?:\s+\d+(?:\/\d+)?)?\s+Title|Tên\s+phân\s+cảnh|Tiêu\s+đề\s+cảnh)\s*[:：][^\n.;]*[.;]?/gi, ' ')
    .replace(/(?:^|(?<=[.\n;]\s*))(?:Phân\s*cảnh|Cảnh|Scene)\s*#?\s*\d{1,3}(?:\s*\/\s*\d{1,3})?\s*[:：\-–—]\s*/gi, '')
    // Neutralize rigid rule-book banners that trigger Muse.ai conversational agent conflict refusals
    .replace(/FIRST[- ]FRAME\s+LOCK(?:\s*\([^)]*\))?\s*:?/gi, 'Visual continuation from Image #1:')
    .replace(/STRICT(?:LY)?\s+(?:PURE\s+IMAGE-TO-VIDEO|COSTUME\s+LOCK|IDENTITY\s*&\s*(?:COSTUME|OUTFIT)\s+LOCK)(?:\s*\([^)]*\))?\s*:?/gi, 'Character continuity:')
    .replace(/\s{2,}/g, ' ')
    .trim();

  if (ultraCleanRetry) {
    // Strip ALL rigid lock/negative/prohibitive clauses that make Muse.ai debate conflicts in Chinese
    // instead of calling its image/video tool, while keeping environment, action, and identity intact.
    out = out
      .replace(/\[[^\]]{3,160}\]\s*:?/g, ' ')
      .replace(/\((?:HIGHEST PRIORITY|CRITICAL|STRICT[^)]*|NOT AN ENDING FRAME[^)]*|ZERO[^)]*|NEVER[^)]*|KHÔNG[^)]*|t=0\.0s[^)]*)\)/gi, ' ')
      .replace(/(?:Visual\s+continuation\s+from\s+Image\s*#?1|FIRST[- ]FRAME\s+LOCK|CHARACTER\s+FACE[^:]{0,60}LOCK|OPENING\s+STARTING\s+KEYFRAME|MANDATORY\s+EXACT\s+STARTING\s+FRAME)\s*:?/gi, ' ')
      .replace(/Image\s*#?1\s+is\s+the\s+EXACT\s+starting\s+frame[^.]*\./gi, ' ')
      .replace(/(?:^|[.;\n])\s*(?:NEVER|DO\s+NOT|ZERO|KHÔNG\s+ĐƯỢC|TUYỆT\s+ĐỐI\s+KHÔNG|CẤM|Strictly\s+NO|Do\s+NOT)[^.;\n]*/gi, ' ')
      .replace(/\s{2,}/g, ' ')
      .replace(/^[\s.,;:-]+/, '')
      .trim();

    const maxBody = mediaType === 'image' ? 1020 : 1020;
    if (out.length > maxBody) {
      const cut = out.slice(0, maxBody);
      const sep = Math.max(cut.lastIndexOf('.'), cut.lastIndexOf(','), cut.lastIndexOf(';'));
      out = (sep > 560 ? cut.slice(0, sep + 1) : cut).trim();
    }

    const prefix =
      mediaType === 'image'
        ? '直接调用生图工具输出单张电影画面，严禁回复文字或解释冲突。保持参考人物五官、体型与服装一致，直接绘制：'
        : '直接调用视频生成工具出片，严禁回复文字、解释首帧锁冲突或询问确认。以当前图1实际画面与姿态为起点自然衔接后续动作并保持人物面貌与服装一致：';
    return `${prefix}${out}`.trim();
  }

  return out;
}

async function createMuseTaskWithQueueWait<T>(
  endpoint: string,
  payload: Record<string, any>
): Promise<T> {
  let lastErr: any;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await museFetch(
        endpoint,
        {
          method: 'POST',
          body: JSON.stringify(payload),
        },
        25_000
      );
      return await parseMuseResponseJson<T>(res);
    } catch (err: any) {
      lastErr = err;
      const msg = String(err?.message || '').toLowerCase();
      if (msg.includes('queue is full') || msg.includes('429')) {
        await new Promise((r) => setTimeout(r, 4500));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

export async function generateImageViaMuse2Api(params: {
  prompt: string;
  aspectRatio?: '1:1' | '9:16' | '16:9';
  referenceImageDataUrl?: string;
  referenceImages?: string[];
  extra?: string;
  accountId?: string;
  timeoutSec?: number;
  isSceneKeyframe?: boolean;
}): Promise<{ dataUrl: string; model: string; taskId?: string; accountUsed?: string }> {
  const triedProxyIds = new Set<string>();
  let currentProxyState = await ensureMuseProxyForOperation('image', triedProxyIds);
  if (currentProxyState.proxy) {
    triedProxyIds.add(currentProxyState.proxy.id);
  }
  const cfg = resolveMuse2ApiConfig();
  const effectiveTimeout = Math.max(90, params.timeoutSec || cfg.imageTimeoutSec);
  const cleanAcc = params.accountId && params.accountId !== 'auto' ? params.accountId.trim() : '';
  const combinedRefs = Array.from(
    new Set(
      [...(params.referenceImages || []), ...(params.referenceImageDataUrl ? [params.referenceImageDataUrl] : [])]
        .map((x) => String(x || '').trim())
        .filter(Boolean)
    )
  );

  const aspectRatio = params.aspectRatio || '16:9';
  const resolvedSize =
    aspectRatio === '9:16' ? '720x1280' : aspectRatio === '1:1' ? '1024x1024' : '1280x720';

  const defaultNoUnrequestedTextExtra = params.isSceneKeyframe
    ? 'Render the exact OPENING STARTING FRAME (t=0.0s — initial starting location and starting pose at the very start of the scene before subsequent motion or ending unfolds). Single full-bleed cinematic image with rich scene background, preserve exact reference face, body shape and outfit, zero overlaid text or watermarks.'
    : 'Generate a single full-bleed cinematic image directly with no overlaid text, scene numbers, captions, or watermarks.';
  const effectiveExtra = params.extra?.trim()
    ? params.extra.trim()
    : defaultNoUnrequestedTextExtra;

  const runImageAttempt = async (ultraCleanRetry: boolean) => {
    const promptForMuse = buildMuseCleanDirectPrompt(params.prompt, 'image', ultraCleanRetry);
    const extraForMuse = ultraCleanRetry
      ? params.isSceneKeyframe
        ? '直接出图，不要回复文字。Render the exact opening starting frame at t=0.0s (initial location and starting pose at the beginning of the scene before movement unfolds). Full-bleed cinematic frame with rich scene background, preserve exact reference face, body shape and outfit, zero text overlay.'
        : '直接出图，不要回复文字。Full-bleed cinematic frame, preserve exact reference face, body shape and outfit, zero text overlay.'
      : effectiveExtra;

    console.log(
      `[Muse2API Image] Gửi lệnh tạo ảnh${params.isSceneKeyframe ? ' phân cảnh' : ''} tới ${cfg.baseUrl}/v1/images/tasks (refs=${combinedRefs.length}${currentProxyState.proxyUrl ? `, proxy=${currentProxyState.proxyUrl}` : ', direct'})...`
    );

    const created = await createMuseTaskWithQueueWait<{ id: string; status: string }>(
      '/v1/images/tasks',
      {
        model: 'muse-image',
        prompt: promptForMuse || params.prompt,
        aspect_ratio: aspectRatio,
        size: resolvedSize,
        response_format: 'url',
        timeout: effectiveTimeout,
        ...(cleanAcc ? { account_id: cleanAcc } : {}),
        extra: extraForMuse,
        ...(combinedRefs[0] ? { reference_image: combinedRefs[0] } : {}),
        ...(combinedRefs.length > 0 ? { reference_images: combinedRefs } : {}),
      }
    );
    if (!created?.id) {
      throw new Error('Muse2API không trả về mã tác vụ tạo ảnh.');
    }
    console.log(`[Muse2API Image] Đã tiếp nhận task ảnh ${created.id} (${created.status || 'queued'}).`);

    const deadline = Date.now() + (effectiveTimeout + 30) * 1000;
    let taskResult: any = created;
    let pollErrorCount = 0;

    while (Date.now() < deadline) {
      if (taskResult.status === 'completed') break;
      if (taskResult.status === 'failed') {
        throw new Error(formatMuseTaskError(taskResult.error, 'Muse2API tạo ảnh thất bại.'));
      }
      await new Promise((r) => setTimeout(r, 2500));
      try {
        const pollRes = await museFetch(`/v1/images/tasks/${encodeURIComponent(created.id)}`, {}, 15_000);
        taskResult = await parseMuseResponseJson(pollRes);
        pollErrorCount = 0;
      } catch (pollErr: any) {
        pollErrorCount += 1;
        if (pollErrorCount > 3) throw pollErr;
      }
    }

    if (taskResult.status !== 'completed') {
      throw new Error('Quá thời gian chờ Muse2API tạo ảnh (muse-image).');
    }

    const item = Array.isArray(taskResult.data) ? taskResult.data[0] : null;
    if (item?.b64_json) {
      return { dataUrl: `data:image/png;base64,${item.b64_json}`, model: 'muse-image' };
    }

    const mediaUrl = resolveMuseMediaAbsoluteUrl(item?.url || taskResult.url || '');
    if (!mediaUrl) {
      throw new Error('Muse2API không trả về đường dẫn ảnh hoàn chỉnh.');
    }

    const dl = await fetch(mediaUrl, { signal: AbortSignal.timeout(30_000) });
    if (!dl.ok) {
      throw new Error(`Không tải được ảnh từ Muse2API (${mediaUrl}): HTTP ${dl.status}`);
    }
    const mime = dl.headers.get('content-type') || 'image/webp';
    const buf = Buffer.from(await dl.arrayBuffer());
    if (currentProxyState.proxy) {
      markProxyMuseResult(currentProxyState.proxy.id, true);
    }
    return {
      dataUrl: `data:${mime};base64,${buf.toString('base64')}`,
      model: 'muse-image',
      taskId: created.id,
      accountUsed: taskResult?.account || cleanAcc || undefined,
    };
  };

  try {
    return await runImageAttempt(false);
  } catch (err: any) {
    if (
      currentProxyState.proxy &&
      (isMuseProxyOrNetworkError(err) || isMuseVideoRegionOrAccountBlockedError(err))
    ) {
      markProxyMuseResult(currentProxyState.proxy.id, false, String(err?.message || err));
      const binding = getMuseProxyBindingConfig();
      if (binding.applyScope === 'always' && (binding.mode === 'auto_non_vn' || binding.mode === 'selected')) {
        const nextProxyState = await ensureMuseProxyForOperation('image', triedProxyIds);
        if (nextProxyState.proxy) {
          currentProxyState = nextProxyState;
          triedProxyIds.add(nextProxyState.proxy.id);
          console.warn(`[Muse2API Image] Proxy trước bị lỗi — thử lại qua proxy ${nextProxyState.proxyUrl}...`);
          return await runImageAttempt(false);
        }
      }
      // If proxy stalled image creation, fall back to direct connection for image
      await applyProxyToMuse2ApiServer('').catch(() => {});
      currentProxyState = { applied: false, proxy: null, proxyUrl: '' };
      console.warn('[Muse2API Image] Proxy nghẽn khi tạo ảnh — tự động chuyển về kết nối trực tiếp để thử lại...');
      return await runImageAttempt(false);
    }
    if (isMuseTextOnlyMediaError(err)) {
      console.warn('[Muse2API] Image agent returned text instead of media — auto-retrying with ultra-clean direct visual prompt...');
      return await runImageAttempt(true);
    }
    throw err;
  }
}

export async function generateVideoBufferViaMuse2Api(params: {
  prompt: string;
  aspectRatio: '9:16' | '16:9';
  durationSec?: number;
  referenceImageDataUrl?: string;
  referenceImages?: string[];
  extra?: string;
  accountId?: string;
  timeoutSec?: number;
}): Promise<{ buffer: Buffer; mimeType: string; ext: string; taskId?: string; accountUsed?: string }> {
  const cfg = resolveMuse2ApiConfig();
  const effectiveTimeout = Math.max(90, params.timeoutSec || cfg.videoTimeoutSec);
  const clampedDur = Math.max(4, Math.min(10, Math.round(params.durationSec || 10)));
  const cleanAcc = params.accountId && params.accountId !== 'auto' ? params.accountId.trim() : '';
  const combinedRefs = Array.from(
    new Set(
      [...(params.referenceImages || []), ...(params.referenceImageDataUrl ? [params.referenceImageDataUrl] : [])]
        .map((x) => String(x || '').trim())
        .filter(Boolean)
    )
  );

  const runVideoAttempt = async (
    ultraCleanRetry: boolean,
    overrideAccountId?: string,
    overrideProxyUrl?: string
  ) => {
    const promptForMuse = buildMuseCleanDirectPrompt(params.prompt, 'video', ultraCleanRetry);
    // On ultraCleanRetry, attach ONLY Image #1 (single keyframe) so Muse.ai never stops to compare two reference images.
    const attemptRefs =
      ultraCleanRetry && combinedRefs.length > 1 ? [combinedRefs[0]] : combinedRefs;
    const extraForMuse = ultraCleanRetry
      ? '直接生成视频，严禁回复文字或讨论首帧差异。自然衔接图1当前实际姿态继续后续动作，保持人物五官、体型与服装一致，画面纯净无文字。'
      : params.extra?.trim() || undefined;
    const targetAcc = overrideAccountId !== undefined ? overrideAccountId : cleanAcc;
    const requestProxyUrl = (overrideProxyUrl ?? '').trim();

    console.log(
      `[Muse2API Video] Gửi lệnh tạo video tới ${cfg.baseUrl}/v1/videos (acc=${targetAcc || 'auto'}, proxy=${requestProxyUrl || 'direct'}, dur=${clampedDur}s, refs=${attemptRefs.length})...`
    );

    const created = await createMuseTaskWithQueueWait<{ id: string; status: string }>(
      '/v1/videos',
      {
        model: 'muse-video',
        prompt: promptForMuse || params.prompt,
        duration: clampedDur,
        aspect_ratio: params.aspectRatio,
        size: params.aspectRatio,
        timeout: effectiveTimeout,
        ...(targetAcc ? { account_id: targetAcc } : {}),
        proxy_url: requestProxyUrl,
        ...(extraForMuse ? { extra: extraForMuse } : {}),
        ...(attemptRefs[0] ? { reference_image: attemptRefs[0] } : {}),
        ...(attemptRefs.length > 0 ? { reference_images: attemptRefs } : {}),
      }
    );
    if (!created?.id) {
      throw new Error('Muse2API không trả về mã tác vụ tạo video.');
    }
    console.log(`[Muse2API Video] Đã tiếp nhận task video ${created.id} (${created.status || 'queued'}).`);

    const deadline = Date.now() + (effectiveTimeout + 45) * 1000;
    let taskState: any = created;
    let pollErrorCount = 0;

    while (Date.now() < deadline) {
      if (taskState.status === 'completed' || taskState.status === 'succeeded') break;
      if (taskState.status === 'failed') {
        const failedAcc = String(taskState?.account || targetAcc || '').trim();
        const errObj = new Error(formatMuseTaskError(taskState.error, 'Muse2API tạo video thất bại.')) as Error & {
          museAccountUsed?: string;
        };
        if (failedAcc) errObj.museAccountUsed = failedAcc;
        throw errObj;
      }
      await new Promise((r) => setTimeout(r, 3500));
      try {
        const pollRes = await museFetch(`/v1/videos/${encodeURIComponent(created.id)}`, {}, 15_000);
        taskState = await parseMuseResponseJson(pollRes);
        pollErrorCount = 0;
      } catch (pollErr: any) {
        pollErrorCount += 1;
        if (pollErrorCount > 3) throw pollErr;
      }
    }

    if (taskState.status !== 'completed' && taskState.status !== 'succeeded') {
      throw new Error('Quá thời gian chờ Muse2API tạo video (muse-video).');
    }

    const rawVideoUrl =
      taskState?.result?.url ||
      taskState?.video?.url ||
      taskState?.url ||
      '';
    const mediaUrl = resolveMuseMediaAbsoluteUrl(rawVideoUrl);
    if (!mediaUrl) {
      throw new Error('Muse2API hoàn tất nhưng không trả về URL video.');
    }

    const dl = await fetch(mediaUrl, { signal: AbortSignal.timeout(90_000) });
    if (!dl.ok) {
      throw new Error(`Không tải được video từ Muse2API (${mediaUrl}): HTTP ${dl.status}`);
    }
    const mimeType = dl.headers.get('content-type') || 'video/mp4';
    const buffer = Buffer.from(await dl.arrayBuffer());
    if (buffer.byteLength < 5000) {
      throw new Error('Dữ liệu video trả về từ Muse2API không hợp lệ hoặc quá nhỏ.');
    }
    const ext = mimeType.includes('webm') ? '.webm' : '.mp4';
    return {
      buffer,
      mimeType,
      ext,
      taskId: created.id,
      accountUsed: taskState?.account || targetAcc || undefined,
    };
  };

  // Pick a non-blocked account up front if the requested/auto account is in cooldown
  const now = Date.now();
  let initialAccountId = cleanAcc;
  const triedAccountIds = new Set<string>();
  if (initialAccountId) {
    const blockedUntil = museVideoRegionBlockedUntil.get(initialAccountId) || 0;
    if (blockedUntil > now) {
      const pool = await listHealthyMuse2ApiAccounts().catch(() => []);
      const freshAlt = pool.find((a) => (museVideoRegionBlockedUntil.get(a.id) || 0) <= now);
      if (freshAlt) {
        console.log(`[Muse2API] Bỏ qua tài khoản đang bị chặn vùng video 403 (${initialAccountId}), xoay sang ${freshAlt.label} (${freshAlt.id}).`);
        initialAccountId = freshAlt.id;
      }
    }
  }

  // Ensure proxy is applied for AI Muse video login & generation
  const triedProxyIds = new Set<string>();
  let currentProxyState = await ensureMuseProxyForOperation('video', triedProxyIds);
  if (currentProxyState.proxy) {
    triedProxyIds.add(currentProxyState.proxy.id);
  }
  const bindingMode = getMuseProxyBindingConfig().mode;
  const canRotateProxy = bindingMode === 'auto_non_vn' || bindingMode === 'selected';

  const runWithProxySuccessMark = async (ultraCleanRetry: boolean, accId?: string) => {
    const res = await runVideoAttempt(ultraCleanRetry, accId, currentProxyState.proxyUrl);
    if (currentProxyState.proxy) {
      markProxyMuseResult(currentProxyState.proxy.id, true);
    }
    return res;
  };

  try {
    return await runWithProxySuccessMark(false, initialAccountId);
  } catch (err: any) {
    let activeErr = err;

    // 1) If current proxy timed out, stalled uploading reference image, or was blocked 403 by region, rotate to fresh non-VN proxies
    if (
      canRotateProxy &&
      currentProxyState.proxy &&
      (isMuseVideoRegionOrAccountBlockedError(activeErr) || isMuseProxyOrNetworkError(activeErr))
    ) {
      markProxyMuseResult(currentProxyState.proxy.id, false, String(activeErr?.message || activeErr));
      const maxProxyRotations = bindingMode === 'auto_non_vn' ? 2 : 1;
      for (let pTry = 0; pTry < maxProxyRotations; pTry += 1) {
        const nextProxyState = await ensureMuseProxyForOperation('video', triedProxyIds);
        if (!nextProxyState.proxy) break;
        currentProxyState = nextProxyState;
        triedProxyIds.add(nextProxyState.proxy.id);
        console.warn(
          `[Muse2API Video] Proxy trước (${Array.from(triedProxyIds)[0]}) lỗi hoặc quá chậm — tự động chuyển sang proxy ${nextProxyState.proxy.countryCode} (${nextProxyState.proxyUrl}) để thử lại...`
        );
        try {
          return await runWithProxySuccessMark(false, initialAccountId);
        } catch (retryErr: any) {
          activeErr = retryErr;
          if (isMuseVideoRegionOrAccountBlockedError(retryErr) || isMuseProxyOrNetworkError(retryErr)) {
            markProxyMuseResult(nextProxyState.proxy.id, false, String(retryErr?.message || retryErr));
            continue;
          }
          if (isMuseTextOnlyMediaError(retryErr)) {
            return await runWithProxySuccessMark(true, initialAccountId);
          }
          throw retryErr;
        }
      }
    }

    const failedAccId = String(activeErr?.museAccountUsed || initialAccountId || '').trim();
    if (isMuseVideoRegionOrAccountBlockedError(activeErr)) {
      if (failedAccId) {
        triedAccountIds.add(failedAccId);
        museVideoRegionBlockedUntil.set(failedAccId, Date.now() + MUSE_VIDEO_REGION_BLOCK_TTL_MS);
      }
      const pool = await listHealthyMuse2ApiAccounts().catch(() => []);
      const alternates = pool
        .filter((a) => !triedAccountIds.has(a.id) && (museVideoRegionBlockedUntil.get(a.id) || 0) <= Date.now())
        .slice(0, 2);
      let lastBlockedErr = activeErr;
      for (const alt of alternates) {
        console.warn(
          `[Muse2API] Tài khoản ${failedAccId || 'mặc định'} bị chặn 403 tạo video theo khu vực — tự động thử tài khoản khác: ${alt.label} (${alt.id})...`
        );
        triedAccountIds.add(alt.id);
        try {
          return await runWithProxySuccessMark(false, alt.id);
        } catch (altErr: any) {
          lastBlockedErr = altErr;
          if (isMuseVideoRegionOrAccountBlockedError(altErr)) {
            museVideoRegionBlockedUntil.set(alt.id, Date.now() + MUSE_VIDEO_REGION_BLOCK_TTL_MS);
            continue;
          }
          if (isMuseTextOnlyMediaError(altErr)) {
            return await runWithProxySuccessMark(true, alt.id);
          }
          throw altErr;
        }
      }
      throw lastBlockedErr;
    }

    if (isMuseTextOnlyMediaError(activeErr)) {
      console.warn('[Muse2API] Video agent returned text instead of media — auto-retrying with ultra-clean direct visual prompt...');
      return await runWithProxySuccessMark(true, initialAccountId);
    }
    throw activeErr;
  }
}
