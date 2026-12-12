import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { GoogleGenAI } from '@google/genai';
import type {
  CharacterReplacementConfig,
  MotionMapDocument,
  MotionPreservationTier,
  MotionSceneBackgroundConfig,
  MotionTimelineSegment,
  MotionTransferAdapterId,
} from '../src/types/motionTransfer';
import {
  generateSceneVideoWithOmniFlash,
  generateStudioImage,
  getStudioAsset,
  prioritizeGeminiCandidateModels,
  probeDurationSeconds,
  retryWithGeminiBackoff,
} from './derivative';
import {
  executeWithGeminiKeyFailover,
  hasAnyEnabledGeminiAccount,
} from './geminiPool';
import { generateVideoBufferViaMuse2Api, getMuse2ApiStatus } from './muse2api';
import { generateVideoBufferViaAlibabaQwen, getAlibabaModelStudioStatus } from './alibabaModelStudio';
import { buildMotionControlDirectiveForSegment } from './motionTransferAnalyzer';
import {
  buildComfyUiWanAnimateWorkflowTemplate,
  DEFAULT_HF_ZEROGPU_SPACE,
  getExternalV2VRuntimeSettings,
  getHuggingFaceRuntimeSettings,
} from './motionTransferConfig';
import { enqueueDirectFlowVideoJob, getFlowBridgeStatus } from './flowBridge';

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

function fileToDataUrl(filePath: string, mime = 'image/jpeg'): string {
  const buf = fs.readFileSync(filePath);
  return `data:${mime};base64,${buf.toString('base64')}`;
}

function dataUrlToPart(dataUrl: string): { inlineData: { mimeType: string; data: string } } | null {
  const m = String(dataUrl || '').match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,(.+)$/);
  if (!m) return null;
  return { inlineData: { mimeType: m[1], data: m[2] } };
}

function assertSafeExternalV2VEndpoint(rawUrl: string): URL {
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
  // Block cloud metadata & private LAN ranges except explicit local ComfyUI localhost/127.0.0.1
  if (
    host === '169.254.169.254' ||
    host === 'metadata.google.internal' ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host)
  ) {
    throw new Error('Từ chối kết nối tới địa chỉ mạng nội bộ / metadata bị chặn (SSRF protection).');
  }
  if ((host === '127.0.0.1' || host === 'localhost') && parsed.protocol !== 'http:') {
    throw new Error('Endpoint cục bộ chỉ chấp nhận http://localhost:<port> hoặc http://127.0.0.1:<port>.');
  }
  return parsed;
}

export async function generateMotionBackgroundPlate(params: {
  prompt: string;
  aspectRatio?: '16:9' | '9:16' | '1:1';
  engine?: 'auto' | 'gemini' | 'muse2api' | 'qwen' | 'xingchi';
  styleHint?: string;
}): Promise<{ dataUrl: string; model: string }> {
  const cleanDesc = String(params.prompt || '').trim();
  if (!cleanDesc) {
    throw new Error('Vui lòng nhập mô tả bối cảnh muốn AI tạo.');
  }
  const aspectRatio = params.aspectRatio || '16:9';
  const requestedEngine = params.engine || 'auto';

  const envPrompt = `EMPTY SCENE BACKGROUND PLATE ONLY — ZERO PEOPLE, ZERO HUMAN FIGURES, ZERO SILHOUETTES OR ANIMALS.
Generate a clean, photorealistic cinematic background environment photograph suitable for compositing live-action characters seamlessly across multiple consecutive camera shots.
Environment description: ${cleanDesc}.
${params.styleHint ? `Lighting & atmosphere: ${params.styleHint}.` : 'Natural coherent architectural perspective, open clean floor space in the foreground/midground for characters to stand and move, balanced cinema lighting, sharp focus depth.'}
Strict rules: full-bleed single landscape photograph, no split screens, no text, no watermarks, no overlaid frames, no people anywhere in frame.`;

  const errors: string[] = [];

  const tryGemini = async (): Promise<{ dataUrl: string; model: string }> => {
    if (!hasAnyEnabledGeminiAccount()) {
      throw new Error('Chưa có Gemini API Key hoạt động.');
    }
    const imageModels = prioritizeGeminiCandidateModels([
      'gemini-2.5-flash-image',
      'gemini-3.1-flash-image-preview',
    ]);
    for (const modelName of imageModels) {
      try {
        const failover = await executeWithGeminiKeyFailover<{ mimeType: string; data: string }>(
          async ({ ai }) => {
            const resp = await retryWithGeminiBackoff(
              () =>
                ai.models.generateContent({
                  model: modelName,
                  contents: [{ role: 'user', parts: [{ text: envPrompt }] }],
                  config: {
                    imageConfig: { aspectRatio },
                  },
                }),
              [900, 1800]
            );
            const candParts = resp.candidates?.[0]?.content?.parts || [];
            for (const cp of candParts) {
              if (cp.inlineData?.data) {
                return {
                  mimeType: cp.inlineData.mimeType || 'image/png',
                  data: cp.inlineData.data,
                };
              }
            }
            throw new Error('Gemini không trả về ảnh bối cảnh.');
          },
          {
            label: 'motion-transfer-bg-plate',
            apiVersion: modelName.includes('3.1') || modelName.includes('preview') ? 'v1beta' : undefined,
          }
        );
        return {
          dataUrl: `data:${failover.result.mimeType};base64,${failover.result.data}`,
          model: modelName,
        };
      } catch (e: any) {
        errors.push(`Gemini (${modelName}): ${String(e?.message || e).slice(0, 110)}`);
      }
    }
    throw new Error(errors[errors.length - 1] || 'Gemini tạo bối cảnh thất bại.');
  };

  if (requestedEngine === 'gemini') {
    return await tryGemini();
  }
  if (requestedEngine === 'muse2api' || requestedEngine === 'qwen' || requestedEngine === 'xingchi') {
    const gen = await generateStudioImage({
      mode: 'scene',
      engine: requestedEngine,
      aspectRatio,
      prompt: envPrompt,
      settingDetail: cleanDesc,
      allowFreeCostumeChange: true,
    });
    return gen;
  }

  // 'auto': try Gemini -> Muse2API -> Qwen -> Xingchi
  if (hasAnyEnabledGeminiAccount()) {
    try {
      return await tryGemini();
    } catch {
      // fallback below
    }
  }

  const museSt = await getMuse2ApiStatus().catch(() => null);
  if (museSt?.ready) {
    try {
      return await generateStudioImage({
        mode: 'scene',
        engine: 'muse2api',
        aspectRatio,
        prompt: envPrompt,
        settingDetail: cleanDesc,
        allowFreeCostumeChange: true,
      });
    } catch (e: any) {
      errors.push(`Muse2API: ${String(e?.message || e).slice(0, 110)}`);
    }
  }

  const qwenSt = getAlibabaModelStudioStatus();
  if (qwenSt.configured) {
    try {
      return await generateStudioImage({
        mode: 'scene',
        engine: 'qwen',
        aspectRatio,
        prompt: envPrompt,
        settingDetail: cleanDesc,
        allowFreeCostumeChange: true,
      });
    } catch (e: any) {
      errors.push(`Qwen: ${String(e?.message || e).slice(0, 110)}`);
    }
  }

  throw new Error(
    errors.length > 0
      ? `Không thể tạo ảnh bối cảnh bằng AI (${errors[0]}). Bạn có thể tải ảnh bối cảnh thủ công hoặc kiểm tra API Key trong Cài đặt.`
      : 'Chưa có nhà cung cấp tạo ảnh AI (Gemini / Muse2API / Alibaba) sẵn sàng. Hãy bật 1 API trong Cài đặt hoặc tải lên ảnh bối cảnh trực tiếp.'
  );
}

