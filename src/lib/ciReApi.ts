import type {
  CiReEditMode,
  CiReEdl,
  CiReNarrationSegment,
  CiReProject,
  CiReProjectLog,
  CiReQcReport,
  CiReRenderJob,
  CiReSourceOrigin,
  CiReSubtitleCue,
  CiReSubtitleStyle,
  CiReSystemCapabilities,
} from '../types/ciRe';

const BASE = '/api/ci-re';
const CHUNK_SIZE_BYTES = 4 * 1024 * 1024; // 4 MiB chunks to avoid Cloud Run 32MB HTTP 413

async function reqJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      ...(init?.body instanceof Blob || init?.body instanceof ArrayBuffer
        ? {}
        : { 'Content-Type': 'application/json' }),
      ...(init?.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error || `Lỗi yêu cầu HTTP ${res.status}`);
  }
  return data as T;
}

export async function fetchCiReStatus(): Promise<{
  maxSourceSegmentDurationSeconds: number;
  capabilities: CiReSystemCapabilities;
}> {
  return reqJson(`${BASE}/status`);
}

export interface CiReAvailableSourceItem {
  origin: CiReSourceOrigin;
  refId: string;
  title: string;
  fileName: string;
  durationSec: number;
  resolution: string;
  previewUrl: string;
  kind: string;
}

export async function fetchCiReAvailableSources(): Promise<{
  studioVideos: CiReAvailableSourceItem[];
  ciVideos: CiReAvailableSourceItem[];
  localFsAvailable: boolean;
}> {
  return reqJson(`${BASE}/sources/available`);
}

export interface CiReScannedChannelVideo {
  id: string;
  title: string;
  url: string;
  thumbnailUrl: string;
  durationSec: number;
  views: number;
  publishedAt: string;
  platform: string;
  author: string;
}

export interface CiReScannedChannelInfo {
  id: string;
  channelName: string;
  channelUrl: string;
  platform: string;
  avatarUrl: string;
  subscriberCount: number | null;
  videos?: CiReScannedChannelVideo[];
}

export async function fetchCiReSavedChannels(q?: string): Promise<CiReScannedChannelInfo[]> {
  const qs = q ? `?q=${encodeURIComponent(q)}` : '';
  const r = await reqJson<{ channels: CiReScannedChannelInfo[] }>(`${BASE}/channels/saved${qs}`);
  return r.channels || [];
}

export async function lookupCiReChannelOrSearch(
  query: string,
  opts?: { maxVideos?: number; sessdata?: string; ytCookies?: string }
): Promise<{
  mode: 'url_scan' | 'name_search';
  channel: CiReScannedChannelInfo | null;
  savedChannels: CiReScannedChannelInfo[];
  videos: CiReScannedChannelVideo[];
}> {
  const trimmed = query.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    const r = await reqJson<{
      mode: 'url_scan';
      channel: CiReScannedChannelInfo | null;
      savedChannels: CiReScannedChannelInfo[];
      videos: CiReScannedChannelVideo[];
    }>(`${BASE}/channels/lookup`, {
      method: 'POST',
      body: JSON.stringify({
        query: trimmed,
        maxVideos: opts?.maxVideos || 50,
        sessdata: opts?.sessdata,
      }),
    });
    return {
      mode: 'url_scan',
      channel: r.channel,
      savedChannels: r.savedChannels || [],
      videos: r.videos || [],
    };
  }

  // Non-URL: merge saved CI-03 channel matches + live GaConPro /api/search
  const [savedRes, searchRes] = await Promise.all([
    reqJson<{ savedChannels: CiReScannedChannelInfo[] }>(`${BASE}/channels/lookup`, {
      method: 'POST',
      body: JSON.stringify({ query: trimmed }),
    }).catch(() => ({ savedChannels: [] as CiReScannedChannelInfo[] })),
    fetch('/api/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        q: trimmed,
        platform: 'all',
        page: 1,
        sessdata: opts?.sessdata || '',
        extraCookies: opts?.ytCookies || '',
      }),
    })
      .then((res) => (res.ok ? res.json() : { videos: [] }))
      .catch(() => ({ videos: [] })),
  ]);

  const rawItems: any[] = Array.isArray(searchRes?.items)
    ? searchRes.items
    : Array.isArray(searchRes?.videos)
      ? searchRes.videos
      : [];

  const videos: CiReScannedChannelVideo[] = rawItems.map((it: any) => ({
    id: String(it.id || it.bvid || it.sourceUrl || ''),
    title: String(it.translatedTitle || it.title || 'Video'),
    url: String(it.sourceUrl || it.url || ''),
    thumbnailUrl: String(it.pic || it.thumbnailUrl || ''),
    durationSec: Number(it.duration || it.durationSec || 0),
    views: Number(it.views || 0),
    publishedAt: it.pubdate ? new Date(Number(it.pubdate) * 1000).toISOString().slice(0, 10) : '',
    platform: String(it.platform || 'other'),
    author: String(it.author || ''),
  })).filter((v) => /^https?:\/\//i.test(v.url));

  return {
    mode: 'name_search',
    channel: null,
    savedChannels: savedRes.savedChannels || [],
    videos,
  };
}

