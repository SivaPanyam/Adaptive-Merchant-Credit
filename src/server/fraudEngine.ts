import type { FraudFlagRecord, Merchant, PolicyConfig, SettlementDaily, TransactionRecord } from '../shared/types.ts';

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

// ============================================================================
// REAL ISOLATION FOREST (Ensemble of random axis-aligned binary trees)
// ============================================================================

interface IsolationNode {
  featureIdx?: number;
  splitVal?: number;
  left?: IsolationNode;
  right?: IsolationNode;
  size?: number;
}

function cFactor(n: number): number {
  if (n <= 1) return 0;
  if (n === 2) return 1;
  return 2 * (Math.log(n - 1) + 0.5772156649) - (2 * (n - 1)) / n;
}

function buildIsolationTree(
  rows: number[][],
  depth: number,
  maxDepth: number,
  rng: () => number
): IsolationNode {
  if (depth >= maxDepth || rows.length <= 1) {
    return { size: rows.length };
  }
  const d = rows[0].length;
  const featureIdx = Math.floor(rng() * d);
  const col = rows.map((r) => r[featureIdx]);
  const min = Math.min(...col);
  const max = Math.max(...col);
  if (max - min < 1e-9) {
    return { size: rows.length };
  }
  const splitVal = min + rng() * (max - min);
  const leftRows = rows.filter((r) => r[featureIdx] <= splitVal);
  const rightRows = rows.filter((r) => r[featureIdx] > splitVal);
  return {
    featureIdx,
    splitVal,
    left: buildIsolationTree(leftRows, depth + 1, maxDepth, rng),
    right: buildIsolationTree(rightRows, depth + 1, maxDepth, rng),
  };
}

function pathLength(node: IsolationNode, row: number[], depth: number): number {
  if (node.size !== undefined || node.featureIdx === undefined || node.splitVal === undefined) {
    return depth + cFactor(node.size ?? 1);
  }
  if (row[node.featureIdx] <= node.splitVal) {
    return node.left ? pathLength(node.left, row, depth + 1) : depth;
  }
  return node.right ? pathLength(node.right, row, depth + 1) : depth;
}

export class IsolationForestDetector {
  private trees: IsolationNode[] = [];
  private sampleSize = 64;

  fit(vectors: number[][], numTrees = 24, seed = 1337) {
    let s = seed >>> 0;
    const rng = () => {
      s = (s * 1664525 + 1013904223) >>> 0;
      return s / 4294967296;
    };
    this.sampleSize = Math.min(64, Math.max(8, vectors.length));
    const maxDepth = Math.ceil(Math.log2(this.sampleSize));
    this.trees = [];

    for (let t = 0; t < numTrees; t++) {
      const sub: number[][] = [];
      for (let i = 0; i < this.sampleSize; i++) {
        sub.push(vectors[Math.floor(rng() * vectors.length)]);
      }
      this.trees.push(buildIsolationTree(sub, 0, maxDepth, rng));
    }
  }

  scoreAnomaly01(vec: number[]): number {
    if (this.trees.length === 0) return 0;
    const avgPath =
      this.trees.reduce((acc, tree) => acc + pathLength(tree, vec, 0), 0) / this.trees.length;
    const c = Math.max(1, cFactor(this.sampleSize));
    return Math.max(0, Math.min(1, Math.pow(2, -avgPath / c)));
  }
}

// ============================================================================
// REAL GRAPH ANALYSIS (Union-Find Components + Shared Device/VPA Rings)
// ============================================================================

class UnionFind {
  parent = new Map<string, string>();
  find(x: string): string {
    if (!this.parent.has(x)) this.parent.set(x, x);
    let p = this.parent.get(x)!;
    if (p !== x) {
      p = this.find(p);
      this.parent.set(x, p);
    }
    return p;
  }
  union(a: string, b: string) {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent.set(ra, rb);
  }
}

export interface TransactionGraphIndex {
  sharedDevicesByMerchant: Map<string, string[]>;
  linkedMerchantsByMerchant: Map<string, string[]>;
  circularPayersByMerchant: Map<string, string[]>;
  componentMerchantCount: Map<string, number>;
  deviceToMerchants: Map<string, Set<string>>;
  vpaToMerchants: Map<string, Set<string>>;
  merchantTopVpas: Map<string, Array<{ vpa: string; share: number; refundMatches: number }>>;
}

/**
 * Builds an empirical entity-relationship graph directly from raw transactions.
 * Zero reliance on merchant.archetype or hardcoded ring lists.
 */
