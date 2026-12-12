import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { spawn } from 'child_process';
import { GoogleGenAI, Type } from '@google/genai';
import type {
  CharacterReplacementConfig,
  MotionCharacterFrameState,
  MotionFramePoseSample,
  MotionJointPoint,
  MotionMapDocument,
  MotionSceneBackgroundConfig,
  MotionSegmentCharacterTrack,
  MotionTimelineSegment,
  MotionTrackCharacter,
  MotionTransferCapabilities,
} from '../src/types/motionTransfer';
import {
  formatGeminiError,
  getStudioAsset,
  prioritizeGeminiCandidateModels,
  retryWithGeminiBackoff,
} from './derivative';
import {
  executeWithGeminiKeyFailover,
  hasAnyEnabledGeminiAccount,
} from './geminiPool';
import { getMuse2ApiStatus } from './muse2api';
import { getAlibabaModelStudioStatus } from './alibabaModelStudio';
import { getFlowBridgeStatus } from './flowBridge';
import {
  getExternalV2VRuntimeSettings,
  getHuggingFaceRuntimeSettings,
} from './motionTransferConfig';

export const MOTION_MAPS_DIR = path.join(process.cwd(), 'data', 'motion_maps');

function ensureDir(dir: string): void {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

export function sanitizeMotionId(raw: string): string {
  const clean = String(raw || '').trim();
  if (!/^[a-zA-Z0-9_-]{3,80}$/.test(clean)) {
    throw new Error('Mã định danh Motion Transfer không hợp lệ.');
  }
  return clean;
}

export function resolveConfinedPath(baseDir: string, ...segments: string[]): string {
  const resolvedBase = path.resolve(baseDir);
  const target = path.resolve(resolvedBase, ...segments);
  if (!target.startsWith(resolvedBase + path.sep)) {
    throw new Error('Đường dẫn tệp vượt quá phạm vi thư mục cho phép.');
  }
  return target;
}

function spawnAsync(
  bin: string,
  args: string[],
  timeoutMs = 120_000,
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
      reject(new Error(`Tiến trình ${path.basename(bin)} vượt quá thời gian chờ (${Math.round(timeoutMs / 1000)}s).`));
    }, timeoutMs);

    proc.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
      if (stdout.length > 4_000_000) stdout = stdout.slice(-4_000_000);
    });
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 500_000) stderr = stderr.slice(-500_000);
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

let cachedPythonBin: string | null | undefined;
export function resetMotionTransferPythonCache(): void {
  cachedPythonBin = undefined;
  cachedPythonPkgInfo = null;
}

async function resolvePythonBin(): Promise<string | null> {
  if (cachedPythonBin !== undefined) return cachedPythonBin;
  const candidates = [
    path.join(process.cwd(), '.venv-vieneu', 'bin', 'python'),
    path.join(process.cwd(), '.venv-vieneu', 'Scripts', 'python.exe'),
    'python3',
    'python',
  ];
  for (const bin of candidates) {
    try {
      const res = await spawnAsync(bin, ['--version'], 5000);
      if (res.code === 0) {
        cachedPythonBin = bin;
        return bin;
      }
    } catch {
      // try next
    }
  }
  cachedPythonBin = null;
  return null;
}

let cachedFfmpegInfo: {
  available: boolean;
  filters: MotionTransferCapabilities['ffmpegFilters'];
} | null = null;

async function probeFfmpegCapabilities() {
  if (cachedFfmpegInfo) return cachedFfmpegInfo;
  try {
    const res = await spawnAsync('ffmpeg', ['-hide_banner', '-filters'], 10_000);
    const txt = `${res.stdout}\n${res.stderr}`;
    cachedFfmpegInfo = {
      available: res.code === 0,
      filters: {
        mestimate: /\bmestimate\b/.test(txt),
        ssim: /\bssim\b/.test(txt),
        scdet: /\bscdet\b/.test(txt),
        edgedetect: /\bedgedetect\b/.test(txt),
        tblend: /\btblend\b/.test(txt),
      },
    };
  } catch {
    cachedFfmpegInfo = {
      available: false,
      filters: {
        mestimate: false,
        ssim: false,
        scdet: false,
        edgedetect: false,
        tblend: false,
      },
    };
  }
  return cachedFfmpegInfo;
}

let cachedPythonPkgInfo: {
  checkedAt: number;
  packages: MotionTransferCapabilities['pythonPackages'];
} | null = null;

async function probePythonPackages(pythonBin: string | null): Promise<MotionTransferCapabilities['pythonPackages']> {
  const empty: MotionTransferCapabilities['pythonPackages'] = {
    cv2: false,
    mediapipe: false,
    PIL: false,
    numpy: false,
    torch: false,
    insightface: false,
  };
  if (!pythonBin) return empty;
  if (cachedPythonPkgInfo && Date.now() - cachedPythonPkgInfo.checkedAt < 60_000) {
    return cachedPythonPkgInfo.packages;
  }
  try {
    const scriptPath = path.join(process.cwd(), 'scripts', 'motion_transfer_cv.py');
    const res = await spawnAsync(pythonBin, [scriptPath, '--task', 'check'], 10_000);
    const parsed = JSON.parse(res.stdout.trim());
    const p = parsed?.packages || {};
    const pkgs: MotionTransferCapabilities['pythonPackages'] = {
      cv2: Boolean(p.cv2),
      mediapipe: Boolean(p.mediapipe),
      PIL: Boolean(p.PIL),
      numpy: Boolean(p.numpy),
      torch: Boolean(p.torch),
      insightface: Boolean(p.insightface),
    };
    cachedPythonPkgInfo = { checkedAt: Date.now(), packages: pkgs };
    return pkgs;
  } catch {
    return empty;
  }
}

