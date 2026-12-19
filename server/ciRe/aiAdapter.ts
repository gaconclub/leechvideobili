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
  }>;
  outputConfig: CiReOutputConfig;
}): Promise<CiReAiCallResult<SceneAnalysisAiOutput>> {
  const sampleThumbPaths = params.scenes
    .filter((s) => s.thumbnailPath && fs.existsSync(s.thumbnailPath))
    .slice(0, 6)
    .map((s) => s.thumbnailPath as string);

  const sceneTable = params.scenes
    .slice(0, 60)
    .map(
      (s) =>
        `#${s.sceneIndex} [${s.startSec.toFixed(1)}s–${s.endSec.toFixed(1)}s | ${s.durationSec.toFixed(1)}s | motion:${s.motionEnergy}] thoại: "${(s.dialogueText || '').slice(0, 140)}"`
    )
    .join('\n');

  const systemPrompt = `Bạn là chuyên gia phân tích nội dung và dựng phim chuyên nghiệp cho hệ thống CI-RE · AI Auto Re-Editor.
Nhiệm vụ: phân tích video nguồn dựa trên danh sách phân cảnh thực tế, mức chuyển động, lời thoại (nếu có) và ảnh khung hình đính kèm (nếu có).
Đánh giá trung thực từng cảnh, không bịa thông tin không có căn cứ. Trả lời bằng tiếng Việt rõ ràng.`;

  const userPrompt = `Video nguồn: ${params.fileName} (${params.durationSec.toFixed(1)}s)
Ngôn ngữ đầu ra: ${params.outputConfig.narrationLanguage}
Tỷ lệ đích: ${params.outputConfig.aspectRatio}
Toàn bộ transcript (nếu có): ${(params.transcriptFull || 'Không có lời thoại hoặc chưa phát hiện thoại').slice(0, 2200)}

Danh sách phân cảnh đã tách bằng FFmpeg:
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
  const candidateRows: string[] = [];
  for (const sc of params.scenes) {
    if (params.excludedSceneIds.includes(sc.sceneId)) continue;
    for (const c of sc.candidates) {
      if (c.excludedByUser) continue;
      candidateRows.push(
        `- ${c.candidateId} (scene=${sc.sceneId}, src=${c.sourceStartSeconds.toFixed(2)}s..${c.sourceEndSeconds.toFixed(2)}s, dur=${c.durationSeconds.toFixed(2)}s, imp=${sc.importanceScore}, qual=${sc.qualityScore}, climax=${sc.isClimax}, end=${sc.isEnding}, dup=${sc.isDuplicate}, pinned=${params.pinnedCandidateIds.includes(c.candidateId)}): ${sc.description.slice(0, 120)} | thoại: ${(c.dialogueText || sc.dialogueText || '').slice(0, 90)}`
      );
    }
  }

  const systemPrompt = `Bạn là đạo diễn dựng phim AI cho CI-RE · AI Auto Re-Editor.
QUY TẮC BẮT BUỘC TUYỆT ĐỐI:
- Mỗi đoạn trích nguồn (segment) KHÔNG BAO GIỜ được dài quá ${CI_RE_MAX_SOURCE_SEGMENT_DURATION.toFixed(1)} giây (sourceEndSeconds - sourceStartSeconds <= ${CI_RE_MAX_SOURCE_SEGMENT_DURATION.toFixed(1)}).
- Chỉ chọn các candidateId CÓ TRONG DANH SÁCH cung cấp.
- Có thể tái sắp xếp thứ tự cảnh để tạo mở đầu hấp dẫn, diễn biến mạch lạc, cao trào và kết thúc hợp lý theo chế độ "${params.editMode}".
- Loại bỏ cảnh trùng lặp, ít giá trị hoặc chất lượng thấp.
- Giữ lại các candidate đã được người dùng ghim (pinned=true).
- Tổng thời lượng các segment nên xấp xỉ ${params.targetDurationSeconds}s.`;

  const userPrompt = `Chế độ biên tập: ${params.editMode}
Yêu cầu bổ sung của người dùng: ${params.customPrompt || 'Không có'}
Mục tiêu thời lượng: ${params.targetDurationSeconds} giây
Tỷ lệ khung hình: ${params.outputConfig.aspectRatio}
Ngôn ngữ lời bình: ${params.outputConfig.narrationLanguage} (${params.outputConfig.voiceStyle}, ${params.outputConfig.voiceGender})
Tóm tắt video: ${params.analysis?.summary || 'Chưa có tóm tắt'}

Danh sách ứng viên phân đoạn (tất cả <= 8.0s):
${candidateRows.slice(0, 90).join('\n')}

Hãy lập kế hoạch biên tập (structure: MỞ ĐẦU, DIỄN BIẾN, CAO TRÀO, KẾT THÚC) và trả về orderedSelection.`;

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
  segments: Array<{
    segmentId: string;
    sceneId: string;
    durationSeconds: number;
    description: string;
    dialogueText: string;
    narrationHint?: string;
  }>;
}): Promise<
  CiReAiCallResult<{
    items: Array<{ segmentId: string; text: string }>;
  }>
> {
  const segLines = params.segments
    .map(
      (s, i) =>
        `#${i + 1} [${s.segmentId} | ${s.durationSeconds.toFixed(1)}s | tối đa ~${Math.max(5, Math.round(s.durationSeconds * 2.8))} từ]: cảnh="${s.description.slice(0, 120)}" | thoại gốc="${(s.dialogueText || '').slice(0, 90)}" | gợi ý="${(s.narrationHint || '').slice(0, 80)}"`
    )
    .join('\n');

  const systemPrompt = `Bạn là biên kịch lời bình chuyên nghiệp cho video ngắn/recap.
Viết lời bình bằng ngôn ngữ: ${params.language}.
Phong cách giọng đọc: ${params.voiceStyle} (${params.voiceGender}).
Yêu cầu: mỗi câu ngắn gọn vừa đúng thời lượng phân đoạn (không dài hơn khả năng đọc trong durationSeconds), mạch lạc, liền mạch từ cảnh trước sang cảnh sau, không dùng emoji hay ký hiệu markdown.`;

  const userPrompt = `Bối cảnh video: ${params.summary || 'Video biên tập lại từ nguồn thực tế'}

Danh sách phân đoạn trên timeline:
${segLines}

Hãy viết lời bình tương ứng cho từng segmentId.`;

  const responseSchemaHint = {
    type: 'OBJECT',
    properties: {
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
    required: ['items'],
  };

  return callCiReStructuredAi<{ items: Array<{ segmentId: string; text: string }> }>({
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