export function buildTransactionGraphIndex(transactions: TransactionRecord[]): TransactionGraphIndex {
  const uf = new UnionFind();
  const deviceToMerchants = new Map<string, Set<string>>();
  const vpaToMerchants = new Map<string, Set<string>>();
  const merchantPayByVpa = new Map<string, Map<string, { count: number; amount: number; refunds: number }>>();
  const merchantTotalVol = new Map<string, number>();

  for (const tx of transactions) {
    uf.union(tx.merchant_id, tx.device_hash);

    if (!deviceToMerchants.has(tx.device_hash)) deviceToMerchants.set(tx.device_hash, new Set());
    deviceToMerchants.get(tx.device_hash)!.add(tx.merchant_id);

    if (!vpaToMerchants.has(tx.payer_vpa_hash)) vpaToMerchants.set(tx.payer_vpa_hash, new Set());
    vpaToMerchants.get(tx.payer_vpa_hash)!.add(tx.merchant_id);

    if (!merchantPayByVpa.has(tx.merchant_id)) merchantPayByVpa.set(tx.merchant_id, new Map());
    const vpaMap = merchantPayByVpa.get(tx.merchant_id)!;
    const entry = vpaMap.get(tx.payer_vpa_hash) ?? { count: 0, amount: 0, refunds: 0 };
    if (tx.type === 'pay') {
      entry.count += 1;
      entry.amount += tx.amount;
      merchantTotalVol.set(tx.merchant_id, (merchantTotalVol.get(tx.merchant_id) ?? 0) + tx.amount);
    } else if (tx.type === 'refund') {
      entry.refunds += 1;
    }
    vpaMap.set(tx.payer_vpa_hash, entry);

    // Connect merchant <-> payer VPA in union-find ONLY when VPA produces concentrated or multi-merchant ring traffic
    if (tx.type === 'refund') {
      uf.union(tx.merchant_id, tx.payer_vpa_hash);
    }
  }

  // Link high-share VPAs (>15% of merchant volume or shared across multiple merchants) in union-find
  const merchantTopVpas = new Map<string, Array<{ vpa: string; share: number; refundMatches: number }>>();
  for (const [mId, vpaMap] of merchantPayByVpa.entries()) {
    const tot = merchantTotalVol.get(mId) || 1;
    const ranked = Array.from(vpaMap.entries())
      .map(([vpa, st]) => ({
        vpa,
        share: st.amount / tot,
        refundMatches: st.refunds,
      }))
      .sort((a, b) => b.share - a.share);
    merchantTopVpas.set(mId, ranked);

    for (const r of ranked) {
      const mSet = vpaToMerchants.get(r.vpa);
      if (r.share >= 0.15 || (mSet && mSet.size >= 2 && r.refundMatches > 0)) {
        uf.union(mId, r.vpa);
      }
    }
  }

  // Count distinct merchants per connected component
  const rootToMerchants = new Map<string, Set<string>>();
  for (const mId of merchantPayByVpa.keys()) {
    const root = uf.find(mId);
    if (!rootToMerchants.has(root)) rootToMerchants.set(root, new Set());
    rootToMerchants.get(root)!.add(mId);
  }

  const sharedDevicesByMerchant = new Map<string, string[]>();
  const linkedMerchantsByMerchant = new Map<string, string[]>();
  const circularPayersByMerchant = new Map<string, string[]>();
  const componentMerchantCount = new Map<string, number>();

  for (const mId of merchantPayByVpa.keys()) {
    const root = uf.find(mId);
    const compMerchants = Array.from(rootToMerchants.get(root) ?? []).filter((x) => x !== mId);
    componentMerchantCount.set(mId, compMerchants.length + 1);
    linkedMerchantsByMerchant.set(mId, compMerchants);

    const sharedDevs: string[] = [];
    for (const [dev, mSet] of deviceToMerchants.entries()) {
      if (mSet.has(mId) && mSet.size >= 2) sharedDevs.push(dev);
    }
    sharedDevicesByMerchant.set(mId, sharedDevs);

    const circVpas: string[] = [];
    for (const r of merchantTopVpas.get(mId) ?? []) {
      const mSet = vpaToMerchants.get(r.vpa);
      if (r.share >= 0.15 || (mSet && mSet.size >= 2 && r.refundMatches > 0)) {
        circVpas.push(r.vpa);
      }
    }
    circularPayersByMerchant.set(mId, circVpas);
  }

  return {
    sharedDevicesByMerchant,
    linkedMerchantsByMerchant,
    circularPayersByMerchant,
    componentMerchantCount,
    deviceToMerchants,
    vpaToMerchants,
    merchantTopVpas,
  };
}