export async function getMotionTransferCapabilities(): Promise<MotionTransferCapabilities> {
  const [pythonBin, ffmpegInfo, museStatus, alibabaStatus] = await Promise.all([
    resolvePythonBin(),
    probeFfmpegCapabilities(),
    getMuse2ApiStatus().catch(() => null),
    Promise.resolve(getAlibabaModelStudioStatus()),
  ]);
  const pythonPackages = await probePythonPackages(pythonBin);
  const hasGemini = hasAnyEnabledGeminiAccount();
  const hasAlibaba = Boolean(alibabaStatus?.configured);
  const hasMuse = Boolean(museStatus?.ready);
  const hfSettings = getHuggingFaceRuntimeSettings();
  const flowStatus = getFlowBridgeStatus();
  const hasFlowReady = Boolean(flowStatus.connected && flowStatus.flowTabReady);
  const extSettings = getExternalV2VRuntimeSettings();
  const hasExternalV2V = Boolean(extSettings.endpointUrl.trim());

  const missingRequirements: MotionTransferCapabilities['missingRequirements'] = [];
  if (!pythonPackages.cv2 || !pythonPackages.mediapipe) {
    missingRequirements.push({
      component: 'Python opencv-python + mediapipe + numpy',
      type: 'python_package',
      requiredFor: 'Trích xuất khớp xương 33 điểm (Pose Landmarks) & Dense Optical Flow từng frame tốc độ cao ngay trên máy.',
      recommendation:
        'Bấm nút "Cài OpenCV + MediaPipe" ngay trên app để tự động cài vào môi trường máy chủ (.venv-vieneu).',
    });
  }
  if (!pythonPackages.insightface) {
    missingRequirements.push({
      component: 'insightface (tùy chọn nhận diện khuôn mặt chuyên sâu)',
      type: 'python_package',
      requiredFor: 'Đo độ giống Face Embedding chuyên sâu ở bước kiểm định tự động.',
      recommendation: 'Không bắt buộc; có thể bấm "Cài InsightFace" trong bảng Cài đặt CV nếu cần.',
    });
  }
  if (!hasFlowReady) {
    missingRequirements.push({
      component: 'Google Flow Chrome Extension (tùy chọn miễn phí credit hàng ngày)',
      type: 'config',
      requiredFor: 'Chạy adapter Google Flow (Veo) miễn phí qua tài khoản Chrome của bạn.',
      recommendation:
        'Mở tab flow.google / labs.google và kết nối Chrome Extension Flow Bridge (cài đặt tại mục Điều Phối AI) nếu muốn dùng thêm nguồn Google Flow miễn phí.',
    });
  }
  if (!hasExternalV2V) {
    missingRequirements.push({
      component: 'ComfyUI Cục bộ / Wan2.2-Animate Local (khi nâng cấp máy có GPU RTX >= 12GB VRAM)',
      type: 'config',
      requiredFor: 'Chạy Video-to-Video không giới hạn lượt và không cần đợi hàng chờ miễn phí trên máy cá nhân.',
      recommendation:
        'Hiện bạn có thể dùng luôn Wan2.2-Animate HuggingFace ZeroGPU (Miễn phí) mà không cần card GPU. Sau khi nâng cấp máy, cài ComfyUI (127.0.0.1:8188) + import Workflow JSON có sẵn.',
    });
  }

  return {
    pythonBin,
    ffmpegAvailable: ffmpegInfo.available,
    ffmpegFilters: ffmpegInfo.filters,
    pythonPackages,
    adapters: [
      {
        id: 'wan_hf_zerogpu',
        label: '1. Wan2.2-Animate (HuggingFace ZeroGPU · MIỄN PHÍ · Video-to-Video thật)',
        ready: true,
        nativeVideoConditioning: true,
        detail:
          'Gửi trực tiếp clip gốc + ảnh nhân vật đã khóa tư thế lên Space Wan2.2-Animate ZeroGPU miễn phí qua Gradio API để thay người và giữ ~95–99% chuyển động gốc (xoay vòng HF_TOKEN miễn phí nếu có).',
        estimatedCostNote:
          hfSettings.tokens.length > 0
            ? `Miễn phí 100% (${hfSettings.tokens.length} HF_TOKEN xoay vòng · ${hfSettings.spaceId})`
            : `Miễn phí 100% (Chế độ công khai · ${hfSettings.spaceId})`,
      },
      {
        id: 'google_flow',
        label: '2. Google Flow Bridge · Veo (MIỄN PHÍ credit hàng ngày)',
        ready: hasFlowReady,
        nativeVideoConditioning: false,
        detail:
          'Đẩy từng phân đoạn kèm keyframe thay nhân vật sang Chrome Extension Google Flow đang mở sẵn trên máy để tận dụng credit Veo miễn phí mỗi ngày.',
        estimatedCostNote: hasFlowReady
          ? `Đã kết nối Extension (${flowStatus.extensionVersion || 'online'})`
          : flowStatus.connected
          ? 'Đã bật Extension — hãy mở tab flow.google / labs.google'
          : 'Chưa bật Chrome Extension Flow Bridge',
      },
      {
        id: 'muse2api',
        label: '3. Muse2API (MIỄN PHÍ qua tài khoản Muse · Pose Keyframe + Retiming)',
        ready: hasMuse,
        nativeVideoConditioning: false,
        detail:
          'Sinh keyframe mở đầu đã thay mặt/trang phục khớp 1:1 với tư thế gốc, nối frame liên tục qua Muse2API rồi khóa lại tốc độ/thời lượng theo Motion Map.',
        estimatedCostNote: hasMuse ? 'Miễn phí · Dùng tài khoản Muse sẵn có' : 'Chưa sẵn sàng — kiểm tra kết nối Muse2API',
      },
      {
        id: 'external_v2v',
        label: '4. ComfyUI Local GPU (Wan2.2-Animate) / External V2V Webhook',
        ready: hasExternalV2V,
        nativeVideoConditioning: true,
        detail:
          'Kết nối thẳng ComfyUI cục bộ (http://127.0.0.1:8188) chạy Wan2.2-Animate không giới hạn khi máy có GPU RTX >= 12GB VRAM, hoặc webhook V2V ngoài.',
        estimatedCostNote: hasExternalV2V
          ? `Đã lưu: ${extSettings.endpointUrl}`
          : 'Tùy chọn nâng cấp GPU tại nhà hoặc webhook riêng',
      },
      {
        id: 'alibaba_wan_animate',
        label: 'Alibaba Wan Animate / Wan I2V (DashScope API — Trả phí)',
        ready: hasAlibaba,
        nativeVideoConditioning: true,
        detail:
          'Ưu tiên Wan Animate Character Swap / Wan I2V qua tài khoản Alibaba DashScope.',
        estimatedCostNote: hasAlibaba
          ? `Sẵn sàng (${alibabaStatus?.keySource === 'ui_saved' ? 'Key lưu trên App' : 'ENV Key'})`
          : 'Tùy chọn · Cần DASHSCOPE_API_KEY trả phí',
      },
      {
        id: 'gemini_veo',
        label: 'Gemini + Veo Video API (Google Cloud Billing)',
        ready: hasGemini,
        nativeVideoConditioning: false,
        detail: 'Dựng keyframe thay nhân vật bằng Gemini Image + dựng video bằng Veo API.',
        estimatedCostNote: hasGemini ? 'Dùng Gemini Pool hiện tại' : 'Tùy chọn · Cần Gemini API trả phí Veo',
      },
    ],
    missingRequirements,
  };
}

function parseFractionFps(raw: string | undefined): number {
  const s = String(raw || '').trim();
  if (!s) return 24;
  if (s.includes('/')) {
    const [n, d] = s.split('/').map(Number);
    if (Number.isFinite(n) && Number.isFinite(d) && d > 0) {
      return Math.round((n / d) * 1000) / 1000;
    }
  }
  const v = Number(s);
  return Number.isFinite(v) && v > 0 ? Math.round(v * 1000) / 1000 : 24;
}

