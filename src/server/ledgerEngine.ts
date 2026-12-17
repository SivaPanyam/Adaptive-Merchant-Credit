import type {
  CreditLine,
  LedgerEntry,
  PolicyConfig,
  RepaymentRun,
  SettlementDaily,
} from '../shared/types.ts';

export interface DailyRepaymentCalcResult {
  due: number;
  collected: number;
  interestPaid: number;
  principalPaid: number;
  shortfallToArrears: number;
  interestAccruedToday: number;
  newPrincipal: number;
  newAccruedInterest: number;
  newArrears: number;
  daysRemaining: number;
  status: RepaymentRun['status'];
  ruleTrace: RepaymentRun['rule_trace_json'];
}

/**
 * Pure deterministic calculation of Section 4.4 & 4.5 Daily Interest + Adaptive Repayment.
 * Operates strictly in integer paise.
 * Fixes P1 tenure cap bug:
 *   min_daily = ceil(outstanding_total / max(1, days_remaining))
 *   so the balance clears inside max_tenure_days rather than decaying geometrically forever.
 */
export function computeDailyRepaymentStep(params: {
  outstandingPrincipal: number;
  accruedInterest: number;
  arrears: number;
  apr: number;
  bandShare: number;
  daysRemaining: number;
  lineStatus: CreditLine['status'];
  netSettlement: number;
  policy: PolicyConfig;
}): DailyRepaymentCalcResult {
  const {
    outstandingPrincipal,
    accruedInterest,
    arrears,
    apr,
    bandShare,
    daysRemaining,
    lineStatus,
    netSettlement,
    policy,
  } = params;

  const safeDaysRem = Math.max(1, Math.round(daysRemaining));
  const totalBeforeAccrual = outstandingPrincipal + accruedInterest;

  if (totalBeforeAccrual <= 0) {
    return {
      due: 0,
      collected: 0,
      interestPaid: 0,
      principalPaid: 0,
      shortfallToArrears: 0,
      interestAccruedToday: 0,
      newPrincipal: 0,
      newAccruedInterest: 0,
      newArrears: 0,
      daysRemaining: safeDaysRem,
      status: 'no_balance',
      ruleTrace: {
        band_share: bandShare,
        share_amt: 0,
        min_daily: 0,
        max_daily: 0,
        days_remaining: safeDaysRem,
        outstanding_before: 0,
        capped_by_settlement: false,
        reason_key: 'no_outstanding_balance',
      },
    };
  }

  const shouldAccrue = lineStatus !== 'holiday' || policy.holiday.interest_accrues;
  const interestAccruedToday = shouldAccrue
    ? Math.round((outstandingPrincipal * apr) / 365)
    : 0;

  const accruedAfter = accruedInterest + interestAccruedToday;
  const outstandingTotal = outstandingPrincipal + accruedAfter;

  if (lineStatus === 'holiday') {
    return {
      due: 0,
      collected: 0,
      interestPaid: 0,
      principalPaid: 0,
      shortfallToArrears: 0,
      interestAccruedToday,
      newPrincipal: outstandingPrincipal,
      newAccruedInterest: accruedAfter,
      newArrears: arrears,
      daysRemaining: safeDaysRem,
      status: 'paused_holiday',
      ruleTrace: {
        band_share: bandShare,
        share_amt: 0,
        min_daily: 0,
        max_daily: 0,
        days_remaining: safeDaysRem,
        outstanding_before: outstandingTotal,
        capped_by_settlement: false,
        reason_key: 'holiday_active_zero_due',
      },
    };
  }

  if (netSettlement <= 0) {
    return {
      due: 0,
      collected: 0,
      interestPaid: 0,
      principalPaid: 0,
      shortfallToArrears: 0,
      interestAccruedToday,
      newPrincipal: outstandingPrincipal,
      newAccruedInterest: accruedAfter,
      newArrears: arrears,
      daysRemaining: safeDaysRem,
      status: 'paused_zero_sales',
      ruleTrace: {
        band_share: bandShare,
        share_amt: 0,
        min_daily: 0,
        max_daily: 0,
        days_remaining: safeDaysRem,
        outstanding_before: outstandingTotal,
        capped_by_settlement: true,
        reason_key: 'zero_or_negative_net_settlement',
      },
    };
  }

  const shareAmt = Math.round(bandShare * netSettlement);
  // True tenure floor using days remaining to due_by (never decays asymptotically!)
  const minDaily = Math.ceil(outstandingTotal / safeDaysRem);
  const maxDaily = Math.ceil(
    outstandingTotal / Math.max(1, policy.repayment.max_daily_divisor)
  );

  // If safeDaysRem <= max_daily_divisor, minDaily >= maxDaily -> honor minDaily up to outstandingTotal
  const upperBound = Math.max(minDaily, maxDaily);
  const clamped = Math.max(minDaily, Math.min(upperBound, shareAmt));
  const targetBeforeNetCap = Math.min(clamped, outstandingTotal);
  const due = Math.min(targetBeforeNetCap, netSettlement);
  const cappedBySettlement = due < targetBeforeNetCap;
  const shortfallToArrears = Math.max(0, targetBeforeNetCap - due);

  const interestPaid = Math.min(due, accruedAfter);
  const principalPaid = Math.min(due - interestPaid, outstandingPrincipal);

  const newAccruedInterest = Math.max(0, accruedAfter - interestPaid);
  const newPrincipal = Math.max(0, outstandingPrincipal - principalPaid);
  const newArrears =
    shortfallToArrears > 0
      ? arrears + shortfallToArrears
      : Math.max(0, arrears - Math.max(0, due - minDaily));

  const status: RepaymentRun['status'] = cappedBySettlement ? 'partial' : 'paid';
  const reasonKey = cappedBySettlement
    ? 'capped_at_todays_net_sales'
    : shareAmt < minDaily
    ? 'minimum_tenure_floor_applied'
    : shareAmt > upperBound
    ? 'daily_cap_applied_busy_day'
    : 'standard_adaptive_share';

  return {
    due,
    collected: due,
    interestPaid,
    principalPaid,
    shortfallToArrears,
    interestAccruedToday,
    newPrincipal,
    newAccruedInterest,
    newArrears,
    daysRemaining: safeDaysRem,
    status,
    ruleTrace: {
      band_share: bandShare,
      share_amt: shareAmt,
      min_daily: minDaily,
      max_daily: upperBound,
      days_remaining: safeDaysRem,
      outstanding_before: outstandingTotal,
      capped_by_settlement: cappedBySettlement,
      reason_key: reasonKey,
    },
  };
}

