import type { PolicyConfig } from '../../shared/types.ts';
import type { Clock } from '../clock.ts';
import type { CloudEventEnvelope, EmbeddedPorts, LenderDecisionResponse } from './types.ts';

export interface EmbeddedStressCheckResult {
  merchant_id: string;
  lender_id: string;
  advisory_only: true;
  stress_score: number;
  estimated_drop_pct: number;
  fraud_risk_score: number;
  lender_decision: LenderDecisionResponse;
  events_emitted: number;
}

/**
 * Pure embedded-mode decision workflow that depends ONLY on the 9 host ports + PolicyConfig + Clock.
 * Zero direct imports of demo auth, SQLite/store, Express app, or React UI.
 */
export async function runEmbeddedStressCheck(params: {
  merchant_id: string;
  lender_id: string;
  ports: EmbeddedPorts;
  policy: PolicyConfig;
  clock?: Clock;
}): Promise<EmbeddedStressCheckResult> {
  const { merchant_id, lender_id, ports, policy, clock } = params;
  const nowIso = clock ? clock.now().toISOString() : new Date().toISOString();

  // 1. Read-only settlement history from host port
  const settlements = ports.settlements.getDailySettlements(merchant_id);
  const recent = settlements.slice(-7);
  const baselineSlice = settlements.slice(-37, -7);
  const avg = (arr: number[]) => (arr.length > 0 ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);
  const baseMean = avg(baselineSlice.map((s) => s.net_settlement));
  const recentMean = avg(recent.map((s) => s.net_settlement));
  const estimatedDropPct =
    baseMean > 0 ? Number(Math.max(0, ((baseMean - recentMean) / baseMean) * 100).toFixed(1)) : 0;

  // 2. Consume external risk/fraud signals from host port (no duplicate fraud engine)
  const riskSig = ports.riskSignals.getMerchantSignals(merchant_id);

  // Compute simple transparent advisory stress score (0..100)
  const stressScore = Math.min(100, Math.round(estimatedDropPct * 1.4));
  const reasonCodes: string[] = [];
  if (estimatedDropPct >= 30) reasonCodes.push('sustained_sales_drop');
  if (riskSig.fraud_risk_score >= policy.fraud.cap_threshold) reasonCodes.push('external_fraud_signal');
  if (reasonCodes.length === 0) reasonCodes.push('within_normal_range');

  const proposedOptions: Array<'none' | 'nudge_only' | 'holiday' | 'restructure' | 'human_review'> =
    riskSig.fraud_risk_score >= policy.fraud.cap_threshold
      ? ['human_review']
      : stressScore >= policy.stress.high
      ? ['holiday', 'human_review']
      : stressScore >= policy.stress.watch
      ? ['nudge_only']
      : ['none'];

  let eventsEmitted = 0;
  const emit = <T extends Record<string, unknown>>(type: CloudEventEnvelope['type'], data: T) => {
    ports.eventExport.publish({
      specversion: '1.0',
      id: `evt_${Date.now().toString(36)}_${eventsEmitted}_${Math.floor(Math.random() * 10000)}`,
      source: 'urn:adaptive-merchant-credit:embedded-core',
      type,
      time: nowIso,
      datacontenttype: 'application/json',
      subject: merchant_id,
      data,
    });
    eventsEmitted += 1;
  };

  if (stressScore >= policy.stress.watch) {
    emit('in.amc.stress.detected.v1', {
      merchant_id,
      lender_id,
      stress_score: stressScore,
      estimated_drop_pct: estimatedDropPct,
      advisory_only: true,
    });
  }

  // 3. Advisory-by-default handoff: lender decides
  const decision = ports.lenderDecision.evaluateAndDecide({
    lender_id,
    merchant_id,
    trigger: 'stress_early_warning',
    signals: {
      stress_score: stressScore,
      fraud_signal_score: riskSig.fraud_risk_score,
      estimated_drop_pct: estimatedDropPct,
      leakage_detected: false,
    },
    reason_codes: reasonCodes,
    proposed_options: proposedOptions,
  });
  ports.lenderDecision.recordDecision(decision);

  emit('in.amc.lender.decision.v1', {
    decision_id: decision.decision_id,
    lender_id: decision.lender_id,
    merchant_id: decision.merchant_id,
    selected_action: decision.selected_action,
    approved: decision.approved,
    advisory_only: decision.advisory_only,
  });

  // 4. Report advisory signal back to host risk platform if elevated
  if (stressScore >= policy.stress.watch) {
    ports.riskSignals.reportAdvisorySignal({
      merchant_id,
      signal_type: 'stress_watch',
      score: stressScore,
      reason_codes: reasonCodes,
    });
  }

  await ports.eventExport.flush();

  return {
    merchant_id,
    lender_id,
    advisory_only: true,
    stress_score: stressScore,
    estimated_drop_pct: estimatedDropPct,
    fraud_risk_score: riskSig.fraud_risk_score,
    lender_decision: decision,
    events_emitted: eventsEmitted,
  };
}