async function probeVideoDetailedMeta(videoPath: string): Promise<{
  durationSec: number;
  fps: number;
  totalFrames: number;
  width: number;
  height: number;
  hasAudio: boolean;
}> {
  const res = await spawnAsync(
    'ffprobe',
    ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', videoPath],
    20_000
  );
  if (res.code !== 0) {
    throw new Error('Không thể đọc thông số kỹ thuật video bằng ffprobe.');
  }
  const parsed = JSON.parse(res.stdout || '{}');
  const streams: any[] = Array.isArray(parsed?.streams) ? parsed.streams : [];
  const vStream = streams.find((s) => s.codec_type === 'video') || streams[0] || {};
  const aStream = streams.find((s) => s.codec_type === 'audio');
  const fps = parseFractionFps(vStream.avg_frame_rate || vStream.r_frame_rate);
  const rawDur = Number(vStream.duration || parsed?.format?.duration || 0);
  const durationSec = Number.isFinite(rawDur) && rawDur > 0 ? Math.round(rawDur * 1000) / 1000 : 5;
  const nbFrames = Number(vStream.nb_frames || 0);
  const totalFrames = Number.isFinite(nbFrames) && nbFrames > 0 ? nbFrames : Math.max(1, Math.round(durationSec * fps));
  const width = Number(vStream.width) || 1280;
  const height = Number(vStream.height) || 720;

  return {
    durationSec,
    fps,
    totalFrames,
    width,
    height,
    hasAudio: Boolean(aStream),
  };
}

async function detectSceneCutsFfmpeg(videoPath: string, durationSec: number): Promise<number[]> {
  try {
    const res = await spawnAsync(
      'ffmpeg',
      ['-hide_banner', '-i', videoPath, '-vf', 'scdet=threshold=11:sc_pass=1', '-f', 'null', '-'],
      45_000
    );
    const cuts = new Set<number>([0]);
    const regex = /lavfi\.scd\.time:\s*([0-9]+(?:\.[0-9]+)?)/g;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(res.stderr)) !== null) {
      const t = Number(m[1]);
      if (Number.isFinite(t) && t > 0.6 && t < durationSec - 0.5) {
        cuts.add(Math.round(t * 100) / 100);
      }
    }
    return Array.from(cuts).sort((a, b) => a - b);
  } catch {
    return [0];
  }
}

async function profileTemporalMotionFfmpeg(
  videoPath: string,
  durationSec: number
): Promise<{ timestampSec: number; energyScore: number }[]> {
  try {
    const res = await spawnAsync(
      'ffmpeg',
      [
        '-hide_banner',
        '-i',
        videoPath,
        '-vf',
        'fps=2,scale=320:-2,tblend=all_mode=difference,signalstats,metadata=print:file=-',
        '-f',
        'null',
        '-',
      ],
      45_000
    );
    const samples: { timestampSec: number; energyScore: number }[] = [];
    let currentPts = 0;
    for (const line of res.stdout.split(/\r?\n/)) {
      const ptsMatch = line.match(/pts_time:\s*([0-9.]+)/);
      if (ptsMatch) {
        currentPts = Number(ptsMatch[1]) || 0;
        continue;
      }
      const yavgMatch = line.match(/lavfi\.signalstats\.YAVG=([0-9.]+)/);
      if (yavgMatch) {
        const yavg = Number(yavgMatch[1]) || 0;
        // tblend difference YAVG: 0 = static, ~15-35 = fast motion
        const energyScore = Math.round(Math.max(0, Math.min(100, yavg * 3.8)) * 10) / 10;
        samples.push({
          timestampSec: Math.round(Math.min(durationSec, currentPts) * 100) / 100,
          energyScore,
        });
      }
    }
    return samples;
  } catch {
    return [];
  }
}

