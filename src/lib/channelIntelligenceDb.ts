import {
  collection,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import {
  auth,
  db,
  handleFirestoreError,
  OperationType,
} from './firebaseFirestore';
import type {
  CiAiTask,
  CiApiResponse,
  CiAuditLog,
  CiAspectRatio,
  CiChannelComparisonResult,
  CiChannelPerformanceDetailResponse,
  CiChannelStrategy,
  CiContentItem,
  CiContentPipelineStats,
  CiContentSourceModule,
  CiContentWorkflowStatus,
  CiDashboardOverview,
  CiLivePerformanceSyncResult,
  CiMarketPlatformId,
  CiMarketReport,
  CiMemoryRecord,
  CiMetricRecordScope,
  CiOAuthProviderReadiness,
  CiPerformanceInsightReport,
  CiPerformanceOverviewResponse,
  CiPerformanceSnapshot,
  CiPlatformId,
  CiProject,
  CiProjectTask,
  CiPublishJob,
  CiPublishScheduleMode,
  CiPublishingStats,
  CiPublishVisibility,
  CiRecommendation,
  CiReferenceChannel,
  CiReferenceVideo,
  CiSignalVideo,
  CiSocialAccount,
  CiSystemSettings,
  CiTopicOpportunity,
  CiTopicStatus,
  CiVideoFolder,
} from '../types/channelIntelligence';

const API_BASE = '/api/v1/channel-intelligence';

export function getActiveCiOwnerId(): string {
  const uid = auth.currentUser?.uid;
  if (uid && /^[a-zA-Z0-9_\-]{1,128}$/.test(uid)) {
    return uid;
  }
  return 'local_owner';
}

export async function ciApiFetch<T>(
  path: string,
  options?: RequestInit
): Promise<CiApiResponse<T>> {
  const ownerId = getActiveCiOwnerId();
  const res = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      'X-CI-Owner-Id': ownerId,
      ...(options?.headers || {}),
    },
  });
  const parsed = (await res.json().catch(() => ({}))) as CiApiResponse<T>;
  if (!res.ok || !parsed?.ok) {
    throw new Error(parsed?.error?.message || `Lỗi máy chủ (HTTP ${res.status})`);
  }
  return parsed;
}

// ---- Firestore Cloud Persistence Helpers (Enforcing Eight Pillars & Blueprint Schema) ----

async function ensureUserMasterGateDoc(): Promise<string | null> {
  const user = auth.currentUser;
  if (!user || !user.emailVerified || !user.email) return null;
  const userPath = `users/${user.uid}`;
  try {
    const ref = doc(db, 'users', user.uid);
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        uid: user.uid,
        email: user.email,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
    return user.uid;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, userPath);
  }
}

