import fs from 'fs';
import { getMuse2ApiStatus, chatWithMuse2ApiSparkFailover } from '../muse2api';
import { getGeminiPoolSummary } from '../geminiPool';
import { detectLocalAiStatus, callLocalOllamaChat } from '../localAi';
import { callGeminiStructuredJson, parseLooseJsonObject } from '../channelIntelligence/aiOrchestratorService';
import {
  CI_RE_MAX_SOURCE_SEGMENT_DURATION,
  type CiReAnalysisResult,
  type CiReCreativePlan,
  type CiReEditMode,
  type CiReEdl,
  type CiReOutputConfig,
  type CiReSceneSegment,
  type CiReSystemCapabilities,
} from '../../src/types/ciRe';

export interface CiReAiCallResult<T> {
  data: T;
  providerUsed: string;
  modelUsed: string;
  warnings: string[];
}

export async function checkCiReAiReadiness(): Promise<CiReSystemCapabilities['aiProviders']> {
  const [muse, ollama] = await Promise.all([
    getMuse2ApiStatus(false).catch(() => ({
      reachable: false,
      ready: false,
      accountsCount: 0,
      status: 'offline',
      error: 'Không kết nối được Muse2API',
    })),
    detectLocalAiStatus(undefined, false).catch(() => ({
      ollamaReachable: false,
      ollamaModels: [] as string[],
      ollamaError: 'Ollama chưa chạy',
      whisperAvailable: false,
    })),
  ]);

  const geminiSummary = getGeminiPoolSummary();
  const geminiConfigured = geminiSummary.healthy > 0 || geminiSummary.enabled > 0;

  return {
    muse2api: {
      configured: Boolean(muse.ready && muse.reachable),
      label: 'AI Muse (Muse2API)',
      accountsCount: Number(muse.accountsCount || 0),
      message: muse.ready && muse.reachable
        ? `Sẵn sàng (${muse.accountsCount || 1} tài khoản)`
        : (muse as any).error || 'Chưa kết nối hoặc chưa có tài khoản Muse hoạt động',
    },
    gemini: {
      configured: geminiConfigured,
      label: 'Gemini API Pool',
      keysCount: geminiSummary.healthy,
      message: geminiConfigured
        ? `Sẵn sàng (${geminiSummary.healthy}/${geminiSummary.total} key khả dụng)`
        : 'Chưa cấu hình GEMINI_API_KEY hoặc tài khoản Gemini Pool',
    },
    ollama: {
      configured: Boolean((ollama as any).ollamaReachable && ((ollama as any).ollamaModels?.length || 0) > 0),
      label: 'Ollama Local Offline',
      model: (ollama as any).ollamaModels?.[0] || null,
      message:
        (ollama as any).ollamaReachable && ((ollama as any).ollamaModels?.length || 0) > 0
          ? `Sẵn sàng (${(ollama as any).ollamaModels[0]})`
          : (ollama as any).ollamaError || 'Ollama chưa chạy hoặc chưa tải model',
    },
  };
}

/**
 * Unified structured JSON caller with failover order:
 * 1) AI Muse (Muse2API) — matches user preference when Gemini hits quota/503
 * 2) Gemini API Pool (via existing channelIntelligence orchestrator)
 * 3) Ollama Local Offline
 * Never returns fabricated mock data; throws clear Vietnamese error if all fail.
 */
