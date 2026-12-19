import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { transcribeAudioWithLocalWhisper, detectLocalAiStatus } from '../localAi';
import {
  getCiReEditModeLabel,
  resolveCiReTargetDurationSeconds,
  type CiReAnalysisResult,
  type CiReCreativePlan,
  type CiReEditMode,
  type CiReEdl,
  type CiReEdlSegment,
  type CiReMediaMetadata,
  type CiReProject,
  type CiReSceneCandidate,
  type CiReSceneSegment,
  type CiReTimelineVersion,
} from '../../src/types/ciRe';
import {
  MAX_SOURCE_SEGMENT_DURATION,
  recalculateTimelinePositions,
  roundSec,
  splitSceneIntoMaxEightSecIntervals,
  validateEdl,
} from './edlValidator';
import {
  appendCiReLog,
  ensureCiReProjectDirs,
  generateCiReId,
  getCiReProject,
  getCiReProjectDir,
  saveCiReProjectJsonArtifact,
  updateCiReProject,
} from './store';
import {
  analyzeFramesAndNarrativeWithAi,
  generateCreativePlanWithAi,
} from './aiAdapter';

function runProcessCapture(
  cmd: string,
  args: string[],
  timeoutMs = 120_000
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const proc = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, timeoutMs);

    proc.stdout?.on('data', (d) => {
      stdout += d.toString();
    });
    proc.stderr?.on('data', (d) => {
      stderr += d.toString();
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        code: timedOut ? -1 : Number(code ?? -1),
        stdout,
        stderr: timedOut ? `${stderr}\n[TIMEOUT]` : stderr,
      });
    });
    proc.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: String(err?.message || err) });
    });
  });
}

function parseFrameRate(raw: unknown): number {
  const s = String(raw || '').trim();
  if (!s) return 0;
  if (s.includes('/')) {
    const [num, den] = s.split('/').map(Number);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
      return Math.round((num / den) * 100) / 100;
    }
  }
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : 0;
}

function formatAspectLabel(w: number, h: number): string {
  if (w <= 0 || h <= 0) return 'N/A';
  const ratio = w / h;
  if (Math.abs(ratio - 9 / 16) < 0.08) return '9:16';
  if (Math.abs(ratio - 16 / 9) < 0.1) return '16:9';
  if (Math.abs(ratio - 1) < 0.08) return '1:1';
  if (Math.abs(ratio - 4 / 3) < 0.08) return '4:3';
  if (Math.abs(ratio - 3 / 4) < 0.08) return '3:4';
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
  const g = gcd(Math.round(w), Math.round(h)) || 1;
  return `${Math.round(w / g)}:${Math.round(h / g)}`;
}

export async function probeSourceVideo(filePath: string): Promise<CiReMediaMetadata> {
  const fileName = path.basename(filePath);
  const now = new Date().toISOString();
  if (!filePath || !fs.existsSync(filePath)) {
    return {
      fileName,
      filePath,
      fileSizeBytes: 0,
      containerFormat: '',
      durationSec: 0,
      width: 0,
      height: 0,
      aspectRatioLabel: 'N/A',
      fps: 0,
      videoCodec: '',
      videoBitrate: null,
      audioCodec: null,
      audioTrackCount: 0,
      audioSampleRate: null,
      audioChannels: null,
      audioMissing: true,
      rotation: 0,
      readable: false,
      probeError: 'Tệp video nguồn không tồn tại trên đĩa.',
      probedAt: now,
    };
  }

  const stat = fs.statSync(filePath);
  const res = await runProcessCapture(
    'ffprobe',
    [
      '-v',
      'error',
      '-print_format',
      'json',
      '-show_format',
      '-show_streams',
      filePath,
    ],
    30_000
  );

  if (res.code !== 0 || !res.stdout.trim()) {
    return {
      fileName,
      filePath,
      fileSizeBytes: stat.size,
      containerFormat: path.extname(filePath).replace(/^\./, '').toLowerCase(),
      durationSec: 0,
      width: 0,
      height: 0,
      aspectRatioLabel: 'N/A',
      fps: 0,
      videoCodec: '',
      videoBitrate: null,
      audioCodec: null,
      audioTrackCount: 0,
      audioSampleRate: null,
      audioChannels: null,
      audioMissing: true,
      rotation: 0,
      readable: false,
      probeError: `FFprobe không đọc được video: ${(res.stderr || '').slice(0, 260)}`,
      probedAt: now,
    };
  }

  let parsed: any;
  try {
    parsed = JSON.parse(res.stdout);
  } catch {
    return {
      fileName,
      filePath,
      fileSizeBytes: stat.size,
      containerFormat: '',
      durationSec: 0,
      width: 0,
      height: 0,
      aspectRatioLabel: 'N/A',
      fps: 0,
      videoCodec: '',
      videoBitrate: null,
      audioCodec: null,
      audioTrackCount: 0,
      audioSampleRate: null,
      audioChannels: null,
      audioMissing: true,
      rotation: 0,
      readable: false,
      probeError: 'Dữ liệu FFprobe JSON không hợp lệ.',
      probedAt: now,
    };
  }

  const streams: any[] = Array.isArray(parsed?.streams) ? parsed.streams : [];
  const videoStream = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const audioStreams = streams.filter((s) => s.codec_type === 'audio');
  const firstAudio = audioStreams[0];

  if (!videoStream) {
    return {
      fileName,
      filePath,
      fileSizeBytes: stat.size,
      containerFormat: String(parsed?.format?.format_name || ''),
      durationSec: Number(parsed?.format?.duration || 0),
      width: 0,
      height: 0,
      aspectRatioLabel: 'N/A',
      fps: 0,
      videoCodec: '',
      videoBitrate: null,
      audioCodec: firstAudio?.codec_name || null,
      audioTrackCount: audioStreams.length,
      audioSampleRate: firstAudio?.sample_rate ? Number(firstAudio.sample_rate) : null,
      audioChannels: firstAudio?.channels ? Number(firstAudio.channels) : null,
      audioMissing: audioStreams.length === 0,
      rotation: 0,
      readable: false,
      probeError: 'Tệp không chứa luồng hình ảnh (video stream).',
      probedAt: now,
    };
  }

  const rawDuration = Number(parsed?.format?.duration || videoStream?.duration || 0);
  const rotation = (() => {
    const tagRot = Number(videoStream?.tags?.rotate || 0);
    if (Number.isFinite(tagRot) && tagRot !== 0) return tagRot;
    const sd = Array.isArray(videoStream?.side_data_list) ? videoStream.side_data_list : [];
    for (const item of sd) {
      if (typeof item?.rotation === 'number') return item.rotation;
    }
    return 0;
  })();

  let width = Number(videoStream.width || 0);
  let height = Number(videoStream.height || 0);
  if (Math.abs(rotation) === 90 || Math.abs(rotation) === 270) {
    const tmp = width;
    width = height;
    height = tmp;
  }

  const fps = parseFrameRate(videoStream.r_frame_rate) || parseFrameRate(videoStream.avg_frame_rate) || 30;
  const videoBitrate = videoStream.bit_rate
    ? Number(videoStream.bit_rate)
    : parsed?.format?.bit_rate
      ? Number(parsed.format.bit_rate)
      : null;

  return {
    fileName,
    filePath,
    fileSizeBytes: stat.size,
    containerFormat: String(parsed?.format?.format_name || path.extname(filePath).replace(/^\./, '')),
    durationSec: roundSec(Math.max(0, rawDuration)),
    width,
    height,
    aspectRatioLabel: formatAspectLabel(width, height),
    fps,
    videoCodec: String(videoStream.codec_name || ''),
    videoBitrate: Number.isFinite(videoBitrate) ? videoBitrate : null,
    audioCodec: firstAudio?.codec_name ? String(firstAudio.codec_name) : null,
    audioTrackCount: audioStreams.length,
    audioSampleRate: firstAudio?.sample_rate ? Number(firstAudio.sample_rate) : null,
    audioChannels: firstAudio?.channels ? Number(firstAudio.channels) : null,
    audioMissing: audioStreams.length === 0,
    rotation,
    readable: rawDuration > 0 && width > 0 && height > 0,
    probedAt: now,
  };
}

export async function checkFfmpegCapabilities(): Promise<{
  ffmpegAvailable: boolean;
  ffprobeAvailable: boolean;
}> {
  const [ff, fp] = await Promise.all([
    runProcessCapture('ffmpeg', ['-version'], 8_000),
    runProcessCapture('ffprobe', ['-version'], 8_000),
  ]);
  return {
    ffmpegAvailable: ff.code === 0,
    ffprobeAvailable: fp.code === 0,
  };
}

interface VisualScoreSample {
  t: number;
  score: number;
}

function medianOf(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function percentileOf(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((p / 100) * (sorted.length - 1))));
  return sorted[idx];
}

