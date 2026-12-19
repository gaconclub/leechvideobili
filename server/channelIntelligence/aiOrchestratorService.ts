import fs from 'fs';
import path from 'path';
import { ThinkingLevel, Type } from '@google/genai';
import {
  executeWithGeminiKeyFailover,
  getGeminiPoolSummary,
  resolveChairmanGeminiAccount,
} from '../geminiPool';
import { chatWithMuse2ApiSparkFailover } from '../muse2api';
import type {
  CiAgentId,
  CiAiTask,
  CiChannelStrategy,
  CiDataSourceType,
  CiOperationMode,
} from '../../src/types/channelIntelligence';
import { CI_AGENTS } from '../../src/types/channelIntelligence';
import { buildProjectContextBlock, SPECIALIST_AGENT_PROMPTS } from './prompts';
import {
  appendCiAuditLog,
  createCiRecommendation,
  generateCiId,
  getCiAiTaskById,
  getCiProjectById,
  getCiSettings,
  listCiMemories,
  saveCiStrategyDraft,
  upsertCiAiTask,
} from './store';

const VALID_AGENTS = new Set<CiAgentId>(CI_AGENTS.map((a) => a.id));
const activeTaskCancelSet = new Set<string>();

export function parseLooseJsonObject<T>(rawText: string): T {
  const cleaned = String(rawText || '')
    .replace(/^\uFEFF/, '')
    .replace(/```(?:json)?\s*([\s\S]*?)```/gi, '$1')
    .trim();

  if (!cleaned) {
    throw new Error('Phản hồi AI rỗng, không có dữ liệu JSON.');
  }

  try {
    const direct = JSON.parse(cleaned);
    if (direct && typeof direct === 'object') return direct as T;
  } catch {
    // scan for outermost balanced JSON object
  }

  const start = cleaned.indexOf('{');
  if (start === -1) {
    throw new Error(`AI không trả về đối tượng JSON hợp lệ: ${cleaned.slice(0, 120)}`);
  }

  let depth = 0;
  let inString = false;
  let escaped = false;
  let end = -1;

  for (let i = start; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && inString) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }

  const candidate = (
    end !== -1 ? cleaned.slice(start, end + 1) : cleaned.slice(start, cleaned.lastIndexOf('}') + 1)
  ).trim();
  if (!candidate) {
    throw new Error('Không tách được khối JSON từ phản hồi AI.');
  }

  try {
    return JSON.parse(candidate) as T;
  } catch {
    const noTrailingComma = candidate.replace(/,\s*([}\]])/g, '$1');
    return JSON.parse(noTrailingComma) as T;
  }
}

function summarizeResponseSchema(schema: Record<string, unknown>, depth = 0): string {
  if (!schema || typeof schema !== 'object') return 'object';
  const props = (schema as any).properties;
  if (props && typeof props === 'object' && depth < 3) {
    const entries = Object.entries(props).map(([k, v]: [string, any]) => {
      const t = String(v?.type || 'string').toLowerCase();
      if (t === 'object' && v?.properties) {
        return `"${k}": ${summarizeResponseSchema(v, depth + 1)}`;
      }
      if (t === 'array' && v?.items) {
        const itemDesc = v.items?.properties
          ? summarizeResponseSchema(v.items, depth + 1)
          : String(v.items?.type || 'string').toLowerCase();
        return `"${k}": [${itemDesc}]`;
      }
      if (Array.isArray(v?.enum)) {
        return `"${k}": ${v.enum.map((x: unknown) => JSON.stringify(x)).join('|')}`;
      }
      return `"${k}": ${t}`;
    });
    return `{ ${entries.join(', ')} }`;
  }
  return String((schema as any).type || 'object').toLowerCase();
}

function resolveModelCandidatesForAgent(
  ownerId: string,
  agent: CiAgentId
): string[] {
  const settings = getCiSettings(ownerId);
  const def = CI_AGENTS.find((a) => a.id === agent);
  const configured = def ? settings.modelRouting[def.recommendedModelKey] : settings.modelRouting.chairmanModel;
  const normalized = (configured || 'gemini-4-hydrogen').trim();
  const candidates = [normalized, 'gemini-4-hydrogen', 'gemini-3.5-flash-lite'];
  return Array.from(new Set(candidates.filter(Boolean)));
}

