import type { CiContentItem } from '../types/channelIntelligence';
import type { QueueVideoItem } from '../types/bilibili';

export const DOWNLOADED_HISTORY_STORAGE_KEY = 'gaconpro_downloaded_history_v1';
export const DOWNLOADED_HISTORY_EVENT = 'gaconpro:download-history-updated';
const MAX_HISTORY_RECORDS = 2500;

export interface DownloadedVideoRecord {
  key: string;
  keys: string[];
  url: string;
  videoId?: string;
  title?: string;
  fileName?: string;
  downloadedAt: string;
  ciContentId?: string;
  projectId?: string | null;
}

export interface VideoDownloadStatusInfo {
  isDownloaded: boolean;
  source: 'queue' | 'history' | 'ci07' | null;
  downloadedAt?: string;
  fileName?: string;
  ciContentId?: string;
  projectId?: string | null;
  queueItem?: QueueVideoItem;
}

const TRACKING_QUERY_PARAMS = new Set([
  'spm_id_from',
  'from_spmid',
  'vd_source',
  'from',
  'seid',
  'share_source',
  'share_medium',
  'share_plat',
  'share_session_id',
  'share_tag',
  'bbid',
  'ts',
  'is_from_webapp',
  'sender_device',
  'web_id',
  'fbclid',
  'gclid',
  'feature',
  'si',
  'pp',
  'ab_channel',
]);

export function normalizeCanonicalUrl(rawUrl?: string | null): string {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const params = new URLSearchParams(parsed.search);
    for (const k of Array.from(params.keys())) {
      const low = k.toLowerCase();
      if (TRACKING_QUERY_PARAMS.has(low) || low.startsWith('utm_')) {
        params.delete(k);
      }
    }
    const queryStr = params.toString();
    const cleanPath = parsed.pathname.replace(/\/+$/, '') || '';
    return `${parsed.protocol.toLowerCase()}//${parsed.hostname.toLowerCase()}${cleanPath}${
      queryStr ? `?${queryStr}` : ''
    }`;
  } catch {
    return trimmed.replace(/\/+$/, '').toLowerCase();
  }
}

export function extractCanonicalVideoKeys(url?: string | null, videoId?: string | null): string[] {
  const keys = new Set<string>();
  const normUrl = normalizeCanonicalUrl(url);
  if (normUrl) keys.add(`url:${normUrl}`);

  const rawUrl = String(url || '').trim();
  const rawId = String(videoId || '').trim();

  const sources = [rawUrl, rawId].filter(Boolean);
  for (const src of sources) {
    // Bilibili BV ID
    const bvMatch = src.match(/(?:^|[^a-zA-Z0-9])(BV[0-9A-Za-z]{8,})(?:[^a-zA-Z0-9]|$)/i);
    if (bvMatch) {
      keys.add(`bvid:${bvMatch[1].toUpperCase()}`);
    }
    // Bilibili av ID
    const avMatch = src.match(/bilibili\.com\/video\/(av\d+)/i);
    if (avMatch) {
      keys.add(`avid:${avMatch[1].toLowerCase()}`);
    }
    // YouTube 11-char ID
    const ytMatch = src.match(
      /(?:youtube\.com\/(?:watch\?.*?v=|shorts\/|embed\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/i
    );
    if (ytMatch) {
      keys.add(`yt:${ytMatch[1]}`);
    }
    // TikTok / Douyin numeric video ID
    const ttMatch = src.match(/(?:tiktok\.com|douyin\.com)\/.*?\/video\/(\d{8,})/i);
    if (ttMatch) {
      keys.add(`tt:${ttMatch[1]}`);
    }
    // Facebook reel / video numeric ID
    const fbMatch = src.match(/facebook\.com\/.*?(?:reel|videos)\/(\d{8,})/i);
    if (fbMatch) {
      keys.add(`fb:${fbMatch[1]}`);
    }
  }

  if (rawId) {
    const stripped = rawId.replace(/^(?:bili_|yt_|fb_|tt_|dy_)/i, '').trim();
    if (stripped.length >= 6) {
      keys.add(`id:${stripped.toLowerCase()}`);
      if (/^[A-Za-z0-9_-]{11}$/.test(stripped) && /youtube\.com|youtu\.be/i.test(rawUrl)) {
        keys.add(`yt:${stripped}`);
      }
    }
  }

  return Array.from(keys);
}

export function loadDownloadedHistory(): DownloadedVideoRecord[] {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return [];
    const raw = window.localStorage.getItem(DOWNLOADED_HISTORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((r) => r && typeof r === 'object' && Array.isArray(r.keys));
  } catch {
    return [];
  }
}

function saveDownloadedHistory(list: DownloadedVideoRecord[]): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(
      DOWNLOADED_HISTORY_STORAGE_KEY,
      JSON.stringify(list.slice(0, MAX_HISTORY_RECORDS))
    );
    window.dispatchEvent(new CustomEvent(DOWNLOADED_HISTORY_EVENT));
  } catch {
    // ignore storage quota errors
  }
}

