import fs from 'fs';
import path from 'path';
import { spawn, type ChildProcess } from 'child_process';
import {
  CPU_ENCODE_THREADS,
  detectAvailableHwH264Encoder,
  getHwH264CodecArgs,
  parseFfmpegTimeSec,
  withFfmpegEncodeLock,
} from '../ffmpegUtils';
import {
  CI_RE_DEFAULT_POST_PROCESS,
  CI_RE_RESOLUTION_MAP,
  type CiReCropMode,
  type CiReOutputFile,
  type CiReProject,
  type CiReQcIssue,
  type CiReQcReport,
  type CiReRenderJob,
  type CiReWatermarkMode,
} from '../../src/types/ciRe';
import { MAX_SOURCE_SEGMENT_DURATION, roundSec, validateEdl } from './edlValidator';
import { probeSourceVideo } from './mediaService';
import { reviewRenderedQualityWithAi } from './aiAdapter';
import {
  applyBatchLocalizationToVideo,
  normalizeBatchLocalizationConfig,
} from '../batchLocalization';
import {
  appendCiReLog,
  ensureCiReProjectDirs,
  ensureUniqueOutputPath,
  generateCiReId,
  getCiReJob,
  getCiReProject,
  getCiReProjectDir,
  saveCiReJob,
  updateCiReProject,
} from './store';

const activeRenderProcs = new Map<string, ChildProcess>();
const activeRenderAborts = new Map<string, AbortController>();
const cancelledJobs = new Set<string>();

function runFfmpegStep(params: {
  jobId: string;
  args: string[];
  totalDurationSec?: number;
  onProgress?: (processedSec: number) => void;
  timeoutMs?: number;
}): Promise<{ code: number; stderr: string; cancelled: boolean }> {
  return new Promise((resolve) => {
    if (cancelledJobs.has(params.jobId)) {
      return resolve({ code: -1, stderr: 'Cancelled before spawn', cancelled: true });
    }
    const proc = spawn('ffmpeg', params.args, { stdio: ['ignore', 'ignore', 'pipe'] });
    activeRenderProcs.set(params.jobId, proc);
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, params.timeoutMs || 15 * 60 * 1000);

    proc.stderr?.on('data', (chunk) => {
      const s = chunk.toString();
      stderr += s;
      if (stderr.length > 24000) stderr = stderr.slice(-16000);
      const t = parseFfmpegTimeSec(s);
      if (t !== null) {
        params.onProgress?.(t);
      }
    });

    proc.on('close', (code) => {
      clearTimeout(timer);
      activeRenderProcs.delete(params.jobId);
      const wasCancelled = cancelledJobs.has(params.jobId);
      resolve({
        code: timedOut ? -1 : Number(code ?? -1),
        stderr: timedOut ? `${stderr}\n[TIMEOUT]` : stderr,
        cancelled: wasCancelled,
      });
    });

    proc.on('error', (err) => {
      clearTimeout(timer);
      activeRenderProcs.delete(params.jobId);
      resolve({ code: -1, stderr: String(err?.message || err), cancelled: cancelledJobs.has(params.jobId) });
    });
  });
}

function buildAspectVideoFilter(params: {
  width: number;
  height: number;
  cropMode: CiReCropMode;
  fps: number;
  fadeInSec?: number;
  fadeOutSec?: number;
  durationSec?: number;
}): string {
  const { width: W, height: H, cropMode, fps } = params;
  const parts: string[] = [];

  if (cropMode === 'black_pad') {
    parts.push(`scale=${W}:${H}:force_original_aspect_ratio=decrease`);
    parts.push(`pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black`);
    parts.push(`setsar=1,fps=${fps},format=yuv420p`);
  } else if (cropMode === 'blur_pad') {
    // Use split filter inside -filter_complex
    return `[0:v]split=2[bg][fg];[bg]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},boxblur=20:5[bgb];[fg]scale=${W}:${H}:force_original_aspect_ratio=decrease[fgs];[bgb][fgs]overlay=(W-w)/2:(H-h)/2,setsar=1,fps=${fps},format=yuv420p`;
  } else {
    // smart_crop (default center fill, never stretch)
    parts.push(`scale=${W}:${H}:force_original_aspect_ratio=increase`);
    parts.push(`crop=${W}:${H}`);
    parts.push(`setsar=1,fps=${fps},format=yuv420p`);
  }

  if (params.fadeInSec && params.fadeInSec > 0.05) {
    parts.push(`fade=t=in:st=0:d=${Math.min(0.8, params.fadeInSec).toFixed(2)}`);
  }
  if (params.fadeOutSec && params.fadeOutSec > 0.05 && params.durationSec && params.durationSec > 0.8) {
    const startOut = Math.max(0, params.durationSec - Math.min(0.8, params.fadeOutSec));
    parts.push(`fade=t=out:st=${startOut.toFixed(2)}:d=${Math.min(0.8, params.fadeOutSec).toFixed(2)}`);
  }

  return `[0:v]${parts.join(',')}`;
}

function escapeFfmpegSubtitlePath(filePath: string): string {
  return filePath
    .replace(/\\/g, '/')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'");
}

