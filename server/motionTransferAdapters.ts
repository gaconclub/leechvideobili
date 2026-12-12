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
import { generateImageViaMuse2Api, generateVideoBufferViaMuse2Api, getMuse2ApiStatus } from './muse2api';
import { generateImageViaAlibabaQwen, generateVideoBufferViaAlibabaQwen, getAlibabaModelStudioStatus } from './alibabaModelStudio';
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
      'gemini-3.1-flash-lite-image',
      'gemini-nano-banana-2.1',
      'gemini-2.5-flash-image',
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

  const hasBgImage = Boolean(hasUnifiedBg && bgCfg?.imageDataUrl);
  const poseRefLabel = hasBgImage ? 'Image #2 (POSE & FRAMING REFERENCE)' : 'Image #1 (EXACT SOURCE VIDEO FRAME)';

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
- STRICT PRESERVATION RULES: Keep 100% original body proportions, height ratio, silhouette, torso lean, arm/leg angles, hand gesture (${tr?.limbSummary || ''}), head tilt, gaze direction (${tr?.gazeAndExpression || ''}), and camera framing from ${poseRefLabel}.`;
          })
          .join('\n')
      : `Keep ALL original characters, faces, clothing, body proportions, gestures, head tilt, and positions 100% IDENTICAL to ${poseRefLabel}.`;

  const backgroundRulesText = hasBgImage
    ? `UNIFIED MASTER BACKGROUND CANVAS LOCK (ABSOLUTE PRIORITY — APPLIED TO EVERY SEGMENT):
- Image #1 IS THE LOCKED MASTER BACKGROUND PLATE. Your output image MUST be composited directly inside Image #1's EXACT room/location/architecture/landscape, walls, floor, ceiling, windows, furniture, background props, sky, lighting direction, and color palette.
- COMPLETELY ERASE AND IGNORE 100% of the old background environment, walls, floor, props, sky, and lighting from Image #2 (the pose reference frame). NEVER leak or blend ANY background object from Image #2 into the final image, and NEVER invent a random/different room or location.
- ${
        bgCfg?.lockConsistency !== false
          ? 'STRICT CROSS-SCENE CONSISTENCY: Keep the exact same room/landscape layout, walls, floor texture, horizon, architectural props, ambient lighting, shadows, and color grading 100% IDENTICAL to Image #1 (Master Background Plate) and the Segment #1 Continuity Anchor (if provided).'
          : 'Keep Image #1 as the exact setting while adapting contact lighting naturally onto the characters.'
      }
