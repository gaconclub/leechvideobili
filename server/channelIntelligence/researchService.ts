import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { Type } from '@google/genai';
import { searchVideosAcrossPlatforms } from '../trending';
import type {
  CiChannelComparisonResult,
  CiChannelDeepAnalysis,
  CiChannelObservedMetrics,
  CiMarketPlatformId,
  CiMarketReport,
  CiPlatformId,
  CiReferenceChannel,
  CiReferenceVideo,
  CiSignalVideo,
  CiTopicOpportunity,
  CiTrendDurability,
  CiVideoHookAnalysis,
} from '../../src/types/channelIntelligence';
import { callGeminiStructuredJson } from './aiOrchestratorService';
import { SPECIALIST_AGENT_PROMPTS } from './prompts';
import {
  calculateChannelScoreBreakdown,
  calculateRevenueEstimate,
  calculateTopicScoreBreakdown,
} from './scoringEngine';
import {
  addCiMemory,
  appendCiAuditLog,
  createCiProject,
  generateCiId,
  getCiReferenceChannelById,
  getCiReferenceVideoById,
  getCiTopicById,
  saveCiMarketReport,
  saveCiReferenceChannel,
  saveCiReferenceVideo,
  saveCiTopicsBatch,
  updateCiReferenceVideoMeta,
  updateCiTopicStatus,
} from './store';

// =========================================================================
// Security: Strict URL Allowlist & Safe Subprocess Runner (Zero Shell Exec)
// =========================================================================

const ALLOWED_SOCIAL_DOMAINS: { suffix: string; platform: CiMarketPlatformId }[] = [
  { suffix: 'youtube.com', platform: 'youtube' },
  { suffix: 'youtu.be', platform: 'youtube' },
  { suffix: 'tiktok.com', platform: 'tiktok' },
  { suffix: 'facebook.com', platform: 'facebook' },
  { suffix: 'fb.watch', platform: 'facebook' },
  { suffix: 'bilibili.com', platform: 'bilibili' },
  { suffix: 'b23.tv', platform: 'bilibili' },
  { suffix: 'douyin.com', platform: 'douyin' },
  { suffix: 'iesdouyin.com', platform: 'douyin' },
];

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (
    h === 'localhost' ||
    h === '0.0.0.0' ||
    h === '::1' ||
    h.endsWith('.local') ||
    h.endsWith('.internal')
  ) {
    return true;
  }
  if (/^127\./.test(h)) return true;
  if (/^10\./.test(h)) return true;
  if (/^192\.168\./.test(h)) return true;
  if (/^169\.254\./.test(h)) return true;
  const m172 = h.match(/^172\.(\d+)\./);
  if (m172) {
    const second = Number(m172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  if (/^f[cd][0-9a-f]{2}:/i.test(h) || /^fe80:/i.test(h)) return true;
  return false;
}

export function validateSafeSocialUrl(rawInput: string): {
  safeUrl: string;
  platform: CiMarketPlatformId;
} {
  const trimmed = String(rawInput || '').trim();
  if (!trimmed || trimmed.length > 500) {
    throw new Error('URL không hợp lệ hoặc vượt quá 500 ký tự.');
  }
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error('Định dạng URL không hợp lệ. Vui lòng dán liên kết YouTube, TikTok, Facebook, BiliBili hoặc Douyin.');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Chỉ chấp nhận giao thức HTTP/HTTPS.');
  }
  const host = parsed.hostname.toLowerCase();
  if (isPrivateOrLoopbackHost(host)) {
    throw new Error('Không chấp nhận địa chỉ mạng nội bộ.');
  }
  const matched = ALLOWED_SOCIAL_DOMAINS.find(
    (entry) => host === entry.suffix || host.endsWith(`.${entry.suffix}`)
  );
  if (!matched) {
    throw new Error(
      'Nền tảng chưa nằm trong danh sách hỗ trợ phân tích công khai (YouTube, TikTok, Facebook, BiliBili, Douyin).'
    );
  }
  return {
    safeUrl: parsed.toString(),
    platform: matched.platform,
  };
}

function resolveYtDlpBinary(): string {
  const isWin = process.platform === 'win32';
  const candidates = [
    path.join(process.cwd(), 'bin', isWin ? 'yt-dlp.exe' : 'yt-dlp'),
    '/tmp/bin/yt-dlp',
    'yt-dlp',
  ];
  for (const c of candidates) {
    if (c === 'yt-dlp') return c;
    if (fs.existsSync(c)) return c;
  }
  return 'yt-dlp';
}

async function runSafeYtDlpJson(
  safeUrl: string,
  mode: 'channel' | 'video',
  timeoutMs = 28_000,
  maxVideos = 50
): Promise<any | null> {
  const bin = resolveYtDlpBinary();
  const boundedMax = Math.max(10, Math.min(200, Math.round(Number(maxVideos) || 50)));
  const args =
    mode === 'channel'
      ? ['--flat-playlist', '--playlist-end', String(boundedMax), '-J', '--no-warnings', '--', safeUrl]
      : ['--no-playlist', '-J', '--no-warnings', '--', safeUrl];

  return await new Promise((resolve) => {
    let stdout = '';
    let settled = false;
    const MAX_STDOUT = 16 * 1024 * 1024;

    let proc: ReturnType<typeof spawn>;
    try {
      proc = spawn(bin, args, { shell: false, windowsHide: true });
    } catch {
      resolve(null);
      return;
    }

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore
        }
        resolve(null);
      }
    }, timeoutMs);

    proc.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_STDOUT) {
        stdout += chunk.toString('utf8');
      }
    });

    proc.on('error', () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(null);
      }
    });

    proc.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0 || !stdout.trim()) {
        resolve(null);
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch {
        resolve(null);
      }
    });
  });
}

