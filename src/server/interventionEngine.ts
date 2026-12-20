import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { CreditLine, InterventionEstimate, PolicyConfig, StressEvent } from '../shared/types.ts';
import { computeDailyRepaymentStep } from './ledgerEngine.ts';
import { loadDefaultPolicyYaml, parsePolicyYaml } from './policyEngine.ts';

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface CounterfactualOutcome {
  recoveryRate: number;
  survived: boolean;
  netCollectedPaise: number;
}

function simulateSingleInterventionPath(params: {
  action: 'none' | 'holiday' | 'restructure';
  regime: StressEvent['regime'];
  baselineDailyPaise: number;
  exposurePaise: number;
  apr: number;
  shareRate: number;
  maxTenureDays: number;
  pd: number;
  policy: PolicyConfig;
  moralHazardFactor: number;
  noises: number[];
  shockDuration: number;
}): CounterfactualOutcome {
  const {
    action,
    regime,
    baselineDailyPaise,
    exposurePaise,
    apr,
    shareRate,
    maxTenureDays,
    pd,
    policy,
    moralHazardFactor,
    noises,
    shockDuration,
  } = params;

  const horizon = 90;
  const holidayDays = action === 'holiday' ? 5 : 0;
  const tenureDays = action === 'restructure' ? Math.min(180, maxTenureDays + 30) : maxTenureDays;

  let principal = Math.max(10000, exposurePaise);
  let accruedInterest = 0;
  let arrears = 0;
  let collectedTotal = 0;
  let cashBuffer = Math.round(baselineDailyPaise * 2.2);
  let consecZero = 0;
  let arrearsDays = 0;
  let defaulted = false;

  // Moral hazard slightly lowers effort/retention after a pause if configured
  const postHolidayMultiplier = action === 'holiday' ? 1 - moralHazardFactor : 1.0;

  for (let day = 0; day < horizon; day++) {
    if (principal + accruedInterest <= 0) break;

    let regimeScale = 1.0;
    if (regime === 'temporary_shock') {
      regimeScale = day < shockDuration ? 0.32 : Math.min(1.0, 0.55 + (day - shockDuration) * 0.08);
    } else if (regime === 'structural_decline') {
      // Structural decline stays permanently depressed (0.50..0.64), testing why holiday only defers vs restructure permanently eases floor
      regimeScale = Math.max(0.42, 0.62 - day * 0.0012);
    } else if (regime === 'planned_closure') {
      regimeScale = day < 4 ? 0 : 0.98;
    } else {
      regimeScale = Math.max(0.45, 0.95 - pd * 0.8);
    }

    const dailyNoise = noises[day] ?? 1;
    const netSettlement = Math.max(
      0,
      Math.round(baselineDailyPaise * regimeScale * postHolidayMultiplier * dailyNoise)
    );
    const inHoliday = day < holidayDays;

    const step = computeDailyRepaymentStep({
      outstandingPrincipal: principal,
      accruedInterest,
      arrears,
      apr,
      bandShare: shareRate,
      daysRemaining: Math.max(1, tenureDays - day),
      lineStatus: inHoliday ? 'holiday' : 'active',
      netSettlement,
      policy,
      collectionMode: 'deduct_at_source',
    });

    principal = step.newPrincipal;
    accruedInterest = step.newAccruedInterest;
    arrears = step.newArrears;
    collectedTotal += step.collected;

    // Merchant working-capital survival model: operating expenses absorb 72% of sales; debt burden comes from remaining 28%
    const opCost = Math.round(baselineDailyPaise * 0.68);
    cashBuffer += netSettlement - opCost - step.collected;

    if (cashBuffer < 0 && step.shortfallToArrears > 0) {
      consecZero += 1;
      arrearsDays += 1;
    } else if (step.collected > 0) {
      consecZero = 0;
    }
    if (step.shortfallToArrears > 0) arrearsDays += 1;

    // Unified default rule across all arms: 8 arrears days OR 5 consecutive shortfall stress days OR depleted cash buffer < -3d baseline
    if (arrearsDays >= 8 || consecZero >= 5 || cashBuffer < -baselineDailyPaise * 3) {
      defaulted = true;
      break;
    }
  }

  // Remaining distressed recovery at salvage rate if defaulted, or full remaining schedule value if survived
  const residualRecovered = defaulted ? Math.round((exposurePaise - collectedTotal) * 0.25) : Math.max(0, principal * 0.92);
  const totalRecovered = Math.min(exposurePaise * 1.15, collectedTotal + Math.max(0, residualRecovered));

  return {
    recoveryRate: totalRecovered / Math.max(1, exposurePaise),
    survived: !defaulted,
    netCollectedPaise: totalRecovered,
  };
}

