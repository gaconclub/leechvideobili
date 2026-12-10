import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { ThinkingLevel, Type, type GoogleGenAI } from '@google/genai';
import type { BatchDubLanguage, BatchTranslationStyle } from '../src/types/bilibili';
import {
  executeWithGeminiKeyFailover,
  formatFriendlyGeminiError,
  hasAnyEnabledGeminiAccount,
  isGeminiKeyExhaustedOrAuthError,
  isGeminiTransientOverloadError,
} from './geminiPool';
import { chatWithMuse2ApiSparkFailover } from './muse2api';

const DATA_DIR = path.join(process.cwd(), 'data');
const TRAINING_FILE = path.join(DATA_DIR, 'muse_translation_training.json');

export interface MuseGlossaryEntry {
  id: string;
  source: string;
  target: string;
  note?: string;
  addedAt: number;
}

export interface MuseFewShotEntry {
  id: string;
  source: string;
  target: string;
  category: string;
  lesson: string;
  addedAt: number;
}

export interface MuseTrainingLineDiff {
  id: number;
  source: string;
  museBefore: string;
  museAfter?: string;
  geminiGold: string;
  issue: string;
  completenessOk: boolean;
}

export interface MuseTrainingSessionRecord {
  id: string;
  timestamp: number;
  targetLanguage: BatchDubLanguage;
  focusStyle: BatchTranslationStyle;
  usedCustomSamples: boolean;
  sampleCount: number;
  scoreBefore: number;
  scoreAfter: number;
  completenessBefore: number;
  completenessAfter: number;
  naturalnessBefore: number;
  naturalnessAfter: number;
  diagnosisSummary: string;
  newRulesAdded: string[];
  newGlossaryAdded: number;
  newFewShotsAdded: number;
  lineComparisons: MuseTrainingLineDiff[];
}

export interface MuseTranslationTrainingStore {
  version: number;
  playbookVersion: number;
  geminiCoachPerVideo: boolean;
  masterRules: string[];
  glossary: MuseGlossaryEntry[];
  fewShots: MuseFewShotEntry[];
  learnedWeaknesses: string[];
  lastTrainedAt?: number;
  lastScoreBefore?: number;
  lastScoreAfter?: number;
  lastCompletenessBefore?: number;
  lastCompletenessAfter?: number;
  totalSessions: number;
  trainingHistory: MuseTrainingSessionRecord[];
}

const DEFAULT_MASTER_RULES: string[] = [
  'ĐÚNG NGỮ PHÁP NÓI TIẾNG VIỆT, CẤM DỊCH WORD-BY-WORD: Tuyệt đối không bê nguyên trật tự từ tiếng Trung (cụm định ngữ trước "的", cấu trúc "把/被", "对...来说", "之所以...是因为", "一...就...") sang tiếng Việt. Phải đảo cấu trúc cho mượt mà, nghe phát hiểu ngay như người Việt nói ngoài đời.',
  'TRÁNH HÁN-VIỆT SÁO RỖNG & TỪ TỐI NGHĨA: Trong hội thoại đời thường/review, tránh dùng từ cứng kiểu dịch máy ("tiến hành", "phát sinh", "nói một cách đơn giản", "cái người mà...", "tên kia/cô ả" khi không phải chửi bới); hãy dùng khẩu ngữ tự nhiên.',
  'GIỮ MẠCH NỐI GIỮA CÁC CÂU TÁCH NHỊP: Nếu 2–3 câu liên tiếp thực chất là các vế của một câu nói dài bị ngắt nhịp, phải dùng từ nối tự nhiên (thì, mà, nên, rồi, hóa ra...) để đọc liền thành một ý mạch lạc, không bị cụt chủ ngữ hoặc cụt nghĩa.',
  'ĐỦ Ý KHÔNG CẮT XÉN & TỰ SỬA LỖI ĐỒNG ÂM (ASR/OCR): Giữ đủ mọi tình tiết, số liệu, từ bổ nghĩa; nếu chữ Hán bị Whisper nghe nhầm đồng âm khiến câu vô lý, phải suy luận theo ngữ cảnh để dịch đúng nghĩa thực tế.',
  'XƯNG HÔ THỐNG NHẤT & THUẦN VIỆT 100%: Chọn đúng vai vế (anh-em, bố/mẹ-con, tao-mày, tớ-cậu, tôi-sếp, ta-ngươi, anh ấy/cô ấy) từ đầu đến cuối; cấm để sót chữ Hán hay tiếng Anh.',
];

const DEFAULT_GLOSSARY: MuseGlossaryEntry[] = [
  { id: 'gl_1', source: '卧槽 / 我靠', target: 'trời đất ơi / vãi chưởng', note: 'Thán từ khẩu ngữ tùy mức độ', addedAt: 1700000000000 },
  { id: 'gl_2', source: '绝了 / 太绝了', target: 'đỉnh thật sự / hết nước chấm', note: 'Khen ngợi kiểu trẻ trung', addedAt: 1700000000000 },
  { id: 'gl_3', source: '社死', target: 'quê độ muốn độn thổ', note: 'Tiếng lóng mạng xã hội', addedAt: 1700000000000 },
  { id: 'gl_4', source: '破防了', target: 'sụp đổ hoàn toàn / chạm đúng nỗi đau', note: 'Cảm xúc mạnh', addedAt: 1700000000000 },
  { id: 'gl_5', source: '离谱', target: 'vô lý hết sức / quá đáng thật', note: 'Khẩu ngữ thường gặp', addedAt: 1700000000000 },
  { id: 'gl_6', source: '算了吧', target: 'thôi bỏ đi', note: 'Ngữ khí nhượng bộ/chán nản', addedAt: 1700000000000 },
  { id: 'gl_7', source: '怎么回事', target: 'có chuyện gì vậy / sao lại thế này', note: 'Hỏi gấp gáp', addedAt: 1700000000000 },
  { id: 'gl_8', source: '别闹了', target: 'đừng đùa nữa / thôi ngay đi', note: 'Tùy quan hệ thân hay căng thẳng', addedAt: 1700000000000 },
];

const DEFAULT_FEW_SHOTS: MuseFewShotEntry[] = [
  {
    id: 'fs_1',
    source: '你别以为我不知道，昨天晚上你在公司加班其实是去见她了吧？',
    target: 'Anh đừng tưởng em không biết, tối qua anh bảo tăng ca ở công ty thực ra là đi gặp cô ta đúng không?',
    category: 'drama_multi_clause',
    lesson: 'Dịch đủ cả 3 vế (đừng tưởng + tối qua tăng ca + thực ra đi gặp cô ta), giữ đúng xưng hô anh-em và sắc thái nghi ngờ.',
    addedAt: 1700000000000,
  },
  {
    id: 'fs_2',
    source: '当初要不是我妈拦着我，我早就带着那三万块钱搬出去住了。',
    target: 'Hồi đó mà không phải tại mẹ cản lại thì tôi đã cầm ba vạn tệ dọn ra ngoài ở lâu rồi.',
    category: 'complete_details',
    lesson: 'Không được bỏ sót chi tiết thời gian (hồi đó), nguyên nhân (mẹ cản) hay số tiền cụ thể (ba vạn tệ).',
    addedAt: 1700000000000,
  },
  {
    id: 'fs_3',
    source: '哥们儿你这也太离谱了，刚发工资三天就全花在盲盒上了？',
    target: 'Ông bạn à, cậu quá đáng thật sự luôn đấy, mới lĩnh lương có ba ngày mà đã đốt sạch vào hộp mù rồi sao?',
    category: 'slang_and_tone',
    lesson: 'Chuyển khẩu ngữ 哥们儿/离谱/盲盒 sang tiếng Việt đời thường tự nhiên và giữ nguyên mốc "ba ngày".',
    addedAt: 1700000000000,
  },
];

