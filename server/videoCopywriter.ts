import { chatWithMuse2ApiSparkFailover } from './muse2api';
import type {
  CopywriterLanguageCode,
  CopywriterPlatformId,
  CopywriterToneId,
  DetectedLanguageInfo,
  VideoCopywriterPlatformResult,
  VideoCopywriterRequest,
  VideoCopywriterResponse,
} from '../src/types/videoCopywriter';

interface LanguageSpec {
  code: string;
  name: string;
  nativeName: string;
  promptInstruction: string;
}

const LANGUAGE_SPECS: Record<string, LanguageSpec> = {
  vi: {
    code: 'vi',
    name: 'Tiếng Việt',
    nativeName: 'Tiếng Việt',
    promptInstruction: 'Vietnamese (natural, idiomatic Vietnamese used by top Vietnamese creators)',
  },
  en: {
    code: 'en',
    name: 'Tiếng Anh',
    nativeName: 'English',
    promptInstruction: 'English (natural, punchy international English)',
  },
  zh: {
    code: 'zh',
    name: 'Tiếng Trung',
    nativeName: '中文',
    promptInstruction: 'Simplified Chinese (natural, engaging Chinese creator style)',
  },
  id: {
    code: 'id',
    name: 'Tiếng Indonesia',
    nativeName: 'Bahasa Indonesia',
    promptInstruction: 'Bahasa Indonesia (natural, engaging Indonesian social media style)',
  },
  fr: {
    code: 'fr',
    name: 'Tiếng Pháp',
    nativeName: 'Français',
    promptInstruction: 'French (natural, idiomatic French used by modern francophone creators)',
  },
  ja: {
    code: 'ja',
    name: 'Tiếng Nhật',
    nativeName: '日本語',
    promptInstruction: 'Japanese (natural Japanese social media & YouTube creator style)',
  },
  ko: {
    code: 'ko',
    name: 'Tiếng Hàn',
    nativeName: '한국어',
    promptInstruction: 'Korean (natural Korean YouTube/TikTok creator style)',
  },
  th: {
    code: 'th',
    name: 'Tiếng Thái',
    nativeName: 'ภาษาไทย',
    promptInstruction: 'Thai (natural Thai creator copywriting style)',
  },
  es: {
    code: 'es',
    name: 'Tiếng Tây Ban Nha',
    nativeName: 'Español',
    promptInstruction: 'Spanish (natural, engaging Spanish creator style)',
  },
  de: {
    code: 'de',
    name: 'Tiếng Đức',
    nativeName: 'Deutsch',
    promptInstruction: 'German (natural German creator style)',
  },
  ru: {
    code: 'ru',
    name: 'Tiếng Nga',
    nativeName: 'Русский',
    promptInstruction: 'Russian (natural Russian creator style)',
  },
};

const PLATFORM_GUIDELINES: Record<CopywriterPlatformId, string> = {
  youtube:
    'YouTube Long-form: Titles must be <= 100 chars (sweet spot 50-75 chars), high CTR without misleading clickbait. Description must have an attention-grabbing first 2 lines (above the fold), structured body with bullet points or suggested chapter outline, natural CTA to like/subscribe/comment, and 3-5 clean hashtags. Also provide 10-14 high-intent SEO keywords/tags.',
  youtube_shorts:
    'YouTube Shorts: Titles must be punchy and concise (35-60 chars, max 100 chars). Description should be compact (2-4 short lines) with a quick CTA. Hashtags: 4-6 tags and MUST include #Shorts. SEO keywords: 6-10 short discovery keywords.',
  tiktok:
    'TikTok: Titles act as scroll-stopping hooks/captions (45-110 chars). Hook line must work in the first 3 seconds on screen or voiceover. Description should be conversational, concise (2-5 short lines), and include a comment-triggering question. Hashtags: 5-8 mixed niche + broad + discovery hashtags. SEO keywords: 6-10 TikTok search phrases.',
  facebook:
    'Facebook Reels & Video: Titles/headlines should spark curiosity or relatability (50-120 chars). Description should be readable with clean line breaks, storytelling or relatable insight, and a community engagement CTA (comment/share/tag friends). Hashtags: 5-8 broad + niche hashtags. SEO keywords: 6-10 discovery phrases.',
};