/**
 * Recomputes balance directly from append-only ledger entries to verify Invariant A3.
 */
export function computeBalanceFromLedger(entries: readonly LedgerEntry[]): number {
  let bal = 0;
  for (const e of entries) {
    if (e.type === 'disburse' || e.type === 'interest') {
      bal += e.amount;
    } else if (
      e.type === 'repayment' ||
      e.type === 'early_repayment' ||
      e.type === 'cooling_off_reversal' ||
      e.type === 'reversal' ||
      e.type === 'waiver_by_lender'
    ) {
      bal -= e.amount;
    }
  }
  return Math.max(0, bal);
}

/**
 * P3 Merchant-Specific Bootstrapped KFS Scenarios:
 * Bootstraps 100 simulated repayment trajectories directly from this merchant's
 * own weekday-indexed historical settlements (no ₹1,500 floor, no fixed 1.45/1.0/0.55 multipliers!).
 * Reports P10 (fast), P50 (median), and P90 (slow) days-to-clear & total interest cost.
 */
export function computeDrawPreviewProjection(params: {
  amount: number;
  apr: number;
  bandShare: number;
  settlements: SettlementDaily[];
  maxTenureDays: number;
  policy: PolicyConfig;
}) {
  const { amount, apr, bandShare, settlements, maxTenureDays, policy } = params;

  const recent90 = settlements.slice(-90);
  const byWd: number[][] = [[], [], [], [], [], [], []];
  for (const s of recent90) {
    const wd = new Date(`${s.date}T00:00:00Z`).getUTCDay();
    byWd[wd].push(s.net_settlement);
  }
  const allVals = recent90.map((s) => s.net_settlement);
  const safeFallback = allVals.length > 0 ? allVals : [100000];

  // Deterministic PRNG seeded on merchant's empirical distribution
  let rngState = (amount ^ (recent90.length * 997)) >>> 0 || 42;
  const nextRand = () => {
    rngState = (rngState * 1664525 + 1013904223) >>> 0;
    return rngState / 4294967296;
  };

  const runs: Array<{ days: number; totalInterest: number; avgDailyDue: number }> = [];
  const N_BOOT = 90;

  for (let b = 0; b < N_BOOT; b++) {
    let principal = amount;
    let interest = 0;
    let totalInterest = 0;
    let totalPaid = 0;
    let day = 0;

    while (principal + interest > 0 && day < maxTenureDays * 2) {
      const wd = (day + 1) % 7;
      const pool = byWd[wd].length > 0 ? byWd[wd] : safeFallback;
      const sampledNet = pool[Math.floor(nextRand() * pool.length)];

      const step = computeDailyRepaymentStep({
        outstandingPrincipal: principal,
        accruedInterest: interest,
        arrears: 0,
        apr,
        bandShare,
        daysRemaining: Math.max(1, maxTenureDays - day),
        lineStatus: 'active',
        netSettlement: sampledNet,
        policy,
      });
      principal = step.newPrincipal;
      interest = step.newAccruedInterest;
      totalInterest += step.interestPaid;
      totalPaid += step.collected;
      day += 1;
    }

    runs.push({
      days: day,
      totalInterest,
      avgDailyDue: Math.round(totalPaid / Math.max(1, day)),
    });
  }

  const byDaysAsc = [...runs].sort((a, b) => a.days - b.days);
  const byCostAsc = [...runs].sort((a, b) => a.totalInterest - b.totalInterest);

  const p10Idx = Math.floor(N_BOOT * 0.1);
  const p50Idx = Math.floor(N_BOOT * 0.5);
  const p90Idx = Math.min(N_BOOT - 1, Math.floor(N_BOOT * 0.9));

  const sortedNets = [...safeFallback].sort((a, b) => a - b);
  const netP90 = sortedNets[Math.min(sortedNets.length - 1, Math.floor(sortedNets.length * 0.9))];
  const netP50 = sortedNets[Math.floor(sortedNets.length * 0.5)];
  const netP10 = sortedNets[Math.floor(sortedNets.length * 0.1)];

  const stepAt = (net: number) =>
    computeDailyRepaymentStep({
      outstandingPrincipal: amount,
      accruedInterest: 0,
      arrears: 0,
      apr,
      bandShare,
      daysRemaining: maxTenureDays,
      lineStatus: 'active',
      netSettlement: net,
      policy,
    }).due;

  return {
    expected_daily_due: {
      busy_day: stepAt(netP90),
      average_day: stepAt(netP50),
      slow_day: stepAt(netP10),
    },
    estimated_days_to_clear: {
      fast: byDaysAsc[p10Idx].days,
      average: byDaysAsc[p50Idx].days,
      slow: byDaysAsc[p90Idx].days,
    },
    total_cost_scenarios: {
      fast: byCostAsc[p10Idx].totalInterest,
      average: byCostAsc[p50Idx].totalInterest,
      slow: byCostAsc[p90Idx].totalInterest,
    },
  };
}