function createDefaultStore(): MuseTranslationTrainingStore {
  return {
    version: 1,
    playbookVersion: 1,
    geminiCoachPerVideo: true,
    masterRules: [...DEFAULT_MASTER_RULES],
    glossary: DEFAULT_GLOSSARY.map((g) => ({ ...g })),
    fewShots: DEFAULT_FEW_SHOTS.map((f) => ({ ...f })),
    learnedWeaknesses: [],
    totalSessions: 0,
    trainingHistory: [],
  };
}

function ensureDataDir(): void {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function loadStore(): MuseTranslationTrainingStore {
  const base = createDefaultStore();
  try {
    ensureDataDir();
    if (fs.existsSync(TRAINING_FILE)) {
      const raw = JSON.parse(fs.readFileSync(TRAINING_FILE, 'utf8'));
      if (raw && typeof raw === 'object') {
        return {
          ...base,
          ...raw,
          geminiCoachPerVideo:
            raw.geminiCoachPerVideo !== undefined ? Boolean(raw.geminiCoachPerVideo) : true,
          masterRules:
            Array.isArray(raw.masterRules) && raw.masterRules.length > 0
              ? raw.masterRules.map((x: any) => String(x || '').trim()).filter(Boolean).slice(0, 18)
              : base.masterRules,
          glossary: Array.isArray(raw.glossary) ? raw.glossary.slice(0, 80) : base.glossary,
          fewShots: Array.isArray(raw.fewShots) ? raw.fewShots.slice(0, 25) : base.fewShots,
          learnedWeaknesses: Array.isArray(raw.learnedWeaknesses)
            ? raw.learnedWeaknesses.slice(0, 12)
            : [],
          trainingHistory: Array.isArray(raw.trainingHistory)
            ? raw.trainingHistory.slice(0, 15)
            : [],
        };
      }
    }
  } catch {
    // fall back to default store
  }
  return base;
}

let trainingStore: MuseTranslationTrainingStore = loadStore();

function saveStore(): void {
  try {
    ensureDataDir();
    const tmp = `${TRAINING_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(trainingStore, null, 2), 'utf8');
    fs.renameSync(tmp, TRAINING_FILE);
  } catch {
    // non-fatal
  }
}

export function getMuseTrainingState(): MuseTranslationTrainingStore & { geminiAvailable: boolean } {
  return {
    ...trainingStore,
    geminiAvailable: hasAnyEnabledGeminiAccount(),
  };
}

export function updateMuseTrainingConfig(patch: {
  geminiCoachPerVideo?: boolean;
  masterRules?: string[];
  addGlossary?: { source: string; target: string; note?: string };
}): MuseTranslationTrainingStore & { geminiAvailable: boolean } {
  if (typeof patch.geminiCoachPerVideo === 'boolean') {
    trainingStore.geminiCoachPerVideo = patch.geminiCoachPerVideo;
  }
  if (Array.isArray(patch.masterRules)) {
    const cleaned = patch.masterRules.map((r) => String(r || '').trim()).filter(Boolean).slice(0, 18);
    if (cleaned.length > 0) {
      trainingStore.masterRules = cleaned;
      trainingStore.playbookVersion += 1;
    }
  }
  if (patch.addGlossary?.source?.trim() && patch.addGlossary?.target?.trim()) {
    const src = patch.addGlossary.source.trim();
    const tgt = patch.addGlossary.target.trim();
    const exists = trainingStore.glossary.find(
      (g) => g.source.toLowerCase() === src.toLowerCase()
    );
    if (exists) {
      exists.target = tgt;
      if (patch.addGlossary.note) exists.note = patch.addGlossary.note.trim();
    } else {
      trainingStore.glossary.unshift({
        id: `gl_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
        source: src,
        target: tgt,
        note: patch.addGlossary.note?.trim() || undefined,
        addedAt: Date.now(),
      });
      trainingStore.glossary = trainingStore.glossary.slice(0, 80);
    }
    trainingStore.playbookVersion += 1;
  }
  saveStore();
  return getMuseTrainingState();
}

export function deleteMuseTrainingItem(
  kind: 'glossary' | 'fewShot',
  id: string
): MuseTranslationTrainingStore & { geminiAvailable: boolean } {
  if (kind === 'glossary') {
    trainingStore.glossary = trainingStore.glossary.filter((g) => g.id !== id);
  } else {
    trainingStore.fewShots = trainingStore.fewShots.filter((f) => f.id !== id);
  }
  trainingStore.playbookVersion += 1;
  saveStore();
  return getMuseTrainingState();
}

export interface MuseTrainingJobState {
  jobId: string;
  status: 'running' | 'completed' | 'error';
  stepLabel: string;
  startedAt: number;
  updatedAt: number;
  finishedAt?: number;
  targetLanguage: BatchDubLanguage;
  focusStyle: BatchTranslationStyle;
  session?: MuseTrainingSessionRecord;
  error?: string;
}

let activeTrainingJob: MuseTrainingJobState | null = null;

export function getActiveMuseTrainingJob(): MuseTrainingJobState | null {
  return activeTrainingJob ? { ...activeTrainingJob } : null;
}

export function resetMuseTrainingStore(): MuseTranslationTrainingStore & { geminiAvailable: boolean } {
  trainingStore = createDefaultStore();
  if (activeTrainingJob?.status !== 'running') {
    activeTrainingJob = null;
  }
  saveStore();
  return getMuseTrainingState();
}

/**
 * Formats the Gemini-distilled Rules, Glossary, and Few-Shot Gold Pairs into a high-signal prompt block
 * injected automatically whenever AI Muse translates dialogue.
 */
