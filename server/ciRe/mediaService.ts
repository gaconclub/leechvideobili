import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { transcribeAudioWithLocalWhisper, detectLocalAiStatus } from '../localAi';
import {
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

async function detectSceneChangeTimestamps(
  filePath: string,
  durationSec: number
): Promise<number[]> {
  if (durationSec <= 0.5) return [];
  // Scale down to 320px wide for fast detection on FFmpeg 4.4+
  const threshold = durationSec > 600 ? 0.34 : durationSec > 180 ? 0.30 : 0.25;
  const res = await runProcessCapture(
    'ffmpeg',
    [
      '-hide_banner',
      '-i',
      filePath,
      '-vf',
      `scale=320:-2,select='gt(scene,${threshold})',showinfo`,
      '-an',
      '-f',
      'null',
      '-',
    ],
    Math.min(180_000, Math.max(45_000, Math.round(durationSec * 800)))
  );

  const times: number[] = [];
  const regex = /pts_time:([0-9]+(?:\.[0-9]+)?)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(res.stderr)) !== null) {
    const t = roundSec(Number(match[1]));
    if (Number.isFinite(t) && t > 0.8 && t < durationSec - 0.5) {
      if (times.length === 0 || t - times[times.length - 1] >= 1.2) {
        times.push(t);
      }
    }
  }
  return times;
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
  maxScenes = 48
): Array<{ startSec: number; endSec: number }> {
  const cleaned = Array.from(new Set(cutPoints.map((t) => roundSec(t)).filter((t) => t > 0.8 && t < durationSec - 0.5))).sort(
    (a, b) => a - b
  );
  const boundaries = [0, ...cleaned, roundSec(durationSec)];
  let intervals: Array<{ startSec: number; endSec: number }> = [];
  for (let i = 0; i < boundaries.length - 1; i++) {
    const start = boundaries[i];
    const end = boundaries[i + 1];
    if (end - start >= 0.8) {
      intervals.push({ startSec: roundSec(start), endSec: roundSec(end) });
    }
  }

  // If FFmpeg detected very few cuts (continuous single shot or smooth pans), create natural chapters
  if (intervals.length <= 2 && durationSec > 10) {
    const targetChunk = durationSec > 180 ? 14 : durationSec > 60 ? 10 : 7.0;
    intervals = [];
    let c = 0;
    while (c < durationSec - 0.5) {
      const next = Math.min(durationSec, roundSec(c + targetChunk));
      if (next - c >= 1.0) intervals.push({ startSec: roundSec(c), endSec: roundSec(next) });
      c = next;
    }
  }

  // Merge overly short intervals with neighbors
  if (intervals.length > maxScenes) {
    const step = Math.ceil(intervals.length / maxScenes);
    const merged: Array<{ startSec: number; endSec: number }> = [];
    for (let i = 0; i < intervals.length; i += step) {
      const group = intervals.slice(i, i + step);
      merged.push({
        startSec: group[0].startSec,
        endSec: group[group.length - 1].endSec,
      });
    }
    intervals = merged;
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

  params.onProgress?.(22, 'Đang quét điểm cắt cảnh thực tế bằng FFmpeg...');
  const cutPoints = await detectSceneChangeTimestamps(params.sourcePath, params.metadata.durationSec);
  const intervals = buildSceneIntervalsFromCuts(params.metadata.durationSec, cutPoints, 48);

  // Natural cut points inside scenes (silence midpoints + subtle internal cuts)
  const silenceMidpoints = params.silenceRanges
    .filter((r) => r.endSec - r.startSec >= 0.35)
    .map((r) => roundSec((r.startSec + r.endSec) / 2));

  const scenes: CiReSceneSegment[] = [];
  for (let i = 0; i < intervals.length; i++) {
    const { startSec, endSec } = intervals[i];
    const durationSec = roundSec(endSec - startSec);
    const sceneId = `sc_${String(i + 1).padStart(3, '0')}`;
    const thumbFileName = `${sceneId}.jpg`;
    const thumbPath = path.join(thumbDir, thumbFileName);
    const midTime = roundSec(startSec + durationSec * 0.38);

    const okThumb = await extractThumbnailJpeg(params.sourcePath, midTime, thumbPath);
    const dialogueText = params.transcriptSegments
      .filter((seg) => seg.endSec > startSec && seg.startSec < endSec)
      .map((seg) => seg.text.trim())
      .filter(Boolean)
      .join(' ')
      .trim();

    // Split every scene into candidates strictly <= 8.0 seconds using natural pause points first
    const naturalCutsInside = silenceMidpoints.filter((t) => t > startSec + 1.0 && t < endSec - 1.0);
    const subChunks = splitSceneIntoMaxEightSecIntervals({
      startSec,
      endSec,
      maxSegmentSec: MAX_SOURCE_SEGMENT_DURATION,
      preferredDurationSec: 5.5,
      naturalCutPoints: naturalCutsInside,
    });

    const motionEnergy = Math.min(
      100,
      Math.max(25, Math.round(55 + (cutPoints.length / Math.max(1, params.metadata.durationSec / 8)) * 12 + (durationSec < 5 ? 16 : -6)))
    );

    const candidates: CiReSceneCandidate[] = subChunks.map((ch, cIdx) => {
      const candidateId = `${sceneId}_c${String(cIdx + 1).padStart(2, '0')}`;
      const candDialogue = params.transcriptSegments
        .filter((seg) => seg.endSec > ch.startSec && seg.startSec < ch.endSec)
        .map((seg) => seg.text.trim())
        .filter(Boolean)
        .join(' ')
        .trim();
      const baseImp = i === 0 ? 0.78 : i === intervals.length - 1 ? 0.7 : 0.58;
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
          narrativeRelevance: baseImp,
          actionImportance: motionEnergy / 100,
          visualQuality: 0.72,
          contextPreservation: 0.75,
          editModeRelevance: 0.7,
          redundancyPenalty: 0,
          audioRelevance: candDialogue ? 0.8 : 0.45,
        },
        selected: false,
        reason: `Phân đoạn tự động ${ch.durationSec.toFixed(1)}s (đảm bảo ≤ 8.0s).`,
        tags: [],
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
        : `Phân cảnh ${i + 1} (${startSec.toFixed(1)}s–${endSec.toFixed(1)}s)`,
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
      importanceScore: i === 0 ? 78 : i === intervals.length - 1 ? 70 : 60,
      qualityScore: 72,
      editFitScore: 68,
      isDuplicate: false,
      isLowValue: durationSec < 1.2,
      isClimax: false,
      isEnding: i === intervals.length - 1,
      status: 'available',
      tags: [],
      candidates,
    });

    if (i % 4 === 0 || i === intervals.length - 1) {
      const pct = 25 + Math.round(((i + 1) / Math.max(1, intervals.length)) * 30);
      params.onProgress?.(pct, `Đã tách ${i + 1}/${intervals.length} phân cảnh & tạo thumbnail...`);
    }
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
          thumbnailPath: s.thumbnailFileName ? path.join(thumbDir, s.thumbnailFileName) : undefined,
        })),
        outputConfig: project.outputConfig,
      });

      aiProviderUsed = aiRes.providerUsed;
      aiModelUsed = aiRes.modelUsed;
      usedVisionFrames = Math.min(6, scenes.filter((s) => s.thumbnailFileName).length);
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
        sc.isDuplicate = Boolean(aiSc.isDuplicate);
        sc.isLowValue = Boolean(aiSc.isLowValue);
        sc.isClimax = Boolean(aiSc.isClimax);
        sc.isEnding = Boolean(aiSc.isEnding ?? sc.isEnding);
        sc.tags = Array.isArray(aiSc.tags) ? aiSc.tags.map(String) : [];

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

