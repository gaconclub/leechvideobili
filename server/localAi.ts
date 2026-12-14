import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import type {
  BatchDubLanguage,
  BatchLocalizationConfig,
  LocalAiStatusInfo,
  LocalOcrSpeed,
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
  geminiAuditAndRescueMuseTranslationWithStatus,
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
  signal?: AbortSignal;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new Error('JOB_ABORTED');
  }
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
    if (opts.signal?.aborted) {
      reject(new Error('JOB_ABORTED'));
      return;
    }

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
      if (opts.signal) {
        opts.signal.removeEventListener('abort', onAbort);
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

    const onAbort = () => failTimeout('JOB_ABORTED');
    if (opts.signal) {
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }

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
  signal?: AbortSignal;
}): Promise<{ segments: RawTimedCue[]; language: string }> {
  throwIfAborted(params.signal);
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
    { hardTimeoutMs: whisperTimeoutMs, signal: params.signal }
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

export interface OcrTimeRange {
  startSec: number;
  endSec: number;
}

function normalizeOcrTimeRanges(
  ranges: OcrTimeRange[] | undefined,
  durationSec: number,
  mergeGapSec = 1.4
): OcrTimeRange[] {
  if (!Array.isArray(ranges) || ranges.length === 0) return [];
  const maxDur = durationSec > 0 ? durationSec : 36000;
  const cleaned = ranges
    .map((r) => ({
      startSec: Math.max(0, Math.min(maxDur, Number(r.startSec) || 0)),
      endSec: Math.max(0, Math.min(maxDur, Number(r.endSec) || 0)),
    }))
    .filter((r) => r.endSec - r.startSec >= 0.6)
    .sort((a, b) => a.startSec - b.startSec);

  const merged: OcrTimeRange[] = [];
  for (const r of cleaned) {
    const prev = merged[merged.length - 1];
    if (prev && r.startSec <= prev.endSec + mergeGapSec) {
      prev.endSec = Math.max(prev.endSec, r.endSec);
    } else {
      merged.push({ ...r });
    }
  }
  return merged;
}

function buildSpeechGuidedBoxScanRanges(
  speechSegments: Array<{ startSec: number; endSec: number }> | undefined,
  durationSec: number
): OcrTimeRange[] {
  if (!Array.isArray(speechSegments) || speechSegments.length === 0 || durationSec <= 0) {
    return [];
  }
  const padded: OcrTimeRange[] = speechSegments
    .filter((s) => Number.isFinite(s.startSec) && Number.isFinite(s.endSec) && s.endSec > s.startSec)
    .map((s) => ({
      startSec: Math.max(0, s.startSec - 0.15),
      endSec: Math.min(durationSec, s.endSec + 0.35),
    }));

  if (padded.length === 0) return [];

  let merged = normalizeOcrTimeRanges(padded, durationSec, 2.4);
  if (merged.length > 18) {
    merged = normalizeOcrTimeRanges(merged, durationSec, 4.0);
  }
  if (merged.length > 18) {
    merged = normalizeOcrTimeRanges(merged, durationSec, 6.5);
  }
  return merged;
}

function computeUncoveredSpeechGapRanges(audioCues: RawTimedCue[], durationSec: number): OcrTimeRange[] {
  if (audioCues.length === 0 || durationSec <= 0) return [];
  const sorted = [...audioCues].sort((a, b) => a.startSec - b.startSec);
  const gaps: OcrTimeRange[] = [];

  if (sorted[0].startSec >= 3.5) {
    gaps.push({ startSec: 0, endSec: Math.min(durationSec, sorted[0].startSec + 0.35) });
  }
  for (let i = 1; i < sorted.length; i += 1) {
    const prevEnd = sorted[i - 1].endSec;
    const nextStart = sorted[i].startSec;
    if (nextStart - prevEnd >= 2.8) {
      gaps.push({
        startSec: Math.max(0, prevEnd - 0.3),
        endSec: Math.min(durationSec, nextStart + 0.3),
      });
    }
  }
  const tailEnd = sorted[sorted.length - 1].endSec;
  if (durationSec - tailEnd >= 3.5) {
    gaps.push({ startSec: Math.max(0, tailEnd - 0.3), endSec: durationSec });
  }
  return normalizeOcrTimeRanges(gaps, durationSec);
}

export async function extractHardsubWithLocalOcr(params: {
  videoPath: string;
  durationSec: number;
  workDir: string;
  yOffsetPercent?: number;
  heightPercent?: number;
  fps?: number;
  speedMode?: LocalOcrSpeed;
  maxSkips?: number;
  timeRanges?: OcrTimeRange[];
  mergeGapSec?: number;
  signal?: AbortSignal;
}): Promise<{ segments: RawTimedCue[]; detectedBox: DetectedSubtitleBox | null }> {
  throwIfAborted(params.signal);
  const pyInfo = await resolveLocalAiPython(false);
  if (!pyInfo.py || !pyInfo.rapidOcrInstalled) {
    return { segments: [], detectedBox: null };
  }

  const framesDir = path.join(params.workDir, `ocr_frames_${Date.now()}`);
  fs.mkdirSync(framesDir, { recursive: true });
  const outJson = path.join(params.workDir, 'local_rapidocr.json');

  const isFast = params.speedMode !== 'balanced';
  const yOffsetPct = Math.max(40, Math.min(85, params.yOffsetPercent ?? 62));
  const hRatioPct = Math.max(12, Math.min(100 - yOffsetPct, params.heightPercent ?? (100 - yOffsetPct)));
  const defaultFps = isFast
    ? params.durationSec > 180
      ? 0.55
      : params.durationSec > 60
        ? 0.65
        : 0.75
    : params.durationSec > 240
      ? 0.8
      : 1.0;
  const fps = Math.max(0.25, Math.min(2.5, params.fps ?? defaultFps));
  const maxWidth = isFast ? 540 : 640;
  const maxSkips = Math.max(1, Math.min(6, params.maxSkips ?? (isFast ? 4 : 2)));
  const cpuThreads = Math.max(2, Math.min(6, Math.floor((os.cpus()?.length || 4) / 2)));

  try {
    const yFactor = (yOffsetPct / 100).toFixed(3);
    const hFactor = (hRatioPct / 100).toFixed(3);
    const cropScaleExpr = `crop=iw:ih*${hFactor}:0:ih*${yFactor},scale='min(${maxWidth},iw)':-2`;
    const vfExpr = `fps=${fps},${cropScaleExpr}`;

    const ocrFrameTimeoutMs = Math.max(
      600_000,
      Math.min(3_600_000, Math.round(params.durationSec * 4_000) + 120_000)
    );

    const normalizedRanges = normalizeOcrTimeRanges(
      params.timeRanges,
      params.durationSec,
      params.mergeGapSec ?? 1.4
    );
    if (normalizedRanges.length > 0) {
      const rangeResults: { file: string; ts: number }[][] = new Array(normalizedRanges.length);
      const EXTRACT_CONCURRENCY = 3;

      for (let batchStart = 0; batchStart < normalizedRanges.length; batchStart += EXTRACT_CONCURRENCY) {
        throwIfAborted(params.signal);
        const batchEnd = Math.min(normalizedRanges.length, batchStart + EXTRACT_CONCURRENCY);
        await Promise.all(
          Array.from({ length: batchEnd - batchStart }, async (_, offset) => {
            const gIdx = batchStart + offset;
            const range = normalizedRanges[gIdx];
            const segLen = Math.max(0.6, range.endSec - range.startSec);
            const prefix = `gap_${String(gIdx + 1).padStart(3, '0')}_`;

            // For short isolated intervals (< 1.15 frame steps), capture near the middle of the line
            // rather than at the very edge (t = startSec) where subtitle text may not be rendered yet.
            if (segLen < 1.15 / fps) {
              const midTs = Math.min(
                Math.max(0, range.endSec - 0.1),
                range.startSec + Math.min(0.6, segLen * 0.4)
              );
              const outFile = path.join(framesDir, `${prefix}00001.jpg`);
              await spawnAsync(
                'ffmpeg',
                [
                  '-y',
                  '-ss',
                  midTs.toFixed(2),
                  '-i',
                  params.videoPath,
                  '-frames:v',
                  '1',
                  '-vf',
                  cropScaleExpr,
                  '-q:v',
                  '6',
                  outFile,
                ],
                { hardTimeoutMs: ocrFrameTimeoutMs, inactivityTimeoutMs: 120_000, signal: params.signal }
              );
              rangeResults[gIdx] = fs.existsSync(outFile)
                ? [{ file: outFile, ts: Number(midTs.toFixed(2)) }]
                : [];
              return;
            }

            await spawnAsync(
              'ffmpeg',
              [
                '-y',
                '-ss',
                range.startSec.toFixed(2),
                '-t',
                segLen.toFixed(2),
                '-i',
                params.videoPath,
                '-vf',
                vfExpr,
                '-q:v',
                '6',
                path.join(framesDir, `${prefix}%05d.jpg`),
              ],
              { hardTimeoutMs: ocrFrameTimeoutMs, inactivityTimeoutMs: 120_000, signal: params.signal }
            );
            const gapFiles = (await fs.promises.readdir(framesDir))
              .filter((f) => f.startsWith(prefix) && f.endsWith('.jpg'))
              .sort();
            rangeResults[gIdx] = gapFiles.map((f, frameIdx) => ({
              file: path.join(framesDir, f),
              ts: Number(Math.min(range.endSec, range.startSec + frameIdx / fps).toFixed(2)),
            }));
          })
        );
      }

      const manifestEntries = rangeResults
        .flat()
        .sort((a, b) => a.ts - b.ts);
      if (manifestEntries.length === 0) {
        return { segments: [], detectedBox: null };
      }
      await fs.promises.writeFile(
        path.join(framesDir, 'frames_manifest.json'),
        JSON.stringify(manifestEntries),
        'utf8'
      );
    } else {
      await spawnAsync(
        'ffmpeg',
        [
          '-y',
          '-i',
          params.videoPath,
          '-vf',
          vfExpr,
          '-q:v',
          '6',
          path.join(framesDir, 'frame_%05d.jpg'),
        ],
        { hardTimeoutMs: ocrFrameTimeoutMs, inactivityTimeoutMs: 180_000, signal: params.signal }
      );
    }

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
        '--cpu-threads',
        String(cpuThreads),
        '--max-skips',
        String(maxSkips),
        '--out',
        outJson,
      ],
      { hardTimeoutMs: ocrScriptTimeoutMs, signal: params.signal }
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
  speedMode?: LocalOcrSpeed;
  speechSegments?: Array<{ startSec: number; endSec: number }>;
  ocrDisabled?: boolean;
  signal?: AbortSignal;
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
  const cpuThreads = Math.max(2, Math.min(6, Math.floor((os.cpus()?.length || 4) / 2)));

  try {
    const sampleFractions = [0.06, 0.15, 0.24, 0.34, 0.44, 0.54, 0.64, 0.74, 0.84, 0.93];
    const PROBE_CONCURRENCY = 4;
    for (let i = 0; i < sampleFractions.length; i += PROBE_CONCURRENCY) {
      throwIfAborted(params.signal);
      const batch = sampleFractions.slice(i, i + PROBE_CONCURRENCY);
      await Promise.all(
        batch.map((frac, offset) => {
          const idx = i + offset;
          const ts = Math.max(0.2, Math.min(params.durationSec - 0.2, params.durationSec * frac));
          return spawnAsync(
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
              `crop=iw:ih*0.54:0:ih*0.46,scale='min(640,iw)':-2`,
              '-q:v',
              '5',
              path.join(probeDir, `frame_${String(idx + 1).padStart(4, '0')}.jpg`),
            ],
            { hardTimeoutMs: 15_000, signal: params.signal }
          ).catch(() => {});
        })
      );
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
        '--cpu-threads',
        String(cpuThreads),
        '--probe-only',
        '--out',
        outJson,
      ],
      { hardTimeoutMs: 45_000, signal: params.signal }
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

      // Follow up with a narrow-strip timed scan (~10-14% frame height) so each subtitle cue
      // is blurred/removed ONLY at its exact text width & timestamp instead of a full-video bar.
      // When ASR speech timestamps are available, restrict extraction & OCR to speech-active
      // windows (when they meaningfully skip silence) and use sparser sampling for box-only detection.
      if (params.durationSec > 0 && params.durationSec <= 600) {
        const bandTop = Math.max(35, Math.floor(probeBox.yPercent - 3));
        const bandHeight = Math.max(10, Math.min(100 - bandTop, Math.ceil(probeBox.hPercent + 6)));

        const speechRanges = buildSpeechGuidedBoxScanRanges(params.speechSegments, params.durationSec);
        const speechSpanSec = speechRanges.reduce((sum, r) => sum + (r.endSec - r.startSec), 0);
        const useSpeechGuidedRanges =
          speechRanges.length > 0 && speechSpanSec > 0 && speechSpanSec < params.durationSec * 0.78;

        const useSparseBoxFps = params.ocrDisabled || params.speedMode !== 'balanced';
        const boxFps = useSparseBoxFps
          ? params.durationSec > 180
            ? 0.32
            : params.durationSec > 60
              ? 0.38
              : 0.45
          : params.durationSec > 180
            ? 0.42
            : 0.5;
        const boxMaxSkips = useSparseBoxFps ? 5 : 4;

        const timedRes = await extractHardsubWithLocalOcr({
          videoPath: params.videoPath,
          durationSec: params.durationSec,
          workDir: params.workDir,
          yOffsetPercent: bandTop,
          heightPercent: bandHeight,
          fps: boxFps,
          speedMode: params.speedMode || 'fast',
          maxSkips: boxMaxSkips,
          ...(useSpeechGuidedRanges ? { timeRanges: speechRanges, mergeGapSec: 2.4 } : {}),
          signal: params.signal,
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

const SOURCE_TERMINAL_PUNCT_RE = /[。？！?!….]\s*$/;

function joinSourceClauseText(a: string, b: string): string {
  const left = a.trim();
  const right = b.trim();
  if (!left) return right;
  if (!right) return left;
  const endsCjk = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af，、；：。？！]$/.test(left);
  const startsCjk = /^[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af，、；：。？！]/.test(right);
  if (endsCjk && startsCjk) {
    return `${left} ${right}`.replace(/([\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff])\s+([\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff])/g, '$1$2');
  }
  return `${left} ${right}`;
}

/**
 * Consolidates ultra-short breath-split Whisper fragments belonging to ONE incomplete spoken clause
 * before translation so translators receive full grammatical units instead of half-clauses.
 */
function stabilizeCuesForContextualTranslation(cues: RawTimedCue[]): RawTimedCue[] {
  if (cues.length <= 1) return cues.map((c) => ({ ...c }));
  const sorted = [...cues]
    .filter((c) => c.text.trim().length > 0)
    .sort((a, b) => a.startSec - b.startSec);

  const out: RawTimedCue[] = [];
  for (const cur of sorted) {
    const cleanText = cur.text.replace(/\s+/g, ' ').trim();
    if (!cleanText) continue;
    const prev = out[out.length - 1];
    if (!prev) {
      out.push({ startSec: cur.startSec, endSec: cur.endSec, text: cleanText });
      continue;
    }

    const gap = cur.startSec - prev.endSec;
    const combinedSpan = cur.endSec - prev.startSec;
    const prevEndsSentence = SOURCE_TERMINAL_PUNCT_RE.test(prev.text);
    const joinedPreview = joinSourceClauseText(prev.text, cleanText);
    const cjkLen = countCjkChars(joinedPreview);
    const looksDuplicate = prev.text === cleanText && gap <= 0.35;

    if (looksDuplicate) {
      prev.endSec = Math.max(prev.endSec, cur.endSec);
      continue;
    }

    const fitsBudget = cjkLen > 0 ? cjkLen <= 28 : joinedPreview.length <= 52;

    if (!prevEndsSentence && gap >= -0.25 && gap <= 0.36 && combinedSpan <= 5.2 && fitsBudget) {
      prev.endSec = Math.max(prev.endSec, cur.endSec);
      prev.text = joinedPreview;
      continue;
    }

    out.push({ startSec: cur.startSec, endSec: cur.endSec, text: cleanText });
  }
  return out;
}

function computeContinuationFlags(cues: RawTimedCue[]): boolean[] {
  return cues.map((cue, idx) => {
    if (idx === 0) return false;
    const prev = cues[idx - 1];
    const gap = cue.startSec - prev.endSec;
    return !SOURCE_TERMINAL_PUNCT_RE.test(prev.text) && gap <= 1.25;
  });
}

function parsePolishCorrections(rawText: string, expectedCount: number): Map<number, string> {
  const map = new Map<number, string>();
  const cleaned = String(rawText || '')
    .replace(/^```(?:json)?/i, '')
    .replace(/```$/i, '')
    .trim();

  const tryExtract = (str: string): any => {
    try {
      return JSON.parse(str);
    } catch {
      const sObj = str.indexOf('{');
      const eObj = str.lastIndexOf('}');
      if (sObj >= 0 && eObj > sObj) {
        try {
          return JSON.parse(str.slice(sObj, eObj + 1));
        } catch {
          // continue
        }
      }
      const sArr = str.indexOf('[');
      const eArr = str.lastIndexOf(']');
      if (sArr >= 0 && eArr > sArr) {
        try {
          return JSON.parse(str.slice(sArr, eArr + 1));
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
    : Array.isArray(parsed?.corrections)
    ? parsed.corrections
    : Array.isArray(parsed?.items)
    ? parsed.items
    : null;
  if (arr) {
    for (const item of arr) {
      const id = Number(item?.id ?? item?.index);
      const txt = String(
        item?.fixedTranslation ?? item?.fixed ?? item?.translated ?? item?.text ?? ''
      )
        .replace(/\s+/g, ' ')
        .trim();
      if (Number.isFinite(id) && id >= 1 && id <= expectedCount && txt) {
        map.set(id, txt);
      }
    }
  }
  return map;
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
  onStageProgress?: (progress: number, detail?: string) => void;
  signal?: AbortSignal;
}): Promise<LocalizedDialogueSegment[]> {
  const { cues, videoTitle, config, onProgress, onStageProgress, signal } = params;
  if (cues.length === 0) return [];
  throwIfAborted(signal);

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

  const workingCues = stabilizeCuesForContextualTranslation(cues);
  const continuationFlags = computeContinuationFlags(workingCues);

  onProgress?.(`Ollama (${matchedModel}) đang phân tích bối cảnh & xưng hô nhân vật...`);
  onStageProgress?.(8, `Phân tích bối cảnh (${matchedModel})`);
  const bible = await analyzeLocalPronounBible({
    ollamaUrl,
    model: matchedModel,
    numCtx,
    cues: workingCues,
    videoTitle,
    config,
  });

  // Smaller 10-line chunks prevent qwen2.5:3b from slipping into English or losing JSON IDs
  const CHUNK_SIZE = 10;
  const totalChunks = Math.ceil(workingCues.length / CHUNK_SIZE);
  const translatedResults: LocalizedDialogueSegment[] = [];

  for (let c = 0; c < totalChunks; c += 1) {
    throwIfAborted(signal);
    const startIdx = c * CHUNK_SIZE;
    const chunk = workingCues.slice(startIdx, startIdx + CHUNK_SIZE);
    const isLastChunk = c === totalChunks - 1;
    const willRunPolishAfter = isVi && workingCues.length >= 4;

    const msg = `Ollama (${matchedModel}) đang dịch ngữ cảnh đoạn ${c + 1}/${totalChunks} (${langMeta.vi})...`;
    onProgress?.(msg);
    onStageProgress?.(
      Math.min(92, 12 + Math.round(((c + 0.3) / Math.max(1, totalChunks)) * 78)),
      `Đoạn ${c + 1}/${totalChunks}`
    );

    const payloadItems = chunk.map((cue, idx) => {
      const isCont = continuationFlags[startIdx + idx];
      return {
        id: idx + 1,
        sec: Number(Math.max(0.4, cue.endSec - cue.startSec).toFixed(1)),
        ...(isCont ? { cont: true } : {}),
        text: cue.text.replace(/(.)\1{5,}/g, '$1$1$1'),
      };
    });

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
          `LUẬT TUYỆT ĐỐI ĐỂ CÂU DỊCH HAY VÀ DỄ HIỂU:`,
          `1. ĐÚNG NGỮ PHÁP NÓI TIẾNG VIỆT, CẤM DỊCH WORD-BY-WORD: Đảo lại trật tự định ngữ ("的"), cụm "把/被", "对...来说", "之所以..." sang câu nói Việt thuần túy nghe phát hiểu ngay; tránh từ Hán-Việt sáo rỗng ("tiến hành", "phát sinh", "cái người mà...").`,
          `2. MẠCH NỐI GIỮA CÁC CÂU: Những mục có "cont": true là vế nối tiếp của câu ngay trước đó — phải dùng từ nối tự nhiên (thì, mà, nên, rồi...) để khi đọc nối sang nhau thành câu Tiếng Việt hoàn chỉnh, không cụt nghĩa.`,
          `3. Dịch ĐỦ Ý TẤT CẢ các câu trong "items" sang 100% TIẾNG VIỆT CÓ DẤU, tự suy luận sửa lỗi nghe nhầm đồng âm (Whisper ASR) để câu luôn có nghĩa hợp lý.`,
          `4. TUYỆT ĐỐI CẤM trả về tiếng Anh hay sót chữ Hán. Chọn đại từ xưng hô đúng bối cảnh trên, không dịch máy móc "我/你" thành "tôi/bạn".`,
          `5. Câu dịch gọn vừa đủ đọc tự nhiên trong "sec" giây.`,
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
          `1. Translate EVERY item strictly into natural spoken ${langMeta.en} (reordering syntax naturally instead of literal word-by-word translation). NEVER leave Chinese characters untranslated.`,
          `2. Items with "cont": true continue the previous sentence grammatically — keep clause flow smooth.`,
          `3. Fix any ASR homophone typos using full context.`,
          `4. Output valid JSON ONLY: {"items":[{"id":1,"translated":"..."}]} with all IDs 1..${payloadItems.length}.`,
        ]
          .filter(Boolean)
          .join('\n');

    const userContent = prevContextLines
      ? isVi
        ? `Các câu ngay trước đó (CHỈ ĐỂ THAM KHẢO MẠCH TRUYỆN VÀ XƯNG HÔ, KHÔNG DỊCH LẠI):\n${prevContextLines}\n\nHãy dịch danh sách sau sang 100% Tiếng Việt tự nhiên dễ hiểu:\n${JSON.stringify({ items: payloadItems })}`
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
            keep_alive: isLastChunk && !willRunPolishAfter ? 0 : '30s',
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

  if (isVi && translatedResults.length >= 4) {
    const POLISH_BATCH = 14;
    const totalPolishBatches = Math.ceil(translatedResults.length / POLISH_BATCH);
    for (let p = 0; p < translatedResults.length; p += POLISH_BATCH) {
      const batchIdx = Math.floor(p / POLISH_BATCH) + 1;
      const isFinalPolish = p + POLISH_BATCH >= translatedResults.length;
      const slice = translatedResults.slice(p, p + POLISH_BATCH);
      onProgress?.(
        `Ollama (${matchedModel}) đang chuốt lại câu chữ tiếng Việt cho mượt & dễ hiểu (${batchIdx}/${totalPolishBatches})...`
      );
      const prevBridge =
        p > 0
          ? translatedResults
              .slice(Math.max(0, p - 2), p)
              .map((s) => `- "${s.sourceText}" => "${s.translatedText}"`)
              .join('\n')
          : '';
      const polishPayload = slice.map((seg, idx) => ({
        id: idx + 1,
        sec: Number(Math.max(0.5, seg.endSec - seg.startSec).toFixed(1)),
        source: seg.sourceText,
        draft: seg.translatedText,
      }));
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 90_000);
      try {
        const polishPrompt = [
          `Bạn là biên tập viên lồng tiếng Việt. Đọc liên tiếp kịch bản dưới đây (${bible.pronounGuide}):`,
          prevBridge ? `Câu liền trước:\n${prevBridge}` : '',
          `Danh sách:\n${JSON.stringify(polishPayload)}`,
          `CHỈ sửa những dòng bị: dịch word-by-word ngược ngữ pháp Việt, khó hiểu/tối nghĩa, đứt mạch với câu trước, sai xưng hô hoặc sai nghĩa do ASR nghe nhầm.`,
          `Câu nào đã tự nhiên dễ hiểu thì BỎ QUA. Chỉ trả về JSON: {"corrections":[{"id":1,"fixedTranslation":"..."}]}`,
        ]
          .filter(Boolean)
          .join('\n');

        const pRes = await fetch(`${ollamaUrl}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: ctrl.signal,
          body: JSON.stringify({
            model: matchedModel,
            stream: false,
            format: 'json',
            keep_alive: isFinalPolish ? 0 : '30s',
            options: {
              temperature: 0.25,
              repeat_penalty: 1.16,
              repeat_last_n: 128,
              num_predict: 620,
              num_ctx: numCtx,
            },
            messages: [{ role: 'user', content: polishPrompt }],
          }),
        });
        if (pRes.ok) {
          const pData: any = await pRes.json();
          const fixMap = parsePolishCorrections(String(pData?.message?.content || ''), slice.length);
          for (const [id, fixed] of fixMap.entries()) {
            const targetSeg = slice[id - 1];
            if (targetSeg && !localTranslationNeedsRepair(fixed, targetSeg.sourceText, 'vi')) {
              targetSeg.translatedText = fixed;
            }
          }
        }
      } catch {
        // non-fatal
      } finally {
        clearTimeout(timer);
      }
    }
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
  onStageProgress?: (progress: number, detail?: string) => void;
  signal?: AbortSignal;
}): Promise<LocalizedDialogueSegment[]> {
  const { cues, videoTitle, config, onProgress, onStageProgress, signal } = params;
  if (cues.length === 0) return [];
  throwIfAborted(signal);

  const langMeta = LANGUAGE_NAME_MAP[config.targetLanguage] || LANGUAGE_NAME_MAP.vi;
  const styleRule = STYLE_PROMPT_VI[config.translationStyle] || STYLE_PROMPT_VI.natural_drama;
  const isVi = config.targetLanguage === 'vi';

  const workingCues = stabilizeCuesForContextualTranslation(cues);
  const continuationFlags = computeContinuationFlags(workingCues);

  onProgress?.(`Gemini Teacher & AI Muse đang chuẩn bị bối cảnh, sửa lỗi thoại và chốt xưng hô...`);
  onStageProgress?.(8, 'Chuẩn bị bối cảnh & xưng hô');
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

    const payloadItems = chunk.map((cue, idx) => {
      const isCont = continuationFlags[startIdx + idx];
      return {
        id: idx + 1,
        sec: Number(Math.max(0.4, cue.endSec - cue.startSec).toFixed(1)),
        ...(isCont ? { cont: true } : {}),
        text: cue.text.replace(/(.)\1{5,}/g, '$1$1$1'),
      };
    });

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
          `Bạn là đạo diễn lồng tiếng Việt chuyên nghiệp được Gemini đào tạo bài bản, dịch lời thoại video (chủ yếu tiếng Trung) sang 100% Tiếng Việt có dấu tự nhiên, trôi chảy, nghe một lần hiểu ngay.`,
          `Tiêu đề video: ${videoTitle || 'Video ngắn'}.`,
          `Thể loại & bối cảnh: ${bible.genre} — ${bible.contextSummary}.`,
          `QUY TẮC XƯNG HÔ BẮT BUỘC (GIỮ THỐNG NHẤT XUYÊN SUỐT): ${bible.pronounGuide}`,
          `Phong cách: ${styleRule}`,
          config.voiceStylePrompt ? `Chỉ đạo thêm: ${config.voiceStylePrompt}` : '',
          videoGlossaryBlock,
          trainedBlock,
          `LUẬT TUYỆT ĐỐI ĐỂ DỊCH ĐỦ Ý MÀ VẪN HAY, DỄ HIỂU:`,
          `1. CẤM DỊCH WORD-BY-WORD GIỮ TRẬT TỰ CHỮ HÁN: Phải sắp xếp lại ngữ pháp đúng kiểu người Việt nói (đảo cụm định ngữ trước "的", cấu trúc "把/被", "对...来说", "之所以...是因为", "一...就..."). Tránh từ Hán-Việt sáo rỗng ("tiến hành", "phát sinh", "nói một cách đơn giản", "tên này/cô ả" khi không phải chửi bới).`,
          `2. NỐI MẠCH CÂU BỊ NGẮT NHỊP: Mọi câu có "cont": true là vế tiếp theo của câu ngay trước đó. Phải dùng từ nối tự nhiên (thì, mà, nên, rồi, hóa ra...) sao cho đọc nối liền 2 câu thành một ý Tiếng Việt mượt mà, tuyệt đối không làm câu bị cụt chủ ngữ hoặc cụt nghĩa.`,
          `3. ĐỦ Ý & TỰ SỬA LỖI ĐỒNG ÂM (ASR/OCR): Giữ đủ mọi tình tiết, số liệu của TỪNG id trong "items"; nếu Whisper/OCR nghe nhầm chữ đồng âm tiếng Trung khiến câu tối nghĩa, hãy dựa vào toàn đoạn để suy luận đúng nghĩa rồi dịch cho xuôi tai.`,
          `4. TUYỆT ĐỐI CẤM trả về tiếng Anh hay sót chữ Hán. Chọn đúng xưng hô theo bối cảnh trên, không máy móc dịch "我/你" thành "tôi/bạn".`,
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
          `1. Translate EVERY clause naturally into idiomatic ${langMeta.en} (never stiff word-for-word calques). Do NOT omit details or summarize. NEVER leave Chinese characters untranslated.`,
          `2. Items marked "cont": true grammatically continue the previous line — keep sentence flow seamless.`,
          `3. Fix any ASR/OCR homophone typos using full context.`,
          `4. Output ONLY valid JSON (no markdown prose): {"items":[{"id":1,"translated":"..."}]} with all IDs 1..${payloadItems.length}.`,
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
          throwIfAborted(signal);
          const c = nextChunkCursor;
          nextChunkCursor += 1;
          if (c >= totalChunks) break;

          const resSegs = await processSingleChunk(c, assignedAccount);
          chunkResults[c] = resSegs;
          completedChunks += 1;
          const stagePct = Math.min(78, 15 + Math.round((completedChunks / Math.max(1, totalChunks)) * 63));
          if (workerCount >= 2) {
            onProgress?.(
              `AI Muse đang dịch song song (${completedChunks}/${totalChunks} phân đoạn · ${workerCount} tài khoản cùng chạy)...`
            );
            onStageProgress?.(stagePct, `${completedChunks}/${totalChunks} đoạn (${workerCount} luồng)`);
          } else {
            onProgress?.(
              `AI Muse (${assignedAccount?.label || 'Spark'}) xong đoạn ${completedChunks}/${totalChunks}...`
            );
            onStageProgress?.(stagePct, `${completedChunks}/${totalChunks} đoạn`);
          }
        }
      })()
    )
  );

  throwIfAborted(signal);
  const translatedResults: LocalizedDialogueSegment[] = [];
  for (const segs of chunkResults) {
    for (const seg of segs) {
      translatedResults.push({
        ...seg,
        index: translatedResults.length,
      });
    }
  }

  let unauditedIndices: number[] = [];
  let geminiAuditedSome = false;
  if (geminiCoachWillAudit && translatedResults.length > 0) {
    onProgress?.('Gemini Teacher đang biên tập lại mạch thoại & sửa câu khó hiểu...');
    onStageProgress?.(82, 'Gemini Teacher biên tập mạch thoại');
    const auditRes = await geminiAuditAndRescueMuseTranslationWithStatus({
      segments: translatedResults,
      videoTitle,
      targetLanguage: config.targetLanguage,
      pronounGuide: bible.pronounGuide,
      onProgress,
    });
    geminiAuditedSome = auditRes.auditedBatches > 0;
    unauditedIndices = auditRes.unauditedIndices || [];
  } else {
    unauditedIndices = translatedResults.map((_, idx) => idx);
  }
  onStageProgress?.(95, `Hoàn tất dịch ${translatedResults.length} câu`);

  const polishTargets = geminiAuditedSome
    ? unauditedIndices
        .map((idx) => translatedResults[idx])
        .filter((seg): seg is LocalizedDialogueSegment => Boolean(seg))
    : translatedResults;

  if (isVi && polishTargets.length >= 4 && (!geminiCoachWillAudit || !geminiAuditedSome || polishTargets.length > 0)) {
    const POLISH_WINDOW = 34;
    const totalPolishWindows = Math.ceil(polishTargets.length / POLISH_WINDOW);
    onProgress?.(
      geminiAuditedSome
        ? `AI Muse đang rà soát bổ sung ${polishTargets.length} câu chưa qua Gemini...`
        : `AI Muse đang biên tập rà soát chéo toàn bộ ${polishTargets.length} câu cho mượt mà & dễ hiểu...`
    );
    let musePolishedCount = 0;

    for (let p = 0; p < polishTargets.length; p += POLISH_WINDOW) {
      const wIdx = Math.floor(p / POLISH_WINDOW);
      const slice = polishTargets.slice(p, p + POLISH_WINDOW);
      const firstSegIdx = slice[0]?.index ?? 0;
      const prevBridge =
        firstSegIdx > 0
          ? translatedResults
              .slice(Math.max(0, firstSegIdx - 2), firstSegIdx)
              .map((s) => `- "${s.sourceText}" => "${s.translatedText}"`)
              .join('\n')
          : '';
      const polishPayload = slice.map((seg, idx) => ({
        id: idx + 1,
        sec: Number(Math.max(0.5, seg.endSec - seg.startSec).toFixed(1)),
        source: seg.sourceText,
        draft: seg.translatedText,
      }));

      try {
        const polishPrompt = [
          `Bạn là Đạo diễn lồng tiếng Việt cao cấp đang đọc rà soát kịch bản vừa dịch cho video "${videoTitle || 'Video ngắn'}".`,
          `Bối cảnh: ${bible.genre} — ${bible.contextSummary}.`,
          `Quy tắc xưng hô CỐ ĐỊNH: ${bible.pronounGuide}.`,
          prevBridge ? `Câu liền trước để giữ mạch nối:\n${prevBridge}` : '',
          `Kịch bản hiện tại (gốc Trung -> nháp Tiếng Việt):\n${JSON.stringify(polishPayload)}`,
          `NHIỆM VỤ BIÊN TẬP LÀM MƯỢT LỜI THOẠI:`,
          `1. SỬA MỌI DÒNG bị một trong các bệnh sau:`,
          `   - Dịch word-by-word giữ nguyên cấu trúc chữ Hán khiến câu nghe sượng, lủng củng, khó hiểu hoặc Hán-Việt nặng nề.`,
          `   - Đứt mạch giữa 2 dòng liên tiếp (bị chia vế ở bản gốc nên dịch riêng lẻ bị cụt nghĩa). Phải chỉnh vế trước/sau ăn khớp tự nhiên thành câu Việt hoàn chỉnh.`,
          `   - Sai nghĩa do Whisper nghe nhầm chữ đồng âm tiếng Trung — suy luận theo cả đoạn để sửa đúng nghĩa thực tế.`,
          `   - Đổi xưng hô lung tung giữa các đoạn hoặc sót chữ/còn chữ Hán/tiếng Anh.`,
          `2. Câu nào đã ĐỦ Ý, ĐÚNG XƯNG HÔ và NGHE MƯỢT DỄ HIỂU thì BỎ QUA không cần xuất lại.`,
          `3. Chỉ xuất DUY NHẤT JSON hợp lệ: {"corrections":[{"id":1,"fixedTranslation":"..."}]}. Nếu mọi câu đều mượt xuất {"corrections":[]}.`,
        ]
          .filter(Boolean)
          .join('\n');

        const polishRes = await chatWithMuse2ApiSparkFailover(
          [{ role: 'user', content: polishPrompt }],
          {
            timeoutSec: 95,
            label: `vi-polish-${wIdx + 1}/${totalPolishWindows}`,
          }
        );
        const fixMap = parsePolishCorrections(polishRes.text, slice.length);
        for (const [id, fixed] of fixMap.entries()) {
          const seg = slice[id - 1];
          if (
            seg &&
            fixed !== seg.translatedText &&
            !localTranslationNeedsRepair(fixed, seg.sourceText, 'vi')
          ) {
            seg.translatedText = fixed;
            musePolishedCount += 1;
          }
        }
      } catch {
        // Non-fatal
      }
    }

    if (musePolishedCount > 0) {
      onProgress?.(`AI Muse đã chuốt mượt lại ${musePolishedCount} câu thoại cho tự nhiên & dễ hiểu.`);
    }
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
  onStageProgress?: (stage: 'asr_ocr' | 'translate', progress: number, detail?: string) => void;
  signal?: AbortSignal;
}): Promise<{
  mergedCues: RawTimedCue[];
  detectedBox: DetectedSubtitleBox | null;
}> {
  const { inputVideoPath, durationSec, hasAudio, videoTitle, config, workDir, onProgress, onStageProgress, signal } = params;
  throwIfAborted(signal);
  let audioCues: RawTimedCue[] = [];

  // Step 1 (Audio-First): Extract filtered vocal-enhanced 16kHz mono WAV + run faster-whisper
  if (hasAudio) {
    onProgress?.(85, `Local Whisper (${config.localWhisperModel}) đang lọc tạp âm & nhận dạng giọng nói...`);
    onStageProgress?.('asr_ocr', 15, `Tách âm thanh (${config.localWhisperModel})`);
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
      { hardTimeoutMs: wavTimeoutMs, inactivityTimeoutMs: 150_000, signal }
    ).catch((err) => {
      if (String(err?.message || '').includes('JOB_ABORTED')) throw err;
      return { code: 1, stdout: '', stderr: '' };
    });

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
        { hardTimeoutMs: wavTimeoutMs, inactivityTimeoutMs: 150_000, signal }
      );
    }

    onStageProgress?.('asr_ocr', 35, `Whisper (${config.localWhisperModel}) đang nhận dạng`);
    const hintLanguage: 'zh' | 'auto' = /[\u4e00-\u9fff]/.test(videoTitle) ? 'zh' : 'auto';
    const asr = await transcribeAudioWithLocalWhisper({
      audioPath: fullAudioWav,
      model: config.localWhisperModel,
      workDir,
      durationSec,
      hintLanguage,
      signal,
    });
    audioCues = asr.segments;
    onStageProgress?.('asr_ocr', 65, `Nhận dạng xong ${audioCues.length} câu thoại`);
    try {
      if (fs.existsSync(fullAudioWav)) fs.unlinkSync(fullAudioWav);
    } catch {
      // ignore
    }
  }

  throwIfAborted(signal);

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
      const needFullBoxesForSubRemoval = config.removeChineseSub && config.subRemoveMode !== 'none';
      const uncoveredGaps =
        config.localOcrMode === 'auto_fallback' &&
        audioCues.length > 0 &&
        totalSpeechChars >= 30 &&
        !needFullBoxesForSubRemoval
          ? computeUncoveredSpeechGapRanges(audioCues, durationSec)
          : [];
      const gapTotalSec = uncoveredGaps.reduce((sum, g) => sum + (g.endSec - g.startSec), 0);
      const useTargetedGapRanges =
        uncoveredGaps.length > 0 && durationSec > 0 && gapTotalSec < durationSec * 0.65;

      onProgress?.(
        87,
        useTargetedGapRanges
          ? `RapidOCR (ONNX) đang quét bù ${uncoveredGaps.length} khoảng thiếu thoại (${Math.round(gapTotalSec)}s/${Math.round(durationSec)}s)...`
          : 'RapidOCR (ONNX) đang quét nhanh chữ cứng trên màn hình...'
      );
      onStageProgress?.(
        'asr_ocr',
        75,
        useTargetedGapRanges ? `RapidOCR quét bù ${Math.round(gapTotalSec)}s` : 'RapidOCR đang quét phụ đề gốc'
      );
      const ocrRes = await extractHardsubWithLocalOcr({
        videoPath: inputVideoPath,
        durationSec,
        workDir,
        yOffsetPercent: Math.max(45, config.subBandTopPercent - 12),
        heightPercent: Math.min(55, 100 - Math.max(45, config.subBandTopPercent - 12)),
        speedMode: config.localOcrSpeed || 'fast',
        ...(useTargetedGapRanges ? { timeRanges: uncoveredGaps } : {}),
        signal,
      });
      ocrCues = ocrRes.segments;
      ocrDetectedBox = useTargetedGapRanges ? null : ocrRes.detectedBox;
    }
  }

  const mergedCues = mergeAudioAndOcrCues(audioCues, ocrCues);
  onStageProgress?.('asr_ocr', 100, `Tổng hợp ${mergedCues.length} câu thoại`);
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
  onStageProgress?: (stage: 'asr_ocr' | 'translate', progress: number, detail?: string) => void;
  signal?: AbortSignal;
}): Promise<{
  segments: LocalizedDialogueSegment[];
  detectedBox: DetectedSubtitleBox | null;
}> {
  const { videoTitle, config, onProgress, onStageProgress, signal } = params;

  return withLocalAiLock(async () => {
    throwIfAborted(signal);
    const { mergedCues, detectedBox } = await extractLocalAudioAndOcrCues(params);
    if (mergedCues.length === 0) {
      onStageProgress?.('translate', 100, 'Không có lời thoại để dịch');
      return { segments: [], detectedBox };
    }

    // Step 3: Chunked contextual translation via Ollama (qwen2.5:3b / 7b) with num_ctx RAM lock + keep_alive: 0
    onProgress?.(
      88,
      `Ollama (${config.localOllamaModel}) đang dịch ngữ cảnh (${mergedCues.length} câu)...`
    );
    onStageProgress?.('translate', 5, `Ollama (${config.localOllamaModel})`);
    const translated = await translateSegmentsWithOllama({
      cues: mergedCues,
      videoTitle,
      config,
      onProgress: (msg) => onProgress?.(89, msg),
      onStageProgress: (pct, detail) => onStageProgress?.('translate', pct, detail),
      signal,
    });
    onStageProgress?.('translate', 100, `Đã dịch ${translated.length} câu`);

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
  onStageProgress?: (stage: 'asr_ocr' | 'translate', progress: number, detail?: string) => void;
  signal?: AbortSignal;
}): Promise<{
  segments: LocalizedDialogueSegment[];
  detectedBox: DetectedSubtitleBox | null;
}> {
  const { videoTitle, config, onProgress, onStageProgress, signal } = params;
  throwIfAborted(signal);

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
    onStageProgress?.('translate', 100, 'Không có lời thoại để dịch');
    return { segments: [], detectedBox };
  }

  throwIfAborted(signal);
  onProgress?.(
    88,
    `AI Muse (${museStatus.healthyAccounts || museStatus.accountsCount || 1} tài khoản) đang dịch ngữ cảnh (${mergedCues.length} câu)...`
  );
  onStageProgress?.('translate', 5, `AI Muse (${mergedCues.length} câu)`);

  const translated = await translateSegmentsWithMuseSpark({
    cues: mergedCues,
    videoTitle,
    config,
    onProgress: (msg) => onProgress?.(89, msg),
    onStageProgress: (pct, detail) => onStageProgress?.('translate', pct, detail),
    signal,
  });
  onStageProgress?.('translate', 100, `Đã dịch ${translated.length} câu`);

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

export type LocalMotionIntensity = 'static' | 'low' | 'medium' | 'high' | 'rapid';

export interface LocalAnalyzedShot {
  shotIndex: number;
  startSec: number;
  endSec: number;
  durationSec: number;
  timeRange: string;
  avgMotionScore: number;
  peakMotionSec: number;
  peakMotionScore: number;
  motionIntensity: LocalMotionIntensity;
  cameraHint: string;
  spatialZoneHint: string;
  dialogueText: string;
  onScreenSubText: string;
  audioActivityHint: string;
}

export interface LocalVideoStructureAnalysis {
  durationSec: number;
  shots: LocalAnalyzedShot[];
  cutTimestamps: number[];
  speechSegments: { startSec: number; endSec: number; text: string }[];
  ocrSegments: { startSec: number; endSec: number; text: string }[];
  audioBursts: { startSec: number; endSec: number }[];
  usedWhisper: boolean;
  usedOcr: boolean;
  usedSpatialMotion: boolean;
  formattedDossier: string;
  elapsedMs: number;
}

function fmtSecLocalMmSs(sec: number): string {
  const safe = Math.max(0, Math.round(sec));
  const mm = String(Math.floor(safe / 60)).padStart(2, '0');
  const ss = String(safe % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

function classifyMotionIntensity(avgMafd: number, peakMafd: number): LocalMotionIntensity {
  if (avgMafd < 0.7 && peakMafd < 1.5) return 'static';
  if (avgMafd < 2.2 && peakMafd < 4.5) return 'low';
  if (avgMafd < 6.0 && peakMafd < 11.0) return 'medium';
  if (avgMafd < 12.5 && peakMafd < 20.0) return 'high';
  return 'rapid';
}

function describeMotionIntensityVi(level: LocalMotionIntensity): string {
  switch (level) {
    case 'static':
      return 'Gần như tĩnh / giữ khung cố định';
    case 'low':
      return 'Chuyển động nhẹ (biểu cảm / cử chỉ nhỏ)';
    case 'medium':
      return 'Chuyển động vừa (di chuyển / thao tác rõ)';
    case 'high':
      return 'Chuyển động mạnh / nhanh';
    case 'rapid':
      return 'Chuyển động cực nhanh / dồn dập';
  }
}

export async function analyzeVideoStructureWithLocalAi(params: {
  videoPath: string;
  durationSec: number;
  hasAudio?: boolean;
  videoTitle?: string;
  workDir?: string;
  enableWhisper?: boolean;
  enableOcr?: boolean;
  enablePythonSpatialMotion?: boolean;
  signal?: AbortSignal;
}): Promise<LocalVideoStructureAnalysis> {
  const startedAt = Date.now();
  const durationSec = Math.max(1, Number(params.durationSec || 0));
  const hasAudio = params.hasAudio !== false;
  const ownWorkDir = !params.workDir;
  const workDir =
    params.workDir ||
    path.join(os.tmpdir(), 'bili-downloads', `local_struct_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`);
  fs.mkdirSync(workDir, { recursive: true });

  const filteredWavPath = path.join(workDir, 'local_struct_filtered_16k.wav');

  try {
    throwIfAborted(params.signal);

    // 1. Run FFmpeg shot-cut + continuous motion energy AND AI Local vocal-filtered audio + silencedetect in parallel
    const videoScanPromise = spawnAsync(
      'ffmpeg',
      [
        '-y',
        '-i',
        params.videoPath,
        '-vf',
        'fps=3,scale=160:-2,scdet=t=9,metadata=mode=print:file=-',
        '-f',
        'null',
        '-',
      ],
      {
        hardTimeoutMs: Math.max(20_000, Math.min(120_000, Math.round(durationSec * 800) + 15_000)),
        inactivityTimeoutMs: 25_000,
        signal: params.signal,
      }
    ).catch(() => ({ code: 1, stdout: '', stderr: '' }));

    const audioScanPromise = hasAudio
      ? spawnAsync(
          'ffmpeg',
          [
            '-y',
            '-i',
            params.videoPath,
            '-vn',
            '-t',
            String(Math.min(360, Math.ceil(durationSec) + 2)),
            '-af',
            'highpass=f=85,lowpass=f=7600,dynaudnorm=f=150:g=13,silencedetect=n=-32dB:d=0.4',
            '-ac',
            '1',
            '-ar',
            '16000',
            '-c:a',
            'pcm_s16le',
            filteredWavPath,
          ],
          {
            hardTimeoutMs: Math.max(18_000, Math.min(90_000, Math.round(durationSec * 500) + 12_000)),
            inactivityTimeoutMs: 25_000,
            signal: params.signal,
          }
        ).catch(() => ({ code: 1, stdout: '', stderr: '' }))
      : Promise.resolve({ code: 1, stdout: '', stderr: '' });

    const [videoScanRes, audioScanRes, pyInfo] = await Promise.all([
      videoScanPromise,
      audioScanPromise,
      resolveLocalAiPython(false).catch(() => ({
        py: null,
        fasterWhisperInstalled: false,
        rapidOcrInstalled: false,
      })),
    ]);

    // 2. Parse FFmpeg scdet frame metadata (pts_time, lavfi.scd.mafd, lavfi.scd.score)
    const samplePoints: { sec: number; mafd: number; isCut: boolean }[] = [];
    let curSec = 0;
    let curMafd = 0;
    let curIsCut = false;
    const flushSample = (seenAny: boolean) => {
      if (!seenAny) return;
      samplePoints.push({ sec: curSec, mafd: curMafd, isCut: curIsCut });
    };
    let seenMetric = false;
    for (const rawLine of String(videoScanRes.stdout || '').split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const ptsM = line.match(/^frame:\d+\s+pts:\d+\s+pts_time:([0-9.]+)/);
      if (ptsM) {
        flushSample(seenMetric);
        curSec = Math.max(0, Number(ptsM[1]) || 0);
        curMafd = 0;
        curIsCut = false;
        seenMetric = true;
        continue;
      }
      const mafdM = line.match(/^lavfi\.scd\.mafd=([0-9.]+)/);
      if (mafdM) {
        curMafd = Math.max(0, Number(mafdM[1]) || 0);
        seenMetric = true;
        continue;
      }
      const scdScoreM = line.match(/^lavfi\.scd\.score=([0-9.]+)/);
      if (scdScoreM && Number(scdScoreM[1]) >= 9.0) {
        curIsCut = true;
        seenMetric = true;
      }
    }
    flushSample(seenMetric);

    // 3. Parse FFmpeg silencedetect to find active non-silent audio bursts
    const silences: { start: number; end: number }[] = [];
    let pendingSilenceStart: number | null = null;
    for (const rawLine of String(audioScanRes.stderr || '').split(/\r?\n/)) {
      const sM = rawLine.match(/silence_start:\s*([0-9.]+)/);
      if (sM) {
        pendingSilenceStart = Math.max(0, Number(sM[1]) || 0);
        continue;
      }
      const eM = rawLine.match(/silence_end:\s*([0-9.]+)/);
      if (eM) {
        const end = Math.max(0, Number(eM[1]) || 0);
        const start = pendingSilenceStart ?? Math.max(0, end - 0.5);
        silences.push({ start, end });
        pendingSilenceStart = null;
      }
    }
    if (pendingSilenceStart !== null && pendingSilenceStart < durationSec) {
      silences.push({ start: pendingSilenceStart, end: durationSec });
    }
    const audioBursts: { startSec: number; endSec: number }[] = [];
    if (hasAudio && audioScanRes.code === 0) {
      let cursor = 0;
      for (const sil of silences.sort((a, b) => a.start - b.start)) {
        if (sil.start - cursor >= 0.35) {
          audioBursts.push({
            startSec: Number(cursor.toFixed(2)),
            endSec: Number(Math.min(durationSec, sil.start).toFixed(2)),
          });
        }
        cursor = Math.max(cursor, sil.end);
      }
      if (durationSec - cursor >= 0.35) {
        audioBursts.push({
          startSec: Number(cursor.toFixed(2)),
          endSec: Number(durationSec.toFixed(2)),
        });
      }
    }

    // 4. Build initial cut timestamps from FFmpeg visual cuts, filtering tiny flash-frames (< 1.5s)
    const rawCuts = samplePoints
      .filter((p) => p.isCut && p.sec >= 1.2 && p.sec <= durationSec - 1.0)
      .map((p) => Number(p.sec.toFixed(2)));
    const cutTimestamps: number[] = [];
    for (const c of rawCuts) {
      const prev = cutTimestamps.length > 0 ? cutTimestamps[cutTimestamps.length - 1] : 0;
      if (c - prev >= 1.5) {
        cutTimestamps.push(c);
      }
    }

    // Gently subdivide long uninterrupted takes (> 14s) at motion-valley or midpoint so motion tracking keeps high resolution
    const rawBoundaries = [0, ...cutTimestamps, durationSec];
    const finalBoundaries: number[] = [0];
    for (let i = 0; i < rawBoundaries.length - 1; i += 1) {
      const s = rawBoundaries[i];
      const e = rawBoundaries[i + 1];
      const span = e - s;
      if (span > 14) {
        const subCount = Math.min(8, Math.ceil(span / 10));
        const subStep = span / subCount;
        for (let k = 1; k < subCount; k += 1) {
          const target = s + k * subStep;
          const nearby = samplePoints.filter((p) => Math.abs(p.sec - target) <= 1.8);
          let bestSec = target;
          if (nearby.length > 0) {
            // Prefer splitting near natural motion pause (minimum mafd) or subtle audio pause
            nearby.sort((a, b) => a.mafd - b.mafd);
            bestSec = nearby[0].sec;
          }
          const prevB = finalBoundaries[finalBoundaries.length - 1];
          if (bestSec - prevB >= 2.0 && e - bestSec >= 2.0) {
            finalBoundaries.push(Number(bestSec.toFixed(2)));
          }
        }
      }
      if (i < rawBoundaries.length - 2) {
        const prevB = finalBoundaries[finalBoundaries.length - 1];
        if (e - prevB >= 1.2) {
          finalBoundaries.push(Number(e.toFixed(2)));
        }
      }
    }
    if (durationSec - finalBoundaries[finalBoundaries.length - 1] >= 0.4) {
      finalBoundaries.push(Number(durationSec.toFixed(2)));
    } else if (finalBoundaries.length >= 2) {
      finalBoundaries[finalBoundaries.length - 1] = Number(durationSec.toFixed(2));
    } else {
      finalBoundaries.push(Number(durationSec.toFixed(2)));
    }

    // Cap extreme montage videos to <= 36 crisp shots by merging lowest-contrast neighbors
    while (finalBoundaries.length - 1 > 36) {
      let shortestIdx = 1;
      let shortestDur = Infinity;
      for (let i = 1; i < finalBoundaries.length - 1; i += 1) {
        const mergedDur = finalBoundaries[i + 1] - finalBoundaries[i - 1];
        if (mergedDur < shortestDur) {
          shortestDur = mergedDur;
          shortestIdx = i;
        }
      }
      finalBoundaries.splice(shortestIdx, 1);
    }

    // 5. Optional Faster-Whisper ASR on filtered WAV (only if installed locally & not disabled)
    let speechSegments: { startSec: number; endSec: number; text: string }[] = [];
    let usedWhisper = false;
    const allowWhisper = params.enableWhisper !== false && hasAudio && pyInfo.py && pyInfo.fasterWhisperInstalled && fs.existsSync(filteredWavPath);
    if (allowWhisper) {
      const whisperRes = await Promise.race([
        transcribeAudioWithLocalWhisper({
          audioPath: filteredWavPath,
          model: 'small',
          workDir,
          durationSec,
          hintLanguage: /[\u4e00-\u9fff]/.test(params.videoTitle || '') ? 'zh' : 'auto',
          signal: params.signal,
        }).catch(() => null),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), Math.min(45_000, Math.max(18_000, durationSec * 500)))),
      ]);
      if (whisperRes?.segments?.length) {
        speechSegments = whisperRes.segments.map((s) => ({
          startSec: s.startSec,
          endSec: s.endSec,
          text: s.text,
        }));
        usedWhisper = true;
      }
    }

    // 6. Optional compact Python 3x3 spatial motion + RapidOCR (only on representative 1fps capped <= 40 frames for speed)
    let spatialMotionFrames: {
      sec: number;
      score: number;
      isCut: boolean;
      isCameraPan: boolean;
      activeZone: string;
      trajectory: string;
    }[] = [];
    let ocrSegments: { startSec: number; endSec: number; text: string }[] = [];
    let usedSpatialMotion = false;
    let usedOcr = false;

    const wantOcr = params.enableOcr !== false && Boolean(pyInfo.py && pyInfo.rapidOcrInstalled);
    const wantSpatialMotion = params.enablePythonSpatialMotion !== false && Boolean(pyInfo.py);
    if (wantSpatialMotion || wantOcr) {
      const analysisFramesDir = path.join(workDir, 'motion_ocr_frames');
      fs.mkdirSync(analysisFramesDir, { recursive: true });
      try {
        const targetAnalysisFps = Math.max(0.35, Math.min(1.5, 36 / durationSec));
        const ffFramesRes = await spawnAsync(
          'ffmpeg',
          [
            '-y',
            '-i',
            params.videoPath,
            '-vf',
            `fps=${targetAnalysisFps.toFixed(3)},scale=320:-2`,
            '-frames:v',
            '40',
            '-q:v',
            '6',
            path.join(analysisFramesDir, 'f_%04d.jpg'),
          ],
          { hardTimeoutMs: 25_000, inactivityTimeoutMs: 15_000, signal: params.signal }
        ).catch(() => ({ code: 1, stdout: '', stderr: '' }));

        if (ffFramesRes.code === 0 && pyInfo.py) {
          if (wantSpatialMotion) {
            const motionOutJson = path.join(workDir, 'local_motion_grid.json');
            const mRes = await spawnAsync(
              pyInfo.py.cmd,
              [
                ...pyInfo.py.prefixArgs,
                getLocalAsrOcrScriptPath(),
                '--task',
                'motion',
                '--frames-dir',
                analysisFramesDir,
                '--fps',
                String(targetAnalysisFps),
                '--out',
                motionOutJson,
              ],
              { hardTimeoutMs: 18_000, signal: params.signal }
            ).catch(() => ({ code: 1, stdout: '', stderr: '' }));
            if (mRes.code === 0 && fs.existsSync(motionOutJson)) {
              try {
                const parsedM = JSON.parse(await fs.promises.readFile(motionOutJson, 'utf8'));
                if (parsedM?.ok && Array.isArray(parsedM.frames)) {
                  spatialMotionFrames = parsedM.frames;
                  usedSpatialMotion = spatialMotionFrames.length > 0;
                }
              } catch {
                // ignore malformed motion json
              }
            }
          }

          if (wantOcr && speechSegments.length === 0) {
            const ocrOutJson = path.join(workDir, 'local_struct_ocr.json');
            const oRes = await spawnAsync(
              pyInfo.py.cmd,
              [
                ...pyInfo.py.prefixArgs,
                getLocalAsrOcrScriptPath(),
                '--task',
                'ocr',
                '--frames-dir',
                analysisFramesDir,
                '--fps',
                String(targetAnalysisFps),
                '--y-offset-pct',
                '62',
                '--h-ratio-pct',
                '38',
                '--out',
                ocrOutJson,
              ],
              { hardTimeoutMs: 25_000, signal: params.signal }
            ).catch(() => ({ code: 1, stdout: '', stderr: '' }));
            if (oRes.code === 0 && fs.existsSync(ocrOutJson)) {
              try {
                const parsedO = JSON.parse(await fs.promises.readFile(ocrOutJson, 'utf8'));
                if (parsedO?.ok && Array.isArray(parsedO.segments)) {
                  ocrSegments = parsedO.segments
                    .map((s: any) => ({
                      startSec: Math.max(0, Number(s?.startSec) || 0),
                      endSec: Math.max(0.3, Number(s?.endSec) || 0.8),
                      text: String(s?.text || '').replace(/\s+/g, ' ').trim(),
                    }))
                    .filter((s: any) => Boolean(s.text));
                  usedOcr = ocrSegments.length > 0;
                }
              } catch {
                // ignore malformed ocr json
              }
            }
          }
        }
      } finally {
        try {
          fs.rmSync(analysisFramesDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
    }

    // 7. Assemble shot objects combining FFmpeg motion metrics, 3x3 spatial hints, audio bursts, Whisper, and RapidOCR
    const shots: LocalAnalyzedShot[] = [];
    for (let idx = 0; idx < finalBoundaries.length - 1; idx += 1) {
      const startSec = Number(finalBoundaries[idx].toFixed(2));
      const endSec = Number(finalBoundaries[idx + 1].toFixed(2));
      const shotDur = Math.max(0.5, Number((endSec - startSec).toFixed(2)));
      const midSec = Number(((startSec + endSec) / 2).toFixed(2));

      const interiorPts = samplePoints.filter(
        (p) => !p.isCut && p.sec >= startSec + 0.15 && p.sec < endSec - 0.15
      );
      const ptsInShot =
        interiorPts.length > 0
          ? interiorPts
          : samplePoints.filter((p) => !p.isCut && p.sec >= startSec && p.sec < endSec);
      const metricPts = ptsInShot.length > 0 ? ptsInShot : samplePoints.filter((p) => p.sec >= startSec && p.sec < endSec);

      const avgMotionScore =
        metricPts.length > 0
          ? Number((metricPts.reduce((acc, p) => acc + p.mafd, 0) / metricPts.length).toFixed(2))
          : 0.5;

      let peakPoint = metricPts[0];
      for (const p of metricPts) {
        if (!peakPoint || p.mafd > peakPoint.mafd) {
          peakPoint = p;
        }
      }
      const peakMotionScore = peakPoint ? Number(peakPoint.mafd.toFixed(2)) : avgMotionScore;
      // Avoid picking exact boundary instant so extracted frame shows full active pose inside the shot
      const safePeakSec = peakPoint
        ? Math.min(Math.max(startSec + Math.min(0.35, shotDur * 0.2), peakPoint.sec), Math.max(startSec + 0.1, endSec - Math.min(0.35, shotDur * 0.2)))
        : midSec;

      const motionIntensity = classifyMotionIntensity(avgMotionScore, peakMotionScore);

      // Spatial zone & camera movement hint from Python 3x3 grid (if available) or FFmpeg signal
      const pyInShot = spatialMotionFrames.filter((f) => f.sec >= startSec - 0.3 && f.sec <= endSec + 0.3 && !f.isCut);
      const hasPan = pyInShot.some((f) => f.isCameraPan);
      const zoneCounts = new Map<string, number>();
      const trajectories: string[] = [];
      for (const f of pyInShot) {
        if (f.activeZone && !f.activeZone.startsWith('tĩnh') && !f.activeZone.startsWith('chuyển')) {
          zoneCounts.set(f.activeZone, (zoneCounts.get(f.activeZone) || 0) + 1);
        }
        if (f.trajectory && !trajectories.includes(f.trajectory)) {
          trajectories.push(f.trajectory);
        }
      }
      const dominantZone = Array.from(zoneCounts.entries()).sort((a, b) => b[1] - a[1])[0]?.[0] || '';
      const spatialZoneHint =
        trajectories.length > 0
          ? `Quỹ đạo ${trajectories.slice(0, 2).join(', ')}`
          : dominantZone || describeMotionIntensityVi(motionIntensity);

      const cameraHint = hasPan
        ? 'Camera lia / theo dõi chuyển động toàn khung'
        : motionIntensity === 'static'
          ? 'Máy tĩnh / góc cố định'
          : motionIntensity === 'high' || motionIntensity === 'rapid'
            ? 'Nhịp chuyển động mạnh / bám hành động chính'
            : 'Khung hình ổn định, chuyển động tập trung ở chủ thể';

      const overlappingSpeech = speechSegments
        .filter((s) => s.endSec >= startSec && s.startSec <= endSec)
        .map((s) => s.text)
        .join(' ');
      const overlappingOcr = ocrSegments
        .filter((s) => s.endSec >= startSec && s.startSec <= endSec)
        .map((s) => s.text)
        .join(' | ');
      const overlappingAudio = audioBursts.filter((b) => b.endSec >= startSec && b.startSec <= endSec);
      const audioActivityHint = overlappingSpeech
        ? 'Có lời thoại / dẫn chuyện'
        : !hasAudio
          ? 'Video không có rãnh âm thanh'
          : overlappingAudio.length > 0
            ? `Có âm thanh/SFX (${overlappingAudio.length} nhịp)`
            : 'Khoảng lặng / âm nền nhẹ';

      shots.push({
        shotIndex: idx + 1,
        startSec,
        endSec,
        durationSec: shotDur,
        timeRange: `${fmtSecLocalMmSs(startSec)} - ${fmtSecLocalMmSs(endSec)}`,
        avgMotionScore,
        peakMotionSec: Number(safePeakSec.toFixed(2)),
        peakMotionScore,
        motionIntensity,
        cameraHint,
        spatialZoneHint,
        dialogueText: overlappingSpeech.slice(0, 280),
        onScreenSubText: overlappingOcr.slice(0, 200),
        audioActivityHint,
      });
    }

    const dossierLines: string[] = [
      `[AI LOCAL ĐÃ CẮT SẴN ${shots.length} PHÂN CẢNH THỰC TẾ (${cutTimestamps.length} điểm cắt cảnh hình ảnh, tổng ${Math.round(durationSec)}s)]`,
      ...shots.map((sh) => {
        const parts = [
          `- Cảnh ${String(sh.shotIndex).padStart(2, '0')} [${sh.timeRange}] (${sh.durationSec.toFixed(1)}s): cường độ=${sh.motionIntensity} (tb=${sh.avgMotionScore}, đỉnh @${sh.peakMotionSec.toFixed(1)}s=${sh.peakMotionScore})`,
          `vùng=${sh.spatialZoneHint}`,
          `âm thanh=${sh.audioActivityHint}`,
        ];
        if (sh.dialogueText) parts.push(`thoại="${sh.dialogueText}"`);
        if (sh.onScreenSubText) parts.push(`chữ="${sh.onScreenSubText}"`);
        return parts.join(' | ');
      }),
    ];

    return {
      durationSec,
      shots,
      cutTimestamps,
      speechSegments,
      ocrSegments,
      audioBursts,
      usedWhisper,
      usedOcr,
      usedSpatialMotion,
      formattedDossier: dossierLines.join('\n'),
      elapsedMs: Date.now() - startedAt,
    };
  } finally {
    try {
      if (fs.existsSync(filteredWavPath)) fs.unlinkSync(filteredWavPath);
      if (ownWorkDir && fs.existsSync(workDir)) fs.rmSync(workDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup
    }
  }
}