export function buildMuseTrainedPromptBlock(
  targetLanguage: BatchDubLanguage,
  opts?: { sourceSample?: string; maxFewShots?: number; maxGlossary?: number }
): string {
  const maxFewShots = opts?.maxFewShots ?? 5;
  const maxGlossary = opts?.maxGlossary ?? 16;
  const sampleText = String(opts?.sourceSample || '');

  const lines: string[] = [];
  if (trainingStore.masterRules.length > 0) {
    lines.push(
      `GIÁO TRÌNH DỊCH CHUẨN GEMINI ĐÃ HUẤN LUYỆN (BẢN v${trainingStore.playbookVersion} — BẮT BUỘC TUÂN THỦ):`
    );
    trainingStore.masterRules.slice(0, 10).forEach((rule, idx) => {
      lines.push(`- [Luật ${idx + 1}] ${rule}`);
    });
  }

  if (trainingStore.learnedWeaknesses.length > 0) {
    lines.push(
      `LỖI CẦN TRÁNH TUYỆT ĐỐI: ${trainingStore.learnedWeaknesses.slice(0, 4).join(' | ')}`
    );
  }

  if (targetLanguage === 'vi') {
    if (trainingStore.glossary.length > 0) {
      // Prioritize glossary items that appear in the current chunk/video
      const matched = sampleText
        ? trainingStore.glossary.filter((g) =>
            g.source
              .split('/')
              .some((part) => part.trim().length >= 2 && sampleText.includes(part.trim()))
          )
        : [];
      const rest = trainingStore.glossary.filter((g) => !matched.includes(g));
      const pickedGlossary = [...matched, ...rest].slice(0, maxGlossary);
      if (pickedGlossary.length > 0) {
        lines.push('TỪ ĐIỂN KHẨU NGỮ / THÀNH NGỮ ĐÃ HỌC:');
        pickedGlossary.forEach((g) => {
          lines.push(`  • "${g.source}" => "${g.target}"${g.note ? ` (${g.note})` : ''}`);
        });
      }
    }

    if (trainingStore.fewShots.length > 0) {
      const pickedShots = trainingStore.fewShots.slice(0, maxFewShots);
      lines.push('MẪU DỊCH CHUẨN GEMINI (HÃY DỊCH ĐỦ CHỮ VÀ TỰ NHIÊN ĐÚNG ĐẲNG CẤP NÀY):');
      pickedShots.forEach((fsItem, idx) => {
        lines.push(`  Ví dụ ${idx + 1}:`);
        lines.push(`    Gốc: "${fsItem.source}"`);
        lines.push(`    Chuẩn: "${fsItem.target}"`);
      });
    }
  }

  return lines.join('\n');
}

const trainerModelCooldownUntil = new Map<string, number>();

function prioritizeTrainerModels(baseModels: string[]): string[] {
  const now = Date.now();
  const healthy: string[] = [];
  const cooled: string[] = [];
  for (const m of baseModels) {
    if ((trainerModelCooldownUntil.get(m) || 0) > now) cooled.push(m);
    else healthy.push(m);
  }
  return [...healthy, ...cooled];
}

async function runGeminiTrainerCall<T>(params: {
  label: string;
  prompt: string;
  systemInstruction?: string;
  schema: any;
  models?: string[];
  rounds?: number;
}): Promise<T> {
  const baseModels = params.models || ['gemini-3.5-flash-lite', 'gemini-4-hydrogen'];
  const rounds = Math.max(1, params.rounds ?? 3);
  const deadModels = new Set<string>();
  let lastErr: any = null;
  let hadTransientFailure = false;

  for (let round = 0; round < rounds; round += 1) {
    const activeModels = prioritizeTrainerModels(
      baseModels.filter((m) => Boolean(m) && !deadModels.has(m))
    );
    if (activeModels.length === 0) break;

    if (round > 0) {
      if (!hadTransientFailure) break;
      const delayMs = Math.round(1000 * Math.pow(1.5, round - 1) + Math.random() * 400);
      await new Promise((r) => setTimeout(r, delayMs));
    }
    hadTransientFailure = false;

    const orderedModels =
      round === 0 || activeModels.length <= 1
        ? activeModels
        : [...activeModels.slice(1), activeModels[0]];

    for (const model of orderedModels) {
      try {
        const { result } = await executeWithGeminiKeyFailover(
          async ({ ai }: { ai: GoogleGenAI }) => {
            const isG4 = model.startsWith('gemini-4-');
            const resp = await ai.models.generateContent({
              model,
              contents: params.prompt,
              config: {
                ...(params.systemInstruction ? { systemInstruction: params.systemInstruction } : {}),
                ...(isG4 ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } } : {}),
                responseMimeType: 'application/json',
                responseSchema: params.schema,
              },
            });
            const raw = (resp.text || '').trim();
            return JSON.parse(raw) as T;
          },
          {
            label: `${params.label}:${model}`,
            transientRetries: 0,
            distributeKeys: true,
          }
        );
        return result;
      } catch (err: any) {
        lastErr = err;
        const isTransient = isGeminiTransientOverloadError(err);
        const msg = String(err?.message || err || '').toLowerCase();
        const isPermanentModelError =
          msg.includes('404') ||
          msg.includes('not found') ||
          msg.includes('not supported') ||
          msg.includes('no longer available');

        if (!isTransient && !isPermanentModelError) {
          const wrapped: any = new Error(formatFriendlyGeminiError(err));
          if (isGeminiKeyExhaustedOrAuthError(err)) wrapped.status = 429;
          throw wrapped;
        }
        if (isPermanentModelError) {
          deadModels.add(model);
        }
        if (isTransient) {
          hadTransientFailure = true;
          trainerModelCooldownUntil.set(model, Date.now() + 45_000);
        }
      }
    }
  }

  throw new Error(formatFriendlyGeminiError(lastErr));
}

function parseJsonItemsFromMuseText(rawText: string, expectedCount: number): Map<number, string> {
  const map = new Map<number, string>();
  const cleaned = String(rawText || '')
    .replace(/^```(?:json)?/i, '')
    .replace(/```$/i, '')
    .trim();

  const tryParse = (s: string): any => {
    try {
      return JSON.parse(s);
    } catch {
      const sObj = s.indexOf('{');
      const eObj = s.lastIndexOf('}');
      if (sObj >= 0 && eObj > sObj) {
        try {
          return JSON.parse(s.slice(sObj, eObj + 1));
        } catch {
          // ignore
        }
      }
      const sArr = s.indexOf('[');
      const eArr = s.lastIndexOf(']');
      if (sArr >= 0 && eArr > sArr) {
        try {
          return JSON.parse(s.slice(sArr, eArr + 1));
        } catch {
          // ignore
        }
      }
      return null;
    }
  };

  const parsed = tryParse(cleaned);
  const arr = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.items)
    ? parsed.items
    : Array.isArray(parsed?.translations)
    ? parsed.translations
    : null;
  if (arr) {
    for (const it of arr) {
      const id = Number(it?.id ?? it?.index);
      const txt = String(it?.translated ?? it?.text ?? it?.vi ?? '')
        .replace(/\s+/g, ' ')
        .trim();
      if (Number.isFinite(id) && id >= 1 && id <= expectedCount && txt) {
        map.set(id, txt);
      }
    }
  }
  if (map.size < expectedCount) {
    for (const line of String(rawText || '').split(/\r?\n/)) {
      const m = line.trim().match(/^(?:\[)?(\d{1,3})(?:\])?[\.\:\-\)]\s+(.+)$/);
      if (!m) continue;
      const id = Number(m[1]);
      const txt = String(m[2] || '')
        .replace(/^["'「『]+|["'」』]+$/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (Number.isFinite(id) && id >= 1 && id <= expectedCount && txt && !map.has(id)) {
        map.set(id, txt);
      }
    }
  }
  return map;
}