async function callCiReStructuredAi<T>(params: {
  label: string;
  systemPrompt: string;
  userPrompt: string;
  responseSchemaHint: Record<string, unknown>;
  imagePaths?: string[];
  timeoutSec?: number;
}): Promise<CiReAiCallResult<T>> {
  const warnings: string[] = [];
  const errors: string[] = [];
  const schemaText = JSON.stringify(params.responseSchemaHint, null, 2);

  // 1) Try AI Muse first
  try {
    const museStatus = await getMuse2ApiStatus(false).catch(() => null);
    if (museStatus?.reachable && museStatus?.ready) {
      const museRes = await chatWithMuse2ApiSparkFailover(
        [
          {
            role: 'system',
            content: `${params.systemPrompt}\n\nCHỈ trả về DUY NHẤT 1 JSON object hợp lệ (không markdown, không lời giải thích) khớp cấu trúc:\n${schemaText}`,
          },
          {
            role: 'user',
            content: params.userPrompt,
          },
        ],
        {
          timeoutSec: params.timeoutSec || 120,
          label: `ci-re:${params.label}`,
          attachments: params.imagePaths?.filter((p) => fs.existsSync(p)).slice(0, 6),
        }
      );
      const parsed = parseLooseJsonObject<T>(museRes.text);
      return {
        data: parsed,
        providerUsed: 'muse2api',
        modelUsed: `muse-spark (${museRes.accountLabel || 'Muse'})`,
        warnings,
      };
    }
    errors.push('AI Muse chưa sẵn sàng.');
  } catch (err: any) {
    const msg = String(err?.message || err);
    warnings.push(`AI Muse gặp lỗi: ${msg.slice(0, 140)}`);
    errors.push(`AI Muse: ${msg}`);
  }

  // 2) Try Gemini Pool
  try {
    const geminiSummary = getGeminiPoolSummary();
    if (geminiSummary.enabled > 0 || geminiSummary.healthy > 0) {
      const gem = await callGeminiStructuredJson<T>({
        ownerId: 'local',
        agent: 'CONTENT_ANALYST',
        systemInstruction: params.systemPrompt,
        prompt: params.userPrompt,
        responseSchema: params.responseSchemaHint,
        imagePaths: params.imagePaths?.filter((p) => fs.existsSync(p)).slice(0, 12),
        label: `CI-RE ${params.label}`,
      });
      return {
        data: gem.data,
        providerUsed: 'gemini',
        modelUsed: gem.modelUsed,
        warnings,
      };
    }
    errors.push('Gemini API chưa được cấu hình.');
  } catch (err: any) {
    const msg = String(err?.message || err);
    warnings.push(`Gemini API gặp lỗi: ${msg.slice(0, 140)}`);
    errors.push(`Gemini: ${msg}`);
  }

  // 3) Try Ollama Local Offline
  try {
    const imgsBase64 = (params.imagePaths || [])
      .filter((p) => fs.existsSync(p))
      .slice(0, 4)
      .map((p) => fs.readFileSync(p).toString('base64'));
    const ollamaRes = await callLocalOllamaChat({
      systemPrompt: `${params.systemPrompt}\n\nTrả về JSON hợp lệ duy nhất khớp cấu trúc:\n${schemaText}`,
      userPrompt: params.userPrompt,
      jsonMode: true,
      imagesBase64: imgsBase64.length > 0 ? imgsBase64 : undefined,
      timeoutMs: 180_000,
    });
    const parsed = parseLooseJsonObject<T>(ollamaRes.text);
    return {
      data: parsed,
      providerUsed: 'ollama',
      modelUsed: ollamaRes.model,
      warnings,
    };
  } catch (err: any) {
    const msg = String(err?.message || err);
    errors.push(`Ollama: ${msg}`);
  }

  throw new Error(
    `Không có nhà cung cấp AI nào xử lý được "${params.label}". Chi tiết: ${errors.join(' | ').slice(0, 400)}`
  );
}

export interface SceneAnalysisAiOutput {
  summary: string;
  mainTopic: string;
  narrativeArc: string;
  keyEvents: Array<{ timestampSec: number; description: string }>;
  scenes: Array<{
    sceneIndex: number;
    description: string;
    characters: string[];
    costumeOrVisualCue: string;
    setting: string;
    action: string;
    emotion: string;
    shotType: 'wide' | 'medium' | 'closeup' | 'unknown';
    cameraMovement: string;
    importanceScore: number;
    qualityScore: number;
    isDuplicate: boolean;
    isLowValue: boolean;
    isClimax: boolean;
    isEnding: boolean;
    tags: string[];
  }>;
}

function sampleItemsEvenly<T>(items: T[], maxCount: number): T[] {
  if (items.length <= maxCount) return items;
  if (maxCount <= 1) return [items[0]];
  const picked: T[] = [];
  const used = new Set<number>();
  for (let i = 0; i < maxCount; i++) {
    const idx = Math.round((i * (items.length - 1)) / (maxCount - 1));
    if (!used.has(idx)) {
      used.add(idx);
      picked.push(items[idx]);
    }
  }
  return picked;
}