function buildCiReAtempoFilter(speed: number): string {
  const filters: string[] = [];
  let remaining = Math.max(0.5, Math.min(2.0, speed));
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

function buildCiReDelogoFilter(
  mode: CiReWatermarkMode | undefined,
  width: number,
  height: number
): string | null {
  if (!mode || mode === 'none' || width < 64 || height < 64) return null;
  const resolved = mode === 'auto' ? 'top-right' : mode;
  const boxW = Math.max(32, Math.round(width * 0.3));
  const boxH = Math.max(20, Math.round(height * 0.12));
  const marginX = Math.max(4, Math.round(width * 0.02));
  const marginY = Math.max(4, Math.round(height * 0.02));

  let x = marginX;
  let y = marginY;
  if (resolved === 'top-right') {
    x = Math.max(2, width - boxW - marginX);
    y = marginY;
  } else if (resolved === 'top-left') {
    x = marginX;
    y = marginY;
  } else if (resolved === 'bottom-right') {
    x = Math.max(2, width - boxW - marginX);
    y = Math.max(2, height - boxH - marginY);
  } else if (resolved === 'bottom-left') {
    x = marginX;
    y = Math.max(2, height - boxH - marginY);
  }

  const clampedW = Math.min(boxW, width - x - 2);
  const clampedH = Math.min(boxH, height - y - 2);
  if (clampedW <= 4 || clampedH <= 4) return null;
  return `delogo=x=${x}:y=${y}:w=${clampedW}:h=${clampedH}`;
}

async function detectAutoWatermarkCorner(
  videoPath: string,
  width: number,
  height: number
): Promise<string | null> {
  // Sample 5 small gray frames and pick the corner with lowest temporal variance + strong edges
  const sw = 160;
  const sh = Math.max(90, Math.round((sw * height) / Math.max(1, width)));
  const raw = await new Promise<Buffer>((resolve) => {
    const chunks: Buffer[] = [];
    const proc = spawn(
      'ffmpeg',
      ['-i', videoPath, '-vf', `fps=0.4,scale=${sw}:${sh},format=gray`, '-vframes', '5', '-f', 'rawvideo', 'pipe:1'],
      { stdio: ['ignore', 'pipe', 'ignore'] }
    );
    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
      resolve(Buffer.concat(chunks));
    }, 12_000);
    proc.stdout?.on('data', (c: Buffer) => chunks.push(c));
    proc.on('close', () => { clearTimeout(timer); resolve(Buffer.concat(chunks)); });
    proc.on('error', () => { clearTimeout(timer); resolve(Buffer.alloc(0)); });
  });

  const frameSize = sw * sh;
  const frameCount = Math.floor(raw.length / frameSize);
  if (frameCount < 2) return buildCiReDelogoFilter('top-right', width, height);

  const cw = Math.floor(sw * 0.28);
  const ch = Math.floor(sh * 0.14);
  const corners: Array<{ mode: CiReWatermarkMode; x0: number; y0: number }> = [
    { mode: 'top-right', x0: sw - cw - 2, y0: 2 },
    { mode: 'top-left', x0: 2, y0: 2 },
    { mode: 'bottom-right', x0: sw - cw - 2, y0: sh - ch - 2 },
    { mode: 'bottom-left', x0: 2, y0: sh - ch - 2 },
  ];

  let bestMode: CiReWatermarkMode = 'top-right';
  let bestScore = -1;
  for (const c of corners) {
    let staticEdgeSum = 0;
    let count = 0;
    for (let y = c.y0; y < c.y0 + ch - 1; y++) {
      for (let x = c.x0; x < c.x0 + cw - 1; x++) {
        const idx = y * sw + x;
        const p0 = raw[idx];
        const gx = Math.abs(raw[idx + 1] - p0);
        const gy = Math.abs(raw[idx + sw] - p0);
        const edge = gx + gy;
        if (edge < 22) continue;
        let diff = 0;
        for (let f = 1; f < frameCount; f++) {
          diff += Math.abs(raw[f * frameSize + idx] - p0);
        }
        const avgDiff = diff / (frameCount - 1);
        if (avgDiff < 12) staticEdgeSum += edge;
        count++;
      }
    }
    const score = count > 0 ? staticEdgeSum / (cw * ch) : 0;
    if (score > bestScore) {
      bestScore = score;
      bestMode = c.mode;
    }
  }
  if (bestScore < 0.35) return null;
  return buildCiReDelogoFilter(bestMode, width, height);
}

export function cancelCiReRenderJob(jobId: string): CiReRenderJob | null {
  const job = getCiReJob(jobId);
  if (!job) return null;
  cancelledJobs.add(jobId);
  const abortCtrl = activeRenderAborts.get(jobId);
  if (abortCtrl) {
    try {
      abortCtrl.abort(new Error('JOB_ABORTED'));
    } catch {
      // ignore
    }
    activeRenderAborts.delete(jobId);
  }
  const proc = activeRenderProcs.get(jobId);
  if (proc) {
    try {
      proc.kill('SIGKILL');
    } catch {
      // ignore
    }
    activeRenderProcs.delete(jobId);
  }
  job.status = 'cancelled';
  job.stageLabel = 'Đã hủy render theo yêu cầu người dùng.';
  job.finishedAt = new Date().toISOString();
  saveCiReJob(job);
  updateCiReProject(job.projectId, (p) => {
    if (p.activeRenderJobId === jobId) {
      p.activeRenderJobId = null;
      p.status = 'cancelled';
      p.progressMessage = 'Đã hủy render.';
    }
  });
  appendCiReLog(job.projectId, 'warn', 'render', `Đã hủy render job ${jobId}.`);
  return job;
}

export function startCiReRenderJob(projectId: string): CiReRenderJob {
  const project = getCiReProject(projectId);
  if (!project) throw new Error('Không tìm thấy dự án CI-RE.');
  if (!project.sourceVideo?.filePath || !fs.existsSync(project.sourceVideo.filePath)) {
    throw new Error('Tệp video nguồn không tồn tại.');
  }
  if (!project.edl || project.edl.segments.length === 0) {
    throw new Error('EDL chưa có phân đoạn nào. Hãy lập kế hoạch hoặc thêm đoạn vào timeline.');
  }

  // HARD BACKEND 8.0s GATE BEFORE EVEN QUEUING RENDER
  const validation = validateEdl(project.edl, project.sourceVideo.metadata?.durationSec);
  if (!validation.valid) {
    const firstErr = validation.errors.find((e) => e.severity === 'error');
    throw new Error(firstErr?.message || 'EDL không hợp lệ (vi phạm chính sách hoặc vượt 8.0s/segment).');
  }

  const jobId = generateCiReId('rjob');
  const totalSec = validation.normalizedEdl.actualDurationSeconds;
  const job: CiReRenderJob = {
    jobId,
    projectId,
    jobType: 'rendering',
    status: 'queued',
    progressPct: 0,
    stageLabel: 'Đang chờ hàng đợi FFmpeg...',
    processedSec: 0,
    totalSec,
    etaSec: null,
    renderFps: null,
    currentSegmentIndex: 0,
    totalSegments: validation.normalizedEdl.segments.length,
    retryCount: 0,
    startedAt: new Date().toISOString(),
  };

  saveCiReJob(job);
  updateCiReProject(projectId, (p) => {
    p.edl = validation.normalizedEdl;
    p.activeRenderJobId = jobId;
    p.renderJobIds = [jobId, ...(p.renderJobIds || [])].slice(0, 20);
    p.status = 'rendering';
    p.progressPct = 1;
    p.progressMessage = 'Đã vào hàng đợi render FFmpeg...';
    p.lastError = '';
  });

  // Fire-and-forget inside FFmpeg encode lock
  void executeRenderJob(jobId).catch((err) => {
    console.error(`[CI-RE Render] Unhandled error in ${jobId}:`, err);
  });

  return job;
}

