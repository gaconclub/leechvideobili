import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import type {
  BatchDubLanguage,
  BatchLocalizationConfig,
  LocalAiStatusInfo,
  LocalWhisperModel,
} from '../src/types/bilibili';
import type {
  DetectedSubtitleBox,
  LocalizedDialogueSegment,
  TimedSubtitleWindow,
} from './batchLocalization';
import {
  autoStartLocalMuse2ApiOnServerBoot,
  chatWithMuse2ApiSparkFailover,
  getMuse2ApiStatus,
  getReadyMuseSparkAccounts,
} from './muse2api';
import { hasAnyEnabledGeminiAccount } from './geminiPool';
import {
  buildMuseTrainedPromptBlock,
  geminiAuditAndRescueMuseTranslation,
  geminiPrepareBriefingForMuse,
  getMuseTrainingState,
} from './museTrainer';

const DEFAULT_OLLAMA_URL = 'http://127.0.0.1:11434';

const LANGUAGE_NAME_MAP: Record<BatchDubLanguage, { vi: string; en: string }> = {
  vi: { vi: 'Tiếng Việt', en: 'Vietnamese' },
  en: { vi: 'Tiếng Anh', en: 'English' },
  id: { vi: 'Tiếng Indonesia', en: 'Indonesian (Bahasa Indonesia)' },
  th: { vi: 'Tiếng Thái', en: 'Thai' },
  ja: { vi: 'Tiếng Nhật', en: 'Japanese' },
  ko: { vi: 'Tiếng Hàn', en: 'Korean' },
  es: { vi: 'Tiếng Tây Ban Nha', en: 'Spanish' },
  fr: { vi: 'Tiếng Pháp', en: 'French' },
};

const STYLE_PROMPT_VI: Record<BatchLocalizationConfig['translationStyle'], string> = {
  natural_drama:
    'Văn phong phim ngắn/hội thoại tự nhiên, đời thường, giữ đúng cảm xúc, xưng hô (anh/em/tôi/cậu/mày/tao tùy ngữ cảnh) và tiếng lóng mạng xã hội.',
  energetic_review:
    'Văn phong review phim/kể chuyện TikTok, Shorts cuốn hút, câu ngắn gọn, bắt tai, nhịp nhanh.',
  documentary:
    'Văn phong thuyết minh kiến thức rõ ràng, chuẩn mực, mạch lạc.',
  literal:
    'Dịch trung thành sát nghĩa gốc nhưng vẫn tự nhiên khi đọc lồng tiếng.',
};

// Strict serial mutex so multiple queued downloads NEVER run Whisper / RapidOCR / Ollama concurrently on 16GB RAM
let localAiLockChain: Promise<void> = Promise.resolve();