export interface InterventionLookupRow {
  regime: StressEvent['regime'];
  action: 'none' | 'holiday' | 'restructure';
  n: number;
  mean_recovery_pct: number;
  mean_survival_pct: number;
  mean_uplift_bps: number;
  ci_low_bps: number;
  ci_high_bps: number;
}

export interface InterventionModelArtifact {
  version: number;
  data_hash: string;
  moral_hazard_factor: number;
  n_per_regime: number;
  regimes: InterventionLookupRow[];
  generated_at: string;
}

const DEFAULT_INTERVENTION_ARTIFACT = path.resolve(process.cwd(), 'models', 'intervention_v1.json');

export function evaluatePairedRegimeCounterfactuals(params: {
  regime: StressEvent['regime'];
  baselineDailyPaise: number;
  exposurePaise: number;
  apr: number;
  shareRate: number;
  maxTenureDays: number;
  pd: number;
  policy: PolicyConfig;
  seed?: number;
  nPaths?: number;
  moralHazardFactor?: number;
}) {
  const {
    regime,
    baselineDailyPaise,
    exposurePaise,
    apr,
    shareRate,
    maxTenureDays,
    pd,
    policy,
    seed = 202612,
    nPaths = 48,
    moralHazardFactor = 0.04,
  } = params;

  const rng = mulberry32(seed);
  const actions: Array<'none' | 'holiday' | 'restructure'> = ['none', 'holiday', 'restructure'];
  const byAction: Record<'none' | 'holiday' | 'restructure', CounterfactualOutcome[]> = {
    none: [],
    holiday: [],
    restructure: [],
  };

  for (let i = 0; i < nPaths; i++) {
    const noises = Array.from({ length: 90 }, () => 0.72 + rng() * 0.56);
    const shockDuration = 4 + Math.floor(rng() * 5);
    const pathExposure = Math.max(50000, Math.round(exposurePaise * (0.85 + rng() * 0.3)));
    for (const action of actions) {
      byAction[action].push(
        simulateSingleInterventionPath({
          action,
          regime,
          baselineDailyPaise,
          exposurePaise: pathExposure,
          apr,
          shareRate,
          maxTenureDays,
          pd,
          policy,
          moralHazardFactor,
          noises,
          shockDuration,
        })
      );
    }
  }

  const noneRecs = byAction.none.map((o) => o.recoveryRate);
  const noneMeanRec = noneRecs.reduce((a, b) => a + b, 0) / nPaths;

  return actions.map((action) => {
    const rows = byAction[action];
    const meanRec = rows.reduce((a, o) => a + o.recoveryRate, 0) / nPaths;
    const meanSurv = rows.filter((o) => o.survived).length / nPaths;
    const diffs = rows.map((o, idx) => o.recoveryRate - noneRecs[idx]);

    // Bootstrap 90% CI over paired path differences
    const bootMeans: number[] = [];
    const bootRng = mulberry32(seed + action.length * 13);
    for (let b = 0; b < 120; b++) {
      let s = 0;
      for (let i = 0; i < nPaths; i++) {
        s += diffs[Math.floor(bootRng() * nPaths)];
      }
      bootMeans.push(s / nPaths);
    }
    bootMeans.sort((a, b) => a - b);
    const ciLowDiff = bootMeans[Math.floor(0.05 * bootMeans.length)];
    const ciHighDiff = bootMeans[Math.floor(0.95 * bootMeans.length)];

    return {
      action,
      n: nPaths,
      meanRecoveryPct: Number((meanRec * 100).toFixed(1)),
      meanSurvivalPct: Number((meanSurv * 100).toFixed(1)),
      meanDiff: meanRec - noneMeanRec,
      ciLowDiff,
      ciHighDiff,
    };
  });
}