export async function generatePoseLockedReplacedKeyframe(params: {
  sourceFramePath: string;
  controlFramePath?: string;
  outKeyframePath: string;
  segment: MotionTimelineSegment;
  replacements: CharacterReplacementConfig[];
  sceneBackground?: MotionSceneBackgroundConfig;
  preservationTier: MotionPreservationTier;
  previousTailFrameDataUrl?: string;
  establishedSceneAnchorDataUrl?: string;
  aspectRatio: '16:9' | '9:16' | '1:1';
}): Promise<{ dataUrl: string; method: string; warning?: string }> {
  const enabledReplacements = params.replacements.filter(
    (r) => r.enabled && (r.faceImageDataUrl || r.fullBodyImageDataUrl || r.outfitImageDataUrl || r.outfitDescription.trim())
  );
  const bgCfg = params.sceneBackground;
  const hasUnifiedBg = Boolean(
    bgCfg?.enabled && (bgCfg.imageDataUrl || bgCfg.description?.trim())
  );

  if (enabledReplacements.length === 0 && !hasUnifiedBg) {
    const fallbackDataUrl = fileToDataUrl(params.sourceFramePath, 'image/jpeg');
    fs.copyFileSync(params.sourceFramePath, params.outKeyframePath);
    return {
      dataUrl: fallbackDataUrl,
      method: 'source_frame_passthrough',
      warning: 'Chưa cấu hình nhân vật hoặc bối cảnh thay thế — giữ nguyên khung hình gốc.',
    };
  }

  const replacementRulesText =
    enabledReplacements.length > 0
      ? enabledReplacements
          .map((rep, idx) => {
            const tr = params.segment.characterTracks.find((t) => t.charId === rep.targetCharId);
            const bboxText = tr
              ? `[x=${tr.bboxStart[0].toFixed(2)}, y=${tr.bboxStart[1].toFixed(2)}, w=${tr.bboxStart[2].toFixed(2)}, h=${tr.bboxStart[3].toFixed(2)}]`
              : 'matching original location';
            return `Target ${idx + 1}: Replace ${rep.targetCharId} ("${rep.displayName}") located at ${bboxText}.
- New outfit: ${rep.outfitDescription || 'exact outfit shown in the replacement outfit/full-body reference images'}.
- STRICT PRESERVATION RULES: Keep 100% original body proportions, height ratio, silhouette, torso lean, arm/leg angles, hand gesture (${tr?.limbSummary || ''}), head tilt, gaze direction (${tr?.gazeAndExpression || ''}), and camera framing from Image #1.`;
          })
          .join('\n')
      : 'Keep ALL original characters, faces, clothing, body proportions, gestures, head tilt, and positions 100% IDENTICAL to Image #1.';

  const backgroundRulesText = hasUnifiedBg
    ? `UNIFIED SCENE BACKGROUND LOCK (APPLIED TO EVERY SEGMENT):
- COMPLETELY REPLACE the original background environment of Image #1 with the UNIFIED MASTER SCENE BACKGROUND PLATE provided (and description: "${bgCfg?.description?.trim() || 'exact scene shown in the master background plate'}").
- ${
        bgCfg?.lockConsistency !== false
          ? 'STRICT CROSS-SCENE CONSISTENCY: Keep the exact same room/landscape layout, walls, floor texture, horizon, architectural props, ambient lighting, shadows, and color grading consistent with the Master Background Plate and Segment #1 Continuity Anchor.'
          : 'Adapt lighting naturally between the characters and the new background.'
      }
- Ground every character naturally onto the floor/ground plane of the new background with coherent contact shadows, matching rim light, and unchanged perspective/camera framing from Image #1.`
    : `3. Keep the entire background, props, lighting, shadows, color grading, and any non-targeted characters 100% IDENTICAL to Image #1.`;

  const prompt = `PRECISION MOTION-LOCKED SCENE COMPOSITE (Target fidelity ${params.preservationTier}%):
You are editing Image #1 (exact source video frame). Image #2 (if provided) is the edge/pose structural contour lock map. Subsequent images include character replacement references${
    hasUnifiedBg ? ' and the UNIFIED MASTER SCENE BACKGROUND PLATE (plus Segment #1 scene anchor if provided)' : ''
  }.
CRITICAL RULES:
1. ${
    enabledReplacements.length > 0
      ? 'Replace ONLY the face identity and clothing/costume of the specified target character(s) in Image #1 with the provided replacement character reference images.'
      : 'Keep all characters in Image #1 completely unchanged in identity and appearance.'
  }
2. Keep the EXACT pixel position, body proportions, relative scale/height, limb positions, finger pose, head rotation/angle, eye gaze direction, facial expression, and physical interaction of Image #1 untouched.
${backgroundRulesText}
4. Do NOT alter camera angle, focal framing, zoom, or pose geometry. Natural shadows and cloth folds adapted to original pose.
${replacementRulesText}`;

  // Try direct multi-image conditioned Gemini Image editing first (best pose/pixel/background fidelity)
  if (hasAnyEnabledGeminiAccount()) {
    try {
      const parts: any[] = [];
      parts.push({
        text: hasUnifiedBg
          ? 'Image #1 (EXACT SOURCE VIDEO FRAME — LOCK CHARACTER POSE, POSITION, PROPORTIONS & CAMERA FRAMING ONLY):'
          : 'Image #1 (EXACT SOURCE VIDEO FRAME — LOCK POSE, POSITION, BACKGROUND & CAMERA):',
      });
      const srcPart = dataUrlToPart(fileToDataUrl(params.sourceFramePath, 'image/jpeg'));
      if (srcPart) parts.push(srcPart);

      if (params.controlFramePath && fs.existsSync(params.controlFramePath)) {
        parts.push({ text: 'Image #2 (STRUCTURAL POSE & SILHOUETTE CONTOUR MAP):' });
        const ctrlPart = dataUrlToPart(fileToDataUrl(params.controlFramePath, 'image/jpeg'));
        if (ctrlPart) parts.push(ctrlPart);
      }

      if (hasUnifiedBg && bgCfg?.imageDataUrl) {
        const bgPart = dataUrlToPart(bgCfg.imageDataUrl);
        if (bgPart) {
          parts.push({
            text: 'UNIFIED MASTER SCENE BACKGROUND PLATE (REPLACE BACKGROUND WITH THIS EXACT ENVIRONMENT & LIGHTING ACROSS EVERY SEGMENT):',
          });
          parts.push(bgPart);
        }
      }

      if (hasUnifiedBg && params.establishedSceneAnchorDataUrl && bgCfg?.lockConsistency !== false) {
        const anchorPart = dataUrlToPart(params.establishedSceneAnchorDataUrl);
        if (anchorPart) {
          parts.push({
            text: 'ESTABLISHED SEGMENT #1 SCENE CONTINUITY ANCHOR (KEEP EXACT SAME BACKGROUND LAYOUT, LIGHTING & APPEARANCE):',
          });
          parts.push(anchorPart);
        }
      } else if (params.previousTailFrameDataUrl) {
        const tailPart = dataUrlToPart(params.previousTailFrameDataUrl);
        if (tailPart) {
          parts.push({ text: 'Temporal Appearance Consistency Anchor from previous frame:' });
          parts.push(tailPart);
        }
      }

      for (const rep of enabledReplacements) {
        parts.push({ text: `Replacement Reference Images for ${rep.targetCharId} (${rep.displayName}):` });
        for (const refUrl of [rep.faceImageDataUrl, rep.fullBodyImageDataUrl, rep.outfitImageDataUrl, ...(rep.extraRefDataUrls || [])]) {
          if (refUrl) {
            const p = dataUrlToPart(refUrl);
            if (p) parts.push(p);
          }
        }
      }

      parts.push({ text: prompt });

      const imageModels = prioritizeGeminiCandidateModels(['gemini-2.5-flash-image', 'gemini-3.1-flash-image-preview']);
      for (const modelName of imageModels) {
        try {
          const failover = await executeWithGeminiKeyFailover<{ mimeType: string; data: string }>(
            async ({ ai }) => {
              const resp = await retryWithGeminiBackoff(
                () =>
                  ai.models.generateContent({
                    model: modelName,
                    contents: [{ role: 'user', parts }],
                    config: {
                      responseModalities: ['IMAGE'],
                    },
                  }),
                [1000, 2200]
              );
              const candParts = resp.candidates?.[0]?.content?.parts || [];
              for (const cp of candParts) {
                if (cp.inlineData?.data) {
                  return {
                    mimeType: cp.inlineData.mimeType || 'image/png',
                    data: cp.inlineData.data,
                  };
                }
              }
              throw new Error('Gemini Image không trả về dữ liệu ảnh.');
            },
            {
              label: 'motion-transfer-keyframe-swap',
              apiVersion: modelName.includes('3.1') || modelName.includes('preview') ? 'v1beta' : undefined,
            }
          );

          const outB64 = failover.result;
          const buf = Buffer.from(outB64.data, 'base64');
          fs.writeFileSync(params.outKeyframePath, buf);
          return {
            dataUrl: `data:${outB64.mimeType};base64,${outB64.data}`,
            method: hasUnifiedBg
              ? `gemini_pose_bg_locked_edit (${modelName})`
              : `gemini_pose_locked_edit (${modelName})`,
          };
        } catch {
          // try next image model
        }
      }
    } catch {
      // fall through to Studio generator
    }
  }

  // Fallback via existing Studio Image Generator (Muse2API or Qwen)
  try {
    const firstRef = enabledReplacements[0];
    const characterRefs: {
      id: string;
      name: string;
      dataUrl: string;
      description: string;
    }[] = firstRef
      ? [
          {
            id: firstRef.targetCharId,
            name: firstRef.displayName,
            dataUrl:
              firstRef.fullBodyImageDataUrl ||
              firstRef.faceImageDataUrl ||
              firstRef.outfitImageDataUrl ||
              fileToDataUrl(params.sourceFramePath),
            description: `${firstRef.outfitDescription}. Pose: ${params.segment.characterTracks[0]?.startPose || ''}`,
          },
        ]
      : [
          {
            id: 'SRC_ENV',
            name: 'Nhân vật gốc (giữ tư thế gốc)',
            dataUrl: fileToDataUrl(params.sourceFramePath),
            description: `Keep character pose & appearance from source frame: ${params.segment.characterTracks[0]?.startPose || ''}`,
          },
        ];

    if (hasUnifiedBg && bgCfg?.imageDataUrl) {
      characterRefs.push({
        id: 'MASTER_BG',
        name: 'Bối cảnh đồng nhất (Master Background)',
        dataUrl: bgCfg.imageDataUrl,
        description: `Use this exact background environment, walls, lighting and color tone across every segment: ${bgCfg.description || ''}`,
      });
    }

    const gen = await generateStudioImage({
      mode: 'scene',
      engine: 'muse2api',
      aspectRatio: params.aspectRatio,
      prompt: `${prompt} Setting: ${hasUnifiedBg ? bgCfg?.description || 'Unified master background reference' : params.segment.settingAndProps}. Camera: ${params.segment.cameraAngle}.`,
      settingDetail: hasUnifiedBg
        ? bgCfg?.description || params.segment.settingAndProps
        : params.segment.settingAndProps,
      actionDetail: params.segment.characterTracks[0]?.startPose || params.segment.actionSequence[0],
      cameraAngle: params.segment.cameraAngle,
      lighting: params.segment.lightingNote,
      characterRefs,
      allowFreeCostumeChange: true,
    });
    const m = gen.dataUrl.match(/^data:image\/[^;]+;base64,(.+)$/);
    if (m) {
      fs.writeFileSync(params.outKeyframePath, Buffer.from(m[1], 'base64'));
      return {
        dataUrl: gen.dataUrl,
        method: `studio_image_fallback (${gen.model})`,
      };
    }
  } catch (err: any) {
    const fallbackDataUrl = fileToDataUrl(params.sourceFramePath, 'image/jpeg');
    fs.copyFileSync(params.sourceFramePath, params.outKeyframePath);
    return {
      dataUrl: fallbackDataUrl,
      method: 'source_frame_fallback',
      warning: `Không sinh được keyframe thay nhân vật/bối cảnh (${String(err?.message || '').slice(0, 120)}) — tạm giữ frame gốc.`,
    };
  }

  const fallbackDataUrl = fileToDataUrl(params.sourceFramePath, 'image/jpeg');
  fs.copyFileSync(params.sourceFramePath, params.outKeyframePath);
  return { dataUrl: fallbackDataUrl, method: 'source_frame_fallback' };
}

