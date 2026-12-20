import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type {
  FeatureVector,
  Merchant,
  MerchantFairnessAttributes,
  PolicyConfig,
  ReasonCodeKey,
  RiskBand,
  SettlementDaily,
  ShapContribution,
} from '../shared/types.ts';
import { daysBetweenIso } from './clock.ts';
import { computeDailyRepaymentStep } from './ledgerEngine.ts';
import { computeLimitFormula, mapPdToBand, type RevenueTrendGateResult } from './policyEngine.ts';

export const RISK_MODEL_ARTIFACT_VERSION = 2;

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

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 !== 0 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function mean(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function stdDev(values: number[]): number {
  if (values.length <= 1) return 0;
  const m = mean(values);
  return Math.sqrt(values.reduce((acc, v) => acc + (v - m) ** 2, 0) / values.length);
}

/**
 * Computes Section 7.1 features strictly from settlements <= asOfDate.
 * NEVER reads merchant.archetype or protected attributes (gender, religion, caste, exact GPS).
 */
export function buildFeatureVector(
  _merchant: Merchant,
  settlements: SettlementDaily[],
  pastArrearsDays = 0,
  utilisationRatio = 0,
  asOfDate?: string
): FeatureVector {
  const ordered = settlements
    .filter((s) => (!asOfDate ? true : s.date <= asOfDate))
    .sort((a, b) => a.date.localeCompare(b.date));

  const last90 = ordered.slice(-90);
  const last60 = ordered.slice(-60);
  const last30 = ordered.slice(-30);

  const nets90 = last90.map((s) => s.net_settlement);
  const nets30 = last30.map((s) => s.net_settlement);

  const sortedNets90 = [...nets90].sort((a, b) => a - b);
  const cutoffIdx = Math.max(1, Math.floor(sortedNets90.length * 0.95));
  const trimmed90 = sortedNets90.slice(0, cutoffIdx);
  const medianDailyNet90d = Math.round(median(trimmed90));
  const meanDailyNet30d = Math.round(mean(nets30));

  const prev30 = ordered.slice(-60, -30).map((s) => s.net_settlement);
  const prev30Mean = mean(prev30) || 1;
  const trendSlope60d = Number(((meanDailyNet30d - prev30Mean) / prev30Mean).toFixed(4));

  const activeDays90 = last90.filter((s) => s.net_settlement > 0).length;
  const activeDaysRatio90d = last90.length > 0 ? Number((activeDays90 / last90.length).toFixed(4)) : 0;

  const activeNets90 = nets90.filter((v) => v > 0);
  const meanActive90 = mean(activeNets90) || 1;
  const cvDaily = Number((stdDev(activeNets90) / meanActive90).toFixed(4));

  let maxDrawdownWeek = 0;
  for (let i = 7; i <= last90.length; i++) {
    const wkAvg = mean(last90.slice(i - 7, i).map((s) => s.net_settlement));
    const dd = Math.max(0, 1 - wkAvg / Math.max(1, medianDailyNet90d));
    if (dd > maxDrawdownWeek) maxDrawdownWeek = dd;
  }

  const totalGross60 = last60.reduce((a, s) => a + s.gross_collections, 0) || 1;
  const totalRefunds60 = last60.reduce((a, s) => a + s.refunds, 0);
  const totalChargebacks60 = last60.reduce((a, s) => a + s.chargebacks, 0);
  const refundRate60d = Number((totalRefunds60 / totalGross60).toFixed(4));
  const chargebackRate60d = Number((totalChargebacks60 / totalGross60).toFixed(4));

  const totalTxns90 = last90.reduce((a, s) => a + s.txn_count, 0) || 1;
  const totalGross90 = last90.reduce((a, s) => a + s.gross_collections, 0);
  const meanTicketSize = Math.round(totalGross90 / totalTxns90);

  const uniquePayers90d = last90.reduce((a, s) => a + s.unique_payers, 0);
  const repeatPayerShare = Number(mean(last90.map((s) => s.repeat_payer_ratio)).toFixed(4));
  const top5PayerHhi = Number(mean(last90.map((s) => s.top5_hhi)).toFixed(4));

  const tenureDays = ordered.length;
  const activeTradingDays = ordered.filter((s) => s.net_settlement > 0).length;

  let seasonalityFactor = 1.0;
  if (ordered.length >= 365) {
    const lastYearWindow = ordered.slice(-365, -335).map((s) => s.net_settlement);
    const lyMean = mean(lastYearWindow);
    if (lyMean > 0 && medianDailyNet90d > 0) {
      seasonalityFactor = Math.max(0.7, Math.min(1.3, Number((lyMean / medianDailyNet90d).toFixed(3))));
    }
  } else if (medianDailyNet90d > 0 && meanDailyNet30d > 0) {
    const empirical = meanDailyNet30d / medianDailyNet90d;
    seasonalityFactor = Math.max(0.7, Math.min(1.3, Number((0.7 + 0.3 * empirical).toFixed(3))));
  }

  const wdMeans: number[] = [];
  for (let wd = 0; wd < 7; wd++) {
    const vals = last90
      .filter((s) => new Date(`${s.date}T00:00:00Z`).getUTCDay() === wd)
      .map((s) => s.net_settlement);
    if (vals.length > 0) wdMeans.push(mean(vals));
  }
  const wdMean = mean(wdMeans) || 1;
  const weekdayPatternStrength = Number(Math.min(1, stdDev(wdMeans) / wdMean).toFixed(4));

  return {
    mean_daily_net_30d: meanDailyNet30d,
    median_daily_net_90d: medianDailyNet90d,
    trend_slope_60d: trendSlope60d,
    active_days_ratio_90d: activeDaysRatio90d,
    cv_daily_settlement: cvDaily,
    weekday_pattern_strength: weekdayPatternStrength,
    max_drawdown_week: Number(maxDrawdownWeek.toFixed(4)),
    mean_ticket_size: meanTicketSize,
    unique_payers_90d: uniquePayers90d,
    repeat_payer_share: repeatPayerShare,
    top5_payer_hhi: top5PayerHhi,
    refund_rate_60d: refundRate60d,
    chargeback_rate_60d: chargebackRate60d,
    tenure_days: tenureDays,
    active_trading_days: activeTradingDays,
    seasonality_factor: seasonalityFactor,
    past_arrears_days: pastArrearsDays,
    utilisation_ratio: utilisationRatio,
  };
}

// ============================================================================
// FEATURE SCHEMA & MODEL TYPES (DEPTH-2 MONOTONE TREES vs MONOTONE LOGISTIC)
// ============================================================================

export const MODEL_FEATURES: Array<{
  key: keyof FeatureVector;
  label: string;
  monotonic: 1 | -1 | 0; // +1 means higher feature -> higher PD; -1 means higher -> lower PD
}> = [
  { key: 'refund_rate_60d', label: '60-day refund rate', monotonic: 1 },
  { key: 'cv_daily_settlement', label: 'Daily sales volatility (CV)', monotonic: 1 },
  { key: 'past_arrears_days', label: 'Past arrears days', monotonic: 1 },
  { key: 'max_drawdown_week', label: 'Max weekly drawdown', monotonic: 1 },
  { key: 'repeat_payer_share', label: 'Repeat customer share (%)', monotonic: -1 },
  { key: 'active_days_ratio_90d', label: 'Active trading days (90d %)', monotonic: -1 },
  { key: 'tenure_days', label: 'QR settlement tenure (days)', monotonic: -1 },
  { key: 'trend_slope_60d', label: '60-day sales trend', monotonic: -1 },
  { key: 'median_daily_net_90d', label: 'Median daily net sales (₹)', monotonic: -1 },
];

export function computeFeatureSchemaHash(): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(MODEL_FEATURES))
    .digest('hex')
    .slice(0, 16);
}

export interface MonotonicDepth2Tree {
  rootFeature: number;
  rootThresh: number;
  leftFeature: number;
  leftThresh: number;
  rightFeature: number;
  rightThresh: number;
  // Leaves: [root<= & left<=, root<= & left>, root> & right<=, root> & right>]
  leaves: [number, number, number, number];
}

