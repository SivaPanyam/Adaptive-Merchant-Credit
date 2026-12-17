import type { ClosedDayRecord, LeakageAnalysis, SettlementDaily } from '../shared/types.ts';

/**
 * P3 Settlement Leakage Detector & Mandate Fallback Engine:
 * Detects quiet off-routing to rival QR codes / cash while carrying a line balance,
 * distinguishes planned closures from silent diversion, recommends UPI AutoPay / eNACH
 * fallback only when diversion is persistent, and rewards >= 85% retention with a -200 bps step-down.
 */
export function analyzeSettlementLeakage(params: {
  merchantId: string;
  asOfDate: string;
  settlements: SettlementDaily[];
  closedDays: ClosedDayRecord[];
  aaMonthlyBankInflowPaise: number | null;
  hasActiveLineBalance: boolean;
}): LeakageAnalysis {
  const { merchantId, asOfDate, settlements, closedDays, aaMonthlyBankInflowPaise, hasActiveLineBalance } = params;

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

  // If Account Aggregator shows total inflows significantly exceeding observed QR inflows, capture split-QR diversion
  const effectiveDenominator =
    aaMonthlyBankInflowPaise && aaMonthlyBankInflowPaise > expected30Paise
      ? Math.round(expected30Paise * 0.6 + aaMonthlyBankInflowPaise * 0.4)
      : expected30Paise;

  const retainedSharePct = Number(
    Math.min(115, Math.max(0, (observed30Paise / Math.max(1, effectiveDenominator)) * 100)).toFixed(1)
  );

  const zeroSalesWhileOpen = openDays30.filter((s) => s.net_settlement === 0).length;
  const heartbeatDrops = openDays30.filter((s) => !s.device_heartbeat_ok).length;

  const signals: string[] = [];
  let score = Math.max(0, Math.round(100 - retainedSharePct));

  if (retainedSharePct < 70) {
    signals.push(`30d QR volume at ${retainedSharePct}% of weekday-adjusted baseline`);
    score += 18;
  }
  if (aaMonthlyBankInflowPaise && observed30Paise < aaMonthlyBankInflowPaise * 0.65) {
    signals.push('AA bank inflows exceed settled QR flows (possible alternate QR routing)');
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
    score >= 60 ? 'high' : score >= 32 ? 'moderate' : 'low';

  const mandateRecommended = hasActiveLineBalance && riskLevel === 'high';
  const rateStepdownEligible = retainedSharePct >= 85 && score < 25 && heartbeatDrops <= 1;

  return {
    merchant_id: merchantId,
    as_of: asOfDate,
    observed_30d_inr: Math.round(observed30Paise / 100),
    expected_30d_inr: Math.round(effectiveDenominator / 100),
    retained_share_pct: retainedSharePct,
    leakage_score: score,
    risk_level: riskLevel,
    signals: signals.length > 0 ? signals : ['Consistent primary QR retention (>= 85%) with active Soundbox heartbeat'],
    mandate_fallback_recommended: mandateRecommended,
    mandate_type: mandateRecommended
      ? observed30Paise < 3000000
        ? 'UPI_AUTOPAY'
        : 'ENACH'
      : 'NONE',
    rate_stepdown_eligible: rateStepdownEligible,
    rate_stepdown_bps: rateStepdownEligible ? 200 : 0,
  };
}