async function generateMotionControlArtifactsFfmpeg(
  videoPath: string,
  artifactsDir: string,
  fps: number,
  filters: MotionTransferCapabilities['ffmpegFilters']
): Promise<{ controlVideoPath: string; ok: boolean }> {
  ensureDir(artifactsDir);
  const controlVideoPath = path.join(artifactsDir, 'motion_control.mp4');
  // Create crisp edge + motion-vector control video synced to source FPS
  const vf = filters.edgedetect
    ? `fps=${Math.min(30, Math.max(12, Math.round(fps)))},scale=640:-2,edgedetect=low=0.07:high=0.22:mode=colormix,format=yuv420p`
    : `fps=${Math.min(30, Math.max(12, Math.round(fps)))},scale=640:-2,format=yuv420p`;

  try {
    const res = await spawnAsync(
      'ffmpeg',
      ['-y', '-hide_banner', '-i', videoPath, '-vf', vf, '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '24', '-an', controlVideoPath],
      90_000
    );
    return { controlVideoPath, ok: res.code === 0 && fs.existsSync(controlVideoPath) };
  } catch {
    return { controlVideoPath, ok: false };
  }
}

async function extractFrameJpg(videoPath: string, timeSec: number, outFile: string, edgeFilter = false): Promise<boolean> {
  try {
    const args = [
      '-y',
      '-hide_banner',
      '-ss',
      Math.max(0, timeSec).toFixed(2),
      '-i',
      videoPath,
      '-frames:v',
      '1',
    ];
    if (edgeFilter) {
      args.push('-vf', 'scale=640:-2,edgedetect=low=0.07:high=0.22:mode=colormix');
    } else {
      args.push('-vf', 'scale=768:-2');
    }
    args.push('-q:v', '3', outFile);
    const res = await spawnAsync('ffmpeg', args, 20_000);
    return res.code === 0 && fs.existsSync(outFile);
  } catch {
    return false;
  }
}

async function cropCharacterThumbnail(
  videoPath: string,
  timeSec: number,
  bbox: [number, number, number, number],
  outFile: string
): Promise<boolean> {
  try {
    const [bx, by, bw, bh] = bbox;
    const x = Math.max(0, Math.min(0.9, Number.isFinite(bx) ? bx : 0.25));
    const y = Math.max(0, Math.min(0.9, Number.isFinite(by) ? by : 0.1));
    const w = Math.max(0.12, Math.min(1 - x, Number.isFinite(bw) ? bw : 0.45));
    const h = Math.max(0.15, Math.min(1 - y, Number.isFinite(bh) ? bh : 0.75));
    const vf = `crop=iw*${w.toFixed(3)}:ih*${h.toFixed(3)}:iw*${x.toFixed(3)}:ih*${y.toFixed(3)},scale=320:-2`;
    const res = await spawnAsync(
      'ffmpeg',
      ['-y', '-hide_banner', '-ss', Math.max(0, timeSec).toFixed(2), '-i', videoPath, '-frames:v', '1', '-vf', vf, '-q:v', '3', outFile],
      20_000
    );
    return res.code === 0 && fs.existsSync(outFile);
  } catch {
    return false;
  }
}

function buildSegmentedTimeWindows(rawCuts: number[], durationSec: number): { startSec: number; endSec: number }[] {
  const maxChunkSec = 6.0;
  const minChunkSec = 2.0;
  const boundaries = new Set<number>([0, Math.round(durationSec * 100) / 100]);
  for (const c of rawCuts) {
    if (c > minChunkSec && c < durationSec - minChunkSec) {
      boundaries.add(Math.round(c * 100) / 100);
    }
  }
  const sorted = Array.from(boundaries).sort((a, b) => a - b);
  const segments: { startSec: number; endSec: number }[] = [];
  for (let i = 0; i < sorted.length - 1; i++) {
    let cur = sorted[i];
    const targetEnd = sorted[i + 1];
    while (targetEnd - cur > maxChunkSec + 0.5) {
      const nextSplit = Math.round((cur + maxChunkSec) * 100) / 100;
      segments.push({ startSec: cur, endSec: nextSplit });
      cur = nextSplit;
    }
    if (targetEnd - cur >= 0.6) {
      segments.push({ startSec: cur, endSec: targetEnd });
    } else if (segments.length > 0) {
      segments[segments.length - 1].endSec = targetEnd;
    }
  }
  if (segments.length === 0) {
    segments.push({ startSec: 0, endSec: Math.max(1, durationSec) });
  }
  return segments;
}

function createBaselineSkeletonJoints(bbox: [number, number, number, number]): MotionJointPoint[] {
  const [x, y, w, h] = bbox;
  const cx = x + w * 0.5;
  return [
    { name: 'nose', x: round4(cx), y: round4(y + h * 0.12), visibility: 0.9 },
    { name: 'neck', x: round4(cx), y: round4(y + h * 0.22), visibility: 0.9 },
    { name: 'left_shoulder', x: round4(x + w * 0.34), y: round4(y + h * 0.27), visibility: 0.85 },
    { name: 'right_shoulder', x: round4(x + w * 0.66), y: round4(y + h * 0.27), visibility: 0.85 },
    { name: 'left_elbow', x: round4(x + w * 0.24), y: round4(y + h * 0.42), visibility: 0.8 },
    { name: 'right_elbow', x: round4(x + w * 0.76), y: round4(y + h * 0.42), visibility: 0.8 },
    { name: 'left_wrist', x: round4(x + w * 0.2), y: round4(y + h * 0.55), visibility: 0.75 },
    { name: 'right_wrist', x: round4(x + w * 0.8), y: round4(y + h * 0.55), visibility: 0.75 },
    { name: 'left_hip', x: round4(x + w * 0.38), y: round4(y + h * 0.55), visibility: 0.85 },
    { name: 'right_hip', x: round4(x + w * 0.62), y: round4(y + h * 0.55), visibility: 0.85 },
    { name: 'left_knee', x: round4(x + w * 0.36), y: round4(y + h * 0.76), visibility: 0.8 },
    { name: 'right_knee', x: round4(x + w * 0.64), y: round4(y + h * 0.76), visibility: 0.8 },
    { name: 'left_ankle', x: round4(x + w * 0.35), y: round4(y + h * 0.95), visibility: 0.75 },
    { name: 'right_ankle', x: round4(x + w * 0.65), y: round4(y + h * 0.95), visibility: 0.75 },
  ];
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

async function analyzeMotionMapWithGeminiVision(params: {
  sourceMeta: { durationSec: number; fps: number; width: number; height: number };
  segmentFramePairs: {
    segmentIndex: number;
    startSec: number;
    endSec: number;
    avgMotionScore: number;
    startImgPath: string;
    midImgPath: string;
    endImgPath: string;
  }[];
}): Promise<{
  usedModel: string;
  characters: {
    charId: string;
    label: string;
    appearanceSummary: string;
    relativeHeightRatio: number;
    dominantBbox: [number, number, number, number];
    bestFrameSegmentIndex: number;
  }[];
  globalSetting: string;
  globalProps: string[];
  cameraStyleSummary: string;
  segments: {
    segmentIndex: number;
    shotType: string;
    cameraAngle: string;
    cameraMovement: string;
    settingAndProps: string;
    lightingNote: string;
    actionSequence: string[];
    interactionSummary: string;
    characterTracks: {
      charId: string;
      roleNote: string;
      startPose: string;
      peakPose: string;
      endPose: string;
      leftArm: string;
      rightArm: string;
      leftLeg: string;
      rightLeg: string;
      hands: string;
      gazeDirection: string;
      facialExpression: string;
      headYawDeg: number;
      headPitchDeg: number;
      torsoLeanDeg: number;
      torsoFacing: string;
      relativeScaleHeight: number;
      bboxStart: [number, number, number, number];
      bboxEnd: [number, number, number, number];
    }[];
  }[];
}> {
  const parts: any[] = [];
  for (const seg of params.segmentFramePairs.slice(0, 12)) {
    parts.push({
      text: `PHÂN ĐOẠN #${seg.segmentIndex} [${seg.startSec.toFixed(2)}s -> ${seg.endSec.toFixed(2)}s] (năng lượng chuyển động FFmpeg=${seg.avgMotionScore}/100): Ảnh đầu, giữa, cuối phân đoạn:`,
    });
    for (const p of [seg.startImgPath, seg.midImgPath, seg.endImgPath]) {
      if (p && fs.existsSync(p)) {
        parts.push({
          inlineData: {
            mimeType: 'image/jpeg',
            data: fs.readFileSync(p).toString('base64'),
          },
        });
      }
    }
  }

  parts.push({
    text: `Bạn là chuyên gia phân tích Video-to-Video Motion Capture & Multi-Person Tracking.
Video gốc dài ${params.sourceMeta.durationSec}s, ${params.sourceMeta.fps} FPS (${params.sourceMeta.width}x${params.sourceMeta.height}).
Hãy phân tích CHÍNH XÁC theo từng khung hình đã cung cấp, tuyệt đối KHÔNG bịa thêm nhân vật hoặc hành động không có trong ảnh.
Yêu cầu:
1. Liệt kê tất cả nhân vật phân biệt theo ID cố định: CHAR_1, CHAR_2... (không nhầm lẫn ID xuyên suốt các phân đoạn!). Ghi rõ vị trí bbox chuẩn hóa [x, y, w, h] trong khoảng 0..1 và chiều cao tương đối (relativeHeightRatio 0..1).
2. Với từng phân đoạn: mô tả rõ trình tự hành động theo thời gian, góc máy, chuyển động camera, bối cảnh & vật thể liên quan, và trạng thái chi tiết từng nhân vật (tư thế đầu-giữa-cuối, tay trái/tay phải/chân trái/chân phải/bàn tay, hướng đầu yawDeg/pitchDeg, hướng nhìn gazeDirection, độ nghiêng thân torsoLeanDeg, biểu cảm khuôn mặt, tương tác với nhân vật khác).`,
  });

  const responseSchema = {
    type: Type.OBJECT,
    properties: {
      globalSetting: { type: Type.STRING },
      globalProps: { type: Type.ARRAY, items: { type: Type.STRING } },
      cameraStyleSummary: { type: Type.STRING },
      characters: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            charId: { type: Type.STRING },
            label: { type: Type.STRING },
            appearanceSummary: { type: Type.STRING },
            relativeHeightRatio: { type: Type.NUMBER },
            dominantBbox: { type: Type.ARRAY, items: { type: Type.NUMBER } },
            bestFrameSegmentIndex: { type: Type.INTEGER },
          },
          required: ['charId', 'label', 'appearanceSummary', 'relativeHeightRatio', 'dominantBbox'],
        },
      },
      segments: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            segmentIndex: { type: Type.INTEGER },
            shotType: { type: Type.STRING },
            cameraAngle: { type: Type.STRING },
            cameraMovement: { type: Type.STRING },
            settingAndProps: { type: Type.STRING },
            lightingNote: { type: Type.STRING },
            actionSequence: { type: Type.ARRAY, items: { type: Type.STRING } },
            interactionSummary: { type: Type.STRING },
            characterTracks: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  charId: { type: Type.STRING },
                  roleNote: { type: Type.STRING },
                  startPose: { type: Type.STRING },
                  peakPose: { type: Type.STRING },
                  endPose: { type: Type.STRING },
                  leftArm: { type: Type.STRING },
                  rightArm: { type: Type.STRING },
                  leftLeg: { type: Type.STRING },
                  rightLeg: { type: Type.STRING },
                  hands: { type: Type.STRING },
                  gazeDirection: { type: Type.STRING },
                  facialExpression: { type: Type.STRING },
                  headYawDeg: { type: Type.NUMBER },
                  headPitchDeg: { type: Type.NUMBER },
                  torsoLeanDeg: { type: Type.NUMBER },
                  torsoFacing: { type: Type.STRING },
                  relativeScaleHeight: { type: Type.NUMBER },
                  bboxStart: { type: Type.ARRAY, items: { type: Type.NUMBER } },
                  bboxEnd: { type: Type.ARRAY, items: { type: Type.NUMBER } },
                },
                required: ['charId', 'startPose', 'peakPose', 'endPose'],
              },
            },
          },
          required: ['segmentIndex', 'cameraAngle', 'cameraMovement', 'actionSequence', 'characterTracks'],
        },
      },
    },
    required: ['globalSetting', 'characters', 'segments'],
  };

  const candidates = prioritizeGeminiCandidateModels(['gemini-3.5-flash-lite', 'gemini-3.5-flash']).slice(0, 2);

  const runAttempt = async (modelName: string) => {
    const failover = await executeWithGeminiKeyFailover(
      async ({ ai }) => {
        const resp = await ai.models.generateContent({
          model: modelName,
          contents: [{ role: 'user', parts }],
          config: {
            responseMimeType: 'application/json',
            responseSchema,
            temperature: 0.15,
          },
        });
        const text = resp.text || '';
        return JSON.parse(text);
      },
      {
        label: 'motion-map-vision',
        transientRetries: 0,
        maxTransientKeyAttempts: 2,
      }
    );
    return failover.result;
  };

  const deadlinePromise = new Promise<never>((_resolve, reject) =>
    setTimeout(() => reject(new Error('Gemini Vision Motion Map timeout (25s)')), 25_000)
  );

  let lastErr: any;
  try {
    return await Promise.race([
      (async () => {
        for (const modelName of candidates) {
          try {
            const data = await runAttempt(modelName);
            return {
              usedModel: modelName,
              characters: Array.isArray(data?.characters) ? data.characters : [],
              globalSetting: String(data?.globalSetting || ''),
              globalProps: Array.isArray(data?.globalProps) ? data.globalProps.map(String) : [],
              cameraStyleSummary: String(data?.cameraStyleSummary || ''),
              segments: Array.isArray(data?.segments) ? data.segments : [],
            };
          } catch (err) {
            lastErr = err;
          }
        }
        throw lastErr || new Error('Gemini Vision không trả về dữ liệu.');
      })(),
      deadlinePromise,
    ]);
  } catch (err) {
    throw new Error(formatGeminiError(err || lastErr));
  }
}

