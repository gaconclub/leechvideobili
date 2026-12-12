import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import type {
  ExternalV2VPresetId,
  MotionCvInstallState,
  MotionTransferConfigPublic,
} from '../src/types/motionTransfer';

const CONFIG_FILE = path.join(process.cwd(), 'data', 'motion_transfer_config.json');

interface PersistedMotionTransferConfig {
  version: 1;
  externalV2V: {
    preset: ExternalV2VPresetId;
    endpointUrl: string;
    authHeaderName: string;
    apiKey: string;
  };
  dashscopeApiKeyOverride: string;
  updatedAt?: number;
}

function ensureDataDir(): void {
  const dir = path.dirname(CONFIG_FILE);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

export function maskSecretValue(secret?: string): string {
  const s = String(secret || '').trim();
  if (!s) return 'Chưa thiết lập';
  if (s.length <= 10) return `${s.slice(0, 2)}***${s.slice(-2)}`;
  return `${s.slice(0, 5)}••••••${s.slice(-4)}`;
}

export function assertSafeV2VUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error('URL External V2V API không hợp lệ.');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('External V2V API chỉ hỗ trợ giao thức http:// hoặc https://.');
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === '169.254.169.254' ||
    host === 'metadata.google.internal' ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host)
  ) {
    throw new Error('Từ chối URL mạng nội bộ / metadata bị chặn (SSRF protection).');
  }
  if ((host === '127.0.0.1' || host === 'localhost') && parsed.protocol !== 'http:') {
    throw new Error('Endpoint cục bộ chỉ hỗ trợ http://127.0.0.1:<port> hoặc http://localhost:<port>.');
  }
  return parsed;
}

function defaultConfig(): PersistedMotionTransferConfig {
  return {
    version: 1,
    externalV2V: {
      preset: 'comfyui_local',
      endpointUrl: '',
      authHeaderName: 'Authorization',
      apiKey: '',
    },
    dashscopeApiKeyOverride: '',
  };
}

function loadRawConfig(): PersistedMotionTransferConfig {
  try {
    ensureDataDir();
    if (!fs.existsSync(CONFIG_FILE)) return defaultConfig();
    const parsed = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) as Partial<PersistedMotionTransferConfig>;
    const base = defaultConfig();
    return {
      version: 1,
      externalV2V: {
        preset: parsed.externalV2V?.preset || base.externalV2V.preset,
        endpointUrl: String(parsed.externalV2V?.endpointUrl || ''),
        authHeaderName: String(parsed.externalV2V?.authHeaderName || 'Authorization'),
        apiKey: String(parsed.externalV2V?.apiKey || ''),
      },
      dashscopeApiKeyOverride: String(parsed.dashscopeApiKeyOverride || ''),
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : undefined,
    };
  } catch {
    return defaultConfig();
  }
}

let cachedConfig: PersistedMotionTransferConfig = loadRawConfig();

