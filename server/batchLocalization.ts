import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { spawn } from 'child_process';
import { Type, type GoogleGenAI } from '@google/genai';
import {
  executeWithGeminiKeyFailover,
  formatFriendlyGeminiError,
  getHealthyGeminiAccountCount,
  isGeminiKeyExhaustedOrAuthError,
  isGeminiTransientOverloadError,
} from './geminiPool';
import {
  detectOfflineTtsEngine,
  synthesizeOfflineVoiceBatchVieNeu,
  synthesizeOfflineVoiceWav,
} from './derivative';
import {
  detectLocalAiStatus,
  detectSubtitleBoxOffline,
  hasRapidOcrAvailable,
  normalizeOllamaUrl,
  runLocalAudioFirstOcrPipeline,
  runMuseAudioFirstOcrPipeline,
} from './localAi';
import {
  CPU_ENCODE_THREADS,
  detectAvailableHwH264Encoder,
  getHwH264CodecArgs,
  parseFfmpegTimeSec,
  withFfmpegEncodeLock,
} from './ffmpegUtils';
import type {
  BatchAiBrainMode,
  BatchAspectFitMode,
  BatchAspectRatio,
  BatchDubLanguage,
  BatchLocalizationConfig,
  BatchSubRemoveMode,
  BatchSubtitleStyle,
  BatchVoiceEngine,
  GeminiTtsVoiceId,
  LocalOcrMode,
  LocalOcrSpeed,
  LocalWhisperModel,
} from '../src/types/bilibili';

export interface LocalizedDialogueSegment {
  index: number;
  startSec: number;
  endSec: number;
  speakerGender: 'male' | 'female' | 'neutral';
  emotion: string;
  sourceText: string;
  translatedText: string;
}

export interface TimedSubtitleRect {
  xPercent: number;
  yPercent: number;
  wPercent: number;
  hPercent: number;
}

export interface TimedSubtitleWindow {
  startSec: number;
  endSec: number;
  rects: TimedSubtitleRect[];
}

export interface DetectedSubtitleBox {
  hasHardsub: boolean;
  xPercent: number;
  yPercent: number;
  wPercent: number;
  hPercent: number;
  timedBoxes?: TimedSubtitleWindow[];
}

const LANGUAGE_META: Record<
  BatchDubLanguage,
  { nameEn: string; nameVi: string; fontFamily: string; ttsHint: string; maxCharsPerLine: number }
> = {
  vi: {
    nameEn: 'Vietnamese',
    nameVi: 'Tiếng Việt',
    fontFamily: 'Noto Sans',
    ttsHint: 'Speak natural, expressive standard Vietnamese with clear pronunciation.',
    maxCharsPerLine: 34,
  },
  en: {
    nameEn: 'English',
    nameVi: 'Tiếng Anh',
    fontFamily: 'Noto Sans',
    ttsHint: 'Speak natural, fluent American English with engaging rhythm.',
    maxCharsPerLine: 36,
  },
  id: {
    nameEn: 'Indonesian (Bahasa Indonesia)',
    nameVi: 'Tiếng Indonesia',
    fontFamily: 'Noto Sans',
    ttsHint: 'Speak natural, conversational Bahasa Indonesia clearly and smoothly.',
    maxCharsPerLine: 34,
  },
  th: {
    nameEn: 'Thai',
    nameVi: 'Tiếng Thái',
    fontFamily: 'Noto Sans Thai',
    ttsHint: 'Speak natural, clear modern Thai with accurate tones and smooth pacing.',
    maxCharsPerLine: 30,
  },
  ja: {
    nameEn: 'Japanese',
    nameVi: 'Tiếng Nhật',
    fontFamily: 'Noto Sans',
    ttsHint: 'Speak natural, expressive Japanese with crisp articulation.',
    maxCharsPerLine: 18,
  },
  ko: {
    nameEn: 'Korean',
    nameVi: 'Tiếng Hàn',
    fontFamily: 'Noto Sans',
    ttsHint: 'Speak natural, lively Korean with clear articulation.',
    maxCharsPerLine: 20,
  },
  es: {
    nameEn: 'Spanish',
    nameVi: 'Tiếng Tây Ban Nha',
    fontFamily: 'Noto Sans',
    ttsHint: 'Speak natural, warm neutral Spanish with smooth cadence.',
    maxCharsPerLine: 36,
  },
  fr: {
    nameEn: 'French',
    nameVi: 'Tiếng Pháp',
    fontFamily: 'Noto Sans',
    ttsHint: 'Speak natural, fluent French with clear articulation.',
    maxCharsPerLine: 36,
  },
};

const STYLE_INSTRUCTIONS: Record<BatchLocalizationConfig['translationStyle'], string> = {
  natural_drama:
    'Translate like a seasoned Vietnamese short-drama/film dubbing scriptwriter: reorder grammar completely into natural spoken Vietnamese (NEVER copy Chinese word-for-word clause order), keep emotions, relationships, slang, and punchlines crystal clear on first listen.',
  energetic_review:
    'Translate in a lively, punchy, captivating Vietnamese TikTok/Shorts storytelling & movie-review voice: short, idiomatic, easy-to-follow spoken sentences with smooth transitions.',
  documentary:
    'Translate cleanly, clearly, and authoritatively like a polished documentary or educational narrator with zero stiff machine-translated phrasing.',
  literal:
    'Translate faithfully and accurately while reordering modifiers and clauses into smooth, grammatical spoken Vietnamese.',
};

function sanitizeHexColor(raw: unknown, fallback: string): string {
  const str = String(raw || '').trim();
  if (/^#[0-9a-fA-F]{6}$/.test(str)) return str.toUpperCase();
  if (/^[0-9a-fA-F]{6}$/.test(str)) return `#${str.toUpperCase()}`;
  return fallback;
}

export function normalizeBatchLocalizationConfig(
  raw?: Partial<BatchLocalizationConfig> | null
): BatchLocalizationConfig {
  const validLangs: BatchDubLanguage[] = ['vi', 'en', 'id', 'th', 'ja', 'ko', 'es', 'fr'];
  const validModes: BatchSubRemoveMode[] = [
    'auto_detect',
    'blur_band',
    'delogo_band',
    'black_bar',
    'none',
  ];
  const validStyles: BatchLocalizationConfig['translationStyle'][] = [
    'natural_drama',
    'energetic_review',
    'documentary',
    'literal',
  ];
  const validSizes: BatchLocalizationConfig['subtitleFontSize'][] = ['small', 'medium', 'large'];
  const validSubStyles: BatchSubtitleStyle[] = [
    'classic',
    'cinema',
    'box',
    'tiktok',
    'karaoke',
    'pop',
  ];
  const validAspects: BatchAspectRatio[] = ['original', '9:16', '16:9', '1:1'];
  const validFitModes: BatchAspectFitMode[] = ['blur_pad', 'cover'];

  const targetLanguage = validLangs.includes(raw?.targetLanguage as BatchDubLanguage)
    ? (raw!.targetLanguage as BatchDubLanguage)
    : 'vi';
  const subRemoveMode = validModes.includes(raw?.subRemoveMode as BatchSubRemoveMode)
    ? (raw!.subRemoveMode as BatchSubRemoveMode)
    : 'auto_detect';
  const translationStyle = validStyles.includes(
    raw?.translationStyle as BatchLocalizationConfig['translationStyle']
  )
    ? (raw!.translationStyle as BatchLocalizationConfig['translationStyle'])
    : 'natural_drama';
  const subtitleFontSize = validSizes.includes(
    raw?.subtitleFontSize as BatchLocalizationConfig['subtitleFontSize']
  )
    ? (raw!.subtitleFontSize as BatchLocalizationConfig['subtitleFontSize'])
    : 'medium';
  const subtitleStyle = validSubStyles.includes(raw?.subtitleStyle as BatchSubtitleStyle)
    ? (raw!.subtitleStyle as BatchSubtitleStyle)
    : 'classic';
  const aspectRatio = validAspects.includes(raw?.aspectRatio as BatchAspectRatio)
    ? (raw!.aspectRatio as BatchAspectRatio)
    : 'original';
  const aspectFitMode = validFitModes.includes(raw?.aspectFitMode as BatchAspectFitMode)
    ? (raw!.aspectFitMode as BatchAspectFitMode)
    : 'blur_pad';

  const fallbackPercent =
    subtitleFontSize === 'small' ? 4.0 : subtitleFontSize === 'large' ? 6.2 : 5.0;
  const rawPercent =
    typeof raw?.subtitleFontSizePercent === 'number' && Number.isFinite(raw.subtitleFontSizePercent)
      ? raw.subtitleFontSizePercent
      : fallbackPercent;
  const subtitleFontSizePercent = Number(Math.min(9.0, Math.max(2.5, rawPercent)).toFixed(1));

  const voiceEngine: BatchVoiceEngine =
    raw?.voiceEngine === 'vieneu' ? 'vieneu' : 'gemini';

  const validBrainModes: BatchAiBrainMode[] = ['gemini', 'hybrid', 'local', 'muse'];
  const aiBrainMode: BatchAiBrainMode = validBrainModes.includes(
    raw?.aiBrainMode as BatchAiBrainMode
  )
    ? (raw!.aiBrainMode as BatchAiBrainMode)
    : 'gemini';

  const validWhisperModels: LocalWhisperModel[] = ['small', 'base', 'medium'];
  const localWhisperModel: LocalWhisperModel = validWhisperModels.includes(
    raw?.localWhisperModel as LocalWhisperModel
  )
    ? (raw!.localWhisperModel as LocalWhisperModel)
    : 'small';

  const validOcrModes: LocalOcrMode[] = ['auto_fallback', 'always', 'off'];
  const localOcrMode: LocalOcrMode = validOcrModes.includes(raw?.localOcrMode as LocalOcrMode)
    ? (raw!.localOcrMode as LocalOcrMode)
    : 'auto_fallback';

  const validOcrSpeeds: LocalOcrSpeed[] = ['fast', 'balanced'];
  const localOcrSpeed: LocalOcrSpeed = validOcrSpeeds.includes(raw?.localOcrSpeed as LocalOcrSpeed)
    ? (raw!.localOcrSpeed as LocalOcrSpeed)
    : 'fast';

  const rawNumCtx = Number(raw?.localNumCtx);
  const localNumCtx = Number.isFinite(rawNumCtx)
    ? Math.max(1024, Math.min(8192, Math.round(rawNumCtx)))
    : 2048;

  return {
    enabled: Boolean(raw?.enabled),
    aiBrainMode,
    localOllamaUrl: normalizeOllamaUrl(raw?.localOllamaUrl),
    localOllamaModel: String(raw?.localOllamaModel || 'qwen2.5:3b').trim().slice(0, 80) || 'qwen2.5:3b',
    localWhisperModel,
    localOcrMode,
    localOcrSpeed,
    localNumCtx,
    removeChineseSub: raw?.removeChineseSub !== undefined ? Boolean(raw.removeChineseSub) : true,
    subRemoveMode,
    subBandTopPercent: Math.min(92, Math.max(40, Number(raw?.subBandTopPercent) || 78)),
    subBandHeightPercent: Math.min(28, Math.max(4, Number(raw?.subBandHeightPercent) || 10)),
    aspectRatio,
    aspectFitMode,
    targetLanguage,
    translationStyle,
    voiceEngine,
    voiceName: ((raw?.voiceName || 'Kore').trim() || 'Kore') as GeminiTtsVoiceId,
    vieneuVoiceId: String(raw?.vieneuVoiceId || '').trim().slice(0, 120),
    voiceStylePrompt: String(raw?.voiceStylePrompt || '').trim().slice(0, 240),
    preserveOriginalBgm:
      raw?.preserveOriginalBgm !== undefined ? Boolean(raw.preserveOriginalBgm) : true,
    originalAudioVolume: Math.min(
      0.5,
      Math.max(0, typeof raw?.originalAudioVolume === 'number' ? raw.originalAudioVolume : 0.14)
    ),
    burnNewSubtitles: raw?.burnNewSubtitles !== undefined ? Boolean(raw.burnNewSubtitles) : true,
    subtitleFontSize,
    subtitleStyle,
    subtitleFontFamily: String(raw?.subtitleFontFamily || 'Arial').trim() || 'Arial',
    subtitleFontSizePercent,
    subtitleTextColor: sanitizeHexColor(raw?.subtitleTextColor, '#FFFFFF'),
    subtitleHighlightColor: sanitizeHexColor(raw?.subtitleHighlightColor, '#FFE500'),
    subtitleOutlineColor: sanitizeHexColor(raw?.subtitleOutlineColor, '#000000'),
  };
}

interface RunProcessOptions {
  hardTimeoutMs?: number;
  inactivityTimeoutMs?: number;
  onStderr?: (chunk: string) => void;
  signal?: AbortSignal;
}

function throwIfJobAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new Error('JOB_ABORTED');
  }
}