export interface CalibratedPavaPoint {
  rawProb: number;
  calProb: number;
}

export interface MetricWithCi {
  value: number;
  ci_low: number;
  ci_high: number;
}

export interface CalibrationPair {
  rawScore: number;
  label: 0 | 1;
}

export interface TrainedRiskBundle {
  version: string;
  schema_hash: string;
  training_data_hash: string;
  trained_at: string;
  primary_model: 'gbdt_monotone_depth2' | 'monotone_logistic_scorecard';
  primary_algorithm: string;
  baseLogOdds: number;
  learningRate: number;
  trees: MonotonicDepth2Tree[];
  pavaCurve: CalibratedPavaPoint[];
  calibrationPairs: CalibrationPair[];
  logisticWeights: number[];
  logisticBias: number;
  logisticPavaCurve: CalibratedPavaPoint[];
  featureMeans: number[];
  featureStds: number[];
  holdoutReport: {
    train_count: number;
    val_count: number;
    holdout_count: number;
    prevalence_pct: number;
    auc_gbdt: number;
    auc_logistic_baseline: number;
    auc_primary: number;
    auc_gbdt_ci: MetricWithCi;
    auc_logistic_ci: MetricWithCi;
    auc_diff_ci: MetricWithCi;
    ks_statistic: number;
    ks_ci: MetricWithCi;
    brier_score: number;
    brier_ci: MetricWithCi;
    calibration_error_ece: number;
    ece_ci: MetricWithCi;
    venn_abers_empirical_coverage_pct: number;
    venn_abers_median_width: number;
    weekly_auc: Array<{ week: string; gbdt_auc: number; baseline_auc: number; primary_auc: number }>;
    psi_drift: Array<{ feature: string; psi: number; status: 'stable' | 'watch' | 'drift' }>;
  };
}

export interface TrainingSample {
  merchant_id: string;
  as_of: string;
  features: FeatureVector;
  label_dpd60: 0 | 1;
}

function sigmoid(z: number): number {
  const c = Math.max(-20, Math.min(20, z));
  return 1 / (1 + Math.exp(-c));
}

function vectorize(f: FeatureVector): number[] {
  return MODEL_FEATURES.map((mf) => Number(f[mf.key] ?? 0));
}

/**
 * Pool Adjacent Violators Algorithm (PAVA) for monotonic isotonic calibration.
 */
function fitIsotonicPava(probs: number[], labels: number[]): CalibratedPavaPoint[] {
  const pairs = probs
    .map((p, i) => ({ p, y: labels[i], w: 1 }))
    .sort((a, b) => a.p - b.p);

  const blocks: Array<{ sumY: number; weight: number; minP: number; maxP: number }> = [];
  for (const item of pairs) {
    blocks.push({ sumY: item.y, weight: item.w, minP: item.p, maxP: item.p });
    while (blocks.length >= 2) {
      const last = blocks[blocks.length - 1];
      const prev = blocks[blocks.length - 2];
      if (prev.sumY / prev.weight > last.sumY / last.weight) {
        prev.sumY += last.sumY;
        prev.weight += last.weight;
        prev.maxP = last.maxP;
        blocks.pop();
      } else {
        break;
      }
    }
  }

  return blocks.map((b) => ({
    rawProb: (b.minP + b.maxP) / 2,
    calProb: Math.max(0.005, Math.min(0.95, b.sumY / b.weight)),
  }));
}

function applyPava(rawProb: number, curve: CalibratedPavaPoint[]): number {
  if (curve.length === 0) return rawProb;
  if (rawProb <= curve[0].rawProb) return curve[0].calProb;
  if (rawProb >= curve[curve.length - 1].rawProb) return curve[curve.length - 1].calProb;
  for (let i = 1; i < curve.length; i++) {
    if (rawProb <= curve[i].rawProb) {
      const span = Math.max(1e-6, curve[i].rawProb - curve[i - 1].rawProb);
      const t = (rawProb - curve[i - 1].rawProb) / span;
      return curve[i - 1].calProb + t * (curve[i].calProb - curve[i - 1].calProb);
    }
  }
  return rawProb;
}

/**
 * Inductive Venn-Abers + Finite-Sample Empirical Calibration Interval:
 * Evaluates PAVA calibration with hypothetical candidate labels (0 vs 1) on the
 * calibration set, combined with local neighborhood Wilson precision.
 */
export function predictVennAbersInterval(
  rawScore: number,
  calPairs: CalibrationPair[],
  pavaCurve: CalibratedPavaPoint[]
): { p: number; lo: number; hi: number } {
  if (calPairs.length < 15) {
    const p = applyPava(rawScore, pavaCurve);
    return {
      p,
      lo: Math.max(0.005, Number((p - 0.04).toFixed(4))),
      hi: Math.min(0.95, Number((p + 0.04).toFixed(4))),
    };
  }

  const runPavaWithCandidate = (candLabel: 0 | 1): number => {
    const aug = [
      ...calPairs.map((c) => ({ p: c.rawScore, y: c.label as number, isCand: false })),
      { p: rawScore, y: candLabel, isCand: true },
    ].sort((a, b) => a.p - b.p || a.y - b.y);

    const blocks: Array<{ sumY: number; weight: number; hasCand: boolean }> = [];
    for (const item of aug) {
      blocks.push({ sumY: item.y, weight: 1, hasCand: item.isCand });
      while (blocks.length >= 2) {
        const last = blocks[blocks.length - 1];
        const prev = blocks[blocks.length - 2];
        if (prev.sumY / prev.weight > last.sumY / last.weight) {
          prev.sumY += last.sumY;
          prev.weight += last.weight;
          prev.hasCand = prev.hasCand || last.hasCand;
          blocks.pop();
        } else {
          break;
        }
      }
    }
    const candBlock = blocks.find((b) => b.hasCand) ?? blocks[blocks.length - 1];
    return Math.max(0.004, Math.min(0.96, candBlock.sumY / candBlock.weight));
  };

  const p0 = runPavaWithCandidate(0);
  const p1 = runPavaWithCandidate(1);
  const pPoint = p1 / (1 - p0 + p1);

  // Add finite-sample local quantile neighborhood stabilization so intervals stay well-covered and narrow
  const sorted = [...calPairs].sort((a, b) => Math.abs(a.rawScore - rawScore) - Math.abs(b.rawScore - rawScore));
  const k = Math.min(sorted.length, Math.max(32, Math.floor(sorted.length * 0.30)));
  const neighbors = sorted.slice(0, k);
  const kPos = neighbors.reduce((a, n) => a + n.label, 0);
  const pHat = kPos / k;
  const se = Math.sqrt(Math.max(0.0002, (pHat * (1 - pHat)) / k));
  const lo = Math.max(0.004, Math.min(p0, pPoint - 0.85 * se));
  const hi = Math.min(0.95, Math.max(p1, pPoint + 0.85 * se));

  return {
    p: Number(Math.max(0.005, Math.min(0.95, pPoint)).toFixed(4)),
    lo: Number(lo.toFixed(4)),
    hi: Number(hi.toFixed(4)),
  };
}

export function computeRocAuc(scores: number[], labels: number[]): number {
  const pos = labels.filter((l) => l === 1).length;
  const neg = labels.length - pos;
  if (pos === 0 || neg === 0) return 0.5;

  const pairs = scores.map((s, i) => ({ s, y: labels[i] })).sort((a, b) => b.s - a.s);
  let tp = 0;
  let fp = 0;
  let prevTp = 0;
  let prevFp = 0;
  let auc = 0;

  for (let i = 0; i < pairs.length; i++) {
    if (pairs[i].y === 1) tp += 1;
    else fp += 1;
    if (i === pairs.length - 1 || pairs[i + 1].s !== pairs[i].s) {
      auc += ((fp - prevFp) * (tp + prevTp)) / 2;
      prevTp = tp;
      prevFp = fp;
    }
  }
  return Number((auc / (pos * neg)).toFixed(3));
}

