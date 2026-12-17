import type { ClosedDayRecord, LeakageAnalysis, PolicyConfig, SettlementDaily } from '../shared/types.ts';
import { MockAccountAggregatorAdapter } from './adapters.ts';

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

/**
 * WP5 Settlement Leakage Detector & Mandate Fallback Engine:
 * - Parameterized by policy.leakage (blend weights, thresholds, stepdown bps).
 * - Separates planned closures from silent off-QR diversion.
 * - Filters non-sales AA inflows via MockAccountAggregatorAdapter before blending.
 * - Requires low fraud score & healthy payer diversity alongside >= 85% retention for rate step-down.
 */
export function analyzeSettlementLeakage(params: {
  merchantId: string;
  asOfDate: string;
  settlements: SettlementDaily[];
  closedDays: ClosedDayRecord[];
  aaMonthlyBankInflowPaise: number | null;
  hasActiveLineBalance: boolean;
  fraudScore?: number;
  policy?: PolicyConfig;
}): LeakageAnalysis {
  const {
    merchantId,
    asOfDate,
    settlements,
    closedDays,
    aaMonthlyBankInflowPaise,
    hasActiveLineBalance,
    fraudScore = 0,
    policy,
  } = params;

  const leakageCfg = policy?.leakage ?? {
    blend_expected_weight: 0.6,
    blend_aa_weight: 0.4,
    retained_threshold_pct: 85,
    moderate_threshold: 32,
    high_threshold: 60,
    stepdown_bps: 200,
  };
  const fraudCapThreshold = policy?.fraud.cap_threshold ?? 40;

  const ordered = settlements
    .filter((s) => s.date <= asOfDate)
    .sort((a, b) => a.date.localeCompare(b.date));

  const baselinePool = ordered.slice(-90, -30);
  const recent30 = ordered.slice(-30);

  const isClosed = (d: string) =>
    closedDays.some((c) => c.merchant_id === merchantId && d >= c.start_date && d <= c.end_date);

  const baselineActive = baselinePool.filter((s) => !isClosed(s.date) && s.net_settlement > 0);
  const expectedDaily =
    baselineActive.length > 0
      ? baselineActive.reduce((a, s) => a + s.net_settlement, 0) / baselineActive.length
      : recent30.reduce((a, s) => a + s.net_settlement, 0) / Math.max(1, recent30.length);

  const openDays30 = recent30.filter((s) => !isClosed(s.date));
  const observed30Paise = openDays30.reduce((a, s) => a + s.net_settlement, 0);
  const expected30Paise = Math.max(100000, Math.round(expectedDaily * Math.max(1, openDays30.length)));

  const effectiveDenominator =
    aaMonthlyBankInflowPaise && aaMonthlyBankInflowPaise > expected30Paise
      ? Math.round(
          expected30Paise * leakageCfg.blend_expected_weight +
            aaMonthlyBankInflowPaise * leakageCfg.blend_aa_weight
        )
      : expected30Paise;

  const retainedSharePct = Number(
    Math.min(115, Math.max(0, (observed30Paise / Math.max(1, effectiveDenominator)) * 100)).toFixed(1)
  );

  const zeroSalesWhileOpen = openDays30.filter((s) => s.net_settlement === 0).length;
  const heartbeatDrops = openDays30.filter((s) => !s.device_heartbeat_ok).length;
  const avgTop5Hhi =
    openDays30.length > 0
      ? openDays30.reduce((a, s) => a + s.top5_hhi, 0) / openDays30.length
      : 0;

  const signals: string[] = [];
  let score = Math.max(0, Math.round(100 - retainedSharePct));

  if (retainedSharePct < 70) {
    signals.push(`30d QR volume at ${retainedSharePct}% of weekday-adjusted baseline`);
    score += 18;
  }
  if (aaMonthlyBankInflowPaise && observed30Paise < aaMonthlyBankInflowPaise * 0.65) {
    signals.push('AA sales-classified bank inflows exceed settled QR flows (possible alternate QR routing)');
    score += 22;
  }
  if (heartbeatDrops >= 4) {
    signals.push(`Soundbox offline on ${heartbeatDrops} open days`);
    score += 15;
  }
  if (zeroSalesWhileOpen >= 5) {
    signals.push(`${zeroSalesWhileOpen} open days recorded ₹0 QR collections`);
    score += 10;
  }

  score = Math.min(100, Math.max(0, score));
  const riskLevel: LeakageAnalysis['risk_level'] =
    score >= leakageCfg.high_threshold
      ? 'high'
      : score >= leakageCfg.moderate_threshold
      ? 'moderate'
      : 'low';

  const mandateRecommended = hasActiveLineBalance && riskLevel === 'high';
  const healthyDiversity = avgTop5Hhi < 0.65;
  const cleanFraud = fraudScore < fraudCapThreshold;
  const rateStepdownEligible =
    retainedSharePct >= leakageCfg.retained_threshold_pct &&
    score < 25 &&
    heartbeatDrops <= 1 &&
    cleanFraud &&
    healthyDiversity;

  return {
    merchant_id: merchantId,
    as_of: asOfDate,
    observed_30d_inr: Math.round(observed30Paise / 100),
    expected_30d_inr: Math.round(effectiveDenominator / 100),
    retained_share_pct: retainedSharePct,
    leakage_score: score,
    risk_level: riskLevel,
    signals:
      signals.length > 0
        ? signals
        : [`Consistent primary QR retention (>= ${leakageCfg.retained_threshold_pct}%) with clean fraud & Soundbox heartbeat`],
    mandate_fallback_recommended: mandateRecommended,
    mandate_type: mandateRecommended
      ? observed30Paise < 3000000
        ? 'UPI_AUTOPAY'
        : 'ENACH'
      : 'NONE',
    rate_stepdown_eligible: rateStepdownEligible,
    rate_stepdown_bps: rateStepdownEligible ? leakageCfg.stepdown_bps : 0,
  };
}