const TONE_GUIDELINES: Record<CopywriterToneId, string> = {
  viral: 'Viral / Curiosity-driven: Strong pattern interrupts, FOMO, intriguing contrast, scroll-stopping emotional hooks.',
  seo: 'SEO / Search-optimized: Put primary search keywords early in the title and first sentence of the description, clear topic value, high search intent.',
  storytelling: 'Storytelling / Emotional: Human, relatable, narrative tension, personal perspective that keeps viewers watching until the payoff.',
  review: 'Expert / Review: Authoritative, honest, concrete takeaways, pros/cons framing, practical value.',
  funny: 'Funny / Entertaining: Playful, witty, light-hearted, meme-friendly phrasing that encourages shares and banter.',
  educational: 'Educational / How-to: Clear promise of outcome, actionable steps/tips, structured clarity, high save-worthiness.',
};

const VIETNAMESE_SPECIFIC_REGEX =
  /[ăâđêôơưĂÂĐÊÔƠƯàảãáạằẳẵắặầẩẫấậèẻẽéẹềểễếệìỉĩíịòỏõóọồổỗốộờởỡớợùủũúụừửữứựỳỷỹýỵ]/g;
const VIETNAMESE_UNIQUE_CHARS = /[ăđơưĂĐƠƯảãạằẳẵắặầẩẫấậẻẽẹềểễếệỉĩịỏõọồổỗốộờởỡớợủũụừửữứựỷỹỵ]/g;
const HIRAGANA_KATAKANA_REGEX = /[\u3040-\u309F\u30A0-\u30FF\u31F0-\u31FF]/g;
const CJK_REGEX = /[\u4E00-\u9FFF\u3400-\u4DBF]/g;
const HANGUL_REGEX = /[\uAC00-\uD7AF\u1100-\u11FF]/g;
const THAI_REGEX = /[\u0E00-\u0E7F]/g;
const CYRILLIC_REGEX = /[\u0400-\u04FF]/g;
const FRENCH_ACCENTS_REGEX = /[çœæàâéèêëîïôùûüÿÇŒÆ]/g;
const SPANISH_ACCENTS_REGEX = /[ñ¿¡áéíóúüÑ]/g;

const INDONESIAN_WORDS = new Set([
  'yang', 'dan', 'di', 'ke', 'dari', 'ini', 'itu', 'untuk', 'dengan', 'tidak', 'bisa',
  'cara', 'buat', 'bikin', 'jadi', 'banget', 'kamu', 'aku', 'saya', 'kita', 'mereka',
  'sudah', 'belum', 'harus', 'kalau', 'karena', 'atau', 'juga', 'lagi', 'paling', 'sangat',
  'tapi', 'tetapi', 'dalam', 'pada', 'oleh', 'seperti', 'terbaik', 'rahasia', 'ternyata',
  'wajib', 'tahu', 'coba', 'mudah', 'cepat', 'murah', 'enak', 'keren', 'gampang', 'hemat',
]);

const FRENCH_WORDS = new Set([
  'le', 'la', 'les', 'un', 'une', 'des', 'du', 'de', 'et', 'est', 'dans', 'pour', 'avec',
  'sur', 'pas', 'plus', 'vous', 'nous', 'ils', 'elles', 'mais', 'comment', 'pourquoi',
  'tout', 'tous', 'cette', 'sont', 'être', 'avoir', 'faire', 'très', 'bien', 'meilleur',
  'astuce', 'astuces', 'incroyable', 'secret', 'secrets', 'vidéo', 'sans', 'jamais',
]);

const SPANISH_WORDS = new Set([
  'el', 'la', 'los', 'las', 'un', 'una', 'de', 'del', 'en', 'y', 'que', 'para', 'con',
  'por', 'como', 'cómo', 'pero', 'más', 'este', 'esta', 'todo', 'todos', 'hacer', 'mejor',
  'secreto', 'secretos', 'increíble', 'fácil', 'rápido', 'sin', 'nunca', 'siempre', 'muy',
]);

const ENGLISH_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'how', 'why', 'what', 'when',
  'best', 'top', 'tips', 'guide', 'review', 'make', 'made', 'your', 'you', 'will',
  'into', 'about', 'never', 'always', 'secret', 'secrets', 'easy', 'fast', 'ultimate',
  'video', 'watch', 'before', 'after', 'every', 'must', 'know', 'without', 'using',
]);

