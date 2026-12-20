import fs from 'fs';
import path from 'path';
import * as yaml from 'js-yaml';
import type {
  ClosedDayRecord,
  CollectionConfig,
  CollectionMode,
  CreditLine,
  EconomicsConfig,
  LineStatus,
  PolicyConfig,
  RiskBand,
  SettlementDaily,
  UnderwritingConfig,
  WelfareConfig,
} from '../shared/types.ts';
import { PolicyConfigZodSchema } from './validation.ts';

const POLICY_FILE_PATH = path.resolve(process.cwd(), 'config/policy.yaml');

export const POLICY_SCHEMA_VERSION = 4;

export type PolicySchemaErrorCode =
  | 'POLICY_SCHEMA_INVALID'
  | 'POLICY_SCHEMA_UNSUPPORTED_VERSION'
  | 'POLICY_MIGRATION_FAILED';

export class PolicySchemaError extends Error {
  readonly code: PolicySchemaErrorCode;

  constructor(code: PolicySchemaErrorCode, message: string) {
    super(message);
    this.name = 'PolicySchemaError';
    this.code = code;
  }
}

export function loadDefaultPolicyYaml(): string {
  return fs.readFileSync(POLICY_FILE_PATH, 'utf-8');
}

export function validatePolicyConfig(raw: unknown, context = 'policy.yaml'): PolicyConfig {
  const validated = PolicyConfigZodSchema.safeParse(raw);
  if (!validated.success) {
    const issues = validated.error.issues
      .map((i) => `${i.path.length > 0 ? i.path.join('.') : '<root>'}: ${i.message}`)
      .join('; ');
    throw new PolicySchemaError('POLICY_SCHEMA_INVALID', `Invalid ${context}: ${issues}`);
  }
  return validated.data as PolicyConfig;
}

export function parsePolicyYaml(rawYaml: string): PolicyConfig {
  let parsed: unknown;
  try {
    parsed = yaml.load(rawYaml);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new PolicySchemaError('POLICY_SCHEMA_INVALID', `Invalid policy.yaml: ${msg}`);
  }
  return validatePolicyConfig(parsed, 'policy.yaml');
}

function getDefaultPolicyTemplate(): PolicyConfig {
  const parsed = yaml.load(loadDefaultPolicyYaml());
  return validatePolicyConfig(parsed, 'default config/policy.yaml');
}

function getDefaultEconomics(): EconomicsConfig {
  return structuredClone(getDefaultPolicyTemplate().economics);
}

function getDefaultCollection(): { collection_mode: CollectionMode; collection: CollectionConfig } {
  const tpl = getDefaultPolicyTemplate();
  return {
    collection_mode: tpl.collection_mode,
    collection: structuredClone(tpl.collection),
  };
}

function getDefaultWelfareAndUnderwriting(): {
  underwriting: UnderwritingConfig;
  welfare: WelfareConfig;
  leakage: PolicyConfig['leakage'];
} {
  const tpl = getDefaultPolicyTemplate();
  return {
    underwriting: structuredClone(tpl.underwriting),
    welfare: structuredClone(tpl.welfare),
    leakage: structuredClone(tpl.leakage),
  };
}