export async function analyzeFramesAndNarrativeWithAi(params: {
  fileName: string;
  durationSec: number;
  transcriptFull: string;
  scenes: Array<{
    sceneIndex: number;
    startSec: number;
    endSec: number;
    durationSec: number;
    motionEnergy: number;
    dialogueText: string;
    thumbnailPath?: string;
    isDuplicate?: boolean;
  }>;
  outputConfig: CiReOutputConfig;
}): Promise<CiReAiCallResult<SceneAnalysisAiOutput>> {
  const scenesWithThumbs = params.scenes.filter((s) => s.thumbnailPath && fs.existsSync(s.thumbnailPath));
  const sampledVisionScenes = sampleItemsEvenly(scenesWithThumbs, 12);
  const sampleThumbPaths = sampledVisionScenes.map((s) => s.thumbnailPath as string);
  const imageMappingText =
    sampledVisionScenes.length > 0
      ? sampledVisionScenes
          .map((s, idx) => `Ảnh ${idx + 1} = Cảnh #${s.sceneIndex} (${s.startSec.toFixed(1)}s–${s.endSec.toFixed(1)}s)`)
          .join(', ')
      : 'Không có ảnh đính kèm.';

  const sceneTable = params.scenes
    .slice(0, 64)
    .map(
      (s) =>
        `#${s.sceneIndex} [${s.startSec.toFixed(1)}s–${s.endSec.toFixed(1)}s | ${s.durationSec.toFixed(1)}s | motion:${s.motionEnergy}${s.isDuplicate ? ' | nghi_lặp' : ''}] thoại: "${(s.dialogueText || '').slice(0, 140)}"`
    )
    .join('\n');

  const systemPrompt = `Bạn là chuyên gia phân tích nội dung và dựng phim chuyên nghiệp cho hệ thống CI-RE · AI Auto Re-Editor.
Nhiệm vụ: phân tích video nguồn dựa trên danh sách phân cảnh thực tế, chỉ số chuyển động (motion 0–100 đo từ khung hình), lời thoại (nếu có) và các ảnh khung hình rải đều toàn bộ video đính kèm.
QUY TẮC CHẤM ĐIỂM TRUNG THỰC:
- KHÔNG chấm mọi cảnh gần giống nhau. Hãy phân hóa rõ ràng importanceScore (15–98) và qualityScore (25–98) theo giá trị nội dung, bối cảnh, nhân vật, hành động, biểu cảm và góc máy thực tế.
- Đánh dấu chính xác isDuplicate=true cho các cảnh lặp góc/bối cảnh giống cảnh trước đó.
- Đánh dấu isLowValue=true cho cảnh tĩnh, chuyển tiếp nhạt, thừa thãi, mở đầu lan man hoặc không mang thông tin mới.
- Đánh dấu isClimax=true cho 1–3 khoảnh khắc cao trào/ấn tượng/hấp dẫn nhất của toàn video.
- Gắn tag "hook" cho các cảnh có thể dùng làm mở đầu gây tò mò (thường nằm ở giữa hoặc cuối video).
Trả lời bằng tiếng Việt rõ ràng, không bịa chi tiết không có căn cứ.`;

  const userPrompt = `Video nguồn: ${params.fileName} (${params.durationSec.toFixed(1)}s)
Ngôn ngữ đầu ra: ${params.outputConfig.narrationLanguage}
Tỷ lệ đích: ${params.outputConfig.aspectRatio}
Toàn bộ transcript (nếu có): ${(params.transcriptFull || 'Không có lời thoại hoặc chưa phát hiện thoại').slice(0, 2600)}

Ánh xạ ảnh khung hình đính kèm (rải đều từ đầu đến cuối video):
${imageMappingText}

Danh sách phân cảnh đã tách từ điểm chuyển cảnh & âm thanh thực tế:
${sceneTable}

Hãy trả về phân tích tổng thể và đánh giá chi tiết từng phân cảnh (sceneIndex khớp danh sách trên).`;

  const responseSchemaHint = {
    type: 'OBJECT',
    properties: {
      summary: { type: 'STRING' },
      mainTopic: { type: 'STRING' },
      narrativeArc: { type: 'STRING' },
      keyEvents: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            timestampSec: { type: 'NUMBER' },
            description: { type: 'STRING' },
          },
          required: ['timestampSec', 'description'],
        },
      },
      scenes: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            sceneIndex: { type: 'NUMBER' },
            description: { type: 'STRING' },
            characters: { type: 'ARRAY', items: { type: 'STRING' } },
            costumeOrVisualCue: { type: 'STRING' },
            setting: { type: 'STRING' },
            action: { type: 'STRING' },
            emotion: { type: 'STRING' },
            shotType: { type: 'STRING' },
            cameraMovement: { type: 'STRING' },
            importanceScore: { type: 'NUMBER' },
            qualityScore: { type: 'NUMBER' },
            isDuplicate: { type: 'BOOLEAN' },
            isLowValue: { type: 'BOOLEAN' },
            isClimax: { type: 'BOOLEAN' },
            isEnding: { type: 'BOOLEAN' },
            tags: { type: 'ARRAY', items: { type: 'STRING' } },
          },
          required: ['sceneIndex', 'description', 'action', 'importanceScore', 'qualityScore'],
        },
      },
    },
    required: ['summary', 'mainTopic', 'narrativeArc', 'scenes'],
  };

  return callCiReStructuredAi<SceneAnalysisAiOutput>({
    label: 'video-analysis',
    systemPrompt,
    userPrompt,
    responseSchemaHint,
    imagePaths: sampleThumbPaths,
    timeoutSec: 120,
  });
}