function extractVideosFromYtDlpPayload(
  rawJson: any,
  platform: CiMarketPlatformId,
  channelName: string,
  safeUrl: string,
  maxVideos: number
): CiSignalVideo[] {
  const entries: any[] = Array.isArray(rawJson?.entries)
    ? rawJson.entries
    : rawJson?.id && rawJson?.title
    ? [rawJson]
    : [];

  const seen = new Set<string>();
  const results: CiSignalVideo[] = [];

  const pushEntry = (item: any) => {
    if (!item || typeof item !== 'object' || !item.title || results.length >= maxVideos) return;
    const vUrl =
      item.webpage_url ||
      (typeof item.url === 'string' && /^https?:\/\//i.test(item.url) ? item.url : null) ||
      (platform === 'youtube' && item.id ? `https://www.youtube.com/watch?v=${item.id}` : safeUrl);
    const dedupeKey = String(vUrl || item.id).trim().toLowerCase();
    if (!dedupeKey || seen.has(dedupeKey)) return;
    seen.add(dedupeKey);

    let thumbUrl: string | undefined;
    if (Array.isArray(item.thumbnails) && item.thumbnails.length > 0) {
      thumbUrl = item.thumbnails[item.thumbnails.length - 1]?.url || item.thumbnails[0]?.url;
    } else if (typeof item.thumbnail === 'string') {
      thumbUrl = item.thumbnail;
    }

    results.push({
      id: String(item.id || generateCiId('vid')),
      platform,
      title: String(item.title).trim(),
      author: String(item.uploader || item.channel || channelName),
      url: String(vUrl),
      thumbnailUrl: thumbUrl && /^https?:\/\//i.test(thumbUrl) ? thumbUrl : undefined,
      views: typeof item.view_count === 'number' ? item.view_count : undefined,
      likes: typeof item.like_count === 'number' ? item.like_count : undefined,
      comments: typeof item.comment_count === 'number' ? item.comment_count : undefined,
      durationSec: typeof item.duration === 'number' ? Math.round(item.duration) : undefined,
      publishedAt: normalizeUploadDate(item.timestamp || item.upload_date),
      description:
        typeof item.description === 'string' && item.description.trim()
          ? item.description.trim().slice(0, 600)
          : undefined,
    });
  };

  for (const entry of entries) {
    if (results.length >= maxVideos) break;
    if (!entry || typeof entry !== 'object') continue;
    if (Array.isArray(entry.entries)) {
      for (const sub of entry.entries) {
        if (results.length >= maxVideos) break;
        pushEntry(sub);
      }
      continue;
    }
    pushEntry(entry);
  }

  return results;
}

async function fetchYoutubeOembedFallback(safeUrl: string): Promise<{
  title?: string;
  authorName?: string;
  authorUrl?: string;
  thumbnailUrl?: string;
} | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7000);
  try {
    const endpoint = `https://www.youtube.com/oembed?url=${encodeURIComponent(safeUrl)}&format=json`;
    const res = await fetch(endpoint, { signal: controller.signal });
    if (!res.ok) return null;
    const data: any = await res.json();
    return {
      title: typeof data?.title === 'string' ? data.title : undefined,
      authorName: typeof data?.author_name === 'string' ? data.author_name : undefined,
      authorUrl: typeof data?.author_url === 'string' ? data.author_url : undefined,
      thumbnailUrl: typeof data?.thumbnail_url === 'string' ? data.thumbnail_url : undefined,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// =========================================================================
// Bilibili Public Channel & List Scraper (Buvid3 + Medialist + WBI Search)
// =========================================================================

const BILI_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const BILI_MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
  61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11,
  36, 20, 34, 44, 52,
];

let cachedCiBuvidCookie = '';
let cachedCiBuvidExpiresAt = 0;
let cachedCiWbiKeys: { imgKey: string; subKey: string; expiresAt: number } | null = null;

async function getCiBiliBuvidCookie(forceRefresh = false): Promise<string> {
  if (!forceRefresh && cachedCiBuvidCookie && Date.now() < cachedCiBuvidExpiresAt) {
    return cachedCiBuvidCookie;
  }
  try {
    const res = await fetch('https://api.bilibili.com/x/frontend/finger/spi', {
      headers: { 'User-Agent': BILI_USER_AGENT, Referer: 'https://www.bilibili.com/' },
      signal: AbortSignal.timeout(6000),
    });
    if (res.ok) {
      const json = (await res.json()) as any;
      if (json?.code === 0 && json?.data?.b_3) {
        const bNut = Math.floor(Date.now() / 1000);
        cachedCiBuvidCookie = `buvid3=${json.data.b_3}; buvid4=${json.data.b_4 || ''}; b_nut=${bNut}`;
        cachedCiBuvidExpiresAt = Date.now() + 30 * 60 * 1000;
        return cachedCiBuvidCookie;
      }
    }
  } catch {
    // ignore spi failure
  }
  return cachedCiBuvidCookie;
}

async function getCiBiliHeaders(
  sessdata?: string,
  forceRefreshCookies = false
): Promise<Record<string, string>> {
  const buvid = await getCiBiliBuvidCookie(forceRefreshCookies);
  const cookies: string[] = [];
  if (buvid) cookies.push(buvid);
  if (sessdata && sessdata.trim()) {
    const clean = sessdata.trim().replace(/^SESSDATA=/i, '');
    if (clean) cookies.push(`SESSDATA=${clean}`);
  }
  return {
    'User-Agent': BILI_USER_AGENT,
    Referer: 'https://www.bilibili.com/',
    Origin: 'https://www.bilibili.com',
    Accept: 'application/json, text/plain, */*',
    ...(cookies.length > 0 ? { Cookie: cookies.join('; ') } : {}),
  };
}

async function fetchCiBiliJson(url: string, sessdata?: string): Promise<any> {
  let headers = await getCiBiliHeaders(sessdata, false);
  let res = await fetch(url, { headers, signal: AbortSignal.timeout(9000) });
  if (res.status === 412) {
    headers = await getCiBiliHeaders(sessdata, true);
    res = await fetch(url, { headers, signal: AbortSignal.timeout(9000) });
  }
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Bilibili từ chối yêu cầu (HTTP ${res.status})`);
  }
  return JSON.parse(text);
}

async function getCiBiliWbiKeys(sessdata?: string): Promise<{ imgKey: string; subKey: string }> {
  if (cachedCiWbiKeys && Date.now() < cachedCiWbiKeys.expiresAt) {
    return { imgKey: cachedCiWbiKeys.imgKey, subKey: cachedCiWbiKeys.subKey };
  }
  const navJson = await fetchCiBiliJson('https://api.bilibili.com/x/web-interface/nav', sessdata);
  const imgUrl: string = navJson?.data?.wbi_img?.img_url || '';
  const subUrl: string = navJson?.data?.wbi_img?.sub_url || '';
  const imgKey = imgUrl.split('/').pop()?.split('.')[0] || '';
  const subKey = subUrl.split('/').pop()?.split('.')[0] || '';
  if (!imgKey || !subKey) {
    throw new Error('Không thể lấy khóa WBI từ Bilibili');
  }
  cachedCiWbiKeys = { imgKey, subKey, expiresAt: Date.now() + 30 * 60 * 1000 };
  return { imgKey, subKey };
}

function encCiBiliWbi(
  params: Record<string, string | number>,
  imgKey: string,
  subKey: string
): string {
  const orig = imgKey + subKey;
  const mixinKey = BILI_MIXIN_KEY_ENC_TAB.map((n) => orig[n] || '').join('').slice(0, 32);
  const currTime = Math.round(Date.now() / 1000);
  const chrFilter = /[!'()*]/g;
  const allParams: Record<string, string | number> = { ...params, wts: currTime };
  const query = Object.keys(allParams)
    .sort()
    .map((key) => {
      const val = String(allParams[key]).replace(chrFilter, '');
      return `${encodeURIComponent(key)}=${encodeURIComponent(val)}`;
    })
    .join('&');
  const wRid = crypto.createHash('md5').update(query + mixinKey).digest('hex');
  return `${query}&w_rid=${wRid}`;
}

async function resolveCiBiliShortUrl(rawUrl: string): Promise<string> {
  if (!/b23\.tv/i.test(rawUrl)) return rawUrl;
  try {
    const res = await fetch(rawUrl, {
      method: 'GET',
      redirect: 'follow',
      headers: { 'User-Agent': BILI_USER_AGENT },
      signal: AbortSignal.timeout(7000),
    });
    if (res.url) {
      const { safeUrl } = validateSafeSocialUrl(res.url);
      return safeUrl;
    }
  } catch {
    // fallback to original URL
  }
  return rawUrl;
}

const CI_BILI_LOCALE_SEGMENT = '(?:[a-z]{2,5}(?:[-_][a-z]{2,8})?\\/)?';
const CI_BILI_SPACE_MID_RE = new RegExp(
  `(?:space\\.bilibili\\.com\\/${CI_BILI_LOCALE_SEGMENT}|m\\.bilibili\\.com\\/space\\/|bilibili\\.com\\/${CI_BILI_LOCALE_SEGMENT}list\\/)(\\d+)`,
  'i'
);
const CI_BILI_SPACE_LISTS_RE = new RegExp(`^\\/${CI_BILI_LOCALE_SEGMENT}(\\d+)\\/lists\\/(\\d+)`, 'i');
const CI_BILI_SPACE_COL_RE = new RegExp(`^\\/${CI_BILI_LOCALE_SEGMENT}(\\d+)\\/channel\\/collectiondetail`, 'i');
const CI_BILI_SPACE_SERIES_RE = new RegExp(`^\\/${CI_BILI_LOCALE_SEGMENT}(\\d+)\\/channel\\/seriesdetail`, 'i');
const CI_BILI_SPACE_FAV_RE = new RegExp(`^\\/${CI_BILI_LOCALE_SEGMENT}(\\d+)\\/favlist`, 'i');

interface CiBiliListTarget {
  kind: 'season' | 'series' | 'favlist' | 'auto';
  mid?: string;
  listId: string;
}

function extractCiBiliSpaceMid(urlStr: string): string | null {
  const m = urlStr.match(CI_BILI_SPACE_MID_RE);
  return m ? m[1] : null;
}

function extractCiBiliListTarget(urlStr: string): CiBiliListTarget | null {
  try {
    const u = new URL(urlStr);
    if (!u.hostname.toLowerCase().includes('bilibili.com')) return null;

    const spaceListsMatch = u.pathname.match(CI_BILI_SPACE_LISTS_RE);
    if (spaceListsMatch) {
      const typeParam = (u.searchParams.get('type') || '').toLowerCase();
      return {
        kind: typeParam === 'season' ? 'season' : typeParam === 'series' ? 'series' : 'auto',
        mid: spaceListsMatch[1],
        listId: spaceListsMatch[2],
      };
    }

    const colMatch = u.pathname.match(CI_BILI_SPACE_COL_RE);
    if (colMatch) {
      const sid = u.searchParams.get('sid') || '';
      if (/^\d+$/.test(sid)) return { kind: 'season', mid: colMatch[1], listId: sid };
    }

    const seriesMatch = u.pathname.match(CI_BILI_SPACE_SERIES_RE);
    if (seriesMatch) {
      const sid = u.searchParams.get('sid') || '';
      if (/^\d+$/.test(sid)) return { kind: 'series', mid: seriesMatch[1], listId: sid };
    }

    const favMatch = u.pathname.match(CI_BILI_SPACE_FAV_RE);
    if (favMatch) {
      const fid = u.searchParams.get('fid') || '';
      if (/^\d+$/.test(fid)) return { kind: 'favlist', mid: favMatch[1], listId: fid };
    }

    const mlMatch = u.pathname.match(new RegExp(`^\\/${CI_BILI_LOCALE_SEGMENT}list\\/ml(\\d+)`, 'i'));
    if (mlMatch) return { kind: 'favlist', listId: mlMatch[1] };

    const webListMatch = u.pathname.match(new RegExp(`^\\/${CI_BILI_LOCALE_SEGMENT}list\\/(\\d+)`, 'i'));
    if (webListMatch) {
      const sid = u.searchParams.get('sid') || '';
      if (/^\d+$/.test(sid)) {
        const typeParam = (u.searchParams.get('type') || '').toLowerCase();
        return {
          kind: typeParam === 'series' ? 'series' : typeParam === 'season' ? 'season' : 'auto',
          mid: webListMatch[1],
          listId: sid,
        };
      }
    }
  } catch {
    // ignore malformed URL
  }
  return null;
}

function parseCiBiliDuration(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Math.round(raw);
  }
  const s = String(raw || '').trim();
  if (!s) return undefined;
  const parts = s.split(':').map((n) => parseInt(n, 10));
  if (parts.some((n) => !Number.isFinite(n))) return undefined;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return undefined;
}

function normalizeBiliImageUrl(raw: unknown): string | undefined {
  const s = String(raw || '').trim();
  if (!s) return undefined;
  if (s.startsWith('//')) return `https:${s}`;
  if (s.startsWith('http://')) return s.replace(/^http:\/\//i, 'https://');
  if (/^https:\/\//i.test(s)) return s;
  return undefined;
}

function normalizeBiliNumericCount(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return raw;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

async function fetchBilibiliChannelData(
  safeUrl: string,
  maxVideos: number,
  sessdata?: string
): Promise<{
  resolvedUrl: string;
  channelName?: string;
  handle?: string;
  avatarUrl?: string;
  subscriberCount?: number | null;
  totalVideoCount?: number | null;
  videos: CiSignalVideo[];
} | null> {
  const resolvedUrl = await resolveCiBiliShortUrl(safeUrl);
  const listTarget = extractCiBiliListTarget(resolvedUrl);
  let mid = listTarget?.mid || extractCiBiliSpaceMid(resolvedUrl) || '';

  let channelName = '';
  let avatarUrl: string | undefined;
  let subscriberCount: number | null = null;
  let totalVideoCount: number | null = null;

  // If user pasted a Bilibili video URL (BV... / av...), resolve its uploader mid
  if (!mid && !listTarget) {
    const bvMatch = resolvedUrl.match(/BV[1-9A-HJ-NP-Za-km-z]{10}/);
    const avMatch = resolvedUrl.match(/\/video\/av(\d+)/i);
    if (bvMatch || avMatch) {
      try {
        const viewUrl = bvMatch
          ? `https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvMatch[0])}`
          : `https://api.bilibili.com/x/web-interface/view?aid=${avMatch![1]}`;
        const viewJson = await fetchCiBiliJson(viewUrl, sessdata);
        if (viewJson?.code === 0 && viewJson?.data?.owner?.mid) {
          mid = String(viewJson.data.owner.mid);
          channelName = String(viewJson.data.owner.name || '').trim();
          avatarUrl = normalizeBiliImageUrl(viewJson.data.owner.face);
        }
      } catch {
        // ignore video owner resolve failure
      }
    }
  }

  // Fetch uploader card & subscriber stats when mid is available
  if (mid) {
    const [cardRes, relRes] = await Promise.allSettled([
      fetchCiBiliJson(
        `https://api.bilibili.com/x/web-interface/card?mid=${encodeURIComponent(mid)}`,
        sessdata
      ),
      fetchCiBiliJson(
        `https://api.bilibili.com/x/relation/stat?vmid=${encodeURIComponent(mid)}`,
        sessdata
      ),
    ]);
    if (cardRes.status === 'fulfilled' && cardRes.value?.code === 0 && cardRes.value?.data) {
      const cardData = cardRes.value.data;
      const cardName = String(cardData.card?.name || '').trim();
      if (cardName) channelName = cardName;
      avatarUrl = normalizeBiliImageUrl(cardData.card?.face) || avatarUrl;
      const fans = Number(cardData.follower ?? cardData.card?.fans ?? 0);
      if (Number.isFinite(fans) && fans > 0) subscriberCount = fans;
      const arcCount = Number(cardData.archive_count ?? 0);
      if (Number.isFinite(arcCount) && arcCount > 0) totalVideoCount = arcCount;
    }
    if (
      !subscriberCount &&
      relRes.status === 'fulfilled' &&
      relRes.value?.code === 0 &&
      typeof relRes.value?.data?.follower === 'number' &&
      relRes.value.data.follower > 0
    ) {
      subscriberCount = relRes.value.data.follower;
    }
  }

  const videos: CiSignalVideo[] = [];
  const seenBvids = new Set<string>();
  const pushBiliVideo = (raw: any) => {
    if (videos.length >= maxVideos) return;
    const bvidVal = String(raw?.bvid || raw?.bv_id || '').trim();
    if (!bvidVal || seenBvids.has(bvidVal)) return;
    seenBvids.add(bvidVal);

    const author =
      String(raw?.upper?.name || raw?.author || raw?.owner?.name || channelName || '').trim() ||
      (mid ? `UID ${mid}` : 'Bilibili Creator');
    if (!channelName && author && !/^UID\s+\d+$/i.test(author)) {
      channelName = author;
    }

    videos.push({
      id: bvidVal,
      platform: 'bilibili',
      title: String(raw?.title || bvidVal).trim(),
      author,
      url: `https://www.bilibili.com/video/${bvidVal}`,
      thumbnailUrl: normalizeBiliImageUrl(raw?.pic || raw?.cover),
      views: normalizeBiliNumericCount(raw?.stat?.view ?? raw?.cnt_info?.play ?? raw?.play),
      likes: normalizeBiliNumericCount(raw?.stat?.like ?? raw?.cnt_info?.thumb_up),
      comments: normalizeBiliNumericCount(raw?.stat?.reply ?? raw?.comment ?? raw?.video_review),
      durationSec: parseCiBiliDuration(raw?.duration ?? raw?.length),
      publishedAt: normalizeUploadDate(raw?.pubdate ?? raw?.pubtime ?? raw?.created ?? raw?.ctime),
      description:
        typeof raw?.intro === 'string' && raw.intro.trim()
          ? raw.intro.trim().slice(0, 600)
          : typeof raw?.description === 'string' && raw.description.trim()
          ? raw.description.trim().slice(0, 600)
          : undefined,
    });
  };

  // Case A: Explicit Bilibili Season / Series / Favlist URL
  if (listTarget) {
    if (listTarget.kind === 'favlist') {
      const ps = 20;
      const maxPages = Math.ceil(maxVideos / ps) + 1;
      for (let pn = 1; pn <= maxPages && videos.length < maxVideos; pn += 1) {
        try {
          const favJson = await fetchCiBiliJson(
            `https://api.bilibili.com/x/v3/fav/resource/list?media_id=${encodeURIComponent(
              listTarget.listId
            )}&pn=${pn}&ps=${ps}&platform=web`,
            sessdata
          );
          if (favJson?.code !== 0 || !favJson?.data) break;
          if (!channelName && favJson.data?.info?.title) {
            channelName = String(favJson.data.info.title).trim();
          }
          const medias: any[] = Array.isArray(favJson.data.medias) ? favJson.data.medias : [];
          if (medias.length === 0) break;
          for (const m of medias) {
            if (m?.attr === 9) continue;
            pushBiliVideo(m);
          }
          if (!favJson.data.has_more) break;
        } catch {
          break;
        }
      }
    } else {
      const ps = 30;
      const maxPages = Math.ceil(maxVideos / ps) + 1;
      const trySeason = async () => {
        for (let pn = 1; pn <= maxPages && videos.length < maxVideos; pn += 1) {
          try {
            const json = await fetchCiBiliJson(
              `https://api.bilibili.com/x/polymer/web-space/seasons_archives_list?mid=${encodeURIComponent(
                listTarget.mid || '0'
              )}&season_id=${encodeURIComponent(
                listTarget.listId
              )}&sort_reverse=false&page_num=${pn}&page_size=${ps}`,
              sessdata
            );
            if (json?.code !== 0 || !json?.data) break;
            const archives: any[] = Array.isArray(json.data.archives) ? json.data.archives : [];
            if (archives.length === 0) break;
            for (const a of archives) pushBiliVideo(a);
            const total = Number(json.data?.page?.total ?? json.data?.meta?.total ?? archives.length);
            if (pn * ps >= total || archives.length < ps) break;
          } catch {
            break;
          }
        }
      };
      const trySeries = async () => {
        for (let pn = 1; pn <= maxPages && videos.length < maxVideos; pn += 1) {
          try {
            const json = await fetchCiBiliJson(
              `https://api.bilibili.com/x/series/archives?mid=${encodeURIComponent(
                listTarget.mid || '0'
              )}&series_id=${encodeURIComponent(
                listTarget.listId
              )}&only_normal=true&sort=desc&pn=${pn}&ps=${ps}`,
              sessdata
            );
            if (json?.code !== 0 || !json?.data) break;
            const archives: any[] = Array.isArray(json.data.archives) ? json.data.archives : [];
            if (archives.length === 0) break;
            for (const a of archives) pushBiliVideo(a);
            const total = Number(json.data?.page?.total ?? archives.length);
            if (pn * ps >= total || archives.length < ps) break;
          } catch {
            break;
          }
        }
      };
      if (listTarget.kind === 'season') {
        await trySeason();
      } else if (listTarget.kind === 'series') {
        await trySeries();
      } else {
        await trySeason();
        if (videos.length === 0) await trySeries();
      }
    }
  }

  // Case B: Space MID uploader videos (Tier 1: medialist -> Tier 2: WBI arc/search -> Tier 3: yt-dlp canonical /video)
  if (mid && videos.length === 0) {
    let oid = '';
    const maxRounds = Math.min(12, Math.ceil(maxVideos / 30) + 1);
    for (let round = 0; round < maxRounds && videos.length < maxVideos; round += 1) {
      try {
        const medialistUrl = `https://api.bilibili.com/x/v2/medialist/resource/list?type=1&biz_id=${encodeURIComponent(
          mid
        )}&mobi_app=web&ps=30${oid ? `&oid=${encodeURIComponent(oid)}` : ''}`;
        const mlJson = await fetchCiBiliJson(medialistUrl, sessdata);
        if (mlJson?.code !== 0 || !Array.isArray(mlJson?.data?.media_list)) break;
        const mediaList: any[] = mlJson.data.media_list;
        if (mediaList.length === 0) break;
        for (const m of mediaList) pushBiliVideo(m);
        if (!mlJson.data.has_more) break;
        const lastItem = mediaList[mediaList.length - 1];
        if (!lastItem?.id || String(lastItem.id) === oid) break;
        oid = String(lastItem.id);
      } catch {
        break;
      }
    }
  }

  if (mid && videos.length === 0) {
    try {
      const { imgKey, subKey } = await getCiBiliWbiKeys(sessdata);
      const pageSize = 30;
      const maxPages = Math.min(10, Math.ceil(maxVideos / pageSize) + 1);
      for (let pn = 1; pn <= maxPages && videos.length < maxVideos; pn += 1) {
        const qs = encCiBiliWbi(
          { mid, ps: pageSize, tid: 0, pn, order: 'pubdate' },
          imgKey,
          subKey
        );
        const arcJson = await fetchCiBiliJson(
          `https://api.bilibili.com/x/space/wbi/arc/search?${qs}`,
          sessdata
        );
        if (arcJson?.code !== 0 || !Array.isArray(arcJson?.data?.list?.vlist)) break;
        const vlist: any[] = arcJson.data.list.vlist;
        if (vlist.length === 0) break;
        const totalCount = Number(arcJson.data.page?.count || vlist.length);
        if (!totalVideoCount && totalCount > 0) totalVideoCount = totalCount;
        for (const v of vlist) pushBiliVideo(v);
        if (pn * pageSize >= totalCount) break;
      }
    } catch {
      // ignore WBI search fallback error
    }
  }

  if (mid && videos.length === 0) {
    const canonicalSpaceUrl = `https://space.bilibili.com/${mid}/video`;
    const ytJson = await runSafeYtDlpJson(canonicalSpaceUrl, 'channel', 25_000, maxVideos);
    if (ytJson && typeof ytJson === 'object') {
      if (!channelName) {
        channelName = String(ytJson.channel || ytJson.uploader || '').trim();
      }
      const extracted = extractVideosFromYtDlpPayload(
        ytJson,
        'bilibili',
        channelName || `UID ${mid}`,
        canonicalSpaceUrl,
        maxVideos
      );
      for (const item of extracted) {
        if (!seenBvids.has(item.id) && videos.length < maxVideos) {
          seenBvids.add(item.id);
          videos.push(item);
        }
      }
    }
  }

  if (!mid && videos.length === 0 && !channelName) {
    return null;
  }

  return {
    resolvedUrl: mid ? `https://space.bilibili.com/${mid}` : resolvedUrl,
    channelName: channelName || (mid ? `Bilibili UID ${mid}` : undefined),
    handle: mid ? `UID ${mid}` : undefined,
    avatarUrl,
    subscriberCount,
    totalVideoCount: totalVideoCount ?? (videos.length > 0 ? videos.length : null),
    videos,
  };
}