export async function withLocalAiLock<T>(fn: () => Promise<T>): Promise<T> {
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const prev = localAiLockChain;
  localAiLockChain = prev.then(() => next);
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

export function normalizeOllamaUrl(raw?: string): string {
  const cleaned = String(raw || DEFAULT_OLLAMA_URL)
    .trim()
    .replace(/\/+$/, '');
  if (!cleaned) return DEFAULT_OLLAMA_URL;
  if (/^https?:\/\//i.test(cleaned)) return cleaned;
  return `http://${cleaned}`;
}

function getLocalAsrOcrScriptPath(): string {
  return path.join(process.cwd(), 'scripts', 'local_asr_ocr.py');
}

interface SpawnAsyncOptions {
  hardTimeoutMs?: number;
  inactivityTimeoutMs?: number;
}

function spawnAsync(
  bin: string,
  args: string[],
  timeoutOrOpts: number | SpawnAsyncOptions = 300_000,
  cwd = process.cwd()
): Promise<{ code: number; stdout: string; stderr: string }> {
  const opts: SpawnAsyncOptions =
    typeof timeoutOrOpts === 'number' ? { hardTimeoutMs: timeoutOrOpts } : timeoutOrOpts;
  const hardTimeoutMs = Math.max(5_000, opts.hardTimeoutMs ?? 600_000);
  const inactivityTimeoutMs = opts.inactivityTimeoutMs ?? 0;

  return new Promise((resolve, reject) => {
    const proc = spawn(bin, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let hardTimer: ReturnType<typeof setTimeout> | null = null;
    let inactivityTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanupTimers = () => {
      if (hardTimer) {
        clearTimeout(hardTimer);
        hardTimer = null;
      }
      if (inactivityTimer) {
        clearTimeout(inactivityTimer);
        inactivityTimer = null;
      }
    };

    const failTimeout = (msg: string) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
      reject(new Error(msg));
    };

    const resetInactivityTimer = () => {
      if (inactivityTimeoutMs <= 0) return;
      if (inactivityTimer) clearTimeout(inactivityTimer);
      inactivityTimer = setTimeout(() => {
        failTimeout(`${bin} stalled with no progress for ${Math.round(inactivityTimeoutMs / 1000)}s`);
      }, inactivityTimeoutMs);
    };

    hardTimer = setTimeout(() => {
      failTimeout(`${bin} timed out after ${Math.round(hardTimeoutMs / 1000)}s`);
    }, hardTimeoutMs);
    resetInactivityTimer();

    proc.stdout.on('data', (d) => {
      resetInactivityTimer();
      stdout += d.toString();
      if (stdout.length > 256_000) stdout = stdout.slice(-256_000);
    });
    proc.stderr.on('data', (d) => {
      resetInactivityTimer();
      stderr += d.toString();
      if (stderr.length > 64_000) stderr = stderr.slice(-64_000);
    });
    proc.on('error', (err) => {
      if (!settled) {
        settled = true;
        cleanupTimers();
        reject(err);
      }
    });
    proc.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

function parseLastJson(text: string): any {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (line.startsWith('{') && line.endsWith('}')) {
      try {
        return JSON.parse(line);
      } catch {
        // continue
      }
    }
  }
  const idx = text.lastIndexOf('{');
  if (idx >= 0) {
    try {
      return JSON.parse(text.slice(idx));
    } catch {
      // ignore
    }
  }
  return null;
}

interface PythonCandidate {
  cmd: string;
  prefixArgs: string[];
}

function getPythonCandidates(): PythonCandidate[] {
  const isWin = process.platform === 'win32';
  const venvVieNeuPy = path.join(
    process.cwd(),
    '.venv-vieneu',
    isWin ? path.join('Scripts', 'python.exe') : path.join('bin', 'python')
  );
  const venvLocalPy = path.join(
    process.cwd(),
    '.venv-local-ai',
    isWin ? path.join('Scripts', 'python.exe') : path.join('bin', 'python')
  );

  const list: PythonCandidate[] = [
    { cmd: venvVieNeuPy, prefixArgs: [] },
    { cmd: venvLocalPy, prefixArgs: [] },
  ];

  if (isWin) {
    const localApp = process.env.LOCALAPPDATA || '';
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    for (const ver of ['312', '311', '310']) {
      if (localApp) {
        list.push({
          cmd: path.join(localApp, 'Programs', 'Python', `Python${ver}`, 'python.exe'),
          prefixArgs: [],
        });
      }
      list.push({
        cmd: path.join(programFiles, `Python${ver}`, 'python.exe'),
        prefixArgs: [],
      });
    }
    list.push(
      { cmd: 'py', prefixArgs: ['-3.11'] },
      { cmd: 'py', prefixArgs: ['-3.12'] },
      { cmd: 'py', prefixArgs: ['-3.10'] },
      { cmd: 'py', prefixArgs: ['-3'] },
      { cmd: 'python', prefixArgs: [] },
      { cmd: 'python3', prefixArgs: [] }
    );
  } else {
    list.push({ cmd: 'python3', prefixArgs: [] }, { cmd: 'python', prefixArgs: [] });
  }

  return list;
}

let cachedPyInspect: {
  checkedAt: number;
  py: PythonCandidate | null;
  pythonVersion?: string;
  fasterWhisperInstalled: boolean;
  rapidOcrInstalled: boolean;
} | null = null;

export function resetLocalAiCache(): void {
  cachedPyInspect = null;
}

async function resolveLocalAiPython(forceRefresh = false): Promise<{
  py: PythonCandidate | null;
  pythonVersion?: string;
  fasterWhisperInstalled: boolean;
  rapidOcrInstalled: boolean;
}> {
  if (!forceRefresh && cachedPyInspect && Date.now() - cachedPyInspect.checkedAt < 20_000) {
    return cachedPyInspect;
  }

  const scriptPath = getLocalAsrOcrScriptPath();
  const candidates = getPythonCandidates();
  let firstWorking: {
    py: PythonCandidate;
    pythonVersion?: string;
    fasterWhisperInstalled: boolean;
    rapidOcrInstalled: boolean;
  } | null = null;

  for (const cand of candidates) {
    if ((cand.cmd.includes('/') || cand.cmd.includes('\\')) && !fs.existsSync(cand.cmd)) {
      continue;
    }
    try {
      const res = await spawnAsync(
        cand.cmd,
        [...cand.prefixArgs, scriptPath, '--task', 'check'],
        10_000
      );
      if (res.code !== 0) continue;
      const parsed = parseLastJson(res.stdout);
      if (!parsed?.ok) continue;
      const info = {
        py: cand,
        pythonVersion: String(parsed.pythonVersion || ''),
        fasterWhisperInstalled: Boolean(parsed.fasterWhisper),
        rapidOcrInstalled: Boolean(parsed.rapidOcr),
      };
      if (info.fasterWhisperInstalled && info.rapidOcrInstalled) {
        cachedPyInspect = { checkedAt: Date.now(), ...info };
        return cachedPyInspect;
      }
      if (!firstWorking || (info.fasterWhisperInstalled && !firstWorking.fasterWhisperInstalled)) {
        firstWorking = info;
      }
    } catch {
      // try next candidate
    }
  }

  cachedPyInspect = firstWorking
    ? { checkedAt: Date.now(), ...firstWorking }
    : {
        checkedAt: Date.now(),
        py: null,
        fasterWhisperInstalled: false,
        rapidOcrInstalled: false,
      };
  return cachedPyInspect;
}

export async function queryOllamaModels(ollamaUrl?: string): Promise<{
  reachable: boolean;
  models: string[];
  error?: string;
}> {
  const baseUrl = normalizeOllamaUrl(ollamaUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const res = await fetch(`${baseUrl}/api/tags`, {
      method: 'GET',
      signal: controller.signal,
    });
    if (!res.ok) {
      return { reachable: false, models: [], error: `Ollama HTTP ${res.status}` };
    }
    const data: any = await res.json();
    const models: string[] = Array.isArray(data?.models)
      ? data.models
          .map((m: any) => String(m?.name || m?.model || '').trim())
          .filter(Boolean)
      : [];
    return { reachable: true, models };
  } catch (err: any) {
    return {
      reachable: false,
      models: [],
      error: err?.name === 'AbortError' ? 'Không kết nối được Ollama (timeout)' : String(err?.message || err),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function detectLocalAiStatus(
  ollamaUrl?: string,
  forceRefresh = false
): Promise<LocalAiStatusInfo> {
  const normalizedUrl = normalizeOllamaUrl(ollamaUrl);
  const [pyInfo, ollamaInfo] = await Promise.all([
    resolveLocalAiPython(forceRefresh),
    queryOllamaModels(normalizedUrl),
  ]);

  const lowerModels = ollamaInfo.models.map((m) => m.toLowerCase());
  const hasQwen3b = lowerModels.some((m) => m.startsWith('qwen2.5:3b'));
  const hasQwen7b = lowerModels.some((m) => m.startsWith('qwen2.5:7b'));

  const readyForOffline = Boolean(
    pyInfo.py &&
      pyInfo.fasterWhisperInstalled &&
      ollamaInfo.reachable &&
      ollamaInfo.models.length > 0
  );

  return {
    pythonAvailable: Boolean(pyInfo.py),
    pythonCmd: pyInfo.py ? [pyInfo.py.cmd, ...pyInfo.py.prefixArgs].join(' ') : undefined,
    pythonVersion: pyInfo.pythonVersion,
    fasterWhisperInstalled: pyInfo.fasterWhisperInstalled,
    rapidOcrInstalled: pyInfo.rapidOcrInstalled,
    ollamaUrl: normalizedUrl,
    ollamaReachable: ollamaInfo.reachable,
    ollamaModels: ollamaInfo.models,
    hasQwen3b,
    hasQwen7b,
    readyForOffline,
    error: ollamaInfo.error,
  };
}

export async function installLocalAsrOcrPackages(): Promise<{
  ok: boolean;
  fasterWhisperInstalled: boolean;
  rapidOcrInstalled: boolean;
  message: string;
}> {
  const isWin = process.platform === 'win32';
  // Prefer existing .venv-vieneu so everything shares one clean isolated Python venv
  const venvDir = path.join(process.cwd(), '.venv-vieneu');
  const venvPy = path.join(
    venvDir,
    isWin ? path.join('Scripts', 'python.exe') : path.join('bin', 'python')
  );

  let targetPy: PythonCandidate | null = null;

  if (fs.existsSync(venvPy)) {
    targetPy = { cmd: venvPy, prefixArgs: [] };
  } else {
    const existing = await resolveLocalAiPython(true);
    if (!existing.py) {
      throw new Error(
        'Chưa tìm thấy Python 3.10–3.12 trên máy. Hãy cài Python 3.11 (hoặc bấm cài VieNeu-TTS trước) rồi thử lại.'
      );
    }
    // Create shared .venv-vieneu cleanly
    const mk = await spawnAsync(
      existing.py.cmd,
      [...existing.py.prefixArgs, '-m', 'venv', venvDir],
      120_000
    );
    if (mk.code === 0 && fs.existsSync(venvPy)) {
      targetPy = { cmd: venvPy, prefixArgs: [] };
    } else {
      targetPy = existing.py;
    }
  }

  // Step 1: Install faster-whisper independently first so OCR dependency resolution can never block ASR
  const whisperRes = await spawnAsync(
    targetPy.cmd,
    [
      ...targetPy.prefixArgs,
      '-m',
      'pip',
      'install',
      '--prefer-binary',
      'faster-whisper>=1.0.3',
      'Pillow>=10.0.0',
    ],
    480_000
  );

  // Step 2: Install modern rapidocr (supports Python 3.8–3.14 & opencv-python-headless + existing onnxruntime)
  let ocrRes = await spawnAsync(
    targetPy.cmd,
    [
      ...targetPy.prefixArgs,
      '-m',
      'pip',
      'install',
      '--prefer-binary',
      'rapidocr',
    ],
    360_000
  );

  // Fallback to legacy rapidocr-onnxruntime only if modern rapidocr failed to install
  if (ocrRes.code !== 0) {
    ocrRes = await spawnAsync(
      targetPy.cmd,
      [
        ...targetPy.prefixArgs,
        '-m',
        'pip',
        'install',
        '--prefer-binary',
        'rapidocr-onnxruntime',
      ],
      360_000
    );
  }

  resetLocalAiCache();
  const verified = await resolveLocalAiPython(true);

  if (!verified.fasterWhisperInstalled) {
    throw new Error(
      `Cài đặt faster-whisper chưa thành công (mã ${whisperRes.code}): ${(whisperRes.stderr || whisperRes.stdout).slice(-400)}`
    );
  }

  return {
    ok: true,
    fasterWhisperInstalled: verified.fasterWhisperInstalled,
    rapidOcrInstalled: verified.rapidOcrInstalled,
    message: verified.rapidOcrInstalled
      ? 'Đã cài đặt thành công faster-whisper (int8 CPU) + RapidOCR (ONNX).'
      : `Đã cài đặt faster-whisper thành công. Lưu ý: RapidOCR chưa cài được (${(ocrRes.stderr || ocrRes.stdout).slice(-180)}).`,
  };
}

export async function pullOllamaModel(
  ollamaUrl: string,
  modelName: string
): Promise<{ ok: boolean; model: string; message: string }> {
  const baseUrl = normalizeOllamaUrl(ollamaUrl);
  const cleanModel = String(modelName || 'qwen2.5:3b').trim() || 'qwen2.5:3b';

  const status = await queryOllamaModels(baseUrl);
  if (!status.reachable) {
    throw new Error(
      `Không kết nối được Ollama tại ${baseUrl}. Hãy tải & mở ứng dụng Ollama (https://ollama.com) trên máy tính trước.`
    );
  }

  const res = await fetch(`${baseUrl}/api/pull`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: cleanModel, stream: false }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Không thể tải model ${cleanModel} từ Ollama (HTTP ${res.status}): ${errText.slice(0, 200)}`);
  }

  return {
    ok: true,
    model: cleanModel,
    message: `Đã tải xong model ${cleanModel} vào Ollama cục bộ.`,
  };
}

interface RawTimedCue {
  startSec: number;
  endSec: number;
  text: string;
}

export async function transcribeAudioWithLocalWhisper(params: {
  audioPath: string;
  model: LocalWhisperModel;
  workDir: string;
  durationSec?: number;
  hintLanguage?: 'zh' | 'auto';
}): Promise<{ segments: RawTimedCue[]; language: string }> {
  const pyInfo = await resolveLocalAiPython(false);
  if (!pyInfo.py || !pyInfo.fasterWhisperInstalled) {
    throw new Error(
      'Chưa cài gói faster-whisper trong Python. Hãy mở Cấu hình Lồng tiếng → chọn Local Offline → bấm "Cài Faster-Whisper + RapidOCR".'
    );
  }

  const outJson = path.join(params.workDir, 'local_whisper_asr.json');
  const threads = Math.max(2, Math.min(10, Math.floor((os.cpus()?.length || 6) * 0.75)));
  const whisperTimeoutMs = Math.max(
    900_000,
    Math.min(3_600_000, Math.round((params.durationSec || 120) * 6_000) + 300_000)
  );

  const res = await spawnAsync(
    pyInfo.py.cmd,
    [
      ...pyInfo.py.prefixArgs,
      getLocalAsrOcrScriptPath(),
      '--task',
      'asr',
      '--audio',
      params.audioPath,
      '--model',
      params.model || 'small',
      '--cpu-threads',
      String(threads),
      '--hint-language',
      params.hintLanguage || 'auto',
      '--out',
      outJson,
    ],
    whisperTimeoutMs
  );

  let parsed: any = null;
  if (fs.existsSync(outJson)) {
    try {
      parsed = JSON.parse(await fs.promises.readFile(outJson, 'utf8'));
    } catch {
      parsed = null;
    }
  }
  if (!parsed) parsed = parseLastJson(res.stdout);

  if (res.code !== 0 || !parsed?.ok) {
    throw new Error(
      `Whisper Local lỗi: ${parsed?.error || res.stderr.slice(-300) || `exit code ${res.code}`}`
    );
  }

  const rawList: any[] = Array.isArray(parsed.segments) ? parsed.segments : [];
  const segments: RawTimedCue[] = rawList
    .map((s) => ({
      startSec: Math.max(0, Number(s?.startSec) || 0),
      endSec: Math.max(0.3, Number(s?.endSec) || 0.5),
      text: String(s?.text || '').replace(/\s+/g, ' ').trim(),
    }))
    .filter((s) => Boolean(s.text));

  return {
    segments,
    language: String(parsed.language || 'auto'),
  };
}

function parseTimedBoxesFromOcr(raw: any): TimedSubtitleWindow[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: TimedSubtitleWindow[] = [];
  for (const w of raw) {
    const startSec = Math.max(0, Number(w?.startSec) || 0);
    const endSec = Math.max(startSec + 0.15, Number(w?.endSec) || startSec + 0.5);
    const rectsRaw = Array.isArray(w?.rects) ? w.rects : [];
    const rects = rectsRaw
      .map((r: any) => ({
        xPercent: Math.max(0.5, Math.min(96, Number(r?.xPercent) || 0)),
        yPercent: Math.max(30, Math.min(97, Number(r?.yPercent) || 0)),
        wPercent: Math.max(3, Math.min(98, Number(r?.wPercent) || 0)),
        hPercent: Math.max(1.8, Math.min(28, Number(r?.hPercent) || 0)),
      }))
      .filter((r: any) => r.wPercent >= 3 && r.hPercent >= 1.8);
    if (rects.length > 0) {
      out.push({ startSec, endSec, rects });
    }
  }
  return out.length > 0 ? out : undefined;
}

export async function extractHardsubWithLocalOcr(params: {
  videoPath: string;
  durationSec: number;
  workDir: string;
  yOffsetPercent?: number;
  heightPercent?: number;
  fps?: number;
}): Promise<{ segments: RawTimedCue[]; detectedBox: DetectedSubtitleBox | null }> {
  const pyInfo = await resolveLocalAiPython(false);
  if (!pyInfo.py || !pyInfo.rapidOcrInstalled) {
    return { segments: [], detectedBox: null };
  }

  const framesDir = path.join(params.workDir, `ocr_frames_${Date.now()}`);
  fs.mkdirSync(framesDir, { recursive: true });
  const outJson = path.join(params.workDir, 'local_rapidocr.json');

  const yOffsetPct = Math.max(40, Math.min(85, params.yOffsetPercent ?? 62));
  const hRatioPct = Math.max(12, Math.min(100 - yOffsetPct, params.heightPercent ?? (100 - yOffsetPct)));
  const fps = Math.max(0.5, Math.min(2.5, params.fps ?? (params.durationSec > 240 ? 0.8 : 1.0)));

  try {
    const yFactor = (yOffsetPct / 100).toFixed(3);
    const hFactor = (hRatioPct / 100).toFixed(3);

    const ocrFrameTimeoutMs = Math.max(
      600_000,
      Math.min(3_600_000, Math.round(params.durationSec * 4_000) + 120_000)
    );
    await spawnAsync(
      'ffmpeg',
      [
        '-y',
        '-i',
        params.videoPath,
        '-vf',
        `fps=${fps},crop=iw:ih*${hFactor}:0:ih*${yFactor},scale='min(640,iw)':-2`,
        '-q:v',
        '6',
        path.join(framesDir, 'frame_%05d.jpg'),
      ],
      { hardTimeoutMs: ocrFrameTimeoutMs, inactivityTimeoutMs: 180_000 }
    );

    const ocrScriptTimeoutMs = Math.max(
      600_000,
      Math.min(3_600_000, Math.round(params.durationSec * 4_000) + 180_000)
    );
    const res = await spawnAsync(
      pyInfo.py.cmd,
      [
        ...pyInfo.py.prefixArgs,
        getLocalAsrOcrScriptPath(),
        '--task',
        'ocr',
        '--frames-dir',
        framesDir,
        '--fps',
        String(fps),
        '--y-offset-pct',
        String(yOffsetPct),
        '--h-ratio-pct',
        String(hRatioPct),
        '--out',
        outJson,
      ],
      ocrScriptTimeoutMs
    );

    let parsed: any = null;
    if (fs.existsSync(outJson)) {
      try {
        parsed = JSON.parse(await fs.promises.readFile(outJson, 'utf8'));
      } catch {
        parsed = null;
      }
    }
    if (!parsed) parsed = parseLastJson(res.stdout);
    if (!parsed?.ok) return { segments: [], detectedBox: null };

    const segments: RawTimedCue[] = (Array.isArray(parsed.segments) ? parsed.segments : [])
      .map((s: any) => ({
        startSec: Math.max(0, Number(s?.startSec) || 0),
        endSec: Math.max(0.4, Number(s?.endSec) || 1.0),
        text: String(s?.text || '').replace(/\s+/g, ' ').trim(),
      }))
      .filter((s: RawTimedCue) => Boolean(s.text));

    const parsedTimed = parseTimedBoxesFromOcr(parsed.detectedBox?.timedBoxes);
    const box: DetectedSubtitleBox | null = parsed.detectedBox?.hasHardsub
      ? {
          hasHardsub: true,
          xPercent: Number(parsed.detectedBox.xPercent) || 20,
          yPercent: Number(parsed.detectedBox.yPercent) || 78,
          wPercent: Number(parsed.detectedBox.wPercent) || 60,
          hPercent: Number(parsed.detectedBox.hPercent) || 7,
          ...(parsedTimed ? { timedBoxes: parsedTimed } : {}),
        }
      : parsed.detectedBox === null && Number(parsed.framesScanned) >= 6
        ? { hasHardsub: false, xPercent: 0, yPercent: 0, wPercent: 0, hPercent: 0 }
        : null;

    return { segments, detectedBox: box };
  } catch {
    return { segments: [], detectedBox: null };
  } finally {
    try {
      fs.rmSync(framesDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

export async function hasRapidOcrAvailable(): Promise<boolean> {
  const pyInfo = await resolveLocalAiPython(false);
  return Boolean(pyInfo.py && pyInfo.rapidOcrInstalled);
}

export async function detectSubtitleBoxOffline(params: {
  videoPath: string;
  durationSec: number;
  workDir: string;
  fallbackTopPercent: number;
  fallbackHeightPercent: number;
}): Promise<DetectedSubtitleBox> {
  const compactH = Math.max(4, Math.min(12, params.fallbackHeightPercent || 7));
  const fallback: DetectedSubtitleBox = {
    hasHardsub: true,
    xPercent: 20,
    yPercent: params.fallbackTopPercent,
    wPercent: 60,
    hPercent: compactH,
  };

  const pyInfo = await resolveLocalAiPython(false);
  if (!pyInfo.py || !pyInfo.rapidOcrInstalled) {
    return fallback;
  }

  const probeDir = path.join(params.workDir, `ocr_probe_${Date.now()}`);
  fs.mkdirSync(probeDir, { recursive: true });
  const outJson = path.join(params.workDir, 'local_subbox_probe.json');
  const yOffsetPct = 46;
  const hRatioPct = 54;

  try {
    const sampleFractions = [0.06, 0.14, 0.22, 0.30, 0.38, 0.46, 0.54, 0.62, 0.70, 0.78, 0.86, 0.94];
    for (let i = 0; i < sampleFractions.length; i += 1) {
      const ts = Math.max(0.2, Math.min(params.durationSec - 0.2, params.durationSec * sampleFractions[i]));
      await spawnAsync(
        'ffmpeg',
        [
          '-y',
          '-ss',
          ts.toFixed(2),
          '-i',
          params.videoPath,
          '-frames:v',
          '1',
          '-vf',
          `crop=iw:ih*0.54:0:ih*0.46,scale='min(800,iw)':-2`,
          '-q:v',
          '5',
          path.join(probeDir, `frame_${String(i + 1).padStart(4, '0')}.jpg`),
        ],
        15_000
      ).catch(() => {});
    }

    const res = await spawnAsync(
      pyInfo.py.cmd,
      [
        ...pyInfo.py.prefixArgs,
        getLocalAsrOcrScriptPath(),
        '--task',
        'ocr',
        '--frames-dir',
        probeDir,
        '--fps',
        '1',
        '--y-offset-pct',
        String(yOffsetPct),
        '--h-ratio-pct',
        String(hRatioPct),
        '--probe-only',
        '--out',
        outJson,
      ],
      45_000
    );

    const parsed = fs.existsSync(outJson)
      ? JSON.parse(await fs.promises.readFile(outJson, 'utf8'))
      : parseLastJson(res.stdout);

    if (parsed?.ok && parsed.detectedBox?.hasHardsub) {
      const probeBox: DetectedSubtitleBox = {
        hasHardsub: true,
        xPercent: Number(parsed.detectedBox.xPercent) || fallback.xPercent,
        yPercent: Number(parsed.detectedBox.yPercent) || fallback.yPercent,
        wPercent: Number(parsed.detectedBox.wPercent) || fallback.wPercent,
        hPercent: Number(parsed.detectedBox.hPercent) || fallback.hPercent,
      };

      // Follow up with a fast narrow-strip timed scan (~10-14% frame height) so each subtitle cue
      // is blurred/removed ONLY at its exact text width & timestamp instead of a full-video bar.
      if (params.durationSec > 0 && params.durationSec <= 600) {
        const bandTop = Math.max(35, Math.floor(probeBox.yPercent - 3));
        const bandHeight = Math.max(10, Math.min(100 - bandTop, Math.ceil(probeBox.hPercent + 6)));
        const timedRes = await extractHardsubWithLocalOcr({
          videoPath: params.videoPath,
          durationSec: params.durationSec,
          workDir: params.workDir,
          yOffsetPercent: bandTop,
          heightPercent: bandHeight,
          fps: params.durationSec > 240 ? 0.8 : 1.0,
        }).catch(() => ({ segments: [], detectedBox: null }));
        if (timedRes.detectedBox?.hasHardsub && timedRes.detectedBox.timedBoxes?.length) {
          return timedRes.detectedBox;
        }
      }

      return probeBox;
    }
    if (parsed?.ok && parsed.detectedBox === null && parsed.framesScanned >= 6) {
      return { hasHardsub: false, xPercent: 0, yPercent: 0, wPercent: 0, hPercent: 0 };
    }
    return fallback;
  } catch {
    return fallback;
  } finally {
    try {
      fs.rmSync(probeDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

function countCjkChars(text: string): number {
  return (String(text || '').match(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/g) || []).length;
}

function mergeAudioAndOcrCues(
  audioCues: RawTimedCue[],
  ocrCues: RawTimedCue[]
): RawTimedCue[] {
  if (audioCues.length === 0) return ocrCues;
  if (ocrCues.length === 0) return audioCues;

  const merged = audioCues.map((c) => ({ ...c }));
  for (const ocr of ocrCues) {
    const overlappingIndices: number[] = [];
    merged.forEach((a, idx) => {
      const overlap = Math.min(a.endSec, ocr.endSec) - Math.max(a.startSec, ocr.startSec);
      if (overlap > 0.25) overlappingIndices.push(idx);
    });

    if (overlappingIndices.length === 0) {
      merged.push({ ...ocr });
      continue;
    }

    // If Whisper missed words (e.g. BGM drowned half the line) while hardsub OCR read a much fuller line,
    // upgrade the truncated Whisper cue instead of blindly discarding OCR.
    if (overlappingIndices.length === 1) {
      const target = merged[overlappingIndices[0]];
      const audioCjk = countCjkChars(target.text);
      const ocrCjk = countCjkChars(ocr.text);
      const audioWords = target.text.trim().length;
      const ocrWords = ocr.text.trim().length;
      const ocrMuchRicher =
        (ocrCjk >= 5 && ocrCjk >= audioCjk + 4 && ocrCjk >= audioCjk * 1.45) ||
        (audioWords <= 4 && ocrWords >= 7);
      if (ocrMuchRicher) {
        target.text = ocr.text;
        target.startSec = Math.min(target.startSec, ocr.startSec);
        target.endSec = Math.max(target.endSec, ocr.endSec);
      }
    }
  }
  merged.sort((a, b) => a.startSec - b.startSec);
  return merged;
}

function parseOllamaJsonItems(rawText: string): Map<number, string> {
  const map = new Map<number, string>();
  const cleaned = String(rawText || '')
    .replace(/^```(?:json)?/i, '')
    .replace(/```$/i, '')
    .trim();

  const tryExtract = (str: string): any => {
    try {
      return JSON.parse(str);
    } catch {
      const startArr = str.indexOf('[');
      const endArr = str.lastIndexOf(']');
      if (startArr >= 0 && endArr > startArr) {
        try {
          return JSON.parse(str.slice(startArr, endArr + 1));
        } catch {
          // continue
        }
      }
      const startObj = str.indexOf('{');
      const endObj = str.lastIndexOf('}');
      if (startObj >= 0 && endObj > startObj) {
        try {
          return JSON.parse(str.slice(startObj, endObj + 1));
        } catch {
          // continue
        }
      }
      return null;
    }
  };

  const parsed = tryExtract(cleaned);
  const arr = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.items)
    ? parsed.items
    : Array.isArray(parsed?.translations)
    ? parsed.translations
    : Array.isArray(parsed?.subtitles)
    ? parsed.subtitles
    : null;

  if (arr) {
    for (const item of arr) {
      const id = Number(item?.id ?? item?.index);
      const txt = String(item?.translated ?? item?.text ?? item?.vi ?? item?.t ?? '')
        .replace(/\s+/g, ' ')
        .trim();
      if (Number.isFinite(id) && txt) {
        map.set(id, txt);
      }
    }
  }
  return map;
}

const VI_DIACRITICS_RE =
  /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;

const EN_STOPWORD_RE =
  /\b(the|is|are|was|were|am|you|your|yours|i|me|my|we|our|they|their|he|him|his|she|her|it|its|this|that|these|those|what|why|how|when|where|who|which|do|does|did|don't|didn't|doesn't|can|can't|could|will|would|should|have|has|had|not|but|and|for|from|with|about|just|here|there|very|really|please|sorry|thank|thanks|wait|stop|look|come|go|know|think|want|need|like|love|because|only|now|then|actually|never|always)\b/i;

function hasLeftoverForeignScript(text: string, targetLanguage: BatchDubLanguage): boolean {
  if (targetLanguage !== 'ja' && /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]/.test(text)) {
    return true;
  }
  if (targetLanguage !== 'ko' && /[\uac00-\ud7af]/.test(text)) {
    return true;
  }
  return false;
}

function hasUnexpectedEnglishLeak(text: string, targetLanguage: BatchDubLanguage): boolean {
  if (targetLanguage !== 'vi') return false;
  const clean = text.trim();
  if (!clean || VI_DIACRITICS_RE.test(clean)) return false;
  const alphaWords = clean.match(/[A-Za-z']+/g) || [];
  if (alphaWords.length === 0) return false;
  if (alphaWords.length >= 2 && EN_STOPWORD_RE.test(clean)) return true;
  if (alphaWords.length >= 4) return true;
  return false;
}

function localTranslationNeedsRepair(
  translatedText: string,
  sourceText: string,
  targetLanguage: BatchDubLanguage
): boolean {
  const tr = translatedText.trim();
  const src = sourceText.trim();
  if (!tr) return true;
  if (hasLeftoverForeignScript(tr, targetLanguage)) return true;
  if (hasUnexpectedEnglishLeak(tr, targetLanguage)) return true;
  if (/^(dưới đây là|bản dịch|tôi đã dịch|sau đây là|here is|translation:)/i.test(tr)) {
    return true;
  }
  if (
    src.length >= 3 &&
    tr.toLowerCase() === src.toLowerCase() &&
    targetLanguage !== 'en' &&
    !/^[\d\s.,!?-]+$/.test(tr)
  ) {
    return true;
  }
  // Catch genuinely truncated / over-summarized translations while allowing naturally concise Vietnamese phrasing
  if (targetLanguage === 'vi') {
    const cjkCount = countCjkChars(src);
    const trWordCount = tr.split(/\s+/).filter(Boolean).length;
    if (cjkCount >= 14 && trWordCount < Math.max(3, Math.floor(cjkCount * 0.28))) {
      return true;
    }
    if (cjkCount === 0 && src.length >= 45 && tr.length < Math.floor(src.length * 0.30)) {
      return true;
    }
  }
  return false;
}

interface PronounContextBible {
  genre: string;
  contextSummary: string;
  pronounGuide: string;
}

async function analyzeLocalPronounBible(params: {
  ollamaUrl: string;
  model: string;
  numCtx: number;
  cues: RawTimedCue[];
  videoTitle: string;
  config: BatchLocalizationConfig;
}): Promise<PronounContextBible> {
  const fallback: PronounContextBible = {
    genre: configGenreFallback(params.config.translationStyle),
    contextSummary: params.videoTitle || 'Video hội thoại ngắn',
    pronounGuide:
      params.config.targetLanguage === 'vi'
        ? 'Xác định rõ quan hệ giữa các nhân vật từ lời thoại: tình cảm/vợ chồng dùng anh - em; gia đình dùng bố/mẹ/ông/bà - con/cháu; bạn bè thân dùng tao - mày hoặc tớ - cậu; đồng nghiệp dùng tôi - anh/chị/sếp; cổ trang dùng ta - ngươi / huynh - muội / sư phụ - đệ tử; kể chuyện/review dùng ngôi thứ 3 (anh ấy/cô ấy/hắn/nàng). Giữ thống nhất từ đầu đến cuối.'
        : 'Keep character pronouns and social register consistent across the entire video.',
  };

  if (params.cues.length === 0) return fallback;

  // Sample up to 24 lines evenly across beginning, middle, and end so character dynamics are captured
  const total = params.cues.length;
  const sampleIndices = new Set<number>();
  if (total <= 24) {
    for (let i = 0; i < total; i += 1) sampleIndices.add(i);
  } else {
    for (let i = 0; i < 12; i += 1) sampleIndices.add(i);
    for (let i = 0; i < 6; i += 1) sampleIndices.add(Math.floor(total * 0.45) + i);
    for (let i = Math.max(0, total - 6); i < total; i += 1) sampleIndices.add(i);
  }
  const sampleLines = Array.from(sampleIndices)
    .sort((a, b) => a - b)
    .map((idx) => `${idx + 1}. ${params.cues[idx].text}`)
    .join('\n');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45_000);
  try {
    const prompt =
      params.config.targetLanguage === 'vi'
        ? [
            `Phân tích nhanh kịch bản video sau để chốt BẢNG XƯNG HÔ TIẾNG VIỆT trước khi dịch.`,
            `Tiêu đề: ${params.videoTitle || 'Video ngắn'}`,
            `Mẫu lời thoại:\n${sampleLines}`,
            `Trả về JSON đúng 3 trường (100% bằng Tiếng Việt):`,
            `{"genre":"thể loại (ví dụ: phim ngắn tình cảm / tổng tài / gia đình / cổ trang / hài / review kể chuyện)","contextSummary":"tóm tắt 1 câu nội dung và ai đang nói với ai","pronounGuide":"liệt kê rõ cặp xưng hô cố định giữa từng vai (ví dụ: Nam chính - Nữ chính: anh / em; Mẹ - Con: mẹ / con; Bạn thân: tao / mày; Người kể chuyện: ngôi thứ 3)"}`,
          ].join('\n')
        : [
            `Analyze the dialogue sample below to lock character relationships and pronoun register before translation.`,
            `Title: ${params.videoTitle || 'Short video'}`,
            `Sample lines:\n${sampleLines}`,
            `Return JSON with 3 fields: {"genre":"...","contextSummary":"...","pronounGuide":"..."}`,
          ].join('\n');

    const res = await fetch(`${params.ollamaUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        model: params.model,
        stream: false,
        format: 'json',
        keep_alive: '30s',
        options: {
          temperature: 0.16,
          num_ctx: params.numCtx,
          repeat_penalty: 1.16,
          repeat_last_n: 128,
          num_predict: 380,
        },
        messages: [{ role: 'user', content: prompt }],
      }),
    });
    if (!res.ok) return fallback;
    const data: any = await res.json();
    const raw = String(data?.message?.content || '').trim();
    const parsed = JSON.parse(raw);
    const genre = String(parsed?.genre || '').trim();
    const contextSummary = String(parsed?.contextSummary || '').trim();
    const pronounGuide = String(parsed?.pronounGuide || '').trim();
    if (!pronounGuide) return fallback;
    return {
      genre: genre || fallback.genre,
      contextSummary: contextSummary || fallback.contextSummary,
      pronounGuide,
    };
  } catch {
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

function configGenreFallback(style: BatchLocalizationConfig['translationStyle']): string {
  if (style === 'energetic_review') return 'Review phim / Kể chuyện';
  if (style === 'documentary') return 'Thuyết minh / Kiến thức';
  return 'Phim ngắn / Hội thoại';
}

export async function translateSegmentsWithOllama(params: {
  cues: RawTimedCue[];
  videoTitle: string;
  config: BatchLocalizationConfig;
  onProgress?: (label: string) => void;
}): Promise<LocalizedDialogueSegment[]> {
  const { cues, videoTitle, config, onProgress } = params;
  if (cues.length === 0) return [];

  const ollamaUrl = normalizeOllamaUrl(config.localOllamaUrl);
  const model = (config.localOllamaModel || 'qwen2.5:3b').trim() || 'qwen2.5:3b';
  const numCtx = Math.max(1024, Math.min(8192, Number(config.localNumCtx) || 2048));
  const langMeta = LANGUAGE_NAME_MAP[config.targetLanguage] || LANGUAGE_NAME_MAP.vi;
  const styleRule = STYLE_PROMPT_VI[config.translationStyle] || STYLE_PROMPT_VI.natural_drama;
  const isVi = config.targetLanguage === 'vi';

  // Verify Ollama reachable & pick exact installed model name if tag matches
  const tagCheck = await queryOllamaModels(ollamaUrl);
  if (!tagCheck.reachable) {
    throw new Error(
      `Không kết nối được Ollama tại ${ollamaUrl}. Hãy mở Ollama trên máy tính trước khi chạy chế độ Local Offline.`
    );
  }
  const matchedModel =
    tagCheck.models.find((m) => m.toLowerCase() === model.toLowerCase()) ||
    tagCheck.models.find((m) => m.toLowerCase().startsWith(model.toLowerCase())) ||
    model;

  onProgress?.(`Ollama (${matchedModel}) đang phân tích bối cảnh & xưng hô nhân vật...`);
  const bible = await analyzeLocalPronounBible({
    ollamaUrl,
    model: matchedModel,
    numCtx,
    cues,
    videoTitle,
    config,
  });

  // Smaller 10-line chunks prevent qwen2.5:3b from slipping into English or losing JSON IDs
  const CHUNK_SIZE = 10;
  const totalChunks = Math.ceil(cues.length / CHUNK_SIZE);
  const translatedResults: LocalizedDialogueSegment[] = [];

  for (let c = 0; c < totalChunks; c += 1) {
    const startIdx = c * CHUNK_SIZE;
    const chunk = cues.slice(startIdx, startIdx + CHUNK_SIZE);
    const isLastChunk = c === totalChunks - 1;

    onProgress?.(
      `Ollama (${matchedModel}) đang dịch ngữ cảnh đoạn ${c + 1}/${totalChunks} (${langMeta.vi})...`
    );

    const payloadItems = chunk.map((cue, idx) => ({
      id: idx + 1,
      sec: Number(Math.max(0.4, cue.endSec - cue.startSec).toFixed(1)),
      text: cue.text.replace(/(.)\1{5,}/g, '$1$1$1'),
    }));

    const prevContextLines = translatedResults
      .slice(-3)
      .map((s) => `- "${s.sourceText}" => "${s.translatedText}"`)
      .join('\n');

    // IMPORTANT: Keep prompt 100% in Vietnamese when targetLanguage==='vi' (avoid English tokens like "Vietnamese" that trigger English output in small Qwen models)
    const systemPrompt = isVi
      ? [
          `Bạn là đạo diễn lồng tiếng Việt chuyên nghiệp, dịch lời thoại video (chủ yếu tiếng Trung) sang 100% Tiếng Việt có dấu tự nhiên.`,
          `Tiêu đề video: ${videoTitle || 'Video ngắn'}.`,
          `Thể loại & bối cảnh: ${bible.genre} — ${bible.contextSummary}.`,
          `QUY TẮC XƯNG HÔ BẮT BUỘC (GIỮ THỐNG NHẤT XUYÊN SUỐT): ${bible.pronounGuide}`,
          `Phong cách: ${styleRule}`,
          config.voiceStylePrompt ? `Chỉ đạo thêm: ${config.voiceStylePrompt}` : '',
          `LUẬT TUYỆT ĐỐI:`,
          `1. Dịch TẤT CẢ các câu trong "items" sang 100% TIẾNG VIỆT CÓ DẤU tự nhiên như người Việt nói ngoài đời.`,
          `2. TUYỆT ĐỐI CẤM trả về tiếng Anh, TUYỆT ĐỐI CẤM để sót chữ Hán (trừ khi không thể tránh tên riêng quá đặc biệt thì phiên âm Hán-Việt).`,
          `3. Chọn đại từ xưng hô (anh/em, bố/con, mẹ/con, tao/mày, tớ/cậu, tôi/sếp, ta/ngươi, huynh/muội, cô ấy/anh ta) ĐÚNG VỚI BỐI CẢNH VÀ QUAN HỆ ở trên; không dịch cứng nhắc mọi chữ "我/你" thành "tôi/bạn".`,
          `4. Nếu nhận dạng giọng nói (ASR) bị sai chính tả đồng âm tiếng Trung, hãy tự hiểu theo ngữ cảnh và dịch đúng nghĩa.`,
          `5. Câu dịch gọn vừa đủ đọc trong "sec" giây.`,
          `6. Chỉ xuất JSON hợp lệ dạng {"items":[{"id":1,"translated":"..."}]} đủ mọi id từ 1 đến ${payloadItems.length}.`,
        ]
          .filter(Boolean)
          .join('\n')
      : [
          `You are a professional video dubbing translator translating dialogue into natural ${langMeta.en}.`,
          `Video title: ${videoTitle || 'Short video'}.`,
          `Genre & context: ${bible.genre} — ${bible.contextSummary}.`,
          `Pronoun & register rule: ${bible.pronounGuide}`,
          `Style: ${styleRule}`,
          config.voiceStylePrompt ? `Extra direction: ${config.voiceStylePrompt}` : '',
          `STRICT RULES:`,
          `1. Translate EVERY item strictly into ${langMeta.en}. NEVER leave Chinese characters untranslated.`,
          `2. Fix any ASR homophone typos using full context.`,
          `3. Keep translations concise enough to speak in "sec" seconds.`,
          `4. Output valid JSON ONLY: {"items":[{"id":1,"translated":"..."}]} with all IDs 1..${payloadItems.length}.`,
        ]
          .filter(Boolean)
          .join('\n');

    const userContent = prevContextLines
      ? isVi
        ? `Các câu ngay trước đó (CHỈ ĐỂ THAM KHẢO MẠCH TRUYỆN VÀ XƯNG HÔ, KHÔNG DỊCH LẠI):\n${prevContextLines}\n\nHãy dịch danh sách sau sang 100% Tiếng Việt:\n${JSON.stringify({ items: payloadItems })}`
        : `Previous context lines (for continuity only, do not include in output):\n${prevContextLines}\n\nTranslate these items into ${langMeta.en}:\n${JSON.stringify({ items: payloadItems })}`
      : JSON.stringify({ items: payloadItems });

    let translatedMap = new Map<number, string>();
    const maxTokensForChunk = Math.max(480, Math.min(2048, payloadItems.length * 150));

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 180_000);
      const isFallbackAttempt = attempt > 0;
      try {
        const res = await fetch(`${ollamaUrl}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            model: matchedModel,
            stream: false,
            // Drop constrained JSON grammar on retry because llama.cpp JSON grammar sampling can trigger "token repeat limit reached" on 3B models
            ...(isFallbackAttempt ? {} : { format: 'json' }),
            keep_alive: isLastChunk ? 0 : '30s',
            options: {
              temperature: isFallbackAttempt ? 0.42 : 0.22,
              top_p: 0.9,
              top_k: 40,
              repeat_penalty: isFallbackAttempt ? 1.28 : 1.18,
              repeat_last_n: isFallbackAttempt ? 192 : 128,
              num_predict: maxTokensForChunk,
              num_ctx: numCtx,
            },
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: userContent },
            ],
          }),
        });

        if (!res.ok) {
          const errBody = await res.text().catch(() => '');
          if (res.status === 404 || errBody.toLowerCase().includes('not found')) {
            throw new Error(
              `Ollama chưa tải model "${matchedModel}". Hãy bấm "Tải model về Ollama" trong Cấu hình Lồng tiếng hoặc chạy: ollama pull ${matchedModel}`
            );
          }
          const isRepeatAbort = /token repeat limit|prediction aborted/i.test(errBody);
          if (isRepeatAbort) {
            console.warn(
              `[Local AI] Ollama hit repeat limit on chunk ${c + 1}/${totalChunks} (attempt ${attempt + 1}); ${
                isFallbackAttempt ? 'falling back to single-line rescue.' : 'retrying without grammar lock...'
              }`
            );
            if (!isFallbackAttempt) continue;
            break;
          }
          throw new Error(`Ollama trả lỗi HTTP ${res.status}: ${errBody.slice(0, 220)}`);
        }

        const data: any = await res.json();
        const content = String(data?.message?.content || '').trim();
        translatedMap = parseOllamaJsonItems(content);
        if (translatedMap.size > 0) break;
      } catch (err: any) {
        const errMsg = String(err?.message || err || '');
        if (/Ollama chưa tải model/i.test(errMsg)) throw err;
        if (attempt === 1) {
          if (/token repeat limit|prediction aborted/i.test(errMsg)) {
            console.warn(
              `[Local AI] Ollama repeat limit persisted on chunk ${c + 1}/${totalChunks}; falling back to single-line rescue.`
            );
            break;
          }
          throw err;
        }
      } finally {
        clearTimeout(timeout);
      }
    }

    // Repair Layer 1: Batch retry any IDs missing, echoing source, still containing Chinese, or leaking English
    const findNeedsRepair = () => {
      const bad: number[] = [];
      chunk.forEach((cue, idx) => {
        const cand = (translatedMap.get(idx + 1) || '').trim();
        if (localTranslationNeedsRepair(cand, cue.text, config.targetLanguage)) {
          bad.push(idx);
        }
      });
      return bad;
    };

    const needsRetryIdxs = findNeedsRepair();
    if (needsRetryIdxs.length > 0 && needsRetryIdxs.length <= chunk.length) {
      const retryItems = needsRetryIdxs.map((idx) => ({
        id: idx + 1,
        sec: Number(Math.max(0.4, chunk[idx].endSec - chunk[idx].startSec).toFixed(1)),
        text: chunk[idx].text,
      }));
      const retryController = new AbortController();
      const retryTimeout = setTimeout(() => retryController.abort(), 120_000);
      try {
        const retryPrompt = isVi
          ? `CẢNH BÁO: Lần dịch trước còn sót câu tiếng Trung hoặc bị nhảy sang tiếng Anh! Hãy dịch lại TẤT CẢ các câu dưới đây sang 100% TIẾNG VIỆT CÓ DẤU đúng quy tắc xưng hô [${bible.pronounGuide}]. KHÔNG dùng tiếng Anh, KHÔNG giữ chữ Hán:\n${JSON.stringify({ items: retryItems })}`
          : `Repair & translate ALL items below strictly into ${langMeta.en}. Do NOT leave Chinese characters:\n${JSON.stringify({ items: retryItems })}`;

        const retryRes = await fetch(`${ollamaUrl}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: retryController.signal,
          body: JSON.stringify({
            model: matchedModel,
            stream: false,
            format: 'json',
            keep_alive: isLastChunk ? 0 : '30s',
            options: {
              temperature: 0.16,
              repeat_penalty: 1.18,
              repeat_last_n: 128,
              num_predict: maxTokensForChunk,
              num_ctx: numCtx,
            },
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: retryPrompt },
            ],
          }),
        });
        if (retryRes.ok) {
          const retryData: any = await retryRes.json();
          const retryMap = parseOllamaJsonItems(String(retryData?.message?.content || ''));
          for (const [k, v] of retryMap.entries()) {
            const cleanV = v.trim();
            const src = chunk[k - 1]?.text || '';
            if (cleanV && !localTranslationNeedsRepair(cleanV, src, config.targetLanguage)) {
              translatedMap.set(k, cleanV);
            } else if (cleanV && !translatedMap.get(k)) {
              translatedMap.set(k, cleanV);
            }
          }
        }
      } catch {
        // non-fatal, Stage 2 will rescue stubborn lines
      } finally {
        clearTimeout(retryTimeout);
      }
    }

    // Repair Layer 2: Single-line guaranteed rescue for any stubborn line still in Chinese or English
    const stubbornIdxs = findNeedsRepair();
    for (const idx of stubbornIdxs) {
      const cue = chunk[idx];
      const lineCtrl = new AbortController();
      const lineTimer = setTimeout(() => lineCtrl.abort(), 30_000);
      try {
        const singlePrompt = isVi
          ? [
              `Bối cảnh: ${bible.contextSummary}. Xưng hô: ${bible.pronounGuide}.`,
              `Dịch DUY NHẤT câu sau sang 100% Tiếng Việt có dấu tự nhiên (ngắn gọn vừa đọc ${Math.max(0.5, cue.endSec - cue.startSec).toFixed(1)} giây).`,
              `TUYỆT ĐỐI KHÔNG giải thích, KHÔNG tiếng Anh, KHÔNG chữ Hán. Chỉ xuất câu Tiếng Việt:`,
              cue.text.replace(/(.)\1{5,}/g, '$1$1$1'),
            ].join('\n')
          : `Translate ONLY this line strictly into natural ${langMeta.en}. Output ONLY the translated line:\n${cue.text.replace(/(.)\1{5,}/g, '$1$1$1')}`;

        const singleRes = await fetch(`${ollamaUrl}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: lineCtrl.signal,
          body: JSON.stringify({
            model: matchedModel,
            stream: false,
            keep_alive: isLastChunk ? 0 : '30s',
            options: {
              temperature: 0.22,
              repeat_penalty: 1.2,
              repeat_last_n: 96,
              num_predict: 180,
              num_ctx: Math.min(numCtx, 2048),
            },
            messages: [{ role: 'user', content: singlePrompt }],
          }),
        });
        if (singleRes.ok) {
          const singleData: any = await singleRes.json();
          const singleText = String(singleData?.message?.content || '')
            .replace(/^["'「『]+|["'」』]+$/g, '')
            .replace(/\s+/g, ' ')
            .trim();
          if (singleText && !hasLeftoverForeignScript(singleText, config.targetLanguage)) {
            if (!hasUnexpectedEnglishLeak(singleText, config.targetLanguage)) {
              translatedMap.set(idx + 1, singleText);
            }
          }
        }
      } catch {
        // ignore single line timeout
      } finally {
        clearTimeout(lineTimer);
      }
    }

    chunk.forEach((cue, idx) => {
      const candidate = (translatedMap.get(idx + 1) || '').replace(/\s+/g, ' ').trim();
      const translatedText = candidate || cue.text.replace(/\s+/g, ' ').trim();
      if (!translatedText) return;
      translatedResults.push({
        index: translatedResults.length,
        startSec: Number(cue.startSec.toFixed(2)),
        endSec: Number(Math.max(cue.startSec + 0.35, cue.endSec).toFixed(2)),
        speakerGender: 'neutral',
        emotion: 'natural',
        sourceText: cue.text,
        translatedText,
      });
    });
  }

  return translatedResults;
}

function parseNumberedFallbackItems(rawText: string, expectedCount: number): Map<number, string> {
  const map = new Map<number, string>();
  const lines = String(rawText || '').split(/\r?\n/);
  for (const line of lines) {
    const m = line.trim().match(/^(?:\[)?(\d{1,3})(?:\])?[\.\:\-\)]\s+(.+)$/);
    if (!m) continue;
    const id = Number(m[1]);
    const txt = String(m[2] || '').replace(/^["'「『]+|["'」』]+$/g, '').replace(/\s+/g, ' ').trim();
    if (Number.isFinite(id) && id >= 1 && id <= expectedCount && txt) {
      map.set(id, txt);
    }
  }
  return map;
}

async function analyzeMusePronounBible(params: {
  cues: RawTimedCue[];
  videoTitle: string;
  config: BatchLocalizationConfig;
}): Promise<PronounContextBible> {
  const fallback: PronounContextBible = {
    genre: configGenreFallback(params.config.translationStyle),
    contextSummary: params.videoTitle || 'Video hội thoại ngắn',
    pronounGuide:
      params.config.targetLanguage === 'vi'
        ? 'Xác định rõ quan hệ giữa các nhân vật từ lời thoại: tình cảm/vợ chồng dùng anh - em; gia đình dùng bố/mẹ/ông/bà - con/cháu; bạn bè thân dùng tao - mày hoặc tớ - cậu; đồng nghiệp dùng tôi - anh/chị/sếp; cổ trang dùng ta - ngươi / huynh - muội / sư phụ - đệ tử; kể chuyện/review dùng ngôi thứ 3 (anh ấy/cô ấy/hắn/nàng). Giữ thống nhất từ đầu đến cuối.'
        : 'Keep character pronouns and social register consistent across the entire video.',
  };

  if (params.cues.length === 0) return fallback;

  const total = params.cues.length;
  const sampleIndices = new Set<number>();
  if (total <= 24) {
    for (let i = 0; i < total; i += 1) sampleIndices.add(i);
  } else {
    for (let i = 0; i < 12; i += 1) sampleIndices.add(i);
    for (let i = 0; i < 6; i += 1) sampleIndices.add(Math.floor(total * 0.45) + i);
    for (let i = Math.max(0, total - 6); i < total; i += 1) sampleIndices.add(i);
  }
  const sampleLines = Array.from(sampleIndices)
    .sort((a, b) => a - b)
    .map((idx) => `${idx + 1}. ${params.cues[idx].text}`)
    .join('\n');

  try {
    const prompt =
      params.config.targetLanguage === 'vi'
        ? [
            `Phân tích nhanh kịch bản video sau để chốt BẢNG XƯNG HÔ TIẾNG VIỆT trước khi dịch lồng tiếng.`,
            `Tiêu đề: ${params.videoTitle || 'Video ngắn'}`,
            `Mẫu lời thoại:\n${sampleLines}`,
            `Chỉ trả về duy nhất 1 JSON object hợp lệ (không giải thích thêm, 100% bằng Tiếng Việt):`,
            `{"genre":"thể loại (ví dụ: phim ngắn tình cảm / tổng tài / gia đình / cổ trang / hài / review kể chuyện)","contextSummary":"tóm tắt 1 câu nội dung và ai đang nói với ai","pronounGuide":"liệt kê rõ cặp xưng hô cố định giữa từng vai (ví dụ: Nam chính - Nữ chính: anh / em; Mẹ - Con: mẹ / con; Bạn thân: tao / mày; Người kể chuyện: ngôi thứ 3)"}`,
          ].join('\n')
        : [
            `Analyze the dialogue sample below to lock character relationships and pronoun register before translation.`,
            `Title: ${params.videoTitle || 'Short video'}`,
            `Sample lines:\n${sampleLines}`,
            `Return ONLY valid JSON with 3 fields: {"genre":"...","contextSummary":"...","pronounGuide":"..."}`,
          ].join('\n');

    const res = await chatWithMuse2ApiSparkFailover(
      [{ role: 'user', content: prompt }],
      { timeoutSec: 60, label: 'pronoun-bible' }
    );
    const cleaned = res.text.replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim();
    const startObj = cleaned.indexOf('{');
    const endObj = cleaned.lastIndexOf('}');
    const jsonStr = startObj >= 0 && endObj > startObj ? cleaned.slice(startObj, endObj + 1) : cleaned;
    const parsed = JSON.parse(jsonStr);
    const genre = String(parsed?.genre || '').trim();
    const contextSummary = String(parsed?.contextSummary || '').trim();
    const pronounGuide = String(parsed?.pronounGuide || '').trim();
    if (!pronounGuide) return fallback;
    return {
      genre: genre || fallback.genre,
      contextSummary: contextSummary || fallback.contextSummary,
      pronounGuide,
    };
  } catch {
    return fallback;
  }
}

export async function translateSegmentsWithMuseSpark(params: {
  cues: RawTimedCue[];
  videoTitle: string;
  config: BatchLocalizationConfig;
  onProgress?: (label: string) => void;
}): Promise<LocalizedDialogueSegment[]> {
  const { cues, videoTitle, config, onProgress } = params;
  if (cues.length === 0) return [];

  const langMeta = LANGUAGE_NAME_MAP[config.targetLanguage] || LANGUAGE_NAME_MAP.vi;
  const styleRule = STYLE_PROMPT_VI[config.translationStyle] || STYLE_PROMPT_VI.natural_drama;
  const isVi = config.targetLanguage === 'vi';

  const workingCues: RawTimedCue[] = cues.map((c) => ({ ...c }));

  onProgress?.(`Gemini Teacher & AI Muse đang chuẩn bị bối cảnh, sửa lỗi thoại và chốt xưng hô...`);
  const briefing = await geminiPrepareBriefingForMuse({
    cues: workingCues,
    videoTitle,
    targetLanguage: config.targetLanguage,
    translationStyle: config.translationStyle,
  });

  if (briefing && briefing.correctedSources.size > 0) {
    for (const [id, fixedSrc] of briefing.correctedSources.entries()) {
      const idx = id - 1;
      if (idx >= 0 && idx < workingCues.length && fixedSrc.trim()) {
        workingCues[idx].text = fixedSrc.trim();
      }
    }
  }

  const bible: PronounContextBible = briefing?.pronounGuide
    ? {
        genre: briefing.genre || configGenreFallback(config.translationStyle),
        contextSummary: briefing.contextSummary || videoTitle || 'Video hội thoại ngắn',
        pronounGuide: briefing.pronounGuide,
      }
    : await analyzeMusePronounBible({ cues: workingCues, videoTitle, config });

  const videoGlossaryBlock =
    briefing && briefing.videoGlossary.length > 0
      ? `TỪ KHÓA / TÊN RIÊNG ĐẶC BIỆT TRONG VIDEO NÀY:\n${briefing.videoGlossary
          .map((g) => `- "${g.source}" => "${g.target}"`)
          .join('\n')}`
      : '';

  const { readyAccounts, maxConcurrency } = await getReadyMuseSparkAccounts();
  const accountCount = readyAccounts.length;
  const parallelCap = Math.max(1, Math.min(6, accountCount || 1, maxConcurrency || accountCount || 1));

  // Balance chunk size so all ready AI Muse accounts receive 1 compact chunk simultaneously whenever possible
  const activeWorkersForWave = Math.min(
    parallelCap,
    Math.max(1, Math.floor(workingCues.length / 5))
  );
  let CHUNK_SIZE = 15;
  if (activeWorkersForWave >= 2) {
    const evenSize = Math.ceil(workingCues.length / activeWorkersForWave);
    if (evenSize <= 16) {
      CHUNK_SIZE = Math.max(5, evenSize);
    }
  }

  const totalChunks = Math.ceil(workingCues.length / CHUNK_SIZE);
  const workerCount = Math.min(parallelCap, totalChunks);
  const chunkResults: LocalizedDialogueSegment[][] = Array.from({ length: totalChunks }, () => []);
  const geminiCoachWillAudit = Boolean(
    getMuseTrainingState().geminiCoachPerVideo && hasAnyEnabledGeminiAccount()
  );

  const readyLabelsPreview = readyAccounts
    .slice(0, workerCount)
    .map((a) => a.label)
    .join(', ');
  if (workerCount >= 2) {
    onProgress?.(
      `Đang gửi đồng bộ ${totalChunks} phân đoạn tới ${workerCount} tài khoản AI Muse (${readyLabelsPreview}) cùng lúc...`
    );
  } else {
    onProgress?.(
      `AI Muse (muse-spark) đang dịch ${totalChunks} phân đoạn (${langMeta.vi})...`
    );
  }

  let completedChunks = 0;
  let nextChunkCursor = 0;

  const processSingleChunk = async (
    c: number,
    preferredAccount?: { id: string; label: string }
  ): Promise<LocalizedDialogueSegment[]> => {
    const startIdx = c * CHUNK_SIZE;
    const chunk = workingCues.slice(startIdx, startIdx + CHUNK_SIZE);

    const payloadItems = chunk.map((cue, idx) => ({
      id: idx + 1,
      sec: Number(Math.max(0.4, cue.endSec - cue.startSec).toFixed(1)),
      text: cue.text.replace(/(.)\1{5,}/g, '$1$1$1'),
    }));

    const prevSourceLines = workingCues
      .slice(Math.max(0, startIdx - 2), startIdx)
      .map((q) => `- "${q.text}"`)
      .join('\n');
    const nextSourceLines = workingCues
      .slice(startIdx + chunk.length, startIdx + chunk.length + 2)
      .map((q) => `- "${q.text}"`)
      .join('\n');

    const trainedBlock = buildMuseTrainedPromptBlock(config.targetLanguage, {
      sourceSample: chunk.map((q) => q.text).join(' '),
      maxFewShots: 5,
      maxGlossary: 16,
    });

    const systemPrompt = isVi
      ? [
          `Bạn là đạo diễn lồng tiếng Việt chuyên nghiệp được Gemini đào tạo bài bản, dịch lời thoại video (chủ yếu tiếng Trung) sang 100% Tiếng Việt có dấu tự nhiên.`,
          `Tiêu đề video: ${videoTitle || 'Video ngắn'}.`,
          `Thể loại & bối cảnh: ${bible.genre} — ${bible.contextSummary}.`,
          `QUY TẮC XƯNG HÔ BẮT BUỘC (GIỮ THỐNG NHẤT XUYÊN SUỐT): ${bible.pronounGuide}`,
          `Phong cách: ${styleRule}`,
          config.voiceStylePrompt ? `Chỉ đạo thêm: ${config.voiceStylePrompt}` : '',
          videoGlossaryBlock,
          trainedBlock,
          `LUẬT TUYỆT ĐỐI CHỐNG SÓT CHỮ:`,
          `1. Dịch ĐỦ 100% TỪNG CHỮ, TỪNG VẾ CÂU, SỐ LIỆU VÀ Ý NGHĨA của MỌI mục trong "items" sang Tiếng Việt có dấu tự nhiên như người Việt nói ngoài đời. CẤM tóm tắt, CẤM cắt bớt từ hay gộp câu.`,
          `2. TUYỆT ĐỐI CẤM trả về tiếng Anh, TUYỆT ĐỐI CẤM để sót chữ Hán (nếu có tên riêng đặc biệt hãy phiên âm Hán-Việt).`,
          `3. Chọn đại từ xưng hô (anh/em, bố/con, mẹ/con, tao/mày, tớ/cậu, tôi/sếp, ta/ngươi, huynh/muội, cô ấy/anh ta) ĐÚNG VỚI BỐI CẢNH VÀ QUAN HỆ ở trên; không dịch cứng nhắc "我/你" thành "tôi/bạn".`,
          `4. Nếu nhận dạng giọng nói (ASR) hoặc OCR bị sai chính tả đồng âm tiếng Trung, hãy tự hiểu theo ngữ cảnh và dịch đúng nghĩa.`,
          `5. Giữ câu dịch đủ ý nhưng gãy gọn hợp nhịp nói khoảng "sec" giây.`,
          `6. Chỉ xuất duy nhất 1 JSON hợp lệ (không markdown, không lời mở đầu): {"items":[{"id":1,"translated":"..."}]} đầy đủ mọi id từ 1 đến ${payloadItems.length}.`,
        ]
          .filter(Boolean)
          .join('\n')
      : [
          `You are a professional video dubbing translator translating dialogue into natural ${langMeta.en}.`,
          `Video title: ${videoTitle || 'Short video'}.`,
          `Genre & context: ${bible.genre} — ${bible.contextSummary}.`,
          `Pronoun & register rule: ${bible.pronounGuide}`,
          `Style: ${styleRule}`,
          config.voiceStylePrompt ? `Extra direction: ${config.voiceStylePrompt}` : '',
          videoGlossaryBlock,
          trainedBlock,
          `STRICT RULES:`,
          `1. Translate EVERY clause and word completely into ${langMeta.en}. Do NOT omit details or summarize. NEVER leave Chinese characters untranslated.`,
          `2. Fix any ASR/OCR homophone typos using full context.`,
          `3. Output ONLY valid JSON (no markdown prose): {"items":[{"id":1,"translated":"..."}]} with all IDs 1..${payloadItems.length}.`,
        ]
          .filter(Boolean)
          .join('\n');

    const neighborAnchor = [
      prevSourceLines
        ? isVi
          ? `Câu liền trước (CHỈ ĐỂ HIỂU MẠCH TRUYỆN & XƯNG HÔ, KHÔNG DỊCH LẠI):\n${prevSourceLines}`
          : `Immediately preceding lines (context only, do not output):\n${prevSourceLines}`
        : '',
      nextSourceLines
        ? isVi
          ? `Câu liền sau (CHỈ ĐỂ HIỂU MẠCH TRUYỆN, KHÔNG DỊCH LẠI):\n${nextSourceLines}`
          : `Immediately following lines (context only, do not output):\n${nextSourceLines}`
        : '',
    ]
      .filter(Boolean)
      .join('\n');

    const userContent = neighborAnchor
      ? isVi
        ? `${neighborAnchor}\n\nHãy dịch ĐẦY ĐỦ KHÔNG SÓT CHỮ ${payloadItems.length} câu sau sang 100% Tiếng Việt:\n${JSON.stringify({ items: payloadItems })}`
        : `${neighborAnchor}\n\nTranslate ALL ${payloadItems.length} items completely into ${langMeta.en}:\n${JSON.stringify({ items: payloadItems })}`
      : JSON.stringify({ items: payloadItems });

    const sparkRes = await chatWithMuse2ApiSparkFailover(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userContent },
      ],
      {
        timeoutSec: 115,
        label: `chunk-${c + 1}/${totalChunks}`,
        preferredAccountId: preferredAccount?.id,
        onRotateNotice:
          workerCount === 1
            ? (accountLabel) => {
                onProgress?.(
                  `AI Muse (${accountLabel}) đang dịch đoạn ${c + 1}/${totalChunks} (${langMeta.vi})...`
                );
              }
            : undefined,
      }
    );

    const translatedMap = parseOllamaJsonItems(sparkRes.text);
    if (translatedMap.size < payloadItems.length) {
      const fallbackNumMap = parseNumberedFallbackItems(sparkRes.text, payloadItems.length);
      for (const [k, v] of fallbackNumMap.entries()) {
        if (!translatedMap.get(k)) {
          translatedMap.set(k, v);
        }
      }
    }

    const findNeedsRepair = () => {
      const bad: number[] = [];
      chunk.forEach((cue, idx) => {
        const cand = (translatedMap.get(idx + 1) || '').trim();
        if (localTranslationNeedsRepair(cand, cue.text, config.targetLanguage)) {
          bad.push(idx);
        }
      });
      return bad;
    };

    // Repair Layer 1: Batch retry missing/truncated/untranslated lines via Muse Spark failover
    const needsRetryIdxs = findNeedsRepair();
    if (needsRetryIdxs.length > 0 && needsRetryIdxs.length <= chunk.length) {
      const retryItems = needsRetryIdxs.map((idx) => ({
        id: idx + 1,
        sec: Number(Math.max(0.4, chunk[idx].endSec - chunk[idx].startSec).toFixed(1)),
        text: chunk[idx].text,
      }));
      try {
        const retryPrompt = isVi
          ? `Lần dịch trước còn thiếu ID, bị cắt chữ hoặc sót chữ Hán/tiếng Anh. Hãy dịch lại ĐỦ 100% Ý TẤT CẢ các câu dưới đây sang 100% TIẾNG VIỆT CÓ DẤU đúng xưng hô [${bible.pronounGuide}]. Chỉ trả về JSON {"items":[{"id":...,"translated":"..."}]}:\n${JSON.stringify({ items: retryItems })}`
          : `Repair & translate ALL items below completely into ${langMeta.en}. Output JSON {"items":[{"id":...,"translated":"..."}]}:\n${JSON.stringify({ items: retryItems })}`;

        const retryRes = await chatWithMuse2ApiSparkFailover(
          [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: retryPrompt },
          ],
          {
            timeoutSec: 75,
            label: `repair-${c + 1}`,
            preferredAccountId: sparkRes.accountId || preferredAccount?.id,
          }
        );
        const retryMap = parseOllamaJsonItems(retryRes.text);
        if (retryMap.size < retryItems.length) {
          const fallbackRetry = parseNumberedFallbackItems(retryRes.text, chunk.length);
          for (const [k, v] of fallbackRetry.entries()) {
            if (!retryMap.get(k)) retryMap.set(k, v);
          }
        }
        for (const [k, v] of retryMap.entries()) {
          const cleanV = v.trim();
          const src = chunk[k - 1]?.text || '';
          if (cleanV && !localTranslationNeedsRepair(cleanV, src, config.targetLanguage)) {
            translatedMap.set(k, cleanV);
          } else if (cleanV && !translatedMap.get(k)) {
            translatedMap.set(k, cleanV);
          }
        }
      } catch {
        // non-fatal, Gemini audit or batch rescue handles remaining misses
      }
    }

    // Repair Layer 2: Only run extra Muse rescue when Gemini Teacher audit is disabled/unavailable
    const stubbornIdxs = findNeedsRepair();
    if (stubbornIdxs.length > 0 && !geminiCoachWillAudit) {
      const batchStubborn = stubbornIdxs.slice(0, 8).map((idx) => ({
        id: idx + 1,
        sec: Number(Math.max(0.5, chunk[idx].endSec - chunk[idx].startSec).toFixed(1)),
        text: chunk[idx].text.replace(/(.)\1{5,}/g, '$1$1$1'),
      }));
      try {
        const rescuePrompt = isVi
          ? `Chỉ xuất 1 JSON {"items":[{"id":...,"translated":"..."}]} dịch ĐỦ TỪNG CHỮ sang 100% Tiếng Việt có dấu (${bible.pronounGuide}):\n${JSON.stringify({ items: batchStubborn })}`
          : `Output ONLY JSON {"items":[{"id":...,"translated":"..."}]} translating ALL lines completely into ${langMeta.en}:\n${JSON.stringify({ items: batchStubborn })}`;
        const rescueRes = await chatWithMuse2ApiSparkFailover(
          [{ role: 'user', content: rescuePrompt }],
          {
            timeoutSec: 55,
            label: `rescue-batch-${c + 1}`,
            preferredAccountId: sparkRes.accountId || preferredAccount?.id,
          }
        );
        const rescueMap = parseOllamaJsonItems(rescueRes.text);
        for (const [k, v] of rescueMap.entries()) {
          const cleanV = v.replace(/\s+/g, ' ').trim();
          if (
            cleanV &&
            !hasLeftoverForeignScript(cleanV, config.targetLanguage) &&
            !hasUnexpectedEnglishLeak(cleanV, config.targetLanguage)
          ) {
            translatedMap.set(k, cleanV);
          }
        }
      } catch {
        // ignore batch rescue failure
      }
    }

    const out: LocalizedDialogueSegment[] = [];
    chunk.forEach((cue, idx) => {
      const candidate = (translatedMap.get(idx + 1) || '').replace(/\s+/g, ' ').trim();
      const translatedText = candidate || cue.text.replace(/\s+/g, ' ').trim();
      if (!translatedText) return;
      out.push({
        index: startIdx + out.length,
        startSec: Number(cue.startSec.toFixed(2)),
        endSec: Number(Math.max(cue.startSec + 0.35, cue.endSec).toFixed(2)),
        speakerGender: 'neutral',
        emotion: 'natural',
        sourceText: cue.text,
        translatedText,
      });
    });
    return out;
  };

  await Promise.all(
    Array.from({ length: workerCount }, (_, workerIdx) =>
      (async () => {
        const assignedAccount = readyAccounts[workerIdx % Math.max(1, readyAccounts.length)];
        while (true) {
          const c = nextChunkCursor;
          nextChunkCursor += 1;
          if (c >= totalChunks) break;

          const resSegs = await processSingleChunk(c, assignedAccount);
          chunkResults[c] = resSegs;
          completedChunks += 1;
          if (workerCount >= 2) {
            onProgress?.(
              `AI Muse đang dịch song song (${completedChunks}/${totalChunks} phân đoạn · ${workerCount} tài khoản cùng chạy)...`
            );
          } else {
            onProgress?.(
              `AI Muse (${assignedAccount?.label || 'Spark'}) xong đoạn ${completedChunks}/${totalChunks}...`
            );
          }
        }
      })()
    )
  );

  const translatedResults: LocalizedDialogueSegment[] = [];
  for (const segs of chunkResults) {
    for (const seg of segs) {
      translatedResults.push({
        ...seg,
        index: translatedResults.length,
      });
    }
  }

  // Repair Layer 3: Gemini Teacher quality audit & auto-learn any remaining omissions/awkward phrasing
  if (translatedResults.length > 0) {
    onProgress?.('Gemini Teacher đang soát lại toàn bộ bản dịch của Muse để chống sót chữ...');
    await geminiAuditAndRescueMuseTranslation({
      segments: translatedResults,
      videoTitle,
      targetLanguage: config.targetLanguage,
      pronounGuide: bible.pronounGuide,
      onProgress,
    });
  }

  return translatedResults;
}

async function extractLocalAudioAndOcrCues(params: {
  inputVideoPath: string;
  durationSec: number;
  hasAudio: boolean;
  videoTitle: string;
  config: BatchLocalizationConfig;
  workDir: string;
  onProgress?: (pct: number, label: string) => void;
}): Promise<{
  mergedCues: RawTimedCue[];
  detectedBox: DetectedSubtitleBox | null;
}> {
  const { inputVideoPath, durationSec, hasAudio, videoTitle, config, workDir, onProgress } = params;
  let audioCues: RawTimedCue[] = [];

  // Step 1 (Audio-First): Extract filtered vocal-enhanced 16kHz mono WAV + run faster-whisper
  if (hasAudio) {
    onProgress?.(85, `Local Whisper (${config.localWhisperModel}) đang lọc tạp âm & nhận dạng giọng nói...`);
    const fullAudioWav = path.join(workDir, 'local_src_16k.wav');
    const wavTimeoutMs = Math.max(
      300_000,
      Math.min(1_800_000, Math.round(durationSec * 2_000) + 120_000)
    );
    const extractFiltered = await spawnAsync(
      'ffmpeg',
      [
        '-y',
        '-i',
        inputVideoPath,
        '-vn',
        '-af',
        'highpass=f=85,lowpass=f=7600,dynaudnorm=f=150:g=13',
        '-ac',
        '1',
        '-ar',
        '16000',
        '-c:a',
        'pcm_s16le',
        fullAudioWav,
      ],
      { hardTimeoutMs: wavTimeoutMs, inactivityTimeoutMs: 150_000 }
    ).catch(() => ({ code: 1, stdout: '', stderr: '' }));

    if (extractFiltered.code !== 0 || !fs.existsSync(fullAudioWav)) {
      await spawnAsync(
        'ffmpeg',
        [
          '-y',
          '-i',
          inputVideoPath,
          '-vn',
          '-ac',
          '1',
          '-ar',
          '16000',
          '-c:a',
          'pcm_s16le',
          fullAudioWav,
        ],
        { hardTimeoutMs: wavTimeoutMs, inactivityTimeoutMs: 150_000 }
      );
    }

    const hintLanguage: 'zh' | 'auto' = /[\u4e00-\u9fff]/.test(videoTitle) ? 'zh' : 'auto';
    const asr = await transcribeAudioWithLocalWhisper({
      audioPath: fullAudioWav,
      model: config.localWhisperModel,
      workDir,
      durationSec,
      hintLanguage,
    });
    audioCues = asr.segments;
    try {
      if (fs.existsSync(fullAudioWav)) fs.unlinkSync(fullAudioWav);
    } catch {
      // ignore
    }
  }

  // Step 2 (OCR-Fallback): Run RapidOCR ONNX if audio has sparse dialogue, silent gaps >= 2.2s, or user forced 'always'
  const totalSpeechChars = audioCues.reduce((acc, s) => acc + s.text.length, 0);
  const coveredSpeechSec = audioCues.reduce((acc, s) => acc + Math.max(0, s.endSec - s.startSec), 0);
  const speechCoverageRatio = durationSec > 0 ? coveredSpeechSec / durationSec : 1;

  let hasSilentDialogueGap = false;
  if (audioCues.length > 0) {
    if (audioCues[0].startSec >= 5.5) hasSilentDialogueGap = true;
    for (let i = 1; i < audioCues.length && !hasSilentDialogueGap; i += 1) {
      if (audioCues[i].startSec - audioCues[i - 1].endSec >= 3.8) {
        hasSilentDialogueGap = true;
      }
    }
    if (durationSec > 0 && durationSec - audioCues[audioCues.length - 1].endSec >= 5.5) {
      hasSilentDialogueGap = true;
    }
  }

  const shouldRunOcr =
    config.localOcrMode === 'always' ||
    (config.localOcrMode === 'auto_fallback' &&
      (totalSpeechChars < 45 ||
        (durationSec >= 12 && speechCoverageRatio < 0.40) ||
        hasSilentDialogueGap));

  let ocrCues: RawTimedCue[] = [];
  let ocrDetectedBox: DetectedSubtitleBox | null = null;

  if (shouldRunOcr) {
    const pyInfo = await resolveLocalAiPython(false);
    if (pyInfo.rapidOcrInstalled) {
      onProgress?.(87, 'RapidOCR (ONNX) đang quét bù chữ cứng trên màn hình để chống sót đoạn...');
      const ocrRes = await extractHardsubWithLocalOcr({
        videoPath: inputVideoPath,
        durationSec,
        workDir,
        yOffsetPercent: Math.max(45, config.subBandTopPercent - 12),
        heightPercent: Math.min(55, 100 - Math.max(45, config.subBandTopPercent - 12)),
      });
      ocrCues = ocrRes.segments;
      ocrDetectedBox = ocrRes.detectedBox;
    }
  }

  const mergedCues = mergeAudioAndOcrCues(audioCues, ocrCues);
  return { mergedCues, detectedBox: ocrDetectedBox };
}

export async function runLocalAudioFirstOcrPipeline(params: {
  inputVideoPath: string;
  durationSec: number;
  hasAudio: boolean;
  videoTitle: string;
  config: BatchLocalizationConfig;
  workDir: string;
  onProgress?: (pct: number, label: string) => void;
}): Promise<{
  segments: LocalizedDialogueSegment[];
  detectedBox: DetectedSubtitleBox | null;
}> {
  const { videoTitle, config, onProgress } = params;

  return withLocalAiLock(async () => {
    const { mergedCues, detectedBox } = await extractLocalAudioAndOcrCues(params);
    if (mergedCues.length === 0) {
      return { segments: [], detectedBox };
    }

    // Step 3: Chunked contextual translation via Ollama (qwen2.5:3b / 7b) with num_ctx RAM lock + keep_alive: 0
    onProgress?.(
      88,
      `Ollama (${config.localOllamaModel}) đang dịch ngữ cảnh (${mergedCues.length} câu)...`
    );
    const translated = await translateSegmentsWithOllama({
      cues: mergedCues,
      videoTitle,
      config,
      onProgress: (msg) => onProgress?.(89, msg),
    });

    return {
      segments: translated,
      detectedBox,
    };
  });
}

export async function runMuseAudioFirstOcrPipeline(params: {
  inputVideoPath: string;
  durationSec: number;
  hasAudio: boolean;
  videoTitle: string;
  config: BatchLocalizationConfig;
  workDir: string;
  onProgress?: (pct: number, label: string) => void;
}): Promise<{
  segments: LocalizedDialogueSegment[];
  detectedBox: DetectedSubtitleBox | null;
}> {
  const { videoTitle, config, onProgress } = params;

  // Fail fast before heavy Whisper/OCR if Muse2API is offline or has 0 Muse accounts
  let museStatus = await getMuse2ApiStatus(false);
  if (!museStatus.reachable) {
    await autoStartLocalMuse2ApiOnServerBoot().catch(() => {});
    museStatus = await getMuse2ApiStatus(false);
  }
  if (!museStatus.reachable) {
    throw new Error(
      `Không kết nối được tới Muse2API (${museStatus.baseUrl}). Hãy mở Muse2API trong Cài đặt > Muse2API trước khi chạy chế độ AI Muse.`
    );
  }
  if (museStatus.status === 'auth_error') {
    throw new Error(
      museStatus.error || 'Muse2API từ chối xác thực (MUSE2API_KEY không khớp).'
    );
  }
  if (!museStatus.ready && museStatus.accountsCount === 0) {
    throw new Error(
      'Muse2API đang chạy nhưng chưa có tài khoản AI Muse nào. Hãy thêm Cookie tài khoản Muse trong Cài đặt > Muse2API.'
    );
  }

  // Only hold local CPU/RAM lock during Whisper + RapidOCR
  const { mergedCues, detectedBox } = await withLocalAiLock(() =>
    extractLocalAudioAndOcrCues(params)
  );
  if (mergedCues.length === 0) {
    return { segments: [], detectedBox };
  }

  onProgress?.(
    88,
    `AI Muse (${museStatus.healthyAccounts || museStatus.accountsCount || 1} tài khoản) đang dịch ngữ cảnh (${mergedCues.length} câu)...`
  );

  const translated = await translateSegmentsWithMuseSpark({
    cues: mergedCues,
    videoTitle,
    config,
    onProgress: (msg) => onProgress?.(89, msg),
  });

  return {
    segments: translated,
    detectedBox,
  };
}

export function isOllamaVisionModel(modelName: string): boolean {
  const lower = String(modelName || '').toLowerCase();
  return /(?:^|[:\-_/])(vl|vision|llava|minicpm-v|moondream|bakllava|qwen2\.5vl|qwen3-vl|gemma3|llama3\.2-vision|pixtral)/i.test(
    lower
  );
}

export async function resolveBestLocalOllamaModel(
  ollamaUrl?: string,
  preferredModel?: string
): Promise<{
  reachable: boolean;
  baseUrl: string;
  model: string;
  models: string[];
  error?: string;
}> {
  const baseUrl = normalizeOllamaUrl(ollamaUrl || process.env.OLLAMA_BASE_URL || DEFAULT_OLLAMA_URL);
  const envPreferred = String(preferredModel || process.env.OLLAMA_STUDIO_MODEL || process.env.OLLAMA_MODEL || '').trim();
  const tagInfo = await queryOllamaModels(baseUrl);
  if (!tagInfo.reachable) {
    return {
      reachable: false,
      baseUrl,
      model: envPreferred || 'qwen2.5:3b',
      models: [],
      error: tagInfo.error,
    };
  }

  const installed = tagInfo.models;
  if (installed.length === 0) {
    return {
      reachable: true,
      baseUrl,
      model: envPreferred || 'qwen2.5:3b',
      models: [],
      error: 'Ollama đang chạy nhưng chưa tải model nào. Hãy chạy: ollama pull qwen2.5:3b (hoặc qwen2.5:7b).',
    };
  }

  const pickByPrefix = (prefix: string) => {
    const p = prefix.toLowerCase();
    return (
      installed.find((m) => m.toLowerCase() === p) ||
      installed.find((m) => m.toLowerCase().startsWith(p))
    );
  };

  const chosen =
    (envPreferred ? pickByPrefix(envPreferred) : undefined) ||
    pickByPrefix('qwen2.5:7b') ||
    pickByPrefix('qwen2.5:3b') ||
    pickByPrefix('qwen3') ||
    pickByPrefix('qwen2.5') ||
    pickByPrefix('qwen') ||
    installed[0];

  return {
    reachable: true,
    baseUrl,
    model: chosen,
    models: installed,
  };
}

export async function callLocalOllamaChat(params: {
  systemPrompt?: string;
  userPrompt: string;
  ollamaUrl?: string;
  model?: string;
  jsonMode?: boolean;
  numCtx?: number;
  temperature?: number;
  imagesBase64?: string[];
  timeoutMs?: number;
  keepAlive?: string | number;
}): Promise<{ text: string; model: string; baseUrl: string }> {
  return withLocalAiLock(async () => {
    const resolved = await resolveBestLocalOllamaModel(params.ollamaUrl, params.model);
    if (!resolved.reachable) {
      throw new Error(
        `AI Local Offline (Ollama) chưa kết nối được tại ${resolved.baseUrl}. Hãy mở ứng dụng Ollama trên máy tính (hoặc chuyển sang hệ thống AI khác trong menu Studio).`
      );
    }
    if (resolved.models.length === 0) {
      throw new Error(
        resolved.error ||
          'Ollama chưa tải model nào. Hãy mở Cấu hình Lồng tiếng → Local Offline để tải qwen2.5:3b hoặc chạy: ollama pull qwen2.5:3b.'
      );
    }

    // If images were provided and a vision model is installed in Ollama, prefer the vision model automatically
    let targetModel = resolved.model;
    const rawImages = Array.isArray(params.imagesBase64) ? params.imagesBase64.filter(Boolean) : [];
    let attachImages = false;
    if (rawImages.length > 0) {
      if (isOllamaVisionModel(targetModel)) {
        attachImages = true;
      } else {
        const visionAlt = resolved.models.find((m) => isOllamaVisionModel(m));
        if (visionAlt) {
          targetModel = visionAlt;
          attachImages = true;
        }
      }
    }

    const numCtx = Math.max(2048, Math.min(12288, Math.round(Number(params.numCtx) || 4096)));
    const timeoutMs = Math.max(30_000, Math.min(360_000, Number(params.timeoutMs) || 210_000));
    const messages: any[] = [];
    if (params.systemPrompt?.trim()) {
      messages.push({ role: 'system', content: params.systemPrompt.trim() });
    }
    messages.push({
      role: 'user',
      content: params.userPrompt,
      ...(attachImages ? { images: rawImages.slice(0, 8) } : {}),
    });

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const isFallbackAttempt = attempt > 0;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const baseTemp = typeof params.temperature === 'number' ? params.temperature : 0.45;
        const res = await fetch(`${resolved.baseUrl}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            model: targetModel,
            stream: false,
            ...(params.jsonMode && !isFallbackAttempt ? { format: 'json' } : {}),
            keep_alive: params.keepAlive ?? '60s',
            options: {
              temperature: isFallbackAttempt ? Math.max(0.55, baseTemp + 0.15) : baseTemp,
              repeat_penalty: isFallbackAttempt ? 1.25 : 1.14,
              repeat_last_n: 128,
              num_ctx: numCtx,
            },
            messages,
          }),
        });

        if (!res.ok) {
          const errBody = await res.text().catch(() => '');
          if (
            !isFallbackAttempt &&
            /token repeat limit|prediction aborted/i.test(errBody)
          ) {
            console.warn(
              `[Local AI] ${targetModel} hit token repeat limit; retrying with higher repeat_penalty...`
            );
            continue;
          }
          throw new Error(
            `AI Local Offline (${targetModel}) lỗi HTTP ${res.status}: ${errBody.slice(0, 220) || res.statusText}`
          );
        }

        const data: any = await res.json();
        const text = String(data?.message?.content || '').trim();
        if (!text) {
          throw new Error(`AI Local Offline (${targetModel}) trả về phản hồi rỗng. Vui lòng thử lại.`);
        }
        return {
          text,
          model: targetModel,
          baseUrl: resolved.baseUrl,
        };
      } catch (err: any) {
        if (err?.name === 'AbortError') {
          throw new Error(
            `AI Local Offline (${targetModel}) phản hồi quá lâu (hết ${Math.round(timeoutMs / 1000)}s). Hãy thử giảm số cảnh hoặc dùng model nhẹ hơn (qwen2.5:3b).`
          );
        }
        throw err;
      } finally {
        clearTimeout(timer);
      }
    }
    throw new Error(`AI Local Offline (${targetModel}) không trả về phản hồi hợp lệ.`);
  });
}