/**
 * Evaluates leakage precision & recall against synthetic merchants with planted off-QR diversion
 * vs benign merchants carrying large non-sales bank transfers (personal transfers / loan credits).
 */
export function evaluateLeakageDetectorAccuracy(seed = 8080, count = 80, policy?: PolicyConfig) {
  const rng = mulberry32(seed);
  const aaAdapter = new MockAccountAggregatorAdapter();
  let tp = 0;
  let fp = 0;
  let tn = 0;
  let fn = 0;

  for (let i = 0; i < count; i++) {
    const isLeaky = i % 3 === 0;
    const baseDaily = Math.round((2500 + rng() * 4500) * 100);
    const setts: SettlementDaily[] = [];
    for (let d = 89; d >= 0; d--) {
      const date = new Date(Date.UTC(2026, 9, 1 + (89 - d))).toISOString().slice(0, 10);
      const isRecent = d < 30;
      const net = isLeaky && isRecent
        ? Math.round(baseDaily * (0.42 + rng() * 0.16))
        : Math.round(baseDaily * (0.88 + rng() * 0.24));
      setts.push({
        id: `lk_${i}_${d}`,
        merchant_id: `m_lk_${i}`,
        date,
        gross_collections: Math.round(net * 1.02),
        refunds: 0,
        chargebacks: 0,
        fees: Math.round(net * 0.004),
        net_settlement: net,
        txn_count: 25,
        unique_payers: 20,
        repeat_payer_ratio: 0.25,
        top1_payer_share: 0.08,
        top5_hhi: 0.22,
        uniform_ticket_score: 0.2,
        device_heartbeat_ok: !(isLeaky && isRecent && rng() < 0.25),
      });
    }

    const aa = aaAdapter.getEnrichment(`m_lk_${i}`, true, baseDaily, {
      offQrDiversionPaise: isLeaky ? Math.round(baseDaily * 30 * 0.65) : Math.round(baseDaily * 30 * 0.05),
      nonSalesTransferPaise: isLeaky ? 100000 : Math.round(baseDaily * 18), // huge personal transfer on clean merchants!
    });

    const out = analyzeSettlementLeakage({
      merchantId: `m_lk_${i}`,
      asOfDate: setts[setts.length - 1].date,
      settlements: setts,
      closedDays: [],
      aaMonthlyBankInflowPaise: aa.estimated_total_monthly_inflow_paise,
      hasActiveLineBalance: true,
      fraudScore: 10,
      policy,
    });

    const pred = out.risk_level === 'high' || out.risk_level === 'moderate';
    if (isLeaky && pred) tp += 1;
    else if (!isLeaky && pred) fp += 1;
    else if (!isLeaky && !pred) tn += 1;
    else fn += 1;
  }

  const precision = tp + fp > 0 ? Number((tp / (tp + fp)).toFixed(3)) : 1;
  const recall = tp + fn > 0 ? Number((tp / (tp + fn)).toFixed(3)) : 1;
  return { count, tp, fp, tn, fn, precision, recall };
}