async function analyzeVisualSceneCurve(
  filePath: string,
  durationSec: number
): Promise<VisualScoreSample[]> {
  if (durationSec <= 0.5) return [];
  // Single fast pass at 2 fps (1 fps for >10min videos) at 160px wide -> gives real frame-diff curve
  const sampleFps = durationSec > 600 ? 1 : 2;
  const res = await runProcessCapture(
    'ffmpeg',
    [
      '-hide_banner',
      '-i',
      filePath,
      '-vf',
      `fps=${sampleFps},scale=160:-2,select='gte(scene,0)',metadata=print`,
      '-an',
      '-f',
      'null',
      '-',
    ],
    Math.min(180_000, Math.max(45_000, Math.round(durationSec * 800)))
  );

  const samples: VisualScoreSample[] = [];
  let pendingTime: number | null = null;
  for (const line of res.stderr.split(/\r?\n/)) {
    const tMatch = line.match(/pts_time:([0-9]+(?:\.[0-9]+)?)/);
    if (tMatch) {
      pendingTime = roundSec(Number(tMatch[1]));
      continue;
    }
    const sMatch = line.match(/lavfi\.scene_score=([0-9]+(?:\.[0-9]+)?)/);
    if (sMatch && pendingTime !== null) {
      const score = Number(sMatch[1]);
      if (Number.isFinite(pendingTime) && Number.isFinite(score) && pendingTime > 0.05) {
        samples.push({ t: pendingTime, score });
      }
      pendingTime = null;
    }
  }
  return samples;
}

function getBoundaryScoreAt(samples: VisualScoreSample[], t: number): number {
  let best = 0;
  for (const s of samples) {
    if (Math.abs(s.t - t) <= 0.85 && s.score > best) best = s.score;
  }
  return best;
}

function pickAdaptiveSceneCuts(params: {
  samples: VisualScoreSample[];
  durationSec: number;
  silenceRanges: Array<{ startSec: number; endSec: number }>;
  transcriptSegments: Array<{ startSec: number; endSec: number; text: string }>;
}): number[] {
  const { samples, durationSec, silenceRanges, transcriptSegments } = params;
  const minGap = durationSec > 180 ? 2.4 : durationSec > 60 ? 1.8 : 1.4;
  const desiredMinScenes = Math.min(28, Math.max(4, Math.floor(durationSec / 18)));

  const scores = samples.map((s) => s.score).filter((v) => v > 0);
  const med = medianOf(scores);
  const mad = medianOf(scores.map((v) => Math.abs(v - med))) || 0.01;
  const p75 = percentileOf(scores, 75);
  const p90 = percentileOf(scores, 90);
  const primaryThreshold = Math.max(0.09, Math.min(0.30, Math.max(p90, med + 2.8 * mad)));

  const addCutIfSpaced = (list: number[], t: number, gap: number) => {
    const rt = roundSec(t);
    if (!Number.isFinite(rt) || rt <= 0.9 || rt >= durationSec - 0.8) return;
    if (list.every((existing) => Math.abs(existing - rt) >= gap)) {
      list.push(rt);
    }
  };

  // Pass 1: sharp real visual cuts (local maxima above adaptive threshold)
  const cuts: number[] = [];
  const candidates: VisualScoreSample[] = [];
  for (let i = 0; i < samples.length; i++) {
    const cur = samples[i];
    const prev = samples[i - 1]?.score ?? 0;
    const next = samples[i + 1]?.score ?? 0;
    if (cur.score >= primaryThreshold && cur.score >= prev && cur.score >= next) {
      candidates.push(cur);
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  for (const c of candidates) {
    addCutIfSpaced(cuts, c.t, minGap);
  }

  // Pass 2: if same-location / talking-head video had few hard cuts, add softer real visual-change peaks
  if (cuts.length + 1 < desiredMinScenes && samples.length > 4) {
    const softThreshold = Math.max(0.032, Math.min(primaryThreshold * 0.75, Math.max(p75, med + 1.4 * mad)));
    const softPeaks: VisualScoreSample[] = [];
    for (let i = 0; i < samples.length; i++) {
      const cur = samples[i];
      const prev = samples[i - 1]?.score ?? 0;
      const next = samples[i + 1]?.score ?? 0;
      if (cur.score >= softThreshold && cur.score >= prev && cur.score >= next) {
        softPeaks.push(cur);
      }
    }
    softPeaks.sort((a, b) => b.score - a.score);
    for (const c of softPeaks) {
      if (cuts.length + 1 >= desiredMinScenes * 2) break;
      addCutIfSpaced(cuts, c.t, Math.max(minGap, 3.2));
    }
  }

  // Pass 3: blend natural audio pauses (>= 0.5s) and Whisper sentence starts if gaps are still very long
  const audioBoundaries: number[] = [
    ...silenceRanges
      .filter((r) => r.endSec - r.startSec >= 0.5)
      .map((r) => roundSec((r.startSec + r.endSec) / 2)),
    ...transcriptSegments.map((s) => roundSec(s.startSec)),
  ].sort((a, b) => a - b);

  if (cuts.length + 1 < desiredMinScenes && audioBoundaries.length > 0) {
    for (const t of audioBoundaries) {
      if (cuts.length + 1 >= desiredMinScenes * 2) break;
      addCutIfSpaced(cuts, t, Math.max(4.0, minGap * 1.6));
    }
  }

  cuts.sort((a, b) => a - b);

  // Pass 4: break any remaining overly long (> 18s) single continuous shot at its strongest internal peak
  const filled: number[] = [...cuts];
  const fullBounds = [0, ...cuts, roundSec(durationSec)];
  for (let i = 0; i < fullBounds.length - 1; i++) {
    const a = fullBounds[i];
    const b = fullBounds[i + 1];
    if (b - a <= 18) continue;
    const innerPeaks = samples
      .filter((s) => s.t > a + 3.0 && s.t < b - 3.0)
      .sort((x, y) => y.score - x.score);
    const maxSplits = Math.max(1, Math.floor((b - a) / 14));
    let added = 0;
    for (const p of innerPeaks) {
      if (added >= maxSplits) break;
      if (filled.every((existing) => Math.abs(existing - p.t) >= 4.5)) {
        filled.push(roundSec(p.t));
        added += 1;
      }
    }
  }

  return filled.sort((a, b) => a - b);
}

function extractRawGray8x8(imagePath: string): Promise<Buffer | null> {
  return new Promise((resolve) => {
    if (!fs.existsSync(imagePath)) return resolve(null);
    const proc = spawn(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        imagePath,
        '-vf',
        'scale=8:8,format=gray',
        '-frames:v',
        '1',
        '-f',
        'rawvideo',
        '-',
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] }
    );
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
      resolve(null);
    }, 8_000);
    proc.stdout?.on('data', (d) => chunks.push(Buffer.from(d)));
    proc.on('close', (code) => {
      clearTimeout(timer);
      const buf = Buffer.concat(chunks);
      resolve(code === 0 && buf.length >= 64 ? buf.subarray(0, 64) : null);
    });
    proc.on('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
  });
}

function computeThumbSimilarity(a: Buffer | null, b: Buffer | null): number {
  if (!a || !b || a.length < 64 || b.length < 64) return 0;
  let diffSum = 0;
  for (let i = 0; i < 64; i++) {
    diffSum += Math.abs(a[i] - b[i]);
  }
  return 1 - diffSum / (64 * 255);
}

async function detectSilenceRanges(
  filePath: string,
  hasAudio: boolean,
  durationSec: number
): Promise<Array<{ startSec: number; endSec: number }>> {
  if (!hasAudio || durationSec <= 0.5) return [];
  const res = await runProcessCapture(
    'ffmpeg',
    [
      '-hide_banner',
      '-i',
      filePath,
      '-af',
      'silencedetect=noise=-32dB:d=0.45',
      '-vn',
      '-f',
      'null',
      '-',
    ],
    Math.min(90_000, Math.max(30_000, Math.round(durationSec * 400)))
  );

  const ranges: Array<{ startSec: number; endSec: number }> = [];
  let currentStart: number | null = null;
  for (const line of res.stderr.split(/\r?\n/)) {
    const sMatch = line.match(/silence_start:\s*([0-9.]+)/);
    if (sMatch) {
      currentStart = roundSec(Number(sMatch[1]));
      continue;
    }
    const eMatch = line.match(/silence_end:\s*([0-9.]+)/);
    if (eMatch && currentStart !== null) {
      const endSec = roundSec(Number(eMatch[1]));
      if (endSec > currentStart) {
        ranges.push({ startSec: currentStart, endSec });
      }
      currentStart = null;
    }
  }
  if (currentStart !== null && durationSec > currentStart) {
    ranges.push({ startSec: currentStart, endSec: roundSec(durationSec) });
  }
  return ranges;
}

async function extractThumbnailJpeg(
  filePath: string,
  timestampSec: number,
  outputPath: string
): Promise<boolean> {
  const ts = Math.max(0, roundSec(timestampSec));
  const res = await runProcessCapture(
    'ffmpeg',
    [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-ss',
      String(ts),
      '-i',
      filePath,
      '-frames:v',
      '1',
      '-vf',
      'scale=480:-2',
      '-q:v',
      '4',
      outputPath,
    ],
    20_000
  );
  return res.code === 0 && fs.existsSync(outputPath) && fs.statSync(outputPath).size > 200;
}