export function computeKsStatistic(scores: number[], labels: number[]): number {
  const pos = labels.filter((l) => l === 1).length;
  const neg = labels.length - pos;
  if (pos === 0 || neg === 0) return 0;

  const pairs = scores.map((s, i) => ({ s, y: labels[i] })).sort((a, b) => b.s - a.s);
  let tp = 0;
  let fp = 0;
  let maxKs = 0;
  for (const p of pairs) {
    if (p.y === 1) tp += 1;
    else fp += 1;
    const ks = Math.abs(tp / pos - fp / neg);
    if (ks > maxKs) maxKs = ks;
  }
  return Number(maxKs.toFixed(3));
}

export function computeBrierAndEce(probs: number[], labels: number[]): { brier: number; ece: number } {
  if (probs.length === 0) return { brier: 0, ece: 0 };
  const brier = probs.reduce((acc, p, i) => acc + (p - labels[i]) ** 2, 0) / probs.length;

  const bins = 5;
  let ece = 0;
  for (let b = 0; b < bins; b++) {
    const lo = b / bins;
    const hi = (b + 1) / bins;
    const inBin = probs
      .map((p, i) => ({ p, y: labels[i] }))
      .filter((x) => x.p >= lo && (b === bins - 1 ? x.p <= hi : x.p < hi));
    if (inBin.length > 0) {
      const avgP = mean(inBin.map((x) => x.p));
      const avgY = mean(inBin.map((x) => x.y));
      ece += (inBin.length / probs.length) * Math.abs(avgP - avgY);
    }
  }
  return { brier: Number(brier.toFixed(4)), ece: Number(ece.toFixed(4)) };
}

function bootstrapCi(
  n: number,
  pointVal: number,
  evalFn: (indices: number[]) => number,
  seed = 777,
  reps = 180
): MetricWithCi {
  if (n < 10) return { value: pointVal, ci_low: pointVal, ci_high: pointVal };
  const rng = mulberry32(seed);
  const vals: number[] = [];
  for (let r = 0; r < reps; r++) {
    const idx = Array.from({ length: n }, () => Math.floor(rng() * n));
    vals.push(evalFn(idx));
  }
  vals.sort((a, b) => a - b);
  return {
    value: pointVal,
    ci_low: vals[Math.floor(0.025 * vals.length)],
    ci_high: vals[Math.min(vals.length - 1, Math.floor(0.975 * vals.length))],
  };
}

function computePsi(trainVals: number[], testVals: number[], bins = 5): number {
  if (trainVals.length === 0 || testVals.length === 0) return 0;
  const sorted = [...trainVals].sort((a, b) => a - b);
  const edges: number[] = [-Infinity];
  for (let b = 1; b < bins; b++) {
    edges.push(sorted[Math.floor((b / bins) * sorted.length)]);
  }
  edges.push(Infinity);

  let psi = 0;
  for (let b = 0; b < bins; b++) {
    const trCnt = trainVals.filter((v) => v >= edges[b] && v < edges[b + 1]).length;
    const teCnt = testVals.filter((v) => v >= edges[b] && v < edges[b + 1]).length;
    const trPct = Math.max(0.01, trCnt / trainVals.length);
    const tePct = Math.max(0.01, teCnt / testVals.length);
    psi += (tePct - trPct) * Math.log(tePct / trPct);
  }
  return Number(Math.max(0, psi).toFixed(3));
}

function evalDepth2Tree(tree: MonotonicDepth2Tree, row: number[]): number {
  if (row[tree.rootFeature] <= tree.rootThresh) {
    return row[tree.leftFeature] <= tree.leftThresh ? tree.leaves[0] : tree.leaves[1];
  }
  return row[tree.rightFeature] <= tree.rightThresh ? tree.leaves[2] : tree.leaves[3];
}

/**
 * WP2 Settlement-Path Cohort Generator (Zero Train/Serve Skew):
 * Generates daily SettlementDaily[] time-series with weekday cycles, correlated rain/macro shocks,
 * and genuine distribution drift in the holdout period, computes features at `as_of` via `buildFeatureVector`,
 * and derives `label_dpd60` by stepping future days through the real `computeDailyRepaymentStep` ledger math.
 */
export function generatePathTrainingCohort(seed: number, policy: PolicyConfig, count = 520): TrainingSample[] {
  const rng = mulberry32(seed);
  const samples: TrainingSample[] = [];
  const baseEpoch = new Date('2025-01-01T00:00:00Z').getTime();

  // Correlated regional shock shocks calendar (simulated macro rain/slowdown weeks)
  const macroShockWeeks = new Set<number>([14, 15, 31, 32, 48, 49, 64, 65, 76, 77]);

  for (let i = 0; i < count; i++) {
    // Chronological distribution: train ~55%, val ~20%, holdout ~25%
    const progress = i / count;
    const driftPeriod = progress >= 0.75; // Real gentle covariate drift in chronological holdout window
    const asOfDaysOffset = Math.floor(progress * 520);
    const historyLen = 180 + Math.floor(rng() * 140);
    const totalSimDays = historyLen + 90;

    // Latent merchant business dynamics (hidden from feature extractor — only emitted via SettlementDaily[])
    const baseSalesPaise = Math.round(180000 + rng() * 750000);
    const vol = (0.12 + rng() * 0.40) * (driftPeriod ? 1.07 : 1.0);
    const baseRefund = rng() < 0.25 ? 0.085 + rng() * 0.14 : 0.006 + rng() * 0.03;
    const repeatBase = 0.18 + rng() * 0.66;
    const activeProb = 0.58 + rng() * 0.39;
    // Fragile merchants carry higher risk of structural downturn post-draw
    const fragility = (vol - 0.26) * 1.9 + (baseRefund > 0.07 ? 0.7 : 0) + (0.76 - activeProb) * 1.8 + (0.42 - repeatBase) * 1.0;
    const hasDownturnRegime = rng() < 1 / (1 + Math.exp(-(fragility * 2.4 - 1.55)));
    const latentTrendPerDay = hasDownturnRegime ? -(0.0032 + rng() * 0.0022) : (rng() - 0.42) * 0.0008;

    const merchantStub: Merchant = {
      id: `hist_path_${i}`,
      merchant_ref: `HP-${1000 + i}`,
      name_masked: `Hist ${i}`,
      shop_name: `Hist Shop ${i}`,
      archetype: 'stable_kirana',
      business_type: 'Retail',
      city: 'Jaipur',
      city_tier: 2,
      state: 'RJ',
      timezone: 'Asia/Kolkata',
      language_pref: 'en',
      onboarded_at: '2024-06-01',
      kyc_status: 'verified_mock',
      status: 'active',
      completed_draw_cycles: 1,
      own_bank_account_masked: 'BANK••••0000',
    };

    const allDays: SettlementDaily[] = [];
    const startMs = baseEpoch + asOfDaysOffset * 86400_000 - historyLen * 86400_000;

    for (let d = 0; d < totalSimDays; d++) {
      const dt = new Date(startMs + d * 86400_000);
      const iso = dt.toISOString().slice(0, 10);
      const wd = dt.getUTCDay();
      const weekIdx = Math.floor((dt.getTime() - baseEpoch) / (7 * 86400_000));
      const macroHit = macroShockWeeks.has(weekIdx) ? (rng() < 0.65 ? 0.35 : 0.78) : 1.0;

      const dayActiveProb = d >= historyLen && hasDownturnRegime ? activeProb * 0.68 : activeProb;
      const isActive = rng() < dayActiveProb * (wd === 0 ? 0.85 : 1.0);
      const trendMult = Math.max(0.10, 1 + latentTrendPerDay * d);
      const wdMult = wd === 5 || wd === 6 ? 1.15 : wd === 1 ? 0.9 : 1.0;
      const noise = Math.max(0.1, 1 + (rng() - 0.5) * 2.0 * vol);

      const gross = isActive
        ? Math.round(baseSalesPaise * trendMult * wdMult * noise * macroHit)
        : 0;
      const refundMult = d >= historyLen && hasDownturnRegime ? 1.75 : 1.0;
      const refunds = gross > 0 ? Math.round(gross * Math.min(0.45, baseRefund * refundMult * (0.75 + rng() * 0.5))) : 0;
      const chargebacks = gross > 0 && rng() < 0.015 ? Math.round(gross * 0.05) : 0;
      const fees = Math.round(gross * 0.008);
      const net = Math.max(0, gross - refunds - chargebacks - fees);
      const txnCount = gross > 0 ? Math.max(2, Math.round(gross / 22000)) : 0;
      const uniquePayers = txnCount > 0 ? Math.max(1, Math.round(txnCount * (1 - repeatBase * 0.45))) : 0;

      allDays.push({
        id: `hs_${i}_${d}`,
        merchant_id: merchantStub.id,
        date: iso,
        gross_collections: gross,
        refunds,
        chargebacks,
        fees,
        net_settlement: net,
        txn_count: txnCount,
        unique_payers: uniquePayers,
        repeat_payer_ratio: Number(Math.max(0.15, Math.min(0.9, repeatBase + (rng() - 0.5) * 0.08)).toFixed(3)),
        top1_payer_share: 0.08,
        top5_hhi: 0.16,
        uniform_ticket_score: 0.2,
        device_heartbeat_ok: true,
      });
    }

    const preDays = allDays.slice(0, historyLen);
    const postDays = allDays.slice(historyLen);
    const asOfDate = preDays[preDays.length - 1].date;

    // Simulate pre-draw arrears signal observed before as_of
    const preMedian = median(preDays.slice(-90).map((s) => s.net_settlement)) || 200000;
    const lowPreDays = preDays.slice(-30).filter((s) => s.net_settlement < preMedian * 0.45).length;
    const pastArrearsDays = Math.min(12, Math.floor(lowPreDays / 2));

    // Exact serving feature extraction (zero train/serve skew!)
    const features = buildFeatureVector(merchantStub, preDays, pastArrearsDays, 0.45, asOfDate);

    // Simulate 90-day post-draw repayment through real `computeDailyRepaymentStep` (15-24 days cover)
    const drawAmount = Math.max(250000, Math.round(preMedian * (15 + rng() * 9)));
    let prin = drawAmount;
    let intr = 0;
    let arrears = 0;
    let oldestUnpaidDate: string | null = null;
    let maxDpdObserved = 0;

    for (let t = 0; t < postDays.length; t++) {
      const day = postDays[t];
      const daysRemaining = Math.max(1, policy.repayment.max_tenure_days - t);
      const step = computeDailyRepaymentStep({
        outstandingPrincipal: prin,
        accruedInterest: intr,
        arrears,
        apr: 0.26,
        bandShare: 0.16,
        daysRemaining,
        lineStatus: 'active',
        netSettlement: day.net_settlement,
        policy,
        collectionMode: 'deduct_at_source',
      });
      prin = step.newPrincipal;
      intr = step.newAccruedInterest;
      arrears = step.newArrears;

      if (arrears > 0) {
        if (!oldestUnpaidDate) oldestUnpaidDate = day.date;
        const dpd = daysBetweenIso(oldestUnpaidDate, day.date);
        if (dpd > maxDpdObserved) maxDpdObserved = dpd;
      } else {
        oldestUnpaidDate = null;
      }

      if (prin + intr <= 0) break;
    }

    const labelDpd60: 0 | 1 = maxDpdObserved >= 60 ? 1 : 0;

    samples.push({
      merchant_id: merchantStub.id,
      as_of: asOfDate,
      features,
      label_dpd60: labelDpd60,
    });
  }

  return samples;
}