export async function callGeminiStructuredJson<T>(params: {
  ownerId: string;
  agent: CiAgentId;
  systemInstruction: string;
  prompt: string;
  responseSchema: Record<string, unknown>;
  imagePaths?: string[];
  label: string;
}): Promise<{ data: T; modelUsed: string; keyLabel: string }> {
  const modelsToTry = resolveModelCandidatesForAgent(params.ownerId, params.agent);
  const chairman = params.agent === 'GEMINI_CHAIRMAN' ? resolveChairmanGeminiAccount() : null;
  let lastError: any = null;

  const validImages = (params.imagePaths || [])
    .filter((p) => typeof p === 'string' && p.trim() && fs.existsSync(p))
    .slice(0, 12);
  const geminiContents: any =
    validImages.length > 0
      ? [
          ...validImages.map((p) => {
            const ext = path.extname(p).toLowerCase();
            const mimeType = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
            return {
              inlineData: {
                mimeType,
                data: fs.readFileSync(p).toString('base64'),
              },
            };
          }),
          { text: params.prompt },
        ]
      : params.prompt;

  for (const modelName of modelsToTry) {
    try {
      const exec = await executeWithGeminiKeyFailover(
        async ({ ai }) => {
          const response = await ai.models.generateContent({
            model: modelName,
            contents: geminiContents,
            config: {
              systemInstruction: params.systemInstruction,
              responseMimeType: 'application/json',
              responseSchema: params.responseSchema,
              ...(modelName === 'gemini-4-hydrogen'
                ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
                : {}),
            },
          });
          const text = (response.text || '').trim();
          if (!text) {
            throw new Error(`Model ${modelName} trả về phản hồi rỗng.`);
          }
          return JSON.parse(text) as T;
        },
        {
          label: params.label,
          preferredAccountId: chairman?.id,
          distributeKeys: params.agent !== 'GEMINI_CHAIRMAN',
          transientRetries: 1,
        }
      );

      return {
        data: exec.result,
        modelUsed: modelName,
        keyLabel: exec.account?.label || '',
      };
    } catch (err: any) {
      lastError = err;
      const msg = String(err?.message || err || '');
      console.warn(`[CI Orchestrator] Model ${modelName} failed for ${params.agent}:`, msg.slice(0, 220));
      if (msg.includes('Chưa phát hiện tài khoản Gemini API')) {
        break;
      }
    }
  }

  // Automatic failover to AI Muse (muse-spark) when Gemini keys hit 503/429 or are missing
  try {
    console.warn(
      `[CI Orchestrator] Gemini lỗi/hết hạn mức (${params.label}) -> Tự động chuyển sang AI Muse (muse-spark)...`
    );
    const schemaHint = summarizeResponseSchema(params.responseSchema);
    const museRes = await chatWithMuse2ApiSparkFailover(
      [
        {
          role: 'system',
          content: `${params.systemInstruction}\n\nQUY ĐỊNH ĐẦU RA BẮT BUỘC: Chỉ trả về DUY NHẤT 1 đối tượng JSON thuần túy hợp lệ (không markdown, không lời giải thích thêm) khớp đúng cấu trúc:\n${schemaHint}`,
        },
        {
          role: 'user',
          content: `${params.prompt}\n\nLưu ý: Chỉ trả về JSON hợp lệ theo cấu trúc: ${schemaHint}`,
        },
      ],
      {
        timeoutSec: 120,
        label: `muse-fallback:${params.label}`,
        ...(validImages.length > 0 ? { attachments: validImages.slice(0, 8) } : {}),
      }
    );
    const parsed = parseLooseJsonObject<T>(museRes.text);
    return {
      data: parsed,
      modelUsed: 'muse-spark (AI Muse)',
      keyLabel: museRes.accountLabel || 'AI Muse',
    };
  } catch (museErr: any) {
    console.warn(`[CI Orchestrator] AI Muse fallback failed (${params.label}):`, String(museErr?.message || museErr));
  }

  throw new Error(
    lastError?.message ||
      'Không thể thực thi tác vụ AI qua Gemini API hoặc AI Muse lúc này. Vui lòng kiểm tra tài khoản Gemini hoặc Muse2API trong Cài đặt.'
  );
}