- Description of the locked Master Background: "${bgCfg?.description?.trim() || 'Exact scene setting shown in Image #1 (Unified Master Background Plate)'}".
- Composite the character(s) cleanly onto the floor/ground plane of Image #1 with realistic contact shadows and matching rim lighting while preserving their exact pose and screen position from Image #2.`
    : hasUnifiedBg
      ? `UNIFIED SCENE BACKGROUND LOCK (APPLIED TO EVERY SEGMENT):
- COMPLETELY REPLACE the original background environment of Image #1 with this exact locked environment: "${bgCfg?.description?.trim()}".
- COMPLETELY IGNORE the old background walls, floor, furniture, and props from Image #1.
- ${
          bgCfg?.lockConsistency !== false
            ? 'STRICT CROSS-SCENE CONSISTENCY: Keep the exact same room/landscape layout, walls, floor texture, horizon, architectural props, ambient lighting, shadows, and color grading consistent with the Segment #1 Continuity Anchor.'
            : 'Adapt lighting naturally between the characters and the new background.'
        }
- Ground every character naturally onto the floor/ground plane of the new background with coherent contact shadows and matching lighting.`
      : `3. Keep the entire background, props, lighting, shadows, color grading, and any non-targeted characters 100% IDENTICAL to Image #1.`;

  const prompt = hasBgImage
    ? `PRECISION BACKGROUND-LOCKED & MOTION-LOCKED SCENE COMPOSITE (Target fidelity ${params.preservationTier}%):
You are compositing the character(s) from Image #2 (Pose & Framing Reference) directly INTO Image #1 (UNIFIED MASTER BACKGROUND CANVAS).
CRITICAL RULES:
1. BACKGROUND LOCK: Image #1 is the IMMUTABLE background canvas for this entire video. Preserve Image #1's exact location, walls, floor, props, architecture, perspective, lighting, and color grade. DO NOT copy ANY background pixels or scenery from Image #2, and DO NOT invent any new/random background!
2. CHARACTER IDENTITY: ${
        enabledReplacements.length > 0
          ? 'Replace the face identity and clothing/costume of the specified target character(s) from Image #2 using the provided replacement character reference images.'
          : 'Keep the character(s) from Image #2 identical in face and outfit, extracted cleanly from Image #2 without bringing Image #2\'s old background.'
      }
3. POSE & POSITION LOCK: Keep the EXACT pixel position in frame, body proportions, relative scale/height, limb positions, finger pose, head rotation/angle, eye gaze direction, facial expression, and physical interaction from Image #2.
${backgroundRulesText}
4. Do NOT alter camera angle, focal framing, zoom, or pose geometry. Natural ground contact shadows and cloth folds adapted to original pose and Image #1's lighting.
${replacementRulesText}`
    : `PRECISION MOTION-LOCKED SCENE COMPOSITE (Target fidelity ${params.preservationTier}%):
You are editing Image #1 (exact source video frame). ${
        !hasUnifiedBg && params.controlFramePath ? 'Image #2 (if provided) is the edge/pose structural contour lock map. ' : ''
      }Subsequent images include character replacement references${
        hasUnifiedBg ? ' (plus Segment #1 scene continuity anchor if provided)' : ''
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
      if (hasBgImage && bgCfg?.imageDataUrl) {
        const bgPart = dataUrlToPart(bgCfg.imageDataUrl);
        if (bgPart) {
          parts.push({
            text: 'Image #1 (UNIFIED MASTER SCENE BACKGROUND PLATE — IMMUTABLE LOCKED CANVAS FOR EVERY SEGMENT; DO NOT CHANGE THIS BACKGROUND):',
          });
          parts.push(bgPart);
        }
        parts.push({
          text: 'Image #2 (SOURCE VIDEO POSE & FRAMING REFERENCE ONLY — COPY CHARACTER POSE, POSITION & SCALE ONLY; COMPLETELY ERASE AND IGNORE ITS OLD BACKGROUND):',
        });
        const srcPart = dataUrlToPart(fileToDataUrl(params.sourceFramePath, 'image/jpeg'));
        if (srcPart) parts.push(srcPart);
        // NOTE: Intentionally DO NOT send controlFramePath (old-background Canny edges) when unified background is active,
        // because old-background edges fight the Master Background Plate and cause random mashed-up backgrounds.
      } else {
        parts.push({
          text: hasUnifiedBg
            ? 'Image #1 (SOURCE VIDEO POSE & FRAMING REFERENCE — LOCK CHARACTER POSE & POSITION; COMPLETELY REPLACE ITS OLD BACKGROUND):'
            : 'Image #1 (EXACT SOURCE VIDEO FRAME — LOCK POSE, POSITION, BACKGROUND & CAMERA):',
        });
        const srcPart = dataUrlToPart(fileToDataUrl(params.sourceFramePath, 'image/jpeg'));
        if (srcPart) parts.push(srcPart);

        // Only attach full-frame Canny edge contour map when preserving the original video background.
        if (!hasUnifiedBg && params.controlFramePath && fs.existsSync(params.controlFramePath)) {
          parts.push({ text: 'Image #2 (STRUCTURAL POSE & SILHOUETTE CONTOUR MAP):' });
          const ctrlPart = dataUrlToPart(fileToDataUrl(params.controlFramePath, 'image/jpeg'));
          if (ctrlPart) parts.push(ctrlPart);
        }
      }

      if (hasUnifiedBg && params.establishedSceneAnchorDataUrl && bgCfg?.lockConsistency !== false) {
        const anchorPart = dataUrlToPart(params.establishedSceneAnchorDataUrl);
        if (anchorPart) {
          parts.push({
            text: 'ESTABLISHED SEGMENT #1 SCENE CONTINUITY ANCHOR (MATCH THIS EXACT BACKGROUND CROP, LAYOUT, LIGHTING & APPEARANCE):',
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

      const imageModels = prioritizeGeminiCandidateModels([
        'gemini-3.1-flash-lite-image',
        'gemini-nano-banana-2.1',
        'gemini-2.5-flash-image',
      ]);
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
                      responseModalities: ['TEXT', 'IMAGE'],
                      imageConfig: {
                        aspectRatio: params.aspectRatio,
                      },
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

  // Fallback via direct Muse2API / Qwen image generation (avoids generateStudioImage's "replace backdrop of ref #1" rule!)
  try {
    const firstRef = enabledReplacements[0];
    const sourceFrameDataUrl = fileToDataUrl(params.sourceFramePath, 'image/jpeg');
    const directRefImages: string[] = [];

    if (hasUnifiedBg && bgCfg?.imageDataUrl) {
      directRefImages.push(bgCfg.imageDataUrl);
    }
    if (hasUnifiedBg && params.establishedSceneAnchorDataUrl && bgCfg?.lockConsistency !== false) {
      directRefImages.push(params.establishedSceneAnchorDataUrl);
    }
    directRefImages.push(sourceFrameDataUrl);
    if (firstRef) {
      const charImg =
        firstRef.fullBodyImageDataUrl ||
        firstRef.faceImageDataUrl ||
        firstRef.outfitImageDataUrl;
      if (charImg) directRefImages.push(charImg);
    }

    const lockedSettingDetail = hasUnifiedBg
      ? bgCfg?.description?.trim() ||
        'Exact locked background environment shown in Image #1 (Master Background Plate) — preserve identical walls, floor, architecture, props, and lighting with zero drift'
      : params.segment.settingAndProps;

    const directFallbackPrompt = hasBgImage
      ? `IMMUTABLE BACKGROUND COMPOSITE: Keep 100% of Image #1 (Master Background Plate: ${lockedSettingDetail}) EXACTLY unchanged as the background walls, floor, props, architecture, perspective, and lighting. Composite ${
          firstRef ? `${firstRef.displayName} (${firstRef.outfitDescription || 'matching reference outfit'})` : 'the subject'
        } into Image #1 matching the exact pose (${params.segment.characterTracks[0]?.startPose || params.segment.actionSequence[0] || ''}) and frame placement of the pose reference image while COMPLETELY ERASING the old background from the pose reference. NEVER invent a different room or scenery. Camera: ${params.segment.cameraAngle}.`
      : hasUnifiedBg
        ? `Replace the old background completely with this exact locked environment: ${lockedSettingDetail}. Place ${
            firstRef ? `${firstRef.displayName} (${firstRef.outfitDescription || 'matching reference outfit'})` : 'the subject'
          } in the exact pose (${params.segment.characterTracks[0]?.startPose || params.segment.actionSequence[0] || ''}) from Image #1. Camera: ${params.segment.cameraAngle}.`
        : `${prompt} Setting: ${params.segment.settingAndProps}. Camera: ${params.segment.cameraAngle}.`;

    const museExtra = hasBgImage
      ? 'STRICT BACKGROUND LOCK: Image #1 is the immutable Master Background Canvas. Preserve 100% of Image #1 background location, walls, floor, props, sky, and lighting identically. NEVER replace or alter Image #1 background and NEVER invent a new background. Composite the character naturally onto Image #1 with coherent contact shadows. Zero text or watermarks.'
      : 'Single clean full-bleed cinematic keyframe matching the exact pose and framing of the reference with zero text or watermarks.';

    const museStatus = await getMuse2ApiStatus().catch(() => null);
    if (museStatus?.ready) {
      try {
        const res = await generateImageViaMuse2Api({
          prompt: directFallbackPrompt,
          aspectRatio: params.aspectRatio,
          referenceImageDataUrl: directRefImages[0],
          referenceImages: directRefImages,
          extra: museExtra,
          isSceneKeyframe: true,
        });
        const m = res.dataUrl.match(/^data:image\/[^;]+;base64,(.+)$/);
        if (m) {
          fs.writeFileSync(params.outKeyframePath, Buffer.from(m[1], 'base64'));
          return {
            dataUrl: res.dataUrl,
            method: hasUnifiedBg ? 'muse2api_bg_locked_fallback' : 'muse2api_pose_fallback',
          };
        }
      } catch {
        // try Alibaba Qwen next
      }
    }

    const aliStatus = getAlibabaModelStudioStatus();
    if (aliStatus.configured) {
      const res = await generateImageViaAlibabaQwen({
        prompt: directFallbackPrompt,
        aspectRatio: params.aspectRatio,
        referenceImages: directRefImages,
      });
      const m = res.dataUrl.match(/^data:image\/[^;]+;base64,(.+)$/);
      if (m) {
        fs.writeFileSync(params.outKeyframePath, Buffer.from(m[1], 'base64'));
        return {
          dataUrl: res.dataUrl,
          method: hasUnifiedBg ? `qwen_bg_locked_fallback (${res.model})` : `qwen_pose_fallback (${res.model})`,
        };
      }
    }
  } catch (err: any) {
    // If single-character replacement without custom background failed AI keyframing,
    // prefer the uploaded replacement character image so Wan2.2-Animate still swaps identity cleanly.
    const directCharRef =
      !hasUnifiedBg && enabledReplacements.length === 1
        ? enabledReplacements[0].fullBodyImageDataUrl ||
          enabledReplacements[0].outfitImageDataUrl ||
          enabledReplacements[0].faceImageDataUrl
        : undefined;
    const directMatch = directCharRef?.match(/^data:(image\/[^;]+);base64,(.+)$/);
    if (directMatch && directCharRef) {
      fs.writeFileSync(params.outKeyframePath, Buffer.from(directMatch[2], 'base64'));
      return {
        dataUrl: directCharRef,
        method: 'direct_character_ref_fallback',
        warning: `Dùng trực tiếp ảnh nhân vật thay thế cho Wan2.2-Animate (${String(err?.message || '').slice(0, 100)}).`,
      };
    }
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

const hfTokenCooldownUntil = new Map<string, number>();
const hfSpaceCooldownUntil = new Map<string, number>();
let hfTokenRoundRobinCursor = 0;

function parseHfQuotaCooldownMs(rawError: string): number {
  const lower = String(rawError || '').toLowerCase();
  const hmsMatch = rawError.match(/(\d{1,2}):(\d{2}):(\d{2})/);
  if (hmsMatch) {
    const h = Number(hmsMatch[1]) || 0;
    const m = Number(hmsMatch[2]) || 0;
    const s = Number(hmsMatch[3]) || 0;
    const totalMs = (h * 3600 + m * 60 + s) * 1000;
    if (totalMs > 0) return Math.min(60 * 60_000, Math.max(60_000, totalMs));
  }
  const minMatch = rawError.match(/(\d+)\s*(?:minute|min)/i);
  if (minMatch) {
    const mins = Number(minMatch[1]) || 0;
    if (mins > 0) return Math.min(60 * 60_000, Math.max(60_000, mins * 60_000));
  }
  if (lower.includes('quota') || lower.includes('429') || lower.includes('gpu duration')) {
    return 20 * 60_000;
  }
  return 0;
}

function isHfQuotaError(msg: string): boolean {
  const l = String(msg || '').toLowerCase();
  return (
    l.includes('quota') ||
    l.includes('zerogpu') && l.includes('limit') ||
    l.includes('429') ||
    l.includes('too many requests') ||
    l.includes('exceeded your gpu') ||
    l.includes('sign in to') ||
    l.includes('pro subscription')
  );
}

function isHfSpaceBrokenError(msg: string): boolean {
  const l = String(msg || '').toLowerCase();
  return (
    l.includes('invalidapikey') ||
    l.includes('arrearage') ||
    l.includes('dashscope') ||
    l.includes('runtime_error') ||
    l.includes('paused') ||
    l.includes('sleeping') ||
    l.includes('no_gpu') ||
    l.includes('http 500') ||
    l.includes('http 502') ||
    l.includes('http 503')
  );
}

function buildGradioFileData(uploadedPath: string, localFilePath: string, mimeType: string) {
  let size = 0;
  try {
    size = fs.statSync(localFilePath).size;
  } catch {
    size = 0;
  }
  return {
    path: uploadedPath,
    orig_name: path.basename(localFilePath),
    size,
    mime_type: mimeType,
    is_stream: false,
    meta: { _type: 'gradio.FileData' },
  };
}

async function prepareCompactHfDrivingVideo(params: {
  sourceSegmentPath: string;
  outCompactPath: string;
  maxDurationSec: number;
  isHighRes: boolean;
}): Promise<string> {
  const maxEdge = params.isHighRes ? 960 : 720;
  const vf = `scale='if(gte(iw,ih),min(${maxEdge},iw),-2)':'if(gte(iw,ih),-2,min(${maxEdge},ih))',fps=24,format=yuv420p`;
  try {
    const res = await spawnAsync(
      'ffmpeg',
      [
        '-y',
        '-hide_banner',
        '-i',
        params.sourceSegmentPath,
        '-t',
        Math.max(1.5, Math.min(20, params.maxDurationSec)).toFixed(2),
        '-vf',
        vf,
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-crf',
        '24',
        '-movflags',
        '+faststart',
        '-an',
        params.outCompactPath,
      ],
      45_000
    );
    if (res.code === 0 && fs.existsSync(params.outCompactPath) && fs.statSync(params.outCompactPath).size > 2048) {
      return params.outCompactPath;
    }
  } catch {
    // fall back to original sliced clip
  }
  return params.sourceSegmentPath;
}

async function readGradioSseStream(
  res: Response,
  onProgress?: (detail: string) => void
): Promise<{ status: 'complete' | 'error' | 'unknown'; data?: any; errorMessage?: string }> {
  const startedAt = Date.now();
  const body = res.body;
  if (!body) {
    const txt = await res.text();
    return parseSseGradioEvent(txt);
  }

  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let currentEvent = '';
  let lastProgressReportAt = 0;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || '';

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        if (line.startsWith('event:')) {
          currentEvent = line.slice(6).trim();
          const now = Date.now();
          if (onProgress && now - lastProgressReportAt >= 5000) {
            const elapsed = Math.round((now - startedAt) / 1000);
            if (currentEvent === 'heartbeat') {
              onProgress(`đang chờ/xử lý trên GPU ZeroGPU (${elapsed}s)...`);
              lastProgressReportAt = now;
            } else if (currentEvent === 'generating') {
              onProgress(`đang render chuyển động trên GPU (${elapsed}s)...`);
              lastProgressReportAt = now;
            }
          }
        } else if (line.startsWith('data:')) {
          const payloadStr = line.slice(5).trim();
          if (currentEvent === 'error') {
            let errDetail = payloadStr || 'Gradio ZeroGPU trả về lỗi.';
            try {
              const parsedErr = JSON.parse(payloadStr);
              if (typeof parsedErr === 'string') errDetail = parsedErr;
              else if (parsedErr?.message) errDetail = String(parsedErr.message);
              else if (parsedErr?.error) errDetail = String(parsedErr.error);
            } catch {
              // keep raw string
            }
            try {
              await reader.cancel();
            } catch {
              // ignore
            }
            return { status: 'error', errorMessage: errDetail };
          }
          if (currentEvent === 'complete') {
            try {
              const parsedData = JSON.parse(payloadStr);
              try {
                await reader.cancel();
              } catch {
                // ignore
              }
              return { status: 'complete', data: parsedData };
            } catch {
              return { status: 'error', errorMessage: 'Không giải mã được kết quả JSON từ Gradio.' };
            }
          }
        }
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }

  if (buffer.trim()) {
    return parseSseGradioEvent(buffer);
  }
  return { status: 'unknown' };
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

function buildOrderedHfTokenEntries(configuredTokens: string[]): Array<{ token: string; label: string; key: string }> {
  const now = Date.now();
  const allEntries: Array<{ token: string; label: string; key: string }> = configuredTokens.map((t, idx) => ({
    token: t,
    label: `HF Token #${idx + 1}`,
    key: `tok:${t.slice(0, 12)}:${t.slice(-6)}`,
  }));
  // Always keep anonymous free slot as tail fallback
  allEntries.push({ token: '', label: 'Khách miễn phí', key: 'anonymous' });

  // Rotate starting offset across user tokens so multi-segment jobs spread ZeroGPU quota evenly
  const userCount = configuredTokens.length;
  let rotated = allEntries;
  if (userCount > 1) {
    const offset = hfTokenRoundRobinCursor % userCount;
    hfTokenRoundRobinCursor = (hfTokenRoundRobinCursor + 1) % userCount;
    const userSlice = allEntries.slice(0, userCount);
    rotated = [...userSlice.slice(offset), ...userSlice.slice(0, offset), allEntries[userCount]];
  }

  // Filter out tokens currently in ZeroGPU quota cooldown (unless ALL are cooling down)
  const fresh = rotated.filter((e) => (hfTokenCooldownUntil.get(e.key) || 0) <= now);
  return fresh.length > 0 ? fresh : rotated;
}

function buildHfGradioPayload(params: {
  namedEndpoints: Record<string, any>;
  videoFileData: Record<string, any>;
  imageFileData: Record<string, any>;
  maxDurationSec: number;
  hasCustomBackground: boolean;
  resolutionChoice: 'Low Res' | 'High Res';
  aspectRatio: '16:9' | '9:16' | '1:1';
  directive: string;
}): { fnSlug: string; dataArgs: any[] } {
  const { namedEndpoints, videoFileData, imageFileData, maxDurationSec, hasCustomBackground, resolutionChoice, aspectRatio, directive } =
    params;

  // 1. Primary ZeroGPU Space: alexnasa/Wan2.2-Animate-ZEROGPU (/animate_scene)
  if (namedEndpoints['/animate_scene']) {
    const hfMode = hasCustomBackground ? 'Pose Retarget' : 'Character Swap';
    const resChoice = resolutionChoice === 'High Res' ? 'Medium Res' : 'Low Res';
    return {
      fnSlug: 'animate_scene',
      dataArgs: [videoFileData, maxDurationSec, imageFileData, hfMode, resChoice],
    };
  }

  // 2. Secondary ZeroGPU Space: Cesimbingol54/wan-animate-demo (/character_animate)
  if (namedEndpoints['/character_animate']) {
    const isPortrait = aspectRatio === '9:16';
    const width = isPortrait ? (resolutionChoice === 'High Res' ? 640 : 480) : resolutionChoice === 'High Res' ? 832 : 640;
    const height = isPortrait ? (resolutionChoice === 'High Res' ? 832 : 640) : resolutionChoice === 'High Res' ? 480 : 384;
    const steps = resolutionChoice === 'High Res' ? 16 : 12;
    const safePrompt =
      directive.slice(0, 280) ||
      "Preserve the character's identity exactly. Replicate the person's movements, gestures, facial expressions and lip sync from the driving clip.";
    return {
      fnSlug: 'character_animate',
      dataArgs: [videoFileData, imageFileData, safePrompt, steps, height, width],
    };
  }

  // 3. Generic / DashScope-backed Spaces (e.g. IA7Cast/Wan2.2-Animate /predict)
  const epKeys = Object.keys(namedEndpoints);
  const chosenKey =
    epKeys.find((k) => k.includes('animate') || k.includes('predict') || k.includes('submit')) ||
    epKeys[0] ||
    '/predict';
  const fnSlug = chosenKey.replace(/^\/+/, '');
  const schemaParams = Array.isArray(namedEndpoints[chosenKey]?.parameters)
    ? namedEndpoints[chosenKey].parameters
    : [];

  const dataArgs = schemaParams.map((p: any) => {
    const pName = String(p?.parameter_name || '').toLowerCase();
    const comp = String(p?.component || '').toLowerCase();
    const enumVals: string[] = Array.isArray(p?.type?.enum) ? p.type.enum.map(String) : [];

    if (comp === 'video' || pName.includes('video')) {
      return videoFileData;
    }
    if (comp === 'image' || pName.includes('img') || pName.includes('frame') || pName.includes('ref') || pName.includes('char')) {
      return imageFileData;
    }
    // Exact enum matching first (fixes model_id / model bug where "model".includes("mode")!)
    if (enumVals.length > 0) {
      if (enumVals.includes('wan2.2-animate-mix') || enumVals.includes('wan2.2-animate-move')) {
        const wanted = hasCustomBackground ? 'wan2.2-animate-move' : 'wan2.2-animate-mix';
        return enumVals.includes(wanted) ? wanted : enumVals[0];
      }
      if (enumVals.includes('wan-pro') || enumVals.includes('wan-std')) {
        const wanted = resolutionChoice === 'High Res' ? 'wan-pro' : 'wan-std';
        return enumVals.includes(wanted) ? wanted : enumVals[0];
      }
      if (enumVals.includes('Character Swap') || enumVals.includes('Pose Retarget')) {
        const wanted = hasCustomBackground ? 'Pose Retarget' : 'Character Swap';
        return enumVals.includes(wanted) ? wanted : enumVals[0];
      }
      if (enumVals.includes('Low Res') || enumVals.includes('Medium Res')) {
        const wanted = resolutionChoice === 'High Res' ? 'Medium Res' : 'Low Res';
        return enumVals.includes(wanted) ? wanted : enumVals[0];
      }
      return p?.parameter_default ?? enumVals[0];
    }
    if (pName.includes('duration') || pName.includes('max_dur')) {
      return maxDurationSec;
    }
    if (pName.includes('prompt') || pName.includes('text')) {
      return directive.slice(0, 320);
    }
    if (pName === 'mode' || pName === 'rc_str') {
      return hasCustomBackground ? 'Pose Retarget' : p?.parameter_default || 'Character Swap';
    }
    if (pName.includes('res')) {
      return resolutionChoice === 'High Res' ? 'Medium Res' : p?.parameter_default || 'Low Res';
    }
    return p?.parameter_default ?? null;
  });

  return { fnSlug, dataArgs };
}

async function runWanHfZeroGpuSegment(params: {
  sourceSegmentPath: string;
  replacedKeyframePath: string;
  segment: MotionTimelineSegment;
  aspectRatio: '16:9' | '9:16' | '1:1';
  directive: string;
  outRawPath: string;
  hasCustomBackground?: boolean;
  onProgress?: (detail: string) => void;
}): Promise<{ spaceUsed: string; tokenMode: string }> {
  const hfSettings = getHuggingFaceRuntimeSettings();
  const now = Date.now();
  const allCandidateSpaces = Array.from(
    new Set([
      hfSettings.spaceId,
      DEFAULT_HF_ZEROGPU_SPACE,
      'Cesimbingol54/wan-animate-demo',
      'IA7Cast/Wan2.2-Animate',
    ])
  );
  const healthySpaces = allCandidateSpaces.filter((id) => (hfSpaceCooldownUntil.get(id) || 0) <= now);
  const candidateSpaces = healthySpaces.length > 0 ? healthySpaces : allCandidateSpaces;
  const tokenEntries = buildOrderedHfTokenEntries(hfSettings.tokens);

  const maxDur = Math.max(2, Math.min(10, Math.ceil(params.segment.durationSec || 4)));
  const compactVideoPath = `${params.outRawPath}.hf_in.mp4`;
  params.onProgress?.('đang nén gọn clip điều khiển 24fps trước khi gửi ZeroGPU...');
  const drivingVideoPath = await prepareCompactHfDrivingVideo({
    sourceSegmentPath: params.sourceSegmentPath,
    outCompactPath: compactVideoPath,
    maxDurationSec: maxDur,
    isHighRes: hfSettings.resolutionChoice === 'High Res',
  });

  let lastError = 'Không kết nối được tới HuggingFace ZeroGPU Space nào.';

  try {
    for (const spaceId of candidateSpaces) {
      let spaceHost = '';
      let namedEndpoints: Record<string, any> = {};
      try {
        const metaRes = await fetch(`https://huggingface.co/api/spaces/${spaceId}`, {
          signal: AbortSignal.timeout(12_000),
        });
        if (!metaRes.ok) {
          lastError = `Space ${spaceId} trả về HTTP ${metaRes.status}.`;
          hfSpaceCooldownUntil.set(spaceId, Date.now() + 5 * 60_000);
          continue;
        }
        const meta = (await metaRes.json()) as any;
        if (meta?.runtime?.stage !== 'RUNNING' || !meta?.host) {
          lastError = `Space ${spaceId} hiện không RUNNING (trạng thái: ${meta?.runtime?.stage || 'unknown'}).`;
          hfSpaceCooldownUntil.set(spaceId, Date.now() + 10 * 60_000);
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
        if (Object.keys(namedEndpoints).length === 0) {
          lastError = `Space ${spaceId} không công khai Gradio API endpoint.`;
          hfSpaceCooldownUntil.set(spaceId, Date.now() + 10 * 60_000);
          continue;
        }
      } catch (err: any) {
        lastError = `Lỗi thăm dò ${spaceId}: ${String(err?.message || err).slice(0, 120)}`;
        continue;
      }

      // Cache uploaded Gradio paths per Space so switching HF tokens does not re-upload files
      let cachedVideoUploadPath = '';
      let cachedFrameUploadPath = '';

      for (const tokEntry of tokenEntries) {
        const hfToken = tokEntry.token;
        const headersJson: Record<string, string> = { 'Content-Type': 'application/json' };
        const headersAuth: Record<string, string> = {};
        if (hfToken) {
          headersJson.Authorization = `Bearer ${hfToken}`;
          headersAuth.Authorization = `Bearer ${hfToken}`;
        }

        try {
          if (!cachedVideoUploadPath || !cachedFrameUploadPath) {
            params.onProgress?.(`đang tải clip & ảnh nhân vật lên ${spaceId} (${tokEntry.label})...`);
            cachedVideoUploadPath = await uploadFileToGradioHost(
              spaceHost,
              drivingVideoPath,
              'video/mp4',
              hfToken
            );
            cachedFrameUploadPath = await uploadFileToGradioHost(
              spaceHost,
              params.replacedKeyframePath,
              'image/png',
              hfToken
            );
          }

          const videoFileData = buildGradioFileData(cachedVideoUploadPath, drivingVideoPath, 'video/mp4');
          const imageFileData = buildGradioFileData(cachedFrameUploadPath, params.replacedKeyframePath, 'image/png');

          const { fnSlug, dataArgs } = buildHfGradioPayload({
            namedEndpoints,
            videoFileData,
            imageFileData,
            maxDurationSec: maxDur,
            hasCustomBackground: Boolean(params.hasCustomBackground),
            resolutionChoice: hfSettings.resolutionChoice,
            aspectRatio: params.aspectRatio,
            directive: params.directive,
          });

          params.onProgress?.(`đã gửi lệnh Wan2.2-Animate tới ${spaceId} (${tokEntry.label}) — chờ hàng đợi ZeroGPU...`);
          const callRes = await fetch(`${spaceHost}/gradio_api/call/${fnSlug}`, {
            method: 'POST',
            headers: headersJson,
            body: JSON.stringify({ data: dataArgs }),
            signal: AbortSignal.timeout(45_000),
          });
          if (!callRes.ok) {
            const errBody = await callRes.text().catch(() => '');
            lastError = `ZeroGPU ${spaceId} (${tokEntry.label}) từ chối HTTP ${callRes.status}: ${errBody.slice(0, 150)}`;
            if (callRes.status === 401 || callRes.status === 403) {
              cachedVideoUploadPath = '';
              cachedFrameUploadPath = '';
            }
            if (isHfQuotaError(lastError)) {
              hfTokenCooldownUntil.set(tokEntry.key, Date.now() + (parseHfQuotaCooldownMs(lastError) || 20 * 60_000));
            }
            if (isHfSpaceBrokenError(lastError)) {
              hfSpaceCooldownUntil.set(spaceId, Date.now() + 10 * 60_000);
              break;
            }
            continue;
          }
          const callJson = (await callRes.json()) as { event_id?: string };
          if (!callJson?.event_id) {
            lastError = `Space ${spaceId} không trả về event_id.`;
            continue;
          }

          // Stream Gradio SSE incrementally up to 7.5 minutes — aborts immediately on error/quota!
          const sseRes = await fetch(`${spaceHost}/gradio_api/call/${fnSlug}/${encodeURIComponent(callJson.event_id)}`, {
            method: 'GET',
            headers: headersAuth,
            signal: AbortSignal.timeout(450_000),
          });
          if (!sseRes.ok) {
            lastError = `ZeroGPU stream lỗi HTTP ${sseRes.status} (${spaceId}).`;
            continue;
          }

          const parsedSse = await readGradioSseStream(sseRes, (detail) => {
            params.onProgress?.(`${spaceId} (${tokEntry.label}): ${detail}`);
          });
          if (parsedSse.status !== 'complete' || !Array.isArray(parsedSse.data)) {
            const errDetail = parsedSse.errorMessage || 'ZeroGPU không trả về video hoàn chỉnh.';
            lastError = `ZeroGPU ${spaceId} (${tokEntry.label}): ${errDetail.slice(0, 200)}`;
            if (isHfQuotaError(errDetail)) {
              hfTokenCooldownUntil.set(tokEntry.key, Date.now() + (parseHfQuotaCooldownMs(errDetail) || 20 * 60_000));
              params.onProgress?.(`${tokEntry.label} chạm hạn mức ZeroGPU — đang chuyển sang token tiếp theo...`);
              continue;
            }
            if (isHfSpaceBrokenError(errDetail)) {
              hfSpaceCooldownUntil.set(spaceId, Date.now() + 10 * 60_000);
              break;
            }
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

          params.onProgress?.(`đang tải video kết quả từ ${spaceId}...`);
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
            tokenMode: tokEntry.label,
          };
        } catch (err: any) {
          lastError = `Space ${spaceId} (${tokEntry.label}): ${String(err?.message || err).slice(0, 180)}`;
          if (isHfQuotaError(lastError)) {
            hfTokenCooldownUntil.set(tokEntry.key, Date.now() + (parseHfQuotaCooldownMs(lastError) || 20 * 60_000));
          }
        }
      }
    }
  } finally {
    try {
      if (drivingVideoPath === compactVideoPath && fs.existsSync(compactVideoPath)) {
        fs.unlinkSync(compactVideoPath);
      }
    } catch {
      // ignore cleanup
    }
  }

  throw new Error(
    `Wan2.2-Animate HuggingFace ZeroGPU hiện đang quá tải hoặc hết hạn mức miễn phí (${lastError}). Hãy thêm thêm HF_TOKEN miễn phí vào bảng cấu hình HF ZeroGPU, chọn Low Res, hoặc chờ vài phút rồi bấm Chạy tiếp phân đoạn lỗi.`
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
  onProgress?: (detail: string) => void;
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
      aspectRatio,
      directive,
      outRawPath: rawOutPath,
      hasCustomBackground,
      onProgress: params.onProgress,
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
      settingDetail: hasCustomBackground
        ? params.sceneBackground?.description?.trim() ||
          'Exact locked environment shown in the starting keyframe — keep 100% identical background with zero drift'
        : params.segment.settingAndProps,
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
    const museRefs = [params.replacedKeyframeDataUrl];
    if (hasCustomBackground && params.sceneBackground?.imageDataUrl) {
      museRefs.push(params.sceneBackground.imageDataUrl);
    }
    const vid = await generateVideoBufferViaMuse2Api({
      prompt: directive,
      aspectRatio: aspectRatio === '9:16' ? '9:16' : '16:9',
      durationSec: Math.max(4, Math.min(10, Math.round(params.segment.durationSec))),
      referenceImageDataUrl: params.replacedKeyframeDataUrl,
      referenceImages: museRefs,
      extra: hasCustomBackground
        ? 'Animate smoothly starting strictly from Image #1 exact pose, framing, lighting, and replaced outfit. LOCK the background 100% identically to Image #1 and Image #2 (Unified Master Background) with ZERO scene/room drift. Execute ONLY the specified motion sequence.'
        : 'Animate smoothly starting strictly from Image #1 exact pose, framing, lighting, and replaced outfit. Execute ONLY the specified motion sequence without adding extra actions or changing camera angle.',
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