function buildHeuristicCandidateSelection(params: {
  scenes: CiReSceneSegment[];
  targetDurationSeconds: number;
  editMode: CiReEditMode;
  pinnedCandidateIds: Set<string>;
  excludedSceneIds: Set<string>;
}): Array<{
  candidate: CiReSceneCandidate;
  scene: CiReSceneSegment;
  reason: string;
  transitionIn: 'cut' | 'fade' | 'dissolve';
  narrationHint: string;
}> {
  const allCandidates: Array<{ candidate: CiReSceneCandidate; scene: CiReSceneSegment; score: number }> = [];
  for (const sc of params.scenes) {
    if (params.excludedSceneIds.has(sc.sceneId) || sc.status === 'excluded') continue;
    for (const c of sc.candidates) {
      if (c.excludedByUser) continue;
      let score = sc.importanceScore * 0.5 + sc.qualityScore * 0.3 + sc.motionEnergy * 0.2;
      if (sc.isDuplicate) score -= 45;
      if (sc.isLowValue) score -= 35;
      if (params.editMode === 'action_montage') score += sc.motionEnergy * 0.35;
      if (params.editMode === 'cinematic_trailer' && sc.isClimax) score += 25;
      if (params.editMode === 'story_recap' && (sc.sceneIndex === 1 || sc.isEnding || sc.isClimax)) score += 20;
      if (params.pinnedCandidateIds.has(c.candidateId)) score += 200;
      allCandidates.push({ candidate: c, scene: sc, score });
    }
  }

  allCandidates.sort((a, b) => b.score - a.score);

  const chosen: Array<{ candidate: CiReSceneCandidate; scene: CiReSceneSegment }> = [];
  let sum = 0;
  for (const item of allCandidates) {
    if (params.pinnedCandidateIds.has(item.candidate.candidateId)) {
      chosen.push({ candidate: item.candidate, scene: item.scene });
      sum += item.candidate.durationSeconds;
      continue;
    }
    if (sum >= params.targetDurationSeconds * 1.04) continue;
    if (chosen.some((x) => x.candidate.candidateId === item.candidate.candidateId)) continue;
    // Prefer diversity across scenes first
    const sameSceneCount = chosen.filter((x) => x.scene.sceneId === item.scene.sceneId).length;
    if (sameSceneCount >= 2 && params.scenes.length > 6) continue;
    chosen.push({ candidate: item.candidate, scene: item.scene });
    sum += item.candidate.durationSeconds;
  }

  // Reorder intelligently by edit mode
  if (params.editMode === 'cinematic_trailer' || params.editMode === 'action_montage') {
    const climax = chosen.find((x) => x.scene.isClimax);
    const rest = chosen.filter((x) => x !== climax).sort((a, b) => a.candidate.sourceStartSeconds - b.candidate.sourceStartSeconds);
    const ordered = climax ? [climax, ...rest] : rest;
    return ordered.map((x, idx) => ({
      ...x,
      reason: idx === 0 && climax ? 'Mở đầu ấn tượng (hook cao trào)' : `Ưu tiên nhịp ${params.editMode}`,
      transitionIn: idx === 0 ? 'cut' : idx % 3 === 0 ? 'dissolve' : 'cut',
      narrationHint: x.scene.description,
    }));
  }

  // Chronological story order for recap/smart_auto/commentary
  chosen.sort((a, b) => a.candidate.sourceStartSeconds - b.candidate.sourceStartSeconds);
  return chosen.map((x, idx) => ({
    ...x,
    reason: params.pinnedCandidateIds.has(x.candidate.candidateId)
      ? 'Đoạn do người dùng ghim'
      : `Chọn tự động (${x.scene.importanceScore}/100)`,
    transitionIn: idx === 0 ? 'cut' : idx % 4 === 0 ? 'fade' : 'cut',
    narrationHint: x.scene.description,
  }));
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
    p.progressMessage = `Đang lập kế hoạch dựng (${editMode}, mục tiêu ${targetDurationSeconds}s)...`;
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
  let objective = `Tái cấu trúc video theo chế độ ${editMode}, mục tiêu ${targetDurationSeconds}s (giới hạn cứng ≤ 8.0s/đoạn nguồn).`;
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

  // Fallback or supplement if AI returned empty selection
  if (rawPicked.length === 0) {
    const h = buildHeuristicCandidateSelection({
      scenes: project.scenes,
      targetDurationSeconds,
      editMode,
      pinnedCandidateIds: new Set(pinnedCandidateIds),
      excludedSceneIds: new Set(excludedSceneIds),
    });
    rawPicked = h.map((item) => ({
      candidate: item.candidate,
      scene: item.scene,
      sourceStartSeconds: item.candidate.sourceStartSeconds,
      sourceEndSeconds: item.candidate.sourceEndSeconds,
      reason: item.reason,
      transitionIn: item.transitionIn,
      narrationHint: item.narrationHint,
    }));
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
      label: `AI Plan v${nextEdlVersion} (${editMode})`,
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