export interface CreativePlanAiOutput {
  objective: string;
  contentSummary: string;
  structure: Array<{
    sectionName: string;
    goal: string;
    candidateIds: string[];
  }>;
  orderedSelection: Array<{
    candidateId: string;
    sourceStartSeconds: number;
    sourceEndSeconds: number;
    reason: string;
    transitionIn: 'cut' | 'fade' | 'dissolve';
    narrationHint: string;
  }>;
  rejectedSceneIds: string[];
  rejectionReasons: Record<string, string>;
  audioPlan: string;
  narrationPlan: string;
  subtitlePlan: string;
  manualReviewNotes: string[];
}

export async function generateCreativePlanWithAi(params: {
  editMode: CiReEditMode;
  customPrompt: string;
  targetDurationSeconds: number;
  outputConfig: CiReOutputConfig;
  analysis: CiReAnalysisResult | null;
  scenes: CiReSceneSegment[];
  pinnedCandidateIds: string[];
  excludedSceneIds: string[];
}): Promise<CiReAiCallResult<CreativePlanAiOutput>> {
  const allRows: Array<{ text: string; score: number; sceneIndex: number; mustKeep: boolean }> = [];
  for (const sc of params.scenes) {
    if (params.excludedSceneIds.includes(sc.sceneId)) continue;
    for (const c of sc.candidates) {
      if (c.excludedByUser) continue;
      const isPinned = params.pinnedCandidateIds.includes(c.candidateId);
      const mustKeep = isPinned || sc.isClimax || sc.isEnding || sc.sceneIndex === 1;
      const score = sc.importanceScore + sc.qualityScore * 0.4 + sc.motionEnergy * 0.35 - (sc.isDuplicate ? 30 : 0) - (sc.isLowValue ? 25 : 0);
      allRows.push({
        score,
        sceneIndex: sc.sceneIndex,
        mustKeep,
        text: `- ${c.candidateId} (scene=${sc.sceneId}, #${sc.sceneIndex}, src=${c.sourceStartSeconds.toFixed(2)}s..${c.sourceEndSeconds.toFixed(2)}s, dur=${c.durationSeconds.toFixed(2)}s, imp=${sc.importanceScore}, qual=${sc.qualityScore}, motion=${sc.motionEnergy}, climax=${sc.isClimax}, end=${sc.isEnding}, dup=${sc.isDuplicate}, low=${sc.isLowValue}, pinned=${isPinned}, shot=${sc.shotType}, tags=${(sc.tags || []).join('/') || '-'}): ${sc.description.slice(0, 110)}${sc.setting ? ` | bối cảnh: ${sc.setting.slice(0, 40)}` : ''}${sc.action ? ` | hành động: ${sc.action.slice(0, 45)}` : ''} | thoại: ${(c.dialogueText || sc.dialogueText || '').slice(0, 80)}`,
      });
    }
  }

  // Ensure full-video coverage when candidate count is large (never truncate off the middle/end!)
  const maxRows = 120;
  let selectedRows = allRows;
  if (allRows.length > maxRows) {
    const mustKeepRows = allRows.filter((r) => r.mustKeep);
    const others = allRows.filter((r) => !r.mustKeep);
    const remainingSlots = Math.max(0, maxRows - mustKeepRows.length);
    selectedRows = [...mustKeepRows, ...sampleItemsEvenly(others, remainingSlots)].sort(
      (a, b) => a.sceneIndex - b.sceneIndex
    );
  }
  const candidateRows = selectedRows.map((r) => r.text);

  const modeDirectives: Record<CiReEditMode, string> = {
    smart_auto:
      'Ưu tiên kể trọn vẹn một cốt chuyện mạch lạc từ đầu đến cuối (tựa review/tóm tắt phim). Có thể mở đầu bằng 1 cảnh HOOK ngắn gây tò mò (3–5s), sau đó chọn các phân cảnh chính đại diện đầy đủ Mở đầu → Diễn biến nhân quả → Cao trào → Kết thúc trọn vẹn. BỎ cảnh lặp/nhạt nhưng TUYỆT ĐỐI KHÔNG cắt đứt mạch chuyện hoặc bỏ lửng kết cục.',
    story_recap:
      'Tóm tắt toàn bộ cốt chuyện video như một bản review phim chuyên nghiệp: 1) Tóm tắt tổng thể bối cảnh, nhân vật & xung đột chính trong contentSummary. 2) Chọn lọc các phân cảnh chính nối tiếp hợp lý theo mạch nhân–quả: Mở đầu (giới thiệu nhanh bối cảnh/móc nối) → Diễn biến (từng bước phát triển sự kiện, KHÔNG nhảy cóc mất ngữ cảnh) → Cao trào (điểm bùng nổ) → Kết thúc trọn vẹn (giải quyết vấn đề, không bỏ dở). Viết narrationHint liên kết mượt từ cảnh trước sang cảnh sau.',
    cinematic_trailer:
      'Dựng theo nhịp trailer điện ảnh: cắt nhanh (2.5–5.0s/đoạn), ĐẢO thứ tự liên tục giữa các cảnh cao năng lượng, đặt teaser hấp dẫn ở đầu, tăng tốc nhịp trước cao trào rồi kết thúc bằng một khung hình đắt giá.',
    action_montage:
      'Ưu tiên các đoạn có motion cao, chuyển động/hành động nổi bật, cắt nhịp gọn (2.2–4.8s/đoạn), sắp xếp theo đường cong năng lượng tăng dần → bùng nổ → hạ màn.',
    commentary_edit:
      'Chọn các cảnh giàu thông tin/bối cảnh nhất để minh họa cho các luận điểm chính, đặt cảnh hấp dẫn nhất làm Hook, bỏ các đoạn quay tĩnh lặp lại.',
    custom_edit:
      'Bám sát tuyệt đối yêu cầu tùy chỉnh của người dùng, đồng thời vẫn loại bỏ cảnh thừa/lặp và tái cấu trúc hấp dẫn.',
  };

  const systemPrompt = `Bạn là đạo diễn dựng phim AI cho CI-RE · AI Auto Re-Editor.
QUY TẮC BẮT BUỘC TUYỆT ĐỐI:
1. Mỗi đoạn trích nguồn (segment) KHÔNG BAO GIỜ được dài quá ${CI_RE_MAX_SOURCE_SEGMENT_DURATION.toFixed(1)} giây (sourceEndSeconds - sourceStartSeconds <= ${CI_RE_MAX_SOURCE_SEGMENT_DURATION.toFixed(1)}).
2. Chỉ chọn các candidateId CÓ TRONG DANH SÁCH cung cấp.
3. TUYỆT ĐỐI KHÔNG chọn các đoạn liên tiếp nhau từ đầu (0s) đến khi đủ thời lượng! Bạn PHẢI THỰC SỰ BIÊN TẬP LẠI:
   - Trước tiên nắm rõ toàn bộ cốt chuyện (Mở đầu → Diễn biến → Cao trào → Kết thúc) và tóm tắt trọn vẹn trong contentSummary.
   - Chọn lọc có chủ đích các cảnh đắt giá trải đều từ đầu, giữa và cuối video nguồn sao cho câu chuyện LIỀN MẠCH, không bị bỏ dở hay nhảy cóc khó hiểu.
   - BỎ các cảnh thừa, cảnh lặp (dup=true), cảnh nhạt/ít giá trị (low=true) và ghi rõ lý do vào rejectedSceneIds + rejectionReasons.
   - ĐẢO THỨ TỰ kịch bản cho cuốn hút hơn (đặt cảnh Hook từ giữa/cuối lên mở đầu nếu phù hợp, trừ khi yêu cầu người dùng bắt buộc giữ nguyên trình tự thời gian hoặc mạch kể nhân–quả cần đi tuần tự).
   - Chủ động TRIM (cắt gọn sourceStartSeconds..sourceEndSeconds trong khoảng ứng viên) về độ dài linh hoạt 2.5s–7.8s cho nhịp dựng tự nhiên, KHÔNG giữ nguyên độ dài đều nhau.
4. Giữ lại các candidate đã được người dùng ghim (pinned=true).
5. Tổng thời lượng các segment phải sát mục tiêu ${params.targetDurationSeconds}s (sai số ±12%).
6. Trường narrationHint của từng đoạn phải mô tả ý chuyển tiếp tự nhiên nối từ đoạn trước sang đoạn sau (như kịch bản review phim).

HƯỚNG DẪN CHẾ ĐỘ "${params.editMode}":
${modeDirectives[params.editMode] || modeDirectives.smart_auto}`;

  const userPrompt = `Chế độ biên tập: ${params.editMode}
Yêu cầu bổ sung của người dùng: ${params.customPrompt || 'Không có (hãy tự chủ động cắt bỏ cảnh thừa, tóm tắt cốt chuyện mạch lạc từ đầu tới cuối và tái cấu trúc hấp dẫn nhất)'}
Mục tiêu thời lượng: ${params.targetDurationSeconds} giây
Tỷ lệ khung hình: ${params.outputConfig.aspectRatio}
Ngôn ngữ lời bình: ${params.outputConfig.narrationLanguage} (${params.outputConfig.voiceStyle}, ${params.outputConfig.voiceGender})
Chủ đề chính: ${params.analysis?.mainTopic || 'Chưa rõ'}
Mạch truyện tổng thể (narrativeArc): ${params.analysis?.narrativeArc || 'Chưa có'}
Tóm tắt video: ${params.analysis?.summary || 'Chưa có tóm tắt'}

Danh sách ứng viên phân đoạn trải đều toàn bộ video (tất cả <= 8.0s):
${candidateRows.join('\n')}

Hãy lập kế hoạch biên tập (structure: HOOK/MỞ ĐẦU, DIỄN BIẾN, CAO TRÀO, KẾT THÚC), ghi rõ các scene bị loại trong rejectedSceneIds và trả về orderedSelection đã được chọn lọc, cắt gọn và sắp xếp lại kịch bản.`;

  const responseSchemaHint = {
    type: 'OBJECT',
    properties: {
      objective: { type: 'STRING' },
      contentSummary: { type: 'STRING' },
      structure: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            sectionName: { type: 'STRING' },
            goal: { type: 'STRING' },
            candidateIds: { type: 'ARRAY', items: { type: 'STRING' } },
          },
          required: ['sectionName', 'goal', 'candidateIds'],
        },
      },
      orderedSelection: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            candidateId: { type: 'STRING' },
            sourceStartSeconds: { type: 'NUMBER' },
            sourceEndSeconds: { type: 'NUMBER' },
            reason: { type: 'STRING' },
            transitionIn: { type: 'STRING' },
            narrationHint: { type: 'STRING' },
          },
          required: ['candidateId', 'sourceStartSeconds', 'sourceEndSeconds', 'reason'],
        },
      },
      rejectedSceneIds: { type: 'ARRAY', items: { type: 'STRING' } },
      audioPlan: { type: 'STRING' },
      narrationPlan: { type: 'STRING' },
      subtitlePlan: { type: 'STRING' },
      manualReviewNotes: { type: 'ARRAY', items: { type: 'STRING' } },
    },
    required: ['objective', 'orderedSelection'],
  };

  return callCiReStructuredAi<CreativePlanAiOutput>({
    label: 'creative-plan',
    systemPrompt,
    userPrompt,
    responseSchemaHint,
    timeoutSec: 120,
  });
}