export function recordCompletedDownload(entry: {
  url: string;
  videoId?: string;
  title?: string;
  fileName?: string;
  ciContentId?: string;
  projectId?: string | null;
}): DownloadedVideoRecord[] {
  const keys = extractCanonicalVideoKeys(entry.url, entry.videoId);
  if (keys.length === 0) return loadDownloadedHistory();

  const keySet = new Set(keys);
  const current = loadDownloadedHistory();
  const existingIdx = current.findIndex((rec) => rec.keys.some((k) => keySet.has(k)));
  const now = new Date().toISOString();

  if (existingIdx !== -1) {
    const prev = current[existingIdx];
    const mergedKeys = Array.from(new Set([...prev.keys, ...keys]));
    const updated: DownloadedVideoRecord = {
      ...prev,
      key: mergedKeys[0],
      keys: mergedKeys,
      url: entry.url || prev.url,
      videoId: entry.videoId || prev.videoId,
      title: entry.title || prev.title,
      fileName: entry.fileName || prev.fileName,
      downloadedAt: now,
      ciContentId: entry.ciContentId || prev.ciContentId,
      projectId: entry.projectId !== undefined ? entry.projectId : prev.projectId,
    };
    const next = [updated, ...current.filter((_, idx) => idx !== existingIdx)];
    saveDownloadedHistory(next);
    return next;
  }

  const created: DownloadedVideoRecord = {
    key: keys[0],
    keys,
    url: entry.url,
    videoId: entry.videoId,
    title: entry.title,
    fileName: entry.fileName,
    downloadedAt: now,
    ciContentId: entry.ciContentId,
    projectId: entry.projectId ?? null,
  };
  const next = [created, ...current].slice(0, MAX_HISTORY_RECORDS);
  saveDownloadedHistory(next);
  return next;
}

export function updateDownloadedHistoryCiContent(
  url: string,
  videoId: string | undefined,
  ciContentId: string,
  projectId?: string | null
): void {
  const keys = extractCanonicalVideoKeys(url, videoId);
  if (keys.length === 0) return;
  const keySet = new Set(keys);
  const current = loadDownloadedHistory();
  const idx = current.findIndex((rec) => rec.keys.some((k) => keySet.has(k)));
  if (idx === -1) {
    recordCompletedDownload({ url, videoId, ciContentId, projectId });
    return;
  }
  const prev = current[idx];
  const updated: DownloadedVideoRecord = {
    ...prev,
    ciContentId,
    projectId: projectId !== undefined ? projectId : prev.projectId,
  };
  const next = [updated, ...current.filter((_, i) => i !== idx)];
  saveDownloadedHistory(next);
}

export function removeDownloadedHistoryMatch(url: string, videoId?: string): DownloadedVideoRecord[] {
  const keys = extractCanonicalVideoKeys(url, videoId);
  if (keys.length === 0) return loadDownloadedHistory();
  const keySet = new Set(keys);
  const current = loadDownloadedHistory();
  const next = current.filter((rec) => !rec.keys.some((k) => keySet.has(k)));
  saveDownloadedHistory(next);
  return next;
}

export interface DownloadedLookupIndexes {
  queueByKey: Map<string, QueueVideoItem>;
  historyByKey: Map<string, DownloadedVideoRecord>;
  ciByKey: Map<string, CiContentItem>;
}