function saveRawConfig(): void {
  ensureDataDir();
  cachedConfig.updatedAt = Date.now();
  const tmp = `${CONFIG_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cachedConfig, null, 2), 'utf8');
  fs.renameSync(tmp, CONFIG_FILE);
}

export function getPersistedDashscopeKeyOverride(): string {
  return String(cachedConfig.dashscopeApiKeyOverride || '').trim();
}

export function getExternalV2VRuntimeSettings(): {
  preset: ExternalV2VPresetId;
  endpointUrl: string;
  authHeaderName: string;
  apiKey: string;
} {
  return { ...cachedConfig.externalV2V };
}

export function getMotionTransferPublicConfig(): MotionTransferConfigPublic {
  const envDash = String(process.env.DASHSCOPE_API_KEY || '').trim();
  const uiDash = String(cachedConfig.dashscopeApiKeyOverride || '').trim();
  const activeDash = envDash || uiDash;
  return {
    externalV2V: {
      preset: cachedConfig.externalV2V.preset,
      endpointUrl: cachedConfig.externalV2V.endpointUrl,
      authHeaderName: cachedConfig.externalV2V.authHeaderName || 'Authorization',
      hasApiKey: Boolean(cachedConfig.externalV2V.apiKey.trim()),
      maskedApiKey: maskSecretValue(cachedConfig.externalV2V.apiKey),
    },
    dashscope: {
      hasKey: Boolean(activeDash),
      maskedKey: maskSecretValue(activeDash),
      source: envDash ? 'env' : uiDash ? 'ui_saved' : 'none',
    },
    updatedAt: cachedConfig.updatedAt,
  };
}

export function updateMotionTransferConfig(patch: {
  externalPreset?: ExternalV2VPresetId;
  externalEndpointUrl?: string;
  externalAuthHeaderName?: string;
  externalApiKey?: string;
  clearExternalApiKey?: boolean;
  dashscopeApiKey?: string;
  clearDashscopeApiKey?: boolean;
}): MotionTransferConfigPublic {
  if (
    patch.externalPreset === 'comfyui_local' ||
    patch.externalPreset === 'fal_wan_v2v' ||
    patch.externalPreset === 'kling_motion' ||
    patch.externalPreset === 'runway_gen4' ||
    patch.externalPreset === 'custom'
  ) {
    cachedConfig.externalV2V.preset = patch.externalPreset;
  }

  if (typeof patch.externalEndpointUrl === 'string') {
    const trimmed = patch.externalEndpointUrl.trim();
    if (trimmed) {
      assertSafeV2VUrl(trimmed);
    }
    cachedConfig.externalV2V.endpointUrl = trimmed;
  }

  if (typeof patch.externalAuthHeaderName === 'string') {
    const cleanHeader = patch.externalAuthHeaderName.trim().replace(/[^a-zA-Z0-9-]/g, '');
    cachedConfig.externalV2V.authHeaderName = cleanHeader || 'Authorization';
  }

  if (patch.clearExternalApiKey) {
    cachedConfig.externalV2V.apiKey = '';
  } else if (typeof patch.externalApiKey === 'string' && patch.externalApiKey.trim()) {
    cachedConfig.externalV2V.apiKey = patch.externalApiKey.trim();
  }

  if (patch.clearDashscopeApiKey) {
    cachedConfig.dashscopeApiKeyOverride = '';
  } else if (typeof patch.dashscopeApiKey === 'string' && patch.dashscopeApiKey.trim()) {
    cachedConfig.dashscopeApiKeyOverride = patch.dashscopeApiKey.trim();
  }

  saveRawConfig();
  return getMotionTransferPublicConfig();
}

export async function testExternalV2VEndpoint(endpointOverride?: string): Promise<{
  ok: boolean;
  statusCode?: number;
  latencyMs: number;
  message: string;
}> {
  const target = (endpointOverride || cachedConfig.externalV2V.endpointUrl || '').trim();
  if (!target) {
    return { ok: false, latencyMs: 0, message: 'Chưa nhập URL External V2V API.' };
  }
  const safeUrl = assertSafeV2VUrl(target);
  const headers: Record<string, string> = { Accept: 'application/json' };
  const apiKey = cachedConfig.externalV2V.apiKey.trim();
  const headerName = cachedConfig.externalV2V.authHeaderName || 'Authorization';
  if (apiKey) {
    headers[headerName] =
      headerName.toLowerCase() === 'authorization' && !/^bearer\s+/i.test(apiKey)
        ? `Bearer ${apiKey}`
        : apiKey;
  }
  const startedAt = Date.now();
  try {
    const res = await fetch(safeUrl.toString(), {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(12_000),
    });
    const latencyMs = Math.max(1, Date.now() - startedAt);
    // Many POST-only V2V endpoints return 405 Method Not Allowed or 404 on GET, which still proves reachability
    const reachable = res.status < 500;
    return {
      ok: reachable,
      statusCode: res.status,
      latencyMs,
      message: reachable
        ? `Endpoint phản hồi HTTP ${res.status} (${latencyMs}ms) — đã thông mạng tới worker V2V.`
        : `Endpoint trả về lỗi máy chủ HTTP ${res.status} (${latencyMs}ms).`,
    };
  } catch (err: any) {
    const latencyMs = Math.max(1, Date.now() - startedAt);
    return {
      ok: false,
      latencyMs,
      message: `Không kết nối được tới ${safeUrl.origin}: ${String(err?.message || err).slice(0, 160)}`,
    };
  }
}

// =========================================================================
// ONE-CLICK PYTHON CV PACKAGES INSTALLER (ALLOWLISTED ONLY)
// =========================================================================
const ALLOWED_CV_BUNDLES: Record<'core_cv' | 'face_id', { label: string; packages: string[] }> = {
  core_cv: {
    label: 'OpenCV + MediaPipe + NumPy + Pillow',
    packages: ['opencv-python', 'mediapipe', 'numpy', 'Pillow'],
  },
  face_id: {
    label: 'InsightFace + ONNXRuntime',
    packages: ['insightface', 'onnxruntime'],
  },
};

let cvInstallState: MotionCvInstallState = {
  running: false,
  bundle: null,
  progress: 0,
  message: 'Sẵn sàng cài đặt.',
  logs: [],
};

export function getMotionCvInstallState(): MotionCvInstallState {
  return { ...cvInstallState, logs: [...cvInstallState.logs] };
}

function spawnSimple(
  bin: string,
  args: string[],
  timeoutMs: number,
  onLog?: (line: string) => void
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(bin, args, {
      cwd: process.cwd(),
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
      reject(new Error(`Quá thời gian cài đặt (${Math.round(timeoutMs / 1000)}s).`));
    }, timeoutMs);

    const pushLines = (txt: string) => {
      for (const l of txt.split(/\r?\n/)) {
        const clean = l.trim();
        if (clean) onLog?.(clean);
      }
    };

    proc.stdout.on('data', (c) => {
      const s = c.toString();
      stdout += s;
      pushLines(s);
    });
    proc.stderr.on('data', (c) => {
      const s = c.toString();
      stderr += s;
      pushLines(s);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function resolveTargetPythonForVenv(): Promise<{ cmd: string; prefixArgs: string[] }> {
  const isWin = process.platform === 'win32';
  const venvDir = path.join(process.cwd(), '.venv-vieneu');
  const venvPy = path.join(
    venvDir,
    isWin ? path.join('Scripts', 'python.exe') : path.join('bin', 'python')
  );
  if (fs.existsSync(venvPy)) {
    return { cmd: venvPy, prefixArgs: [] };
  }

  const baseCandidates: { cmd: string; prefixArgs: string[] }[] = isWin
    ? [
        { cmd: 'py', prefixArgs: ['-3.11'] },
        { cmd: 'py', prefixArgs: ['-3.12'] },
        { cmd: 'py', prefixArgs: ['-3'] },
        { cmd: 'python', prefixArgs: [] },
        { cmd: 'python3', prefixArgs: [] },
      ]
    : [
        { cmd: 'python3', prefixArgs: [] },
        { cmd: 'python', prefixArgs: [] },
      ];

  let foundBase: { cmd: string; prefixArgs: string[] } | null = null;
  for (const cand of baseCandidates) {
    try {
      const r = await spawnSimple(cand.cmd, [...cand.prefixArgs, '--version'], 6000);
      if (r.code === 0) {
        foundBase = cand;
        break;
      }
    } catch {
      // try next
    }
  }
  if (!foundBase) {
    throw new Error('Không tìm thấy Python 3.10–3.12 trên máy. Vui lòng cài Python 3 trước khi cài thư viện CV.');
  }

  const mk = await spawnSimple(foundBase.cmd, [...foundBase.prefixArgs, '-m', 'venv', venvDir], 120_000);
  if (mk.code === 0 && fs.existsSync(venvPy)) {
    return { cmd: venvPy, prefixArgs: [] };
  }
  return foundBase;
}

export function startMotionCvInstall(
  bundleId: 'core_cv' | 'face_id',
  onFinishedResetCache?: () => void
): MotionCvInstallState {
  if (cvInstallState.running) {
    throw new Error('Hệ thống đang cài đặt gói Python CV, vui lòng chờ hoàn tất.');
  }
  const bundle = ALLOWED_CV_BUNDLES[bundleId];
  if (!bundle) {
    throw new Error('Gói cài đặt không hợp lệ.');
  }

  cvInstallState = {
    running: true,
    bundle: bundleId,
    progress: 8,
    message: `Đang chuẩn bị môi trường Python (.venv-vieneu) để cài ${bundle.label}...`,
    logs: [`Bắt đầu cài đặt: ${bundle.packages.join(', ')}`],
    lastError: undefined,
  };

  const appendLog = (line: string) => {
    cvInstallState.logs = [...cvInstallState.logs.slice(-24), line.slice(0, 180)];
  };

  void (async () => {
    try {
      const py = await resolveTargetPythonForVenv();
      cvInstallState.progress = 25;
      cvInstallState.message = `Đang tải & cài đặt ${bundle.label} qua pip (--prefer-binary)...`;

      const res = await spawnSimple(
        py.cmd,
        [...py.prefixArgs, '-m', 'pip', 'install', '--prefer-binary', ...bundle.packages],
        600_000,
        appendLog
      );

      if (res.code !== 0) {
        const errHint = (res.stderr || res.stdout).trim().slice(-260);
        throw new Error(`pip trả về mã lỗi ${res.code}${errHint ? `: ${errHint}` : ''}`);
      }

      onFinishedResetCache?.();
      cvInstallState.running = false;
      cvInstallState.progress = 100;
      cvInstallState.completedAt = Date.now();
      cvInstallState.message = `Đã cài xong ${bundle.label} trên máy!`;
      appendLog(`Hoàn tất cài đặt ${bundle.label}.`);
    } catch (err: any) {
      cvInstallState.running = false;
      cvInstallState.progress = 100;
      cvInstallState.lastError = String(err?.message || 'Cài đặt thư viện CV thất bại.');
      cvInstallState.message = cvInstallState.lastError;
      appendLog(`LỖI: ${cvInstallState.lastError}`);
    }
  })();

  return getMotionCvInstallState();
}