export function migrateAndValidatePolicy(
  raw: unknown,
  storedSchemaVersion?: number
): { policy: PolicyConfig; migrated: boolean; fromVersion: number; toVersion: number } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PolicySchemaError('POLICY_SCHEMA_INVALID', 'Invalid persisted active_policy: expected an object.');
  }

  const rawObj = raw as Record<string, unknown>;
  const rawVer = rawObj.schema_version;

  if (rawVer !== undefined) {
    if (typeof rawVer !== 'number' || !Number.isInteger(rawVer) || rawVer < 1) {
      throw new PolicySchemaError(
        'POLICY_SCHEMA_INVALID',
        `Invalid persisted active_policy.schema_version: ${JSON.stringify(rawVer)}`
      );
    }
    if (rawVer > POLICY_SCHEMA_VERSION) {
      throw new PolicySchemaError(
        'POLICY_SCHEMA_UNSUPPORTED_VERSION',
        `Unsupported active_policy.schema_version ${rawVer} (max supported: ${POLICY_SCHEMA_VERSION}).`
      );
    }
  }

  if (storedSchemaVersion !== undefined) {
    if (typeof storedSchemaVersion !== 'number' || !Number.isInteger(storedSchemaVersion) || storedSchemaVersion < 1) {
      throw new PolicySchemaError(
        'POLICY_SCHEMA_INVALID',
        `Invalid stored policy_schema_version: ${JSON.stringify(storedSchemaVersion)}`
      );
    }
    if (storedSchemaVersion > POLICY_SCHEMA_VERSION) {
      throw new PolicySchemaError(
        'POLICY_SCHEMA_UNSUPPORTED_VERSION',
        `Unsupported policy_schema_version ${storedSchemaVersion} (max supported: ${POLICY_SCHEMA_VERSION}).`
      );
    }
  }

  const fromVersion = (rawVer as number | undefined) ?? storedSchemaVersion ?? 1;

  if (fromVersion < 1 || fromVersion > POLICY_SCHEMA_VERSION) {
    throw new PolicySchemaError(
      'POLICY_SCHEMA_UNSUPPORTED_VERSION',
      `Unsupported policy schema version ${fromVersion} (supported: 1..${POLICY_SCHEMA_VERSION}).`
    );
  }

  if (fromVersion < POLICY_SCHEMA_VERSION) {
    const candidate = structuredClone(rawObj);

    // v1 -> v2
    if (fromVersion <= 1 && candidate.economics === undefined) {
      try {
        candidate.economics = getDefaultEconomics();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new PolicySchemaError(
          'POLICY_MIGRATION_FAILED',
          `Failed migrating policy v1 -> v2: ${msg}`
        );
      }
    }

    // v2 -> v3
    if (fromVersion <= 2) {
      try {
        const defaults = getDefaultCollection();
        if (candidate.collection_mode === undefined) {
          candidate.collection_mode = defaults.collection_mode;
        }
        if (candidate.collection === undefined) {
          candidate.collection = defaults.collection;
        }
        if (candidate.economics && typeof candidate.economics === 'object' && !Array.isArray(candidate.economics)) {
          delete (candidate.economics as Record<string, unknown>).mandate_recovery_rate_on_leakage;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new PolicySchemaError(
          'POLICY_MIGRATION_FAILED',
          `Failed migrating policy v2 -> v${POLICY_SCHEMA_VERSION}: ${msg}`
        );
      }
    }

    // v3 -> v4 (inject default underwriting + welfare only when undefined; never silently lower bands.D.apr)
    if (fromVersion <= 3) {
      try {
        const defaults = getDefaultWelfareAndUnderwriting();
        if (candidate.underwriting === undefined) {
          candidate.underwriting = defaults.underwriting;
        }
        if (candidate.welfare === undefined) {
          candidate.welfare = defaults.welfare;
        }
        if (
          candidate.leakage &&
          typeof candidate.leakage === 'object' &&
          !Array.isArray(candidate.leakage) &&
          defaults.leakage
        ) {
          const lk = candidate.leakage as Record<string, unknown>;
          if (lk.fast_window_days === undefined) lk.fast_window_days = defaults.leakage.fast_window_days;
          if (lk.fast_retained_threshold_pct === undefined) {
            lk.fast_retained_threshold_pct = defaults.leakage.fast_retained_threshold_pct;
          }
          if (lk.fast_aa_gap_ratio === undefined) lk.fast_aa_gap_ratio = defaults.leakage.fast_aa_gap_ratio;
          if (lk.early_mandate_sweep_enabled === undefined) {
            lk.early_mandate_sweep_enabled = defaults.leakage.early_mandate_sweep_enabled;
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new PolicySchemaError(
          'POLICY_MIGRATION_FAILED',
          `Failed migrating policy v3 -> v${POLICY_SCHEMA_VERSION}: ${msg}`
        );
      }
    }

    candidate.schema_version = POLICY_SCHEMA_VERSION;
    const policy = validatePolicyConfig(
      candidate,
      `migrated v${fromVersion}->v${POLICY_SCHEMA_VERSION} active_policy`
    );
    return {
      policy,
      migrated: true,
      fromVersion,
      toVersion: POLICY_SCHEMA_VERSION,
    };
  }

  const policy = validatePolicyConfig(rawObj, `persisted v${POLICY_SCHEMA_VERSION} active_policy`);
  return {
    policy,
    migrated: false,
    fromVersion: POLICY_SCHEMA_VERSION,
    toVersion: POLICY_SCHEMA_VERSION,
  };
}

export function migratePolicyYamlIfLegacy(
  rawYaml: string,
  context = 'policy_versions.yaml'
): { yaml: string; policy: PolicyConfig; migrated: boolean } {
  let parsed: unknown;
  try {
    parsed = yaml.load(rawYaml);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new PolicySchemaError('POLICY_SCHEMA_INVALID', `Invalid ${context}: ${msg}`);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new PolicySchemaError('POLICY_SCHEMA_INVALID', `Invalid ${context}: expected YAML mapping.`);
  }

  const parsedObj = parsed as Record<string, unknown>;
  const rawVer = parsedObj.schema_version;

  if (rawVer !== undefined) {
    if (typeof rawVer !== 'number' || !Number.isInteger(rawVer) || rawVer < 1) {
      throw new PolicySchemaError('POLICY_SCHEMA_INVALID', `Invalid ${context} schema_version: ${JSON.stringify(rawVer)}`);
    }
    if (rawVer > POLICY_SCHEMA_VERSION) {
      throw new PolicySchemaError(
        'POLICY_SCHEMA_UNSUPPORTED_VERSION',
        `Unsupported ${context} schema_version ${rawVer} (max supported: ${POLICY_SCHEMA_VERSION}).`
      );
    }
  }

  if (rawVer === POLICY_SCHEMA_VERSION) {
    const policy = validatePolicyConfig(parsedObj, context);
    return { yaml: rawYaml, policy, migrated: false };
  }

  const mig = migrateAndValidatePolicy(parsedObj, rawVer as number | undefined);
  const migratedYaml = yaml.dump(mig.policy, { noRefs: true, lineWidth: 120 });
  return {
    yaml: migratedYaml,
    policy: mig.policy,
    migrated: true,
  };
}

export function mapPdToBand(pd: number, policy: PolicyConfig): RiskBand {
  if (pd < policy.bands.A.pd_max) return 'A';
  if (pd < policy.bands.B.pd_max) return 'B';
  if (pd < policy.bands.C.pd_max) return 'C';
  if (pd < policy.bands.D.pd_max) return 'D';
  return 'E';
}

export interface RevenueTrendGateResult {
  action: 'pass' | 'step_down' | 'decline';
  trend_pct: number;
  recent_14d_pct: number;
  recovered: boolean;
  cover_multiplier: number;
  requires_manual_review: boolean;
  reason: string;
}

const DEFAULT_UNDERWRITING_CFG: UnderwritingConfig = {
  trend_gate_enabled: true,
  min_history_days: 60,
  lookback_days: 90,
  recent_window_days: 30,
  trend_stepdown_pct: -0.10,
  trend_decline_pct: -0.22,
  stepdown_cover_multiplier: 0.5,
  recovery_check_days: 7,
};

function avgNums(xs: number[]): number {
  if (xs.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < xs.length; i++) sum += xs[i];
  return sum / xs.length;
}

export function evaluateRevenueTrendFromDailyNets(
  dailyNets: number[],
  underwriting: UnderwritingConfig = DEFAULT_UNDERWRITING_CFG
): RevenueTrendGateResult {
  if (!underwriting.trend_gate_enabled) {
    return {
      action: 'pass',
      trend_pct: 0,
      recent_14d_pct: 0,
      recovered: false,
      cover_multiplier: 1,
      requires_manual_review: false,
      reason: 'trend_gate_disabled',
    };
  }

  const window = dailyNets.slice(-underwriting.lookback_days);
  if (window.length < underwriting.min_history_days) {
    return {
      action: 'pass',
      trend_pct: 0,
      recent_14d_pct: 0,
      recovered: false,
      cover_multiplier: 1,
      requires_manual_review: false,
      reason: 'thin_history',
    };
  }

  const recentLen = Math.min(underwriting.recent_window_days, Math.floor(window.length / 2));
  const prior = window.slice(0, window.length - recentLen);
  const recent = window.slice(-recentLen);
  const priorMean = avgNums(prior);
  if (priorMean <= 0) {
    return {
      action: 'pass',
      trend_pct: 0,
      recent_14d_pct: 0,
      recovered: false,
      cover_multiplier: 1,
      requires_manual_review: false,
      reason: 'zero_prior_baseline',
    };
  }

  const recentMean = avgNums(recent);
  const trendPct = Number(((recentMean - priorMean) / priorMean).toFixed(4));

  const recent14 = window.slice(-Math.min(14, window.length));
  const recent14Pct = Number(((avgNums(recent14) - priorMean) / priorMean).toFixed(4));

  const recDays = Math.min(underwriting.recovery_check_days, window.length);
  const recentRec = window.slice(-recDays);
  const last5 = window.slice(-Math.min(5, window.length));
  const recovered =
    avgNums(recentRec) >= priorMean * 0.88 || avgNums(last5) >= priorMean * 0.88;

  if (!recovered) {
    if (
      trendPct <= underwriting.trend_decline_pct &&
      recent14Pct <= underwriting.trend_decline_pct
    ) {
      return {
        action: 'decline',
        trend_pct: trendPct,
        recent_14d_pct: recent14Pct,
        recovered: false,
        cover_multiplier: 0,
        requires_manual_review: false,
        reason: 'declining_revenue_trend',
      };
    }

    if (
      trendPct <= underwriting.trend_stepdown_pct &&
      recent14Pct <= underwriting.trend_stepdown_pct
    ) {
      return {
        action: 'step_down',
        trend_pct: trendPct,
        recent_14d_pct: recent14Pct,
        recovered: false,
        cover_multiplier: underwriting.stepdown_cover_multiplier,
        requires_manual_review: true,
        reason: 'moderate_revenue_decline_stepdown',
      };
    }
  }

  return {
    action: 'pass',
    trend_pct: trendPct,
    recent_14d_pct: recent14Pct,
    recovered,
    cover_multiplier: 1,
    requires_manual_review: false,
    reason: recovered ? 'recovered_near_baseline' : 'healthy_trend',
  };
}

export function evaluateRevenueTrendGate(params: {
  merchantId: string;
  asOfDate: string;
  settlements: SettlementDaily[];
  closedDays: ClosedDayRecord[];
  policy: PolicyConfig;
}): RevenueTrendGateResult {
  const { merchantId, asOfDate, settlements, closedDays, policy } = params;
  const isClosed = (d: string) =>
    closedDays.some((c) => c.merchant_id === merchantId && d >= c.start_date && d <= c.end_date);

  const openNets = settlements
    .filter((s) => s.date <= asOfDate && !isClosed(s.date))
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((s) => s.net_settlement);

  return evaluateRevenueTrendFromDailyNets(openNets, policy.underwriting);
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
  trendGate?: RevenueTrendGateResult;
}): {
  eligible: boolean;
  declineReason?: 'short_history' | 'high_risk_band' | 'fraud_hold' | 'declining_revenue_trend';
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
    trendGate,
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

  if (trendGate?.action === 'decline') {
    return {
      eligible: false,
      declineReason: 'declining_revenue_trend',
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

  const coverMultiplier = trendGate?.action === 'step_down' ? trendGate.cover_multiplier : 1;
  const coverDays = policy.bands[band].cover_days * coverMultiplier;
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
      band === 'D' ||
      finalLimit > policy.limits.tier2_cap ||
      fraudScore >= policy.fraud.cap_threshold ||
      trendGate?.action === 'step_down',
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