export async function browseCiReLocalFs(dir?: string): Promise<{
  currentDir: string;
  parentDir: string | null;
  roots: string[];
  entries: Array<{ name: string; path: string; isDirectory: boolean; sizeBytes?: number }>;
}> {
  const q = dir ? `?dir=${encodeURIComponent(dir)}` : '';
  return reqJson(`${BASE}/local-fs/browse${q}`);
}

export async function listCiReProjectsApi(): Promise<CiReProject[]> {
  const r = await reqJson<{ projects: CiReProject[] }>(`${BASE}/projects`);
  return r.projects;
}

export async function createCiReProjectApi(payload?: {
  name?: string;
  outputConfig?: Partial<CiReProject['outputConfig']>;
  editingPolicy?: Partial<CiReProject['editingPolicy']>;
}): Promise<CiReProject> {
  const r = await reqJson<{ project: CiReProject }>(`${BASE}/projects`, {
    method: 'POST',
    body: JSON.stringify(payload || {}),
  });
  return r.project;
}

export async function getCiReProjectApi(projectId: string): Promise<CiReProject> {
  const r = await reqJson<{ project: CiReProject }>(`${BASE}/projects/${projectId}`);
  return r.project;
}

export async function updateCiReProjectApi(
  projectId: string,
  patch: Partial<
    Pick<
      CiReProject,
      | 'name'
      | 'outputConfig'
      | 'editingPolicy'
      | 'audioMixConfig'
      | 'subtitleStyle'
      | 'postProcess'
      | 'localizationConfig'
    >
  >
): Promise<CiReProject> {
  const r = await reqJson<{ project: CiReProject }>(`${BASE}/projects/${projectId}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
  return r.project;
}

export async function duplicateCiReProjectApi(projectId: string, name?: string): Promise<CiReProject> {
  const r = await reqJson<{ project: CiReProject }>(`${BASE}/projects/${projectId}/duplicate`, {
    method: 'POST',
    body: JSON.stringify({ name }),
  });
  return r.project;
}

export async function deleteCiReProjectApi(projectId: string): Promise<void> {
  await reqJson(`${BASE}/projects/${projectId}`, { method: 'DELETE' });
}

export async function assignCiReSourceApi(
  projectId: string,
  payload: { origin: CiReSourceOrigin; refId?: string; localDiskPath?: string }
): Promise<CiReProject> {
  const r = await reqJson<{ project: CiReProject }>(`${BASE}/projects/${projectId}/source/assign`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  return r.project;
}

export async function removeCiReSourceApi(projectId: string): Promise<CiReProject> {
  const r = await reqJson<{ project: CiReProject }>(`${BASE}/projects/${projectId}/source`, {
    method: 'DELETE',
  });
  return r.project;
}

export async function uploadCiReSourceFileChunked(
  projectId: string,
  file: File,
  onProgress?: (pct: number) => void
): Promise<CiReProject> {
  const init = await reqJson<{ uploadId: string; safeFileName: string }>(
    `${BASE}/projects/${projectId}/source/upload-init`,
    {
      method: 'POST',
      body: JSON.stringify({
        fileName: file.name,
        totalSizeBytes: file.size,
      }),
    }
  );

  let offset = 0;
  while (offset < file.size) {
    const end = Math.min(file.size, offset + CHUNK_SIZE_BYTES);
    const slice = file.slice(offset, end);
    const res = await fetch(`${BASE}/projects/${projectId}/source/upload/${init.uploadId}/chunk`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: slice,
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err?.error || `Lỗi tải chunk (${res.status})`);
    }
    offset = end;
    onProgress?.(Math.min(99, Math.round((offset / Math.max(1, file.size)) * 100)));
  }

  const done = await reqJson<{ project: CiReProject }>(
    `${BASE}/projects/${projectId}/source/upload/${init.uploadId}/complete`,
    { method: 'POST' }
  );
  onProgress?.(100);
  return done.project;
}

export async function analyzeCiReProjectApi(projectId: string): Promise<CiReProject> {
  const r = await reqJson<{ project: CiReProject }>(`${BASE}/projects/${projectId}/analyze`, {
    method: 'POST',
  });
  return r.project;
}

export async function updateCiReSceneApi(
  projectId: string,
  sceneId: string,
  patch: {
    status?: 'selected' | 'available' | 'excluded';
    userPinned?: boolean;
    description?: string;
    candidateId?: string;
    candidateAction?: 'pin' | 'exclude';
  }
): Promise<CiReProject> {
  const r = await reqJson<{ project: CiReProject }>(`${BASE}/projects/${projectId}/scenes/${sceneId}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
  return r.project;
}

export async function generateCiReCreativePlanApi(
  projectId: string,
  options?: { editMode?: CiReEditMode; customPrompt?: string; targetDurationSeconds?: number }
): Promise<CiReProject> {
  const r = await reqJson<{ project: CiReProject }>(`${BASE}/projects/${projectId}/creative-plan`, {
    method: 'POST',
    body: JSON.stringify(options || {}),
  });
  return r.project;
}

export async function saveCiReEdlApi(
  projectId: string,
  edl: CiReEdl,
  versionLabel?: string
): Promise<{ project: CiReProject; edl: CiReEdl }> {
  return reqJson(`${BASE}/projects/${projectId}/edl`, {
    method: 'PATCH',
    body: JSON.stringify({ edl, versionLabel }),
  });
}

export async function restoreCiReTimelineVersionApi(
  projectId: string,
  versionId: string
): Promise<CiReProject> {
  const r = await reqJson<{ project: CiReProject }>(
    `${BASE}/projects/${projectId}/timeline/restore/${versionId}`,
    { method: 'POST' }
  );
  return r.project;
}

export async function askCiReAiOptimizeTimelineApi(
  projectId: string,
  instruction: string
): Promise<{
  advice: {
    summary: string;
    suggestions: Array<{
      type: string;
      segmentId?: string;
      message: string;
      suggestedStartSec?: number;
      suggestedEndSec?: number;
      suggestedTransition?: 'cut' | 'fade' | 'dissolve';
    }>;
  };
  providerUsed: string;
  modelUsed: string;
}> {
  return reqJson(`${BASE}/projects/${projectId}/timeline/ai-optimize`, {
    method: 'POST',
    body: JSON.stringify({ instruction }),
  });
}

export async function generateCiReNarrationScriptApi(projectId: string): Promise<CiReProject> {
  const r = await reqJson<{ project: CiReProject }>(`${BASE}/projects/${projectId}/narration/script`, {
    method: 'POST',
  });
  return r.project;
}

export async function updateCiReNarrationSegmentsApi(
  projectId: string,
  narrationSegments: CiReNarrationSegment[]
): Promise<CiReProject> {
  const r = await reqJson<{ project: CiReProject }>(`${BASE}/projects/${projectId}/narration`, {
    method: 'PATCH',
    body: JSON.stringify({ narrationSegments }),
  });
  return r.project;
}

export async function synthesizeCiReTtsApi(projectId: string): Promise<CiReProject> {
  const r = await reqJson<{ project: CiReProject }>(`${BASE}/projects/${projectId}/narration/tts`, {
    method: 'POST',
  });
  return r.project;
}

export async function generateCiReSubtitlesApi(
  projectId: string,
  sourceType: 'narration' | 'transcript' | 'manual',
  translateTo?: string
): Promise<CiReProject> {
  const r = await reqJson<{ project: CiReProject }>(`${BASE}/projects/${projectId}/subtitles/generate`, {
    method: 'POST',
    body: JSON.stringify({ sourceType, translateTo }),
  });
  return r.project;
}

export async function updateCiReSubtitlesApi(
  projectId: string,
  payload: { subtitleCues?: CiReSubtitleCue[]; subtitleStyle?: Partial<CiReSubtitleStyle> }
): Promise<CiReProject> {
  const r = await reqJson<{ project: CiReProject }>(`${BASE}/projects/${projectId}/subtitles`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
  return r.project;
}

export async function startCiReRenderApi(projectId: string): Promise<CiReRenderJob> {
  const r = await reqJson<{ job: CiReRenderJob }>(`${BASE}/projects/${projectId}/render`, {
    method: 'POST',
  });
  return r.job;
}

export async function listCiReRenderJobsApi(projectId: string): Promise<CiReRenderJob[]> {
  const r = await reqJson<{ jobs: CiReRenderJob[] }>(`${BASE}/projects/${projectId}/render-jobs`);
  return r.jobs;
}

export async function cancelCiReRenderJobApi(jobId: string): Promise<CiReRenderJob> {
  const r = await reqJson<{ job: CiReRenderJob }>(`${BASE}/render-jobs/${jobId}/cancel`, {
    method: 'POST',
  });
  return r.job;
}

export async function runCiReQcApi(
  projectId: string,
  fileName?: string
): Promise<{ report: CiReQcReport; project: CiReProject }> {
  return reqJson(`${BASE}/projects/${projectId}/qc`, {
    method: 'POST',
    body: JSON.stringify({ fileName }),
  });
}

export interface CiReSavedOutputItem {
  projectId: string;
  projectName: string;
  fileName: string;
  resolution: string;
  durationSec: number;
  sizeBytes: number;
  createdAt: string;
  streamUrl: string;
  downloadUrl: string;
  isActiveOutput: boolean;
}

export async function listCiReOutputsApi(): Promise<CiReSavedOutputItem[]> {
  const r = await reqJson<{ outputs: CiReSavedOutputItem[] }>(`${BASE}/outputs`);
  return r.outputs || [];
}

export async function deleteCiReOutputApi(
  projectId: string,
  fileName: string
): Promise<{ ok: boolean; project: CiReProject | null }> {
  return reqJson(`${BASE}/projects/${encodeURIComponent(projectId)}/output/${encodeURIComponent(fileName)}`, {
    method: 'DELETE',
  });
}

export async function fetchCiReLogsApi(projectId: string, limit = 100): Promise<CiReProjectLog[]> {
  const r = await reqJson<{ logs: CiReProjectLog[] }>(`${BASE}/projects/${projectId}/logs?limit=${limit}`);
  return r.logs;
}
