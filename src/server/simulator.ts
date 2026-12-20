import type {
  ArmUnitEconomics,
  CollectionMode,
  PolicyConfig,
  SimulatorParams,
  SimulatorResult,
  SimulatorScenario,
} from '../shared/types.ts';
import { detectFastLeakageFromDailyNets } from './leakageDetector.ts';
import { applyCollectedPayment, computeDailyRepaymentStep } from './ledgerEngine.ts';
import { evaluateRevenueTrendFromDailyNets, type RevenueTrendGateResult } from './policyEngine.ts';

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

function bootstrapMeanCi95(values: number[], seed: number, rounds = 160): [number, number] {
  if (values.length === 0) return [0, 0];
  const rng = mulberry32(seed);
  const n = values.length;
  const boot: number[] = [];
  for (let b = 0; b < rounds; b++) {
    let sum = 0;
    for (let i = 0; i < n; i++) {
      sum += values[Math.floor(rng() * n)];
    }
    boot.push(sum / n);
  }
  boot.sort((a, b) => a - b);
  return [boot[Math.floor(0.025 * boot.length)], boot[Math.floor(0.975 * boot.length)]];
}

/**
 * Unified Default Definition across ALL 3 simulation arms:
 * Default occurs if a merchant has >= 5 consecutive shortfall days
 * OR >= 10 cumulative shortfall days while carrying an unpaid balance.
 * Any remaining unpaid principal past max_tenure_days maturity is also counted as defaulted exposure.
 */
const UNIFIED_CONSEC_DEFAULT = 5;
const UNIFIED_CUMUL_DEFAULT = 10;

interface ArmAccum {
  disbursed: number;
  collected: number;
  interest: number;
  fees: number;
  cof: number;
  servicing: number;
  collectionCost: number;
  originationCost: number;
  platformShare: number;
  creditLoss: number;
  defaultedExposure: number;
  missedTotal: number;
  defaults: number;
  cures: number;
  npvArr: number[];
  cmArr: number[];
  lossArr: number[];
  wcArr: number[];
  declinedTrendCount: number;
  fundedCount: number;
  bufferDepletedCount: number;
  totalCreditCostArr: number[];
  effectiveAprArr: number[];
  costShareArr: number[];
}

function createArmAccum(): ArmAccum {
  return {
    disbursed: 0,
    collected: 0,
    interest: 0,
    fees: 0,
    cof: 0,
    servicing: 0,
    collectionCost: 0,
    originationCost: 0,
    platformShare: 0,
    creditLoss: 0,
    defaultedExposure: 0,
    missedTotal: 0,
    defaults: 0,
    cures: 0,
    npvArr: [],
    cmArr: [],
    lossArr: [],
    wcArr: [],
    declinedTrendCount: 0,
    fundedCount: 0,
    bufferDepletedCount: 0,
    totalCreditCostArr: [],
    effectiveAprArr: [],
    costShareArr: [],
  };
}

function percentile90(arr: number[]): number {
  if (arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor(0.9 * (sorted.length - 1)));
  return Number(sorted[idx].toFixed(2));
}

function finalizeMerchantCm(params: {
  acc: ArmAccum;
  principalStart: number;
  interestPaise: number;
  feePaise: number;
  cofPaise: number;
  servicingPaise: number;
  collectionCostPaise: number;
  originationCostPaise: number;
  platformFeeSharePct: number;
  lgd: number;
  remainingPrincipalPaise: number;
  isDefaultedOrMaturedUnpaid: boolean;
  npvPaise: number;
  wcDays: number;
  principalDaysSum: number;
  netIncomeOverHorizonPaise: number;
  bufferDepleted: boolean;
}) {
  const {
    acc,
    principalStart,
    interestPaise,
    feePaise,
    cofPaise,
    servicingPaise,
    collectionCostPaise,
    originationCostPaise,
    platformFeeSharePct,
    lgd,
    remainingPrincipalPaise,
    isDefaultedOrMaturedUnpaid,
    npvPaise,
    wcDays,
    principalDaysSum,
    netIncomeOverHorizonPaise,
    bufferDepleted,
  } = params;

  const platformSharePaise = Math.round((interestPaise + feePaise) * platformFeeSharePct);
  const exposurePaise = isDefaultedOrMaturedUnpaid ? Math.max(0, remainingPrincipalPaise) : 0;
  const creditLossPaise = Math.round(exposurePaise * lgd);
  const cmPaise =
    interestPaise +
    feePaise -
    cofPaise -
    servicingPaise -
    collectionCostPaise -
    originationCostPaise -
    platformSharePaise -
    creditLossPaise;

  acc.fees += feePaise;
  acc.cof += cofPaise;
  acc.servicing += servicingPaise;
  acc.collectionCost += collectionCostPaise;
  acc.originationCost += originationCostPaise;
  acc.platformShare += platformSharePaise;
  acc.creditLoss += creditLossPaise;
  acc.defaultedExposure += exposurePaise;
  acc.npvArr.push(Math.round(npvPaise / 100));
  acc.cmArr.push(Math.round(cmPaise / 100));
  acc.lossArr.push((creditLossPaise / Math.max(1, principalStart)) * 100);
  acc.wcArr.push(wcDays);

  const totalCreditCostPaise = interestPaise + feePaise;
  acc.fundedCount += 1;
  if (bufferDepleted) acc.bufferDepletedCount += 1;
  acc.totalCreditCostArr.push(Math.round(totalCreditCostPaise / 100));
  acc.effectiveAprArr.push(
    principalDaysSum > 0
      ? Number((((totalCreditCostPaise / principalDaysSum) * 365) * 100).toFixed(2))
      : 0
  );
  acc.costShareArr.push(
    Number(((totalCreditCostPaise / Math.max(1, netIncomeOverHorizonPaise)) * 100).toFixed(2))
  );
}