function buildSceneIntervalsFromCuts(
  durationSec: number,
  cutPoints: number[],
  scoreSamples: VisualScoreSample[] = [],
  maxScenes = 56
): Array<{ startSec: number; endSec: number }> {
  const cleaned = Array.from(
    new Set(cutPoints.map((t) => roundSec(t)).filter((t) => t > 0.8 && t < durationSec - 0.5))
  ).sort((a, b) => a - b);
  const boundaries = [0, ...cleaned, roundSec(durationSec)];
  let intervals: Array<{ startSec: number; endSec: number }> = [];
  for (let i = 0; i < boundaries.length - 1; i++) {
    const start = boundaries[i];
    const end = boundaries[i + 1];
    if (end - start >= 0.9) {
      intervals.push({ startSec: roundSec(start), endSec: roundSec(end) });
    }
  }

  // Absolute fallback ONLY if video is completely static (zero visual peaks & zero silence & zero transcript)
  if (intervals.length <= 2 && durationSec > 12) {
    const pattern = [5.2, 6.8, 4.4, 7.2, 5.8, 6.1];
    intervals = [];
    let c = 0;
    let idx = 0;
    while (c < durationSec - 0.8) {
      const step = pattern[idx % pattern.length];
      const next = Math.min(durationSec, roundSec(c + step));
      if (next - c >= 1.2) intervals.push({ startSec: roundSec(c), endSec: roundSec(next) });
      c = next;
      idx += 1;
    }
  }

  // Smart merge: drop the weakest boundary (lowest visual scene-change score) first to preserve real cuts
  while (intervals.length > maxScenes) {
    let weakestIdx = 0;
    let weakestScore = Infinity;
    for (let i = 0; i < intervals.length - 1; i++) {
      const boundaryT = intervals[i].endSec;
      const bScore = getBoundaryScoreAt(scoreSamples, boundaryT);
      const shortPenalty = Math.min(intervals[i].endSec - intervals[i].startSec, intervals[i + 1].endSec - intervals[i + 1].startSec) < 2.2 ? -0.05 : 0;
      const combined = bScore + shortPenalty;
      if (combined < weakestScore) {
        weakestScore = combined;
        weakestIdx = i;
      }
    }
    intervals.splice(weakestIdx, 2, {
      startSec: intervals[weakestIdx].startSec,
      endSec: intervals[weakestIdx + 1].endSec,
    });
  }

  return intervals;
}

export async function detectScenesAndExtractThumbnails(params: {
  projectId: string;
  sourceVideoId: string;
  sourcePath: string;
  metadata: CiReMediaMetadata;
  silenceRanges: Array<{ startSec: number; endSec: number }>;
  transcriptSegments: Array<{ startSec: number; endSec: number; text: string }>;
  onProgress?: (pct: number, msg: string) => void;
}): Promise<{ scenes: CiReSceneSegment[]; cutPoints: number[] }> {
  ensureCiReProjectDirs(params.projectId);
  const thumbDir = getCiReProjectDir(params.projectId, 'thumbnails');

  params.onProgress?.(22, 'Đang quét đường cong chuyển cảnh thực tế bằng FFmpeg...');
  const scoreSamples = await analyzeVisualSceneCurve(params.sourcePath, params.metadata.durationSec);
  const cutPoints = pickAdaptiveSceneCuts({
    samples: scoreSamples,
    durationSec: params.metadata.durationSec,
    silenceRanges: params.silenceRanges,
    transcriptSegments: params.transcriptSegments,
  });
  const intervals = buildSceneIntervalsFromCuts(params.metadata.durationSec, cutPoints, scoreSamples, 56);

  // Real audio pause points + transcript sentence starts + soft internal visual peaks
  const silenceMidpoints = params.silenceRanges
    .filter((r) => r.endSec - r.startSec >= 0.35)
    .map((r) => roundSec((r.startSec + r.endSec) / 2));
  const transcriptStarts = params.transcriptSegments.map((s) => roundSec(s.startSec));
  const softPeakCutFloor = Math.max(0.025, percentileOf(scoreSamples.map((s) => s.score).filter((v) => v > 0), 65));
  const visualInternalPeaks = scoreSamples
    .filter((s, idx) => {
      const prev = scoreSamples[idx - 1]?.score ?? 0;
      const next = scoreSamples[idx + 1]?.score ?? 0;
      return s.score >= softPeakCutFloor && s.score >= prev && s.score >= next;
    })
    .map((s) => s.t);

  // Compute real per-scene visual energy stats first so we can normalize 15..98 across this video
  const rawSceneEnergies = intervals.map(({ startSec, endSec }) => {
    const inside = scoreSamples.filter((s) => s.t >= startSec && s.t <= endSec);
    if (inside.length === 0) return { avg: 0, peak: 0 };
    const avg = inside.reduce((acc, s) => acc + s.score, 0) / inside.length;
    const peak = inside.reduce((m, s) => Math.max(m, s.score), 0);
    return { avg, peak };
  });
  const maxRawEnergy = Math.max(
    0.05,
    ...rawSceneEnergies.map((e) => e.avg * 0.65 + e.peak * 0.35)
  );
  const minRawEnergy = Math.min(
    ...rawSceneEnergies.map((e) => e.avg * 0.65 + e.peak * 0.35)
  );
  const energySpan = Math.max(0.02, maxRawEnergy - minRawEnergy);

  const thumbVectors: Array<{ sceneIdx: number; vec: Buffer | null; energy: number }> = [];
  const scenes: CiReSceneSegment[] = [];
  for (let i = 0; i < intervals.length; i++) {
    const { startSec, endSec } = intervals[i];
    const durationSec = roundSec(endSec - startSec);
    const sceneId = `sc_${String(i + 1).padStart(3, '0')}`;
    const thumbFileName = `${sceneId}.jpg`;
    const thumbPath = path.join(thumbDir, thumbFileName);
    const midTime = roundSec(startSec + durationSec * 0.42);

    const okThumb = await extractThumbnailJpeg(params.sourcePath, midTime, thumbPath);
    const vec = okThumb ? await extractRawGray8x8(thumbPath) : null;

    const dialogueText = params.transcriptSegments
      .filter((seg) => seg.endSec > startSec && seg.startSec < endSec)
      .map((seg) => seg.text.trim())
      .filter(Boolean)
      .join(' ')
      .trim();

    const rawE = rawSceneEnergies[i];
    const combinedE = rawE.avg * 0.65 + rawE.peak * 0.35;
    const motionEnergy =
      scoreSamples.length > 0
        ? Math.min(98, Math.max(15, Math.round(18 + ((combinedE - minRawEnergy) / energySpan) * 76)))
        : Math.min(85, Math.max(35, Math.round(50 + (durationSec < 5 ? 12 : -5))));

    // Detect visual near-duplicate angles against earlier scenes (non-adjacent)
    let isDuplicate = false;
    if (vec) {
      for (let j = 0; j < thumbVectors.length - 1; j++) {
        if (i - thumbVectors[j].sceneIdx < 2) continue;
        const sim = computeThumbSimilarity(vec, thumbVectors[j].vec);
        if (sim >= 0.90) {
          isDuplicate = true;
          break;
        }
      }
    }
    thumbVectors.push({ sceneIdx: i, vec, energy: motionEnergy });

    // Split every scene > 8.0s into candidates strictly <= 8.0s using real visual peaks + audio pauses + transcript
    const naturalCutsInside = Array.from(
      new Set([
        ...visualInternalPeaks.filter((t) => t > startSec + 1.4 && t < endSec - 1.4),
        ...silenceMidpoints.filter((t) => t > startSec + 1.2 && t < endSec - 1.2),
        ...transcriptStarts.filter((t) => t > startSec + 1.2 && t < endSec - 1.2),
      ])
    ).sort((a, b) => a - b);

    // Vary preferred pacing dynamically based on scene energy (never fixed 7.0s slices!)
    const preferredDurationSec = motionEnergy >= 72 ? 4.4 : motionEnergy >= 48 ? 5.6 : 6.4;
    const subChunks = splitSceneIntoMaxEightSecIntervals({
      startSec,
      endSec,
      maxSegmentSec: MAX_SOURCE_SEGMENT_DURATION,
      preferredDurationSec,
      naturalCutPoints: naturalCutsInside,
    });

    const isLowValue = durationSec < 1.2 || (!dialogueText && motionEnergy <= 24);
    const heuristicImp = Math.min(
      92,
      Math.max(
        22,
        Math.round(
          38 +
            motionEnergy * 0.38 +
            (dialogueText ? 14 : 0) +
            (i === 0 ? 6 : 0) +
            (i === intervals.length - 1 ? 8 : 0) -
            (isDuplicate ? 28 : 0) -
            (isLowValue ? 20 : 0)
        )
      )
    );
    const heuristicQual = Math.min(90, Math.max(40, Math.round(58 + (okThumb ? 12 : -10) + (motionEnergy >= 35 ? 8 : -8))));

    const candidates: CiReSceneCandidate[] = subChunks.map((ch, cIdx) => {
      const candidateId = `${sceneId}_c${String(cIdx + 1).padStart(2, '0')}`;
      const candDialogue = params.transcriptSegments
        .filter((seg) => seg.endSec > ch.startSec && seg.startSec < ch.endSec)
        .map((seg) => seg.text.trim())
        .filter(Boolean)
        .join(' ')
        .trim();
      return {
        candidateId,
        sceneId,
        sourceStartSeconds: ch.startSec,
        sourceEndSeconds: ch.endSec,
        durationSeconds: ch.durationSec,
        label: subChunks.length > 1 ? `Cảnh ${i + 1}.${cIdx + 1}` : `Cảnh ${i + 1}`,
        description: `Đoạn ${ch.startSec.toFixed(1)}s–${ch.endSec.toFixed(1)}s (${ch.durationSec.toFixed(1)}s)`,
        actionNote: '',
        dialogueText: candDialogue,
        scores: {
          narrativeRelevance: heuristicImp / 100,
          actionImportance: motionEnergy / 100,
          visualQuality: heuristicQual / 100,
          contextPreservation: 0.75,
          editModeRelevance: heuristicImp / 100,
          redundancyPenalty: isDuplicate ? 0.7 : 0,
          audioRelevance: candDialogue ? 0.85 : 0.4,
        },
        selected: false,
        reason: `Tách theo điểm chuyển cảnh/âm thanh thực tế (${ch.durationSec.toFixed(1)}s, năng lượng ${motionEnergy}).`,
        tags: isDuplicate ? ['nghi_lap'] : motionEnergy >= 75 ? ['nang_luong_cao'] : [],
      };
    });

    scenes.push({
      sceneId,
      sourceVideoId: params.sourceVideoId,
      sceneIndex: i + 1,
      startSec,
      endSec,
      durationSec,
      thumbnailFileName: okThumb ? thumbFileName : '',
      thumbnailUrl: okThumb
        ? `/api/ci-re/projects/${params.projectId}/thumbnails/${encodeURIComponent(thumbFileName)}`
        : '',
      description: dialogueText
        ? `Phân cảnh ${i + 1}: ${dialogueText.slice(0, 120)}`
        : `Phân cảnh ${i + 1} (${startSec.toFixed(1)}s–${endSec.toFixed(1)}s · motion ${motionEnergy})`,
      characters: [],
      characterCount: 0,
      costumeOrVisualCue: '',
      setting: '',
      action: '',
      emotion: '',
      shotType: 'unknown',
      cameraMovement: '',
      audioSummary: params.metadata.audioMissing
        ? 'Video không có âm thanh'
        : dialogueText
          ? 'Có lời thoại'
          : 'Âm thanh môi trường / nhạc nền',
      dialogueText,
      motionEnergy,
      importanceScore: heuristicImp,
      qualityScore: heuristicQual,
      editFitScore: Math.round(heuristicImp * 0.55 + heuristicQual * 0.25 + motionEnergy * 0.2),
      isDuplicate,
      isLowValue,
      isClimax: false,
      isEnding: i === intervals.length - 1,
      status: 'available',
      tags: isDuplicate ? ['nghi_lap'] : motionEnergy >= 75 ? ['nang_luong_cao'] : [],
      candidates,
    });

    if (i % 4 === 0 || i === intervals.length - 1) {
      const pct = 25 + Math.round(((i + 1) / Math.max(1, intervals.length)) * 30);
      params.onProgress?.(pct, `Đã tách ${i + 1}/${intervals.length} phân cảnh theo chuyển cảnh thực tế...`);
    }
  }

  // Flag highest-energy non-duplicate mid/late scene as initial climax candidate before AI Vision runs
  if (scenes.length >= 3) {
    const climaxCand = [...scenes]
      .filter((s) => !s.isDuplicate && s.sceneIndex > 1 && s.sceneIndex < scenes.length)
      .sort((a, b) => b.importanceScore + b.motionEnergy * 0.5 - (a.importanceScore + a.motionEnergy * 0.5))[0];
    if (climaxCand) climaxCand.isClimax = true;
  }

  return { scenes, cutPoints };
}