export function getAgentRosterWithHealth(ownerId: string) {
  const settings = getCiSettings(ownerId);
  const pool = getGeminiPoolSummary();
  return {
    agents: CI_AGENTS.map((a) => ({
      ...a,
      configuredModel: settings.modelRouting[a.recommendedModelKey],
    })),
    geminiPool: {
      totalAccounts: pool.total,
      healthyAccounts: pool.healthy,
      chairmanLabel: pool.chairmanLabel,
      hasAvailableKey: pool.healthy > 0 || pool.total > 0 || Boolean(process.env.GEMINI_API_KEY?.trim()),
    },
  };
}

export async function runOrchestratorTask(params: {
  ownerId: string;
  projectId?: string | null;
  agent?: CiAgentId;
  taskType?: string;
  mode?: CiOperationMode;
  instruction: string;
  createRecommendations?: boolean;
  existingTaskId?: string;
}): Promise<CiAiTask> {
  const instruction = String(params.instruction || '').trim();
  if (!instruction) {
    throw new Error('Vui lòng nhập yêu cầu nhiệm vụ cho AI.');
  }
  if (instruction.length > 3000) {
    throw new Error('Yêu cầu nhiệm vụ quá dài (tối đa 3.000 ký tự).');
  }

  const agent: CiAgentId = params.agent && VALID_AGENTS.has(params.agent)
    ? params.agent
    : 'GEMINI_CHAIRMAN';
  const taskType = String(params.taskType || (agent === 'GEMINI_CHAIRMAN' ? 'CHAIRMAN_ORCHESTRATION' : `AGENT_${agent}`)).trim();
  const mode: CiOperationMode = params.mode || 'on_demand';
  const project = params.projectId ? getCiProjectById(params.ownerId, params.projectId) : null;
  const memories = project ? listCiMemories(params.ownerId, project.id) : [];

  const now = new Date().toISOString();
  const prevTask = params.existingTaskId
    ? getCiAiTaskById(params.ownerId, params.existingTaskId)
    : null;

  const task: CiAiTask = prevTask
    ? {
        ...prevTask,
        status: 'RUNNING',
        errorMessage: undefined,
        retryCount: prevTask.retryCount + 1,
        updatedAt: now,
      }
    : {
        id: generateCiId('aitask'),
        projectId: project?.id || null,
        ownerId: params.ownerId,
        agent,
        delegatedAgents: agent === 'GEMINI_CHAIRMAN' ? [] : [agent],
        taskType,
        mode,
        status: 'RUNNING',
        promptSummary: instruction,
        retryCount: 0,
        createdAt: now,
        updatedAt: now,
        completedAt: null,
      };

  upsertCiAiTask(task);

  const contextBlock = buildProjectContextBlock(project, memories);
  const fullPrompt = [
    contextBlock,
    '',
    `=== YÊU CẦU TỪ NGƯỜI DÙNG (${mode}) ===`,
    instruction,
    '',
    '=== YÊU CẦU ĐẦU RA JSON BẮT BUỘC ===',
    '- Phân biệt rõ dữ liệu thực tế với dữ liệu ước tính/giả thuyết.',
    '- Nếu thiếu số liệu thật từ API nền tảng, hãy đặt confidenceScore <= 60 và liệt kê rõ limitations.',
    '- Nếu là GEMINI_CHAIRMAN, hãy chọn đúng các AI chuyên môn cần huy động trong delegatedAgents (không chọn dư thừa).',
    '- Đề xuất tối đa 2 khuyến nghị hành động có đầy đủ lý do, bằng chứng, tác động, rủi ro và cách đo lường (luôn ở trạng thái chờ người dùng phê duyệt).',
  ].join('\n');

  const responseSchema = {
    type: Type.OBJECT,
    properties: {
      delegatedAgents: {
        type: Type.ARRAY,
        items: { type: Type.STRING },
        description: 'Specialist agent IDs consulted for this task.',
      },
      summary: { type: Type.STRING, description: 'Executive summary in Vietnamese.' },
      findings: {
        type: Type.ARRAY,
        items: { type: Type.STRING },
        description: 'Key structured findings distinguishing real vs estimated/hypothesis.',
      },
      dataSource: {
        type: Type.STRING,
        description: 'Primary data source type: official_api, public_metadata, user_input, estimated, or hypothesis.',
      },
      confidenceScore: {
        type: Type.NUMBER,
        description: '0 to 100 confidence score based on real data availability.',
      },
      dataCompleteness: {
        type: Type.NUMBER,
        description: '0 to 100 completeness score.',
      },
      limitations: {
        type: Type.ARRAY,
        items: { type: Type.STRING },
        description: 'Explicit gaps or limitations where conclusions cannot be guaranteed.',
      },
      recommendations: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            title: { type: Type.STRING },
            reason: { type: Type.STRING },
            evidence: { type: Type.STRING },
            expectedImpact: { type: Type.STRING },
            risk: { type: Type.STRING },
            experimentMethod: { type: Type.STRING },
            measurementMetric: { type: Type.STRING },
          },
          required: ['title', 'reason', 'evidence', 'expectedImpact', 'risk', 'experimentMethod', 'measurementMetric'],
        },
      },
      requiredApprovals: {
        type: Type.ARRAY,
        items: { type: Type.STRING },
        description: 'Actions that strictly require user approval before execution.',
      },
      nextActions: {
        type: Type.ARRAY,
        items: { type: Type.STRING },
        description: 'Ordered next practical steps.',
      },
    },
    required: [
      'delegatedAgents',
      'summary',
      'findings',
      'dataSource',
      'confidenceScore',
      'dataCompleteness',
      'limitations',
      'recommendations',
      'requiredApprovals',
      'nextActions',
    ],
  };

  try {
    const { data, modelUsed, keyLabel } = await callGeminiStructuredJson<{
      delegatedAgents: string[];
      summary: string;
      findings: string[];
      dataSource: string;
      confidenceScore: number;
      dataCompleteness: number;
      limitations: string[];
      recommendations: {
        title: string;
        reason: string;
        evidence: string;
        expectedImpact: string;
        risk: string;
        experimentMethod: string;
        measurementMetric: string;
      }[];
      requiredApprovals: string[];
      nextActions: string[];
    }>({
      ownerId: params.ownerId,
      agent,
      systemInstruction: SPECIALIST_AGENT_PROMPTS[agent],
      prompt: fullPrompt,
      responseSchema,
      label: `ci:${agent}:${taskType}`,
    });

    // Respect user cancellation if triggered mid-flight
    if (activeTaskCancelSet.has(task.id)) {
      activeTaskCancelSet.delete(task.id);
      const cancelledTask: CiAiTask = {
        ...task,
        status: 'CANCELLED',
        updatedAt: new Date().toISOString(),
      };
      return upsertCiAiTask(cancelledTask);
    }

    const validDataSources = new Set<CiDataSourceType>([
      'official_api',
      'public_metadata',
      'user_input',
      'estimated',
      'hypothesis',
    ]);
    const dataSource: CiDataSourceType = validDataSources.has(data.dataSource as CiDataSourceType)
      ? (data.dataSource as CiDataSourceType)
      : 'hypothesis';

    const delegated = Array.from(
      new Set(
        (Array.isArray(data.delegatedAgents) ? data.delegatedAgents : [])
          .map((x) => String(x || '').trim().toUpperCase())
          .filter((x): x is CiAgentId => VALID_AGENTS.has(x as CiAgentId))
      )
    );

    const recTitles: string[] = [];
    if (params.createRecommendations !== false && Array.isArray(data.recommendations)) {
      for (const rec of data.recommendations.slice(0, 3)) {
        if (!rec?.title?.trim()) continue;
        recTitles.push(rec.title.trim());
        createCiRecommendation({
          ownerId: params.ownerId,
          projectId: project?.id || null,
          sourceTaskId: task.id,
          agent,
          title: rec.title.trim().slice(0, 200),
          reason: String(rec.reason || '').trim().slice(0, 1500),
          evidence: String(rec.evidence || '').trim().slice(0, 1500),
          expectedImpact: String(rec.expectedImpact || '').trim().slice(0, 800),
          risk: String(rec.risk || '').trim().slice(0, 800),
          experimentMethod: String(rec.experimentMethod || '').trim().slice(0, 800),
          measurementMetric: String(rec.measurementMetric || '').trim().slice(0, 400),
        });
      }
    }

    const finishedAt = new Date().toISOString();
    const completedTask: CiAiTask = {
      ...task,
      delegatedAgents: delegated.length > 0 ? delegated : [agent],
      status: 'COMPLETED',
      modelUsed,
      keyLabel,
      summary: String(data.summary || '').trim(),
      findings: (Array.isArray(data.findings) ? data.findings : []).map((f) => String(f || '').trim()).filter(Boolean),
      recommendations: recTitles,
      requiredApprovals: (Array.isArray(data.requiredApprovals) ? data.requiredApprovals : [])
        .map((r) => String(r || '').trim())
        .filter(Boolean),
      nextActions: (Array.isArray(data.nextActions) ? data.nextActions : [])
        .map((n) => String(n || '').trim())
        .filter(Boolean),
      trustMeta: {
        confidenceScore: Math.max(0, Math.min(100, Math.round(Number(data.confidenceScore) || 50))),
        dataCompleteness: Math.max(0, Math.min(100, Math.round(Number(data.dataCompleteness) || 40))),
        sampleSize: memories.length,
        dataSource,
        analysisPeriod: finishedAt.slice(0, 10),
        limitations: (Array.isArray(data.limitations) ? data.limitations : [])
          .map((l) => String(l || '').trim())
          .filter(Boolean),
      },
      updatedAt: finishedAt,
      completedAt: finishedAt,
    };

    upsertCiAiTask(completedTask);
    appendCiAuditLog({
      ownerId: params.ownerId,
      action: 'AI_TASK_COMPLETED',
      targetType: 'ai_task',
      targetId: completedTask.id,
      summary: `[${agent}] hoàn thành tác vụ (${modelUsed}, độ tin cậy ${completedTask.trustMeta?.confidenceScore ?? 0}%).`,
    });
    return completedTask;
  } catch (err: any) {
    const failedAt = new Date().toISOString();
    const failedTask: CiAiTask = {
      ...task,
      status: 'FAILED',
      errorMessage: err?.message || 'Lỗi không xác định khi chạy tác vụ AI.',
      updatedAt: failedAt,
    };
    upsertCiAiTask(failedTask);
    throw err;
  }
}

