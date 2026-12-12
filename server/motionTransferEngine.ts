import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { spawn } from 'child_process';
import type {
  CharacterReplacementConfig,
  MotionMapDocument,
  MotionPreservationTier,
  MotionSceneBackgroundConfig,
  MotionSegmentJobState,
  MotionTransferAdapterId,
  MotionTransferJob,
} from '../src/types/motionTransfer';
import {
  getStudioAsset,
  saveUploadedStudioVideoFromDisk,
} from './derivative';
import {
  analyzeSourceVideoToMotionMap,
  getSavedMotionMap,
  MOTION_MAPS_DIR,
  resolveConfinedPath,
  sanitizeMotionId,
} from './motionTransferAnalyzer';
import {
  generatePoseLockedReplacedKeyframe,
  renderMotionSegmentWithAdapter,
} from './motionTransferAdapters';
import { verifyMotionTransferOutput } from './motionTransferVerifier';

export const MOTION_JOBS_DIR = path.join(process.cwd(), 'data', 'motion_transfer_jobs');

interface InternalMotionTransferJobRecord {
  publicJob: MotionTransferJob;
  replacementsFull: CharacterReplacementConfig[];
  sceneBackgroundFull?: MotionSceneBackgroundConfig;
  workDir: string;
}

interface MotionAnalysisJobRecord {
  jobId: string;
  assetId: string;
  status: 'queued' | 'running' | 'completed' | 'failed';
  progress: number;
  stepLabel: string;
  map?: MotionMapDocument;
  error?: string;
  createdAt: number;
  updatedAt: number;
}

const analysisJobs = new Map<string, MotionAnalysisJobRecord>();
const activeTransferJobs = new Map<string, InternalMotionTransferJobRecord>();
const runningTransferJobIds = new Set<string>();
const cancelledTransferJobIds = new Set<string>();

function isJobCancelled(jobId: string): boolean {
  return cancelledTransferJobIds.has(jobId) || !activeTransferJobs.has(jobId);
}