export function loadOrTrainInterventionArtifact(
  policy?: PolicyConfig,
  artifactPath = DEFAULT_INTERVENTION_ARTIFACT
): InterventionModelArtifact {
  const pol = policy ?? parsePolicyYaml(loadDefaultPolicyYaml());
  const regimeList: StressEvent['regime'][] = ['temporary_shock', 'structural_decline', 'normal', 'planned_closure'];
  const rows: InterventionLookupRow[] = [];

  try {
    if (fs.existsSync(artifactPath)) {
      const parsed = JSON.parse(fs.readFileSync(artifactPath, 'utf-8')) as InterventionModelArtifact;
      if (parsed?.version === 1 && Array.isArray(parsed.regimes) && parsed.regimes.length >= 4) {
        return parsed;
      }
    }
  } catch {
    // Fall through to build artifact
  }

  for (let rIdx = 0; rIdx < regimeList.length; rIdx++) {
    const regime = regimeList[rIdx];
    const stats = evaluatePairedRegimeCounterfactuals({
      regime,
      baselineDailyPaise: 420000,
      exposurePaise: 3200000,
      apr: 0.24,
      shareRate: 0.15,
      maxTenureDays: pol.repayment.max_tenure_days,
      pd: regime === 'structural_decline' ? 0.12 : 0.05,
      policy: pol,
      seed: 9100 + rIdx * 37,
      nPaths: 48,
      moralHazardFactor: 0.04,
    });
    for (const s of stats) {
      rows.push({
        regime,
        action: s.action,
        n: s.n,
        mean_recovery_pct: s.meanRecoveryPct,
        mean_survival_pct: s.meanSurvivalPct,
        mean_uplift_bps: Math.round(s.meanDiff * 10000),
        ci_low_bps: Math.round(s.ciLowDiff * 10000),
        ci_high_bps: Math.round(s.ciHighDiff * 10000),
      });
    }
  }

  const dataHash = crypto.createHash('sha256').update(JSON.stringify(rows)).digest('hex').slice(0, 16);
  const artifact: InterventionModelArtifact = {
    version: 1,
    data_hash: dataHash,
    moral_hazard_factor: 0.04,
    n_per_regime: 48,
    regimes: rows,
    generated_at: new Date().toISOString(),
  };

  try {
    const dir = path.dirname(artifactPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmp = `${artifactPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(artifact, null, 2), 'utf-8');
    fs.renameSync(tmp, artifactPath);
  } catch {
    // Ignore read-only disk errors
  }

  return artifact;
}

/**
 * WP3 Counterfactual Intervention-Benefit Estimator:
 * Runs paired counterfactual Monte Carlo paths using `computeDailyRepaymentStep` conditioned
 * on the observed merchant stress regime, PD, balance, holiday interest accrual & moral hazard,
 * returning mean recovery %, survival %, net INR uplift, and 90% paired bootstrap CI bounds.
 */
export function estimateInterventionBenefits(params: {
  line: CreditLine;
  stress: StressEvent;
  pd: number;
  policy?: PolicyConfig;
  moralHazardFactor?: number;
}): InterventionEstimate[] {
  const { line, stress, pd, policy, moralHazardFactor = 0.04 } = params;
  const pol = policy ?? parsePolicyYaml(loadDefaultPolicyYaml());
  const exposurePaise = Math.max(100000, line.outstanding_principal + line.accrued_interest);
  const exposureInr = Math.round(exposurePaise / 100);
  const baselineDaily = Math.max(150000, stress.signals_json.baseline_wd || 350000);

  // Ensure persisted intervention lookup artifact exists for auditability
  loadOrTrainInterventionArtifact(pol);

  const seed = Math.abs(
    `${line.id}:${stress.as_of}:${stress.regime}`.split('').reduce((a, c) => (a * 31 + c.charCodeAt(0)) | 0, 7)
  );
  const simulated = evaluatePairedRegimeCounterfactuals({
    regime: stress.regime,
    baselineDailyPaise: baselineDaily,
    exposurePaise,
    apr: line.apr,
    shareRate: line.share_rate,
    maxTenureDays: line.max_tenure_days,
    pd,
    policy: pol,
    seed,
    nPaths: 36,
    moralHazardFactor,
  });

  return simulated.map((s) => {
    const netBenefit = s.action === 'none' ? 0 : Math.round(s.meanDiff * exposureInr);
    const ciLow = s.action === 'none' ? 0 : Math.round(s.ciLowDiff * exposureInr);
    const ciHigh = s.action === 'none' ? 0 : Math.round(s.ciHighDiff * exposureInr);
    let rationale = 'Maintain current adaptive deduction schedule across paired counterfactual paths.';
    if (s.action === 'holiday') {
      rationale =
        stress.regime === 'temporary_shock'
          ? `Paired simulation (${s.n} paths): 5d pause prevents working-capital exhaustion (+₹${netBenefit}, 90% CI [₹${ciLow}, ₹${ciHigh}]).`
          : `Paired simulation (${s.n} paths): under ${stress.regime}, temporary pause only defers floor pressure without lowering long-term burden.`;
    } else if (s.action === 'restructure') {
      rationale =
        stress.regime === 'structural_decline'
          ? `Paired simulation (${s.n} paths): +30d tenure extension lowers daily floor under structural decline (+₹${netBenefit}, 90% CI [₹${ciLow}, ₹${ciHigh}]).`
          : `Paired simulation (${s.n} paths): extends tenure cap (+30d) to permanently lower minimum daily floor; requires lender review.`;
    }

    return {
      action: s.action,
      expected_lender_recovery_pct: s.meanRecoveryPct,
      expected_merchant_survival_pct: s.meanSurvivalPct,
      expected_net_benefit_inr: netBenefit,
      ci_low_inr: ciLow,
      ci_high_inr: ciHigh,
      n_paired_paths: s.n,
      rationale,
    };
  });
}