export function cancelCiAiTask(ownerId: string, taskId: string): CiAiTask | null {
  const existing = getCiAiTaskById(ownerId, taskId);
  if (!existing) return null;
  if (existing.status === 'COMPLETED' || existing.status === 'CANCELLED') {
    return existing;
  }
  activeTaskCancelSet.add(taskId);
  const cancelled: CiAiTask = {
    ...existing,
    status: 'CANCELLED',
    updatedAt: new Date().toISOString(),
  };
  upsertCiAiTask(cancelled);
  appendCiAuditLog({
    ownerId,
    action: 'AI_TASK_CANCELLED',
    targetType: 'ai_task',
    targetId: taskId,
    summary: `Hủy tác vụ AI "${existing.taskType}".`,
  });
  return cancelled;
}

export async function retryCiAiTask(ownerId: string, taskId: string): Promise<CiAiTask> {
  const existing = getCiAiTaskById(ownerId, taskId);
  if (!existing) {
    throw new Error('Không tìm thấy tác vụ AI cần chạy lại.');
  }
  return runOrchestratorTask({
    ownerId,
    projectId: existing.projectId,
    agent: existing.agent,
    taskType: existing.taskType,
    mode: existing.mode,
    instruction: existing.promptSummary,
    existingTaskId: existing.id,
  });
}