export async function normalizeAndRetimeSegmentClip(params: {
  rawClipPath: string;
  outClipPath: string;
  targetDurationSec: number;
  targetFps: number;
  width: number;
  height: number;
}): Promise<{ durationSec: number }> {
  const probedRaw = await probeDurationSeconds(params.rawClipPath, path.dirname(params.rawClipPath));
  const rawDur = probedRaw > 0.2 ? probedRaw : params.targetDurationSec;
  const targetDur = Math.max(0.5, params.targetDurationSec);
  const ptsFactor = Math.max(0.25, Math.min(4.0, targetDur / rawDur));
  const safeW = Math.max(320, Math.round(params.width / 2) * 2);
  const safeH = Math.max(240, Math.round(params.height / 2) * 2);
  const fpsVal = Math.max(12, Math.min(60, Math.round(params.targetFps * 100) / 100));

  const vf = `setpts=${ptsFactor.toFixed(5)}*PTS,fps=${fpsVal},scale=${safeW}:${safeH}:force_original_aspect_ratio=decrease,pad=${safeW}:${safeH}:(ow-iw)/2:(oh-ih)/2:black,format=yuv420p`;

  const res = await spawnAsync(
    'ffmpeg',
    [
      '-y',
      '-hide_banner',
      '-i',
      params.rawClipPath,
      '-vf',
      vf,
      '-t',
      targetDur.toFixed(3),
      '-c:v',
      'libx264',
      '-preset',
      'fast',
      '-crf',
      '20',
      '-an',
      params.outClipPath,
    ],
    120_000
  );
  if (res.code !== 0 || !fs.existsSync(params.outClipPath)) {
    throw new Error(`Không thể chuẩn hóa FPS/thời lượng đoạn video: ${res.stderr.slice(-220)}`);
  }
  const actual = await probeDurationSeconds(params.outClipPath, path.dirname(params.outClipPath));
  return { durationSec: actual || targetDur };
}