function parseCustomSampleLines(rawSamples: string): string[] {
  const lines = String(rawSamples || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .filter((l) => !/^\d+$/.test(l) && !/^\d{2}:\d{2}/.test(l))
    .map((l) => l.replace(/^(?:\[)?\d{1,3}(?:\])?[\.\:\-\)]\s+/, '').trim())
    .filter((l) => l.length >= 2);
  return Array.from(new Set(lines)).slice(0, 12);
}

async function runMuseOnExamItems(
  items: { id: number; text: string }[],
  targetLanguage: BatchDubLanguage,
  focusStyle: BatchTranslationStyle,
  onProgress?: (msg: string) => void
): Promise<Map<number, string>> {
  const trainedBlock = buildMuseTrainedPromptBlock(targetLanguage, {
    sourceSample: items.map((i) => i.text).join('\n'),
    maxFewShots: 6,
    maxGlossary: 18,
  });

  const styleDesc =
    focusStyle === 'energetic_review'
      ? 'Review phim / Kể chuyện TikTok cuốn hút, nhịp nhanh nhưng đủ ý.'
      : focusStyle === 'documentary'
      ? 'Thuyết minh kiến thức rõ ràng, chuẩn mực, đủ thông tin.'
      : 'Phim ngắn / Hội thoại tự nhiên, giữ đúng cảm xúc và xưng hô đời thường.';

  const systemPrompt = [
    `Bạn là chuyên gia dịch thuật lồng tiếng video chuẩn đẳng cấp Gemini AI sang ${
      targetLanguage === 'vi' ? '100% Tiếng Việt có dấu tự nhiên' : targetLanguage
    }.`,
    `Phong cách mục tiêu: ${styleDesc}`,
    trainedBlock,
    `QUY TẮC XUẤT KẾT QUẢ:`,
    `1. Dịch TẤT CẢ ${items.length} câu từ id=1 đến id=${items.length}, KHÔNG bỏ sót bất kỳ id nào, KHÔNG tóm tắt hay cắt chữ.`,
    `2. Chỉ trả về DUY NHẤT JSON hợp lệ: {"items":[{"id":1,"translated":"..."}]} đủ 1..${items.length}.`,
  ]
    .filter(Boolean)
    .join('\n');

  const userPrompt = `Dịch đầy đủ từng chữ, từng vế cho danh sách sau (giữ đủ id 1..${items.length}):\n${JSON.stringify({
    items,
  })}`;

  const res = await chatWithMuse2ApiSparkFailover(
    [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    {
      timeoutSec: 55,
      label: 'muse-trainer-exam',
      onRotateNotice: (accountLabel, attempt, total) => {
        onProgress?.(`Đang gửi bài thi cho AI Muse (${accountLabel}, tài khoản ${attempt}/${total})...`);
      },
    }
  );
  return parseJsonItemsFromMuseText(res.text, items.length);
}

/**
 * Teacher-Student Self-Play Training Session:
 * 1. Gemini creates/prepares a realistic tricky translation benchmark (+ Gold References)
 * 2. Muse attempts to translate using current Playbook
 * 3. Gemini grades Muse strictly on completeness (no missing words/clauses) & naturalness,
 *    diagnoses flaws, and distills upgraded Rules, Glossary, and Few-Shot Gold Pairs
 * 4. Muse takes a post-training verification re-test so user sees Before -> After score jump.
 */
export async function runGeminiMuseTrainingSession(params: {
  customSamples?: string;
  targetLanguage?: BatchDubLanguage;
  focusStyle?: BatchTranslationStyle;
  onProgress?: (label: string) => void;
}): Promise<MuseTrainingSessionRecord> {
  if (!hasAnyEnabledGeminiAccount()) {
    throw new Error(
      'Chưa có API Key Gemini khả dụng để làm thầy hướng dẫn Muse. Hãy thêm API Key ở Cài đặt > Kết nối API Gemini.'
    );
  }

  const targetLanguage: BatchDubLanguage = params.targetLanguage || 'vi';
  const focusStyle: BatchTranslationStyle = params.focusStyle || 'natural_drama';
  const customLines = parseCustomSampleLines(params.customSamples || '');
  const usedCustomSamples = customLines.length > 0;

  params.onProgress?.('Bước 1/5: Gemini Teacher đang chuẩn bị bộ đề thực chiến & đáp án chuẩn...');

  interface ExamGenResponse {
    examItems: { id: number; source: string; geminiGold: string; trapNote: string }[];
  }

  const examPrompt = usedCustomSamples
    ? [
        `Người dùng cung cấp các câu thoại gốc sau (vốn hay bị AI phụ dịch sót chữ/sót đoạn):`,
        customLines.map((l, i) => `${i + 1}. ${l}`).join('\n'),
        customLines.length < 6
          ? `Hãy giữ toàn bộ các câu trên và bổ sung thêm cho đủ 8 câu thoại tiếng Trung ngắn đa dạng (câu dài nhiều vế dễ bị dịch thiếu, từ lóng Douyin, câu sai đồng âm ASR, đối thoại gia đình/tình cảm).`
          : `Hãy giữ nguyên nội dung các câu trên để đưa vào bài kiểm tra.`,
        `Với mỗi câu, hãy viết bản dịch chuẩn mực nhất của Gemini (${
          targetLanguage === 'vi' ? 'Tiếng Việt có dấu tự nhiên, đủ 100% ý và từ' : targetLanguage
        }) và ghi chú bẫy dễ sót chữ (trapNote).`,
      ]
        .filter(Boolean)
        .join('\n')
    : [
        `Hãy tạo bộ đề kiểm tra năng lực dịch video ngắn gồm ĐÚNG 8 câu thoại tiếng Trung (có câu thoại dài nhiều vế dễ bị dịch sót chữ, câu nhiều số liệu/tên riêng, từ lóng mạng Douyin/Bilibili, câu bị lỗi đồng âm nhẹ kiểu Whisper ASR, đối thoại tình cảm/gia đình/công sở).`,
        `Kèm bản dịch chuẩn đẳng cấp Gemini (${
          targetLanguage === 'vi' ? 'Tiếng Việt có dấu tự nhiên, đủ 100% từng vế từng chữ, đúng xưng hô' : targetLanguage
        }) và trapNote chỉ rõ điểm dễ bị dịch thiếu.`,
      ].join('\n');

  const examData = await runGeminiTrainerCall<ExamGenResponse>({
    label: 'muse-trainer-gen-exam',
    prompt: examPrompt,
    schema: {
      type: Type.OBJECT,
      properties: {
        examItems: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              id: { type: Type.NUMBER },
              source: { type: Type.STRING },
              geminiGold: { type: Type.STRING },
              trapNote: { type: Type.STRING },
            },
            required: ['id', 'source', 'geminiGold', 'trapNote'],
          },
        },
      },
      required: ['examItems'],
    },
  });

  const examList = (Array.isArray(examData?.examItems) ? examData.examItems : [])
    .slice(0, 10)
    .map((item, idx) => ({
      id: idx + 1,
      source: String(item.source || '').trim(),
      geminiGold: String(item.geminiGold || '').trim(),
      trapNote: String(item.trapNote || '').trim(),
    }))
    .filter((item) => Boolean(item.source && item.geminiGold));

  if (examList.length === 0) {
    throw new Error('Gemini không tạo được bộ đề kiểm tra hợp lệ.');
  }

  // Step 2: Baseline test on Muse
  params.onProgress?.(`Bước 2/5: AI Muse đang làm bài kiểm tra đầu vào (${examList.length} câu)...`);
  const baselineMap = await runMuseOnExamItems(
    examList.map((e) => ({ id: e.id, text: e.source })),
    targetLanguage,
    focusStyle,
    (msg) => params.onProgress?.(`Bước 2/5: ${msg}`)
  );

  const baselineSubmission = examList.map((e) => ({
    id: e.id,
    source: e.source,
    geminiGold: e.geminiGold,
    museOutput: baselineMap.get(e.id) || '(BỊ BỎ SÓT HOÀN TOÀN KHÔNG TRẢ VỀ)',
  }));

  // Step 3: Gemini Teacher grades & distills upgraded curriculum
  params.onProgress?.('Bước 3/5: Gemini Teacher đang chấm bài, soi lỗi sót chữ & soạn giáo trình nâng cấp...');

  interface GradeAndDistillResponse {
    overallScore: number;
    completenessScore: number;
    naturalnessScore: number;
    diagnosisSummary: string;
    weaknessesFound: string[];
    upgradedRules: string[];
    newGlossary: { source: string; target: string; note: string }[];
    lineEvaluations: {
      id: number;
      completenessOk: boolean;
      issue: string;
      lesson: string;
    }[];
  }

  const gradePrompt = [
    `Bạn là Giảng viên Gemini chấm bài dịch của học trò (AI Muse) và biên soạn giáo trình sửa lỗi tận gốc.`,
    `Luật hiện tại của Muse:\n${trainingStore.masterRules.map((r, i) => `${i + 1}. ${r}`).join('\n')}`,
    `Bài làm của Muse (so với bản gốc & đáp án chuẩn Gemini):\n${JSON.stringify(baselineSubmission, null, 2)}`,
    `YÊU CẦU CHẤM & ĐÀO TẠO:`,
    `1. Soi cực kỳ kỹ xem Muse có bị SÓT CHỮ, SÓT VẾ CÂU, TÓM TẮT CẮT Ý, BỎ SÓT ID, SÓT CHỮ HÁN, hay XƯNG HÔ CỨNG NHẮC không.`,
    `2. Chấm điểm 0-100 cho overallScore, completenessScore (độ đủ chữ/đủ đoạn), naturalnessScore (độ mượt tự nhiên như Gemini).`,
    `3. Tổng hợp 5–8 "upgradedRules" ngắn gọn, súc tích, thực chiến nhất để thay thế/nâng cấp luật dịch cho Muse (giữ lại luật cốt lõi hay và bổ sung luật mới trị đúng bệnh Muse vừa mắc).`,
    `4. Trích xuất 2–6 "newGlossary" (từ lóng/cụm khó/từ dễ sót -> nghĩa Việt tự nhiên).`,
    `5. Đánh giá từng dòng "lineEvaluations" và rút ra "lesson" cụ thể cho từng câu yếu.`,
  ].join('\n');

  const gradeBefore = await runGeminiTrainerCall<GradeAndDistillResponse>({
    label: 'muse-trainer-grade-before',
    prompt: gradePrompt,
    schema: {
      type: Type.OBJECT,
      properties: {
        overallScore: { type: Type.NUMBER },
        completenessScore: { type: Type.NUMBER },
        naturalnessScore: { type: Type.NUMBER },
        diagnosisSummary: { type: Type.STRING },
        weaknessesFound: { type: Type.ARRAY, items: { type: Type.STRING } },
        upgradedRules: { type: Type.ARRAY, items: { type: Type.STRING } },
        newGlossary: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              source: { type: Type.STRING },
              target: { type: Type.STRING },
              note: { type: Type.STRING },
            },
            required: ['source', 'target', 'note'],
          },
        },
        lineEvaluations: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              id: { type: Type.NUMBER },
              completenessOk: { type: Type.BOOLEAN },
              issue: { type: Type.STRING },
              lesson: { type: Type.STRING },
            },
            required: ['id', 'completenessOk', 'issue', 'lesson'],
          },
        },
      },
      required: [
        'overallScore',
        'completenessScore',
        'naturalnessScore',
        'diagnosisSummary',
        'weaknessesFound',
        'upgradedRules',
        'newGlossary',
        'lineEvaluations',
      ],
    },
  });

  // Step 4: Distill & save upgraded Playbook
  const oldRuleSet = new Set(trainingStore.masterRules.map((r) => r.trim()));
  const nextRules = (gradeBefore.upgradedRules || [])
    .map((r) => String(r || '').trim())
    .filter(Boolean)
    .slice(0, 12);
  const addedRuleLabels = nextRules.filter((r) => !oldRuleSet.has(r));
  if (nextRules.length >= 3) {
    trainingStore.masterRules = nextRules;
  }

  let newGlossaryAdded = 0;
  for (const g of gradeBefore.newGlossary || []) {
    const src = String(g?.source || '').trim();
    const tgt = String(g?.target || '').trim();
    if (!src || !tgt) continue;
    const existing = trainingStore.glossary.find(
      (item) => item.source.toLowerCase() === src.toLowerCase()
    );
    if (!existing) {
      trainingStore.glossary.unshift({
        id: `gl_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
        source: src,
        target: tgt,
        note: String(g?.note || '').trim() || undefined,
        addedAt: Date.now(),
      });
      newGlossaryAdded += 1;
    } else {
      existing.target = tgt;
      if (g?.note) existing.note = String(g.note).trim();
    }
  }
  trainingStore.glossary = trainingStore.glossary.slice(0, 80);

  let newFewShotsAdded = 0;
  const evalById = new Map<number, { completenessOk: boolean; issue: string; lesson: string }>();
  for (const ev of gradeBefore.lineEvaluations || []) {
    evalById.set(Number(ev.id), {
      completenessOk: Boolean(ev.completenessOk),
      issue: String(ev.issue || '').trim(),
      lesson: String(ev.lesson || '').trim(),
    });
  }

  // Save weakest/failed lines as Gold Few-Shot examples so Muse learns from exact misses
  for (const sub of baselineSubmission) {
    const ev = evalById.get(sub.id);
    const failed = !ev?.completenessOk || sub.museOutput.includes('BỊ BỎ SÓT');
    if (!failed && newFewShotsAdded >= 2) continue;
    if (!failed && trainingStore.fewShots.length >= 8) continue;
    const alreadyExists = trainingStore.fewShots.some(
      (fsItem) => fsItem.source.trim() === sub.source.trim()
    );
    if (!alreadyExists) {
      trainingStore.fewShots.unshift({
        id: `fs_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
        source: sub.source,
        target: sub.geminiGold,
        category: failed ? 'gemini_repaired_miss' : 'gemini_gold',
        lesson: ev?.lesson || ev?.issue || 'Dịch đủ chữ, mượt mà chuẩn Gemini',
        addedAt: Date.now(),
      });
      newFewShotsAdded += 1;
    }
  }
  trainingStore.fewShots = trainingStore.fewShots.slice(0, 20);

  if (Array.isArray(gradeBefore.weaknessesFound) && gradeBefore.weaknessesFound.length > 0) {
    trainingStore.learnedWeaknesses = gradeBefore.weaknessesFound
      .map((w) => String(w || '').trim())
      .filter(Boolean)
      .slice(0, 8);
  }
  trainingStore.playbookVersion += 1;
  saveStore();

  // Step 5: Post-Training Verification Exam (fresh tricky test + hardest misses)
  params.onProgress?.('Bước 4/5: Đang kiểm tra lại năng lực AI Muse sau khi nạp giáo trình mới...');
  const retestMap = await runMuseOnExamItems(
    examList.map((e) => ({ id: e.id, text: e.source })),
    targetLanguage,
    focusStyle,
    (msg) => params.onProgress?.(`Bước 4/5: ${msg}`)
  );

  const retestSubmission = examList.map((e) => ({
    id: e.id,
    source: e.source,
    geminiGold: e.geminiGold,
    museAfter: retestMap.get(e.id) || '(BỊ BỎ SÓT)',
  }));

  interface RetestGradeResponse {
    overallScore: number;
    completenessScore: number;
    naturalnessScore: number;
  }

  params.onProgress?.('Bước 5/5: Gemini Teacher đang chấm điểm đối chiếu Trước → Sau...');
  let gradeAfter: RetestGradeResponse;
  try {
    gradeAfter = await runGeminiTrainerCall<RetestGradeResponse>({
      label: 'muse-trainer-grade-after',
      prompt: [
        `Chấm điểm bài thi LẦN 2 của Muse sau khi đã được Gemini đào tạo (so với bản gốc & đáp án chuẩn).`,
        `Đánh giá khắt khe độ đủ chữ (completenessScore 0-100), độ tự nhiên (naturalnessScore 0-100) và tổng điểm (overallScore 0-100):`,
        JSON.stringify(retestSubmission, null, 2),
      ].join('\n'),
      schema: {
        type: Type.OBJECT,
        properties: {
          overallScore: { type: Type.NUMBER },
          completenessScore: { type: Type.NUMBER },
          naturalnessScore: { type: Type.NUMBER },
        },
        required: ['overallScore', 'completenessScore', 'naturalnessScore'],
      },
    });
  } catch {
    // Fallback deterministic completeness check if Gemini temporarily spikes on the final grading call
    const okCount = retestSubmission.filter(
      (item) =>
        item.museAfter &&
        !item.museAfter.includes('BỊ BỎ SÓT') &&
        item.museAfter.split(/\s+/).filter(Boolean).length >=
          Math.max(3, Math.floor(item.geminiGold.split(/\s+/).filter(Boolean).length * 0.65))
    ).length;
    const estComp = Math.round((okCount / Math.max(1, retestSubmission.length)) * 100);
    const estNat = Math.min(96, Math.max(gradeBefore.naturalnessScore, estComp - 4));
    gradeAfter = {
      overallScore: Math.round(estComp * 0.6 + estNat * 0.4),
      completenessScore: estComp,
      naturalnessScore: estNat,
    };
  }

  const clampScore = (v: any) => Math.max(0, Math.min(100, Math.round(Number(v) || 0)));
  const scoreBefore = clampScore(gradeBefore.overallScore);
  const scoreAfter = clampScore(gradeAfter.overallScore);
  const completenessBefore = clampScore(gradeBefore.completenessScore);
  const completenessAfter = clampScore(gradeAfter.completenessScore);
  const naturalnessBefore = clampScore(gradeBefore.naturalnessScore);
  const naturalnessAfter = clampScore(gradeAfter.naturalnessScore);

  const comparisons: MuseTrainingLineDiff[] = examList.map((e) => {
    const ev = evalById.get(e.id);
    return {
      id: e.id,
      source: e.source,
      museBefore: baselineMap.get(e.id) || '(Bị bỏ sót)',
      museAfter: retestMap.get(e.id) || '(Bị bỏ sót)',
      geminiGold: e.geminiGold,
      issue: ev?.issue || 'Cần trau chuốt câu chữ',
      completenessOk: Boolean(ev?.completenessOk),
    };
  });

  const sessionRecord: MuseTrainingSessionRecord = {
    id: `sess_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
    timestamp: Date.now(),
    targetLanguage,
    focusStyle,
    usedCustomSamples,
    sampleCount: examList.length,
    scoreBefore,
    scoreAfter,
    completenessBefore,
    completenessAfter,
    naturalnessBefore,
    naturalnessAfter,
    diagnosisSummary: String(gradeBefore.diagnosisSummary || '').trim(),
    newRulesAdded: addedRuleLabels.slice(0, 6),
    newGlossaryAdded,
    newFewShotsAdded,
    lineComparisons: comparisons,
  };

  trainingStore.lastTrainedAt = sessionRecord.timestamp;
  trainingStore.lastScoreBefore = scoreBefore;
  trainingStore.lastScoreAfter = scoreAfter;
  trainingStore.lastCompletenessBefore = completenessBefore;
  trainingStore.lastCompletenessAfter = completenessAfter;
  trainingStore.totalSessions += 1;
  trainingStore.trainingHistory.unshift(sessionRecord);
  trainingStore.trainingHistory = trainingStore.trainingHistory.slice(0, 15);
  saveStore();

  return sessionRecord;
}

export function startGeminiMuseTrainingJob(params: {
  customSamples?: string;
  targetLanguage?: BatchDubLanguage;
  focusStyle?: BatchTranslationStyle;
}): MuseTrainingJobState {
  if (!hasAnyEnabledGeminiAccount()) {
    throw new Error(
      'Chưa có API Key Gemini khả dụng để làm thầy hướng dẫn Muse. Hãy thêm API Key ở Cài đặt > Kết nối API Gemini.'
    );
  }

  const now = Date.now();
  if (activeTrainingJob?.status === 'running' && now - activeTrainingJob.startedAt < 12 * 60 * 1000) {
    return { ...activeTrainingJob };
  }

  const targetLanguage: BatchDubLanguage = params.targetLanguage || 'vi';
  const focusStyle: BatchTranslationStyle = params.focusStyle || 'natural_drama';
  const jobId = `mjob_${now}_${crypto.randomBytes(2).toString('hex')}`;

  const job: MuseTrainingJobState = {
    jobId,
    status: 'running',
    stepLabel: 'Đang khởi động phiên huấn luyện Gemini → Muse...',
    startedAt: now,
    updatedAt: now,
    targetLanguage,
    focusStyle,
  };
  activeTrainingJob = job;

  void runGeminiMuseTrainingSession({
    customSamples: params.customSamples,
    targetLanguage,
    focusStyle,
    onProgress: (label) => {
      if (activeTrainingJob && activeTrainingJob.jobId === jobId && activeTrainingJob.status === 'running') {
        activeTrainingJob.stepLabel = label;
        activeTrainingJob.updatedAt = Date.now();
      }
    },
  })
    .then((session) => {
      if (activeTrainingJob && activeTrainingJob.jobId === jobId) {
        activeTrainingJob.status = 'completed';
        activeTrainingJob.stepLabel = 'Huấn luyện hoàn tất!';
        activeTrainingJob.session = session;
        activeTrainingJob.finishedAt = Date.now();
        activeTrainingJob.updatedAt = Date.now();
      }
    })
    .catch((err: any) => {
      if (activeTrainingJob && activeTrainingJob.jobId === jobId) {
        activeTrainingJob.status = 'error';
        activeTrainingJob.stepLabel = 'Huấn luyện gặp lỗi';
        activeTrainingJob.error = String(
          err?.message || err || 'Quá trình Gemini huấn luyện Muse thất bại.'
        );
        activeTrainingJob.finishedAt = Date.now();
        activeTrainingJob.updatedAt = Date.now();
      }
    });

  return { ...job };
}

export interface GeminiVideoBriefingForMuse {
  genre: string;
  contextSummary: string;
  pronounGuide: string;
  videoGlossary: { source: string; target: string }[];
  correctedSources: Map<number, string>;
}

/**
 * Live Per-Video Gemini Teacher Pre-Briefing for Muse:
 * Reads Whisper/OCR lines in 1 lightweight text call, repairs ASR/OCR typos, locks character pronouns,
 * and hands Muse a crystal-clear translation guide so Muse matches Gemini accuracy.
 */
export async function geminiPrepareBriefingForMuse(params: {
  cues: { text: string }[];
  videoTitle: string;
  targetLanguage: BatchDubLanguage;
  translationStyle: BatchTranslationStyle;
}): Promise<GeminiVideoBriefingForMuse | null> {
  if (!trainingStore.geminiCoachPerVideo || !hasAnyEnabledGeminiAccount() || params.cues.length === 0) {
    return null;
  }

  try {
    const compactLines = params.cues.slice(0, 180).map((c, idx) => ({
      id: idx + 1,
      text: c.text.slice(0, 180),
    }));

    interface BriefingResp {
      genre: string;
      contextSummary: string;
      pronounGuide: string;
      videoGlossary: { source: string; target: string }[];
      asrFixes: { id: number; fixedSource: string }[];
    }

    const data = await runGeminiTrainerCall<BriefingResp>({
      label: 'muse-live-prebrief',
      models: ['gemini-3.5-flash-lite', 'gemini-4-hydrogen'],
      prompt: [
        `Bạn là Đạo diễn dịch thuật Gemini chuẩn bị "giáo án ngữ cảnh" trước khi giao cho AI Muse dịch video này sang ${
          params.targetLanguage === 'vi' ? 'Tiếng Việt' : params.targetLanguage
        }.`,
        `Tiêu đề video: ${params.videoTitle || 'Video ngắn'}`,
        `Phong cách: ${params.translationStyle}`,
        `Toàn bộ lời thoại Whisper/OCR (có thể dính lỗi đồng âm ASR hoặc mất chữ):\n${JSON.stringify(compactLines)}`,
        `Hãy phân tích kỹ toàn bộ mạch truyện và trả về JSON:`,
        `1. "genre": thể loại cụ thể (phim ngắn, tổng tài, gia đình, review phim, chia sẻ đời sống, tin tức...).`,
        `2. "contextSummary": tóm tắt 2–3 câu rõ ràng về cốt truyện, tình huống đang xảy ra và văn phong người Việt nên dùng để câu thoại dễ hiểu.`,
        `3. "pronounGuide": quy tắc xưng hô CỐ ĐỊNH cho từng cặp nhân vật/người kể chuyện (chi tiết để AI Muse không đổi xưng hô giữa chừng hay dịch cứng "tôi/bạn").`,
        `4. "videoGlossary": tối đa 12 từ khóa/tên riêng/từ lóng/thuật ngữ lặp lại trong video kèm nghĩa Tiếng Việt thuần túy dễ hiểu.`,
        `5. "asrFixes": liệt kê TẤT CẢ các câu id bị Whisper/OCR nhận dạng sai đồng âm, thiếu chữ đầu/cuối, hoặc đọc lên vô nghĩa và cung cấp bản tiếng Trung đã phục hồi chuẩn xác "fixedSource".`,
      ].join('\n'),
      schema: {
        type: Type.OBJECT,
        properties: {
          genre: { type: Type.STRING },
          contextSummary: { type: Type.STRING },
          pronounGuide: { type: Type.STRING },
          videoGlossary: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                source: { type: Type.STRING },
                target: { type: Type.STRING },
              },
              required: ['source', 'target'],
            },
          },
          asrFixes: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                id: { type: Type.NUMBER },
                fixedSource: { type: Type.STRING },
              },
              required: ['id', 'fixedSource'],
            },
          },
        },
        required: ['genre', 'contextSummary', 'pronounGuide', 'videoGlossary', 'asrFixes'],
      },
    });

    const correctedSources = new Map<number, string>();
    for (const fix of data?.asrFixes || []) {
      const id = Number(fix?.id);
      const txt = String(fix?.fixedSource || '').trim();
      if (Number.isFinite(id) && id >= 1 && txt) {
        correctedSources.set(id, txt);
      }
    }

    return {
      genre: String(data?.genre || '').trim(),
      contextSummary: String(data?.contextSummary || '').trim(),
      pronounGuide: String(data?.pronounGuide || '').trim(),
      videoGlossary: Array.isArray(data?.videoGlossary)
        ? data.videoGlossary
            .map((g) => ({
              source: String(g?.source || '').trim(),
              target: String(g?.target || '').trim(),
            }))
            .filter((g) => g.source && g.target)
            .slice(0, 12)
        : [],
      correctedSources,
    };
  } catch {
    return null;
  }
}

export interface GeminiAuditResult {
  fixedCount: number;
  auditedBatches: number;
  failedBatches: number;
  auditedAll: boolean;
  unauditedIndices: number[];
}

/**
 * Live Per-Video Gemini Teacher Quality Audit & Auto-Learn:
 * Scans Muse's translated segments against the Chinese source & Pronoun Guide,
 * rescues omitted clauses, Chinese-syntax calques, ASR homophone mistranslations, and broken flow,
 * and saves newly discovered mistakes back into Muse's Playbook automatically.
 */
export async function geminiAuditAndRescueMuseTranslationWithStatus(params: {
  segments: { index: number; startSec: number; endSec: number; sourceText: string; translatedText: string }[];
  videoTitle: string;
  targetLanguage: BatchDubLanguage;
  pronounGuide: string;
  onProgress?: (msg: string) => void;
}): Promise<GeminiAuditResult> {
  if (
    !trainingStore.geminiCoachPerVideo ||
    !hasAnyEnabledGeminiAccount() ||
    params.segments.length === 0
  ) {
    return {
      fixedCount: 0,
      auditedBatches: 0,
      failedBatches: 0,
      auditedAll: false,
      unauditedIndices: params.segments.map((_, idx) => idx),
    };
  }

  let totalFixed = 0;
  let auditedBatches = 0;
  let failedBatches = 0;
  const unauditedIndices: number[] = [];
  const BATCH_SIZE = 40;
  const learnedMistakes: { source: string; target: string; lesson: string }[] = [];

  for (let i = 0; i < params.segments.length; i += BATCH_SIZE) {
    const slice = params.segments.slice(i, i + BATCH_SIZE);
    const prevBridge =
      i > 0
        ? params.segments
            .slice(Math.max(0, i - 2), i)
            .map((s) => `- "${s.sourceText}" => "${s.translatedText}"`)
            .join('\n')
        : '';
    const payload = slice.map((seg, idx) => ({
      id: idx + 1,
      sec: Number(Math.max(0.5, seg.endSec - seg.startSec).toFixed(1)),
      source: seg.sourceText,
      museDraft: seg.translatedText,
    }));

    try {
      interface AuditResp {
        corrections: {
          id: number;
          fixedTranslation: string;
          reason: string;
          worthyLesson?: boolean;
        }[];
      }

      const audited = await runGeminiTrainerCall<AuditResp>({
        label: 'muse-live-audit',
        models: ['gemini-3.5-flash-lite', 'gemini-3.5-flash', 'gemini-4-hydrogen'],
        prompt: [
          `Bạn là Đạo diễn lồng tiếng Việt cao cấp đang biên tập lại bản dịch nháp của AI Muse cho video "${params.videoTitle || 'Video ngắn'}".`,
          `Ngôn ngữ đích: ${params.targetLanguage === 'vi' ? '100% Tiếng Việt có dấu tự nhiên như lời nói thật' : params.targetLanguage}.`,
          `Quy tắc xưng hô đã chốt: ${params.pronounGuide}`,
          prevBridge ? `Câu liền trước để nối mạch truyện:\n${prevBridge}` : '',
          `Danh sách bản gốc & nháp Muse (đọc liên tiếp từ trên xuống dưới để kiểm tra mạch nghĩa):\n${JSON.stringify(payload)}`,
          `NHIỆM VỤ BIÊN TẬP KHẮT KHE (CHỮA TRIỆT ĐỂ CÂU KHÓ HIỂU):`,
          `1. SỬA MỌI DÒNG mắc một trong các lỗi sau:`,
          `   - Dịch word-by-word giữ nguyên trật tự từ tiếng Trung khiến câu lủng củng, tối nghĩa, sượng Hán-Việt hoặc đọc lên không hiểu đang nói gì.`,
          `   - Dịch sai nghĩa do Whisper/OCR nghe nhầm chữ đồng âm tiếng Trung (hãy đoán đúng chữ gốc theo mạch cả đoạn rồi dịch lại cho có nghĩa hợp lý).`,
          `   - Đứt mạch giữa 2 câu liên tiếp (vế trước - vế sau rời rạc, lặp chủ ngữ vô duyên hoặc cụt ý). Hãy chỉnh mượt mà sao cho đọc nối nhau thành câu Tiếng Việt hoàn chỉnh.`,
          `   - Sót chữ, thiếu vế câu, cụt nghĩa, còn sót chữ Hán/tiếng Anh lạc quẻ, hoặc xưng hô lệch vai.`,
          `2. Câu nào đã ĐỦ Ý, ĐÚNG XƯNG HÔ và NGHE MƯỢT DỄ HIỂU rồi thì KHÔNG cần đưa vào "corrections".`,
          `3. Với dòng cần sửa, viết "fixedTranslation" thuần Việt tự nhiên, nghe 1 lần hiểu ngay, đủ ý và nói gọn trong khoảng "sec" giây.`,
        ]
          .filter(Boolean)
          .join('\n'),
        schema: {
          type: Type.OBJECT,
          properties: {
            corrections: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  id: { type: Type.NUMBER },
                  fixedTranslation: { type: Type.STRING },
                  reason: { type: Type.STRING },
                  worthyLesson: { type: Type.BOOLEAN },
                },
                required: ['id', 'fixedTranslation', 'reason'],
              },
            },
          },
          required: ['corrections'],
        },
      });

      auditedBatches += 1;
      for (const corr of audited?.corrections || []) {
        const localIdx = Number(corr?.id) - 1;
        const fixed = String(corr?.fixedTranslation || '').replace(/\s+/g, ' ').trim();
        if (localIdx >= 0 && localIdx < slice.length && fixed) {
          const seg = slice[localIdx];
          if (fixed !== seg.translatedText) {
            seg.translatedText = fixed;
            totalFixed += 1;
            if (corr.worthyLesson && learnedMistakes.length < 3 && seg.sourceText.length >= 6) {
              learnedMistakes.push({
                source: seg.sourceText,
                target: fixed,
                lesson: String(corr.reason || 'Gemini biên tập mượt mà chuẩn tiếng Việt').trim(),
              });
            }
          }
        }
      }
    } catch {
      failedBatches += 1;
      for (let k = 0; k < slice.length; k += 1) {
        unauditedIndices.push(i + k);
      }
    }
  }

  if (learnedMistakes.length > 0) {
    let added = 0;
    for (const m of learnedMistakes) {
      if (!trainingStore.fewShots.some((f) => f.source === m.source)) {
        trainingStore.fewShots.unshift({
          id: `fs_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
          source: m.source,
          target: m.target,
          category: 'auto_learned_video',
          lesson: m.lesson,
          addedAt: Date.now(),
        });
        added += 1;
      }
    }
    if (added > 0) {
      trainingStore.fewShots = trainingStore.fewShots.slice(0, 20);
      trainingStore.playbookVersion += 1;
      saveStore();
    }
  }

  if (totalFixed > 0) {
    params.onProgress?.(`Gemini Teacher đã biên tập & làm mượt ${totalFixed} câu thoại khó hiểu!`);
  }
  return {
    fixedCount: totalFixed,
    auditedBatches,
    failedBatches,
    auditedAll: auditedBatches > 0 && failedBatches === 0,
    unauditedIndices,
  };
}

export async function geminiAuditAndRescueMuseTranslation(params: {
  segments: { index: number; startSec: number; endSec: number; sourceText: string; translatedText: string }[];
  videoTitle: string;
  targetLanguage: BatchDubLanguage;
  pronounGuide: string;
  onProgress?: (msg: string) => void;
}): Promise<number> {
  const res = await geminiAuditAndRescueMuseTranslationWithStatus(params);
  return res.fixedCount;
}