export async function analyzeProjectWithAi(
  projectId: string,
  onProgress?: (pct: number, msg: string) => void
): Promise<CiReProject> {
  const project = getCiReProject(projectId);
  if (!project) throw new Error('Không tìm thấy dự án CI-RE.');
  if (!project.sourceVideo?.filePath || !fs.existsSync(project.sourceVideo.filePath)) {
    throw new Error('Dự án chưa có tệp video nguồn hợp lệ.');
  }

  const updateProg = (pct: number, msg: string) => {
    onProgress?.(pct, msg);
    updateCiReProject(projectId, (p) => {
      p.status = 'analyzing';
      p.progressPct = pct;
      p.progressMessage = msg;
      p.lastError = '';
    });
  };

  try {
    appendCiReLog(projectId, 'info', 'analysis', 'Bắt đầu phân tích video nguồn bằng FFprobe/FFmpeg & AI.');
    updateProg(8, 'Đang kiểm tra thông số kỹ thuật video nguồn (FFprobe)...');

    const metadata = await probeSourceVideo(project.sourceVideo.filePath);
    if (!metadata.readable) {
      throw new Error(metadata.probeError || 'Không đọc được tệp video nguồn.');
    }

    updateCiReProject(projectId, (p) => {
      if (p.sourceVideo) {
        p.sourceVideo.metadata = metadata;
        p.sourceVideo.validated = true;
        p.sourceVideo.validationError = undefined;
      }
    });

    const warnings: string[] = [];
    if (metadata.audioMissing) {
      warnings.push('Video nguồn không có luồng âm thanh (audio_missing). Hệ thống vẫn phân tích hình ảnh bình thường.');
      appendCiReLog(projectId, 'warn', 'analysis', 'Video nguồn không có âm thanh.');
    }

    updateProg(16, 'Đang phân tích khoảng lặng âm thanh...');
    const silenceRanges = await detectSilenceRanges(
      project.sourceVideo.filePath,
      !metadata.audioMissing,
      metadata.durationSec
    );

    // Try local Whisper transcription if available and video has audio
    let transcriptSegments: Array<{ startSec: number; endSec: number; text: string }> = [];
    let audioStatus: CiReAnalysisResult['audioStatus'] = metadata.audioMissing ? 'audio_missing' : 'present';
    if (!metadata.audioMissing) {
      try {
        const localStatus = await detectLocalAiStatus(undefined, false).catch(() => null);
        if ((localStatus as any)?.fasterWhisperInstalled) {
          updateProg(19, 'Đang nhận dạng lời thoại bằng Whisper offline...');
          const tmpAudio = path.join(getCiReProjectDir(projectId, 'analysis'), 'source_asr_16k.wav');
          const ex = await runProcessCapture(
            'ffmpeg',
            ['-y', '-hide_banner', '-loglevel', 'error', '-i', project.sourceVideo.filePath, '-ac', '1', '-ar', '16000', '-t', '900', tmpAudio],
            60_000
          );
          if (ex.code === 0 && fs.existsSync(tmpAudio)) {
            const asr = await transcribeAudioWithLocalWhisper({
              audioPath: tmpAudio,
              model: 'small',
              workDir: getCiReProjectDir(projectId, 'analysis'),
              durationSec: Math.min(900, metadata.durationSec),
              hintLanguage: 'auto',
            });
            transcriptSegments = (asr.segments || []).map((s) => ({
              startSec: roundSec(s.startSec),
              endSec: roundSec(s.endSec),
              text: String(s.text || '').trim(),
            })).filter((s) => s.text);
            if (transcriptSegments.length > 0) audioStatus = 'transcribed';
            try { fs.unlinkSync(tmpAudio); } catch { /* ignore */ }
          }
        }
      } catch (asrErr: any) {
        warnings.push(`Không thể chạy Whisper offline: ${String(asrErr?.message || asrErr).slice(0, 120)}`);
      }
    }

    const transcriptFull = transcriptSegments.map((s) => s.text).join(' ').trim();

    const { scenes } = await detectScenesAndExtractThumbnails({
      projectId,
      sourceVideoId: project.sourceVideo.id,
      sourcePath: project.sourceVideo.filePath,
      metadata,
      silenceRanges,
      transcriptSegments,
      onProgress: updateProg,
    });

    const thumbDir = getCiReProjectDir(projectId, 'thumbnails');
    updateProg(62, 'Đang gửi thông tin phân cảnh & khung hình cho AI phân tích...');

    let aiProviderUsed = 'ffmpeg-heuristic';
    let aiModelUsed = 'scdet+silencedetect';
    let summary = `Video "${metadata.fileName}" dài ${metadata.durationSec.toFixed(1)}s, độ phân giải ${metadata.width}x${metadata.height} (${metadata.aspectRatioLabel}), tách thành ${scenes.length} phân cảnh.`;
    let mainTopic = 'Chưa có phân tích AI chuyên sâu (chỉ phát hiện cảnh kỹ thuật FFmpeg)';
    let narrativeArc = 'Mở đầu → Diễn biến → Kết thúc theo trình tự nguồn';
    let keyEvents: Array<{ timestampSec: number; description: string }> = [];
    let usedVisionFrames = 0;

    try {
      const aiRes = await analyzeFramesAndNarrativeWithAi({
        fileName: metadata.fileName,
        durationSec: metadata.durationSec,
        transcriptFull,
        scenes: scenes.map((s) => ({
          sceneIndex: s.sceneIndex,
          startSec: s.startSec,
          endSec: s.endSec,
          durationSec: s.durationSec,
          motionEnergy: s.motionEnergy,
          dialogueText: s.dialogueText,
          isDuplicate: s.isDuplicate,
          thumbnailPath: s.thumbnailFileName ? path.join(thumbDir, s.thumbnailFileName) : undefined,
        })),
        outputConfig: project.outputConfig,
      });

      aiProviderUsed = aiRes.providerUsed;
      aiModelUsed = aiRes.modelUsed;
      usedVisionFrames = Math.min(12, scenes.filter((s) => s.thumbnailFileName).length);
      warnings.push(...aiRes.warnings);

      if (aiRes.data?.summary) summary = String(aiRes.data.summary);
      if (aiRes.data?.mainTopic) mainTopic = String(aiRes.data.mainTopic);
      if (aiRes.data?.narrativeArc) narrativeArc = String(aiRes.data.narrativeArc);
      if (Array.isArray(aiRes.data?.keyEvents)) {
        keyEvents = aiRes.data.keyEvents
          .filter((e) => Number.isFinite(Number(e?.timestampSec)) && e?.description)
          .map((e) => ({ timestampSec: roundSec(Number(e.timestampSec)), description: String(e.description) }));
      }

      const byIdx = new Map((aiRes.data?.scenes || []).map((s) => [Number(s.sceneIndex), s]));
      for (const sc of scenes) {
        const aiSc = byIdx.get(sc.sceneIndex);
        if (!aiSc) continue;
        sc.description = String(aiSc.description || sc.description);
        sc.characters = Array.isArray(aiSc.characters) ? aiSc.characters.map(String) : [];
        sc.characterCount = sc.characters.length;
        sc.costumeOrVisualCue = String(aiSc.costumeOrVisualCue || '');
        sc.setting = String(aiSc.setting || '');
        sc.action = String(aiSc.action || '');
        sc.emotion = String(aiSc.emotion || '');
        const shot = String(aiSc.shotType || '').toLowerCase();
        sc.shotType = ['wide', 'medium', 'closeup'].includes(shot) ? (shot as any) : 'unknown';
        sc.cameraMovement = String(aiSc.cameraMovement || '');
        sc.importanceScore = Math.max(0, Math.min(100, Math.round(Number(aiSc.importanceScore ?? sc.importanceScore))));
        sc.qualityScore = Math.max(0, Math.min(100, Math.round(Number(aiSc.qualityScore ?? sc.qualityScore))));
        sc.editFitScore = Math.round(sc.importanceScore * 0.55 + sc.qualityScore * 0.3 + sc.motionEnergy * 0.15);
        sc.isDuplicate = typeof aiSc.isDuplicate === 'boolean' ? aiSc.isDuplicate || sc.isDuplicate : sc.isDuplicate;
        sc.isLowValue = typeof aiSc.isLowValue === 'boolean' ? aiSc.isLowValue : sc.isLowValue;
        sc.isClimax = typeof aiSc.isClimax === 'boolean' ? aiSc.isClimax : sc.isClimax;
        sc.isEnding = typeof aiSc.isEnding === 'boolean' ? aiSc.isEnding : sc.isEnding;
        if (Array.isArray(aiSc.tags) && aiSc.tags.length > 0) {
          sc.tags = Array.from(new Set([...sc.tags, ...aiSc.tags.map(String)]));
        }

        // Propagate updated scores to every <= 8.0s candidate
        for (const c of sc.candidates) {
          c.description = sc.description;
          c.actionNote = sc.action;
          c.tags = [...sc.tags];
          c.scores = {
            ...c.scores,
            narrativeRelevance: sc.importanceScore / 100,
            visualQuality: sc.qualityScore / 100,
            editModeRelevance: sc.editFitScore / 100,
            redundancyPenalty: sc.isDuplicate ? 0.8 : 0,
          };
        }
      }
      appendCiReLog(projectId, 'info', 'analysis', `AI phân tích thành công qua ${aiProviderUsed} (${aiModelUsed}).`);
    } catch (aiErr: any) {
      const msg = String(aiErr?.message || aiErr);
      warnings.push(`Chưa gọi được AI phân tích sâu (${msg.slice(0, 180)}). Đã lưu đầy đủ phân cảnh thực tế từ FFmpeg để bạn tiếp tục biên tập thủ công hoặc thử lại.`);
      appendCiReLog(projectId, 'warn', 'analysis', `AI phân tích lỗi, giữ kết quả FFmpeg: ${msg.slice(0, 220)}`);
    }

    const analysisResult: CiReAnalysisResult = {
      summary,
      mainTopic,
      narrativeArc,
      openingRange: scenes[0] ? { startSec: scenes[0].startSec, endSec: scenes[0].endSec, note: scenes[0].description } : undefined,
      climaxRange: (() => {
        const cl = scenes.find((s) => s.isClimax) || [...scenes].sort((a, b) => b.importanceScore - a.importanceScore)[0];
        return cl ? { startSec: cl.startSec, endSec: cl.endSec, note: cl.description } : undefined;
      })(),
      endingRange: scenes[scenes.length - 1]
        ? { startSec: scenes[scenes.length - 1].startSec, endSec: scenes[scenes.length - 1].endSec, note: scenes[scenes.length - 1].description }
        : undefined,
      keyEvents,
      audioStatus,
      transcriptFull,
      transcriptSegments,
      silenceRanges,
      aiProviderUsed,
      aiModelUsed,
      usedVisionFrames,
      warnings,
      completedAt: new Date().toISOString(),
    };

    saveCiReProjectJsonArtifact(projectId, 'analysis', 'analysis_result.json', analysisResult);
    saveCiReProjectJsonArtifact(projectId, 'scenes', 'scenes.json', scenes);

    const updated = updateCiReProject(projectId, (p) => {
      p.analysisResult = analysisResult;
      p.scenes = scenes;
      p.status = 'analysis_completed';
      p.progressPct = 100;
      p.progressMessage = `Phân tích hoàn tất: ${scenes.length} phân cảnh (${aiProviderUsed}).`;
      p.lastError = '';
    });

    if (!updated) throw new Error('Không thể cập nhật dự án sau khi phân tích.');
    return updated;
  } catch (err: any) {
    const msg = String(err?.message || err);
    appendCiReLog(projectId, 'error', 'analysis', `Lỗi phân tích: ${msg}`);
    updateCiReProject(projectId, (p) => {
      p.status = 'failed';
      p.lastError = msg;
      p.progressMessage = `Phân tích thất bại: ${msg.slice(0, 120)}`;
    });
    throw err;
  }
}