export function buildDownloadedLookupIndexes(params: {
  queueItems?: QueueVideoItem[];
  history?: DownloadedVideoRecord[];
  ciItems?: CiContentItem[];
}): DownloadedLookupIndexes {
  const queueByKey = new Map<string, QueueVideoItem>();
  for (const q of params.queueItems || []) {
    const keys = extractCanonicalVideoKeys(q.sourceUrl, q.bvid || q.id);
    for (const k of keys) {
      // Later queue items overwrite older ones to reflect latest download status
      queueByKey.set(k, q);
    }
  }

  const historyByKey = new Map<string, DownloadedVideoRecord>();
  for (const rec of params.history || []) {
    for (const k of rec.keys) {
      if (!historyByKey.has(k)) {
        historyByKey.set(k, rec);
      }
    }
  }

  const ciByKey = new Map<string, CiContentItem>();
  for (const ci of params.ciItems || []) {
    if (ci.workflowStatus === 'archived') continue;
    const urlsInText = `${ci.workingIdea || ''} ${ci.notes || ''}`.match(/https?:\/\/[^\s"'<>]+/gi) || [];
    const candidateKeys = new Set<string>();
    for (const u of urlsInText) {
      for (const k of extractCanonicalVideoKeys(u)) candidateKeys.add(k);
    }
    if (ci.localFileName) {
      const bvInFile = ci.localFileName.match(/(BV[0-9A-Za-z]{8,})/i);
      if (bvInFile) candidateKeys.add(`bvid:${bvInFile[1].toUpperCase()}`);
      const bracketId = ci.localFileName.match(/^\[([A-Za-z0-9_-]{6,})\]/);
      if (bracketId) candidateKeys.add(`id:${bracketId[1].toLowerCase()}`);
    }
    for (const k of candidateKeys) {
      if (!ciByKey.has(k)) {
        ciByKey.set(k, ci);
      }
    }
  }

  return { queueByKey, historyByKey, ciByKey };
}

export function resolveVideoDownloadStatus(
  url: string,
  videoId: string | undefined,
  indexes: DownloadedLookupIndexes
): VideoDownloadStatusInfo {
  const keys = extractCanonicalVideoKeys(url, videoId);
  let matchedQueue: QueueVideoItem | undefined;
  let matchedHistory: DownloadedVideoRecord | undefined;
  let matchedCi: CiContentItem | undefined;

  for (const k of keys) {
    if (!matchedQueue) matchedQueue = indexes.queueByKey.get(k);
    if (!matchedHistory) matchedHistory = indexes.historyByKey.get(k);
    if (!matchedCi) matchedCi = indexes.ciByKey.get(k);
  }

  if (matchedQueue?.status === 'completed') {
    return {
      isDownloaded: true,
      source: 'queue',
      downloadedAt: matchedHistory?.downloadedAt,
      fileName: matchedQueue.fileName || matchedHistory?.fileName || matchedCi?.localFileName,
      ciContentId: matchedQueue.ciContentId || matchedHistory?.ciContentId || matchedCi?.id,
      projectId:
        matchedQueue.ciMeta?.projectId ??
        matchedHistory?.projectId ??
        matchedCi?.projectId ??
        null,
      queueItem: matchedQueue,
    };
  }

  if (matchedHistory) {
    return {
      isDownloaded: true,
      source: 'history',
      downloadedAt: matchedHistory.downloadedAt,
      fileName: matchedHistory.fileName || matchedCi?.localFileName,
      ciContentId: matchedHistory.ciContentId || matchedCi?.id,
      projectId: matchedHistory.projectId ?? matchedCi?.projectId ?? null,
      queueItem: matchedQueue,
    };
  }

  if (matchedCi) {
    return {
      isDownloaded: true,
      source: 'ci07',
      downloadedAt: matchedCi.createdAt,
      fileName: matchedCi.localFileName,
      ciContentId: matchedCi.id,
      projectId: matchedCi.projectId,
      queueItem: matchedQueue,
    };
  }

  return {
    isDownloaded: false,
    source: null,
    queueItem: matchedQueue,
  };
}
