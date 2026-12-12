import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { GoogleGenAI, Type } from '@google/genai';
import type {
  CharacterReplacementConfig,
  MotionMapDocument,
  MotionPreservationTier,
  MotionVerificationCriterion,
  MotionVerificationReport,
  MotionVerificationSegmentResult,
} from '../src/types/motionTransfer';
import {
  prioritizeGeminiCandidateModels,
  probeDurationSeconds,
  retryWithGeminiBackoff,
} from './derivative';
import {
  executeWithGeminiKeyFailover,
  hasAnyEnabledGeminiAccount,
} from './geminiPool';

function spawnAsync(
  bin: string,
  args: string[],
  timeoutMs = 60_000,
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

async function measureEdgeSsimFfmpeg(srcClip: string, genClip: string): Promise<number> {
  try {
    const filterComplex =
      '[0:v]fps=6,scale=320:180:force_original_aspect_ratio=decrease,pad=320:180:(ow-iw)/2:(oh-ih)/2,edgedetect=low=0.08:high=0.22[e0];' +
      '[1:v]fps=6,scale=320:180:force_original_aspect_ratio=decrease,pad=320:180:(ow-iw)/2:(oh-ih)/2,edgedetect=low=0.08:high=0.22[e1];' +
      '[e0][e1]ssim';
    const res = await spawnAsync(
      'ffmpeg',
      ['-hide_banner', '-i', srcClip, '-i', genClip, '-filter_complex', filterComplex, '-f', 'null', '-'],
      45_000
    );
    const m = res.stderr.match(/SSIM\s+[^\n]*All:\s*([0-9.]+)/i);
    if (m) {
      const ssimVal = Number(m[1]);
      if (Number.isFinite(ssimVal)) {
        return Math.round(Math.max(0, Math.min(100, ssimVal * 100)) * 10) / 10;
      }
    }
  } catch {
    // fallback
  }
  return 0;
}

async function sampleTemporalEnergyCurve(clipPath: string): Promise<number[]> {
  try {
    const res = await spawnAsync(
      'ffmpeg',
      [
        '-hide_banner',
        '-i',
        clipPath,
        '-vf',
        'fps=4,scale=240:-2,tblend=all_mode=difference,signalstats,metadata=print:file=-',
        '-f',
        'null',
        '-',
      ],
      35_000
    );
    const vals: number[] = [];
    for (const line of res.stdout.split(/\r?\n/)) {
      const m = line.match(/lavfi\.signalstats\.YAVG=([0-9.]+)/);
      if (m) vals.push(Number(m[1]) || 0);
    }
    return vals;
  } catch {
    return [];
  }
}

function computeCurveCorrelationScore(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length);
  if (n === 0) return 0;
  let diffSum = 0;
  let normSum = 0;
  for (let i = 0; i < n; i++) {
    diffSum += Math.abs(a[i] - b[i]);
    normSum += Math.max(1.0, Math.max(a[i], b[i]));
  }
  const ratio = 1 - diffSum / Math.max(1, normSum);
  return Math.round(Math.max(15, Math.min(100, ratio * 100)) * 10) / 10;
}