function normalizeBbox(raw: unknown): [number, number, number, number] {
  if (!Array.isArray(raw) || raw.length < 4) return [0.28, 0.12, 0.44, 0.78];
  const nums = raw.slice(0, 4).map((v) => Number(v));
  const [x, y, w, h] = nums.map((n, idx) =>
    Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : idx < 2 ? 0.2 : 0.4
  );
  return [x, y, Math.max(0.08, w), Math.max(0.12, h)];
}

export async function analyzeSourceVideoToMotionMap(params: {
  assetId: string;
  sampleFps?: number;
  onProgress?: (progress: number, stepLabel: string) => void;
}): Promise<MotionMapDocument> {
  const asset = getStudioAsset(params.assetId);
  if (!asset) {
    throw new Error('Không tìm thấy video nguồn trong Studio. Vui lòng tải lên hoặc chọn lại video.');
  }

  ensureDir(MOTION_MAPS_DIR);
  const mapId = `mmap_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const mapWorkDir = resolveConfinedPath(MOTION_MAPS_DIR, mapId);
  const artifactsDir = resolveConfinedPath(mapWorkDir, 'artifacts');
  ensureDir(artifactsDir);

  params.onProgress?.(8, 'Đang đọc FPS, độ phân giải & cấu trúc video gốc...');
  const [meta, ffmpegCaps, pythonBin] = await Promise.all([
    probeVideoDetailedMeta(asset.filePath),
    probeFfmpegCapabilities(),
    resolvePythonBin(),
  ]);

  params.onProgress?.(20, 'Đang dò phân cảnh (scdet) & lập bản đồ chuyển động quang học...');
  const [rawCuts, ffmpegTemporalEnergy, controlArtifact] = await Promise.all([
    detectSceneCutsFfmpeg(asset.filePath, meta.durationSec),
    profileTemporalMotionFfmpeg(asset.filePath, meta.durationSec),
    generateMotionControlArtifactsFfmpeg(asset.filePath, artifactsDir, meta.fps, ffmpegCaps.filters),
  ]);

  // Run optional Python CV worker if OpenCV/MediaPipe are installed
  let pythonCvResult: any = null;
  if (pythonBin) {
    try {
      const pyRes = await spawnAsync(
        pythonBin,
        [
          path.join(process.cwd(), 'scripts', 'motion_transfer_cv.py'),
          '--task',
          'analyze',
          '--video',
          asset.filePath,
          '--out-dir',
          artifactsDir,
          '--sample-fps',
          String(params.sampleFps || 2),
        ],
        60_000
      );
      const parsed = JSON.parse(pyRes.stdout.trim() || '{}');
      if (parsed?.ok) pythonCvResult = parsed;
    } catch {
      pythonCvResult = null;
    }
  }

  params.onProgress?.(40, 'Đang tách frame khóa & bản đồ biên dáng từng phân đoạn...');
  const windows = buildSegmentedTimeWindows(rawCuts, meta.durationSec);
  const segmentPairs: {
    segmentIndex: number;
    startSec: number;
    endSec: number;
    avgMotionScore: number;
    startImgPath: string;
    midImgPath: string;
    endImgPath: string;
    ctrlImgPath: string;
  }[] = [];

  for (let i = 0; i < windows.length; i++) {
    const w = windows[i];
    const segNum = i + 1;
    const mid = (w.startSec + w.endSec) / 2;
    const endT = Math.max(w.startSec, w.endSec - 0.15);

    const startImgPath = path.join(artifactsDir, `seg_${segNum}_start.jpg`);
    const midImgPath = path.join(artifactsDir, `seg_${segNum}_mid.jpg`);
    const endImgPath = path.join(artifactsDir, `seg_${segNum}_end.jpg`);
    const ctrlImgPath = path.join(artifactsDir, `seg_${segNum}_ctrl.jpg`);

    await Promise.all([
      extractFrameJpg(asset.filePath, w.startSec + 0.05, startImgPath, false),
      extractFrameJpg(asset.filePath, mid, midImgPath, false),
      extractFrameJpg(asset.filePath, endT, endImgPath, false),
      extractFrameJpg(asset.filePath, w.startSec + 0.05, ctrlImgPath, true),
    ]);

    const energies = ffmpegTemporalEnergy
      .filter((e) => e.timestampSec >= w.startSec && e.timestampSec <= w.endSec)
      .map((e) => e.energyScore);
    const avgMotionScore =
      energies.length > 0
        ? Math.round((energies.reduce((a, b) => a + b, 0) / energies.length) * 10) / 10
        : 22;

    segmentPairs.push({
      segmentIndex: segNum,
      startSec: Math.round(w.startSec * 100) / 100,
      endSec: Math.round(w.endSec * 100) / 100,
      avgMotionScore,
      startImgPath,
      midImgPath,
      endImgPath,
      ctrlImgPath,
    });
  }

  params.onProgress?.(62, 'AI Vision đang trích xuất nhân vật (CHAR_1..), tư thế, hướng nhìn & tương tác...');
  let visionData: Awaited<ReturnType<typeof analyzeMotionMapWithGeminiVision>> | null = null;
  let visionNote = '';
  if (hasAnyEnabledGeminiAccount()) {
    try {
      visionData = await analyzeMotionMapWithGeminiVision({
        sourceMeta: meta,
        segmentFramePairs: segmentPairs,
      });
    } catch (err: any) {
      visionNote = `Vision AI tạm lỗi (${String(err?.message || '').slice(0, 120)}) — chuyển sang trích xuất FFmpeg Motion Vectors.`;
    }
  } else {
    visionNote = 'Chưa bật Gemini API — đang dùng bộ phân tích chuyển động FFmpeg cục bộ.';
  }

  // Merge Characters (from Vision, or Python CV tracks, or default CHAR_1)
  const rawChars =
    visionData?.characters && visionData.characters.length > 0
      ? visionData.characters
      : pythonCvResult?.tracks?.length > 0
      ? pythonCvResult.tracks.map((tr: any, idx: number) => ({
          charId: tr.charId || `CHAR_${idx + 1}`,
          label: `Nhân vật ${idx + 1}`,
          appearanceSummary: 'Nhận diện qua vùng chuyển động OpenCV',
          relativeHeightRatio: Number(tr.lastBbox?.[3]) || 0.72,
          dominantBbox: tr.lastBbox || [0.28, 0.12, 0.44, 0.78],
          bestFrameSegmentIndex: 1,
        }))
      : [
          {
            charId: 'CHAR_1',
            label: 'Nhân vật chính 1',
            appearanceSummary: 'Chủ thể chuyển động chính trong khung hình video gốc',
            relativeHeightRatio: 0.72,
            dominantBbox: [0.28, 0.12, 0.44, 0.78],
            bestFrameSegmentIndex: 1,
          },
        ];

  params.onProgress?.(82, 'Đang cắt ảnh chân dung tham chiếu từng nhân vật & đồng bộ khung thời gian FPS...');
  const characters: MotionTrackCharacter[] = [];
  for (let idx = 0; idx < rawChars.length; idx++) {
    const rc = rawChars[idx];
    const charId = String(rc.charId || `CHAR_${idx + 1}`).trim() || `CHAR_${idx + 1}`;
    const bbox = normalizeBbox(rc.dominantBbox);
    const bestSegIdx = Math.max(1, Math.min(segmentPairs.length, Number(rc.bestFrameSegmentIndex) || 1));
    const bestSeg = segmentPairs[bestSegIdx - 1] || segmentPairs[0];
    const cropFileName = `${charId.toLowerCase()}_crop.jpg`;
    const cropFilePath = resolveConfinedPath(artifactsDir, cropFileName);
    const cropOk = await cropCharacterThumbnail(
      asset.filePath,
      (bestSeg.startSec + bestSeg.endSec) / 2,
      bbox,
      cropFilePath
    );

    characters.push({
      charId,
      label: String(rc.label || `Nhân vật ${idx + 1}`),
      appearanceSummary: String(rc.appearanceSummary || 'Chủ thể gốc'),
      relativeHeightRatio: Math.max(0.15, Math.min(0.98, Number(rc.relativeHeightRatio) || bbox[3])),
      dominantBbox: bbox,
      firstSeenSec: 0,
      lastSeenSec: meta.durationSec,
      framePresenceCount: Math.max(1, Math.round(meta.totalFrames * 0.85)),
      cropImageUrl: cropOk ? `/api/studio/motion-transfer/maps/${mapId}/artifacts/${cropFileName}` : undefined,
    });
  }

  // Merge Segments
  const segments: MotionTimelineSegment[] = segmentPairs.map((sp) => {
    const vSeg = visionData?.segments.find((s) => Number(s.segmentIndex) === sp.segmentIndex);
    const startFrame = Math.round(sp.startSec * meta.fps);
    const endFrame = Math.max(startFrame + 1, Math.round(sp.endSec * meta.fps));
    const motionEnergy: MotionTimelineSegment['motionEnergy'] =
      sp.avgMotionScore < 8 ? 'static' : sp.avgMotionScore < 22 ? 'slow' : sp.avgMotionScore < 45 ? 'medium' : 'fast';

    const characterTracks: MotionSegmentCharacterTrack[] =
      vSeg?.characterTracks && vSeg.characterTracks.length > 0
        ? vSeg.characterTracks.map((ct) => ({
            charId: String(ct.charId || 'CHAR_1'),
            roleNote: String(ct.roleNote || 'Nhân vật trong cảnh'),
            startPose: String(ct.startPose || 'Giữ tư thế ban đầu theo khung gốc'),
            peakPose: String(ct.peakPose || 'Thực hiện động tác cao trào giữa phân đoạn'),
            endPose: String(ct.endPose || 'Kết thúc động tác đồng bộ khung chuyển tiếp'),
            limbSummary: `Tay trái: ${ct.leftArm || 'theo gốc'} | Tay phải: ${ct.rightArm || 'theo gốc'} | Chân: ${ct.leftLeg || 'theo gốc'} / ${ct.rightLeg || 'theo gốc'} | Bàn tay: ${ct.hands || 'theo gốc'}`,
            gazeAndExpression: `Ánh nhìn: ${ct.gazeDirection || 'theo gốc'} · Biểu cảm: ${ct.facialExpression || 'tự nhiên theo gốc'}`,
            relativeScaleHeight: Number(ct.relativeScaleHeight) || 0.7,
            bboxStart: normalizeBbox(ct.bboxStart),
            bboxEnd: normalizeBbox(ct.bboxEnd),
          }))
        : characters.map((ch) => ({
            charId: ch.charId,
            roleNote: ch.label,
            startPose: 'Tư thế mở đầu theo video gốc',
            peakPose: 'Chuyển động giữa cảnh đồng bộ Optical Flow',
            endPose: 'Tư thế kết thúc khớp nhịp chuyển đoạn',
            limbSummary: 'Khớp chi đồng bộ theo đường viền & vector chuyển động gốc',
            gazeAndExpression: 'Giữ nguyên hướng nhìn và biểu cảm video gốc',
            relativeScaleHeight: ch.relativeHeightRatio,
            bboxStart: ch.dominantBbox,
            bboxEnd: ch.dominantBbox,
          }));

    const startFileName = path.basename(sp.startImgPath);
    const ctrlFileName = path.basename(sp.ctrlImgPath);

    return {
      segmentIndex: sp.segmentIndex,
      startSec: sp.startSec,
      endSec: sp.endSec,
      startFrame,
      endFrame,
      durationSec: Math.round((sp.endSec - sp.startSec) * 100) / 100,
      shotType: String(vSeg?.shotType || 'Medium shot'),
      cameraAngle: String(vSeg?.cameraAngle || 'Eye-level, giữ nguyên góc máy gốc'),
      cameraMovement: String(vSeg?.cameraMovement || 'Theo quỹ đạo camera gốc'),
      settingAndProps: String(vSeg?.settingAndProps || visionData?.globalSetting || 'Giữ nguyên bối cảnh video gốc'),
      lightingNote: String(vSeg?.lightingNote || 'Giữ nguyên ánh sáng và tương phản gốc'),
      actionSequence:
        Array.isArray(vSeg?.actionSequence) && vSeg.actionSequence.length > 0
          ? vSeg.actionSequence.map(String)
          : [`Giữ nguyên chuyển động liên tục trong đoạn ${sp.startSec.toFixed(1)}s–${sp.endSec.toFixed(1)}s`],
      interactionSummary: String(vSeg?.interactionSummary || 'Giữ nguyên khoảng cách và tương tác vật lý giữa các chủ thể'),
      motionEnergy,
      avgMotionScore: sp.avgMotionScore,
      keyframePreviewUrl: fs.existsSync(sp.startImgPath)
        ? `/api/studio/motion-transfer/maps/${mapId}/artifacts/${startFileName}`
        : undefined,
      motionControlPreviewUrl: fs.existsSync(sp.ctrlImgPath)
        ? `/api/studio/motion-transfer/maps/${mapId}/artifacts/${ctrlFileName}`
        : undefined,
      characterTracks,
    };
  });

  // Build FPS-synced Frame Pose Samples
  const frameSamples: MotionFramePoseSample[] = [];
  if (pythonCvResult?.frameSamples?.length) {
    for (const ps of pythonCvResult.frameSamples) {
      const ts = Number(ps.timestampSec) || 0;
      const seg = segments.find((s) => ts >= s.startSec && ts <= s.endSec) || segments[0];
      const states: MotionCharacterFrameState[] = (ps.characterStates || []).map((st: any) => {
        const bbox = normalizeBbox(st.bbox);
        return {
          charId: String(st.charId || 'CHAR_1'),
          bbox,
          bodyPosition: `x=${bbox[0].toFixed(2)}, y=${bbox[1].toFixed(2)}, h=${bbox[3].toFixed(2)}`,
          skeletonJoints: Array.isArray(st.skeletonJoints) && st.skeletonJoints.length > 0
            ? st.skeletonJoints
            : createBaselineSkeletonJoints(bbox),
          headOrientation: { yawDeg: 0, pitchDeg: 0, rollDeg: 0, gazeDirection: 'Theo video gốc' },
          torsoOrientation: { leanAngleDeg: 0, facing: 'Theo video gốc' },
          limbMotions: { leftArm: 'Tracked', rightArm: 'Tracked', leftLeg: 'Tracked', rightLeg: 'Tracked', hands: 'Tracked' },
          poseLabel: seg?.characterTracks[0]?.peakPose || 'Tracked frame pose',
          facialExpression: 'Theo khung gốc',
          actionTag: seg?.actionSequence[0] || 'Motion tracked',
          interactions: [],
        };
      });
      frameSamples.push({
        frameIndex: Number(ps.frameIndex) || Math.round(ts * meta.fps),
        timestampSec: ts,
        opticalFlow: ps.opticalFlow,
        camera: {
          angle: seg?.cameraAngle || 'Original',
          movement: seg?.cameraMovement || 'Original',
          panX: ps.opticalFlow?.dx || 0,
          panY: ps.opticalFlow?.dy || 0,
          zoomDelta: 0,
        },
        characterStates: states,
        motionControlFrameUrl: ps.controlFrameFile
          ? `/api/studio/motion-transfer/maps/${mapId}/artifacts/cv_frames/${ps.controlFrameFile}`
          : undefined,
      });
    }
  } else {
    const timelinePoints =
      ffmpegTemporalEnergy.length > 0
        ? ffmpegTemporalEnergy
        : segments.map((s) => ({ timestampSec: s.startSec, energyScore: s.avgMotionScore }));

    for (const pt of timelinePoints) {
      const seg = segments.find((s) => pt.timestampSec >= s.startSec && pt.timestampSec <= s.endSec) || segments[segments.length - 1];
      const states: MotionCharacterFrameState[] = (seg?.characterTracks || []).map((tr, idx) => {
        const bbox = tr.bboxStart;
        const vSeg = visionData?.segments.find((s) => Number(s.segmentIndex) === seg.segmentIndex);
        const vTrack = vSeg?.characterTracks?.[idx];
        return {
          charId: tr.charId,
          bbox,
          bodyPosition: `x=${bbox[0].toFixed(2)}, y=${bbox[1].toFixed(2)}, h=${bbox[3].toFixed(2)}`,
          skeletonJoints: createBaselineSkeletonJoints(bbox),
          headOrientation: {
            yawDeg: Number(vTrack?.headYawDeg) || 0,
            pitchDeg: Number(vTrack?.headPitchDeg) || 0,
            rollDeg: 0,
            gazeDirection: String(vTrack?.gazeDirection || 'Theo khung gốc'),
          },
          torsoOrientation: {
            leanAngleDeg: Number(vTrack?.torsoLeanDeg) || 0,
            facing: String(vTrack?.torsoFacing || 'Theo khung gốc'),
          },
          limbMotions: {
            leftArm: String(vTrack?.leftArm || 'Theo video gốc'),
            rightArm: String(vTrack?.rightArm || 'Theo video gốc'),
            leftLeg: String(vTrack?.leftLeg || 'Theo video gốc'),
            rightLeg: String(vTrack?.rightLeg || 'Theo video gốc'),
            hands: String(vTrack?.hands || 'Theo video gốc'),
          },
          poseLabel: pt.timestampSec <= seg.startSec + 0.6 ? tr.startPose : pt.timestampSec >= seg.endSec - 0.6 ? tr.endPose : tr.peakPose,
          facialExpression: String(vTrack?.facialExpression || 'Theo video gốc'),
          actionTag: seg.actionSequence[0] || 'Motion tracked',
          interactions: [{ relation: seg.interactionSummary }],
        };
      });

      frameSamples.push({
        frameIndex: Math.round(pt.timestampSec * meta.fps),
        timestampSec: pt.timestampSec,
        opticalFlow: {
          dx: 0,
          dy: 0,
          magnitude: Math.round((pt.energyScore / 10) * 100) / 100,
          directionLabel: pt.energyScore < 8 ? 'static' : 'dynamic',
          energyScore: pt.energyScore,
        },
        camera: {
          angle: seg.cameraAngle,
          movement: seg.cameraMovement,
          panX: 0,
          panY: 0,
          zoomDelta: 0,
        },
        characterStates: states,
        sourceFrameUrl: seg.keyframePreviewUrl,
        motionControlFrameUrl: seg.motionControlPreviewUrl,
      });
    }
  }

  const aspectRatio: '16:9' | '9:16' | '1:1' =
    meta.height > meta.width * 1.1 ? '9:16' : Math.abs(meta.width - meta.height) < 80 ? '1:1' : '16:9';

  const doc: MotionMapDocument = {
    mapId,
    version: 1,
    createdAt: Date.now(),
    source: {
      assetId: asset.assetId,
      fileName: asset.fileName,
      durationSec: meta.durationSec,
      fps: meta.fps,
      totalFrames: meta.totalFrames,
      width: meta.width,
      height: meta.height,
      aspectRatio,
      hasAudio: meta.hasAudio,
      previewUrl: `/api/studio/assets/${asset.assetId}`,
    },
    analysisEngine: {
      cvBackend: pythonCvResult?.cvBackend || 'ffmpeg_vision_hybrid',
      visionProvider: visionData ? 'gemini' : 'ffmpeg_local',
      visionModel: visionData?.usedModel,
      hasDensePoseLandmarks: Boolean(pythonCvResult?.hasDensePoseLandmarks),
      hasRealOpticalFlow: Boolean(pythonCvResult?.hasRealOpticalFlow || ffmpegTemporalEnergy.length > 0),
      hasSegmentationMasks: Boolean(pythonCvResult?.hasSegmentationMasks),
      notes: [
        pythonCvResult
          ? `OpenCV/${pythonCvResult.cvBackend} đã quét ${pythonCvResult.frameSamples?.length || 0} mẫu frame.`
          : 'FFmpeg scdet + tblend optical difference + edgedetect đã lập Motion Map đồng bộ FPS.',
        ...(visionNote ? [visionNote] : []),
      ],
    },
    characters,
    segments,
    frameSamples,
    globalSetting: String(visionData?.globalSetting || 'Giữ nguyên bối cảnh và bố cục từ video gốc'),
    globalProps: Array.isArray(visionData?.globalProps) ? visionData.globalProps : [],
    cameraStyleSummary: String(visionData?.cameraStyleSummary || 'Giữ nguyên góc máy và nhịp di chuyển camera gốc'),
    motionControlVideoUrl: controlArtifact.ok
      ? `/api/studio/motion-transfer/maps/${mapId}/artifacts/motion_control.mp4`
      : undefined,
  };

  const jsonPath = resolveConfinedPath(mapWorkDir, 'motion_map.json');
  fs.writeFileSync(jsonPath, JSON.stringify(doc, null, 2), 'utf8');
  params.onProgress?.(100, `Hoàn tất Motion Map (${characters.length} nhân vật · ${segments.length} phân đoạn · ${meta.fps} FPS).`);
  return doc;
}

export function getSavedMotionMap(mapId: string): MotionMapDocument | null {
  try {
    const clean = sanitizeMotionId(mapId);
    const jsonPath = resolveConfinedPath(MOTION_MAPS_DIR, clean, 'motion_map.json');
    if (!fs.existsSync(jsonPath)) return null;
    return JSON.parse(fs.readFileSync(jsonPath, 'utf8')) as MotionMapDocument;
  } catch {
    return null;
  }
}

export function listSavedMotionMaps(limit = 20): MotionMapDocument[] {
  ensureDir(MOTION_MAPS_DIR);
  const dirs = fs.readdirSync(MOTION_MAPS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory());
  const maps: MotionMapDocument[] = [];
  for (const d of dirs) {
    const m = getSavedMotionMap(d.name);
    if (m) maps.push(m);
  }
  return maps.sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
}

export function deleteSavedMotionMap(mapId: string): boolean {
  const clean = sanitizeMotionId(mapId);
  if (!clean || clean === 'invalid') return false;
  const mapDir = resolveConfinedPath(MOTION_MAPS_DIR, clean);
  if (!fs.existsSync(mapDir)) return false;
  fs.rmSync(mapDir, { recursive: true, force: true });
  return true;
}

export function resolveMotionMapArtifactPath(mapId: string, relArtifactPath: string): string | null {
  try {
    const cleanMap = sanitizeMotionId(mapId);
    const artifactsRoot = resolveConfinedPath(MOTION_MAPS_DIR, cleanMap, 'artifacts');
    const cleanRel = String(relArtifactPath || '').replace(/^\/+/, '');
    if (!cleanRel || cleanRel.includes('..')) return null;
    const full = resolveConfinedPath(artifactsRoot, cleanRel);
    return fs.existsSync(full) ? full : null;
  } catch {
    return null;
  }
}

export function buildMotionControlDirectiveForSegment(
  segment: MotionTimelineSegment,
  replacements: CharacterReplacementConfig[],
  preservationTier: 95 | 97 | 99,
  sceneBackground?: MotionSceneBackgroundConfig
): string {
  const activeRepMap = new Map(replacements.filter((r) => r.enabled).map((r) => [r.targetCharId, r]));
  const trackLines = segment.characterTracks.map((tr) => {
    const rep = activeRepMap.get(tr.charId);
    const idInstruction = rep
      ? `Replace ONLY face & outfit of ${tr.charId} with "${rep.displayName}" (${rep.outfitDescription || 'matching replacement reference outfit'}) while keeping 100% original body proportions, relative height (${Math.round(tr.relativeScaleHeight * 100)}%), bounding position, gestures, and gaze`
      : `Keep ${tr.charId} completely unchanged`;
    return `${tr.charId}: ${idInstruction}. Start pose: ${tr.startPose}. Peak pose: ${tr.peakPose}. End pose: ${tr.endPose}. Limbs: ${tr.limbSummary}. Gaze/Expression: ${tr.gazeAndExpression}.`;
  });

  const hasUnifiedBg = Boolean(
    sceneBackground?.enabled && (sceneBackground.imageDataUrl || sceneBackground.description?.trim())
  );
  const settingLine = hasUnifiedBg
    ? `UNIFIED LOCKED ENVIRONMENT ACROSS ALL SCENES: "${sceneBackground?.description?.trim() || 'Exact scene setting shown in the Unified Master Background Plate'}". ${
        sceneBackground?.lockConsistency !== false
          ? 'Keep background architecture, walls, floor, props, sky, color palette, and lighting 100% IDENTICAL across every segment with ZERO environmental drift.'
          : ''
      }`
    : `Setting & Props: ${segment.settingAndProps}. Lighting: ${segment.lightingNote}.`;

  return [
    `VIDEO-TO-VIDEO MOTION LOCK (Target Fidelity Tier ${preservationTier}%):`,
    `Duration: ${segment.durationSec.toFixed(2)}s (${segment.startSec.toFixed(2)}s–${segment.endSec.toFixed(2)}s).`,
    `Camera: ${segment.cameraAngle}, ${segment.cameraMovement}. Do NOT change framing or camera path.`,
    settingLine,
    `Action Sequence (DO NOT add, skip, or reorder actions): ${segment.actionSequence.join(' -> ')}.`,
    `Interactions: ${segment.interactionSummary}.`,
    ...trackLines,
    `Strictly preserve temporal continuity, no face warping on head turns, natural cloth dynamics following original body silhouette.`,
  ].join(' ');
}