const VIETNAMESE_WORDS = new Set([
  'và', 'của', 'cho', 'không', 'những', 'người', 'trong', 'với', 'khi', 'làm', 'sao',
  'giúp', 'cách', 'hướng', 'dẫn', 'một', 'này', 'được', 'rất', 'nhiều', 'nhất', 'từ',
  'cach', 'huong', 'dan', 'khong', 'nhung', 'nguoi', 'cua', 'voi', 'lam', 'giup', 'bi',
  'quyet', 'meo', 'hay', 'nhat', 'qua', 'dep', 'ngon', 'nhanh', 'tien', 'tai', 'that',
  'su', 'cuc', 'dinh', 'trieu', 'xem', 'ngay', 'dung', 'bo', 'video', 'kênh', 'bạn',
]);

export function getLanguageSpec(code: string): LanguageSpec {
  const normalized = String(code || '').trim().toLowerCase().split(/[-_]/)[0];
  if (LANGUAGE_SPECS[normalized]) {
    return LANGUAGE_SPECS[normalized];
  }
  return {
    code: normalized || 'en',
    name: normalized ? normalized.toUpperCase() : 'Không xác định',
    nativeName: normalized ? normalized.toUpperCase() : 'Unknown',
    promptInstruction: `${normalized || 'English'} (natural creator style)`,
  };
}