function parseSseGradioEvent(sseText: string): { status: 'complete' | 'error' | 'unknown'; data?: any; errorMessage?: string } {
  const lines = sseText.split(/\r?\n/);
  let currentEvent = '';
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.startsWith('event:')) {
      currentEvent = line.slice(6).trim();
    } else if (line.startsWith('data:')) {
      const payloadStr = line.slice(5).trim();
      if (currentEvent === 'error') {
        return { status: 'error', errorMessage: payloadStr || 'Gradio ZeroGPU trả về lỗi.' };
      }
      if (currentEvent === 'complete') {
        try {
          return { status: 'complete', data: JSON.parse(payloadStr) };
        } catch {
          return { status: 'error', errorMessage: 'Không giải mã được kết quả JSON từ Gradio.' };
        }
      }
    }
  }
  return { status: 'unknown' };
}

function assertSafeHfDownloadUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:') {
    throw new Error('Chỉ chấp nhận tải video HuggingFace qua HTTPS.');
  }
  const host = parsed.hostname.toLowerCase();
  if (!host.endsWith('.hf.space') && !host.endsWith('.huggingface.co') && host !== 'huggingface.co') {
    throw new Error(`Miền tải không hợp lệ (${host}).`);
  }
  return parsed;
}

async function uploadFileToGradioHost(
  hostOrigin: string,
  filePath: string,
  mimeType: string,
  hfToken?: string
): Promise<string> {
  const buf = fs.readFileSync(filePath);
  const form = new FormData();
  const fileName = path.basename(filePath);
  form.append('files', new Blob([buf], { type: mimeType }), fileName);
  const headers: Record<string, string> = {};
  if (hfToken) headers.Authorization = `Bearer ${hfToken}`;
  const res = await fetch(`${hostOrigin}/gradio_api/upload`, {
    method: 'POST',
    headers,
    body: form,
    signal: AbortSignal.timeout(90_000),
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`Upload tệp lên HuggingFace Space thất bại HTTP ${res.status}: ${txt.slice(0, 140)}`);
  }
  const arr = (await res.json()) as unknown;
  if (!Array.isArray(arr) || typeof arr[0] !== 'string') {
    throw new Error('HuggingFace Space không trả về đường dẫn tệp sau khi upload.');
  }
  return arr[0];
}

