import fs from 'fs';
import path from 'path';
import * as yaml from 'js-yaml';
import type { PolicyConfig, RiskBand } from '../shared/types.ts';

const POLICY_FILE_PATH = path.resolve(process.cwd(), 'config/policy.yaml');

export function loadDefaultPolicyYaml(): string {
  return fs.readFileSync(POLICY_FILE_PATH, 'utf-8');
}

export function parsePolicyYaml(rawYaml: string): PolicyConfig {
  const parsed = yaml.load(rawYaml) as PolicyConfig;
  if (!parsed || typeof parsed !== 'object' || !parsed.bands || !parsed.limits) {
    throw new Error('Invalid policy.yaml structure: missing bands or limits.');
  }
  return parsed;
}

export function mapPdToBand(pd: number, policy: PolicyConfig): RiskBand {
  if (pd < policy.bands.A.pd_max) return 'A';
  if (pd < policy.bands.B.pd_max) return 'B';
  if (pd < policy.bands.C.pd_max) return 'C';
  if (pd < policy.bands.D.pd_max) return 'D';
  return 'E';
}

export function computeLimitFormula(params: {
  baselineDailyPaise: number;
  seasonFactorRaw: number;
  band: RiskBand;
  tenureDays: number;
  activeDays: number;
  completedDrawCycles: number;
  fraudScore: number;
  policy: PolicyConfig;
}): {
  eligible: boolean;
  declineReason?: 'short_history' | 'high_risk_band' | 'fraud_hold';
  seasonFactor: number;
  rawLimit: number;
  tierCap: number;
  finalLimit: number;
  requiresManualReview: boolean;
} {
  const {
    baselineDailyPaise,
    seasonFactorRaw,
    band,
    tenureDays,
    activeDays,
    completedDrawCycles,
    fraudScore,
    policy,
  } = params;

  const seasonFactor = Math.max(0.7, Math.min(1.3, Number(seasonFactorRaw.toFixed(3))));

  if (fraudScore > policy.fraud.freeze_threshold) {
    return {
      eligible: false,
      declineReason: 'fraud_hold',
      seasonFactor,
      rawLimit: 0,
      tierCap: 0,
      finalLimit: 0,
      requiresManualReview: true,
    };
  }

  if (tenureDays < policy.limits.min_history_days || activeDays < policy.limits.min_active_days) {
    return {
      eligible: false,
      declineReason: 'short_history',
      seasonFactor,
      rawLimit: 0,
      tierCap: policy.limits.tier1_cap,
      finalLimit: 0,
      requiresManualReview: false,
    };
  }

  if (band === 'E') {
    return {
      eligible: false,
      declineReason: 'high_risk_band',
      seasonFactor,
      rawLimit: 0,
      tierCap: policy.limits.tier1_cap,
      finalLimit: 0,
      requiresManualReview: false,
    };
  }

  const coverDays = policy.bands[band].cover_days;
  const rawLimit = Math.floor(baselineDailyPaise * seasonFactor * coverDays);

  // Tier cap logic (Section 4.2)
  // First 60 days on line OR fewer than 2 completed draw cycles -> Tier 1 cap (₹25,000)
  // After that -> Tier 2 cap (₹1,00,000); Band C lower cap; Fraud 40-70 -> cap at Tier 1
  let tierCap =
    completedDrawCycles >= 2 ? policy.limits.tier2_cap : policy.limits.tier1_cap;

  if (band === 'C') {
    tierCap = Math.min(tierCap, Math.floor(policy.limits.tier2_cap * 0.6));
  }
  if (band === 'D') {
    tierCap = Math.min(tierCap, policy.limits.tier1_cap);
  }
  if (fraudScore >= policy.fraud.cap_threshold) {
    tierCap = Math.min(tierCap, policy.limits.tier1_cap);
  }

  // Round down to nearest ₹1,000 (100,000 paise)
  const capped = Math.min(rawLimit, tierCap, policy.limits.max_cap);
  const finalLimit = Math.max(0, Math.floor(capped / 100000) * 100000);

  return {
    eligible: finalLimit > 0,
    seasonFactor,
    rawLimit,
    tierCap,
    finalLimit,
    requiresManualReview: band === 'D' || finalLimit > policy.limits.tier2_cap || fraudScore >= policy.fraud.cap_threshold,
  };
}

export function evaluateHolidayPolicyGate(params: {
  requestedDays: number;
  holidaysUsed90d: number;
  fraudScore: number;
  confidence: number;
  outstandingPaise: number;
  policy: PolicyConfig;
}): {
  allowed: boolean;
  autoApprove: boolean;
  requiresHumanQueue: boolean;
  reason: string;
} {
  const { requestedDays, holidaysUsed90d, fraudScore, confidence, outstandingPaise, policy } = params;

  if (holidaysUsed90d >= policy.holiday.max_per_90d) {
    return {
      allowed: false,
      autoApprove: false,
      requiresHumanQueue: true,
      reason: `Exceeded max ${policy.holiday.max_per_90d} repayment holidays in rolling 90 days; routed to lender officer.`,
    };
  }

  if (requestedDays > policy.holiday.max_days) {
    return {
      allowed: false,
      autoApprove: false,
      requiresHumanQueue: true,
      reason: `Requested ${requestedDays} days exceeds policy max (${policy.holiday.max_days} days); routed to lender officer.`,
    };
  }

  if (fraudScore >= policy.fraud.cap_threshold) {
    return {
      allowed: true,
      autoApprove: false,
      requiresHumanQueue: true,
      reason: `Merchant carries fraud score ${fraudScore} (>= ${policy.fraud.cap_threshold}); auto-approval disabled, routed to human queue.`,
    };
  }

  if (confidence < 0.6) {
    return {
      allowed: true,
      autoApprove: false,
      requiresHumanQueue: true,
      reason: `Agent confidence ${(confidence * 100).toFixed(0)}% is below 60% threshold; routed to lender officer.`,
    };
  }

  // High-value line (> ₹75,000 outstanding) requires human approval per Section 9.5
  if (outstandingPaise > 7500000) {
    return {
      allowed: true,
      autoApprove: false,
      requiresHumanQueue: true,
      reason: 'High-value outstanding balance (> ₹75,000) requires lender officer approval.',
    };
  }

  if (requestedDays <= policy.holiday.auto_approve_max_days) {
    return {
      allowed: true,
      autoApprove: true,
      requiresHumanQueue: false,
      reason: `Auto-approved ${requestedDays}-day holiday under Policy v${policy.version} (within ${policy.holiday.auto_approve_max_days}-day auto limit, clean fraud check).`,
    };
  }

  return {
    allowed: true,
    autoApprove: false,
    requiresHumanQueue: true,
    reason: `Requested ${requestedDays} days exceeds auto-approve cap (${policy.holiday.auto_approve_max_days} days); routed to lender queue.`,
  };
}