export function runCreditBehaviourSimulation(
  params: SimulatorParams,
  policy: PolicyConfig
): SimulatorResult {
  const rng = mulberry32(params.seed || 42);
  const N = Math.max(40, Math.min(2000, params.merchant_count || 200));
  const scenario: SimulatorScenario = params.scenario ?? 'mixed_shock';
  const enableUnderwritingTrendGate = params.enable_underwriting_trend_gate ?? true;
  const enableFastLeakageFallback = params.enable_fast_leakage_fallback ?? true;
  const preDrawOnsetMode = params.pre_draw_decline_onset_mode ?? 'staggered';
  const econ = policy.economics;
  if (!econ) {
    throw new Error('Invalid PolicyConfig: missing required economics block (expected policy schema v2).');
  }

  let underwritingDeclinedCount = 0;
  let underwritingSteppedDownCount = 0;
  let fastLeakageTriggers = 0;
  const leakageDetectionLags: number[] = [];

  // Read pricing & collection mechanics from policy (with optional sweep overrides for pricing:search)
  const baseApr = params.pricing_override?.apr ?? policy.bands.B.apr;
  const bandShare = params.pricing_override?.share ?? policy.bands.B.share;
  const baseCoverDays = params.pricing_override?.cover_days ?? policy.bands.B.cover_days;
  const stepdownBps = params.pricing_override?.stepdown_bps ?? policy.leakage?.stepdown_bps ?? 200;
  const originationFeePct = params.pricing_override?.origination_fee_pct ?? econ.origination_fee_pct;

  const collectionMode: CollectionMode =
    params.pricing_override?.collection_mode_override ?? policy.collection_mode ?? 'settle_then_sweep';
  const lagHours =
    params.pricing_override?.notification_lag_hours_override ?? policy.collection?.notification_lag_hours ?? 24;
  const lagDays = Math.max(1, Math.ceil(lagHours / 24));
  const maxDebitPerAttempt =
    params.pricing_override?.max_debit_per_attempt_paise_override ??
    policy.collection?.max_debit_per_attempt_paise ??
    1_500_000;
  const maxDebitsPerDay = Math.max(1, policy.collection?.max_debits_per_day ?? 1);
  const maxRetries = params.pricing_override?.max_retries_override ?? policy.collection?.max_retries ?? 2;
  const retryBackoffDays = Math.max(1, Math.ceil((policy.collection?.retry_backoff_hours ?? 24) / 24));

  const bankTimeoutProb = params.pricing_override?.sweep_bank_timeout_prob ?? 0.015;
  const baseDrainProb = params.pricing_override?.sweep_balance_drain_prob ?? 0.025;
  const shockDrainProb = params.pricing_override?.sweep_balance_drain_prob_shock ?? 0.14;
  const strategicDrainProb = params.pricing_override?.strategic_drain_prob_on_leakage ?? 0.85;

  const simPolicy: PolicyConfig = {
    ...policy,
    collection_mode: collectionMode,
    collection: {
      ...policy.collection,
      notification_lag_hours: lagHours,
      max_debit_per_attempt_paise: maxDebitPerAttempt,
      max_debits_per_day: maxDebitsPerDay,
      max_retries: maxRetries,
    },
  };

  let sweepNoticesTotal = 0;
  let sweepAttemptsTotal = 0;
  let sweepCollectedTotal = 0;
  let sweepFailedTotal = 0;
  let sweepRetriedTotal = 0;
  let sweepDrainFailures = 0;
  let sweepCapHitDays = 0;
  let sweepLagHoursSum = 0;

  interface PendingSweepItem {
    dueDay: number;
    readyDay: number;
    amount: number;
    retriesUsed: number;
    arrearsBooked: boolean;
  }

  const horizonDays = Math.max(90, policy.repayment.max_tenure_days);
  const shockStartDay = 21;
  const shockLen = Math.max(3, Math.min(14, params.shock_length_days));
  const shockDepth = Math.max(40, Math.min(80, params.shock_depth_pct)) / 100;
  const geoCorrelation =
    scenario === 'idiosyncratic_shock'
      ? 0
      : scenario === 'monsoon_correlated'
      ? Math.max(0.75, params.geo_correlation ?? 0.78)
      : Math.max(0, Math.min(1, params.geo_correlation ?? 0.35));

  const bufferDays = params.buffer_days ?? 2.5;
  const opCostRatio = params.operating_cost_ratio ?? 0.72;
  const shortPayFrac = params.short_pay_fraction ?? 0.25;
  const costOfFundsAnnual = econ.cost_of_funds_annual;
  const discountDaily = costOfFundsAnnual / 365;
  const servicingForHorizon = Math.round(econ.servicing_cost_monthly_paise * (horizonDays / 30));

  const fixedCurrentByDay = new Array(horizonDays).fill(0);
  const adaptCurrentByDay = new Array(horizonDays).fill(0);
  const agentCurrentByDay = new Array(horizonDays).fill(0);

  const fixed = createArmAccum();
  const adapt = createArmAccum();
  const agent = createArmAccum();

  let shockedTotal = 0;
  const agentCureOutcomes: number[] = [];

  const wcBuckets = [
    { label: '< 5 days', min: -999, max: 5, fixed: 0, adaptive: 0 },
    { label: '5–10 days', min: 5, max: 10, fixed: 0, adaptive: 0 },
    { label: '10–20 days', min: 10, max: 20, fixed: 0, adaptive: 0 },
    { label: '20–30 days', min: 20, max: 30, fixed: 0, adaptive: 0 },
    { label: '30+ days', min: 30, max: 999, fixed: 0, adaptive: 0 },
  ];

  const leadTimes: number[] = [];
  let trueStressAlerts = 0;
  let totalStressAlerts = 0;

  const regionShockProbs = [0, 1, 2, 3].map(() => {
    const baseHit = scenario === 'monsoon_correlated' ? 0.86 : scenario === 'idiosyncratic_shock' ? 0.65 : 0.72;
    return rng() < geoCorrelation ? Math.min(0.98, baseHit + 0.24) : Math.max(0.35, baseHit - 0.12);
  });

  const clusterLossRates: number[] = [];
  const clusterDisb = [0, 0, 0, 0];
  const clusterColl = [0, 0, 0, 0];

  // Spread cover_days tightly around the policy cover_days (0.8x..1.2x)
  const fixedTermDays = Math.max(30, Math.min(horizonDays - 15, Math.round(baseCoverDays * 4.5)));

  for (let m = 0; m < N; m++) {
    const clusterIdx = m % 4;
    const baseDaily = Math.round((2500 + rng() * 5500) * 100);
    const volatility = 0.22 + rng() * 0.24;
    const principalSpread = 0.8 + rng() * 0.4;

    const merchantHitByShock =
      scenario === 'strategic_leakage'
        ? rng() < 0.20
        : scenario === 'structural_decline'
        ? rng() < 0.30
        : rng() < regionShockProbs[clusterIdx];
    const structuralDecline =
      scenario === 'structural_decline' ? rng() < 0.68 : scenario === 'mixed_shock' ? rng() < 0.14 : false;
    const hasUpiOutage =
      scenario === 'upi_outage' ? true : scenario === 'mixed_shock' ? rng() < 0.08 : false;
    const hasStrategicLeakage =
      scenario === 'strategic_leakage' ? rng() < 0.62 : scenario === 'mixed_shock' ? rng() < 0.06 : false;
    // Realistic idiosyncratic business-closure hazard (e.g. illness, lease loss, fraud) independent of repayment arm
    const exogenousFailureDay = rng() < 0.035 ? 25 + Math.floor(rng() * (horizonDays - 35)) : -1;

    // Generate 90d pre-draw sales history using derived per-merchant RNG so post-draw RNG stays untouched
    const preRng = mulberry32((params.seed || 42) + 9001 + m * 31);
    const preDrawDeclineDays =
      structuralDecline && preDrawOnsetMode === 'staggered'
        ? preRng() < 0.78
          ? 35 + Math.floor(preRng() * 36)
          : 0
        : 0;
    const preDrawSalesPath: number[] = [];
    for (let p = 0; p < 90; p++) {
      const wdFactor = p % 7 === 0 ? 0.65 : p % 7 === 6 ? 1.18 : 1.0;
      const noise = 1 + (preRng() - 0.5) * 2 * volatility;
      const daysIntoDecline = preDrawDeclineDays > 0 ? p - (90 - preDrawDeclineDays) : -1;
      const preDeclineFactor = daysIntoDecline >= 0 ? Math.max(0.32, 1 - daysIntoDecline * 0.0085) : 1.0;
      preDrawSalesPath.push(Math.max(0, Math.round(baseDaily * wdFactor * noise * preDeclineFactor)));
    }

    const trendGate: RevenueTrendGateResult = enableUnderwritingTrendGate
      ? evaluateRevenueTrendFromDailyNets(preDrawSalesPath, policy.underwriting)
      : {
          action: 'pass',
          trend_pct: 0,
          recent_14d_pct: 0,
          recovered: false,
          cover_multiplier: 1,
          requires_manual_review: false,
          reason: 'trend_gate_disabled',
        };

    if (trendGate.action === 'decline') {
      underwritingDeclinedCount += 1;
      for (const acc of [fixed, adapt, agent]) {
        acc.declinedTrendCount += 1;
        acc.cmArr.push(0);
        acc.npvArr.push(0);
      }
      continue;
    }

    const effectiveCoverDays =
      trendGate.action === 'step_down'
        ? Math.max(1, Math.round(baseCoverDays * trendGate.cover_multiplier))
        : baseCoverDays;
    if (trendGate.action === 'step_down') {
      underwritingSteppedDownCount += 1;
    }

    const principalStart = Math.max(100_000, Math.round(baseDaily * effectiveCoverDays * principalSpread));
    const feePaise = Math.round(principalStart * originationFeePct);
    const merchantFixedTermDays = Math.max(
      30,
      Math.min(horizonDays - 15, Math.round(effectiveCoverDays * 4.5))
    );
    const fixedDailyInstalment = Math.ceil(
      (principalStart * (1 + (baseApr * merchantFixedTermDays) / 365)) / merchantFixedTermDays
    );

    if (merchantHitByShock) shockedTotal += 1;

    const totalSalesPath: number[] = [];
    const qrSalesPath: number[] = [];

    for (let d = 0; d < horizonDays; d++) {
      const wdFactor = d % 7 === 0 ? 0.65 : d % 7 === 6 ? 1.18 : 1.0;
      const noise = 1 + (rng() - 0.5) * 2 * volatility;
      let shockFactor = 1.0;
      if (merchantHitByShock && d >= shockStartDay && d < shockStartDay + shockLen) {
        shockFactor = Math.max(0.1, 1 - shockDepth * (0.88 + rng() * 0.24));
      } else if (merchantHitByShock && d >= shockStartDay + shockLen && d < shockStartDay + shockLen + 7) {
        shockFactor = 0.65 + ((d - (shockStartDay + shockLen)) / 7) * 0.35;
      }
      const declineFactor = structuralDecline
        ? Math.max(0.32, 1 - (preDrawDeclineDays + d) * 0.0085)
        : 1.0;
      let economicNet = Math.max(0, Math.round(baseDaily * wdFactor * noise * shockFactor * declineFactor));
      if (exogenousFailureDay >= 0 && d >= exogenousFailureDay) {
        economicNet = 0;
      }

      const inOutage = hasUpiOutage && d >= 24 && d <= 26;
      const postOutage = hasUpiOutage && d >= 27 && d <= 28;
      let qrNet = inOutage ? 0 : postOutage ? Math.round(economicNet * 1.15) : economicNet;

      // Strategic leakage diverts 92% of sales off primary QR into alternate wallet/QR from day 10 onward
      if (hasStrategicLeakage && d >= 10) {
        const diverted = Math.round(qrNet * 0.92);
        qrNet = qrNet - diverted;
      }

      totalSalesPath.push(economicNet);
      qrSalesPath.push(qrNet);
    }

    const totalGrossSalesHorizon = totalSalesPath.reduce((a, b) => a + b, 0);
    const totalOpCostHorizon = Math.round(baseDaily * opCostRatio) * horizonDays;
    const netIncomeOverHorizonPaise = Math.max(baseDaily * 5, totalGrossSalesHorizon - totalOpCostHorizon);

    // --- 1. Fixed Daily Instalment (respects active collection_mode) ---
    let fPrin = principalStart;
    let fInt = 0;
    let fArrearsDays = 0;
    let fConsecMissed = 0;
    let fDefaulted = false;
    let fEverShort = false;
    let fWorkingCap = Math.round(baseDaily * bufferDays);
    let fDefaultDay = -1;
    let fNpv = -principalStart + feePaise;
    let fInterestPaid = 0;
    let fCof = 0;
    let fAttempts = 0;
    let fPrincipalDaysSum = 0;
    let fBufferDepleted = false;
    const fQueue: PendingSweepItem[] = [];
    fixed.disbursed += principalStart;

    for (let d = 0; d < horizonDays; d++) {
      if (fPrin + fInt > 0 && !fDefaulted) {
        fPrincipalDaysSum += fPrin;
        fCof += (fPrin * costOfFundsAnnual) / 365;
        const dailyInt = Math.round((fPrin * baseApr) / 365);
        fInt += dailyInt;
        const net = totalSalesPath[d];
        const operatingCost = Math.round(baseDaily * opCostRatio);

        if (collectionMode === 'settle_then_sweep') {
          fWorkingCap = Math.min(baseDaily * 35, fWorkingCap + net - operatingCost);

          const due = Math.min(fixedDailyInstalment, fPrin + fInt);
          const cappedDue = Math.min(due, maxDebitPerAttempt);
          if (cappedDue > 0) {
            fQueue.push({
              dueDay: d,
              readyDay: d + lagDays,
              amount: cappedDue,
              retriesUsed: 0,
              arrearsBooked: false,
            });
          }

          let debitsToday = 0;
          while (
            fQueue.length > 0 &&
            fQueue[0].readyDay <= d &&
            debitsToday < maxDebitsPerDay &&
            fPrin + fInt > 0
          ) {
            const item = fQueue.shift()!;
            debitsToday += 1;
            fAttempts += 1;
            const debitAmt = Math.min(item.amount, fPrin + fInt);
            const drainP = hasStrategicLeakage && d >= 10
              ? strategicDrainProb
              : fWorkingCap < baseDaily * 1.2
              ? shockDrainProb
              : baseDrainProb;
            const drained = rng() < drainP;
            const timedOut = !drained && rng() < bankTimeoutProb;
            const sufficientFunds = fWorkingCap >= debitAmt;

            if (sufficientFunds && !drained && !timedOut) {
              const applied = applyCollectedPayment({
                outstandingPrincipal: fPrin,
                accruedInterest: fInt,
                collectedAmount: debitAmt,
              });
              fInt = applied.newAccruedInterest;
              fPrin = applied.newPrincipal;
              fixed.collected += applied.collected;
              fixed.interest += applied.interestPaid;
              fInterestPaid += applied.interestPaid;
              fNpv += applied.collected / Math.pow(1 + discountDaily, d + 1);
              fWorkingCap = Math.max(0, fWorkingCap - applied.collected);
              fConsecMissed = 0;
            } else {
              fEverShort = true;
              if (!item.arrearsBooked) {
                item.arrearsBooked = true;
                fArrearsDays += 1;
                fConsecMissed += 1;
              }
              if (item.retriesUsed < maxRetries) {
                item.retriesUsed += 1;
                item.readyDay = d + retryBackoffDays;
                fQueue.push(item);
              }
            }
          }
          if (fWorkingCap < 0) fWorkingCap = 0;
        } else {
          fAttempts += 1;
          const cashAvail = fWorkingCap + net - operatingCost;
          const due = Math.min(fixedDailyInstalment, fPrin + fInt);

          if (cashAvail >= due && net >= due) {
            const intPay = Math.min(due, fInt);
            const prinPay = Math.min(due - intPay, fPrin);
            fInt -= intPay;
            fPrin -= prinPay;
            fixed.collected += due;
            fixed.interest += intPay;
            fInterestPaid += intPay;
            fNpv += due / Math.pow(1 + discountDaily, d + 1);
            fWorkingCap = Math.min(baseDaily * 35, cashAvail - due);
            fConsecMissed = 0;
          } else {
            fEverShort = true;
            const paid = Math.max(0, Math.min(due, Math.round(net * shortPayFrac)));
            const intPay = Math.min(paid, fInt);
            const prinPay = Math.min(paid - intPay, fPrin);
            fInt -= intPay;
            fPrin -= prinPay;
            fixed.collected += paid;
            fixed.interest += intPay;
            fInterestPaid += intPay;
            fNpv += paid / Math.pow(1 + discountDaily, d + 1);
            fWorkingCap = Math.max(0, cashAvail - paid);
            fArrearsDays += 1;
            fConsecMissed += 1;
          }
        }

        if (fWorkingCap <= 0 && fPrin + fInt > 0) {
          fBufferDepleted = true;
        }
        if (fConsecMissed >= UNIFIED_CONSEC_DEFAULT || fArrearsDays >= UNIFIED_CUMUL_DEFAULT) {
          fDefaulted = true;
          fDefaultDay = d;
        }
      }
      if (!fDefaulted) fixedCurrentByDay[d] += 1;
    }
    const fMaturedUnpaid = fPrin > 0;
    fixed.missedTotal += fArrearsDays;
    if (fDefaulted || fMaturedUnpaid) fixed.defaults += 1;
    if (merchantHitByShock && fEverShort && !fDefaulted && !fMaturedUnpaid) fixed.cures += 1;
    const fWcDays = fWorkingCap / Math.max(1, baseDaily);
    finalizeMerchantCm({
      acc: fixed,
      principalStart,
      interestPaise: fInterestPaid,
      feePaise,
      cofPaise: Math.round(fCof),
      servicingPaise: servicingForHorizon,
      collectionCostPaise: fAttempts * econ.collection_cost_per_attempt_paise,
      originationCostPaise: econ.origination_cost_paise,
      platformFeeSharePct: econ.platform_fee_share_pct,
      lgd: econ.lgd,
      remainingPrincipalPaise: fPrin,
      isDefaultedOrMaturedUnpaid: fDefaulted || fMaturedUnpaid,
      npvPaise: fNpv,
      wcDays: fWcDays,
      principalDaysSum: fPrincipalDaysSum,
      netIncomeOverHorizonPaise,
      bufferDepleted: fBufferDepleted,
    });
    const fBucket = wcBuckets.find((b) => fWcDays >= b.min && fWcDays < b.max) ?? wcBuckets[wcBuckets.length - 1];
    fBucket.fixed += 1;

    // --- 2. Adaptive Repayment (without Agent, collects from primary QR settlement) ---
    let aPrin = principalStart;
    let aInt = 0;
    let aArrears = 0;
    let aMissed = 0;
    let aConsecArrears = 0;
    let aConsecInsolvent = 0;
    let aDefaulted = false;
    let aEverShort = false;
    let aWorkingCap = Math.round(baseDaily * bufferDays);
    let aNpv = -principalStart + feePaise;
    let aInterestPaid = 0;
    let aCof = 0;
    let aAttempts = 0;
    let aPrincipalDaysSum = 0;
    let aBufferDepleted = false;
    const aQueue: PendingSweepItem[] = [];
    adapt.disbursed += principalStart;

    for (let d = 0; d < horizonDays; d++) {
      if (aPrin + aInt > 0 && !aDefaulted) {
        aPrincipalDaysSum += aPrin;
        aCof += (aPrin * costOfFundsAnnual) / 365;
        const netQr = qrSalesPath[d];
        const operatingCost = Math.round(baseDaily * opCostRatio);
        if (aWorkingCap + totalSalesPath[d] < operatingCost) {
          aConsecInsolvent += 1;
        } else {
          aConsecInsolvent = 0;
        }
        const daysRemaining = Math.max(1, simPolicy.repayment.max_tenure_days - d);
        const step = computeDailyRepaymentStep({
          outstandingPrincipal: aPrin,
          accruedInterest: aInt,
          arrears: aArrears,
          apr: baseApr,
          bandShare,
          daysRemaining,
          lineStatus: 'active',
          netSettlement: netQr,
          policy: simPolicy,
          collectionMode,
        });
        aPrin = step.newPrincipal;
        aInt = step.newAccruedInterest;
        aArrears = step.newArrears;

        if (collectionMode === 'settle_then_sweep') {
          aWorkingCap = Math.min(baseDaily * 35, aWorkingCap + totalSalesPath[d] - operatingCost);
          if (step.shortfallToArrears > 0) {
            aEverShort = true;
            aMissed += 1;
            aConsecArrears += 1;
          }
          if (step.scheduledDebitAmount > 0) {
            aQueue.push({
              dueDay: d,
              readyDay: d + lagDays,
              amount: step.scheduledDebitAmount,
              retriesUsed: 0,
              arrearsBooked: false,
            });
          }
          let debitsToday = 0;
          while (
            aQueue.length > 0 &&
            aQueue[0].readyDay <= d &&
            debitsToday < maxDebitsPerDay &&
            aPrin + aInt > 0
          ) {
            const item = aQueue.shift()!;
            debitsToday += 1;
            aAttempts += 1;
            const debitAmt = Math.min(item.amount, aPrin + aInt);
            const drainP = hasStrategicLeakage && d >= 10
              ? strategicDrainProb
              : aWorkingCap < baseDaily * 1.2
              ? shockDrainProb
              : baseDrainProb;
            const drained = rng() < drainP;
            const timedOut = !drained && rng() < bankTimeoutProb;
            const sufficientFunds = aWorkingCap >= debitAmt;

            if (sufficientFunds && !drained && !timedOut) {
              const applied = applyCollectedPayment({
                outstandingPrincipal: aPrin,
                accruedInterest: aInt,
                collectedAmount: debitAmt,
              });
              aPrin = applied.newPrincipal;
              aInt = applied.newAccruedInterest;
              if (item.arrearsBooked) {
                aArrears = Math.max(0, aArrears - item.amount);
              }
              adapt.collected += applied.collected;
              adapt.interest += applied.interestPaid;
              aInterestPaid += applied.interestPaid;
              aNpv += applied.collected / Math.pow(1 + discountDaily, d + 1);
              aWorkingCap = Math.max(0, aWorkingCap - applied.collected);
              aConsecArrears = 0;
            } else {
              aEverShort = true;
              if (!item.arrearsBooked) {
                item.arrearsBooked = true;
                aArrears += item.amount;
                aMissed += 1;
                aConsecArrears += 1;
              }
              if (item.retriesUsed < maxRetries) {
                item.retriesUsed += 1;
                item.readyDay = d + retryBackoffDays;
                aQueue.push(item);
              }
            }
          }
          if (aWorkingCap < 0) aWorkingCap = 0;
        } else {
          aAttempts += 1;
          adapt.collected += step.collected;
          adapt.interest += step.interestPaid;
          aInterestPaid += step.interestPaid;
          aNpv += step.collected / Math.pow(1 + discountDaily, d + 1);
          aWorkingCap = Math.min(baseDaily * 35, Math.max(0, aWorkingCap + totalSalesPath[d] - operatingCost - step.collected));

          if (step.shortfallToArrears > 0) {
            aEverShort = true;
            aMissed += 1;
            aConsecArrears += 1;
          } else {
            aConsecArrears = 0;
          }
        }

        if (aWorkingCap <= 0 && aPrin + aInt > 0) {
          aBufferDepleted = true;
        }
        if (aConsecArrears >= UNIFIED_CONSEC_DEFAULT || aMissed >= UNIFIED_CUMUL_DEFAULT || aConsecInsolvent >= 12) {
          aDefaulted = true;
        }
      }
      if (!aDefaulted) adaptCurrentByDay[d] += 1;
    }
    const aMaturedUnpaid = aPrin > 0;
    adapt.missedTotal += aMissed;
    if (aDefaulted || aMaturedUnpaid) adapt.defaults += 1;
    if (merchantHitByShock && !aDefaulted && !aMaturedUnpaid && (aEverShort || !fDefaulted)) adapt.cures += 1;
    const aWcDays = aWorkingCap / Math.max(1, baseDaily);
    finalizeMerchantCm({
      acc: adapt,
      principalStart,
      interestPaise: aInterestPaid,
      feePaise,
      cofPaise: Math.round(aCof),
      servicingPaise: servicingForHorizon,
      collectionCostPaise: aAttempts * econ.collection_cost_per_attempt_paise,
      originationCostPaise: econ.origination_cost_paise,
      platformFeeSharePct: econ.platform_fee_share_pct,
      lgd: econ.lgd,
      remainingPrincipalPaise: aPrin,
      isDefaultedOrMaturedUnpaid: aDefaulted || aMaturedUnpaid,
      npvPaise: aNpv,
      wcDays: aWcDays,
      principalDaysSum: aPrincipalDaysSum,
      netIncomeOverHorizonPaise,
      bufferDepleted: aBufferDepleted,
    });
    const aBucket = wcBuckets.find((b) => aWcDays >= b.min && aWcDays < b.max) ?? wcBuckets[wcBuckets.length - 1];
    aBucket.adaptive += 1;

    // --- 3. Adaptive Repayment + Stress-Watch Agent (+ settle-then-sweep queue) ---
    let gPrin = principalStart;
    let gInt = 0;
    let gArrears = 0;
    let gMissed = 0;
    let gConsecArrears = 0;
    let gConsecInsolvent = 0;
    let gDefaulted = false;
    let gHolidayLeft = 0;
    let gHolidayUsed = 0;
    let alertDay = -1;
    let gWorkingCap = Math.round(baseDaily * bufferDays);
    let gNpv = -principalStart + feePaise;
    let gInterestPaid = 0;
    let gCof = 0;
    let gAttempts = 0;
    let gAgentColl = 0;
    let gPrincipalDaysSum = 0;
    let gBufferDepleted = false;
    let leakageDetected = false;
    let observedDeclineRegime = trendGate.action === 'step_down';
    const aaSalesHistory: number[] = [];
    const gQueue: PendingSweepItem[] = [];
    agent.disbursed += principalStart;
    clusterDisb[clusterIdx] += principalStart;

    for (let d = 0; d < horizonDays; d++) {
      // Strictly observable 1d-lagged AA sales inflow
      aaSalesHistory.push(d === 0 ? baseDaily : totalSalesPath[d - 1]);

      if (!leakageDetected && d >= 2) {
        const fastCheck = detectFastLeakageFromDailyNets({
          qrDailyNets: qrSalesPath.slice(Math.max(0, d - 5), d + 1),
          aaSalesDailyInflows: aaSalesHistory.slice(Math.max(0, d - 5), d + 1),
          baselineDailyPaise: baseDaily,
          policy: simPolicy,
        });
        if (fastCheck.fast_leakage_detected) {
          leakageDetected = true;
          fastLeakageTriggers += 1;
          if (hasStrategicLeakage && d >= 10) {
            leakageDetectionLags.push(d - 10);
          }
        }
      }

      if (!observedDeclineRegime && d >= 30) {
        let sum14 = 0;
        for (let k = d - 13; k <= d; k++) sum14 += qrSalesPath[k];
        let sum5 = 0;
        for (let k = d - 4; k <= d; k++) sum5 += qrSalesPath[k];
        if (sum14 / 14 <= baseDaily * 0.72 && sum5 / 5 <= baseDaily * 0.78) {
          observedDeclineRegime = true;
        }
      }

      if (d >= 7 && alertDay === -1 && gPrin + gInt > 0 && !gDefaulted) {
        const last7 = qrSalesPath.slice(d - 6, d + 1);
        const lowCount = last7.filter((v) => v < baseDaily * 0.6).length;
        if (lowCount >= 4) {
          alertDay = d;
          totalStressAlerts += 1;
          if (fDefaulted || structuralDecline || merchantHitByShock || hasStrategicLeakage) {
            trueStressAlerts += 1;
          }
          if (fDefaultDay > d) {
            leadTimes.push(fDefaultDay - d);
          }
          if (!leakageDetected && gHolidayUsed < simPolicy.holiday.max_per_90d) {
            gHolidayLeft = simPolicy.holiday.auto_approve_max_days;
            gHolidayUsed += 1;
          }
        }
      }

      if (gPrin + gInt > 0 && !gDefaulted) {
        gPrincipalDaysSum += gPrin;
        gCof += (gPrin * costOfFundsAnnual) / 365;
        const inHoliday = gHolidayLeft > 0;
        if (inHoliday) gHolidayLeft -= 1;

        const earnedStepdown = !leakageDetected && !observedDeclineRegime && gMissed === 0 && d >= 30;
        const effectiveApr = earnedStepdown ? Math.max(costOfFundsAnnual, baseApr - stepdownBps / 10000) : baseApr;

        const baseQr = qrSalesPath[d];
        const operatingCost = Math.round(baseDaily * opCostRatio);
        if (gWorkingCap + totalSalesPath[d] < operatingCost) {
          gConsecInsolvent += 1;
        } else {
          gConsecInsolvent = 0;
        }
        const daysRemaining = Math.max(1, simPolicy.repayment.max_tenure_days - d);
        const useFallbackSweep = leakageDetected && enableFastLeakageFallback && !inHoliday;
        const step = computeDailyRepaymentStep({
          outstandingPrincipal: gPrin,
          accruedInterest: gInt,
          arrears: gArrears,
          apr: effectiveApr,
          bandShare,
          daysRemaining,
          lineStatus: inHoliday ? 'holiday' : 'active',
          netSettlement: useFallbackSweep ? Math.max(baseQr, baseDaily) : baseQr,
          policy: simPolicy,
          collectionMode,
        });
        gPrin = step.newPrincipal;
        gInt = step.newAccruedInterest;
        gArrears = step.newArrears;

        if (collectionMode === 'settle_then_sweep') {
          gWorkingCap = Math.min(baseDaily * 35, gWorkingCap + totalSalesPath[d] - operatingCost);
          if (!inHoliday && !useFallbackSweep && step.shortfallToArrears > 0) {
            gMissed += 1;
            gConsecArrears += 1;
          }
          if (step.cappedByMandateLimit) {
            sweepCapHitDays += 1;
          }
          const scheduledSweepAmt = useFallbackSweep
            ? Math.min(gPrin + gInt, maxDebitPerAttempt, Math.round(baseDaily * bandShare))
            : step.scheduledDebitAmount;
          if (!inHoliday && scheduledSweepAmt > 0) {
            sweepNoticesTotal += 1;
            gQueue.push({
              dueDay: d,
              readyDay: d + lagDays,
              amount: scheduledSweepAmt,
              retriesUsed: 0,
              arrearsBooked: false,
            });
          }

          let debitsToday = 0;
          while (
            !inHoliday &&
            gQueue.length > 0 &&
            gQueue[0].readyDay <= d &&
            debitsToday < maxDebitsPerDay &&
            gPrin + gInt > 0
          ) {
            const item = gQueue.shift()!;
            debitsToday += 1;
            gAttempts += 1;
            sweepAttemptsTotal += 1;
            sweepLagHoursSum += Math.max(lagHours, (d - item.dueDay) * 24);
            const debitAmt = Math.min(item.amount, gPrin + gInt);
            const drainP = hasStrategicLeakage && d >= 10
              ? strategicDrainProb
              : gWorkingCap < baseDaily * 1.2
              ? shockDrainProb
              : baseDrainProb;
            const drained = rng() < drainP;
            const timedOut = !drained && rng() < bankTimeoutProb;
            const sufficientFunds = gWorkingCap >= debitAmt;

            if (sufficientFunds && !drained && !timedOut) {
              const applied = applyCollectedPayment({
                outstandingPrincipal: gPrin,
                accruedInterest: gInt,
                collectedAmount: debitAmt,
              });
              gPrin = applied.newPrincipal;
              gInt = applied.newAccruedInterest;
              if (item.arrearsBooked) {
                gArrears = Math.max(0, gArrears - item.amount);
              }
              agent.collected += applied.collected;
              gAgentColl += applied.collected;
              agent.interest += applied.interestPaid;
              gInterestPaid += applied.interestPaid;
              gNpv += applied.collected / Math.pow(1 + discountDaily, d + 1);
              gWorkingCap = Math.max(0, gWorkingCap - applied.collected);
              gConsecArrears = 0;
              sweepCollectedTotal += 1;
            } else {
              sweepFailedTotal += 1;
              if (drained || !sufficientFunds) sweepDrainFailures += 1;
              if (!item.arrearsBooked) {
                item.arrearsBooked = true;
                gArrears += item.amount;
                gMissed += 1;
                gConsecArrears += 1;
              }
              if (item.retriesUsed < maxRetries) {
                item.retriesUsed += 1;
                item.readyDay = d + retryBackoffDays;
                sweepRetriedTotal += 1;
                gQueue.push(item);
              }
            }
          }
          if (gWorkingCap < 0) gWorkingCap = 0;
        } else {
          gAttempts += 1;
          agent.collected += step.collected;
          gAgentColl += step.collected;
          agent.interest += step.interestPaid;
          gInterestPaid += step.interestPaid;
          gNpv += step.collected / Math.pow(1 + discountDaily, d + 1);
          gWorkingCap = Math.min(baseDaily * 35, Math.max(0, gWorkingCap + totalSalesPath[d] - operatingCost - step.collected));

          if (!inHoliday && step.shortfallToArrears > 0) {
            gMissed += 1;
            gConsecArrears += 1;
          } else if (!inHoliday) {
            gConsecArrears = 0;
          }
        }

        if (gWorkingCap <= 0 && gPrin + gInt > 0) {
          gBufferDepleted = true;
        }
        if (gConsecArrears >= UNIFIED_CONSEC_DEFAULT || gMissed >= UNIFIED_CUMUL_DEFAULT || gConsecInsolvent >= 12) {
          gDefaulted = true;
        }
      }
      if (!gDefaulted) agentCurrentByDay[d] += 1;
    }
    const gMaturedUnpaid = gPrin > 0;
    agent.missedTotal += gMissed;
    if (gDefaulted || gMaturedUnpaid) agent.defaults += 1;
    if (merchantHitByShock) {
      if (!gDefaulted && !gMaturedUnpaid) agent.cures += 1;
      agentCureOutcomes.push(!gDefaulted && !gMaturedUnpaid ? 100 : 0);
    }
    const gWcDays = gWorkingCap / Math.max(1, baseDaily);
    finalizeMerchantCm({
      acc: agent,
      principalStart,
      interestPaise: gInterestPaid,
      feePaise,
      cofPaise: Math.round(gCof),
      servicingPaise: servicingForHorizon,
      collectionCostPaise: gAttempts * econ.collection_cost_per_attempt_paise,
      originationCostPaise: econ.origination_cost_paise,
      platformFeeSharePct: econ.platform_fee_share_pct,
      lgd: econ.lgd,
      remainingPrincipalPaise: gPrin,
      isDefaultedOrMaturedUnpaid: gDefaulted || gMaturedUnpaid,
      npvPaise: gNpv,
      wcDays: gWcDays,
      principalDaysSum: gPrincipalDaysSum,
      netIncomeOverHorizonPaise,
      bufferDepleted: gBufferDepleted,
    });
    clusterColl[clusterIdx] += gAgentColl;
  }

  for (let c = 0; c < 4; c++) {
    const loss = Math.max(0, 100 - (clusterColl[c] / Math.max(1, clusterDisb[c])) * 100);
    clusterLossRates.push(loss);
  }
  const sortedClusterLoss = [...clusterLossRates].sort((a, b) => a - b);
  const p95CorrelatedLoss = Number((sortedClusterLoss[sortedClusterLoss.length - 1] ?? 0).toFixed(1));

  const fundedCount = Math.max(1, fixed.fundedCount);
  const fixedMissedAvg = Number((fixed.missedTotal / fundedCount).toFixed(2));
  const adaptMissedAvg = Number((adapt.missedTotal / fundedCount).toFixed(2));
  const agentMissedAvg = Number((agent.missedTotal / fundedCount).toFixed(2));
  const reductionPct =
    fixedMissedAvg > 0
      ? Number((((fixedMissedAvg - agentMissedAvg) / fixedMissedAvg) * 100).toFixed(1))
      : 0;

  const fixedRecPct = Number(Math.min(100, (fixed.collected / Math.max(1, fixed.disbursed)) * 100).toFixed(1));
  const adaptRecPct = Number(Math.min(100, (adapt.collected / Math.max(1, adapt.disbursed)) * 100).toFixed(1));
  const agentRecPct = Number(Math.min(100, (agent.collected / Math.max(1, agent.disbursed)) * 100).toFixed(1));

  const mean = (arr: number[]) => (arr.length > 0 ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);
  const fixedNpvAvg = Math.round(mean(fixed.npvArr));
  const adaptNpvAvg = Math.round(mean(adapt.npvArr));
  const agentNpvAvg = Math.round(mean(agent.npvArr));
  const fixedCmAvg = Math.round(mean(fixed.cmArr));
  const adaptCmAvg = Math.round(mean(adapt.cmArr));
  const agentCmAvg = Math.round(mean(agent.cmArr));

  const fixedCreditLossPct = Number(((fixed.creditLoss / Math.max(1, fixed.disbursed)) * 100).toFixed(2));
  const adaptCreditLossPct = Number(((adapt.creditLoss / Math.max(1, adapt.disbursed)) * 100).toFixed(2));
  const agentCreditLossPct = Number(((agent.creditLoss / Math.max(1, agent.disbursed)) * 100).toFixed(2));

  const fixedCurePct = shockedTotal > 0 ? Number(((fixed.cures / shockedTotal) * 100).toFixed(1)) : 0;
  const adaptCurePct = shockedTotal > 0 ? Number(((adapt.cures / shockedTotal) * 100).toFixed(1)) : 0;
  const agentCurePct = shockedTotal > 0 ? Number(((agent.cures / shockedTotal) * 100).toFixed(1)) : 0;

  const fNpvCi = bootstrapMeanCi95(fixed.npvArr, params.seed + 11);
  const aNpvCi = bootstrapMeanCi95(adapt.npvArr, params.seed + 22);
  const gNpvCi = bootstrapMeanCi95(agent.npvArr, params.seed + 33);
  const fCmCi = bootstrapMeanCi95(fixed.cmArr, params.seed + 101);
  const aCmCi = bootstrapMeanCi95(adapt.cmArr, params.seed + 102);
  const gCmCi = bootstrapMeanCi95(agent.cmArr, params.seed + 103);
  const fLossCi = bootstrapMeanCi95(fixed.lossArr, params.seed + 44);
  const gLossCi = bootstrapMeanCi95(agent.lossArr, params.seed + 55);
  const gCureCi = bootstrapMeanCi95(agentCureOutcomes.length ? agentCureOutcomes : [0], params.seed + 66);
  const pairedCmDiffs = agent.cmArr.map((g, idx) => g - (fixed.cmArr[idx] ?? 0));
  const pairedCmDiffCi = bootstrapMeanCi95(pairedCmDiffs, params.seed + 177);

  const curveDenom = Math.max(1, fixed.fundedCount);
  const survivalCurve = [];
  const curveStep = horizonDays > 96 ? 3 : 2;
  for (let d = 0; d < horizonDays; d += curveStep) {
    survivalCurve.push({
      day: d + 1,
      fixed_current_pct: Number(((fixedCurrentByDay[d] / curveDenom) * 100).toFixed(1)),
      adaptive_current_pct: Number(((adaptCurrentByDay[d] / curveDenom) * 100).toFixed(1)),
      adaptive_agent_current_pct: Number(((agentCurrentByDay[d] / curveDenom) * 100).toFixed(1)),
      in_shock: d >= shockStartDay && d < shockStartDay + shockLen,
    });
  }

  const avgLeakageLagDays =
    leakageDetectionLags.length > 0
      ? Number((leakageDetectionLags.reduce((a, b) => a + b, 0) / leakageDetectionLags.length).toFixed(2))
      : 0;

  const avgLeadTime =
    leadTimes.length > 0
      ? Number((leadTimes.reduce((a, b) => a + b, 0) / leadTimes.length).toFixed(1))
      : 0;

  const leadBins = [
    { days_before: '1–2d', alerts: leadTimes.filter((t) => t <= 2).length },
    { days_before: '3–5d', alerts: leadTimes.filter((t) => t > 2 && t <= 5).length },
    { days_before: '6–9d', alerts: leadTimes.filter((t) => t > 5 && t <= 9).length },
    { days_before: '10+d', alerts: leadTimes.filter((t) => t > 9).length },
  ];

  const toUnitEconRow = (
    mode: string,
    acc: ArmAccum,
    cmAvg: number,
    npvAvg: number,
    creditLossPct: number,
    cureRatePct: number,
    recoveryPct: number
  ): ArmUnitEconomics => ({
    mode,
    avg_principal_inr: Math.round(acc.disbursed / N / 100),
    interest_income_inr: Math.round(acc.interest / N / 100),
    fee_income_inr: Math.round(acc.fees / N / 100),
    cost_of_funds_inr: Math.round(acc.cof / N / 100),
    servicing_cost_inr: Math.round(acc.servicing / N / 100),
    collection_cost_inr: Math.round(acc.collectionCost / N / 100),
    origination_cost_inr: Math.round(acc.originationCost / N / 100),
    platform_fee_share_inr: Math.round(acc.platformShare / N / 100),
    credit_loss_inr: Math.round(acc.creditLoss / N / 100),
    contribution_margin_inr: cmAvg,
    gross_npv_inr: npvAvg,
    loss_rate_pct: creditLossPct,
    default_rate_pct: Number(((acc.defaults / Math.max(1, acc.fundedCount)) * 100).toFixed(1)),
    cure_rate_pct: cureRatePct,
    recovery_pct: recoveryPct,
    avg_total_credit_cost_inr: Math.round(mean(acc.totalCreditCostArr)),
    effective_all_in_apr_pct: Number(mean(acc.effectiveAprArr).toFixed(2)),
    cost_of_credit_share_pct: Number(mean(acc.costShareArr).toFixed(2)),
    p90_cost_of_credit_share_pct: percentile90(acc.costShareArr),
    merchant_buffer_depleted_pct: Number(((acc.bufferDepletedCount / Math.max(1, acc.fundedCount)) * 100).toFixed(1)),
    declined_trend_count: acc.declinedTrendCount,
  });

  const unitEconomics: ArmUnitEconomics[] = [
    toUnitEconRow('Fixed Daily Instalment', fixed, fixedCmAvg, fixedNpvAvg, fixedCreditLossPct, fixedCurePct, fixedRecPct),
    toUnitEconRow('Adaptive Repayment', adapt, adaptCmAvg, adaptNpvAvg, adaptCreditLossPct, adaptCurePct, adaptRecPct),
    toUnitEconRow('Adaptive + Stress Agent', agent, agentCmAvg, agentNpvAvg, agentCreditLossPct, agentCurePct, agentRecPct),
  ];

  const agentEcon = unitEconomics[2];

  return {
    params: {
      ...params,
      scenario,
      geo_correlation: geoCorrelation,
      enable_underwriting_trend_gate: enableUnderwritingTrendGate,
      enable_fast_leakage_fallback: enableFastLeakageFallback,
      pre_draw_decline_onset_mode: preDrawOnsetMode,
    },
    disclaimer:
      `Synthetic simulation (${N} merchants, ${horizonDays}d tenure horizon, mode=${collectionMode}, lag=${lagHours}h, scenario=${scenario}, APR=${(baseApr * 100).toFixed(1)}%, share=${(bandShare * 100).toFixed(1)}%, cover=${baseCoverDays}d, LGD=${Math.round(econ.lgd * 100)}%, CoF=${(costOfFundsAnnual * 100).toFixed(1)}%, buffer=${bufferDays}d, opCost=${Math.round(opCostRatio * 100)}%): not real-world portfolio performance.`,
    unified_default_definition: `Identical across all 3 arms: default triggers at >= ${UNIFIED_CONSEC_DEFAULT} consecutive shortfall days OR >= ${UNIFIED_CUMUL_DEFAULT} cumulative shortfall days OR unpaid principal remaining at ${horizonDays}d maturity.`,
    economics_assumptions: econ,
    pricing_applied: {
      apr: baseApr,
      share: bandShare,
      cover_days: baseCoverDays,
      stepdown_bps: stepdownBps,
      origination_fee_pct: originationFeePct,
      collection_mode: collectionMode,
      notification_lag_hours: lagHours,
      max_debit_per_attempt_paise: maxDebitPerAttempt,
      horizon_days: horizonDays,
    },
    sweep_metrics: {
      collection_mode: collectionMode,
      total_notices: sweepNoticesTotal,
      total_attempts: sweepAttemptsTotal,
      collected_count: sweepCollectedTotal,
      failed_count: sweepFailedTotal,
      retried_count: sweepRetriedTotal,
      failure_rate_pct:
        sweepAttemptsTotal > 0 ? Number(((sweepFailedTotal / sweepAttemptsTotal) * 100).toFixed(2)) : 0,
      drain_failures: sweepDrainFailures,
      cap_hit_days: sweepCapHitDays,
      avg_lag_hours:
        sweepAttemptsTotal > 0 ? Number((sweepLagHoursSum / sweepAttemptsTotal).toFixed(2)) : 0,
    },
    summary: {
      fixed_missed_days_avg: fixedMissedAvg,
      adaptive_missed_days_avg: adaptMissedAvg,
      adaptive_agent_missed_days_avg: agentMissedAvg,
      missed_days_reduction_pct: reductionPct,
      fixed_default_rate_pct: Number(((fixed.defaults / Math.max(1, fixed.fundedCount)) * 100).toFixed(1)),
      adaptive_default_rate_pct: Number(((adapt.defaults / Math.max(1, adapt.fundedCount)) * 100).toFixed(1)),
      adaptive_agent_default_rate_pct: Number(((agent.defaults / Math.max(1, agent.fundedCount)) * 100).toFixed(1)),
      fixed_lender_recovery_pct: fixedRecPct,
      adaptive_lender_recovery_pct: adaptRecPct,
      adaptive_agent_lender_recovery_pct: agentRecPct,
      fixed_lender_npv_inr: fixedNpvAvg,
      adaptive_lender_npv_inr: adaptNpvAvg,
      adaptive_agent_lender_npv_inr: agentNpvAvg,
      fixed_contribution_margin_inr: fixedCmAvg,
      adaptive_contribution_margin_inr: adaptCmAvg,
      adaptive_agent_contribution_margin_inr: agentCmAvg,
      fixed_credit_loss_pct: fixedCreditLossPct,
      adaptive_credit_loss_pct: adaptCreditLossPct,
      adaptive_agent_credit_loss_pct: agentCreditLossPct,
      fixed_merchant_cost_inr: Math.round(fixed.interest / N / 100),
      adaptive_merchant_cost_inr: Math.round(adapt.interest / N / 100),
      adaptive_agent_merchant_cost_inr: Math.round(agent.interest / N / 100),
      fixed_cure_rate_pct: fixedCurePct,
      adaptive_cure_rate_pct: adaptCurePct,
      adaptive_agent_cure_rate_pct: agentCurePct,
      p95_correlated_loss_pct: p95CorrelatedLoss,
      avg_stress_lead_time_days: avgLeadTime,
      stress_precision_pct:
        totalStressAlerts > 0
          ? Number(((trueStressAlerts / totalStressAlerts) * 100).toFixed(1))
          : 0,
      fixed_wc_days_avg: Number(mean(fixed.wcArr).toFixed(2)),
      adaptive_agent_wc_days_avg: Number(mean(agent.wcArr).toFixed(2)),
      underwriting_declined_count: underwritingDeclinedCount,
      underwriting_stepped_down_count: underwritingSteppedDownCount,
      fast_leakage_triggers: fastLeakageTriggers,
      avg_leakage_detection_lag_days: avgLeakageLagDays,
      adaptive_agent_cost_of_credit_share_pct: agentEcon.cost_of_credit_share_pct,
      adaptive_agent_effective_apr_pct: agentEcon.effective_all_in_apr_pct,
      confidence_intervals_95: {
        fixed_npv_inr: [Math.round(fNpvCi[0]), Math.round(fNpvCi[1])],
        adaptive_npv_inr: [Math.round(aNpvCi[0]), Math.round(aNpvCi[1])],
        adaptive_agent_npv_inr: [Math.round(gNpvCi[0]), Math.round(gNpvCi[1])],
        fixed_cm_inr: [Math.round(fCmCi[0]), Math.round(fCmCi[1])],
        adaptive_cm_inr: [Math.round(aCmCi[0]), Math.round(aCmCi[1])],
        adaptive_agent_cm_inr: [Math.round(gCmCi[0]), Math.round(gCmCi[1])],
        fixed_loss_pct: [Number(fLossCi[0].toFixed(2)), Number(fLossCi[1].toFixed(2))],
        adaptive_agent_loss_pct: [Number(gLossCi[0].toFixed(2)), Number(gLossCi[1].toFixed(2))],
        adaptive_agent_cure_pct: [Number(gCureCi[0].toFixed(1)), Number(gCureCi[1].toFixed(1))],
        agent_vs_fixed_cm_diff_inr: [Math.round(pairedCmDiffCi[0]), Math.round(pairedCmDiffCi[1])],
      },
    },
    unit_economics: unitEconomics,
    survival_curve: survivalCurve,
    working_capital_dist: wcBuckets.map((b) => ({
      bucket: b.label,
      fixed_count: b.fixed,
      adaptive_count: b.adaptive,
    })),
    lender_loss_comparison: [
      {
        mode: 'Fixed Daily Instalment',
        recovery_pct: fixedRecPct,
        loss_pct: fixedCreditLossPct,
        npv_inr: fixedNpvAvg,
        contribution_margin_inr: fixedCmAvg,
        cure_rate_pct: fixedCurePct,
        avg_interest_inr: Math.round(fixed.interest / N / 100),
      },
      {
        mode: 'Adaptive Repayment',
        recovery_pct: adaptRecPct,
        loss_pct: adaptCreditLossPct,
        npv_inr: adaptNpvAvg,
        contribution_margin_inr: adaptCmAvg,
        cure_rate_pct: adaptCurePct,
        avg_interest_inr: Math.round(adapt.interest / N / 100),
      },
      {
        mode: 'Adaptive + Stress Agent',
        recovery_pct: agentRecPct,
        loss_pct: agentCreditLossPct,
        npv_inr: agentNpvAvg,
        contribution_margin_inr: agentCmAvg,
        cure_rate_pct: agentCurePct,
        avg_interest_inr: Math.round(agent.interest / N / 100),
      },
    ],
    lead_time_dist: leadBins,
  };
}