async function runWanHfZeroGpuSegment(params: {
  sourceSegmentPath: string;
  replacedKeyframePath: string;
  segment: MotionTimelineSegment;
  directive: string;
  outRawPath: string;
  hasCustomBackground?: boolean;
}): Promise<{ spaceUsed: string; tokenMode: string }> {
  const hfSettings = getHuggingFaceRuntimeSettings();
  const candidateSpaces = Array.from(
    new Set([hfSettings.spaceId, DEFAULT_HF_ZEROGPU_SPACE, 'IA7Cast/Wan2.2-Animate'])
  );
  const tokenCandidates: string[] =
    hfSettings.tokens.length > 0 ? [...hfSettings.tokens, ''] : [''];

  let lastError = 'Không kết nối được tới HuggingFace ZeroGPU Space nào.';

  for (const spaceId of candidateSpaces) {
    let spaceHost = '';
    let namedEndpoints: Record<string, any> = {};
    try {
      const metaRes = await fetch(`https://huggingface.co/api/spaces/${spaceId}`, {
        signal: AbortSignal.timeout(12_000),
      });
      if (!metaRes.ok) {
        lastError = `Space ${spaceId} trả về HTTP ${metaRes.status}.`;
        continue;
      }
      const meta = (await metaRes.json()) as any;
      if (meta?.runtime?.stage !== 'RUNNING' || !meta?.host) {
        lastError = `Space ${spaceId} hiện không RUNNING (trạng thái: ${meta?.runtime?.stage || 'unknown'}).`;
        continue;
      }
      spaceHost = String(meta.host).replace(/\/+$/, '');
      const infoRes = await fetch(`${spaceHost}/gradio_api/info`, {
        signal: AbortSignal.timeout(12_000),
      });
      if (infoRes.ok) {
        const infoJson = (await infoRes.json().catch(() => ({}))) as any;
        namedEndpoints = infoJson?.named_endpoints || {};
      }
    } catch (err: any) {
      lastError = `Lỗi thăm dò ${spaceId}: ${String(err?.message || err).slice(0, 120)}`;
      continue;
    }

    for (let tokIdx = 0; tokIdx < tokenCandidates.length; tokIdx += 1) {
      const hfToken = tokenCandidates[tokIdx];
      const headersJson: Record<string, string> = { 'Content-Type': 'application/json' };
      const headersAuth: Record<string, string> = {};
      if (hfToken) {
        headersJson.Authorization = `Bearer ${hfToken}`;
        headersAuth.Authorization = `Bearer ${hfToken}`;
      }

      try {
        const uploadedVideoPath = await uploadFileToGradioHost(
          spaceHost,
          params.sourceSegmentPath,
          'video/mp4',
          hfToken
        );
        const uploadedFramePath = await uploadFileToGradioHost(
          spaceHost,
          params.replacedKeyframePath,
          'image/png',
          hfToken
        );

        let fnSlug = 'animate_scene';
        let dataArgs: any[] = [];
        const maxDur = Math.max(2, Math.min(8, Math.round(params.segment.durationSec || 4)));

        if (namedEndpoints['/animate_scene']) {
          fnSlug = 'animate_scene';
          const hfMode = params.hasCustomBackground ? 'Pose Retarget' : 'Character Swap';
          const resChoice = hfSettings.resolutionChoice === 'High Res' ? 'Medium Res' : 'Low Res';
          dataArgs = [
            { path: uploadedVideoPath, meta: { _type: 'gradio.FileData' } },
            maxDur,
            { path: uploadedFramePath, meta: { _type: 'gradio.FileData' } },
            hfMode,
            resChoice,
          ];
        } else {
          const epKeys = Object.keys(namedEndpoints);
          const chosenKey = epKeys.find((k) => k.includes('predict') || k.includes('animate')) || epKeys[0] || '/predict';
          fnSlug = chosenKey.replace(/^\/+/, '');
          const schemaParams = Array.isArray(namedEndpoints[chosenKey]?.parameters)
            ? namedEndpoints[chosenKey].parameters
            : [];
          dataArgs = schemaParams.map((p: any) => {
            const pName = String(p?.parameter_name || '').toLowerCase();
            const comp = String(p?.component || '').toLowerCase();
            if (comp === 'video' || pName.includes('video')) {
              return { path: uploadedVideoPath, meta: { _type: 'gradio.FileData' } };
            }
            if (comp === 'image' || pName.includes('img') || pName.includes('frame') || pName.includes('ref')) {
              return { path: uploadedFramePath, meta: { _type: 'gradio.FileData' } };
            }
            if (pName.includes('prompt') || pName.includes('text')) {
              return params.directive.slice(0, 350);
            }
            if (pName.includes('mode')) {
              return params.hasCustomBackground ? 'Pose Retarget' : p?.parameter_default || 'Character Swap';
            }
            if (pName.includes('res')) {
              return hfSettings.resolutionChoice === 'High Res' ? 'Medium Res' : p?.parameter_default || 'Low Res';
            }
            return p?.parameter_default ?? null;
          });
        }

        const callRes = await fetch(`${spaceHost}/gradio_api/call/${fnSlug}`, {
          method: 'POST',
          headers: headersJson,
          body: JSON.stringify({ data: dataArgs }),
          signal: AbortSignal.timeout(45_000),
        });
        if (!callRes.ok) {
          const errBody = await callRes.text().catch(() => '');
          lastError = `ZeroGPU ${spaceId} từ chối HTTP ${callRes.status}: ${errBody.slice(0, 150)}`;
          continue;
        }
        const callJson = (await callRes.json()) as { event_id?: string };
        if (!callJson?.event_id) {
          lastError = `Space ${spaceId} không trả về event_id.`;
          continue;
        }

        // Wait via Gradio SSE stream up to 7.5 minutes for ZeroGPU shared queue
        const sseRes = await fetch(`${spaceHost}/gradio_api/call/${fnSlug}/${encodeURIComponent(callJson.event_id)}`, {
          method: 'GET',
          headers: headersAuth,
          signal: AbortSignal.timeout(450_000),
        });
        if (!sseRes.ok) {
          lastError = `ZeroGPU stream lỗi HTTP ${sseRes.status} (${spaceId}).`;
          continue;
        }
        const sseText = await sseRes.text();
        const parsedSse = parseSseGradioEvent(sseText);
        if (parsedSse.status !== 'complete' || !Array.isArray(parsedSse.data)) {
          lastError = `ZeroGPU ${spaceId} báo lỗi: ${parsedSse.errorMessage || sseText.slice(-180)}`;
          continue;
        }

        // Extract first video FileData from outputs
        let videoUrl = '';
        for (const item of parsedSse.data) {
          const candidate = typeof item === 'object' && item !== null ? item.video || item : item;
          if (typeof candidate === 'string' && candidate.startsWith('https://')) {
            videoUrl = candidate;
            break;
          }
          if (candidate && typeof candidate === 'object') {
            if (typeof candidate.url === 'string' && candidate.url.startsWith('https://')) {
              videoUrl = candidate.url;
              break;
            }
            if (typeof candidate.path === 'string' && candidate.path) {
              videoUrl = `${spaceHost}/gradio_api/file=${encodeURI(candidate.path)}`;
              break;
            }
          }
        }
        if (!videoUrl) {
          lastError = `Space ${spaceId} chạy xong nhưng không thấy tệp video kết quả.`;
          continue;
        }

        const safeDlUrl = assertSafeHfDownloadUrl(videoUrl);
        const dlRes = await fetch(safeDlUrl.toString(), {
          method: 'GET',
          headers: headersAuth,
          signal: AbortSignal.timeout(120_000),
        });
        if (!dlRes.ok) {
          lastError = `Không tải được video từ ${safeDlUrl.hostname} (HTTP ${dlRes.status}).`;
          continue;
        }
        const buf = Buffer.from(await dlRes.arrayBuffer());
        if (buf.byteLength < 2048) {
          lastError = `Tệp video ZeroGPU tải về bị rỗng (${buf.byteLength} bytes).`;
          continue;
        }
        fs.writeFileSync(params.outRawPath, buf);
        return {
          spaceUsed: spaceId,
          tokenMode: hfToken ? `hf_token_#${tokIdx + 1}` : 'anonymous_free',
        };
      } catch (err: any) {
        lastError = `Space ${spaceId} (${hfToken ? `HF Token #${tokIdx + 1}` : 'Khách'}): ${String(err?.message || err).slice(0, 180)}`;
      }
    }
  }

  throw new Error(
    `Wan2.2-Animate HuggingFace ZeroGPU hiện đang quá tải hoặc hết hạn mức miễn phí tạm thời (${lastError}). Hãy thêm HF_TOKEN miễn phí vào bảng cấu hình hoặc chuyển sang Google Flow / Muse2API.`
  );
}

