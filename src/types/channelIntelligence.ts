export type CiScreenId =
  | 'CI-01'
  | 'CI-02'
  | 'CI-03'
  | 'CI-04'
  | 'CI-05'
  | 'CI-06'
  | 'CI-07'
  | 'CI-08'
  | 'CI-09'
  | 'CI-10'
  | 'CI-11'
  | 'CI-12';

export type CiPlatformId = 'youtube' | 'tiktok' | 'facebook';

export type CiMarketPlatformId = CiPlatformId | 'bilibili' | 'douyin';

export type CiProjectStatus = 'planning' | 'active' | 'paused' | 'archived';

export type CiProjectDetailTab =
  | 'overview'
  | 'strategy'
  | 'channels'
  | 'content_plan'
  | 'production'
  | 'publishing'
  | 'analytics';

export type CiAgentId =
  | 'GEMINI_CHAIRMAN'
  | 'MARKET_RESEARCH'
  | 'CHANNEL_ANALYST'
  | 'CONTENT_ANALYST'
  | 'STRATEGY_PLANNER'
  | 'TREND_RESEARCH'
  | 'PERFORMANCE_ANALYST'
  | 'CHANNEL_MANAGER'
  | 'PUBLISHING_MANAGER';

export type CiTaskStatus = 'PENDING' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';

export type CiOperationMode = 'on_demand' | 'scheduled' | 'event' | 'approval' | 'emergency';

export type CiMemoryType =
  | 'project_memory'
  | 'decision_memory'
  | 'performance_memory'
  | 'reference_memory';

export type CiDataSourceType =
  | 'official_api'
  | 'public_metadata'
  | 'user_input'
  | 'estimated'
  | 'hypothesis';

export type CiVerificationStatus = 'unverified' | 'verified' | 'superseded';

export type CiApprovalStatus = 'draft' | 'pending_approval' | 'approved' | 'rejected';

export interface CiDataTrustMeta {
  confidenceScore: number; // 0-100
  dataCompleteness: number; // 0-100
  sampleSize: number;
  dataSource: CiDataSourceType;
  analysisPeriod: string;
  limitations: string[];
}

export interface CiChannelScoreBreakdown {
  contentAppeal: number; // 20%
  videoPerformance: number; // 20%
  consistency: number; // 15%
  growthPotential: number; // 15%
  audienceRetention: number; // 15%
  monetizationPotential: number; // 15%
  overallScore: number;
}

export interface CiTopicScoreBreakdown {
  marketDemand: number; // 20%
  viewPotential: number; // 15%
  monetization: number; // 20%
  productionFeasibility: number; // 20%
  scalability: number; // 15%
  competitionFavorability: number; // 10% (higher = easier entry)
  opportunityScore: number;
  competitionIntensity: number; // 0-100 (higher = fiercer competition)
}

export interface CiRevenueEstimate {
  market: string;
  platform: CiMarketPlatformId;
  videoFormat: string;
  monetizationProgram: string;
  isActualOwnerData: boolean;
  eligibleMonetizedViews: number;
  rpmLowUsd: number;
  rpmBaseUsd: number;
  rpmHighUsd: number;
  revenueLowUsd: number;
  revenueBaseUsd: number;
  revenueHighUsd: number;
  productionCostUsd: number;
  toolCostUsd: number;
  operationCostUsd: number;
  netProfitBaseUsd: number;
}

export interface CiProjectPlatformConfig {
  platform: CiPlatformId;
  targetMarket: string;
  language: string;
  channelHandle?: string;
}

export interface CiProject {
  id: string;
  ownerId: string;
  name: string;
  description: string;
  niche: string;
  status: CiProjectStatus;
  targetMarket: string;
  primaryLanguage: string;
  platforms: CiPlatformId[];
  platformConfigs?: CiProjectPlatformConfig[];
  monthlyBudgetUsd: number;
  goals: string;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string | null;
}

