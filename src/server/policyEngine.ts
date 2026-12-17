import fs from 'fs';
import path from 'path';
import * as yaml from 'js-yaml';
import type { CreditLine, LineStatus, PolicyConfig, RiskBand } from '../shared/types.ts';
import { PolicyConfigZodSchema } from './validation.ts';

const POLICY_FILE_PATH = path.resolve(process.cwd(), 'config/policy.yaml');

export function loadDefaultPolicyYaml(): string {
  return fs.readFileSync(POLICY_FILE_PATH, 'utf-8');
}

export function parsePolicyYaml(rawYaml: string): PolicyConfig {
  const parsed = yaml.load(rawYaml);
  const validated = PolicyConfigZodSchema.safeParse(parsed);
  if (!validated.success) {
    const issues = validated.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid policy.yaml: ${issues}`);
  }
  return validated.data as PolicyConfig;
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
  existingLine?: CreditLine;
  hasOpenStress?: boolean;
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
    existingLine,
    hasOpenStress,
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

  const capped = Math.min(rawLimit, tierCap, policy.limits.max_cap);
  let finalLimit = Math.max(0, Math.floor(capped / 100000) * 100000);

  // P3 Over-indebtedness & Hysteresis: Never cut an active merchant's limit mid-stress
  if (existingLine && hasOpenStress && finalLimit < existingLine.limit) {
    finalLimit = existingLine.limit;
  }

  return {
    eligible: finalLimit > 0,
    seasonFactor,
    rawLimit,
    tierCap,
    finalLimit,
    requiresManualReview:
      band === 'D' || finalLimit > policy.limits.tier2_cap || fraudScore >= policy.fraud.cap_threshold,
  };
}

export function evaluateHolidayPolicyGate(params: {
  requestedDays: number;
  holidaysUsed90d: number;
  fraudScore: number;
  confidence: number;
  outstandingPaise: number;
  hasActiveStressEvent: boolean;
  policy: PolicyConfig;
}): {
  allowed: boolean;
  autoApprove: boolean;
  requiresHumanQueue: boolean;
  reason: string;
} {
  const {
    requestedDays,
    holidaysUsed90d,
    fraudScore,
    confidence,
    outstandingPaise,
    hasActiveStressEvent,
    policy,
  } = params;

  if (!Number.isInteger(requestedDays) || requestedDays < 1) {
    return {
      allowed: false,
      autoApprove: false,
      requiresHumanQueue: false,
      reason: 'Requested holiday days must be an integer >= 1.',
    };
  }

  if (!hasActiveStressEvent) {
    return {
      allowed: false,
      autoApprove: false,
      requiresHumanQueue: true,
      reason: 'No active stress event found; holiday request routed to lender review.',
    };
  }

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

/**
 * Single authoritative state-transition gate for CreditLine status changes.
 * No API route may mutate line.status directly without passing through this policy gate.
 */
export function applyPolicyLineTransition(params: {
  line: CreditLine;
  targetStatus: LineStatus;
  fraudScore: number;
  holidaysUsed90d: number;
  hasActiveStressEvent: boolean;
  hasRestructureConsent: boolean;
  lenderCaseApproved: boolean;
  requestedHolidayDays?: number;
  confidence?: number;
  policy: PolicyConfig;
}): { allowed: boolean; reason: string } {
  const {
    line,
    targetStatus,
    fraudScore,
    holidaysUsed90d,
    hasActiveStressEvent,
    hasRestructureConsent,
    lenderCaseApproved,
    requestedHolidayDays = 5,
    confidence = 0.8,
    policy,
  } = params;

  if (targetStatus === 'frozen') {
    if (fraudScore <= policy.fraud.freeze_threshold && !lenderCaseApproved) {
      return { allowed: false, reason: 'Freeze requires fraud score above threshold or ops decision.' };
    }
    line.status = 'frozen';
    line.available = 0;
    return { allowed: true, reason: 'Line frozen by fraud/ops policy.' };
  }

  if (targetStatus === 'holiday') {
    if (!hasRestructureConsent) {
      return { allowed: false, reason: 'Merchant consent required before activating repayment holiday.' };
    }
    if (line.status === 'frozen') {
      return { allowed: false, reason: 'Frozen credit lines cannot enter repayment holiday.' };
    }
    const gate = evaluateHolidayPolicyGate({
      requestedDays: requestedHolidayDays,
      holidaysUsed90d,
      fraudScore,
      confidence,
      outstandingPaise: line.outstanding_principal + line.accrued_interest,
      hasActiveStressEvent,
      policy,
    });
    if (!gate.autoApprove && !lenderCaseApproved) {
      return { allowed: false, reason: gate.reason };
    }
    line.status = 'holiday';
    return { allowed: true, reason: gate.reason };
  }

  if (targetStatus === 'active') {
    if (line.status === 'frozen' && fraudScore >= policy.fraud.freeze_threshold && !lenderCaseApproved) {
      return { allowed: false, reason: 'Cannot unfreeze line without clearing fraud review.' };
    }
    line.status = 'active';
    line.available = Math.max(0, line.limit - line.outstanding_principal);
    return { allowed: true, reason: 'Line transitioned to active.' };
  }

  line.status = targetStatus;
  return { allowed: true, reason: `Line transitioned to ${targetStatus}.` };
}