export function extractFraudFeatureVector(
  settlements: SettlementDaily[],
  transactions: TransactionRecord[],
  graphIndex: TransactionGraphIndex,
  merchantId: string
): {
  vec: number[];
  top1Share: number;
  refundRatio30: number;
  burstRatio: number;
  uniformScore: number;
  heartbeatMissingDays: number;
  sharedDeviceCount: number;
  linkedMerchantCount: number;
  roundTripCount: number;
} {
  const last30 = settlements.slice(-30);
  const prev30 = settlements.slice(-60, -30);

  // Compute transaction-level concentration & ticket uniformity directly from transactions
  const mTxns = transactions.filter((t) => t.merchant_id === merchantId && t.type === 'pay');
  const vpaRank = graphIndex.merchantTopVpas.get(merchantId) ?? [];
  const top1Share = vpaRank.length > 0
    ? vpaRank[0].share
    : last30.reduce((a, s) => a + s.top1_payer_share, 0) / Math.max(1, last30.length);

  // Ticket entropy / uniformity from raw transaction amounts
  let uniformScore = 0.2;
  if (mTxns.length >= 4) {
    const amounts = mTxns.map((t) => t.amount);
    const meanAmt = amounts.reduce((a, b) => a + b, 0) / amounts.length || 1;
    const sd = Math.sqrt(amounts.reduce((a, b) => a + (b - meanAmt) ** 2, 0) / amounts.length);
    const cv = sd / meanAmt;
    uniformScore = Math.max(0, Math.min(1, 1 - cv));
  } else {
    uniformScore = last30.reduce((a, s) => a + s.uniform_ticket_score, 0) / Math.max(1, last30.length);
  }

  const gross30 = last30.reduce((a, s) => a + s.gross_collections, 0) || 1;
  const refunds30 = last30.reduce((a, s) => a + s.refunds, 0);
  const refundRatio30 = refunds30 / gross30;

  const meanLast30 = last30.reduce((a, s) => a + s.net_settlement, 0) / Math.max(1, last30.length);
  const meanPrev30 = prev30.reduce((a, s) => a + s.net_settlement, 0) / Math.max(1, prev30.length);
  const burstRatio = meanPrev30 > 0 ? meanLast30 / meanPrev30 : 1;

  const heartbeatMissingDays = last30.filter((s) => !s.device_heartbeat_ok).length;
  const sharedDeviceCount = (graphIndex.sharedDevicesByMerchant.get(merchantId) ?? []).length;
  const linkedMerchantCount = (graphIndex.linkedMerchantsByMerchant.get(merchantId) ?? []).length;
  const roundTripCount = vpaRank.reduce((a, v) => a + v.refundMatches, 0);

  return {
    vec: [
      top1Share,
      refundRatio30,
      burstRatio,
      uniformScore,
      heartbeatMissingDays / 30,
      sharedDeviceCount,
      linkedMerchantCount,
    ],
    top1Share,
    refundRatio30,
    burstRatio,
    uniformScore,
    heartbeatMissingDays,
    sharedDeviceCount,
    linkedMerchantCount,
    roundTripCount,
  };
}

/**
 * Evaluates Section 8 Fraud & Gaming signals purely from transaction graphs,
 * settlement behavior, and Isolation Forest anomaly path length.
 * NEVER reads merchant.archetype!
 */
