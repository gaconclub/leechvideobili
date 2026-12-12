export type MotionPreservationTier = 95 | 97 | 99;

export type MotionTransferAdapterId =
  | 'wan_hf_zerogpu'
  | 'google_flow'
  | 'muse2api'
  | 'alibaba_wan_animate'
  | 'gemini_veo'
  | 'external_v2v';

export interface MotionSourceVideoMeta {
  assetId: string;
  fileName: string;
  durationSec: number;
  fps: number;
  totalFrames: number;
  width: number;
  height: number;
  aspectRatio: '16:9' | '9:16' | '1:1';
  hasAudio: boolean;
  previewUrl: string;
}

export interface MotionJointPoint {
  name: string;
  x: number; // normalized 0..1
  y: number; // normalized 0..1
  visibility?: number; // 0..1
}

export interface MotionLimbState {
  leftArm: string;
  rightArm: string;
  leftLeg: string;
  rightLeg: string;
  hands: string;
}

export interface MotionCharacterFrameState {
  charId: string;
  bbox: [number, number, number, number]; // [x, y, w, h] normalized 0..1
  bodyPosition: string;
  skeletonJoints: MotionJointPoint[];
  headOrientation: {
    yawDeg: number;
    pitchDeg: number;
    rollDeg: number;
    gazeDirection: string;
  };
  torsoOrientation: {
    leanAngleDeg: number;
    facing: string;
  };
  limbMotions: MotionLimbState;
  poseLabel: string;
  facialExpression: string;
  actionTag: string;
  interactions: {
    targetCharId?: string;
    distanceNorm?: number;
    relation: string;
  }[];
}

export interface MotionFramePoseSample {
  frameIndex: number;
  timestampSec: number;
  opticalFlow: {
    dx: number;
    dy: number;
    magnitude: number;
    directionLabel: string;
    energyScore: number; // 0..100 normalized motion energy
  };
  camera: {
    angle: string;
    movement: string;
    panX: number;
    panY: number;
    zoomDelta: number;
  };
  characterStates: MotionCharacterFrameState[];
  sourceFrameUrl?: string;
  motionControlFrameUrl?: string;
}

export interface MotionSegmentCharacterTrack {
  charId: string;
  roleNote: string;
  startPose: string;
  peakPose: string;
  endPose: string;
  limbSummary: string;
  gazeAndExpression: string;
  relativeScaleHeight: number; // 0..1 relative to frame height
  bboxStart: [number, number, number, number];
  bboxEnd: [number, number, number, number];
}

export interface MotionTimelineSegment {
  segmentIndex: number;
  startSec: number;
  endSec: number;
  startFrame: number;
  endFrame: number;
  durationSec: number;
  shotType: string;
  cameraAngle: string;
  cameraMovement: string;
  settingAndProps: string;
  lightingNote: string;
  actionSequence: string[];
  interactionSummary: string;
  motionEnergy: 'static' | 'slow' | 'medium' | 'fast';
  avgMotionScore: number;
  keyframePreviewUrl?: string;
  motionControlPreviewUrl?: string;
  characterTracks: MotionSegmentCharacterTrack[];
}

export interface MotionTrackCharacter {
  charId: string; // CHAR_1, CHAR_2...
  label: string;
  appearanceSummary: string;
  relativeHeightRatio: number;
  dominantBbox: [number, number, number, number];
  firstSeenSec: number;
  lastSeenSec: number;
  framePresenceCount: number;
  cropImageUrl?: string;
}

export interface MotionMapAnalysisEngineInfo {
  cvBackend: 'opencv_mediapipe' | 'opencv_optical_flow' | 'ffmpeg_vision_hybrid';
  visionProvider: string;
  visionModel?: string;
  hasDensePoseLandmarks: boolean;
  hasRealOpticalFlow: boolean;
  hasSegmentationMasks: boolean;
  notes: string[];
}

export interface MotionMapDocument {
  mapId: string;
  version: 1;
  createdAt: number;
  source: MotionSourceVideoMeta;
  analysisEngine: MotionMapAnalysisEngineInfo;
  characters: MotionTrackCharacter[];
  segments: MotionTimelineSegment[];
  frameSamples: MotionFramePoseSample[];
  globalSetting: string;
  globalProps: string[];
  cameraStyleSummary: string;
  motionControlVideoUrl?: string;
}

export interface CharacterReplacementConfig {
  targetCharId: string; // CHAR_1, CHAR_2...
  enabled: boolean;
  displayName: string;
  libraryCharacterId?: string;
  faceImageDataUrl?: string;
  fullBodyImageDataUrl?: string;
  outfitImageDataUrl?: string;
  outfitDescription: string;
  extraRefDataUrls?: string[];
  lockRules: {
    preserveProportions: boolean;
    preserveRelativeHeight: boolean;
    preservePositionAndTrajectory: boolean;
    preserveGesturesAndExpression: boolean;
    preserveHeadAndGaze: boolean;
    clothPhysicsNatural: boolean;
  };
}

export interface MotionSegmentJobState {
  segmentIndex: number;
  startSec: number;
  endSec: number;
  durationSec: number;
  status: 'pending' | 'keyframing' | 'rendering' | 'retiming' | 'completed' | 'failed';
  attempts: number;
  adapterUsed?: MotionTransferAdapterId;
  executionMode?: string;
  replacedKeyframeUrl?: string;
  motionControlUrl?: string;
  renderedClipUrl?: string;
  actualDurationSec?: number;
  error?: string;
  verificationScore?: number;
}