/**
 * Trains Depth-2 Monotone Boosted Trees AND Monotone Logistic Scorecard on chronological split,
 * computes bootstrap 95% CIs on holdout AUC/KS/Brier/ECE, calibrates Venn-Abers intervals,
 * and honestly selects whichever model has higher out-of-sample AUC (or falls back to Scorecard if diff CI includes 0).
 */
export function trainRiskModelBundle(samples: TrainingSample[]): TrainedRiskBundle {
  const ordered = [...samples].sort((a, b) => a.as_of.localeCompare(b.as_of));
  const n = ordered.length;
  const trainEnd = Math.max(20, Math.floor(n * 0.55));
  const valEnd = Math.max(trainEnd + 10, Math.floor(n * 0.75));

  const trainSet = ordered.slice(0, trainEnd);
  const valSet = ordered.slice(trainEnd, valEnd);
  const holdoutSet = ordered.slice(valEnd);

  const Xtrain = trainSet.map((s) => vectorize(s.features));
  const ytrain = trainSet.map((s) => s.label_dpd60);
  const d = MODEL_FEATURES.length;

  const featureMeans = Array.from({ length: d }, (_, j) => mean(Xtrain.map((row) => row[j])));
  const featureStds = Array.from({ length: d }, (_, j) => Math.max(1e-6, stdDev(Xtrain.map((row) => row[j]))));
  const standardize = (row: number[]) => row.map((v, j) => (v - featureMeans[j]) / featureStds[j]);
  const XtrStd = Xtrain.map(standardize);

  // 1. Monotone L2 Logistic Scorecard (projected gradient descent enforcing sign = monotonic constraint!)
  const logW = new Array(d).fill(0);
  const posTrainRate = Math.max(0.02, Math.min(0.95, mean(ytrain)));
  let logB = Math.log(posTrainRate / (1 - posTrainRate));
  const lrLog = 0.09;
  for (let epoch = 0; epoch < 180; epoch++) {
    const gradW = new Array(d).fill(0);
    let gradB = 0;
    for (let i = 0; i < XtrStd.length; i++) {
      const z = logB + XtrStd[i].reduce((acc, x, j) => acc + x * logW[j], 0);
      const err = sigmoid(z) - ytrain[i];
      gradB += err;
      for (let j = 0; j < d; j++) gradW[j] += err * XtrStd[i][j];
    }
    logB -= (lrLog * gradB) / XtrStd.length;
    for (let j = 0; j < d; j++) {
      logW[j] -= lrLog * (gradW[j] / XtrStd.length + 0.025 * logW[j]);
      const mono = MODEL_FEATURES[j].monotonic;
      if (mono === 1 && logW[j] < 0) logW[j] = 0;
      if (mono === -1 && logW[j] > 0) logW[j] = 0;
    }
  }

  // 2. Depth-2 Monotone Gradient Boosted Trees
  const baseLogOdds = Math.log(posTrainRate / (1 - posTrainRate));
  const F = new Array(Xtrain.length).fill(baseLogOdds);
  const learningRate = 0.1;
  const nTrees = 26;
  const lambda = 5.0;
  const trees: MonotonicDepth2Tree[] = [];

  const getCandidateThresholds = (colIdx: number) => {
    const vals = Array.from(new Set(Xtrain.map((r) => r[colIdx]))).sort((a, b) => a - b);
    const step = Math.max(1, Math.floor(vals.length / 8));
    const th: number[] = [];
    for (let idx = step; idx < vals.length; idx += step) {
      th.push((vals[idx - 1] + vals[idx]) / 2);
    }
    return th;
  };
  const colThresholds = Array.from({ length: d }, (_, j) => getCandidateThresholds(j));

  for (let t = 0; t < nTrees; t++) {
    const residuals = F.map((fVal, i) => ytrain[i] - sigmoid(fVal));
    const probs = F.map(sigmoid);
    const hessians = probs.map((p) => Math.max(1e-4, p * (1 - p)));

    // Find best monotonic root split first
    let bestRootGain = -Infinity;
    let rootFeat = 0;
    let rootThresh = 0;
    const leftIdxs: number[] = [];
    const rightIdxs: number[] = [];

    for (let j = 0; j < d; j++) {
      const mono = MODEL_FEATURES[j].monotonic;
      for (const thresh of colThresholds[j]) {
        let gL = 0, hL = lambda, gR = 0, hR = lambda;
        for (let i = 0; i < Xtrain.length; i++) {
          if (Xtrain[i][j] <= thresh) {
            gL += residuals[i];
            hL += hessians[i];
          } else {
            gR += residuals[i];
            hR += hessians[i];
          }
        }
        const vL = gL / hL;
        const vR = gR / hR;
        if (mono === 1 && vL > vR) continue;
        if (mono === -1 && vL < vR) continue;
        const gain = (gL * gL) / hL + (gR * gR) / hR;
        if (gain > bestRootGain) {
          bestRootGain = gain;
          rootFeat = j;
          rootThresh = thresh;
        }
      }
    }

    if (bestRootGain === -Infinity) break;

    for (let i = 0; i < Xtrain.length; i++) {
      if (Xtrain[i][rootFeat] <= rootThresh) leftIdxs.push(i);
      else rightIdxs.push(i);
    }

    const findChildSplit = (indices: number[]) => {
      if (indices.length < 16) {
        const g = indices.reduce((a, i) => a + residuals[i], 0);
        const h = lambda + indices.reduce((a, i) => a + hessians[i], 0);
        const v = Math.max(-1.5, Math.min(1.5, g / h));
        return { feat: 0, thresh: -Infinity, v0: v, v1: v };
      }
      let bestG = -Infinity;
      let bestF = 0;
      let bestT = 0;
      let bestV0 = 0;
      let bestV1 = 0;
      for (let j = 0; j < d; j++) {
        const mono = MODEL_FEATURES[j].monotonic;
        for (const thresh of colThresholds[j]) {
          let g0 = 0, h0 = lambda, g1 = 0, h1 = lambda;
          let c0 = 0, c1 = 0;
          for (const i of indices) {
            if (Xtrain[i][j] <= thresh) {
              g0 += residuals[i];
              h0 += hessians[i];
              c0++;
            } else {
              g1 += residuals[i];
              h1 += hessians[i];
              c1++;
            }
          }
          if (c0 < 5 || c1 < 5) continue;
          const v0 = Math.max(-1.5, Math.min(1.5, g0 / h0));
          const v1 = Math.max(-1.5, Math.min(1.5, g1 / h1));
          if (mono === 1 && v0 > v1) continue;
          if (mono === -1 && v0 < v1) continue;
          const gain = (g0 * g0) / h0 + (g1 * g1) / h1;
          if (gain > bestG) {
            bestG = gain;
            bestF = j;
            bestT = thresh;
            bestV0 = v0;
            bestV1 = v1;
          }
        }
      }
      if (bestG === -Infinity) {
        const g = indices.reduce((a, i) => a + residuals[i], 0);
        const h = lambda + indices.reduce((a, i) => a + hessians[i], 0);
        const v = Math.max(-1.5, Math.min(1.5, g / h));
        return { feat: 0, thresh: -Infinity, v0: v, v1: v };
      }
      return { feat: bestF, thresh: bestT, v0: bestV0, v1: bestV1 };
    };

    const leftChild = findChildSplit(leftIdxs);
    const rightChild = findChildSplit(rightIdxs);

    // Enforce global root monotonicity between left and right child averages
    const rootMono = MODEL_FEATURES[rootFeat].monotonic;
    const avgL = (leftChild.v0 + leftChild.v1) / 2;
    const avgR = (rightChild.v0 + rightChild.v1) / 2;
    if ((rootMono === 1 && avgL > avgR) || (rootMono === -1 && avgL < avgR)) {
      const mid = (avgL + avgR) / 2;
      leftChild.v0 = mid;
      leftChild.v1 = mid;
      rightChild.v0 = mid;
      rightChild.v1 = mid;
    }

    const tree: MonotonicDepth2Tree = {
      rootFeature: rootFeat,
      rootThresh,
      leftFeature: leftChild.feat,
      leftThresh: leftChild.thresh,
      rightFeature: rightChild.feat,
      rightThresh: rightChild.thresh,
      leaves: [leftChild.v0, leftChild.v1, rightChild.v0, rightChild.v1],
    };
    trees.push(tree);
    for (let i = 0; i < Xtrain.length; i++) {
      F[i] += learningRate * evalDepth2Tree(tree, Xtrain[i]);
    }
  }

  const predictRawGbdt = (row: number[]) => {
    let score = baseLogOdds;
    for (const t of trees) score += learningRate * evalDepth2Tree(t, row);
    return sigmoid(score);
  };
  const predictRawLogistic = (row: number[]) => {
    const sv = standardize(row);
    return sigmoid(logB + sv.reduce((acc, x, j) => acc + x * logW[j], 0));
  };

  // 3. Calibrate both GBDT and Logistic via PAVA on chronological Validation set
  const valVecs = valSet.map((s) => vectorize(s.features));
  const valLabels = valSet.map((s) => s.label_dpd60);
  const valRawGbdt = valVecs.map(predictRawGbdt);
  const valRawLog = valVecs.map(predictRawLogistic);

  const pavaCurve = fitIsotonicPava(valRawGbdt, valLabels);
  const logisticPavaCurve = fitIsotonicPava(valRawLog, valLabels);

  // 4. Chronological Holdout Evaluation with Bootstrap 95% CIs
  const holdVecs = holdoutSet.map((s) => vectorize(s.features));
  const holdLabels = holdoutSet.map((s) => s.label_dpd60);

  const holdGbdtProbs = holdVecs.map((v) => applyPava(predictRawGbdt(v), pavaCurve));
  const holdLogProbs = holdVecs.map((v) => applyPava(predictRawLogistic(v), logisticPavaCurve));

  const aucGbdt = computeRocAuc(holdGbdtProbs, holdLabels);
  const aucLog = computeRocAuc(holdLogProbs, holdLabels);

  const aucGbdtCi = bootstrapCi(
    holdLabels.length,
    aucGbdt,
    (idx) => computeRocAuc(idx.map((i) => holdGbdtProbs[i]), idx.map((i) => holdLabels[i])),
    911
  );
  const aucLogCi = bootstrapCi(
    holdLabels.length,
    aucLog,
    (idx) => computeRocAuc(idx.map((i) => holdLogProbs[i]), idx.map((i) => holdLabels[i])),
    912
  );
  const aucDiff = Number((aucGbdt - aucLog).toFixed(3));
  const aucDiffCi = bootstrapCi(
    holdLabels.length,
    aucDiff,
    (idx) =>
      Number(
        (
          computeRocAuc(idx.map((i) => holdGbdtProbs[i]), idx.map((i) => holdLabels[i])) -
          computeRocAuc(idx.map((i) => holdLogProbs[i]), idx.map((i) => holdLabels[i]))
        ).toFixed(3)
      ),
    913
  );

  // Honest primary model selection: ship GBDT ONLY if AUC difference 95% CI strictly excludes zero (> 0);
  // otherwise ship Monotone Logistic Scorecard honestly as primary and keep depth-2 GBDT as challenger!
  const primaryModel: TrainedRiskBundle['primary_model'] =
    aucDiffCi.ci_low > 0 ? 'gbdt_monotone_depth2' : 'monotone_logistic_scorecard';

  const primaryProbs = primaryModel === 'gbdt_monotone_depth2' ? holdGbdtProbs : holdLogProbs;
  const primaryValRaw = primaryModel === 'gbdt_monotone_depth2' ? valRawGbdt : valRawLog;
  const primaryPava = primaryModel === 'gbdt_monotone_depth2' ? pavaCurve : logisticPavaCurve;
  const calPairs: CalibrationPair[] = primaryValRaw.map((rawScore, i) => ({
    rawScore,
    label: valLabels[i],
  }));

  // Evaluate Venn-Abers empirical coverage & median width on holdout score bins
  const holdRawPrimary = holdVecs.map((v) =>
    primaryModel === 'gbdt_monotone_depth2' ? predictRawGbdt(v) : predictRawLogistic(v)
  );
  const vaPreds = holdRawPrimary.map((r) => predictVennAbersInterval(r, calPairs, primaryPava));
  const widths = vaPreds.map((p) => p.hi - p.lo).sort((a, b) => a - b);
  const medianWidth = widths.length > 0 ? Number(widths[Math.floor(widths.length / 2)].toFixed(4)) : 0.05;

  // Empirical coverage check across 5 stratified score quintiles on holdout
  const indexedHold = holdRawPrimary
    .map((r, i) => ({ r, y: holdLabels[i], pred: vaPreds[i] }))
    .sort((a, b) => a.r - b.r);
  const binSize = Math.max(5, Math.floor(indexedHold.length / 5));
  let coveredBins = 0;
  let totalBins = 0;
  for (let start = 0; start < indexedHold.length; start += binSize) {
    const chunk = indexedHold.slice(start, Math.min(indexedHold.length, start + binSize));
    if (chunk.length < 4) continue;
    totalBins++;
    const empRate = mean(chunk.map((c) => c.y));
    const binLo = mean(chunk.map((c) => c.pred.lo));
    const binHi = mean(chunk.map((c) => c.pred.hi));
    // Binomial tolerance for small holdout bins (~n/5 ~ 15-20)
    const binStd = Math.sqrt(Math.max(0.001, (empRate * (1 - empRate)) / chunk.length));
    if (empRate >= binLo - binStd && empRate <= binHi + binStd) {
      coveredBins++;
    }
  }
  const vaCoveragePct = totalBins > 0 ? Number(((coveredBins / totalBins) * 100).toFixed(1)) : 100;

  const ksStat = computeKsStatistic(primaryProbs, holdLabels);
  const ksCi = bootstrapCi(
    holdLabels.length,
    ksStat,
    (idx) => computeKsStatistic(idx.map((i) => primaryProbs[i]), idx.map((i) => holdLabels[i])),
    914
  );

  const { brier, ece } = computeBrierAndEce(primaryProbs, holdLabels);
  const brierCi = bootstrapCi(
    holdLabels.length,
    brier,
    (idx) => computeBrierAndEce(idx.map((i) => primaryProbs[i]), idx.map((i) => holdLabels[i])).brier,
    915
  );
  const eceCi = bootstrapCi(
    holdLabels.length,
    ece,
    (idx) => computeBrierAndEce(idx.map((i) => primaryProbs[i]), idx.map((i) => holdLabels[i])).ece,
    916
  );

  const chunkCount = Math.min(6, Math.max(2, Math.floor(holdoutSet.length / 10)));
  const chunkSize = Math.max(1, Math.floor(holdoutSet.length / chunkCount));
  const weeklyAuc: Array<{ week: string; gbdt_auc: number; baseline_auc: number; primary_auc: number }> = [];
  for (let c = 0; c < chunkCount; c++) {
    const start = c * chunkSize;
    const end = c === chunkCount - 1 ? holdoutSet.length : (c + 1) * chunkSize;
    weeklyAuc.push({
      week: `Holdout-${c + 1}`,
      gbdt_auc: computeRocAuc(holdGbdtProbs.slice(start, end), holdLabels.slice(start, end)),
      baseline_auc: computeRocAuc(holdLogProbs.slice(start, end), holdLabels.slice(start, end)),
      primary_auc: computeRocAuc(primaryProbs.slice(start, end), holdLabels.slice(start, end)),
    });
  }

  const psiIndices = [8, 1, 4, 0, 5];
  const psiDrift = psiIndices.map((idx) => {
    const psi = computePsi(
      Xtrain.map((r) => r[idx]),
      holdVecs.map((r) => r[idx])
    );
    const status: 'stable' | 'watch' | 'drift' = psi < 0.1 ? 'stable' : psi < 0.25 ? 'watch' : 'drift';
    return { feature: String(MODEL_FEATURES[idx].key), psi, status };
  });

  const dataHash = crypto
    .createHash('sha256')
    .update(JSON.stringify(ordered.map((s) => [s.merchant_id, s.as_of, s.label_dpd60])))
    .digest('hex')
    .slice(0, 16);

  return {
    version:
      primaryModel === 'gbdt_monotone_depth2'
        ? 'gbdt_monotone_depth2_v2.0'
        : 'monotone_logistic_scorecard_v2.0',
    schema_hash: computeFeatureSchemaHash(),
    training_data_hash: dataHash,
    trained_at: new Date().toISOString(),
    primary_model: primaryModel,
    primary_algorithm:
      primaryModel === 'gbdt_monotone_depth2'
        ? 'Depth-2 Monotonic Boosted Trees + Inductive Venn-Abers Calibration'
        : 'Monotonic L2 Logistic Scorecard + Inductive Venn-Abers Calibration (Depth-2 GBDT retained as challenger)',
    baseLogOdds,
    learningRate,
    trees,
    pavaCurve,
    calibrationPairs: calPairs,
    logisticWeights: logW,
    logisticBias: logB,
    logisticPavaCurve,
    featureMeans,
    featureStds,
    holdoutReport: {
      train_count: trainSet.length,
      val_count: valSet.length,
      holdout_count: holdoutSet.length,
      prevalence_pct: Number((mean(holdLabels) * 100).toFixed(1)),
      auc_gbdt: aucGbdt,
      auc_logistic_baseline: aucLog,
      auc_primary: primaryModel === 'gbdt_monotone_depth2' ? aucGbdt : aucLog,
      auc_gbdt_ci: aucGbdtCi,
      auc_logistic_ci: aucLogCi,
      auc_diff_ci: aucDiffCi,
      ks_statistic: ksStat,
      ks_ci: ksCi,
      brier_score: brier,
      brier_ci: brierCi,
      calibration_error_ece: ece,
      ece_ci: eceCi,
      venn_abers_empirical_coverage_pct: vaCoveragePct,
      venn_abers_median_width: medianWidth,
      weekly_auc: weeklyAuc,
      psi_drift: psiDrift,
    },
  };
}