export interface CiProjectTask {
  id: string;
  projectId: string;
  ownerId: string;
  title: string;
  description: string;
  status: 'todo' | 'in_progress' | 'blocked' | 'done';
  priority: 'low' | 'medium' | 'high';
  dueDate?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CiChannelStrategy {
  id: string;
  projectId: string;
  ownerId: string;
  version: number;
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
  approvalStatus: CiApprovalStatus;
  approvedAt?: string | null;
  approvedBy?: string | null;
  trustMeta: CiDataTrustMeta;
  createdAt: string;
  updatedAt: string;
}

export interface CiMemoryRecord {
  id: string;
  projectId: string;
  ownerId: string;
  memoryType: CiMemoryType;
  title: string;
  summary: string;
  source: string;
  dataSourceType: CiDataSourceType;
  confidence: number; // 0-100
  version: number;
  verifiedStatus: CiVerificationStatus;
  createdAt: string;
  updatedAt: string;
}

export interface CiAiTask {
  id: string;
  projectId?: string | null;
  ownerId: string;
  agent: CiAgentId;
  delegatedAgents: CiAgentId[];
  taskType: string;
  mode: CiOperationMode;
  status: CiTaskStatus;
  promptSummary: string;
  modelUsed?: string;
  keyLabel?: string;
  summary?: string;
  findings?: string[];
  recommendations?: string[];
  requiredApprovals?: string[];
  nextActions?: string[];
  trustMeta?: CiDataTrustMeta;
  rawResult?: Record<string, unknown>;
  errorMessage?: string;
  retryCount: number;
  createdAt: string;
  updatedAt: string;
  completedAt?: string | null;
}

export interface CiRecommendation {
  id: string;
  projectId?: string | null;
  ownerId: string;
  sourceTaskId?: string | null;
  agent: CiAgentId;
  title: string;
  reason: string;
  evidence: string;
  expectedImpact: string;
  risk: string;
  experimentMethod: string;
  measurementMetric: string;
  approvalStatus: CiApprovalStatus;
  approvedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CiScheduledTaskConfig {
  id: string;
  taskType:
    | 'check_connection_errors'
    | 'check_processing_posts'
    | 'sync_own_channel_metrics'
    | 'track_competitor_videos'
    | 'analyze_trends'
    | 'weekly_performance_report'
    | 'monthly_strategy_review'
    | 'check_token_expiry';
  label: string;
  intervalMinutes: number;
  intervalLabel: string;
  enabled: boolean;
  lastRunAt?: string | null;
  lastStatus?: 'idle' | 'ok' | 'error';
  lastMessage?: string;
}

export interface CiModelRoutingConfig {
  classificationModel: string;
  metadataSummaryModel: string;
  channelAnalysisModel: string;
  strategyReasoningModel: string;
  reportSynthesisModel: string;
  chairmanModel: string;
}

export interface CiSystemSettings {
  ownerId: string;
  modelRouting: CiModelRoutingConfig;
  scheduledTasks: CiScheduledTaskConfig[];
  dailyAiTaskLimit: number;
  monthlyBudgetCapUsd: number;
  requireApprovalForPublishing: boolean;
  requireApprovalForStrategy: boolean;
  updatedAt: string;
}

export interface CiAuditLog {
  id: string;
  ownerId: string;
  action: string;
  targetType: string;
  targetId: string;
  summary: string;
  createdAt: string;
}

export interface CiDashboardOverview {
  systemStatus: 'online' | 'degraded';
  counts: {
    projects: number;
    connectedChannels: number;
    libraryVideos: number;
    publishedVideos: number;
    pendingApprovalVideos: number;
    pendingStrategyRecommendations: number;
    connectionAlerts: number;
    activeAiTasks: number;
  };
  recentActivities: {
    id: string;
    message: string;
    status: CiTaskStatus | 'info';
    timestamp: string;
    agent?: CiAgentId;
  }[];
  recentProjects: CiProject[];
}

export interface CiAgentDefinition {
  id: CiAgentId;
  code: string;
  name: string;
  roleTitle: string;
  tier: 'chairman' | 'specialist';
  description: string;
  capabilities: string[];
  recommendedModelKey: keyof CiModelRoutingConfig;
}

// ---- Phase 2: Market Research (CI-02), Channel Analyzer (CI-03), Topic Discovery (CI-04), Reference Library (CI-06) ----

export interface CiSignalVideo {
  id: string;
  platform: CiMarketPlatformId;
  title: string;
  author: string;
  url: string;
  thumbnailUrl?: string;
  views?: number;
  likes?: number;
  comments?: number;
  durationSec?: number;
  publishedAt?: string;
  description?: string;
}

export interface CiVideoFolderItem {
  id: string;
  url: string;
  title: string;
  platform: CiMarketPlatformId;
  author?: string;
  thumbnailUrl?: string;
  views?: number;
  likes?: number;
  comments?: number;
  durationSec?: number;
  publishedAt?: string;
  addedAt: string;
}

export interface CiVideoFolder {
  id: string;
  ownerId: string;
  name: string;
  description: string;
  projectId: string | null;
  sourceChannelId: string | null;
  sourceChannelName: string;
  sourceChannelUrl: string;
  platform: CiMarketPlatformId | 'mixed';
  videos: CiVideoFolderItem[];
  createdAt: string;
  updatedAt: string;
}

export interface CiMarketReport {
  id: string;
  ownerId: string;
  projectId?: string | null;
  keyword: string;
  niche: string;
  market: string;
  language: string;
  platforms: CiMarketPlatformId[];
  executiveSummary: string;
  demandAnalysis: string;
  audienceProfile: string;
  monetizationModels: string[];
  contentGaps: string[];
  entryBarriers: string[];
  policyRisks: string[];
  recommendedFormats: string[];
  signalVideos: CiSignalVideo[];
  revenueEstimate: CiRevenueEstimate;
  trustMeta: CiDataTrustMeta;
  modelUsed?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CiChannelObservedMetrics {
  sampledVideoCount: number;
  avgViews: number;
  medianViews: number;
  maxViews: number;
  minViews: number;
  avgDurationSec: number;
  shortRatioPct: number;
  estimatedUploadsPerWeek: number;
  viewsToSubRatioPct?: number;
  topKeywords: string[];
  dataCollectionMode: 'yt_dlp_public' | 'oembed_partial' | 'manual_context';
}

export interface CiChannelDeepAnalysis {
  overviewSummary: string;
  positioning: string;
  coreTopics: string[];
  targetAudience: string;
  cadenceAssessment: string;
  formatStrategy: string;
  hookPatterns: string[];
  titleFormulas: string[];
  storytellingStructure: string;
  strengths: string[];
  weaknesses: string[];
  opportunitiesToOutperform: string[];
  adaptationIdeas: string[];
}

export interface CiReferenceChannel {
  id: string;
  ownerId: string;
  projectId?: string | null;
  platform: CiMarketPlatformId;
  channelUrl: string;
  channelName: string;
  handle: string;
  avatarUrl?: string;
  subscriberCount?: number | null;
  totalVideoCount?: number | null;
  sampledVideos: CiSignalVideo[];
  observedMetrics: CiChannelObservedMetrics;
  scoreBreakdown: CiChannelScoreBreakdown;
  analysis: CiChannelDeepAnalysis;
  revenueEstimate: CiRevenueEstimate;
  tags: string[];
  notes: string;
  savedToLibrary: boolean;
  trustMeta: CiDataTrustMeta;
  modelUsed?: string;
  analyzedAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface CiChannelComparisonResult {
  channelIds: string[];
  comparedAt: string;
  executiveVerdict: string;
  bestOverallChannelName: string;
  bestGrowthChannelName: string;
  bestMonetizationChannelName: string;
  keyDifferentiators: string[];
  winningPlaybook: string[];
  trustMeta: CiDataTrustMeta;
  modelUsed?: string;
}

export type CiTrendDurability = 'evergreen' | 'rising_trend' | 'short_viral' | 'saturated';

export type CiTopicStatus = 'new' | 'shortlisted' | 'converted_to_project' | 'rejected';

export interface CiTopicOpportunity {
  id: string;
  ownerId: string;
  projectId?: string | null;
  title: string;
  niche: string;
  market: string;
  language: string;
  platforms: CiPlatformId[];
  formatRecommendation: string;
  trendDurability: CiTrendDurability;
  targetAudience: string;
  monetizationAngle: string;
  whyNow: string;
  sampleVideoIdeas: string[];
  risks: string[];
  scoreBreakdown: CiTopicScoreBreakdown;
  revenueEstimate: CiRevenueEstimate;
  status: CiTopicStatus;
  convertedProjectId?: string | null;
  trustMeta: CiDataTrustMeta;
  modelUsed?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CiVideoHookAnalysis {
  hookType: string;
  opening3SecMechanic: string;
  storytellingArc: string;
  pacingAndVisualNotes: string;
  titlePattern: string;
  emotionalTriggers: string[];
  reusableAdaptationAngles: string[];
  complianceNotes: string;
  analyzedAt: string;
  modelUsed?: string;
}

export interface CiReferenceVideo {
  id: string;
  ownerId: string;
  projectId?: string | null;
  channelId?: string | null;
  channelName: string;
  platform: CiMarketPlatformId;
  videoUrl: string;
  title: string;
  thumbnailUrl?: string;
  views?: number;
  durationSec?: number;
  publishedAt?: string;
  tags: string[];
  notes: string;
  hookAnalysis?: CiVideoHookAnalysis | null;
  trustMeta: CiDataTrustMeta;
  createdAt: string;
  updatedAt: string;
}

// =========================================================================
// PHASE 3 TYPES: CI-07 Content Library & Production Pipeline
// =========================================================================

export type CiContentSourceModule =
  | 'ai_plan'
  | 'studio'
  | 'derivative'
  | 'video_to_video'
  | 'batch_download'
  | 'manual';

export type CiContentWorkflowStatus =
  | 'idea'
  | 'scripting'
  | 'in_production'
  | 'ready_for_review'
  | 'approved'
  | 'scheduled'
  | 'published'
  | 'archived';

export type CiAspectRatio = '9:16' | '16:9' | '1:1' | '4:5';

export interface CiPlatformCopyVariant {
  title: string;
  description: string;
  hashtags: string[];
  pinnedComment: string;
  thumbnailConcept: string;
}

export interface CiContentQaCheckItem {
  criterion: string;
  category: 'technical' | 'metadata' | 'policy' | 'retention';
  status: 'pass' | 'warn' | 'fail';
  note: string;
}

export interface CiContentQaReport {
  overallReady: boolean;
  readinessScore: number;
  checks: CiContentQaCheckItem[];
  policyWarnings: string[];
  improvementTips: string[];
  checkedAt: string;
  modelUsed?: string;
}

export interface CiContentItem {
  id: string;
  ownerId: string;
  projectId: string | null;
  sourceModule: CiContentSourceModule;
  title: string;
  workingIdea: string;
  contentPillar: string;
  targetPlatforms: CiPlatformId[];
  aspectRatio: CiAspectRatio;
  durationSec: number | null;
  language: string;
  mediaUrl: string;
  thumbnailUrl: string;
  localFileName: string;
  localDiskPath?: string;
  scriptHook: string;
  scriptOutline: string;
  ctaText: string;
  platformCopy: Partial<Record<CiPlatformId, CiPlatformCopyVariant>>;
  qaReport: CiContentQaReport | null;
  workflowStatus: CiContentWorkflowStatus;
  approvalStatus: CiApprovalStatus;
  approvedAt: string | null;
  rejectionReason: string;
  tags: string[];
  notes: string;
  trustMeta: CiDataTrustMeta;
  createdAt: string;
  updatedAt: string;
}

export interface CiContentPipelineStats {
  total: number;
  idea: number;
  inProduction: number;
  pendingApproval: number;
  approved: number;
  published: number;
}

// =========================================================================
// PHASE 4 TYPES: CI-08 Social Accounts & CI-09 Publishing Center
// =========================================================================

export type CiSocialAccountStatus =
  | 'connected'
  | 'expiring_soon'
  | 'expired'
  | 'revoked'
  | 'error';

export interface CiSocialAccount {
  id: string;
  ownerId: string;
  projectId: string | null;
  platform: CiPlatformId;
  externalAccountId: string;
  displayName: string;
  handle: string;
  avatarUrl: string;
  followerCount: number | null;
  scopes: string[];
  status: CiSocialAccountStatus;
  tokenExpiresAt: string | null;
  hasRefreshToken: boolean;
  lastCheckedAt: string | null;
  lastError: string;
  connectedAt: string;
  updatedAt: string;
}

export interface CiOAuthProviderReadiness {
  platform: CiPlatformId;
  displayName: string;
  configured: boolean;
  missingEnvKeys: string[];
  callbackUrl: string;
  scopes: string[];
  developerConsoleUrl: string;
  setupHint: string;
}

export type CiPublishStatus =
  | 'draft'
  | 'awaiting_confirmation'
  | 'scheduled'
  | 'publishing'
  | 'published'
  | 'failed'
  | 'cancelled';

export type CiPublishVisibility = 'public' | 'unlisted' | 'private';

export type CiPublishScheduleMode = 'server_queue' | 'platform_native';

export interface CiPublishPreflightCheck {
  code: string;
  label: string;
  status: 'pass' | 'warn' | 'fail';
  detail: string;
}

export interface CiPublishLogEntry {
  id: string;
  timestamp: string;
  level: 'info' | 'warn' | 'error' | 'success';
  event: string;
  message: string;
}

export interface CiPublishAiScheduleAdvice {
  recommendedWindowIso: string;
  recommendedWindowLabel: string;
  rationale: string;
  metadataSuggestions: string[];
  policyChecks: string[];
  generatedAt: string;
  modelUsed?: string;
}

export interface CiPublishUploadProgress {
  percent: number;
  uploadedBytes: number;
  totalBytes: number;
  stage: string;
  speedBytesPerSec?: number;
  etaSeconds?: number | null;
  resumedFromBytes?: number;
  updatedAt: string;
}

export interface CiPublishResumableSession {
  uploadUrl: string;
  filePath: string;
  fileSize: number;
  fileMtimeMs: number;
  createdAt: string;
}

export interface CiPublishJob {
  id: string;
  ownerId: string;
  projectId: string | null;
  contentItemId: string;
  contentTitle: string;
  socialAccountId: string;
  socialAccountName: string;
  platform: CiPlatformId;
  visibility: CiPublishVisibility;
  publishTitle: string;
  publishDescription: string;
  publishHashtags: string[];
  pinnedComment: string;
  scheduledAt: string | null;
  scheduleMode?: CiPublishScheduleMode;
  scheduledOnPlatform?: boolean;
  status: CiPublishStatus;
  preflightPassed: boolean;
  preflightChecks: CiPublishPreflightCheck[];
  aiAdvice: CiPublishAiScheduleAdvice | null;
  confirmedByUser: boolean;
  confirmedAt: string | null;
  confirmationNote: string;
  externalPostId: string;
  externalPostUrl: string;
  publishedAt: string | null;
  lastError: string;
  retryCount: number;
  uploadProgress?: CiPublishUploadProgress | null;
  resumableSession?: CiPublishResumableSession | null;
  publishLogs: CiPublishLogEntry[];
  createdAt: string;
  updatedAt: string;
}

export interface CiPublishingStats {
  total: number;
  awaitingConfirmation: number;
  scheduled: number;
  publishing: number;
  published: number;
  failed: number;
}

// =========================================================================
// PHASE 5 TYPES: CI-10 Performance Center & Learning Loop
// =========================================================================

export type CiMetricRecordScope = 'channel' | 'video';

export interface CiPerformanceSnapshot {
  id: string;
  ownerId: string;
  projectId: string | null;
  socialAccountId: string | null;
  publishJobId: string | null;
  contentItemId: string | null;
  platform: CiPlatformId;
  scope: CiMetricRecordScope;
  externalId: string;
  title: string;
  snapshotDate: string; // YYYY-MM-DD
  views: number;
  watchTimeHours: number;
  avgRetentionPct: number | null;
  ctrPct: number | null;
  likes: number;
  comments: number;
  shares: number;
  subscriberDelta: number;
  actualRevenueUsd: number;
  dataSource: 'official_api' | 'user_input';
  notes: string;
  createdAt: string;
  updatedAt: string;
}

export interface CiPerformanceAnomaly {
  id: string;
  severity: 'high' | 'medium' | 'low';
  metric: string;
  title: string;
  detail: string;
  detectedValue: number;
  baselineValue: number;
  changePct: number | null;
  relatedSnapshotId?: string;
  platform: CiPlatformId;
}

export interface CiPerformanceTimeSeriesPoint {
  date: string; // YYYY-MM-DD
  views: number;
  engagementRatePct: number;
  avgRetentionPct: number | null;
  revenueUsd: number;
  snapshotCount: number;
}

export interface CiPerformancePeriodSummary {
  periodDays: number;
  totalViews: number;
  totalWatchTimeHours: number;
  avgRetentionPct: number | null;
  avgCtrPct: number | null;
  totalLikes: number;
  totalComments: number;
  totalShares: number;
  netSubscribers: number;
  totalRevenueUsd: number;
  engagementRatePct: number;
  snapshotCount: number;
  officialApiCount: number;
  userInputCount: number;
  viewsDeltaPct: number | null;
  engagementDeltaPct: number | null;
  revenueDeltaPct: number | null;
  byPlatform: Record<
    CiPlatformId,
    {
      views: number;
      engagementRatePct: number;
      revenueUsd: number;
      count: number;
    }
  >;
}

export interface CiPerformanceInsightReport {
  id: string;
  ownerId: string;
  projectId: string | null;
  periodDays: number;
  executiveSummary: string;
  keyWins: string[];
  underperformers: string[];
  anomalyExplanations: string[];
  strategyAdjustments: string[];
  experimentHypotheses: string[];
  memoryRecordedIds: string[];
  recommendationIds: string[];
  trustMeta: CiDataTrustMeta;
  modelUsed?: string;
  createdAt: string;
}

export interface CiPerformanceOverviewResponse {
  summary: CiPerformancePeriodSummary;
  timeSeries: CiPerformanceTimeSeriesPoint[];
  anomalies: CiPerformanceAnomaly[];
  snapshots: CiPerformanceSnapshot[];
  reports: CiPerformanceInsightReport[];
}

export interface CiLivePerformanceSyncResult {
  syncedCount: number;
  syncedSnapshots: CiPerformanceSnapshot[];
  accountResults: {
    accountId: string;
    displayName: string;
    platform: CiPlatformId;
    ok: boolean;
    message: string;
  }[];
  syncedAt: string;
}

export type CiVideoRecommendationTier =
  | 'hot_recommended'
  | 'rising_recommended'
  | 'normal'
  | 'underperforming';

export interface CiChannelVideoPerformance {
  id: string;
  title: string;
  url: string;
  thumbnailUrl: string;
  publishedAt: string | null;
  ageDays: number | null;
  durationSec: number | null;
  isShort: boolean;
  views: number;
  likes: number;
  comments: number;
  shares: number;
  engagementRatePct: number;
  viewsPerDay: number;
  outlierRatio: number; // video views / channel median views
  velocityRatio: number; // video viewsPerDay / channel median viewsPerDay
  recommendationTier: CiVideoRecommendationTier;
  recommendationScore: number; // 0-100 deterministic score from real signals
  recommendationReasons: string[];
  description?: string;
  tags?: string[];
  dataSource: CiDataSourceType;
}

export interface CiChannelPerformanceDetailResponse {
  sourceType: 'social_account' | 'reference_channel';
  targetId: string;
  platform: CiMarketPlatformId;
  channelName: string;
  handle: string;
  channelUrl: string;
  avatarUrl: string;
  projectId: string | null;
  dataSource: CiDataSourceType;
  dataNote: string;
  fetchedAt: string;
  summary: {
    subscriberCount: number | null;
    totalChannelViews: number;
    totalVideoCount: number | null;
    analyzedVideoCount: number;
    avgViews: number;
    medianViews: number;
    medianViewsPerDay: number;
    avgEngagementRatePct: number;
    hotRecommendedCount: number;
    risingRecommendedCount: number;
    totalLikes: number;
    totalComments: number;
  };
  videos: CiChannelVideoPerformance[];
}

export interface CiApiResponse<T = unknown> {
  ok: boolean;
  data?: T;
  pagination?: {
    page: number;
    pageSize: number;
    total: number;
    totalPages: number;
  };
  error?: {
    code: string;
    message: string;
    details?: unknown;
  };
}

export const CI_MENU_ITEMS: {
  id: CiScreenId;
  label: string;
  shortLabel: string;
  description: string;
  phase: 1 | 2 | 3 | 4 | 5;
}[] = [
  { id: 'CI-01', label: 'Dashboard', shortLabel: 'Tổng quan', description: 'Trung tâm tổng quan vận hành & cảnh báo', phase: 1 },
  { id: 'CI-02', label: 'Market Research', shortLabel: 'Thị trường', description: 'Nghiên cứu thị trường & mô hình doanh thu', phase: 2 },
  { id: 'CI-03', label: 'Channel Analyzer', shortLabel: 'Phân tích kênh', description: 'Phân tích sâu 8 tab & so sánh 2–10 kênh', phase: 2 },
  { id: 'CI-04', label: 'Topic Discovery', shortLabel: 'Ngách & Chủ đề', description: 'Tìm ngách, chấm điểm cơ hội & cạnh tranh', phase: 2 },
  { id: 'CI-05', label: 'Channel Projects', shortLabel: 'Dự án kênh', description: 'Quản lý dự án 7 tab, chiến lược & trí nhớ AI', phase: 1 },
  { id: 'CI-06', label: 'Reference Library', shortLabel: 'Kênh tham khảo', description: 'Thư viện kênh & video tham khảo kèm phân tích Hook AI', phase: 2 },
  { id: 'CI-07', label: 'Content Library', shortLabel: 'Thư viện video', description: 'Thư viện video đã xử lý & liên kết Studio', phase: 3 },
  { id: 'CI-08', label: 'Social Accounts', shortLabel: 'Tài khoản MXH', description: 'Kết nối OAuth YouTube, TikTok, Facebook', phase: 4 },
  { id: 'CI-09', label: 'Publishing Center', shortLabel: 'Đăng tải', description: 'Xem trước, phê duyệt & lịch đăng đa nền tảng', phase: 4 },
  { id: 'CI-10', label: 'Performance Center', shortLabel: 'Hiệu suất', description: 'Theo dõi KPI & tối ưu chiến lược', phase: 5 },
  { id: 'CI-11', label: 'AI Control Center', shortLabel: 'Điều phối AI', description: 'Gemini Chủ tịch, 8 AI chuyên môn & hàng đợi tác vụ', phase: 1 },
  { id: 'CI-12', label: 'Settings', shortLabel: 'Cấu hình', description: 'Model AI, lịch chạy tự động & hạn mức', phase: 1 },
];

export const CI_AGENTS: CiAgentDefinition[] = [
  {
    id: 'GEMINI_CHAIRMAN',
    code: 'CHAIRMAN',
    name: 'Gemini Chủ tịch',
    roleTitle: 'AI Điều phối trưởng',
    tier: 'chairman',
    description: 'Phân loại yêu cầu, kiểm tra dữ liệu & trí nhớ, phân công AI chuyên môn, kiểm tra chéo độ tin cậy và tổng hợp báo cáo trình duyệt.',
    capabilities: ['Điều phối đa tác nhân', 'Kiểm tra chéo độ tin cậy', 'Tổng hợp quyết định', 'Quản trị 4 lớp trí nhớ AI'],
    recommendedModelKey: 'chairmanModel',
  },
  {
    id: 'MARKET_RESEARCH',
    code: 'AGENT 01',
    name: 'Market Research AI',
    roleTitle: 'Nghiên cứu thị trường',
    tier: 'specialist',
    description: 'Phát hiện ngách nội dung, đánh giá nhu cầu, quy mô, khả năng thương mại hóa và phân tích rủi ro.',
    capabilities: ['Tổng quan thị trường', 'Cơ hội nội dung', 'Ước tính RPM 3 kịch bản', 'Đánh giá rủi ro'],
    recommendedModelKey: 'strategyReasoningModel',
  },
  {
    id: 'CHANNEL_ANALYST',
    code: 'AGENT 02',
    name: 'Channel Analyst AI',
    roleTitle: 'Phân tích kênh',
    tier: 'specialist',
    description: 'Phân tích chủ đề, tần suất đăng, thời lượng, tính nhất quán, tăng trưởng và chấm điểm kênh theo 6 trọng số.',
    capabilities: ['Chấm điểm 6 tiêu chí', 'Phân tích lịch đăng', 'So sánh đối thủ', 'Phân tách dữ liệu công khai/suy luận'],
    recommendedModelKey: 'channelAnalysisModel',
  },
  {
    id: 'CONTENT_ANALYST',
    code: 'AGENT 03',
    name: 'Content Analyst AI',
    roleTitle: 'Phân tích nội dung video',
    tier: 'specialist',
    description: 'Mổ xẻ hook mở đầu, cấu trúc kể chuyện, nhịp dựng, tiêu đề, thumbnail và mẫu nội dung lặp lại (không sao chép nguyên bản).',
    capabilities: ['Hook 3 giây', 'Cấu trúc storytelling', 'Mẫu tiêu đề & thumbnail', 'Nhịp dựng & âm thanh'],
    recommendedModelKey: 'channelAnalysisModel',
  },
  {
    id: 'STRATEGY_PLANNER',
    code: 'AGENT 04',
    name: 'Strategy Planner AI',
    roleTitle: 'Hoạch định chiến lược',
    tier: 'specialist',
    description: 'Xây dựng định vị kênh, trụ cột nội dung, lịch đăng và lộ trình 30/60/90 ngày có quản lý phiên bản và cổng phê duyệt.',
    capabilities: ['Định vị & thương hiệu', 'Trụ cột nội dung', 'Lộ trình 30/60/90 ngày', 'KPI & kế hoạch thử nghiệm'],
    recommendedModelKey: 'strategyReasoningModel',
  },
  {
    id: 'TREND_RESEARCH',
    code: 'AGENT 05',
    name: 'Trend Research AI',
    roleTitle: 'Nghiên cứu xu hướng',
    tier: 'specialist',
    description: 'Phát hiện chủ đề tăng trưởng, phân biệt video viral ngắn hạn với xu hướng bền vững và đề xuất ý tưởng theo nền tảng.',
    capabilities: ['Chủ đề đang lên', 'Độ bền xu hướng', 'Theo dõi dịch chuyển đối thủ', 'Ý tưởng đa nền tảng'],
    recommendedModelKey: 'classificationModel',
  },
  {
    id: 'PERFORMANCE_ANALYST',
    code: 'AGENT 06',
    name: 'Performance Analyst AI',
    roleTitle: 'Phân tích hiệu suất',
    tier: 'specialist',
    description: 'Theo dõi KPI, so sánh hiệu suất giữa các giai đoạn/nền tảng, phát hiện bất thường và đề xuất tối ưu dựa trên bằng chứng.',
    capabilities: ['So sánh giai đoạn', 'Giữ chân & tương tác', 'Phát hiện bất thường', 'Đề xuất tối ưu có kiểm chứng'],
    recommendedModelKey: 'reportSynthesisModel',
  },
  {
    id: 'CHANNEL_MANAGER',
    code: 'AGENT 07',
    name: 'Channel Manager AI',
    roleTitle: 'Quản lý tiến độ dự án',
    tier: 'specialist',
    description: 'Rà soát nhiệm vụ dự án, kiểm tra các bước còn thiếu, phát hiện công việc quá hạn mà không tự ý đổi kế hoạch đã duyệt.',
    capabilities: ['Theo dõi tiến độ', 'Phát hiện điểm nghẽn', 'Nhắc việc quá hạn', 'Báo cáo trạng thái dự án'],
    recommendedModelKey: 'metadataSummaryModel',
  },
  {
    id: 'PUBLISHING_MANAGER',
    code: 'AGENT 08',
    name: 'Publishing Manager AI',
    roleTitle: 'Điều phối đăng tải',
    tier: 'specialist',
    description: 'Kiểm tra file video, tỷ lệ khung hình, metadata riêng cho từng nền tảng, chuẩn bị lịch đăng và yêu cầu xác nhận trước khi xuất bản.',
    capabilities: ['Kiểm tra điều kiện nền tảng', 'Tối ưu metadata đăng tải', 'Lên lịch có xác nhận', 'Theo dõi trạng thái đăng'],
    recommendedModelKey: 'metadataSummaryModel',
  },
];