export async function generateNarrationScriptWithAi(params: {
  language: string;
  voiceStyle: string;
  voiceGender: string;
  summary: string;
  mainTopic?: string;
  narrativeArc?: string;
  creativeObjective?: string;
  contentSummary?: string;
  editMode?: CiReEditMode;
  totalDurationSec?: number;
  segments: Array<{
    segmentId: string;
    sceneId: string;
    durationSeconds: number;
    description: string;
    dialogueText: string;
    narrationHint?: string;
    sectionRole?: string;
  }>;
}): Promise<
  CiReAiCallResult<{
    fullScript?: string;
    items: Array<{ segmentId: string; text: string }>;
  }>
> {
  const isVi = /viet/i.test(params.language) || params.language === 'vi';
  // Vietnamese syllables are briskly spoken ~2.6–2.9 words/sec; budget ~2.45 words/sec to leave natural breathing room before cuts.
  const wordsPerSec = isVi ? 2.45 : 2.3;
  const totalWordsBudget = Math.max(
    18,
    Math.round(
      params.segments.reduce((acc, s) => acc + Math.max(1.2, s.durationSeconds - 0.25), 0) * wordsPerSec
    )
  );

  const segLines = params.segments
    .map((s, i) => {
      const effectiveDur = Math.max(1.2, s.durationSeconds - 0.25);
      const maxWords = Math.max(4, Math.round(effectiveDur * wordsPerSec));
      const minWords = Math.max(3, Math.round(maxWords * 0.72));
      return `#${i + 1}/${params.segments.length} [${s.segmentId} | ${s.durationSeconds.toFixed(1)}s | mục tiêu ${minWords}–${maxWords} từ${s.sectionRole ? ` | phần: ${s.sectionRole}` : ''}]: cảnh="${s.description.slice(0, 120)}" | thoại gốc="${(s.dialogueText || '').slice(0, 90)}" | gợi ý="${(s.narrationHint || '').slice(0, 90)}"`;
    })
    .join('\n');

  const systemPrompt = `Bạn là biên kịch review / tóm tắt phim chuyên nghiệp.
Viết kịch bản lời bình bằng ngôn ngữ: ${params.language}.
Phong cách giọng đọc: ${params.voiceStyle} (${params.voiceGender}).

QUY TRÌNH BẮT BUỘC (2 BƯỚC TRONG 1 LẦN TRẢ LỜI):
BƯỚC 1 — VIẾT CỐT TRUYỆN LIỀN MẠCH ("fullScript"):
- Tóm tắt toàn bộ cốt chuyện của video thành MỘT câu chuyện duy nhất, mạch lạc, trôi chảy từ Mở đầu → Diễn biến → Cao trào → Kết thúc (tổng khoảng ~${totalWordsBudget} từ).
- Kể chuyện tự nhiên như người thật review phim: thống nhất cách xưng hô & tên nhân vật xuyên suốt, dùng từ nối mượt mà giữa các tình tiết ("ban đầu", "thế nhưng", "ngay sau đó", "không dừng lại ở đó", "cuối cùng", ...).
- KHÔNG liệt kê rời rạc kiểu mô tả ảnh ("Cảnh này cho thấy...", "Tiếp theo là cảnh...").
- TUYỆT ĐỐI KHÔNG bỏ dở câu chuyện giữa chừng.

BƯỚC 2 — CHIA CÂU KHỚP TỪNG PHÂN ĐOẠN ("items"):
- Cắt và gọt lại từ "fullScript" sao cho MỖI segmentId nhận đúng phần lời bình tương ứng với hình ảnh đang chiếu và nằm gọn trong khoảng số từ mục tiêu (để đọc xong vừa khít trước khi chuyển cảnh, không bị dồn hoặc cắt ngang tiếng).
- Giữa hai phân đoạn liên tiếp (#i → #i+1), câu văn phải NỐI MẠCH TỰ NHIÊN (người nghe khi phát liền sẽ tưởng là một bản thu âm xuyên suốt, không thấy đứt quãng).
- Phân đoạn #1 phải mở đầu hấp dẫn, nêu rõ bối cảnh/câu hỏi thu hút.
- Phân đoạn cuối cùng (#${params.segments.length}) BẮT BUỘC khép lại trọn vẹn mạch truyện bằng một câu kết rõ ràng, có điểm rơi.
- Không dùng emoji, ký hiệu markdown, ngoặc vuông hoặc chú thích đạo diễn trong trường "text".`;

  const userPrompt = `Chế độ dựng: ${params.editMode || 'story_recap'}
Tổng thời lượng video mới: ${(params.totalDurationSec || params.segments.reduce((a, b) => a + b.durationSeconds, 0)).toFixed(1)} giây
Chủ đề chính: ${params.mainTopic || 'Chưa rõ'}
Mạch truyện gốc (narrativeArc): ${params.narrativeArc || 'Chưa có'}
Mục tiêu bản dựng: ${params.creativeObjective || 'Kể tóm tắt trọn vẹn câu chuyện liền mạch như review phim'}
Tóm tắt nội dung: ${params.contentSummary || params.summary || 'Video biên tập lại từ nguồn thực tế'}

Danh sách phân đoạn theo đúng thứ tự trên timeline mới:
${segLines}

Hãy trả về:
1. "fullScript": toàn bộ câu chuyện review liền mạch hoàn chỉnh.
2. "items": mảng tương ứng đầy đủ ${params.segments.length} segmentId, mỗi mục là một câu lời bình tự nhiên, ăn khớp hình ảnh và độ dài đọc.`;

  const responseSchemaHint = {
    type: 'OBJECT',
    properties: {
      fullScript: { type: 'STRING' },
      items: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            segmentId: { type: 'STRING' },
            text: { type: 'STRING' },
          },
          required: ['segmentId', 'text'],
        },
      },
    },
    required: ['fullScript', 'items'],
  };

  return callCiReStructuredAi<{
    fullScript?: string;
    items: Array<{ segmentId: string; text: string }>;
  }>({
    label: 'narration-script',
    systemPrompt,
    userPrompt,
    responseSchemaHint,
    timeoutSec: 120,
  });
}