export interface MotionVerificationCriterion {
  key:
    | 'motion_similarity'
    | 'pose_similarity'
    | 'action_sequence'
    | 'timing_fps_sync'
    | 'interaction_accuracy'
    | 'face_identity_stability'
    | 'outfit_stability'
    | 'temporal_consistency';
  label: string;
  score: number; // 0..100
  method: string;
  note: string;
}

export interface MotionVerificationSegmentResult {
  segmentIndex: number;
  startSec: number;
  endSec: number;
  timeRange: string;
  motionScore: number;
  poseScore: number;
  timingScore: number;
  identityScore: number;
  temporalScore: number;
  overallScore: number;
  passed: boolean;
  issues: string[];
}

export interface MotionVerificationReport {
  verifiedAt: number;
  overallScore: number;
  passed: boolean;
  threshold: number;
  measurementDisclaimer: string;
  criteria: MotionVerificationCriterion[];
  segments: MotionVerificationSegmentResult[];
  failedSegmentIndices: number[];
}

export interface MotionSceneBackgroundConfig {
  enabled: boolean;
  imageDataUrl?: string;
  description: string;
  lockConsistency: boolean;
  sourceMode: 'original' | 'uploaded' | 'ai_generated';
}

export type MotionTransferJobStatus =
  | 'queued'
  | 'preparing_keyframes'
  | 'rendering_segments'
  | 'stitching'
  | 'verifying'
  | 'completed'
  | 'completed_with_warnings'
  | 'cancelled'
  | 'failed';

export interface MotionTransferJob {
  jobId: string;
  mapId: string;
  status: MotionTransferJobStatus;
  progress: number; // 0..100
  stepLabel: string;
  preservationTier: MotionPreservationTier;
  adapterId: MotionTransferAdapterId;
  keepSourceAudio: boolean;
  customExternalEndpoint?: string;
  sourceVideoUrl: string;
  sourceDurationSec: number;
  sourceFps: number;
  motionControlVideoUrl?: string;
  outputVideoUrl?: string;
  outputAssetId?: string;
  sceneBackground?: {
    enabled: boolean;
    description: string;
    lockConsistency: boolean;
    sourceMode: 'original' | 'uploaded' | 'ai_generated';
    hasBackgroundImage: boolean;
    backgroundPreviewUrl?: string;
  };
  replacements: {
    targetCharId: string;
    enabled: boolean;
    displayName: string;
    outfitDescription: string;
    hasFaceImage: boolean;
    hasFullBodyImage: boolean;
    hasOutfitImage: boolean;
  }[];
  segments: MotionSegmentJobState[];
  verificationReport?: MotionVerificationReport;
  warnings: string[];
  error?: string;
  createdAt: number;
  updatedAt: number;
}

export interface MotionTransferCapabilities {
  pythonBin: string | null;
  ffmpegAvailable: boolean;
  ffmpegFilters: {
    mestimate: boolean;
    ssim: boolean;
    scdet: boolean;
    edgedetect: boolean;
    tblend: boolean;
  };
  pythonPackages: {
    cv2: boolean;
    mediapipe: boolean;
    PIL: boolean;
    numpy: boolean;
    torch: boolean;
    insightface: boolean;
  };
  adapters: {
    id: MotionTransferAdapterId;
    label: string;
    ready: boolean;
    nativeVideoConditioning: boolean;
    detail: string;
    estimatedCostNote: string;
  }[];
  missingRequirements: {
    component: string;
    type: 'python_package' | 'paid_v2v_api' | 'config';
    requiredFor: string;
    recommendation: string;
  }[];
}

export type ExternalV2VPresetId =
  | 'comfyui_local'
  | 'fal_wan_v2v'
  | 'kling_motion'
  | 'runway_gen4'
  | 'custom';

export interface MotionTransferConfigPublic {
  huggingFace: {
    spaceId: string;
    resolutionChoice: 'Low Res' | 'High Res';
    hasTokens: boolean;
    tokenCount: number;
    maskedTokens: string[];
  };
  externalV2V: {
    preset: ExternalV2VPresetId;
    endpointUrl: string;
    authHeaderName: string;
    hasApiKey: boolean;
    maskedApiKey: string;
  };
  dashscope: {
    hasKey: boolean;
    maskedKey: string;
    source: 'env' | 'ui_saved' | 'none';
  };
  updatedAt?: number;
}

export interface MotionCvInstallState {
  running: boolean;
  bundle: 'core_cv' | 'face_id' | null;
  progress: number;
  message: string;
  logs: string[];
  lastError?: string;
  completedAt?: number;
}

export interface FlowBridgeStatusSnapshot {
  connected: boolean;
  status: 'online' | 'busy' | 'offline';
  token: string;
  maskedToken: string;
  lastHeartbeatAt: number | null;
  extensionVersion: string;
  latestVersion?: string;
  activeTabUrl: string;
  flowTabReady: boolean;
  activeLease: { taskCode: string; sessionId: string; kind: 'image' | 'video' } | null;
  pendingJobsCount: number;
  stats: { completedImages: number; completedVideos: number; failedJobs: number };
  recentLogs: Array<{ id: string; at: number; level: string; message: string }>;
}