async function executeRenderJob(jobId: string): Promise<void> {
  const startMs = Date.now();
  const initialJob = getCiReJob(jobId);
  if (!initialJob) return;
  const project = getCiReProject(initialJob.projectId);
  if (!project || !project.sourceVideo || !project.edl) return;

  const projectId = project.id;
  ensureCiReProjectDirs(projectId);
  const tempDir = getCiReProjectDir(projectId, 'render_temp');
  const runTmpDir = path.join(tempDir, jobId);
  fs.mkdirSync(runTmpDir, { recursive: true });

  const updateJob = (patch: Partial<CiReRenderJob>, projMsg?: string) => {
    const cur = getCiReJob(jobId);
    if (!cur || cur.status === 'cancelled') return;
    Object.assign(cur, patch);
    saveCiReJob(cur);
    updateCiReProject(projectId, (p) => {
      if (typeof patch.progressPct === 'number') p.progressPct = patch.progressPct;
      if (projMsg || patch.stageLabel) p.progressMessage = projMsg || patch.stageLabel || p.progressMessage;
    });
  };

  const abortCtrl = new AbortController();
  activeRenderAborts.set(jobId, abortCtrl);
  const useFullLocalization = Boolean(project.localizationConfig?.enabled);

  try {
    // Phase 1 (inside encode lock): Cut EDL segments (<=8s each) and concat into joinedPath
    const phase1 = await withFfmpegEncodeLock(async () => {
      if (cancelledJobs.has(jobId)) return null;

      // Re-validate EDL right before FFmpeg execution
      const val = validateEdl(project.edl!, project.sourceVideo!.metadata?.durationSec);
      if (!val.valid) {
        throw new Error(
          val.errors.find((e) => e.severity === 'error')?.message || 'EDL vi phạm quy tắc tối đa 8.0s.'
        );
      }

      const edl = val.normalizedEdl;
      const ratioSpec = CI_RE_RESOLUTION_MAP[project.outputConfig.aspectRatio] || CI_RE_RESOLUTION_MAP['9:16'];
      const W = ratioSpec.width;
      const H = ratioSpec.height;
      const fps = Math.max(24, Math.min(60, Number(project.outputConfig.fps || 30)));
      const sourcePath = project.sourceVideo!.filePath;
      const hasSourceAudio = !project.sourceVideo!.metadata?.audioMissing;

      const hwEnc = await detectAvailableHwH264Encoder();
      const videoCodecArgs = hwEnc
        ? getHwH264CodecArgs(hwEnc)
        : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p', '-threads', String(CPU_ENCODE_THREADS)];

      updateJob(
        { status: 'running', progressPct: 5, stageLabel: `Chuẩn bị render ${edl.segments.length} phân đoạn (${W}x${H}, ${hwEnc || 'libx264'})...` }
      );
      appendCiReLog(projectId, 'info', 'render', `Bắt đầu render ${edl.segments.length} segment (${W}x${H} @ ${fps}fps, encoder=${hwEnc || 'libx264'}).`);

      const segmentFiles: string[] = [];
      let accumSec = 0;

      for (let i = 0; i < edl.segments.length; i++) {
        if (cancelledJobs.has(jobId)) return;
        const seg = edl.segments[i];
        const segDur = roundSec(seg.sourceEndSeconds - seg.sourceStartSeconds);
        // Double hard check
        if (segDur > MAX_SOURCE_SEGMENT_DURATION + 0.001) {
          throw new Error(`SEGMENT_EXCEEDS_8S: ${seg.segmentId} (${segDur.toFixed(2)}s > 8.0s)`);
        }

        const segOut = path.join(runTmpDir, `seg_${String(i).padStart(3, '0')}.mp4`);
        const cropMode = seg.cropMode || project.outputConfig.cropMode || 'smart_crop';
        const fadeIn = seg.transitionIn === 'fade' ? Math.min(0.45, segDur * 0.2) : 0;
        const fadeOut = seg.transitionOut === 'fade' ? Math.min(0.45, segDur * 0.2) : 0;

        let vfComplex = buildAspectVideoFilter({
          width: W,
          height: H,
          cropMode,
          fps,
          fadeInSec: cropMode === 'blur_pad' ? 0 : fadeIn,
          fadeOutSec: cropMode === 'blur_pad' ? 0 : fadeOut,
          durationSec: segDur,
        });
        if (cropMode === 'blur_pad') {
          const extraFades: string[] = [];
          if (fadeIn > 0.05) extraFades.push(`fade=t=in:st=0:d=${fadeIn.toFixed(2)}`);
          if (fadeOut > 0.05) extraFades.push(`fade=t=out:st=${Math.max(0, segDur - fadeOut).toFixed(2)}:d=${fadeOut.toFixed(2)}`);
          if (extraFades.length > 0) vfComplex += `,${extraFades.join(',')}`;
        }
        vfComplex += '[vout]';

        const args: string[] = [
          '-y',
          '-hide_banner',
          '-loglevel',
          'error',
          '-ss',
          String(seg.sourceStartSeconds),
          '-t',
          String(segDur),
          '-i',
          sourcePath,
        ];

        const srcVol = (() => {
          // Preserve full intelligible source audio when full Sub · Dịch · Lồng tiếng pipeline will analyze & mix it
          if (useFullLocalization) return 1.0;
          const mode = project.audioMixConfig.sourceAudioMode;
          if (mode === 'mute') return 0;
          if (mode === 'reduce') return Math.min(0.35, Number(project.audioMixConfig.sourceVolume ?? 0.25));
          if (mode === 'ducking') return Math.min(0.45, Number(project.audioMixConfig.sourceVolume ?? 0.4));
          return Math.max(0, Math.min(1.5, Number(project.audioMixConfig.sourceVolume ?? 1.0)));
        })();

        if (!hasSourceAudio) {
          args.push('-f', 'lavfi', '-t', String(segDur), '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000');
          args.push('-filter_complex', `${vfComplex};[1:a]aformat=sample_rates=48000:channel_layouts=stereo[aout]`);
        } else {
          args.push(
            '-filter_complex',
            `${vfComplex};[0:a]volume=${srcVol.toFixed(2)},aformat=sample_rates=48000:channel_layouts=stereo[aout]`
          );
        }

        args.push(
          '-map',
          '[vout]',
          '-map',
          '[aout]',
          ...videoCodecArgs,
          '-c:a',
          'aac',
          '-b:a',
          '192k',
          '-ar',
          '48000',
          '-ac',
          '2',
          '-movflags',
          '+faststart',
          '-shortest',
          segOut
        );

        const segRes = await runFfmpegStep({
          jobId,
          args,
          totalDurationSec: segDur,
          timeoutMs: 120_000,
        });
        if (segRes.cancelled) return null;
        if (segRes.code !== 0 || !fs.existsSync(segOut)) {
          throw new Error(`Lỗi cắt đoạn ${seg.segmentId}: ${segRes.stderr.slice(-260)}`);
        }

        segmentFiles.push(segOut);
        accumSec += segDur;
        const pct = Math.min(68, 8 + Math.round(((i + 1) / edl.segments.length) * 60));
        const elapsedSec = Math.max(1, (Date.now() - startMs) / 1000);
        const rate = accumSec / elapsedSec;
        const etaSec = rate > 0 ? Math.round(Math.max(0, edl.actualDurationSeconds - accumSec) / rate) : null;
        updateJob({
          progressPct: pct,
          currentSegmentIndex: i + 1,
          processedSec: roundSec(accumSec),
          etaSec,
          stageLabel: `Đã xử lý ${i + 1}/${edl.segments.length} phân đoạn...`,
        });
      }

      if (cancelledJobs.has(jobId)) return null;

      // Concatenate normalized segments
      updateJob({ progressPct: 72, stageLabel: 'Đang ghép nối các phân đoạn timeline...' });
      const concatListPath = path.join(runTmpDir, 'concat.txt');
      fs.writeFileSync(
        concatListPath,
        segmentFiles.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join('\n'),
        'utf8'
      );
      const joinedPath = path.join(runTmpDir, 'joined.mp4');
      const concatRes = await runFfmpegStep({
        jobId,
        args: ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', concatListPath, '-c', 'copy', joinedPath],
        timeoutMs: 180_000,
      });
      if (concatRes.cancelled) return null;
      if (concatRes.code !== 0 || !fs.existsSync(joinedPath)) {
        throw new Error(`Lỗi ghép nối phân đoạn: ${concatRes.stderr.slice(-260)}`);
      }

      return { edl, W, H, fps, videoCodecArgs, joinedPath };
    });

    if (!phase1 || cancelledJobs.has(jobId)) return;
    const { edl, W, H, fps, videoCodecArgs, joinedPath } = phase1;

    // Shared post-process prep (delogo, mirror, zoom, speed, custom logo)
    const pp = { ...CI_RE_DEFAULT_POST_PROCESS, ...(project.postProcess || {}) };
    let delogoFilter: string | null = null;
    if (pp.watermarkMode && pp.watermarkMode !== 'none') {
      delogoFilter =
        pp.watermarkMode === 'auto'
          ? await detectAutoWatermarkCorner(joinedPath, W, H)
          : buildCiReDelogoFilter(pp.watermarkMode, W, H);
    }

    const hasMirror = pp.mirror === 'horizontal' || pp.mirror === 'vertical';
    const zoomPct = Math.max(50, Math.min(150, Math.round(Number(pp.zoomPercent) || 100)));
    const hasZoom = Math.abs(zoomPct - 100) >= 1;
    const speedVal = Math.max(0.5, Math.min(2.0, Number(pp.speed) || 1));
    const hasSpeed = Math.abs(speedVal - 1) >= 0.02;

    let customLogoPath: string | null = null;
    if (
      pp.customLogoEnabled &&
      pp.customLogoDataUrl &&
      pp.customLogoDataUrl.startsWith('data:image/')
    ) {
      try {
        const commaIdx = pp.customLogoDataUrl.indexOf(',');
        const rawBase64 = commaIdx >= 0 ? pp.customLogoDataUrl.slice(commaIdx + 1) : '';
        if (rawBase64) {
          customLogoPath = path.join(runTmpDir, 'custom_logo.png');
          fs.writeFileSync(customLogoPath, Buffer.from(rawBase64, 'base64'));
        }
      } catch {
        customLogoPath = null;
      }
    }

    const desiredName = `${project.name.replace(/[^\w\u00C0-\u024F\u1EA0-\u1EF9-]+/g, '_').slice(0, 40)}_${project.outputConfig.aspectRatio.replace(':', 'x')}.mp4`;
    const uniqueOut = ensureUniqueOutputPath(projectId, desiredName);
    const tmpFinalPath = path.join(runTmpDir, 'final_output.mp4');

    // Phase 2A: Full Sub · Dịch · Lồng tiếng + Biến đổi khung hình + Logo/Delogo in ONE pass
    // IMPORTANT: Called OUTSIDE withFfmpegEncodeLock because applyBatchLocalizationToVideo acquires it internally.
    if (useFullLocalization && project.localizationConfig) {
      const locConfig = {
        ...normalizeBatchLocalizationConfig(project.localizationConfig),
        enabled: true,
        // Keep CI-RE's outputConfig.aspectRatio (already rendered at WxH in joinedPath)
        aspectRatio: 'original' as const,
      };
      updateJob({
        progressPct: 74,
        stageLabel: 'Khởi chạy Sub · Dịch · Lồng tiếng (Xóa sub gốc, OCR/Whisper, dịch, TTS, biến đổi khung hình)...',
      });
      appendCiReLog(
        projectId,
        'info',
        'render',
        `Áp dụng bộ xử lý Sub · Dịch · Lồng tiếng (${locConfig.aiBrainMode} · ${locConfig.targetLanguage} · giọng ${locConfig.voiceEngine} · sub=${locConfig.subRemoveMode}/${locConfig.subtitleStyle}) cùng biến đổi khung hình (${speedVal.toFixed(2)}x, mirror=${pp.mirror}, zoom=${zoomPct}%) ở bước render cuối.`
      );

      await applyBatchLocalizationToVideo({
        inputVideoPath: joinedPath,
        outputVideoPath: tmpFinalPath,
        format: 'mp4',
        videoTitle: project.name,
        config: locConfig,
        workDir: path.join(runTmpDir, 'loc_work'),
        customLogoFile: customLogoPath,
        customLogo: customLogoPath
          ? {
              enabled: true,
              position: pp.customLogoPosition,
              scalePercent: pp.customLogoScalePercent,
              opacity: pp.customLogoOpacity,
              margin: pp.customLogoMargin,
            }
          : undefined,
        videoTransform: {
          speed: speedVal,
          mirror: pp.mirror,
          zoomPercent: zoomPct,
        },
        watermarkDelogoFilter: delogoFilter,
        onProgress: (rawPct, stepLabel) => {
          const mapped = Math.min(95, Math.max(74, 74 + Math.round(((rawPct - 80) / 20) * 21)));
          updateJob({
            progressPct: Number.isFinite(mapped) ? mapped : 80,
            stageLabel: stepLabel || 'Đang xử lý Sub · Dịch · Lồng tiếng...',
          });
        },
        onStageProgress: (stage, pct, detail) => {
          const labelMap: Record<string, string> = {
            asr_ocr: 'Nhận dạng thoại & phụ đề gốc',
            translate: 'Dịch đúng ngữ cảnh',
            tts: 'Lồng tiếng AI khớp từng câu',
            render: 'Ghép video hoàn chỉnh (1 lần mã hóa)',
          };
          const stageBase: Record<string, number> = { asr_ocr: 74, translate: 80, tts: 84, render: 90 };
          const stageSpan: Record<string, number> = { asr_ocr: 6, translate: 4, tts: 6, render: 5 };
          const mapped = Math.min(95, (stageBase[stage] || 75) + Math.round((Math.min(100, Math.max(0, pct)) / 100) * (stageSpan[stage] || 5)));
          updateJob({
            progressPct: mapped,
            stageLabel: `${labelMap[stage] || stage}: ${detail || `${pct}%`}`,
          });
        },
        signal: abortCtrl.signal,
      });
    } else {
      // Phase 2B (inside encode lock): Classic CI-RE final pass (narration TTS, optional BGM, delogo, mirror, zoom, custom logo, subtitles, speed)
      await withFfmpegEncodeLock(async () => {
        if (cancelledJobs.has(jobId)) return;

        const readyNarration = project.outputConfig.enableNarration
          ? (project.narrationSegments || []).filter(
              (n) =>
                n.status === 'ready' &&
                n.audioFileName &&
                fs.existsSync(path.join(getCiReProjectDir(projectId, 'audio'), n.audioFileName))
            )
          : [];

        const bgmValid =
          project.audioMixConfig.bgmEnabled &&
          project.audioMixConfig.bgmPath &&
          fs.existsSync(project.audioMixConfig.bgmPath);

        const subtitlePath =
          project.outputConfig.enableSubtitles &&
          project.activeSubtitleFile?.path &&
          fs.existsSync(project.activeSubtitleFile.path)
            ? project.activeSubtitleFile.path
            : null;

        const hasVideoPostProcess =
          Boolean(delogoFilter) || hasMirror || hasZoom || hasSpeed || Boolean(customLogoPath);
        const needsVideoReencode = Boolean(subtitlePath) || hasVideoPostProcess;
        const needsFinalPass =
          readyNarration.length > 0 ||
          bgmValid ||
          needsVideoReencode ||
          project.audioMixConfig.normalizeAudio;

        if (!needsFinalPass) {
          fs.copyFileSync(joinedPath, tmpFinalPath);
        } else {
          updateJob({
            progressPct: 82,
            stageLabel: hasVideoPostProcess
              ? 'Đang trộn âm thanh, phụ đề, xóa/chèn logo, biến đổi khung hình & hoàn thiện MP4...'
              : 'Đang trộn lời bình, phụ đề & hoàn thiện MP4...',
          });
          const finalArgs: string[] = ['-y', '-hide_banner', '-loglevel', 'error', '-i', joinedPath];
          const filterParts: string[] = [];
          const audioMixLabels: string[] = ['[0:a]'];
          let inputIdx = 1;

          for (const nar of readyNarration) {
            const narPath = path.join(getCiReProjectDir(projectId, 'audio'), nar.audioFileName);
            finalArgs.push('-i', narPath);
            const delayMs = Math.max(0, Math.round(nar.startSec * 1000));
            const lbl = `[nar${inputIdx}]`;
            const nVol = Math.max(0.1, Math.min(1.5, Number(project.audioMixConfig.narrationVolume ?? 1.0)));
            const fadeOutFilter =
              nar.actualAudioDurationSec && nar.actualAudioDurationSec > 0.35
                ? `,afade=t=out:st=${Math.max(0.1, nar.actualAudioDurationSec - 0.08).toFixed(2)}:d=0.07`
                : '';
            filterParts.push(
              `[${inputIdx}:a]volume=${nVol.toFixed(2)},afade=t=in:st=0:d=0.03${fadeOutFilter},adelay=${delayMs}|${delayMs},aformat=sample_rates=48000:channel_layouts=stereo${lbl}`
            );
            audioMixLabels.push(lbl);
            inputIdx += 1;
          }

          if (bgmValid) {
            finalArgs.push('-stream_loop', '-1', '-i', project.audioMixConfig.bgmPath);
            const bVol = Math.max(0.02, Math.min(0.8, Number(project.audioMixConfig.bgmVolume ?? 0.2)));
            const lbl = `[bgm${inputIdx}]`;
            filterParts.push(
              `[${inputIdx}:a]volume=${bVol.toFixed(2)},atrim=0:${Math.max(1, edl.actualDurationSeconds).toFixed(2)},aformat=sample_rates=48000:channel_layouts=stereo${lbl}`
            );
            audioMixLabels.push(lbl);
            inputIdx += 1;
          }

          let logoInputIdx: number | null = null;
          if (customLogoPath) {
            logoInputIdx = inputIdx;
            finalArgs.push('-i', customLogoPath);
            inputIdx += 1;
          }

          const speedAudioSuffix = hasSpeed ? `,${buildCiReAtempoFilter(speedVal)}` : '';
          if (audioMixLabels.length > 1) {
            const norm = project.audioMixConfig.normalizeAudio ? ',loudnorm=I=-16:TP=-1.5:LRA=11' : '';
            filterParts.push(
              `${audioMixLabels.join('')}amix=inputs=${audioMixLabels.length}:duration=first:dropout_transition=2:normalize=0,alimiter=limit=0.95${norm}${speedAudioSuffix}[aout]`
            );
          } else if (project.audioMixConfig.normalizeAudio) {
            filterParts.push(`[0:a]loudnorm=I=-16:TP=-1.5:LRA=11${speedAudioSuffix}[aout]`);
          } else if (hasSpeed) {
            filterParts.push(`[0:a]${buildCiReAtempoFilter(speedVal)}[aout]`);
          } else {
            filterParts.push(`[0:a]anull[aout]`);
          }

          if (needsVideoReencode) {
            const preSteps: string[] = ['setpts=PTS-STARTPTS'];
            if (delogoFilter) {
              preSteps.push(delogoFilter);
            }
            if (pp.mirror === 'horizontal') {
              preSteps.push('hflip');
            } else if (pp.mirror === 'vertical') {
              preSteps.push('vflip');
            }
            if (hasZoom) {
              const z = zoomPct / 100;
              const sw = Math.max(2, Math.floor((W * z) / 2) * 2);
              const sh = Math.max(2, Math.floor((H * z) / 2) * 2);
              if (sw < W || sh < H) {
                preSteps.push(`scale=${sw}:${sh},pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:black`);
              } else if (sw > W || sh > H) {
                preSteps.push(`scale=${sw}:${sh},crop=${W}:${H}:(iw-ow)/2:(ih-oh)/2`);
              }
            }

            let curVLabel = '[vpre]';
            filterParts.push(`[0:v]${preSteps.join(',')}${curVLabel}`);

            if (logoInputIdx !== null) {
              const scalePct = Math.max(5, Math.min(40, Number(pp.customLogoScalePercent) || 15));
              const targetLogoW = Math.max(24, Math.floor((W * (scalePct / 100)) / 2) * 2);
              const margin = Math.max(0, Math.min(120, Math.round(Number(pp.customLogoMargin) || 24)));
              const opacity = Math.max(0.2, Math.min(1.0, Number(pp.customLogoOpacity ?? 0.85)));
              let overlayPos = `W-w-${margin}:H-h-${margin}`;
              if (pp.customLogoPosition === 'top-right') overlayPos = `W-w-${margin}:${margin}`;
              else if (pp.customLogoPosition === 'top-left') overlayPos = `${margin}:${margin}`;
              else if (pp.customLogoPosition === 'bottom-left') overlayPos = `${margin}:H-h-${margin}`;
              else if (pp.customLogoPosition === 'center') overlayPos = `(W-w)/2:(H-h)/2`;

              filterParts.push(
                `[${logoInputIdx}:v]scale=${targetLogoW}:-2,format=rgba,colorchannelmixer=aa=${opacity.toFixed(2)}[wm]`
              );
              filterParts.push(`${curVLabel}[wm]overlay=${overlayPos}:eof_action=repeat[vlogo]`);
              curVLabel = '[vlogo]';
            }

            const postSteps: string[] = [];
            if (subtitlePath) {
              const esc = escapeFfmpegSubtitlePath(subtitlePath);
              postSteps.push(
                subtitlePath.toLowerCase().endsWith('.ass') ? `ass='${esc}'` : `subtitles='${esc}'`
              );
            }
            if (hasSpeed) {
              postSteps.push(`setpts=PTS/${speedVal.toFixed(4)}`);
            }
            postSteps.push('format=yuv420p');
            filterParts.push(`${curVLabel}${postSteps.join(',')}[vout]`);
          }

          finalArgs.push('-filter_complex', filterParts.join(';'));
          finalArgs.push('-map', needsVideoReencode ? '[vout]' : '0:v');
          finalArgs.push('-map', '[aout]');

          if (needsVideoReencode) {
            finalArgs.push(...videoCodecArgs);
          } else {
            finalArgs.push('-c:v', 'copy');
          }
          finalArgs.push('-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2', '-movflags', '+faststart', tmpFinalPath);

          const expectedFinalDur = hasSpeed
            ? Math.max(1, edl.actualDurationSeconds / speedVal)
            : Math.max(1, edl.actualDurationSeconds);
          const mixRes = await runFfmpegStep({
            jobId,
            args: finalArgs,
            totalDurationSec: expectedFinalDur,
            timeoutMs: 10 * 60 * 1000,
            onProgress: (t) => {
              const p = Math.min(94, 82 + Math.round((t / expectedFinalDur) * 12));
              updateJob({ progressPct: p });
            },
          });
          if (mixRes.cancelled) return;
          if (mixRes.code !== 0 || !fs.existsSync(tmpFinalPath)) {
            throw new Error(`Lỗi hoàn thiện âm thanh/phụ đề/hậu kỳ: ${mixRes.stderr.slice(-260)}`);
          }
        }
      });
    }

    if (cancelledJobs.has(jobId) || abortCtrl.signal.aborted) return;
    if (!fs.existsSync(tmpFinalPath)) {
      throw new Error('Không tạo được tệp video đầu ra sau bước render cuối.');
    }

    // Move finished file atomically into output/
    fs.renameSync(tmpFinalPath, uniqueOut.filePath);
    const outStat = fs.statSync(uniqueOut.filePath);
    const outMeta = await probeSourceVideo(uniqueOut.filePath);

    const outputFile: CiReOutputFile = {
      id: generateCiReId('out'),
      fileName: uniqueOut.fileName,
      filePath: uniqueOut.filePath,
      streamUrl: `/api/ci-re/projects/${projectId}/output/${encodeURIComponent(uniqueOut.fileName)}/stream`,
      downloadUrl: `/api/ci-re/projects/${projectId}/output/${encodeURIComponent(uniqueOut.fileName)}/download`,
      sizeBytes: outStat.size,
      durationSec: outMeta.durationSec || edl.actualDurationSeconds,
      resolution: outMeta.width && outMeta.height ? `${outMeta.width}x${outMeta.height}` : `${W}x${H}`,
      aspectRatio: project.outputConfig.aspectRatio,
      fps: outMeta.fps || fps,
      videoCodec: outMeta.videoCodec || 'h264',
      audioCodec: outMeta.audioCodec || 'aac',
      qcStatus: 'pending',
      createdAt: new Date().toISOString(),
    };

    updateJob(
      {
        status: 'completed',
        progressPct: 96,
        stageLabel: 'Render hoàn tất! Đang chạy kiểm tra chất lượng (QC)...',
        processedSec: roundSec(outputFile.durationSec),
        outputFileName: outputFile.fileName,
        outputPath: outputFile.filePath,
        finishedAt: new Date().toISOString(),
      },
      'Render hoàn tất! Đang kiểm tra chất lượng (QC)...'
    );

    updateCiReProject(projectId, (p) => {
      p.outputFile = outputFile;
      p.outputHistory = [outputFile, ...(p.outputHistory || [])].slice(0, 20);
      p.activeRenderJobId = null;
      p.status = 'quality_checking';
    });

    appendCiReLog(projectId, 'info', 'render', `Render thành công: ${outputFile.fileName} (${outputFile.durationSec.toFixed(1)}s, ${(outputFile.sizeBytes / (1024 * 1024)).toFixed(2)} MB).`);

    // Automatic QC right after render
    await runQualityControl(projectId, outputFile.fileName).catch((qcErr) => {
      appendCiReLog(projectId, 'warn', 'qc', `QC tự động lỗi: ${String(qcErr?.message || qcErr)}`);
    });
  } catch (err: any) {
    const msg = String(err?.message || err);
    if (cancelledJobs.has(jobId) || abortCtrl.signal.aborted || msg.includes('JOB_ABORTED')) return;
    appendCiReLog(projectId, 'error', 'render', `Render thất bại: ${msg}`);
    updateJob(
      {
        status: 'failed',
        errorCode: msg.includes('8S') || msg.includes('8.0s') ? 'POLICY_8S_VIOLATION' : 'RENDER_FAILED',
        errorMessage: msg,
        stageLabel: `Lỗi render: ${msg.slice(0, 120)}`,
        finishedAt: new Date().toISOString(),
      },
      `Render thất bại: ${msg.slice(0, 120)}`
    );
    updateCiReProject(projectId, (p) => {
      p.activeRenderJobId = null;
      p.status = 'failed';
      p.lastError = msg;
    });
  } finally {
    activeRenderAborts.delete(jobId);
    cancelledJobs.delete(jobId);
    try {
      fs.rmSync(runTmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

export async function runQualityControl(projectId: string, outputFileName?: string): Promise<CiReQcReport> {
  const project = getCiReProject(projectId);
  if (!project) throw new Error('Không tìm thấy dự án CI-RE.');
  const targetOut =
    (outputFileName
      ? project.outputHistory.find((o) => o.fileName === outputFileName) || project.outputFile
      : project.outputFile) || null;
  if (!targetOut || !fs.existsSync(targetOut.filePath)) {
    throw new Error('Không tìm thấy tệp video đầu ra để kiểm tra QC.');
  }

  const issues: CiReQcIssue[] = [];
  const meta = await probeSourceVideo(targetOut.filePath);
  const ratioSpec = CI_RE_RESOLUTION_MAP[project.outputConfig.aspectRatio] || CI_RE_RESOLUTION_MAP['9:16'];
  const targetDur = project.edl?.targetDurationSeconds || 60;
  const maxSegFound = (project.edl?.segments || []).reduce(
    (m, s) => Math.max(m, roundSec(s.sourceEndSeconds - s.sourceStartSeconds)),
    0
  );

  // 1) File & codec checks
  if (!meta.readable) {
    issues.push({
      id: generateCiReId('qc'),
      category: 'file',
      severity: 'critical',
      timestampSec: null,
      message: meta.probeError || 'Tệp video xuất không đọc được.',
      suggestion: 'Render lại video với cấu hình H.264/AAC mặc định.',
      autoFixable: false,
    });
  }

  const actualRes = `${meta.width}x${meta.height}`;
  if (meta.width !== ratioSpec.width || meta.height !== ratioSpec.height) {
    issues.push({
      id: generateCiReId('qc'),
      category: 'video',
      severity: 'warning',
      timestampSec: null,
      message: `Độ phân giải xuất (${actualRes}) khác cấu hình mục tiêu (${ratioSpec.label}).`,
      suggestion: 'Kiểm tra lại tùy chọn tỷ lệ khung hình và render lại.',
      autoFixable: false,
    });
  }

  // 2) Policy 8s check
  if (maxSegFound > MAX_SOURCE_SEGMENT_DURATION + 0.01) {
    issues.push({
      id: generateCiReId('qc'),
      category: 'policy_8s',
      severity: 'critical',
      timestampSec: null,
      message: `Phát hiện phân đoạn nguồn dài ${maxSegFound.toFixed(2)}s vượt giới hạn 8.0s.`,
      suggestion: 'Tách đoạn vượt giới hạn trên timeline và render lại.',
      autoFixable: true,
    });
  }

  // 3) Audio checks
  if (meta.audioMissing) {
    issues.push({
      id: generateCiReId('qc'),
      category: 'audio',
      severity: 'warning',
      timestampSec: null,
      message: 'Video xuất không có luồng âm thanh.',
      suggestion: 'Kiểm tra âm thanh nguồn hoặc tạo lời bình TTS.',
      autoFixable: false,
    });
  }

  // 4) Black frame & freeze frame detection via FFmpeg
  const detectRun = await new Promise<string>((resolve) => {
    const proc = spawn(
      'ffmpeg',
      [
        '-hide_banner',
        '-i',
        targetOut.filePath,
        '-vf',
        'blackdetect=d=0.6:pix_th=0.10,freezedetect=n=0.003:d=2.5',
        '-af',
        'volumedetect',
        '-f',
        'null',
        '-',
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] }
    );
    let err = '';
    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
      resolve(err);
    }, 60_000);
    proc.stderr?.on('data', (d) => { err += d.toString(); });
    proc.on('close', () => { clearTimeout(timer); resolve(err); });
    proc.on('error', () => { clearTimeout(timer); resolve(err); });
  });

  const blackMatch = detectRun.match(/black_start:([0-9.]+)\s+black_end:([0-9.]+)/);
  if (blackMatch) {
    issues.push({
      id: generateCiReId('qc'),
      category: 'video',
      severity: 'warning',
      timestampSec: roundSec(Number(blackMatch[1])),
      message: `Phát hiện khung hình đen từ ${Number(blackMatch[1]).toFixed(1)}s đến ${Number(blackMatch[2]).toFixed(1)}s.`,
      suggestion: 'Kiểm tra transition fade hoặc điểm cắt tại mốc thời gian này.',
      autoFixable: false,
    });
  }

  const freezeMatch = detectRun.match(/freeze_start:\s*([0-9.]+)/);
  if (freezeMatch) {
    issues.push({
      id: generateCiReId('qc'),
      category: 'video',
      severity: 'warning',
      timestampSec: roundSec(Number(freezeMatch[1])),
      message: `Phát hiện hình ảnh đứng yên > 2.5s tại ${Number(freezeMatch[1]).toFixed(1)}s.`,
      suggestion: 'Xem lại phân đoạn tĩnh và cân nhắc thay bằng cảnh có chuyển động hơn.',
      autoFixable: false,
    });
  }

  const maxVolMatch = detectRun.match(/max_volume:\s*(-?[0-9.]+)\s*dB/);
  if (maxVolMatch && Number(maxVolMatch[1]) > -0.2) {
    issues.push({
      id: generateCiReId('qc'),
      category: 'audio',
      severity: 'warning',
      timestampSec: null,
      message: `Đỉnh âm lượng khá cao (${maxVolMatch[1]} dB), có nguy cơ vỡ tiếng.`,
      suggestion: 'Bật chuẩn hóa âm lượng (loudnorm) hoặc giảm nhẹ volume nguồn/TTS.',
      autoFixable: false,
    });
  }

  // Optional AI QC review notes (only if an AI provider is actually ready)
  let aiContentNotes: string[] = [];
  if (process.env.CI_RE_SKIP_AI_QC !== '1') {
    try {
      const { checkCiReAiReadiness } = await import('./aiAdapter');
      const ready = await checkCiReAiReadiness();
      if (ready.muse2api.configured || ready.gemini.configured || ready.ollama.configured) {
        const aiNotes = await reviewRenderedQualityWithAi({
          fileChecksSummary: `${actualRes}, ${meta.durationSec.toFixed(1)}s, codec ${meta.videoCodec}/${meta.audioCodec || 'none'}, maxSeg=${maxSegFound.toFixed(2)}s, ${issues.length} cảnh báo.`,
          creativeGoal: project.creativePlan?.objective || project.editingPolicy.editMode,
          segmentCount: project.edl?.segments.length || 0,
          actualDurationSec: meta.durationSec,
          targetDurationSec: targetDur,
        });
        if (Array.isArray(aiNotes.data?.notes)) {
          aiContentNotes = aiNotes.data.notes.map(String).slice(0, 4);
        }
      }
    } catch {
      // non-fatal
    }
  }

  const hasCritical = issues.some((i) => i.severity === 'critical');
  const hasWarn = issues.some((i) => i.severity === 'warning');
  const status: CiReQcReport['status'] = hasCritical ? 'failed' : hasWarn ? 'warning' : 'passed';

  const report: CiReQcReport = {
    status,
    checkedAt: new Date().toISOString(),
    fileChecks: {
      exists: fs.existsSync(targetOut.filePath),
      readable: meta.readable,
      durationSec: meta.durationSec,
      targetDurationSec: targetDur,
      resolution: actualRes,
      expectedResolution: ratioSpec.label,
      fps: meta.fps,
      videoCodec: meta.videoCodec,
      audioCodec: meta.audioCodec,
      hasAudio: !meta.audioMissing,
      hasSubtitles: Boolean(
        (project.localizationConfig?.enabled && project.localizationConfig?.burnNewSubtitles) ||
          (project.outputConfig.enableSubtitles && project.activeSubtitleFile?.path)
      ),
      maxSegmentDurationFound: maxSegFound,
    },
    issues,
    aiContentNotes,
    summary:
      status === 'passed'
        ? `Đạt chuẩn QC (${actualRes}, ${meta.durationSec.toFixed(1)}s, max segment ${maxSegFound.toFixed(2)}s ≤ 8.0s).`
        : status === 'warning'
          ? `Hoàn tất có ${issues.length} lưu ý cần xem lại trước khi xuất bản.`
          : `QC không đạt (${issues.filter((i) => i.severity === 'critical').length} lỗi nghiêm trọng).`,
  };

  updateCiReProject(projectId, (p) => {
    p.qcReport = report;
    if (p.outputFile && p.outputFile.fileName === targetOut.fileName) {
      p.outputFile.qcStatus = status;
    }
    p.outputHistory = (p.outputHistory || []).map((o) =>
      o.fileName === targetOut.fileName ? { ...o, qcStatus: status } : o
    );
    p.status = status === 'failed' ? 'failed' : 'completed';
    p.progressPct = 100;
    p.progressMessage = report.summary;
  });

  appendCiReLog(projectId, status === 'failed' ? 'error' : status === 'warning' ? 'warn' : 'info', 'qc', report.summary);
  return report;
}