export function detectLanguageHeuristic(rawText: string): DetectedLanguageInfo {
  const text = String(rawText || '').trim();
  if (!text) {
    return {
      code: 'vi',
      name: 'Tiếng Việt',
      nativeName: 'Tiếng Việt',
      confidence: 'low',
      method: 'heuristic',
    };
  }

  const kanaMatches = text.match(HIRAGANA_KATAKANA_REGEX) || [];
  const cjkMatches = text.match(CJK_REGEX) || [];
  const hangulMatches = text.match(HANGUL_REGEX) || [];
  const thaiMatches = text.match(THAI_REGEX) || [];
  const cyrillicMatches = text.match(CYRILLIC_REGEX) || [];
  const viUniqueMatches = text.match(VIETNAMESE_UNIQUE_CHARS) || [];
  const viSharedAccentMatches = text.match(VIETNAMESE_SPECIFIC_REGEX) || [];
  const frAccentMatches = text.match(FRENCH_ACCENTS_REGEX) || [];
  const esAccentMatches = text.match(SPANISH_ACCENTS_REGEX) || [];

  // Script-based detection (high precision)
  if (kanaMatches.length >= 2 || (kanaMatches.length >= 1 && cjkMatches.length >= 1)) {
    const spec = getLanguageSpec('ja');
    return { code: spec.code, name: spec.name, nativeName: spec.nativeName, confidence: 'high', method: 'heuristic' };
  }
  if (hangulMatches.length >= 2) {
    const spec = getLanguageSpec('ko');
    return { code: spec.code, name: spec.name, nativeName: spec.nativeName, confidence: 'high', method: 'heuristic' };
  }
  if (thaiMatches.length >= 2) {
    const spec = getLanguageSpec('th');
    return { code: spec.code, name: spec.name, nativeName: spec.nativeName, confidence: 'high', method: 'heuristic' };
  }
  if (cyrillicMatches.length >= 3) {
    const spec = getLanguageSpec('ru');
    return { code: spec.code, name: spec.name, nativeName: spec.nativeName, confidence: 'high', method: 'heuristic' };
  }
  if (cjkMatches.length >= 2 && kanaMatches.length === 0) {
    const spec = getLanguageSpec('zh');
    return { code: spec.code, name: spec.name, nativeName: spec.nativeName, confidence: 'high', method: 'heuristic' };
  }
  // Only Vietnamese-unique diacritics (ă, đ, ơ, ư, tone+circumflex combos, hook/tilde/dot-below)
  // can immediately identify Vietnamese without conflicting with French/Spanish (é, è, à, ô, ê).
  if (viUniqueMatches.length >= 1) {
    const spec = getLanguageSpec('vi');
    return {
      code: spec.code,
      name: spec.name,
      nativeName: spec.nativeName,
      confidence: viUniqueMatches.length >= 2 ? 'high' : 'medium',
      method: 'heuristic',
    };
  }

  // Latin-script scoring (English, Indonesian, French, Spanish, Vietnamese without unique chars)
  const words = text
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[#@][\w-]+/g, ' ')
    .split(/[^a-zàâçéèêëîïôùûüÿñáíóú]+/i)
    .filter((w) => w.length >= 2);

  let scoreId = 0;
  let scoreFr = frAccentMatches.length * 1.4;
  let scoreEs = esAccentMatches.length * 1.4;
  let scoreEn = 0;
  let scoreVi = viSharedAccentMatches.length * 0.4;

  for (const w of words) {
    if (INDONESIAN_WORDS.has(w)) scoreId += 2;
    if (FRENCH_WORDS.has(w)) scoreFr += 2.2;
    if (SPANISH_WORDS.has(w)) scoreEs += 2.2;
    if (ENGLISH_WORDS.has(w)) scoreEn += 1.6;
    if (VIETNAMESE_WORDS.has(w)) scoreVi += 1.8;
  }

  // French-specific characters (ç, œ, æ, ë, ï) & plural/suffix patterns (-eaux, -tion, -ment)
  if (/[çœæëïÇŒÆ]/.test(text)) scoreFr += 3;
  if (/[ñ¿¡Ñ]/.test(text)) scoreEs += 4;
  for (const w of words) {
    if (w.length >= 5 && (w.endsWith('eaux') || w.endsWith('eux') || w.endsWith('oir') || w.endsWith('ment'))) {
      scoreFr += 1.2;
    }
    if (w.length >= 6 && (w.endsWith('nya') || w.endsWith('kan') || w.startsWith('meng') || w.startsWith('ber'))) {
      scoreId += 1.1;
    }
  }
  // French apostrophe contractions (l', d', c', n', j', qu')
  const frContractions = text.match(/\b(?:l|d|c|n|j|qu|s)['’][a-zàâéèêëîïôùûü]/gi) || [];
  scoreFr += frContractions.length * 2.5;

  const ranked = [
    { code: 'id', score: scoreId },
    { code: 'fr', score: scoreFr },
    { code: 'es', score: scoreEs },
    { code: 'en', score: scoreEn },
    { code: 'vi', score: scoreVi },
  ].sort((a, b) => b.score - a.score);

  const top = ranked[0];
  const second = ranked[1];

  if (top.score >= 2) {
    const spec = getLanguageSpec(top.code);
    const margin = top.score - second.score;
    return {
      code: spec.code,
      name: spec.name,
      nativeName: spec.nativeName,
      confidence: top.score >= 5 && margin >= 2 ? 'high' : 'medium',
      method: 'heuristic',
    };
  }

  // Fallback for very short ASCII/Latin strings
  const spec = getLanguageSpec(words.length > 0 ? 'en' : 'vi');
  return {
    code: spec.code,
    name: spec.name,
    nativeName: spec.nativeName,
    confidence: 'low',
    method: 'heuristic',
  };
}

function normalizeHashtag(raw: string): string {
  const cleaned = String(raw || '')
    .trim()
    .replace(/^#+/, '')
    .replace(/\s+/g, '')
    .replace(/[.,!?;:"'()[\]{}]/g, '');
  if (!cleaned) return '';
  return `#${cleaned}`;
}

function dedupeStrings(items: string[], maxCount: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const clean = String(item || '').trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= maxCount) break;
  }
  return out;
}

const VALID_PLATFORMS = new Set<CopywriterPlatformId>([
  'youtube',
  'youtube_shorts',
  'tiktok',
  'facebook',
]);

const VALID_TONES = new Set<CopywriterToneId>([
  'viral',
  'seo',
  'storytelling',
  'review',
  'funny',
  'educational',
]);

export async function generateVideoMetadataCopy(
  rawReq: VideoCopywriterRequest
): Promise<VideoCopywriterResponse> {
  const inputText = String(rawReq.inputText || '').trim();
  if (!inputText) {
    throw new Error('Vui lòng nhập tiêu đề gốc hoặc ý tưởng/gợi ý video.');
  }
  if (inputText.length > 4000) {
    throw new Error('Nội dung đầu vào quá dài (tối đa 4.000 ký tự).');
  }

  const platforms = Array.from(
    new Set(
      (Array.isArray(rawReq.platforms) ? rawReq.platforms : ['youtube', 'tiktok', 'facebook']).filter(
        (p): p is CopywriterPlatformId => VALID_PLATFORMS.has(p as CopywriterPlatformId)
      )
    )
  );
  if (platforms.length === 0) {
    throw new Error('Vui lòng chọn ít nhất một nền tảng (YouTube, TikTok hoặc Facebook).');
  }

  const tone: CopywriterToneId = VALID_TONES.has(rawReq.tone) ? rawReq.tone : 'viral';
  const titleCount = Math.max(3, Math.min(6, Number(rawReq.titleCount) || 4));
  const includeEmoji = rawReq.includeEmoji !== false;
  const includeCta = rawReq.includeCta !== false;
  const extraNotes = String(rawReq.extraNotes || '').trim().slice(0, 800);
  const channelStyle = String(rawReq.channelStyle || '').trim().slice(0, 200);

  const heuristicDetected = detectLanguageHeuristic(inputText);
  const requestedOutputLang: CopywriterLanguageCode = rawReq.outputLanguage || 'vi';
  const isAutoSame = requestedOutputLang === 'auto_same';
  const targetLangSpec = isAutoSame
    ? getLanguageSpec(heuristicDetected.code)
    : getLanguageSpec(requestedOutputLang);

  const platformInstructionsBlock = platforms
    .map((p) => `- "${p}": ${PLATFORM_GUIDELINES[p]}`)
    .join('\n');

  const prompt = [
    'You are an elite multi-platform video growth strategist and viral copywriter for YouTube, YouTube Shorts, TikTok, and Facebook.',
    '',
    'STEP 1 — DETECT SOURCE LANGUAGE:',
    'Accurately detect the primary language of the user input below and output its ISO 639-1 code (e.g. vi, en, zh, id, fr, ja, ko, th, es, de, ru), its Vietnamese display name (e.g. "Tiếng Việt", "Tiếng Anh", "Tiếng Trung", "Tiếng Indonesia", "Tiếng Pháp", "Tiếng Nhật"), and its native name.',
    '',
    'STEP 2 — OUTPUT LANGUAGE RULE (STRICT):',
    isAutoSame
      ? 'Write ALL generated titles, hook lines, descriptions, hashtags, and SEO keywords in the EXACT SAME language as the detected input language.'
      : `Write ALL generated titles, hook lines, descriptions, hashtags, and SEO keywords strictly in ${targetLangSpec.promptInstruction} (ISO code: ${targetLangSpec.code}). Do NOT mix in untranslated source-language sentences unless it is a brand/proper noun or a universal platform tag like #Shorts.`,
    'Note: Keep "postingTip" and title "angle" labels in Vietnamese so the Vietnamese operator can scan them quickly.',
    '',
    'STEP 3 — TONE & CREATIVE OPTIONS:',
    `- Tone style: ${TONE_GUIDELINES[tone]}`,
    `- Number of distinct title options per platform: exactly ${titleCount}. Each title must use a different psychological hook angle (e.g. "Gây tò mò", "Chuẩn SEO", "Lợi ích trực tiếp", "Số liệu / Bí quyết", "Cảm xúc / Đồng cảm").`,
    `- Emojis: ${includeEmoji ? 'Use tasteful, platform-appropriate emojis sparingly to increase scannability.' : 'Do NOT use any emojis in titles or descriptions.'}`,
    `- Call-to-Action (CTA): ${includeCta ? 'Include a natural, high-engagement CTA tailored to each platform.' : 'Keep descriptions clean without aggressive subscribe/follow CTAs.'}`,
    channelStyle ? `- Channel / Brand persona: ${channelStyle}` : '',
    extraNotes ? `- Extra creator notes / must-include details: ${extraNotes}` : '',
    '',
    'STEP 4 — PLATFORM-SPECIFIC RULES:',
    platformInstructionsBlock,
    '',
    `You MUST return exactly ${platforms.length} entries in "results", one for each requested platform in this exact order: ${platforms.join(', ')}.`,
    '',
    'USER INPUT (Original title, rough idea, or script notes):',
    `"""\n${inputText}\n"""`,
  ]
    .filter(Boolean)
    .join('\n');

  const jsonSchemaTemplate = JSON.stringify(
    {
      detectedLanguageCode: 'ISO 639-1 two-letter language code of the input text, e.g. vi, en, zh, id, fr, ja, ko, th, es',
      detectedLanguageNameVi: 'Display name in Vietnamese, e.g. Tiếng Trung, Tiếng Việt, Tiếng Anh',
      detectedLanguageNative: 'Native name, e.g. 中文, English, Français, Bahasa Indonesia, 日本語',
      resolvedOutputLanguageCode: 'ISO 639-1 code of the output language',
      results: [
        {
          platform: 'youtube | youtube_shorts | tiktok | facebook',
          titles: [
            {
              text: 'Ready-to-use video title',
              angle: 'Short 2-4 word Vietnamese label of hook angle',
            },
          ],
          hookLine: 'Strong opening 3-second hook sentence in the output language',
          description: 'Ready-to-paste video description formatted with \\n line breaks',
          hashtags: ['#tag1', '#tag2'],
          seoKeywords: ['keyword 1', 'keyword 2'],
          postingTip: 'One concise practical posting tip in Vietnamese for this platform',
        },
      ],
    },
    null,
    2
  );

  const systemPrompt = [
    'You are an elite multi-platform video growth strategist and viral copywriter.',
    'STRICT OUTPUT FORMAT RULE:',
    '- Return ONLY ONE raw, valid JSON object matching the exact schema below.',
    '- Do NOT wrap in markdown explanations, do NOT add any intro/outro text before `{` or after `}`.',
    '- Escape all line breaks inside JSON strings as `\\n` and escape double quotes inside strings as `\\"`.',
    '',
    'REQUIRED JSON SCHEMA:',
    jsonSchemaTemplate,
  ].join('\n');

  const parseLooseJsonObject = (rawText: string): any => {
    const cleaned = String(rawText || '')
      .trim()
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();

    const start = cleaned.indexOf('{');
    if (start === -1) {
      throw new Error('AI Muse không trả về khối JSON hợp lệ.');
    }

    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let i = start; i < cleaned.length; i += 1) {
      const ch = cleaned[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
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
      throw new Error('Không tách được dữ liệu JSON từ phản hồi AI Muse.');
    }

    try {
      return JSON.parse(candidate);
    } catch {
      // Repair trailing commas and raw unescaped newlines inside quoted strings
      let repaired = '';
      let insideStr = false;
      let esc = false;
      for (let i = 0; i < candidate.length; i += 1) {
        const ch = candidate[i];
        if (insideStr) {
          if (esc) {
            repaired += ch;
            esc = false;
          } else if (ch === '\\') {
            repaired += ch;
            esc = true;
          } else if (ch === '"') {
            repaired += ch;
            insideStr = false;
          } else if (ch === '\n') {
            repaired += '\\n';
          } else if (ch === '\r') {
            // drop raw CR inside JSON string
          } else if (ch === '\t') {
            repaired += '\\t';
          } else {
            repaired += ch;
          }
        } else {
          if (ch === '"') insideStr = true;
          repaired += ch;
        }
      }
      const noTrailingComma = repaired.replace(/,\s*([}\]])/g, '$1');
      return JSON.parse(noTrailingComma);
    }
  };

  let lastError: any = null;
  let parsedData: any = null;
  let modelUsed = 'AI Muse (muse-spark)';
  let keyLabel = '';

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const userContent =
        attempt === 1
          ? `${prompt}\n\nIMPORTANT: Output ONLY the valid JSON object matching the required schema (no extra text).`
          : `${prompt}\n\nCRITICAL RETRY: Your previous response was not valid JSON. Output ONLY a strictly valid JSON object starting with "{" and ending with "}" with "results" containing exact platform IDs: ${platforms.join(', ')}.`;

      const museRes = await chatWithMuse2ApiSparkFailover(
        [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userContent },
        ],
        {
          timeoutSec: 120,
          label: `video-copywriter:muse-spark#${attempt}`,
        }
      );

      const candidate = parseLooseJsonObject(museRes.text);
      if (!candidate || !Array.isArray(candidate.results) || candidate.results.length === 0) {
        throw new Error('AI Muse trả về thiếu danh sách nền tảng (results).');
      }

      parsedData = candidate;
      modelUsed = 'AI Muse (muse-spark)';
      keyLabel = museRes.accountLabel || 'AI Muse';
      break;
    } catch (err: any) {
      lastError = err;
      const msg = String(err?.message || err || '');
      // Stop immediately if Muse2API service is offline, auth failed, or has no accounts
      if (
        msg.includes('Không kết nối được tới Muse2API') ||
        msg.includes('từ chối xác thực') ||
        msg.includes('chưa có tài khoản AI Muse') ||
        msg.includes('Tất cả')
      ) {
        throw err;
      }
      console.warn(`[VideoCopywriter] AI Muse attempt #${attempt} parse/format failed:`, msg.slice(0, 220));
    }
  }

  if (!parsedData) {
    throw new Error(
      lastError?.message ||
        'Không thể tạo nội dung tiêu đề/mô tả từ AI Muse lúc này. Vui lòng kiểm tra Muse2API trong Cài đặt hoặc thử lại.'
    );
  }

  const detectedCode = String(parsedData.detectedLanguageCode || heuristicDetected.code || 'vi')
    .trim()
    .toLowerCase()
    .split(/[-_]/)[0];
  const detectedSpec = getLanguageSpec(detectedCode);
  const detectedLanguage: DetectedLanguageInfo = {
    code: detectedSpec.code,
    name: String(parsedData.detectedLanguageNameVi || detectedSpec.name).trim(),
    nativeName: String(parsedData.detectedLanguageNative || detectedSpec.nativeName).trim(),
    confidence: 'high',
    method: 'ai',
  };

  const resolvedLangCode = isAutoSame
    ? detectedSpec.code
    : targetLangSpec.code;
  const resolvedLangSpec = getLanguageSpec(resolvedLangCode);

  const rawResults: any[] = Array.isArray(parsedData.results) ? parsedData.results : [];
  const byPlatform = new Map<CopywriterPlatformId, VideoCopywriterPlatformResult>();

  const normalizePlatformId = (raw: unknown): CopywriterPlatformId | null => {
    const s = String(raw || '')
      .trim()
      .toLowerCase()
      .replace(/[\s-]+/g, '_');
    if (VALID_PLATFORMS.has(s as CopywriterPlatformId)) return s as CopywriterPlatformId;
    if (s.includes('short')) return 'youtube_shorts';
    if (s.includes('youtube') || s === 'yt') return 'youtube';
    if (s.includes('tiktok') || s.includes('douyin')) return 'tiktok';
    if (s.includes('facebook') || s === 'fb') return 'facebook';
    return null;
  };

  for (const item of rawResults) {
    const platRaw = normalizePlatformId(item?.platform);
    if (!platRaw) continue;

    const titles = (Array.isArray(item.titles) ? item.titles : [])
      .map((t: any) => {
        const text = (typeof t === 'string' ? t : String(t?.text || t?.title || '')).trim();
        if (!text) return null;
        return {
          text,
          angle: (typeof t === 'object' && t ? String(t.angle || t.hook || 'Gợi ý') : 'Gợi ý').trim(),
          charCount: text.length,
        };
      })
      .filter((t: any): t is { text: string; angle: string; charCount: number } => Boolean(t));

    const hashtagsRaw: string[] = (Array.isArray(item.hashtags) ? item.hashtags : [])
      .map((h: any) => normalizeHashtag(String(h || '')))
      .filter(Boolean);

    if (platRaw === 'youtube_shorts' && !hashtagsRaw.some((h) => h.toLowerCase() === '#shorts')) {
      hashtagsRaw.unshift('#Shorts');
    }

    const hashtags = dedupeStrings(hashtagsRaw, 12);
    const seoKeywords = dedupeStrings(
      (Array.isArray(item.seoKeywords) ? item.seoKeywords : []).map((k: any) =>
        String(k || '').replace(/^#+/, '').trim()
      ),
      18
    );

    byPlatform.set(platRaw, {
      platform: platRaw,
      titles,
      hookLine: String(item.hookLine || '').trim(),
      description: String(item.description || '').trim(),
      hashtags,
      seoKeywords,
      postingTip: String(item.postingTip || '').trim(),
    });
  }

  const orderedResults: VideoCopywriterPlatformResult[] = platforms
    .map((p) => byPlatform.get(p))
    .filter((r): r is VideoCopywriterPlatformResult => Boolean(r));

  if (orderedResults.length === 0) {
    throw new Error('AI không trả về dữ liệu nền tảng hợp lệ. Vui lòng thử tạo lại.');
  }

  return {
    ok: true,
    detectedLanguage,
    resolvedOutputLanguage: {
      code: resolvedLangSpec.code,
      name: resolvedLangSpec.name,
      nativeName: resolvedLangSpec.nativeName,
    },
    tone,
    modelUsed,
    keyLabel,
    generatedAt: new Date().toISOString(),
    results: orderedResults,
  };
}