function runProcess(
  bin: string,
  args: string[],
  timeoutOrOpts: number | RunProcessOptions = 180_000
): Promise<{ stdout: string; stderr: string }> {
  const opts: RunProcessOptions =
    typeof timeoutOrOpts === 'number' ? { hardTimeoutMs: timeoutOrOpts } : timeoutOrOpts;
  const hardTimeoutMs = Math.max(5_000, opts.hardTimeoutMs ?? 300_000);
  const inactivityTimeoutMs = opts.inactivityTimeoutMs ?? 0;

  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new Error('JOB_ABORTED'));
      return;
    }

    const proc = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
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
      if (stdout.length > 64_000) stdout = stdout.slice(-64_000);
    });
    proc.stderr.on('data', (d) => {
      resetInactivityTimer();
      const text = d.toString();
      stderr += text;
      if (stderr.length > 32_000) stderr = stderr.slice(-32_000);
      opts.onStderr?.(text);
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
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${bin} exited with code ${code}: ${stderr.slice(-1200)}`));
    });
  });
}

async function probeMediaInfo(filePath: string): Promise<{
  durationSec: number;
  width: number;
  height: number;
  hasAudio: boolean;
}> {
  const { stdout } = await runProcess(
    'ffprobe',
    [
      '-v',
      'error',
      '-show_entries',
      'format=duration:stream=codec_type,width,height',
      '-of',
      'json',
      filePath,
    ],
    20_000
  );
  const parsed = JSON.parse(stdout || '{}');
  const streams: any[] = Array.isArray(parsed.streams) ? parsed.streams : [];
  const vStream = streams.find((s) => s.codec_type === 'video');
  const aStream = streams.find((s) => s.codec_type === 'audio');
  const durationSec = Math.max(0.5, Number(parsed?.format?.duration) || 0);
  return {
    durationSec,
    width: Math.max(2, Number(vStream?.width) || 1080),
    height: Math.max(2, Number(vStream?.height) || 1920),
    hasAudio: Boolean(aStream),
  };
}

async function probeAudioDuration(audioPath: string): Promise<number> {
  try {
    const { stdout } = await runProcess(
      'ffprobe',
      [
        '-v',
        'error',
        '-show_entries',
        'format=duration',
        '-of',
        'default=noprint_wrappers=1:nokey=1',
        audioPath,
      ],
      12_000
    );
    const val = parseFloat(stdout.trim());
    return Number.isFinite(val) && val > 0 ? val : 0;
  } catch {
    return 0;
  }
}

async function getWavDurationFastSec(wavPath: string): Promise<number> {
  try {
    const fh = await fs.promises.open(wavPath, 'r');
    try {
      const buf = Buffer.alloc(128);
      const { bytesRead } = await fh.read(buf, 0, 128, 0);
      if (bytesRead >= 44 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE') {
        let offset = 12;
        let byteRate = 0;
        let dataSize = 0;
        while (offset + 8 <= bytesRead) {
          const id = buf.toString('ascii', offset, offset + 4);
          const size = buf.readUInt32LE(offset + 4);
          if (id === 'fmt ' && offset + 24 <= bytesRead) {
            byteRate = buf.readUInt32LE(offset + 16);
          } else if (id === 'data') {
            dataSize = size;
            break;
          }
          offset += 8 + size + (size % 2);
        }
        if (byteRate > 0 && dataSize > 0) {
          return dataSize / byteRate;
        }
      }
    } finally {
      await fh.close();
    }
  } catch {
    // fallback to ffprobe
  }
  return probeAudioDuration(wavPath);
}

async function probeAudioStreamDecodable(filePath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const proc = spawn(
      'ffmpeg',
      [
        '-v',
        'error',
        '-i',
        filePath,
        '-map',
        '0:a:0',
        '-t',
        '2',
        '-ar',
        '44100',
        '-ac',
        '2',
        '-f',
        's16le',
        'pipe:1',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );
    let totalBytes = 0;
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
      finish(totalBytes > 0);
    }, 12_000);
    proc.stdout.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes >= 4096) {
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore
        }
        finish(true);
      }
    });
    proc.on('close', (code) => {
      finish(totalBytes > 0 && (code === 0 || totalBytes >= 256));
    });
    proc.on('error', () => finish(false));
  });
}

function buildAtempoChain(factor: number): string {
  const clamped = Math.min(1.55, Math.max(0.75, factor));
  return `atempo=${clamped.toFixed(4)}`;
}

function buildFullRangeAtempoFilter(speed: number): string {
  const filters: string[] = [];
  let remaining = speed;
  while (remaining > 2.0 + 1e-4) {
    filters.push('atempo=2.0');
    remaining /= 2.0;
  }
  while (remaining < 0.5 - 1e-4) {
    filters.push('atempo=0.5');
    remaining /= 0.5;
  }
  filters.push(`atempo=${Number(remaining.toFixed(4))}`);
  return filters.join(',');
}

async function detectChineseSubtitleRegion(
  videoPath: string,
  durationSec: number,
  workDir: string,
  fallbackTopPercent: number,
  fallbackHeightPercent: number
): Promise<DetectedSubtitleBox> {
  const compactH = Math.max(4, Math.min(12, fallbackHeightPercent || 7));
  const fallback: DetectedSubtitleBox = {
    hasHardsub: true,
    xPercent: 20,
    yPercent: fallbackTopPercent,
    wPercent: 60,
    hPercent: compactH,
  };

  try {
    const sampleFractions = [0.18, 0.40, 0.64, 0.84];
    const parts: any[] = [];

    for (let i = 0; i < sampleFractions.length; i += 1) {
      const ts = Math.max(0.2, Math.min(durationSec - 0.2, durationSec * sampleFractions[i]));
      const framePath = path.join(workDir, `sub_probe_${i}.jpg`);
      try {
        await runProcess(
          'ffmpeg',
          [
            '-y',
            '-ss',
            ts.toFixed(2),
            '-i',
            videoPath,
            '-frames:v',
            '1',
            '-vf',
            'scale=720:-2',
            '-q:v',
            '6',
            framePath,
          ],
          15_000
        );
        if (fs.existsSync(framePath)) {
          const buf = await fs.promises.readFile(framePath);
          if (buf.length > 500) {
            parts.push({
              inlineData: {
                mimeType: 'image/jpeg',
                data: buf.toString('base64'),
              },
            });
          }
        }
      } catch {
        // skip single frame failure
      }
    }

    if (parts.length === 0) return fallback;

    parts.push({
      text:
        'Inspect these video frames. Locate any burned-in Chinese subtitles (hardcoded dialogue captions, usually centered near the bottom). ' +
        'Return an ULTRA-TIGHT bounding box wrapping ONLY the visible Chinese character strokes as percentages of frame width/height (0-100). ' +
        'CRITICAL: Do NOT over-pad horizontally or vertically — keep xPercent/wPercent tight around the typical subtitle text width (e.g. 25-65%) and hPercent tight to actual line height (3.5-6.5% for 1-line, 7-11% for 2-line). ' +
        'Ignore empty left/right margins, side watermarks, corner logos, or UI buttons. If there are NO burned-in Chinese subtitles, set hasHardsub=false.',
    });

    const result = await runGeminiWithModelFallback<any>({
      models: ['gemini-3.5-flash-lite', 'gemini-3.5-flash', 'gemini-4-hydrogen'],
      rounds: 1,
      baseBackoffMs: 1000,
      distributeKeys: true,
      label: 'batch-sub-detect',
      runner: async (ai, model) => {
        const resp = await ai.models.generateContent({
          model,
          contents: { parts },
          config: {
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                hasHardsub: { type: Type.BOOLEAN },
                xPercent: { type: Type.NUMBER },
                yPercent: { type: Type.NUMBER },
                wPercent: { type: Type.NUMBER },
                hPercent: { type: Type.NUMBER },
              },
              required: ['hasHardsub', 'xPercent', 'yPercent', 'wPercent', 'hPercent'],
            },
          },
        });
        return JSON.parse((resp.text || '{}').trim());
      },
    });

    if (!result || typeof result.hasHardsub !== 'boolean') {
      return await detectSubtitleBoxOffline({
        videoPath,
        durationSec,
        workDir,
        fallbackTopPercent,
        fallbackHeightPercent: compactH,
      });
    }
    if (!result.hasHardsub) {
      return { hasHardsub: false, xPercent: 0, yPercent: 0, wPercent: 0, hPercent: 0 };
    }

    const xPercent = Math.min(46, Math.max(1, Number(result.xPercent) || 20));
    const yPercent = Math.min(93, Math.max(40, Number(result.yPercent) || fallbackTopPercent));
    const maxW = Math.max(6, 98 - xPercent);
    const wPercent = Math.min(maxW, Math.max(6, Number(result.wPercent) || 58));
    const maxH = Math.max(2.5, 98 - yPercent);
    const hPercent = Math.min(Math.min(24, maxH), Math.max(2.5, Number(result.hPercent) || compactH));

    return { hasHardsub: true, xPercent, yPercent, wPercent, hPercent };
  } catch {
    return await detectSubtitleBoxOffline({
      videoPath,
      durationSec,
      workDir,
      fallbackTopPercent,
      fallbackHeightPercent: compactH,
    }).catch(() => fallback);
  }
}

const geminiModelCooldownUntil = new Map<string, number>();

async function runGeminiWithModelFallback<T>(params: {
  models: string[];
  rounds?: number;
  baseBackoffMs?: number;
  distributeKeys?: boolean;
  label: string;
  onNotice?: (message: string) => void;
  runner: (ai: GoogleGenAI, model: string) => Promise<T>;
}): Promise<T> {
  const { models, label, onNotice, runner, distributeKeys } = params;
  const rounds = Math.max(1, params.rounds ?? 3);
  const baseBackoffMs = Math.max(500, params.baseBackoffMs ?? 2000);
  let lastErr: any = null;
  const deadModels = new Set<string>();
  let hadTransientFailure = false;

  for (let round = 0; round < rounds; round += 1) {
    const now = Date.now();
    const filteredModels = models.filter((m) => Boolean(m) && !deadModels.has(m));
    const healthyModels = filteredModels.filter((m) => (geminiModelCooldownUntil.get(m) || 0) <= now);
    const cooledModels = filteredModels.filter((m) => (geminiModelCooldownUntil.get(m) || 0) > now);
    const activeModels = [...healthyModels, ...cooledModels];
    if (activeModels.length === 0) break;

    if (round > 0) {
      if (!hadTransientFailure) break;
      const delayMs = Math.round(baseBackoffMs * Math.pow(1.6, round - 1) + Math.random() * 400);
      const waitSec = (delayMs / 1000).toFixed(1);
      onNotice?.(`Máy chủ AI đang quá tải (503), tự thử lại lần ${round + 1}/${rounds} sau ${waitSec}s...`);
      await new Promise((r) => setTimeout(r, delayMs));
    }

    hadTransientFailure = false;
    // On retry rounds, lead with the backup model first since primary is likely still spiking
    const orderedModels =
      round === 0 || activeModels.length <= 1
        ? activeModels
        : [...activeModels.slice(1), activeModels[0]];

    for (let mIdx = 0; mIdx < orderedModels.length; mIdx += 1) {
      const model = orderedModels[mIdx];
      try {
        const { result } = await executeWithGeminiKeyFailover(
          ({ ai }) => runner(ai, model),
          {
            label: `${label}:${model}`,
            transientRetries: 0,
            distributeKeys,
          }
        );
        geminiModelCooldownUntil.delete(model);
        return result;
      } catch (err: any) {
        lastErr = err;
        const isTransient = isGeminiTransientOverloadError(err);
        const rawLower = String(err?.message || err || '').toLowerCase();
        const isPermanentModelError =
          rawLower.includes('404') ||
          rawLower.includes('not found') ||
          rawLower.includes('not supported') ||
          rawLower.includes('no longer available') ||
          rawLower.includes('không còn có sẵn') ||
          rawLower.includes('new users');

        if (!isTransient && !isPermanentModelError) {
          const wrapped: any = new Error(formatFriendlyGeminiError(err));
          if (isGeminiKeyExhaustedOrAuthError(err)) {
            wrapped.status = 429;
            wrapped.isQuota429 = true;
          }
          throw wrapped;
        }

        if (isPermanentModelError) {
          deadModels.add(model);
        }
        if (isTransient) {
          hadTransientFailure = true;
          geminiModelCooldownUntil.set(model, Date.now() + 45_000);
        }

        const nextModel = orderedModels[mIdx + 1];
        if (nextModel) {
          console.warn(
            `[Batch Localization] Model "${model}" quá tải/lỗi (${String(err?.message || err).slice(0, 120)}) -> Tự động chuyển sang "${nextModel}"...`
          );
          onNotice?.(
            isPermanentModelError
              ? `Model ${model} không khả dụng, tự động chuyển sang ${nextModel}...`
              : `Model ${model} đang quá tải (503), tự động chuyển sang ${nextModel}...`
          );
          await new Promise((r) => setTimeout(r, 300));
          continue;
        }
      }
    }
  }

  const finalErr: any = new Error(formatFriendlyGeminiError(lastErr));
  if (isGeminiKeyExhaustedOrAuthError(lastErr)) {
    finalErr.status = 429;
    finalErr.isQuota429 = true;
  }
  throw finalErr;
}

const VI_DIACRITIC_CHAR_RE =
  /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;

const EN_SENTENCE_STOPWORD_RE =
  /\b(the|is|are|was|were|am|you|your|yours|i|me|my|we|our|they|their|he|him|his|she|her|it|its|this|that|these|those|what|why|how|when|where|who|which|do|does|did|don't|didn't|doesn't|can|can't|could|will|would|should|have|has|had|not|but|and|for|from|with|about|just|here|there|very|really|please|sorry|thank|thanks|wait|stop|look|come|go|know|think|want|need|like|love)\b/i;

function hasUntranslatedCjk(text: string, targetLanguage: BatchDubLanguage): boolean {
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
  if (!clean || VI_DIACRITIC_CHAR_RE.test(clean)) return false;
  const words = clean.match(/[A-Za-z']+/g) || [];
  if (words.length >= 2 && EN_SENTENCE_STOPWORD_RE.test(clean)) return true;
  if (words.length >= 4) return true;
  return false;
}

function segmentNeedsRetranslation(
  seg: LocalizedDialogueSegment,
  targetLanguage: BatchDubLanguage
): boolean {
  const tr = seg.translatedText.trim();
  const src = seg.sourceText.trim();
  if (!tr) return true;
  if (hasUntranslatedCjk(tr, targetLanguage)) return true;
  if (hasUnexpectedEnglishLeak(tr, targetLanguage)) return true;
  if (
    src.length >= 4 &&
    tr.toLowerCase() === src.toLowerCase() &&
    targetLanguage !== 'en' &&
    !/^[\d\s.,!?-]+$/.test(tr)
  ) {
    return true;
  }
  return false;
}

async function detectAudioSpeechActive(audioPath: string): Promise<boolean> {
  try {
    const { stderr } = await runProcess(
      'ffmpeg',
      ['-i', audioPath, '-af', 'volumedetect', '-f', 'null', '-'],
      { hardTimeoutMs: 60_000, inactivityTimeoutMs: 30_000 }
    );
    const meanMatch = stderr.match(/mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/i);
    if (!meanMatch) return true;
    const meanDb = parseFloat(meanMatch[1]);
    return Number.isFinite(meanDb) ? meanDb > -52 : true;
  } catch {
    return true;
  }
}

async function repairUntranslatedSegmentsWithGemini(params: {
  segments: LocalizedDialogueSegment[];
  videoTitle: string;
  config: BatchLocalizationConfig;
  onNotice?: (message: string) => void;
}): Promise<void> {
  const { segments, videoTitle, config, onNotice } = params;
  const missed = segments.filter((s) => segmentNeedsRetranslation(s, config.targetLanguage));
  if (missed.length === 0) return;

  const langMeta = LANGUAGE_META[config.targetLanguage];
  const styleRule = STYLE_INSTRUCTIONS[config.translationStyle];
  onNotice?.(`Phát hiện ${missed.length} câu sót dịch, đang tự động dịch bù...`);

  const BATCH_SIZE = 20;
  for (let i = 0; i < missed.length; i += BATCH_SIZE) {
    const batch = missed.slice(i, i + BATCH_SIZE);
    const payload = batch.map((seg, idx) => ({
      id: idx + 1,
      durationSec: Number(Math.max(0.4, seg.endSec - seg.startSec).toFixed(1)),
      sourceText: seg.sourceText || seg.translatedText,
    }));

    try {
      const repaired = await runGeminiWithModelFallback<any[]>({
        models: ['gemini-3.5-flash-lite', 'gemini-3.5-flash', 'gemini-4-hydrogen'],
        rounds: 2,
        baseBackoffMs: 1400,
        distributeKeys: true,
        label: 'batch-repair-translate',
        onNotice,
        runner: async (ai, model) => {
          const resp = await ai.models.generateContent({
            model,
            contents: {
              parts: [
                {
                  text: [
                    `You are a senior dubbing translator. Translate EVERY item below into natural ${langMeta.nameEn} (${config.targetLanguage}).`,
                    `Video title: ${videoTitle || 'Short video'}.`,
                    `Style: ${styleRule}`,
                    `STRICT RULES:`,
                    `1. Return EVERY id from 1 to ${payload.length}. NEVER omit an item.`,
                    `2. Translate 100% into ${langMeta.nameEn}. NEVER leave Chinese characters or leak English sentences (when target is Vietnamese).`,
                    `3. Choose natural, context-appropriate pronouns/honorifics (for Vietnamese: anh/em, bố/con, mẹ/con, tao/mày, tớ/cậu, tôi/sếp, ta/ngươi, cô ấy/anh ta) matching the character relationship.`,
                    `4. Keep each translation concise enough to speak naturally within durationSec seconds.`,
                    `Input JSON:\n${JSON.stringify(payload)}`,
                  ].join('\n'),
                },
              ],
            },
            config: {
              responseMimeType: 'application/json',
              responseSchema: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    id: { type: Type.NUMBER },
                    translatedText: { type: Type.STRING },
                  },
                  required: ['id', 'translatedText'],
                },
              },
            },
          });
          const parsed = JSON.parse((resp.text || '[]').trim());
          return Array.isArray(parsed) ? parsed : [];
        },
      });

      const byId = new Map<number, string>();
      for (const item of repaired) {
        const id = Number(item?.id);
        const txt = String(item?.translatedText || '').replace(/\s+/g, ' ').trim();
        if (Number.isFinite(id) && txt) byId.set(id, txt);
      }

      batch.forEach((seg, idx) => {
        const fixed = byId.get(idx + 1);
        if (
          fixed &&
          !hasUntranslatedCjk(fixed, config.targetLanguage) &&
          !hasUnexpectedEnglishLeak(fixed, config.targetLanguage)
        ) {
          seg.translatedText = fixed;
        }
      });
    } catch {
      // Keep best-effort existing text if repair itself exhausts all retries
    }
  }
}

async function polishVietnameseDialogueWithGemini(params: {
  segments: LocalizedDialogueSegment[];
  videoTitle: string;
  config: BatchLocalizationConfig;
  onNotice?: (message: string) => void;
}): Promise<void> {
  const { segments, videoTitle, config, onNotice } = params;
  if (config.targetLanguage !== 'vi' || segments.length < 4) return;

  const styleRule = STYLE_INSTRUCTIONS[config.translationStyle];
  const BATCH_SIZE = 45;
  let polishedCount = 0;

  for (let i = 0; i < segments.length; i += BATCH_SIZE) {
    const slice = segments.slice(i, i + BATCH_SIZE);
    const prevBridge =
      i > 0
        ? segments
            .slice(Math.max(0, i - 2), i)
            .map((s) => `- "${s.sourceText}" => "${s.translatedText}"`)
            .join('\n')
        : '';
    const payload = slice.map((seg, idx) => ({
      id: idx + 1,
      sec: Number(Math.max(0.5, seg.endSec - seg.startSec).toFixed(1)),
      source: seg.sourceText,
      draft: seg.translatedText,
    }));

    try {
      const corrections = await runGeminiWithModelFallback<any[]>({
        models: ['gemini-3.5-flash-lite', 'gemini-3.5-flash', 'gemini-4-hydrogen'],
        rounds: 2,
        baseBackoffMs: 1200,
        distributeKeys: true,
        label: 'batch-vi-polish',
        onNotice,
        runner: async (ai, model) => {
          const resp = await ai.models.generateContent({
            model,
            contents: {
              parts: [
                {
                  text: [
                    `Bạn là Đạo diễn lồng tiếng Việt cao cấp biên tập lại lời thoại cho video "${videoTitle || 'Video ngắn'}".`,
                    `Phong cách: ${styleRule}`,
                    prevBridge ? `Câu liền trước để giữ mạch nối:\n${prevBridge}` : '',
                    `Danh sách câu thoại hiện tại (gốc -> nháp tiếng Việt):\n${JSON.stringify(payload)}`,
                    `NHIỆM VỤ BIÊN TẬP LÀM MƯỢT & DỄ HIỂU:`,
                    `1. CHỈ trả về các dòng cần sửa nếu bản nháp mắc lỗi: dịch word-by-word ngược ngữ pháp Việt, câu tối nghĩa/lủng củng khó hiểu, dùng từ Hán-Việt sáo rỗng, đứt mạch giữa 2 câu liên tiếp, sai nghĩa do nghe nhầm đồng âm, hoặc đổi xưng hô không nhất quán.`,
                    `2. Câu nào đã tự nhiên, đủ ý và dễ hiểu rồi thì BỎ QUA không đưa vào kết quả.`,
                    `3. Bản "fixedTranslation" phải thuần Việt tự nhiên, nghe 1 lần hiểu ngay, đủ ý và nói gọn vừa "sec" giây.`,
                  ]
                    .filter(Boolean)
                    .join('\n'),
                },
              ],
            },
            config: {
              responseMimeType: 'application/json',
              responseSchema: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    id: { type: Type.NUMBER },
                    fixedTranslation: { type: Type.STRING },
                  },
                  required: ['id', 'fixedTranslation'],
                },
              },
            },
          });
          const parsed = JSON.parse((resp.text || '[]').trim());
          return Array.isArray(parsed) ? parsed : [];
        },
      });

      for (const corr of corrections) {
        const localIdx = Number(corr?.id) - 1;
        const fixed = String(corr?.fixedTranslation || '').replace(/\s+/g, ' ').trim();
        if (
          localIdx >= 0 &&
          localIdx < slice.length &&
          fixed &&
          !hasUntranslatedCjk(fixed, 'vi') &&
          !hasUnexpectedEnglishLeak(fixed, 'vi') &&
          fixed !== slice[localIdx].translatedText
        ) {
          slice[localIdx].translatedText = fixed;
          polishedCount += 1;
        }
      }
    } catch {
      // Non-fatal polish step
    }
  }

  if (polishedCount > 0) {
    onNotice?.(`Đã biên tập & làm mượt thêm ${polishedCount} câu thoại tiếng Việt cho dễ hiểu hơn!`);
  }
}

async function transcribeAndTranslateChunk(params: {
  chunkAudioPath: string;
  chunkOffsetSec: number;
  chunkDurationSec: number;
  videoTitle: string;
  config: BatchLocalizationConfig;
  previousContextLines?: Array<{ sourceText: string; translatedText: string }>;
  onNotice?: (message: string) => void;
}): Promise<LocalizedDialogueSegment[]> {
  const {
    chunkAudioPath,
    chunkOffsetSec,
    chunkDurationSec,
    videoTitle,
    config,
    previousContextLines,
    onNotice,
  } = params;
  const langMeta = LANGUAGE_META[config.targetLanguage];
  const styleRule = STYLE_INSTRUCTIONS[config.translationStyle];
  const audioBuf = await fs.promises.readFile(chunkAudioPath);
  if (audioBuf.length < 256) return [];

  // Skip completely silent chunks before calling Gemini API
  if (!(await detectAudioSpeechActive(chunkAudioPath))) {
    return [];
  }

  const audioBase64 = audioBuf.toString('base64');

  const buildTranslationPrompt = (rawTranscript: string, extraStrictHint = '') =>
    [
      `You are a senior video dubbing director & contextual translator.`,
      `Video title (context hint): ${videoTitle || 'Short video'}.`,
      `Audio clip length: ${chunkDurationSec.toFixed(1)} seconds (0.0s to ${chunkDurationSec.toFixed(1)}s).`,
      rawTranscript
        ? `Timestamped speech transcript from ASR:\n"""\n${rawTranscript.slice(0, 8000)}\n"""`
        : `Listen directly to the ENTIRE attached audio clip from 0.0s to ${chunkDurationSec.toFixed(1)}s to transcribe & translate EVERY spoken sentence in ONE pass.`,
      `Target language: ${langMeta.nameEn} (${config.targetLanguage}).`,
      `Style instruction: ${styleRule}`,
      config.voiceStylePrompt ? `Custom dubbing direction: ${config.voiceStylePrompt}` : '',
      previousContextLines && previousContextLines.length > 0
        ? `Continuity from previous lines (match established character pronouns & tone):\n${previousContextLines
            .map((l) => `- "${l.sourceText}" => "${l.translatedText}"`)
            .join('\n')}`
        : '',
      extraStrictHint,
      `STRICT RULES:`,
      `1. Transcribe & translate EVERY spoken sentence accurately with TIGHT startSec and endSec matching ONLY when the voice is actually speaking. NEVER stretch endSec across silent pauses, BGM-only gaps, or up to the next line — leave non-dialogue scenes empty between cues. Group only immediately adjacent breath fragments (<0.35s pause) of the same sentence.`,
      `2. IDIOMATIC VIETNAMESE / TARGET WORD ORDER (NO WORD-BY-WORD CALQUES): Rearrange Chinese modifiers ("的", "把/被", "对...来说", "之所以...") into crisp, everyday spoken ${langMeta.nameEn} so listeners understand immediately on first hearing. Understand full context & speaker roles (lovers anh/em, family bố/mẹ-con, friends tao/mày or tớ/cậu, workplace tôi/sếp/anh/chị, period drama ta/ngươi/huynh/muội, narrator anh ấy/cô ấy) consistently — NEVER translate "我/你" stiffly as "tôi/bạn", NEVER leak English sentences when target is Vietnamese, and NEVER leave Chinese characters untranslated.`,
      `3. CRITICAL TIMING SYNC: Keep each translatedText concise enough to be spoken comfortably within (endSec - startSec) seconds in ${langMeta.nameEn}, while smoothly connecting consecutive clauses if one sentence spans multiple cues.`,
      `4. Ignore background songs/instrumental lyrics unless spoken narration/dialogue. If there is genuinely NO speech at all, return [].`,
      `5. Return pure JSON matching the schema.`,
    ]
      .filter(Boolean)
      .join('\n');

  const segmentSchema = {
    type: Type.ARRAY,
    items: {
      type: Type.OBJECT,
      properties: {
        startSec: { type: Type.NUMBER },
        endSec: { type: Type.NUMBER },
        speakerGender: { type: Type.STRING },
        emotion: { type: Type.STRING },
        sourceText: { type: Type.STRING },
        translatedText: { type: Type.STRING },
      },
      required: ['startSec', 'endSec', 'sourceText', 'translatedText'],
    },
  };

  const runTranslatePass = async (
    modelOrder: string[],
    rawTranscript: string,
    includeAudio: boolean,
    extraStrictHint = ''
  ): Promise<any[]> => {
    const promptText = buildTranslationPrompt(rawTranscript, extraStrictHint);
    const parts: any[] = includeAudio
      ? [{ inlineData: { mimeType: 'audio/mp3', data: audioBase64 } }, { text: promptText }]
      : [{ text: promptText }];

    return runGeminiWithModelFallback<any[]>({
      models: modelOrder,
      rounds: 3,
      baseBackoffMs: 1800,
      distributeKeys: true,
      label: includeAudio ? 'batch-unified-audio-translate' : 'batch-text-translate',
      onNotice,
      runner: async (ai, model) => {
        const resp = await ai.models.generateContent({
          model,
          contents: { parts },
          config: {
            responseMimeType: 'application/json',
            responseSchema: segmentSchema,
          },
        });
        const parsed = JSON.parse((resp.text || '[]').trim());
        return Array.isArray(parsed) ? parsed : [];
      },
    });
  };

  // Single-pass unified audio ASR + contextual translation (cuts 50% requests & 50% audio tokens!)
  let segments = await runTranslatePass(
    ['gemini-3.5-flash-lite', 'gemini-3.5-flash', 'gemini-4-hydrogen'],
    '',
    true
  );

  // Only invoke gemini-3.5-transcribe if the unified pass missed audible speech, then translate TEXT-ONLY (no 2nd MP3 upload!)
  if (segments.length === 0) {
    let rawTranscript = '';
    try {
      const { result } = await executeWithGeminiKeyFailover(
        async ({ ai }) => {
          const resp = await ai.models.generateContent({
            model: 'gemini-3.5-transcribe',
            contents: {
              parts: [
                { inlineData: { mimeType: 'audio/mp3', data: audioBase64 } },
                {
                  text:
                    'Transcribe EVERY spoken dialogue sentence accurately from 00:00 to the very end in the original spoken language. ' +
                    'Include timestamps [MM:SS.s - MM:SS.s] for each sentence. Skip pure music/silence.',
                },
              ],
            },
          });
          return (resp.text || '').trim();
        },
        { label: 'batch-asr-fallback', transientRetries: 1, distributeKeys: true }
      );
      rawTranscript = result;
    } catch {
      rawTranscript = '';
    }

    if (rawTranscript.length >= 6) {
      onNotice?.('Đang đối chiếu & dịch từ bản nhận dạng lời thoại chi tiết...');
      segments = await runTranslatePass(
        ['gemini-3.5-flash-lite', 'gemini-3.5-flash', 'gemini-4-hydrogen'],
        rawTranscript,
        false,
        'IMPORTANT: Translate ALL lines from the provided timestamped ASR transcript accurately.'
      );
    }
  }

  const normalized: LocalizedDialogueSegment[] = [];
  for (const raw of segments) {
    const translatedText = String(raw?.translatedText || '').replace(/\s+/g, ' ').trim();
    const sourceText = String(raw?.sourceText || '').replace(/\s+/g, ' ').trim();
    if (!translatedText && !sourceText) continue;
    const relStart = Math.max(0, Math.min(chunkDurationSec - 0.15, Number(raw?.startSec) || 0));
    const relEnd = Math.max(relStart + 0.35, Math.min(chunkDurationSec, Number(raw?.endSec) || relStart + 1.5));
    const genderRaw = String(raw?.speakerGender || '').toLowerCase();
    const speakerGender: 'male' | 'female' | 'neutral' =
      genderRaw.includes('female') || genderRaw.includes('woman') || genderRaw.includes('nữ')
        ? 'female'
        : genderRaw.includes('male') || genderRaw.includes('man') || genderRaw.includes('nam')
        ? 'male'
        : 'neutral';

    normalized.push({
      index: normalized.length,
      startSec: Number((chunkOffsetSec + relStart).toFixed(2)),
      endSec: Number((chunkOffsetSec + relEnd).toFixed(2)),
      speakerGender,
      emotion: String(raw?.emotion || 'natural').trim().slice(0, 48),
      sourceText,
      translatedText: translatedText || sourceText,
    });
  }

  return normalized;
}

interface MergedTtsUnit {
  index: number;
  startSec: number;
  endSec: number;
  slotMaxEndSec: number;
  speakerGender: 'male' | 'female' | 'neutral';
  emotion: string;
  text: string;
  segments: LocalizedDialogueSegment[];
}

function mergeCompactDialogueSegmentsForTts(
  segments: LocalizedDialogueSegment[],
  totalDurationSec: number
): MergedTtsUnit[] {
  if (segments.length === 0) return [];
  const rawGroups: LocalizedDialogueSegment[][] = [];

  for (const seg of segments) {
    const clean = seg.translatedText.replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    const prevGroup = rawGroups[rawGroups.length - 1];
    if (prevGroup && prevGroup.length < 3) {
      const lastSeg = prevGroup[prevGroup.length - 1];
      const firstSeg = prevGroup[0];
      const gap = seg.startSec - lastSeg.endSec;
      const combinedSpan = seg.endSec - firstSeg.startSec;
      const prevDur = lastSeg.endSec - lastSeg.startSec;
      const lastTrimmed = lastSeg.translatedText.trim();
      const prevEndsSentence = /[.?!…]\s*$/.test(lastTrimmed);
      const combinedChars =
        prevGroup.reduce((sum, s) => sum + s.translatedText.trim().length, 0) + clean.length + 2;
      const compatibleSpeaker =
        seg.speakerGender === firstSeg.speakerGender ||
        seg.speakerGender === 'neutral' ||
        firstSeg.speakerGender === 'neutral';

      // Keep full independent sentences anchored to their exact video timestamps;
      // only merge rapid incomplete clauses or micro-cues (<1.5s) to preserve natural flow.
      if (
        compatibleSpeaker &&
        gap <= 0.32 &&
        (!prevEndsSentence || prevDur < 1.5) &&
        combinedSpan <= 7.0 &&
        combinedChars <= 145
      ) {
        prevGroup.push(seg);
        continue;
      }
    }
    rawGroups.push([seg]);
  }

  return rawGroups.map((grp, idx) => {
    const first = grp[0];
    const last = grp[grp.length - 1];
    const nextGroup = rawGroups[idx + 1];
    const slotMaxEndSec = nextGroup
      ? Math.max(last.endSec, nextGroup[0].startSec - 0.06)
      : Math.min(totalDurationSec, last.endSec + 0.6);
    const joinedText = grp
      .map((s) => s.translatedText.replace(/\s+/g, ' ').trim())
      .reduce((acc, cur) => {
        if (!acc) return cur;
        return /[.!?,;:…]$/.test(acc) ? `${acc} ${cur}` : `${acc}, ${cur}`;
      }, '');

    return {
      index: idx,
      startSec: first.startSec,
      endSec: last.endSec,
      slotMaxEndSec,
      speakerGender: grp.find((s) => s.speakerGender !== 'neutral')?.speakerGender || first.speakerGender,
      emotion: first.emotion,
      text: joinedText,
      segments: grp,
    };
  });
}

async function synthesizeSegmentWav(params: {
  text: string;
  emotion: string;
  config: BatchLocalizationConfig;
  outPath: string;
  modelOrder?: string[];
  rounds?: number;
  distributeKeys?: boolean;
  onNotice?: (message: string) => void;
}): Promise<boolean> {
  const { text, emotion, config, outPath, modelOrder, rounds, distributeKeys, onNotice } = params;
  const langMeta = LANGUAGE_META[config.targetLanguage];
  const styleDesc = [
    langMeta.ttsHint,
    emotion && emotion !== 'natural' ? `Emotion: ${emotion}.` : '',
    config.voiceStylePrompt || '',
  ]
    .filter(Boolean)
    .join(' ');

  const wavBuffer = await runGeminiWithModelFallback<Buffer>({
    models: modelOrder && modelOrder.length > 0 ? modelOrder : ['gemini-3.8-flash-lite-tts', 'gemini-3.8-flash-tts'],
    rounds: rounds ?? 2,
    baseBackoffMs: 1800,
    distributeKeys: distributeKeys ?? true,
    label: 'batch-dub-tts',
    onNotice,
    runner: async (ai, model) => {
      const response = await ai.models.generateContent({
        model,
        contents: [
          {
            role: 'user',
            parts: [
              {
                text,
                speechMetadata: {
                  style: styleDesc,
                },
              } as any,
            ],
          },
        ],
        config: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: {
                voiceName: config.voiceName || 'Kore',
              },
            },
          },
        },
      });
      const base64Audio = response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
      if (!base64Audio) {
        throw new Error('Gemini TTS không trả về dữ liệu âm thanh');
      }
      return Buffer.from(base64Audio, 'base64');
    },
  });

  if (!wavBuffer || wavBuffer.length < 128) return false;
  await fs.promises.writeFile(outPath, wavBuffer);
  return true;
}

function formatAssTimestamp(sec: number): string {
  const safe = Math.max(0, sec);
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = Math.floor(safe % 60);
  const cs = Math.min(99, Math.round((safe - Math.floor(safe)) * 100));
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function wrapSubtitleText(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  // Languages without spaces (Thai/Japanese) wrap by character count; space-separated wrap by words
  if (!clean.includes(' ')) {
    const lines: string[] = [];
    for (let i = 0; i < clean.length; i += maxChars) {
      lines.push(clean.slice(i, i + maxChars));
    }
    return lines.slice(0, 3).join('\\N');
  }
  const words = clean.split(' ');
  const lines: string[] = [];
  let current = '';
  for (const w of words) {
    if (!current) {
      current = w;
    } else if ((current + ' ' + w).length <= maxChars) {
      current += ' ' + w;
    } else {
      lines.push(current);
      current = w;
    }
  }
  if (current) lines.push(current);
  return lines.slice(0, 3).join('\\N');
}

function escapeAssText(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\{/g, '(').replace(/\}/g, ')');
}

function hexToAssColor(hex: string, alphaHex = '00'): string {
  const clean = sanitizeHexColor(hex, '#FFFFFF').slice(1);
  const rr = clean.slice(0, 2);
  const gg = clean.slice(2, 4);
  const bb = clean.slice(4, 6);
  return `&H${alphaHex}${bb}${gg}${rr}`;
}

function resolveLinuxAssFont(requestedFont: string, targetLang: BatchDubLanguage): string {
  if (targetLang === 'th') return 'Noto Sans Thai';
  const map: Record<string, string> = {
    Arial: 'Liberation Sans',
    'Noto Sans': 'Noto Sans',
    'DejaVu Sans': 'DejaVu Sans',
    'Liberation Sans': 'Liberation Sans',
    'Liberation Serif': 'Liberation Serif',
    'JetBrains Mono': 'JetBrains Mono',
  };
  return map[requestedFont] || LANGUAGE_META[targetLang].fontFamily || 'Noto Sans';
}

function resolveOutputDimensions(
  srcW: number,
  srcH: number,
  aspectRatio: BatchAspectRatio
): { outW: number; outH: number } {
  const safeW = Math.max(2, Math.floor(srcW / 2) * 2);
  const safeH = Math.max(2, Math.floor(srcH / 2) * 2);
  if (aspectRatio === 'original') {
    return { outW: safeW, outH: safeH };
  }
  const highRes = Math.max(safeW, safeH) >= 960;
  if (aspectRatio === '9:16') {
    return highRes ? { outW: 1080, outH: 1920 } : { outW: 720, outH: 1280 };
  }
  if (aspectRatio === '16:9') {
    return highRes ? { outW: 1920, outH: 1080 } : { outW: 1280, outH: 720 };
  }
  // '1:1'
  return highRes ? { outW: 1080, outH: 1080 } : { outW: 720, outH: 720 };
}

function buildAssSubtitleFile(params: {
  segments: LocalizedDialogueSegment[];
  width: number;
  height: number;
  config: BatchLocalizationConfig;
  removedBox: DetectedSubtitleBox | null;
}): string {
  const { segments, width, height, config, removedBox } = params;
  const langMeta = LANGUAGE_META[config.targetLanguage];
  const isPortrait = height > width;
  const minDim = Math.min(width, height);
  const fontSize = Math.max(
    18,
    Math.min(115, Math.round((minDim * config.subtitleFontSizePercent) / 100))
  );

  const fontName = resolveLinuxAssFont(config.subtitleFontFamily, config.targetLanguage);
  const primaryAss = hexToAssColor(config.subtitleTextColor, '00');
  const highlightAss = hexToAssColor(config.subtitleHighlightColor, '00');
  const outlineAss = hexToAssColor(config.subtitleOutlineColor, '00');
  const shadowAss = '&H80000000';

  const style = config.subtitleStyle;
  let boldFlag = -1;
  let spacing = 0;
  let borderStyle = 1;
  let stylePrimary = primaryAss;
  let styleSecondary = highlightAss;
  let styleOutlineColor = outlineAss;
  let styleBackColor = shadowAss;
  let outlineWidth = Math.max(2, Math.round(fontSize * 0.08));
  let shadowDepth = 1.5;

  if (style === 'cinema') {
    boldFlag = 0;
    spacing = 1;
    outlineWidth = Math.max(1.5, Number((fontSize * 0.05).toFixed(1)));
    shadowDepth = 2;
  } else if (style === 'box') {
    boldFlag = -1;
    borderStyle = 3;
    // In libass BorderStyle=3, OutlineColour defines the opaque box background color
    styleOutlineColor = '&H38000000';
    styleBackColor = '&H38000000';
    outlineWidth = Math.max(6, Math.round(fontSize * 0.22));
    shadowDepth = 0;
  } else if (style === 'tiktok') {
    boldFlag = -1;
    outlineWidth = Math.max(3, Math.round(fontSize * 0.11));
    shadowDepth = 1;
  } else if (style === 'karaoke') {
    boldFlag = -1;
    // ASS \kf sweeps from SecondaryColour -> PrimaryColour
    stylePrimary = highlightAss;
    styleSecondary = primaryAss;
    outlineWidth = Math.max(2.5, Math.round(fontSize * 0.09));
    shadowDepth = 1;
  } else if (style === 'pop') {
    boldFlag = -1;
    outlineWidth = Math.max(3.5, Math.round(fontSize * 0.12));
    shadowDepth = 2;
  }

  // Position subtitles neatly over the removed subtitle band (when keeping original ratio) or clean bottom safe area
  let marginV = Math.round(height * (isPortrait ? 0.14 : 0.08));
  if (config.aspectRatio === 'original' && removedBox && removedBox.hasHardsub) {
    const bandBottomPercent = Math.min(98, removedBox.yPercent + removedBox.hPercent);
    const bandCenterFromBottom = Math.max(4, 100 - bandBottomPercent + removedBox.hPercent * 0.18);
    marginV = Math.max(
      24,
      Math.min(Math.round(height * 0.45), Math.round((height * bandCenterFromBottom) / 100))
    );
  }
  const marginH = Math.max(28, Math.round(width * 0.06));
  const scaleFactor = 5.0 / Math.max(2.5, config.subtitleFontSizePercent);
  const maxChars = Math.max(
    12,
    Math.round(
      (isPortrait ? langMeta.maxCharsPerLine * 0.72 : langMeta.maxCharsPerLine) * scaleFactor
    )
  );

  const header = [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    'WrapStyle: 2',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Default,${fontName},${fontSize},${stylePrimary},${styleSecondary},${styleOutlineColor},${styleBackColor},${boldFlag},0,0,0,100,100,${spacing},0,${borderStyle},${outlineWidth},${shadowDepth},2,${marginH},${marginH},${marginV},1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];

  const events: string[] = [];

  for (const seg of segments) {
    const rawClean = seg.translatedText.replace(/\s+/g, ' ').trim();
    if (!rawClean) continue;

    if (style === 'karaoke' && rawClean.includes(' ')) {
      const words = rawClean.split(' ');
      const totalCs = Math.max(20, Math.round((seg.endSec - seg.startSec) * 100));
      const totalChars = Math.max(1, words.reduce((acc, w) => acc + w.length, 0));
      let usedCs = 0;
      let lineLen = 0;
      const parts: string[] = [];
      words.forEach((w, idx) => {
        const isLast = idx === words.length - 1;
        const wCs = isLast
          ? Math.max(8, totalCs - usedCs)
          : Math.max(8, Math.round((w.length / totalChars) * totalCs));
        usedCs += wCs;
        const safeW = escapeAssText(w);
        if (lineLen > 0 && lineLen + w.length + 1 > maxChars) {
          parts.push(`\\N{\\kf${wCs}}${safeW}`);
          lineLen = w.length;
        } else {
          parts.push(`${lineLen > 0 ? ' ' : ''}{\\kf${wCs}}${safeW}`);
          lineLen += (lineLen > 0 ? 1 : 0) + w.length;
        }
      });
      events.push(
        `Dialogue: 0,${formatAssTimestamp(seg.startSec)},${formatAssTimestamp(seg.endSec)},Default,,0,0,0,,${parts.join('')}`
      );
      continue;
    }

    if ((style === 'tiktok' || style === 'pop') && rawClean.includes(' ')) {
      const displayText = style === 'pop' ? rawClean.toUpperCase() : rawClean;
      const words = displayText.split(' ');
      const segDur = Math.max(0.25, seg.endSec - seg.startSec);
      // Group words into compact display chunks (Pop shows punchy 2-4 word bursts; TikTok shows full wrapped line)
      const chunks: string[][] = [];
      if (style === 'pop') {
        const chunkSize = words.length <= 4 ? words.length : 3;
        for (let i = 0; i < words.length; i += chunkSize) {
          chunks.push(words.slice(i, i + chunkSize));
        }
      } else {
        chunks.push(words);
      }

      const totalWordWeight = Math.max(1, words.reduce((s, w) => s + Math.max(2, w.length), 0));
      let cursorSec = seg.startSec;

      for (let cIdx = 0; cIdx < chunks.length; cIdx += 1) {
        const chunkWords = chunks[cIdx];
        const isLastChunk = cIdx === chunks.length - 1;
        for (let activeIdx = 0; activeIdx < chunkWords.length; activeIdx += 1) {
          const isLastWordOverall = isLastChunk && activeIdx === chunkWords.length - 1;
          const wWeight = Math.max(2, chunkWords[activeIdx].length);
          const stepDur = (wWeight / totalWordWeight) * segDur;
          const stepStart = cursorSec;
          const stepEnd = isLastWordOverall
            ? seg.endSec
            : Math.min(seg.endSec, cursorSec + stepDur);
          cursorSec = stepEnd;
          if (stepEnd - stepStart < 0.03) continue;

          let lineLen = 0;
          const styledTokens: string[] = [];
          chunkWords.forEach((w, idx) => {
            const safeW = escapeAssText(w);
            const sep = lineLen > 0 && lineLen + w.length + 1 > maxChars ? '\\N' : lineLen > 0 ? ' ' : '';
            if (sep === '\\N') lineLen = w.length;
            else lineLen += (sep ? 1 : 0) + w.length;

            if (idx === activeIdx) {
              if (style === 'pop') {
                styledTokens.push(
                  `${sep}{\\c${highlightAss}\\fscx116\\fscy116}${safeW}{\\c${primaryAss}\\fscx100\\fscy100}`
                );
              } else {
                styledTokens.push(`${sep}{\\c${highlightAss}}${safeW}{\\c${primaryAss}}`);
              }
            } else {
              styledTokens.push(`${sep}${safeW}`);
            }
          });

          events.push(
            `Dialogue: 0,${formatAssTimestamp(stepStart)},${formatAssTimestamp(stepEnd)},Default,,0,0,0,,${styledTokens.join('')}`
          );
        }
      }
      continue;
    }

    const baseText = style === 'pop' ? rawClean.toUpperCase() : rawClean;
    const wrapped = wrapSubtitleText(escapeAssText(baseText), maxChars);
    events.push(
      `Dialogue: 0,${formatAssTimestamp(seg.startSec)},${formatAssTimestamp(seg.endSec)},Default,,0,0,0,,${wrapped}`
    );
  }

  return [...header, ...events, ''].join('\n');
}

function escapeFilterPath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
}

async function mixDubbedTrack(params: {
  placedClips: Array<{ filePath: string; startMs: number }>;
  totalDurationSec: number;
  workDir: string;
  outPath: string;
}): Promise<void> {
  const { placedClips, totalDurationSec, workDir, outPath } = params;
  if (placedClips.length === 0) {
    await runProcess(
      'ffmpeg',
      [
        '-y',
        '-f',
        'lavfi',
        '-i',
        `anullsrc=r=44100:cl=stereo:d=${totalDurationSec.toFixed(2)}`,
        '-c:a',
        'pcm_s16le',
        outPath,
      ],
      30_000
    );
    return;
  }

  // Mix in batches of 18 inputs to keep FFmpeg filtergraphs fast and memory-safe even on 100+ dialogue lines
  const BATCH_SIZE = 18;
  const subMixPaths: string[] = [];

  for (let b = 0; b < placedClips.length; b += BATCH_SIZE) {
    const slice = placedClips.slice(b, b + BATCH_SIZE);
    const subOut =
      placedClips.length <= BATCH_SIZE
        ? outPath
        : path.join(workDir, `dub_submix_${Math.floor(b / BATCH_SIZE)}.wav`);

    const inputs: string[] = [
      '-f',
      'lavfi',
      '-t',
      totalDurationSec.toFixed(2),
      '-i',
      'anullsrc=r=44100:cl=stereo',
    ];
    const filterParts: string[] = [];
    const mixLabels: string[] = ['[0:a]'];

    slice.forEach((clip, idx) => {
      const inpIdx = idx + 1;
      inputs.push('-i', clip.filePath);
      const delayMs = Math.max(0, Math.round(clip.startMs));
      const label = `[d${idx}]`;
      filterParts.push(
        `[${inpIdx}:a]asetpts=PTS-STARTPTS,aresample=44100:async=1:first_pts=0,aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo,adelay=${delayMs}|${delayMs}${label}`
      );
      mixLabels.push(label);
    });

    filterParts.push(
      `${mixLabels.join('')}amix=inputs=${mixLabels.length}:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95,aformat=sample_fmts=s16:sample_rates=44100:channel_layouts=stereo[dubout]`
    );

    const mixBatchTimeoutMs = Math.max(600_000, Math.round(totalDurationSec * 2_000) + 120_000);
    await runProcess(
      'ffmpeg',
      [
        '-y',
        ...inputs,
        '-filter_complex',
        filterParts.join(';'),
        '-map',
        '[dubout]',
        '-t',
        totalDurationSec.toFixed(2),
        '-ar',
        '44100',
        '-ac',
        '2',
        '-c:a',
        'pcm_s16le',
        subOut,
      ],
      { hardTimeoutMs: mixBatchTimeoutMs, inactivityTimeoutMs: 180_000 }
    );
    subMixPaths.push(subOut);
  }

  if (subMixPaths.length > 1) {
    const inputs: string[] = [];
    const labels: string[] = [];
    subMixPaths.forEach((p, idx) => {
      inputs.push('-i', p);
      labels.push(`[${idx}:a]`);
    });
    const filter = `${labels.join('')}amix=inputs=${subMixPaths.length}:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95,aformat=sample_fmts=s16:sample_rates=44100:channel_layouts=stereo[finaldub]`;
    const finalMixTimeoutMs = Math.max(600_000, Math.round(totalDurationSec * 2_000) + 120_000);
    await runProcess(
      'ffmpeg',
      [
        '-y',
        ...inputs,
        '-filter_complex',
        filter,
        '-map',
        '[finaldub]',
        '-t',
        totalDurationSec.toFixed(2),
        '-ar',
        '44100',
        '-ac',
        '2',
        '-c:a',
        'pcm_s16le',
        outPath,
      ],
      { hardTimeoutMs: finalMixTimeoutMs, inactivityTimeoutMs: 180_000 }
    );
  }
}

export interface BatchVideoTransformInput {
  speed?: number;
  mirror?: 'none' | 'horizontal' | 'vertical';
  zoomPercent?: number;
}

export async function applyBatchLocalizationToVideo(params: {
  inputVideoPath: string;
  outputVideoPath: string;
  format: 'mp4' | 'mkv' | 'webm';
  videoTitle: string;
  config: BatchLocalizationConfig;
  workDir: string;
  customLogoFile?: string | null;
  customLogo?: {
    enabled?: boolean;
    position?: 'top-right' | 'top-left' | 'bottom-right' | 'bottom-left' | 'center';
    scalePercent?: number;
    opacity?: number;
    margin?: number;
  };
  videoTransform?: BatchVideoTransformInput;
  watermarkDelogoFilter?: string | null;
  onProgress?: (progressPercent: number, stepLabel: string) => void;
  onStageProgress?: (
    stage: 'asr_ocr' | 'translate' | 'tts' | 'render',
    progress: number,
    detail?: string
  ) => void;
  signal?: AbortSignal;
}): Promise<{
  segmentsCount: number;
  dubbedCount: number;
  removedSubtitle: boolean;
}> {
  const {
    inputVideoPath,
    outputVideoPath,
    format,
    videoTitle,
    workDir,
    customLogoFile,
    customLogo,
    videoTransform,
    watermarkDelogoFilter,
    onProgress,
    onStageProgress,
    signal,
  } = params;
  throwIfJobAborted(signal);
  const config = normalizeBatchLocalizationConfig(params.config);
  const langMeta = LANGUAGE_META[config.targetLanguage];

  const speedRaw =
    typeof videoTransform?.speed === 'number' && Number.isFinite(videoTransform.speed)
      ? videoTransform.speed
      : 1;
  const speed = Math.min(2.0, Math.max(0.5, Number(speedRaw.toFixed(2))));
  const hasSpeed = Math.abs(speed - 1) > 0.005;
  const mirror: 'none' | 'horizontal' | 'vertical' =
    videoTransform?.mirror === 'horizontal' || videoTransform?.mirror === 'vertical'
      ? videoTransform.mirror
      : 'none';
  const hasMirror = mirror !== 'none';
  const zoomRaw =
    typeof videoTransform?.zoomPercent === 'number' && Number.isFinite(videoTransform.zoomPercent)
      ? videoTransform.zoomPercent
      : 100;
  const zoomPercent = Math.min(150, Math.max(50, Math.round(zoomRaw)));
  const hasZoom = Math.abs(zoomPercent - 100) >= 1;

  if (!fs.existsSync(workDir)) {
    fs.mkdirSync(workDir, { recursive: true });
  }

  onProgress?.(82, 'Phân tích khung hình & âm thanh gốc...');
  onStageProgress?.('asr_ocr', 5, 'Phân tích khung hình & âm thanh gốc');
  const media = await probeMediaInfo(inputVideoPath);
  const safeW = Math.max(2, Math.floor(media.width / 2) * 2);
  const safeH = Math.max(2, Math.floor(media.height / 2) * 2);

  // 1. Subtitle box setup (resolved right after transcription/OCR so we reuse any full-video OCR
  //    timedBoxes without running RapidOCR twice, and always prefer pixel-tight RapidOCR over coarse LLM boxes)
  let removedBox: DetectedSubtitleBox | null = null;
  let fullOcrScannedClean = false;
  const compactFallbackH = 7;
  const resolveExplicitSubFallback = (detected: DetectedSubtitleBox): DetectedSubtitleBox => {
    if (config.subRemoveMode === 'auto_detect' || detected.hasHardsub) {
      return detected;
    }
    return {
      hasHardsub: true,
      xPercent: 20,
      yPercent: config.subBandTopPercent,
      wPercent: 60,
      hPercent: compactFallbackH,
    };
  };

  // 2. Extract audio (and optional hardsub OCR) + transcribe + context-translate
  const allSegments: LocalizedDialogueSegment[] = [];

  const runGeminiTranscribeAndTranslate = async (): Promise<LocalizedDialogueSegment[]> => {
    const out: LocalizedDialogueSegment[] = [];
    if (!media.hasAudio) {
      onStageProgress?.('asr_ocr', 100, 'Video không có âm thanh');
      onStageProgress?.('translate', 100, 'Không có thoại để dịch');
      return out;
    }
    onProgress?.(86, `Gemini AI đang nhận dạng lời thoại & dịch ngữ cảnh (${langMeta.nameVi})...`);
    onStageProgress?.('asr_ocr', 15, 'Tách âm thanh cho Gemini AI');
    // Compact 210s (3.5 min) 16kHz mono 24k MP3 chunks: cuts 3-min videos down to 1 single request!
    const CHUNK_SEC = 210;
    const totalChunks = Math.max(1, Math.ceil(media.durationSec / CHUNK_SEC));

    for (let c = 0; c < totalChunks; c += 1) {
      throwIfJobAborted(signal);
      const startSec = c * CHUNK_SEC;
      const chunkDur = Math.min(CHUNK_SEC, Math.max(1, media.durationSec - startSec));
      const chunkMp3 = path.join(workDir, `src_audio_chunk_${c}.mp3`);

      await runProcess(
        'ffmpeg',
        [
          '-y',
          '-ss',
          startSec.toFixed(2),
          '-t',
          chunkDur.toFixed(2),
          '-i',
          inputVideoPath,
          '-vn',
          '-ac',
          '1',
          '-ar',
          '16000',
          '-b:a',
          '24k',
          chunkMp3,
        ],
        { hardTimeoutMs: 120_000, inactivityTimeoutMs: 60_000, signal }
      );

      const chunkProgressPct = 86 + Math.round((c / totalChunks) * 4);
      onStageProgress?.(
        'asr_ocr',
        Math.min(85, 20 + Math.round(((c + 0.5) / totalChunks) * 65)),
        totalChunks > 1 ? `Đoạn ${c + 1}/${totalChunks}` : 'Gemini đang nghe & dịch thoại'
      );
      if (totalChunks > 1) {
        onProgress?.(
          chunkProgressPct,
          `Gemini AI đang nhận dạng & dịch đoạn ${c + 1}/${totalChunks} (${langMeta.nameVi})...`
        );
      }

      const chunkSegs = await transcribeAndTranslateChunk({
        chunkAudioPath: chunkMp3,
        chunkOffsetSec: startSec,
        chunkDurationSec: chunkDur,
        videoTitle,
        config,
        previousContextLines: out.slice(-3).map((s) => ({
          sourceText: s.sourceText,
          translatedText: s.translatedText,
        })),
        onNotice: (msg) => onProgress?.(chunkProgressPct, msg),
      });
      out.push(...chunkSegs);
      onStageProgress?.(
        'translate',
        Math.min(72, Math.round(((c + 1) / totalChunks) * 72)),
        `Xong đoạn ${c + 1}/${totalChunks} (${out.length} câu)`
      );
    }

    onStageProgress?.('asr_ocr', 95, `Nhận dạng ${out.length} câu thoại`);

    // Repair pass: ensure zero segments were left untranslated in Chinese/source after model fallback
    if (out.length > 0) {
      throwIfJobAborted(signal);
      onStageProgress?.('translate', 82, 'Kiểm tra câu sót chữ gốc');
      await repairUntranslatedSegmentsWithGemini({
        segments: out,
        videoTitle,
        config,
        onNotice: (msg) => onProgress?.(89, msg),
      });
      throwIfJobAborted(signal);
      onStageProgress?.('translate', 92, 'Chuốt mạch thoại tự nhiên');
      await polishVietnameseDialogueWithGemini({
        segments: out,
        videoTitle,
        config,
        onNotice: (msg) => onProgress?.(89, msg),
      });
    }
    onStageProgress?.('translate', 100, `Hoàn tất dịch ${out.length} câu`);

    return out;
  };

  if (config.aiBrainMode === 'local') {
    const localResult = await runLocalAudioFirstOcrPipeline({
      inputVideoPath,
      durationSec: media.durationSec,
      hasAudio: media.hasAudio,
      videoTitle,
      config,
      workDir,
      onProgress,
      onStageProgress,
      signal,
    });
    allSegments.push(...localResult.segments);
    if (config.removeChineseSub && config.subRemoveMode !== 'none') {
      if (localResult.detectedBox?.hasHardsub) {
        removedBox = localResult.detectedBox;
      } else if (localResult.detectedBox && !localResult.detectedBox.hasHardsub) {
        fullOcrScannedClean = true;
      }
    }
  } else if (config.aiBrainMode === 'muse') {
    const museResult = await runMuseAudioFirstOcrPipeline({
      inputVideoPath,
      durationSec: media.durationSec,
      hasAudio: media.hasAudio,
      videoTitle,
      config,
      workDir,
      onProgress,
      onStageProgress,
      signal,
    });
    allSegments.push(...museResult.segments);
    if (config.removeChineseSub && config.subRemoveMode !== 'none') {
      if (museResult.detectedBox?.hasHardsub) {
        removedBox = museResult.detectedBox;
      } else if (museResult.detectedBox && !museResult.detectedBox.hasHardsub) {
        fullOcrScannedClean = true;
      }
    }
  } else if (config.aiBrainMode === 'hybrid') {
    try {
      const geminiSegs = await runGeminiTranscribeAndTranslate();
      allSegments.push(...geminiSegs);
    } catch (geminiErr: any) {
      if (String(geminiErr?.message || '').includes('JOB_ABORTED')) throw geminiErr;
      const localStatus = await detectLocalAiStatus(config.localOllamaUrl, false);
      if (localStatus.readyForOffline) {
        console.warn(
          `[Batch Localization Hybrid] Gemini lỗi (${String(geminiErr?.message || geminiErr).slice(0, 120)}) -> Tự động chuyển sang Local Offline (Whisper + Ollama ${config.localOllamaModel})...`
        );
        onProgress?.(
          85,
          `Gemini quá tải/lỗi -> Tự chuyển sang Local Offline (Whisper + ${config.localOllamaModel})...`
        );
        const localResult = await runLocalAudioFirstOcrPipeline({
          inputVideoPath,
          durationSec: media.durationSec,
          hasAudio: media.hasAudio,
          videoTitle,
          config,
          workDir,
          onProgress,
          onStageProgress,
          signal,
        });
        allSegments.push(...localResult.segments);
        if (config.removeChineseSub && config.subRemoveMode !== 'none') {
          if (localResult.detectedBox?.hasHardsub) {
            removedBox = localResult.detectedBox;
          } else if (localResult.detectedBox && !localResult.detectedBox.hasHardsub) {
            fullOcrScannedClean = true;
          }
        }
      } else {
        throw geminiErr;
      }
    }
  } else {
    const geminiSegs = await runGeminiTranscribeAndTranslate();
    allSegments.push(...geminiSegs);
  }

  throwIfJobAborted(signal);

  // If subtitle removal is enabled and OCR didn't already capture timed subtitle boxes,
  // prefer RapidOCR pixel-tight timed scanning whenever available (even in Gemini/Hybrid modes),
  // falling back to 4-frame Gemini Vision only if RapidOCR is not installed.
  if (config.removeChineseSub && config.subRemoveMode !== 'none' && !removedBox) {
    let detected: DetectedSubtitleBox;
    if (fullOcrScannedClean) {
      detected = { hasHardsub: false, xPercent: 0, yPercent: 0, wPercent: 0, hPercent: 0 };
    } else if (await hasRapidOcrAvailable()) {
      const speechSegments = allSegments.map((s) => ({ startSec: s.startSec, endSec: s.endSec }));
      onProgress?.(
        89,
        speechSegments.length > 0
          ? 'RapidOCR đang đo vùng chữ sub theo mốc thoại (giảm tải)...'
          : 'RapidOCR đang quét từng khung hình để đo khít chữ sub Trung...'
      );
      onStageProgress?.(
        'asr_ocr',
        92,
        speechSegments.length > 0 ? 'RapidOCR đo vùng sub theo mốc thoại' : 'RapidOCR đo vùng chữ sub gốc'
      );
      detected = await detectSubtitleBoxOffline({
        videoPath: inputVideoPath,
        durationSec: media.durationSec,
        workDir,
        fallbackTopPercent: config.subBandTopPercent,
        fallbackHeightPercent: compactFallbackH,
        speedMode: config.localOcrSpeed || 'fast',
        speechSegments,
        ocrDisabled: config.localOcrMode === 'off',
        signal,
      });
    } else {
      onProgress?.(89, 'AI đang đo vùng chữ sub trên từng video...');
      onStageProgress?.('asr_ocr', 92, 'AI Vision đo vùng chữ sub');
      detected = await detectChineseSubtitleRegion(
        inputVideoPath,
        media.durationSec,
        workDir,
        config.subBandTopPercent,
        compactFallbackH
      );
    }
    removedBox = resolveExplicitSubFallback(detected);
  }
  onStageProgress?.('asr_ocr', 100, `Hoàn tất nhận dạng (${allSegments.length} câu)`);
  onStageProgress?.('translate', 100, `Hoàn tất dịch (${allSegments.length} câu)`);

  // Ensure strict monotonic non-overlapping order & re-index
  allSegments.sort((a, b) => a.startSec - b.startSec);
  allSegments.forEach((seg, idx) => {
    seg.index = idx;
    seg.startSec = Math.max(0, Math.min(Math.max(0, media.durationSec - 0.35), seg.startSec));
    seg.endSec = Math.max(seg.startSec + 0.3, Math.min(media.durationSec, seg.endSec));
    if (idx > 0 && seg.startSec < allSegments[idx - 1].endSec) {
      const prev = allSegments[idx - 1];
      if (seg.startSec - prev.startSec >= 0.35) {
        prev.endSec = Number((seg.startSec - 0.04).toFixed(2));
      } else {
        prev.endSec = Number(Math.min(media.durationSec, prev.startSec + 0.3).toFixed(2));
        seg.startSec = Number(Math.min(Math.max(0, media.durationSec - 0.25), prev.endSec + 0.04).toFixed(2));
        seg.endSec = Math.max(seg.startSec + 0.25, Math.min(media.durationSec, seg.endSec));
      }
    }
  });

  // 3. Synthesize dialogue turns and time-fit cleanly to each slot
  const placedClips: Array<{ filePath: string; startMs: number }> = [];
  const placedTimingByUnitIndex = new Map<
    number,
    { startSec: number; endSec: number; durationSec: number }
  >();
  const ttsUnits: MergedTtsUnit[] =
    allSegments.length > 0 ? mergeCompactDialogueSegmentsForTts(allSegments, media.durationSec) : [];

  if (allSegments.length > 0) {
    const timeFitAndPlaceUnit = async (
      unit: { index: number; startSec: number; endSec: number; slotMaxEndSec: number },
      rawWav: string
    ) => {
      if (!fs.existsSync(rawWav)) return;
      const fittedWav = path.join(workDir, `seg_fit_${unit.index}.wav`);
      const trimmedWav = path.join(workDir, `seg_trim_${unit.index}.wav`);

      await runProcess(
        'ffmpeg',
        [
          '-y',
          '-i',
          rawWav,
          '-af',
          'silenceremove=start_periods=1:start_silence=0.04:start_threshold=-44dB,areverse,silenceremove=start_periods=1:start_silence=0.04:start_threshold=-44dB,areverse',
          '-ar',
          '44100',
          '-ac',
          '2',
          trimmedWav,
        ],
        20_000
      ).catch(async () => {
        await fs.promises.copyFile(rawWav, trimmedWav);
      });

      const actualDur = await getWavDurationFastSec(trimmedWav);
      const availableSec = Math.max(0.45, unit.slotMaxEndSec - unit.startSec);

      if (actualDur > 0 && actualDur > availableSec * 1.03) {
        const neededSpeed = actualDur / availableSec;
        const speedFactor = Math.min(1.48, Math.max(1.0, neededSpeed));
        await runProcess(
          'ffmpeg',
          [
            '-y',
            '-i',
            trimmedWav,
            '-af',
            `${buildAtempoChain(speedFactor)},afade=t=out:st=${Math.max(0.1, availableSec - 0.04).toFixed(2)}:d=0.04`,
            '-t',
            availableSec.toFixed(2),
            '-ar',
            '44100',
            '-ac',
            '2',
            fittedWav,
          ],
          20_000
        );
        const fittedDur =
          (await getWavDurationFastSec(fittedWav)) || Math.min(availableSec, actualDur / speedFactor);
        placedClips.push({ filePath: fittedWav, startMs: Math.round(unit.startSec * 1000) });
        placedTimingByUnitIndex.set(unit.index, {
          startSec: unit.startSec,
          endSec: Number((unit.startSec + fittedDur).toFixed(2)),
          durationSec: fittedDur,
        });
      } else {
        const usedDur = actualDur > 0 ? actualDur : Math.max(0.4, unit.endSec - unit.startSec);
        placedClips.push({ filePath: trimmedWav, startMs: Math.round(unit.startSec * 1000) });
        placedTimingByUnitIndex.set(unit.index, {
          startSec: unit.startSec,
          endSec: Number((unit.startSec + usedDur).toFixed(2)),
          durationSec: usedDur,
        });
      }
    };

    if (ttsUnits.length < allSegments.length) {
      console.log(
        `[Batch Localization] Consolidated ${allSegments.length} dialogue cues into ${ttsUnits.length} natural TTS turns (ass subs synced to actual placed TTS durations).`
      );
    }

    const runVieNeuSynthesis = async () => {
      throwIfJobAborted(signal);
      const detected = await detectOfflineTtsEngine();
      if (!detected.available) {
        throw new Error(
          'Chưa cài thư viện giọng đọc VieNeu-TTS tiếng Việt. Hãy mở Cấu hình Lồng tiếng → bấm "Tải & Cài VieNeu-TTS Offline" hoặc chuyển sang giọng Gemini AI.'
        );
      }

      onProgress?.(
        90,
        `Đang tổng hợp giọng VieNeu-TTS tiếng Việt (${ttsUnits.length} lượt thoại)...`
      );
      onStageProgress?.('tts', 5, `VieNeu-TTS (${ttsUnits.length} lượt)`);

      // Pipeline FFmpeg time-fitting (4 concurrent workers) right alongside VieNeu synthesis
      const FIT_CONCURRENCY = 4;
      let activeFits = 0;
      const fitWaiters: Array<() => void> = [];
      const fitPromises: Array<Promise<void>> = [];
      const unitByIndex = new Map<number, MergedTtsUnit>(ttsUnits.map((u) => [u.index, u]));
      const fittedSet = new Set<number>();

      const enqueueTimeFit = (unit: MergedTtsUnit, rawWav: string) => {
        if (fittedSet.has(unit.index) || signal?.aborted) return;
        fittedSet.add(unit.index);
        const task = (async () => {
          while (activeFits >= FIT_CONCURRENCY) {
            await new Promise<void>((res) => fitWaiters.push(res));
          }
          if (signal?.aborted) return;
          activeFits += 1;
          try {
            if (fs.existsSync(rawWav)) {
              await timeFitAndPlaceUnit(unit, rawWav);
            }
          } catch {
            // Skip single failed line without aborting whole video
          } finally {
            activeFits -= 1;
            fitWaiters.shift()?.();
          }
        })();
        fitPromises.push(task);
      };

      let batchStatus = new Map<number, boolean>();
      if (detected.engineId === 'vieneu') {
        const batchItems = ttsUnits.map((unit) => ({
          index: unit.index,
          text: unit.text,
          out: path.join(workDir, `seg_raw_${unit.index}.wav`),
          voice: config.vieneuVoiceId || undefined,
        }));
        batchStatus = await synthesizeOfflineVoiceBatchVieNeu(
          batchItems,
          config.vieneuVoiceId || undefined,
          (unitIdx, ok, doneCount, totalCount) => {
            const unit = unitByIndex.get(unitIdx);
            if (ok && unit) {
              enqueueTimeFit(unit, path.join(workDir, `seg_raw_${unit.index}.wav`));
            }
            const pct = 90 + Math.min(5, Math.round((doneCount / Math.max(1, totalCount)) * 5));
            onProgress?.(
              pct,
              `VieNeu-TTS: đang đọc & khớp nhịp (${doneCount}/${totalCount} lượt)...`
            );
            const ttsPct = Math.min(94, 5 + Math.round((doneCount / Math.max(1, totalCount)) * 89));
            onStageProgress?.('tts', ttsPct, `${doneCount}/${totalCount} lượt thoại`);
          }
        );
      }

      for (const unit of ttsUnits) {
        throwIfJobAborted(signal);
        const rawWav = path.join(workDir, `seg_raw_${unit.index}.wav`);
        const ok = Boolean(batchStatus.get(unit.index) && fs.existsSync(rawWav));
        if (ok) {
          enqueueTimeFit(unit, rawWav);
          continue;
        }
        try {
          const singleOk = await synthesizeOfflineVoiceWav(
            unit.text,
            rawWav,
            config.vieneuVoiceId || undefined
          );
          if (singleOk && fs.existsSync(rawWav)) {
            enqueueTimeFit(unit, rawWav);
          }
        } catch {
          // Skip single failed line without aborting whole video
        }
      }

      await Promise.all(fitPromises);
      onProgress?.(95, `Hoàn tất ghép ${placedClips.length}/${ttsUnits.length} lượt thoại VieNeu-TTS...`);
      onStageProgress?.('tts', 96, `Khớp nhịp ${placedClips.length}/${ttsUnits.length} lượt`);
    };

    if (config.voiceEngine === 'vieneu') {
      await runVieNeuSynthesis();
    } else {
      const healthyKeyCount = Math.max(1, getHealthyGeminiAccountCount());
      const TTS_CONCURRENCY =
        healthyKeyCount >= 4 ? Math.min(5, healthyKeyCount) : healthyKeyCount >= 2 ? 3 : 1;
      const BATCH_PACING_MS = healthyKeyCount >= 4 ? 60 : healthyKeyCount >= 2 ? 140 : 280;
      const ttsDedupCache = new Map<string, string>();
      let completedTts = 0;
      let lastTtsError: any = null;
      let hitHardQuota429 = false;
      let failedUnits: MergedTtsUnit[] = [];
      onStageProgress?.('tts', 5, `Gemini TTS (${ttsUnits.length} lượt)`);

      const makeTtsCacheKey = (unit: MergedTtsUnit) =>
        crypto
          .createHash('sha1')
          .update(`${config.targetLanguage}|${config.voiceName}|${unit.emotion}|${unit.text.trim().toLowerCase()}`)
          .digest('hex');

      for (let i = 0; i < ttsUnits.length; i += TTS_CONCURRENCY) {
        throwIfJobAborted(signal);
        if (hitHardQuota429) {
          failedUnits.push(...ttsUnits.slice(i));
          break;
        }
        const batch = ttsUnits.slice(i, i + TTS_CONCURRENCY);
        await Promise.all(
          batch.map(async (unit) => {
            if (signal?.aborted) return;
            const rawWav = path.join(workDir, `seg_raw_${unit.index}.wav`);
            const cacheKey = makeTtsCacheKey(unit);
            const cachedPath = ttsDedupCache.get(cacheKey);
            try {
              if (cachedPath && fs.existsSync(cachedPath)) {
                await fs.promises.copyFile(cachedPath, rawWav);
                await timeFitAndPlaceUnit(unit, rawWav);
                return;
              }
              const ok = await synthesizeSegmentWav({
                text: unit.text,
                emotion: unit.emotion,
                config,
                outPath: rawWav,
                distributeKeys: true,
              });
              if (!ok || !fs.existsSync(rawWav)) {
                failedUnits.push(unit);
                return;
              }
              ttsDedupCache.set(cacheKey, rawWav);
              await timeFitAndPlaceUnit(unit, rawWav);
            } catch (err: any) {
              lastTtsError = err;
              if (err?.isQuota429 || err?.status === 429 || String(err?.message || '').includes('429')) {
                hitHardQuota429 = true;
              }
              failedUnits.push(unit);
            } finally {
              completedTts += 1;
              const pct = 90 + Math.min(5, Math.round((completedTts / ttsUnits.length) * 5));
              onProgress?.(
                pct,
                `Đang lồng tiếng ${langMeta.nameVi} (${completedTts}/${ttsUnits.length} lượt)...`
              );
              const ttsPct = Math.min(92, 5 + Math.round((completedTts / Math.max(1, ttsUnits.length)) * 87));
              onStageProgress?.('tts', ttsPct, `${completedTts}/${ttsUnits.length} lượt thoại`);
            }
          })
        );
        if (i + TTS_CONCURRENCY < ttsUnits.length && !hitHardQuota429) {
          await new Promise((r) => setTimeout(r, BATCH_PACING_MS));
        }
      }

      // Skip Gemini TTS recovery rounds if ALL keys already exhausted 429 quota (avoid wasting more 429 hits!)
      if (!hitHardQuota429 && failedUnits.length > 0) {
        const recoveryPasses: { delayMs: number; models: string[] }[] = [
          { delayMs: 1400, models: ['gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts'] },
        ];

        for (let pIdx = 0; pIdx < recoveryPasses.length && failedUnits.length > 0; pIdx += 1) {
          const pass = recoveryPasses[pIdx];
          onProgress?.(
            95,
            `Đang đọc bù ${failedUnits.length} lượt bị nghẽn (lượt phục hồi ${pIdx + 1}/${recoveryPasses.length})...`
          );
          await new Promise((r) => setTimeout(r, pass.delayMs));

          const stillFailed: MergedTtsUnit[] = [];
          for (let ri = 0; ri < failedUnits.length && !hitHardQuota429; ri += TTS_CONCURRENCY) {
            const batch = failedUnits.slice(ri, ri + TTS_CONCURRENCY);
            await Promise.all(
              batch.map(async (unit) => {
                const rawWav = path.join(workDir, `seg_raw_${unit.index}.wav`);
                try {
                  const ok = await synthesizeSegmentWav({
                    text: unit.text,
                    emotion: unit.emotion,
                    config,
                    outPath: rawWav,
                    modelOrder: pass.models,
                    rounds: 1,
                    distributeKeys: true,
                  });
                  if (ok && fs.existsSync(rawWav)) {
                    await timeFitAndPlaceUnit(unit, rawWav);
                  } else {
                    stillFailed.push(unit);
                  }
                } catch (err: any) {
                  lastTtsError = err;
                  if (err?.isQuota429 || err?.status === 429 || String(err?.message || '').includes('429')) {
                    hitHardQuota429 = true;
                  }
                  stillFailed.push(unit);
                }
              })
            );
          }
          failedUnits = stillFailed;
          if (hitHardQuota429) break;
        }
      }

      // Automatic VieNeu-TTS safety net for Vietnamese whenever Gemini TTS fails or exhausts 429 quota (if installed)
      if (failedUnits.length > 0 && config.targetLanguage === 'vi' && (config.aiBrainMode === 'hybrid' || hitHardQuota429)) {
        const offlineCheck = await detectOfflineTtsEngine();
        if (offlineCheck.available) {
          onProgress?.(
            95,
            `Gemini TTS hết hạn mức -> Đang đọc bù ${failedUnits.length} lượt bằng VieNeu-TTS Offline...`
          );
          let batchStatus = new Map<number, boolean>();
          const fitPromises: Array<Promise<void>> = [];
          const unitByIndex = new Map<number, MergedTtsUnit>(failedUnits.map((u) => [u.index, u]));
          const fittedSet = new Set<number>();
          let activeFits = 0;
          const fitWaiters: Array<() => void> = [];

          const enqueueFallbackFit = (unit: MergedTtsUnit, rawWav: string) => {
            if (fittedSet.has(unit.index)) return;
            fittedSet.add(unit.index);
            fitPromises.push(
              (async () => {
                while (activeFits >= 4) {
                  await new Promise<void>((res) => fitWaiters.push(res));
                }
                activeFits += 1;
                try {
                  if (fs.existsSync(rawWav)) {
                    await timeFitAndPlaceUnit(unit, rawWav);
                  }
                } catch {
                  // track below
                } finally {
                  activeFits -= 1;
                  fitWaiters.shift()?.();
                }
              })()
            );
          };

          if (offlineCheck.engineId === 'vieneu' && failedUnits.length >= 2) {
            const batchItems = failedUnits.map((unit) => ({
              index: unit.index,
              text: unit.text,
              out: path.join(workDir, `seg_raw_${unit.index}.wav`),
              voice: config.vieneuVoiceId || undefined,
            }));
            batchStatus = await synthesizeOfflineVoiceBatchVieNeu(
              batchItems,
              config.vieneuVoiceId || undefined,
              (unitIdx, ok, doneCount, totalCount) => {
                const u = unitByIndex.get(unitIdx);
                if (ok && u) {
                  enqueueFallbackFit(u, path.join(workDir, `seg_raw_${u.index}.wav`));
                }
                onProgress?.(
                  95,
                  `VieNeu-TTS đang đọc bù (${doneCount}/${totalCount} lượt)...`
                );
              }
            );
          }

          const stillUnfixed: MergedTtsUnit[] = [];
          for (const unit of failedUnits) {
            const rawWav = path.join(workDir, `seg_raw_${unit.index}.wav`);
            try {
              let ok = Boolean(batchStatus.get(unit.index) && fs.existsSync(rawWav));
              if (!ok) {
                ok = await synthesizeOfflineVoiceWav(
                  unit.text,
                  rawWav,
                  config.vieneuVoiceId || undefined
                );
              }
              if (ok && fs.existsSync(rawWav)) {
                enqueueFallbackFit(unit, rawWav);
              } else {
                stillUnfixed.push(unit);
              }
            } catch {
              stillUnfixed.push(unit);
            }
          }
          await Promise.all(fitPromises);
          failedUnits = stillUnfixed;
        }
      }

      if (placedClips.length === 0 && lastTtsError) {
        throw new Error(
          `Không thể tổng hợp giọng đọc Gemini AI: ${formatFriendlyGeminiError(lastTtsError)}`
        );
      }

      // Do not silently export a broken video missing a huge chunk of dubbed dialogue
      if (ttsUnits.length >= 4 && failedUnits.length / ttsUnits.length > 0.25 && lastTtsError) {
        throw new Error(
          `Máy chủ Gemini TTS bị giới hạn/quá tải và bỏ sót ${failedUnits.length}/${ttsUnits.length} lượt thoại: ${formatFriendlyGeminiError(lastTtsError)}`
        );
      }
    }
  }

  placedClips.sort((a, b) => a.startMs - b.startMs);
  throwIfJobAborted(signal);

  // 4. Build combined dubbed master WAV if we have any dubbed lines
  let masterDubPath: string | null = null;
  if (placedClips.length > 0) {
    onProgress?.(96, 'Đang trộn giọng lồng tiếng khớp từng câu...');
    onStageProgress?.('tts', 98, `Trộn ${placedClips.length} lượt thoại`);
    const candidateDubPath = path.join(workDir, 'master_dub.wav');
    await mixDubbedTrack({
      placedClips,
      totalDurationSec: media.durationSec,
      workDir,
      outPath: candidateDubPath,
    });
    const dubDur =
      fs.existsSync(candidateDubPath) && fs.statSync(candidateDubPath).size > 128
        ? await probeAudioDuration(candidateDubPath)
        : 0;
    if (dubDur > 0.05) {
      masterDubPath = candidateDubPath;
    } else {
      console.warn('[Batch Localization] master_dub.wav is empty/invalid; exporting without dubbed track.');
    }
    onStageProgress?.('tts', 100, `Hoàn tất ${placedClips.length} lượt thoại`);
  } else {
    onStageProgress?.('tts', 100, allSegments.length === 0 ? 'Không có lời thoại' : 'Hoàn tất');
  }

  // Resolve final output dimensions (Original / 9:16 / 16:9 / 1:1)
  const { outW, outH } = resolveOutputDimensions(safeW, safeH, config.aspectRatio);

  // 5. Build optional ASS subtitle file synchronized 1:1 with the actual placed TTS audio timings
  //    (and scaled by speed if speed != 1.0) so subtitles never lag or linger over silent scenes.
  const buildDubSyncedSubtitleSegments = (): LocalizedDialogueSegment[] => {
    if (allSegments.length === 0) return [];
    if (placedTimingByUnitIndex.size === 0 || ttsUnits.length === 0) {
      return allSegments;
    }

    const synced: LocalizedDialogueSegment[] = [];

    for (let uIdx = 0; uIdx < ttsUnits.length; uIdx += 1) {
      const unit = ttsUnits[uIdx];
      const nextUnit = ttsUnits[uIdx + 1];
      const nextFloorSec = nextUnit
        ? Math.max(unit.startSec + 0.25, nextUnit.startSec - 0.03)
        : media.durationSec;

      const dubTiming = placedTimingByUnitIndex.get(unit.index);
      const grp = unit.segments;
      if (!grp || grp.length === 0) continue;

      if (!dubTiming) {
        // Fallback if a single turn missed TTS: cap runaway silent tails so subtitles never linger until next cue
        for (let j = 0; j < grp.length; j += 1) {
          const seg = grp[j];
          const nextSegStart = grp[j + 1] ? grp[j + 1].startSec - 0.03 : nextFloorSec;
          const maxReadingSec = Math.max(2.2, seg.translatedText.trim().length / 10 + 1.1);
          const cappedEnd = Math.min(seg.endSec, nextSegStart, seg.startSec + maxReadingSec);
          synced.push({
            ...seg,
            index: synced.length,
            endSec: Number(Math.max(seg.startSec + 0.3, cappedEnd).toFixed(2)),
          });
        }
        continue;
      }

      const dubStart = Math.max(0, Number(dubTiming.startSec.toFixed(2)));
      // Trim the 0.04s trailing silence pad so subtitles vanish cleanly right as the voice stops
      const rawDubEnd = Math.max(dubStart + 0.26, dubTiming.endSec - 0.03);
      const dubEnd = Number(Math.min(media.durationSec, nextFloorSec, rawDubEnd).toFixed(2));
      const safeEnd = Math.max(Number((dubStart + 0.25).toFixed(2)), dubEnd);

      if (grp.length === 1) {
        synced.push({
          ...grp[0],
          index: synced.length,
          startSec: dubStart,
          endSec: safeEnd,
        });
        continue;
      }

      const weights = grp.map((s) => {
        const clean = s.translatedText.replace(/\s+/g, ' ').trim();
        const punctWeight = (clean.match(/[,.;:!?…]/g) || []).length * 2.5;
        return Math.max(3, clean.length + punctWeight);
      });
      const totalWeight = Math.max(1, weights.reduce((a, b) => a + b, 0));
      const totalSpan = Math.max(0.25 * grp.length, safeEnd - dubStart);

      let cursor = dubStart;
      for (let j = 0; j < grp.length; j += 1) {
        const isLast = j === grp.length - 1;
        const rawEnd = isLast
          ? safeEnd
          : cursor + totalSpan * (weights[j] / totalWeight);
        const remainingMin = (grp.length - 1 - j) * 0.22;
        const maxAllowed = Math.max(cursor + 0.22, safeEnd - remainingMin);
        const segEnd = isLast
          ? safeEnd
          : Number(Math.min(maxAllowed, Math.max(cursor + 0.22, rawEnd)).toFixed(2));

        synced.push({
          ...grp[j],
          index: synced.length,
          startSec: Number(cursor.toFixed(2)),
          endSec: Math.max(Number((cursor + 0.2).toFixed(2)), segEnd),
        });
        cursor = segEnd;
      }
    }

    return synced;
  };

  let assPath: string | null = null;
  if (config.burnNewSubtitles && allSegments.length > 0) {
    const syncedSegments = buildDubSyncedSubtitleSegments();
    const assSegments = hasSpeed
      ? syncedSegments.map((s) => ({
          ...s,
          startSec: Number((s.startSec / speed).toFixed(2)),
          endSec: Number(Math.max(s.startSec / speed + 0.25, s.endSec / speed).toFixed(2)),
        }))
      : syncedSegments;
    assPath = path.join(workDir, 'localized_subs.ass');
    const assContent = buildAssSubtitleFile({
      segments: assSegments,
      width: outW,
      height: outH,
      config,
      removedBox,
    });
    await fs.promises.writeFile(assPath, assContent, 'utf8');
  }

  throwIfJobAborted(signal);

  // 6. Final single-pass FFmpeg render:
  //    delogo watermark -> remove Chinese sub (measured on original frame) -> mirror/zoom/aspect -> speed -> burn ASS + logo -> mix & speed-sync dubbed audio
  const hasFinalTransforms = Boolean(watermarkDelogoFilter) || hasMirror || hasZoom || hasSpeed;
  onProgress?.(
    98,
    hasFinalTransforms
      ? 'Đang chỉnh sửa khung hình/tốc độ, xóa sub gốc & ghép hoàn chỉnh (1 lần mã hóa)...'
      : 'Đang xóa sub Trung & dựng video sẵn sàng đăng...'
  );
  onStageProgress?.('render', 2, 'Chuẩn bị ghép hoàn chỉnh (FFmpeg)');

  const hasUsableOriginalAudio = media.hasAudio
    ? await probeAudioStreamDecodable(inputVideoPath)
    : false;
  if (media.hasAudio && !hasUsableOriginalAudio) {
    console.warn(
      '[Batch Localization] Input video reports an audio stream header but decoded 0 audio samples; skipping [0:a].'
    );
  }

  const videoFilterParts: string[] = [];
  let currentVLabel = '[0:v]';

  // Ensure PTS starts at 0 + even dimensions + yuv420p before spatial crop/delogo/boxblur filters
  const evenW = Math.max(2, Math.floor(safeW / 2) * 2);
  const evenH = Math.max(2, Math.floor(safeH / 2) * 2);
  videoFilterParts.push(`${currentVLabel}setpts=PTS-STARTPTS,scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p[veven]`);
  currentVLabel = '[veven]';

  // Remove watermark delogo (coordinates computed on original un-mirrored/un-zoomed dimensions)
  if (watermarkDelogoFilter) {
    videoFilterParts.push(`${currentVLabel}${watermarkDelogoFilter}[vwmclean]`);
    currentVLabel = '[vwmclean]';
  }

  const shouldRemoveSub = Boolean(
    removedBox &&
      removedBox.hasHardsub &&
      config.removeChineseSub &&
      config.subRemoveMode !== 'none' &&
      evenW >= 24 &&
      evenH >= 24
  );
  if (shouldRemoveSub && removedBox) {
    const timed = Array.isArray(removedBox.timedBoxes) && removedBox.timedBoxes.length > 0
      ? removedBox.timedBoxes
      : null;

    const rx = Math.max(
      2,
      Math.min(evenW - 18, Math.floor(((evenW * removedBox.xPercent) / 100) / 2) * 2)
    );
    const ry = Math.max(
      2,
      Math.min(evenH - 18, Math.floor(((evenH * removedBox.yPercent) / 100) / 2) * 2)
    );
    const rw = Math.max(
      16,
      Math.min(evenW - rx - 2, Math.floor(((evenW * removedBox.wPercent) / 100) / 2) * 2)
    );
    const rh = Math.max(
      16,
      Math.min(evenH - ry - 2, Math.floor(((evenH * removedBox.hPercent) / 100) / 2) * 2)
    );

    const toLocalDrawingEvent = (
      startSec: number,
      endSec: number,
      rects: TimedSubtitleRect[],
      offsetX: number,
      offsetY: number,
      canvasW: number,
      canvasH: number,
      tag: string
    ) => {
      const pathParts: string[] = [];
      for (const r of rects) {
        const px1 = Math.max(0, Math.min(canvasW - 8, Math.floor((evenW * r.xPercent) / 100) - offsetX));
        const py1 = Math.max(0, Math.min(canvasH - 8, Math.floor((evenH * r.yPercent) / 100) - offsetY));
        const px2 = Math.min(
          canvasW,
          Math.max(px1 + 8, Math.ceil((evenW * (r.xPercent + r.wPercent)) / 100) - offsetX)
        );
        const py2 = Math.min(
          canvasH,
          Math.max(py1 + 8, Math.ceil((evenH * (r.yPercent + r.hPercent)) / 100) - offsetY)
        );
        pathParts.push(`m ${px1} ${py1} l ${px2} ${py1} ${px2} ${py2} ${px1} ${py2}`);
      }
      return `Dialogue: 0,${formatAssTimestamp(startSec)},${formatAssTimestamp(endSec)},Mask,,0,0,0,,{${tag}}${pathParts.join(' ')}`;
    };

    const writeMaskAss = async (
      fileName: string,
      canvasW: number,
      canvasH: number,
      offsetX: number,
      offsetY: number,
      tag: string
    ) => {
      const header = [
        '[Script Info]',
        'ScriptType: v4.00+',
        `PlayResX: ${canvasW}`,
        `PlayResY: ${canvasH}`,
        '',
        '[V4+ Styles]',
        'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
        'Style: Mask,Arial,20,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1',
        '',
        '[Events]',
        'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
      ];
      const events = timed
        ? timed.map((w) =>
            toLocalDrawingEvent(w.startSec, w.endSec, w.rects, offsetX, offsetY, canvasW, canvasH, tag)
          )
        : [
            toLocalDrawingEvent(
              0,
              Math.max(5, media.durationSec + 2),
              [
                {
                  xPercent: removedBox.xPercent,
                  yPercent: removedBox.yPercent,
                  wPercent: removedBox.wPercent,
                  hPercent: removedBox.hPercent,
                },
              ],
              offsetX,
              offsetY,
              canvasW,
              canvasH,
              tag
            ),
          ];
      const outPath = path.join(workDir, fileName);
      await fs.promises.writeFile(outPath, [...header, ...events, ''].join('\n'), 'utf8');
      return outPath;
    };

    if (config.subRemoveMode === 'black_bar') {
      if (timed) {
        const blackAss = await writeMaskAss(
          'sub_black_mask.ass',
          evenW,
          evenH,
          0,
          0,
          '\\pos(0,0)\\an7\\p1\\bord0\\shad0\\blur1.2\\c&H000000&\\alpha&H14&'
        );
        videoFilterParts.push(`${currentVLabel}ass='${escapeFilterPath(blackAss)}'[vclean]`);
        currentVLabel = '[vclean]';
      } else {
        videoFilterParts.push(
          `${currentVLabel}drawbox=x=${rx}:y=${ry}:w=${rw}:h=${rh}:color=black@0.92:t=fill[vclean]`
        );
        currentVLabel = '[vclean]';
      }
    } else if (config.subRemoveMode === 'delogo_band') {
      if (timed) {
        type DelogoWin = { s: number; e: number; x: number; y: number; w: number; h: number };
        let windows: DelogoWin[] = timed.map((w) => {
          const x1 = Math.min(...w.rects.map((r) => r.xPercent));
          const y1 = Math.min(...w.rects.map((r) => r.yPercent));
          const x2 = Math.max(...w.rects.map((r) => r.xPercent + r.wPercent));
          const y2 = Math.max(...w.rects.map((r) => r.yPercent + r.hPercent));
          const dx = Math.max(2, Math.min(evenW - 12, Math.floor((evenW * x1) / 100)));
          const dy = Math.max(2, Math.min(evenH - 12, Math.floor((evenH * y1) / 100)));
          const dw = Math.max(8, Math.min(evenW - dx - 2, Math.ceil((evenW * (x2 - x1)) / 100)));
          const dh = Math.max(8, Math.min(evenH - dy - 2, Math.ceil((evenH * (y2 - y1)) / 100)));
          return { s: w.startSec, e: w.endSec, x: dx, y: dy, w: dw, h: dh };
        });

        // Collapse excess windows cleanly if very long video so FFmpeg filtergraph remains compact
        while (windows.length > 55) {
          let bestIdx = 0;
          let bestCost = Infinity;
          for (let i = 0; i < windows.length - 1; i += 1) {
            const a = windows[i];
            const b = windows[i + 1];
            const cost =
              Math.max(0, b.s - a.e) * 10 +
              Math.abs(a.x - b.x) +
              Math.abs(a.y - b.y) +
              Math.abs(a.w - b.w);
            if (cost < bestCost) {
              bestCost = cost;
              bestIdx = i;
            }
          }
          const a = windows[bestIdx];
          const b = windows[bestIdx + 1];
          const nx = Math.min(a.x, b.x);
          const ny = Math.min(a.y, b.y);
          const nx2 = Math.max(a.x + a.w, b.x + b.w);
          const ny2 = Math.max(a.y + a.h, b.y + b.h);
          windows.splice(bestIdx, 2, {
            s: Math.min(a.s, b.s),
            e: Math.max(a.e, b.e),
            x: nx,
            y: ny,
            w: Math.min(evenW - nx - 2, nx2 - nx),
            h: Math.min(evenH - ny - 2, ny2 - ny),
          });
        }

        // Prevent overlapping delogo passes on the same frame
        for (let i = 0; i < windows.length - 1; i += 1) {
          if (windows[i].e >= windows[i + 1].s) {
            windows[i].e = Number(Math.max(windows[i].s + 0.05, windows[i + 1].s - 0.01).toFixed(2));
          }
        }
        windows = windows.filter((w) => w.e - w.s >= 0.05);

        if (windows.length > 0) {
          const delogoChain = windows
            .map(
              (w) =>
                `delogo=x=${w.x}:y=${w.y}:w=${w.w}:h=${w.h}:enable='between(t,${w.s.toFixed(2)},${w.e.toFixed(2)})'`
            )
            .join(',');
          videoFilterParts.push(`${currentVLabel}${delogoChain}[vclean]`);
          currentVLabel = '[vclean]';
        } else {
          videoFilterParts.push(`${currentVLabel}delogo=x=${rx}:y=${ry}:w=${rw}:h=${rh}[vclean]`);
          currentVLabel = '[vclean]';
        }
      } else {
        videoFilterParts.push(`${currentVLabel}delogo=x=${rx}:y=${ry}:w=${rw}:h=${rh}[vclean]`);
        currentVLabel = '[vclean]';
      }
    } else {
      // 'blur_band' or 'auto_detect' -> feathered ASS alpha-mask blur over ONLY active tight text rects
      let envX1 = rx;
      let envY1 = ry;
      let envX2 = rx + rw;
      let envY2 = ry + rh;
      const allRectHeightsPx: number[] = [];

      if (timed) {
        const xs1: number[] = [];
        const ys1: number[] = [];
        const xs2: number[] = [];
        const ys2: number[] = [];
        for (const w of timed) {
          for (const r of w.rects) {
            xs1.push(Math.floor((evenW * r.xPercent) / 100));
            ys1.push(Math.floor((evenH * r.yPercent) / 100));
            xs2.push(Math.ceil((evenW * (r.xPercent + r.wPercent)) / 100));
            ys2.push(Math.ceil((evenH * (r.yPercent + r.hPercent)) / 100));
            allRectHeightsPx.push(Math.max(12, Math.round((evenH * r.hPercent) / 100)));
          }
        }
        if (xs1.length > 0) {
          envX1 = Math.min(...xs1);
          envY1 = Math.min(...ys1);
          envX2 = Math.max(...xs2);
          envY2 = Math.max(...ys2);
        }
      } else {
        allRectHeightsPx.push(rh);
      }

      const featherPad = 8;
      const envX = Math.max(0, Math.min(evenW - 24, Math.floor((envX1 - featherPad) / 2) * 2));
      const envY = Math.max(0, Math.min(evenH - 24, Math.floor((envY1 - featherPad) / 2) * 2));
      const envW = Math.max(24, Math.min(evenW - envX, Math.ceil((envX2 - envX + featherPad) / 2) * 2));
      const envH = Math.max(24, Math.min(evenH - envY, Math.ceil((envY2 - envY + featherPad) / 2) * 2));

      allRectHeightsPx.sort((a, b) => a - b);
      const medianRectH = allRectHeightsPx[Math.floor(allRectHeightsPx.length / 2)] || envH;
      const minBoxDim = Math.min(envW, envH);
      const chromaMinDim = Math.floor(minBoxDim / 2);
      const targetBlur = Math.max(4, Math.min(10, Math.round(medianRectH * 0.16)));
      const lumaRadius = Math.max(1, Math.min(targetBlur, Math.floor((minBoxDim - 2) / 2)));
      const chromaRadius = Math.max(0, Math.min(lumaRadius, Math.floor((chromaMinDim - 2) / 2)));
      const chromaPower = chromaRadius > 0 ? 2 : 0;

      const blurMaskAss = await writeMaskAss(
        'sub_blur_mask.ass',
        envW,
        envH,
        envX,
        envY,
        '\\pos(0,0)\\an7\\p1\\bord0\\shad0\\blur2.5\\c&HFFFFFF&'
      );

      videoFilterParts.push(`${currentVLabel}split=2[vbg][vsubsrc]`);
      videoFilterParts.push(
        `[vsubsrc]crop=${envW}:${envH}:${envX}:${envY},split=3[vbandorig][vbandblursrc][vbandmasksrc]`
      );
      videoFilterParts.push(
        `[vbandblursrc]boxblur=luma_radius=${lumaRadius}:luma_power=2:chroma_radius=${chromaRadius}:chroma_power=${chromaPower},format=yuva420p[vbandblur]`
      );
      videoFilterParts.push(
        `[vbandmasksrc]drawbox=x=0:y=0:w=iw:h=ih:color=black@1:t=fill,ass='${escapeFilterPath(blurMaskAss)}',format=gray,lut=y=clip((val-16)*255/219\\,0\\,255)[vbandmask]`
      );
      videoFilterParts.push(`[vbandblur][vbandmask]alphamerge[vbandblura]`);
      videoFilterParts.push(`[vbandorig][vbandblura]overlay=0:0:format=yuv420[vbandclean]`);
      videoFilterParts.push(`[vbg][vbandclean]overlay=${envX}:${envY}[vclean]`);
      currentVLabel = '[vclean]';
    }
  }

  // Apply mirror (after sub/watermark cleanup, BEFORE new subtitles & logo so text is never flipped)
  if (mirror === 'horizontal') {
    videoFilterParts.push(`${currentVLabel}hflip[vmirror]`);
    currentVLabel = '[vmirror]';
  } else if (mirror === 'vertical') {
    videoFilterParts.push(`${currentVLabel}vflip[vmirror]`);
    currentVLabel = '[vmirror]';
  }

  // Apply zoom (after sub cleanup so Chinese subs are already removed before cropping/padding)
  if (hasZoom) {
    const z = zoomPercent / 100;
    const sw = Math.max(2, Math.floor((evenW * z) / 2) * 2);
    const sh = Math.max(2, Math.floor((evenH * z) / 2) * 2);
    if (sw < evenW || sh < evenH) {
      videoFilterParts.push(
        `${currentVLabel}scale=${sw}:${sh},pad=${evenW}:${evenH}:(ow-iw)/2:(oh-ih)/2:black[vzoom]`
      );
      currentVLabel = '[vzoom]';
    } else if (sw > evenW || sh > evenH) {
      videoFilterParts.push(
        `${currentVLabel}scale=${sw}:${sh},crop=${evenW}:${evenH}:(iw-ow)/2:(ih-oh)/2[vzoom]`
      );
      currentVLabel = '[vzoom]';
    }
  }

  // Apply target aspect ratio conversion (9:16, 16:9, 1:1) if requested
  if (config.aspectRatio !== 'original') {
    if (config.aspectFitMode === 'cover') {
      videoFilterParts.push(
        `${currentVLabel}scale=${outW}:${outH}:force_original_aspect_ratio=increase,crop=${outW}:${outH},setsar=1[vframed]`
      );
    } else {
      // Blur at 1/4 resolution then upscale cleanly -> ~12x faster than full-res 1080p/4K boxblur=24:4
      const blurW = Math.max(120, Math.floor(outW / 8) * 2);
      const blurH = Math.max(120, Math.floor(outH / 8) * 2);
      const bgChromaMin = Math.floor(Math.min(blurW, blurH) / 2);
      const bgBlurRadius = Math.max(1, Math.min(6, Math.floor((bgChromaMin - 2) / 2)));
      videoFilterParts.push(`${currentVLabel}split=2[vfbg][vffg]`);
      videoFilterParts.push(
        `[vfbg]scale=${blurW}:${blurH}:force_original_aspect_ratio=increase,crop=${blurW}:${blurH},boxblur=luma_radius=${bgBlurRadius}:luma_power=2:chroma_radius=${bgBlurRadius}:chroma_power=2,scale=${outW}:${outH}:flags=bilinear,eq=brightness=-0.08[vfbgblur]`
      );
      videoFilterParts.push(
        `[vffg]scale=${outW}:${outH}:force_original_aspect_ratio=decrease[vffgfit]`
      );
      videoFilterParts.push(`[vfbgblur][vffgfit]overlay=(W-w)/2:(H-h)/2,setsar=1[vframed]`);
    }
    currentVLabel = '[vframed]';
  }

  // Apply final video speed (ASS timestamps are scaled by 1/speed and audio gets matching atempo)
  if (hasSpeed) {
    videoFilterParts.push(`${currentVLabel}setpts=PTS/${speed}[vspeed]`);
    currentVLabel = '[vspeed]';
  }

  const hasCustomLogo = Boolean(customLogoFile && fs.existsSync(customLogoFile));

  if (assPath) {
    if (hasCustomLogo) {
      videoFilterParts.push(`${currentVLabel}ass='${escapeFilterPath(assPath)}'[vprewm]`);
      currentVLabel = '[vprewm]';
    } else {
      videoFilterParts.push(`${currentVLabel}ass='${escapeFilterPath(assPath)}',format=yuv420p[vout]`);
    }
  } else if (!hasCustomLogo) {
    videoFilterParts.push(`${currentVLabel}format=yuv420p[vout]`);
  }

  const buildBaseRenderPrefix = (audioMode: 'default' | 'dub_only_safe' | 'silent_safe'): string[] => {
    const inputs: string[] = ['-i', inputVideoPath];
    const useDub = audioMode !== 'silent_safe' && masterDubPath !== null;
    const dubInputIdx = useDub ? 1 : null;
    if (useDub && masterDubPath) {
      inputs.push('-i', masterDubPath);
    }

    const filterParts = [...videoFilterParts];
    if (hasCustomLogo && customLogoFile) {
      const logoInputIdx = inputs.length / 2;
      inputs.push('-i', customLogoFile);
      const targetLogoWidth = Math.max(
        24,
        Math.floor((outW * ((customLogo?.scalePercent || 15) / 100)) / 2) * 2
      );
      const margin = Math.max(0, Math.round(customLogo?.margin ?? 24));
      let overlayPos = `W-w-${margin}:H-h-${margin}`;
      if (customLogo?.position === 'top-right') overlayPos = `W-w-${margin}:${margin}`;
      else if (customLogo?.position === 'top-left') overlayPos = `${margin}:${margin}`;
      else if (customLogo?.position === 'bottom-left') overlayPos = `${margin}:H-h-${margin}`;
      else if (customLogo?.position === 'center') overlayPos = `(W-w)/2:(H-h)/2`;

      const logoOpacity = Math.min(
        1,
        Math.max(0.05, typeof customLogo?.opacity === 'number' ? customLogo.opacity : 0.85)
      );
      filterParts.push(
        `[${logoInputIdx}:v]scale=${targetLogoWidth}:-2,format=rgba,colorchannelmixer=aa=${logoOpacity}[wm]`
      );
      filterParts.push(
        `${currentVLabel}[wm]overlay=${overlayPos}:eof_action=repeat,format=yuv420p[vout]`
      );
    }

    const speedAtempo = hasSpeed ? `,${buildFullRangeAtempoFilter(speed)}` : '';
    const audioArgs: string[] = [];
    const codecArgs =
      format === 'webm'
        ? ['-c:a', 'libopus', '-b:a', '128k']
        : ['-c:a', 'aac', '-ar', '44100', '-ac', '2', '-b:a', '192k'];

    if (audioMode === 'silent_safe') {
      audioArgs.push('-an');
    } else if (dubInputIdx !== null) {
      if (
        audioMode === 'default' &&
        hasUsableOriginalAudio &&
        config.preserveOriginalBgm &&
        config.originalAudioVolume > 0.01
      ) {
        const bgVol = Number(config.originalAudioVolume.toFixed(2));
        filterParts.push(
          `[0:a]asetpts=PTS-STARTPTS,aresample=44100:async=1:first_pts=0,aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo,volume=${bgVol}[abg]`
        );
        filterParts.push(
          `[${dubInputIdx}:a]asetpts=PTS-STARTPTS,aresample=44100:async=1:first_pts=0,aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo,volume=1.12,alimiter=limit=0.95[adub]`
        );
        filterParts.push(
          `[abg][adub]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0,aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo,alimiter=limit=0.96${speedAtempo},aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo[aout]`
        );
      } else if (audioMode === 'dub_only_safe') {
        filterParts.push(
          `[${dubInputIdx}:a]asetpts=PTS-STARTPTS,aresample=44100,aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo,volume=1.05${speedAtempo},aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo[aout]`
        );
      } else {
        filterParts.push(
          `[${dubInputIdx}:a]asetpts=PTS-STARTPTS,aresample=44100:async=1:first_pts=0,aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo,volume=1.1,alimiter=limit=0.95${speedAtempo},aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo[aout]`
        );
      }
      audioArgs.push('-map', '[aout]', ...codecArgs);
    } else if (hasUsableOriginalAudio) {
      filterParts.push(
        `[0:a]asetpts=PTS-STARTPTS,aresample=44100:async=1:first_pts=0,aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo${speedAtempo},aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo[aout]`
      );
      audioArgs.push('-map', '[aout]', ...codecArgs);
    } else {
      audioArgs.push('-an');
    }

    return [
      '-y',
      ...inputs,
      '-filter_complex',
      filterParts.join(';'),
      '-map',
      '[vout]',
      ...audioArgs,
    ];
  };

  // Scale render ceiling cleanly by expected output duration (minimum 30 min, up to 2 hours)
  // while resetting a 4-minute stall watchdog whenever FFmpeg emits progress frames.
  const expectedOutSec = Math.max(0.5, hasSpeed ? media.durationSec / speed : media.durationSec);
  const renderTimeoutOpts: RunProcessOptions = {
    hardTimeoutMs: Math.max(1_800_000, Math.min(7_200_000, Math.round(expectedOutSec * 12_000) + 300_000)),
    inactivityTimeoutMs: 240_000,
    signal,
    onStderr: (chunk) => {
      const encodedSec = parseFfmpegTimeSec(chunk);
      if (encodedSec !== null && expectedOutSec > 0) {
        const ratio = Math.max(0, Math.min(1, encodedSec / expectedOutSec));
        const pct = Math.min(99, 97 + Math.round(ratio * 2));
        const renderPct = Math.max(4, Math.min(99, Math.round(ratio * 100)));
        onProgress?.(
          pct,
          `Đang dựng video hoàn chỉnh (${renderPct}%)...`
        );
        onStageProgress?.('render', renderPct, `Mã hóa hoàn chỉnh (${renderPct}%)`);
      }
    },
  };

  const executeFinalRender = async (audioMode: 'default' | 'dub_only_safe' | 'silent_safe') => {
    const baseRenderPrefix = buildBaseRenderPrefix(audioMode);
    if (format === 'webm') {
      await runProcess(
        'ffmpeg',
        [
          ...baseRenderPrefix,
          '-c:v',
          'libvpx-vp9',
          '-crf',
          '30',
          '-b:v',
          '0',
          '-deadline',
          'realtime',
          '-cpu-used',
          '5',
          '-row-mt',
          '1',
          '-threads',
          String(CPU_ENCODE_THREADS),
          '-max_muxing_queue_size',
          '4096',
          outputVideoPath,
        ],
        renderTimeoutOpts
      );
      return;
    }

    const hwEncoder = await detectAvailableHwH264Encoder();
    if (hwEncoder) {
      try {
        await runProcess(
          'ffmpeg',
          [
            ...baseRenderPrefix,
            ...getHwH264CodecArgs(hwEncoder),
            '-movflags',
            '+faststart',
            '-max_muxing_queue_size',
            '4096',
            outputVideoPath,
          ],
          renderTimeoutOpts
        );
        return;
      } catch (hwErr: any) {
        if (String(hwErr?.message || '').includes('JOB_ABORTED') || signal?.aborted) {
          throw hwErr;
        }
        console.warn(
          `[Batch Localization FFmpeg] ${hwEncoder} failed (${hwErr?.message || 'unknown'}), falling back to libx264 CPU`
        );
        if (fs.existsSync(outputVideoPath)) {
          try {
            fs.unlinkSync(outputVideoPath);
          } catch {
            // ignore
          }
        }
      }
    }

    await runProcess(
      'ffmpeg',
      [
        ...baseRenderPrefix,
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-crf',
        '21',
        '-threads',
        String(CPU_ENCODE_THREADS),
        '-pix_fmt',
        'yuv420p',
        '-movflags',
        '+faststart',
        '-max_muxing_queue_size',
        '4096',
        outputVideoPath,
      ],
      renderTimeoutOpts
    );
  };

  const isAudioEncoderFailure = (err: unknown): boolean => {
    const msg = String((err as any)?.message || err || '');
    return /Could not open encoder before EOF|aost#|4294967274|Invalid argument|\(-22\)|error code:\s*-22|Nothing was written into output file/i.test(
      msg
    );
  };

  await withFfmpegEncodeLock(async () => {
    throwIfJobAborted(signal);
    try {
      await executeFinalRender('default');
    } catch (renderErr: any) {
      if (String(renderErr?.message || '').includes('JOB_ABORTED') || signal?.aborted) {
        throw renderErr;
      }
      if (!isAudioEncoderFailure(renderErr)) {
        throw renderErr;
      }
      const fallbackMode: 'dub_only_safe' | 'silent_safe' =
        masterDubPath !== null ? 'dub_only_safe' : 'silent_safe';
      console.warn(
        `[Batch Localization FFmpeg] Audio encoder/filter failed (${renderErr?.message || 'unknown'}). Retrying with ${fallbackMode}...`
      );
      if (fs.existsSync(outputVideoPath)) {
        try {
          fs.unlinkSync(outputVideoPath);
        } catch {
          // ignore
        }
      }
      await executeFinalRender(fallbackMode);
    }
  });

  onStageProgress?.('render', 100, 'Hoàn tất xuất video');

  return {
    segmentsCount: allSegments.length,
    dubbedCount: placedClips.length,
    removedSubtitle: shouldRemoveSub,
  };
}