async function runComfyUiLocalWorkflowSegment(params: {
  originUrl: string;
  headersAuth: Record<string, string>;
  sourceSegmentPath: string;
  replacedKeyframePath: string;
  segment: MotionTimelineSegment;
  fps: number;
  width: number;
  height: number;
  outRawPath: string;
  hasCustomBackground?: boolean;
}): Promise<void> {
  const uploadAsset = async (filePath: string, mime: string) => {
    const form = new FormData();
    form.append('image', new Blob([fs.readFileSync(filePath)], { type: mime }), path.basename(filePath));
    form.append('type', 'input');
    form.append('overwrite', 'true');
    const r = await fetch(`${params.originUrl}/upload/image`, {
      method: 'POST',
      headers: params.headersAuth,
      body: form,
      signal: AbortSignal.timeout(60_000),
    });
    if (!r.ok) {
      throw new Error(`ComfyUI /upload/image trả về HTTP ${r.status}`);
    }
    const j = (await r.json()) as { name?: string };
    return j?.name || path.basename(filePath);
  };

  const uploadedVideoName = await uploadAsset(params.sourceSegmentPath, 'video/mp4');
  const uploadedKeyframeName = await uploadAsset(params.replacedKeyframePath, 'image/png');

  const wf = buildComfyUiWanAnimateWorkflowTemplate();
  delete wf._comment;
  const targetFps = Math.max(12, Math.min(30, Math.round(params.fps || 24)));
  const numFrames = Math.max(17, Math.min(121, Math.round(params.segment.durationSec * targetFps)));

  if (wf['1']?.inputs) {
    wf['1'].inputs.video = uploadedVideoName;
    wf['1'].inputs.force_rate = targetFps;
    wf['1'].inputs.frame_load_cap = numFrames + 8;
  }
  if (wf['2']?.inputs) {
    wf['2'].inputs.image = uploadedKeyframeName;
  }
  if (wf['4']?.inputs) {
    wf['4'].inputs.width = Math.max(480, Math.min(1280, Math.round(params.width / 16) * 16));
    wf['4'].inputs.height = Math.max(480, Math.min(1280, Math.round(params.height / 16) * 16));
    wf['4'].inputs.num_frames = numFrames;
    if (params.hasCustomBackground) {
      delete wf['4'].inputs.bg_images;
    }
  }
  if (wf['8']?.inputs) {
    wf['8'].inputs.frame_rate = targetFps;
  }

  const promptRes = await fetch(`${params.originUrl}/prompt`, {
    method: 'POST',
    headers: { ...params.headersAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: wf }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!promptRes.ok) {
    const t = await promptRes.text().catch(() => '');
    throw new Error(`ComfyUI /prompt trả về HTTP ${promptRes.status}: ${t.slice(0, 180)}`);
  }
  const promptJson = (await promptRes.json()) as { prompt_id?: string };
  const promptId = promptJson?.prompt_id;
  if (!promptId) {
    throw new Error('ComfyUI không trả về prompt_id.');
  }

  // Poll /history/{prompt_id} up to 8 minutes
  const deadline = Date.now() + 480_000;
  let outputFileMeta: { filename: string; subfolder?: string; type?: string } | null = null;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2500));
    const hRes = await fetch(`${params.originUrl}/history/${encodeURIComponent(promptId)}`, {
      headers: params.headersAuth,
      signal: AbortSignal.timeout(15_000),
    }).catch(() => null);
    if (!hRes?.ok) continue;
    const hJson = (await hRes.json().catch(() => ({}))) as any;
    const rec = hJson?.[promptId];
    if (!rec) continue;
    if (rec.status?.status_str === 'error') {
      throw new Error(`ComfyUI xử lý lỗi: ${JSON.stringify(rec.status?.messages || '').slice(0, 180)}`);
    }
    const outputs = rec.outputs || {};
    for (const nodeOut of Object.values(outputs) as any[]) {
      const list = [...(nodeOut?.gifs || []), ...(nodeOut?.videos || [])];
      if (list.length > 0 && list[0]?.filename) {
        outputFileMeta = list[0];
        break;
      }
    }
    if (outputFileMeta) break;
  }

  if (!outputFileMeta) {
    throw new Error('ComfyUI quá thời gian chờ hoàn tất Wan2.2-Animate.');
  }

  const qs = new URLSearchParams({
    filename: outputFileMeta.filename,
    subfolder: outputFileMeta.subfolder || '',
    type: outputFileMeta.type || 'output',
  });
  const viewRes = await fetch(`${params.originUrl}/view?${qs.toString()}`, {
    headers: params.headersAuth,
    signal: AbortSignal.timeout(90_000),
  });
  if (!viewRes.ok) {
    throw new Error(`ComfyUI /view lỗi HTTP ${viewRes.status}.`);
  }
  const buf = Buffer.from(await viewRes.arrayBuffer());
  fs.writeFileSync(params.outRawPath, buf);
}

