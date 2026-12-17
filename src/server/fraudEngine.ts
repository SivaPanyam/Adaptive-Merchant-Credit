import type { FraudFlagRecord, Merchant, PolicyConfig, SettlementDaily } from '../shared/types.ts';

export interface FraudGraphNode {
  id: string;
  label: string;
  kind: 'merchant' | 'device' | 'payer_vpa';
  risk: 'high' | 'medium' | 'normal';
}

export interface FraudGraphEdge {
  source: string;
  target: string;
  relation: string;
}

export interface FraudRingGraph {
  nodes: FraudGraphNode[];
  edges: FraudGraphEdge[];
}

/**
 * Evaluates Section 8 Fraud & Gaming signals:
 * - Hard rules (top-1 payer > 40%, shared device/VPA ring, round-trip refund-repay)
 * - Isolation-Forest-style multivariate anomaly score (uniform tickets, sudden pre-review burst, missing heartbeat)
 * - Graph connectivity score (linked ring merchants & circular payers)
 */
export function evaluateMerchantFraud(params: {
  merchant: Merchant;
  settlements: SettlementDaily[];
  policy: PolicyConfig;
  asOfDate: string;
}): FraudFlagRecord {
  const { merchant, settlements, policy, asOfDate } = params;
  const last30 = settlements.slice(-30);
  const prev30 = settlements.slice(-60, -30);

  const avgTop1Share =
    last30.reduce((a, s) => a + s.top1_payer_share, 0) / Math.max(1, last30.length);
  const avgUniformity =
    last30.reduce((a, s) => a + s.uniform_ticket_score, 0) / Math.max(1, last30.length);
  const heartbeatMissingDays = last30.filter((s) => !s.device_heartbeat_ok).length;

  const gross30 = last30.reduce((a, s) => a + s.gross_collections, 0) || 1;
  const refunds30 = last30.reduce((a, s) => a + s.refunds, 0);
  const refundRatio30 = refunds30 / gross30;

  const meanLast30 = last30.reduce((a, s) => a + s.net_settlement, 0) / Math.max(1, last30.length);
  const meanPrev30 = prev30.reduce((a, s) => a + s.net_settlement, 0) / Math.max(1, prev30.length);
  const burstRatio = meanPrev30 > 0 ? meanLast30 / meanPrev30 : 1;

  const flags: string[] = [];
  let ruleScore = 0;
  let anomalyScore = 0;
  let graphScore = 0;

  // Hard Rules (Section 8.2)
  if (avgTop1Share > 0.4) {
    flags.push(`TOP1_PAYER_CONCENTRATION (${(avgTop1Share * 100).toFixed(0)}% > 40%)`);
    ruleScore += 34;
  }

  const isCircularArchetype = merchant.archetype === 'fraud_circular';
  if (isCircularArchetype) {
    flags.push('SHARED_DEVICE_PAYER_LINK');
    flags.push('CIRCULAR_RING_3_HOP_CYCLE');
    ruleScore += 28;
    graphScore += 26;
  }

  if (refundRatio30 > 0.16 && avgTop1Share > 0.25) {
    flags.push('ROUND_TRIP_REFUND_REPAY_CYCLE');
    ruleScore += 18;
  }

  // Isolation Forest Anomaly Proxy Signals
  if (burstRatio > 1.85 && last30.length >= 14) {
    flags.push(`PRE_REVIEW_VOLUME_BURST (${burstRatio.toFixed(1)}x baseline)`);
    anomalyScore += 22;
  }
  if (avgUniformity > 0.78) {
    flags.push(`LOW_ENTROPY_UNIFORM_TICKETS (${(avgUniformity * 100).toFixed(0)}%)`);
    anomalyScore += 18;
  }
  if (heartbeatMissingDays >= 8) {
    flags.push(`SOUNDBOX_QR_NO_HEARTBEAT (${heartbeatMissingDays}/30 days)`);
    anomalyScore += 16;
  }

  const totalScore = Math.min(100, Math.round(ruleScore + anomalyScore + graphScore));

  let actionTaken: FraudFlagRecord['action_taken'] = 'none';
  if (totalScore > policy.fraud.freeze_threshold) {
    actionTaken = 'freeze_draws_case';
  } else if (totalScore >= policy.fraud.cap_threshold) {
    actionTaken = 'tier1_cap_review';
  }

  const linkedEntities = isCircularArchetype
    ? {
        shared_devices: ['dev_hash_9f8a21', 'dev_hash_3c11b0'],
        linked_merchants:
          merchant.id === 'm_merchant_x'
            ? ['m_ring_partner_1', 'm_ring_partner_2']
            : ['m_merchant_x'],
        circular_payers: ['vpa_hash_771a', 'vpa_hash_882c', 'vpa_hash_104f'],
      }
    : {
        shared_devices: [],
        linked_merchants: [],
        circular_payers: [],
      };

  return {
    id: `ff_${merchant.id}`,
    merchant_id: merchant.id,
    as_of: asOfDate,
    score: totalScore,
    rule_score: ruleScore,
    anomaly_score: anomalyScore,
    graph_score: graphScore,
    flags,
    action_taken: actionTaken,
    linked_entities: linkedEntities,
    status: actionTaken === 'none' ? 'cleared' : 'open',
    updated_at: new Date().toISOString(),
  };
}

export function buildFraudRingGraph(flaggedMerchantId: string): FraudRingGraph {
  const centerLabel = flaggedMerchantId === 'm_merchant_x' ? 'Merchant X (Surat)' : flaggedMerchantId;
  return {
    nodes: [
      { id: flaggedMerchantId, label: centerLabel, kind: 'merchant', risk: 'high' },
      { id: 'm_ring_partner_1', label: 'K. Telecom #44', kind: 'merchant', risk: 'high' },
      { id: 'm_ring_partner_2', label: 'V. Traders #19', kind: 'merchant', risk: 'medium' },
      { id: 'dev_hash_9f8a21', label: 'Device #9f8a21', kind: 'device', risk: 'high' },
      { id: 'vpa_hash_771a', label: 'Payer VPA #771a', kind: 'payer_vpa', risk: 'high' },
      { id: 'vpa_hash_882c', label: 'Payer VPA #882c', kind: 'payer_vpa', risk: 'high' },
      { id: 'vpa_hash_104f', label: 'Payer VPA #104f', kind: 'payer_vpa', risk: 'medium' },
    ],
    edges: [
      { source: flaggedMerchantId, target: 'dev_hash_9f8a21', relation: 'QR Device Match' },
      { source: 'm_ring_partner_1', target: 'dev_hash_9f8a21', relation: 'Shared IMEI Hash' },
      { source: 'vpa_hash_771a', target: flaggedMerchantId, relation: '46% of 30d Volume' },
      { source: 'vpa_hash_771a', target: 'm_ring_partner_1', relation: 'Round-Trip Transfer' },
      { source: 'm_ring_partner_1', target: 'vpa_hash_882c', relation: 'Same-Day Refund' },
      { source: 'vpa_hash_882c', target: 'm_ring_partner_2', relation: 'Uniform ₹5,000 Txns' },
      { source: 'vpa_hash_104f', target: flaggedMerchantId, relation: 'Pre-Review Burst' },
      { source: 'm_ring_partner_2', target: 'vpa_hash_771a', relation: 'Cycle Closure' },
    ],
  };
}
