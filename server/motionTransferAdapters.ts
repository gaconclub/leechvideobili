import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { GoogleGenAI } from '@google/genai';
import type {
  CharacterReplacementConfig,
  MotionMapDocument,
  MotionPreservationTier,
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
import { getExternalV2VRuntimeSettings } from './motionTransferConfig';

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

export async function generatePoseLockedReplacedKeyframe(params: {
  sourceFramePath: string;
  controlFramePath?: string;
  outKeyframePath: string;
  segment: MotionTimelineSegment;
  replacements: CharacterReplacementConfig[];
  preservationTier: MotionPreservationTier;
  previousTailFrameDataUrl?: string;
  aspectRatio: '16:9' | '9:16' | '1:1';
}): Promise<{ dataUrl: string; method: string; warning?: string }> {
  const enabledReplacements = params.replacements.filter(
    (r) => r.enabled && (r.faceImageDataUrl || r.fullBodyImageDataUrl || r.outfitImageDataUrl || r.outfitDescription.trim())
  );

  if (enabledReplacements.length === 0) {
    const fallbackDataUrl = fileToDataUrl(params.sourceFramePath, 'image/jpeg');
    fs.copyFileSync(params.sourceFramePath, params.outKeyframePath);
    return {
      dataUrl: fallbackDataUrl,
      method: 'source_frame_passthrough',
      warning: 'Chưa cấu hình nhân vật thay thế — giữ nguyên khung hình gốc.',
    };
  }

  const replacementRulesText = enabledReplacements
    .map((rep, idx) => {
      const tr = params.segment.characterTracks.find((t) => t.charId === rep.targetCharId);
      const bboxText = tr ? `[x=${tr.bboxStart[0].toFixed(2)}, y=${tr.bboxStart[1].toFixed(2)}, w=${tr.bboxStart[2].toFixed(2)}, h=${tr.bboxStart[3].toFixed(2)}]` : 'matching original location';
      return `Target ${idx + 1}: Replace ${rep.targetCharId} ("${rep.displayName}") located at ${bboxText}.
- New outfit: ${rep.outfitDescription || 'exact outfit shown in the replacement outfit/full-body reference images'}.
- STRICT PRESERVATION RULES: Keep 100% original body proportions, height ratio, silhouette, torso lean, arm/leg angles, hand gesture (${tr?.limbSummary || ''}), head tilt, gaze direction (${tr?.gazeAndExpression || ''}), and camera framing from Image #1.`;
    })
    .join('\n');

  const prompt = `PRECISION MOTION-LOCKED CHARACTER SWAP (Target fidelity ${params.preservationTier}%):
You are editing Image #1 (exact source video frame). Image #2 (if provided) is the edge/pose structural contour lock map. Subsequent reference images are the replacement identity/face/body/outfit references.
CRITICAL RULES:
1. Replace ONLY the face identity and clothing/costume of the specified target character(s) in Image #1 with the provided reference character images.
2. Keep the EXACT pixel position, body proportions, relative scale/height, limb positions, finger pose, head rotation/angle, eye gaze direction, facial expression, and physical interaction of Image #1 untouched.
3. Keep the entire background, props, lighting, shadows, color grading, and any non-targeted characters 100% IDENTICAL to Image #1.
4. Do NOT alter camera angle, zoom, or crop. Natural clothing folds adapted to original pose.
${replacementRulesText}`;

  // Try direct multi-image conditioned Gemini Image editing first (best pose/pixel fidelity)
  if (hasAnyEnabledGeminiAccount()) {
    try {
      const parts: any[] = [];
      parts.push({ text: 'Image #1 (EXACT SOURCE VIDEO FRAME — LOCK POSE, POSITION, BACKGROUND & CAMERA):' });
      const srcPart = dataUrlToPart(fileToDataUrl(params.sourceFramePath, 'image/jpeg'));
      if (srcPart) parts.push(srcPart);

      if (params.controlFramePath && fs.existsSync(params.controlFramePath)) {
        parts.push({ text: 'Image #2 (STRUCTURAL POSE & SILHOUETTE CONTOUR MAP):' });
        const ctrlPart = dataUrlToPart(fileToDataUrl(params.controlFramePath, 'image/jpeg'));
        if (ctrlPart) parts.push(ctrlPart);
      }

      if (params.previousTailFrameDataUrl) {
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
            { label: 'motion-transfer-keyframe-swap' }
          );

          const outB64 = failover.result;
          const buf = Buffer.from(outB64.data, 'base64');
          fs.writeFileSync(params.outKeyframePath, buf);
          return {
            dataUrl: `data:${outB64.mimeType};base64,${outB64.data}`,
            method: `gemini_pose_locked_edit (${modelName})`,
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
    const characterRefs = [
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
    ];
    const gen = await generateStudioImage({
      mode: 'scene',
      engine: 'muse2api',
      aspectRatio: params.aspectRatio,
      prompt: `${prompt} Setting: ${params.segment.settingAndProps}. Camera: ${params.segment.cameraAngle}.`,
      settingDetail: params.segment.settingAndProps,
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
      warning: `Không sinh được keyframe thay nhân vật (${String(err?.message || '').slice(0, 120)}) — tạm giữ frame gốc.`,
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

export async function renderMotionSegmentWithAdapter(params: {
  adapterId: MotionTransferAdapterId;
  motionMap: MotionMapDocument;
  segment: MotionTimelineSegment;
  replacements: CharacterReplacementConfig[];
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
  const directive = buildMotionControlDirectiveForSegment(
    params.segment,
    params.replacements,
    params.preservationTier
  );
  const aspectRatio = params.motionMap.source.aspectRatio;
  let executionMode = '';

  if (params.adapterId === 'external_v2v') {
    const savedExt = getExternalV2VRuntimeSettings();
    const targetUrl = (params.customExternalEndpoint || savedExt.endpointUrl || '').trim();
    const endpointUrl = assertSafeExternalV2VEndpoint(targetUrl);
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
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const apiKey = savedExt.apiKey.trim();
    const headerName = (savedExt.authHeaderName || 'Authorization').trim();
    if (apiKey && headerName) {
      headers[headerName] =
        headerName.toLowerCase() === 'authorization' && !/^bearer\s+/i.test(apiKey)
          ? `Bearer ${apiKey}`
          : apiKey;
    }
    const resp = await fetch(endpointUrl.toString(), {
      method: 'POST',
      headers,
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