function trimCandidateWindow(
  candidate: CiReSceneCandidate,
  editMode: CiReEditMode
): { sourceStartSeconds: number; sourceEndSeconds: number } {
  const fullStart = roundSec(candidate.sourceStartSeconds);
  const fullEnd = roundSec(candidate.sourceEndSeconds);
  const fullDur = roundSec(fullEnd - fullStart);
  const maxTarget =
    editMode === 'cinematic_trailer' || editMode === 'action_montage'
      ? 4.6
      : editMode === 'story_recap'
        ? 5.8
        : 6.4;
  if (fullDur <= maxTarget) {
    return { sourceStartSeconds: fullStart, sourceEndSeconds: fullEnd };
  }
  // Keep a crisp trimmed slice centered slightly forward so intros/dead edges are trimmed off
  const trimDur = Math.min(MAX_SOURCE_SEGMENT_DURATION, Math.max(2.6, maxTarget));
  const offset = roundSec(Math.min(fullDur - trimDur, (fullDur - trimDur) * 0.4));
  return {
    sourceStartSeconds: roundSec(fullStart + offset),
    sourceEndSeconds: roundSec(fullStart + offset + trimDur),
  };
}

function buildHeuristicCandidateSelection(params: {
  scenes: CiReSceneSegment[];
  sourceDurationSec: number;
  targetDurationSeconds: number;
  editMode: CiReEditMode;
  pinnedCandidateIds: Set<string>;
  excludedSceneIds: Set<string>;
  keepChronological?: boolean;
}): {
  selected: Array<{
    candidate: CiReSceneCandidate;
    scene: CiReSceneSegment;
    sourceStartSeconds: number;
    sourceEndSeconds: number;
    reason: string;
    transitionIn: 'cut' | 'fade' | 'dissolve';
    narrationHint: string;
  }>;
  rejectedSceneIds: string[];
  rejectionReasons: Record<string, string>;
} {
  const totalDur = Math.max(1, params.sourceDurationSec);
  const bucketCount = Math.min(8, Math.max(3, Math.ceil(params.targetDurationSeconds / 18)));
  const scored: Array<{ candidate: CiReSceneCandidate; scene: CiReSceneSegment; score: number; bucket: number }> = [];

  for (const sc of params.scenes) {
    if (params.excludedSceneIds.has(sc.sceneId) || sc.status === 'excluded') continue;
    for (const c of sc.candidates) {
      if (c.excludedByUser) continue;
      let score = sc.importanceScore * 0.52 + sc.qualityScore * 0.22 + sc.motionEnergy * 0.26;
      if (sc.isDuplicate) score -= 45;
      if (sc.isLowValue) score -= 35;
      if (c.dialogueText || sc.dialogueText) score += 8;
      if ((sc.tags || []).includes('hook')) score += 18;
      if (params.editMode === 'action_montage') score += sc.motionEnergy * 0.4;
      if (params.editMode === 'cinematic_trailer' && (sc.isClimax || sc.motionEnergy >= 70)) score += 26;
      if (params.editMode === 'story_recap' && (sc.isClimax || sc.isEnding || sc.dialogueText)) score += 18;
      if (params.pinnedCandidateIds.has(c.candidateId)) score += 300;
      const mid = (c.sourceStartSeconds + c.sourceEndSeconds) / 2;
      const bucket = Math.min(bucketCount - 1, Math.max(0, Math.floor((mid / totalDur) * bucketCount)));
      scored.push({ candidate: c, scene: sc, score, bucket });
    }
  }

  scored.sort((a, b) => b.score - a.score);

  const chosen: Array<{
    candidate: CiReSceneCandidate;
    scene: CiReSceneSegment;
    sourceStartSeconds: number;
    sourceEndSeconds: number;
    score: number;
    bucket: number;
  }> = [];
  let sum = 0;

  const tryAdd = (item: (typeof scored)[number], allowAdjacent: boolean): boolean => {
    if (chosen.some((x) => x.candidate.candidateId === item.candidate.candidateId)) return false;
    const isPinned = params.pinnedCandidateIds.has(item.candidate.candidateId);
    if (!isPinned && !allowAdjacent) {
      // Avoid clustering consecutive segments from the same moment unless needed
      const tooClose = chosen.some(
        (x) =>
          Math.abs(x.candidate.sourceEndSeconds - item.candidate.sourceStartSeconds) < 1.2 ||
          Math.abs(item.candidate.sourceEndSeconds - x.candidate.sourceStartSeconds) < 1.2
      );
      if (tooClose) return false;
    }
    const trimmed = isPinned
      ? { sourceStartSeconds: item.candidate.sourceStartSeconds, sourceEndSeconds: item.candidate.sourceEndSeconds }
      : trimCandidateWindow(item.candidate, params.editMode);
    const dur = roundSec(trimmed.sourceEndSeconds - trimmed.sourceStartSeconds);
    if (dur <= 0.5) return false;
    if (!isPinned && sum + dur > params.targetDurationSeconds * 1.12) return false;
    chosen.push({
      candidate: item.candidate,
      scene: item.scene,
      sourceStartSeconds: trimmed.sourceStartSeconds,
      sourceEndSeconds: trimmed.sourceEndSeconds,
      score: item.score,
      bucket: item.bucket,
    });
    sum = roundSec(sum + dur);
    return true;
  };

  // Phase 1: Always include pinned items
  for (const item of scored) {
    if (params.pinnedCandidateIds.has(item.candidate.candidateId)) {
      tryAdd(item, true);
    }
  }

  // Phase 2: Guarantee diversity across EVERY time bucket (early -> mid -> late -> end)
  for (let b = 0; b < bucketCount; b++) {
    if (sum >= params.targetDurationSeconds * 1.02) break;
    const bestInBucket = scored.find((item) => item.bucket === b && !item.scene.isDuplicate && !item.scene.isLowValue);
    if (bestInBucket) tryAdd(bestInBucket, false);
  }

  // Phase 3: Fill remaining budget with highest-scoring non-adjacent segments
  for (const item of scored) {
    if (sum >= params.targetDurationSeconds * 0.96) break;
    if (item.scene.isDuplicate && totalDur > params.targetDurationSeconds * 1.3) continue;
    tryAdd(item, false);
  }

  // Phase 4: Only if still far short of target (< 80%), relax adjacency rule
  if (sum < params.targetDurationSeconds * 0.8) {
    for (const item of scored) {
      if (sum >= params.targetDurationSeconds * 0.96) break;
      tryAdd(item, true);
    }
  }

  // Reorder intelligently by editMode — genuine restructuring, NOT chronological prefix!
  let ordered = [...chosen];
  if (!params.keepChronological && ordered.length >= 3) {
    // Choose a compelling Hook that is NOT simply the opening 0s shot
    const hookCandidate =
      [...ordered]
        .filter((x) => x.sourceStartSeconds > totalDur * 0.12)
        .sort((a, b) => {
          const aBonus = (a.scene.isClimax ? 30 : 0) + ((a.scene.tags || []).includes('hook') ? 25 : 0);
          const bBonus = (b.scene.isClimax ? 30 : 0) + ((b.scene.tags || []).includes('hook') ? 25 : 0);
          return b.score + bBonus - (a.score + aBonus);
        })[0] || ordered[0];

    const endingCandidate =
      [...ordered]
        .filter((x) => x !== hookCandidate)
        .sort((a, b) => {
          const aEnd = (a.scene.isEnding ? 40 : 0) + a.sourceStartSeconds / totalDur * 25;
          const bEnd = (b.scene.isEnding ? 40 : 0) + b.sourceStartSeconds / totalDur * 25;
          return bEnd - aEnd;
        })[0] || null;

    const middle = ordered.filter((x) => x !== hookCandidate && x !== endingCandidate);

    if (params.editMode === 'cinematic_trailer' || params.editMode === 'action_montage') {
      // Interleave high-energy peaks with contrasting beats for dynamic jump-cut pacing
      const byEnergy = [...middle].sort((a, b) => b.scene.motionEnergy - a.scene.motionEnergy);
      const interleaved: typeof middle = [];
      let lo = 0;
      let hi = byEnergy.length - 1;
      while (lo <= hi) {
        if (lo === hi) interleaved.push(byEnergy[lo++]);
        else {
          interleaved.push(byEnergy[hi--]);
          interleaved.push(byEnergy[lo++]);
        }
      }
      ordered = [hookCandidate, ...interleaved, ...(endingCandidate ? [endingCandidate] : [])];
    } else {
      // smart_auto / story_recap / commentary_edit:
      // Hook (from mid/climax) -> crisp Setup -> rising action (curated non-consecutive beats) -> Climax -> Ending
      middle.sort((a, b) => a.sourceStartSeconds - b.sourceStartSeconds);
      ordered = [hookCandidate, ...middle, ...(endingCandidate ? [endingCandidate] : [])];
    }
  } else {
    ordered.sort((a, b) => a.sourceStartSeconds - b.sourceStartSeconds);
  }

  const pickedSceneIds = new Set(ordered.map((x) => x.scene.sceneId));
  const rejectedSceneIds: string[] = [];
  const rejectionReasons: Record<string, string> = {};
  for (const sc of params.scenes) {
    if (!pickedSceneIds.has(sc.sceneId)) {
      rejectedSceneIds.push(sc.sceneId);
      if (sc.isDuplicate) rejectionReasons[sc.sceneId] = 'Cảnh lặp góc/bối cảnh tương tự';
      else if (sc.isLowValue) rejectionReasons[sc.sceneId] = 'Chuyển động thấp hoặc ít giá trị nội dung';
      else rejectionReasons[sc.sceneId] = 'Bị lược bỏ để tái cấu trúc nhịp gọn sát mục tiêu thời lượng';
    }
  }

  const selected = ordered.map((x, idx) => ({
    candidate: x.candidate,
    scene: x.scene,
    sourceStartSeconds: x.sourceStartSeconds,
    sourceEndSeconds: x.sourceEndSeconds,
    reason: params.pinnedCandidateIds.has(x.candidate.candidateId)
      ? 'Đoạn do người dùng ghim'
      : idx === 0 && !params.keepChronological && x.sourceStartSeconds > totalDur * 0.12
        ? `Hook mở đầu (kéo từ ${x.sourceStartSeconds.toFixed(1)}s — ${x.scene.importanceScore}/100)`
        : idx === ordered.length - 1 && x.scene.isEnding
          ? 'Cảnh kết thúc hoàn chỉnh mạch truyện'
          : `Chọn lọc tái cấu trúc (${x.scene.importanceScore}/100 · motion ${x.scene.motionEnergy})`,
    transitionIn: (idx === 0 ? 'cut' : idx % 3 === 0 ? 'dissolve' : idx % 5 === 0 ? 'fade' : 'cut') as
      | 'cut'
      | 'fade'
      | 'dissolve',
    narrationHint: x.scene.description,
  }));

  return { selected, rejectedSceneIds, rejectionReasons };
}