export async function generateProjectStrategyWithAi(params: {
  ownerId: string;
  projectId: string;
  extraRequirements?: string;
}): Promise<CiChannelStrategy> {
  const project = getCiProjectById(params.ownerId, params.projectId);
  if (!project) {
    throw new Error('Không tìm thấy dự án kênh để tạo chiến lược.');
  }
  const memories = listCiMemories(params.ownerId, project.id);
  const contextBlock = buildProjectContextBlock(project, memories);

  const prompt = [
    contextBlock,
    '',
    'Hãy đóng vai AGENT 04 – STRATEGY PLANNER AI phối hợp cùng GEMINI CHAIRMAN để xây dựng một bản ĐỀ XUẤT CHIẾN LƯỢC PHÁT TRIỂN KÊNH đầy đủ cho dự án trên.',
    params.extraRequirements ? `Yêu cầu bổ sung từ người dùng: ${params.extraRequirements}` : '',
    'Lưu ý quan trọng:',
    '- Không bịa đặt số liệu thực tế; ghi rõ độ tin cậy và giới hạn khi chưa có dữ liệu kênh thật.',
    '- Chiến lược tạo ra luôn ở trạng thái chờ người dùng phê duyệt.',
  ]
    .filter(Boolean)
    .join('\n');

  const responseSchema = {
    type: Type.OBJECT,
    properties: {
      title: { type: Type.STRING },
      positioning: { type: Type.STRING },
      brandDirection: { type: Type.STRING },
      contentPillars: { type: Type.ARRAY, items: { type: Type.STRING } },
      postingSchedule: { type: Type.STRING },
      roadmap30d: { type: Type.STRING },
      roadmap60d: { type: Type.STRING },
      roadmap90d: { type: Type.STRING },
      kpiTargets: { type: Type.ARRAY, items: { type: Type.STRING } },
      experimentPlan: { type: Type.STRING },
      confidenceScore: { type: Type.NUMBER },
      limitations: { type: Type.ARRAY, items: { type: Type.STRING } },
    },
    required: [
      'title',
      'positioning',
      'brandDirection',
      'contentPillars',
      'postingSchedule',
      'roadmap30d',
      'roadmap60d',
      'roadmap90d',
      'kpiTargets',
      'experimentPlan',
      'confidenceScore',
      'limitations',
    ],
  };

  const { data, modelUsed, keyLabel } = await callGeminiStructuredJson<{
    title: string;
    positioning: string;
    brandDirection: string;
    contentPillars: string[];
    postingSchedule: string;
    roadmap30d: string;
    roadmap60d: string;
    roadmap90d: string;
    kpiTargets: string[];
    experimentPlan: string;
    confidenceScore: number;
    limitations: string[];
  }>({
    ownerId: params.ownerId,
    agent: 'STRATEGY_PLANNER',
    systemInstruction: SPECIALIST_AGENT_PROMPTS.STRATEGY_PLANNER,
    prompt,
    responseSchema,
    label: `ci:STRATEGY_PLANNER:${project.id}`,
  });

  const now = new Date().toISOString();
  const strategy = saveCiStrategyDraft({
    projectId: project.id,
    ownerId: params.ownerId,
    title: String(data.title || `Chiến lược phát triển ${project.name}`).trim().slice(0, 200),
    positioning: String(data.positioning || '').trim().slice(0, 2000),
    brandDirection: String(data.brandDirection || '').trim().slice(0, 1500),
    contentPillars: (Array.isArray(data.contentPillars) ? data.contentPillars : [])
      .map((s) => String(s || '').trim())
      .filter(Boolean)
      .slice(0, 10),
    postingSchedule: String(data.postingSchedule || '').trim().slice(0, 800),
    roadmap30d: String(data.roadmap30d || '').trim().slice(0, 1500),
    roadmap60d: String(data.roadmap60d || '').trim().slice(0, 1500),
    roadmap90d: String(data.roadmap90d || '').trim().slice(0, 1500),
    kpiTargets: (Array.isArray(data.kpiTargets) ? data.kpiTargets : [])
      .map((s) => String(s || '').trim())
      .filter(Boolean)
      .slice(0, 10),
    experimentPlan: String(data.experimentPlan || '').trim().slice(0, 1500),
    trustMeta: {
      confidenceScore: Math.max(0, Math.min(100, Math.round(Number(data.confidenceScore) || 55))),
      dataCompleteness: memories.length > 0 ? 60 : 35,
      sampleSize: memories.length,
      dataSource: 'estimated',
      analysisPeriod: now.slice(0, 10),
      limitations: (Array.isArray(data.limitations) ? data.limitations : [])
        .map((l) => String(l || '').trim())
        .filter(Boolean),
    },
  });

  // Also log to AI Tasks timeline for full traceability
  upsertCiAiTask({
    id: generateCiId('aitask'),
    projectId: project.id,
    ownerId: params.ownerId,
    agent: 'STRATEGY_PLANNER',
    delegatedAgents: ['STRATEGY_PLANNER'],
    taskType: 'GENERATE_STRATEGY',
    mode: 'approval',
    status: 'COMPLETED',
    promptSummary: `Xây dựng chiến lược v${strategy.version} cho dự án "${project.name}"`,
    modelUsed,
    keyLabel,
    summary: `Đã tạo bản nháp chiến lược v${strategy.version}: ${strategy.title} (đang chờ phê duyệt).`,
    findings: strategy.contentPillars,
    requiredApprovals: [`Phê duyệt chiến lược v${strategy.version} trong tab Chiến lược của dự án.`],
    nextActions: ['Kiểm tra định vị & lịch đăng', 'Bấm Phê duyệt để khóa phiên bản chiến lược và lưu vào trí nhớ quyết định'],
    trustMeta: strategy.trustMeta,
    retryCount: 0,
    createdAt: now,
    updatedAt: now,
    completedAt: now,
  });

  return strategy;
}