function ensureDir(dir: string): void {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function spawnAsync(
  bin: string,
  args: string[],
  timeoutMs = 180_000,
  cwd = process.cwd()
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(bin, args, {
      cwd,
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
      reject(new Error(`Tiến trình ${path.basename(bin)} vượt quá thời gian chờ.`));
    }, timeoutMs);
    proc.stdout.on('data', (c) => (stdout += c.toString()));
    proc.stderr.on('data', (c) => (stderr += c.toString()));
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

function saveJobRecord(rec: InternalMotionTransferJobRecord): void {
  try {
    ensureDir(rec.workDir);
    rec.publicJob.updatedAt = Date.now();
    const file = resolveConfinedPath(rec.workDir, 'job.json');
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(rec, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  } catch {
    // non-fatal
  }
}

function loadJobRecord(jobId: string): InternalMotionTransferJobRecord | null {
  try {
    const clean = sanitizeMotionId(jobId);
    if (activeTransferJobs.has(clean)) {
      return activeTransferJobs.get(clean)!;
    }
    const workDir = resolveConfinedPath(MOTION_JOBS_DIR, clean);
    const file = resolveConfinedPath(workDir, 'job.json');
    if (!fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as InternalMotionTransferJobRecord;
    activeTransferJobs.set(clean, parsed);
    return parsed;
  } catch {
    return null;
  }
}

export function startMotionMapAnalysisJob(params: { assetId: string; sampleFps?: number }): MotionAnalysisJobRecord {
  const asset = getStudioAsset(params.assetId);
  if (!asset) {
    throw new Error('Không tìm thấy video nguồn trong Studio. Vui lòng tải video lên trước.');
  }
  const jobId = `manalyze_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const rec: MotionAnalysisJobRecord = {
    jobId,
    assetId: asset.assetId,
    status: 'queued',
    progress: 2,
    stepLabel: 'Đang khởi tạo bộ phân tích chuyển động & nhận diện nhân vật...',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  analysisJobs.set(jobId, rec);

  void (async () => {
    rec.status = 'running';
    rec.updatedAt = Date.now();
    try {
      const map = await analyzeSourceVideoToMotionMap({
        assetId: asset.assetId,
        sampleFps: params.sampleFps || 2,
        onProgress: (progress, stepLabel) => {
          rec.progress = progress;
          rec.stepLabel = stepLabel;
          rec.updatedAt = Date.now();
        },
      });
      rec.map = map;
      rec.status = 'completed';
      rec.progress = 100;
      rec.stepLabel = `Đã trích xuất Motion Map (${map.characters.length} nhân vật · ${map.segments.length} phân đoạn).`;
      rec.updatedAt = Date.now();
    } catch (err: any) {
      rec.status = 'failed';
      rec.error = String(err?.message || 'Không thể phân tích chuyển động video nguồn.');
      rec.stepLabel = rec.error;
      rec.updatedAt = Date.now();
    }
  })();

  return rec;
}

export function getMotionMapAnalysisJob(jobId: string): MotionAnalysisJobRecord | null {
  try {
    const clean = sanitizeMotionId(jobId);
    return analysisJobs.get(clean) || null;
  } catch {
    return null;
  }
}

async function sliceSourceSegment(
  sourceVideoPath: string,
  startSec: number,
  durationSec: number,
  outPath: string
): Promise<boolean> {
  try {
    const res = await spawnAsync(
      'ffmpeg',
      [
        '-y',
        '-hide_banner',
        '-ss',
        Math.max(0, startSec).toFixed(3),
        '-i',
        sourceVideoPath,
        '-t',
        Math.max(0.5, durationSec).toFixed(3),
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-crf',
        '22',
        '-an',
        outPath,
      ],
      60_000
    );
    return res.code === 0 && fs.existsSync(outPath);
  } catch {
    return false;
  }
}

async function extractLastFrameDataUrl(clipPath: string, outJpgPath: string): Promise<string | undefined> {
  try {
    const res = await spawnAsync(
      'ffmpeg',
      ['-y', '-hide_banner', '-sseof', '-0.08', '-i', clipPath, '-frames:v', '1', '-q:v', '3', outJpgPath],
      15_000
    );
    if (res.code === 0 && fs.existsSync(outJpgPath)) {
      return `data:image/jpeg;base64,${fs.readFileSync(outJpgPath).toString('base64')}`;
    }
  } catch {
    // ignore
  }
  return undefined;
}

async function stitchSegmentsAndAudio(params: {
  workDir: string;
  segmentClips: { segmentIndex: number; clipPath: string }[];
  sourceVideoPath: string;
  keepSourceAudio: boolean;
  hasSourceAudio: boolean;
  outputPath: string;
}): Promise<void> {
  const ordered = [...params.segmentClips].sort((a, b) => a.segmentIndex - b.segmentIndex);
  const concatListPath = path.join(params.workDir, 'concat_list.txt');
  const lines = ordered.map((s) => `file '${s.clipPath.replace(/'/g, "'\\''")}'`).join('\n');
  fs.writeFileSync(concatListPath, lines, 'utf8');

  const stitchedSilentPath = path.join(params.workDir, 'stitched_silent.mp4');
  const concatRes = await spawnAsync(
    'ffmpeg',
    [
      '-y',
      '-hide_banner',
      '-f',
      'concat',
      '-safe',
      '0',
      '-i',
      concatListPath,
      '-c:v',
      'libx264',
      '-preset',
      'fast',
      '-crf',
      '19',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
      '-an',
      stitchedSilentPath,
    ],
    180_000
  );
  if (concatRes.code !== 0 || !fs.existsSync(stitchedSilentPath)) {
    throw new Error(`Không thể ghép các phân đoạn video: ${concatRes.stderr.slice(-220)}`);
  }

  if (params.keepSourceAudio && params.hasSourceAudio) {
    const muxRes = await spawnAsync(
      'ffmpeg',
      [
        '-y',
        '-hide_banner',
        '-i',
        stitchedSilentPath,
        '-i',
        params.sourceVideoPath,
        '-map',
        '0:v:0',
        '-map',
        '1:a:0',
        '-c:v',
        'copy',
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-shortest',
        '-movflags',
        '+faststart',
        params.outputPath,
      ],
      120_000
    );
    if (muxRes.code === 0 && fs.existsSync(params.outputPath)) {
      return;
    }
  }

  fs.copyFileSync(stitchedSilentPath, params.outputPath);
}

async function processJobSegments(
  rec: InternalMotionTransferJobRecord,
  targetSegmentIndices?: number[]
): Promise<void> {
  if (runningTransferJobIds.has(rec.publicJob.jobId)) {
    throw new Error('Tác vụ này đang chạy, vui lòng chờ hoàn tất.');
  }
  runningTransferJobIds.add(rec.publicJob.jobId);

  try {
    const job = rec.publicJob;
    const motionMap = getSavedMotionMap(job.mapId);
    if (!motionMap) {
      throw new Error('Không tìm thấy dữ liệu Motion Map để tái tạo video.');
    }
    const sourceAsset = getStudioAsset(motionMap.source.assetId);
    if (!sourceAsset) {
      throw new Error('Video nguồn gốc đã hết hạn trong bộ nhớ Studio. Vui lòng tải lại video nguồn.');
    }

    const artifactsRoot = resolveConfinedPath(MOTION_MAPS_DIR, sanitizeMotionId(job.mapId), 'artifacts');
    const jobArtifactsDir = resolveConfinedPath(rec.workDir, 'artifacts');
    ensureDir(jobArtifactsDir);

    const indicesToProcess =
      Array.isArray(targetSegmentIndices) && targetSegmentIndices.length > 0
        ? new Set(targetSegmentIndices)
        : new Set(
            job.segments
              .filter((s) => s.status !== 'completed')
              .map((s) => s.segmentIndex)
          );

    if (indicesToProcess.size === 0) {
      for (const s of job.segments) indicesToProcess.add(s.segmentIndex);
    }

    const segmentClipPaths = new Map<number, string>();
    for (const s of job.segments) {
      const existingClip = resolveConfinedPath(jobArtifactsDir, `out_seg_${s.segmentIndex}.mp4`);
      if (s.status === 'completed' && fs.existsSync(existingClip) && !indicesToProcess.has(s.segmentIndex)) {
        segmentClipPaths.set(s.segmentIndex, existingClip);
      }
    }

    let previousTailFrameDataUrl: string | undefined;
    let establishedSceneAnchorDataUrl: string | undefined;
    const seg1KeyframePath = resolveConfinedPath(jobArtifactsDir, 'keyframe_replaced_1.png');
    if (
      rec.sceneBackgroundFull?.enabled &&
      rec.sceneBackgroundFull.lockConsistency !== false &&
      fs.existsSync(seg1KeyframePath)
    ) {
      try {
        establishedSceneAnchorDataUrl = `data:image/png;base64,${fs.readFileSync(seg1KeyframePath).toString('base64')}`;
      } catch {
        // ignore
      }
    }

    const totalCount = motionMap.segments.length;
    let processedCount = 0;

    for (const seg of motionMap.segments) {
      if (isJobCancelled(job.jobId)) {
        job.status = 'cancelled';
        job.stepLabel = 'Đã dừng phiên làm việc theo yêu cầu.';
        if (activeTransferJobs.has(job.jobId)) saveJobRecord(rec);
        return;
      }

      const state = job.segments.find((s) => s.segmentIndex === seg.segmentIndex);
      if (!state) continue;

      const outSegPath = resolveConfinedPath(jobArtifactsDir, `out_seg_${seg.segmentIndex}.mp4`);
      if (!indicesToProcess.has(seg.segmentIndex) && state.status === 'completed' && fs.existsSync(outSegPath)) {
        segmentClipPaths.set(seg.segmentIndex, outSegPath);
        const tailJpg = resolveConfinedPath(jobArtifactsDir, `tail_${seg.segmentIndex}.jpg`);
        previousTailFrameDataUrl = await extractLastFrameDataUrl(outSegPath, tailJpg);
        if (seg.segmentIndex === 1 && !establishedSceneAnchorDataUrl && fs.existsSync(seg1KeyframePath)) {
          try {
            establishedSceneAnchorDataUrl = `data:image/png;base64,${fs.readFileSync(seg1KeyframePath).toString('base64')}`;
          } catch {
            // ignore
          }
        }
        continue;
      }

      processedCount += 1;
      const basePct = 10 + Math.round(((processedCount - 1) / Math.max(1, indicesToProcess.size)) * 68);
      job.status = 'preparing_keyframes';
      job.progress = basePct;
      job.stepLabel = `Phân đoạn ${seg.segmentIndex}/${totalCount} (${seg.startSec.toFixed(1)}s–${seg.endSec.toFixed(1)}s): Khóa tư thế & thay nhân vật...`;
      state.status = 'keyframing';
      state.attempts += 1;
      state.error = undefined;
      saveJobRecord(rec);

      try {
        const srcStartFrame = resolveConfinedPath(artifactsRoot, `seg_${seg.segmentIndex}_start.jpg`);
        const srcCtrlFrame = resolveConfinedPath(artifactsRoot, `seg_${seg.segmentIndex}_ctrl.jpg`);
        const replacedKeyframePath = resolveConfinedPath(jobArtifactsDir, `keyframe_replaced_${seg.segmentIndex}.png`);

        if (!fs.existsSync(srcStartFrame)) {
          throw new Error(`Thiếu khung hình nguồn phân đoạn ${seg.segmentIndex}.`);
        }

        const kfResult = await generatePoseLockedReplacedKeyframe({
          sourceFramePath: srcStartFrame,
          controlFramePath: fs.existsSync(srcCtrlFrame) ? srcCtrlFrame : undefined,
          outKeyframePath: replacedKeyframePath,
          segment: seg,
          replacements: rec.replacementsFull,
          sceneBackground: rec.sceneBackgroundFull,
          preservationTier: job.preservationTier,
          previousTailFrameDataUrl,
          establishedSceneAnchorDataUrl: seg.segmentIndex > 1 ? establishedSceneAnchorDataUrl : undefined,
          aspectRatio: motionMap.source.aspectRatio,
        });
        if (isJobCancelled(job.jobId)) {
          state.status = 'pending';
          job.status = 'cancelled';
          job.stepLabel = 'Đã dừng phiên làm việc theo yêu cầu.';
          if (activeTransferJobs.has(job.jobId)) saveJobRecord(rec);
          return;
        }
        if (
          seg.segmentIndex === 1 &&
          kfResult.dataUrl &&
          kfResult.method !== 'source_frame_fallback' &&
          kfResult.method !== 'source_frame_passthrough'
        ) {
          establishedSceneAnchorDataUrl = kfResult.dataUrl;
        }
        if (kfResult.warning) {
          job.warnings = Array.from(new Set([...job.warnings, kfResult.warning]));
        }
        state.replacedKeyframeUrl = `/api/studio/motion-transfer/jobs/${job.jobId}/artifacts/keyframe_replaced_${seg.segmentIndex}.png`;
        state.motionControlUrl = seg.motionControlPreviewUrl;

        job.status = 'rendering_segments';
        job.progress = Math.min(78, basePct + Math.round(34 / Math.max(1, indicesToProcess.size)));
        job.stepLabel = `Phân đoạn ${seg.segmentIndex}/${totalCount}: Đang dựng chuyển động bằng ${job.adapterId}...`;
        state.status = 'rendering';
        saveJobRecord(rec);

        const srcSegClipPath = resolveConfinedPath(jobArtifactsDir, `src_slice_${seg.segmentIndex}.mp4`);
        await sliceSourceSegment(sourceAsset.filePath, seg.startSec, seg.durationSec, srcSegClipPath);

        const ctrlFullPath = resolveConfinedPath(artifactsRoot, 'motion_control.mp4');
        const ctrlSegClipPath = resolveConfinedPath(jobArtifactsDir, `ctrl_slice_${seg.segmentIndex}.mp4`);
        if (fs.existsSync(ctrlFullPath)) {
          await sliceSourceSegment(ctrlFullPath, seg.startSec, seg.durationSec, ctrlSegClipPath);
        }

        const renderRes = await renderMotionSegmentWithAdapter({
          adapterId: job.adapterId,
          motionMap,
          segment: seg,
          replacements: rec.replacementsFull,
          sceneBackground: rec.sceneBackgroundFull,
          preservationTier: job.preservationTier,
          replacedKeyframePath,
          replacedKeyframeDataUrl: kfResult.dataUrl,
          sourceSegmentPath: srcSegClipPath,
          controlSegmentPath: fs.existsSync(ctrlSegClipPath) ? ctrlSegClipPath : undefined,
          outNormalizedClipPath: outSegPath,
          workDir: jobArtifactsDir,
          customExternalEndpoint: job.customExternalEndpoint,
          onProgress: (detail) => {
            if (isJobCancelled(job.jobId)) return;
            job.stepLabel = `Phân đoạn ${seg.segmentIndex}/${totalCount}: ${detail}`;
            job.updatedAt = Date.now();
            saveJobRecord(rec);
          },
        });

        if (isJobCancelled(job.jobId)) {
          job.status = 'cancelled';
          job.stepLabel = 'Đã dừng phiên làm việc theo yêu cầu.';
          if (activeTransferJobs.has(job.jobId)) saveJobRecord(rec);
          return;
        }

        state.adapterUsed = renderRes.adapterUsed;
        state.executionMode = renderRes.executionMode;
        state.actualDurationSec = renderRes.actualDurationSec;
        state.renderedClipUrl = `/api/studio/motion-transfer/jobs/${job.jobId}/artifacts/out_seg_${seg.segmentIndex}.mp4`;
        state.status = 'completed';
        if (renderRes.warnings.length > 0) {
          job.warnings = Array.from(new Set([...job.warnings, ...renderRes.warnings]));
        }
        segmentClipPaths.set(seg.segmentIndex, outSegPath);

        const tailJpg = resolveConfinedPath(jobArtifactsDir, `tail_${seg.segmentIndex}.jpg`);
        previousTailFrameDataUrl = await extractLastFrameDataUrl(outSegPath, tailJpg);
        saveJobRecord(rec);
      } catch (segErr: any) {
        if (isJobCancelled(job.jobId)) {
          state.status = 'pending';
          job.status = 'cancelled';
          job.stepLabel = 'Đã dừng phiên làm việc theo yêu cầu.';
          if (activeTransferJobs.has(job.jobId)) saveJobRecord(rec);
          return;
        }
        state.status = 'failed';
        state.error = String(segErr?.message || `Lỗi dựng phân đoạn ${seg.segmentIndex}.`);
        job.warnings = Array.from(
          new Set([...job.warnings, `Phân đoạn ${seg.segmentIndex}: ${state.error}`])
        );
        saveJobRecord(rec);
      }
    }

    if (isJobCancelled(job.jobId)) {
      job.status = 'cancelled';
      job.stepLabel = 'Đã dừng phiên làm việc theo yêu cầu.';
      if (activeTransferJobs.has(job.jobId)) saveJobRecord(rec);
      return;
    }

    const completedEntries = Array.from(segmentClipPaths.entries()).map(([segmentIndex, clipPath]) => ({
      segmentIndex,
      clipPath,
    }));

    if (completedEntries.length === 0) {
      job.status = 'failed';
      job.progress = 100;
      job.error =
        job.segments.find((s) => s.error)?.error ||
        'Không có phân đoạn nào dựng thành công. Hãy kiểm tra Adapter hoặc cấu hình AI.';
      job.stepLabel = job.error;
      saveJobRecord(rec);
      return;
    }

    job.status = 'stitching';
    job.progress = 84;
    job.stepLabel = `Đang ghép ${completedEntries.length}/${totalCount} phân đoạn & đồng bộ FPS/âm thanh gốc...`;
    saveJobRecord(rec);

    const finalOutputPath = resolveConfinedPath(rec.workDir, 'motion_transfer_output.mp4');
    await stitchSegmentsAndAudio({
      workDir: jobArtifactsDir,
      segmentClips: completedEntries,
      sourceVideoPath: sourceAsset.filePath,
      keepSourceAudio: job.keepSourceAudio,
      hasSourceAudio: motionMap.source.hasAudio,
      outputPath: finalOutputPath,
    });

    const registeredAsset = await saveUploadedStudioVideoFromDisk(
      finalOutputPath,
      `motion_transfer_${motionMap.source.fileName.replace(/\.[^.]+$/, '')}.mp4`
    );
    job.outputAssetId = registeredAsset.assetId;
    job.outputVideoUrl = `/api/studio/motion-transfer/jobs/${job.jobId}/video`;

    job.status = 'verifying';
    job.progress = 92;
    job.stepLabel = 'Đang chạy kiểm định tự động 8 tiêu chí so với video gốc...';
    saveJobRecord(rec);

    const report = await verifyMotionTransferOutput({
      motionMap,
      sourceVideoPath: sourceAsset.filePath,
      segmentClipPaths,
      replacements: rec.replacementsFull,
      preservationTier: job.preservationTier,
      workDir: jobArtifactsDir,
    });
    job.verificationReport = report;
    for (const segRes of report.segments) {
      const st = job.segments.find((s) => s.segmentIndex === segRes.segmentIndex);
      if (st) st.verificationScore = segRes.overallScore;
    }

    if (isJobCancelled(job.jobId)) {
      job.status = 'cancelled';
      job.stepLabel = 'Đã dừng phiên làm việc theo yêu cầu.';
      if (activeTransferJobs.has(job.jobId)) saveJobRecord(rec);
      return;
    }

    const anyFailedSegment = job.segments.some((s) => s.status === 'failed');
    job.progress = 100;
    if (anyFailedSegment || !report.passed) {
      job.status = 'completed_with_warnings';
      job.stepLabel = `Hoàn tất với cảnh báo (${report.overallScore}% · ${report.failedSegmentIndices.length} đoạn cần xử lý lại).`;
    } else {
      job.status = 'completed';
      job.stepLabel = `Hoàn tất Video-to-Video (Điểm kiểm định: ${report.overallScore}%).`;
    }
    saveJobRecord(rec);
  } catch (err: any) {
    if (isJobCancelled(rec.publicJob.jobId)) {
      rec.publicJob.status = 'cancelled';
      rec.publicJob.stepLabel = 'Đã dừng phiên làm việc theo yêu cầu.';
      if (activeTransferJobs.has(rec.publicJob.jobId)) saveJobRecord(rec);
      return;
    }
    rec.publicJob.status = 'failed';
    rec.publicJob.error = String(err?.message || 'Lỗi quy trình Motion Transfer.');
    rec.publicJob.stepLabel = rec.publicJob.error;
    rec.publicJob.progress = 100;
    saveJobRecord(rec);
  } finally {
    runningTransferJobIds.delete(rec.publicJob.jobId);
  }
}

export function startMotionTransferJob(params: {
  mapId: string;
  replacements: CharacterReplacementConfig[];
  sceneBackground?: MotionSceneBackgroundConfig;
  preservationTier?: MotionPreservationTier;
  adapterId?: MotionTransferAdapterId;
  keepSourceAudio?: boolean;
  customExternalEndpoint?: string;
}): MotionTransferJob {
  const motionMap = getSavedMotionMap(params.mapId);
  if (!motionMap) {
    throw new Error('Không tìm thấy Motion Map. Vui lòng phân tích video nguồn trước.');
  }

  ensureDir(MOTION_JOBS_DIR);
  const jobId = `mtjob_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const workDir = resolveConfinedPath(MOTION_JOBS_DIR, jobId);
  const jobArtifactsDir = resolveConfinedPath(workDir, 'artifacts');
  ensureDir(workDir);
  ensureDir(jobArtifactsDir);

  const preservationTier: MotionPreservationTier =
    params.preservationTier === 95 || params.preservationTier === 97 || params.preservationTier === 99
      ? params.preservationTier
      : 99;
  const adapterId: MotionTransferAdapterId =
    params.adapterId === 'wan_hf_zerogpu' ||
    params.adapterId === 'google_flow' ||
    params.adapterId === 'muse2api' ||
    params.adapterId === 'alibaba_wan_animate' ||
    params.adapterId === 'gemini_veo' ||
    params.adapterId === 'external_v2v'
      ? params.adapterId
      : 'wan_hf_zerogpu';

  const cleanReplacements: CharacterReplacementConfig[] = (Array.isArray(params.replacements) ? params.replacements : [])
    .slice(0, 6)
    .map((r) => ({
      targetCharId: String(r.targetCharId || 'CHAR_1'),
      enabled: Boolean(r.enabled),
      displayName: String(r.displayName || 'Nhân vật thay thế').trim(),
      libraryCharacterId: r.libraryCharacterId ? String(r.libraryCharacterId) : undefined,
      faceImageDataUrl: r.faceImageDataUrl,
      fullBodyImageDataUrl: r.fullBodyImageDataUrl,
      outfitImageDataUrl: r.outfitImageDataUrl,
      outfitDescription: String(r.outfitDescription || '').trim(),
      extraRefDataUrls: Array.isArray(r.extraRefDataUrls) ? r.extraRefDataUrls.slice(0, 4) : [],
      lockRules: {
        preserveProportions: true,
        preserveRelativeHeight: true,
        preservePositionAndTrajectory: true,
        preserveGesturesAndExpression: true,
        preserveHeadAndGaze: true,
        clothPhysicsNatural: true,
      },
    }));

  const rawBg = params.sceneBackground;
  let cleanSceneBackground: MotionSceneBackgroundConfig | undefined;
  let bgPreviewUrl: string | undefined;
  let hasBackgroundImage = false;
  if (rawBg && rawBg.enabled) {
    const rawImg = typeof rawBg.imageDataUrl === 'string' ? rawBg.imageDataUrl.trim() : '';
    const bgMatch = rawImg.match(/^data:image\/[a-zA-Z0-9+.-]+;base64,(.+)$/);
    if (bgMatch) {
      try {
        const masterBgPath = resolveConfinedPath(jobArtifactsDir, 'background_master.png');
        fs.writeFileSync(masterBgPath, Buffer.from(bgMatch[1], 'base64'));
        hasBackgroundImage = true;
        bgPreviewUrl = `/api/studio/motion-transfer/jobs/${jobId}/artifacts/background_master.png`;
      } catch {
        hasBackgroundImage = false;
      }
    }
    const cleanDesc = String(rawBg.description || '').trim();
    if (hasBackgroundImage || cleanDesc) {
      const sourceMode =
        rawBg.sourceMode === 'uploaded' || rawBg.sourceMode === 'ai_generated' ? rawBg.sourceMode : 'original';
      cleanSceneBackground = {
        enabled: true,
        imageDataUrl: hasBackgroundImage ? rawImg : undefined,
        description: cleanDesc,
        lockConsistency: rawBg.lockConsistency !== false,
        sourceMode,
      };
    }
  }

  const segments: MotionSegmentJobState[] = motionMap.segments.map((seg) => ({
    segmentIndex: seg.segmentIndex,
    startSec: seg.startSec,
    endSec: seg.endSec,
    durationSec: seg.durationSec,
    status: 'pending',
    attempts: 0,
    motionControlUrl: seg.motionControlPreviewUrl,
  }));

  const publicJob: MotionTransferJob = {
    jobId,
    mapId: motionMap.mapId,
    status: 'queued',
    progress: 3,
    stepLabel: 'Đang đưa tác vụ Video-to-Video vào hàng đợi...',
    preservationTier,
    adapterId,
    keepSourceAudio: params.keepSourceAudio !== false,
    customExternalEndpoint: params.customExternalEndpoint?.trim() || undefined,
    sourceVideoUrl: motionMap.source.previewUrl,
    sourceDurationSec: motionMap.source.durationSec,
    sourceFps: motionMap.source.fps,
    motionControlVideoUrl: motionMap.motionControlVideoUrl,
    sceneBackground: cleanSceneBackground
      ? {
          enabled: true,
          description: cleanSceneBackground.description,
          lockConsistency: cleanSceneBackground.lockConsistency,
          sourceMode: cleanSceneBackground.sourceMode,
          hasBackgroundImage,
          backgroundPreviewUrl: bgPreviewUrl,
        }
      : undefined,
    replacements: cleanReplacements.map((r) => ({
      targetCharId: r.targetCharId,
      enabled: r.enabled,
      displayName: r.displayName,
      outfitDescription: r.outfitDescription,
      hasFaceImage: Boolean(r.faceImageDataUrl),
      hasFullBodyImage: Boolean(r.fullBodyImageDataUrl),
      hasOutfitImage: Boolean(r.outfitImageDataUrl),
    })),
    segments,
    warnings: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  const rec: InternalMotionTransferJobRecord = {
    publicJob,
    replacementsFull: cleanReplacements,
    sceneBackgroundFull: cleanSceneBackground,
    workDir,
  };
  activeTransferJobs.set(jobId, rec);
  saveJobRecord(rec);

  void processJobSegments(rec);
  return publicJob;
}

export function getMotionTransferJob(jobId: string): MotionTransferJob | null {
  const rec = loadJobRecord(jobId);
  return rec ? rec.publicJob : null;
}

export function listMotionTransferJobs(limit = 15): MotionTransferJob[] {
  ensureDir(MOTION_JOBS_DIR);
  const dirs = fs.readdirSync(MOTION_JOBS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory());
  const jobs: MotionTransferJob[] = [];
  for (const d of dirs) {
    const rec = loadJobRecord(d.name);
    if (rec) jobs.push(rec.publicJob);
  }
  return jobs.sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
}

export function retryMotionTransferSegments(jobId: string, segmentIndices: number[]): MotionTransferJob {
  const rec = loadJobRecord(jobId);
  if (!rec) {
    throw new Error('Không tìm thấy tác vụ Motion Transfer.');
  }
  const cleanIndices = Array.from(
    new Set((Array.isArray(segmentIndices) ? segmentIndices : []).map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= 1))
  );
  if (cleanIndices.length === 0) {
    throw new Error('Vui lòng chọn ít nhất 1 phân đoạn lỗi để xử lý lại.');
  }
  cancelledTransferJobIds.delete(rec.publicJob.jobId);
  rec.publicJob.status = 'rendering_segments';
  rec.publicJob.error = undefined;
  rec.publicJob.stepLabel = `Đang xếp hàng xử lý lại ${cleanIndices.length} phân đoạn: #${cleanIndices.join(', #')}...`;
  saveJobRecord(rec);
  void processJobSegments(rec, cleanIndices);
  return rec.publicJob;
}

export function resumeMotionTransferJob(jobId: string): MotionTransferJob {
  const rec = loadJobRecord(jobId);
  if (!rec) {
    throw new Error('Không tìm thấy tác vụ Motion Transfer.');
  }
  cancelledTransferJobIds.delete(rec.publicJob.jobId);
  const remaining = rec.publicJob.segments.filter((s) => s.status !== 'completed').map((s) => s.segmentIndex);
  rec.publicJob.status = 'rendering_segments';
  rec.publicJob.error = undefined;
  rec.publicJob.stepLabel =
    remaining.length > 0
      ? `Đang tiếp tục xử lý ${remaining.length} phân đoạn chưa xong...`
      : 'Đang ghép lại và kiểm định lại toàn bộ video...';
  saveJobRecord(rec);
  void processJobSegments(rec, remaining.length > 0 ? remaining : undefined);
  return rec.publicJob;
}

export function cancelMotionTransferJob(jobId: string): MotionTransferJob {
  const rec = loadJobRecord(jobId);
  if (!rec) {
    throw new Error('Không tìm thấy phiên làm việc Motion Transfer.');
  }
  cancelledTransferJobIds.add(rec.publicJob.jobId);
  rec.publicJob.status = 'cancelled';
  rec.publicJob.stepLabel = 'Đã dừng phiên làm việc theo yêu cầu.';
  for (const s of rec.publicJob.segments) {
    if (s.status === 'keyframing' || s.status === 'rendering' || s.status === 'retiming') {
      s.status = 'pending';
    }
  }
  saveJobRecord(rec);
  return rec.publicJob;
}

export function deleteMotionTransferJob(jobId: string): boolean {
  const clean = sanitizeMotionId(jobId);
  if (!clean || clean === 'invalid') return false;
  cancelledTransferJobIds.add(clean);
  activeTransferJobs.delete(clean);
  const jobDir = resolveConfinedPath(MOTION_JOBS_DIR, clean);
  if (!fs.existsSync(jobDir)) return false;
  fs.rmSync(jobDir, { recursive: true, force: true });
  return true;
}

export async function rerunMotionTransferVerification(jobId: string): Promise<MotionTransferJob> {
  const rec = loadJobRecord(jobId);
  if (!rec) throw new Error('Không tìm thấy tác vụ Motion Transfer.');
  const motionMap = getSavedMotionMap(rec.publicJob.mapId);
  if (!motionMap) throw new Error('Không tìm thấy Motion Map gốc.');
  const sourceAsset = getStudioAsset(motionMap.source.assetId);
  if (!sourceAsset) throw new Error('Video nguồn đã hết hạn.');

  const jobArtifactsDir = resolveConfinedPath(rec.workDir, 'artifacts');
  const segmentClipPaths = new Map<number, string>();
  for (const s of rec.publicJob.segments) {
    const p = resolveConfinedPath(jobArtifactsDir, `out_seg_${s.segmentIndex}.mp4`);
    if (fs.existsSync(p)) segmentClipPaths.set(s.segmentIndex, p);
  }
  const report = await verifyMotionTransferOutput({
    motionMap,
    sourceVideoPath: sourceAsset.filePath,
    segmentClipPaths,
    replacements: rec.replacementsFull,
    preservationTier: rec.publicJob.preservationTier,
    workDir: jobArtifactsDir,
  });
  rec.publicJob.verificationReport = report;
  for (const sr of report.segments) {
    const st = rec.publicJob.segments.find((s) => s.segmentIndex === sr.segmentIndex);
    if (st) st.verificationScore = sr.overallScore;
  }
  rec.publicJob.status = report.passed ? 'completed' : 'completed_with_warnings';
  saveJobRecord(rec);
  return rec.publicJob;
}

export function resolveMotionTransferJobOutputVideoPath(jobId: string): string | null {
  const rec = loadJobRecord(jobId);
  if (!rec) return null;
  const p = resolveConfinedPath(rec.workDir, 'motion_transfer_output.mp4');
  return fs.existsSync(p) ? p : null;
}

export function resolveMotionTransferJobArtifactPath(jobId: string, fileName: string): string | null {
  try {
    const rec = loadJobRecord(jobId);
    if (!rec) return null;
    const cleanFile = String(fileName || '').replace(/^\/+/, '');
    if (!cleanFile || cleanFile.includes('..') || cleanFile.includes('/') || cleanFile.includes('\\')) {
      return null;
    }
    const p = resolveConfinedPath(rec.workDir, 'artifacts', cleanFile);
    return fs.existsSync(p) ? p : null;
  } catch {
    return null;
  }
}