function normalizeUploadDate(raw: any): string | undefined {
  if (typeof raw === 'number' && raw > 1_000_000_000) {
    return new Date(raw * 1000).toISOString();
  }
  const s = String(raw || '').trim();
  if (/^\d{8}$/.test(s)) {
    return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T00:00:00.000Z`;
  }
  if (s && !Number.isNaN(Date.parse(s))) {
    return new Date(s).toISOString();
  }
  return undefined;
}

function extractTopKeywordsFromTitles(titles: string[]): string[] {
  const stopWords = new Set([
    'the', 'and', 'for', 'with', 'this', 'that', 'from', 'your', 'you', 'are', 'how', 'why',
    'what', 'when', 'where', 'who', 'into', 'over', 'about', 'cua', 'cho', 'voi', 'cac', 'nhung',
    'mot', 'trong', 'khong', 'nhu', 'the', 'nao', 'nguoi', 'video', 'shorts', 'official',
  ]);
  const counts = new Map<string, number>();
  for (const title of titles) {
    const words = title
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !stopWords.has(w) && !/^\d+$/.test(w));
    for (const w of words) {
      counts.set(w, (counts.get(w) || 0) + 1);
    }
  }
  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([w]) => w);
}

function computeObservedMetrics(
  videos: CiSignalVideo[],
  subscriberCount: number | null | undefined,
  mode: CiChannelObservedMetrics['dataCollectionMode']
): CiChannelObservedMetrics {
  const viewsList = videos
    .map((v) => Number(v.views) || 0)
    .filter((v) => v > 0)
    .sort((a, b) => a - b);
  const durations = videos.map((v) => Number(v.durationSec) || 0).filter((d) => d > 0);

  const avgViews = viewsList.length
    ? Math.round(viewsList.reduce((sum, v) => sum + v, 0) / viewsList.length)
    : 0;
  const medianViews = viewsList.length
    ? viewsList[Math.floor(viewsList.length / 2)]
    : 0;
  const maxViews = viewsList.length ? viewsList[viewsList.length - 1] : 0;
  const minViews = viewsList.length ? viewsList[0] : 0;
  const avgDurationSec = durations.length
    ? Math.round(durations.reduce((s, d) => s + d, 0) / durations.length)
    : 0;
  const shortCount = durations.filter((d) => d <= 65).length;
  const shortRatioPct = durations.length ? Math.round((shortCount / durations.length) * 100) : 0;

  // Estimate uploads/week from actual video dates when available
  const timestamps = videos
    .map((v) => (v.publishedAt ? Date.parse(v.publishedAt) : NaN))
    .filter((ms) => Number.isFinite(ms))
    .sort((a, b) => b - a);
  let estimatedUploadsPerWeek = 0;
  if (timestamps.length >= 2) {
    const spanDays = Math.max(1, (timestamps[0] - timestamps[timestamps.length - 1]) / (86400 * 1000));
    estimatedUploadsPerWeek = Math.round(((timestamps.length - 1) / spanDays) * 7 * 10) / 10;
  }

  const viewsToSubRatioPct =
    subscriberCount && subscriberCount > 0 && avgViews > 0
      ? Math.round((avgViews / subscriberCount) * 1000) / 10
      : undefined;

  return {
    sampledVideoCount: videos.length,
    avgViews,
    medianViews,
    maxViews,
    minViews,
    avgDurationSec,
    shortRatioPct,
    estimatedUploadsPerWeek,
    viewsToSubRatioPct,
    topKeywords: extractTopKeywordsFromTitles(videos.map((v) => v.title)),
    dataCollectionMode: mode,
  };
}

const MARKET_PLATFORM_LABELS: Record<CiMarketPlatformId, string> = {
  youtube: 'YouTube',
  tiktok: 'TikTok',
  facebook: 'Facebook',
  bilibili: 'BiliBili',
  douyin: 'Douyin',
};

const VALID_MARKET_PLATFORMS: CiMarketPlatformId[] = [
  'youtube',
  'tiktok',
  'facebook',
  'bilibili',
  'douyin',
];

async function gatherLiveMarketSignalVideos(
  keyword: string,
  platforms: CiMarketPlatformId[],
  market?: string
): Promise<CiSignalVideo[]> {
  const validPlatforms = platforms.filter((p) =>
    VALID_MARKET_PLATFORMS.includes(p)
  ) as CiMarketPlatformId[];
  if (validPlatforms.length === 0) return [];

  const region = /trung quốc|china|cn/i.test(String(market || '')) ? 'CN' : 'GLOBAL';
  const searchableDirect = new Set(['youtube', 'tiktok', 'bilibili', 'douyin']);

  const mapItemToSignal = (item: any): CiSignalVideo => ({
    id: item.id,
    platform: (VALID_MARKET_PLATFORMS.includes(item.platform as CiMarketPlatformId)
      ? item.platform
      : 'youtube') as CiMarketPlatformId,
    title: item.title,
    author: item.author || 'Unknown',
    url: item.sourceUrl,
    thumbnailUrl: item.pic || undefined,
    views: typeof item.views === 'number' ? item.views : undefined,
    durationSec: typeof item.duration === 'number' ? item.duration : undefined,
    publishedAt: item.pubdate ? new Date(item.pubdate * 1000).toISOString() : undefined,
  });

  try {
    const collected: CiSignalVideo[] = [];
    const seenUrls = new Set<string>();
    const pushUnique = (items: any[]) => {
      for (const item of items) {
        if (!item?.sourceUrl) continue;
        const key = String(item.sourceUrl).trim().toLowerCase();
        if (seenUrls.has(key)) continue;
        seenUrls.add(key);
        collected.push(mapItemToSignal(item));
      }
    };

    if (validPlatforms.length === 1 && searchableDirect.has(validPlatforms[0])) {
      const res = await searchVideosAcrossPlatforms({
        q: keyword,
        platform: validPlatforms[0] as 'youtube' | 'tiktok' | 'bilibili' | 'douyin',
        duration: 'all',
        orientation: 'all',
        sort: 'views',
        region,
        page: 1,
      });
      pushUnique(res.videos || []);
    } else {
      const res = await searchVideosAcrossPlatforms({
        q: keyword,
        platform: 'all',
        duration: 'all',
        orientation: 'all',
        sort: 'views',
        region,
        page: 1,
      });
      const matched = (res.videos || []).filter((item) =>
        validPlatforms.includes(item.platform as CiMarketPlatformId)
      );
      pushUnique(matched);

      // Ensure targeted CN platforms (bilibili / douyin) still return live signals if 'all' prioritized others
      const missingDirect = validPlatforms.filter(
        (p) =>
          (p === 'bilibili' || p === 'douyin') &&
          !collected.some((v) => v.platform === p)
      );
      if (missingDirect.length > 0) {
        const extraResults = await Promise.allSettled(
          missingDirect.map((p) =>
            searchVideosAcrossPlatforms({
              q: keyword,
              platform: p as 'bilibili' | 'douyin',
              duration: 'all',
              orientation: 'all',
              sort: 'views',
              region: 'CN',
              page: 1,
            })
          )
        );
        for (const r of extraResults) {
          if (r.status === 'fulfilled') {
            pushUnique((r.value.videos || []).slice(0, 6));
          }
        }
      }
    }

    return collected.slice(0, 18);
  } catch (err) {
    console.warn('[CI Research] Live signal search unavailable, continuing with AI synthesis:', err);
    return [];
  }
}

// =========================================================================
// 1. CI-02: Market Research Workflow
// =========================================================================

export async function runMarketResearch(params: {
  ownerId: string;
  keyword: string;
  niche?: string;
  market?: string;
  language?: string;
  platforms?: CiMarketPlatformId[];
  projectId?: string | null;
  monthlyTargetViews?: number;
  monthlyProductionBudgetUsd?: number;
}): Promise<CiMarketReport> {
  const keyword = String(params.keyword || '').trim();
  if (!keyword) {
    throw new Error('Vui lòng nhập từ khóa hoặc thị trường cần nghiên cứu.');
  }
  const niche = String(params.niche || keyword).trim();
  const market = String(params.market || 'Việt Nam').trim();
  const language = String(params.language || 'Tiếng Việt').trim();
  const filteredPlatforms = Array.isArray(params.platforms)
    ? (params.platforms.filter((p) =>
        VALID_MARKET_PLATFORMS.includes(p)
      ) as CiMarketPlatformId[])
    : [];
  const platforms: CiMarketPlatformId[] =
    filteredPlatforms.length > 0 ? filteredPlatforms : ['youtube', 'tiktok'];

  const signalVideos = await gatherLiveMarketSignalVideos(keyword, platforms, market);

  const signalBlock =
    signalVideos.length > 0
      ? signalVideos
          .slice(0, 12)
          .map(
            (v, idx) =>
              `${idx + 1}. [${(MARKET_PLATFORM_LABELS[v.platform] || v.platform).toUpperCase()}] "${v.title}" — ${v.author} | Views: ${
                v.views ?? 'N/A'
              } | Duration: ${v.durationSec ?? 'N/A'}s`
          )
          .join('\n')
      : 'Không thu thập được mẫu video trực tiếp từ tìm kiếm; hãy đánh giá thận trọng và gắn rõ nhãn ước tính/giả thuyết.';

  const includesChinaEcosystem =
    /trung quốc|tiếng trung|china/i.test(`${market} ${language}`) ||
    platforms.includes('bilibili') ||
    platforms.includes('douyin');

  const prompt = [
    `Hãy lập báo cáo nghiên cứu thị trường nội dung chi tiết bằng tiếng Việt cho:`,
    `- Từ khóa / Chủ đề chính: ${keyword}`,
    `- Ngách: ${niche}`,
    `- Thị trường mục tiêu: ${market} | Ngôn ngữ: ${language}`,
    `- Nền tảng mục tiêu: ${platforms.map((p) => MARKET_PLATFORM_LABELS[p] || p).join(', ')}`,
    `- Mục tiêu lượt xem ước tính/tháng để tính kịch bản RPM: ${params.monthlyTargetViews || 500000}`,
    '',
    `Dữ liệu video tín hiệu thực tế vừa thu thập (${signalVideos.length} video):`,
    signalBlock,
    '',
    'Yêu cầu bắt buộc:',
    '- Phân biệt rõ đâu là dữ liệu quan sát từ danh sách video trên, đâu là ước tính RPM theo mặt bằng thị trường.',
    '- Đưa ra 3 mức RPM thực tế (rpmLowUsd, rpmBaseUsd, rpmHighUsd) theo USD/1000 lượt xem đủ điều kiện kiếm tiền phù hợp với thị trường và nền tảng chính (không thổi phồng RPM).',
    ...(includesChinaEcosystem
      ? [
          '- Với hệ sinh thái Trung Quốc / BiliBili / Douyin: phân tích sát đặc thù mô hình kiếm tiền thực tế (ví dụ BiliBili: 创作激励, 花火商单, 充电/带货; Douyin: 中视频计划, 星图商单, 橱窗带货/Livestream), quy đổi ước tính tương đương USD/1000 views và nêu rõ rào cản tài khoản/kiểm duyệt nội địa.',
        ]
      : []),
    '- Nêu rõ khoảng trống nội dung (contentGaps), rào cản gia nhập và rủi ro chính sách nền tảng.',
  ].join('\n');

  const responseSchema = {
    type: Type.OBJECT,
    properties: {
      executiveSummary: { type: Type.STRING },
      demandAnalysis: { type: Type.STRING },
      audienceProfile: { type: Type.STRING },
      monetizationModels: { type: Type.ARRAY, items: { type: Type.STRING } },
      contentGaps: { type: Type.ARRAY, items: { type: Type.STRING } },
      entryBarriers: { type: Type.ARRAY, items: { type: Type.STRING } },
      policyRisks: { type: Type.ARRAY, items: { type: Type.STRING } },
      recommendedFormats: { type: Type.ARRAY, items: { type: Type.STRING } },
      primaryVideoFormat: { type: Type.STRING },
      monetizationProgram: { type: Type.STRING },
      rpmLowUsd: { type: Type.NUMBER },
      rpmBaseUsd: { type: Type.NUMBER },
      rpmHighUsd: { type: Type.NUMBER },
      confidenceScore: { type: Type.NUMBER },
      disclaimerNote: { type: Type.STRING },
    },
    required: [
      'executiveSummary',
      'demandAnalysis',
      'audienceProfile',
      'monetizationModels',
      'contentGaps',
      'entryBarriers',
      'policyRisks',
      'recommendedFormats',
      'rpmLowUsd',
      'rpmBaseUsd',
      'rpmHighUsd',
      'confidenceScore',
    ],
  };

  const aiRes = await callGeminiStructuredJson<{
    executiveSummary: string;
    demandAnalysis: string;
    audienceProfile: string;
    monetizationModels: string[];
    contentGaps: string[];
    entryBarriers: string[];
    policyRisks: string[];
    recommendedFormats: string[];
    primaryVideoFormat?: string;
    monetizationProgram?: string;
    rpmLowUsd: number;
    rpmBaseUsd: number;
    rpmHighUsd: number;
    confidenceScore: number;
    disclaimerNote?: string;
  }>({
    ownerId: params.ownerId,
    agent: 'MARKET_RESEARCH',
    systemInstruction: SPECIALIST_AGENT_PROMPTS.MARKET_RESEARCH,
    prompt,
    responseSchema,
    label: `CI Market Research: ${keyword.slice(0, 40)}`,
  });

  const targetViews = Math.max(10_000, Number(params.monthlyTargetViews) || 500_000);
  const budgetUsd = Math.max(0, Number(params.monthlyProductionBudgetUsd) || 0);
  const revenueEstimate = calculateRevenueEstimate({
    market,
    platform: platforms[0] || 'youtube',
    videoFormat: aiRes.data.primaryVideoFormat || 'Shorts / Long-form Hybrid',
    monetizationProgram: aiRes.data.monetizationProgram || 'AdSense / Creator Rewards + Affiliate',
    isActualOwnerData: false,
    eligibleMonetizedViews: targetViews,
    rpmLowUsd: aiRes.data.rpmLowUsd,
    rpmBaseUsd: aiRes.data.rpmBaseUsd,
    rpmHighUsd: aiRes.data.rpmHighUsd,
    productionCostUsd: budgetUsd,
  });

  const now = new Date().toISOString();
  const report: CiMarketReport = {
    id: generateCiId('mkt'),
    ownerId: params.ownerId,
    projectId: params.projectId || null,
    keyword,
    niche,
    market,
    language,
    platforms,
    executiveSummary: aiRes.data.executiveSummary,
    demandAnalysis: aiRes.data.demandAnalysis,
    audienceProfile: aiRes.data.audienceProfile,
    monetizationModels: aiRes.data.monetizationModels || [],
    contentGaps: aiRes.data.contentGaps || [],
    entryBarriers: aiRes.data.entryBarriers || [],
    policyRisks: aiRes.data.policyRisks || [],
    recommendedFormats: aiRes.data.recommendedFormats || [],
    signalVideos,
    revenueEstimate,
    trustMeta: {
      dataSource: signalVideos.length > 0 ? 'public_metadata' : 'estimated',
      confidenceScore: Math.max(20, Math.min(92, Math.round(aiRes.data.confidenceScore || 68))),
      dataCompleteness: signalVideos.length > 0 ? Math.min(90, 45 + signalVideos.length * 4) : 45,
      sampleSize: signalVideos.length,
      analysisPeriod: 'Snapshot thị trường hiện tại',
      limitations: [
        aiRes.data.disclaimerNote ||
          `Kết hợp ${signalVideos.length} video tín hiệu công khai và mô hình ước tính RPM 3 kịch bản (không phải doanh thu cam kết).`,
      ],
    },
    modelUsed: aiRes.modelUsed,
    createdAt: now,
    updatedAt: now,
  };

  saveCiMarketReport(report);
  appendCiAuditLog({
    ownerId: params.ownerId,
    action: 'MARKET_RESEARCH_CREATED',
    targetType: 'market_report',
    targetId: report.id,
    summary: `Hoàn tất nghiên cứu thị trường "${keyword}" (${market}, ${signalVideos.length} video tín hiệu).`,
  });

  return report;
}

// =========================================================================
// 2. CI-03: Channel Analyzer Workflow (Real Public Scraping + 8-Tab AI)
// =========================================================================

export async function analyzeChannelByUrl(params: {
  ownerId: string;
  channelUrl: string;
  channelNameHint?: string;
  userContextNotes?: string;
  market?: string;
  projectId?: string | null;
  saveToLibrary?: boolean;
  maxVideos?: number;
  sessdata?: string;
}): Promise<CiReferenceChannel> {
  const { safeUrl, platform } = validateSafeSocialUrl(params.channelUrl);
  const maxVideos = Math.max(20, Math.min(200, Math.round(Number(params.maxVideos) || 50)));

  // Step 1: Attempt real public ingestion (dedicated Bilibili Space/WBI/Medialist API for Bilibili, yt-dlp for others)
  const timeoutMs = maxVideos > 80 ? 45_000 : 28_000;
  let effectiveChannelUrl = safeUrl;
  let collectionMode: CiChannelObservedMetrics['dataCollectionMode'] = 'manual_context';
  let channelName = String(params.channelNameHint || '').trim();
  let handle = '';
  let avatarUrl: string | undefined;
  let subscriberCount: number | null = null;
  let totalVideoCount: number | null = null;
  const sampledVideos: CiSignalVideo[] = [];

  if (platform === 'bilibili') {
    const biliData = await fetchBilibiliChannelData(safeUrl, maxVideos, params.sessdata);
    if (biliData) {
      effectiveChannelUrl = biliData.resolvedUrl || safeUrl;
      if (biliData.channelName) channelName = biliData.channelName;
      if (biliData.handle) handle = biliData.handle;
      if (biliData.avatarUrl) avatarUrl = biliData.avatarUrl;
      if (biliData.subscriberCount) subscriberCount = biliData.subscriberCount;
      if (biliData.totalVideoCount) totalVideoCount = biliData.totalVideoCount;
      if (biliData.videos.length > 0) {
        collectionMode = 'yt_dlp_public';
        sampledVideos.push(...biliData.videos);
      } else if (biliData.channelName) {
        collectionMode = 'oembed_partial';
      }
    }
  } else {
    const rawJson = await runSafeYtDlpJson(safeUrl, 'channel', timeoutMs, maxVideos);
    if (rawJson && typeof rawJson === 'object') {
      collectionMode = 'yt_dlp_public';
      channelName =
        String(rawJson.channel || rawJson.uploader || rawJson.title || channelName || 'Kênh công khai')
          .replace(/\s*-\s*Videos$/i, '')
          .trim();
      handle = String(rawJson.uploader_id || rawJson.channel_id || '').trim();
      if (typeof rawJson.channel_follower_count === 'number' && rawJson.channel_follower_count > 0) {
        subscriberCount = rawJson.channel_follower_count;
      }
      if (Array.isArray(rawJson.thumbnails) && rawJson.thumbnails.length > 0) {
        const thumb = rawJson.thumbnails[rawJson.thumbnails.length - 1]?.url;
        if (typeof thumb === 'string' && /^https?:\/\//i.test(thumb)) {
          avatarUrl = thumb;
        }
      }
      if (typeof rawJson.playlist_count === 'number') {
        totalVideoCount = rawJson.playlist_count;
      }

      const extracted = extractVideosFromYtDlpPayload(
        rawJson,
        platform,
        channelName,
        safeUrl,
        maxVideos
      );
      sampledVideos.push(...extracted);
      if (!totalVideoCount && extracted.length > 0) {
        totalVideoCount = extracted.length;
      }
    } else if (platform === 'youtube') {
      const oembed = await fetchYoutubeOembedFallback(safeUrl);
      if (oembed) {
        collectionMode = 'oembed_partial';
        channelName = oembed.authorName || channelName || 'YouTube Channel';
        avatarUrl = oembed.thumbnailUrl;
        if (oembed.title) {
          sampledVideos.push({
            id: generateCiId('vid'),
            platform: 'youtube',
            title: oembed.title,
            author: channelName,
            url: safeUrl,
            thumbnailUrl: oembed.thumbnailUrl,
          });
        }
      }
    }
  }

  if (!channelName) {
    try {
      const u = new URL(effectiveChannelUrl);
      const segments = u.pathname
        .split('/')
        .filter(Boolean)
        .filter((s) => !/^(zh-hans|zh-hant|zh-cn|zh-tw|vi|en|ja|ko|th|id)$/i.test(s));
      const seg = segments[0] || u.hostname;
      channelName = decodeURIComponent(seg);
      handle = seg.startsWith('@') ? seg : handle;
    } catch {
      channelName = 'Kênh tham khảo';
    }
  }

  const observedMetrics = computeObservedMetrics(sampledVideos, subscriberCount, collectionMode);
  const market = String(params.market || 'Việt Nam / Quốc tế').trim();

  const videoSampleText =
    sampledVideos.length > 0
      ? sampledVideos
          .slice(0, 18)
          .map(
            (v, idx) =>
              `${idx + 1}. "${v.title}" | Views: ${v.views ?? 'N/A'} | Duration: ${
                v.durationSec ?? 'N/A'
              }s | Date: ${v.publishedAt ? v.publishedAt.slice(0, 10) : 'N/A'}`
          )
          .join('\n')
      : 'Không đọc được danh sách video công khai tự động từ nền tảng này. Phân tích dựa trên URL và mô tả người dùng cung cấp (phải ghi rõ độ tin cậy thấp và là giả thuyết/suy luận).';

  const prompt = [
    `Hãy phân tích chuyên sâu 8 khía cạnh bằng tiếng Việt cho kênh sau:`,
    `- Tên kênh: ${channelName} (${handle || 'N/A'})`,
    `- Nền tảng: ${platform.toUpperCase()} | URL: ${safeUrl}`,
    `- Thị trường ước tính: ${market}`,
    `- Chế độ thu thập dữ liệu: ${collectionMode}`,
    `- Subscribers công khai: ${subscriberCount ?? 'Không có dữ liệu công khai'}`,
    `- Thống kê quan sát trên ${observedMetrics.sampledVideoCount} video mẫu: AvgViews=${observedMetrics.avgViews}, MedianViews=${observedMetrics.medianViews}, MaxViews=${observedMetrics.maxViews}, AvgDuration=${observedMetrics.avgDurationSec}s, ShortRatio=${observedMetrics.shortRatioPct}%, Uploads/Tuần=${observedMetrics.estimatedUploadsPerWeek}`,
    `- Từ khóa nổi bật trong tiêu đề: ${observedMetrics.topKeywords.join(', ') || 'Chưa đủ mẫu'}`,
    params.userContextNotes ? `- Ghi chú bổ sung từ người dùng: ${params.userContextNotes}` : '',
    '',
    `Danh sách video mẫu quan sát được:`,
    videoSampleText,
    '',
    'Yêu cầu bắt buộc:',
    '- Chấm 6 điểm thành phần (0–100) khách quan theo dữ liệu quan sát: contentAppeal, videoPerformance, consistency, growthPotential, audienceRetention, monetizationPotential.',
    '- Phân tích công thức Hook, mẫu tiêu đề, cấu trúc kể chuyện và các cơ hội để tạo nội dung gốc vượt đối thủ (tuyệt đối không sao chép nguyên bản).',
    '- Ước tính RPM 3 kịch bản (rpmLowUsd, rpmBaseUsd, rpmHighUsd) và lượt xem hàng tháng ước tính (estimatedMonthlyViews) dựa trên dữ liệu quan sát.',
  ]
    .filter(Boolean)
    .join('\n');

  const responseSchema = {
    type: Type.OBJECT,
    properties: {
      overviewSummary: { type: Type.STRING },
      positioning: { type: Type.STRING },
      coreTopics: { type: Type.ARRAY, items: { type: Type.STRING } },
      targetAudience: { type: Type.STRING },
      cadenceAssessment: { type: Type.STRING },
      formatStrategy: { type: Type.STRING },
      hookPatterns: { type: Type.ARRAY, items: { type: Type.STRING } },
      titleFormulas: { type: Type.ARRAY, items: { type: Type.STRING } },
      storytellingStructure: { type: Type.STRING },
      strengths: { type: Type.ARRAY, items: { type: Type.STRING } },
      weaknesses: { type: Type.ARRAY, items: { type: Type.STRING } },
      opportunitiesToOutperform: { type: Type.ARRAY, items: { type: Type.STRING } },
      adaptationIdeas: { type: Type.ARRAY, items: { type: Type.STRING } },
      contentAppeal: { type: Type.NUMBER },
      videoPerformance: { type: Type.NUMBER },
      consistency: { type: Type.NUMBER },
      growthPotential: { type: Type.NUMBER },
      audienceRetention: { type: Type.NUMBER },
      monetizationPotential: { type: Type.NUMBER },
      estimatedMonthlyViews: { type: Type.NUMBER },
      rpmLowUsd: { type: Type.NUMBER },
      rpmBaseUsd: { type: Type.NUMBER },
      rpmHighUsd: { type: Type.NUMBER },
      primaryVideoFormat: { type: Type.STRING },
      tags: { type: Type.ARRAY, items: { type: Type.STRING } },
      confidenceScore: { type: Type.NUMBER },
      disclaimerNote: { type: Type.STRING },
    },
    required: [
      'overviewSummary',
      'positioning',
      'coreTopics',
      'targetAudience',
      'cadenceAssessment',
      'formatStrategy',
      'hookPatterns',
      'titleFormulas',
      'storytellingStructure',
      'strengths',
      'weaknesses',
      'opportunitiesToOutperform',
      'adaptationIdeas',
      'contentAppeal',
      'videoPerformance',
      'consistency',
      'growthPotential',
      'audienceRetention',
      'monetizationPotential',
      'rpmLowUsd',
      'rpmBaseUsd',
      'rpmHighUsd',
    ],
  };

  const aiRes = await callGeminiStructuredJson<
    CiChannelDeepAnalysis & {
      contentAppeal: number;
      videoPerformance: number;
      consistency: number;
      growthPotential: number;
      audienceRetention: number;
      monetizationPotential: number;
      estimatedMonthlyViews?: number;
      rpmLowUsd: number;
      rpmBaseUsd: number;
      rpmHighUsd: number;
      primaryVideoFormat?: string;
      tags?: string[];
      confidenceScore?: number;
      disclaimerNote?: string;
    }
  >({
    ownerId: params.ownerId,
    agent: 'CHANNEL_ANALYST',
    systemInstruction: SPECIALIST_AGENT_PROMPTS.CHANNEL_ANALYST,
    prompt,
    responseSchema,
    label: `CI Channel Analyzer: ${channelName.slice(0, 40)}`,
  });

  const scoreBreakdown = calculateChannelScoreBreakdown({
    contentAppeal: aiRes.data.contentAppeal,
    videoPerformance: aiRes.data.videoPerformance,
    consistency: aiRes.data.consistency,
    growthPotential: aiRes.data.growthPotential,
    audienceRetention: aiRes.data.audienceRetention,
    monetizationPotential: aiRes.data.monetizationPotential,
  });

  // Ground estimated monthly views on observed metrics if available
  const observedMonthlyViews =
    observedMetrics.avgViews > 0
      ? Math.round(
          observedMetrics.avgViews * Math.max(4, (observedMetrics.estimatedUploadsPerWeek || 2) * 4)
        )
      : 0;
  const estViews = Math.max(
    10_000,
    observedMonthlyViews || Number(aiRes.data.estimatedMonthlyViews) || 100_000
  );

  const revenueEstimate = calculateRevenueEstimate({
    market,
    platform: platform === 'bilibili' ? 'youtube' : platform,
    videoFormat:
      aiRes.data.primaryVideoFormat ||
      (observedMetrics.shortRatioPct >= 60 ? 'Short-form (<=60s)' : 'Long-form / Hybrid'),
    monetizationProgram:
      platform === 'youtube'
        ? 'YouTube Partner Program (Ước tính)'
        : platform === 'tiktok'
        ? 'TikTok Creator Rewards / Affiliate (Ước tính)'
        : platform === 'bilibili'
        ? 'BiliBili 创作激励 / 花火商单 (Ước tính)'
        : platform === 'douyin'
        ? 'Douyin 中视频 / 星图商单 (Ước tính)'
        : 'Facebook In-Stream / Reels Bonus (Ước tính)',
    isActualOwnerData: false,
    eligibleMonetizedViews: estViews,
    rpmLowUsd: aiRes.data.rpmLowUsd,
    rpmBaseUsd: aiRes.data.rpmBaseUsd,
    rpmHighUsd: aiRes.data.rpmHighUsd,
  });

  const now = new Date().toISOString();
  const channel: CiReferenceChannel = {
    id: generateCiId('chref'),
    ownerId: params.ownerId,
    projectId: params.projectId || null,
    platform,
    channelUrl: effectiveChannelUrl,
    channelName,
    handle,
    avatarUrl,
    subscriberCount,
    totalVideoCount,
    sampledVideos,
    observedMetrics,
    scoreBreakdown,
    analysis: {
      overviewSummary: aiRes.data.overviewSummary,
      positioning: aiRes.data.positioning,
      coreTopics: aiRes.data.coreTopics || [],
      targetAudience: aiRes.data.targetAudience,
      cadenceAssessment: aiRes.data.cadenceAssessment,
      formatStrategy: aiRes.data.formatStrategy,
      hookPatterns: aiRes.data.hookPatterns || [],
      titleFormulas: aiRes.data.titleFormulas || [],
      storytellingStructure: aiRes.data.storytellingStructure,
      strengths: aiRes.data.strengths || [],
      weaknesses: aiRes.data.weaknesses || [],
      opportunitiesToOutperform: aiRes.data.opportunitiesToOutperform || [],
      adaptationIdeas: aiRes.data.adaptationIdeas || [],
    },
    revenueEstimate,
    tags: Array.isArray(aiRes.data.tags)
      ? aiRes.data.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 10)
      : [],
    notes: String(params.userContextNotes || '').trim().slice(0, 2000),
    savedToLibrary: params.saveToLibrary !== false,
    trustMeta: {
      dataSource:
        collectionMode === 'yt_dlp_public'
          ? 'public_metadata'
          : collectionMode === 'oembed_partial'
          ? 'public_metadata'
          : 'hypothesis',
      confidenceScore:
        collectionMode === 'yt_dlp_public'
          ? Math.max(55, Math.min(92, Math.round(aiRes.data.confidenceScore || 78)))
          : Math.max(25, Math.min(60, Math.round(aiRes.data.confidenceScore || 45))),
      dataCompleteness:
        collectionMode === 'yt_dlp_public'
          ? Math.min(95, 50 + sampledVideos.length * 2)
          : collectionMode === 'oembed_partial'
          ? 40
          : 25,
      sampleSize: sampledVideos.length,
      analysisPeriod: sampledVideos.length > 0 ? `${sampledVideos.length} video gần nhất` : 'Metadata giới hạn',
      limitations: [
        aiRes.data.disclaimerNote ||
          (collectionMode === 'yt_dlp_public'
            ? `Chỉ số hiệu suất tính trực tiếp trên ${sampledVideos.length} video công khai gần nhất; điểm chất lượng và doanh thu RPM là ước tính AI.`
            : 'Không lấy được đủ danh sách video công khai; kết quả đang ở chế độ suy luận kết hợp ghi chú người dùng.'),
      ],
    },
    modelUsed: aiRes.modelUsed,
    analyzedAt: now,
    createdAt: now,
    updatedAt: now,
  };

  saveCiReferenceChannel(channel);
  appendCiAuditLog({
    ownerId: params.ownerId,
    action: 'CHANNEL_ANALYZED',
    targetType: 'reference_channel',
    targetId: channel.id,
    summary: `Phân tích kênh "${channel.channelName}" (${platform}, điểm ${scoreBreakdown.overallScore}/100, mẫu ${sampledVideos.length} video).`,
  });

  return channel;
}

export async function fetchFullChannelVideos(params: {
  ownerId: string;
  channelId: string;
  maxVideos?: number;
  sessdata?: string;
}): Promise<CiReferenceChannel> {
  const existing = getCiReferenceChannelById(params.ownerId, params.channelId);
  if (!existing) {
    throw new Error('Không tìm thấy kênh cần quét danh sách video.');
  }

  const { safeUrl, platform } = validateSafeSocialUrl(existing.channelUrl);
  const maxVideos = Math.max(20, Math.min(200, Math.round(Number(params.maxVideos) || 100)));
  const timeoutMs = maxVideos > 100 ? 50_000 : 35_000;

  let freshVideos: CiSignalVideo[] = [];
  let updatedChannelName = existing.channelName;
  let updatedHandle = existing.handle;
  let updatedAvatarUrl = existing.avatarUrl;
  let subscriberCount = existing.subscriberCount;
  let totalVideoCount = existing.totalVideoCount;

  if (platform === 'bilibili') {
    const biliData = await fetchBilibiliChannelData(safeUrl, maxVideos, params.sessdata);
    if (!biliData || biliData.videos.length === 0) {
      throw new Error(
        'Không thể lấy danh sách video công khai từ kênh Bilibili này (hãy kiểm tra link space.bilibili.com/<UID> hoặc thêm Cookie Bilibili SESSDATA trong Cấu hình chung).'
      );
    }
    freshVideos = biliData.videos;
    if (
      biliData.channelName &&
      (!updatedChannelName ||
        /^(zh-hans|zh-hant|vi|en|kênh tham khảo|bilibili uid)/i.test(updatedChannelName.trim()))
    ) {
      updatedChannelName = biliData.channelName;
    }
    if (biliData.handle) updatedHandle = biliData.handle;
    if (biliData.avatarUrl) updatedAvatarUrl = biliData.avatarUrl;
    if (biliData.subscriberCount && biliData.subscriberCount > 0) {
      subscriberCount = biliData.subscriberCount;
    }
    if (biliData.totalVideoCount && biliData.totalVideoCount > 0) {
      totalVideoCount = biliData.totalVideoCount;
    }
  } else {
    const rawJson = await runSafeYtDlpJson(safeUrl, 'channel', timeoutMs, maxVideos);
    if (!rawJson || typeof rawJson !== 'object') {
      throw new Error(
        'Không thể quét thêm video công khai từ liên kết kênh này (nền tảng có thể giới hạn hoặc cần dán URL mục /videos của kênh).'
      );
    }

    freshVideos = extractVideosFromYtDlpPayload(
      rawJson,
      platform,
      existing.channelName,
      safeUrl,
      maxVideos
    );
    if (freshVideos.length === 0) {
      throw new Error('Không tìm thấy danh sách video công khai mới từ URL kênh này.');
    }

    if (typeof rawJson.channel_follower_count === 'number' && rawJson.channel_follower_count > 0) {
      subscriberCount = rawJson.channel_follower_count;
    }
    if (typeof rawJson.playlist_count === 'number' && rawJson.playlist_count > 0) {
      totalVideoCount = rawJson.playlist_count;
    }
  }

  const mergedMap = new Map<string, CiSignalVideo>();
  for (const v of freshVideos) {
    mergedMap.set(v.url.trim().toLowerCase(), v);
  }
  for (const old of existing.sampledVideos || []) {
    const key = old.url.trim().toLowerCase();
    if (key && !mergedMap.has(key) && mergedMap.size < 250) {
      mergedMap.set(key, old);
    }
  }
  const mergedVideos = Array.from(mergedMap.values());
  if (!totalVideoCount || totalVideoCount < mergedVideos.length) {
    totalVideoCount = mergedVideos.length;
  }

  const observedMetrics = computeObservedMetrics(mergedVideos, subscriberCount, 'yt_dlp_public');
  const now = new Date().toISOString();

  const updated: CiReferenceChannel = {
    ...existing,
    channelName: updatedChannelName,
    handle: updatedHandle,
    avatarUrl: updatedAvatarUrl,
    subscriberCount,
    totalVideoCount,
    sampledVideos: mergedVideos,
    observedMetrics,
    trustMeta: {
      ...existing.trustMeta,
      dataSource: 'public_metadata',
      sampleSize: mergedVideos.length,
      dataCompleteness: Math.min(98, 55 + Math.round(mergedVideos.length * 0.6)),
      analysisPeriod: `${mergedVideos.length} video công khai mới nhất`,
    },
    updatedAt: now,
  };

  saveCiReferenceChannel(updated);
  appendCiAuditLog({
    ownerId: params.ownerId,
    action: 'CHANNEL_VIDEOS_FETCHED',
    targetType: 'reference_channel',
    targetId: updated.id,
    summary: `Quét danh sách video kênh "${updated.channelName}": cập nhật ${mergedVideos.length} video (mới quét ${freshVideos.length}).`,
  });

  return updated;
}

// =========================================================================
// 3. CI-03 Tab 8: Multi-Channel Comparison (2–10 Channels)
// =========================================================================

export async function compareReferenceChannels(params: {
  ownerId: string;
  channelIds: string[];
}): Promise<CiChannelComparisonResult> {
  const uniqueIds = Array.from(new Set((params.channelIds || []).map((id) => String(id).trim()).filter(Boolean)));
  if (uniqueIds.length < 2 || uniqueIds.length > 10) {
    throw new Error('Vui lòng chọn từ 2 đến 10 kênh để so sánh.');
  }
  const channels = uniqueIds
    .map((id) => getCiReferenceChannelById(params.ownerId, id))
    .filter((c): c is CiReferenceChannel => Boolean(c));
  if (channels.length < 2) {
    throw new Error('Cần ít nhất 2 kênh hợp lệ thuộc quyền sở hữu của bạn để so sánh.');
  }

  const matrixText = channels
    .map(
      (ch, idx) =>
        `${idx + 1}. ${ch.channelName} [${ch.platform.toUpperCase()}] — Tổng điểm: ${
          ch.scoreBreakdown.overallScore
        }/100 (Content:${ch.scoreBreakdown.contentAppeal}, Perf:${ch.scoreBreakdown.videoPerformance}, Consist:${
          ch.scoreBreakdown.consistency
        }, Growth:${ch.scoreBreakdown.growthPotential}, Ret:${ch.scoreBreakdown.audienceRetention}, Monet:${
          ch.scoreBreakdown.monetizationPotential
        }) | AvgViews: ${ch.observedMetrics.avgViews} | Uploads/Tuần: ${
          ch.observedMetrics.estimatedUploadsPerWeek
        } | ShortRatio: ${ch.observedMetrics.shortRatioPct}% | Doanh thu Base ước tính: $${
          ch.revenueEstimate.revenueBaseUsd
        }/tháng | Điểm mạnh: ${ch.analysis.strengths.slice(0, 2).join('; ')}`
    )
    .join('\n');

  const prompt = [
    `Hãy so sánh đối chiếu ${channels.length} kênh dưới đây bằng tiếng Việt và rút ra chiến lược vượt trội cho một kênh mới:`,
    matrixText,
    '',
    'Trả về nhận định tổng quan, kênh dẫn đầu theo từng trục (tổng thể, tăng trưởng, kiếm tiền), điểm khác biệt cốt lõi và playbook hành động cụ thể.',
  ].join('\n');

  const responseSchema = {
    type: Type.OBJECT,
    properties: {
      executiveVerdict: { type: Type.STRING },
      bestOverallChannelName: { type: Type.STRING },
      bestGrowthChannelName: { type: Type.STRING },
      bestMonetizationChannelName: { type: Type.STRING },
      keyDifferentiators: { type: Type.ARRAY, items: { type: Type.STRING } },
      winningPlaybook: { type: Type.ARRAY, items: { type: Type.STRING } },
      confidenceScore: { type: Type.NUMBER },
    },
    required: [
      'executiveVerdict',
      'bestOverallChannelName',
      'bestGrowthChannelName',
      'bestMonetizationChannelName',
      'keyDifferentiators',
      'winningPlaybook',
    ],
  };

  const aiRes = await callGeminiStructuredJson<{
    executiveVerdict: string;
    bestOverallChannelName: string;
    bestGrowthChannelName: string;
    bestMonetizationChannelName: string;
    keyDifferentiators: string[];
    winningPlaybook: string[];
    confidenceScore?: number;
  }>({
    ownerId: params.ownerId,
    agent: 'CHANNEL_ANALYST',
    systemInstruction: SPECIALIST_AGENT_PROMPTS.CHANNEL_ANALYST,
    prompt,
    responseSchema,
    label: `CI Compare ${channels.length} Channels`,
  });

  return {
    channelIds: channels.map((c) => c.id),
    comparedAt: new Date().toISOString(),
    executiveVerdict: aiRes.data.executiveVerdict,
    bestOverallChannelName: aiRes.data.bestOverallChannelName,
    bestGrowthChannelName: aiRes.data.bestGrowthChannelName,
    bestMonetizationChannelName: aiRes.data.bestMonetizationChannelName,
    keyDifferentiators: aiRes.data.keyDifferentiators || [],
    winningPlaybook: aiRes.data.winningPlaybook || [],
    trustMeta: {
      dataSource: 'public_metadata',
      confidenceScore: Math.max(40, Math.min(90, Math.round(aiRes.data.confidenceScore || 76))),
      dataCompleteness: Math.min(95, 55 + channels.length * 6),
      sampleSize: channels.length,
      analysisPeriod: 'So sánh đa kênh hiện tại',
      limitations: [
        `So sánh tổng hợp từ ${channels.length} kênh đã phân tích (kết hợp chỉ số công khai và chấm điểm AI).`,
      ],
    },
    modelUsed: aiRes.modelUsed,
  };
}

// =========================================================================
// 4. CI-04: Topic Discovery & Scoring (Section 5.3B Exact Weights)
// =========================================================================

export async function discoverTopicsWithAi(params: {
  ownerId: string;
  seedNiche: string;
  market?: string;
  language?: string;
  platforms?: CiPlatformId[];
  count?: number;
  projectId?: string | null;
}): Promise<CiTopicOpportunity[]> {
  const seedNiche = String(params.seedNiche || '').trim();
  if (!seedNiche) {
    throw new Error('Vui lòng nhập lĩnh vực hoặc từ khóa hạt giống để tìm ngách.');
  }
  const market = String(params.market || 'Việt Nam').trim();
  const language = String(params.language || 'Tiếng Việt').trim();
  const platforms: CiPlatformId[] =
    Array.isArray(params.platforms) && params.platforms.length > 0
      ? (params.platforms.filter((p) => ['youtube', 'tiktok', 'facebook'].includes(p)) as CiPlatformId[])
      : ['youtube', 'tiktok'];
  const count = Math.max(3, Math.min(8, Number(params.count) || 5));

  const signalVideos = await gatherLiveMarketSignalVideos(seedNiche, platforms);
  const signalText =
    signalVideos.length > 0
      ? signalVideos
          .slice(0, 10)
          .map((v, i) => `${i + 1}. [${v.platform}] "${v.title}" (Views: ${v.views ?? 'N/A'})`)
          .join('\n')
      : 'Không có video tín hiệu trực tiếp; phân tích dựa trên kiến thức thị trường và gắn nhãn ước tính.';

  const prompt = [
    `Hãy đề xuất chính xác ${count} ngách / chủ đề kênh có tiềm năng cao bằng tiếng Việt từ lĩnh vực gốc "${seedNiche}".`,
    `- Thị trường: ${market} | Ngôn ngữ: ${language} | Nền tảng: ${platforms.join(', ')}`,
    `- Tín hiệu video thực tế (${signalVideos.length} video):`,
    signalText,
    '',
    'Với MỖI chủ đề, hãy đánh giá khách quan 6 tiêu chí (0–100):',
    '1. marketDemand (Nhu cầu thị trường)',
    '2. viewPotential (Tiềm năng lượt xem)',
    '3. monetization (Khả năng kiếm tiền)',
    '4. productionFeasibility (Khả năng sản xuất thực tế bằng AI/Studio)',
    '5. scalability (Khả năng nhân bản lâu dài)',
    '6. competitionFavorability (Mức thuận lợi cạnh tranh — điểm cao nghĩa là ít cạnh tranh/dễ chen chân)',
    'Và đánh giá riêng competitionIntensity (0–100, điểm cao nghĩa là cạnh tranh gay gắt).',
    'Phân loại trendDurability: evergreen | rising_trend | short_viral | saturated.',
    'Ước tính rpmLowUsd, rpmBaseUsd, rpmHighUsd hợp lý theo thị trường mục tiêu.',
  ].join('\n');

  const responseSchema = {
    type: Type.OBJECT,
    properties: {
      topics: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            title: { type: Type.STRING },
            niche: { type: Type.STRING },
            formatRecommendation: { type: Type.STRING },
            trendDurability: { type: Type.STRING },
            targetAudience: { type: Type.STRING },
            monetizationAngle: { type: Type.STRING },
            whyNow: { type: Type.STRING },
            sampleVideoIdeas: { type: Type.ARRAY, items: { type: Type.STRING } },
            risks: { type: Type.ARRAY, items: { type: Type.STRING } },
            marketDemand: { type: Type.NUMBER },
            viewPotential: { type: Type.NUMBER },
            monetization: { type: Type.NUMBER },
            productionFeasibility: { type: Type.NUMBER },
            scalability: { type: Type.NUMBER },
            competitionFavorability: { type: Type.NUMBER },
            competitionIntensity: { type: Type.NUMBER },
            rpmLowUsd: { type: Type.NUMBER },
            rpmBaseUsd: { type: Type.NUMBER },
            rpmHighUsd: { type: Type.NUMBER },
            confidenceScore: { type: Type.NUMBER },
          },
          required: [
            'title',
            'niche',
            'formatRecommendation',
            'trendDurability',
            'targetAudience',
            'monetizationAngle',
            'whyNow',
            'sampleVideoIdeas',
            'risks',
            'marketDemand',
            'viewPotential',
            'monetization',
            'productionFeasibility',
            'scalability',
            'competitionFavorability',
            'competitionIntensity',
            'rpmLowUsd',
            'rpmBaseUsd',
            'rpmHighUsd',
          ],
        },
      },
    },
    required: ['topics'],
  };

  const aiRes = await callGeminiStructuredJson<{ topics: any[] }>({
    ownerId: params.ownerId,
    agent: 'TREND_RESEARCH',
    systemInstruction: SPECIALIST_AGENT_PROMPTS.TREND_RESEARCH,
    prompt,
    responseSchema,
    label: `CI Topic Discovery: ${seedNiche.slice(0, 40)}`,
  });

  const validDurabilities = new Set<CiTrendDurability>([
    'evergreen',
    'rising_trend',
    'short_viral',
    'saturated',
  ]);
  const now = new Date().toISOString();

  const createdTopics: CiTopicOpportunity[] = (aiRes.data.topics || []).slice(0, count).map((raw) => {
    const scoreBreakdown = calculateTopicScoreBreakdown({
      marketDemand: raw.marketDemand,
      viewPotential: raw.viewPotential,
      monetization: raw.monetization,
      productionFeasibility: raw.productionFeasibility,
      scalability: raw.scalability,
      competitionFavorability: raw.competitionFavorability,
      competitionIntensity: raw.competitionIntensity,
    });
    const durability: CiTrendDurability = validDurabilities.has(raw.trendDurability)
      ? raw.trendDurability
      : 'rising_trend';
    const revenueEstimate = calculateRevenueEstimate({
      market,
      platform: platforms[0] || 'youtube',
      videoFormat: String(raw.formatRecommendation || 'Shorts / Video ngắn'),
      monetizationProgram: String(raw.monetizationAngle || 'AdSense / Affiliate'),
      isActualOwnerData: false,
      eligibleMonetizedViews: 300_000,
      rpmLowUsd: Number(raw.rpmLowUsd) || 0.4,
      rpmBaseUsd: Number(raw.rpmBaseUsd) || 1.2,
      rpmHighUsd: Number(raw.rpmHighUsd) || 2.5,
    });

    return {
      id: generateCiId('topic'),
      ownerId: params.ownerId,
      projectId: params.projectId || null,
      title: String(raw.title || seedNiche).trim().slice(0, 200),
      niche: String(raw.niche || seedNiche).trim().slice(0, 200),
      market,
      language,
      platforms,
      formatRecommendation: String(raw.formatRecommendation || 'Video ngắn 45–60s').slice(0, 200),
      trendDurability: durability,
      targetAudience: String(raw.targetAudience || '').slice(0, 500),
      monetizationAngle: String(raw.monetizationAngle || '').slice(0, 500),
      whyNow: String(raw.whyNow || '').slice(0, 800),
      sampleVideoIdeas: Array.isArray(raw.sampleVideoIdeas)
        ? raw.sampleVideoIdeas.map((s: any) => String(s)).slice(0, 5)
        : [],
      risks: Array.isArray(raw.risks) ? raw.risks.map((s: any) => String(s)).slice(0, 5) : [],
      scoreBreakdown,
      revenueEstimate,
      status: 'new',
      convertedProjectId: null,
      trustMeta: {
        dataSource: signalVideos.length > 0 ? 'public_metadata' : 'estimated',
        confidenceScore: Math.max(35, Math.min(90, Math.round(Number(raw.confidenceScore) || 70))),
        dataCompleteness: signalVideos.length > 0 ? Math.min(90, 50 + signalVideos.length * 3) : 45,
        sampleSize: signalVideos.length,
        analysisPeriod: 'Khám phá xu hướng hiện tại',
        limitations: [
          'Điểm cơ hội tính theo trọng số 6 tiêu chí (Mục 5.3B) tách riêng mức cạnh tranh; RPM là ước tính 3 kịch bản.',
        ],
      },
      modelUsed: aiRes.modelUsed,
      createdAt: now,
      updatedAt: now,
    };
  });

  saveCiTopicsBatch(createdTopics);
  appendCiAuditLog({
    ownerId: params.ownerId,
    action: 'TOPICS_DISCOVERED',
    targetType: 'topic',
    targetId: createdTopics[0]?.id || 'batch',
    summary: `Khám phá ${createdTopics.length} chủ đề tiềm năng từ ngách "${seedNiche}" (${market}).`,
  });

  return createdTopics.sort(
    (a, b) => b.scoreBreakdown.opportunityScore - a.scoreBreakdown.opportunityScore
  );
}

export function convertTopicToChannelProject(ownerId: string, topicId: string) {
  const topic = getCiTopicById(ownerId, topicId);
  if (!topic) {
    throw new Error('Không tìm thấy chủ đề để chuyển thành dự án.');
  }
  const project = createCiProject({
    ownerId,
    name: topic.title,
    description: `${topic.whyNow}\n\nĐịnh dạng đề xuất: ${topic.formatRecommendation}\nKiếm tiền: ${topic.monetizationAngle}`,
    niche: topic.niche,
    status: 'planning',
    targetMarket: topic.market,
    primaryLanguage: topic.language,
    platforms: topic.platforms,
    monthlyBudgetUsd: 0,
    goals: `Xây dựng kênh theo chủ đề "${topic.title}" (Điểm cơ hội ${topic.scoreBreakdown.opportunityScore}/100, Cạnh tranh ${topic.scoreBreakdown.competitionIntensity}/100).`,
  });

  addCiMemory({
    ownerId,
    projectId: project.id,
    memoryType: 'reference_memory',
    title: `Khởi tạo từ chủ đề CI-04: ${topic.title}`,
    summary: `Lý do chọn: ${topic.whyNow} | Đối tượng: ${topic.targetAudience} | Ý tưởng mẫu: ${topic.sampleVideoIdeas.join(' ; ')}`,
    source: `ci_topic:${topic.id}`,
    dataSourceType: topic.trustMeta.dataSource,
    confidence: topic.trustMeta.confidenceScore,
    verifiedStatus: 'verified',
  });

  const updatedTopic = updateCiTopicStatus(ownerId, topic.id, {
    status: 'converted_to_project',
    convertedProjectId: project.id,
  });

  return { project, topic: updatedTopic };
}

// =========================================================================
// 5. CI-06: Reference Video Ingestion & Hook Analysis (Content Analyst AI)
// =========================================================================

export async function addReferenceVideoByUrl(params: {
  ownerId: string;
  videoUrl: string;
  title?: string;
  channelName?: string;
  channelId?: string | null;
  projectId?: string | null;
  views?: number;
  durationSec?: number;
  thumbnailUrl?: string;
  publishedAt?: string;
  tags?: string[];
  notes?: string;
}): Promise<CiReferenceVideo> {
  const { safeUrl, platform } = validateSafeSocialUrl(params.videoUrl);
  let title = String(params.title || '').trim();
  let channelName = String(params.channelName || '').trim();
  let thumbnailUrl = params.thumbnailUrl;
  let views = params.views;
  let durationSec = params.durationSec;
  let publishedAt = params.publishedAt;
  let sourceType: 'public_metadata' | 'user_input' = 'user_input';

  if (!title) {
    const raw = await runSafeYtDlpJson(safeUrl, 'video', 15_000);
    if (raw && typeof raw === 'object') {
      sourceType = 'public_metadata';
      title = String(raw.title || '').trim();
      channelName = String(raw.channel || raw.uploader || channelName || 'Unknown').trim();
      thumbnailUrl = typeof raw.thumbnail === 'string' ? raw.thumbnail : thumbnailUrl;
      views = typeof raw.view_count === 'number' ? raw.view_count : views;
      durationSec = typeof raw.duration === 'number' ? Math.round(raw.duration) : durationSec;
      publishedAt = normalizeUploadDate(raw.timestamp || raw.upload_date) || publishedAt;
    } else if (platform === 'youtube') {
      const oembed = await fetchYoutubeOembedFallback(safeUrl);
      if (oembed?.title) {
        sourceType = 'public_metadata';
        title = oembed.title;
        channelName = oembed.authorName || channelName || 'YouTube Creator';
        thumbnailUrl = oembed.thumbnailUrl || thumbnailUrl;
      }
    }
  } else if (views || durationSec) {
    sourceType = 'public_metadata';
  }

  if (!title) {
    title = `Video tham khảo (${platform.toUpperCase()})`;
  }
  if (!channelName) {
    channelName = 'Kênh tham khảo';
  }

  const now = new Date().toISOString();
  const video: CiReferenceVideo = {
    id: generateCiId('vref'),
    ownerId: params.ownerId,
    projectId: params.projectId || null,
    channelId: params.channelId || null,
    channelName,
    platform,
    videoUrl: safeUrl,
    title: title.slice(0, 300),
    thumbnailUrl,
    views,
    durationSec,
    publishedAt,
    tags: Array.isArray(params.tags)
      ? params.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 20)
      : [],
    notes: String(params.notes || '').trim().slice(0, 2000),
    hookAnalysis: null,
    trustMeta: {
      dataSource: sourceType,
      confidenceScore: sourceType === 'public_metadata' ? 85 : 65,
      dataCompleteness: sourceType === 'public_metadata' ? 85 : 60,
      sampleSize: 1,
      analysisPeriod: 'Metadata tại thời điểm lưu',
      limitations: [
        sourceType === 'public_metadata'
          ? 'Metadata video trích xuất công khai.'
          : 'Thông tin video do người dùng nhập tay.',
      ],
    },
    createdAt: now,
    updatedAt: now,
  };

  saveCiReferenceVideo(video);
  appendCiAuditLog({
    ownerId: params.ownerId,
    action: 'REFERENCE_VIDEO_SAVED',
    targetType: 'reference_video',
    targetId: video.id,
    summary: `Lưu video tham khảo "${video.title.slice(0, 80)}" (${platform}).`,
  });
  return video;
}

export async function analyzeReferenceVideoHook(params: {
  ownerId: string;
  videoId: string;
  userObservationNotes?: string;
}): Promise<CiReferenceVideo> {
  const video = getCiReferenceVideoById(params.ownerId, params.videoId);
  if (!video) {
    throw new Error('Không tìm thấy video tham khảo cần phân tích.');
  }

  const prompt = [
    `Hãy dùng chuyên môn Content Analyst AI để phân tích cấu trúc thành công của video tham khảo sau bằng tiếng Việt:`,
    `- Tiêu đề: "${video.title}"`,
    `- Kênh: ${video.channelName} | Nền tảng: ${video.platform.toUpperCase()}`,
    `- Lượt xem công khai: ${video.views ?? 'N/A'} | Thời lượng: ${video.durationSec ?? 'N/A'}s`,
    `- Ghi chú người dùng: ${params.userObservationNotes || video.notes || 'Không có'}`,
    '',
    'Yêu cầu bắt buộc:',
    '- Mổ xẻ công thức Hook mở đầu 3 giây, cấu trúc storytelling, nhịp dựng, mẫu tiêu đề và yếu tố kích hoạt cảm xúc.',
    '- Đề xuất 3–4 góc khai thác NỘI DUNG GỐC MỚI (reusableAdaptationAngles) lấy cảm hứng từ cấu trúc nhưng tuyệt đối không sao chép nguyên bản hay vi phạm bản quyền.',
  ].join('\n');

  const responseSchema = {
    type: Type.OBJECT,
    properties: {
      hookType: { type: Type.STRING },
      opening3SecMechanic: { type: Type.STRING },
      storytellingArc: { type: Type.STRING },
      pacingAndVisualNotes: { type: Type.STRING },
      titlePattern: { type: Type.STRING },
      emotionalTriggers: { type: Type.ARRAY, items: { type: Type.STRING } },
      reusableAdaptationAngles: { type: Type.ARRAY, items: { type: Type.STRING } },
      complianceNotes: { type: Type.STRING },
    },
    required: [
      'hookType',
      'opening3SecMechanic',
      'storytellingArc',
      'pacingAndVisualNotes',
      'titlePattern',
      'emotionalTriggers',
      'reusableAdaptationAngles',
      'complianceNotes',
    ],
  };

  const aiRes = await callGeminiStructuredJson<Omit<CiVideoHookAnalysis, 'analyzedAt' | 'modelUsed'>>({
    ownerId: params.ownerId,
    agent: 'CONTENT_ANALYST',
    systemInstruction: SPECIALIST_AGENT_PROMPTS.CONTENT_ANALYST,
    prompt,
    responseSchema,
    label: `CI Hook Analysis: ${video.title.slice(0, 35)}`,
  });

  const hookAnalysis: CiVideoHookAnalysis = {
    ...aiRes.data,
    analyzedAt: new Date().toISOString(),
    modelUsed: aiRes.modelUsed,
  };

  const updated = updateCiReferenceVideoMeta(params.ownerId, video.id, { hookAnalysis });
  if (!updated) throw new Error('Không thể cập nhật kết quả phân tích video.');

  appendCiAuditLog({
    ownerId: params.ownerId,
    action: 'REFERENCE_VIDEO_ANALYZED',
    targetType: 'reference_video',
    targetId: video.id,
    summary: `Content Analyst AI hoàn tất phân tích Hook & cấu trúc cho video "${video.title.slice(0, 70)}".`,
  });

  return updated;
}