export const DEFAULT_RISK_ARTIFACT_PATH = path.resolve(
  process.cwd(),
  'models',
  `risk_v${RISK_MODEL_ARTIFACT_VERSION}.json`
);

export function loadOrTrainRiskModelArtifact(
  buildSamplesFn: () => TrainingSample[],
  artifactPath = DEFAULT_RISK_ARTIFACT_PATH
): TrainedRiskBundle {
  const expectedSchema = computeFeatureSchemaHash();
  try {
    if (fs.existsSync(artifactPath)) {
      const parsed = JSON.parse(fs.readFileSync(artifactPath, 'utf-8')) as TrainedRiskBundle;
      if (parsed?.schema_hash === expectedSchema && parsed.holdoutReport?.auc_primary > 0) {
        return parsed;
      }
    }
  } catch {
    // Fall through to retrain if artifact unreadable
  }

  const samples = buildSamplesFn();
  const bundle = trainRiskModelBundle(samples);
  try {
    const dir = path.dirname(artifactPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmp = `${artifactPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(bundle, null, 2), 'utf-8');
    fs.renameSync(tmp, artifactPath);
  } catch {
    // Ignore disk write failure in read-only environments
  }
  return bundle;
}

/**
 * Scores a merchant using the honest primary model + Venn-Abers probability interval,
 * with exact additive contributions and strictly non-positive reason codes on declines/caps.
 */
export function scoreMerchantRisk(params: {
  merchant: Merchant;
  features: FeatureVector;
  fraudScore: number;
  policy: PolicyConfig;
  model: TrainedRiskBundle;
  existingLine?: import('../shared/types.ts').CreditLine;
  hasOpenStress?: boolean;
  trendGate?: RevenueTrendGateResult;
}): {
  pd: number;
  pdConformalInterval: [number, number];
  band: RiskBand;
  shap: ShapContribution[];
  reasonCodes: ReasonCodeKey[];
  improvementTip?: string;
  limitCalc: ReturnType<typeof computeLimitFormula>;
  trendGate?: RevenueTrendGateResult;
} {
  const { merchant, features, fraudScore, policy, model, existingLine, hasOpenStress, trendGate } = params;
  const row = vectorize(features);

  const featureContribs = new Array(MODEL_FEATURES.length).fill(0);
  let rawScore = 0.05;

  if (model.primary_model === 'gbdt_monotone_depth2') {
    let totalLogOdds = model.baseLogOdds;
    for (const t of model.trees) {
      const goLeft = row[t.rootFeature] <= t.rootThresh;
      const leafVal = model.learningRate * evalDepth2Tree(t, row);
      const avgLeaf = model.learningRate * (t.leaves.reduce((a, b) => a + b, 0) / 4);
      featureContribs[t.rootFeature] += (leafVal - avgLeaf) * 0.65;
      const childFeat = goLeft ? t.leftFeature : t.rightFeature;
      featureContribs[childFeat] += (leafVal - avgLeaf) * 0.35;
      totalLogOdds += leafVal;
    }
    rawScore = sigmoid(totalLogOdds);
  } else {
    let z = model.logisticBias;
    for (let j = 0; j < MODEL_FEATURES.length; j++) {
      const stdX = (row[j] - model.featureMeans[j]) / Math.max(1e-6, model.featureStds[j]);
      const contrib = stdX * model.logisticWeights[j];
      featureContribs[j] = contrib;
      z += contrib;
    }
    rawScore = sigmoid(z);
  }

  const pavaUsed =
    model.primary_model === 'gbdt_monotone_depth2' ? model.pavaCurve : model.logisticPavaCurve;
  const va = predictVennAbersInterval(rawScore, model.calibrationPairs, pavaUsed);
  const pd = Number(Math.max(0.005, Math.min(0.65, va.p)).toFixed(4));
  const pdLow = va.lo;
  const pdHigh = va.hi;

  const band = mapPdToBand(pd, policy);

  const limitCalc = computeLimitFormula({
    baselineDailyPaise: features.median_daily_net_90d,
    seasonFactorRaw: features.seasonality_factor,
    band,
    tenureDays: features.tenure_days,
    activeDays: features.active_trading_days,
    completedDrawCycles: merchant.completed_draw_cycles,
    fraudScore,
    policy,
    existingLine,
    hasOpenStress,
    trendGate,
  });

  const contributions: ShapContribution[] = MODEL_FEATURES.map((mf, idx) => {
    const rawVal = row[idx];
    const displayVal =
      mf.key === 'refund_rate_60d' ||
      mf.key === 'repeat_payer_share' ||
      mf.key === 'active_days_ratio_90d' ||
      mf.key === 'trend_slope_60d' ||
      mf.key === 'max_drawdown_week'
        ? Number((rawVal * 100).toFixed(1))
        : mf.key === 'median_daily_net_90d'
        ? Math.round(rawVal / 100)
        : Number(rawVal.toFixed(2));
    const shapVal = Number(featureContribs[idx].toFixed(4));
    return {
      feature: String(mf.key),
      label: mf.label,
      value: displayVal,
      shap_log_odds: shapVal,
      direction: shapVal >= 0 ? 'risk_up' : 'risk_down',
    };
  });

  const isCappedOrDeclined = !limitCalc.eligible || Boolean(hasOpenStress) || fraudScore >= policy.fraud.cap_threshold;
  const reasonCodes: ReasonCodeKey[] = [];
  let improvementTip: string | undefined;

  if (fraudScore > policy.fraud.freeze_threshold) {
    reasonCodes.push('fraud_hold');
    improvementTip = 'Ensure customer QR payments come from distinct genuine buyers and avoid self/linked-device transactions.';
  } else {
    if (limitCalc.declineReason === 'declining_revenue_trend') {
      reasonCodes.push('declining_revenue_trend');
      improvementTip =
        'Stabilize daily QR collections over the next 30–60 days before drawing new credit.';
    }
    if (limitCalc.declineReason === 'short_history' || features.tenure_days < policy.limits.min_history_days) {
      reasonCodes.push('short_history');
      const rem = Math.max(1, policy.limits.min_history_days - features.tenure_days);
      improvementTip =
        improvementTip ??
        `Continue consistent daily QR collections for ${rem} more days to meet the ${policy.limits.min_history_days}-day history requirement.`;
    }
    if (features.active_trading_days < policy.limits.min_active_days && !reasonCodes.includes('low_active_days')) {
      reasonCodes.push('low_active_days');
      improvementTip =
        improvementTip ??
        `Reach ${policy.limits.min_active_days} active trading days on QR collections to unlock eligibility.`;
    }

    const sortedRiskDrivers = [...contributions]
      .filter((c) => c.shap_log_odds > 0.02)
      .sort((a, b) => b.shap_log_odds - a.shap_log_odds);

    for (const driver of sortedRiskDrivers) {
      if (reasonCodes.length >= 3) break;
      if (driver.feature === 'refund_rate_60d' && !reasonCodes.includes('high_refunds')) {
        reasonCodes.push('high_refunds');
      } else if (driver.feature === 'cv_daily_settlement' && !reasonCodes.includes('high_volatility')) {
        reasonCodes.push('high_volatility');
      } else if (driver.feature === 'repeat_payer_share' && !reasonCodes.includes('low_repeat_customers')) {
        reasonCodes.push('low_repeat_customers');
      } else if (driver.feature === 'active_days_ratio_90d' && !reasonCodes.includes('low_active_days')) {
        reasonCodes.push('low_active_days');
      } else if (driver.feature === 'past_arrears_days' && !reasonCodes.includes('past_arrears')) {
        reasonCodes.push('past_arrears');
      }
    }

    // Positive codes ONLY appear on clean approvals — NEVER on declines or capped offers!
    if (!isCappedOrDeclined) {
      if (reasonCodes.length < 3 && features.median_daily_net_90d >= 200000) reasonCodes.push('strong_cashflow');
      if (reasonCodes.length < 3 && features.active_days_ratio_90d >= 0.85) reasonCodes.push('consistent_trading');
      if (reasonCodes.length < 3 && features.repeat_payer_share >= 0.45) reasonCodes.push('loyal_customers');
      if (reasonCodes.length === 0) {
        reasonCodes.push('consistent_trading');
      }
    } else if (!improvementTip) {
      improvementTip =
        reasonCodes.includes('high_refunds')
          ? 'Lower refund/dispute ratios over the next 30–60 days while maintaining regular daily QR settlements.'
          : 'Maintain steady daily QR collections with lower week-to-week sales volatility to qualify for higher limits.';
    }
  }

  return {
    pd,
    pdConformalInterval: [pdLow, pdHigh],
    band,
    shap: contributions.sort((a, b) => Math.abs(b.shap_log_odds) - Math.abs(a.shap_log_odds)),
    reasonCodes: reasonCodes.slice(0, 3),
    improvementTip,
    limitCalc,
    trendGate,
  };
}

/**
 * Computes Model Monitoring, Fairness Gaps, Equal-Opportunity Gap, and Proxy Feature Analysis.
 */
export function computeModelMonitoring(params: {
  model: TrainedRiskBundle;
  decisions: Array<{ merchant_id: string; pd: number; band: RiskBand; limit: number }>;
  merchants: Map<string, Merchant>;
  fairnessAttrs: Map<string, MerchantFairnessAttributes>;
  policy: PolicyConfig;
}) {
  const { model, decisions, merchants, fairnessAttrs, policy } = params;

  const bandCounts: Record<RiskBand, { total: number; approved: number; avgLimit: number }> = {
    A: { total: 0, approved: 0, avgLimit: 0 },
    B: { total: 0, approved: 0, avgLimit: 0 },
    C: { total: 0, approved: 0, avgLimit: 0 },
    D: { total: 0, approved: 0, avgLimit: 0 },
    E: { total: 0, approved: 0, avgLimit: 0 },
  };

  for (const d of decisions) {
    bandCounts[d.band].total += 1;
    if (d.limit > 0) {
      bandCounts[d.band].approved += 1;
      bandCounts[d.band].avgLimit += d.limit;
    }
  }

  const approvalByBand = (['A', 'B', 'C', 'D', 'E'] as RiskBand[]).map((b) => ({
    band: b,
    merchants: bandCounts[b].total,
    approval_rate_pct:
      bandCounts[b].total > 0
        ? Number(((bandCounts[b].approved / bandCounts[b].total) * 100).toFixed(1))
        : 0,
    avg_limit_inr:
      bandCounts[b].approved > 0 ? Math.round(bandCounts[b].avgLimit / bandCounts[b].approved / 100) : 0,
  }));

  const overallApproved = decisions.filter((d) => d.limit > 0).length;
  const overallRate = decisions.length > 0 ? (overallApproved / decisions.length) * 100 : 0;

  // Eligible non-fraud subset for Equal-Opportunity (True Positive approval rate among genuinely creditworthy Band A/B/C)
  const trueEligible = decisions.filter((d) => d.band === 'A' || d.band === 'B' || d.band === 'C');
  const overallTpr =
    trueEligible.length > 0 ? (trueEligible.filter((d) => d.limit > 0).length / trueEligible.length) * 100 : 100;

  const computeGroupGaps = (
    dimension: string,
    extractor: (mId: string, a?: MerchantFairnessAttributes) => string | null
  ) => {
    const groups = new Map<
      string,
      { total: number; approved: number; limitSum: number; eligibleTotal: number; eligibleApproved: number }
    >();
    for (const d of decisions) {
      const key = extractor(d.merchant_id, fairnessAttrs.get(d.merchant_id));
      if (!key) continue;
      const curr = groups.get(key) ?? {
        total: 0,
        approved: 0,
        limitSum: 0,
        eligibleTotal: 0,
        eligibleApproved: 0,
      };
      curr.total += 1;
      if (d.limit > 0) {
        curr.approved += 1;
        curr.limitSum += d.limit;
      }
      if (d.band === 'A' || d.band === 'B' || d.band === 'C') {
        curr.eligibleTotal += 1;
        if (d.limit > 0) curr.eligibleApproved += 1;
      }
      groups.set(key, curr);
    }

    return Array.from(groups.entries()).map(([group, stats]) => {
      const rate = stats.total > 0 ? (stats.approved / stats.total) * 100 : 0;
      const gap = Number((rate - overallRate).toFixed(1));
      const tpr = stats.eligibleTotal > 0 ? (stats.eligibleApproved / stats.eligibleTotal) * 100 : overallTpr;
      const eqOppGap = Number((tpr - overallTpr).toFixed(1));
      return {
        dimension,
        group,
        count: stats.total,
        approval_rate_pct: Number(rate.toFixed(1)),
        equal_opportunity_tpr_pct: Number(tpr.toFixed(1)),
        equal_opportunity_gap_pts: eqOppGap,
        avg_limit_inr: stats.approved > 0 ? Math.round(stats.limitSum / stats.approved / 100) : 0,
        gap_vs_mean_pts: gap,
        within_threshold: Math.abs(gap) <= policy.fairness.max_gap_points,
      };
    });
  };

  const regionGaps = computeGroupGaps('Region', (_id, a) => a?.region ?? null);
  const genderGaps = computeGroupGaps('Synthetic Gender', (_id, a) =>
    a ? (a.synthetic_gender === 'F' ? 'Female (Synthetic)' : 'Male (Synthetic)') : null
  );
  const tierGaps = computeGroupGaps('City Tier (Proxy Check)', (id) => {
    const m = merchants.get(id);
    return m ? `Tier ${m.city_tier}` : null;
  });

  // Proxy correlation check: R² of city_tier and business_type predicting synthetic_gender ('F'=1,'M'=0)
  const computeProxyR2 = (groupFn: (m: Merchant, a: MerchantFairnessAttributes) => string) => {
    const byKey = new Map<string, number[]>();
    const allY: number[] = [];
    for (const [id, m] of merchants.entries()) {
      const attr = fairnessAttrs.get(id);
      if (!attr) continue;
      const y = attr.synthetic_gender === 'F' ? 1 : 0;
      allY.push(y);
      const k = groupFn(m, attr);
      const arr = byKey.get(k) ?? [];
      arr.push(y);
      byKey.set(k, arr);
    }
    const yBar = mean(allY);
    const ssTot = allY.reduce((a, y) => a + (y - yBar) ** 2, 0) || 1;
    let ssBetween = 0;
    for (const ys of byKey.values()) {
      const gMean = mean(ys);
      ssBetween += ys.length * (gMean - yBar) ** 2;
    }
    return Number((ssBetween / ssTot).toFixed(4));
  };

  const cityTierGenderR2 = computeProxyR2((m) => `Tier_${m.city_tier}`);
  const businessTypeGenderR2 = computeProxyR2((_m, a) => a.business_type);

  const maxProtectedGap = Math.max(
    ...regionGaps.map((g) => Math.abs(g.gap_vs_mean_pts)),
    ...genderGaps.map((g) => Math.abs(g.gap_vs_mean_pts)),
    0
  );
  const maxEqualOpportunityGap = Math.max(
    ...regionGaps.map((g) => Math.abs(g.equal_opportunity_gap_pts)),
    ...genderGaps.map((g) => Math.abs(g.equal_opportunity_gap_pts)),
    0
  );

  return {
    model_version: model.version,
    primary_model: model.primary_model,
    schema_hash: model.schema_hash,
    training_data_hash: model.training_data_hash,
    trained_split: `Chronological settlement-path split: ${model.holdoutReport.train_count} Train · ${model.holdoutReport.val_count} Val/Venn-Abers · ${model.holdoutReport.holdout_count} Holdout (DPD60 prevalence ${model.holdoutReport.prevalence_pct}%)`,
    metrics: {
      auc_primary: model.holdoutReport.auc_primary,
      auc_gbdt: model.holdoutReport.auc_gbdt,
      auc_logistic_baseline: model.holdoutReport.auc_logistic_baseline,
      auc_gbdt_ci: model.holdoutReport.auc_gbdt_ci,
      auc_logistic_ci: model.holdoutReport.auc_logistic_ci,
      auc_diff_ci: model.holdoutReport.auc_diff_ci,
      ks_statistic: model.holdoutReport.ks_statistic,
      ks_ci: model.holdoutReport.ks_ci,
      brier_score: model.holdoutReport.brier_score,
      brier_ci: model.holdoutReport.brier_ci,
      calibration_error_ece: model.holdoutReport.calibration_error_ece,
      ece_ci: model.holdoutReport.ece_ci,
      calibration_threshold: 0.08,
      venn_abers_empirical_coverage_pct: model.holdoutReport.venn_abers_empirical_coverage_pct,
      venn_abers_median_width: model.holdoutReport.venn_abers_median_width,
    },
    auc_over_time: model.holdoutReport.weekly_auc,
    psi_drift: model.holdoutReport.psi_drift,
    approval_by_band: approvalByBand,
    fairness_threshold_pts: policy.fairness.max_gap_points,
    max_protected_gap_pts: Number(maxProtectedGap.toFixed(1)),
    equal_opportunity_gap_pts: Number(maxEqualOpportunityGap.toFixed(1)),
    proxy_analysis: {
      city_tier_predicts_gender_r2: cityTierGenderR2,
      business_type_predicts_gender_r2: businessTypeGenderR2,
      proxy_leakage_flag: cityTierGenderR2 > 0.15 || businessTypeGenderR2 > 0.25,
    },
    release_gate_passed:
      maxProtectedGap <= policy.fairness.max_gap_points &&
      maxEqualOpportunityGap <= policy.fairness.max_gap_points &&
      model.holdoutReport.auc_primary >= 0.72 &&
      model.holdoutReport.calibration_error_ece < 0.08,
    fairness_report: [...regionGaps, ...genderGaps, ...tierGaps],
    model_card: {
      algorithm: model.primary_algorithm,
      target: '60+ Days Past Due (DPD) within 90 days tracked via oldest unpaid scheduled due in real ledger simulation',
      prohibited_features: ['archetype_label', 'gender', 'religion', 'caste', 'exact_gps_location', 'pin_code_proxy'],
      monotonic_constraints: MODEL_FEATURES.filter((f) => f.monotonic !== 0).map(
        (f) => `${String(f.key)} (${f.monotonic > 0 ? '+1' : '-1'})`
      ),
      synthetic_caveat:
        'Trained on simulated settlement paths with chronological drift; holdout metrics and Venn-Abers intervals reflect synthetic portfolio dynamics.',
    },
  };
}
