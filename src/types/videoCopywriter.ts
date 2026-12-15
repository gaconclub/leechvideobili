export type CopywriterPlatformId = 'youtube' | 'youtube_shorts' | 'tiktok' | 'facebook';

export type CopywriterLanguageCode =
  | 'auto_same'
  | 'vi'
  | 'en'
  | 'zh'
  | 'id'
  | 'fr'
  | 'ja'
  | 'ko'
  | 'th'
  | 'es';

export type CopywriterToneId =
  | 'viral'
  | 'seo'
  | 'storytelling'
  | 'review'
  | 'funny'
  | 'educational';

export interface CopywriterLanguageOption {
  code: CopywriterLanguageCode;
  label: string;
  nativeLabel: string;
  shortCode: string;
  priority: boolean;
}

export const COPYWRITER_LANGUAGES: CopywriterLanguageOption[] = [
  { code: 'vi', label: 'Tiếng Việt', nativeLabel: 'Tiếng Việt', shortCode: 'VI', priority: true },
  { code: 'en', label: 'Tiếng Anh', nativeLabel: 'English', shortCode: 'EN', priority: true },
  { code: 'zh', label: 'Tiếng Trung', nativeLabel: '中文', shortCode: 'ZH', priority: true },
  { code: 'id', label: 'Tiếng Indonesia', nativeLabel: 'Bahasa Indonesia', shortCode: 'ID', priority: true },
  { code: 'fr', label: 'Tiếng Pháp', nativeLabel: 'Français', shortCode: 'FR', priority: true },
  { code: 'ja', label: 'Tiếng Nhật', nativeLabel: '日本語', shortCode: 'JA', priority: true },
  { code: 'ko', label: 'Tiếng Hàn', nativeLabel: '한국어', shortCode: 'KO', priority: false },
  { code: 'th', label: 'Tiếng Thái', nativeLabel: 'ภาษาไทย', shortCode: 'TH', priority: false },
  { code: 'es', label: 'Tiếng Tây Ban Nha', nativeLabel: 'Español', shortCode: 'ES', priority: false },
];

export interface CopywriterPlatformOption {
  id: CopywriterPlatformId;
  name: string;
  shortName: string;
  titleMaxChars: number;
  idealTitleChars: string;
  hashtagHint: string;
  descSummary: string;
}

export const COPYWRITER_PLATFORMS: CopywriterPlatformOption[] = [
  {
    id: 'youtube',
    name: 'YouTube',
    shortName: 'YouTube',
    titleMaxChars: 100,
    idealTitleChars: '50–75 ký tự',
    hashtagHint: '3–5 hashtag + từ khóa SEO',
    descSummary: 'Tiêu đề chuẩn CTR/SEO, mô tả phân đoạn có CTA, bộ thẻ từ khóa tìm kiếm.',
  },
  {
    id: 'youtube_shorts',
    name: 'YouTube Shorts',
    shortName: 'YT Shorts',
    titleMaxChars: 100,
    idealTitleChars: '35–60 ký tự',
    hashtagHint: '4–6 hashtag kèm #Shorts',
    descSummary: 'Tiêu đề ngắn gọn kích thích xem hết, mô tả súc tích cho video dọc.',
  },
  {
    id: 'tiktok',
    name: 'TikTok',
    shortName: 'TikTok',
    titleMaxChars: 150,
    idealTitleChars: '45–110 ký tự',
    hashtagHint: '5–8 hashtag ngách & xu hướng',
    descSummary: 'Câu mở đầu giữ chân 3 giây, caption tự nhiên gợi bình luận & bắt trend.',
  },
  {
    id: 'facebook',
    name: 'Facebook (Reels & Video)',
    shortName: 'Facebook',
    titleMaxChars: 160,
    idealTitleChars: '50–120 ký tự',
    hashtagHint: '5–8 hashtag tăng đề xuất',
    descSummary: 'Tiêu đề gây tò mò, mô tả khơi gợi tương tác chia sẻ và thảo luận cộng đồng.',
  },
];

export interface CopywriterToneOption {
  id: CopywriterToneId;
  label: string;
  description: string;
}

export const COPYWRITER_TONES: CopywriterToneOption[] = [
  {
    id: 'viral',
    label: 'Bắt trend / Gây tò mò',
    description: 'Mạnh về hook, tạo cảm giác FOMO và tăng tỷ lệ nhấp xem.',
  },
  {
    id: 'seo',
    label: 'Chuẩn SEO tìm kiếm',
    description: 'Ưu tiên từ khóa chính ở đầu tiêu đề và cấu trúc rõ ràng dễ lên top.',
  },
  {
    id: 'storytelling',
    label: 'Kể chuyện / Cảm xúc',
    description: 'Gần gũi, đồng cảm, dẫn dắt người xem ở lại tới cuối video.',
  },
  {
    id: 'review',
    label: 'Đánh giá / Chuyên gia',
    description: 'Sắc sảo, đáng tin cậy, nêu rõ ưu nhược điểm và giá trị thực tế.',
  },
  {
    id: 'funny',
    label: 'Hài hước / Giải trí',
    description: 'Duyên dáng, ngắn gọn, dễ tạo bình luận và chia sẻ tự nhiên.',
  },
  {
    id: 'educational',
    label: 'Chia sẻ / Hướng dẫn',
    description: 'Rõ ràng theo từng lợi ích, mẹo hay, giải quyết đúng vấn đề người xem.',
  },
];

export interface DetectedLanguageInfo {
  code: string;
  name: string;
  nativeName: string;
  confidence: 'high' | 'medium' | 'low';
  method: 'heuristic' | 'ai';
}

export interface VideoCopywriterRequest {
  inputText: string;
  extraNotes?: string;
  channelStyle?: string;
  outputLanguage: CopywriterLanguageCode;
  platforms: CopywriterPlatformId[];
  tone: CopywriterToneId;
  titleCount?: number;
  includeEmoji?: boolean;
  includeCta?: boolean;
}

export interface CopywriterTitleOption {
  text: string;
  angle: string;
  charCount: number;
}

export interface VideoCopywriterPlatformResult {
  platform: CopywriterPlatformId;
  titles: CopywriterTitleOption[];
  hookLine: string;
  description: string;
  hashtags: string[];
  seoKeywords: string[];
  postingTip: string;
}

export interface VideoCopywriterResponse {
  ok: true;
  detectedLanguage: DetectedLanguageInfo;
  resolvedOutputLanguage: {
    code: string;
    name: string;
    nativeName: string;
  };
  tone: CopywriterToneId;
  modelUsed: string;
  keyLabel?: string;
  generatedAt: string;
  results: VideoCopywriterPlatformResult[];
}

export interface VideoCopywriterHistoryItem {
  id: string;
  createdAt: string;
  inputText: string;
  extraNotes?: string;
  outputLanguage: CopywriterLanguageCode;
  platforms: CopywriterPlatformId[];
  tone: CopywriterToneId;
  response: VideoCopywriterResponse;
}