export async function syncCiProjectToFirestore(project: CiProject): Promise<void> {
  const uid = await ensureUserMasterGateDoc();
  if (!uid || project.ownerId !== uid) return;

  const docPath = `users/${uid}/ciProjects/${project.id}`;
  try {
    const ref = doc(db, 'users', uid, 'ciProjects', project.id);
    const existing = await getDoc(ref);
    const payloadBase = {
      name: project.name.slice(0, 160),
      description: project.description.slice(0, 2000),
      niche: project.niche.slice(0, 200),
      status: project.status,
      targetMarket: (project.targetMarket || 'Việt Nam').slice(0, 100),
      primaryLanguage: (project.primaryLanguage || 'Tiếng Việt').slice(0, 40),
      platforms: project.platforms.slice(0, 5),
      monthlyBudgetUsd: Math.max(0, Number(project.monthlyBudgetUsd) || 0),
      goals: project.goals.slice(0, 1500),
      updatedAt: serverTimestamp(),
    };

    if (!existing.exists()) {
      await setDoc(ref, {
        id: project.id,
        ownerId: uid,
        ...payloadBase,
        createdAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, payloadBase);
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, docPath);
  }
}

export async function syncCiMemoryToFirestore(memory: CiMemoryRecord): Promise<void> {
  const uid = await ensureUserMasterGateDoc();
  if (!uid || memory.ownerId !== uid) return;

  const docPath = `users/${uid}/ciProjects/${memory.projectId}/memory/${memory.id}`;
  try {
    const ref = doc(db, 'users', uid, 'ciProjects', memory.projectId, 'memory', memory.id);
    const existing = await getDoc(ref);
    if (!existing.exists()) {
      await setDoc(ref, {
        id: memory.id,
        projectId: memory.projectId,
        ownerId: uid,
        memoryType: memory.memoryType,
        title: memory.title.slice(0, 200),
        summary: memory.summary.slice(0, 3000),
        source: memory.source.slice(0, 200),
        dataSourceType: memory.dataSourceType,
        confidence: Math.max(0, Math.min(100, Math.round(memory.confidence))),
        version: Math.max(1, Math.round(memory.version)),
        verifiedStatus: memory.verifiedStatus,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        verifiedStatus: memory.verifiedStatus,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, docPath);
  }
}

export async function syncCiStrategyToFirestore(strategy: CiChannelStrategy): Promise<void> {
  const uid = await ensureUserMasterGateDoc();
  if (!uid || strategy.ownerId !== uid) return;

  const docPath = `users/${uid}/ciProjects/${strategy.projectId}/strategies/${strategy.id}`;
  try {
    const ref = doc(db, 'users', uid, 'ciProjects', strategy.projectId, 'strategies', strategy.id);
    const existing = await getDoc(ref);
    if (!existing.exists()) {
      await setDoc(ref, {
        id: strategy.id,
        projectId: strategy.projectId,
        ownerId: uid,
        version: strategy.version,
        title: strategy.title.slice(0, 200),
        positioning: strategy.positioning.slice(0, 2000),
        brandDirection: strategy.brandDirection.slice(0, 1500),
        contentPillars: strategy.contentPillars.slice(0, 12),
        postingSchedule: strategy.postingSchedule.slice(0, 800),
        roadmap30d: strategy.roadmap30d.slice(0, 1500),
        roadmap60d: strategy.roadmap60d.slice(0, 1500),
        roadmap90d: strategy.roadmap90d.slice(0, 1500),
        kpiTargets: strategy.kpiTargets.slice(0, 12),
        experimentPlan: strategy.experimentPlan.slice(0, 1500),
        approvalStatus: strategy.approvalStatus,
        approvedAt: strategy.approvedAt || '',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else if (existing.data()?.approvalStatus !== 'approved') {
      await updateDoc(ref, {
        approvalStatus: strategy.approvalStatus,
        approvedAt: strategy.approvedAt || '',
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, docPath);
  }
}

export async function syncCiSettingsToFirestore(settings: CiSystemSettings): Promise<void> {
  const uid = await ensureUserMasterGateDoc();
  if (!uid || settings.ownerId !== uid) return;

  const docPath = `users/${uid}/ciSettings/default`;
  try {
    const ref = doc(db, 'users', uid, 'ciSettings', 'default');
    const existing = await getDoc(ref);
    const fields = {
      dailyAiTaskLimit: settings.dailyAiTaskLimit,
      monthlyBudgetCapUsd: settings.monthlyBudgetCapUsd,
      requireApprovalForPublishing: settings.requireApprovalForPublishing,
      requireApprovalForStrategy: settings.requireApprovalForStrategy,
      chairmanModel: settings.modelRouting.chairmanModel.slice(0, 80),
      strategyReasoningModel: settings.modelRouting.strategyReasoningModel.slice(0, 80),
      channelAnalysisModel: settings.modelRouting.channelAnalysisModel.slice(0, 80),
      classificationModel: settings.modelRouting.classificationModel.slice(0, 80),
      updatedAt: serverTimestamp(),
    };
    if (!existing.exists()) {
      await setDoc(ref, {
        ownerId: uid,
        ...fields,
        createdAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, fields);
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, docPath);
  }
}

export async function hydrateCiProjectsFromFirestore(): Promise<number> {
  const uid = await ensureUserMasterGateDoc();
  if (!uid) return 0;

  const colPath = `users/${uid}/ciProjects`;
  try {
    const q = query(
      collection(db, 'users', uid, 'ciProjects'),
      where('ownerId', '==', uid),
      limit(50)
    );
    const snap = await getDocs(q);
    if (snap.empty) return 0;

    const projects: CiProject[] = snap.docs.map((d) => {
      const data = d.data();
      const createdIso = data.createdAt?.toDate ? data.createdAt.toDate().toISOString() : new Date().toISOString();
      const updatedIso = data.updatedAt?.toDate ? data.updatedAt.toDate().toISOString() : createdIso;
      return {
        id: String(data.id || d.id),
        ownerId: uid,
        name: String(data.name || ''),
        description: String(data.description || ''),
        niche: String(data.niche || ''),
        status: data.status || 'planning',
        targetMarket: String(data.targetMarket || 'Việt Nam'),
        primaryLanguage: String(data.primaryLanguage || 'Tiếng Việt'),
        platforms: Array.isArray(data.platforms) ? data.platforms : ['youtube'],
        monthlyBudgetUsd: Number(data.monthlyBudgetUsd) || 0,
        goals: String(data.goals || ''),
        createdAt: createdIso,
        updatedAt: updatedIso,
        deletedAt: null,
      };
    });

    const syncRes = await ciApiFetch<{ merged: number }>('/projects/sync-cloud', {
      method: 'POST',
      body: JSON.stringify({ projects }),
    });
    return syncRes.data?.merged || 0;
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, colPath);
  }
}

// Re-export convenient typed API helpers for UI views
export async function fetchCiDashboard() {
  return (await ciApiFetch<CiDashboardOverview>('/dashboard')).data!;
}

export async function fetchCiProjects(params?: {
  status?: string;
  platform?: string;
  q?: string;
  page?: number;
  pageSize?: number;
}) {
  const qs = new URLSearchParams();
  if (params?.status) qs.set('status', params.status);
  if (params?.platform) qs.set('platform', params.platform);
  if (params?.q) qs.set('q', params.q);
  if (params?.page) qs.set('page', String(params.page));
  if (params?.pageSize) qs.set('pageSize', String(params.pageSize));
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return ciApiFetch<CiProject[]>(`/projects${suffix}`);
}

export async function fetchCiProjectDetail(projectId: string) {
  return (
    await ciApiFetch<{
      project: CiProject;
      memories: CiMemoryRecord[];
      strategies: CiChannelStrategy[];
      tasks: CiProjectTask[];
      aiTasks: CiAiTask[];
      recommendations: CiRecommendation[];
    }>(`/projects/${encodeURIComponent(projectId)}`)
  ).data!;
}

export async function fetchCiAiTasks(projectId?: string) {
  const qs = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
  return (await ciApiFetch<CiAiTask[]>(`/tasks${qs}`)).data || [];
}

export async function fetchCiRecommendations(projectId?: string) {
  const qs = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
  return (await ciApiFetch<CiRecommendation[]>(`/recommendations${qs}`)).data || [];
}

export async function fetchCiAuditLogs() {
  return (await ciApiFetch<CiAuditLog[]>('/audit-logs')).data || [];
}

// =========================================================================
// PHASE 2 CLIENT HELPERS & FIRESTORE SYNC (CI-02, CI-03, CI-04, CI-06)
// =========================================================================

export async function syncCiMarketReportToFirestore(report: CiMarketReport): Promise<void> {
  const uid = await ensureUserMasterGateDoc();
  if (!uid || report.ownerId !== uid) return;
  const docPath = `users/${uid}/ciMarketReports/${report.id}`;
  try {
    const ref = doc(db, 'users', uid, 'ciMarketReports', report.id);
    const existing = await getDoc(ref);
    if (!existing.exists()) {
      await setDoc(ref, {
        id: report.id,
        ownerId: uid,
        projectId: report.projectId || '',
        keyword: report.keyword.slice(0, 200),
        niche: report.niche.slice(0, 200),
        market: report.market.slice(0, 100),
        language: report.language.slice(0, 40),
        platforms: report.platforms.slice(0, 5),
        executiveSummary: report.executiveSummary.slice(0, 3000),
        revenueBaseUsd: Math.max(0, Number(report.revenueEstimate.revenueBaseUsd) || 0),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, docPath);
  }
}

export async function syncCiReferenceChannelToFirestore(channel: CiReferenceChannel): Promise<void> {
  const uid = await ensureUserMasterGateDoc();
  if (!uid || channel.ownerId !== uid) return;
  const docPath = `users/${uid}/ciReferenceChannels/${channel.id}`;
  try {
    const ref = doc(db, 'users', uid, 'ciReferenceChannels', channel.id);
    const existing = await getDoc(ref);
    const mutable = {
      projectId: channel.projectId || '',
      channelName: channel.channelName.slice(0, 200),
      overallScore: Math.max(0, Math.min(100, Number(channel.scoreBreakdown.overallScore) || 0)),
      savedToLibrary: Boolean(channel.savedToLibrary),
      tags: channel.tags.slice(0, 20),
      notes: channel.notes.slice(0, 2000),
      updatedAt: serverTimestamp(),
    };
    if (!existing.exists()) {
      await setDoc(ref, {
        id: channel.id,
        ownerId: uid,
        platform: channel.platform === 'douyin' ? 'tiktok' : channel.platform,
        channelUrl: channel.channelUrl.slice(0, 500),
        ...mutable,
        createdAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, mutable);
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, docPath);
  }
}

export async function syncCiTopicToFirestore(topic: CiTopicOpportunity): Promise<void> {
  const uid = await ensureUserMasterGateDoc();
  if (!uid || topic.ownerId !== uid) return;
  const docPath = `users/${uid}/ciTopics/${topic.id}`;
  try {
    const ref = doc(db, 'users', uid, 'ciTopics', topic.id);
    const existing = await getDoc(ref);
    if (!existing.exists()) {
      await setDoc(ref, {
        id: topic.id,
        ownerId: uid,
        title: topic.title.slice(0, 200),
        niche: topic.niche.slice(0, 200),
        market: topic.market.slice(0, 100),
        trendDurability: topic.trendDurability,
        opportunityScore: Math.max(0, Math.min(100, Number(topic.scoreBreakdown.opportunityScore) || 0)),
        competitionIntensity: Math.max(0, Math.min(100, Number(topic.scoreBreakdown.competitionIntensity) || 0)),
        status: topic.status,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        status: topic.status,
        opportunityScore: Math.max(0, Math.min(100, Number(topic.scoreBreakdown.opportunityScore) || 0)),
        competitionIntensity: Math.max(0, Math.min(100, Number(topic.scoreBreakdown.competitionIntensity) || 0)),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, docPath);
  }
}

export async function fetchCiMarketReports(projectId?: string) {
  const qs = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
  return (await ciApiFetch<CiMarketReport[]>(`/research/market${qs}`)).data || [];
}

export async function runCiMarketResearch(payload: {
  keyword: string;
  niche?: string;
  market: string;
  language: string;
  platforms: CiMarketPlatformId[];
  projectId?: string | null;
  monthlyTargetViews?: number;
  monthlyProductionBudgetUsd?: number;
}) {
  const res = await ciApiFetch<CiMarketReport>('/research/market', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  if (res.data) void syncCiMarketReportToFirestore(res.data).catch(() => {});
  return res.data!;
}

export async function fetchCiReferenceChannels(params?: {
  savedOnly?: boolean;
  platform?: string;
  projectId?: string;
  q?: string;
}) {
  const qs = new URLSearchParams();
  if (params?.savedOnly) qs.set('savedOnly', 'true');
  if (params?.platform && params.platform !== 'all') qs.set('platform', params.platform);
  if (params?.projectId) qs.set('projectId', params.projectId);
  if (params?.q) qs.set('q', params.q);
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return (await ciApiFetch<CiReferenceChannel[]>(`/channels${suffix}`)).data || [];
}

function getStoredBiliSessdata(): string {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage.getItem('bilibatch_sessdata') || '';
    }
  } catch {
    // ignore
  }
  return '';
}

export async function analyzeCiChannel(payload: {
  channelUrl: string;
  channelNameHint?: string;
  userContextNotes?: string;
  market?: string;
  projectId?: string | null;
  saveToLibrary?: boolean;
  maxVideos?: number;
  sessdata?: string;
}) {
  const sessdata = payload.sessdata ?? getStoredBiliSessdata();
  const res = await ciApiFetch<CiReferenceChannel>('/channels/analyze', {
    method: 'POST',
    body: JSON.stringify({ ...payload, sessdata: sessdata || undefined }),
  });
  if (res.data) void syncCiReferenceChannelToFirestore(res.data).catch(() => {});
  return res.data!;
}

export async function fetchFullCiChannelVideosApi(
  channelId: string,
  maxVideos = 100,
  sessdata?: string
): Promise<CiReferenceChannel> {
  const resolvedSessdata = sessdata ?? getStoredBiliSessdata();
  const res = await ciApiFetch<CiReferenceChannel>(
    `/channels/${encodeURIComponent(channelId)}/fetch-videos`,
    {
      method: 'POST',
      body: JSON.stringify({ maxVideos, sessdata: resolvedSessdata || undefined }),
    }
  );
  if (res.data) void syncCiReferenceChannelToFirestore(res.data).catch(() => {});
  return res.data!;
}

export async function compareCiChannels(channelIds: string[]) {
  return (
    await ciApiFetch<CiChannelComparisonResult>('/channels/compare', {
      method: 'POST',
      body: JSON.stringify({ channelIds }),
    })
  ).data!;
}

export async function fetchCiTopics(params?: {
  status?: string;
  platform?: string;
  q?: string;
}) {
  const qs = new URLSearchParams();
  if (params?.status && params.status !== 'all') qs.set('status', params.status);
  if (params?.platform && params.platform !== 'all') qs.set('platform', params.platform);
  if (params?.q) qs.set('q', params.q);
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return (await ciApiFetch<CiTopicOpportunity[]>(`/topics${suffix}`)).data || [];
}

export async function discoverCiTopics(payload: {
  seedNiche: string;
  market: string;
  language: string;
  platforms: CiPlatformId[];
  count?: number;
}) {
  const res = await ciApiFetch<CiTopicOpportunity[]>('/topics/discover', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  for (const t of res.data || []) {
    void syncCiTopicToFirestore(t).catch(() => {});
  }
  return res.data || [];
}

export async function updateCiTopicStatusApi(topicId: string, status: CiTopicStatus) {
  const res = await ciApiFetch<CiTopicOpportunity>(`/topics/${encodeURIComponent(topicId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ status }),
  });
  if (res.data) void syncCiTopicToFirestore(res.data).catch(() => {});
  return res.data!;
}

export async function convertCiTopicToProject(topicId: string) {
  return (
    await ciApiFetch<{ project: CiProject; topic: CiTopicOpportunity }>(
      `/topics/${encodeURIComponent(topicId)}/convert-project`,
      { method: 'POST' }
    )
  ).data!;
}

export async function fetchCiReferenceVideos(params?: {
  platform?: string;
  projectId?: string;
  q?: string;
}) {
  const qs = new URLSearchParams();
  if (params?.platform && params.platform !== 'all') qs.set('platform', params.platform);
  if (params?.projectId) qs.set('projectId', params.projectId);
  if (params?.q) qs.set('q', params.q);
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return (await ciApiFetch<CiReferenceVideo[]>(`/references/videos${suffix}`)).data || [];
}

export async function addCiReferenceVideo(payload: {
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
}) {
  return (
    await ciApiFetch<CiReferenceVideo>('/references/videos', {
      method: 'POST',
      body: JSON.stringify(payload),
    })
  ).data!;
}

export async function analyzeCiVideoHook(videoId: string, userObservationNotes?: string) {
  return (
    await ciApiFetch<CiReferenceVideo>(
      `/references/videos/${encodeURIComponent(videoId)}/analyze-hook`,
      {
        method: 'POST',
        body: JSON.stringify({ userObservationNotes }),
      }
    )
  ).data!;
}

// =========================================================================
// PHASE 3: CI-07 Content Library Firestore Sync & API Helpers
// =========================================================================

export async function syncCiContentItemToFirestore(item: CiContentItem): Promise<void> {
  const uid = await ensureUserMasterGateDoc();
  if (!uid || item.ownerId !== uid) return;
  const docPath = `users/${uid}/ciContentItems/${item.id}`;
  try {
    const ref = doc(db, 'users', uid, 'ciContentItems', item.id);
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        id: item.id,
        ownerId: uid,
        projectId: item.projectId || '',
        sourceModule: item.sourceModule,
        title: item.title.slice(0, 300),
        aspectRatio: item.aspectRatio,
        workflowStatus: item.workflowStatus,
        approvalStatus: item.approvalStatus,
        mediaUrl: (item.mediaUrl || '').slice(0, 1000),
        localFileName: (item.localFileName || '').slice(0, 240),
        tags: (item.tags || []).slice(0, 20),
        notes: (item.notes || '').slice(0, 2000),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else if (snap.data()?.workflowStatus !== 'published') {
      await updateDoc(ref, {
        projectId: item.projectId || '',
        title: item.title.slice(0, 300),
        aspectRatio: item.aspectRatio,
        workflowStatus: item.workflowStatus,
        approvalStatus: item.approvalStatus,
        mediaUrl: (item.mediaUrl || '').slice(0, 1000),
        localFileName: (item.localFileName || '').slice(0, 240),
        tags: (item.tags || []).slice(0, 20),
        notes: (item.notes || '').slice(0, 2000),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, docPath);
  }
}

export async function fetchCiContentItems(params?: {
  projectId?: string;
  workflowStatus?: string;
  approvalStatus?: string;
  platform?: string;
  sourceModule?: string;
  q?: string;
}): Promise<{ items: CiContentItem[]; stats: CiContentPipelineStats }> {
  const qs = new URLSearchParams();
  if (params?.projectId && params.projectId !== 'all') qs.set('projectId', params.projectId);
  if (params?.workflowStatus && params.workflowStatus !== 'all') {
    qs.set('workflowStatus', params.workflowStatus);
  }
  if (params?.approvalStatus && params.approvalStatus !== 'all') {
    qs.set('approvalStatus', params.approvalStatus);
  }
  if (params?.platform && params.platform !== 'all') qs.set('platform', params.platform);
  if (params?.sourceModule && params.sourceModule !== 'all') {
    qs.set('sourceModule', params.sourceModule);
  }
  if (params?.q) qs.set('q', params.q);
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  const res = await ciApiFetch<{ items: CiContentItem[]; stats: CiContentPipelineStats }>(
    `/content${suffix}`
  );
  return (
    res.data || {
      items: [],
      stats: { total: 0, idea: 0, inProduction: 0, pendingApproval: 0, approved: 0, published: 0 },
    }
  );
}

export async function createCiContentItem(payload: {
  projectId?: string | null;
  sourceModule?: CiContentSourceModule;
  title: string;
  workingIdea?: string;
  contentPillar?: string;
  targetPlatforms?: CiPlatformId[];
  aspectRatio?: CiAspectRatio;
  durationSec?: number | null;
  language?: string;
  mediaUrl?: string;
  thumbnailUrl?: string;
  localFileName?: string;
  scriptHook?: string;
  scriptOutline?: string;
  ctaText?: string;
  workflowStatus?: CiContentWorkflowStatus;
  tags?: string[];
  notes?: string;
}): Promise<CiContentItem> {
  const res = await ciApiFetch<CiContentItem>('/content', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  if (res.data) void syncCiContentItemToFirestore(res.data).catch(() => {});
  return res.data!;
}

export async function updateCiContentItemApi(
  contentId: string,
  patch: Partial<CiContentItem>
): Promise<CiContentItem> {
  const res = await ciApiFetch<CiContentItem>(`/content/${encodeURIComponent(contentId)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
  if (res.data) void syncCiContentItemToFirestore(res.data).catch(() => {});
  return res.data!;
}

export async function deleteCiContentItemApi(contentId: string): Promise<void> {
  await ciApiFetch(`/content/${encodeURIComponent(contentId)}`, { method: 'DELETE' });
}

export async function generateCiContentPlanApi(payload: {
  projectId: string;
  count?: number;
  focusTopic?: string;
  aspectRatio?: CiAspectRatio;
  language?: string;
}): Promise<CiContentItem[]> {
  const res = await ciApiFetch<CiContentItem[]>('/content/generate-plan', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  for (const item of res.data || []) {
    void syncCiContentItemToFirestore(item).catch(() => {});
  }
  return res.data || [];
}

export async function packageCiContentMetadataApi(
  contentId: string,
  payload?: { targetLanguage?: string; platforms?: CiPlatformId[] }
): Promise<CiContentItem> {
  const res = await ciApiFetch<CiContentItem>(
    `/content/${encodeURIComponent(contentId)}/package-metadata`,
    {
      method: 'POST',
      body: JSON.stringify(payload || {}),
    }
  );
  if (res.data) void syncCiContentItemToFirestore(res.data).catch(() => {});
  return res.data!;
}

export async function reanalyzeCiContentVideoApi(
  contentId: string,
  payload?: { targetLanguage?: string; customDirection?: string }
): Promise<CiContentItem> {
  const res = await ciApiFetch<CiContentItem>(
    `/content/${encodeURIComponent(contentId)}/analyze-video`,
    {
      method: 'POST',
      body: JSON.stringify(payload || {}),
    }
  );
  if (res.data) void syncCiContentItemToFirestore(res.data).catch(() => {});
  return res.data!;
}

export async function runCiContentQaCheckApi(contentId: string): Promise<CiContentItem> {
  const res = await ciApiFetch<CiContentItem>(
    `/content/${encodeURIComponent(contentId)}/qa-check`,
    { method: 'POST', body: JSON.stringify({}) }
  );
  if (res.data) void syncCiContentItemToFirestore(res.data).catch(() => {});
  return res.data!;
}

export async function decideCiContentApprovalApi(
  contentId: string,
  action: 'submit_review' | 'approve' | 'reject' | 'reopen',
  reason?: string
): Promise<CiContentItem> {
  const res = await ciApiFetch<CiContentItem>(
    `/content/${encodeURIComponent(contentId)}/approval`,
    {
      method: 'POST',
      body: JSON.stringify({ action, reason }),
    }
  );
  if (res.data) void syncCiContentItemToFirestore(res.data).catch(() => {});
  return res.data!;
}

export async function syncStudioVideosToCiContent(projectId?: string | null): Promise<{
  importedCount: number;
  totalStudioFound: number;
  items: CiContentItem[];
}> {
  const res = await ciApiFetch<{
    importedCount: number;
    totalStudioFound: number;
    items: CiContentItem[];
  }>('/content/sync-studio', {
    method: 'POST',
    body: JSON.stringify({ projectId: projectId || null }),
  });
  for (const item of res.data?.items || []) {
    void syncCiContentItemToFirestore(item).catch(() => {});
  }
  return res.data || { importedCount: 0, totalStudioFound: 0, items: [] };
}

const CI_UPLOAD_CHUNK_SIZE = 4 * 1024 * 1024; // 4 MiB chunks (safely below Cloud Run's 32 MiB HTTP/1.1 limit)

async function postCiChunkWithRetry(
  url: string,
  slice: Blob,
  ownerId: string,
  maxRetries = 2
): Promise<Response> {
  let lastErr: any;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-CI-Owner-Id': ownerId,
        },
        body: slice,
      });
      if (res.status >= 500 && attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
        continue;
      }
      return res;
    } catch (err) {
      lastErr = err;
      if (attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
        continue;
      }
    }
  }
  throw lastErr || new Error('Mất kết nối mạng khi tải đoạn video lên máy chủ.');
}

export async function uploadLocalVideoForCiContent(
  file: File,
  onProgress?: (percent: number) => void
): Promise<{
  storedFileName: string;
  mediaUrl: string;
  localFileName: string;
  durationSec: number | null;
  aspectRatio: CiAspectRatio;
  fileSize: number;
}> {
  const ownerId = getActiveCiOwnerId();
  type UploadVideoResult = {
    storedFileName: string;
    mediaUrl: string;
    localFileName: string;
    durationSec: number | null;
    aspectRatio: CiAspectRatio;
    fileSize: number;
  };

  // Fast path for small files <= 4 MiB
  if (file.size <= CI_UPLOAD_CHUNK_SIZE) {
    const res = await fetch(`${API_BASE}/content/upload-local-video`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-File-Name': encodeURIComponent(file.name || 'video.mp4'),
        'X-CI-Owner-Id': ownerId,
      },
      body: file,
    });
    const parsed = (await res.json().catch(() => ({}))) as CiApiResponse<UploadVideoResult>;
    if (!res.ok || !parsed?.ok || !parsed.data) {
      throw new Error(parsed?.error?.message || `Lỗi tải lên tệp video (HTTP ${res.status})`);
    }
    onProgress?.(100);
    return parsed.data;
  }

  // Chunked upload for files > 4 MiB (prevents HTTP 413 Payload Too Large on Cloud Run)
  onProgress?.(0);
  const initRes = await fetch(`${API_BASE}/content/upload-local-video/init`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-CI-Owner-Id': ownerId,
    },
    body: JSON.stringify({ fileName: file.name || 'video.mp4', fileSize: file.size }),
  });
  const initParsed = (await initRes.json().catch(() => ({}))) as CiApiResponse<{
    uploadId: string;
    storedFileName: string;
    localFileName: string;
  }>;
  if (!initRes.ok || !initParsed?.ok || !initParsed.data?.uploadId) {
    throw new Error(
      initParsed?.error?.message || `Không thể khởi tạo tải lên (HTTP ${initRes.status})`
    );
  }

  const { uploadId } = initParsed.data;
  try {
    let offset = 0;
    let chunkIndex = 0;
    while (offset < file.size) {
      const end = Math.min(file.size, offset + CI_UPLOAD_CHUNK_SIZE);
      const slice = file.slice(offset, end);
      const chunkRes = await postCiChunkWithRetry(
        `${API_BASE}/content/upload-local-video/${encodeURIComponent(uploadId)}/chunk?index=${chunkIndex}`,
        slice,
        ownerId
      );
      const chunkParsed = (await chunkRes.json().catch(() => ({}))) as CiApiResponse<{
        receivedBytes: number;
      }>;
      if (!chunkRes.ok || !chunkParsed?.ok) {
        throw new Error(
          chunkParsed?.error?.message || `Lỗi tải đoạn #${chunkIndex + 1} (HTTP ${chunkRes.status})`
        );
      }
      offset = end;
      chunkIndex += 1;
      onProgress?.(Math.min(95, Math.round((offset / file.size) * 95)));
    }

    const completeRes = await fetch(
      `${API_BASE}/content/upload-local-video/${encodeURIComponent(uploadId)}/complete`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CI-Owner-Id': ownerId,
        },
        body: JSON.stringify({}),
      }
    );
    const completeParsed = (await completeRes.json().catch(() => ({}))) as CiApiResponse<UploadVideoResult>;
    if (!completeRes.ok || !completeParsed?.ok || !completeParsed.data) {
      throw new Error(
        completeParsed?.error?.message || `Không thể hoàn tất lưu video (HTTP ${completeRes.status})`
      );
    }
    onProgress?.(100);
    return completeParsed.data;
  } catch (err) {
    void fetch(`${API_BASE}/content/upload-local-video/${encodeURIComponent(uploadId)}`, {
      method: 'DELETE',
      headers: { 'X-CI-Owner-Id': ownerId },
    }).catch(() => {});
    throw err;
  }
}

export async function ingestDownloadJobToCiContent(payload: {
  jobId: string;
  fileName?: string;
  projectId?: string | null;
  sourceUrl?: string;
  rawTitle?: string;
  channelName?: string;
  targetLanguage?: string;
  targetPlatforms?: CiPlatformId[];
}): Promise<CiContentItem> {
  const res = await ciApiFetch<CiContentItem>('/content/ingest-download-job', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  if (res.data) void syncCiContentItemToFirestore(res.data).catch(() => {});
  return res.data!;
}

export interface CiLocalFsCapabilities {
  available: boolean;
  platform: string;
  defaultDir: string;
  quickDirs: Array<{ label: string; dir: string }>;
  drives: Array<{ label: string; dir: string }>;
}

export interface CiLocalBrowseResult {
  currentDir: string;
  parentDir: string | null;
  directories: Array<{ name: string; fullPath: string }>;
  files: Array<{
    name: string;
    fullPath: string;
    sizeBytes: number;
    modifiedAt: string;
    ext: string;
  }>;
}

export async function fetchCiLocalFsCapabilities(): Promise<CiLocalFsCapabilities> {
  const res = await ciApiFetch<CiLocalFsCapabilities>('/local-fs/capabilities');
  return (
    res.data || {
      available: false,
      platform: 'remote',
      defaultDir: '',
      quickDirs: [],
      drives: [],
    }
  );
}

export async function browseCiLocalDirectoryApi(dir?: string): Promise<CiLocalBrowseResult> {
  const qs = dir ? `?dir=${encodeURIComponent(dir)}` : '';
  return (await ciApiFetch<CiLocalBrowseResult>(`/local-fs/browse${qs}`)).data!;
}

export async function linkCiLocalDiskFilesApi(payload: {
  projectId?: string | null;
  filePaths: string[];
  sourceModule?: CiContentSourceModule;
  targetPlatforms?: CiPlatformId[];
}): Promise<{ items: CiContentItem[]; errors: string[] }> {
  const res = await ciApiFetch<{ items: CiContentItem[]; errors: string[] }>(
    '/local-fs/link-files',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    }
  );
  for (const item of res.data?.items || []) {
    void syncCiContentItemToFirestore(item).catch(() => {});
  }
  return res.data || { items: [], errors: [] };
}

export async function directPublishCiContentApi(
  contentId: string,
  payload: {
    socialAccountIds: string[];
    visibility?: CiPublishVisibility;
    publishTitle?: string;
    publishDescription?: string;
    publishHashtags?: string[];
    pinnedComment?: string;
    scheduledAt?: string | null;
    scheduleMode?: CiPublishScheduleMode;
    executeNow?: boolean;
  }
): Promise<{ content: CiContentItem; jobs: CiPublishJob[] }> {
  const res = await ciApiFetch<{ content: CiContentItem; jobs: CiPublishJob[] }>(
    `/content/${encodeURIComponent(contentId)}/direct-publish`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    }
  );
  if (res.data?.content) void syncCiContentItemToFirestore(res.data.content).catch(() => {});
  for (const job of res.data?.jobs || []) {
    void syncCiPublishJobToFirestore(job).catch(() => {});
  }
  return res.data!;
}

// =========================================================================
// PHASE 4: CI-08 Social Accounts & CI-09 Publishing Center Sync & API
// =========================================================================

export async function syncCiSocialAccountToFirestore(account: CiSocialAccount): Promise<void> {
  const uid = await ensureUserMasterGateDoc();
  if (!uid || account.ownerId !== uid) return;
  const docPath = `users/${uid}/ciSocialAccounts/${account.id}`;
  try {
    const ref = doc(db, 'users', uid, 'ciSocialAccounts', account.id);
    const snap = await getDoc(ref);
    const mutable = {
      projectId: account.projectId || '',
      displayName: account.displayName.slice(0, 200),
      handle: (account.handle || '').slice(0, 200),
      status: account.status,
      tokenExpiresAt: (account.tokenExpiresAt || '').slice(0, 64),
      scopes: (account.scopes || []).slice(0, 20),
      lastError: (account.lastError || '').slice(0, 500),
      updatedAt: serverTimestamp(),
    };
    if (!snap.exists()) {
      await setDoc(ref, {
        id: account.id,
        ownerId: uid,
        platform: account.platform,
        externalAccountId: account.externalAccountId.slice(0, 200),
        ...mutable,
        createdAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, mutable);
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, docPath);
  }
}

export async function syncCiPublishJobToFirestore(job: CiPublishJob): Promise<void> {
  const uid = await ensureUserMasterGateDoc();
  if (!uid || job.ownerId !== uid) return;
  const docPath = `users/${uid}/ciPublishJobs/${job.id}`;
  try {
    const ref = doc(db, 'users', uid, 'ciPublishJobs', job.id);
    const snap = await getDoc(ref);
    const mutable = {
      projectId: job.projectId || '',
      visibility: job.visibility,
      publishTitle: job.publishTitle.slice(0, 300),
      status: job.status,
      confirmedByUser: Boolean(job.confirmedByUser),
      scheduledAt: (job.scheduledAt || '').slice(0, 64),
      externalPostId: (job.externalPostId || '').slice(0, 200),
      externalPostUrl: (job.externalPostUrl || '').slice(0, 500),
      lastError: (job.lastError || '').slice(0, 1000),
      updatedAt: serverTimestamp(),
    };
    if (!snap.exists()) {
      await setDoc(ref, {
        id: job.id,
        ownerId: uid,
        contentItemId: job.contentItemId,
        socialAccountId: job.socialAccountId,
        platform: job.platform,
        ...mutable,
        createdAt: serverTimestamp(),
      });
    } else if (snap.data()?.status !== 'published') {
      await updateDoc(ref, mutable);
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, docPath);
  }
}

export async function fetchCiOAuthProviders(): Promise<CiOAuthProviderReadiness[]> {
  return (await ciApiFetch<CiOAuthProviderReadiness[]>('/social-accounts/providers')).data || [];
}

export async function fetchCiSocialAccounts(params?: {
  platform?: string;
  projectId?: string;
  status?: string;
}): Promise<CiSocialAccount[]> {
  const qs = new URLSearchParams();
  if (params?.platform && params.platform !== 'all') qs.set('platform', params.platform);
  if (params?.projectId && params.projectId !== 'all') qs.set('projectId', params.projectId);
  if (params?.status && params.status !== 'all') qs.set('status', params.status);
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return (await ciApiFetch<CiSocialAccount[]>(`/social-accounts${suffix}`)).data || [];
}

export async function requestCiSocialOAuthUrl(
  platform: CiPlatformId,
  projectId?: string | null
): Promise<{ url: string; callbackUrl: string }> {
  const qs = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
  return (
    await ciApiFetch<{ url: string; callbackUrl: string }>(
      `/social-accounts/oauth/${encodeURIComponent(platform)}/url${qs}`,
      { credentials: 'include' }
    )
  ).data!;
}

export async function assignCiSocialAccountProject(
  accountId: string,
  projectId: string | null
): Promise<CiSocialAccount> {
  const res = await ciApiFetch<CiSocialAccount>(
    `/social-accounts/${encodeURIComponent(accountId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify({ projectId }),
    }
  );
  if (res.data) void syncCiSocialAccountToFirestore(res.data).catch(() => {});
  return res.data!;
}

export async function refreshCiSocialAccountApi(accountId: string): Promise<CiSocialAccount> {
  const res = await ciApiFetch<CiSocialAccount>(
    `/social-accounts/${encodeURIComponent(accountId)}/refresh`,
    { method: 'POST', body: JSON.stringify({}) }
  );
  if (res.data) void syncCiSocialAccountToFirestore(res.data).catch(() => {});
  return res.data!;
}

export async function disconnectCiSocialAccountApi(accountId: string): Promise<void> {
  await ciApiFetch(`/social-accounts/${encodeURIComponent(accountId)}`, { method: 'DELETE' });
}

export async function fetchCiPublishJobs(params?: {
  projectId?: string;
  platform?: string;
  status?: string;
  socialAccountId?: string;
  contentItemId?: string;
}): Promise<{ items: CiPublishJob[]; stats: CiPublishingStats }> {
  const qs = new URLSearchParams();
  if (params?.projectId && params.projectId !== 'all') qs.set('projectId', params.projectId);
  if (params?.platform && params.platform !== 'all') qs.set('platform', params.platform);
  if (params?.status && params.status !== 'all') qs.set('status', params.status);
  if (params?.socialAccountId) qs.set('socialAccountId', params.socialAccountId);
  if (params?.contentItemId) qs.set('contentItemId', params.contentItemId);
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  const res = await ciApiFetch<{ items: CiPublishJob[]; stats: CiPublishingStats }>(
    `/publishing/jobs${suffix}`
  );
  return (
    res.data || {
      items: [],
      stats: { total: 0, awaitingConfirmation: 0, scheduled: 0, publishing: 0, published: 0, failed: 0 },
    }
  );
}

export async function createCiPublishJobApi(payload: {
  contentItemId: string;
  socialAccountId: string;
  visibility?: CiPublishVisibility;
  publishTitle?: string;
  publishDescription?: string;
  publishHashtags?: string[];
  pinnedComment?: string;
  scheduledAt?: string | null;
  scheduleMode?: CiPublishScheduleMode;
  confirmNow?: boolean;
  confirmationNote?: string;
}): Promise<CiPublishJob> {
  const res = await ciApiFetch<CiPublishJob>('/publishing/jobs', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  if (res.data) void syncCiPublishJobToFirestore(res.data).catch(() => {});
  return res.data!;
}

export async function updateCiPublishJobApi(
  jobId: string,
  patch: Partial<{
    visibility: CiPublishVisibility;
    publishTitle: string;
    publishDescription: string;
    publishHashtags: string[];
    pinnedComment: string;
    scheduledAt: string | null;
    scheduleMode: CiPublishScheduleMode;
  }>
): Promise<CiPublishJob> {
  const res = await ciApiFetch<CiPublishJob>(`/publishing/jobs/${encodeURIComponent(jobId)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
  if (res.data) void syncCiPublishJobToFirestore(res.data).catch(() => {});
  return res.data!;
}

export async function runCiPublishPreflightApi(jobId: string): Promise<CiPublishJob> {
  const res = await ciApiFetch<CiPublishJob>(
    `/publishing/jobs/${encodeURIComponent(jobId)}/preflight`,
    { method: 'POST', body: JSON.stringify({}) }
  );
  if (res.data) void syncCiPublishJobToFirestore(res.data).catch(() => {});
  return res.data!;
}

export async function getCiPublishAiAdviceApi(jobId: string): Promise<CiPublishJob> {
  const res = await ciApiFetch<CiPublishJob>(
    `/publishing/jobs/${encodeURIComponent(jobId)}/ai-schedule-advice`,
    { method: 'POST', body: JSON.stringify({}) }
  );
  if (res.data) void syncCiPublishJobToFirestore(res.data).catch(() => {});
  return res.data!;
}

export async function rewriteCiPublishJobMetadataApi(
  jobId: string,
  payload?: { targetLanguage?: string; customDirection?: string }
): Promise<CiPublishJob> {
  const res = await ciApiFetch<CiPublishJob>(
    `/publishing/jobs/${encodeURIComponent(jobId)}/ai-rewrite`,
    { method: 'POST', body: JSON.stringify(payload || {}) }
  );
  if (res.data) void syncCiPublishJobToFirestore(res.data).catch(() => {});
  return res.data!;
}

export async function confirmCiPublishJobApi(
  jobId: string,
  confirmationNote?: string
): Promise<CiPublishJob> {
  const res = await ciApiFetch<CiPublishJob>(
    `/publishing/jobs/${encodeURIComponent(jobId)}/confirm`,
    {
      method: 'POST',
      body: JSON.stringify({ confirmedByUser: true, confirmationNote }),
    }
  );
  if (res.data) void syncCiPublishJobToFirestore(res.data).catch(() => {});
  return res.data!;
}

export async function executeCiPublishJobApi(jobId: string): Promise<CiPublishJob> {
  const res = await ciApiFetch<CiPublishJob>(
    `/publishing/jobs/${encodeURIComponent(jobId)}/execute`,
    { method: 'POST', body: JSON.stringify({}) }
  );
  if (res.data) void syncCiPublishJobToFirestore(res.data).catch(() => {});
  return res.data!;
}

export async function cancelCiPublishJobApi(jobId: string): Promise<CiPublishJob> {
  const res = await ciApiFetch<CiPublishJob>(
    `/publishing/jobs/${encodeURIComponent(jobId)}/cancel`,
    { method: 'POST', body: JSON.stringify({}) }
  );
  if (res.data) void syncCiPublishJobToFirestore(res.data).catch(() => {});
  return res.data!;
}

export async function deleteCiPublishJobApi(jobId: string): Promise<void> {
  await ciApiFetch(`/publishing/jobs/${encodeURIComponent(jobId)}`, { method: 'DELETE' });
}

export async function bulkDeleteCiPublishJobsApi(payload: {
  ids?: string[];
  scope?: 'selected' | 'all' | 'finished';
}): Promise<{ deletedCount: number; deletedIds: string[]; skippedPublishingCount: number }> {
  const res = await ciApiFetch<{
    deletedCount: number;
    deletedIds: string[];
    skippedPublishingCount: number;
  }>('/publishing/jobs/bulk-delete', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  return res.data || { deletedCount: 0, deletedIds: [], skippedPublishingCount: 0 };
}

export async function runCiSchedulerTickApi(): Promise<{
  checkedCount: number;
  triggeredTasks: string[];
  checkedAt: string;
  publishTick?: {
    checkedAt: string;
    dueCount: number;
    executedCount: number;
    publishedCount: number;
    failedCount: number;
    recoveredCount: number;
    processedJobIds: string[];
  };
}> {
  return (
    await ciApiFetch<{
      checkedCount: number;
      triggeredTasks: string[];
      checkedAt: string;
      publishTick?: {
        checkedAt: string;
        dueCount: number;
        executedCount: number;
        publishedCount: number;
        failedCount: number;
        recoveredCount: number;
        processedJobIds: string[];
      };
    }>('/scheduler/tick', { method: 'POST', body: JSON.stringify({}) })
  ).data!;
}

// =========================================================================
// PHASE 5: CI-10 Performance Center Firestore Sync & API Helpers
// =========================================================================

export async function syncCiPerformanceSnapshotToFirestore(
  snapshot: CiPerformanceSnapshot
): Promise<void> {
  const uid = await ensureUserMasterGateDoc();
  if (!uid || snapshot.ownerId !== uid) return;
  const docPath = `users/${uid}/ciPerformanceSnapshots/${snapshot.id}`;
  try {
    const ref = doc(db, 'users', uid, 'ciPerformanceSnapshots', snapshot.id);
    const snap = await getDoc(ref);
    const mutable = {
      projectId: snapshot.projectId || '',
      title: snapshot.title.slice(0, 300),
      snapshotDate: snapshot.snapshotDate,
      views: Math.max(0, Math.round(Number(snapshot.views) || 0)),
      watchTimeHours: Math.max(0, Number(snapshot.watchTimeHours) || 0),
      likes: Math.max(0, Math.round(Number(snapshot.likes) || 0)),
      comments: Math.max(0, Math.round(Number(snapshot.comments) || 0)),
      shares: Math.max(0, Math.round(Number(snapshot.shares) || 0)),
      subscriberDelta: Math.round(Number(snapshot.subscriberDelta) || 0),
      actualRevenueUsd: Math.max(0, Number(snapshot.actualRevenueUsd) || 0),
      notes: (snapshot.notes || '').slice(0, 1000),
      updatedAt: serverTimestamp(),
    };
    if (!snap.exists()) {
      await setDoc(ref, {
        id: snapshot.id,
        ownerId: uid,
        socialAccountId: snapshot.socialAccountId || '',
        publishJobId: snapshot.publishJobId || '',
        platform: snapshot.platform,
        scope: snapshot.scope,
        dataSource: snapshot.dataSource,
        ...mutable,
        createdAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, mutable);
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, docPath);
  }
}

export async function syncCiPerformanceReportToFirestore(
  report: CiPerformanceInsightReport
): Promise<void> {
  const uid = await ensureUserMasterGateDoc();
  if (!uid || report.ownerId !== uid) return;
  const docPath = `users/${uid}/ciPerformanceReports/${report.id}`;
  try {
    const ref = doc(db, 'users', uid, 'ciPerformanceReports', report.id);
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        id: report.id,
        ownerId: uid,
        projectId: report.projectId || '',
        periodDays: Math.max(1, Math.min(365, Math.round(report.periodDays))),
        executiveSummary: report.executiveSummary.slice(0, 3000),
        confidenceScore: Math.max(0, Math.min(100, Math.round(report.trustMeta.confidenceScore))),
        sampleSize: Math.max(1, Math.round(report.trustMeta.sampleSize)),
        modelUsed: (report.modelUsed || '').slice(0, 80),
        createdAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, docPath);
  }
}

export async function fetchCiPerformanceOverview(params?: {
  projectId?: string;
  platform?: string;
  periodDays?: number;
}): Promise<CiPerformanceOverviewResponse> {
  const qs = new URLSearchParams();
  if (params?.projectId && params.projectId !== 'all') qs.set('projectId', params.projectId);
  if (params?.platform && params.platform !== 'all') qs.set('platform', params.platform);
  if (params?.periodDays) qs.set('periodDays', String(params.periodDays));
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return (await ciApiFetch<CiPerformanceOverviewResponse>(`/performance/overview${suffix}`)).data!;
}

export async function createCiPerformanceSnapshotApi(payload: {
  projectId?: string | null;
  socialAccountId?: string | null;
  publishJobId?: string | null;
  contentItemId?: string | null;
  platform: CiPlatformId;
  scope: CiMetricRecordScope;
  externalId?: string;
  title: string;
  snapshotDate?: string;
  views?: number;
  watchTimeHours?: number;
  avgRetentionPct?: number | null;
  ctrPct?: number | null;
  likes?: number;
  comments?: number;
  shares?: number;
  subscriberDelta?: number;
  actualRevenueUsd?: number;
  notes?: string;
}): Promise<CiPerformanceSnapshot> {
  const res = await ciApiFetch<CiPerformanceSnapshot>('/performance/snapshots', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  if (res.data) void syncCiPerformanceSnapshotToFirestore(res.data).catch(() => {});
  return res.data!;
}

export async function deleteCiPerformanceSnapshotApi(snapshotId: string): Promise<void> {
  await ciApiFetch(`/performance/snapshots/${encodeURIComponent(snapshotId)}`, {
    method: 'DELETE',
  });
}

export async function syncCiLivePerformanceApi(payload?: {
  projectId?: string | null;
  accountId?: string | null;
}): Promise<CiLivePerformanceSyncResult> {
  const res = await ciApiFetch<CiLivePerformanceSyncResult>('/performance/sync', {
    method: 'POST',
    body: JSON.stringify(payload || {}),
  });
  for (const snap of res.data?.syncedSnapshots || []) {
    void syncCiPerformanceSnapshotToFirestore(snap).catch(() => {});
  }
  return res.data!;
}

export async function runCiPerformanceAiAnalysisApi(payload?: {
  projectId?: string | null;
  platform?: string;
  periodDays?: number;
  focusQuestion?: string;
}): Promise<CiPerformanceInsightReport> {
  const res = await ciApiFetch<CiPerformanceInsightReport>('/performance/analyze', {
    method: 'POST',
    body: JSON.stringify(payload || {}),
  });
  if (res.data) void syncCiPerformanceReportToFirestore(res.data).catch(() => {});
  return res.data!;
}

export async function fetchCiChannelPerformanceDetail(params: {
  sourceType: 'social_account' | 'reference_channel';
  targetId: string;
  maxVideos?: number;
  refresh?: boolean;
}): Promise<CiChannelPerformanceDetailResponse> {
  const qs = new URLSearchParams();
  qs.set('sourceType', params.sourceType);
  qs.set('targetId', params.targetId);
  if (params.maxVideos) qs.set('maxVideos', String(params.maxVideos));
  if (params.refresh) qs.set('refresh', 'true');
  return (
    await ciApiFetch<CiChannelPerformanceDetailResponse>(
      `/performance/channel-detail?${qs.toString()}`
    )
  ).data!;
}

// =========================================================================
// SAVED VIDEO FOLDERS API HELPERS
// =========================================================================

export async function fetchCiVideoFolders(params?: {
  projectId?: string;
  q?: string;
}): Promise<CiVideoFolder[]> {
  const qs = new URLSearchParams();
  if (params?.projectId && params.projectId !== 'all') qs.set('projectId', params.projectId);
  if (params?.q) qs.set('q', params.q);
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return (await ciApiFetch<CiVideoFolder[]>(`/video-folders${suffix}`)).data || [];
}

export async function saveCiVideoFolderApi(payload: {
  folderId?: string | null;
  name?: string;
  description?: string;
  projectId?: string | null;
  sourceChannelId?: string | null;
  sourceChannelName?: string;
  sourceChannelUrl?: string;
  platform?: CiMarketPlatformId | 'mixed';
  videos: CiSignalVideo[];
}): Promise<CiVideoFolder> {
  const res = await ciApiFetch<CiVideoFolder>('/video-folders', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  return res.data!;
}

export async function updateCiVideoFolderApi(
  folderId: string,
  patch: {
    name?: string;
    description?: string;
    projectId?: string | null;
    removeVideoUrl?: string;
  }
): Promise<CiVideoFolder> {
  const res = await ciApiFetch<CiVideoFolder>(`/video-folders/${encodeURIComponent(folderId)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
  return res.data!;
}

export async function deleteCiVideoFolderApi(folderId: string): Promise<void> {
  await ciApiFetch(`/video-folders/${encodeURIComponent(folderId)}`, { method: 'DELETE' });
}



