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
  huggingFace: {
    spaceId: string;
    resolutionChoice: 'Low Res' | 'High Res';
    tokens: string[];
  };
  externalV2V: {
    preset: ExternalV2VPresetId;
    endpointUrl: string;
    authHeaderName: string;
    apiKey: string;
  };
  dashscopeApiKeyOverride: string;
  updatedAt?: number;
}

export const DEFAULT_HF_ZEROGPU_SPACE = 'alexnasa/Wan2.2-Animate-ZEROGPU';

export function assertValidHfSpaceId(raw: string): string {
  const clean = String(raw || '').trim();
  if (!/^[a-zA-Z0-9._-]{1,64}\/[a-zA-Z0-9._-]{1,96}$/.test(clean)) {
    throw new Error('Mã Hugging Face Space không hợp lệ (định dạng đúng: owner/space-name).');
  }
  return clean;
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
    huggingFace: {
      spaceId: DEFAULT_HF_ZEROGPU_SPACE,
      resolutionChoice: 'Low Res',
      tokens: [],
    },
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
    let hfSpace = base.huggingFace.spaceId;
    try {
      if (parsed.huggingFace?.spaceId) {
        hfSpace = assertValidHfSpaceId(parsed.huggingFace.spaceId);
      }
    } catch {
      hfSpace = base.huggingFace.spaceId;
    }
    const rawTokens = Array.isArray(parsed.huggingFace?.tokens)
      ? parsed.huggingFace!.tokens.map((t) => String(t || '').trim()).filter(Boolean)
      : [];
    return {
      version: 1,
      huggingFace: {
        spaceId: hfSpace,
        resolutionChoice: parsed.huggingFace?.resolutionChoice === 'High Res' ? 'High Res' : 'Low Res',
        tokens: Array.from(new Set(rawTokens)).slice(0, 20),
      },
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

export function getHuggingFaceRuntimeSettings(): {
  spaceId: string;
  resolutionChoice: 'Low Res' | 'High Res';
  tokens: string[];
} {
  const envTok = String(process.env.HF_TOKEN || '').trim();
  const merged = Array.from(
    new Set([
      ...(cachedConfig.huggingFace?.tokens || []),
      ...(envTok ? [envTok] : []),
    ].filter(Boolean))
  );
  return {
    spaceId: cachedConfig.huggingFace?.spaceId || DEFAULT_HF_ZEROGPU_SPACE,
    resolutionChoice: cachedConfig.huggingFace?.resolutionChoice === 'High Res' ? 'High Res' : 'Low Res',
    tokens: merged,
  };
}

export function getMotionTransferPublicConfig(): MotionTransferConfigPublic {
  const envDash = String(process.env.DASHSCOPE_API_KEY || '').trim();
  const uiDash = String(cachedConfig.dashscopeApiKeyOverride || '').trim();
  const activeDash = envDash || uiDash;
  const hfRuntime = getHuggingFaceRuntimeSettings();
  return {
    huggingFace: {
      spaceId: hfRuntime.spaceId,
      resolutionChoice: hfRuntime.resolutionChoice,
      hasTokens: hfRuntime.tokens.length > 0,
      tokenCount: hfRuntime.tokens.length,
      maskedTokens: hfRuntime.tokens.map((t) => maskSecretValue(t)),
    },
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
  hfSpaceId?: string;
  hfResolutionChoice?: 'Low Res' | 'High Res';
  hfTokensAdd?: string | string[];
  clearHfTokens?: boolean;
  removeHfTokenIndex?: number;
  externalPreset?: ExternalV2VPresetId;
  externalEndpointUrl?: string;
  externalAuthHeaderName?: string;
  externalApiKey?: string;
  clearExternalApiKey?: boolean;
  dashscopeApiKey?: string;
  clearDashscopeApiKey?: boolean;
}): MotionTransferConfigPublic {
  if (!cachedConfig.huggingFace) {
    cachedConfig.huggingFace = {
      spaceId: DEFAULT_HF_ZEROGPU_SPACE,
      resolutionChoice: 'Low Res',
      tokens: [],
    };
  }
  if (typeof patch.hfSpaceId === 'string' && patch.hfSpaceId.trim()) {
    cachedConfig.huggingFace.spaceId = assertValidHfSpaceId(patch.hfSpaceId);
  }
  if (patch.hfResolutionChoice === 'Low Res' || patch.hfResolutionChoice === 'High Res') {
    cachedConfig.huggingFace.resolutionChoice = patch.hfResolutionChoice;
  }
  if (patch.clearHfTokens) {
    cachedConfig.huggingFace.tokens = [];
  } else if (
    typeof patch.removeHfTokenIndex === 'number' &&
    Number.isInteger(patch.removeHfTokenIndex) &&
    patch.removeHfTokenIndex >= 0 &&
    patch.removeHfTokenIndex < cachedConfig.huggingFace.tokens.length
  ) {
    cachedConfig.huggingFace.tokens.splice(patch.removeHfTokenIndex, 1);
  }
  const rawTokensInput = Array.isArray(patch.hfTokensAdd)
    ? patch.hfTokensAdd.join('\n')
    : typeof patch.hfTokensAdd === 'string'
    ? patch.hfTokensAdd
    : '';
  if (rawTokensInput.trim()) {
    const splitTokens = rawTokensInput
      .split(/[\r\n,;]+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 6);
    cachedConfig.huggingFace.tokens = Array.from(
      new Set([...cachedConfig.huggingFace.tokens, ...splitTokens])
    ).slice(0, 20);
  }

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

export async function testHuggingFaceSpaceConnection(spaceIdOverride?: string): Promise<{
  ok: boolean;
  spaceId: string;
  stage?: string;
  hardware?: string;
  host?: string;
  endpoints?: string[];
  latencyMs: number;
  message: string;
}> {
  const spaceId = assertValidHfSpaceId(spaceIdOverride || getHuggingFaceRuntimeSettings().spaceId);
  const startedAt = Date.now();
  try {
    const metaRes = await fetch(`https://huggingface.co/api/spaces/${spaceId}`, {
      signal: AbortSignal.timeout(10_000),
    });
    if (!metaRes.ok) {
      throw new Error(`Hugging Face trả về HTTP ${metaRes.status} cho Space ${spaceId}.`);
    }
    const meta = (await metaRes.json()) as any;
    const stage = String(meta?.runtime?.stage || 'UNKNOWN');
    const hardware = String(meta?.runtime?.hardware?.current || 'unknown');
    const host = String(meta?.host || '').trim();
    let endpoints: string[] = [];
    if (host && host.startsWith('https://')) {
      const infoRes = await fetch(`${host.replace(/\/+$/, '')}/gradio_api/info`, {
        signal: AbortSignal.timeout(10_000),
      }).catch(() => null);
      if (infoRes?.ok) {
        const infoJson = (await infoRes.json().catch(() => ({}))) as any;
        endpoints = Object.keys(infoJson?.named_endpoints || {});
      }
    }
    const latencyMs = Math.max(1, Date.now() - startedAt);
    const ready = stage === 'RUNNING' && endpoints.length > 0;
    return {
      ok: ready,
      spaceId,
      stage,
      hardware,
      host,
      endpoints,
      latencyMs,
      message: ready
        ? `Space ${spaceId} đang RUNNING (${hardware}) · Endpoints: ${endpoints.join(', ')} (${latencyMs}ms).`
        : `Space ${spaceId} hiện ở trạng thái "${stage}" (${hardware}). Hãy thử đổi sang Space RUNNING hoặc đánh thức trên Hugging Face.`,
    };
  } catch (err: any) {
    const latencyMs = Math.max(1, Date.now() - startedAt);
    return {
      ok: false,
      spaceId,
      latencyMs,
      message: `Không kiểm tra được Hugging Face Space ${spaceId}: ${String(err?.message || err).slice(0, 160)}`,
    };
  }
}

export async function testExternalV2VEndpoint(endpointOverride?: string): Promise<{
  ok: boolean;
  statusCode?: number;
  latencyMs: number;
  isComfyUi?: boolean;
  gpuSummary?: string;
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
    // Also probe ComfyUI /system_stats on origin to report local GPU & VRAM automatically
    const statsRes = await fetch(`${safeUrl.origin}/system_stats`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(6000),
    }).catch(() => null);
    if (statsRes?.ok) {
      const statsJson = (await statsRes.json().catch(() => null)) as any;
      if (statsJson?.devices || statsJson?.system) {
        const latencyMs = Math.max(1, Date.now() - startedAt);
        const firstDev = Array.isArray(statsJson.devices) ? statsJson.devices[0] : undefined;
        const vramGb = firstDev?.vram_total
          ? `${(Number(firstDev.vram_total) / (1024 * 1024 * 1024)).toFixed(1)} GB VRAM`
          : '';
        const gpuSummary = firstDev?.name ? `${firstDev.name}${vramGb ? ` · ${vramGb}` : ''}` : 'ComfyUI Ready';
        return {
          ok: true,
          statusCode: statsRes.status,
          latencyMs,
          isComfyUi: true,
          gpuSummary,
          message: `Đã kết nối ComfyUI cục bộ (${gpuSummary}) trong ${latencyMs}ms — sẵn sàng chạy Wan2.2-Animate Local!`,
        };
      }
    }

    const res = await fetch(safeUrl.toString(), {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(12_000),
    });
    const latencyMs = Math.max(1, Date.now() - startedAt);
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

export function buildComfyUiWanAnimateWorkflowTemplate(): Record<string, any> {
  return {
    _comment:
      'GaConPro V1.0 — ComfyUI Local API Workflow template cho Wan2.2-Animate-14B (yêu cầu ComfyUI + ComfyUI-WanVideoWrapper + VideoHelperSuite + GPU RTX >= 12GB VRAM)',
    '1': {
      class_type: 'VHS_LoadVideo',
      inputs: {
        video: 'source_segment.mp4',
        force_rate: 24,
        frame_load_cap: 120,
        skip_first_frames: 0,
        select_every_nth: 1,
      },
    },
    '2': {
      class_type: 'LoadImage',
      inputs: {
        image: 'replaced_character_keyframe.png',
      },
    },
    '3': {
      class_type: 'WanVideoModelLoader',
      inputs: {
        model: 'Wan2_2-Animate-14B-fp8_e4m3fn_scaled_KJ.safetensors',
        base_precision: 'bf16',
        quantization: 'fp8_e4m3fn',
        load_device: 'offload_device',
        attention_mode: 'sdpa',
      },
    },
    '4': {
      class_type: 'WanVideoAnimateEmbeds',
      inputs: {
        width: 832,
        height: 480,
        num_frames: 81,
        force_offload: true,
        frame_window_size: 77,
        colormatch: 'mkl',
        pose_strength: 1.0,
        face_strength: 1.0,
        ref_images: ['2', 0],
        pose_images: ['1', 0],
        bg_images: ['1', 0],
      },
    },
    '5': {
      class_type: 'WanVideoSampler',
      inputs: {
        model: ['3', 0],
        image_embeds: ['4', 0],
        steps: 6,
        cfg: 1.0,
        shift: 5.0,
        seed: 42,
        scheduler: 'dpm++_sde',
        riflex_freq_index: 0,
      },
    },
    '6': {
      class_type: 'WanVideoDecode',
      inputs: {
        vae: ['7', 0],
        samples: ['5', 0],
        enable_vae_tiling: true,
      },
    },
    '7': {
      class_type: 'WanVideoVAELoader',
      inputs: {
        model_name: 'wan_2.1_vae.safetensors',
        precision: 'bf16',
      },
    },
    '8': {
      class_type: 'VHS_VideoCombine',
      inputs: {
        frame_rate: 24,
        loop_count: 0,
        filename_prefix: 'gaconpro_wan_animate',
        format: 'video/h264-mp4',
        save_output: true,
        images: ['6', 0],
      },
    },
  };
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