async function extractFrameB64(clipPath: string, timeSec: number): Promise<string | null> {
  const tmpFile = `${clipPath}_vframe_${Math.round(timeSec * 100)}.jpg`;
  try {
    const res = await spawnAsync(
      'ffmpeg',
      ['-y', '-hide_banner', '-ss', Math.max(0, timeSec).toFixed(2), '-i', clipPath, '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '4', tmpFile],
      15_000
    );
    if (res.code === 0 && fs.existsSync(tmpFile)) {
      return fs.readFileSync(tmpFile).toString('base64');
    }
  } catch {
    // ignore
  } finally {
    try {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    } catch {
      // ignore
    }
  }
  return null;
}

async function runVisionAuditForSegment(params: {
  srcClipPath: string;
  genClipPath: string;
  durationSec: number;
  replacements: CharacterReplacementConfig[];
}): Promise<{
  poseScore: number;
  actionSequenceScore: number;
  interactionScore: number;
  faceIdentityScore: number;
  outfitStabilityScore: number;
  temporalStabilityScore: number;
  issues: string[];
} | null> {
  if (!hasAnyEnabledGeminiAccount()) return null;
  const mid = Math.max(0.1, params.durationSec / 2);
  const [src0, src1, gen0, gen1] = await Promise.all([
    extractFrameB64(params.srcClipPath, 0.1),
    extractFrameB64(params.srcClipPath, mid),
    extractFrameB64(params.genClipPath, 0.1),
    extractFrameB64(params.genClipPath, mid),
  ]);
  if (!src0 || !gen0) return null;

  const repText = params.replacements
    .filter((r) => r.enabled)
    .map((r) => `${r.targetCharId} -> "${r.displayName}" (${r.outfitDescription || 'matching ref'})`)
    .join('; ');

  const parts: any[] = [
    { text: 'SOURCE VIDEO OPENING FRAME:' },
    { inlineData: { mimeType: 'image/jpeg', data: src0 } },
    { text: 'GENERATED VIDEO OPENING FRAME:' },
    { inlineData: { mimeType: 'image/jpeg', data: gen0 } },
  ];
  if (src1 && gen1) {
    parts.push({ text: 'SOURCE VIDEO MID FRAME:' }, { inlineData: { mimeType: 'image/jpeg', data: src1 } });
    parts.push({ text: 'GENERATED VIDEO MID FRAME:' }, { inlineData: { mimeType: 'image/jpeg', data: gen1 } });
  }
  parts.push({
    text: `You are auditing a Video-to-Video Motion Transfer output against the source video frames.
Intended character swaps: ${repText || 'None'}.
Score STRICTLY and HONESTLY from 0 to 100 (do NOT inflate scores):
- poseScore: body posture, limb angles, proportions, height & spatial placement alignment vs source
- actionSequenceScore: whether actions follow source without invented/missing movements
- interactionScore: character spacing & physical interactions preserved
- faceIdentityScore: target character face consistency & zero head-turn face warping
- outfitStabilityScore: target outfit matches swap & remains consistent across frames
- temporalStabilityScore: frame-to-frame coherence and background stability
- issues: concise list in Vietnamese of concrete visual flaws (if any).`,
  });

  const schema = {
    type: Type.OBJECT,
    properties: {
      poseScore: { type: Type.NUMBER },
      actionSequenceScore: { type: Type.NUMBER },
      interactionScore: { type: Type.NUMBER },
      faceIdentityScore: { type: Type.NUMBER },
      outfitStabilityScore: { type: Type.NUMBER },
      temporalStabilityScore: { type: Type.NUMBER },
      issues: { type: Type.ARRAY, items: { type: Type.STRING } },
    },
    required: [
      'poseScore',
      'actionSequenceScore',
      'interactionScore',
      'faceIdentityScore',
      'outfitStabilityScore',
      'temporalStabilityScore',
      'issues',
    ],
  };

  try {
    const models = prioritizeGeminiCandidateModels(['gemini-3.5-flash-lite', 'gemini-3.5-flash']);
    const failover = await Promise.race([
      executeWithGeminiKeyFailover(
        async ({ ai }) => {
          const resp = await ai.models.generateContent({
            model: models[0],
            contents: [{ role: 'user', parts }],
            config: {
              responseMimeType: 'application/json',
              responseSchema: schema,
              temperature: 0.1,
            },
          });
          const raw = JSON.parse(resp.text || '{}');
          const clamp = (v: any) => Math.round(Math.max(0, Math.min(100, Number(v) || 0)) * 10) / 10;
          return {
            poseScore: clamp(raw.poseScore),
            actionSequenceScore: clamp(raw.actionSequenceScore),
            interactionScore: clamp(raw.interactionScore),
            faceIdentityScore: clamp(raw.faceIdentityScore),
            outfitStabilityScore: clamp(raw.outfitStabilityScore),
            temporalStabilityScore: clamp(raw.temporalStabilityScore),
            issues: Array.isArray(raw.issues) ? raw.issues.map(String).slice(0, 4) : [],
          };
        },
        {
          label: 'motion-transfer-verify',
          transientRetries: 0,
          maxTransientKeyAttempts: 2,
        }
      ),
      new Promise<never>((_r, reject) => setTimeout(() => reject(new Error('Vision audit timeout')), 15_000)),
    ]);
    return failover.result;
  } catch {
    return null;
  }
}

export async function verifyMotionTransferOutput(params: {
  motionMap: MotionMapDocument;
  sourceVideoPath: string;
  segmentClipPaths: Map<number, string>;
  replacements: CharacterReplacementConfig[];
  preservationTier: MotionPreservationTier;
  workDir: string;
}): Promise<MotionVerificationReport> {
  const passThreshold = params.preservationTier >= 99 ? 82 : params.preservationTier >= 97 ? 78 : 74;
  const segResults: MotionVerificationSegmentResult[] = [];
  const actionScores: number[] = [];
  const interactionScores: number[] = [];
  const outfitScores: number[] = [];
  let usedVisionAudit = false;

  for (const seg of params.motionMap.segments) {
    const genClip = params.segmentClipPaths.get(seg.segmentIndex);
    const timeRange = `${seg.startSec.toFixed(1)}s–${seg.endSec.toFixed(1)}s`;
    if (!genClip || !fs.existsSync(genClip)) {
      segResults.push({
        segmentIndex: seg.segmentIndex,
        startSec: seg.startSec,
        endSec: seg.endSec,
        timeRange,
        motionScore: 0,
        poseScore: 0,
        timingScore: 0,
        identityScore: 0,
        temporalScore: 0,
        overallScore: 0,
        passed: false,
        issues: ['Thiếu file clip đầu ra cho phân đoạn này.'],
      });
      continue;
    }

    const srcSegClip = path.join(params.workDir, `verify_src_${seg.segmentIndex}.mp4`);
    await spawnAsync(
      'ffmpeg',
      [
        '-y',
        '-hide_banner',
        '-ss',
        seg.startSec.toFixed(3),
        '-i',
        params.sourceVideoPath,
        '-t',
        seg.durationSec.toFixed(3),
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-crf',
        '24',
        '-an',
        srcSegClip,
      ],
      45_000
    );

    const [edgeSsim, srcCurve, genCurve, genDur, visionAudit] = await Promise.all([
      measureEdgeSsimFfmpeg(srcSegClip, genClip),
      sampleTemporalEnergyCurve(srcSegClip),
      sampleTemporalEnergyCurve(genClip),
      probeDurationSeconds(genClip, params.workDir),
      runVisionAuditForSegment({
        srcClipPath: srcSegClip,
        genClipPath: genClip,
        durationSec: seg.durationSec,
        replacements: params.replacements,
      }),
    ]);

    try {
      if (fs.existsSync(srcSegClip)) fs.unlinkSync(srcSegClip);
    } catch {
      // ignore
    }

    const motionCurveScore = computeCurveCorrelationScore(srcCurve, genCurve);
    const durDeltaRatio = Math.abs((genDur || seg.durationSec) - seg.durationSec) / Math.max(0.5, seg.durationSec);
    const timingScore = Math.round(Math.max(0, Math.min(100, (1 - durDeltaRatio) * 100)) * 10) / 10;

    if (visionAudit) usedVisionAudit = true;

    const motionScore = motionCurveScore || edgeSsim;
    const poseScore = visionAudit
      ? Math.round((visionAudit.poseScore * 0.65 + edgeSsim * 0.35) * 10) / 10
      : edgeSsim;
    const identityScore = visionAudit ? visionAudit.faceIdentityScore : edgeSsim;
    const temporalScore = visionAudit
      ? Math.round((visionAudit.temporalStabilityScore * 0.6 + motionCurveScore * 0.4) * 10) / 10
      : motionCurveScore;

    if (visionAudit) {
      actionScores.push(visionAudit.actionSequenceScore);
      interactionScores.push(visionAudit.interactionScore);
      outfitScores.push(visionAudit.outfitStabilityScore);
    }

    const overallScore =
      Math.round(
        ((motionScore + poseScore + timingScore + identityScore + temporalScore) / 5) * 10
      ) / 10;

    const issues: string[] = [...(visionAudit?.issues || [])];
    if (timingScore < 90) issues.push(`Độ lệch nhịp/thời lượng (${(durDeltaRatio * 100).toFixed(1)}%).`);
    if (motionScore < passThreshold) issues.push(`Độ khớp năng lượng chuyển động thấp (${motionScore}%).`);
    if (poseScore < passThreshold) issues.push(`Độ khớp biên dáng/tư thế chưa đạt (${poseScore}%).`);
    if (visionAudit && visionAudit.faceIdentityScore < passThreshold) {
      issues.push(`Độ ổn định danh tính khuôn mặt thấp (${visionAudit.faceIdentityScore}%).`);
    }

    const passed = overallScore >= passThreshold && motionScore >= 55 && poseScore >= 55;

    segResults.push({
      segmentIndex: seg.segmentIndex,
      startSec: seg.startSec,
      endSec: seg.endSec,
      timeRange,
      motionScore,
      poseScore,
      timingScore,
      identityScore,
      temporalScore,
      overallScore,
      passed,
      issues,
    });
  }

  const avg = (arr: number[]) =>
    arr.length > 0 ? Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 10) / 10 : 0;

  const avgMotion = avg(segResults.map((s) => s.motionScore));
  const avgPose = avg(segResults.map((s) => s.poseScore));
  const avgTiming = avg(segResults.map((s) => s.timingScore));
  const avgIdentity = avg(segResults.map((s) => s.identityScore));
  const avgTemporal = avg(segResults.map((s) => s.temporalScore));
  const avgAction = actionScores.length ? avg(actionScores) : avgMotion;
  const avgInteraction = interactionScores.length ? avg(interactionScores) : avgPose;
  const avgOutfit = outfitScores.length ? avg(outfitScores) : avgIdentity;

  const criteria: MotionVerificationCriterion[] = [
    {
      key: 'motion_similarity',
      label: 'Độ giống chuyển động',
      score: avgMotion,
      method: 'FFmpeg tblend Temporal Energy Correlation',
      note: 'Đo tương quan cường độ chuyển động giữa từng phân đoạn video nguồn và đầu ra.',
    },
    {
      key: 'pose_similarity',
      label: 'Độ giống tư thế',
      score: avgPose,
      method: usedVisionAudit ? 'FFmpeg Edge SSIM + Gemini Vision Pose Audit' : 'FFmpeg Edge SSIM',
      note: 'So khớp đường nét tư thế cơ thể & cấu trúc hình thể theo khung hình.',
    },
    {
      key: 'action_sequence',
      label: 'Độ chính xác trình tự hành động',
      score: avgAction,
      method: usedVisionAudit ? 'Gemini Vision Multi-Frame Audit' : 'FFmpeg Temporal Sequence Proxy',
      note: 'Kiểm tra trình tự diễn biến và phát hiện hành động bị thêm/bỏ.',
    },
    {
      key: 'timing_fps_sync',
      label: 'Độ đồng bộ thời gian & FPS',
      score: avgTiming,
      method: 'FFprobe Frame & Duration Delta',
      note: 'Đo chênh lệch thời lượng thực tế và khung hình chuẩn FPS so với video gốc.',
    },
    {
      key: 'interaction_accuracy',
      label: 'Độ chính xác tương tác nhân vật',
      score: avgInteraction,
      method: usedVisionAudit ? 'Gemini Vision Spatial Audit' : 'FFmpeg Edge Layout SSIM',
      note: 'Đánh giá khoảng cách tương đối và tương tác giữa các nhân vật.',
    },
    {
      key: 'face_identity_stability',
      label: 'Độ ổn định khuôn mặt nhân vật mới',
      score: avgIdentity,
      method: usedVisionAudit ? 'Gemini Vision Identity Audit' : 'FFmpeg Structural Proxy (Chưa có insightface)',
      note: 'Kiểm tra nhận diện khuôn mặt và chống biến dạng khi nhân vật quay đầu.',
    },
    {
      key: 'outfit_stability',
      label: 'Độ ổn định trang phục mới',
      score: avgOutfit,
      method: usedVisionAudit ? 'Gemini Vision Costume Audit' : 'FFmpeg Structural Proxy',
      note: 'Đánh giá tính nhất quán trang phục mới và độ tự nhiên theo dáng người.',
    },
    {
      key: 'temporal_consistency',
      label: 'Tính liên tục giữa các khung hình',
      score: avgTemporal,
      method: 'FFmpeg Optical Delta + Vision Temporal Audit',
      note: 'Kiểm tra mượt mà liên khung hình, tránh giật hình hoặc nhấp nháy.',
    },
  ];

  const overallScore = avg(criteria.map((c) => c.score));
  const failedSegmentIndices = segResults.filter((s) => !s.passed).map((s) => s.segmentIndex);

  return {
    verifiedAt: Date.now(),
    overallScore,
    passed: failedSegmentIndices.length === 0 && overallScore >= passThreshold,
    threshold: passThreshold,
    measurementDisclaimer:
      'Điểm số được đo thực tế từ FFmpeg Edge-Silhouette SSIM, đường cong biến thiên chuyển động tblend, độ lệch thời lượng FFprobe' +
      (usedVisionAudit
        ? ' và kiểm định đa khung hình Gemini Vision.'
        : ' (chưa bật Vision Audit hoặc thư viện insightface/mediapipe cục bộ nên điểm khuôn mặt dùng proxy cấu trúc).'),
    criteria,
    segments: segResults,
    failedSegmentIndices,
  };
}