function isSequentialPrefixDump(
  picks: Array<{ sourceStartSeconds: number; sourceEndSeconds: number }>,
  sourceDurationSec: number,
  targetDurationSeconds: number
): boolean {
  if (picks.length < 4 || sourceDurationSec <= targetDurationSeconds * 1.35) return false;
  let consecutiveSteps = 0;
  let backwardJumps = 0;
  let maxEnd = 0;
  for (let i = 0; i < picks.length; i++) {
    maxEnd = Math.max(maxEnd, picks[i].sourceEndSeconds);
    if (i === 0) continue;
    const prev = picks[i - 1];
    const curr = picks[i];
    if (curr.sourceStartSeconds < prev.sourceStartSeconds - 1.0) {
      backwardJumps += 1;
    } else if (curr.sourceStartSeconds >= prev.sourceEndSeconds - 1.2 && curr.sourceStartSeconds - prev.sourceEndSeconds <= 2.2) {
      consecutiveSteps += 1;
    }
  }
  const consecutiveRatio = consecutiveSteps / Math.max(1, picks.length - 1);
  const coversOnlyStart = maxEnd < sourceDurationSec * 0.65;
  return backwardJumps === 0 && consecutiveRatio >= 0.72 && coversOnlyStart;
}

export async function generateCreativePlanAndEdl(
  projectId: string,
  options?: {
    editMode?: CiReEditMode;
    customPrompt?: string;
    targetDurationSeconds?: number;
  }
): Promise<CiReProject> {
  const project = getCiReProject(projectId);
  if (!project) throw new Error('Không tìm thấy dự án CI-RE.');
  if (!project.sourceVideo?.metadata?.readable) {
    throw new Error('Video nguồn chưa được kiểm tra hợp lệ.');
  }
  if (!project.scenes || project.scenes.length === 0) {
    throw new Error('Chưa có phân cảnh nào. Hãy chạy "Phân tích video" trước.');
  }

  const editMode = options?.editMode || project.editingPolicy.editMode || 'smart_auto';
  const customPrompt =
    typeof options?.customPrompt === 'string' ? options.customPrompt : project.editingPolicy.customPrompt;
  const targetDurationSeconds =
    options?.targetDurationSeconds && options.targetDurationSeconds > 0
      ? Math.round(options.targetDurationSeconds)
      : resolveCiReTargetDurationSeconds(project.outputConfig);

  updateCiReProject(projectId, (p) => {
    p.status = 'planning_edit';
    p.editingPolicy.editMode = editMode;
    p.editingPolicy.customPrompt = customPrompt;
    p.progressPct = 20;
    p.progressMessage = `Đang lập kế hoạch dựng (${getCiReEditModeLabel(editMode)}, mục tiêu ${targetDurationSeconds}s)...`;
    p.lastError = '';
  });

  const pinnedCandidateIds = project.scenes.flatMap((s) =>
    s.candidates.filter((c) => c.pinned).map((c) => c.candidateId)
  );
  const excludedSceneIds = project.scenes.filter((s) => s.status === 'excluded').map((s) => s.sceneId);
  const candidateMap = new Map<string, { candidate: CiReSceneCandidate; scene: CiReSceneSegment }>();
  for (const sc of project.scenes) {
    for (const c of sc.candidates) {
      candidateMap.set(c.candidateId, { candidate: c, scene: sc });
    }
  }

  let aiProviderUsed = 'heuristic-planner';
  let aiModelUsed = 'ci-re-rules-v1';
  const warnings: string[] = [];
  let rawPicked: Array<{
    candidate: CiReSceneCandidate;
    scene: CiReSceneSegment;
    sourceStartSeconds: number;
    sourceEndSeconds: number;
    reason: string;
    transitionIn: 'cut' | 'fade' | 'dissolve';
    narrationHint: string;
  }> = [];
  let objective = `Tái cấu trúc video theo chế độ ${getCiReEditModeLabel(editMode)}, mục tiêu ${targetDurationSeconds}s (giới hạn cứng ≤ 8.0s/đoạn nguồn).`;
  let contentSummary = project.analysisResult?.summary || '';
  let structure: CiReCreativePlan['structure'] = [];
  let rejectedSceneIds: string[] = [];
  let rejectionReasons: Record<string, string> = {};
  let audioPlan = `Chế độ âm thanh gốc: ${project.audioMixConfig.sourceAudioMode}.`;
  let narrationPlan = project.outputConfig.enableNarration
    ? `Lồng tiếng ${project.outputConfig.narrationLanguage}, phong cách ${project.outputConfig.voiceStyle} (${project.outputConfig.voiceGender}).`
    : 'Không sử dụng lời bình.';
  let subtitlePlan = project.outputConfig.enableSubtitles
    ? `Tạo phụ đề ${project.subtitleStyle.format.toUpperCase()} (${project.outputConfig.subtitleLanguage}).`
    : 'Tắt phụ đề.';
  let manualReviewNotes: string[] = [];

  try {
    const aiPlan = await generateCreativePlanWithAi({
      editMode,
      customPrompt,
      targetDurationSeconds,
      outputConfig: project.outputConfig,
      analysis: project.analysisResult,
      scenes: project.scenes,
      pinnedCandidateIds,
      excludedSceneIds,
    });
    aiProviderUsed = aiPlan.providerUsed;
    aiModelUsed = aiPlan.modelUsed;
    warnings.push(...aiPlan.warnings);

    objective = aiPlan.data.objective || objective;
    contentSummary = aiPlan.data.contentSummary || contentSummary;
    audioPlan = aiPlan.data.audioPlan || audioPlan;
    narrationPlan = aiPlan.data.narrationPlan || narrationPlan;
    subtitlePlan = aiPlan.data.subtitlePlan || subtitlePlan;
    rejectedSceneIds = Array.isArray(aiPlan.data.rejectedSceneIds) ? aiPlan.data.rejectedSceneIds : [];
    rejectionReasons = aiPlan.data.rejectionReasons || {};
    manualReviewNotes = Array.isArray(aiPlan.data.manualReviewNotes) ? aiPlan.data.manualReviewNotes : [];

    for (const item of aiPlan.data.orderedSelection || []) {
      const ref = candidateMap.get(item.candidateId);
      if (!ref || excludedSceneIds.includes(ref.scene.sceneId) || ref.candidate.excludedByUser) continue;

      const s = Math.max(0, roundSec(Number(item.sourceStartSeconds ?? ref.candidate.sourceStartSeconds)));
      const e = Math.min(
        project.sourceVideo.metadata.durationSec,
        roundSec(Number(item.sourceEndSeconds ?? ref.candidate.sourceEndSeconds))
      );
      if (e - s <= 0.3) continue;

      // HARD BACKEND 8.0s GUARD: split if AI ever proposes > 8.0s
      const subParts =
        e - s > MAX_SOURCE_SEGMENT_DURATION
          ? splitSceneIntoMaxEightSecIntervals({
              startSec: s,
              endSec: e,
              maxSegmentSec: MAX_SOURCE_SEGMENT_DURATION,
            })
          : [{ startSec: s, endSec: e, durationSec: roundSec(e - s) }];

      if (e - s > MAX_SOURCE_SEGMENT_DURATION) {
        warnings.push(
          `AI đề xuất đoạn ${item.candidateId} dài ${(e - s).toFixed(1)}s (> 8s), hệ thống đã tự tách thành ${subParts.length} đoạn ≤ 8.0s.`
        );
      }

      const trans = ['cut', 'fade', 'dissolve'].includes(String(item.transitionIn))
        ? (item.transitionIn as 'cut' | 'fade' | 'dissolve')
        : 'cut';

      for (const sp of subParts) {
        rawPicked.push({
          candidate: ref.candidate,
          scene: ref.scene,
          sourceStartSeconds: sp.startSec,
          sourceEndSeconds: sp.endSec,
          reason: String(item.reason || 'AI lựa chọn'),
          transitionIn: trans,
          narrationHint: String(item.narrationHint || ref.scene.description),
        });
      }
    }

    if (Array.isArray(aiPlan.data.structure)) {
      structure = aiPlan.data.structure.map((sec) => ({
        sectionName: String(sec.sectionName || 'PHÂN ĐOẠN'),
        goal: String(sec.goal || ''),
        segmentIds: Array.isArray(sec.candidateIds) ? sec.candidateIds.map(String) : [],
        estimatedDurationSec: 0,
      }));
    }
    appendCiReLog(projectId, 'info', 'planning', `AI tạo kế hoạch biên tập thành công (${aiProviderUsed}).`);
  } catch (aiErr: any) {
    warnings.push(
      `Không gọi được AI lập kế hoạch (${String(aiErr?.message || aiErr).slice(0, 150)}). Đã dùng thuật toán chọn cảnh tự động theo điểm quan trọng/chuyển động.`
    );
    appendCiReLog(projectId, 'warn', 'planning', `Fallback heuristic planner: ${String(aiErr?.message || aiErr).slice(0, 200)}`);
  }

  const userWantsChronological = /theo\s*thứ\s*tự|trình\s*tự|không\s*đảo|liên\s*tiếp|chronological/i.test(
    customPrompt || ''
  );

  // Guardrail: if AI returned a lazy sequential prefix dump (not actually re-edited), restructure cleanly
  if (
    rawPicked.length > 0 &&
    !userWantsChronological &&
    isSequentialPrefixDump(rawPicked, project.sourceVideo.metadata.durationSec, targetDurationSeconds)
  ) {
    warnings.push(
      'AI trả về các phân đoạn nối tiếp từ đầu video; hệ thống đã tự động tái cấu trúc để chọn lọc cảnh rải đều toàn video và tạo Hook mở đầu.'
    );
    appendCiReLog(projectId, 'warn', 'planning', 'Phát hiện AI trả về chuỗi liên tiếp từ đầu — kích hoạt tái cấu trúc thông minh.');
    rawPicked = [];
  }

  // Fallback or restructure if AI returned empty selection or lazy prefix dump
  if (rawPicked.length === 0) {
    const h = buildHeuristicCandidateSelection({
      scenes: project.scenes,
      sourceDurationSec: project.sourceVideo.metadata.durationSec,
      targetDurationSeconds,
      editMode,
      pinnedCandidateIds: new Set(pinnedCandidateIds),
      excludedSceneIds: new Set(excludedSceneIds),
      keepChronological: userWantsChronological,
    });
    rawPicked = h.selected;
    if (rejectedSceneIds.length === 0) rejectedSceneIds = h.rejectedSceneIds;
    if (Object.keys(rejectionReasons).length === 0) rejectionReasons = h.rejectionReasons;
  } else {
    // Enforce target duration bounds tightly on AI selections (never blindly overshoot or stop too short)
    const pinnedSet = new Set(pinnedCandidateIds);
    let totalPicked = rawPicked.reduce((acc, p) => acc + (p.sourceEndSeconds - p.sourceStartSeconds), 0);
    if (totalPicked > targetDurationSeconds * 1.15 + 3) {
      while (totalPicked > targetDurationSeconds * 1.08 && rawPicked.length > 2) {
        let dropIdx = -1;
        let lowestScore = Infinity;
        for (let i = 1; i < rawPicked.length - 1; i++) {
          const item = rawPicked[i];
          if (pinnedSet.has(item.candidate.candidateId)) continue;
          const sc = item.scene.importanceScore - (item.scene.isDuplicate ? 35 : 0) - (item.scene.isLowValue ? 25 : 0);
          if (sc < lowestScore) {
            lowestScore = sc;
            dropIdx = i;
          }
        }
        if (dropIdx === -1) break;
        totalPicked -= rawPicked[dropIdx].sourceEndSeconds - rawPicked[dropIdx].sourceStartSeconds;
        rawPicked.splice(dropIdx, 1);
      }
    }
    const pickedSceneIds = new Set(rawPicked.map((p) => p.scene.sceneId));
    for (const sc of project.scenes) {
      if (!pickedSceneIds.has(sc.sceneId) && !rejectedSceneIds.includes(sc.sceneId)) {
        rejectedSceneIds.push(sc.sceneId);
        if (!rejectionReasons[sc.sceneId]) {
          rejectionReasons[sc.sceneId] = sc.isDuplicate
            ? 'Cảnh lặp góc/bối cảnh'
            : sc.isLowValue
              ? 'Ít giá trị nội dung / cảnh tĩnh'
              : 'Lược bỏ để giữ nhịp gọn theo mục tiêu';
        }
      }
    }
  }

  // Build EDL segments strictly <= 8.0s
  const edlSegmentsRaw: CiReEdlSegment[] = rawPicked.map((p, idx) => ({
    segmentId: `seg_${String(idx + 1).padStart(3, '0')}`,
    sceneId: p.scene.sceneId,
    candidateId: p.candidate.candidateId,
    label: p.candidate.label || `Đoạn ${idx + 1}`,
    thumbnailUrl: p.scene.thumbnailUrl,
    sourceStartSeconds: roundSec(p.sourceStartSeconds),
    sourceEndSeconds: roundSec(p.sourceEndSeconds),
    timelineStartSeconds: 0,
    timelineEndSeconds: 0,
    durationSeconds: roundSec(p.sourceEndSeconds - p.sourceStartSeconds),
    order: idx + 1,
    selected: true,
    reason: p.reason,
    cropMode: project.outputConfig.cropMode || 'smart_crop',
    audioMode: project.audioMixConfig.sourceAudioMode || 'ducking',
    volume: project.audioMixConfig.sourceVolume,
    transitionIn: idx === 0 ? 'cut' : p.transitionIn,
    transitionOut: 'cut',
    transitionDurationSeconds: idx === 0 || p.transitionIn === 'cut' ? 0 : 0.35,
    narrationHint: p.narrationHint,
  }));

  const recalc = recalculateTimelinePositions(edlSegmentsRaw);
  const nextEdlVersion = (project.edl?.version || 0) + 1;
  const draftEdl: CiReEdl = {
    version: nextEdlVersion,
    projectId,
    sourceVideoId: project.sourceVideo.id,
    targetDurationSeconds,
    actualDurationSeconds: recalc.totalDurationSeconds,
    aspectRatio: project.outputConfig.aspectRatio,
    maxSourceSegmentDurationSeconds: MAX_SOURCE_SEGMENT_DURATION,
    segments: recalc.segments,
    validationStatus: 'valid',
    validationErrors: [],
    updatedAt: new Date().toISOString(),
    updatedBy: 'ai',
  };

  const validation = validateEdl(draftEdl, project.sourceVideo.metadata.durationSec);
  const finalEdl = validation.normalizedEdl;

  if (structure.length === 0 && finalEdl.segments.length > 0) {
    const n = finalEdl.segments.length;
    const open = finalEdl.segments.slice(0, Math.max(1, Math.round(n * 0.2)));
    const mid = finalEdl.segments.slice(open.length, Math.max(open.length, Math.round(n * 0.75)));
    const end = finalEdl.segments.slice(open.length + mid.length);
    structure = [
      {
        sectionName: 'MỞ ĐẦU',
        goal: 'Thu hút sự chú ý và giới thiệu bối cảnh',
        segmentIds: open.map((s) => s.segmentId),
        estimatedDurationSec: roundSec(open.reduce((a, b) => a + b.durationSeconds, 0)),
      },
      {
        sectionName: 'DIỄN BIẾN',
        goal: 'Dẫn dắt nội dung chính mạch lạc',
        segmentIds: mid.map((s) => s.segmentId),
        estimatedDurationSec: roundSec(mid.reduce((a, b) => a + b.durationSeconds, 0)),
      },
      {
        sectionName: 'KẾT THÚC',
        goal: 'Cao trào và khép lại ấn tượng',
        segmentIds: end.map((s) => s.segmentId),
        estimatedDurationSec: roundSec(end.reduce((a, b) => a + b.durationSeconds, 0)),
      },
    ];
  }

  const creativePlan: CiReCreativePlan = {
    id: generateCiReId('plan'),
    editMode,
    objective,
    contentSummary,
    targetDurationSeconds,
    actualPlannedDurationSeconds: finalEdl.actualDurationSeconds,
    structure,
    selectedCandidateIds: finalEdl.segments.map((s) => s.candidateId || s.segmentId),
    rejectedSceneIds,
    rejectionReasons,
    audioPlan,
    narrationPlan,
    subtitlePlan,
    manualReviewNotes,
    aiProviderUsed,
    aiModelUsed,
    warnings,
    accepted: false,
    createdAt: new Date().toISOString(),
  };

  saveCiReProjectJsonArtifact(projectId, 'edl', `edl_v${nextEdlVersion}.json`, finalEdl);

  const selectedCandSet = new Set(finalEdl.segments.map((s) => s.candidateId).filter(Boolean));
  const selectedSceneSet = new Set(finalEdl.segments.map((s) => s.sceneId));

  const updated = updateCiReProject(projectId, (p) => {
    p.creativePlan = creativePlan;
    p.edl = finalEdl;
    p.scenes = p.scenes.map((sc) => ({
      ...sc,
      status: sc.status === 'excluded' ? 'excluded' : selectedSceneSet.has(sc.sceneId) ? 'selected' : 'available',
      candidates: sc.candidates.map((c) => ({
        ...c,
        selected: selectedCandSet.has(c.candidateId),
      })),
    }));

    const ver: CiReTimelineVersion = {
      versionId: generateCiReId('ver'),
      versionNumber: p.timelineVersions.length + 1,
      label: `Bản dựng AI v${nextEdlVersion} (${getCiReEditModeLabel(editMode)})`,
      actor: 'ai',
      edl: JSON.parse(JSON.stringify(finalEdl)),
      narrationSegments: JSON.parse(JSON.stringify(p.narrationSegments || [])),
      subtitleCues: JSON.parse(JSON.stringify(p.subtitleCues || [])),
      createdAt: new Date().toISOString(),
    };
    p.timelineVersions = [ver, ...(p.timelineVersions || [])].slice(0, 20);
    p.status = 'editing';
    p.progressPct = 100;
    p.progressMessage = `Đã tạo EDL v${nextEdlVersion}: ${finalEdl.segments.length} đoạn (${finalEdl.actualDurationSeconds.toFixed(1)}s).`;
    p.lastError = '';
  });

  if (!updated) throw new Error('Không thể lưu kế hoạch biên tập.');
  return updated;
}