export async function optimizeTimelineWithAi(params: {
  editMode: CiReEditMode;
  targetDurationSeconds: number;
  edl: CiReEdl;
  scenes: CiReSceneSegment[];
  instruction: string;
}): Promise<
  CiReAiCallResult<{
    summary: string;
    suggestions: Array<{
      type: 'reorder' | 'trim' | 'remove' | 'transition' | 'note';
      segmentId?: string;
      message: string;
      suggestedStartSec?: number;
      suggestedEndSec?: number;
      suggestedTransition?: 'cut' | 'fade' | 'dissolve';
    }>;
  }>
> {
  const segList = params.edl.segments
    .map(
      (s) =>
        `${s.order}. ${s.segmentId} (src ${s.sourceStartSeconds.toFixed(1)}s–${s.sourceEndSeconds.toFixed(1)}s = ${s.durationSeconds.toFixed(1)}s, trans=${s.transitionIn}): ${s.reason}`
    )
    .join('\n');

  const systemPrompt = `Bạn là trợ lý tối ưu timeline CI-RE. Chỉ đề xuất gợi ý cải thiện, KHÔNG tự ý ghi đè bản chỉnh tay của người dùng.
Nhớ quy tắc tuyệt đối: mọi gợi ý trim phải đảm bảo đoạn trích nguồn <= ${CI_RE_MAX_SOURCE_SEGMENT_DURATION.toFixed(1)} giây.`;

  const userPrompt = `Chế độ: ${params.editMode} | Mục tiêu: ${params.targetDurationSeconds}s | Hiện tại: ${params.edl.actualDurationSeconds.toFixed(1)}s
Yêu cầu người dùng: ${params.instruction || 'Tối ưu nhịp dựng, mở đầu và kết thúc.'}

Timeline hiện tại:
${segList}`;

  const responseSchemaHint = {
    type: 'OBJECT',
    properties: {
      summary: { type: 'STRING' },
      suggestions: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            type: { type: 'STRING' },
            segmentId: { type: 'STRING' },
            message: { type: 'STRING' },
            suggestedStartSec: { type: 'NUMBER' },
            suggestedEndSec: { type: 'NUMBER' },
            suggestedTransition: { type: 'STRING' },
          },
          required: ['type', 'message'],
        },
      },
    },
    required: ['summary', 'suggestions'],
  };

  return callCiReStructuredAi({
    label: 'timeline-optimize',
    systemPrompt,
    userPrompt,
    responseSchemaHint,
    timeoutSec: 90,
  });
}

