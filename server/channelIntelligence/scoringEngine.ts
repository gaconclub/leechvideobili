import type {
  CiChannelScoreBreakdown,
  CiMarketPlatformId,
  CiRevenueEstimate,
  CiTopicScoreBreakdown,
} from '../../src/types/channelIntelligence';

function clampScore(value: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, Math.round(n * 10) / 10));
}

/**
 * Section 5.3A — Reference Channel Quality Score
 * Weights: Content Appeal 20%, Video Performance 20%, Consistency 15%,
 * Growth Potential 15%, Audience Retention 15%, Monetization Potential 15%.
 */
export function calculateChannelScoreBreakdown(input: {
  contentAppeal: number;
  videoPerformance: number;
  consistency: number;
  growthPotential: number;
  audienceRetention: number;
  monetizationPotential: number;
}): CiChannelScoreBreakdown {
  const contentAppeal = clampScore(input.contentAppeal);
  const videoPerformance = clampScore(input.videoPerformance);
  const consistency = clampScore(input.consistency);
  const growthPotential = clampScore(input.growthPotential);
  const audienceRetention = clampScore(input.audienceRetention);
  const monetizationPotential = clampScore(input.monetizationPotential);

  const overallScore =
    Math.round(
      (contentAppeal * 0.2 +
        videoPerformance * 0.2 +
        consistency * 0.15 +
        growthPotential * 0.15 +
        audienceRetention * 0.15 +
        monetizationPotential * 0.15) *
        10
    ) / 10;

  return {
    contentAppeal,
    videoPerformance,
    consistency,
    growthPotential,
    audienceRetention,
    monetizationPotential,
    overallScore,
  };
}

/**
 * Section 5.3B — Topic Opportunity Score + Separate Competition Intensity
 * Weights: Market Demand 20%, View Potential 15%, Monetization 20%,
 * Production Feasibility 20%, Scalability 15%, Competition Favorability 10%.
 */
export function calculateTopicScoreBreakdown(input: {
  marketDemand: number;
  viewPotential: number;
  monetization: number;
  productionFeasibility: number;
  scalability: number;
  competitionFavorability: number;
  competitionIntensity?: number;
}): CiTopicScoreBreakdown {
  const marketDemand = clampScore(input.marketDemand);
  const viewPotential = clampScore(input.viewPotential);
  const monetization = clampScore(input.monetization);
  const productionFeasibility = clampScore(input.productionFeasibility);
  const scalability = clampScore(input.scalability);
  const competitionFavorability = clampScore(input.competitionFavorability);

  const opportunityScore =
    Math.round(
      (marketDemand * 0.2 +
        viewPotential * 0.15 +
        monetization * 0.2 +
        productionFeasibility * 0.2 +
        scalability * 0.15 +
        competitionFavorability * 0.1) *
        10
    ) / 10;

  const competitionIntensity = clampScore(
    input.competitionIntensity !== undefined
      ? input.competitionIntensity
      : 100 - competitionFavorability
  );

  return {
    marketDemand,
    viewPotential,
    monetization,
    productionFeasibility,
    scalability,
    competitionFavorability,
    opportunityScore,
    competitionIntensity,
  };
}

/**
 * Section 5.4 — Revenue Estimation Formula
 * Estimated Revenue = Eligible Monetized Views / 1000 * Estimated RPM
 */
export function calculateRevenueEstimate(input: {
  market: string;
  platform: CiMarketPlatformId;
  videoFormat: string;
  monetizationProgram: string;
  isActualOwnerData?: boolean;
  eligibleMonetizedViews: number;
  rpmLowUsd: number;
  rpmBaseUsd: number;
  rpmHighUsd: number;
  productionCostUsd?: number;
  toolCostUsd?: number;
  operationCostUsd?: number;
}): CiRevenueEstimate {
  const views = Math.max(0, Number(input.eligibleMonetizedViews) || 0);
  const rpmLowUsd = Math.max(0, Number(input.rpmLowUsd) || 0);
  const rpmBaseUsd = Math.max(rpmLowUsd, Number(input.rpmBaseUsd) || 0);
  const rpmHighUsd = Math.max(rpmBaseUsd, Number(input.rpmHighUsd) || 0);

  const round2 = (v: number) => Math.round(v * 100) / 100;
  const revenueLowUsd = round2((views / 1000) * rpmLowUsd);
  const revenueBaseUsd = round2((views / 1000) * rpmBaseUsd);
  const revenueHighUsd = round2((views / 1000) * rpmHighUsd);

  const productionCostUsd = Math.max(0, round2(Number(input.productionCostUsd) || 0));
  const toolCostUsd = Math.max(0, round2(Number(input.toolCostUsd) || 0));
  const operationCostUsd = Math.max(0, round2(Number(input.operationCostUsd) || 0));
  const netProfitBaseUsd = round2(
    revenueBaseUsd - (productionCostUsd + toolCostUsd + operationCostUsd)
  );

  return {
    market: input.market,
    platform: input.platform,
    videoFormat: input.videoFormat,
    monetizationProgram: input.monetizationProgram,
    isActualOwnerData: Boolean(input.isActualOwnerData),
    eligibleMonetizedViews: views,
    rpmLowUsd,
    rpmBaseUsd,
    rpmHighUsd,
    revenueLowUsd,
    revenueBaseUsd,
    revenueHighUsd,
    productionCostUsd,
    toolCostUsd,
    operationCostUsd,
    netProfitBaseUsd,
  };
}
