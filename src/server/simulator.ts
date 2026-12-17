import type { PolicyConfig, SimulatorParams, SimulatorResult, SimulatorScenario } from '../shared/types.ts';
import { computeDailyRepaymentStep } from './ledgerEngine.ts';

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
 */
const UNIFIED_CONSEC_DEFAULT = 5;
const UNIFIED_CUMUL_DEFAULT = 10;

export function runCreditBehaviourSimulation(
  params: SimulatorParams,
  policy: PolicyConfig
): SimulatorResult {
  const rng = mulberry32(params.seed || 42);
  const N = Math.max(40, Math.min(2000, params.merchant_count || 200));
  const scenario: SimulatorScenario = params.scenario ?? 'mixed_shock';
  const horizonDays = 90;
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
  const discountDaily = 0.12 / 365; // 12% p.a. lender cost of funds for NPV

  const fixedCurrentByDay = new Array(horizonDays).fill(0);
  const adaptCurrentByDay = new Array(horizonDays).fill(0);
  const agentCurrentByDay = new Array(horizonDays).fill(0);

  let fixedMissedTotal = 0;
  let adaptMissedTotal = 0;
  let agentMissedTotal = 0;

  let fixedDefaults = 0;
  let adaptDefaults = 0;
  let agentDefaults = 0;

  let fixedCures = 0;
  let adaptCures = 0;
  let agentCures = 0;
  let shockedTotal = 0;

  let fixedDisbursed = 0;
  let fixedCollected = 0;
  let fixedInterest = 0;
  const fixedNpvPerMerchant: number[] = [];
  const fixedLossPerMerchant: number[] = [];
  const fixedWcDaysArr: number[] = [];

  let adaptDisbursed = 0;
  let adaptCollected = 0;
  let adaptInterest = 0;
  const adaptNpvPerMerchant: number[] = [];

  let agentDisbursed = 0;
  let agentCollected = 0;
  let agentInterest = 0;
  const agentNpvPerMerchant: number[] = [];
  const agentLossPerMerchant: number[] = [];
  const agentCureOutcomes: number[] = [];
  const agentWcDaysArr: number[] = [];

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

  for (let m = 0; m < N; m++) {
    const clusterIdx = m % 4;
    const baseDaily = Math.round((2500 + rng() * 5500) * 100);
    const volatility = 0.22 + rng() * 0.24;
    const bandShare = 0.15;
    const apr = 0.24;
    const principalStart = Math.round(baseDaily * (8 + rng() * 5));
    const fixedDailyInstalment = Math.ceil((principalStart * (1 + (apr * 45) / 365)) / 45);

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

    if (merchantHitByShock) shockedTotal += 1;

    // Generate BOTH true economic revenue (available to bank-account NACH/Fixed) and settled primary QR stream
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
      const declineFactor = structuralDecline ? Math.max(0.36, 1 - d * 0.008) : 1.0;
      const economicNet = Math.max(0, Math.round(baseDaily * wdFactor * noise * shockFactor * declineFactor));

      // UPI rail outage zeroes QR settlement on outage days 24..26 (followed by 115% catchup), while cash sales remain
      const inOutage = hasUpiOutage && d >= 24 && d <= 26;
      const postOutage = hasUpiOutage && d >= 27 && d <= 28;
      let qrNet = inOutage ? 0 : postOutage ? Math.round(economicNet * 1.15) : economicNet;

      // Strategic leakage diverts 65% of sales off primary QR into alternate wallet/QR from day 10 onward
      if (hasStrategicLeakage && d >= 10) {
        qrNet = Math.round(qrNet * 0.35);
      }

      totalSalesPath.push(economicNet);
      qrSalesPath.push(qrNet);
    }

    // --- 1. Fixed Daily Instalment (debits from total economic cashflow) ---
    let fPrin = principalStart;
    let fInt = 0;
    let fArrearsDays = 0;
    let fConsecMissed = 0;
    let fDefaulted = false;
    let fEverShort = false;
    let fWorkingCap = Math.round(baseDaily * bufferDays);
    let fDefaultDay = -1;
    let fNpv = -principalStart;
    let fMerchantColl = 0;
    fixedDisbursed += principalStart;

    for (let d = 0; d < horizonDays; d++) {
      if (fPrin + fInt > 0 && !fDefaulted) {
        const dailyInt = Math.round((fPrin * apr) / 365);
        fInt += dailyInt;
        const net = totalSalesPath[d];
        const operatingCost = Math.round(baseDaily * opCostRatio);
        const cashAvail = fWorkingCap + net - operatingCost;
        const due = Math.min(fixedDailyInstalment, fPrin + fInt);

        if (cashAvail >= due && net >= due) {
          const intPay = Math.min(due, fInt);
          const prinPay = Math.min(due - intPay, fPrin);
          fInt -= intPay;
          fPrin -= prinPay;
          fixedCollected += due;
          fMerchantColl += due;
          fixedInterest += intPay;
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
          fixedCollected += paid;
          fMerchantColl += paid;
          fixedInterest += intPay;
          fNpv += paid / Math.pow(1 + discountDaily, d + 1);
          fWorkingCap = Math.max(0, cashAvail - paid);
          fArrearsDays += 1;
          fConsecMissed += 1;
        }

        if (fConsecMissed >= UNIFIED_CONSEC_DEFAULT || fArrearsDays >= UNIFIED_CUMUL_DEFAULT) {
          fDefaulted = true;
          fDefaultDay = d;
        }
      }
      if (!fDefaulted) fixedCurrentByDay[d] += 1;
    }
    fixedMissedTotal += fArrearsDays;
    if (fDefaulted) fixedDefaults += 1;
    if (merchantHitByShock && fEverShort && !fDefaulted) fixedCures += 1;
    fixedNpvPerMerchant.push(Math.round(fNpv / 100));
    fixedLossPerMerchant.push(Math.max(0, (1 - fMerchantColl / Math.max(1, principalStart)) * 100));

    const fWcDays = fWorkingCap / Math.max(1, baseDaily);
    fixedWcDaysArr.push(fWcDays);
    const fBucket = wcBuckets.find((b) => fWcDays >= b.min && fWcDays < b.max) ?? wcBuckets[wcBuckets.length - 1];
    fBucket.fixed += 1;

    // --- 2. Adaptive Repayment (without Agent, collects from primary QR settlement) ---
    let aPrin = principalStart;
    let aInt = 0;
    let aArrears = 0;
    let aMissed = 0;
    let aConsecArrears = 0;
    let aDefaulted = false;
    let aEverShort = false;
    let aWorkingCap = Math.round(baseDaily * bufferDays);
    let aNpv = -principalStart;
    adaptDisbursed += principalStart;

    for (let d = 0; d < horizonDays; d++) {
      if (aPrin + aInt > 0 && !aDefaulted) {
        const netQr = qrSalesPath[d];
        const operatingCost = Math.round(baseDaily * opCostRatio);
        const daysRemaining = Math.max(1, policy.repayment.max_tenure_days - d);
        const step = computeDailyRepaymentStep({
          outstandingPrincipal: aPrin,
          accruedInterest: aInt,
          arrears: aArrears,
          apr,
          bandShare,
          daysRemaining,
          lineStatus: 'active',
          netSettlement: netQr,
          policy,
        });
        aPrin = step.newPrincipal;
        aInt = step.newAccruedInterest;
        aArrears = step.newArrears;
        adaptCollected += step.collected;
        adaptInterest += step.interestPaid;
        aNpv += step.collected / Math.pow(1 + discountDaily, d + 1);
        aWorkingCap = Math.min(baseDaily * 35, Math.max(0, aWorkingCap + netQr - operatingCost - step.collected));

        if (step.shortfallToArrears > 0) {
          aEverShort = true;
          aMissed += 1;
          aConsecArrears += 1;
        } else {
          aConsecArrears = 0;
        }
        if (aConsecArrears >= UNIFIED_CONSEC_DEFAULT || aMissed >= UNIFIED_CUMUL_DEFAULT) {
          aDefaulted = true;
        }
      }
      if (!aDefaulted) adaptCurrentByDay[d] += 1;
    }
    adaptMissedTotal += aMissed;
    if (aDefaulted) adaptDefaults += 1;
    if (merchantHitByShock && !aDefaulted && (aEverShort || !fDefaulted)) adaptCures += 1;
    adaptNpvPerMerchant.push(Math.round(aNpv / 100));

    const aWcDays = aWorkingCap / Math.max(1, baseDaily);
    const aBucket = wcBuckets.find((b) => aWcDays >= b.min && aWcDays < b.max) ?? wcBuckets[wcBuckets.length - 1];
    aBucket.adaptive += 1;

    // --- 3. Adaptive Repayment + Stress-Watch Agent ---
    let gPrin = principalStart;
    let gInt = 0;
    let gArrears = 0;
    let gMissed = 0;
    let gConsecArrears = 0;
    let gDefaulted = false;
    let gHolidayLeft = 0;
    let gHolidayUsed = 0;
    let alertDay = -1;
    let gWorkingCap = Math.round(baseDaily * bufferDays);
    let gNpv = -principalStart;
    agentDisbursed += principalStart;
    clusterDisb[clusterIdx] += principalStart;
    let gAgentColl = 0;

    for (let d = 0; d < horizonDays; d++) {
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
          // In strategic leakage or structural decline, holiday without mandate fallback only defers
          if (!hasStrategicLeakage && gHolidayUsed < policy.holiday.max_per_90d) {
            gHolidayLeft = policy.holiday.auto_approve_max_days;
            gHolidayUsed += 1;
          }
        }
      }

      if (gPrin + gInt > 0 && !gDefaulted) {
        const inHoliday = gHolidayLeft > 0;
        if (inHoliday) gHolidayLeft -= 1;

        const netQr = qrSalesPath[d];
        const operatingCost = Math.round(baseDaily * opCostRatio);
        const daysRemaining = Math.max(1, policy.repayment.max_tenure_days - d);
        const step = computeDailyRepaymentStep({
          outstandingPrincipal: gPrin,
          accruedInterest: gInt,
          arrears: gArrears,
          apr,
          bandShare,
          daysRemaining,
          lineStatus: inHoliday ? 'holiday' : 'active',
          netSettlement: netQr,
          policy,
        });
        gPrin = step.newPrincipal;
        gInt = step.newAccruedInterest;
        gArrears = step.newArrears;
        agentCollected += step.collected;
        gAgentColl += step.collected;
        agentInterest += step.interestPaid;
        gNpv += step.collected / Math.pow(1 + discountDaily, d + 1);
        gWorkingCap = Math.min(baseDaily * 35, Math.max(0, gWorkingCap + netQr - operatingCost - step.collected));

        if (!inHoliday && step.shortfallToArrears > 0) {
          gMissed += 1;
          gConsecArrears += 1;
        } else if (!inHoliday) {
          gConsecArrears = 0;
        }
        if (gConsecArrears >= UNIFIED_CONSEC_DEFAULT || gMissed >= UNIFIED_CUMUL_DEFAULT) {
          gDefaulted = true;
        }
      }
      if (!gDefaulted) agentCurrentByDay[d] += 1;
    }
    agentMissedTotal += gMissed;
    if (gDefaulted) agentDefaults += 1;
    if (merchantHitByShock) {
      if (!gDefaulted) agentCures += 1;
      agentCureOutcomes.push(!gDefaulted ? 100 : 0);
    }
    agentNpvPerMerchant.push(Math.round(gNpv / 100));
    agentLossPerMerchant.push(Math.max(0, (1 - gAgentColl / Math.max(1, principalStart)) * 100));
    agentWcDaysArr.push(gWorkingCap / Math.max(1, baseDaily));
    clusterColl[clusterIdx] += gAgentColl;
  }

  for (let c = 0; c < 4; c++) {
    const loss = Math.max(0, 100 - (clusterColl[c] / Math.max(1, clusterDisb[c])) * 100);
    clusterLossRates.push(loss);
  }
  const sortedClusterLoss = [...clusterLossRates].sort((a, b) => a - b);
  const p95CorrelatedLoss = Number((sortedClusterLoss[sortedClusterLoss.length - 1] ?? 0).toFixed(1));

  const fixedMissedAvg = Number((fixedMissedTotal / N).toFixed(2));
  const adaptMissedAvg = Number((adaptMissedTotal / N).toFixed(2));
  const agentMissedAvg = Number((agentMissedTotal / N).toFixed(2));
  const reductionPct =
    fixedMissedAvg > 0
      ? Number((((fixedMissedAvg - agentMissedAvg) / fixedMissedAvg) * 100).toFixed(1))
      : 0;

  const fixedRecPct = Number(Math.min(100, (fixedCollected / Math.max(1, fixedDisbursed)) * 100).toFixed(1));
  const adaptRecPct = Number(Math.min(100, (adaptCollected / Math.max(1, adaptDisbursed)) * 100).toFixed(1));
  const agentRecPct = Number(Math.min(100, (agentCollected / Math.max(1, agentDisbursed)) * 100).toFixed(1));

  const mean = (arr: number[]) => (arr.length > 0 ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);
  const fixedNpvAvg = Math.round(mean(fixedNpvPerMerchant));
  const adaptNpvAvg = Math.round(mean(adaptNpvPerMerchant));
  const agentNpvAvg = Math.round(mean(agentNpvPerMerchant));

  const fixedCurePct = shockedTotal > 0 ? Number(((fixedCures / shockedTotal) * 100).toFixed(1)) : 0;
  const adaptCurePct = shockedTotal > 0 ? Number(((adaptCures / shockedTotal) * 100).toFixed(1)) : 0;
  const agentCurePct = shockedTotal > 0 ? Number(((agentCures / shockedTotal) * 100).toFixed(1)) : 0;

  const fNpvCi = bootstrapMeanCi95(fixedNpvPerMerchant, params.seed + 11);
  const aNpvCi = bootstrapMeanCi95(adaptNpvPerMerchant, params.seed + 22);
  const gNpvCi = bootstrapMeanCi95(agentNpvPerMerchant, params.seed + 33);
  const fLossCi = bootstrapMeanCi95(fixedLossPerMerchant, params.seed + 44);
  const gLossCi = bootstrapMeanCi95(agentLossPerMerchant, params.seed + 55);
  const gCureCi = bootstrapMeanCi95(agentCureOutcomes.length ? agentCureOutcomes : [0], params.seed + 66);

  const survivalCurve = [];
  for (let d = 0; d < horizonDays; d += 2) {
    survivalCurve.push({
      day: d + 1,
      fixed_current_pct: Number(((fixedCurrentByDay[d] / N) * 100).toFixed(1)),
      adaptive_current_pct: Number(((adaptCurrentByDay[d] / N) * 100).toFixed(1)),
      adaptive_agent_current_pct: Number(((agentCurrentByDay[d] / N) * 100).toFixed(1)),
      in_shock: d >= shockStartDay && d < shockStartDay + shockLen,
    });
  }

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

  return {
    params: { ...params, scenario, geo_correlation: geoCorrelation },
    disclaimer:
      `Synthetic simulation (${N} merchants, scenario=${scenario}, buffer=${bufferDays}d, opCost=${Math.round(opCostRatio * 100)}%, shortPay=${Math.round(shortPayFrac * 100)}%): not real-world portfolio performance.`,
    unified_default_definition: `Identical across all 3 arms: default triggers at >= ${UNIFIED_CONSEC_DEFAULT} consecutive shortfall days OR >= ${UNIFIED_CUMUL_DEFAULT} cumulative shortfall days.`,
    summary: {
      fixed_missed_days_avg: fixedMissedAvg,
      adaptive_missed_days_avg: adaptMissedAvg,
      adaptive_agent_missed_days_avg: agentMissedAvg,
      missed_days_reduction_pct: reductionPct,
      fixed_default_rate_pct: Number(((fixedDefaults / N) * 100).toFixed(1)),
      adaptive_default_rate_pct: Number(((adaptDefaults / N) * 100).toFixed(1)),
      adaptive_agent_default_rate_pct: Number(((agentDefaults / N) * 100).toFixed(1)),
      fixed_lender_recovery_pct: fixedRecPct,
      adaptive_lender_recovery_pct: adaptRecPct,
      adaptive_agent_lender_recovery_pct: agentRecPct,
      fixed_lender_npv_inr: fixedNpvAvg,
      adaptive_lender_npv_inr: adaptNpvAvg,
      adaptive_agent_lender_npv_inr: agentNpvAvg,
      fixed_merchant_cost_inr: Math.round(fixedInterest / N / 100),
      adaptive_merchant_cost_inr: Math.round(adaptInterest / N / 100),
      adaptive_agent_merchant_cost_inr: Math.round(agentInterest / N / 100),
      fixed_cure_rate_pct: fixedCurePct,
      adaptive_cure_rate_pct: adaptCurePct,
      adaptive_agent_cure_rate_pct: agentCurePct,
      p95_correlated_loss_pct: p95CorrelatedLoss,
      avg_stress_lead_time_days: avgLeadTime,
      stress_precision_pct:
        totalStressAlerts > 0
          ? Number(((trueStressAlerts / totalStressAlerts) * 100).toFixed(1))
          : 0,
      fixed_wc_days_avg: Number(mean(fixedWcDaysArr).toFixed(2)),
      adaptive_agent_wc_days_avg: Number(mean(agentWcDaysArr).toFixed(2)),
      confidence_intervals_95: {
        fixed_npv_inr: [Math.round(fNpvCi[0]), Math.round(fNpvCi[1])],
        adaptive_npv_inr: [Math.round(aNpvCi[0]), Math.round(aNpvCi[1])],
        adaptive_agent_npv_inr: [Math.round(gNpvCi[0]), Math.round(gNpvCi[1])],
        fixed_loss_pct: [Number(fLossCi[0].toFixed(1)), Number(fLossCi[1].toFixed(1))],
        adaptive_agent_loss_pct: [Number(gLossCi[0].toFixed(1)), Number(gLossCi[1].toFixed(1))],
        adaptive_agent_cure_pct: [Number(gCureCi[0].toFixed(1)), Number(gCureCi[1].toFixed(1))],
      },
    },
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
        loss_pct: Number((100 - fixedRecPct).toFixed(1)),
        npv_inr: fixedNpvAvg,
        cure_rate_pct: fixedCurePct,
        avg_interest_inr: Math.round(fixedInterest / N / 100),
      },
      {
        mode: 'Adaptive Repayment',
        recovery_pct: adaptRecPct,
        loss_pct: Number((100 - adaptRecPct).toFixed(1)),
        npv_inr: adaptNpvAvg,
        cure_rate_pct: adaptCurePct,
        avg_interest_inr: Math.round(adaptInterest / N / 100),
      },
      {
        mode: 'Adaptive + Stress Agent',
        recovery_pct: agentRecPct,
        loss_pct: Number((100 - agentRecPct).toFixed(1)),
        npv_inr: agentNpvAvg,
        cure_rate_pct: agentCurePct,
        avg_interest_inr: Math.round(agentInterest / N / 100),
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
      fNpvs.push(sim.summary.fixed_lender_npv_inr);
      gNpvs.push(sim.summary.adaptive_agent_lender_npv_inr);
      fLoss.push(Number((100 - sim.summary.fixed_lender_recovery_pct).toFixed(2)));
      gLoss.push(Number((100 - sim.summary.adaptive_agent_lender_recovery_pct).toFixed(2)));
      fCure.push(sim.summary.fixed_cure_rate_pct);
      gCure.push(sim.summary.adaptive_agent_cure_rate_pct);
      fWc.push(sim.summary.fixed_wc_days_avg ?? 0);
      gWc.push(sim.summary.adaptive_agent_wc_days_avg ?? 0);
    }

    const avg = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;
    const fCi = bootstrapMeanCi95(fNpvs, 700 + scIdx);
    const gCi = bootstrapMeanCi95(gNpvs, 800 + scIdx);
    const fMean = Math.round(avg(fNpvs));
    const gMean = Math.round(avg(gNpvs));

    return {
      scenario,
      seeds: seedCount,
      merchants_per_seed: merchantCount,
      total_paths: merchantCount * seedCount,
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
      fixed_npv_inr: sim.summary.fixed_lender_npv_inr,
      adaptive_agent_npv_inr: sim.summary.adaptive_agent_lender_npv_inr,
      fixed_default_pct: sim.summary.fixed_default_rate_pct,
      adaptive_agent_default_pct: sim.summary.adaptive_agent_default_rate_pct,
      missed_days_reduction_pct: sim.summary.missed_days_reduction_pct,
    };
  });

  return { scenarioResults, sensitivity };
}