export async function reviewRenderedQualityWithAi(params: {
  fileChecksSummary: string;
  creativeGoal: string;
  segmentCount: number;
  actualDurationSec: number;
  targetDurationSec: number;
}): Promise<CiReAiCallResult<{ notes: string[] }>> {
  const responseSchemaHint = {
    type: 'OBJECT',
    properties: {
      notes: { type: 'ARRAY', items: { type: 'STRING' } },
    },
    required: ['notes'],
  };

  return callCiReStructuredAi<{ notes: string[] }>({
    label: 'qc-review',
    systemPrompt:
      'Bạn là kiểm soát viên chất lượng dựng phim (QC). Đưa ra 2-4 nhận xét ngắn gọn, thực tế dựa đúng trên số liệu đo được.',
    userPrompt: `Mục tiêu dựng: ${params.creativeGoal}
Số phân đoạn: ${params.segmentCount}
Thời lượng thực tế: ${params.actualDurationSec.toFixed(1)}s / mục tiêu ${params.targetDurationSec}s
Kết quả kiểm tra kỹ thuật: ${params.fileChecksSummary}`,
    responseSchemaHint,
    timeoutSec: 60,
  });
}

export async function translateSubtitlesWithAi(params: {
  targetLanguage: string;
  cues: Array<{ id: string; text: string }>;
}): Promise<CiReAiCallResult<{ items: Array<{ id: string; text: string }> }>> {
  const responseSchemaHint = {
    type: 'OBJECT',
    properties: {
      items: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            id: { type: 'STRING' },
            text: { type: 'STRING' },
          },
          required: ['id', 'text'],
        },
      },
    },
    required: ['items'],
  };

  return callCiReStructuredAi({
    label: 'subtitle-translate',
    systemPrompt: `Dịch phụ đề ngắn gọn, tự nhiên sang ngôn ngữ ${params.targetLanguage}. Giữ nguyên mã id.`,
    userPrompt: JSON.stringify(params.cues.slice(0, 100)),
    responseSchemaHint,
    timeoutSec: 90,
  });
}
