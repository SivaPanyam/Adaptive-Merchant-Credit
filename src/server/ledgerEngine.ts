import type {
  CollectionMode,
  CreditLine,
  LedgerEntry,
  PolicyConfig,
  RepaymentRun,
  SettlementDaily,
} from '../shared/types.ts';

export interface DailyDueCalcResult {
  due: number;
  shortfallToArrears: number;
  interestAccruedToday: number;
  accruedAfter: number;
  minDaily: number;
  maxDaily: number;
  daysRemaining: number;
  baseStatus: Exclude<RepaymentRun['status'], 'scheduled_sweep'>;
  ruleTrace: RepaymentRun['rule_trace_json'];
}

export interface AppliedPaymentResult {
  collected: number;
  interestPaid: number;
  principalPaid: number;
  newPrincipal: number;
  newAccruedInterest: number;
}

export interface DailyRepaymentCalcResult {
  due: number;
  collected: number;
  scheduledDebitAmount: number;
  cappedByMandateLimit: boolean;
  excessOverDebitCap: number;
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

export function applyCollectedPayment(params: {
  outstandingPrincipal: number;
  accruedInterest: number;
  collectedAmount: number;
}): AppliedPaymentResult {
  const { outstandingPrincipal, accruedInterest, collectedAmount } = params;
  const totalOut = Math.max(0, outstandingPrincipal + accruedInterest);
  const collected = Math.max(0, Math.min(collectedAmount, totalOut));
  const interestPaid = Math.min(collected, Math.max(0, accruedInterest));
  const principalPaid = Math.min(collected - interestPaid, Math.max(0, outstandingPrincipal));
  return {
    collected,
    interestPaid,
    principalPaid,
    newAccruedInterest: Math.max(0, accruedInterest - interestPaid),
    newPrincipal: Math.max(0, outstandingPrincipal - principalPaid),
  };
}

export function computeDailyDueStep(params: {
  outstandingPrincipal: number;
  accruedInterest: number;
  apr: number;
  bandShare: number;
  daysRemaining: number;
  lineStatus: CreditLine['status'];
  netSettlement: number;
  policy: PolicyConfig;
}): DailyDueCalcResult {
  const {
    outstandingPrincipal,
    accruedInterest,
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
      shortfallToArrears: 0,
      interestAccruedToday: 0,
      accruedAfter: 0,
      minDaily: 0,
      maxDaily: 0,
      daysRemaining: safeDaysRem,
      baseStatus: 'no_balance',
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
      shortfallToArrears: 0,
      interestAccruedToday,
      accruedAfter,
      minDaily: 0,
      maxDaily: 0,
      daysRemaining: safeDaysRem,
      baseStatus: 'paused_holiday',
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
      shortfallToArrears: 0,
      interestAccruedToday,
      accruedAfter,
      minDaily: 0,
      maxDaily: 0,
      daysRemaining: safeDaysRem,
      baseStatus: 'paused_zero_sales',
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
  const minDaily = Math.ceil(outstandingTotal / safeDaysRem);
  const maxDaily = Math.ceil(
    outstandingTotal / Math.max(1, policy.repayment.max_daily_divisor)
  );

  const upperBound = Math.max(minDaily, maxDaily);
  const clamped = Math.max(minDaily, Math.min(upperBound, shareAmt));
  const targetBeforeNetCap = Math.min(clamped, outstandingTotal);
  const due = Math.min(targetBeforeNetCap, netSettlement);
  const cappedBySettlement = due < targetBeforeNetCap;
  const shortfallToArrears = Math.max(0, targetBeforeNetCap - due);

  const baseStatus: Exclude<RepaymentRun['status'], 'scheduled_sweep'> = cappedBySettlement ? 'partial' : 'paid';
  const reasonKey = cappedBySettlement
    ? 'capped_at_todays_net_sales'
    : shareAmt < minDaily
    ? 'minimum_tenure_floor_applied'
    : shareAmt > upperBound
    ? 'daily_cap_applied_busy_day'
    : 'standard_adaptive_share';

  return {
    due,
    shortfallToArrears,
    interestAccruedToday,
    accruedAfter,
    minDaily,
    maxDaily: upperBound,
    daysRemaining: safeDaysRem,
    baseStatus,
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
 * Pure deterministic calculation of Section 4.4 & 4.5 Daily Interest + Adaptive Repayment.
 * Operates strictly in integer paise.
 * Supports both 'settle_then_sweep' (day t computes due & schedules pre-notified sweep)
 * and 'deduct_at_source' ([CONFIRM: may not be permitted]).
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
  collectionMode?: CollectionMode;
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

  const mode: CollectionMode = params.collectionMode ?? policy.collection_mode ?? 'settle_then_sweep';
  const dueStep = computeDailyDueStep({
    outstandingPrincipal,
    accruedInterest,
    apr,
    bandShare,
    daysRemaining,
    lineStatus,
    netSettlement,
    policy,
  });

  if (dueStep.baseStatus === 'no_balance') {
    return {
      due: 0,
      collected: 0,
      scheduledDebitAmount: 0,
      cappedByMandateLimit: false,
      excessOverDebitCap: 0,
      interestPaid: 0,
      principalPaid: 0,
      shortfallToArrears: 0,
      interestAccruedToday: 0,
      newPrincipal: 0,
      newAccruedInterest: 0,
      newArrears: 0,
      daysRemaining: dueStep.daysRemaining,
      status: 'no_balance',
      ruleTrace: { ...dueStep.ruleTrace, collection_mode: mode },
    };
  }

  if (mode === 'settle_then_sweep') {
    const maxDebitCap = policy.collection?.max_debit_per_attempt_paise ?? 1_500_000;
    const scheduledDebitAmount = Math.min(dueStep.due, maxDebitCap);
    const cappedByMandateLimit = dueStep.due > maxDebitCap;
    const excessOverDebitCap = Math.max(0, dueStep.due - scheduledDebitAmount);
    const newArrears = arrears + dueStep.shortfallToArrears;
    const status: RepaymentRun['status'] =
      dueStep.due > 0 ? 'scheduled_sweep' : dueStep.baseStatus;

    return {
      due: dueStep.due,
      collected: 0,
      scheduledDebitAmount,
      cappedByMandateLimit,
      excessOverDebitCap,
      interestPaid: 0,
      principalPaid: 0,
      shortfallToArrears: dueStep.shortfallToArrears,
      interestAccruedToday: dueStep.interestAccruedToday,
      newPrincipal: outstandingPrincipal,
      newAccruedInterest: dueStep.accruedAfter,
      newArrears,
      daysRemaining: dueStep.daysRemaining,
      status,
      ruleTrace: {
        ...dueStep.ruleTrace,
        collection_mode: mode,
        scheduled_debit_paise: scheduledDebitAmount,
        capped_by_mandate_limit: cappedByMandateLimit,
        excess_over_debit_cap_paise: excessOverDebitCap,
      },
    };
  }

  // deduct_at_source [CONFIRM: may not be permitted]
  const applied = applyCollectedPayment({
    outstandingPrincipal,
    accruedInterest: dueStep.accruedAfter,
    collectedAmount: dueStep.due,
  });

  const newArrears =
    dueStep.shortfallToArrears > 0
      ? arrears + dueStep.shortfallToArrears
      : Math.max(0, arrears - Math.max(0, dueStep.due - dueStep.minDaily));

  return {
    due: dueStep.due,
    collected: applied.collected,
    scheduledDebitAmount: applied.collected,
    cappedByMandateLimit: false,
    excessOverDebitCap: 0,
    interestPaid: applied.interestPaid,
    principalPaid: applied.principalPaid,
    shortfallToArrears: dueStep.shortfallToArrears,
    interestAccruedToday: dueStep.interestAccruedToday,
    newPrincipal: applied.newPrincipal,
    newAccruedInterest: applied.newAccruedInterest,
    newArrears,
    daysRemaining: dueStep.daysRemaining,
    status: dueStep.baseStatus,
    ruleTrace: {
      ...dueStep.ruleTrace,
      collection_mode: mode,
      scheduled_debit_paise: applied.collected,
      capped_by_mandate_limit: false,
      excess_over_debit_cap_paise: 0,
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

  const mode: CollectionMode = policy.collection_mode ?? 'settle_then_sweep';
  const lagDays = Math.max(1, Math.ceil((policy.collection?.notification_lag_hours ?? 24) / 24));
  const maxDebitsPerDay = Math.max(1, policy.collection?.max_debits_per_day ?? 1);

  for (let b = 0; b < N_BOOT; b++) {
    let principal = amount;
    let interest = 0;
    let totalInterest = 0;
    let totalPaid = 0;
    let day = 0;
    const pendingSweeps: Array<{ readyDay: number; amount: number }> = [];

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
        collectionMode: mode,
      });
      principal = step.newPrincipal;
      interest = step.newAccruedInterest;

      if (mode === 'settle_then_sweep') {
        if (step.scheduledDebitAmount > 0) {
          pendingSweeps.push({ readyDay: day + lagDays, amount: step.scheduledDebitAmount });
        }
        let debitsToday = 0;
        while (
          pendingSweeps.length > 0 &&
          pendingSweeps[0].readyDay <= day &&
          debitsToday < maxDebitsPerDay &&
          principal + interest > 0
        ) {
          const item = pendingSweeps.shift()!;
          debitsToday += 1;
          const applied = applyCollectedPayment({
            outstandingPrincipal: principal,
            accruedInterest: interest,
            collectedAmount: item.amount,
          });
          principal = applied.newPrincipal;
          interest = applied.newAccruedInterest;
          totalInterest += applied.interestPaid;
          totalPaid += applied.collected;
        }
      } else {
        totalInterest += step.interestPaid;
        totalPaid += step.collected;
      }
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
      collectionMode: mode,
    }).scheduledDebitAmount;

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