export async function renderMotionSegmentWithAdapter(params: {
  adapterId: MotionTransferAdapterId;
  motionMap: MotionMapDocument;
  segment: MotionTimelineSegment;
  replacements: CharacterReplacementConfig[];
  sceneBackground?: MotionSceneBackgroundConfig;
  preservationTier: MotionPreservationTier;
  replacedKeyframePath: string;
  replacedKeyframeDataUrl: string;
  sourceSegmentPath: string;
  controlSegmentPath?: string;
  outNormalizedClipPath: string;
  workDir: string;
  customExternalEndpoint?: string;
}): Promise<{
  adapterUsed: MotionTransferAdapterId;
  executionMode: string;
  actualDurationSec: number;
  warnings: string[];
}> {
  const warnings: string[] = [];
  const rawOutPath = path.join(params.workDir, `seg_${params.segment.segmentIndex}_raw.mp4`);
  const hasCustomBackground = Boolean(
    params.sceneBackground?.enabled &&
      (params.sceneBackground.imageDataUrl || params.sceneBackground.description?.trim())
  );
  const directive = buildMotionControlDirectiveForSegment(
    params.segment,
    params.replacements,
    params.preservationTier,
    params.sceneBackground
  );
  const aspectRatio = params.motionMap.source.aspectRatio;
  let executionMode = '';

  if (params.adapterId === 'wan_hf_zerogpu') {
    const hfRes = await runWanHfZeroGpuSegment({
      sourceSegmentPath: params.sourceSegmentPath,
      replacedKeyframePath: params.replacedKeyframePath,
      segment: params.segment,
      directive,
      outRawPath: rawOutPath,
      hasCustomBackground,
    });
    executionMode = `wan2.2_animate_zerogpu (${hfRes.spaceUsed} · ${hfRes.tokenMode}${hasCustomBackground ? ' · PoseRetarget' : ''})`;
  } else if (params.adapterId === 'google_flow') {
    const flowSt = getFlowBridgeStatus();
    if (!flowSt.connected || !flowSt.flowTabReady) {
      throw new Error(
        'Google Flow Auto-Bridge chưa sẵn sàng. Hãy bật Chrome Extension Flow Bridge và mở tab flow.google / labs.google rồi thử lại.'
      );
    }
    const refs: {
      name: string;
      role: 'keyframe' | 'character';
      mimeType: string;
      dataUrl: string;
    }[] = [
      {
        name: `mt_keyframe_seg_${params.segment.segmentIndex}.png`,
        role: 'keyframe',
        mimeType: 'image/png',
        dataUrl: params.replacedKeyframeDataUrl,
      },
    ];
    if (hasCustomBackground && params.sceneBackground?.imageDataUrl) {
      refs.push({
        name: 'unified_bg_master.png',
        role: 'keyframe',
        mimeType: 'image/png',
        dataUrl: params.sceneBackground.imageDataUrl,
      });
    }
    for (const r of params.replacements.filter((x) => x.enabled)) {
      const charImg = r.faceImageDataUrl || r.fullBodyImageDataUrl || r.outfitImageDataUrl;
      if (charImg && refs.length < 4) {
        refs.push({
          name: `${r.targetCharId}_ref.png`,
          role: 'character',
          mimeType: 'image/png',
          dataUrl: charImg,
        });
      }
    }
    const buf = await enqueueDirectFlowVideoJob({
      prompt: directive,
      durationSec: Math.max(4, Math.min(8, Math.round(params.segment.durationSec))),
      aspectRatio,
      sceneIndex: params.segment.segmentIndex,
      referenceImages: refs,
    });
    fs.writeFileSync(rawOutPath, buf);
    executionMode = 'google_flow_free_bridge_veo';
    warnings.push(
      'Google Flow thực thi qua Pose Keyframe + Veo Credits miễn phí hàng ngày và FFmpeg đồng bộ FPS/thời lượng.'
    );
  } else if (params.adapterId === 'external_v2v') {
    const savedExt = getExternalV2VRuntimeSettings();
    const targetUrl = (params.customExternalEndpoint || savedExt.endpointUrl || '').trim();
    const endpointUrl = assertSafeExternalV2VEndpoint(targetUrl);

    const headersAuth: Record<string, string> = {};
    const apiKey = savedExt.apiKey.trim();
    const headerName = (savedExt.authHeaderName || 'Authorization').trim();
    if (apiKey && headerName) {
      headersAuth[headerName] =
        headerName.toLowerCase() === 'authorization' && !/^bearer\s+/i.test(apiKey)
          ? `Bearer ${apiKey}`
          : apiKey;
    }

    const isComfyNativeRoot =
      (savedExt.preset === 'comfyui_local' && !endpointUrl.pathname.toLowerCase().includes('/v2v')) ||
      endpointUrl.pathname === '/' ||
      endpointUrl.pathname === '/prompt';

    if (isComfyNativeRoot) {
      await runComfyUiLocalWorkflowSegment({
        originUrl: endpointUrl.origin,
        headersAuth,
        sourceSegmentPath: params.sourceSegmentPath,
        replacedKeyframePath: params.replacedKeyframePath,
        segment: params.segment,
        fps: params.motionMap.source.fps,
        width: params.motionMap.source.width,
        height: params.motionMap.source.height,
        outRawPath: rawOutPath,
        hasCustomBackground,
      });
      executionMode = 'comfyui_local_wan22_animate';
    } else {
      const payload = {
        segmentIndex: params.segment.segmentIndex,
        preservationTier: params.preservationTier,
        fps: params.motionMap.source.fps,
        durationSec: params.segment.durationSec,
        sourceSegmentBase64: fs.existsSync(params.sourceSegmentPath)
          ? fs.readFileSync(params.sourceSegmentPath).toString('base64')
          : undefined,
        controlPoseVideoBase64:
          params.controlSegmentPath && fs.existsSync(params.controlSegmentPath)
            ? fs.readFileSync(params.controlSegmentPath).toString('base64')
            : undefined,
        replacedKeyframeDataUrl: params.replacedKeyframeDataUrl,
        motionSegment: params.segment,
        replacements: params.replacements.map((r) => ({
          targetCharId: r.targetCharId,
          displayName: r.displayName,
          outfitDescription: r.outfitDescription,
          faceImageDataUrl: r.faceImageDataUrl,
          fullBodyImageDataUrl: r.fullBodyImageDataUrl,
          outfitImageDataUrl: r.outfitImageDataUrl,
        })),
      };
      const resp = await fetch(endpointUrl.toString(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headersAuth },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(300_000),
      });
      if (!resp.ok) {
        const errTxt = await resp.text().catch(() => '');
        throw new Error(`External V2V API trả về HTTP ${resp.status}: ${errTxt.slice(0, 180)}`);
      }
      const contentType = resp.headers.get('content-type') || '';
      if (contentType.includes('video/')) {
        const buf = Buffer.from(await resp.arrayBuffer());
        fs.writeFileSync(rawOutPath, buf);
      } else {
        const json = (await resp.json().catch(() => ({}))) as any;
        if (typeof json?.videoBase64 === 'string') {
          fs.writeFileSync(rawOutPath, Buffer.from(json.videoBase64, 'base64'));
        } else {
          throw new Error('External V2V API không trả về video/mp4 hoặc videoBase64.');
        }
      }
      executionMode = 'external_native_v2v_webhook';
    }
  } else if (params.adapterId === 'alibaba_wan_animate') {
    const st = getAlibabaModelStudioStatus();
    if (!st.configured) {
      throw new Error('Chưa cấu hình DASHSCOPE_API_KEY để chạy Alibaba Wan Animate / Wan I2V.');
    }
    const vid = await generateVideoBufferViaAlibabaQwen({
      prompt: directive,
      aspectRatio,
      durationSec: Math.max(5, Math.min(10, Math.round(params.segment.durationSec))),
      firstFrameDataUrl: params.replacedKeyframeDataUrl,
    });
    fs.writeFileSync(rawOutPath, vid.buffer);
    executionMode = `alibaba_i2v_pose_conditioned (${vid.model})`;
    warnings.push(
      'Alibaba DashScope đang chạy nhánh I2V Pose-Conditioned (wan2.2-animate-mix yêu cầu URL video HTTPS công khai hoặc OSS bucket).'
    );
  } else if (params.adapterId === 'gemini_veo') {
    if (!hasAnyEnabledGeminiAccount()) {
      throw new Error('Chưa có Gemini API Key hoạt động để chạy Gemini + Veo Adapter.');
    }
    const enabledRepNames = params.replacements
      .filter((r) => r.enabled)
      .map((r) => `${r.displayName} (${r.outfitDescription || 'replaced'})`)
      .join(', ');
    const res = await generateSceneVideoWithOmniFlash({
      engine: 'gemini',
      prompt: directive,
      aspectRatio,
      durationSec: Math.max(4, Math.min(10, Math.round(params.segment.durationSec))),
      sceneIndex: params.segment.segmentIndex,
      totalScenes: params.motionMap.segments.length,
      settingDetail: params.segment.settingAndProps,
      cameraAngle: params.segment.cameraAngle,
      cameraMovement: params.segment.cameraMovement,
      actionDetail: params.segment.actionSequence.join('. '),
      charactersInScene: enabledRepNames,
      sceneImageDataUrl: params.replacedKeyframeDataUrl,
      strictSingleFrameLock: true,
      allowFreeCostumeChange: true,
    });
    const asset = getStudioAsset(res.assetId);
    if (!asset) throw new Error('Không đọc được tệp clip tạo từ Gemini/Veo.');
    fs.copyFileSync(asset.filePath, rawOutPath);
    executionMode = `gemini_veo_pose_locked (${res.model})`;
  } else {
    // Default: Muse2API Motion Adapter
    const museStatus = await getMuse2ApiStatus().catch(() => null);
    if (!museStatus?.ready) {
      throw new Error(
        'Muse2API chưa sẵn sàng hoặc chưa có tài khoản hoạt động. Vui lòng kiểm tra tab Kết nối AI hoặc đổi Adapter.'
      );
    }
    const vid = await generateVideoBufferViaMuse2Api({
      prompt: directive,
      aspectRatio: aspectRatio === '9:16' ? '9:16' : '16:9',
      durationSec: Math.max(4, Math.min(10, Math.round(params.segment.durationSec))),
      referenceImageDataUrl: params.replacedKeyframeDataUrl,
      referenceImages: [params.replacedKeyframeDataUrl],
      extra:
        'Animate smoothly starting strictly from Image #1 exact pose, framing, lighting, and replaced outfit. Execute ONLY the specified motion sequence without adding extra actions or changing camera angle.',
    });
    fs.writeFileSync(rawOutPath, vid.buffer);
    executionMode = 'muse2api_pose_keyframe_chain_retimed';
    warnings.push(
      'Muse2API thực thi qua Keyframe Pose-Lock + Image-to-Video Chaining + FFmpeg Retiming (muse.ai chưa hỗ trợ đầu vào driving video trực tiếp).'
    );
  }

  const normalized = await normalizeAndRetimeSegmentClip({
    rawClipPath: rawOutPath,
    outClipPath: params.outNormalizedClipPath,
    targetDurationSec: params.segment.durationSec,
    targetFps: params.motionMap.source.fps,
    width: params.motionMap.source.width,
    height: params.motionMap.source.height,
  });

  try {
    if (fs.existsSync(rawOutPath)) fs.unlinkSync(rawOutPath);
  } catch {
    // ignore cleanup
  }

  return {
    adapterUsed: params.adapterId,
    executionMode,
    actualDurationSec: normalized.durationSec,
    warnings,
  };
}
