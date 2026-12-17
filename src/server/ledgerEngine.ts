import type {
  CreditLine,
  LedgerEntry,
  PolicyConfig,
  RepaymentRun,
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
  status: RepaymentRun['status'];
  ruleTrace: RepaymentRun['rule_trace_json'];
}

/**
 * Pure deterministic calculation of Section 4.4 & 4.5 Daily Interest + Adaptive Repayment.
 * Operates strictly in integer paise.
 * Invariants guaranteed:
 *   A1: due <= max(0, net_settlement_t)
 *   A2: net_settlement_t <= 0 -> due = 0, no negative balance
 *   A4: status === 'holiday' -> due = 0, interest still accrues if configured
 */
export function computeDailyRepaymentStep(params: {
  outstandingPrincipal: number;
  accruedInterest: number;
  arrears: number;
  apr: number;
  bandShare: number;
  maxTenureDays: number;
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
    maxTenureDays,
    lineStatus,
    netSettlement,
    policy,
  } = params;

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
      status: 'no_balance',
      ruleTrace: {
        band_share: bandShare,
        share_amt: 0,
        min_daily: 0,
        max_daily: 0,
        outstanding_before: 0,
        capped_by_settlement: false,
        reason_key: 'no_outstanding_balance',
      },
    };
  }

  // Section 4.4: Simple daily accrual on outstanding principal only (no compounding)
  const shouldAccrue =
    lineStatus !== 'holiday' || policy.holiday.interest_accrues;
  const interestAccruedToday = shouldAccrue
    ? Math.round((outstandingPrincipal * apr) / 365)
    : 0;

  const accruedAfter = accruedInterest + interestAccruedToday;
  const outstandingTotal = outstandingPrincipal + accruedAfter;

  // Section 4.5 exact rule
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
      status: 'paused_holiday',
      ruleTrace: {
        band_share: bandShare,
        share_amt: 0,
        min_daily: 0,
        max_daily: 0,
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
      status: 'paused_zero_sales',
      ruleTrace: {
        band_share: bandShare,
        share_amt: 0,
        min_daily: 0,
        max_daily: 0,
        outstanding_before: outstandingTotal,
        capped_by_settlement: true,
        reason_key: 'zero_or_negative_net_settlement',
      },
    };
  }

  const shareAmt = Math.round(bandShare * netSettlement);
  const minDaily = Math.ceil(outstandingTotal / Math.max(1, maxTenureDays));
  const maxDaily = Math.ceil(
    outstandingTotal / Math.max(1, policy.repayment.max_daily_divisor)
  );

  const clamped = Math.max(minDaily, Math.min(maxDaily, shareAmt));
  const targetBeforeNetCap = Math.min(clamped, outstandingTotal);
  const due = Math.min(targetBeforeNetCap, netSettlement);
  const cappedBySettlement = due < targetBeforeNetCap;
  const shortfallToArrears = Math.max(0, targetBeforeNetCap - due);

  // Allocation: accrued interest first, then principal (Section 4.4)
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
    : shareAmt > maxDaily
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
    status,
    ruleTrace: {
      band_share: bandShare,
      share_amt: shareAmt,
      min_daily: minDaily,
      max_daily: maxDaily,
      outstanding_before: outstandingTotal,
      capped_by_settlement: cappedBySettlement,
      reason_key: reasonKey,
    },
  };
}

/**
 * Recomputes balance directly from append-only ledger entries to verify Invariant A3.
 */
export function computeBalanceFromLedger(entries: LedgerEntry[]): number {
  let bal = 0;
  for (const e of entries) {
    if (e.type === 'disburse' || e.type === 'interest') {
      bal += e.amount;
    } else if (
      e.type === 'repayment' ||
      e.type === 'early_repayment' ||
      e.type === 'cooling_off_reversal' ||
      e.type === 'waiver_by_lender'
    ) {
      bal -= e.amount;
    }
  }
  return Math.max(0, bal);
}

/**
 * Computes draw preview scenarios (busy / average / slow days) for Section 11 POST /v1/draws:preview
 */
export function computeDrawPreviewProjection(params: {
  amount: number;
  apr: number;
  bandShare: number;
  medianDailyNet: number;
  maxTenureDays: number;
  policy: PolicyConfig;
}) {
  const { amount, apr, bandShare, medianDailyNet, maxTenureDays, policy } = params;
  const safeBaseline = Math.max(150000, medianDailyNet);

  const simulatePath = (salesMultiplier: number) => {
    let principal = amount;
    let interest = 0;
    let totalInterestPaid = 0;
    let days = 0;
    let firstDayDue = 0;

    while (principal + interest > 0 && days < maxTenureDays * 2) {
      days += 1;
      const step = computeDailyRepaymentStep({
        outstandingPrincipal: principal,
        accruedInterest: interest,
        arrears: 0,
        apr,
        bandShare,
        maxTenureDays,
        lineStatus: 'active',
        netSettlement: Math.round(safeBaseline * salesMultiplier),
        policy,
      });
      if (days === 1) firstDayDue = step.due;
      principal = step.newPrincipal;
      interest = step.newAccruedInterest;
      totalInterestPaid += step.interestPaid;
    }
    return { firstDayDue, days, totalInterestPaid };
  };

  const busy = simulatePath(1.45);
  const avg = simulatePath(1.0);
  const slow = simulatePath(0.55);

  return {
    expected_daily_due: {
      busy_day: busy.firstDayDue,
      average_day: avg.firstDayDue,
      slow_day: slow.firstDayDue,
    },
    estimated_days_to_clear: {
      fast: busy.days,
      average: avg.days,
      slow: slow.days,
    },
    total_cost_scenarios: {
      fast: busy.totalInterestPaid,
      average: avg.totalInterestPaid,
      slow: slow.totalInterestPaid,
    },
  };
}