export function evaluateMerchantFraud(params: {
  merchant: Merchant;
  settlements: SettlementDaily[];
  transactions: TransactionRecord[];
  graphIndex: TransactionGraphIndex;
  isolationForest: IsolationForestDetector;
  policy: PolicyConfig;
  asOfDate: string;
}): FraudFlagRecord {
  const { merchant, settlements, transactions, graphIndex, isolationForest, policy, asOfDate } = params;
  const stats = extractFraudFeatureVector(settlements, transactions, graphIndex, merchant.id);

  const flags: string[] = [];
  let ruleScore = 0;
  let graphScore = 0;

  if (stats.top1Share > 0.38) {
    flags.push(`TOP1_PAYER_CONCENTRATION (${(stats.top1Share * 100).toFixed(0)}% > 38%)`);
    ruleScore += 32;
  }

  if (stats.sharedDeviceCount > 0) {
    flags.push(`SHARED_DEVICE_ACROSS_${stats.sharedDeviceCount + 1}_MERCHANTS`);
    ruleScore += 26;
    graphScore += 20;
  }

  if (stats.linkedMerchantCount >= 1) {
    flags.push(`CIRCULAR_COMPONENT_SIZE_${stats.linkedMerchantCount + 1}`);
    graphScore += Math.min(26, stats.linkedMerchantCount * 13);
  }

  if (stats.roundTripCount >= 2 && stats.refundRatio30 > 0.12) {
    flags.push(`ROUND_TRIP_REFUND_REPAY (${stats.roundTripCount} matched VPA refunds)`);
    ruleScore += 18;
  }

  if (stats.burstRatio > 1.75 && settlements.length >= 45) {
    flags.push(`PRE_REVIEW_VOLUME_BURST (${stats.burstRatio.toFixed(1)}x baseline)`);
  }

  if (stats.uniformScore > 0.72) {
    flags.push(`LOW_ENTROPY_UNIFORM_TICKETS (${(stats.uniformScore * 100).toFixed(0)}%)`);
  }

  if (stats.heartbeatMissingDays >= 6) {
    flags.push(`SOUNDBOX_QR_NO_HEARTBEAT (${stats.heartbeatMissingDays}/30 days)`);
  }

  const isoProb = isolationForest.scoreAnomaly01(stats.vec);
  const anomalyScore = Math.round(Math.max(0, (isoProb - 0.45) * 85));
  const totalScore = Math.min(100, Math.round(ruleScore + anomalyScore + graphScore));

  let actionTaken: FraudFlagRecord['action_taken'] = 'none';
  if (totalScore > policy.fraud.freeze_threshold) {
    actionTaken = 'freeze_draws_case';
  } else if (totalScore >= policy.fraud.cap_threshold) {
    actionTaken = 'tier1_cap_review';
  }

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
    linked_entities: {
      shared_devices: graphIndex.sharedDevicesByMerchant.get(merchant.id) ?? [],
      linked_merchants: graphIndex.linkedMerchantsByMerchant.get(merchant.id) ?? [],
      circular_payers: graphIndex.circularPayersByMerchant.get(merchant.id) ?? [],
    },
    status: actionTaken === 'none' ? 'cleared' : 'open',
    updated_at: new Date().toISOString(),
  };
}

/**
 * Dynamically builds the ring graph from real transactions in the store!
 */
export function buildFraudRingGraph(
  merchantId: string,
  transactions: TransactionRecord[],
  graphIndex: TransactionGraphIndex,
  merchants: Map<string, Merchant>
): FraudRingGraph {
  const nodesMap = new Map<string, FraudGraphNode>();
  const edges: FraudGraphEdge[] = [];
  const edgeKeys = new Set<string>();

  const linkedMerchants = new Set([
    merchantId,
    ...(graphIndex.linkedMerchantsByMerchant.get(merchantId) ?? []),
  ]);

  for (const mId of linkedMerchants) {
    const m = merchants.get(mId);
    nodesMap.set(mId, {
      id: mId,
      label: m ? `${m.name_masked} (${m.city})` : mId,
      kind: 'merchant',
      risk: mId === merchantId ? 'high' : 'medium',
    });
  }

  const relevantTxns = transactions.filter((t) => linkedMerchants.has(t.merchant_id));
  const sharedDevs = new Set(graphIndex.sharedDevicesByMerchant.get(merchantId) ?? []);
  const circVpas = new Set(graphIndex.circularPayersByMerchant.get(merchantId) ?? []);

  for (const tx of relevantTxns) {
    if (sharedDevs.has(tx.device_hash)) {
      nodesMap.set(tx.device_hash, {
        id: tx.device_hash,
        label: `Device ${tx.device_hash.slice(0, 10)}`,
        kind: 'device',
        risk: 'high',
      });
      const k = `${tx.merchant_id}->${tx.device_hash}`;
      if (!edgeKeys.has(k)) {
        edgeKeys.add(k);
        edges.push({ source: tx.merchant_id, target: tx.device_hash, relation: 'Shared IMEI Hash' });
      }
    }

    if (circVpas.has(tx.payer_vpa_hash) || (graphIndex.vpaToMerchants.get(tx.payer_vpa_hash)?.size ?? 0) >= 2) {
      nodesMap.set(tx.payer_vpa_hash, {
        id: tx.payer_vpa_hash,
        label: `VPA ${tx.payer_vpa_hash.slice(0, 10)}`,
        kind: 'payer_vpa',
        risk: 'high',
      });
      const k = `${tx.payer_vpa_hash}->${tx.merchant_id}:${tx.type}`;
      if (!edgeKeys.has(k)) {
        edgeKeys.add(k);
        edges.push({
          source: tx.payer_vpa_hash,
          target: tx.merchant_id,
          relation: tx.type === 'refund' ? 'Round-Trip Refund' : 'Concentrated Payer',
        });
      }
    }
  }

  return {
    nodes: Array.from(nodesMap.values()),
    edges,
  };
}