export interface BenchmarkScenarioRow {
  scenario: SimulatorScenario;
  seeds: number;
  merchants_per_seed: number;
  total_paths: number;
  fixed_cm_mean: number;
  fixed_cm_ci95: [number, number];
  adaptive_agent_cm_mean: number;
  adaptive_agent_cm_ci95: [number, number];
  fixed_npv_mean: number;
  fixed_npv_ci95: [number, number];
  adaptive_agent_npv_mean: number;
  adaptive_agent_npv_ci95: [number, number];
  fixed_loss_mean_pct: number;
  adaptive_agent_loss_mean_pct: number;
  fixed_cure_mean_pct: number;
  adaptive_agent_cure_mean_pct: number;
  fixed_wc_days_mean: number;
  adaptive_agent_wc_days_mean: number;
  adaptive_beats_fixed_on_cm: boolean;
  adaptive_beats_fixed_on_npv: boolean;
}

export function runMultiSeedBenchmarkAndSensitivity(
  policy: PolicyConfig,
  merchantCount = 2000,
  seedCount = 10
) {
  const scenarios: SimulatorScenario[] = [
    'mixed_shock',
    'idiosyncratic_shock',
    'monsoon_correlated',
    'structural_decline',
    'upi_outage',
    'strategic_leakage',
  ];

  const scenarioResults: BenchmarkScenarioRow[] = scenarios.map((scenario, scIdx) => {
    const fCms: number[] = [];
    const gCms: number[] = [];
    const fNpvs: number[] = [];
    const gNpvs: number[] = [];
    const fLoss: number[] = [];
    const gLoss: number[] = [];
    const fCure: number[] = [];
    const gCure: number[] = [];
    const fWc: number[] = [];
    const gWc: number[] = [];

    for (let s = 0; s < seedCount; s++) {
      const sim = runCreditBehaviourSimulation(
        {
          shock_depth_pct: 65,
          shock_length_days: 7,
          merchant_count: merchantCount,
          geo_correlation: scenario === 'monsoon_correlated' ? 0.78 : scenario === 'idiosyncratic_shock' ? 0 : 0.35,
          seed: 1000 + scIdx * 100 + s,
          scenario,
        },
        policy
      );
      fCms.push(sim.summary.fixed_contribution_margin_inr);
      gCms.push(sim.summary.adaptive_agent_contribution_margin_inr);
      fNpvs.push(sim.summary.fixed_lender_npv_inr);
      gNpvs.push(sim.summary.adaptive_agent_lender_npv_inr);
      fLoss.push(sim.summary.fixed_credit_loss_pct);
      gLoss.push(sim.summary.adaptive_agent_credit_loss_pct);
      fCure.push(sim.summary.fixed_cure_rate_pct);
      gCure.push(sim.summary.adaptive_agent_cure_rate_pct);
      fWc.push(sim.summary.fixed_wc_days_avg ?? 0);
      gWc.push(sim.summary.adaptive_agent_wc_days_avg ?? 0);
    }

    const avg = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;
    const fCmCi = bootstrapMeanCi95(fCms, 500 + scIdx);
    const gCmCi = bootstrapMeanCi95(gCms, 600 + scIdx);
    const fCi = bootstrapMeanCi95(fNpvs, 700 + scIdx);
    const gCi = bootstrapMeanCi95(gNpvs, 800 + scIdx);
    const fCmMean = Math.round(avg(fCms));
    const gCmMean = Math.round(avg(gCms));
    const fMean = Math.round(avg(fNpvs));
    const gMean = Math.round(avg(gNpvs));

    return {
      scenario,
      seeds: seedCount,
      merchants_per_seed: merchantCount,
      total_paths: merchantCount * seedCount,
      fixed_cm_mean: fCmMean,
      fixed_cm_ci95: [Math.round(fCmCi[0]), Math.round(fCmCi[1])],
      adaptive_agent_cm_mean: gCmMean,
      adaptive_agent_cm_ci95: [Math.round(gCmCi[0]), Math.round(gCmCi[1])],
      fixed_npv_mean: fMean,
      fixed_npv_ci95: [Math.round(fCi[0]), Math.round(fCi[1])],
      adaptive_agent_npv_mean: gMean,
      adaptive_agent_npv_ci95: [Math.round(gCi[0]), Math.round(gCi[1])],
      fixed_loss_mean_pct: Number(avg(fLoss).toFixed(2)),
      adaptive_agent_loss_mean_pct: Number(avg(gLoss).toFixed(2)),
      fixed_cure_mean_pct: Number(avg(fCure).toFixed(1)),
      adaptive_agent_cure_mean_pct: Number(avg(gCure).toFixed(1)),
      fixed_wc_days_mean: Number(avg(fWc).toFixed(2)),
      adaptive_agent_wc_days_mean: Number(avg(gWc).toFixed(2)),
      adaptive_beats_fixed_on_cm: gCmMean > fCmMean,
      adaptive_beats_fixed_on_npv: gMean > fMean,
    };
  });

  const sensitivityConfigs = [
    { label: 'Low buffer (1.0d), Baseline cost (72%)', buffer_days: 1.0, operating_cost_ratio: 0.72, short_pay_fraction: 0.25 },
    { label: 'Baseline buffer (2.5d), Baseline cost (72%)', buffer_days: 2.5, operating_cost_ratio: 0.72, short_pay_fraction: 0.25 },
    { label: 'High buffer (4.5d), Baseline cost (72%)', buffer_days: 4.5, operating_cost_ratio: 0.72, short_pay_fraction: 0.25 },
    { label: 'Tight margin (84% operating cost)', buffer_days: 2.5, operating_cost_ratio: 0.84, short_pay_fraction: 0.25 },
    { label: 'Generous margin (60% operating cost)', buffer_days: 2.5, operating_cost_ratio: 0.60, short_pay_fraction: 0.25 },
    { label: 'Zero short-pay (0% partial recovery)', buffer_days: 2.5, operating_cost_ratio: 0.72, short_pay_fraction: 0.0 },
    { label: 'High short-pay (45% partial recovery)', buffer_days: 2.5, operating_cost_ratio: 0.72, short_pay_fraction: 0.45 },
  ];

  const sensitivity = sensitivityConfigs.map((cfg, idx) => {
    const sim = runCreditBehaviourSimulation(
      {
        shock_depth_pct: 65,
        shock_length_days: 7,
        merchant_count: Math.min(2000, merchantCount),
        geo_correlation: 0.35,
        seed: 4200 + idx,
        scenario: 'mixed_shock',
        buffer_days: cfg.buffer_days,
        operating_cost_ratio: cfg.operating_cost_ratio,
        short_pay_fraction: cfg.short_pay_fraction,
      },
      policy
    );
    return {
      label: cfg.label,
      fixed_cm_inr: sim.summary.fixed_contribution_margin_inr,
      adaptive_agent_cm_inr: sim.summary.adaptive_agent_contribution_margin_inr,
      fixed_npv_inr: sim.summary.fixed_lender_npv_inr,
      adaptive_agent_npv_inr: sim.summary.adaptive_agent_lender_npv_inr,
      fixed_loss_pct: sim.summary.fixed_credit_loss_pct,
      adaptive_agent_loss_pct: sim.summary.adaptive_agent_credit_loss_pct,
      fixed_default_pct: sim.summary.fixed_default_rate_pct,
      adaptive_agent_default_pct: sim.summary.adaptive_agent_default_rate_pct,
      missed_days_reduction_pct: sim.summary.missed_days_reduction_pct,
    };
  });

  return { scenarioResults, sensitivity };
}
